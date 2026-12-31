import type {
  ProtectionCondition,
  ProtectionDefinition,
  ProtectionExecution,
  ProtectionItem,
  ProtectionObservation,
  ProtectionObject,
  ProtectionRetention,
  ProtectionStatus
} from '../model.js'
import type { ProtectionSource } from './protection.js'
import { zonedInstant, nextAt, executionSchedule } from './protection-time.js'
import { formatInstant, formatOptionalInstant } from '../time.js'
import {
  pointerString,
  rawString,
  parseJsonValue,
  asJsonObject,
  stringValue,
  firstRunID,
  newObservationExecution
} from './protection-evidence.js'
import { messageOf } from '../util.js'
import { type CommandRunner, sshArgs } from './protection-command.js'

// ---------------------------------------------------------------------------
// Proxmox / PBS（← pve.go）
// ---------------------------------------------------------------------------

/** Go `time.RFC3339`（整秒）字符串，用作任务分组键。 */
function formatRFC3339Seconds(value: Date): string {
  return `${value.toISOString().slice(0, 19)}Z`
}

/** 对应 Go `jsonString`：数字也接受并转成十进制字符串。 */
function jsonStringValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  throw new Error('expected string or number field')
}

/** 对应 Go `stringList`：单值、数组、逗号分隔都接受。 */
function stringListValue(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const rawValues = Array.isArray(value) ? value : [value]
  const result: string[] = []
  for (const raw of rawValues) {
    let text: string
    if (typeof raw === 'string') text = raw
    else if (typeof raw === 'number') text = String(raw)
    else throw new Error('expected string or number list item')
    for (const part of text.split(',')) {
      const trimmed = part.trim()
      if (trimmed !== '') result.push(trimmed)
    }
  }
  return result
}

/** 对应 Go `jsonInt`：缺失/非法都返回 0。 */
function jsonIntValue(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  return 0
}

/** 对应 Go `decodeList`：先按数组解码，再按 `{"data": [...]}` 包络解码。 */
function decodeList(raw: string): unknown[] {
  const value = parseJsonValue(raw)
  if (value === null) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'object') {
    const data = (value as Record<string, unknown>).data
    return Array.isArray(data) ? data : []
  }
  throw new Error('expected a JSON array or {"data": [...]}')
}

/** 对应 Go `unixTime`：秒或毫秒时间戳；<=0 或不可解析返回 null。 */
function unixTime(raw: unknown): Date | null {
  if (raw === undefined || raw === null) return null
  let text: string
  if (typeof raw === 'number') text = String(raw)
  else if (typeof raw === 'string') text = raw
  else return null
  let value = Number.parseFloat(text.trim())
  if (!Number.isFinite(value) || value <= 0) return null
  if (value > 1e12) value /= 1000
  const seconds = Math.trunc(value)
  const nanos = Math.round((value - seconds) * 1e9)
  return new Date(seconds * 1000 + Math.round(nanos / 1e6))
}

/** 对应 Go `durationBetween`。 */
function durationBetween(started: Date | null, finished: Date | null): number | null {
  if (started == null || finished == null || finished.getTime() < started.getTime()) return null
  return Math.trunc((finished.getTime() - started.getTime()) / 1000)
}

const PVE_LOG_BACKUP_START = /backup started at (.+)$/i
const PVE_LOG_BACKUP_FINISH = /backup finished at (.+)$/i
const PVE_LOG_FAILED_AT = /failed at (.+)$/i
const PVE_LOG_OBJECT = /starting backup of (?:vm|ct) ([0-9]+)/i
const PVE_LOG_ERROR = /backup of (?:vm|ct) ([0-9]+) failed(?:\s*-\s*(.*))?$/i

interface PveBackupConfig {
  id: string
  storage: string
  schedule: string
  vmid: string[]
  enabled: unknown
  prune: unknown
}

interface PveTask {
  upid: string
  node: string
  type: string
  id: string
  status: string
  exitStatus: string
  startTime: unknown
  endTime: unknown
  error: string
}

interface PveLogLine {
  number: number
  text: string
}

function parsePveBackupConfigs(raw: string): PveBackupConfig[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE backup config')
    return {
      id: stringValue(record.id),
      storage: stringValue(record.storage),
      schedule: stringValue(record.schedule),
      vmid: stringListValue(record.vmid),
      enabled: record.enabled,
      prune: record['prune-backups']
    }
  })
}

function parsePveTasks(raw: string): PveTask[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE task')
    return {
      upid: stringValue(record.upid),
      node: stringValue(record.node),
      type: stringValue(record.type),
      id: jsonStringValue(record.id),
      status: stringValue(record.status),
      exitStatus: stringValue(record.exitstatus),
      startTime: record.starttime,
      endTime: record.endtime,
      error: ''
    }
  })
}

function parsePveLogLines(raw: string): PveLogLine[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE task log')
    return { number: jsonIntValue(record.n), text: stringValue(record.t) }
  })
}

/** 对应 Go `pveBackupConfig.Retention`；prune 缺失/null 或不是对象时返回 null。 */
function pveRetention(prune: unknown): ProtectionRetention | null {
  if (prune === undefined || prune === null) return null
  if (typeof prune !== 'object' || Array.isArray(prune)) return null
  const values = prune as Record<string, unknown>
  return {
    keepLast: jsonIntValue(values['keep-last']),
    daily: jsonIntValue(values['keep-daily']),
    weekly: jsonIntValue(values['keep-weekly']),
    monthly: jsonIntValue(values['keep-monthly']),
    yearly: jsonIntValue(values['keep-yearly'])
  }
}

/** 对应 Go `backupConfigEnabled`。 */
function backupConfigEnabled(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'object') return true
  const text = String(value).trim().replace(/^"|"$/g, '').trim()
  return text.toLowerCase() !== 'false'
}

/** 对应 Go `selectBackupConfig`：按 jobId/storage/schedule 唯一匹配，禁用配置跳过。 */
function selectBackupConfig(
  configs: PveBackupConfig[],
  definition: ProtectionDefinition
): PveBackupConfig | null {
  const matches = configs.filter((config) => {
    if (
      !(
        config.id === definition.jobId ||
        config.storage === definition.target ||
        (config.schedule !== '' && config.schedule === definition.schedule)
      )
    ) {
      return false
    }
    return backupConfigEnabled(config.enabled)
  })
  if (matches.length === 1) return matches[0]
  if (matches.length === 0 && configs.length === 1 && backupConfigEnabled(configs[0].enabled)) {
    return configs[0]
  }
  return null
}

/** 对应 Go `normalizeObjectID`。 */
function normalizeObjectID(value: string): string {
  let result = value.trim().toLowerCase()
  for (const prefix of ['vm/', 'ct/', 'vmid/']) {
    if (result.startsWith(prefix)) result = result.slice(prefix.length)
  }
  if (result.startsWith('vm ')) result = result.slice(3)
  result = result.trim()
  if (result.startsWith('ct ')) result = result.slice(3)
  return result.trim()
}

/** 对应 Go `pveTimeRaw`：按任务时区解析 `YYYY-MM-DD HH:MM:SS`，返回 Unix 秒。 */
function pveTimeRaw(value: string, timezone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim())
  if (match == null) return null
  const parsed = zonedInstant(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    timezone
  )
  if (parsed == null) return null
  return Math.trunc(parsed.getTime() / 1000)
}

/** 对应 Go `parsePVELog`：把父任务日志解析成对象级结果。 */
function parsePveLog(lines: PveLogLine[], timezone: string, runId: string): PveTask[] {
  const result: PveTask[] = []
  let current: PveTask | null = null
  const appendCurrent = (): void => {
    if (current != null) result.push(current)
    current = null
  }
  for (const line of lines) {
    const text = line.text.trim()
    const objectMatch = PVE_LOG_OBJECT.exec(text)
    if (objectMatch != null) {
      appendCurrent()
      current = {
        upid: runId,
        node: '',
        type: 'vzdump',
        id: objectMatch[1],
        status: 'running',
        exitStatus: '',
        startTime: null,
        endTime: null,
        error: ''
      }
      continue
    }
    if (current == null) continue
    const startMatch = PVE_LOG_BACKUP_START.exec(text)
    if (startMatch != null) {
      current.startTime = pveTimeRaw(startMatch[1], timezone)
      continue
    }
    const finishMatch = PVE_LOG_BACKUP_FINISH.exec(text)
    if (finishMatch != null) {
      current.endTime = pveTimeRaw(finishMatch[1], timezone)
      current.status = 'stopped'
      current.exitStatus = 'OK'
      continue
    }
    const failedMatch = PVE_LOG_FAILED_AT.exec(text)
    if (failedMatch != null) {
      current.endTime = pveTimeRaw(failedMatch[1], timezone)
      current.status = 'failed'
      current.exitStatus = 'ERROR'
      continue
    }
    const errorMatch = PVE_LOG_ERROR.exec(text)
    if (errorMatch != null && errorMatch[1] === current.id) {
      current.status = 'failed'
      current.exitStatus = 'ERROR'
      if (current.error === '') current.error = (errorMatch[2] ?? '').trim()
      continue
    }
    const lowerText = text.toLowerCase()
    if (lowerText.includes('connection failed') && current.error === '') current.error = text
    const errorIndex = lowerText.indexOf('error:')
    if (errorIndex >= 0 && current.error === '') {
      current.error = text.slice(errorIndex + 'error:'.length).trim()
    }
  }
  appendCurrent()
  return result
}

function pveItem(object: ProtectionObject, task: PveTask, now: Date): ProtectionItem {
  const started = unixTime(task.startTime)
  const finished = unixTime(task.endTime)
  const condition = task.exitStatus.trim().toLowerCase()
  let status: ProtectionStatus = 'fail'
  if (condition === 'ok' || (condition === '' && task.status.trim().toLowerCase() === 'ok')) {
    status = 'ok'
  } else if (task.exitStatus === '' && task.status === '') {
    status = 'unknown'
  }
  let errorValue: string | null = null
  if (status !== 'ok') {
    let message = task.error.trim()
    if (message === '') {
      message = `PVE task status: ${[task.status, task.exitStatus].join(' / ').trim()}`
      if (message.trim() === 'PVE task status:') message = 'PVE task did not report success'
    }
    errorValue = message
  }
  const observedAt = formatInstant(now)
  const run = pointerString(task.upid)
  return {
    objectId: object.id,
    objectType: object.kind,
    name: object.name,
    status,
    startedAt: formatOptionalInstant(started),
    finishedAt: formatOptionalInstant(finished),
    durationSeconds: durationBetween(started, finished),
    error: errorValue,
    runId: run,
    observedAt,
    evidence: [{ kind: 'pve-task', ref: task.upid, runId: run, observedAt }]
  }
}

function pveStatus(execution: ProtectionExecution): [ProtectionStatus, ProtectionCondition] {
  if (execution.items.length === 0) return ['unknown', 'unknown']
  let hasFail = false
  let hasIncomplete = false
  let hasNonFail = false
  for (const item of execution.items) {
    if (item.status === 'fail') hasFail = true
    else hasNonFail = true
    if (item.status !== 'ok') hasIncomplete = true
  }
  if (hasFail) return ['fail', hasNonFail ? 'partial' : 'failed']
  if (hasIncomplete) return ['warn', 'partial']
  if (execution.scheduledAt != null && execution.startedAt != null) {
    const scheduled = Date.parse(execution.scheduledAt)
    const started = Date.parse(execution.startedAt)
    if (started > scheduled + 5 * 60 * 1000) return ['warn', 'late']
  }
  return ['ok', 'on_time']
}

function rawPveEvidence(configRaw: string, taskRaw: string, logRaw: string | null): string | null {
  try {
    const value: Record<string, unknown> = {
      config: parseJsonValue(configRaw),
      tasks: parseJsonValue(taskRaw)
    }
    if (logRaw != null && logRaw !== '') value.log = parseJsonValue(logRaw)
    return rawString(value)
  } catch {
    // 对应 Go：json.Marshal 失败时 RawEvidence 保持 nil，不掩盖来源错误。
    return null
  }
}

interface PveTaskGroup {
  scheduled: Date | null
  latestStarted: Date | null
  tasks: PveTask[]
}

/**
 * 把 PVE 配置 + 任务列表 + 父任务日志投影成对象级执行结果。
 * 与 Go `buildPVEExecution` 逐段对应；任何来源字段缺失都保留为未知，不伪造成功。
 */
async function buildPveExecution(
  definition: ProtectionDefinition,
  config: PveBackupConfig,
  tasks: PveTask[],
  configRaw: string,
  taskRaw: string,
  now: Date,
  readTaskLog: (task: PveTask, signal?: AbortSignal) => Promise<string>,
  signal?: AbortSignal
): Promise<ProtectionExecution> {
  const schedule = definition.schedule !== '' ? definition.schedule : config.schedule
  const execution = newObservationExecution(definition, now, nextAt(schedule, definition.timezone, now))
  // Go `buildPVEExecution` 的初始条件是 unknown；只有对象级结果齐全后才推进。
  execution.condition = 'unknown'
  execution.evidence = [
    {
      kind: 'pve-cluster-backup-config',
      ref: `ssh://${definition.source}/pvesh/cluster/backup`,
      runId: null,
      observedAt: formatInstant(now),
      summary: 'PVE cluster backup configuration'
    }
  ]
  if (tasks.length === 0) {
    const message = 'no matching vzdump task result'
    execution.error = message
    execution.evidence.push({
      kind: 'pve-task-list',
      ref: `ssh://${definition.source}/pvesh/cluster/tasks`,
      runId: null,
      observedAt: formatInstant(now),
      summary: message
    })
    execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, null)
    return execution
  }

  const expected = new Map<string, ProtectionObject>()
  for (const object of definition.included) expected.set(normalizeObjectID(object.id), object)
  const groups = new Map<string, PveTaskGroup>()
  for (const task of tasks) {
    if (task.type !== '' && !task.type.toLowerCase().includes('vzdump')) continue
    const objectID = normalizeObjectID(task.id)
    if (objectID !== '' && !expected.has(objectID)) continue
    if (task.upid === '') continue
    const started = unixTime(task.startTime)
    if (started == null) continue
    const scheduled = executionSchedule(schedule, definition.timezone, started)
    const key = scheduled != null ? formatRFC3339Seconds(scheduled) : started.toISOString().slice(0, 10)
    let group = groups.get(key)
    if (group == null) {
      group = { scheduled, latestStarted: started, tasks: [] }
      groups.set(key, group)
    }
    if (group.latestStarted == null || started.getTime() > group.latestStarted.getTime()) {
      group.latestStarted = started
    }
    group.tasks.push(task)
  }
  if (groups.size === 0) {
    execution.error = 'matching tasks had no usable start time'
    execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, null)
    return execution
  }
  let selected: PveTaskGroup | null = null
  for (const group of groups.values()) {
    if (
      selected == null ||
      (group.latestStarted != null &&
        (selected.latestStarted == null || group.latestStarted.getTime() > selected.latestStarted.getTime()))
    ) {
      selected = group
    }
  }
  const group = selected as PveTaskGroup
  let parentTask: PveTask | null = null
  for (const task of group.tasks) {
    if (task.id === '' && task.upid !== '') {
      parentTask = task
      break
    }
  }
  if (parentTask != null) {
    execution.executionId = `${definition.jobId}:${parentTask.upid}`
  } else if (group.tasks[0]?.upid !== '') {
    execution.executionId = `${definition.jobId}:${group.tasks[0].upid}`
  }
  let parentStatus = ''
  let taskLogRaw: string | null = null
  if (parentTask != null) {
    parentStatus = parentTask.status
    const observedAt = formatInstant(now)
    const parentRun = pointerString(parentTask.upid)
    try {
      taskLogRaw = await readTaskLog(parentTask, signal)
    } catch (error) {
      const message = `read PVE task log: ${messageOf(error)}`
      execution.error = message
      execution.evidence.push({
        kind: 'pve-task-log',
        ref: parentTask.upid,
        runId: parentRun,
        observedAt,
        summary: message
      })
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
    let logLines: PveLogLine[]
    try {
      logLines = parsePveLogLines(taskLogRaw)
    } catch (error) {
      const message = `decode PVE task log: ${messageOf(error)}`
      execution.error = message
      execution.evidence.push({
        kind: 'pve-task-log',
        ref: parentTask.upid,
        runId: parentRun,
        observedAt,
        summary: message
      })
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
    group.tasks = parsePveLog(logLines, definition.timezone, parentTask.upid)
  }
  if (group.scheduled != null) execution.scheduledAt = formatInstant(group.scheduled)
  let startedAt: Date | null = null
  let finishedAt: Date | null = null
  for (const task of group.tasks) {
    // 父任务日志可能包含其他 VM/CT。清单外的结果只留在原始证据中。
    const object = expected.get(normalizeObjectID(task.id))
    if (object == null) continue
    const item = pveItem(object, task, now)
    execution.items.push(item)
    const itemStarted = item.startedAt == null ? null : new Date(item.startedAt)
    const itemFinished = item.finishedAt == null ? null : new Date(item.finishedAt)
    if (startedAt == null || (itemStarted != null && itemStarted.getTime() < startedAt.getTime())) {
      startedAt = itemStarted
    }
    if (itemFinished != null && (finishedAt == null || itemFinished.getTime() > finishedAt.getTime())) {
      finishedAt = itemFinished
    }
  }
  if (parentTask != null) {
    const skipped = group.tasks.length - execution.items.length
    if (execution.items.length === 0) {
      execution.error = skipped === 0
        ? 'PVE task log contained no object-level backup results'
        : 'PVE task log contained no matching object-level backup results'
    }
    execution.evidence.push({
      kind: 'pve-task-log',
      ref: `ssh://${definition.source}/nodes/${parentTask.node}/tasks/${parentTask.upid}/log`,
      runId: pointerString(parentTask.upid),
      observedAt: formatInstant(now),
      summary: execution.error ?? (skipped > 0
        ? `PVE task log skipped ${skipped} object results outside inventory`
        : 'PVE task log parsed into object results')
    })
    if (execution.items.length === 0) {
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
  }
  const seen = new Set<string>()
  for (const item of execution.items) seen.add(normalizeObjectID(item.objectId))
  for (const [key, object] of expected) {
    if (seen.has(key)) continue
    const message = 'no task result for object in latest execution'
    execution.items.push({
      objectId: object.id,
      objectType: object.kind,
      name: object.name,
      status: 'unknown',
      startedAt: null,
      finishedAt: null,
      durationSeconds: null,
      error: message,
      runId: null,
      observedAt: formatInstant(now),
      evidence: [
        {
          kind: 'pve-task-list',
          ref: `ssh://${definition.source}/pvesh/cluster/tasks`,
          runId: null,
          observedAt: formatInstant(now),
          summary: message
        }
      ]
    })
  }
  if (parentTask != null) {
    const parentStarted = unixTime(parentTask.startTime)
    const parentFinished = unixTime(parentTask.endTime)
    if (parentStarted != null) startedAt = parentStarted
    if (parentFinished != null) finishedAt = parentFinished
  }
  execution.startedAt = formatOptionalInstant(startedAt)
  execution.finishedAt = formatOptionalInstant(finishedAt)
  execution.nextAt = formatOptionalInstant(nextAt(schedule, definition.timezone, now))
  execution.durationSeconds = durationBetween(startedAt, finishedAt)
  execution.runId = firstRunID(execution.items)
  execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
  const [status, condition] = pveStatus(execution)
  execution.status = status
  execution.condition = condition
  if (parentStatus !== '' && parentStatus.toLowerCase() !== 'ok' && execution.error == null) {
    execution.error = `PVE backup job status: ${parentStatus}`
  }
  return execution
}

/**
 * Proxmox/PBS 来源：通过 SSH 执行 `pvesh`（只读 GET），不直连 PVE/PBS HTTP API。
 * 传输层可注入，测试用假 CommandRunner 复现 Go `pve_test.go` 的夹具。
 */
export class ProxmoxSource implements ProtectionSource {
  readonly stableExecutionIds = true

  constructor(private readonly run: CommandRunner) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let configRaw: string
    try {
      configRaw = await this.run(
        'ssh',
        sshArgs(definition.source, ['pvesh', 'get', '/cluster/backup', '--output-format', 'json']),
        signal
      )
    } catch (error) {
      throw new Error(`read PVE backup config: ${messageOf(error)}`)
    }
    let configs: PveBackupConfig[]
    try {
      configs = parsePveBackupConfigs(configRaw)
    } catch (error) {
      throw new Error(`decode PVE backup config: ${messageOf(error)}`)
    }
    const config = selectBackupConfig(configs, definition)
    if (config == null) throw new Error(`PVE backup job ${definition.jobId} was not found`)

    let taskRaw: string
    try {
      taskRaw = await this.run(
        'ssh',
        sshArgs(definition.source, ['pvesh', 'get', '/cluster/tasks', '--output-format', 'json']),
        signal
      )
    } catch (error) {
      throw new Error(`read PVE backup tasks: ${messageOf(error)}`)
    }
    let tasks: PveTask[]
    try {
      tasks = parsePveTasks(taskRaw)
    } catch (error) {
      throw new Error(`decode PVE backup tasks: ${messageOf(error)}`)
    }

    const readTaskLog = async (task: PveTask, readSignal?: AbortSignal): Promise<string> => {
      if (task.node === '' || task.upid === '') {
        throw new Error('PVE vzdump task has no node or UPID')
      }
      const taskPath = `/nodes/${task.node}/tasks/${task.upid}/log`
      return this.run(
        'ssh',
        sshArgs(definition.source, [
          'pvesh',
          'get',
          taskPath,
          '--limit',
          '500',
          '--output-format',
          'json'
        ]),
        readSignal
      )
    }
    return {
      jobId: definition.jobId,
      configObserved: true,
      schedule: pointerString(config.schedule),
      target: pointerString(config.storage),
      retention: pveRetention(config.prune),
      execution: await buildPveExecution(
        definition,
        config,
        tasks,
        configRaw,
        taskRaw,
        now,
        readTaskLog,
        signal
      ),
      error: null,
      observedAt: formatInstant(now)
    }
  }
}
