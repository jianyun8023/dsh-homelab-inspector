# Harness 自主进化闭环：开发态 Agent 标准迭代流程

本文档定义开发态 Agent 在 NestWatch 仓库中迭代 Harness 插件与驾驶舱 UI 的标准闭环。
自主进化止于"产生并验证可审查变更"，不包括自行部署到生产环境。

## 标准迭代流程

```text
读取需求/缺口
  -> 读取当前实现与只读契约
  -> 修改 web/packages/harness/（展示与交互层）
  -> mise run build
  -> mise run test
  -> （仅交互/视觉行为变更时）mise run test-ui
  -> 输出变更、证据和剩余风险供人审查
```

### 1. 读取需求与当前实现

- 先读 `web/packages/harness/src/` 的实际代码和测试，不要只依据方案文档判断完成度。
- 确认需求是否属于展示/交互层；如果需要改 Collector、JSONL 契约或 inventory，必须停下来与人确认，
  这些是 UI 的只读契约，不得为了方便 UI 而擅自破坏。

### 2. 修改边界

- UI 迭代只允许修改 `web/packages/harness/`；展示组件位于 `src/client/components/`。
- 组件只能从 projection store 经 props 消费数据；RPC 必须经过 `src/client/homelab-api.js` 白名单，
  禁止组件直接 `fetch`/`WebSocket` 或引用采集引擎模块、typert 产物。
- 该边界由 `test/boundary.test.js` 静态守护，违反时 `mise run test` 直接失败。
- 纯派生逻辑（如 `src/client/sites.js` 的站点分组）必须与组件分离并配 node 单元测试。

### 3. 构建、测试与浏览器验证

```sh
mise run build      # TypeScript + Typert 产物 + Browser Bundle + 采集引擎产物
mise run test       # node 单元/边界测试 + JSONL 契约测试 + 根巡检入口测试
mise run test-ui    # Playwright 驱动本机 Chrome，桌面 1440×900 与手机 390×844 双视口验收
```

- 每次迭代必须执行 `mise run build` 和 `mise run test`。
- `mise run test-ui` 只在变更涉及交互行为、布局或视觉结果时执行（新页面、交互逻辑、
  响应式布局调整等）；纯文案、样式微调或纯派生逻辑改动可跳过浏览器验证。
- 新增页面/交互时，同步扩展 `scripts/browser-acceptance.js` 的桌面与手机断言，
  使验证可重复而不是一次性人工点击。

### 4. 证据归档

- 常规迭代不强制归档证据；里程碑收尾或用户明确要求时，才归档到私有配置库（证据可能含
  站点信息，不提交到本仓库），按 `<milestone>/<issue-or-slug>/` 组织，
  至少包含 `report.md`（commit、环境、命令、退出码、真值抽查、未验证项）与双视口截图。
- 运行 `NESTWATCH_UI_EVIDENCE_DIR=/tmp/ui-acceptance/<milestone>/<slug> mise run test-ui`
  可把验收截图写到仓库外的临时目录，再整理归档到私有配置库。
- DEMO fixture 截图只用于交互评审，不能作为真实 Homelab 状态证据。

### 5. 失败门禁

- CI（`.github/workflows/verify.yml`）在 push 与 PR 时执行 `mise run verify-ci`：
  静态检查（全部 `check.sh` 与 shell 库、脚本的 `bash -n`）-> 站点数据扫描 -> build -> test。
  浏览器验收依赖本机 Chrome，不进 CI。
- `mise run verify` 是安装到生产 profile 前的完整门禁（verify-ci + test-ui），由人手动执行；
  Agent 会话内不要求执行。
- 生产是 DSH Desktop 的 `desktop` profile，由人按
  [运行手册](ops-deployment-backup-upgrade-rollback.md)安装或升级插件，没有自动部署命令。构建、测试
  或浏览器验证失败时不得安装到生产 profile，也不得以"先上线再修"绕过。
