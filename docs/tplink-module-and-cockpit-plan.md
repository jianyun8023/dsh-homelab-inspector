# TP-LINK 采集模块与驾驶舱拓扑演进实施文档

> 本文档是交给实施者（人或 AI）的完整交接材料，包含已实机验证的事实、改动清单、
> 约束和验收标准。实施时以仓库当前源码为准复核文中行号（行号可能漂移，符号名不会）。
>
> 历史说明：文中的 Go 采集器、collector 镜像与 Compose 部署均已删除。TP-Link 采集现在由插件内的
> `scripts/tplink-collector.js` 完成，插件只在 DSH 宿主中运行；当前做法见
> [checks/tplink/README.md](../checks/tplink/README.md) 与
> [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

## 1. 目标

1. 新建 `checks/tplink/` 巡检模块：通过 TP-LINK 本地 Web API 采集 AP（示例中为 `lab-ap`）
   的下联客户端列表与设备信息，纳入现有巡检体系。
2. 更新 inventory 拓扑：主站链路反映物理结构
   `OpenWrt —(2.5G)— TP-LINK AP —(10G)— PVE`，edge 增加速率标签。
3. 为后续驾驶舱 UI 演进（拓扑图、节点钻取、类型化详情）打好数据基础。

## 2. 已实机验证的事实（实施前探测，勿重复劳动）

### 2.1 设备与可达性

| 设备 | 地址 | 工作模式 | 认证 |
|---|---|---|---|
| TP-LINK AP（较新固件，Wi-Fi 7） | 管理地址见 inventory（示例 `lab-ap` 为 192.0.2.3） | AP/桥接 | `TPLinkXDRClient` AUTH_OK |
| TP-LINK AP（较老固件） | 管理地址见 inventory | AP/桥接 | `TPLinkXDRClient` AUTH_OK |

探测覆盖了新、老两代固件；示例 inventory 只登记一台 AP。

- 探测设备的 SSH 端口 22 虽开，但密钥交换阶段直接断开——**原厂固件无可用 SSH**，
  唯一采集通道是本地 Web API（`http://<ip>/`，JSON-RPC 风格 `method: get/do`）。
- 采集已迁移至 Go 标准库（`internal/tplink/`），协议兼容性直接实现，不再依赖
  tplinkrouterc6u 等第三方 Python 库。

### 2.2 可采集字段（`hosts_info.host_info` 表，实测原始字段）

- 较新固件（字段全）：`mac, ip, ipv6, hostname, ssid, type(0=有线/1=无线),
  wifi_mode(0=2.4G/1=5G), phy_mode(6≈Wi-Fi 7), connect_time(在线时长秒),
  parent_mac(MESH 归属), blocked, terminal_brand/terminal_type/terminal_os/terminal_model
  (设备指纹编码), up_speed/down_speed(恒 0), up_limit/down_limit, is_mesh, mlo_mode`。
- 较老固件：上述子集，无 `connect_time` 和 `terminal_*`，但有 `online`(0/1)。
- 客户端数量是动态值，不要硬编码具体数量。
- 采集器已从 Python + tplinkrouterc6u 迁移至纯 Go 标准库实现（`internal/tplink/` +
  `cmd/tplink-collector`），认证和响应 JSON 均自行解析，不依赖第三方库。

### 2.3 AP 模式固件不开放的数据（候选表全部返回 -40101，已实测）

信号强度、协商速率（tx/rx rate）、CPU/内存、以太网端口协商速率（2.5G/10G 链路状态）、
逐客户端实时上下行速率（恒 0）。**这些字段 UI 上只能显示"AP 模式不提供"，禁止伪造。**
要拿到只有刷 debug 固件开 SSH 一条路，已明确不做（不动生产网络设备）。

### 2.4 接口怪癖

- TP-LINK Web 管理**同时只允许 1 个登录会话**：每次采集必须 authorize → 取数 →
  logout 快速完成；登录冲突返回 401。
- logout 可能返回错误码 -40401（会话已失效），属正常现象，**采集脚本要容忍，
  登出失败不算采集失败**。
- 不要做高频轮询，沿用现有小时级调度。

## 3. 改动清单

### 3.1 新模块 `checks/tplink/`（自包含，照 `checks/adguard-home/check.sh` 模式）

```
checks/tplink/
├── check.sh        # bash 3.2 外壳，调用 Go 采集器
├── hosts.conf      # TAB 三列：<target>\t<位置/备注>\t<管理地址>
└── README.md
```

`hosts.conf`：

```
lab-ap	主站无线 AP (AP 模式)	192.0.2.3
```

（Go 侧 `readTargets` 只取首列，第三列地址安全。）

Go 采集器 `cmd/tplink-collector`（纯标准库，无第三方 Go 模块）要求：

- 只读：probe → login → 单次组合 get（device_info + host_info + network + wireless +
  `guest_2g`） → logout（失败仅警告）。
- 密码从环境变量 `NESTWATCH_TPLINK_PASSWORD` 读，缺失即报错退出非零。
- 输出 `KEY=VALUE`（`MODEL/HW/FW/CLIENTS_TOTAL/WIRED/WIFI_2G/WIFI_5G/GUEST/UNKNOWN`），
  版本化安全信息段 `INFO_V1\t<key>\t<value>`（设备、网络、无线和访客配置摘要），
  客户端可选详情段 `CLIENT_DETAIL_V1\t<mac>\t<key=value>...`（不含实时速率和凭据），
  每台客户端一行
  `CLIENT=<mac>\t<ip>\t<hostname>\t<wired|2.4G|5G|guest>\t<connect_time或->\t<指纹或->`，
  结尾 `COLLECT_DONE=1`（沿用远端采集脚本同一约定）。
- 认证失败 / 超时 / HTTP 非 200 → stderr 明确错误 + 退出非零。

`check.sh` 要求（遵守 AGENTS.md 巡检契约）：

- bash 3.2 兼容（禁关联数组）、2 空格缩进、snake_case。
- `--format=jsonl` 走 `lib/check-jsonl.sh` 适配器；文本模式用
  `lib/check-output.sh` 的 `nestwatch_mark`。
- 本模块**不走 ssh**：本地执行 Go 采集器。优先用 `/usr/local/bin/nestwatch-tplink`
  （容器内预编译二进制），不存在则回退 `go run ./cmd/tplink-collector`（开发机）。
- check 项（只有可执行处理的条件才告警）：
  - `api`：管理面可达 + 认证成功；失败 `mark 2 "api" "...失败/不可达..."`
    （message 措辞须命中 `lib/check-jsonl.sh` 的 `api` + `无法|失败|异常|不可达`
    规则，使其归类为 `collector_error`）。
  - `clients`：`mark 0`，message 如 `N 台 (有线 X / 2.4G Y / 5G Z)`（客户端数量为动态值）；
    客户端清单逐台打 dim 行（进 rawOutput/notes，供后续 UI 消费）。
  - `firmware`：dim 信息行（型号 + 固件版本），不告警。
  - 缺 `NESTWATCH_TPLINK_PASSWORD` → `mark 2 "api" "缺少凭据配置 NESTWATCH_TPLINK_PASSWORD"`。
- 支持目标参数过滤（`./checks/tplink/check.sh lab-ap`），退出码 0/1/2 语义不变。

### 3.2 根 `check.sh` 与 `Makefile`

- `check.sh` 的 `MODULES` 列表末尾加 `tplink`。
- `Makefile` 加 `tplink-check` target，并更新 `.PHONY`。

### 3.3 inventory

- 新节点（x/y 供拓扑图使用，AP 放 openwrt(120,120) 与 pve(120,260) 之间）：
  ```yaml
  - { id: lab-ap, name: 主站无线 AP, site: main, address: 192.0.2.3, x: 120, y: 190 }
  ```
- 主站 edge 重连（替换现有 `lab-router → lab-pve`）：
  ```yaml
  - { from: lab-router, to: lab-ap, kind: lan, label: 2.5GbE }
  - { from: lab-ap, to: lab-pve, kind: lan, label: 10GbE }
  ```
- 组件声明（巡检目标由此推导）：
  ```yaml
  - { id: lab-ap, name: 主站无线 AP, site: main, address: 192.0.2.3, components: [tplink], x: 120, y: 190 }
  ```

### 3.4 Go：Edge 加 `label`

- `internal/model/types.go` `Edge` 结构体加
  `Label string \`yaml:"label" json:"label,omitempty"\``。
- 确认 `internal/inventory` 校验与 `/v1/inventory` 输出透传该字段；补/改单测。
- 不改 projection，不动 JSONL 契约。

### 3.5 部署（当时的 collector Dockerfile 与 Compose 文件，均已删除）

- Dockerfile：
  - 多阶段构建编译 Go 二进制 `nestwatch-tplink`，`COPY checks ./checks`；
  - 不再需要 Python、uv 或 tplinkrouterc6u——采集器为纯 Go 标准库；
  - 保持非 root、只读根文件系统等现有安全约束不变。
- compose `collector.environment` 加
  `NESTWATCH_TPLINK_PASSWORD: ${NESTWATCH_TPLINK_PASSWORD:-}`（缺省时模块报
  "缺少凭据" FAIL——这是真值语义，正确行为）。
- 密码只允许通过部署环境的 env/env_file（不进 git）注入，文档说明，不提交。

### 3.6 文档同步

- `AGENTS.md`：项目结构加 `checks/tplink/`；模块数 11→12；语言边界段补充
  "Go 负责 Collector 和本地 HTTP API 采集（tplink 为先例），远端采集仍是 POSIX sh"。
- 根 `README.md` 若有模块清单则同步。
- `checks/tplink/README.md`：采集路径、凭据注入、AP 模式数据边界、单会话限制。

## 4. 明确不做（本期范围外）

- JSONL `table` 数据契约扩展、UI 拓扑图/详情抽屉——下一阶段；本期客户端清单只进
  rawOutput/dim 行。
- openwrt 模块加 dhcp.leases 采集——tplink 的 hosts_info 已覆盖且维度更全，
  避免双真值源。
- 信号/速率/CPU/内存/端口协商速率（固件不开放）；任何写操作（生产链路保持只读）。

## 5. 验收标准

1. `bash -n checks/tplink/check.sh check.sh` 通过。
2. 真机验证（密码由操作者以 env 提供，**不得进入对话记录和仓库**）：
   - `./checks/tplink/check.sh` 文本模式全部目标全绿；
   - `./checks/tplink/check.sh --format=jsonl` 输出稳定 checkId
     （`tplink.lab-ap.api` 等）、客户端清单、退出码一致；
   - `./checks/tplink/check.sh lab-ap` 单目标正常。
3. 失败路径：错误密码 → FAIL（认证）；不可达地址 → FAIL；unset 密码 → FAIL（缺凭据）。
4. 根 `./check.sh`：tplink FAIL 不阻塞其它模块。
5. `go test ./...`（Edge label 相关）通过。
6. `mise run build && mise run test` 通过。
7. 当时的容器冒烟通过（Dockerfile/Compose 有变更；容器部署现已删除）。
8. `git status` 无任何凭据文件。

## 6. 后续 UI 演进上下文（供下阶段参考，本期不实施）

驾驶舱 UI 设计目标分三档（已与维护者确认方向）：

- **第一档（数据已就绪）**：拓扑图（`/v1/inventory` 的 x/y + edges + label）、
  站点分组、异常列表渲染（overview 已返回 anomalies 但 UI 未消费）、
  节点详情抽屉、移动端底部抽屉。
- **第二档（需契约扩展）**：check 事件加结构化 `metrics`（数值+单位）与
  `table`（列表数据，客户端清单是其首个消费者）两种数据种类；
  服务端分桶时序 → 趋势图/火花线；tplink 模块的 CLIENT 行届时迁入 table。
- **第三档（明确不做或单独立项）**：秒级实时监控、Time Machine 任意时刻回放——
  超出"巡检制"架构，UI 一律降级为"最近一次巡检结果 + 数据时间标注"。
- 类型化详情方向：按节点主模块选详情模板（OpenWrt 看 WAN/WireGuard、
  TP-LINK 看下联客户端、PVE 看 VM 清单）；PVE 的"更多操作"本期只允许
  链接型（Open PVE / Terminal），控制型操作属 P1 受控写操作设计，未授权。
- 真值红线：任何界面只展示真实采集结果，禁止伪造"正常"；AP 模式不提供的字段
  显示"AP 模式不提供"。
