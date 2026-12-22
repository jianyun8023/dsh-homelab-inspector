# ADR-0027：统一目标清单 schema 与唯一来源

- 状态：提案（对应 GitHub Issue #27）
- 日期：2026-08-29
- 决策范围：`inventory.yaml`、`checks/*/*.conf` 的目标声明及后续 #25 生成器
- 不在本 ADR：迁移全部清单、修改巡检脚本/Collector/API/服务图/manifest、生产部署或任何写操作

## 摘要

`inventory.yaml` 是目标成员、顺序和跨模块资源关系的唯一来源；各模块的
`*.conf` 从 inventory 单向生成，作为巡检脚本的兼容输入。生成器必须为每个模块使用
显式 renderer（而不是按列数猜格式），在写入前完成完整校验，并以原子替换交付一组
自洽的文件。模块专属的 URL、kubectl context、TP-Link 管理地址继续保留在结构化
inventory 的资源/访问字段中；凭据永远不进入清单。`systemd-ignore.conf` 和
`ignored-devices.conf` 是检查规则的例外配置，不是目标成员清单，暂不由 inventory
生成。

## 1. 已验证事实（当前仓库）

以下事实来自源码、清单和各模块 README；本 ADR 不把设计目标描述成已实现功能。

### 1.1 清单文件与首列语义

| 模块 | 当前文件 | 目标行格式 | 首列实际语义 | 其他列 |
| --- | --- | --- | --- | --- |
| openwrt、pve、fnos、dsm、docker、gateway、hass | `hosts.conf` | `<值>\t<位置/备注>` | SSH alias（由 `ssh "$host"` 使用） | 展示文本，不参与连接 |
| dns | `servers.conf` | `<值>\t<位置/备注>` | SSH alias（由 `ssh "$host"` 使用） | 展示文本，不参与连接 |
| ups | `ups.conf` | `<值>\t<位置/备注>` | SSH alias（由 `ssh "$host"` 使用） | 展示文本，不参与连接 |
| k8s | `clusters.conf` | `<值>\t<位置/备注>` | kubectl context（传给 `kubectl --context`） | 展示文本 |
| scrutiny | `instances.conf` | `<名称>\t<地址>` | Scrutiny 实例的稳定目标 ID/名称 | HTTP(S) URL |
| tplink | `hosts.conf` | `<目标>\t<描述>\t<管理地址>` | 稳定目标 ID（不是 SSH alias） | 描述、HTTP 管理地址 |

因此，目标清单有五种文件名（`hosts.conf`、`clusters.conf`、`servers.conf`、
`instances.conf`、`ups.conf`），目标首列有三种语义：`ssh_alias`、
`kubectl_context`、`logical_target_id`。当前只有 TP-Link 目标清单使用三列；两个
辅助文件也使用三列，但不声明巡检目标成员（见 1.2）。

`internal/inventory.Load` 会读取 `checks[].targets`，再按行读取 `check.conf` 的
首列，并要求目标集合及顺序完全一致；不一致时 Collector 启动失败。当前 inventory
使用 `schemaVersion: 2`，尚未包含访问字段或 renderer 声明。

### 1.2 不属于目标成员的辅助配置

| 文件 | 当前用途 | 处理结论 |
| --- | --- | --- |
| `checks/fnos/systemd-ignore.conf` | `<ssh-alias>\t<unit> [unit ...]`，抑制已确认的 systemd 失败单元 | 保持 fnOS 模块专属；不从 `inventory.nodes` 推导，也不当作目标清单 |
| `checks/scrutiny/ignored-devices.conf` | `<host_id>\t<device_name>\t<原因>`，忽略虚拟/非物理盘 | 保持 Scrutiny 模块专属；不从 inventory 目标生成 |

忽略规则的变更仍需模块负责人审查和独立校验；它们不改变 inventory 中的目标成员、
节点状态或健康真值。

## 2. 设计决策（供 #25 实现）

### 2.1 规范化目标记录

生成器内部先把每个 `checks[].targets` 解析为以下规范化记录。该记录是 renderer 的
输入，也是将来 inventory schema（建议下一个大版本）的最小字段集合：

```yaml
target:
  id: lab-router                   # 稳定 ID；与 checks.targets 逐字相同
  resourceRef: lab-router          # nodes[].id 或 services[].id
  resourceKind: node               # node | service
  identity:
    kind: ssh_alias                 # ssh_alias | kubectl_context | logical_target_id
    value: lab-router               # 输出到生成文件的首列
  display: 主站 OpenWrt (192.0.2.1)  # 输出到第二列的展示文本
  endpoint:
    address: 192.0.2.1              # 可选；TP-Link 使用
    url: null                       # 可选；Scrutiny 使用
```

约束如下：

1. `id`、`resourceRef`、`identity.value` 非空；同一个 check 内 ID 不得重复。
2. `checks[].targets` 保持声明顺序；生成器不得排序或按节点名称重排。
3. `resourceRef` 必须唯一解析到 node 或 service。目标属于 service 时，renderer 必须
   明确允许该资源类型（当前仅 Scrutiny）。
4. `identity.kind` 由模块 renderer 固定，不由清单中的任意字符串选择；例如 k8s
   renderer 只接受 `kubectl_context`，不能把 SSH alias 当 context 使用。
5. `display` 默认来自 `nodes[].name`/`services[].name` 加必要的地址或备注；若模块
   确实需要不同文字，使用受控的 module override 字段，不能重新维护一份目标成员表。
6. `endpoint.url` 只能来自已登记的 service endpoint；`endpoint.address` 只能来自
   node 的管理地址。URL 必须包含明确的 `http` 或 `https` scheme；不得把密码、token、
   cookie、私钥或 kubeconfig 写入 inventory 或生成文件。

建议的 inventory 增量（仅示意，#25 实现时再更新 Go model 与 schema 版本）为：

```yaml
nodes:
  - id: k3s
    # 现有 name/site/address 等字段保留
    access: { kind: kubectl_context, value: k3s }
  - id: lab-ap
    access: { kind: logical_target_id, value: lab-ap }
checks:
  - module: kubernetes
    conf: checks/kubernetes/clusters.conf
    targets: [k3s]
    renderer: kubectl_context_v1
  - module: tplink
    conf: checks/tplink/hosts.conf
    targets: [lab-ap]
    renderer: tplink_hosts_v1
```

`renderer` 是受控枚举而非脚本路径或任意命令。现有 `schemaVersion: 2` inventory
在本 ADR 落地前不添加这些字段，避免当前 `KnownFields(true)` 解析器误拒绝配置。

### 2.2 Renderer 与当前文件的字段映射

| Renderer | 适用模块/文件 | 首列 | 第二列 | 第三列/例外 | 解析来源 |
| --- | --- | --- | --- | --- | --- |
| `ssh_hosts_v1` | openwrt、pve、fnos、dsm、docker、gateway、hass 的 `hosts.conf`；dns 的 `servers.conf`；ups 的 `ups.conf` | `identity.value`（`ssh_alias`） | `display` | 无 | `node.access` + `node.name/address` |
| `kubectl_context_v1` | k8s `clusters.conf` | `identity.value`（`kubectl_context`） | `display` | 无 | `node.access` + `node.name/address` |
| `scrutiny_instances_v1` | scrutiny `instances.conf` | `target.id`/service 名（`logical_target_id`） | service endpoint 的规范化 URL | 无 | `services[].id` + 唯一 HTTP(S) endpoint |
| `tplink_hosts_v1` | tplink `hosts.conf` | `identity.value`（`logical_target_id`） | `node.name` 或受控 display override | `node.address`（管理地址） | `node.access` + `node.name/address` |

当前 12 个 check binding 都必须选择且仅选择一个 renderer。除上述映射外，生成器
不得根据文件名、列数或首列内容猜测语义。

### 2.3 唯一来源关系

- inventory 负责：目标是否存在、目标顺序、资源关联、站点/名称/地址、访问身份、
  Scrutiny endpoint 及模块绑定。
- 生成的 conf 负责：把规范化记录编码成既有 Bash/POSIX 脚本能读取的文本格式。
  生成文件顶部写入 `DO NOT EDIT`、inventory 版本/摘要和 renderer 名称，便于发现
  漂移；注释不是数据来源。
- 巡检脚本、Collector/API、Harness 继续消费既有 conf 和 inventory 契约；#25
  完成前不改变它们的运行时接口。
- 忽略规则、阈值和凭据不因“统一目标清单”而搬入 inventory。需要集中管理时应另立
  设计，不在本 Issue 偷渡模块策略。

## 3. 生成顺序与错误语义

生成器必须按以下顺序执行，任何一步失败都不得修改现有生成文件：

1. 读取并严格解析 inventory；检查 schema 版本、唯一 ID、节点/服务引用和 check
   binding。
2. 校验每个 binding 的 renderer、目标顺序和资源类型；解析访问身份与 endpoint。
3. 执行模块字段校验并构造规范化目标记录；为每个输出计算内容摘要。
4. 在临时目录按 `checks/<module>/<conf>` 的目标路径渲染全部文件；路径必须是仓库
   内已登记的相对路径，禁止 renderer 越界写文件。
5. 对临时输出运行语义校验：每行首列与 inventory targets 完全一致、列数符合
   renderer、URL/context/address 满足格式要求、无重复目标。
6. 在所有模块均通过后，生成清单索引/摘要并对每个文件执行原子 rename；随后由 CI
   或部署门禁再次运行 `internal/inventory.Load`。

下列情况应返回可定位的错误（至少包含 module、target、字段或路径），并在步骤 4
之前或临时目录内终止：

- target ID 重复、未登记或引用未知 node/service；
- renderer 缺失、不支持，或 resourceKind 与 renderer 不匹配；
- SSH alias/context/逻辑 ID 缺失或为空；
- Scrutiny endpoint 缺失、非 HTTP(S) 或同一 service 有多个候选 endpoint；
- TP-Link 管理地址缺失/非法；
- 生成文件路径不存在、越界、不可写，或 renderer 产生了错误列数；
- 现有文件由人工修改造成漂移（若处于强制生成模式，漂移是阻断错误，不覆盖）。

错误必须 fail closed：不生成部分模块、不更新 inventory、不触发部署。秘密扫描和
输出摘要检查也属于生成前门禁。

## 4. 迁移方案（仅设计，不在本 Issue 执行）

### 阶段 0：冻结与盘点

冻结现有 `*.conf` 的手工编辑，记录每个模块当前首列、列数、注释和禁用行；把
`inventory.yaml` 的 `checks[].targets` 与 conf 首列做语义对照。conf 中被注释掉的
目标（例如暂停巡检的 HASS 节点）不应生成，恢复时必须先在 inventory 节点和 binding
中启用，再重新生成。

### 阶段 1：实现 renderer 与 dry-run

在独立分支实现受控 renderer、规范化记录和临时目录渲染；加入 fixture 覆盖四种
renderer、五种文件名、三种首列语义、TP-Link 三列、Scrutiny URL 以及两个忽略文件
不被生成的断言。dry-run 只输出 diff/摘要，不写仓库。

### 阶段 2：语义等价验证

对当前 inventory 执行生成，将临时输出与现有 conf 按“去除注释、保留字段、保留顺序”
比较。除生成头部注释外，目标行必须逐字段等价；差异需人工判定是事实修正还是生成器
缺陷。所有 12 个模块均通过后才允许进入下一阶段。

### 阶段 3：切换 CI 与仓库文件

CI 先执行 `generate --check`（不覆盖）和现有 inventory 加载校验；确认通过后提交
生成文件及其摘要。README 改为“编辑 inventory，运行生成器”，并明确生成文件不得手改。
在此阶段仍保留生成后的 conf，因为现有脚本和容器镜像需要它们。

### 阶段 4：部署边界

生成、校验和提交属于开发/CI；生产部署仍须由人工运行既有 `mise run verify` 后再执行
（当时是 Compose 部署脚本；容器部署删除后改为按运行手册在 DSH Desktop 安装插件），本 ADR
不授权自动部署或任何设备写操作。Collector 当前启动时
只加载一次 inventory；生成后的文件必须与同一提交中的 inventory 一起打包，禁止跨版本
混用。

### 回滚

生成器保留上一份已验证输出的摘要和提交引用。原子替换前后都只存在完整的一组文件；
若生成、CI 或部署校验失败，恢复上一提交的 inventory+conf 配对（或回滚生成提交），
不得只恢复单个模块。回滚后重新执行 `mise run test`/`mise run verify-ci`；不通过则停在
上一份已知有效版本，不尝试现场修复设备。

## 5. 验收标准

实现 #25 前，以下标准必须全部可自动或人工复核：

1. 文档/fixture 明确覆盖 12 个当前 check binding、五种文件名、三种首列语义及唯一
   三列目标 renderer（TP-Link）；`systemd-ignore.conf`、`ignored-devices.conf`
   被证明不会被当作目标成员生成。
2. 对当前 inventory 的 dry-run 输出在去除生成头后，与现有 conf 的非注释目标行逐行、
   逐列一致，顺序一致；生成结果可重复（相同 inventory 得到相同摘要）。
3. 任意未知目标、重复目标、缺失身份/URL/context/address、非法 URL 或错误列数都在
   写文件前失败，并保留旧输出不变。
4. 生成文件只包含声明性目标和展示信息，不包含密码、token、cookie、私钥、kubeconfig
   内容或任意 Shell；renderer 不能执行清单提供的命令。
5. 生成后的 inventory 与 conf 能通过现有 `internal/inventory.Load` 双份一致性校验，
   并且单个模块 WARN/FAIL 不影响其他模块清单生成。
6. CI 至少运行 `mise run test`（涉及 Go model/生成器时再运行 `mise run build`）；
   生产部署前仍遵守 `mise run verify` 门禁。本 ADR 本身不要求浏览器验证。
7. PR 正文说明未执行的真实设备巡检、部署或写操作，并关联 `Closes #27`；本 Issue
   不自动合并。

## 6. 待确认事项

- `access` 字段最终放在 `nodes`/`services` 还是独立 `targets` 顶层，需与 #25 的
  generator API 一并确定；本 ADR 只固定语义和约束。
- display 文本是否允许按模块 override，以及 override 的最小字段名，需要在 fixture
  中验证后定稿。
- 生成文件是否提交到仓库，还是仅在构建/部署工作区生成，需结合容器镜像和发布流程
  决策；无论选择哪种方式，运行时都必须使用同一 inventory 版本生成的文件。
  后续结论：生成的 `checks/*/*.conf` 不入库，也不打包进插件；运行时由引擎在
  `<dataDir>/workspace/` 内生成；本地运行根入口时由 `mise run inventory-write` 在仓库内
  生成（被 `.gitignore` 忽略）。
- 忽略规则未来是否需要纳入统一声明式配置，应另立 Issue，不能通过本 ADR 的 renderer
  隐式解决。

## 当前入口解析约束（2026-09-07）

根 `check.sh` / Makefile 的模块顺序由 `lib/check-modules.sh` 读取 `checks[]`。
该段只使用行内 map（`- {module: ...}`）或 block map（`- module: ...`）形式，
不要对 `checks[]` 使用 YAML anchor、alias 或多行 flow collection。Go 生成器测试会对当前
inventory 比较两侧解析的模块列表与顺序，并随 `mise run test` / CI 运行；此约束不宣称
Bash 的子集解析器支持完整 YAML。
