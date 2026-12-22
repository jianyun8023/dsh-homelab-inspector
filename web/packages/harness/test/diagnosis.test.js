import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DiagnosisContractError,
  DiagnosisService,
  DIAGNOSIS_STATUSES,
  createDiagnosisOrchestrator,
  createDiagnosisRequest
} from '../src/diagnosis.js'

const anomaly = (openedAt = '2026-08-30T10:00:00Z') => ({
  id: 7,
  module: 'adguard-home',
  target: 'lab-dns',
  checkId: 'adguard-home.ready',
  openedAt,
  lastStatus: 'fail',
  lastRunId: 42
})

const input = (openedAt) => ({
  anomaly: anomaly(openedAt),
  runId: 42,
  observedAt: '2026-08-30T10:05:00Z',
  configVersion: 'cfg-1',
  evidence: [
    {
      kind: 'current',
      runId: 42,
      observedAt: '2026-08-30T10:05:00Z',
      checkId: 'adguard-home.ready',
      configVersion: 'cfg-1',
      summary: 'DNS readiness check failed: upstream timeout'
    },
    {
      kind: 'historical',
      runId: 41,
      observedAt: '2026-08-30T09:05:00Z',
      checkId: 'adguard-home.ready',
      configVersion: 'cfg-1',
      summary: 'Previous run was OK'
    }
  ]
})

function fakeModel(calls, error = null) {
  return {
    async complete(args) {
      calls.push(args)
      assert.equal('rawOutput' in args.request, false)
      assert.equal('address' in args.request.anomaly, false)
      if (error) throw error
      return {
        summary: '上游 DNS 响应超时，当前仍为失败。',
        findings: [
          { statement: '当前失败证据指向上游超时；需要人工核对上游可达性。', basis: 'inference', evidence: [args.request.evidence[0].id] },
          { statement: '历史上一次检查曾成功，不能据此覆盖当前失败。', basis: 'historical', evidence: [args.request.evidence[1].id] }
        ]
      }
    }
  }
}

test('canonical diagnosis request only carries scoped evidence and stable references', () => {
  const request = createDiagnosisRequest(input())
  assert.equal(request.schemaVersion, 1)
  assert.equal(request.anomaly.target, 'lab-dns')
  assert.equal(request.evidence[0].source, 'collector')
  assert.match(request.evidence[0].id, /^current:42:adguard-home\.ready:/)
  assert.equal('rawOutput' in request, false)
  assert.throws(() => createDiagnosisRequest({ ...input(), evidence: [{ ...input().evidence[0], runId: 41 }] }), DiagnosisContractError)
})

test('same anomaly cycle reuses a session and keeps per-finding evidence references', async () => {
  const calls = []
  const service = new DiagnosisService({ model: fakeModel(calls), clock: () => new Date('2026-08-30T10:10:00Z') })
  const first = await service.diagnose(input())
  const second = await service.diagnose({ ...input(), observedAt: '2026-08-30T10:06:00Z', evidence: [{ ...input().evidence[0], observedAt: '2026-08-30T10:06:00Z' }, input().evidence[1]] })
  assert.equal(first.status, DIAGNOSIS_STATUSES.READY)
  assert.equal(second.status, DIAGNOSIS_STATUSES.READY)
  assert.equal(first.reused, false)
  assert.equal(second.reused, true)
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(calls[1].session.sessionId, first.sessionId)
  assert.deepEqual(second.findings[0].evidence, [second.evidence[0].id])
  assert.equal(service.getAudit().filter((event) => event.type === 'completed').length, 2)
})

test('recovery closes the cycle key implicitly; a new openedAt gets a new session', async () => {
  const calls = []
  const service = new DiagnosisService({ model: fakeModel(calls) })
  const first = await service.diagnose(input('2026-08-30T10:00:00Z'))
  const recovered = await service.diagnose(input('2026-08-30T11:00:00Z'))
  assert.notEqual(first.sessionId, recovered.sessionId)
  assert.equal(recovered.reused, false)
  assert.equal(service.getSessions().length, 2)
})

test('missing model disables only diagnosis and preserves scoped evidence metadata', async () => {
  const service = new DiagnosisService({ model: null })
  const result = await service.diagnose(input())
  assert.equal(result.status, DIAGNOSIS_STATUSES.DISABLED)
  assert.equal(result.reason, 'model_unavailable')
  assert.equal(result.evidence.length, 2)
  assert.equal(service.getAudit().at(-1).type, 'disabled')
})

test('model failure degrades without throwing or changing the read-only request', async () => {
  const service = new DiagnosisService({ model: fakeModel([], new Error('provider unavailable')) })
  const result = await service.diagnose(input())
  assert.equal(result.status, DIAGNOSIS_STATUSES.DEGRADED)
  assert.equal(result.reason, 'model_failed')
  assert.match(result.warnings[0], /provider unavailable/)
  assert.equal(service.getAudit().at(-1).type, 'failed')
})

test('invalid model evidence citation is rejected as a degraded response', async () => {
  const service = new DiagnosisService({ model: { async complete() { return { summary: 'bad', findings: [{ statement: 'bad', evidence: ['invented'] }] } } } })
  const result = await service.diagnose(input())
  assert.equal(result.status, DIAGNOSIS_STATUSES.DEGRADED)
  assert.equal(result.reason, 'model_failed')
})

test('orchestrator reads a scoped observation before invoking the lifecycle service', async () => {
  const calls = []
  const service = new DiagnosisService({ model: fakeModel(calls) })
  const orchestrator = createDiagnosisOrchestrator({
    service,
    readObservation: async (value) => {
      assert.equal(value.target, 'lab-dns')
      return { runId: 42, observedAt: '2026-08-30T10:05:00Z', configVersion: 'cfg-1', evidence: input().evidence }
    }
  })
  const result = await orchestrator.diagnose(anomaly())
  assert.equal(result.status, DIAGNOSIS_STATUSES.READY)
  assert.equal(calls.length, 1)
})
