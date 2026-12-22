import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  ObservabilityClient,
  ObservabilityError,
  ObservabilityRequestError,
  MAX_REQUEST_BYTES,
  MAX_UPSTREAM_BYTES,
  QUERY_TIMEOUT_MS,
  decodeReadRequest,
  observabilityStatus
} from '../../lib/collector/sources/observability.js'

const NOW = new Date('2026-08-29T12:00:00Z')

function respondJson(response, value, status = 200) {
  const body = typeof value === 'string' ? value : JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(body)
}

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      })
  }
}

function createClient(url, options = {}) {
  return new ObservabilityClient(
    {
      prometheusUrl: url,
      prometheusBearerToken: 'prom-token',
      lokiUrl: url,
      lokiBearerToken: 'loki-token',
      lokiTenantId: 'tenant-a'
    },
    { now: () => NOW, ...options }
  )
}

function metricsRequest(overrides = {}) {
  return {
    target: 'node-1',
    selector: { job: 'node', instance: 'node-1' },
    metric: 'node_disk_reads_completed_total',
    labels: { device: 'sda' },
    transform: 'rate',
    mode: 'summary',
    start: '2025-08-29T12:00:00Z',
    end: '2026-08-29T12:00:00Z',
    ...overrides
  }
}

function logsRequest(overrides = {}) {
  return {
    target: 'lab-pve',
    selector: { host: 'lab-pve' },
    contains: 'error',
    groupBy: ['level'],
    start: '2026-08-01T00:00:00Z',
    end: '2026-08-29T12:00:00Z',
    ...overrides
  }
}

test('metrics summary 构建受限查询并汇总 365 天', async () => {
  const captured = {}
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    captured.path = url.pathname
    captured.authorization = request.headers.authorization
    captured.query = url.searchParams.get('query')
    captured.start = url.searchParams.get('start')
    captured.end = url.searchParams.get('end')
    captured.step = url.searchParams.get('step')
    respondJson(
      response,
      '{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"device":"sda"},"values":[[1756209600,"1"],[1756296000,"3"],[1756382400,"2"]]}]},"warnings":["partial response"]}'
    )
  })
  try {
    const result = await createClient(server.url).metricsRead(metricsRequest())
    assert.equal(captured.path, '/api/v1/query_range')
    assert.equal(captured.authorization, 'Bearer prom-token')
    assert.equal(captured.query, 'rate(node_disk_reads_completed_total{device="sda",instance="node-1",job="node"}[5m0s])')
    assert.equal(captured.start, '2025-08-29T12:00:00Z')
    assert.equal(captured.end, '2026-08-29T12:00:00Z')
    assert.equal(captured.step, '15768')

    assert.equal(result.source, 'prometheus')
    assert.equal(result.target, 'node-1')
    assert.equal(result.mode, 'summary')
    assert.equal(result.bucket, '168h0m0s')
    assert.equal(result.step, '4h22m48s')
    assert.equal(result.start, '2025-08-29T12:00:00Z')
    assert.equal(result.end, '2026-08-29T12:00:00Z')
    assert.equal(result.queriedAt, '2026-08-29T12:00:00Z')
    assert.deepEqual(result.selector, { job: 'node', instance: 'node-1' })
    assert.deepEqual(result.range, {})
    assert.equal(result.matchedCount, 3)
    assert.equal(result.returnedCount, 1)
    assert.equal(result.truncated, false)
    assert.deepEqual(result.warnings, ['partial response'])
    assert.equal(result.series.length, 1)
    assert.deepEqual(result.series[0].labels, { device: 'sda' })
    const summary = result.series[0].summary
    assert.equal(summary.validCount, 3)
    assert.equal(summary.min, 1)
    assert.equal(summary.max, 3)
    assert.equal(summary.regressions, 1)
    assert.equal(summary.delta, 1)
    assert.equal(summary.buckets.length, 2)
    assert.equal(summary.evidence.length, 3)
    assert.equal('samples' in result.series[0], false)
  } finally {
    await server.close()
  }
})

test('metrics raw 先过滤再按全局 limit 截断', async () => {
  let capturedQuery = null
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    capturedQuery = url.searchParams.get('query')
    respondJson(
      response,
      '{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"disk":"a"},"values":[[1788000000,"30"],[1788000060,"50"],[1788000120,"70"]]}]}}'
    )
  })
  try {
    const result = await createClient(server.url).metricsRead({
      target: 'smart',
      selector: { job: 'scrutiny' },
      metric: 'smart_temperature',
      mode: 'raw',
      start: '2026-08-29T10:00:00Z',
      end: '2026-08-29T12:00:00Z',
      step: '1m',
      min: 40,
      max: 70,
      limit: 1,
      order: 'desc'
    })
    assert.equal(capturedQuery, 'smart_temperature{job="scrutiny"}')
    assert.equal(result.mode, 'raw')
    assert.equal(result.step, '1m0s')
    assert.equal('bucket' in result, false)
    assert.deepEqual(result.range, { min: 40, max: 70 })
    assert.equal(result.matchedCount, 2)
    assert.equal(result.returnedCount, 1)
    assert.equal(result.truncated, true)
    assert.equal(result.series.length, 1)
    assert.equal(result.series[0].samples.length, 1)
    assert.equal(result.series[0].samples[0].value, 70)
    assert.equal('summary' in result.series[0], false)
  } finally {
    await server.close()
  }
})

test('metrics 拒绝任意表达式、selector 覆盖、超窗、过小 step 与越界 limit', async () => {
  const client = createClient('http://127.0.0.1:1')
  for (const request of [
    metricsRequest({ metric: 'sum(up)' }),
    metricsRequest({ labels: { job: 'override' } }),
    metricsRequest({ start: '2025-08-28T00:00:00Z' }),
    metricsRequest({ step: '1s' }),
    metricsRequest({ selector: {} }),
    metricsRequest({ mode: 'bogus' }),
    metricsRequest({ transform: 'delta' }),
    metricsRequest({ lookback: '30s' }),
    metricsRequest({ min: 5, max: 1 }),
    metricsRequest({ limit: 501 }),
    metricsRequest({ order: 'random' }),
    metricsRequest({ bucket: '2h' }),
    metricsRequest({ start: 'yesterday' }),
    metricsRequest({ selector: 'job=node' }),
    metricsRequest({ labels: { device: 1 } }),
    metricsRequest({ min: '5' }),
    metricsRequest({ target: 5 }),
    metricsRequest({ lookback: 5 })
  ]) {
    await assert.rejects(
      client.metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'invalid',
      `request=${JSON.stringify(request)}`
    )
  }
})

test('logs trend 与 raw 使用不同窗口、查询与完整性语义', async () => {
  const captured = []
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const query = url.searchParams.get('query')
    captured.push({
      query,
      tenant: request.headers['x-scope-orgid'],
      authorization: request.headers.authorization,
      step: url.searchParams.get('step'),
      limit: url.searchParams.get('limit'),
      direction: url.searchParams.get('direction'),
      start: url.searchParams.get('start'),
      end: url.searchParams.get('end')
    })
    if (query.startsWith('sum')) {
      respondJson(
        response,
        '{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"level":"error"},"values":[[1788000000,"2"],[1788086400,"3"]]}]}}'
      )
      return
    }
    respondJson(
      response,
      `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"host":"lab-pve"},"values":[["1788000000000000000","${'x'.repeat(3000)}"]]}]}}`
    )
  })
  try {
    const client = createClient(server.url)
    const trend = await client.logsRead(logsRequest())
    assert.equal(captured[0].query, 'sum by (level) (count_over_time({host="lab-pve"} |= "error"[24h0m0s]))')
    assert.equal(captured[0].tenant, 'tenant-a')
    assert.equal(captured[0].authorization, 'Bearer loki-token')
    assert.equal(captured[0].step, '86400')
    assert.equal(captured[0].start, (BigInt(Date.parse('2026-08-01T00:00:00Z')) * 1_000_000n).toString())
    assert.equal(captured[0].end, (BigInt(Date.parse('2026-08-29T12:00:00Z')) * 1_000_000n).toString())
    assert.equal(trend.mode, 'trend')
    assert.equal(trend.bucket, '24h0m0s')
    assert.equal(trend.complete, true)
    assert.equal(trend.truncated, false)
    assert.equal(trend.returnedCount, 2)
    assert.equal(trend.trend.length, 1)
    assert.equal(trend.trend[0].total, 5)
    assert.deepEqual(trend.trend[0].points.map((point) => point.value), [2, 3])
    assert.equal('entries' in trend, false)
    assert.deepEqual(trend.warnings, [])

    const raw = await client.logsRead(
      logsRequest({
        mode: 'raw',
        contains: undefined,
        groupBy: undefined,
        start: '2026-08-29T10:00:00Z',
        end: '2026-08-29T12:00:00Z'
      })
    )
    assert.equal(captured[1].query, '{host="lab-pve"}')
    assert.equal(captured[1].limit, '50')
    assert.equal(captured[1].direction, 'backward')
    assert.equal(raw.mode, 'raw')
    assert.equal(raw.direction, 'backward')
    assert.equal(raw.complete, false)
    assert.equal(raw.truncated, true)
    assert.equal(raw.returnedCount, 1)
    assert.equal(raw.entries.length, 1)
    assert.equal(Buffer.byteLength(raw.entries[0].line), 2048)
    assert.equal('trend' in raw, false)
  } finally {
    await server.close()
  }
})

test('logs 拒绝超长 raw 窗口、非法 regex、过多 groupBy 与越界 limit', async () => {
  const client = createClient('http://127.0.0.1:1')
  for (const request of [
    logsRequest({ mode: 'raw', start: '2026-08-29T00:00:00Z', end: '2026-08-29T12:00:00Z' }),
    logsRequest({ regex: '[' }),
    logsRequest({ groupBy: ['a', 'b', 'c', 'd'] }),
    logsRequest({ groupBy: ['level', 'level'] }),
    logsRequest({ start: '2026-07-01T00:00:00Z' }),
    logsRequest({ mode: 'raw', limit: 201, start: '2026-08-29T10:00:00Z', end: '2026-08-29T12:00:00Z' }),
    logsRequest({ direction: 'sideways' }),
    logsRequest({ selector: {} }),
    logsRequest({ start: 'bad' }),
    logsRequest({ groupBy: 'level' }),
    logsRequest({ contains: 1 }),
    logsRequest({ regex: 1 })
  ]) {
    await assert.rejects(
      client.logsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'invalid',
      `request=${JSON.stringify(request)}`
    )
  }
})

test('上游错误按 kind 分类，含 timeout 与超大响应', async () => {
  const queryError = await startServer((request, response) => {
    response.writeHead(422, { 'content-type': 'application/json' })
    response.end('{"status":"error","errorType":"bad_data","error":"invalid query"}')
  })
  const unavailable = await startServer((request, response) => {
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result: [] } }, 500)
  })
  const gatewayTimeout = await startServer((request, response) => {
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result: [] } }, 504)
  })
  const invalidJson = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('not json')
  })
  const oversized = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('x'.repeat(MAX_UPSTREAM_BYTES + 10))
  })
  const hanging = await startServer(() => {})
  const request = metricsRequest({ start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z', transform: 'raw' })
  try {
    await assert.rejects(
      createClient(queryError.url).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'query' && error.message === 'invalid query'
    )
    await assert.rejects(
      createClient(unavailable.url).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'unavailable'
    )
    await assert.rejects(
      createClient(gatewayTimeout.url).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'timeout'
    )
    await assert.rejects(
      createClient(invalidJson.url).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'upstream'
    )
    await assert.rejects(
      createClient(oversized.url).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'upstream' && error.message.includes('2 MiB')
    )
    await assert.rejects(
      createClient(hanging.url, { timeoutMs: 50 }).metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'timeout'
    )
    assert.equal(QUERY_TIMEOUT_MS, 10_000)
  } finally {
    await Promise.all([queryError, unavailable, gatewayTimeout, invalidJson, oversized, hanging].map((server) => server.close()))
  }
})

test('未配置数据源抛 503 语义错误，非法 URL 归为 invalid', async () => {
  const request = metricsRequest({ start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z' })
  const unconfigured = new ObservabilityClient({}, { now: () => NOW })
  await assert.rejects(
    unconfigured.metricsRead(request),
    (error) => error instanceof ObservabilityError && error.kind === 'unconfigured' && error.message.includes('prometheus')
  )
  await assert.rejects(
    unconfigured.logsRead(logsRequest({ start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z' })),
    (error) => error instanceof ObservabilityError && error.kind === 'unconfigured' && error.message.includes('loki')
  )
  assert.equal(observabilityStatus('unconfigured'), 503)
  assert.equal(observabilityStatus('invalid'), 400)
  assert.equal(observabilityStatus('query'), 422)
  assert.equal(observabilityStatus('timeout'), 504)
  assert.equal(observabilityStatus('upstream'), 502)
  for (const url of ['ftp://prom.example', 'https://user:pass@prom.example', 'not a url']) {
    const client = new ObservabilityClient({ prometheusUrl: url }, { now: () => NOW })
    await assert.rejects(
      client.metricsRead(request),
      (error) => error instanceof ObservabilityError && error.kind === 'invalid',
      `url=${url}`
    )
  }
})

test('raw 指标截断按 Go 语义拒绝，summary 截断保留 truncated 与上限', async () => {
  const series = Array.from({ length: 21 }, (_, index) => ({
    metric: { disk: `d${index}` },
    values: [[1788000000, '1']]
  }))
  const manySeries = await startServer((request, response) => {
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result: series } })
  })
  const manyPoints = await startServer((request, response) => {
    const values = Array.from({ length: 5001 }, (_, index) => [1788000000 + index, '2'])
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result: [{ metric: {}, values }] } })
  })
  const window = { start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z', step: '15s' }
  try {
    const summary = await createClient(manySeries.url).metricsRead(metricsRequest({ ...window, mode: 'summary' }))
    assert.equal(summary.truncated, true)
    assert.equal(summary.series.length, 20)
    assert.equal(summary.returnedCount, 20)
    await assert.rejects(
      createClient(manySeries.url).metricsRead(metricsRequest({ ...window, mode: 'raw' })),
      (error) => error instanceof ObservabilityError && error.kind === 'invalid' && error.message.includes('5,000')
    )
    const points = await createClient(manyPoints.url).metricsRead(metricsRequest({ ...window, mode: 'summary' }))
    assert.equal(points.truncated, true)
    assert.equal(points.series[0].summary.validCount, 5000)
  } finally {
    await Promise.all([manySeries.close(), manyPoints.close()])
  }
})

test('trend 系列截断与 warnings 都会使 complete=false', async () => {
  const truncatedServer = await startServer((request, response) => {
    const result = Array.from({ length: 21 }, (_, index) => ({
      metric: { level: `l${index}` },
      values: [[1788000000, '1']]
    }))
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result } })
  })
  const warnedServer = await startServer((request, response) => {
    respondJson(response, {
      status: 'success',
      data: { resultType: 'matrix', result: [{ metric: { level: 'error' }, values: [[1788000000, '1']] }] },
      warnings: ['partial response']
    })
  })
  try {
    const truncated = await createClient(truncatedServer.url).logsRead(logsRequest())
    assert.equal(truncated.truncated, true)
    assert.equal(truncated.complete, false)
    assert.equal(truncated.trend.length, 20)
    assert.equal(truncated.returnedCount, 20)
    const warned = await createClient(warnedServer.url).logsRead(logsRequest())
    assert.equal(warned.truncated, false)
    assert.equal(warned.complete, false)
    assert.deepEqual(warned.warnings, ['partial response'])
  } finally {
    await Promise.all([truncatedServer.close(), warnedServer.close()])
  }
})

test('日志行按 UTF-8 边界截断，并受结果字节上限约束', async () => {
  const multibyte = await startServer((request, response) => {
    const line = '测'.repeat(1000)
    respondJson(response, {
      status: 'success',
      data: { resultType: 'streams', result: [{ stream: { host: 'lab-pve' }, values: [['1788000000000000000', line]] }] }
    })
  })
  const manyLines = await startServer((request, response) => {
    const line = 'x'.repeat(2048)
    const values = Array.from({ length: 100 }, (_, index) => [String(1788000000000000000n + BigInt(index)), line])
    respondJson(response, {
      status: 'success',
      data: { resultType: 'streams', result: [{ stream: { host: 'lab-pve' }, values }] }
    })
  })
  const window = { mode: 'raw', start: '2026-08-29T10:00:00Z', end: '2026-08-29T12:00:00Z' }
  try {
    const truncated = await createClient(multibyte.url).logsRead(logsRequest(window))
    const line = truncated.entries[0].line
    assert.equal(truncated.truncated, true)
    assert.equal(Buffer.byteLength(line), 2046)
    assert.equal(line, '测'.repeat(682))
    assert.equal(line.includes('\ufffd'), false)

    const capped = await createClient(manyLines.url).logsRead(logsRequest({ ...window, limit: 200 }))
    assert.equal(capped.entries.length, 64)
    assert.equal(capped.returnedCount, 64)
    assert.equal(capped.truncated, true)
    assert.equal(capped.complete, false)
  } finally {
    await Promise.all([multibyte.close(), manyLines.close()])
  }
})

test('自动 step 下限 15s，显式 step 原样回显', async () => {
  const steps = []
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    steps.push(url.searchParams.get('step'))
    respondJson(response, { status: 'success', data: { resultType: 'matrix', result: [] } })
  })
  try {
    const client = createClient(server.url)
    const auto = await client.metricsRead(metricsRequest({ transform: 'raw', start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z' }))
    assert.equal(auto.step, '15s')
    const explicit = await client.metricsRead(
      metricsRequest({ transform: 'raw', start: '2026-08-29T11:00:00Z', end: '2026-08-29T12:00:00Z', step: '20s' })
    )
    assert.equal(explicit.step, '20s')
    const duration = await client.metricsRead(
      metricsRequest({
        transform: 'rate',
        lookback: '1m30s',
        start: '2026-08-29T11:00:00Z',
        end: '2026-08-29T12:00:00Z',
        step: '90s'
      })
    )
    assert.equal(duration.step, '1m30s')
    assert.equal(duration.query, 'rate(node_disk_reads_completed_total{device="sda",instance="node-1",job="node"}[1m30s])')
    assert.deepEqual(steps, ['15', '20', '90'])
  } finally {
    await server.close()
  }
})

test('decodeReadRequest 限制 16 KiB 并拒绝未知字段与非法 JSON', () => {
  const valid = JSON.stringify({
    target: 'node-1',
    selector: { job: 'node' },
    metric: 'up',
    start: '2026-08-29T11:00:00Z',
    end: '2026-08-29T12:00:00Z'
  })
  assert.deepEqual(decodeReadRequest('metrics', valid), JSON.parse(valid))
  assert.equal(MAX_REQUEST_BYTES, 16 * 1024)

  assert.throws(
    () => decodeReadRequest('metrics', JSON.stringify({ target: 'x'.repeat(MAX_REQUEST_BYTES) })),
    (error) => error instanceof ObservabilityRequestError && error.code === 'body_too_large'
  )
  for (const raw of ['{', '[]', '{"bogus":1}', '{"limit":"1"}', '{"selector":{"job":1}}']) {
    assert.throws(
      () => decodeReadRequest('metrics', raw),
      (error) => error instanceof ObservabilityRequestError && error.code === 'invalid_json',
      `raw=${raw}`
    )
  }
  assert.throws(
    () => decodeReadRequest('logs', '{"metric":"up"}'),
    (error) => error instanceof ObservabilityRequestError && error.code === 'invalid_json'
  )
  assert.deepEqual(
    decodeReadRequest('logs', JSON.stringify({ target: 'x', selector: { host: 'x' }, groupBy: ['level'], start: 'a', end: 'b' })),
    { target: 'x', selector: { host: 'x' }, groupBy: ['level'], start: 'a', end: 'b' }
  )
})
