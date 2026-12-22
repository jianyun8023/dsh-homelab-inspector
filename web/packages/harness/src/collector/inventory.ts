/**
 * inventory.yaml 的解析、校验与规范化。
 *
 * 对应 Go 侧 `internal/inventory`（Load / ValidateSnapshot / 校验语义）、
 * `internal/model.Inventory`（结构体与 json tag）和
 * `internal/config` 的 `CanonicalInventory` / `versionFor`。
 *
 * canonical-json-v1（ADR-0029）：按 Go 结构体的 json tag 序列化（含 omitempty
 * 规则：空字符串、0、nil 指针/切片省略），对象键递归排序，数组保持声明顺序，
 * 不做 HTML 转义。摘要格式 `sha256:<hex>`，版本格式
 * `inventory-v<schema>-sha256-<hex>`。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseAllDocuments } from 'yaml'
import type { Inventory } from '../types.js'
import type { ProtectionParams } from './model.js'
import { providerParams } from './protection-params.js'
import { componentById } from '../registry/components.js'
import { INSPECTION_COMPONENTS, inspectionRuntime, providerRule, providerSourceComponent } from '../registry/runtime.js'
import type { CheckBinding } from '../types.js'

export const SCHEMA_VERSION = 3
const CHECKS_DIR = 'checks'
const LABEL_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const PROTECTION_JOB_PATTERN = /^[a-z0-9][a-z0-9-]+$/
const PROTECTION_CATEGORIES = new Set(['backup', 'sync', 'telemetry'])
const SEPARATOR = '\u0000'

/** inventory 相关的显式错误；`code` 便于上层区分 IO / 解析 / 校验失败。 */
export class InventoryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'InventoryError'
  }
}

/** 一次成功加载的结果，见实施计划 §2.1。 */
export interface LoadedInventory {
  inventory: Inventory
  canonical: string
  digest: string
  version: string
  targetCount: number
  moduleCount: number
}

/** `RunRequest` 同时接受公开 API 的可选字段与引擎内部的 nullable 字段。 */
export interface RunRequestInput {
  module?: string | null
  target?: string | null
}

function invalid(message: string): InventoryError {
  return new InventoryError('inventory_invalid', message)
}

function parseFailure(message: string): InventoryError {
  return new InventoryError('inventory_parse', message)
}

function ioFailure(message: string): InventoryError {
  return new InventoryError('inventory_io', message)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* -------------------------------------------------------------------------- */
/* Go 结构体字段描述：YAML key、JSON key 与 yaml/json tag 在 inventory 中一致。 */
/* -------------------------------------------------------------------------- */

type FieldSpec =
  | { kind: 'string'; omitempty?: boolean }
  | { kind: 'int'; omitempty?: boolean }
  | { kind: 'map'; omitempty?: boolean }
  | { kind: 'array'; item: ItemSpec; omitempty?: boolean }
  | { kind: 'struct'; spec: StructSpec; omitempty?: boolean }

type ItemSpec =
  | { kind: 'string' }
  | { kind: 'map' }
  | { kind: 'struct'; spec: StructSpec }

interface StructSpec {
  readonly [key: string]: FieldSpec
}

const ACCESS_SPEC: StructSpec = {
  kind: { kind: 'string' },
  value: { kind: 'string' }
}

const SELECTOR_SET_SPEC: StructSpec = {
  selectors: { kind: 'array', item: { kind: 'map' } }
}

const OBSERVABILITY_SPEC: StructSpec = {
  prometheus: { kind: 'struct', spec: SELECTOR_SET_SPEC },
  loki: { kind: 'struct', spec: SELECTOR_SET_SPEC }
}

const SITE_SPEC: StructSpec = {
  id: { kind: 'string' },
  name: { kind: 'string' },
  cidrs: { kind: 'array', item: { kind: 'string' } }
}

const NODE_SPEC: StructSpec = {
  id: { kind: 'string' },
  name: { kind: 'string' },
  site: { kind: 'string' },
  address: { kind: 'string' },
  components: { kind: 'array', item: { kind: 'string' }, omitempty: true },
  x: { kind: 'int' },
  y: { kind: 'int' },
  access: { kind: 'struct', spec: ACCESS_SPEC, omitempty: true },
  observability: { kind: 'struct', spec: OBSERVABILITY_SPEC, omitempty: true }
}

const ENDPOINT_SPEC: StructSpec = {
  protocol: { kind: 'string' },
  host: { kind: 'string' },
  port: { kind: 'int' }
}

const SERVICE_SPEC: StructSpec = {
  id: { kind: 'string' },
  name: { kind: 'string' },
  runsOn: { kind: 'string' },
  components: { kind: 'array', item: { kind: 'string' }, omitempty: true },
  endpoints: { kind: 'array', item: { kind: 'struct', spec: ENDPOINT_SPEC }, omitempty: true }
}

const RELATION_SPEC: StructSpec = {
  from: { kind: 'string' },
  to: { kind: 'string' },
  kind: { kind: 'string' },
  protocol: { kind: 'string', omitempty: true }
}

const EDGE_SPEC: StructSpec = {
  from: { kind: 'string' },
  to: { kind: 'string' },
  kind: { kind: 'string' },
  label: { kind: 'string', omitempty: true }
}

const PROTECTION_OBJECT_SPEC: StructSpec = {
  id: { kind: 'string' },
  kind: { kind: 'string' },
  name: { kind: 'string' },
  reason: { kind: 'string', omitempty: true }
}

const PROTECTION_RETENTION_SPEC: StructSpec = {
  keepLast: { kind: 'int', omitempty: true },
  daily: { kind: 'int', omitempty: true },
  weekly: { kind: 'int', omitempty: true },
  monthly: { kind: 'int', omitempty: true },
  yearly: { kind: 'int', omitempty: true }
}

const PROTECTION_PARAMS_SPEC: StructSpec = {
  storageName: { kind: 'string', omitempty: true },
  taskName: { kind: 'string', omitempty: true },
  directory: { kind: 'string', omitempty: true },
  prefix: { kind: 'string', omitempty: true },
  device: { kind: 'string', omitempty: true },
  targetDir: { kind: 'string', omitempty: true },
  folders: { kind: 'array', item: { kind: 'string' }, omitempty: true },
  scheduleTask: { kind: 'int', omitempty: true },
  database: { kind: 'string', omitempty: true },
  remote: { kind: 'string', omitempty: true },
  script: { kind: 'string', omitempty: true },
  rcloneConfig: { kind: 'string', omitempty: true },
  namespace: { kind: 'string', omitempty: true }
}

const PROTECTION_DEFINITION_SPEC: StructSpec = {
  jobId: { kind: 'string' },
  provider: { kind: 'string' },
  category: { kind: 'string' },
  name: { kind: 'string' },
  source: { kind: 'string' },
  target: { kind: 'string' },
  timezone: { kind: 'string' },
  schedule: { kind: 'string' },
  rpoSeconds: { kind: 'int', omitempty: true },
  retention: { kind: 'struct', spec: PROTECTION_RETENTION_SPEC, omitempty: true },
  params: { kind: 'struct', spec: PROTECTION_PARAMS_SPEC, omitempty: true },
  included: { kind: 'array', item: { kind: 'struct', spec: PROTECTION_OBJECT_SPEC } },
  excluded: { kind: 'array', item: { kind: 'struct', spec: PROTECTION_OBJECT_SPEC } }
}

const INVENTORY_SPEC: StructSpec = {
  schemaVersion: { kind: 'int' },
  sites: { kind: 'array', item: { kind: 'struct', spec: SITE_SPEC } },
  nodes: { kind: 'array', item: { kind: 'struct', spec: NODE_SPEC } },
  edges: { kind: 'array', item: { kind: 'struct', spec: EDGE_SPEC } },
  services: { kind: 'array', item: { kind: 'struct', spec: SERVICE_SPEC }, omitempty: true },
  relations: { kind: 'array', item: { kind: 'struct', spec: RELATION_SPEC }, omitempty: true },
  protectionJobs: { kind: 'array', item: { kind: 'struct', spec: PROTECTION_DEFINITION_SPEC }, omitempty: true }
}

/* -------------------------------------------------------------------------- */
/* canonical-json-v1                                                          */
/* -------------------------------------------------------------------------- */

const OMIT = Symbol('omit')
type Encoded = unknown | typeof OMIT

/**
 * 按 Go `json.Marshal` 的 omitempty 语义编码一个结构体。
 * 非 omitempty 字段始终输出：字符串补 ""、整数补 0、nil 切片输出 null。
 */
function encodeStruct(value: unknown, spec: StructSpec): Record<string, unknown> {
  const source = isPlainObject(value) ? value : {}
  const encoded: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(spec)) {
    const result = encodeField(source[key], field)
    if (result === OMIT) continue
    encoded[key] = result
  }
  return encoded
}

function encodeField(value: unknown, field: FieldSpec): Encoded {
  const missing = value === undefined || value === null
  switch (field.kind) {
    case 'string':
      if (missing) return field.omitempty ? OMIT : ''
      return typeof value === 'string' ? value : ''
    case 'int':
      if (missing) return field.omitempty ? OMIT : 0
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    case 'map':
      if (missing) return field.omitempty ? OMIT : null
      return encodeMap(value)
    case 'array': {
      if (missing || !Array.isArray(value)) return field.omitempty ? OMIT : null
      if (field.omitempty && value.length === 0) return OMIT
      return value.map((item) => encodeItem(item, field.item))
    }
    case 'struct':
      if (missing) return field.omitempty ? OMIT : encodeStruct({}, field.spec)
      return encodeStruct(value, field.spec)
  }
}

function encodeItem(value: unknown, item: ItemSpec): unknown {
  const missing = value === undefined || value === null
  switch (item.kind) {
    case 'string':
      if (missing) return ''
      return typeof value === 'string' ? value : ''
    case 'map':
      if (missing) return null
      return encodeMap(value)
    case 'struct':
      return encodeStruct(missing ? {} : value, item.spec)
  }
}

/** Go `map[string]string`：键稍后统一排序，值必须是字符串。 */
function encodeMap(value: unknown): Record<string, string> | null {
  if (!isPlainObject(value)) return null
  const encoded: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) encoded[key] = typeof item === 'string' ? item : ''
  return encoded
}

/** Go 对 map 键按 UTF-8 字节序排序；JS 默认按 UTF-16 码元，二者对非 BMP 字符不同。 */
function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort(compareUtf8)) sorted[key] = sortKeys(value[key])
    return sorted
  }
  return value
}

/**
 * canonical-json-v1：与 Go `config.CanonicalInventory` 输出逐字节一致。
 * 调用方负责先做 normalizeObservability（与 Go 的 Load/ValidateSnapshot 一致）。
 */
export function canonicalInventory(value: Inventory): string {
  const encoded = sortKeys(encodeStruct(value as unknown, INVENTORY_SPEC))
  // Go 的 encoder 始终转义 U+2028/U+2029（JSONP 安全），JSON.stringify 不会。
  return JSON.stringify(encoded).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

function digestFor(schemaVersion: number, canonical: string): { digest: string; version: string } {
  const hex = createHash('sha256').update(canonical, 'utf8').digest('hex')
  return { digest: `sha256:${hex}`, version: `inventory-v${schemaVersion}-sha256-${hex}` }
}

/* -------------------------------------------------------------------------- */
/* YAML 解析与严格类型检查（对应 yaml.v3 + KnownFields(true)）                 */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeInventoryText(text: string): Record<string, unknown> {
  let documents: ReturnType<typeof parseAllDocuments>
  try {
    documents = parseAllDocuments(text, { uniqueKeys: true })
  } catch (error) {
    throw parseFailure(`解析 inventory 失败：${errorMessage(error)}`)
  }
  if (documents.length === 0) throw parseFailure('inventory 文件为空')
  const document = documents[0]
  if (document.errors.length > 0) {
    throw parseFailure(`解析 inventory 失败：${document.errors[0].message}`)
  }
  let raw: unknown
  try {
    raw = document.toJS({ maxAliasCount: 100 })
  } catch (error) {
    throw parseFailure(`解析 inventory 失败：${errorMessage(error)}`)
  }
  // Go 把 YAML null 解码为零值 Inventory，随后由校验拒绝；这里保留同样行为。
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) throw parseFailure('inventory 顶层必须是映射')
  requireSchemaVersion(raw.schemaVersion)
  return decodeStruct(raw, INVENTORY_SPEC, 'inventory')
}

function decodeStruct(raw: unknown, spec: StructSpec, where: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) throw invalid(`${where} 必须是映射`)
  const decoded: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    const field = spec[key]
    if (!field) throw invalid(`${where} 含未知字段 "${key}"`)
    decoded[key] = decodeField(value, field, `${where}.${key}`)
  }
  return decoded
}

function decodeField(raw: unknown, field: FieldSpec, where: string): unknown {
  const missing = raw === undefined || raw === null
  switch (field.kind) {
    case 'string':
      if (missing) return ''
      if (typeof raw !== 'string') throw invalid(`${where} 必须是字符串`)
      return raw
    case 'int':
      if (missing) return field.omitempty ? null : 0
      if (typeof raw !== 'number' || !Number.isInteger(raw)) throw invalid(`${where} 必须是整数`)
      return raw
    case 'map':
      if (missing) return null
      return decodeMap(raw, where)
    case 'array':
      if (missing) return null
      if (!Array.isArray(raw)) throw invalid(`${where} 必须是数组`)
      return raw.map((item, index) => decodeItem(item, field.item, `${where}[${index}]`))
    case 'struct':
      if (missing) return field.omitempty ? null : {}
      return decodeStruct(raw, field.spec, where)
  }
}

function decodeItem(raw: unknown, item: ItemSpec, where: string): unknown {
  const missing = raw === undefined || raw === null
  switch (item.kind) {
    case 'string':
      if (missing) return ''
      if (typeof raw !== 'string') throw invalid(`${where} 必须是字符串`)
      return raw
    case 'map':
      if (missing) return null
      return decodeMap(raw, where)
    case 'struct':
      return decodeStruct(missing ? {} : raw, item.spec, where)
  }
}

function decodeMap(raw: unknown, where: string): Record<string, string> | null {
  if (!isPlainObject(raw)) throw invalid(`${where} 必须是映射`)
  const decoded: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) {
      decoded[key] = ''
      continue
    }
    if (typeof value !== 'string') throw invalid(`${where}.${key} 必须是字符串`)
    decoded[key] = value
  }
  return decoded
}

/* -------------------------------------------------------------------------- */
/* 校验                                                                       */
/* -------------------------------------------------------------------------- */

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asInteger(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 0
}

/**
 * 与 Go `normalizeObservability` 一致：已映射的节点把缺失的 selector 列表表示为
 * 空数组而不是 null，保留“未映射”与“已配置但为空”的区别。
 */
function normalizeObservability(document: Record<string, unknown>): void {
  for (const item of asArray(document.nodes)) {
    const node = asRecord(item)
    if (!node) continue
    const observability = asRecord(node.observability)
    if (!observability) continue
    for (const source of ['prometheus', 'loki'] as const) {
      const selectorSet = asRecord(observability[source])
      if (!selectorSet) {
        observability[source] = { selectors: [] }
        continue
      }
      if (!Array.isArray(selectorSet.selectors)) selectorSet.selectors = []
    }
  }
}

function validateObservability(nodeID: string, raw: unknown): void {
  const observability = asRecord(raw)
  if (!observability) return
  for (const source of ['prometheus', 'loki'] as const) {
    const selectorSet = asRecord(observability[source])
    const selectors = selectorSet ? asArray(selectorSet.selectors) : []
    const seen = new Set<string>()
    for (const item of selectors) {
      const selector = asRecord(item)
      if (!selector || Object.keys(selector).length === 0) {
        throw invalid(`node ${nodeID} 的 ${source} selector 不能为空`)
      }
      const parts: string[] = []
      for (const [label, labelValue] of Object.entries(selector)) {
        if (!LABEL_PATTERN.test(label)) {
          throw invalid(`node ${nodeID} 的 ${source} selector 含非法标签 "${label}"`)
        }
        const text = asString(labelValue)
        if (text.trim() === '') {
          throw invalid(`node ${nodeID} 的 ${source} selector 的 ${label} 值为空`)
        }
        parts.push(`${label}=${text}`)
      }
      parts.sort()
      const identity = parts.join(SEPARATOR)
      if (seen.has(identity)) throw invalid(`node ${nodeID} 的 ${source} selector 重复`)
      seen.add(identity)
    }
  }
}

function validTimezone(timezone: string): boolean {
  // Go time.LoadLocation 接受 IANA 名称、UTC 与 Local。
  if (timezone === 'UTC' || timezone === 'Local') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

function readTargets(filename: string): string[] {
  const text = fs.readFileSync(filename, 'utf8')
  const targets: string[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '' || line.startsWith('#')) continue
    const target = line.split('\t')[0] ?? ''
    if (target === '') throw invalid('目标清单存在空目标')
    targets.push(target)
  }
  return targets
}

/** 与 Go `safeExistingPath` 一致：必须是仓库相对路径，且解析符号链接后仍在仓库内。 */
function safeExistingPath(root: string, relative: string): string {
  if (relative === '' || path.isAbsolute(relative)) throw invalid('路径必须是仓库相对路径')
  const rootReal = fs.realpathSync(root)
  let candidate: string
  try {
    candidate = fs.realpathSync(path.join(root, relative))
  } catch (error) {
    throw invalid(`路径不存在：${relative}（${errorMessage(error)}）`)
  }
  const resolved = path.relative(rootReal, candidate)
  if (resolved === '..' || resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved)) {
    throw invalid(`路径逃出仓库：${relative}`)
  }
  return candidate
}

function validate(repoRoot: string, document: Record<string, unknown>, requireConfMatch: boolean): void {
  requireSchemaVersion(document.schemaVersion)
  const sites = asArray(document.sites)
  const nodes = asArray(document.nodes)
  if (sites.length === 0 || nodes.length === 0) throw invalid('inventory.yaml 格式无效')

  const siteIDs = new Set<string>()
  for (const item of sites) {
    const site = asRecord(item) ?? {}
    const id = asString(site.id)
    const name = asString(site.name)
    if (id === '' || name === '') throw invalid('site 的 id 与 name 必填')
    if (siteIDs.has(id)) throw invalid(`重复的 site：${id}`)
    siteIDs.add(id)
  }

  const nodeIDs = new Set<string>()
  const nodeComponents = new Map<string, string[]>()
  const nodeAccess = new Set<string>()
  for (const item of nodes) {
    const node = asRecord(item) ?? {}
    const id = asString(node.id)
    const name = asString(node.name)
    const address = asString(node.address)
    const site = asString(node.site)
    if (id === '' || name === '' || address === '') throw invalid('node 的 id、name 与 address 必填')
    if (nodeIDs.has(id)) throw invalid(`重复的 node：${id}`)
    if (!siteIDs.has(site)) throw invalid(`node ${id} 引用了未知 site ${site}`)
    validateObservability(id, node.observability)
    nodeComponents.set(id, validateComponents(`node ${id}`, 'node', node.components))
    if (node.access !== undefined && node.access !== null) nodeAccess.add(id)
    nodeIDs.add(id)
  }

  const serviceIDs = new Set<string>()
  const serviceComponents = new Map<string, string[]>()
  for (const item of asArray(document.services)) {
    const service = asRecord(item) ?? {}
    const id = asString(service.id)
    const name = asString(service.name)
    const runsOn = asString(service.runsOn)
    if (id === '' || name === '' || runsOn === '') {
      throw invalid('service 的 id、name 与 runsOn 必填')
    }
    if (nodeIDs.has(id)) throw invalid(`重复的资源：${id}`)
    if (serviceIDs.has(id)) throw invalid(`重复的 service：${id}`)
    if (!nodeIDs.has(runsOn)) throw invalid(`service ${id} 引用了未知 node ${runsOn}`)
    for (const endpointItem of asArray(service.endpoints)) {
      const endpoint = asRecord(endpointItem) ?? {}
      const protocol = asString(endpoint.protocol)
      const host = asString(endpoint.host)
      const port = asInteger(endpoint.port)
      if (protocol === '' || host === '' || port <= 0 || port > 65535) {
        throw invalid(`service ${id} 的 endpoint 无效`)
      }
    }
    serviceComponents.set(id, validateComponents(`service ${id}`, 'service', service.components))
    serviceIDs.add(id)
  }

  for (const item of asArray(document.edges)) {
    const edge = asRecord(item) ?? {}
    const from = asString(edge.from)
    const to = asString(edge.to)
    if (!nodeIDs.has(from)) throw invalid(`edge 引用了未知 node ${from}`)
    if (!nodeIDs.has(to)) throw invalid(`edge 引用了未知 node ${to}`)
    if (asString(edge.kind) === '') throw invalid('edge 的 kind 必填')
  }

  for (const item of asArray(document.relations)) {
    const relation = asRecord(item) ?? {}
    const from = asString(relation.from)
    const to = asString(relation.to)
    if (from === '' || to === '' || asString(relation.kind) === '') {
      throw invalid('relation 的 from、to 与 kind 必填')
    }
    if (!nodeIDs.has(from) && !serviceIDs.has(from)) {
      throw invalid(`relation 引用了未知资源 ${from}`)
    }
    if (!nodeIDs.has(to) && !serviceIDs.has(to)) {
      throw invalid(`relation 引用了未知资源 ${to}`)
    }
  }

  // 巡检绑定由节点与服务声明的组件推导；目标清单与脚本按推导结果校验。
  const bindings = inspectionBindings(document)
  if (bindings.length === 0) throw invalid('inventory 中没有节点或服务声明可巡检的组件')
  for (const { module, conf, targets } of bindings) {
    if (requireConfMatch) {
      const confPath = safeExistingPath(repoRoot, conf)
      const actual = readTargets(confPath)
      if (actual.join(SEPARATOR) !== targets.join(SEPARATOR)) {
        throw invalid(`组件 ${module} 的目标与 ${conf} 不一致`)
      }
    }
    const script = safeExistingPath(repoRoot, path.join(CHECKS_DIR, module, 'check.sh'))
    const stat = fs.statSync(script)
    if (!stat.isFile() || (stat.mode & 0o111) === 0) {
      throw invalid(`组件 ${module} 的脚本不是可执行文件`)
    }
  }

  const jobIDs = new Set<string>()
  for (const item of asArray(document.protectionJobs)) {
    const job = asRecord(item) ?? {}
    const jobID = asString(job.jobId)
    if (!PROTECTION_JOB_PATTERN.test(jobID)) throw invalid(`protection job id 非法：${jobID}`)
    if (jobIDs.has(jobID)) throw invalid(`重复的 protection job：${jobID}`)
    jobIDs.add(jobID)
    const category = asString(job.category)
    const timezone = asString(job.timezone)
    if (
      !PROTECTION_CATEGORIES.has(category) ||
      asString(job.provider) === '' ||
      asString(job.name) === '' ||
      asString(job.source) === '' ||
      asString(job.target) === '' ||
      timezone === '' ||
      asString(job.schedule) === ''
    ) {
      throw invalid(`protection job ${jobID} 定义不完整`)
    }
    if (!validTimezone(timezone)) throw invalid(`protection job ${jobID} 的 timezone 无效`)
    const rpoSeconds = job.rpoSeconds
    if (rpoSeconds !== undefined && rpoSeconds !== null) {
      if (typeof rpoSeconds !== 'number' || !Number.isInteger(rpoSeconds) || rpoSeconds <= 0) {
        throw invalid(`protection job ${jobID} 的 rpoSeconds 必须为正数`)
      }
    }
    const objectIDs = new Set<string>()
    for (const objectItem of [...asArray(job.included), ...asArray(job.excluded)]) {
      const object = asRecord(objectItem) ?? {}
      const id = asString(object.id)
      if (id === '' || asString(object.kind) === '' || asString(object.name) === '') {
        throw invalid(`protection job ${jobID} 的覆盖对象不完整`)
      }
      if (objectIDs.has(id)) throw invalid(`protection job ${jobID} 的覆盖对象 ${id} 重复`)
      objectIDs.add(id)
    }
    try {
      providerParams({
        provider: asString(job.provider),
        source: asString(job.source),
        schedule: asString(job.schedule),
        included: asArray(job.included).map((object) => ({ id: asString(asRecord(object)?.id) })),
        params: asRecord(job.params) as ProtectionParams | null
      })
    } catch (error) {
      throw invalid(`protection job ${jobID} ${errorMessage(error)}`)
    }
    const provider = asString(job.provider)
    const source = asString(job.source)
    const components = nodeComponents.get(source)
    if (components === undefined) throw invalid(`protection job ${jobID} 的 source ${source} 不是已登记的节点`)
    // 保护来源直接把 source 用作 SSH alias 或 kubectl context，不能再经 access 换成另一个身份。
    if (nodeAccess.has(source)) throw invalid(`protection job ${jobID} 的 source 节点 ${source} 使用了 access 覆盖，来源身份不明确`)
    const sourceComponent = providerSourceComponent(provider)
    if (sourceComponent !== null && !components.includes(sourceComponent)) {
      throw invalid(`protection job ${jobID} 的 source ${source} 没有声明组件 ${sourceComponent}`)
    }
    const targetComponent = providerRule(provider)?.targetComponent
    const target = asString(job.target)
    if (targetComponent !== undefined && !(serviceComponents.get(target) ?? []).includes(targetComponent)) {
      throw invalid(`protection job ${jobID} 的 target ${target} 必须是声明了组件 ${targetComponent} 的服务`)
    }
  }
}

function requireSchemaVersion(value: unknown): void {
  if (value !== SCHEMA_VERSION) {
    throw invalid(`inventory 的 schemaVersion 必须为 ${SCHEMA_VERSION}（当前 ${JSON.stringify(value ?? null)}）；本版本不兼容旧格式`)
  }
}

/** 校验资源声明的组件：必须已登记、允许挂在该类资源上且不重复。 */
function validateComponents(owner: string, kind: 'node' | 'service', value: unknown): string[] {
  const ids = asArray(value).map((item) => asString(item))
  const seen = new Set<string>()
  for (const id of ids) {
    const manifest = componentById(id)
    if (manifest === null) throw invalid(`${owner} 声明了未登记的组件 ${id}`)
    if (!manifest.attach.includes(kind)) throw invalid(`组件 ${id} 不能声明在${kind === 'node' ? '节点' : '服务'}上（${owner}）`)
    if (seen.has(id)) throw invalid(`${owner} 重复声明组件 ${id}`)
    seen.add(id)
  }
  return ids
}

/**
 * 由组件推导巡检绑定：按注册表顺序遍历可巡检组件，目标是声明了该组件的节点与服务，
 * 按 inventory 中的出现顺序排列；没有目标的组件不产生绑定。
 */
export function inspectionBindings(document: unknown): CheckBinding[] {
  const record = asRecord(document) ?? {}
  const resources = [...asArray(record.nodes), ...asArray(record.services)].map((item) => asRecord(item) ?? {})
  const bindings: CheckBinding[] = []
  for (const module of INSPECTION_COMPONENTS) {
    const targets = resources
      .filter((resource) => asArray(resource.components).some((id) => id === module))
      .map((resource) => asString(resource.id))
    const inspection = inspectionRuntime(module)
    if (targets.length === 0 || inspection === null) continue
    bindings.push({ module, conf: `${CHECKS_DIR}/${module}/${inspection.conf}`, targets })
  }
  return bindings
}

/** 把推导出的巡检绑定挂到已校验的 inventory 上；绑定不属于文件内容，也不进入 canonical。 */
export function withInspectionBindings(document: Record<string, unknown>): Inventory {
  const inventory = document as unknown as Inventory
  inventory.checks = inspectionBindings(document)
  return inventory
}

/* -------------------------------------------------------------------------- */
/* 公开 API                                                                   */
/* -------------------------------------------------------------------------- */

/** 读取并严格校验 inventory；`requireConfMatch` 语义对应 Go `Load`。 */
export function loadInventory(repoRoot: string, inventoryPath = 'inventory.yaml'): LoadedInventory {
  const filename = path.resolve(repoRoot, inventoryPath)
  let text: string
  try {
    text = fs.readFileSync(filename, 'utf8')
  } catch (error) {
    throw ioFailure(`打开 inventory 失败：${errorMessage(error)}`)
  }
  const document = decodeInventoryText(text)
  normalizeObservability(document)
  validate(repoRoot, document, true)
  const inventory = withInspectionBindings(document)
  const canonical = canonicalInventory(inventory)
  const { digest, version } = digestFor(asInteger(document.schemaVersion), canonical)
  const targets = new Set<string>()
  for (const binding of inventory.checks) for (const target of binding.targets) targets.add(target)
  return {
    inventory,
    canonical,
    digest,
    version,
    targetCount: targets.size,
    moduleCount: inventory.checks.length
  }
}

/**
 * 重新校验从 last-known-good 快照恢复的 inventory。
 * 与 Go 一致：不检查派生 conf 文件（当前源码树可能正是恢复的原因），
 * 但模块脚本仍必须存在且可执行。
 */
export function validateSnapshot(repoRoot: string, value: Inventory): Inventory {
  const document = cloneInventoryDocument(value)
  normalizeObservability(document)
  validate(repoRoot, document, false)
  return withInspectionBindings(document)
}

function cloneInventoryDocument(value: Inventory): Record<string, unknown> {
  const source = value as unknown as Record<string, unknown>
  const clone: Record<string, unknown> = { ...source }
  if (Array.isArray(source.nodes)) {
    clone.nodes = source.nodes.map((item) => {
      const node = asRecord(item)
      if (!node) return item
      const copied: Record<string, unknown> = { ...node }
      if (isPlainObject(node.observability)) copied.observability = { ...node.observability }
      return copied
    })
  }
  return clone
}

/** 解析并校验 inventory 文本（不要求 checks 文件已存在），供可视化配置预览/保存使用。 */
export function parseInventoryText(text: string, repoRoot = ''): LoadedInventory {
  const document = decodeInventoryText(text)
  normalizeObservability(document)
  validate(repoRoot, document, false)
  const inventory = withInspectionBindings(document)
  const canonical = canonicalInventory(inventory)
  const { digest, version } = digestFor(asInteger(document.schemaVersion), canonical)
  const targets = new Set<string>()
  for (const binding of inventory.checks) for (const target of binding.targets) targets.add(target)
  return { inventory, canonical, digest, version, targetCount: targets.size, moduleCount: inventory.checks.length }
}

/** 目标绑定的巡检组件，按推导顺序返回。 */
export function modulesForTarget(inventory: Inventory, target: string): string[] {
  const modules: string[] = []
  for (const binding of inventory.checks ?? []) {
    if ((binding.targets ?? []).includes(target)) modules.push(binding.module)
  }
  return modules
}

/** 校验手动巡检请求，语义对应 Go `runner.ValidateRequest`。 */
export function validateRunRequest(request: RunRequestInput, inventory: Inventory): void {
  const module = request.module ?? null
  const target = request.target ?? null
  if (target !== null && module === null) {
    throw new InventoryError('invalid_run_request', '指定 target 时必须同时指定 module')
  }
  if (module === null) return
  const trimmed = module.trim()
  const binding = (inventory.checks ?? []).find((candidate) => candidate.module === trimmed)
  if (!binding || module !== trimmed) {
    throw new InventoryError('invalid_run_request', `未知 module：${module}`)
  }
  if (target === null) return
  if (!(binding.targets ?? []).includes(target)) {
    throw new InventoryError('invalid_run_request', `target ${target} 未绑定到 module ${module}`)
  }
}
