# NestWatch 部署、备份、升级与回滚 Runbook

这份 Runbook 只描述人工可审查的只读部署运维流程。它不授予运行态 Agent
Shell、文件编辑、重启、恢复或配置写入能力，也不替代生产变更审批。

文中主机、域名和地址都是与 [`inventory.example.yaml`](../inventory.example.yaml) 一致的虚构示例：
部署主机由 `NESTWATCH_DEPLOY_HOST` 指定（示例 `deploy-host`），反代为 `lab-proxy`，入口域名为
`harness.example.com`。真实部署的 `.env`、站点清单与验证证据保存在私有配置库，不随本仓库发布。

## 证据状态口径

| 标记 | 含义 |
| --- | --- |
| **已实测** | 在真实部署中确实执行过；日期、范围和证据保存在私有配置库。 |
| **仅本地** | 只在本机 Compose、fake 或自动化环境验证；不代表 Homelab 当前健康。 |
| **待 Homelab 真机** | 流程或命令尚未在部署主机/反代生产环境执行。 |
| **按用户决策终止** | 不再执行原计划中的那一部分；如需重新启用必须重新设计并确认。 |
| **等待上游** | 依赖 Harness/dsh 或外部发布，当前不应假设已可用。 |

本 Runbook 中的“备份成功”“恢复成功”“升级成功”均要求新的执行证据；文件存在、
控制器返回 Healthy 或 UI 显示一行状态都不能替代恢复验证。

## 1. 部署拓扑与安全边界

**LAN 入口链路已在真实部署中实测；Phase 4 起容器收敛为单服务（Go Collector 已删除）：**

```text
浏览器 https://harness.example.com
  -> lab-proxy（示例 192.0.2.80）：Nginx TLS + WebSocket 反代
  -> 部署主机（NESTWATCH_DEPLOY_HOST）:3080：Compose 项目 dsh-homelab-inspector（宿主 + 插件内采集引擎）
  -> inventory 白名单内的 SSH/kubectl/HTTP 采集
```

> 历史（Phase 4 之前）为 `homelab-harness → /run/nestwatch/collector.sock → homelab-collector`
> 双容器拓扑；操作步骤已更新为单服务。

- 部署主机的运行目录由 `NESTWATCH_DEPLOY_DIR` 指定，只保留同步后的 `compose.yml` 和权限为
  `0600` 的 `.env`；部署主机不需要仓库工作树。
- 需要反代经 LAN 访问 harness:3080 时，在部署主机的 `.env` 设置 `BIND_ADDR=0.0.0.0`；Compose
  默认值仍是 `127.0.0.1`，只有明确配置才会监听 LAN。
- `NESTWATCH_TRUSTED_HOSTS` 只放行实际入口的精确域名/IP（例如 `harness.example.com`）；回环
  Host 由 dsh 原生放行。伪造 Host 被拒绝（403）由 `mise run docker-smoke` 覆盖。
- HTTPS 安全上下文是 dsh Web 正常握手的功能前提；纯 LAN HTTP 会因缺少
  `crypto.randomUUID`/`crypto.subtle` 导致工作区、会话和 preset 无法加载。
- 参考反代配置 [`harness.example.conf`](../web/deploy/nginx/harness.example.conf) 默认**未启用
  Basic Auth**，只适用于受信 LAN，不授权公网暴露。反代的完整真机验收（包括 Basic Auth 401、
  证书和经网关 WebSocket）按用户决策终止；若未来需要外部入口，必须先重新设计 TLS、认证和暴露范围。

## 2. 部署前门禁与凭据注入

部署脚本不内置主机或运行目录，调用 `mise run deploy` 时必须显式设置 `NESTWATCH_DEPLOY_HOST`
与 `NESTWATCH_DEPLOY_DIR`。生产 Host 白名单来自 `.env` 中的 `NESTWATCH_TRUSTED_HOSTS`
（逗号分隔的精确域名/IP），启动时同时注入 web-runtime 与 connection；未配置时只有 dsh 原生
回环入口。升级前按实际入口设置，例如 `NESTWATCH_TRUSTED_HOSTS=harness.example.com`。

### 2.1 门禁顺序

**已实测/仅本地：**仓库锁定的门禁由 [`mise.toml`](../mise.toml) 定义：

1. `mise run verify-ci`：全部 Bash 语法检查、`mise run build`、`mise run test`；
   GitHub Actions 在 push/PR 中执行同一门禁（[`verify.yml`](../.github/workflows/verify.yml)）。
2. `mise run verify`：在上述门禁后追加 `mise run test-ui`，是部署前完整门禁；需要人工在
   具备 Chrome 的环境运行。
3. `mise run deploy`：只同步 Compose、补齐 `.env` 缺失键并执行远端 `docker compose up -d`；
   **不会**执行 verify，也不会替代镜像登录、备份或恢复验证。

### 2.2 凭据位置与禁止事项

**已实测配置边界；待 Homelab 真机复核密钥轮换：**

- [`web/deploy/harness.env.example`](../web/deploy/harness.env.example) 是通用键名模板，不含实际
  密钥。部署主机上的实际 `.env` 必须保持 `0600`，由部署者在受控主机写入，副本保存在私有配置库；
  不要提交到本仓库、复制到 PR 或粘贴到日志。
- Harness 宿主通过 `.env`/Compose 注入 `SSH_DIR`、`KUBECONFIG_FILE`、
  `NESTWATCH_TPLINK_PASSWORD`、Prometheus/Loki URL 与 bearer token。SSH 目录和 kubeconfig
  以只读挂载提供给 Harness 进程内的采集引擎，且必须对 uid `10002`/gid `10001` 可读
  （`chown -R 10002:10001`，私钥 `0600`、`known_hosts` `0644`）；`BatchMode yes`、
  `StrictHostKeyChecking yes` 必须保持开启。
- `DEEPSEEK_API_KEY` 等模型凭据与采集凭据分开注入。部署主机若因非交互 SSH/定时任务无法访问
  系统钥匙串（例如 macOS Keychain），可经用户授权在实际 `.env` 中保存 `GHCR_USERNAME` 与
  `GHCR_TOKEN`，供第 4.2 节的本地镜像同步脚本使用；该文件必须保持 `0600`。Token 不写入
  仓库 `.env` 示例、命令参数、日志或证据，权限范围应限制为只读拉取。
- 不备份或上传私钥、kubeconfig、Token、`.env`、原始设备输出或数据库文件到 Git、Issue、PR
  附件或公共对象存储。

## 3. 备份清单（先做、后核对）

### 3.1 必须纳入备份的对象

**实现事实；备份执行待 Homelab 真机：**

| 对象 | 位置/内容 | 备份要求 |
| --- | --- | --- |
| 采集数据库 | Compose 命名卷 `collector-data` 挂载到 harness `/data/nestwatch`，数据库为 `/data/nestwatch/collector.db` | 复制前停止 harness，或使用经过验证的 SQLite 一致性备份；记录文件大小、SHA-256、UTC 时间。 |
| 配置快照/LKG | `collector.db` 内的 `config_snapshots.canonical_inventory`、摘要/来源/状态、`collector_metadata.active_config_version` 和审计事件 | 与数据库同一一致性点备份；另记录 `homelab/engine-status` 的 `inventory.version`/`digest`/`inventoryPath` 与 `state`。不得只备份摘要而丢失可恢复内容。 |
| 站点配置 | 同在 `collector-data` 卷内的 `/data/nestwatch/workspace/`：驾驶舱配置页维护的 `inventory.yaml`、由它生成的 `checks/*/*.conf`，以及手写忽略规则 `checks/fnos/systemd-ignore.conf`、`checks/scrutiny/ignored-devices.conf` | 随 `collector-data` 一起备份；已审查版本另存私有配置库。 |
| Harness 工作区 | Compose 命名卷 `harness-data` 挂载到 harness `/data`（`DSH_HOME`：配置、凭据、profiles） | 备份前停止 harness；保留 `workspace.json` 及用户明确需要的工作区数据。不要把模型凭据当作工作区备份。 |
| 部署声明 | 仓库内 `web/docker-compose.yml`、`web/deploy/harness.env.example` | 以 Git 提交/发布制品保存版本和 SHA；实际 `.env` 按密钥保管流程保存在私有配置库，不进入本仓库。 |
| 镜像与运行元数据 | harness 镜像 tag、镜像 digest/ID、Compose 文件 SHA、当前 `configVersion` | 升级前后各记录一份，保留旧版本作为 LKG 参照；tag `:main` 不可当作不可变版本。 |

`collector-data`（挂 `/data/nestwatch`）与 `harness-data`（挂 `/data`）是 Compose 声明的
命名卷；`collector-socket` 已随 Phase 4 删除。恢复时必须确认 `volume-init` 重新把两个卷
chown 给 `10002:10001`（非 root 用户可读写）。卷的实际 Docker 名称可能带 Compose 项目
前缀，操作前先用 `docker volume ls` 显式核对，禁止凭猜测删除卷。

### 3.2 建议的人工备份步骤（模板，未执行）

**待 Homelab 真机：**以下是操作顺序，不是已执行记录；`BACKUP_DIR` 必须是受控、加密、
有保留策略的外部位置。

```sh
# 1) 在部署主机的运行目录确认目标和当前版本（只读）
cd "$NESTWATCH_DEPLOY_DIR"
BACKUP_DIR=/secure/backup/nestwatch/$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$BACKUP_DIR"
docker compose ps
docker volume ls --filter label=com.docker.compose.project=dsh-homelab-inspector

# 2) 先保存不含秘密的版本元数据（来自设置页“刷新状态”的引擎状态，或容器内只读查询）
docker compose exec -T harness node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("/data/nestwatch/collector.db", { readOnly: true })
const row = db.prepare("SELECT version, digest, state FROM config_snapshots WHERE state = \u0027active\u0027 ORDER BY published_at DESC LIMIT 1").get()
console.log(JSON.stringify(row))
db.close()
' > "$BACKUP_DIR/config-metadata.json"

# 3) 停止写入后复制数据库和 Harness 数据卷（单服务，先停 harness）
docker compose stop harness
docker run --rm -v dsh-homelab-inspector_collector-data:/data:ro \
  -v "$BACKUP_DIR":/backup alpine \
  tar -C /data -czf /backup/collector-data.tar.gz .
docker run --rm -v dsh-homelab-inspector_harness-data:/data:ro \
  -v "$BACKUP_DIR":/backup alpine \
  tar -C /data -czf /backup/harness-data.tar.gz .

# 4) 记录 SHA-256、文件清单、镜像 digest/ID 和 Compose 文件 SHA；完成后再启动
shasum -a 256 "$BACKUP_DIR/config-metadata.json" "$BACKUP_DIR/collector-data.tar.gz" \
  "$BACKUP_DIR/harness-data.tar.gz"
docker compose start harness
```

上面的卷名仅为常见 Compose 默认展开值；若 `docker volume ls` 显示不同名称，必须以现场
核对出的完整名称替换。若 `docker cp` 或卷归档工具不可用，应先停留在“备份未完成”，不要
用 `down -v` 代替备份。备份完成后检查 Harness HTTPS 入口、`homelab/engine-status`
（`state=ready`、`inventory.version` 与备份前一致）和 `configVersion` 是否回到备份前记录。

### 3.3 恢复检查清单（模板，未执行）

**待 Homelab 真机；恢复是高影响操作，须人工批准：**

- [ ] 核对备份来源、创建时间、SHA-256、Compose 项目和目标主机，确认不是另一套 Homelab 数据。
- [ ] 保存恢复前 `docker compose ps`、镜像 digest、`config.version` 和 `homelab/engine-status`
      的只读响应，作为审计对照；不要覆盖原备份。
- [ ] 停止 harness；确认没有正在写入的 run 或 SQLite 文件句柄。
- [ ] 将 `collector.db` 与 `workspace/` 恢复到 `collector-data:/data/nestwatch/`，将 Harness 归档
      恢复到 `harness-data:/data`；恢复后检查 UID/GID（`10002:10001`）和文件权限。
- [ ] 先运行 `volume-init`/Compose 依赖，再启动 harness；检查 `homelab/engine-status`、
      数据库 schema（`homelab-inspector` v1）和 `config_snapshots`/active LKG 元数据。任何 schema 不匹配都停止，
      不执行猜测性迁移。恢复只能使用本版本创建的备份；NestWatch 旧库无法被本版本读取。
- [ ] 若 workspace 中的 `inventory.yaml` 无效但 LKG 摘要和 canonical 内容可验证，按 ADR-0029 进入
      `degraded`、禁止新 run/调度，仅提供带错误的只读投影；不得把 LKG 当作健康缓存。
- [ ] 启动 Harness 后通过 HTTPS 受信 Host 检查 Host 信任、workspace 加载和只读工具；再以
      `runId`、`observedAt`、`checkId`、`configVersion` 对照恢复前审计记录。
- [ ] 恢复验证本身要记录对象、方法、时间、结果和证据；在真正完成前，Backup & Sync 的
      recovery 状态保持 `unknown/never_verified`。

本机生产 Compose 曾在用户授权下做过一次停机归档与数据卷恢复：新版本推进数据库 schema、旧镜像
无法直接回滚后，从归档恢复了 `collector-data` 与 `harness-data`，旧服务与入口恢复可用。该记录
不替代部署主机的备份/恢复验证，也没有验证外部备份保留、跨主机恢复或灾难恢复；临时归档已删除，
未作为长期备份保留。

## 4. 镜像升级与版本核对

### 4.1 升级前检查

**本机生产 Compose 与部署主机镜像升级已实测；部署主机备份/恢复仍待执行：**

1. 完成 `mise run verify`；若只能在 CI 验证，至少确认对应提交的 `mise run verify-ci` 已通过，
   并在变更记录中说明未执行 `test-ui`。
2. 完成第 3 节备份，记录数据库 SHA、配置 `configVersion`/digest、Compose 文件 SHA、
   harness 当前镜像 digest/ID 和 `docker compose ps`。
3. 确认 GHCR 认证和镜像拉取在维护窗口前已经可用。`deploy-remote.sh` 不执行 GHCR 登录或
   显式 `pull`，也不跑 verify；镜像不可用时应停在升级前。
4. 生产 Compose 只引用 `ghcr.io/<owner>/dsh-homelab-inspector/harness`（Phase 4 起不再有
   collector 镜像）。`:main` 是可变 tag，必须在变更单中同时固定并记录 digest/发布提交；
   不要只记录 tag。
5. Harness 依赖锁定 `@deepseek-ai/dsh@0.3.0-rc.2`（以 `web/packages/harness/package.json`
   为准）；升级 dsh 版本需要同时复核 bundle 兼容性与 `docker-smoke`。
6. 镜像只带示例清单，升级不会覆盖 `workspace/inventory.yaml`。新增 `fnos-image`、
   `fnos-remote`、`ha-backups`、`openwrt-rclone`、`dsm-*`、`k3s-etcd`、`scrutiny-backup`
   保护任务时，必须按[保护控制面](protection-control-plane.md)补齐 `params`，并且
   `fnos-image` 的覆盖对象 id 使用分区后缀（如 `p1`）。缺字段的清单会被拒绝加载，先在
   驾驶舱高级 YAML 中校验通过再保存。

### 4.2 无钥匙串部署主机的镜像预同步

**已在真实部署实测；只更新本地 Docker 镜像，不等于部署或健康验收：**

部署主机的非交互 SSH 会话无法使用系统钥匙串（例如 macOS Keychain）完成 `docker login` 时，可以
在运行目录放一个镜像同步脚本 `sync-images.sh`。该脚本是部署主机上的私有运维资产，不在本仓库，
也不由 `deploy-remote.sh` 分发；重建主机或运行目录时必须从私有配置库恢复并复核。已实测的实现要点：

- 脚本权限 `0700`，实际 `.env` 权限 `0600`。脚本从当前进程环境读取 `GHCR_USERNAME`/`GHCR_TOKEN`，
  未提供时回退读取同目录 `.env`；认证写入 `umask 077` 下创建的临时 `DOCKER_CONFIG`，不访问默认
  Docker 配置或钥匙串。临时认证目录和镜像 tar 均由退出 trap 清理。
- `crane pull ... /dev/stdout | docker load` 在 macOS 部署主机上实测失败：`crane` 打开
  `/dev/stdout` 返回 `permission denied`。脚本必须保留“`crane pull` 写入受限临时 tar，
  再由 `docker image load --input` 加载”的实现，不要恢复为管道写 `/dev/stdout`。
- Phase 4 起只有 `HARNESS_IMAGE`：按部署主机架构（例如 `--platform linux/arm64`）拉取 `.env` 中的
  `HARNESS_IMAGE`。脚本不执行 `docker compose up`、重启、prune 或设备巡检。

人工或 AI 预同步入口：

```sh
ssh "$NESTWATCH_DEPLOY_HOST" "$NESTWATCH_DEPLOY_DIR/sync-images.sh"
```

预同步只把新镜像载入本地 Docker，运行中的容器和 image ID 不变。后续必须先重新读取目标 tag 的
当前 digest、完成备份和第 4.1 节检查，再经明确授权执行第 4.3 节；不得根据预同步结果声称容器已
升级或 Homelab 健康。`crane digest --platform <arch>` 返回的是平台 manifest digest，不是 `:main`
的永久保证。

### 4.3 执行与升级后核对

**部署主机已按人工流程实测；不会由本 Runbook 自动执行：**

- 将经过审查的 `web/docker-compose.yml` 和非秘密环境键同步到部署主机；实际 `.env` 中的
  密钥保持原值，不用模板覆盖。
- 由人工在部署主机运行 `docker compose up -d`（或受控调用 `mise run deploy`），确认
  `volume-init → harness` 依赖顺序和启动状态；不要使用 `down -v`，否则会删除持久卷。
- 记录新容器镜像 digest/ID、启动时间和 Compose 配置 SHA；确认 `collector-data` 与
  `harness-data` 的卷 ID 未改变。
- 通过 `https://harness.example.com/`（token 登录后）与设置页“NestWatch 采集引擎”的
  `homelab/engine-status` 只读检查：Host 信任仍生效、`state=ready`、inventory 摘要与预期一致、
  最近 run 与下次计划时间合理；不要把“容器在跑”写成 Homelab 健康结论。
- 需要证明巡检链路时，使用已授权的只读巡检并保存其 runId/时间/checkId；如未执行真机巡检，
  明确标记“待 Homelab 真机”，不能用本地 fixture 代替。

## 5. 失败处理、回滚与 LKG 保留

### 5.1 触发条件与止损

发现容器无法启动、Socket/Host 信任失败、数据库 schema 不兼容、配置进入 `degraded`、
响应版本不一致或只读入口异常时：

- **立即停止继续升级和重试**，保留失败容器日志、镜像 digest、Compose SHA、时间和错误码；
  日志需先过滤秘密和原始设备输出。
- 不重启设备、不修改 SSH/kubeconfig、不执行任意 Shell 修复；运行态 Agent 没有这些能力。
- 不删除 `collector-data`、`harness-data` 或旧镜像。`down -v` 只能用于经过批准的破坏性清理，
  不能当作常规回滚步骤。

### 5.2 镜像/Compose 回滚

**设计依据 ADR-0029；实际执行待 Homelab 真机：**

1. 选用升级前已记录且经过审查的旧 Compose 文件和 harness **digest**（不要重新
   解析可变的 `:main`）。若旧 digest 不在本机，先按受控凭据从 GHCR 获取同一 digest。
2. 若升级未改变数据库 schema，恢复旧 Compose 并 `docker compose up -d`，确认数据卷 ID 不变。
3. 若新版本已写入旧版本不认识的 schema，禁止让旧二进制直接打开该库；停止并恢复升级前
   `collector.db` 备份，或使用明确兼容该 schema 的镜像。当前实现没有“猜测迁移”兼容层；本机
   M2 曾因旧 schema 拒绝启动，只有清卷后才继续，这一事实不能被复制为生产恢复方案。
4. 按第 4.3 节的 `engine-status`、配置版本、Host 信任和只读巡检检查清单复核；失败则停留在
   已知失败状态并升级人工处理，不循环重试。

### 5.3 配置回滚与 LKG

- 配置回滚必须选择私有配置库中已审查的旧版本，或经过摘要校验的完整快照导出物。运行时通过
  驾驶舱配置页保存（`config-save` 会校验、原子写入 `workspace/inventory.yaml`、重生成
  `checks/*/*.conf` 并热重载，无效配置不落盘）；不要手工编辑 workspace 中生成的 conf。
  在源码仓库本地运行根入口时，同时恢复仓库根 `inventory.yaml`，再执行 `mise run inventory-write`
  与 `mise run inventory-check`。禁止只回滚单个模块。
- 引擎的快照发布遵循 [ADR-0029](adr-0029-config-version-snapshot.md)：严格解析、引用/派生
  清单和秘密扫描全部通过后原子发布；候选失败时 active/LKG 不变。
- 进程重启时若源文件无效但 LKG 的摘要、schema、来源路径和存储完整性可验证，Collector
  进入 `degraded`，禁止新 run 和自动调度，仅提供带错误的只读投影；没有可验证 LKG 时 fail closed。
- LKG 不是健康缓存。旧配置下的观测仍可能是 `unknown`、`stale`、`warn` 或 `fail`，不得因为
  回滚成功就把节点显示为 OK。回滚发布要保留 `rollback_published` 审计事件及旧/新版本、摘要、
  source revision、结果和错误码。
- 至少保留升级前 active/LKG 配置、旧镜像 digest、旧 Compose 文件和对应数据库备份，直到新版本
  完成只读验收并经过人工确认；未达到该条件不得清理旧 LKG 或备份。

## 6. 证据矩阵与未执行事项

验证证据与站点记录保存在私有配置库；下表只保留结论和边界。

| 项目 | 当前结论 | 依据/边界 |
| --- | --- | --- |
| 部署主机 → 反代 TLS、WebSocket、Host 信任 | **已实测** | LAN 入口证据，不等于公网安全。 |
| 本机 Compose、Unix Socket、容器安全基线、故障路径 | **仅本地** | Phase 4 之前的双容器形态；当前单服务镜像由 `mise run docker-smoke` 覆盖 Host 信任 403 与数据库 schema。不替代 Homelab 真机。 |
| verify/verify-ci 命令和 deploy-remote 行为 | **已实现/仅本地** | [`mise.toml`](../mise.toml)、[`web/deploy/deploy-remote.sh`](../web/deploy/deploy-remote.sh)、[web/README.md](../web/README.md)。 |
| 无钥匙串部署主机的非交互 GHCR 镜像预同步 | **已实测；未部署** | 私有 `sync-images.sh` 使用临时 crane 认证和临时 tar 将镜像载入本地 Docker；Token 留在权限 `0600` 的远端 `.env`，钥匙串未参与，运行容器未变化。见第 4.2 节。 |
| collector.db、配置快照、Compose 命名卷备份/恢复 | **本机生产 Compose 已实测；部署主机未实测** | 升级前两个数据卷做了归档；新 schema 导致旧服务拒绝启动后，从归档恢复并核对入口。部署主机未验证外部保留、恢复或灾难恢复。 |
| Harness 镜像升级、digest 核对、失败回滚 | **部署主机升级与 digest 核对已实测；失败回滚未执行** | 在保留的生产卷上启动，health、active config、run、节点详情和 HTTPS UI 通过；升级前镜像 digest 已记录，但未实际回滚。 |
| Basic Auth、公网暴露、反代完整验收 | **按用户决策终止** | 当前入口暂无 Basic Auth；未来若重启该计划须重新设计并确认。 |
| Harness/dsh 0.2.2-rc.3 | **本地已升级** | 当前锁定 `@deepseek-ai/dsh@0.3.0-rc.2`，见 [web/README.md](../web/README.md)；生产镜像复验未包含在本次交付。 |

部署主机的数据卷备份、恢复和失败回滚仍未执行。
