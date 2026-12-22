# tplink/ - TP-LINK AP 只读巡检

通过 TP-LINK 本地 Web API 巡检 AP，不使用 SSH，也不经过 TP-LINK 云端。

| 目标 | 位置 / 设备 | 管理地址 |
| --- | --- | --- |
| `lab-ap` | 主站 TP-LINK AP（AP 模式，示例） | `192.0.2.3` |

目标由 inventory 的 `checks[tplink].targets` 生成到 `hosts.conf`（不入库），格式为
`<target>\t<位置/备注>\t<管理地址>`，管理地址取节点的 `address`。

## 凭据与运行方式

所有 AP 共用 DSH 托管凭据 `NESTWATCH_TPLINK_PASSWORD`。每次巡检时插件通过
`ctx.credentials.resolve` 读取当前值，只注入 TP-Link 脚本的子进程环境。未设置托管值时，DSH 可回退到
同名环境变量。直接运行仓库脚本不会访问 DSH 凭据库，以下示例仅用于单独验证脚本。

```sh
NESTWATCH_TPLINK_PASSWORD='...' ./checks/tplink/check.sh
NESTWATCH_TPLINK_PASSWORD='...' ./checks/tplink/check.sh lab-ap
NESTWATCH_TPLINK_PASSWORD='...' ./checks/tplink/check.sh --format=jsonl
```

采集器是插件内 TS 实现 `web/packages/harness/scripts/tplink-collector.js`（源码
`src/collector/sources/tplink.ts`），随 `mise run build` 生成 `lib/collector` 后可用。
插件执行时固定使用包内 CLI，忽略外部 `NESTWATCH_TPLINK_COLLECTOR`。只有直接运行仓库脚本时才可用该变量注入测试夹具。
可用 `NESTWATCH_TPLINK_TIMEOUT` 覆盖默认 10 秒请求超时。

## 认证流程

```text
probe get_encrypt_info
  -> modern: MD5(password + ":" + nonce), encrypt_type="3"
  -> legacy (probe 失败或无 nonce): XOR + LUT 编码
-> 单次组合 get (device_info + host_info + network + wireless + guest_2g)
-> logout
```

较新的 7DR 系列固件使用 MD5 nonce 认证；较老的固件（如部分 XDR 系列）使用
TP-Link 的 `_security_encode` 算法。认证流程自动探测，无需手动选择。

## 客户端分类

| type | wifi_mode | 分类 |
| --- | --- | --- |
| 0 | * | wired |
| 1 | 0 | 2.4G |
| 1 | 1 | 5G |
| 2 | * | guest（访客 WiFi） |
| 其他 | * | unknown(type=…,wifi_mode=…) |

`type=2` 为访客 WiFi，归入 GUEST 统计，不导致目标 FAIL。输出强制满足：
`CLIENTS_TOTAL == WIRED + WIFI_2G + WIFI_5G + GUEST + UNKNOWN`。

## 数据与告警边界

- `api`：管理面可达且认证成功；认证、超时、非 2xx、API 错误码或响应结构异常均为 FAIL。
- `clients`：只展示在线客户端总数及有线、2.4G、5G、访客、未知分类；客户端原始清单作为 dim/note 进入原始输出。
- `firmware`：型号、硬件版本和固件版本仅作信息展示，不根据版本号告警。
- `INFO_V1`：设备名、LAN 配置、无线配置和访客 WiFi 摘要，仅包含白名单安全字段，
  不包含密码/token/cookie/stok/UUID；AP 模式的 `network.wan.*` 原始字段不进入展示。
- 无线 `channel`/`bandwidth`/`mode`/`power`/`isolate` 等字段保留设备原始枚举值，
  不据此生成健康告警；固件未开放的信号强度、协商速率、CPU、内存和端口速率不采集也不推测。
- `CLIENT_DETAIL_V1`：客户端 IPv6、SSID、父节点 MAC、online/blocked/is_mesh、phy_mode、
  上下行限速等可选详情；不含实时速率、`mlo_mode` 或任何凭据。
- 客户端的 `mlo_mode`（常空）和 `up_speed`/`down_speed`（恒为 0）不解释为真实健康指标。

TP-LINK Web 管理面只允许一个会话。采集器固定执行 `probe -> login -> 单次组合 get -> logout`，
成功或失败都会尽快释放会话。已知部分固件 logout 返回 `-40401`；该返回只记警告，不改变
本次已完成采集的状态。模块只读，不调用任何配置或重启接口。
