import test from 'node:test'
import assert from 'node:assert/strict'
import { AnthropicWebSearchProvider } from '../lib/anthropic-web-search.js'

function providerOptions(overrides = {}) {
  return {
    apiKey: 'test-key',
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseURL: 'https://api.minimaxi.com/anthropic/v1/',
    model: 'MiniMax-M3',
    apiVersion: '2023-06-01',
    maxTokens: 4096,
    ...overrides
  }
}

test('通用 Anthropic provider 发送原生搜索工具并映射结构化结果', async () => {
  const previousFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init) => {
    requests.push({ input: String(input), init })
    return new Response(JSON.stringify({
      content: [
        {
          type: 'text',
          text: '搜索完成',
          citations: [
            { url: 'https://one.example', cited_text: 'citation one' },
            { url: 'https://two.example', cited_text: 'citation two' }
          ]
        },
        {
          type: 'web_search_tool_result',
          content: [
            { type: 'web_search_result', url: 'https://one.example', title: 'One', content: 'inline one', page_age: '2026-08-28' },
            { type: 'web_search_result', url: 'https://one.example', title: 'Duplicate' },
            { type: 'web_search_result', url: 'https://two.example', title: 'Two' }
          ]
        }
      ]
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  try {
    const provider = new AnthropicWebSearchProvider(() => providerOptions())
    const result = await provider.search({ query: 'MiniMax server search' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].input, 'https://api.minimaxi.com/anthropic/v1/messages')
    assert.equal(requests[0].init.headers['x-api-key'], 'test-key')
    const body = JSON.parse(requests[0].init.body)
    assert.equal(body.messages[0].content[0].text, 'MiniMax server search')
    assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search' }])
    assert.deepEqual(body.tool_choice, { type: 'any' })
    assert.deepEqual(result.sources, [
      { url: 'https://one.example', title: 'One', snippet: 'inline one', publishedAt: '2026-08-28' },
      { url: 'https://two.example', title: 'Two', snippet: 'citation two' }
    ])
    assert.equal(result.truncated, false)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('maxUses 仅在配置时发送，兼容不接受该字段的供应商', async () => {
  const previousFetch = globalThis.fetch
  let body
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(init.body)
    return new Response(JSON.stringify({
      content: [{
        type: 'web_search_tool_result',
        content: [{ type: 'web_search_result', url: 'https://example.test' }]
      }]
    }), { status: 200 })
  }

  try {
    const provider = new AnthropicWebSearchProvider(() => providerOptions({ maxUses: 3 }))
    await provider.search({ query: 'bounded search' })
    assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }])
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('没有结构化搜索结果时拒绝把模型 prose 当作来源', async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    content: [{ type: 'text', text: '我搜索到了 https://example.test' }]
  }), { status: 200 })

  try {
    const provider = new AnthropicWebSearchProvider(() => providerOptions())
    await assert.rejects(
      () => provider.search({ query: 'prose fallback' }),
      (error) => error?.code === 'WEB_PROVIDER_ERROR'
    )
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('首次响应没有 web_search_tool_result 时自动重试一次', async () => {
  const previousFetch = globalThis.fetch
  let call = 0
  globalThis.fetch = async () => {
    call += 1
    if (call === 1) {
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: '我先讲一下思路' }]
      }), { status: 200 })
    }
    return new Response(JSON.stringify({
      content: [{
        type: 'web_search_tool_result',
        content: [{ type: 'web_search_result', url: 'https://example.test', title: 'Example' }]
      }]
    }), { status: 200 })
  }

  try {
    const provider = new AnthropicWebSearchProvider(() => providerOptions())
    const result = await provider.search({ query: 'flaky prose then search' })
    assert.equal(call, 2)
    assert.equal(result.sources.length, 1)
    assert.equal(result.sources[0].url, 'https://example.test')
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('两次响应都没有 web_search_tool_result 时仍抛 WEB_PROVIDER_ERROR', async () => {
  const previousFetch = globalThis.fetch
  let call = 0
  globalThis.fetch = async () => {
    call += 1
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: `prose attempt ${call}` }]
    }), { status: 200 })
  }

  try {
    const provider = new AnthropicWebSearchProvider(() => providerOptions())
    await assert.rejects(
      () => provider.search({ query: 'always prose' }),
      (error) => error?.code === 'WEB_PROVIDER_ERROR'
        && /no web_search_tool_result/.test(error.message)
    )
    assert.equal(call, 2)
  } finally {
    globalThis.fetch = previousFetch
  }
})
