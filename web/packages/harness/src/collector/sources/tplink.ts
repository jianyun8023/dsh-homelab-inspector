/**
 * TP-Link AP 本地 Web API 只读采集，对应 Go `internal/tplink`
 * （client.go + crypto.go + normalize.go）。
 *
 * 语义与 Go 保持一致：
 * - `probe → login → get → logout` 四步请求；probe 只用于判断固件是否支持
 *   `encrypt_type=3`（现代登录），probe 失败或字段不匹配时回退旧版 `_security_encode`。
 * - 登录成功拿到 `stok` 后，数据与登出都请求 `<base>/stok=<stok>/ds`；登出失败只作为
 *   stderr 警告，不覆盖已经成功的采集结果。
 * - 输出固定为 `KEY=VALUE` 行，客户端明细用 `CLIENT=`（TAB 分隔），扩展字段用
 *   `CLIENT_DETAIL_V1`，设备安全信息用 `INFO_V1`，最后一行必须是 `COLLECT_DONE=1`。
 * - 字段归一化（URL 解码、空白/控制字符、缺失值补 `-`、指纹、连接类型分类、按
 *   MAC/IP/Hostname 排序）逐条照搬 Go；未知响应字段忽略，不做额外推断。
 * - 错误消息只包含固定描述，绝不带出密码、nonce、stok 或 Cookie。
 */
import { createHash } from 'node:crypto'

/** 默认整体超时，对应 Go `defaultTimeout`。 */
export const DEFAULT_TIMEOUT_MS = 10_000
/** probe 请求的最长超时，对应 Go `maxProbeTimeout`。 */
export const MAX_PROBE_TIMEOUT_MS = 5_000
/** 单个响应体上限，对应 Go `maxResponseBytes`（超出部分静默截断）。 */
export const MAX_RESPONSE_BYTES = 1 << 20
/** 固件登出返回的已知错误码，对应 Go `knownLogoutError`。 */
export const KNOWN_LOGOUT_ERROR = -40401

/** 旧版加密表，逐字复制 Go `legacyKey` / `legacyLUT`。 */
const LEGACY_KEY = 'RDpbLfCPsJZ7fiv'
const LEGACY_LUT =
  'yLwVl0zKqws7LgKPRQ84Mdt708T1qQ3Ha7xv3H7NyU84p21BriUWBU43odz3iP4rBL3cD' +
  '02KZciXTysVXiV8ngg6vL48rPJyAUw0HurW20xqxv9aYb4M9wK1Ae0wlro510qXeU07kV57fQMc8L6aLg' +
  'MLwygtc0F10a0Dg70TOoouyFhdysuRMO51yY5ZlOZZLEal1h0t9YQW0Ko7oBwmCAHoic4HYbUyVeU3sfQ' +
  '1xtXcPcf1aT303wAQhv66qzW'

/** 安全可展示的错误：消息里不会出现凭据或会话信息。 */
export class TplinkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TplinkError'
  }
}

export interface TplinkClientOptions {
  password: string
  /** 单次请求超时（毫秒）；缺省或非正数时用 10 秒，与 Go 一致。 */
  timeoutMs?: number
  /** 非致命警告（例如 logout 失败），默认丢弃。 */
  onWarning?: (message: string) => void
}

/** `INFO_V1` 的一行，对应 Go `InfoEntry`。 */
export interface InfoEntry {
  key: string
  value: string
}

/** 单个在线客户端，对应 Go `ClientRecord`。 */
export interface ClientRecord {
  mac: string
  ip: string
  hostname: string
  /** `wired`、`2.4G`、`5G`、`guest` 或 `unknown(type=…,wifi_mode=…)`。 */
  connection: string
  connectTime: string
  fingerprint: string
  ipv6: string
  ssid: string
  parentMac: string
  online: string
  blocked: string
  isMesh: string
  mloMode: string
  phyMode: string
  upSpeed: string
  downSpeed: string
  upLimit: string
  downLimit: string
}

/** 一次采集的结构化结果，对应 Go `Snapshot`。 */
export interface Snapshot {
  model: string
  hardware: string
  firmware: string
  clients: ClientRecord[]
  wired: number
  wifi2g: number
  wifi5g: number
  guest: number
  unknown: number
  info: InfoEntry[]
}

interface HostEntry {
  mac: string
  ip: string
  ipv6: string
  hostname: string
  ssid: string
  type: string
  wifiMode: string
  phyMode: string
  connectTime: string
  parentMac: string
  online: string
  blocked: string
  isMesh: string
  mloMode: unknown
  upSpeed: string
  downSpeed: string
  upLimit: string
  downLimit: string
  terminalBrand: string
  terminalType: string
  terminalOs: string
  terminalModel: string
}

interface ProbeResponse {
  errorCode: unknown
  nonce: string
  encryptTypes: unknown
}

/* -------------------------------------------------------------------------- */
/* 加密                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * TP-Link XDR `_security_encode` 的移植，对应 Go `legacyEncode`。
 * 按 Unicode 码点（Go 的 `[]rune`）而不是 UTF-16 码元运算，`+` 不做特殊处理。
 */
export function legacyEncode(password: string): string {
  const data = Array.from(password, (char) => char.codePointAt(0) ?? 0)
  const key = Array.from(LEGACY_KEY, (char) => char.codePointAt(0) ?? 0)
  const lut = Array.from(LEGACY_LUT, (char) => char.codePointAt(0) ?? 0)
  const length = Math.max(data.length, key.length)
  const out: string[] = []
  for (let index = 0; index < length; index += 1) {
    let a = 187
    let b = 187
    if (index >= data.length) {
      a = key[index] ?? 187
    } else if (index >= key.length) {
      b = data[index] ?? 187
    } else {
      b = data[index] ?? 187
      a = key[index] ?? 187
    }
    out.push(String.fromCodePoint(lut[(b ^ a) % lut.length] ?? 0))
  }
  return out.join('')
}

/** 现代登录口令，对应 Go `modernHash`：md5(password + ":" + nonce)。 */
export function modernHash(password: string, nonce: string): string {
  return createHash('md5').update(`${password}:${nonce}`, 'utf8').digest('hex')
}

/* -------------------------------------------------------------------------- */
/* 归一化                                                                     */
/* -------------------------------------------------------------------------- */

const LAN_SAFE_KEYS = ['ipaddr', 'macaddr', 'netmask']
const RADIO_SAFE_KEYS = [
  'enable',
  'ssid',
  'channel',
  'bandwidth',
  'mode',
  'power',
  'isolate',
  'ofdma',
  'twt',
  'wds_mode',
  'bssid'
]
const GUEST_SAFE_KEYS = [
  'enable',
  'ssid',
  'encrypt',
  'auth',
  'limit_type',
  'upload',
  'download',
  'duration',
  'accright'
]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Go `url.PathUnescape`：非法转义时保留原值，`+` 不当空格。 */
function pathUnescape(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function replaceControlCharacters(value: string): string {
  return value.replace(/[\t\r\n]/g, ' ')
}

/** Go `cleanField`：空值补 `-`，URL 解码后去掉控制字符并 trim。 */
function cleanField(value: string): string {
  if (value === '') return '-'
  const result = replaceControlCharacters(pathUnescape(value)).trim()
  return result === '' ? '-' : result
}

/** Go `cleanEmpty`：空值保持空串，其余同 `cleanField`。 */
function cleanEmpty(value: string): string {
  if (value === '') return ''
  return replaceControlCharacters(pathUnescape(value)).trim()
}

/**
 * Go `fmt.Sprint` 在本次采集里只用于 `error_code`、INFO 标量值与 `encrypt_type`
 * 元素；这里覆盖标量，其余类型退化为 JSON 文本（只用于展示，不参与判断）。
 */
function goSprint(value: unknown): string {
  if (value === null || value === undefined) return '<nil>'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/** Go `toIntCode`：接受 JSON 数字或数字字符串，其余按 0。 */
function toIntCode(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^[+-]?\d+$/.test(trimmed)) return 0
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/** Go `isErrorCodeZero`：数字 0 或字符串 "0"。 */
function isErrorCodeZero(value: unknown): boolean {
  if (typeof value === 'number') return value === 0
  if (typeof value === 'string') return value === '0'
  return false
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new TplinkError(`响应解析失败: 字段 ${key} 不是字符串`)
  }
  return value
}

function readOptionalRecord(value: unknown, field: string): Record<string, unknown> | null {
  if (value === undefined || value === null) return null
  if (!isPlainObject(value)) {
    throw new TplinkError(`响应解析失败: 字段 ${field} 不是对象`)
  }
  return value
}

function unwrapHost(raw: unknown, index: number): HostEntry {
  // Go 先把元素直接解码为 hostEntry：非对象（数组/标量）报“不是对象”，null 解码为零值。
  let direct: Record<string, unknown>
  if (raw === null) {
    direct = {}
  } else if (isPlainObject(raw)) {
    direct = raw
  } else {
    throw new TplinkError(`响应解析失败: hosts_info.host_info[${index}] 不是对象`)
  }
  const entry = decodeHostEntry(direct)
  if (entry.mac !== '' || entry.ip !== '') return entry
  // 形如 {"host_1": {...}} 的包装格式：必须恰好一个键。
  const keys = Object.keys(direct)
  if (keys.length !== 1) {
    throw new TplinkError(`响应解析失败: 客户端记录 ${index} 结构异常`)
  }
  const inner = direct[keys[0] as string]
  if (!isPlainObject(inner)) {
    throw new TplinkError(`响应解析失败: hosts_info.host_info[${index}]`)
  }
  return decodeHostEntry(inner)
}

function decodeHostEntry(source: Record<string, unknown>): HostEntry {
  const entry: HostEntry = {
    mac: readString(source, 'mac'),
    ip: readString(source, 'ip'),
    ipv6: readString(source, 'ipv6'),
    hostname: readString(source, 'hostname'),
    ssid: readString(source, 'ssid'),
    type: readString(source, 'type'),
    wifiMode: readString(source, 'wifi_mode'),
    phyMode: readString(source, 'phy_mode'),
    connectTime: readString(source, 'connect_time'),
    parentMac: readString(source, 'parent_mac'),
    online: readString(source, 'online'),
    blocked: readString(source, 'blocked'),
    isMesh: readString(source, 'is_mesh'),
    mloMode: source.mlo_mode ?? null,
    upSpeed: readString(source, 'up_speed'),
    downSpeed: readString(source, 'down_speed'),
    upLimit: readString(source, 'up_limit'),
    downLimit: readString(source, 'down_limit'),
    terminalBrand: readString(source, 'terminal_brand'),
    terminalType: readString(source, 'terminal_type'),
    terminalOs: readString(source, 'terminal_os'),
    terminalModel: readString(source, 'terminal_model')
  }
  return entry
}

/** Go `classifyConnection`：type=0 有线，type=1 按 wifi_mode 分 2.4G/5G，type=2 访客。 */
function classifyConnection(hostType: string, wifiMode: string): string {
  if (hostType === '0') return 'wired'
  if (hostType === '1' && wifiMode === '0') return '2.4G'
  if (hostType === '1' && wifiMode === '1') return '5G'
  if (hostType === '2') return 'guest'
  return `unknown(type=${hostType},wifi_mode=${wifiMode})`
}

/** Go `buildFingerprint`：只拼接非空的 brand/type/os/model。 */
function buildFingerprint(entry: HostEntry): string {
  const parts: string[] = []
  const candidates: [string, string][] = [
    ['brand', entry.terminalBrand],
    ['type', entry.terminalType],
    ['os', entry.terminalOs],
    ['model', entry.terminalModel]
  ]
  for (const [key, raw] of candidates) {
    const value = cleanEmpty(raw)
    if (value !== '') parts.push(`${key}=${value}`)
  }
  return parts.length === 0 ? '-' : parts.join(';')
}

/** Go `rawToString`：只有 JSON 字符串才取值，数组/数字等一律空串。 */
function rawToString(raw: unknown): string {
  return typeof raw === 'string' ? raw : ''
}

function addInfo(info: InfoEntry[], key: string, value: string): void {
  const normalized = cleanEmpty(value)
  if (normalized !== '') info.push({ key, value: normalized })
}

function extractSafe(info: InfoEntry[], prefix: string, raw: unknown, keys: string[]): void {
  if (!isPlainObject(raw)) return
  for (const key of keys) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    const text = cleanEmpty(goSprint(value))
    if (text !== '') info.push({ key: `${prefix}.${key}`, value: text })
  }
}

function extractInfo(response: Record<string, unknown>): InfoEntry[] {
  const info: InfoEntry[] = []
  const deviceInfo = isPlainObject(response.device_info) ? response.device_info : null
  const detail = deviceInfo !== null && isPlainObject(deviceInfo.info) ? deviceInfo.info : null
  if (detail !== null) {
    addInfo(info, 'device.name', readString(detail, 'device_name'))
    addInfo(info, 'device.product_type', readString(detail, 'product_type'))
    addInfo(info, 'device.vendor', readString(detail, 'vendor'))
  }
  const network = isPlainObject(response.network) ? response.network : null
  if (network !== null && network.lan !== undefined) {
    extractSafe(info, 'network.lan', network.lan, LAN_SAFE_KEYS)
  }
  const wireless = isPlainObject(response.wireless) ? response.wireless : null
  if (wireless !== null) {
    if (wireless.wlan_host_2g !== undefined) extractSafe(info, 'wireless.2g', wireless.wlan_host_2g, RADIO_SAFE_KEYS)
    if (wireless.wlan_host_5g !== undefined) extractSafe(info, 'wireless.5g', wireless.wlan_host_5g, RADIO_SAFE_KEYS)
  }
  const guest = isPlainObject(response.guest_network) ? response.guest_network : null
  if (guest !== null && guest.guest_2g !== undefined) {
    extractSafe(info, 'guest.2g', guest.guest_2g, GUEST_SAFE_KEYS)
  }
  return info
}

/** Go `ClientRecord.DetailFields`：只输出安全可选字段，空值跳过。 */
export function detailFields(client: ClientRecord): string[] {
  const fields: string[] = []
  const add = (key: string, value: string): void => {
    if (value !== '') fields.push(`${key}=${value}`)
  }
  add('ipv6', client.ipv6)
  add('ssid', client.ssid)
  add('parent_mac', client.parentMac)
  add('online', client.online)
  add('blocked', client.blocked)
  add('is_mesh', client.isMesh)
  add('phy_mode', client.phyMode)
  add('up_limit', client.upLimit)
  add('down_limit', client.downLimit)
  return fields
}

/**
 * 解析合并后的 API 响应，对应 Go `ParseSnapshot`。
 * 与 Go 一致：`error_code` 必须是 0/"0"，`device_info.info` 必须存在且型号/硬件/固件
 * 都不是 `-`，`hosts_info.host_info` 必须是数组。
 */
export function parseSnapshot(raw: string): Snapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new TplinkError(`响应解析失败: ${messageOf(error)}`)
  }
  if (parsed === null) parsed = {}
  if (!isPlainObject(parsed)) {
    throw new TplinkError('响应解析失败: 顶层响应不是对象')
  }
  const response = parsed
  const errorCode = 'error_code' in response ? response.error_code : null
  if (!isErrorCodeZero(errorCode)) {
    throw new TplinkError(`API 返回错误码 ${cleanField(goSprint(errorCode))}`)
  }
  const deviceInfo = readOptionalRecord(response.device_info, 'device_info')
  if (deviceInfo === null) {
    throw new TplinkError('响应解析失败: device_info 缺失')
  }
  const detail = readOptionalRecord(deviceInfo.info, 'device_info.info')
  if (detail === null) {
    throw new TplinkError('响应解析失败: device_info 缺失')
  }
  const model = cleanField(readString(detail, 'device_model'))
  const hardware = cleanField(readString(detail, 'hw_version'))
  const firmware = cleanField(readString(detail, 'sw_version'))
  if (model === '-' || hardware === '-' || firmware === '-') {
    throw new TplinkError('响应解析失败: 型号、硬件版本或固件版本缺失')
  }
  const hostsInfo = readOptionalRecord(response.hosts_info, 'hosts_info')
  const hostInfo = hostsInfo === null ? undefined : hostsInfo.host_info
  if (hostInfo === undefined || hostInfo === null) {
    throw new TplinkError('响应解析失败: hosts_info.host_info 不是数组')
  }
  if (!Array.isArray(hostInfo)) {
    throw new TplinkError('响应解析失败: hosts_info.host_info 不是数组')
  }

  const snapshot: Snapshot = {
    model,
    hardware,
    firmware,
    clients: [],
    wired: 0,
    wifi2g: 0,
    wifi5g: 0,
    guest: 0,
    unknown: 0,
    info: []
  }
  for (const [index, rawEntry] of hostInfo.entries()) {
    const entry = unwrapHost(rawEntry, index)
    const connection = classifyConnection(entry.type, entry.wifiMode)
    switch (connection) {
      case 'wired':
        snapshot.wired += 1
        break
      case '2.4G':
        snapshot.wifi2g += 1
        break
      case '5G':
        snapshot.wifi5g += 1
        break
      case 'guest':
        snapshot.guest += 1
        break
      default:
        snapshot.unknown += 1
    }
    snapshot.clients.push({
      mac: cleanField(entry.mac),
      ip: cleanField(entry.ip),
      hostname: cleanField(entry.hostname),
      connection,
      connectTime: cleanField(entry.connectTime),
      fingerprint: buildFingerprint(entry),
      ipv6: cleanEmpty(entry.ipv6),
      ssid: cleanEmpty(entry.ssid),
      parentMac: cleanEmpty(entry.parentMac),
      online: cleanEmpty(entry.online),
      blocked: cleanEmpty(entry.blocked),
      isMesh: cleanEmpty(entry.isMesh),
      mloMode: cleanEmpty(rawToString(entry.mloMode)),
      phyMode: cleanEmpty(entry.phyMode),
      upSpeed: cleanEmpty(entry.upSpeed),
      downSpeed: cleanEmpty(entry.downSpeed),
      upLimit: cleanEmpty(entry.upLimit),
      downLimit: cleanEmpty(entry.downLimit)
    })
  }
  snapshot.clients.sort((left, right) => {
    if (left.mac !== right.mac) return left.mac < right.mac ? -1 : 1
    if (left.ip !== right.ip) return left.ip < right.ip ? -1 : 1
    if (left.hostname !== right.hostname) return left.hostname < right.hostname ? -1 : 1
    return 0
  })
  snapshot.info = extractInfo(response)
  return snapshot
}

/** 渲染 `cmd/tplink-collector` 的输出，最后一行固定是 `COLLECT_DONE=1`。 */
export function renderSnapshotOutput(snapshot: Snapshot): string {
  const lines: string[] = [
    `MODEL=${snapshot.model}`,
    `HW=${snapshot.hardware}`,
    `FW=${snapshot.firmware}`,
    `CLIENTS_TOTAL=${snapshot.clients.length}`,
    `WIRED=${snapshot.wired}`,
    `WIFI_2G=${snapshot.wifi2g}`,
    `WIFI_5G=${snapshot.wifi5g}`,
    `GUEST=${snapshot.guest}`,
    `UNKNOWN=${snapshot.unknown}`
  ]
  for (const entry of snapshot.info) lines.push(`INFO_V1\t${entry.key}\t${entry.value}`)
  for (const client of snapshot.clients) {
    lines.push(
      `CLIENT=${[client.mac, client.ip, client.hostname, client.connection, client.connectTime, client.fingerprint].join('\t')}`
    )
    const detail = detailFields(client)
    if (detail.length > 0) lines.push(`CLIENT_DETAIL_V1\t${client.mac}\t${detail.join('\t')}`)
  }
  lines.push('COLLECT_DONE=1')
  return `${lines.join('\n')}\n`
}

/* -------------------------------------------------------------------------- */
/* HTTP 客户端                                                                */
/* -------------------------------------------------------------------------- */

function sanitize(error: unknown): string {
  const message = messageOf(error)
  return message.length > 300 ? message.slice(0, 300) : message
}

async function readCappedText(response: Response, limit: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.byteLength > limit) {
      // Go 用 io.LimitReader 截断而不是报错，这里保持同样行为。
      const remaining = limit - size
      if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true })
      await reader.cancel().catch(() => {})
      break
    }
    size += value.byteLength
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** 单次只读采集，对应 Go `tplink.Client`。 */
export class TplinkClient {
  private readonly password: string
  private readonly timeoutMs: number
  private readonly onWarning: (message: string) => void
  private cookies = new Map<string, string>()
  private stok = ''

  constructor(options: TplinkClientOptions) {
    this.password = options.password
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.onWarning = options.onWarning ?? (() => {})
  }

  /**
   * 采集一个管理地址，返回完整的 `KEY=VALUE` 输出（含 `COLLECT_DONE=1`）。
   * 失败时抛出 `TplinkError`，消息可直接展示。
   */
  async collect(address: string): Promise<string> {
    this.cookies = new Map<string, string>()
    this.stok = ''
    const baseURL = normalizeBaseURL(address)
    try {
      await this.login(baseURL)
    } catch (error) {
      throw new TplinkError(`认证失败: ${sanitize(error)}`)
    }

    let data: string | null = null
    let dataError: unknown = null
    try {
      data = await this.getData(baseURL)
    } catch (error) {
      dataError = error
    }
    // Go 在数据请求之后总是尝试登出；登出失败只作为警告。
    const warning = await this.tryLogout(baseURL)
    if (warning !== '') this.onWarning(warning)
    if (dataError !== null) {
      throw new TplinkError(`API 请求失败或不可达: ${sanitize(dataError)}`)
    }
    try {
      return renderSnapshotOutput(parseSnapshot(data ?? ''))
    } catch (error) {
      throw new TplinkError(sanitize(error))
    }
  }

  private async login(baseURL: string): Promise<void> {
    const probe = await this.probe(baseURL)
    const body = probe !== null && isModernProbe(probe)
      ? { login: { encrypt_type: '3', password: modernHash(this.password, probe.nonce) }, method: 'do' }
      : { login: { password: legacyEncode(this.password) }, method: 'do' }
    const response = await this.postJSON(baseURL, body, this.timeoutMs)
    let result: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(response)
      if (parsed === null) {
        result = {}
      } else if (isPlainObject(parsed)) {
        result = parsed
      } else {
        throw new TplinkError('解析登录响应失败')
      }
    } catch (error) {
      throw new TplinkError(error instanceof TplinkError ? error.message : '解析登录响应失败')
    }
    const stok = readLoginString(result, 'stok')
    if (stok === '') {
      const code = toIntCode(result.error_code)
      if (code !== 0) throw new TplinkError(`错误码 ${code}`)
      throw new TplinkError('响应缺少 stok')
    }
    this.stok = stok
  }

  private async probe(baseURL: string): Promise<ProbeResponse | null> {
    const probeTimeout = Math.min(this.timeoutMs, MAX_PROBE_TIMEOUT_MS)
    const body = { method: 'do', user_management: { get_encrypt_info: null } }
    let response: string
    try {
      response = await this.postJSON(baseURL, body, probeTimeout)
    } catch {
      // probe 只用于探测现代登录支持，失败按旧版处理。
      return null
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(response)
    } catch {
      return null
    }
    if (!isPlainObject(parsed)) return null
    try {
      return {
        errorCode: 'error_code' in parsed ? parsed.error_code : null,
        nonce: readString(parsed, 'nonce'),
        encryptTypes: parsed.encrypt_type ?? null
      }
    } catch {
      // nonce 类型异常时 Go 的 json.Unmarshal 整体失败，同样回退旧版登录。
      return null
    }
  }

  private async getData(baseURL: string): Promise<string> {
    const body = {
      device_info: { name: 'info' },
      guest_network: { name: 'guest_2g' },
      hosts_info: { table: 'host_info' },
      method: 'get',
      network: { name: ['wan_status', 'lan'] },
      wireless: { name: ['wlan_host_2g', 'wlan_host_5g'] }
    }
    return this.postJSON(this.stokURL(baseURL), body, this.timeoutMs)
  }

  private async tryLogout(baseURL: string): Promise<string> {
    if (this.stok === '') return ''
    const body = { method: 'do', system: { logout: null } }
    let response: string
    try {
      response = await this.postJSON(this.stokURL(baseURL), body, this.timeoutMs)
    } catch (error) {
      return `logout 失败: ${sanitize(error)}`
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(response)
    } catch {
      return ''
    }
    if (!isPlainObject(parsed)) return ''
    const code = toIntCode(parsed.error_code)
    if (code === 0) return ''
    if (code === KNOWN_LOGOUT_ERROR) return `logout 返回已知错误 ${KNOWN_LOGOUT_ERROR}，忽略`
    return `logout 错误码 ${code}`
  }

  private stokURL(baseURL: string): string {
    return `${baseURL}/stok=${this.stok}/ds`
  }

  private async postJSON(target: string, body: unknown, timeoutMs: number): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const cookie = this.cookieHeader()
      if (cookie !== '') headers.Cookie = cookie
      let response: Response
      try {
        response = await fetch(target, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal })
      } catch {
        throw new TplinkError(controller.signal.aborted ? '请求超时' : 'HTTP 请求失败')
      }
      this.rememberCookies(response)
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => {})
        throw new TplinkError(`HTTP ${response.status}`)
      }
      try {
        return await readCappedText(response, MAX_RESPONSE_BYTES)
      } catch {
        throw new TplinkError(controller.signal.aborted ? '请求超时' : 'HTTP 请求失败')
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private cookieHeader(): string {
    return Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ')
  }

  private rememberCookies(response: Response): void {
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    for (const raw of setCookies) {
      const pair = raw.split(';', 1)[0] ?? ''
      const separator = pair.indexOf('=')
      if (separator <= 0) continue
      this.cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim())
    }
  }
}

/** Go `NewClient`：地址可以是 IP 或完整 URL，缺省协议补 `http://`，去掉尾部 `/`。 */
function normalizeBaseURL(address: string): string {
  const base = address.includes('://') ? address : `http://${address}`
  return base.replace(/\/+$/, '')
}

function readLoginString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new TplinkError('解析登录响应失败')
  return value
}

/** Go `probeResponse.isModern`：error_code 为 0、nonce 非空且支持 encrypt_type=3。 */
function isModernProbe(probe: ProbeResponse): boolean {
  return toIntCode(probe.errorCode) === 0 && probe.nonce !== '' && hasType3(probe.encryptTypes)
}

/** Go `probeResponse.hasType3`：encrypt_type 可以是数组或单值。 */
function hasType3(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (Array.isArray(raw)) {
    return raw.some((item) => goSprint(item) === '3')
  }
  return goSprint(raw) === '3'
}
