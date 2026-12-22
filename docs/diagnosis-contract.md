# 只读 AI 诊断边界（Issue #48）

## 当前决策

当前生产 Harness 没有一个能够安全取得“当前模型配置”并执行一次辅助模型调用的 Host 入口；
`homelab-readonly` preset 也只登记 Collector 的只读工具。因此本次只接入可审查的内部边界，
不新增生产 Remote、preset 工具或 Collector 路由。后续接线必须沿用此契约，并先在 Host 侧验证
模型来源、凭据缺失和调用取消语义。

实现位于 `web/packages/harness/src/diagnosis.js`，其中 `createDiagnosisOrchestrator` 是可注入
只读 Collector reader 的 Host 编排 seam；它不读取原始巡检输出，不接受任意查询，也不执行
任何基础设施写操作。

## Request（schemaVersion = 1）

```json
{
  "schemaVersion": 1,
  "anomaly": {
    "id": 7,
    "module": "dns",
    "target": "lab-dns",
    "checkId": "adguard-home.ready",
    "lastStatus": "fail",
    "openedAt": "2026-08-30T10:00:00Z",
    "lastRunId": 42
  },
  "runId": 42,
  "observedAt": "2026-08-30T10:05:00Z",
  "checkId": "adguard-home.ready",
  "configVersion": "cfg-1",
  "evidence": [
    {
      "id": "current:42:dns.ready:2026-08-30T10:05:00Z",
      "kind": "current",
      "source": "collector",
      "runId": 42,
      "observedAt": "2026-08-30T10:05:00Z",
      "checkId": "adguard-home.ready",
      "configVersion": "cfg-1",
      "summary": "DNS readiness check failed: upstream timeout"
    }
  ]
}
```

`current` 证据必须逐字段匹配 `runId`、`observedAt`、`checkId`、`configVersion`；可选的
`historical` 证据仍必须来自已登记的只读摘要。`source` 只能是 `collector`、`prometheus`、
`loki` 或 `storage`。`rawOutput`、PromQL/LogQL、凭据、地址猜测和未登记字段不会进入 request。

## Response

响应状态为 `ready`、`disabled` 或 `degraded`：

- `ready`：模型返回逐条 `findings`。每条 finding 必须声明 `basis`（`current`、`historical`
  或 `inference`）并引用 request 中存在的 evidence id；`current`/`historical` finding
  只能引用同类证据，`inference` 可同时引用两类；模型不能伪造引用。
- `disabled`：没有模型或凭据时返回，不影响 overview、巡检、历史和其他只读能力。
- `degraded`：模型调用失败或响应契约不合规时返回；保留只读证据和失败原因，不把失败说成
  基础设施恢复。

响应中的 `sessionId` 和 `cycleKey` 仅标识诊断会话，不改变 Collector 的异常级别或恢复真值。

## 会话与审计

周期键为 `module:target:checkId:openedAt`。同一异常周期的后续 run 复用同一 session；当异常
恢复并重新打开时，`openedAt` 变化，创建新 session。审计只记录事件类型、周期、runId、时间、
checkId、configVersion、sessionId 和结果计数；不保存 prompt、raw output、模型正文或秘密。

模型适配器只需实现：

```js
async complete({ request, session, history, signal }) {
  return {
    summary: '…',
    findings: [{
      statement: '…',
      basis: 'inference',
      evidence: ['current:42:dns.ready:2026-08-30T10:05:00Z']
    }]
  }
}
```

`generate` 可作为同义方法用于测试。真实模型接入前必须补充 Host 入口的权限和取消验证，
并继续保持生产 preset 无 Shell、文件编辑、Web Fetch、子 Agent 和写操作。
