/**
 * Read-only diagnosis boundary.
 *
 * This module deliberately knows nothing about Collector transport, Harness
 * permissions, or a particular model adapter.  A caller supplies the
 * canonical anomaly observation and an optional model implementing
 * `complete({ request, session, history, signal })` (or `generate`).  Keeping
 * this seam small lets tests prove the lifecycle with a fake model without
 * granting the production preset another tool or a write capability.
 */

export const DIAGNOSIS_SCHEMA_VERSION = 1
export const DIAGNOSIS_STATUSES = Object.freeze({
  READY: 'ready',
  DISABLED: 'disabled',
  DEGRADED: 'degraded'
})

const MAX_SUMMARY_LENGTH = 2_000
const MAX_FINDINGS = 12
const MAX_EVIDENCE = 64

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

const asString = (value, field) => {
  if (typeof value !== 'string' || value.trim() === '') throw new DiagnosisContractError(`${field} is required`)
  return value.trim()
}

const asPositiveInteger = (value, field) => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new DiagnosisContractError(`${field} must be a positive integer`)
  return value
}

const asStatus = (value) => {
  if (!['ok', 'warn', 'fail'].includes(value)) throw new DiagnosisContractError('anomaly.lastStatus must be ok, warn, or fail')
  return value
}

function shortSummary(value) {
  const summary = asString(value, 'evidence.summary')
  if (summary.length > MAX_SUMMARY_LENGTH) throw new DiagnosisContractError('evidence.summary is too long')
  return summary
}

function evidenceId(value) {
  return `${value.kind}:${value.runId}:${value.checkId}:${value.observedAt}`
}

function normalizeEvidence(input, request) {
  const source = Array.isArray(input) ? input : []
  if (source.length > MAX_EVIDENCE) throw new DiagnosisContractError(`evidence exceeds ${MAX_EVIDENCE} items`)
  const seen = new Set()
  return source.map((item) => {
    if (!item || typeof item !== 'object') throw new DiagnosisContractError('evidence item must be an object')
    const kind = item.kind === 'historical' ? 'historical' : item.kind === 'current' ? 'current' : null
    if (!kind) throw new DiagnosisContractError('evidence.kind must be current or historical')
    const runId = asPositiveInteger(item.runId, 'evidence.runId')
    const observedAt = asString(item.observedAt, 'evidence.observedAt')
    const checkId = asString(item.checkId, 'evidence.checkId')
    const configVersion = asString(item.configVersion, 'evidence.configVersion')
    const sources = ['collector', 'prometheus', 'loki', 'storage']
    if (item.source !== undefined && !sources.includes(item.source)) throw new DiagnosisContractError('evidence.source is not a registered read-only source')
    const source = item.source || 'collector'
    const normalized = {
      id: evidenceId({ kind, runId, checkId, observedAt }),
      kind,
      source,
      runId,
      observedAt,
      checkId,
      configVersion,
      summary: shortSummary(item.summary)
    }
    if (seen.has(normalized.id)) throw new DiagnosisContractError(`duplicate evidence: ${normalized.id}`)
    seen.add(normalized.id)
    if (kind === 'current' && (runId !== request.runId || observedAt !== request.observedAt || checkId !== request.checkId || configVersion !== request.configVersion)) {
      throw new DiagnosisContractError('current evidence must match the anomaly observation')
    }
    return normalized
  })
}

/**
 * Build a canonical request from a projection anomaly and read-only summaries.
 * Raw output, arbitrary queries, and caller-supplied target identity are not
 * copied into the request.
 */
export function createDiagnosisRequest(input = {}) {
  const anomaly = input.anomaly || {}
  const id = asPositiveInteger(anomaly.id, 'anomaly.id')
  const module = asString(anomaly.module, 'anomaly.module')
  const target = asString(anomaly.target, 'anomaly.target')
  const checkId = asString(anomaly.checkId, 'anomaly.checkId')
  const openedAt = asString(anomaly.openedAt, 'anomaly.openedAt')
  if (anomaly.closedAt) throw new DiagnosisContractError('cannot diagnose a recovered anomaly')
  const lastRunId = asPositiveInteger(anomaly.lastRunId, 'anomaly.lastRunId')
  const lastStatus = asStatus(anomaly.lastStatus)
  const runId = asPositiveInteger(input.runId ?? lastRunId, 'runId')
  const observedAt = asString(input.observedAt, 'observedAt')
  const configVersion = asString(input.configVersion, 'configVersion')
  if (runId !== lastRunId) throw new DiagnosisContractError('runId must match anomaly.lastRunId')
  const request = {
    schemaVersion: DIAGNOSIS_SCHEMA_VERSION,
    anomaly: { id, module, target, checkId, lastStatus, openedAt, lastRunId },
    runId,
    observedAt,
    checkId,
    configVersion,
    evidence: []
  }
  request.evidence = normalizeEvidence(input.evidence, request)
  if (!request.evidence.some((item) => item.kind === 'current')) throw new DiagnosisContractError('at least one current evidence item is required')
  return deepFreeze(request)
}

function cycleKey(request) {
  const { anomaly } = request
  return `${anomaly.module}:${anomaly.target}:${anomaly.checkId}:${anomaly.openedAt}`
}

function sessionId(sequence) {
  return `diagnosis-${sequence}`
}

function failureMessage(error) {
  const message = error instanceof Error ? error.message : String(error || 'model call failed')
  return message.slice(0, 500)
}

function normalizeModelResponse(value, request) {
  if (!value || typeof value !== 'object') throw new DiagnosisContractError('model response must be an object')
  const summary = shortSummary(value.summary)
  const allowed = new Map(request.evidence.map((item) => [item.id, item]))
  const findings = Array.isArray(value.findings) ? value.findings.slice(0, MAX_FINDINGS) : []
  if (!findings.length) throw new DiagnosisContractError('model response must contain findings')
  const normalized = findings.map((finding) => {
    if (!finding || typeof finding !== 'object') throw new DiagnosisContractError('finding must be an object')
    const statement = shortSummary(finding.statement)
    const refs = Array.isArray(finding.evidence) ? finding.evidence : []
    if (!refs.length) throw new DiagnosisContractError('each finding must cite evidence')
    const evidence = refs.map((ref) => {
      if (typeof ref !== 'string' || !allowed.has(ref)) throw new DiagnosisContractError(`finding cites unknown evidence: ${ref}`)
      return ref
    })
    const basis = ['current', 'historical', 'inference'].includes(finding.basis) ? finding.basis : 'inference'
    if (basis === 'current' && evidence.some((ref) => allowed.get(ref).kind !== 'current')) throw new DiagnosisContractError('current finding must cite current evidence')
    if (basis === 'historical' && evidence.some((ref) => allowed.get(ref).kind !== 'historical')) throw new DiagnosisContractError('historical finding must cite historical evidence')
    return { statement, basis, evidence }
  })
  return { summary, findings: normalized }
}

export class DiagnosisContractError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DiagnosisContractError'
  }
}

/**
 * In-memory lifecycle coordinator. The audit log contains metadata only; it
 * never stores prompts, raw output, credentials, or model response text.
 */
export class DiagnosisService {
  constructor(options = {}) {
    this.model = options.model || null
    this.modelAvailable = options.modelAvailable ?? Boolean(this.model)
    this.clock = options.clock || (() => new Date())
    this.sessions = options.sessions || new Map()
    this.audit = options.audit || []
    this.sequence = options.sequence || 0
  }

  auditEvent(type, request, session, extra = {}) {
    const event = {
      type,
      at: new Date(this.clock()).toISOString(),
      cycleKey: cycleKey(request),
      anomalyId: request.anomaly.id,
      runId: request.runId,
      observedAt: request.observedAt,
      checkId: request.checkId,
      configVersion: request.configVersion,
      sessionId: session?.sessionId || null,
      ...extra
    }
    this.audit.push(Object.freeze(event))
    return event
  }

  async diagnose(input, options = {}) {
    let request
    try {
      request = createDiagnosisRequest(input)
    } catch (error) {
      if (error instanceof DiagnosisContractError) throw error
      throw new DiagnosisContractError(failureMessage(error))
    }
    const key = cycleKey(request)
    let session = this.sessions.get(key)
    let reused = true
    if (!session) {
      reused = false
      session = { sessionId: sessionId(++this.sequence), cycleKey: key, openedAt: request.anomaly.openedAt, turnCount: 0 }
      this.sessions.set(key, session)
    }
    this.auditEvent('requested', request, session, { reused })
    if (!this.modelAvailable || !this.model) {
      this.auditEvent('disabled', request, session, { reason: 'model_unavailable' })
      return { schemaVersion: DIAGNOSIS_SCHEMA_VERSION, status: DIAGNOSIS_STATUSES.DISABLED, reason: 'model_unavailable', sessionId: session.sessionId, cycleKey: key, reused, findings: [], evidence: request.evidence, warnings: ['未配置模型或凭据，已禁用 AI 诊断；只读巡检不受影响。'] }
    }
    try {
      const call = this.model.complete || this.model.generate
      if (typeof call !== 'function') throw new Error('model does not implement complete or generate')
      const value = await call.call(this.model, { request, session: { ...session }, history: this.audit.filter((item) => item.sessionId === session.sessionId), signal: options.signal })
      const response = normalizeModelResponse(value, request)
      session.turnCount += 1
      this.auditEvent('completed', request, session, { findingCount: response.findings.length })
      return { schemaVersion: DIAGNOSIS_SCHEMA_VERSION, status: DIAGNOSIS_STATUSES.READY, sessionId: session.sessionId, cycleKey: key, reused, ...response, evidence: request.evidence }
    } catch (error) {
      const message = failureMessage(error)
      this.auditEvent('failed', request, session, { reason: message })
      return { schemaVersion: DIAGNOSIS_SCHEMA_VERSION, status: DIAGNOSIS_STATUSES.DEGRADED, reason: 'model_failed', sessionId: session.sessionId, cycleKey: key, reused, findings: [], evidence: request.evidence, warnings: [`AI 诊断暂不可用：${message}`] }
    }
  }

  getAudit() {
    return this.audit.map((event) => ({ ...event }))
  }

  getSessions() {
    return [...this.sessions.values()].map((session) => ({ ...session }))
  }
}

/**
 * Optional Host-side orchestration seam. The reader is expected to call only
 * the existing typed Collector read APIs and return summaries; the service
 * still canonicalizes and validates every field before a model sees it.
 */
export function createDiagnosisOrchestrator({ readObservation, service } = {}) {
  if (typeof readObservation !== 'function') throw new TypeError('readObservation is required')
  if (!(service instanceof DiagnosisService)) throw new TypeError('service must be a DiagnosisService')
  return {
    async diagnose(anomaly, options = {}) {
      const observation = await readObservation({ ...anomaly }, options.signal)
      if (!observation || typeof observation !== 'object') throw new DiagnosisContractError('readObservation must return an observation')
      return service.diagnose({ anomaly, ...observation }, options)
    }
  }
}
