import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { ProtectionDefinition, ProtectionObservation } from '../model.js'
import { scriptEnv } from '../executor.js'
import type { ProtectionSource } from './protection.js'
import { nextAt } from './protection-time.js'
import { formatInstant } from '../time.js'
import {
  pointerString,
  abortReason,
  attachAggregateError,
  newObservationExecution,
  observationFor,
  observedItem,
  aggregateObservedStatus
} from './protection-evidence.js'
import { messageOf } from '../util.js'
import { type KubeList, parseKubeList, rawKubeEvidence } from './kubernetes-objects.js'

/** 单页元数据响应上限，对应 Go `io.LimitReader(response.Body, 8<<20)`。 */
const MAX_METADATA_PAGE_BYTES = 8 << 20
/** 元数据请求的 Accept 头，对应 Go `metadataAccept`。 */
const METADATA_ACCEPT = 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1'
/** Reflector 只保留这两个注解，任意 annotation 都不进入持久化证据。 */
const REFLECTOR_ANNOTATION_KEYS = [
  'reflector.v1.k8s.emberstack.com/reflected-version',
  'reflector.v1.k8s.emberstack.com/reflects'
]
/** kubectl proxy 只允许这两个集合与 GET，对应 Go `readReflectorMetadata`。 */
const PROXY_ACCEPT_PATHS = '^/api/v1/(secrets|configmaps)$'
const PROXY_REJECT_METHODS = '^(POST|PUT|PATCH|DELETE|CONNECT|OPTIONS|HEAD|TRACE)$'

/** Reflector 元数据读取器；测试可注入假实现，生产默认走私有 Unix Socket 代理。 */
export type ReflectorMetadataReader = (kubeContext: string, signal?: AbortSignal) => Promise<KubeList>

export interface KubectlProxyOptions {
  /** kubectl 可执行文件，默认 `kubectl`。 */
  command?: string
  /** 等待 socket 就绪的上限，对应 Go 的 5 秒启动超时。 */
  startupTimeoutMs?: number
}

/** 只读 Unix Socket HTTP 客户端；不跟随重定向，避免元数据请求被改写。 */
export interface UnixHttpResponse {
  statusCode: number
  body: string
}

export interface UnixHttpClient {
  get(pathValue: string, headers: Record<string, string>, signal?: AbortSignal): Promise<UnixHttpResponse>
}

/** 基于 `node:http` 的 Unix Socket GET 客户端（fetch 不支持 Unix Socket）。 */
export function createUnixHttpClient(socketPath: string): UnixHttpClient {
  return {
    get(pathValue, headers, signal) {
      return new Promise<UnixHttpResponse>((resolve, reject) => {
        const request = http.request(
          { socketPath, path: pathValue, method: 'GET', headers },
          (response) => {
            const chunks: Buffer[] = []
            let total = 0
            response.on('data', (chunk: Buffer) => {
              total += chunk.length
              if (total > MAX_METADATA_PAGE_BYTES) {
                response.destroy(new Error('metadata response exceeded size limit'))
                return
              }
              chunks.push(chunk)
            })
            response.on('end', () => {
              resolve({
                statusCode: response.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8')
              })
            })
            response.on('error', reject)
          }
        )
        request.on('error', reject)
        if (signal != null) {
          if (signal.aborted) {
            request.destroy(abortReason(signal))
          } else {
            const onAbort = (): void => {
              request.destroy(abortReason(signal))
            }
            signal.addEventListener('abort', onAbort, { once: true })
            request.on('close', () => signal.removeEventListener('abort', onAbort))
          }
        }
        request.end()
      })
    }
  }
}

/**
 * 读取 Reflector 元数据：Accept 协商 `PartialObjectMetadataList`，分页读取 Secrets/
 * ConfigMaps，只保留两个 Reflector 注解。非 200 或非元数据响应直接失败，不重试、
 * 不回退全量对象，错误里不包含响应体。
 */
export async function fetchReflectorMetadata(
  client: UnixHttpClient,
  signal?: AbortSignal
): Promise<KubeList> {
  const result: KubeList = {
    kind: 'PartialObjectMetadataList',
    metadata: { resourceVersion: '' },
    items: []
  }
  for (const resource of ['secrets', 'configmaps']) {
    let continuation = ''
    for (;;) {
      const query = new URLSearchParams({ limit: '100' })
      if (continuation !== '') query.set('continue', continuation)
      const response = await client.get(
        `/api/v1/${resource}?${query.toString()}`,
        { accept: METADATA_ACCEPT },
        signal
      )
      if (response.statusCode !== 200) {
        throw new Error(`read ${resource} metadata: HTTP ${response.statusCode} (full-object fallback disabled)`)
      }
      let page: KubeList
      try {
        page = parseKubeList(response.body, `${resource} metadata`)
      } catch {
        throw new Error(`invalid ${resource} metadata-only response`)
      }
      if (page.kind !== 'PartialObjectMetadataList') {
        throw new Error(`invalid ${resource} metadata-only response`)
      }
      for (const object of page.items) {
        const annotations: Record<string, string> = {}
        for (const key of REFLECTOR_ANNOTATION_KEYS) {
          const value = object.metadata.annotations[key]
          if (value !== undefined) annotations[key] = value
        }
        // last-applied-configuration 等任意注解可能包含秘密，只保留 Reflector 字段。
        object.metadata.annotations = annotations
        if (Object.keys(annotations).length !== 0) result.items.push(object)
      }
      if (page.metadata.continue == null || page.metadata.continue === '') break
      if (page.metadata.continue === continuation) {
        throw new Error('metadata pagination did not advance')
      }
      continuation = page.metadata.continue
    }
  }
  return result
}

/**
 * 启动短生命周期 `kubectl proxy`（私有 Unix Socket、只允许 GET 两个元数据集合），
 * 读取 Reflector 元数据后终止代理并删除临时目录。
 */
export async function readReflectorMetadata(
  ctx: Context,
  kubeContext: string,
  options: KubectlProxyOptions = {},
  signal?: AbortSignal
): Promise<KubeList> {
  const command = options.command ?? 'kubectl'
  const startupTimeoutMs = options.startupTimeoutMs ?? 5000
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-kube-'))
  const socketPath = path.join(directory, 'proxy.sock')
  let child: SubprocessHandle | undefined
  try {
    child = ctx.subprocess.spawn({
      argv: [
        command,
        '--context',
        kubeContext,
        'proxy',
        '--unix-socket',
        socketPath,
        `--accept-paths=${PROXY_ACCEPT_PATHS}`,
        `--reject-methods=${PROXY_REJECT_METHODS}`
      ],
      cwd: directory,
      env: scriptEnv('kubectl'),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      graceMs: 2000,
      signal
    })
    let failure: Error | undefined
    const closed = child.done.then(
      () => { failure = new Error('metadata proxy exited before becoming ready') },
      (error: unknown) => { failure = new Error(`start metadata proxy: ${messageOf(error)}`) }
    )
    const deadline = Date.now() + startupTimeoutMs
    for (;;) {
      if (failure) throw failure
      if (fs.existsSync(socketPath)) break
      if (signal?.aborted) throw abortReason(signal)
      if (Date.now() >= deadline) throw new Error('metadata proxy startup timed out')
      await Promise.race([closed, ctx.timeout(20)])
    }
    const client = createUnixHttpClient(socketPath)
    return await fetchReflectorMetadata(client, signal)
  } finally {
    if (child) {
      child.terminate()
      await child.waitForExit()
    }
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

export class ReflectorSource implements ProtectionSource {
  readonly listEvidenceKinds = ['kubectl-reflector-object-list']

  constructor(private readonly metadata: ReflectorMetadataReader) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let list: KubeList
    try {
      list = await this.metadata(definition.source, signal)
    } catch (error) {
      throw new Error(`read Reflector objects: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    const listRun = pointerString(list.metadata.resourceVersion)
    execution.evidence = [
      {
        kind: 'kubectl-reflector-object-list',
        ref: `kubectl://${definition.source}/all-namespaces/secrets,configmaps`,
        runId: listRun,
        observedAt,
        summary: 'Reflector annotations and resource versions'
      }
    ]
    execution.rawEvidence = rawKubeEvidence(list)
    for (const object of list.items) {
      const annotations = object.metadata.annotations
      const reflectedVersion = annotations['reflector.v1.k8s.emberstack.com/reflected-version'] ?? ''
      const reflects = annotations['reflector.v1.k8s.emberstack.com/reflects'] ?? ''
      if (reflectedVersion === '' && reflects === '') continue
      // Reflector 不提供对象级完成时间，只能给状态快照，保留 warn 而不是伪造 ok。
      let condition = 'reflector object lacks object-level completion timestamp'
      if (reflectedVersion !== '') {
        condition = `reflected-version=${reflectedVersion}; completion timestamp not exposed`
      }
      const objectID = `${object.metadata.namespace}/${object.metadata.name}`
      execution.items.push(
        observedItem(
          objectID,
          'secret-or-configmap',
          object.metadata.name,
          'warn',
          now,
          object.metadata.resourceVersion,
          `kubectl://${definition.source}/${objectID}`,
          condition
        )
      )
    }
    if (execution.items.length === 0) {
      const message = 'no Reflector-managed object was observed'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }
}
