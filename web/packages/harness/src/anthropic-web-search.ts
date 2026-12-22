import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'

/** Stable provider id used by the generic Anthropic Messages search adapter. */
export const ANTHROPIC_WEB_SEARCH_PROVIDER_ID = 'anthropic-native'
/** Default credential reference used when a profile does not choose one. */
export const DEFAULT_API_KEY_ENV = 'ANTHROPIC_API_KEY'
/** Generic endpoint fallback; providers may also set this in the profile. */
export const SEARCH_BASE_URL_ENV = 'ANTHROPIC_WEB_SEARCH_BASE_URL'
/** Generic model fallback; providers may also set this in the profile. */
export const SEARCH_MODEL_ENV = 'ANTHROPIC_WEB_SEARCH_MODEL'
/** Default Anthropic-compatible API version. */
export const DEFAULT_API_VERSION = '2023-06-01'
/** Default upper bound for the auxiliary Messages turn. */
export const DEFAULT_MAX_TOKENS = 4096
/** Settings namespace owned by this plugin. */
export const WEB_SEARCH_ANTHROPIC_SETTINGS_NAMESPACE = 'web-search-anthropic'

const USER_AGENT = 'nest-watch/0.1.0'

export interface AnthropicWebSearchConfig {
  readonly apiKey?: string
  readonly apiKeyEnv: string
  readonly baseURL: string
  readonly model: string
  readonly apiVersion: string
  readonly maxTokens: number
  readonly maxUses?: number
}

export interface AnthropicWebSearchOptions {
  readonly apiKey?: string
  readonly apiKeyEnv: string
  readonly resolveApiKey?: () => Promise<string | undefined>
  readonly baseURL: string
  readonly model: string
  readonly apiVersion: string
  readonly maxTokens: number
  readonly maxUses?: number
}

interface JsonRecord {
  readonly [key: string]: unknown
}

const Config = z.object({
  apiKey: z.string().role('secret'),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(''),
  model: z.string().default(''),
  apiVersion: z.string().default(DEFAULT_API_VERSION),
  maxTokens: z.number().step(1).min(1).default(DEFAULT_MAX_TOKENS),
  maxUses: z.number().step(1).min(1)
})

export { Config }

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function citationSnippets(blocks: readonly JsonRecord[]): Map<string, string> {
  const snippets = new Map<string, string>()
  for (const block of blocks) {
    if (block.type !== 'text' || !Array.isArray(block.citations)) continue
    for (const citation of block.citations) {
      if (!isRecord(citation)) continue
      const url = nonEmptyString(citation.url)
      const snippet = nonEmptyString(citation.cited_text) ?? nonEmptyString(citation.citedText)
      if (url !== undefined && snippet !== undefined && !snippets.has(url)) snippets.set(url, snippet)
    }
  }
  return snippets
}

/** Probe whether a parsed Anthropic Messages body actually invoked the web_search server-tool. */
export function hasWebSearchResultBlocks(response: unknown): boolean {
  if (!isRecord(response) || !Array.isArray(response.content)) return false
  return response.content.some((block) => isRecord(block) && block.type === 'web_search_tool_result')
}

/**
 * Convert the native Anthropic server-tool response into dsh's provider-neutral
 * web result. Prose-only responses are deliberately rejected: citations must
 * come from structured `web_search_tool_result` blocks.
 */
export function mapAnthropicResponse(response: unknown): WebSearchResult {
  if (!isRecord(response) || !Array.isArray(response.content)) {
    throw new WebError('Anthropic web search returned an invalid response body', 'WEB_PROVIDER_ERROR')
  }
  const blocks = response.content.filter(isRecord)
  const resultBlocks = blocks.filter((block) => block.type === 'web_search_tool_result')
  if (resultBlocks.length === 0) {
    throw new WebError('Anthropic returned no web_search_tool_result blocks; the request may not have triggered native web search', 'WEB_PROVIDER_ERROR')
  }

  const snippets = citationSnippets(blocks)
  const seen = new Set<string>()
  const sources = []
  for (const block of resultBlocks) {
    if (!Array.isArray(block.content)) continue
    for (const item of block.content) {
      if (!isRecord(item) || item.type !== 'web_search_result') continue
      const url = nonEmptyString(item.url)
      if (url === undefined || seen.has(url)) continue
      seen.add(url)
      const title = nonEmptyString(item.title)
      const snippet = nonEmptyString(item.content) ?? nonEmptyString(item.snippet) ?? snippets.get(url)
      const publishedAt = nonEmptyString(item.page_age) ?? nonEmptyString(item.published_at) ?? nonEmptyString(item.publishedAt)
      sources.push({
        url,
        ...(title === undefined ? {} : { title }),
        ...(snippet === undefined ? {} : { snippet }),
        ...(publishedAt === undefined ? {} : { publishedAt })
      })
    }
  }

  return { sources, truncated: false }
}

/** Build one provider-private Messages request using the shared native tool shape. */
export function buildAnthropicSearchRequest(options: AnthropicWebSearchOptions, query: string): Record<string, unknown> {
  const tool = {
    type: 'web_search_20250305',
    name: 'web_search',
    ...(options.maxUses === undefined ? {} : { max_uses: options.maxUses })
  }
  return {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: [{
      role: 'user',
      content: [{
        type: 'text',
        text: query
      }]
    }],
    tools: [tool],
    // This provider is already a search operation. Do not let the model
    // answer in prose without invoking the declared server-side tool.
    tool_choice: { type: 'any' }
  }
}

/** Search provider for Anthropic Messages-compatible native server tools. */
export class AnthropicWebSearchProvider implements WebSearchProvider {
  readonly id = ANTHROPIC_WEB_SEARCH_PROVIDER_ID

  constructor(private readonly resolveOptions: () => AnthropicWebSearchOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return ((options.apiKey?.length ?? 0) > 0 || options.resolveApiKey !== undefined)
      && URL.canParse(options.baseURL)
      && options.model.length > 0
      && isPositiveInteger(options.maxTokens)
      && (options.maxUses === undefined || isPositiveInteger(options.maxUses))
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.resolveOptions()
    const apiKey = await this.apiKey(options, signal)
    throwIfSearchAborted(signal)
    const endpoint = `${options.baseURL.replace(/\/+$/u, '')}/messages`
    const body = buildAnthropicSearchRequest(options, request.query)
    throwIfSearchAborted(signal)
    const fetchInit: RequestInit = {
      method: 'POST',
      redirect: 'error',
      headers: {
        'x-api-key': apiKey,
        authorization: `Bearer ${apiKey}`,
        'anthropic-version': options.apiVersion,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': USER_AGENT
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal })
    }

    // Some Anthropic-compatible providers (e.g. minimax) ignore `tool_choice:
    // any` and answer in prose for certain prompts, returning a 200 response
    // whose `content` contains no `web_search_tool_result` block. Treat that
    // shape as a one-shot retry signal rather than a fatal provider failure:
    // the second attempt usually triggers the tool, and the caller still sees
    // a real error if both attempts return prose.
    let parsedBody: unknown
    try {
      parsedBody = await this.fetchParsed(endpoint, fetchInit, signal)
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      throw error
    }
    if (hasWebSearchResultBlocks(parsedBody)) {
      return mapAnthropicResponse(parsedBody)
    }
    throwIfSearchAborted(signal)
    try {
      parsedBody = await this.fetchParsed(endpoint, fetchInit, signal)
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      throw error
    }
    return mapAnthropicResponse(parsedBody)
  }

  private async fetchParsed(endpoint: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    let response: Response
    try {
      response = await fetch(endpoint, init)
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      throw new WebError(`Anthropic web search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    if (!response.ok) {
      let message = `Anthropic web search API error (HTTP ${response.status})`
      try {
        const parsed: unknown = await response.json()
        const detail = isRecord(parsed)
          ? nonEmptyString(parsed.error)
            ?? (isRecord(parsed.error) ? nonEmptyString(parsed.error.message) : undefined)
            ?? nonEmptyString(parsed.message)
          : undefined
        if (detail !== undefined) message = detail
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR')
    }

    try {
      return await response.json()
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      throw new WebError(`Anthropic web search returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  private async apiKey(options: AnthropicWebSearchOptions, signal?: AbortSignal): Promise<string> {
    throwIfSearchAborted(signal)
    if (options.apiKey !== undefined && options.apiKey.length > 0) return options.apiKey
    let resolved: string | undefined
    try {
      resolved = await abortable(options.resolveApiKey?.() ?? Promise.resolve(undefined), signal)
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
      throw new WebError(`Anthropic web search credential resolution failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (resolved !== undefined && resolved.length > 0) return resolved
    throw new WebError(`Anthropic web search has no API key for "${options.apiKeyEnv}"; store it through the credentials service, export it in the launching environment, or set a literal "apiKey" in the web-search-anthropic config`, 'WEB_PROVIDER_CREDENTIAL_MISSING')
  }
}

function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  if (signal.aborted) return Promise.reject(searchAborted(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(searchAborted(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(new Error(String(error).replace(/^Error: /u, ''), { cause: error }))
    })
  })
}

function throwIfSearchAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw searchAborted(signal)
}

function searchAborted(signal?: AbortSignal, fallback?: unknown): WebError {
  return new WebError('Anthropic web search aborted', 'WEB_ABORTED', { cause: signal?.aborted === true ? signal.reason : fallback })
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0
}

function resolveOptions(ctx: Context, config: AnthropicWebSearchConfig): AnthropicWebSearchOptions {
  const apiKeyEnv = credentialRef(config.apiKeyEnv || DEFAULT_API_KEY_ENV)
  const literalApiKey = config.apiKey !== undefined && config.apiKey.length > 0 ? config.apiKey : undefined
  const environment = launchEnvironmentOf(ctx)
  return {
    ...(literalApiKey === undefined ? {} : { apiKey: literalApiKey }),
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials')
      if (credentials !== undefined) return (await credentials.resolve(apiKeyEnv))?.value
      const ambient = environment.get(apiKeyEnv)
      return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined
    },
    apiKeyEnv,
    baseURL: config.baseURL || environment.get(SEARCH_BASE_URL_ENV)?.value || '',
    model: config.model || environment.get(SEARCH_MODEL_ENV)?.value || '',
    apiVersion: config.apiVersion,
    maxTokens: config.maxTokens,
    ...(config.maxUses === undefined ? {} : { maxUses: config.maxUses })
  }
}

export const name = 'web-search-anthropic'
export const inject = ['web']

/** Register the generic native server-tool provider into dsh's `ctx.web` seam. */
export function apply(ctx: Context, config: AnthropicWebSearchConfig) {
  let current = () => config
  // 0.2.1 起 SettingsForms 直接按插件 Config schema 生成表单，不再提供
  // installSection；settings 服务可能缺席，按官方模式经 ctx.inject 惰性挂接。
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as SettingsForms | undefined
    settings?.configure({ auto: true })
  })
  ctx.web.registerSearchProvider(new AnthropicWebSearchProvider(() => resolveOptions(ctx, current())))
}
