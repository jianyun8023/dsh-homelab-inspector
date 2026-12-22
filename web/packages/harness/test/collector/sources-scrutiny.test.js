import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { ScrutinyClient, ScrutinyError } from '../../lib/collector/sources/scrutiny.js'

const NOW = new Date('2026-08-29T12:00:00Z')

function goIso(date) {
  return date.toISOString().replace('.000Z', 'Z')
}

function hoursFrom(base, hours) {
  return goIso(new Date(base.getTime() + hours * 3_600_000))
}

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

function createRepo(url, targets = ['smart-test']) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-scrutiny-'))
  fs.mkdirSync(path.join(repo, 'checks', 'scrutiny'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'checks', 'scrutiny', 'instances.conf'),
    targets.map((target) => `${target}\t${url}`).join('\n') + '\n'
  )
  return repo
}

function createClient(repo, options = {}) {
  return new ScrutinyClient(
    repo,
    { module: 'storage-check', conf: 'checks/scrutiny/instances.conf', targets: ['smart-test'] },
    { now: () => NOW, ...options }
  )
}

function removeRepo(repo) {
  fs.rmSync(repo, { recursive: true, force: true })
}

const summaryBody = {
  success: true,
  data: {
    summary: {
      'disk-1': {
        device: {
          host_id: 'PVE',
          device_name: 'nvme0',
          model_name: 'Disk A',
          manufacturer: 'Maker',
          device_protocol: 'NVMe',
          capacity: 1000,
          device_status: 0,
          archived: false,
          muted: false,
          serial_number: 'must-not-leak'
        },
        smart: {
          temp: 42,
          power_on_hours: 100,
          percentage_used: 3,
          risk_score: 0.2,
          risk_category: 'low',
          collector_date: '2026-08-25T10:00:00Z'
        }
      },
      'disk-without-history': {
        device: {
          host_id: 'PVE',
          device_name: 'sda',
          model_name: 'Disk B',
          device_protocol: 'ATA',
          capacity: 2000,
          device_status: 0,
          archived: false,
          muted: false
        },
        smart: { temp: 35, collector_date: '2026-08-25T10:00:00Z' }
      },
      archived: { device: { archived: true, muted: false }, smart: {} }
    }
  }
}

const temperatureBody = {
  success: true,
  data: {
    temp_history: {
      'disk-1': [
        { date: '2026-08-25T09:00:00Z', temp: 41 },
        { date: '2026-08-25T10:00:00Z', temp: 42 }
      ]
    }
  }
}

const nvmeDetailsBody = {
  success: true,
  data: {
    smart_results: [
      {
        date: '2026-08-25T10:00:00Z',
        temp: 42,
        Status: 0,
        power_on_hours: 100,
        power_cycle_count: 8,
        logical_block_size: 512,
        attrs: {
          data_units_read: { value: 12 },
          data_units_written: { value: 7 },
          controller_busy_time: { value: 4 },
          percentage_used: { value: 3 }
        }
      },
      {
        date: '2026-08-24T10:00:00Z',
        temp: 40,
        Status: 0,
        logical_block_size: 0,
        attrs: { data_units_read: { value: 10 } }
      }
    ]
  }
}

const ataDetailsBody = {
  success: true,
  data: {
    smart_results: [
      {
        date: '2026-08-25T10:00:00Z',
        temp: 37,
        Status: 0,
        power_on_hours: 60000,
        power_cycle_count: 300,
        logical_block_size: 512,
        attrs: {
          241: { value: 100, raw_value: 299601116160 },
          242: { value: 100, raw_value: 165561670940 },
          5: { value: 100, raw_value: 0 },
          197: { value: 100, raw_value: 0 },
          198: { value: 100, raw_value: 0 },
          199: { value: 200, raw_value: 5 },
          188: { value: 100, raw_value: 3 }
        }
      }
    ]
  }
}

const querySnapshots = [
  { date: hoursFrom(NOW, -72), temp: 40, Status: 0, power_on_hours: 100, attrs: { data_units_read: { value: 10 } } },
  { date: hoursFrom(NOW, -48), temp: null, Status: 0, power_on_hours: 124, attrs: { data_units_read: { value: 20 } } },
  { date: hoursFrom(NOW, -24), temp: 55, Status: 0, power_on_hours: 90, attrs: { data_units_read: { value: 15 } } },
  { date: hoursFrom(NOW, 0), temp: 45, Status: 0, power_on_hours: 148, attrs: { data_units_read: { value: 30 } } }
]

const queryDetailsBody = { success: true, data: { smart_results: querySnapshots } }

const ataQuerySnapshots = [
  { date: hoursFrom(NOW, -48), temp: 37, Status: 0, attrs: { 241: { raw_value: 1000 }, 242: { raw_value: 4000 }, 199: { raw_value: 2 } } },
  { date: hoursFrom(NOW, -24), temp: 38, Status: 0, attrs: { 241: { raw_value: 1500 }, 242: { raw_value: 4500 }, 199: { raw_value: 5 } } },
  { date: hoursFrom(NOW, 0), temp: 36, Status: 0, attrs: { 199: { raw_value: 5 } } }
]

const ataQueryBody = {
  success: true,
  data: { smart_results: ataQuerySnapshots.map((snapshot) => ({ ...snapshot, logical_block_size: 512 })) }
}

test('overview 恢复缺失温度历史、排序并隐藏设备私有字段', async () => {
  const requests = []
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    requests.push(url.pathname + url.search)
    if (url.pathname === '/api/summary') return respondJson(response, summaryBody)
    if (url.pathname === '/api/summary/temp') return respondJson(response, temperatureBody)
    respondJson(response, 'not found', 404)
  })
  const repo = createRepo(server.url)
  try {
    const overview = await createClient(repo).overview('week')
    assert.equal(overview.generatedAt, '2026-08-29T12:00:00Z')
    assert.equal(overview.duration, 'week')
    assert.deepEqual(overview.disks.map((disk) => disk.id), ['disk-1', 'disk-without-history'])
    const [first, second] = overview.disks
    assert.equal(first.source, 'smart-test')
    assert.equal(first.hostId, 'PVE')
    assert.equal(first.deviceName, 'nvme0')
    assert.equal(first.modelName, 'Disk A')
    assert.equal(first.manufacturer, 'Maker')
    assert.equal(first.protocol, 'NVMe')
    assert.equal(first.capacity, 1000)
    assert.equal(first.deviceStatus, 0)
    assert.equal(first.temp, 42)
    assert.equal(first.powerOnHours, 100)
    assert.equal(first.percentageUsed, 3)
    assert.equal(first.riskScore, 0.2)
    assert.equal(first.riskCategory, 'low')
    assert.equal(first.collectedAt, '2026-08-25T10:00:00Z')
    assert.deepEqual(first.temperatureHistory, [
      { date: '2026-08-25T09:00:00Z', temp: 41 },
      { date: '2026-08-25T10:00:00Z', temp: 42 }
    ])
    assert.equal('label' in first, false)
    assert.deepEqual(second.temperatureHistory, [])
    const encoded = JSON.stringify(overview)
    assert.equal(encoded.includes('must-not-leak'), false)
    assert.equal(encoded.includes('serial_number'), false)
    assert.equal(encoded.includes('"temperatureHistory":null'), false)
    assert.deepEqual(requests, ['/api/summary', '/api/summary/temp?duration=week'])
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('device 归一化 NVMe 与 ATA 快照并跳过无日期记录', async () => {
  const server = await startServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.pathname === '/api/device/disk-1/details') return respondJson(response, nvmeDetailsBody)
    if (url.pathname === '/api/device/disk-2/details') return respondJson(response, ataDetailsBody)
    if (url.pathname === '/api/device/disk-3/details') {
      return respondJson(response, {
        success: true,
        data: { smart_results: [{ temp: 30, Status: 0, attrs: {} }, { date: null, temp: 31, attrs: {} }] }
      })
    }
    respondJson(response, 'not found', 404)
  })
  const repo = createRepo(server.url)
  try {
    const client = createClient(repo)
    const nvme = await client.device('smart-test', 'disk-1')
    assert.equal(nvme.source, 'smart-test')
    assert.equal(nvme.id, 'disk-1')
    assert.equal(nvme.snapshots.length, 2)
    assert.deepEqual(nvme.snapshots.map((snapshot) => snapshot.date), ['2026-08-24T10:00:00Z', '2026-08-25T10:00:00Z'])
    assert.equal(nvme.snapshots[0].dataUnitsRead, 10)
    assert.equal(nvme.snapshots[0].dataUnitsWritten, null)
    assert.equal(nvme.snapshots[1].controllerBusyTime, 4)
    assert.equal(nvme.snapshots[1].percentageUsed, 3)
    assert.equal(nvme.logicalBlockSize, 512)

    const ata = await client.device('smart-test', 'disk-2')
    assert.equal(ata.snapshots.length, 1)
    const snapshot = ata.snapshots[0]
    assert.equal(snapshot.sectorsWritten, 299601116160)
    assert.equal(snapshot.sectorsRead, 165561670940)
    assert.equal(snapshot.reallocatedSectors, 0)
    assert.equal(snapshot.crcErrors, 5)
    assert.equal(snapshot.commandTimeouts, 3)
    assert.equal(snapshot.dataUnitsWritten, null)
    assert.equal(ata.logicalBlockSize, 512)

    const withoutDates = await client.device('smart-test', 'disk-3')
    assert.deepEqual(withoutDates.snapshots, [])
    assert.equal('logicalBlockSize' in withoutDates, false)
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('构造时校验绑定缺失、非法行、非法 URL、未知 target 与数量不匹配', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-scrutiny-binding-'))
  const filename = path.join(repo, 'instances.conf')
  const binding = { module: 'storage-check', conf: 'instances.conf', targets: ['smart-test'] }
  try {
    assert.throws(
      () => new ScrutinyClient(repo, { module: 'storage-check', conf: '', targets: ['smart-test'] }),
      (error) => error instanceof ScrutinyError && error.code === 'invalid_binding'
    )
    assert.throws(
      () => new ScrutinyClient(repo, { module: 'storage-check', conf: 'instances.conf', targets: [] }),
      (error) => error instanceof ScrutinyError && error.code === 'invalid_binding'
    )
    assert.throws(
      () => new ScrutinyClient(repo, binding),
      (error) => error instanceof ScrutinyError && error.code === 'invalid_binding'
    )
    for (const content of [
      'smart-test\n',
      'smart-test\tftp://smart.example\n',
      'other\thttps://smart.example\n',
      'smart-test\thttps://user:pass@smart.example\n',
      ''
    ]) {
      fs.writeFileSync(filename, content)
      assert.throws(
        () => new ScrutinyClient(repo, binding),
        (error) => error instanceof ScrutinyError && error.code === 'invalid_binding',
        `content=${JSON.stringify(content)}`
      )
    }
  } finally {
    removeRepo(repo)
  }
})

test('上游失败、success=false 与超时都明确报错', async () => {
  const failing = await startServer((request, response) => {
    respondJson(response, 'boom', 500)
  })
  const failedSuccess = await startServer((request, response) => {
    respondJson(response, { success: false, data: {} })
  })
  const hanging = await startServer(() => {})
  const repos = [createRepo(failing.url), createRepo(failedSuccess.url), createRepo(hanging.url)]
  try {
    await assert.rejects(
      createClient(repos[0]).overview('week'),
      (error) => error instanceof ScrutinyError && error.code === 'source_unavailable' && error.message.includes('HTTP 500')
    )
    await assert.rejects(
      createClient(repos[1]).overview('week'),
      (error) => error instanceof ScrutinyError && error.code === 'source_unavailable' && error.message.includes('success=false')
    )
    await assert.rejects(
      createClient(repos[2], { timeoutMs: 50 }).overview('week'),
      (error) => error instanceof ScrutinyError && error.code === 'source_unavailable' && error.message.includes('超时')
    )
  } finally {
    await Promise.all([failing.close(), failedSuccess.close(), hanging.close()])
    repos.forEach(removeRepo)
  }
})

test('read summary 统计缺失值、回退次数与证据点', async () => {
  const server = await startServer((request, response) => {
    respondJson(response, queryDetailsBody)
  })
  const repo = createRepo(server.url)
  try {
    const client = createClient(repo)
    const result = await client.read({
      source: 'smart-test',
      id: 'disk-1',
      mode: 'summary',
      start: hoursFrom(NOW, -90 * 24),
      end: goIso(NOW),
      fields: ['temp', 'powerOnHours'],
      bucket: '1d'
    })
    assert.equal(result.mode, 'summary')
    assert.equal(result.bucket, '1d')
    assert.equal(result.matchedCount, 4)
    assert.equal(result.returnedCount, 2)
    assert.equal(result.dataStart, hoursFrom(NOW, -72))
    assert.equal(result.dataEnd, goIso(NOW))
    assert.deepEqual(result.fields, ['temp', 'powerOnHours'])
    assert.deepEqual(result.ranges, {})
    assert.equal(result.truncated, false)
    assert.equal(result.generatedAt, goIso(NOW))
    const [temperature, powerOnHours] = result.summaries
    assert.equal(temperature.field, 'temp')
    assert.equal(temperature.validCount, 3)
    assert.equal(temperature.missingCount, 1)
    assert.equal(temperature.min, 40)
    assert.equal(temperature.max, 55)
    assert.equal(temperature.first, 40)
    assert.equal(temperature.last, 45)
    assert.equal(temperature.delta, 5)
    assert.equal(temperature.evidence.length, 3)
    assert.deepEqual(temperature.evidence.map((point) => point.value), [40, 55, 45])
    assert.equal(powerOnHours.validCount, 4)
    assert.equal(powerOnHours.regressions, 1)
    assert.equal('samples' in result, false)
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('read raw 先按数值范围过滤，再按 limit 截断', async () => {
  const server = await startServer((request, response) => {
    respondJson(response, queryDetailsBody)
  })
  const repo = createRepo(server.url)
  try {
    const result = await createClient(repo).read({
      source: 'smart-test',
      id: 'disk-1',
      mode: 'raw',
      start: hoursFrom(NOW, -7 * 24),
      end: goIso(NOW),
      fields: ['temp', 'dataUnitsRead'],
      ranges: { temp: { min: 45, max: 55 } },
      limit: 1,
      order: 'desc'
    })
    assert.equal(result.mode, 'raw')
    assert.equal(result.matchedCount, 2)
    assert.equal(result.returnedCount, 1)
    assert.equal(result.truncated, true)
    assert.equal(result.dataStart, hoursFrom(NOW, -24))
    assert.equal(result.dataEnd, goIso(NOW))
    assert.equal(result.samples.length, 1)
    assert.equal(result.samples[0].date, goIso(NOW))
    assert.deepEqual(result.samples[0].values, { temp: 45, dataUnitsRead: 30 })
    assert.equal('summaries' in result, false)
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('read 拒绝超窗、非白名单字段、重复字段、非法 mode 与超限 limit', async () => {
  const server = await startServer((request, response) => {
    respondJson(response, queryDetailsBody)
  })
  const repo = createRepo(server.url)
  const client = createClient(repo)
  const base = { source: 'smart-test', id: 'disk-1', start: hoursFrom(NOW, -1), end: goIso(NOW) }
  try {
    for (const request of [
      { ...base, start: hoursFrom(NOW, -366 * 24) },
      { ...base, fields: ['serialNumber'] },
      { ...base, fields: ['temp', 'temp'] },
      { ...base, mode: 'bogus' },
      { ...base, limit: 501 },
      { ...base, bucket: '2h' },
      { ...base, order: 'random' },
      { ...base, ranges: { temp: { min: 50, max: 40 } } },
      { ...base, start: 'not-a-time' },
      { ...base, fields: 'temp' },
      { ...base, ranges: [] },
      { ...base, ranges: { temp: { min: '5' } } },
      { source: 1, id: 'disk-1', start: hoursFrom(NOW, -1), end: goIso(NOW) }
    ]) {
      await assert.rejects(
        client.read(request),
        (error) => error instanceof ScrutinyError && error.code === 'invalid_query',
        `request=${JSON.stringify(request)}`
      )
    }
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('read 摘要覆盖 ATA 字段、logicalBlockSize 与数值范围', async () => {
  const server = await startServer((request, response) => {
    respondJson(response, ataQueryBody)
  })
  const repo = createRepo(server.url)
  try {
    const client = createClient(repo)
    const summary = await client.read({
      source: 'smart-test',
      id: 'disk-ata',
      start: hoursFrom(NOW, -72),
      end: goIso(NOW),
      fields: ['sectorsWritten', 'crcErrors']
    })
    assert.equal(summary.logicalBlockSize, 512)
    assert.deepEqual(summary.fields, ['sectorsWritten', 'crcErrors'])
    const [sectors, crc] = summary.summaries
    assert.equal(sectors.validCount, 2)
    assert.equal(sectors.missingCount, 1)
    assert.equal(sectors.delta, 500)
    assert.equal(crc.validCount, 3)
    assert.equal(crc.delta, 3)

    const raw = await client.read({
      source: 'smart-test',
      id: 'disk-ata',
      mode: 'raw',
      start: hoursFrom(NOW, -72),
      end: goIso(NOW),
      fields: ['crcErrors'],
      ranges: { crcErrors: { min: 5 } }
    })
    assert.equal(raw.matchedCount, 2)
    assert.equal(raw.returnedCount, 2)
    assert.equal(raw.logicalBlockSize, 512)
    assert.deepEqual(raw.samples.map((sample) => sample.values.crcErrors), [5, 5])
  } finally {
    await server.close()
    removeRepo(repo)
  }
})

test('未知 source 或非法 id 不访问上游，read 抛 device_not_found', async () => {
  let requests = 0
  const server = await startServer((request, response) => {
    requests += 1
    respondJson(response, queryDetailsBody)
  })
  const repo = createRepo(server.url)
  try {
    const client = createClient(repo)
    assert.equal(await client.device('other-source', 'disk-1'), null)
    assert.equal(await client.device('smart-test', 'a/b'), null)
    assert.equal(await client.device('smart-test', ''), null)
    assert.equal(requests, 0)
    await assert.rejects(
      client.read({ source: 'other-source', id: 'disk-1', start: hoursFrom(NOW, -1), end: goIso(NOW) }),
      (error) => error instanceof ScrutinyError && error.code === 'device_not_found'
    )
    assert.equal(requests, 0)
  } finally {
    await server.close()
    removeRepo(repo)
  }
})
