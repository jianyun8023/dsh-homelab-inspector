# NestWatch 驾驶舱 UI 演进实施方案

> 本文档是驾驶舱 UI 的完整演进交接材料，供实施者（人或 AI）独立使用。
> 目标视觉参照设计稿（深色 Cockpit：顶部指标条、发光拓扑图、时间轴、事件面板、
> 节点详情抽屉、存储/网络分层视图）。实施前以仓库当前源码复核文中行号。

## 0. 不可动摇的约束（先于一切设计）

1. **真值红线**：界面只展示真实采集结果。没有数据的位置显示"无数据 / AP 模式不提供 /
   未采集"，禁止用动画和假数字撑场面。stale 数据必须标注最后采集时间。
2. **生产只读**：UI 只允许观察和触发只读巡检。控制型操作（重启、关机）属于
   P1 受控写操作设计，未获用户确认前连按钮都不放。
3. **Harness 架构边界**：UI 只改 `web/packages/harness/`；JSONL 契约、Collector、
   inventory、安全边界是只读依赖，改动需单独设计评审。
4. **自主进化闭环**：每次迭代必须 `mise run build` → `mise run test` →
   浏览器验证（桌面 + 手机视口）→ 留下证据，任一环节失败不得交付。

## 1. 当前前端架构事实（起点）

- Harness 插件：`web/packages/harness/`，cordis 体系。Host 侧使用官方
  `TypertRemoteService` 暴露 `homelab/*`，由 dsh API Gateway 在 `trusted-host`
  信任域转发给 Go Collector 的 Unix Socket；业务插件不自行注册 `/api` 拦截器。
- Browser Bundle：`src/client/main.jsx` + `src/client/projection-store.js`，由 esbuild
  打包 Mantine、React Flow 和官方生成的 Host-for-Client Remote contribution；React
  由 dsh 运行时提供。
- 挂载点：dsh slot 系统——`sidebar.footer.action`（入口按钮）+
  `shell.overlay`（全屏驾驶舱）。
- 数据层：`projection-store.js`，`useSyncExternalStore` + 轮询
  （overview 5s、run 状态 1s，终态后自动刷新 overview；overlay 关闭停轮询）。
- 已用 Remote：`homelab/overview`、`homelab/inventory`、`homelab/history`、
  `homelab/run-status`、`homelab/target`、`homelab/run`。
- 后端数据（Go，Unix Socket `/v1`）：
  - `/v1/overview`：counts、nodes（site/stale/updatedAt/modules）、running、queued、
    **anomalies（未恢复异常，overview 已返回但 UI 没渲染）**；
  - `/v1/inventory`：sites、nodes（含 x/y 画布坐标）、edges（kind + label*）、checks；
  - `/v1/nodes/{id}`：单节点各模块最新 Result（checks + rawOutput）；
  - `/v1/history`：原始 run 记录（≤365 天，单次 ≤200 条，含 rawOutput）；
  - `/v1/runs`：手动优先单队列。
  - *edge `label` 字段由 tplink 模块工作引入（千兆/2.5G/10G 链路标注）。
- 存储：`anomaly_occurrences` 表已有异常开/闭时间（incident 的真值来源）；
  raw_output 保留 30 天，run 保留 365 天。

## 2. 数据缺口地图（设计稿 → 真值来源 → 缺口）

| 设计稿面板 | 真值来源 | 状态 |
|---|---|---|
| 拓扑图（节点+连线+速率标签） | `/v1/inventory`（x/y、edges、label） | ✅ 就绪，前端零消费 |
| 节点状态圆点/卡片 | `/v1/overview` nodes[].status/stale | ✅ 已有 |
| 事件/异常列表 | overview.anomalies + anomaly_occurrences | ✅ 有数据，UI 未渲染 |
| 节点详情抽屉 | `/v1/nodes/{id}` | ✅ 已有，需改形态 |
| 下联设备列表（路由器/AP） | tplink 模块 rawOutput 客户端清单 | 🟡 数据在文本里，需 table 契约 |
| VM 清单（PVE） | pve rawOutput（只有计数，逐台需扩采集） | 🟡 需采集扩展 |
| 趋势图/火花线 | 无结构化指标（百分比埋在 message 文本） | 🔴 需 metrics 契约 |
| 时间轴回放 | `/v1/history` run 记录 | 🟡 可做"按 run 回放"，非秒级 |
| 实时流量动画/秒级指标 | 无 | 🔴 架构外，用最近巡检真值+时间标注替代 |

## 3. 工程化先行（第一档的前置，大胆做）

当前"无打包器 + createElement + 内联样式"写不动设计稿级 UI。第一档先升级工具链：

1. 引入 **esbuild**（单文件、快、无配置负担）到 `web/packages/harness/`：
   `scripts/build-client.js` 从"文本拼接"改为 esbuild bundle，入口
   `src/client/main.jsx`，输出仍是一个自包含 JS 文件，挂 dsh slot 的方式不变。
2. 启用 **JSX**，组件拆分为 `src/client/components/*.jsx`。
3. 样式从内联对象迁到一份注入的 `<style>`（CSS 自定义属性沿用 dsh token，
   设计稿的深色 cockpit 风格用 token 覆盖层实现，不动 dsh 本体）。
4. 测试：`mise run test` 增加对打包产物的冒烟（slot 注册、store 行为已有测试保留）。
5. React 仍由 dsh client runtime 提供（`require('react')` 外部化，不打进 bundle）。

约束：构建链变更不得破坏 `scripts/dev.js` 开发流和 `mise run docker-smoke`。

## 4. 第一档：拓扑驾驶舱（数据全部就绪，纯前端 + 已就绪 API）

目标：设计稿的 Overview 页完整落地。

1. **拓扑图组件**（SVG，不要 Canvas——节点需要点击/hover/键盘可达）：
   - 数据源 `/v1/inventory` + `/v1/overview` 合并：节点用 inventory 的 x/y 定位，
     状态用 overview 的 status/stale 着色（绿/黄/红/灰-stale）；
   - 边渲染速率标签（edge.label）和状态色；选中节点时高亮其邻接边；
   - 缩放/平移（指针事件 + 滚轮 + 触摸双指），迷你图或"适应画布"按钮；
   - 站点分组：按 `nodes[].site` 渲染分组底框（如主站/异地站）。
2. **节点详情抽屉**：点击节点从右侧滑出（移动端从底部），复用 `/v1/nodes/{id}`：
   模块状态列表、check 明细、rawOutput 折叠、手动巡检按钮（沿用现有 run 流程）。
3. **事件/异常面板**：渲染 overview.anomalies（异常名、开始时间、持续时长、
   关联节点），未恢复异常置顶；点击跳转对应节点。
4. **顶栏指标条**：只放有真值的数字——节点 OK/WARN/FAIL 计数、异常数、
   最后巡检时间、队列/运行状态。**不放**没有真值的 CPU/RAM 假火花线。
5. **运行状态条**：现有 RunStatus 保留并融入新布局（排队位置、生命周期时间戳）。
6. **移动端**：单列布局、拓扑默认"适应画布"、详情改底部抽屉、
   触控目标 ≥44px、等价节点列表（List/Topology 切换，设计稿有同款）。
7. **视觉**：深色 cockpit 主题层（发光描边、状态色辉光用 CSS box-shadow，
   不用图片资源）；遵循 dsh 主题 token 以便浅色模式不崩。

验收：桌面 + 手机视口浏览器验证截图；全部 15+ 节点渲染正确；异常面板与
`/v1/overview` 的 anomalies 一致；stale 节点有明确标注；构建/测试通过。

## 5. 第二档：metrics + table 契约与时序（需要动契约，单独评审后实施）

这是把"状态巡检"升级为"有趋势的巡检"的关键一步，改三层：

### 5.1 JSONL 契约扩展（marker-v2，向后兼容）

新增可选行格式（marker-v1 继续有效，旧脚本零改动）：

```
NESTWATCH_CHECK_V2\t{"level":0,"key":"cpu","label":"CPU","message":"18%",
  "metrics":[{"key":"cpu_used_pct","value":18,"unit":"%"}]}
NESTWATCH_TABLE_V1\t{"key":"clients","label":"下联设备",
  "columns":["mac","ip","hostname","conn","online_s"],
  "rows":[["aa-bb-..","192.0.2.124","example-laptop","5G",334897]]}
```

- Go `internal/contract` 同时接受 v1/v2/table 三种行；checkId 稳定性规则不变。
- 新存储表：`check_metrics(run_id, target, check_id, key, value, unit, observed_at)`、
  `check_tables(run_id, target, check_id, columns_json, rows_json)`。
- 首批生产者：pve（CPU/RAM/磁盘百分比 metrics + VM/CT table）、
  tplink（客户端清单 table，从 rawOutput 迁入）、openwrt（延迟/温度 metrics）。

### 5.2 服务端分桶与 API

- 分桶策略：原始点保留 30 天（对齐 raw_output），小时桶 90 天，天桶 365 天；
  懒聚合（查询时聚合 30 天内数据，后台任务维护旧桶）二选一，建议先查询时聚合。
- 新端点：`/v1/metrics?target=&key=&since=&bucket=auto`、
  `/v1/nodes/{id}` 响应附带最新 tables。
- Host 插件为新增能力补充类型化 Typert Remote 契约，并重新生成 Host/Client 严格描述。

### 5.3 UI 组件

- 火花线/趋势图组件（SVG path，无图表库依赖）；详情抽屉加"趋势"页签；
- table 渲染组件：详情抽屉按主模块选模板——tplink 节点渲染客户端表格
  （连接类型/在线时长/指纹），pve 节点渲染 VM 表；
- **Incident Context**：用 `anomaly_occurrences` 的开/闭时间 + 同时间窗的
  run/history，渲染"事件上下文"卡片（异常、持续时长、时间窗内其它事件）。

验收：契约测试（v1 旧输出不破、v2/table 解析正确、checkId 稳定）；
真机跑一遍三个模块产出 metrics/table；趋势图与数据库数值抽查一致。

## 6. 第三档：Time Machine 与动态拓扑（大胆做，但建立在真值上）

设计稿最炫的部分，用巡检数据诚实实现：

1. **Time Machine（按 run 回放）**：时间轴刻度 = 历史 run（不是连续秒级流）。
   拖动时间轴选中某次 run → 整个驾驶舱投影重建为该时刻状态
   （拓扑节点色、事件面板、详情全部切换）。底部常驻
   "查看历史数据：<时间> · TIME MACHINE MODE"横幅（设计稿同款）。
   实现：`/v1/history` + 新增"按时间点重建投影"查询（每节点取该时刻前最近一次
   target_result），Go 侧一次 SQL 可得。
2. **动态拓扑**：边的流动动画表达"最近一次巡检的链路状态"（正常=流动、
   WARN=变色、FAIL=断续闪烁），动画只编码**状态真值**，不编码伪造的速率；
   速率标签来自 inventory edge.label（静态标注）。
3. **事件率/统计条**：来自 run 与 anomaly 历史的真实计数（每小时事件数、
   异常频次），不显示"每秒速率"这种我们没有的数据。
4. **明确不做**：秒级实时监控流、任意毫秒级回放、伪造的吞吐数字。
   若未来要秒级指标，单独立项旁路 metrics 采集（node_exporter 类），
   不属于本方案。

验收：时间轴可选中任意历史 run 且投影重建正确（与 `/v1/history` 抽查一致）；
退出 Time Machine 回到实时；所有动画状态与真值一致；移动端时间轴可用。

## 7. 类型化详情与操作（贯穿各档）

- 节点类型 = 主组件（`components` 的第一个）→ 详情模板映射：
  openwrt（WAN/延迟/WireGuard/插件）、tplink（下联客户端表）、
  pve（VM 表）、dsm/fnos（存储）、k8s、ups 等。
- 操作按钮本期只做**链接型**：Open PVE（`https://<address>:8006`）、
  Terminal（`ssh://`）、各设备 Web 管理页——纯链接，零风险。
- 控制型操作一律等 P1 受控写操作设计获批后再做。

## 8. 每档的统一交付标准

1. `mise run build && mise run test` 全绿；动契约/存储时加 `go test ./...`；
   动容器/部署加 `mise run docker-smoke`。
2. 浏览器验证（桌面 1440px + 手机 390px 视口）：打开驾驶舱、选节点、看详情、
   触发巡检、（第三档）拖时间轴——每步留截图证据。
3. 真值自查清单：界面上每个数字都能指出数据来源（API 字段/契约行）；
   指不出来的不许上屏。
4. PR 描述含：修改范围、实际执行的验证、未验证项及原因。

## 9. 建议实施顺序

```
工程化（esbuild/JSX/样式层）
  → 第一档（拓扑+抽屉+事件面板+移动端）
  → 契约评审 → 第二档（metrics/table+分桶+趋势）
  → 第三档（Time Machine+动态拓扑）
```

每档独立可交付、可回滚；第一档不依赖任何后端改动。

## 10. 视觉基线与第一档信息架构

五张设计稿已经作为版本化视觉基线保存在
[`docs/assets/cockpit-reference/`](assets/cockpit-reference/)：

| 基线 | 页面/状态 | 第一档生产行为 |
|---|---|---|
| `overview-events.webp` | Overview 拓扑与事件面板 | 使用 inventory、overview 和 anomalies 真值 |
| `overview-node-detail.webp` | Overview 选中节点 | 使用 `/v1/nodes/{id}` 与只读 run 生命周期 |
| `network-traffic.webp` | Network 工作区 | 只展示 inventory 网络关系；指标区明确标记未采集 |
| `storage-topology.webp` | Storage 工作区 | 只展示结构化数据缺口，不从 rawOutput 猜测存储层级 |
| `time-machine.webp` | Time Machine | 第一档只展示真实 history run 刻度和能力说明，不重建历史投影 |

第一档开放 Overview、Nodes、Network、Storage；Time Machine 从 Overview 进入。设计稿中
没有对应页面的 Services、Virtualization、Containers、Automation、Alerts、Settings 暂时隐藏。
桌面使用左侧导航，手机使用底部导航；详情在桌面从右侧打开，在手机从底部打开。

视觉验收要求布局、比例、层级、色彩和交互高保真接近基线，但设备名、状态、数字和时间始终
服从真实数据。开发构建可使用带醒目 `DEMO DATA` 标记的固定 fixture 完成视觉复验；生产构建
不得包含 fixture 内容。

## 11. 第一档字段真值矩阵

| UI 字段 | 真值来源 | 缺失/失败行为 |
|---|---|---|
| OK/WARN/FAIL 数量 | `overview.counts` | Overview 不可用时不显示数量，展示 Collector 错误 |
| stale 数量 | `overview.nodes[].stale` 客户端计数 | 与状态分开显示，不把 stale 当作 OK |
| 活跃异常数 | `overview.anomalies.length` | Overview 不可用时显示未知，不显示 0 |
| 最后巡检时间 | `overview.nodes[].updatedAt` 最大值 | 全部为空时显示“无历史” |
| 运行/排队状态 | `overview.running`、`overview.queued`、`run-status` | 同步失败保留上次生命周期并显示重试错误 |
| 站点、节点、坐标 | `inventory.sites/nodes` | inventory 失败时拓扑不可用，节点列表仍可使用 overview |
| 节点状态 | `overview.nodes[].status/stale` | inventory 存在但 overview 缺失时显示“状态未知” |
| 链路与容量标签 | `inventory.edges[].kind/label` | 边保持中性色；label 不解释为实时吞吐 |
| 异常标题 | `anomaly.module/checkId` | 第一档不猜测缺失的可读 label |
| 异常持续时长 | 当前时间减 `anomaly.openedAt` | 非法时间显示“时间未知” |
| 节点详情 | `/v1/nodes/{id}` | 无最新结果显示“无有效历史” |
| check 明细 | `latest[].checks[]` | 缺失时引导查看 error/rawOutput |
| 原始输出 | `latest[].rawOutput` | 空值显示“未保留或未采集” |
| Network 指标 | 第二档 metrics 契约 | 第一档生产页面显示“未采集”，不得绘制曲线 |
| Storage 层级与 I/O | 第二档 table/metrics 契约 | 第一档生产页面显示契约缺口，不解析 rawOutput |
| 历史投影 | 第三档 `/v1/projections/{runId}` | Time Machine 点击 run 刻度重建该时刻 Overview；节点详情 at-time 未实施 |

## 12. 进度与完成门禁

Gitea 负责当前负责人、阻塞和 Issue 状态；长期复验证据保存在私有配置库，
不随本仓库发布。每个 Issue 的进度只按以下门禁计算：

| 进度 | 门禁 |
|---:|---|
| 10% | 需求、范围外内容和真值来源确认 |
| 50% | 实现完成 |
| 70% | 自动测试通过 |
| 90% | 1440×900 与 390×844 浏览器验证通过 |
| 100% | 独立复验、证据归档并合并 |

当前实施状态：

| Milestone | 状态 | 完成条件 |
|---|---|---|
| Cockpit M0 - 工程化 | 90% · 待独立复验 | esbuild/JSX、store、DEMO 门禁、浏览器验证与 docker-smoke 已通过；待 PR/独立复验 |
| Cockpit M1 - 真值驾驶舱 | 90% · 待真实环境核对 | 五图外壳、Overview/Nodes、双视口和错误状态已实现；待真实 Collector 逐字段核对与独立复验 |
| Cockpit M2 - Metrics/Table | 等待契约评审 | 契约、存储、API、生产者、真机数值抽查 |
| Cockpit M3 - Time Machine | 70% · 待浏览器验证 | 后端 `/v1/projections/{runId}` 与 Time Machine 页内 run 回放已实现；整舱模式替换、节点详情 at-time 与动态边真值来源待做 |

任何构建、测试、浏览器验证或真值抽查失败时，当前步骤不得标记完成，也不得进入部署流程。
