# DSH Desktop 部署、备份、升级与回滚

本文是 NestWatch 插件 `dsh-homelab-inspector` 在 DSH Desktop 上安装、配置、备份、升级与回滚的人工
操作手册。插件只在 DSH 宿主进程中运行，采集引擎随插件加载；没有容器、镜像或独立的采集服务。
本文不授予运行态 Agent Shell、文件编辑、重启、恢复或配置写入能力。

文中路径按默认 `DSH_HOME`（`~/.dsh`）书写，安装包写作 `<tgz>`，示例地址使用 `example.com`。
真实站点清单、`.env` 与执行记录保存在私有配置库，不随本仓库发布。

本文只描述流程，不是执行记录。“备份成功”“恢复成功”“升级成功”都要求新的执行证据；文件存在、
应用能打开或界面显示一行状态，都不能替代恢复验证或真实巡检。

## 1. 运行形态与边界

```text
DSH Desktop（desktop profile）
  -> 插件 bundle dsh-homelab-inspector：驾驶舱、Typert 网关、homelab-readonly preset
  -> CollectorEngine（宿主进程内）：调度、队列、SQLite、投影、来源采集
  -> workspace 中的白名单巡检脚本 checks/<组件>/check.sh 与固定的保护来源命令
  -> 当前用户的 ssh / kubectl 配置，以及设备 HTTP API
```

- 生产就是 DSH Desktop 的 `desktop` profile。开发用 `mise run dev`（`cordis.dev.yml`，见
  [web/README.md](../web/README.md)）。同一个安装包也可以装进 DSH Web 的 `web` profile（第 3.3 节）。
- 采集引擎以当前登录用户的身份运行，读取该用户的 `~/.ssh` 与 kubeconfig。子进程只执行插件内
  固定的脚本和命令，参数来自校验过的 inventory；子进程能力不暴露为 Remote 或模型工具。完整条款见
  [AGENTS.md](../AGENTS.md) 的“宿主边界”。
- 只读边界来自插件 bundle 中的 `homelab-readonly` preset：只有 persona、仅搜索的 Web
  （`web_search` 开启、`web_fetch` 关闭）和 Homelab 只读工具，没有 Shell、文件、编辑、Web Fetch、
  子 Agent 或后台作业。`homelab-config-draft` preset 只有 persona。
- 这不是整机锁定。用户 profile 里的其它 preset 仍有完整工具，做 Homelab 运维时要在会话中选择
  `homelab-readonly`。旧的“生产 profile 逐行禁用工具、隐藏其它 preset”已随容器部署删除。
- 驾驶舱“巡检配置”的保存和异常确认是 NestWatch 内部状态更新，不是设备写操作。

## 2. 前置条件

- 已安装 DSH Desktop，版本满足插件声明的 `engines.dsh`（当前为 `>=0.4.0-rc.1`，以
  `web/packages/harness/package.json` 为准）。
- 宿主机提供巡检脚本用到的命令行工具：`bash`、`ssh`、`kubectl`、`jq`、`curl`、`dig`，以及 TP-Link
  采集 CLI 使用的 `node`。它们必须能在 DSH 宿主进程的 PATH 中找到。安装后手动触发一次巡检，确认结果
  里没有找不到命令一类的执行错误。
- SSH 使用当前用户 `~/.ssh/config` 中的 alias 和 `~/.ssh/known_hosts`。巡检脚本与保护来源固定带
  `BatchMode=yes` 和 `StrictHostKeyChecking=yes`：不会提示输入口令，也不会自动接受新的主机密钥。
  首次使用前在终端里对每个 alias 执行一次 `ssh <alias> true`，人工核对主机密钥；私钥必须能非交互使用。
  不要为了让巡检通过而关闭主机密钥校验。
- kubectl 使用当前用户的 kubeconfig（设置了 `KUBECONFIG` 时以它为准）。inventory 引用的 SSH alias
  与 kubectl context 都必须在当前用户的配置中存在。

## 3. 构建与安装

### 3.1 安装包来源

npm 包 `dsh-homelab-inspector`、GitHub Release 附件和本地打包产物是同一种 tgz：推送 `v*` 标签后，
Release 工作流跑完 CI 门禁，用 `mise run package` 打包并检查，再把这个文件发布到 npm 和 GitHub Release。
只有按 npm 包名安装的插件，DSH 才会在插件页提示更新。

本地打包在仓库根目录执行：

```sh
mise run build
mise run package
```

产物为 `web/dist/dsh-homelab-inspector-<version>.tgz`，包含 `lib/`、`resources/`（示例清单、
`check.sh`、`lib/`、`checks/`）、`scripts/tplink-collector.js`、`cordis.bundle.yml`、README 与 LICENSE。
包内只有示例清单，不含任何 `.conf`；`scripts/check-package.js` 会检查这一点以及入口文件、依赖声明和
`engines.dsh`。安装到生产前先通过第 5.1 节的门禁，并保留上一版 tgz 用于回滚。

### 3.2 安装到 DSH Desktop

1. 完全退出 DSH Desktop（退出应用，不只是关闭窗口）。
2. 用应用自带的 CLI 从 npm 安装（需要固定版本时写 `dsh-homelab-inspector@<version>`）：

   ```sh
   "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-homelab-inspector
   ```

   离线或验证未发布的构建时，把包名换成 tgz 的绝对路径。从 tgz 安装的插件没有应用内更新。
3. 重新打开应用。

也可以不用 CLI，在应用的 设置 → 插件 → 添加插件 中输入包名或选择 tarball。pnpm 默认要等新版本
发布满一天才安装它（`minimumReleaseAge`）。

CLI 安装时会读取 profile 中的全部插件。如果 profile 里有链接到受 macOS 隐私保护目录（例如“文稿”）的
本地插件，运行 CLI 的终端需要先在 系统设置 → 隐私与安全性 → 文件与文件夹 中获得对应访问权限，否则
会报 `EPERM` 并中止。中止时 profile 不变。

### 3.3 安装到 DSH Web

```sh
dsh plugin --profile web add <tgz>
```

DSH Web 的 token 登录见 [web/README.md](../web/README.md)。本仓库不提供 LAN 或公网入口方案：非
localhost 的 HTTP 源不是浏览器安全上下文，dsh 连接握手会失败。任何对外入口都要先完成 TLS 与认证设计。

### 3.4 首次启动

- 引擎在 `~/.dsh/nestwatch/` 下建立 `collector.db` 与 `workspace/`，并用包内示例清单初始化
  `workspace/inventory.yaml`。示例目标是虚构的，改成真实站点之前，后台巡检对它们会报采集失败。
  不想留下这些记录，可以在首次启动前把真实清单放进 `workspace/`（第 4.1 节），或先关闭后台采集（第 4.2 节）。
- 之后在驾驶舱“巡检配置”页编辑清单。保存时校验、原子写入、重生成 `checks/*/*.conf` 并热重载，
  无效配置不落盘。也可以直接修改 `workspace/inventory.yaml`，改完重启应用生效。
- 在 设置 → NestWatch 查看引擎状态：`state` 为 `ready`，数据目录与 inventory 路径正确，inventory 摘要
  （version/digest、节点、目标、模块数）与预期一致，没有引擎错误。

### 3.5 从 @homelab/harness 切换

0.5.0 及以前的安装包名为 `@homelab/harness`，0.5.1 起为 `dsh-homelab-inspector`。两个包注册同一个
插件行 `homelab-harness` 和同一个 Remote，不能同时安装；DSH 也不会把不同名字的包当作升级。

1. 按第 6 节备份，并完全退出 DSH Desktop。
2. 移除旧包，再从 npm 安装新包：

   ```sh
   dsh="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
   "$dsh" plugin --profile desktop remove @homelab/harness
   "$dsh" plugin --profile desktop add dsh-homelab-inspector
   ```

3. 打开应用，按第 5.3 节核对。

数据目录 `~/.dsh/nestwatch`、`collector.db`、`workspace/` 与插件行 id `homelab-harness` 都不变，引擎
沿用原有清单、历史和人工确认；profile `cordis.patch.yml` 中按 `homelab-harness` 写的覆盖继续生效。
旧包声明 `engines.dsh` 为 `^0.3.0-rc.2`，DSH 0.4 会拒绝它，所以在 DSH 0.4 上回滚只能装回
`dsh-homelab-inspector` 的上一版（第 7.2 节）。

## 4. 配置

### 4.1 数据目录

数据目录是 `$DSH_HOME/nestwatch`（默认 `~/.dsh/nestwatch`；设置了 `NESTWATCH_DATA_DIR` 时以它为准）：

```text
~/.dsh/nestwatch/
  collector.db                          # SQLite，schema homelab-inspector v1
  workspace/
    inventory.yaml                      # 真实站点清单：首次用示例初始化，升级不覆盖
    check.sh  lib/  checks/             # 每次启动从插件包同步
    checks/<组件>/*.conf                # 由 inventory 生成，保存配置时重写，不要手改
    checks/fnos/systemd-ignore.conf     # 手写忽略规则（可选）
    checks/scrutiny/ignored-devices.conf
```

### 4.2 环境变量

插件从 DSH 宿主进程的环境读取下列变量。DSH 启动时会加载 `$DSH_HOME/.env`（例如 `~/.dsh/.env`），
只补充进程环境中尚未设置的变量；修改后要重启应用。

| 变量 | 用途 |
| --- | --- |
| `NESTWATCH_PROMETHEUS_URL`、`NESTWATCH_PROMETHEUS_BEARER_TOKEN` | Prometheus 只读查询地址与可选 bearer token |
| `NESTWATCH_LOKI_URL`、`NESTWATCH_LOKI_BEARER_TOKEN`、`NESTWATCH_LOKI_TENANT_ID` | Loki 只读查询地址、可选 bearer token 与租户 |
| `NESTWATCH_GRAFANA_URL` | 可选。配置后节点详情显示“在 Grafana Explore 打开”链接 |
| `NESTWATCH_DISABLE_SCHEDULER` | 设为 `1` 时关闭整点巡检、启动补跑与每日保留策略；手动巡检仍可用 |
| `NESTWATCH_DISABLE_PROTECTION_REFRESH` | 设为 `1` 时关闭保护来源的后台刷新；手动刷新仍可用 |
| `NESTWATCH_DATA_DIR` | 改用其它数据目录 |

两个关闭开关只能加严：插件配置里的显式 `false` 不能覆盖环境变量。

```sh
# ~/.dsh/.env：可能含 token，权限设为 0600，不进仓库
NESTWATCH_PROMETHEUS_URL=https://prometheus.example.com
NESTWATCH_LOKI_URL=https://loki.example.com
NESTWATCH_GRAFANA_URL=https://grafana.example.com
```

### 4.3 凭据

- TP-Link：所有 AP 共用 DSH 凭据引用 `NESTWATCH_TPLINK_PASSWORD`。DSH 凭据服务中保存的值优先，
  未设置时回退到环境变量与 dotenv（例如 `~/.dsh/.env`）。凭据在每次 TP-Link 巡检开始时解析，只注入
  该模块的子进程。
- Prometheus 与 Loki 的 token 只走环境变量。
- 模型凭据由 DSH 自己管理，与采集凭据分开。密钥不写进 inventory、插件配置、日志或本仓库。

## 5. 升级

### 5.1 升级前

1. 在源码仓库完成 `mise run verify`（静态检查、站点数据扫描、build、test、test-ui）。只跑了
   `mise run verify-ci` 时，在变更记录里写明未执行 `test-ui`。
2. 在 设置 → NestWatch 记录当前 inventory version/digest、最近一次 run 与引擎状态，作为升级后的对照。
3. 按第 6 节备份。
4. 确认 DSH Desktop 版本满足新安装包的 `engines.dsh`。单独升级 DSH Desktop 时同样要复核。
5. 新版本收紧 inventory 校验时，旧清单可能被拒绝加载。例如新增 `fnos-image`、`fnos-remote`、
   `ha-backups`、`openwrt-rclone`、`dsm-*`、`k3s-etcd`、`scrutiny-backup` 保护任务时，必须按
   [保护控制面](protection-control-plane.md)补齐 `params`，`fnos-image` 的覆盖对象 id 使用分区后缀
   （如 `p1`）。先在驾驶舱高级 YAML 中校验通过再保存。
   从 0.5.2 及更早版本升级时，`fnos-remote`、`dsm-hyper`、`dsm-rsync`、`scrutiny-backup` 的任务编号或
   CronJob 名从 `included` 移到 `params`，Hyper Backup 的 `params.folders` 改为逐个登记的 `included`
   目录，具体见[保护控制面](protection-control-plane.md#备份来源参数params)末尾的升级说明。
   升级前先在旧版本的高级 YAML 中改好；新版本启动时旧清单无法通过校验，会保持上一个可用快照并显示降级。

### 5.2 执行

1. 完全退出 DSH Desktop。
2. 安装新版本。从 npm 安装的插件可以在 设置 → 插件 页点更新，或用 CLI 指定版本：

   ```sh
   "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-homelab-inspector@<version>
   ```

   从 tgz 安装的插件用新版 tgz 的路径替换包名，或在 设置 → 插件 → 添加插件 中选择新版 tarball。
   当前装的还是 `@homelab/harness` 时，按第 3.5 节切换。
3. 打开应用。

升级只刷新 `workspace/` 中的脚本，不覆盖 `workspace/inventory.yaml` 与手写忽略规则。

### 5.3 升级后核对

- 设置 → NestWatch：`state=ready`，inventory version/digest 与升级前一致，最近 run 与下次计划时间合理，
  没有引擎错误。
- 需要证明巡检链路时，手动触发一次只读巡检，保存其 runId、时间和 checkId。没有真实巡检记录时，
  不能写成“Homelab 正常”。
- 失败时按第 7 节处理，不要反复重装或重试。

### 5.4 从 NestWatch 旧版本切换

本版本的数据库 schema 为 `homelab-inspector` v1，不兼容 NestWatch 旧库，也不附带迁移。数据目录里有
旧库时，引擎报错停止（“数据目录中的 collector.db 不是本版本创建的数据库……”），不升级也不删除它。

1. 完全退出 DSH Desktop。
2. 把旧的 `~/.dsh/nestwatch` 整个移到备份位置。移走，不要删除；旧历史留在其中，不导入新库。
3. 新建 `~/.dsh/nestwatch/workspace/`，放入转换好的 v3 `inventory.yaml`；忽略规则放到
   `workspace/checks/fnos/systemd-ignore.conf` 与 `workspace/checks/scrutiny/ignored-devices.conf`。
   产品不附带 v2 到 v3 的转换工具，规则见[组件模型设计](component-model.md)。
4. 按第 5.2 节安装新版本，再打开应用。
5. 按第 5.3 节核对，并用真实设备只读巡检确认巡检与保护结果。

```sh
mv ~/.dsh/nestwatch /path/to/backup/nestwatch-old
mkdir -p ~/.dsh/nestwatch/workspace/checks/fnos ~/.dsh/nestwatch/workspace/checks/scrutiny
```

以前用容器部署的，旧数据卷同样不能被本版本读取。保留即可，不要删除。

## 6. 备份

### 6.1 备份对象

| 对象 | 位置 | 说明 |
| --- | --- | --- |
| 采集数据 | `~/.dsh/nestwatch/`（`collector.db` 与 `workspace/`） | 整个目录一起复制。`collector.db` 含配置快照与 LKG、配置审计、run 历史和异常确认；`workspace/` 含真实清单、生成的 conf 与手写忽略规则 |
| profile 声明 | `~/.dsh/profiles/desktop/` 下的 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`cordis.yml`、`cordis.patch.yml` | 记录已安装的插件与 profile 配置 |
| 安装包 | 当前版本与上一版的 `dsh-homelab-inspector-<version>.tgz` | 回滚时重新安装 |
| `~/.dsh/.env`（如果有） | DSH 主目录 | 可能含 token，按密钥保管流程单独保存，不放进普通备份 |

已审查的 inventory 版本另存私有配置库。私钥、kubeconfig、token、`.env`、原始设备输出和数据库文件
都不上传到 Git、Issue、PR 附件或公共对象存储。

### 6.2 备份步骤（模板）

先完全退出 DSH Desktop，确保没有正在执行的 run，SQLite 文件也没有被打开。`BACKUP_DIR` 应是受控、
有保留策略的位置。

```sh
BACKUP_DIR="/path/to/backup/nestwatch-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR/profile"
cp -Rp ~/.dsh/nestwatch "$BACKUP_DIR/nestwatch"
cp -p ~/.dsh/profiles/desktop/package.json \
  ~/.dsh/profiles/desktop/pnpm-lock.yaml \
  ~/.dsh/profiles/desktop/pnpm-workspace.yaml \
  ~/.dsh/profiles/desktop/cordis.yml \
  ~/.dsh/profiles/desktop/cordis.patch.yml \
  "$BACKUP_DIR/profile/"
shasum -a 256 "$BACKUP_DIR/nestwatch/collector.db" > "$BACKUP_DIR/SHA256SUMS"
```

备份后打开应用，确认引擎状态为 `ready`，inventory version/digest 与备份前一致。

### 6.3 恢复检查清单（模板）

恢复是高影响操作，执行前须人工确认：

- [ ] 核对备份来源、创建时间与 SHA-256，确认不是另一套 Homelab 的数据。
- [ ] 记录恢复前的引擎状态与 inventory version/digest；不覆盖原备份。
- [ ] 完全退出 DSH Desktop。
- [ ] 把当前 `~/.dsh/nestwatch` 移到别处保留，再把备份中的 `nestwatch/` 复制回 `~/.dsh/nestwatch`；
      需要时同时恢复 profile 的三个文件。
- [ ] 打开应用，检查引擎状态、数据库 schema（`homelab-inspector` v1）与 active 配置版本。schema 不匹配
      就停止，不做猜测性迁移；只能恢复本版本创建的备份。
- [ ] workspace 中的 `inventory.yaml` 无效但 LKG 可验证时，引擎按
      [ADR-0029](adr-0029-config-version-snapshot.md) 进入 `degraded`，禁止新 run 和调度，只提供带错误的
      只读投影。不能把 LKG 当作健康缓存。
- [ ] 用 `runId`、`observedAt`、`checkId`、`configVersion` 对照恢复前的记录。恢复验证本身要记录对象、
      方法、时间、结果和证据。

## 7. 失败处理与回滚

### 7.1 止损

插件加载失败、引擎 `failed`、数据库 schema 不兼容、配置进入 `degraded` 或只读入口异常时：

- 停止继续升级和重试。保存设置页显示的引擎错误、时间和安装包版本；日志先过滤密钥与原始设备输出。
- 不重启设备、不修改 SSH/kubeconfig、不执行任意 Shell 修复；运行态 Agent 也没有这些能力。
- 不删除 `~/.dsh/nestwatch` 或已有备份。

### 7.2 回滚插件

1. 完全退出 DSH Desktop。
2. 任选一种方式：
   - 恢复第 6 节备份的 `~/.dsh/nestwatch`，以及 profile 的 `package.json`、`pnpm-lock.yaml`、
     `pnpm-workspace.yaml`、`cordis.yml`、`cordis.patch.yml`；
   - 用 CLI 重新安装上一版（npm 版本号，或上一版 tgz 的路径）：

     ```sh
     "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-homelab-inspector@<上一版>
     ```

3. 打开应用，按第 5.3 节核对。

新旧数据库互不兼容。回滚到 0.4.0 之前的版本时，要同时恢复旧的 `nestwatch` 目录（第 5.4 节移走的
那份），旧版本读不了新库。回滚失败时停在已知的失败状态，交给人工处理，不循环重试。

### 7.3 配置回滚与 LKG

- 配置回滚选择私有配置库中已审查的旧版本，通过驾驶舱“巡检配置”保存（`config-save` 校验、原子写入
  `workspace/inventory.yaml`、重生成 `checks/*/*.conf` 并热重载，无效配置不落盘）。不要手工编辑
  workspace 中生成的 conf。在源码仓库运行根入口时，恢复仓库根 `inventory.yaml` 后执行
  `mise run inventory-write` 与 `mise run inventory-check`。不要只回滚单个模块。
- 快照发布遵循 [ADR-0029](adr-0029-config-version-snapshot.md)：严格解析与派生清单校验通过后原子发布；
  候选失败时 active/LKG 不变。
- 重启时如果源文件无效，但 LKG 的摘要、schema、来源路径和存储完整性可验证，引擎进入 `degraded`，
  禁止新 run 和自动调度，只提供带错误的只读投影；没有可验证的 LKG 时 fail closed。
- LKG 不是健康缓存。旧配置下的观测仍可能是 `unknown`、`stale`、`warn` 或 `fail`，回滚成功不等于节点
  正常。配置变更记录在 `config_audit_events` 中（旧/新版本、摘要、结果和错误码），回滚后保留这些记录。
- 至少保留升级前的数据目录备份、profile 文件与上一版 tgz，直到新版本完成只读验收并经人工确认。
