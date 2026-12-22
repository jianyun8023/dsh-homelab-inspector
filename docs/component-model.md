# 组件模型设计

状态：已全部实施。第 5 步的切换于 2026-12-22 完成，部署与验证记录保存在私有配置库。

## 背景

现在每类系统的知识散落在多处，新增或修改一类系统要同时改多个互不校验的表：

| 位置 | 按系统硬编码的内容 |
| --- | --- |
| `checks/<module>/check.sh`、README | 巡检脚本与说明 |
| `src/collector/inventorygen.ts` `MODULE_RENDERERS` | 目标清单格式 |
| `src/collector/executor.ts` `moduleEnvPrefixes` | 脚本可用的环境变量，TP-Link 凭据特例 |
| `src/collector/engine.ts` | 保护来源 provider 接线、Scrutiny 客户端特例 |
| `src/collector/sources/{protection,backups}.ts` | 各 provider 的远端命令与解析 |
| `src/collector/protection-params.ts` | 各 provider 的参数与对象格式 |
| `src/client/module-manifest.js`、`components/DeviceIcon.jsx` | 名称、图标、访问方式 |
| inventory `checks[]` | 哪些节点跑哪个模块、conf 路径 |

由此带来的正确性问题：

- 节点没有类型。图标、名称靠“它绑定了哪个巡检模块”反推，同一个字段既表示采集方法又表示设备类型。
- `protectionJobs[].source` 只是字符串，不校验它是否真的运行对应系统。例如把 `dsm-hyper` 的 source 写成路由器，校验能通过，采集时才失败。
- 各表之间没有一致性测试。只改了其中一处的新增，到运行时才暴露。

## 目标与非目标

目标：

1. 每类服务、中间件或系统定义为一个**组件**，在一处声明它的全部能力；执行器、生成器、校验、保护来源和界面都从组件注册表派生，不再各自维护表。
2. inventory 的节点和服务声明自己运行哪些组件。巡检绑定由组件推导，保护任务必须挂在声明了对应组件的节点上，违反时校验失败。
3. 正确性优先：校验失败显式报错，不按名称或地址猜测；不兼容旧格式，不在引擎里保留任何兼容层或迁移代码。

非目标：

- 不做运行时动态加载第三方组件。注册表在构建时固定，保持现有的脚本与命令白名单边界。
- 不引入任何写操作。

## 组件定义

每个组件由两部分组成，按边界拆开：

- **清单（manifest）**：纯数据，客户端与服务端共用。包含 id、名称、类别、图标、访问方式、可挂载位置、提供的保护 provider 及其名称。
- **采集实现**：只在服务端。包含巡检脚本、目标清单格式、环境变量白名单、凭据、保护 provider 的参数规格、远端命令和解析。

```ts
type ComponentKind = 'network' | 'hypervisor' | 'storage' | 'cluster' | 'middleware' | 'application' | 'telemetry'

interface ComponentManifest {
  id: string                        // 系统名；同时是巡检模块名、checks/<id>/ 目录名与 checkId 前缀
  label: string
  kind: ComponentKind
  icon: IconKey
  access: 'ssh' | 'kubectl' | 'http'
  attach: Array<'node' | 'service'>
  providers: Record<string, { label: string; category: ProtectionCategory }>
}

interface ComponentRuntime {
  manifest: ComponentManifest
  inspection?: {
    renderer: Renderer              // 目标清单格式
    env: string[]                   // 允许转发的环境变量前缀
    credentials?: CredentialRef[]   // 每次执行时解析并只注入本组件
  }
  providers: Record<string, ProviderRuntime>
}

interface ProviderRuntime {
  params: ParamSpec                 // 取代 protection-params.ts 的按 provider 规则
  objects: { pattern: RegExp; single?: boolean }
  schedule?: ScheduleRule
  collect(run: CommandRunner, job: ProtectionDefinition, params: Params, now: Date, signal?: AbortSignal): Promise<ProtectionObservation>
}
```

目录（第 2 步实施后）：

```text
checks/<component>/                 Shell 资产：check.sh、README、*.conf.example
web/packages/harness/src/registry/
  components.js                     组件清单：id、名称、徽标、图标键、访问方式；纯数据，客户端与服务端共用
  runtime.ts                        服务端声明：巡检设置（renderer、环境变量、凭据、辅助程序）与 provider 规则
  sources.ts                        provider 与采集实现的绑定，缺失或多出时构造即报错
web/packages/harness/src/collector/sources/
  protection.ts、backups.ts         采集实现；backups.ts 用一张 provider 表声明远端读取与解析
```

`runtime.ts` 只有声明和纯校验函数，inventory 校验可以直接导入而不牵连子进程或网络代码；采集实现体量大（PVE 任务日志、Kubernetes 元数据等），留在 `collector/sources/`，由 `sources.ts` 绑定。

`test/boundary.test.js` 约束客户端只能导入 `registry/components.js`，且该文件不导入任何模块；`test/registry.test.js` 检查清单、声明、`checks/` 目录、实现绑定与示例清单相互一致。

## 组件清单

组件 id 使用系统名。`checkId` 由脚本目录名拼成（`<组件>.<目标>.<检查键>`，见 `lib/check-jsonl.sh`），改名后前缀随之改变。这一版不兼容旧数据（见下文“不兼容与切换”），新安装从空库开始。

| 组件 id | 原模块名 | 名称 | 类别 | 访问 | 巡检 | 保护 provider |
| --- | --- | --- | --- | --- | --- | --- |
| `openwrt` | `openwrt` | OpenWrt | network | ssh | 有 | `openwrt-rclone` |
| `tplink` | `tplink` | TP-Link AP | network | http | 有 | – |
| `proxmox-ve` | `pve` | Proxmox VE | hypervisor | ssh | 有 | `proxmox-pbs` |
| `nut` | `ups` | NUT UPS | middleware | ssh | 有 | – |
| `fnos` | `fnos` | fnOS | storage | ssh | 有 | `fnos-image`、`fnos-remote` |
| `dsm` | `dsm` | Synology DSM | storage | ssh | 有 | `dsm-hyper`、`dsm-rsync`、`dsm-cloud` |
| `home-assistant` | `hass` | Home Assistant | application | ssh | 有 | `ha-backups` |
| `adguard-home` | `dns` | AdGuard Home | middleware | ssh | 有 | – |
| `nginx` | `gateway` | Nginx | middleware | ssh | 有 | – |
| `kubernetes` | `k8s` | Kubernetes（K3s） | cluster | kubectl | 有 | `k3s-etcd` |
| `argocd` | – | Argo CD | middleware | kubectl | – | `argocd` |
| `reflector` | – | Reflector | middleware | kubectl | – | `reflector` |
| `scrutiny` | `scrutiny` | Scrutiny | telemetry | http | 有 | `scrutiny`、`scrutiny-backup` |

provider 名保持现值，保护记录以 `jobId` 为键，不受组件改名影响。`documented-manual` 目前没有任务使用，迁移时删除。

### 不兼容与切换

这一版不兼容旧的 inventory 与数据库：

- 引擎只接受 inventory v3。读到其它 `schemaVersion` 时进入显式错误状态，不加载、不改写 workspace 中的文件。
- SQLite 重新从 schema v1 起编号，删除 v1→v6 的升级代码。数据目录里已有旧库（存在 `collector.db` 但 schema 不匹配）时，引擎报错并停止，不升级、不删除。旧历史留在移走备份的旧数据目录中，不导入新库；切换步骤见[运行手册](ops-deployment-backup-upgrade-rollback.md)的“从 NestWatch 旧版本切换”。
- 产品不附带 v2→v3 转换工具。切换由维护者一次性完成：新安装后，把原来维护的站点清单、忽略规则转换为 v3 并导入新 workspace，再用真实设备只读巡检核对。

## inventory schema v3

```yaml
schemaVersion: 3
nodes:
  - { id: lab-pve, name: 主站 PVE, site: main, address: 192.0.2.10, components: [proxmox-ve, nut], x: 120, y: 260 }
  - { id: k3s, name: K3s 集群, site: edge, address: 203.0.113.0/24, components: [kubernetes, argocd, reflector], x: 740, y: 400 }
  - { id: k3s-node-1, name: K3s 控制节点 1, site: edge, address: 203.0.113.11, components: [kubernetes], x: 620, y: 520 }
services:
  - { id: smart, name: Scrutiny, runsOn: k3s, components: [scrutiny], endpoints: [...] }
protectionJobs:
  - { jobId: dsm-hyper, provider: dsm-hyper, source: lab-dsm, ... }
```

规则：

- `components` 是有序列表，第一个是主组件，决定图标和名称；没有组件的节点（如普通 VM）显示为通用设备。组件 id 必须存在于注册表，挂载位置必须符合 `attach`（`scrutiny` 只能在服务上，其余只能在节点上），同一资源不能重复声明。
- 删除 `checks[]`。巡检目标由组件推导：组件有 `inspection` 时，目标为声明了它的节点和服务（先节点后服务，按出现顺序）；执行顺序按注册表顺序，不随 inventory 变化。conf 路径为 `checks/<组件>/<inspection.conf>`。推导结果以只读字段 `checks` 随 inventory 投影返回，不进入 canonical 与版本摘要。至少要有一个可巡检组件被声明。
- `services[].kind` 删除，服务的类型由组件表达。
- `protectionJobs[].source` 必须是节点，且声明了 provider 规则要求的组件（默认是 provider 所属组件；`scrutiny-backup` 要求 `kubernetes`；`scrutiny` 遥测的 source 可以是任意节点，target 必须是声明了 `scrutiny` 的服务）。source 节点不能用 `access` 覆盖身份，因为保护来源直接把 source 当作 SSH alias 或 kubectl context。
- `scrutiny` 遥测必须显式登记覆盖对象：硬盘 id 或 `host:<host_id>`；不再按主机名猜测 fnOS 硬盘。`host:` 对象匹配到至少一块硬盘即视为有数据。
- kubernetes 成员节点仍通过 `cluster-member` 边找到集群父节点；父节点与成员都要声明 `kubernetes`，现有生成器的约束不变。
- 根入口 `lib/check-modules.sh` 调用插件的 `inventory-gen.js --modules`，与引擎使用同一套解析、校验与推导，不再维护单独的 shell 解析器。

v2 不再受支持，转换方式见上文“不兼容与切换”。驾驶舱配置页的“巡检绑定”分区改为在节点和服务上编辑 `components`；AI 草稿的 persona 同步改为 v3。

## 执行契约

组件脚本在宿主内执行。下面的约束由执行器统一保证，并有测试覆盖。

**信号处置**：脚本启动时 SIGPIPE、SIGXFSZ 必须是默认处置。根因已查明：

- Node 启动时会把 SIGPIPE 和 SIGXFSZ 设为忽略。
- DSH `dsh-subprocess-local` 在有用户 systemd 的 Linux 上走原生托管路径，由 Node runner 直接 `execve` 脚本。被忽略的信号处置在 `execve` 后会保留，所以脚本继承了 `SigIgn: 0x1001000`。
- 在没有 systemd 的 Linux 环境（例如当时的生产容器，容器部署现已删除）和 macOS 上，它回退到 `child_process.spawn`。libuv 会重置处置，所以不受影响。
- GitHub Actions runner 有 systemd，命中了原生路径：`yes a | head` 在 `head` 退出后没有被 SIGPIPE 终止，而是写出 `yes: standard output: Broken pipe`。
- 巡检脚本里有 39 处 `cmd | head`、`| grep -q` 这类会提前关闭管道的写法，在这种环境下都会产生同样的噪音，长时间运行的上游进程也不会被及时终止。

修复：

- 根本修复在 DSH，`execve` 之前应恢复默认处置。已报告上游：[deepseek-harness#16300](https://github.com/deepseek-ai/deepseek-harness/discussions/16300)。上游修复发布并升级依赖后，删除本仓库这一侧的启动包装。
- 本仓库这一侧：执行器无法得知 DSH 选择了哪条路径，所以在 Linux 上一律用 `env --default-signal=PIPE,XFSZ` 启动脚本（GNU coreutils 8.31 起支持，CI 满足；在 Linux 上运行 DSH 的宿主也需满足，macOS 上的 DSH Desktop 不经过这层包装），并新增契约测试。测试通过真实宿主 provider 运行脚本、读取 `/proc/self/status`，断言 SIGPIPE、SIGXFSZ 未被忽略。截断测试保持原样，它测的就是这条契约。

**环境变量与凭据**：环境变量与凭据只按组件运行时声明转发，取代现在按脚本目录名匹配的 `moduleEnvPrefixes` 和 TP-Link 特例。

## 一致性测试

注册表测试逐个组件断言：

- 有 `inspection` 的组件，`checks/<id>/check.sh` 存在且可执行，README 存在。
- renderer 在生成器白名单中；provider 名全局唯一。
- 每个 provider 有参数规格和解析实现，并有 `test/components/<id>.test.js` 覆盖：注入值被拒、值只经位置参数传入、来源输出格式错误时显式报错。
- 示例清单覆盖每个组件至少一次。

## 实施步骤

每步独立可验证，每步结束都跑 `verify-ci`，涉及界面的步骤加跑 `test-ui`。

1. 执行契约：加入信号处置修复与契约测试，CI 恢复绿色。
2. 注册表：新增 `components/`，把执行器、生成器、保护来源、参数校验和客户端清单改为从注册表派生。inventory 仍是 v2，行为不变，旧表全部删除。
3. 组件改名与 schema v3：`checks/` 目录改名、SQLite schema 重新编号并删除旧迁移、inventory 校验与生成器、示例清单、测试与文档；provider 与 source 的组件约束生效。
4. 界面：图标、名称、搜索、拓扑与 DNS 页按 `components` 展示，配置页编辑 `components`；`modules` 只表示推导出的巡检绑定，用于巡检结果与模块选择。
5. 切换：把私有配置库中的真实清单和忽略规则转换为 v3，导入新安装的 workspace，用真实设备只读对拍，确认巡检与保护结果与转换前一致。

## 已确认的决定

- 不兼容旧版本：引擎只接受 inventory v3 与新的数据库 schema，不附带迁移代码；新安装后由维护者转换并导入原有配置。
- 组件 id 改用系统名；旧历史不导入新库。
- SIGPIPE 已报告 DSH 上游，本仓库先在执行器里保证契约。
