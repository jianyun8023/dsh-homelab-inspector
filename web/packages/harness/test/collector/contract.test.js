/**
 * contract.ts 的回归测试：移植 internal/contract/jsonl_test.go 与 k8s_test.go。
 *
 * 纯解析用例直接构造 JSONL；nginx/kubernetes 观测用例在临时工作区执行仓库里的真实巡检脚本
 * （目标清单由示例 inventory 生成，用 stub ssh/kubectl 提供夹具），验证解析器能处理脚本实际输出。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ContractError, parseJsonl } from '../../lib/collector/contract.js'
import { buildPlan, writePlan } from '../../lib/collector/inventorygen.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '../../../../..')

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-contract-'))
}

/** 临时工作区：复制仓库巡检脚本与示例清单，由生成器写出目标清单；不带入本机私有 conf。 */
function exampleWorkspace() {
  const root = tempDir()
  for (const entry of ['check.sh', 'lib', 'checks']) {
    fs.cpSync(path.join(repoRoot, entry), path.join(root, entry), {
      recursive: true,
      filter: (source) => !source.endsWith('.conf')
    })
  }
  fs.copyFileSync(path.join(repoRoot, 'inventory.example.yaml'), path.join(root, 'inventory.yaml'))
  writePlan(root, buildPlan(root))
  return root
}

function writeExecutable(filename, body) {
  fs.writeFileSync(filename, body)
  fs.chmodSync(filename, 0o755)
}

function expectContractError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ContractError, `expected ContractError, got ${error}`)
    if (code !== undefined) assert.equal(error.code, code)
    return true
  })
}

const line = (value) => `${JSON.stringify(value)}\n`

function event(overrides) {
  return { schemaVersion: 2, ...overrides }
}

test('解析合法 marker-v2 事件序列', () => {
  const raw =
    line(event({ type: 'module_start', module: 'adguard-home' })) +
    line(event({ type: 'target_start', observedAt: '2026-08-30T00:00:00Z', module: 'adguard-home', collectorTarget: 'lab-dns' })) +
    line(event({ type: 'check', module: 'adguard-home', collectorTarget: 'lab-dns', checkId: 'adguard-home.ready', label: 'DNS', message: 'ready', status: 'warn' })) +
    line(event({ type: 'target_end', observedAt: '2026-08-30T00:00:00Z', module: 'adguard-home', collectorTarget: 'lab-dns', status: 'warn', error: null })) +
    line(event({ type: 'module_end', module: 'adguard-home', status: 'warn', exitCode: 1, error: null }))
  const parsed = parseJsonl(raw, 'adguard-home', ['lab-dns'], 1)
  assert.equal(parsed.events.length, 5)
  assert.equal(parsed.moduleEnd.status, 'warn')
  assert.equal(parsed.moduleEnd.exitCode, 1)
  assert.equal(parsed.events[1].observedAt, '2026-08-30T00:00:00Z')
})

test('解析 service/endpoint 观测事件', () => {
  const raw =
    line(event({ type: 'module_start', module: 'docker' })) +
    line(event({ type: 'target_start', observedAt: '2026-08-30T00:00:00Z', module: 'docker', collectorTarget: 'lab-docker' })) +
    line(event({ type: 'service_status', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'web', status: 'ok', evidence: { container: 'web' } })) +
    line(event({ type: 'endpoint_observed', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'web', endpoint: { protocol: 'http', host: '127.0.0.1', port: 8080 } })) +
    line(event({ type: 'target_end', observedAt: '2026-08-30T00:00:00Z', module: 'docker', collectorTarget: 'lab-docker', status: 'ok', error: null })) +
    line(event({ type: 'module_end', module: 'docker', status: 'ok', exitCode: 0, error: null }))
  const parsed = parseJsonl(raw, 'docker', ['lab-docker'], 0)
  assert.equal(parsed.events.length, 6)
  assert.equal(parsed.events[2].resourceId, 'web')
  assert.deepEqual(parsed.events[3].endpoint, { protocol: 'http', host: '127.0.0.1', port: 8080 })
  assert.deepEqual(parsed.events[2].evidence, { container: 'web' })
})

test('解析 docker 容器生命周期观测事件', () => {
  const raw =
    line(event({ type: 'module_start', module: 'docker' })) +
    line(event({ type: 'target_start', observedAt: '2026-08-30T00:00:00Z', module: 'docker', collectorTarget: 'lab-docker' })) +
    line(event({ type: 'service_observed', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-web', resourceType: 'container', evidence: { container: 'web', state: 'running' } })) +
    line(event({ type: 'service_status', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-web', resourceType: 'container', status: 'ok', evidence: { container: 'web', state: 'running' } })) +
    line(event({ type: 'relation_observed', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-web-hosts', relationFrom: 'lab-docker', relationTo: 'docker-lab-docker-web', status: 'ok', evidence: { container: 'web' } })) +
    line(event({ type: 'service_observed', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-db', resourceType: 'container', evidence: { container: 'db', state: 'exited' } })) +
    line(event({ type: 'service_status', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-db', resourceType: 'container', status: 'warn', evidence: { container: 'db', state: 'exited' } })) +
    line(event({ type: 'relation_observed', module: 'docker', collectorTarget: 'lab-docker', resourceId: 'docker-lab-docker-db-hosts', relationFrom: 'lab-docker', relationTo: 'docker-lab-docker-db', status: 'warn', evidence: { container: 'db' } })) +
    line(event({ type: 'check', module: 'docker', collectorTarget: 'lab-docker', checkId: 'docker.lab-docker.ct db', status: 'warn', label: 'ct db', message: 'Exited (1)' })) +
    line(event({ type: 'target_end', observedAt: '2026-08-30T00:00:00Z', module: 'docker', collectorTarget: 'lab-docker', status: 'warn', error: null })) +
    line(event({ type: 'module_end', module: 'docker', status: 'warn', exitCode: 1, error: null }))
  const parsed = parseJsonl(raw, 'docker', ['lab-docker'], 1)
  assert.equal(parsed.events.length, 11)
  assert.equal(parsed.events[4].relationTo, 'docker-lab-docker-web')
  assert.equal(parsed.events[6].status, 'warn')
  assert.equal(parsed.moduleEnd.status, 'warn')
})

test('拒绝可选字段类型错误与 target 顺序错误', async (t) => {
  const cases = [
    [
      'exitCode 是字符串',
      line(event({ type: 'module_start', module: 'adguard-home' })) +
        line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: '0', error: null }))
    ],
    [
      'exitCode 为 null',
      line(event({ type: 'module_start', module: 'adguard-home' })) +
        line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: null, error: null }))
    ],
    [
      'target 与 inventory 不匹配',
      line(event({ type: 'module_start', module: 'adguard-home' })) +
        line(event({ type: 'target_start', observedAt: '2026-08-30T00:00:00Z', module: 'adguard-home', collectorTarget: 'other' })) +
        line(event({ type: 'target_end', observedAt: '2026-08-30T00:00:00Z', module: 'adguard-home', collectorTarget: 'other', status: 'ok', error: null })) +
        line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: 0, error: null }))
    ]
  ]
  for (const [name, raw] of cases) {
    await t.test(name, () => {
      expectContractError(() => parseJsonl(raw, 'adguard-home', ['lab-dns'], 0))
    })
  }
})

test('nginx JSONL 图观测（真实脚本 + stub ssh）', () => {
  const workspace = exampleWorkspace()
  const dir = tempDir()
  writeExecutable(
    path.join(dir, 'ssh'),
    '#!/bin/sh\ncat >/dev/null\nif [ -n "$GW_FIXTURE" ]; then cat "$GW_FIXTURE"; else exit 255; fi\n'
  )
  const run = (name, fixture, expectedExit) => {
    const fixturePath = path.join(dir, `${name}.out`)
    fs.writeFileSync(fixturePath, fixture)
    const result = spawnSync(
      path.join(workspace, 'checks/nginx/check.sh'),
      ['--format=jsonl', 'lab-proxy'],
      {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SSH_OPTS: '', GW_FIXTURE: fixturePath },
        encoding: 'utf8'
      }
    )
    assert.equal(result.status, expectedExit, `${result.stdout}\n${result.stderr}`)
    return parseJsonl(result.stdout, 'nginx', ['lab-proxy'], expectedExit)
  }

  const base = `UPTIME_S=100
LOAD1=0.1
NPROC=2
MEM_TOTAL_KB=1000
MEM_AVAIL_KB=500
ROOT_PCT=20
NGINX_SVC=active
NGINX_VER=1.26
NGINX_TEST=1
LISTEN80=1
LISTEN443=1
SERVER_BLOCKS=1
NGINXUI_SVC=active
NGINXUI_PORT=1
BACKEND=192.0.2.8:8123,up
BACKEND=192.0.2.9:9000,down
UPSTREAM=k3s-ingress,203.0.113.10:80,down
SITE=home.example.com,200
SITE=bad.example.com,502
COLLECT_DONE=1
`
  const observed = run('observed', base, 1)
  const endpointUp = observed.events.some(
    (item) => item.type === 'endpoint_observed' && item.endpoint?.host === '192.0.2.8' && item.endpoint?.port === 8123
  )
  const relationDown = observed.events.some(
    (item) =>
      item.type === 'relation_observed' &&
      item.relationFrom === 'lab-proxy' &&
      item.status === 'warn' &&
      item.resourceId.includes('192.0.2.9-9000')
  )
  assert.ok(endpointUp && relationDown, '缺少 nginx endpoint/relation 观测')

  const config = run('config-error', base.replace('NGINX_TEST=1', 'NGINX_TEST=0'), 2)
  assert.ok(
    !config.events.some((item) => item.type === 'endpoint_observed' || item.type === 'relation_observed'),
    '配置解析失败不得伪造 endpoint/relation 观测'
  )

  const unreachable = run('unreachable', '', 2)
  assert.ok(
    !unreachable.events.some((item) => item.type === 'endpoint_observed' || item.type === 'relation_observed'),
    '不可达 nginx 不得伪造图观测'
  )
})

test('kubernetes 各节点结果相互独立（真实脚本 + stub kubectl）', async (t) => {
  const workspace = exampleWorkspace()
  assert.match(
    fs.readFileSync(path.join(workspace, 'checks/kubernetes/clusters.conf'), 'utf8'),
    /^k3s-node-1\t[^\t]+\tk3s$/m,
    '成员行必须带集群上下文 k3s'
  )
  const bin = tempDir()
  writeExecutable(
    path.join(bin, 'kubectl'),
    `#!/bin/sh
[ "$1" = --context ] && [ "$2" = k3s ] && [ "$4" = get ] && [ "$5" = node ] || exit 90
node="$6"
ready=True; pressure=False; cordoned=false
if [ "\${K8S_TEST_MODE:-}" = mixed ]; then
  case "$node" in
    k3s-node-1) cordoned=true ;;
    k3s-node-2) ready=False ;;
    k3s-node-3) pressure=True ;;
  esac
fi
if [ "\${K8S_TEST_MODE:-}" = unavailable ]; then exit 1; fi
if [ "\${K8S_TEST_MODE:-}" = incomplete ]; then echo '{}'; exit 0; fi
if [ "\${K8S_TEST_MODE:-}" = unknown ]; then pressure=Unknown; fi
printf '{"metadata":{"name":"%s"},"spec":{"unschedulable":%s},"status":{"conditions":[{"type":"Ready","status":"%s"},{"type":"MemoryPressure","status":"%s"},{"type":"DiskPressure","status":"False"},{"type":"PIDPressure","status":"False"}]}}\\n' "$node" "$cordoned" "$ready" "$pressure"
`
  )
  const cases = [
    {
      // 封锁调度不改变健康判定；NotReady 为 FAIL；压力为 WARN；彼此不串扰。
      name: 'independent',
      mode: 'mixed',
      targets: ['k3s-node-1', 'k3s-node-2', 'k3s-node-3'],
      exitCode: 2,
      statuses: ['ok', 'fail', 'warn'],
      targetError: null
    },
    { name: 'single', mode: '', targets: ['k3s-node-3'], exitCode: 0, statuses: ['ok'], targetError: null },
    {
      name: 'unknown-pressure',
      mode: 'unknown',
      targets: ['k3s-node-3'],
      exitCode: 1,
      statuses: ['warn'],
      targetError: null
    },
    {
      name: 'missing-node-or-api',
      mode: 'unavailable',
      targets: ['k3s-node-3'],
      exitCode: 2,
      statuses: ['fail'],
      targetError: 'collector_error'
    },
    {
      name: 'missing-conditions',
      mode: 'incomplete',
      targets: ['k3s-node-3'],
      exitCode: 2,
      statuses: ['fail'],
      targetError: 'invalid_output'
    }
  ]
  for (const item of cases) {
    await t.test(item.name, () => {
      const result = spawnSync(
        path.join(workspace, 'checks/kubernetes/check.sh'),
        ['--format=jsonl', ...item.targets],
        {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, K8S_TEST_MODE: item.mode },
          encoding: 'utf8'
        }
      )
      assert.equal(result.status, item.exitCode, `${result.stdout}\n${result.stderr}`)
      const parsed = parseJsonl(result.stdout, 'kubernetes', item.targets, item.exitCode)
      const ends = parsed.events.filter((entry) => entry.type === 'target_end')
      assert.equal(ends.length, item.targets.length)
      ends.forEach((entry, index) => {
        assert.equal(entry.status, item.statuses[index], `target ${index} 状态不符`)
        if (item.targetError === null) assert.equal(entry.error, null)
        else assert.equal(entry.error, item.targetError)
      })
    })
  }
})

test('target.error 分类不依赖提示文本（真实 check-jsonl.sh）', async (t) => {
  const dir = tempDir()
  const script = path.join(dir, 'check.sh')
  writeExecutable(
    script,
    `#!/bin/bash
. "$CHECK_OUTPUT_LIB"
bump() { return 0; }
nestwatch_target_start target
nestwatch_mark 14 2 "$TEST_LABEL" "$TEST_MESSAGE" stable "$TEST_ERROR"
nestwatch_target_end target
exit 2
`
  )
  const cases = [
    { name: 'ssh english', label: 'transport', message: 'connection refused', errorCode: 'ssh_unreachable' },
    { name: 'ssh rewritten', label: 'SSH 通道', message: '已结束', errorCode: 'ssh_unreachable' },
    { name: 'collector english', label: 'source', message: 'incomplete response', errorCode: 'collector_error' },
    { name: 'invalid output', label: 'payload', message: 'invalid response', errorCode: 'invalid_output' },
    { name: 'ordinary FAIL with old magic text', label: 'ssh', message: '无法连接或采集失败', errorCode: '' },
    { name: 'ordinary API FAIL', label: 'api', message: 'API 异常', errorCode: '' }
  ]
  for (const item of cases) {
    await t.test(item.name, () => {
      const result = spawnSync(path.join(repoRoot, 'lib/check-jsonl.sh'), ['fake', script], {
        env: {
          ...process.env,
          CHECK_OUTPUT_LIB: path.join(repoRoot, 'lib/check-output.sh'),
          TEST_LABEL: item.label,
          TEST_MESSAGE: item.message,
          TEST_ERROR: item.errorCode
        },
        encoding: 'utf8'
      })
      assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
      const parsed = parseJsonl(result.stdout, 'fake', ['target'], 2)
      const end = parsed.events[parsed.events.length - 2]
      if (item.errorCode === '') assert.equal(end.error, null)
      else assert.equal(end.error, item.errorCode)
      assert.equal(parsed.events[2].checkId, 'fake.target.stable')
      assert.equal(parsed.events[2].message, item.message)
    })
  }
})

test('拒绝无效时间与旧协议', async (t) => {
  const valid = [
    line(event({ type: 'module_start', module: 'adguard-home' })),
    line(event({ type: 'target_start', module: 'adguard-home', collectorTarget: 'target', observedAt: '2026-09-07T00:00:00Z' })),
    line(event({ type: 'check', module: 'adguard-home', collectorTarget: 'target', checkId: 'ready', label: 'ready', message: 'ready', status: 'ok' })),
    line(event({ type: 'target_end', module: 'adguard-home', collectorTarget: 'target', observedAt: '2026-09-07T00:00:01Z', status: 'ok', error: null })),
    line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: 0, error: null }))
  ].join('')
  assert.doesNotThrow(() => parseJsonl(valid, 'adguard-home', ['target'], 0))

  const cases = {
    legacy: valid.replaceAll('"schemaVersion":2', '"schemaVersion":1'),
    'mixed version': valid.replace('"schemaVersion":2', '"schemaVersion":1'),
    'missing start': valid.replace(',"observedAt":"2026-09-07T00:00:00Z"', ''),
    'missing end': valid.replace(',"observedAt":"2026-09-07T00:00:01Z"', ''),
    backwards: valid.replace('2026-09-07T00:00:01Z', '2026-09-06T23:59:59Z'),
    'invalid date': valid.replace('2026-09-07T00:00:01Z', '2026-02-30T00:00:01Z'),
    offset: valid.replace('2026-09-07T00:00:01Z', '2026-09-07T08:00:01+08:00'),
    null: valid.replace('"2026-09-07T00:00:01Z"', 'null'),
    number: valid.replace('"2026-09-07T00:00:01Z"', '1788739201'),
    'zero time': valid.replace('2026-09-07T00:00:00Z', '0001-01-01T00:00:00Z'),
    'error without FAIL': valid.replace('"error":null', '"error":"collector_error"')
  }
  for (const [name, raw] of Object.entries(cases)) {
    await t.test(name, () => expectContractError(() => parseJsonl(raw, 'adguard-home', ['target'], 0)))
  }

  const failure = valid
    .replaceAll('"status":"ok"', '"status":"fail"')
    .replace('"exitCode":0', '"exitCode":2')
  for (const errorCode of ['ssh_unreachable', 'collector_error', 'invalid_output', 'typo_error']) {
    await t.test(`target error ${errorCode}`, () => {
      const raw = failure.replace('"error":null', `"error":"${errorCode}"`)
      if (errorCode === 'typo_error') expectContractError(() => parseJsonl(raw, 'adguard-home', ['target'], 2), 'invalid_target_error')
      else assert.doesNotThrow(() => parseJsonl(raw, 'adguard-home', ['target'], 2))
    })
  }
})

test('重复 checkId、目标顺序、缺失 COLLECT_DONE 与协议顺序必须显式报错', async (t) => {
  const start = line(event({ type: 'module_start', module: 'adguard-home' }))
  const targetStart = line(event({ type: 'target_start', module: 'adguard-home', collectorTarget: 'target', observedAt: '2026-09-07T00:00:00Z' }))
  const check = line(event({ type: 'check', module: 'adguard-home', collectorTarget: 'target', checkId: 'ready', label: 'ready', message: 'ready', status: 'ok' }))
  const targetEnd = line(event({ type: 'target_end', module: 'adguard-home', collectorTarget: 'target', observedAt: '2026-09-07T00:00:01Z', status: 'ok', error: null }))
  const moduleEnd = line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: 0, error: null }))

  await t.test('重复 checkId', () => {
    expectContractError(
      () => parseJsonl(start + targetStart + check + check + targetEnd + moduleEnd, 'adguard-home', ['target'], 0),
      'duplicate_check_id'
    )
  })
  await t.test('缺少 module_end（COLLECT_DONE 未输出）', () => {
    expectContractError(
      () => parseJsonl(start + targetStart + check + targetEnd, 'adguard-home', ['target'], 0),
      'missing_module_boundary'
    )
  })
  await t.test('目标顺序与 inventory 不一致', () => {
    expectContractError(
      () => parseJsonl(start + targetStart + check + targetEnd + moduleEnd, 'adguard-home', ['other'], 0),
      'target_mismatch'
    )
  })
  await t.test('module_end 之后仍有事件', () => {
    expectContractError(
      () => parseJsonl(start + targetStart + check + targetEnd + moduleEnd + check, 'adguard-home', ['target'], 0),
      'event_after_module_end'
    )
  })
  await t.test('未知事件类型', () => {
    expectContractError(
      () => parseJsonl(start + line(event({ type: 'mystery', module: 'adguard-home' })), 'adguard-home', ['target'], 0),
      'unknown_event_type'
    )
  })
  await t.test('非法进程退出码', () => {
    expectContractError(() => parseJsonl('', 'adguard-home', [], 3), 'invalid_exit_code')
    expectContractError(() => parseJsonl('', 'adguard-home', [], -1), 'invalid_exit_code')
  })
  await t.test('缺少 module_start（target_start 越界）', () => {
    expectContractError(
      () => parseJsonl(targetStart + targetEnd + moduleEnd, 'adguard-home', ['target'], 0),
      'invalid_target_start'
    )
  })
  await t.test('module 与 inventory 不匹配', () => {
    expectContractError(
      () => parseJsonl(start + targetStart + check + targetEnd + moduleEnd, 'docker', ['target'], 0),
      'invalid_base_fields'
    )
  })
  await t.test('exitCode 与进程不一致', () => {
    const mismatched = line(event({ type: 'module_end', module: 'adguard-home', status: 'ok', exitCode: 1, error: null }))
    expectContractError(
      () => parseJsonl(start + targetStart + check + targetEnd + mismatched, 'adguard-home', ['target'], 0),
      'module_exit_mismatch'
    )
  })
})
