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
mise run build      # Go + TypeScript + Typert 产物 + Browser Bundle
mise run test       # Go 测试 + node 单元测试 + JSONL 契约测试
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
  静态检查（`go vet`、全部 `check.sh` 的 `bash -n`）-> build -> test。
  浏览器验收依赖本机 Chrome，不进 CI。
- `mise run verify` 是部署前完整门禁（verify-ci + test-ui），由人在部署前手动执行；
  Agent 会话内不要求执行。
- 生产栈更新通过 `mise run deploy` 触发，它不执行 verify；构建、测试或浏览器验证
  失败时不得进入部署流程，也不得以"先上线再修"绕过。
