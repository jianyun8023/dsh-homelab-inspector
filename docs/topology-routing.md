# 拓扑布线需求与技术方案

## 需求与验收口径

拓扑用于追踪设备、链路与宿主关系。不能靠删除边、合并成公共线束、遮住标签或穿过卡片来降低视觉复杂度。

| 需求 | 约束与验证 |
| --- | --- |
| 连接完整 | inventory 非 virtual 边逐条绘制；只有 `virtual` 宿主—来宾关系通过机箱包含表达，`cluster-member`、`storage`、`ingress` 等语义边保持可见。起终点必须落在对应设备边界。 |
| 共线分离 | 不同边不得共用有长度的平行线段；寻路中预留 6 个画布单位的平行间距。进线和出线统一分配连接点。 |
| 避开内容 | 卡片与机箱标题为障碍；机箱内空白通道允许通往来宾，不能穿过其他来宾或标题。 |
| 交叉语义 | 密集非平面图不要求零交叉。单点交叉与共线重叠分别检查；交叉留白表示跨线，不表示设备连接或分支。 |
| 标签可读 | 标签不遮住卡片、其他标签或其他线路；优先贴在线段上，空间不足时使用短引线。无可用位置的标签先预留空间再寻路。 |
| 按密度留空间 | 基于跨行、跨列的站内线路数量增加通道宽度，保留 inventory 的站点、相对列与上下顺序。不会回写 inventory 坐标。 |
| 交互稳定 | 悬停、选择、平移和缩放不改变线路几何或重建节点；手机初始与复位对准首个站点，保持至少 44px 节点触控高度，可平移查看其他站点。 |
| 失败可辨识 | 找不到路径或标签位置时明确显示布局失败，设备卡仍保留；不能把缺失的线路当作拓扑完整。 |
| 状态真实 | 布线不修改健康、stale、runId 等投影信息。独立结构验收不连接 Collector，节点状态显示未知。 |

## 选型与迁移

保留 React Flow 的渲染、缩放、平移、节点选中和悬停交互，迁移寻路层。

| 方案 | 结论 |
| --- | --- |
| 修正 `reactflow-edge-routing@0.1.13` 的参数与端口适配 | 原实现把 hook 参数传给 `RoutingEngine.routeAll`，间距参数未生效；边上的 handle ID 也没有决定引擎出线方向。修正后普通图可改善，但 6 节点 / 30 条双向边的案例在扩大通道后仍出现 4 组共线重叠。不能把软性分离策略作为验收保证。 |
| ELK Layered | 支持层次节点、端口、边标签及计算后的边段，适合进一步采用全自动布局。本次需要保留现有站点与机箱展示方式，决定不同时迁移整体布局。没有对 ELK 做本地效果或性能对比，不据此判断其能力不足。 |
| 受约束的正交 A* | 本次采用。障碍、端点出口与已占用平行通道作为硬约束；转弯和单点交叉计入代价。算法维护成本由本仓库承担，用完整 inventory 和压力案例持续验证。 |

ELK 能力参考：[官方图结构说明](https://github.com/kieler/elkjs/blob/master/_autodocs/api-reference/graph-structure.md)、[官方层次图示例](https://github.com/kieler/elkjs/blob/master/test/examples/test-browser-draw2.html)。

实现分层：

- `web/packages/harness/src/client/topology-model.js`：机箱尺寸、节点碰撞消解、按线路密度分配行列通道。
- `web/packages/harness/src/client/topology-routing.js`：绝对坐标、端口分配、标签位置及交叉留白。
- `web/packages/harness/src/client/topology-pathfinder.js`：压缩坐标网格、A*、卡片和出口保护、通道占用、圆角路径。
- `web/packages/harness/src/client/components/Topology.jsx`：消费路由结果并渲染，不处理寻路细节。

标签先在已有路径上寻找空位。只有找不到空位的标签才加入优先集合，先为它们布线并预留标签区域，再绕开这些区域处理其他边。每轮必须增加一个优先标签，否则报告失败；不会无限尝试。算法保证的是本次搜索的几何约束，不保证全图全局最短、零交叉或任意规模下都能成功布局。

## 案例与本地验证

`scripts/topology-acceptance.js` 直接渲染实际 Topology 组件；完整案例每次读取仓库根的 `inventory.yaml`（本地站点清单，被 `.gitignore` 忽略；可从 `inventory.example.yaml` 复制），避免小演示图或过期副本掩盖新增链路。

| 案例 | 节点 / 可见边 | 主要压力 |
| --- | --- | --- |
| 当前 inventory | 随 inventory 变化 | 多站点、虚拟来宾、K3S 成员、存储/入口依赖、DNS 和 WireGuard 的实际结构 |
| 24 路分叉 | 25 / 24 | 高连接度出口、多行叶子、24 个标签 |
| 双向全连接 | 6 / 30 | 多源多目标、反向边、密集交叉 |
| 18 个机箱来宾 | 22 / 4，另含 18 个包含关系 | 六行来宾、机箱内外连接、标题避让 |
| 长标签 | 4 / 4 | 中文、英文、容量和隧道说明混排 |
| 平行链路与自环 | 2 / 5 | 相同端点的两条 LAN、WireGuard、DNS，以及自环；边 ID 不得相互覆盖 |
| 不均衡站点 | 11 / 11 | 两列四层、跨站点依赖、狭窄标签通道 |
| 缺失端点 | 1 / 0（输入含一条不可绘制边） | 明确报错、保留节点、不绘制虚构连线 |

每组覆盖 1626×1100 桌面和 390×844 手机。检查节点及边数量、SVG 路径、穿卡、共线、标签遮挡、缩放和平移稳定性；输出每组截图供视觉复核。算法级测试另检查正交性、准确端点、重复输入的确定性以及不修改 inventory。

```bash
# 仅运行完整 inventory 与全部压力案例，无设备采集
mise run test-topology

# 只复核一个案例
NESTWATCH_TOPOLOGY_CASE=bidirectional-mesh mise run test-topology

# 可改变截图输出目录；默认 /tmp/nestwatch-ui-evidence
NESTWATCH_UI_EVIDENCE_DIR=/tmp/nestwatch-topology-review mise run test-topology

# 仓库要求的完整验证
mise run build
mise run test
mise run test-ui
```

2026-09-07 本地已通过 `mise run build`、`mise run test` 和 `mise run test-ui`：Go、JSONL 与入口测试通过，Harness 81 项测试通过；上述 8 组输入的桌面/手机共 16 组浏览器检查通过，既有驾驶舱交互和数据缺失验收通过。已复核当前 inventory、双向密集图和多链路/自环截图，测试结束后恢复生产 Browser Bundle。

这些结果证明本地布局与浏览器行为，不代表 Homelab 当前采集状态，也不包含生产部署。大于这些案例的规模仍需单独评估布线时间和视觉可读性。
