import { COMPONENTS } from '../registry/components.js'

const observedAt = '2026-08-24T12:30:00.000Z'

const sites = [
  { id: 'main', name: '主站', cidrs: ['192.0.2.0/24'] },
  { id: 'edge', name: '异地站', cidrs: ['198.51.100.0/24', '203.0.113.0/24'] }
]

const nodes = [
  ['demo-router-main', '主站 OpenWrt', 'main', '192.0.2.1', 150, 100, 'openwrt', 'ok'],
  ['demo-dns-main', '主站 AdGuard Home', 'main', '192.0.2.6', 30, 20, 'adguard-home', 'ok'],
  ['demo-pve-main', '主站 PVE', 'main', '192.0.2.2', 150, 245, 'proxmox-ve', 'warn'],
  ['demo-dsm-main', '主站 DSM', 'main', '192.0.2.236', 40, 410, 'dsm', 'ok'],
  ['demo-fnos-main', 'fnOS NAS', 'main', '192.0.2.18', 250, 410, 'fnos', 'ok'],
  ['demo-router-edge', '异地 OpenWrt', 'edge', '198.51.100.1', 630, 100, 'openwrt', 'ok'],
  ['demo-pve-edge', '异地 PVE', 'edge', '198.51.100.8', 630, 245, 'proxmox-ve', 'ok'],
  ['demo-k3s', 'K3s 集群', 'edge', '203.0.113.0/24', 540, 410, 'kubernetes', 'ok'],
  ['demo-hass', '异地 Home Assistant', 'edge', '198.51.100.3', 750, 410, 'home-assistant', 'warn']
].map(([id, name, site, address, x, y, module, status]) => {
  // modules 是由组件推导的巡检绑定；components 还包括只作为保护来源的组件（集群上的 Argo CD 与 Reflector）。
  const modules = id === 'demo-pve-main' ? ['proxmox-ve', 'nut'] : [module]
  const components = id === 'demo-k3s' ? [...modules, 'argocd', 'reflector'] : modules
  // 与引擎一致：overview 节点带上 inventory 节点的全部字段。
  return { id, name, site, address, components, x, y, modules, status, stale: id === 'demo-hass', updatedAt: observedAt }
})

const inventoryNodes = nodes.map(({ id, name, site, address, components, x, y }) => ({ id, name, site, address, components, x, y }))
const demoServices = [{ id: 'smart-demo', name: 'Scrutiny', runsOn: 'demo-k3s', components: ['scrutiny'] }]

// 与引擎返回的 inventory 一致：checks 是按注册表顺序由 components 推导的只读绑定。
const demoChecks = COMPONENTS.flatMap(({ id }) => {
  const targets = [...inventoryNodes, ...demoServices].filter((resource) => resource.components.includes(id)).map((resource) => resource.id)
  return targets.length ? [{ module: id, conf: `checks/${id}/hosts.conf`, targets }] : []
})
const edges = [
  { from: 'demo-dns-main', to: 'demo-router-main', kind: 'dns', label: 'AGH 上游 mosdns:5335' },
  { from: 'demo-router-main', to: 'demo-pve-main', kind: 'lan', label: '10GbE' },
  { from: 'demo-pve-main', to: 'demo-dsm-main', kind: 'virtual' },
  { from: 'demo-pve-main', to: 'demo-fnos-main', kind: 'virtual' },
  { from: 'demo-router-main', to: 'demo-router-edge', kind: 'wireguard' },
  { from: 'demo-router-edge', to: 'demo-pve-edge', kind: 'lan', label: '2.5GbE' },
  { from: 'demo-pve-edge', to: 'demo-k3s', kind: 'virtual' },
  { from: 'demo-pve-edge', to: 'demo-hass', kind: 'virtual' }
]

const dnsDemoChecks = [
  { checkId: 'adguard-home.ssh', status: 'ok', label: 'ssh', message: '连接正常' },
  { checkId: 'adguard-home.memory', status: 'ok', label: 'memory', message: '可用 83% (859MB / 1024MB)' },
  { checkId: 'adguard-home.disk', status: 'ok', label: 'disk /', message: '23% 已用' },
  { checkId: 'adguard-home.adguard', status: 'ok', label: 'adguard', message: '运行中, v0.107.79 (监听 6 个端口)' },
  { checkId: 'adguard-home.listen53', status: 'ok', label: '监听 53', message: 'DNS tcp/udp 正常, DoT 853 开' },
  { checkId: 'adguard-home.web', status: 'ok', label: 'web 管理', message: 'http :80 返回 302' },
  { checkId: 'adguard-home.upstream', status: 'ok', label: '上游 DNS', message: 'udp://192.0.2.1:5335' },
  { checkId: 'adguard-home.bootstrap', status: 'ok', label: 'bootstrap', message: '223.5.5.5 114.114.114.114 2400:3200::1' },
  { checkId: 'adguard-home.rewrites', status: 'ok', label: '重定向', message: '1 条规则' },
  { checkId: 'adguard-home.rewrite-nas', status: 'ok', label: '重定向规则', message: 'nas.example.com = 192.0.2.236' },
  { checkId: 'adguard-home.query', status: 'ok', label: 'dns 查询', message: '192.0.2.12 解析正常 (udp 53)' }
]
const openwrtDemoChecks = [
  { checkId: 'openwrt.mosdns', status: 'ok', label: 'mosdns', message: '运行中 (udp 监听 3 个)' },
  { checkId: 'openwrt.mosdns-listen', status: 'ok', label: 'mosdns 监听', message: ':::45451, :::47708, :::5335' },
  { checkId: 'openwrt.mosdns-upstream', status: 'ok', label: 'mosdns 上游', message: '119.29.29.29, https://doh.pub/dns-query, tls://8.8.8.8' },
  { checkId: 'openwrt.dhcp-dns', status: 'ok', label: 'DHCP 下发', message: 'option 6: 192.0.2.1,192.0.2.12' }
]

const latest = (node) => [{
  runId: 7001,
  module: node.modules[0],
  target: node.id,
  status: node.status,
  error: null,
  observedAt,
  checks: node.modules[0] === 'adguard-home' ? dnsDemoChecks : node.modules[0] === 'home-assistant' ? [
    { checkId: `home-assistant.${node.id}.ha core`, status: 'ok', label: 'ha core', message: '2026.8.1 (boot 开启)' },
    { checkId: `home-assistant.${node.id}.ha core update`, status: 'warn', label: 'ha core', message: '有可用更新' }
  ] : [
    { checkId: `${node.modules[0]}.reachability`, status: 'ok', label: '连接检查', message: '只读采集完成' },
    { checkId: `${node.modules[0]}.capacity`, status: node.status, label: '容量检查', message: node.status === 'warn' ? '达到告警阈值' : '处于采集阈值内' },
    ...(node.modules[0] === 'openwrt' ? openwrtDemoChecks : [])
  ],
  rawOutput: `DEMO_FIXTURE_SENTINEL_NESTWATCH\nTARGET=${node.id}\nCOLLECT_DONE=1`
}]

const upsResult = {
  runId: 7001, module: 'nut', target: 'demo-pve-main', status: 'warn', observedAt, error: null,
  checks: [
    { checkId: 'nut.load', status: 'ok', label: '负载', message: '28%' },
    { checkId: 'nut.charge', status: 'warn', label: '电池电量', message: '剩余 32%' }
  ]
}
const serviceResult = {
  runId: 7001, module: 'scrutiny', target: 'smart-demo', status: 'warn', observedAt, error: null,
  checks: [{ checkId: 'scrutiny.temperature', status: 'warn', label: '硬盘温度', message: '1 块硬盘超过温度阈值' }]
}

const storageObservedAt = '2026-08-24T12:20:00.000Z'
const temperatureHistory = (base) => Array.from({ length: 28 }, (_, index) => ({
  date: new Date(Date.parse('2026-08-18T00:00:00.000Z') + index * 6 * 60 * 60 * 1000).toISOString(),
  temp: base + Math.round(Math.sin(index / 3) * 3) + (index % 9 === 0 ? 2 : 0)
}))
const storageDisks = [
  { id: 'demo-disk-1', source: 'smart-demo', hostId: 'Proxmox VE', deviceName: 'nvme0', label: 'PVE System', modelName: 'Samsung SSD 970 EVO Plus 1TB', manufacturer: 'Samsung', protocol: 'NVMe', capacity: 1000204886016, deviceStatus: 0, temp: 47, powerOnHours: 28945, percentageUsed: 13, riskScore: 0.2, riskCategory: 'low', collectedAt: storageObservedAt, temperatureHistory: temperatureHistory(45) },
  { id: 'demo-disk:2', source: 'smart-demo', hostId: 'DSM', deviceName: 'sda', label: 'NAS Bay 1', modelName: 'WDC WD120EFBX', manufacturer: 'Western Digital', protocol: 'ATA', capacity: 12000138625024, deviceStatus: 0, temp: 34, powerOnHours: 16802, percentageUsed: null, riskScore: 0.1, riskCategory: 'low', collectedAt: storageObservedAt, temperatureHistory: temperatureHistory(34) },
  { id: 'demo-disk-3', source: 'smart-demo', hostId: 'fnOS', deviceName: 'nvme0', modelName: 'NVMe 4TB', protocol: 'NVMe', capacity: 4000787030016, deviceStatus: 0, temp: 43, powerOnHours: 9021, percentageUsed: 4, riskScore: null, riskCategory: null, collectedAt: '2026-08-20T08:00:00.000Z', temperatureHistory: temperatureHistory(42) }
]
const storageDetails = Object.fromEntries(storageDisks.map((disk, diskIndex) => {
  const isAta = disk.protocol === 'ATA'
  return [`${disk.source}:${disk.id}`, {
    source: disk.source,
    id: disk.id,
    logicalBlockSize: isAta ? 512 : 0,
    snapshots: Array.from({ length: 8 }, (_, index) => ({
      date: new Date(Date.parse('2026-06-01T00:00:00.000Z') + index * 12 * 24 * 60 * 60 * 1000).toISOString(),
      temp: disk.temp - 2 + index % 3,
      deviceStatus: 0,
      powerOnHours: disk.powerOnHours - (7 - index) * 288,
      powerCycleCount: 800 + diskIndex * 50 + index,
      dataUnitsRead: isAta ? null : 100000000 + diskIndex * 30000000 + index * 2800000,
      dataUnitsWritten: isAta ? null : 60000000 + diskIndex * 15000000 + index * 1700000,
      controllerBusyTime: isAta ? null : 22000 + index * 240,
      percentageUsed: disk.percentageUsed == null ? null : Math.max(0, disk.percentageUsed - (index < 7 ? 1 : 0)),
      mediaErrors: isAta ? null : 0,
      unsafeShutdowns: isAta ? null : 3 + diskIndex,
      sectorsRead: isAta ? 165000000000 + index * 4000000 : null,
      sectorsWritten: isAta ? 299000000000 + index * 25000000 : null,
      reallocatedSectors: isAta ? 0 : null,
      pendingSectors: isAta ? 0 : null,
      offlineUncorrectable: isAta ? 0 : null,
      crcErrors: isAta ? 2 : null,
      commandTimeouts: isAta ? 1 : null
    }))
  }]
}))

const protectionDefinitions = [
  {
    jobId: 'pve-main-pbs', provider: 'proxmox-pbs', category: 'backup', name: '主站 PVE → PBS', source: 'demo-pve-main', target: 'pbs', timezone: 'Asia/Shanghai', schedule: '每日 02:00', rpoSeconds: 86400,
    retention: { daily: 1, weekly: 1, monthly: 4 },
    included: ['CT 100 PostgreSQL', 'CT 103 Tailscale', 'CT 105 DNS', 'CT 108 MySQL', 'CT 109 Dockge', 'CT 112 Nginx UI', 'VM 101 DSM system disk', 'VM 9001 Debian template', 'VM 9100 fnOS system disk'].map((name, index) => ({ id: ['100', '103', '105', '108', '109', '112', '101', '9001', '9100'][index], kind: index < 6 ? 'ct' : 'vm', name })),
    excluded: [
      { id: 'dsm-101-passthrough', kind: 'passthrough-disk', name: 'VM 101 DSM 3 块 PCI 直通盘', reason: 'PVE/PBS 快照不包含 PCI 直通盘' },
      { id: 'fnos-9100-passthrough', kind: 'passthrough-disk', name: 'VM 9100 fnOS 4T 数据盘', reason: '只覆盖虚拟系统盘，直通数据盘无独立备份证据' },
      { id: 'database-logical-main', kind: 'database-logical', name: 'PostgreSQL / MySQL 逻辑备份', reason: 'PVE 快照不等于数据库逻辑备份' }
    ]
  },
  {
    jobId: 'pve-edge-pbs', provider: 'proxmox-pbs', category: 'backup', name: '异地 PVE → PBS', source: 'demo-pve-edge', target: 'pbs', timezone: 'Asia/Shanghai', schedule: '每日 02:30 / 22:30', rpoSeconds: 43200,
    retention: { keepLast: 3, daily: 1, weekly: 1, monthly: 1, yearly: 2 },
    included: [{ id: '501', kind: 'vm', name: 'VM 501' }, { id: '502', kind: 'vm', name: 'VM 502' }], excluded: []
  },
  {
    jobId: 'nas-system-image', provider: 'fnos-image', category: 'backup', name: 'fnOS 系统盘镜像', source: 'demo-fnos-main', target: '本地镜像', timezone: 'Asia/Shanghai', schedule: '手动 / 无计划',
    included: [{ id: 'fnos-p1', kind: 'partition', name: 'p1 EFI' }, { id: 'fnos-p2', kind: 'partition', name: 'p2 TRIMRECOVER' }, { id: 'fnos-p3', kind: 'partition', name: 'p3 SYSTEM' }],
    excluded: [{ id: 'fnos-nvme-data', kind: 'passthrough-disk', name: '4T NVMe 数据盘', reason: '2026-08-22 系统盘镜像未包含直通数据盘' }]
  },
  {
    jobId: 'argocd-gitops', provider: 'argocd', category: 'sync', name: 'Argo CD GitOps', source: 'demo-k3s', target: 'demo-k3s', timezone: 'Asia/Shanghai', schedule: '1800s + Webhook', rpoSeconds: 3600,
    included: [], excluded: [{ id: 'k3s-pvc-data', kind: 'pvc', name: 'K3s PVC 数据', reason: '配置同步不是业务数据备份' }]
  },
  {
    jobId: 'reflector-sync', provider: 'reflector', category: 'sync', name: 'Reflector Secret / ConfigMap', source: 'demo-k3s', target: '跨命名空间', timezone: 'Asia/Shanghai', schedule: '事件驱动', rpoSeconds: 3600,
    included: [], excluded: []
  },
  {
    jobId: 'nas-scrutiny', provider: 'scrutiny', category: 'telemetry', name: 'fnOS Scrutiny 上传', source: 'demo-fnos-main', target: 'smart-demo', timezone: 'Asia/Shanghai', schedule: '每 15 分钟', rpoSeconds: 1800,
    included: [], excluded: []
  }
]

const protectionEvidence = (kind, ref, observedAt, runId, summary) => ({ kind, ref, observedAt, runId: runId || null, ...(summary ? { summary } : {}) })
const protectionError = (value) => value
const protectionItem = (objectId, objectType, name, status, observedAt, evidence, error = null) => ({
  objectId, objectType, name, status, startedAt: observedAt, finishedAt: observedAt, durationSeconds: 0, error, runId: evidence?.runId || null, observedAt, evidence: evidence ? [evidence] : []
})
const protectionObservationItem = (...args) => ({ ...protectionItem(...args), startedAt: null, finishedAt: null, durationSeconds: null })
const protectionExecution = (jobId, executionId, values) => ({
  executionId, jobId, scheduledAt: values.scheduledAt || null, startedAt: values.startedAt || null, finishedAt: values.finishedAt || null, nextAt: values.nextAt || null,
  status: values.status, condition: values.condition, durationSeconds: values.durationSeconds ?? null, items: values.items || [], error: values.error || null, runId: values.runId || null,
  observedAt: values.observedAt, evidence: values.evidence || [], rawEvidence: values.rawEvidence || undefined
})
const coverageFor = (definition, latest) => {
  const items = new Map((latest?.items || []).map((item) => [item.objectId, item]))
  const gaps = definition.excluded.map((object) => ({ jobId: definition.jobId, objectId: object.id, objectType: object.kind, name: object.name, status: 'warn', reason: object.reason || '登记排除项' }))
  let coveredCount = 0
  for (const object of definition.included) {
    const item = items.get(object.id)
    if (item?.status === 'ok') coveredCount++
    else gaps.push({ jobId: definition.jobId, objectId: object.id, objectType: object.kind, name: object.name, status: item?.status || 'unknown', reason: item?.error || '对象结果未知' })
  }
  return { included: definition.included, excluded: definition.excluded, includedCount: definition.included.length, coveredCount, missingCount: definition.included.length - coveredCount, excludedCount: definition.excluded.length, status: definition.excluded.length || gaps.length ? 'partial' : latest ? 'complete' : 'unknown', gaps }
}

const protectionExecutions = {}
const mainLatest = '2026-08-27T18:11:51.000Z'
const mainEvidenceAt = '2026-08-27T18:12:05.000Z'
const mainItems = protectionDefinitions[0].included.map((object) => protectionItem(object.id, object.kind, object.name, 'ok', mainLatest, protectionEvidence('pve-task', `UPID:main:${object.id}`, mainEvidenceAt, `UPID:main:${object.id}`, 'PBS task exitstatus=OK')))
protectionExecutions['pve-main-pbs'] = [
  protectionExecution('pve-main-pbs', 'pve-main-pbs-2026-08-27', { scheduledAt: '2026-08-27T18:00:00.000Z', startedAt: '2026-08-27T18:00:04.000Z', finishedAt: mainLatest, nextAt: '2026-08-28T18:00:00.000Z', status: 'ok', condition: 'on_time', durationSeconds: 707, items: mainItems, runId: 'UPID:main:9100', observedAt: mainEvidenceAt, evidence: [protectionEvidence('pve-cluster-backup-config', 'ssh://lab-pve/pvesh/cluster/backup', mainEvidenceAt, null, 'PVE schedule and PBS target'), protectionEvidence('pve-task-list', 'ssh://lab-pve/pvesh/cluster/tasks', mainEvidenceAt, null, '9/9 objects returned')], rawEvidence: '{"taskCount":9,"allExitStatus":"OK"}' }),
  protectionExecution('pve-main-pbs', 'pve-main-pbs-2026-08-26', { scheduledAt: '2026-08-26T18:00:00.000Z', startedAt: '2026-08-26T18:00:03.000Z', finishedAt: '2026-08-26T18:08:12.000Z', nextAt: '2026-08-27T18:00:00.000Z', status: 'fail', condition: 'partial', durationSeconds: 489, items: mainItems.map((item, index) => index === 0 || index === 3 ? { ...item, status: 'fail', error: 'PBS HTTP/2 connection reset', startedAt: '2026-08-26T18:00:03.000Z', finishedAt: '2026-08-26T18:08:12.000Z', observedAt: '2026-08-26T18:08:20.000Z', evidence: item.evidence.map((evidence) => ({ ...evidence, observedAt: '2026-08-26T18:08:20.000Z' })) } : { ...item, startedAt: '2026-08-26T18:00:03.000Z', finishedAt: '2026-08-26T18:08:12.000Z', observedAt: '2026-08-26T18:08:20.000Z' }), error: '2/9 objects failed: PBS HTTP/2 connection reset', runId: 'UPID:main:failed', observedAt: '2026-08-26T18:08:20.000Z', evidence: [protectionEvidence('pve-task-list', 'ssh://lab-pve/pvesh/cluster/tasks', '2026-08-26T18:08:20.000Z', null, '部分对象失败')] })
]
const edgeLatest = '2026-08-28T02:35:00.000Z'
protectionExecutions['pve-edge-pbs'] = [protectionExecution('pve-edge-pbs', 'pve-edge-pbs-2026-08-28-0230', { scheduledAt: '2026-08-28T02:30:00.000Z', startedAt: '2026-08-28T02:30:02.000Z', finishedAt: edgeLatest, nextAt: '2026-08-28T14:30:00.000Z', status: 'ok', condition: 'on_time', durationSeconds: 300, items: [{ id: '501', name: 'VM 501' }, { id: '502', name: 'VM 502' }].map((object) => protectionItem(object.id, 'vm', object.name, 'ok', edgeLatest, protectionEvidence('pve-task', `UPID:edge:${object.id}`, edgeLatest, `UPID:edge:${object.id}`, 'PBS task exitstatus=OK'))), runId: 'UPID:edge:502', observedAt: edgeLatest, evidence: [protectionEvidence('pve-task-list', 'ssh://edge-pve/pvesh/cluster/tasks', edgeLatest, null, '最近 12 次任务均成功')] })]
const fnosManualAt = '2026-08-21T23:09:00.000Z'
protectionExecutions['nas-system-image'] = [protectionExecution('nas-system-image', 'nas-system-image-2026-08-22', { scheduledAt: null, startedAt: fnosManualAt, finishedAt: fnosManualAt, nextAt: null, status: 'unknown', condition: 'unknown', durationSeconds: null, items: protectionDefinitions[2].included.map((object) => protectionItem(object.id, object.kind, object.name, 'ok', fnosManualAt, protectionEvidence('manual-record', 'backup-record/fnos-2026-08-22', fnosManualAt, 'backup-record/fnos-2026-08-22', '本地与百度网盘'))), error: '来源未接入 Collector，无法把文档记录升级为当前 OK', runId: 'backup-record/fnos-2026-08-22', observedAt: fnosManualAt, evidence: [protectionEvidence('manual-record', 'backup-record/fnos-2026-08-22', fnosManualAt, 'backup-record/fnos-2026-08-22', '最后一次手动系统盘镜像')] })]
const argoAt = '2026-08-28T03:30:00.000Z'
protectionExecutions['argocd-gitops'] = [protectionExecution('argocd-gitops', 'argocd-gitops-2026-08-28', { scheduledAt: '2026-08-28T03:00:00.000Z', startedAt: null, finishedAt: null, nextAt: '2026-08-28T04:00:00.000Z', status: 'ok', condition: 'observed', durationSeconds: null, items: ['argocd', 'apps', 'infra', 'observability'].map((name) => protectionObservationItem(`argocd/${name}`, 'application', name, 'ok', argoAt, protectionEvidence('kubernetes-object', `kubectl://k3s/applications/${name}`, argoAt, 'rv-2408', 'Synced / Healthy'), null)), runId: 'rv-2408', observedAt: argoAt, evidence: [protectionEvidence('kubectl-application-list', 'kubectl://k3s/argocd/applications', argoAt, 'rv-2408', 'Argo CD Application status')] })]
const reflectorAt = '2026-08-28T03:42:00.000Z'
protectionExecutions['reflector-sync'] = [protectionExecution('reflector-sync', 'reflector-sync-2026-08-28', { scheduledAt: null, startedAt: null, finishedAt: null, nextAt: null, status: 'warn', condition: 'partial', durationSeconds: null, items: [protectionObservationItem('app/token', 'secret-or-configmap', 'app/token', 'warn', reflectorAt, protectionEvidence('kubernetes-object', 'kubectl://k3s/app/token', reflectorAt, 'rv-2410', 'reflected-version=v3; completion timestamp not exposed')), protectionObservationItem('app/config', 'secret-or-configmap', 'app/config', 'warn', reflectorAt, protectionEvidence('kubernetes-object', 'kubectl://k3s/app/config', reflectorAt, 'rv-2410', '缺少 reflected-version'))], runId: 'rv-2410', observedAt: reflectorAt, evidence: [protectionEvidence('kubectl-reflector-object-list', 'kubectl://k3s/all-namespaces/secrets,configmaps', reflectorAt, 'rv-2410', '对象级时间戳尚未由 Reflector 提供')] })]
const scrutinyAt = '2026-08-28T03:45:00.000Z'
const scrutinyCollectorAt = '2026-08-22T00:00:00.000Z'
protectionExecutions['nas-scrutiny'] = [protectionExecution('nas-scrutiny', 'nas-scrutiny-2026-08-28', { scheduledAt: '2026-08-28T03:45:00.000Z', startedAt: scrutinyCollectorAt, finishedAt: scrutinyCollectorAt, nextAt: '2026-08-28T04:00:00.000Z', status: 'fail', condition: 'missed', durationSeconds: 0, items: [protectionItem('fnos-disk-1', 'disk', 'fnOS / nvme0', 'fail', scrutinyCollectorAt, protectionEvidence('scrutiny-summary', 'scrutiny://smart/device/fnos-disk-1', scrutinyAt, null, 'smart_support 解析不兼容，集中数据过期'), protectionError('Scrutiny collector data is beyond the RPO'))], error: 'fnOS Scrutiny 最近证据超出 30 分钟 RPO', observedAt: scrutinyAt, evidence: [protectionEvidence('scrutiny-summary', 'scrutiny://smart/api/summary', scrutinyAt, null, '集中数据过期')] })]

const protectionJobs = protectionDefinitions.map((definition) => {
  const executions = protectionExecutions[definition.jobId] || []
  const latest = executions[0] || null
  const coverage = coverageFor(definition, latest)
  const statuses = { 'pve-main-pbs': 'warn', 'pve-edge-pbs': 'ok', 'nas-system-image': 'unknown', 'argocd-gitops': 'warn', 'reflector-sync': 'warn', 'nas-scrutiny': 'fail' }
  const conditions = { 'pve-main-pbs': 'partial', 'pve-edge-pbs': 'on_time', 'nas-system-image': 'unknown', 'argocd-gitops': 'partial', 'reflector-sync': 'partial', 'nas-scrutiny': 'missed' }
  // 原因与投影一致使用代码，界面负责翻译；detail 是来源给出的原文。
  const reasons = { 'pve-main-pbs': 'coverage_gap', 'pve-edge-pbs': 'current', 'nas-system-image': 'source_error', 'argocd-gitops': 'coverage_gap', 'reflector-sync': 'latest_warn', 'nas-scrutiny': 'rpo_exceeded' }
  const details = { 'nas-system-image': 'SSH 无法连接或认证失败（退出码 255）', 'reflector-sync': 'reflected-version=v3' }
  const evidenceLevels = { 'proxmox-pbs': 'execution', 'fnos-image': 'artifact', argocd: 'state', reflector: 'state', scrutiny: 'execution' }
  const evidenceLevel = evidenceLevels[definition.provider]
  const lastSuccess = evidenceLevel === 'state' ? null : executions.find((execution) => execution.status === 'ok' && execution.finishedAt) || null
  return { ...definition, nextAt: latest?.nextAt || null, evidenceLevel, status: statuses[definition.jobId], condition: conditions[definition.jobId], stale: definition.jobId === 'nas-scrutiny', reason: reasons[definition.jobId], detail: details[definition.jobId] || null, latest, lastSuccess, coverage, recovery: { status: 'unknown', condition: 'never_verified', lastVerifiedAt: null, verificationCount: 0, verifiedCount: 0 }, observedAt: latest?.observedAt || null, configObservedAt: definition.category === 'backup' && definition.jobId !== 'nas-system-image' ? latest?.observedAt || null : null, configError: details['nas-system-image'] && definition.jobId === 'nas-system-image' ? details['nas-system-image'] : null }
})

const protectionTimeline = protectionJobs.flatMap((job) => {
  const values = protectionExecutions[job.jobId] || []
  return values.map((execution) => ({ jobId: job.jobId, jobName: job.name, category: job.category, executionId: execution.executionId, scheduledAt: execution.scheduledAt, startedAt: execution.startedAt, finishedAt: execution.finishedAt, status: execution.status, condition: execution.condition, durationSeconds: execution.durationSeconds, runId: execution.runId, observedAt: execution.observedAt }))
})
const protectionFailures = [
  { jobId: 'nas-scrutiny', jobName: 'fnOS Scrutiny 上传', executionId: protectionExecutions['nas-scrutiny'][0].executionId, status: 'fail', condition: 'missed', finishedAt: protectionExecutions['nas-scrutiny'][0].finishedAt, error: protectionExecutions['nas-scrutiny'][0].error, items: protectionExecutions['nas-scrutiny'][0].items },
  { jobId: 'pve-main-pbs', jobName: '主站 PVE → PBS', executionId: protectionExecutions['pve-main-pbs'][1].executionId, status: 'fail', condition: 'partial', finishedAt: '2026-08-27T18:08:12.000Z', error: '2/9 objects failed: PBS HTTP/2 connection reset', items: protectionExecutions['pve-main-pbs'][1].items.filter((item) => item.status !== 'ok') }
]
const protectionAudit = (job) => (protectionExecutions[job.jobId] || []).flatMap((execution) => [
  { eventId: `${execution.executionId}:execution`, jobId: job.jobId, executionId: execution.executionId, objectId: null, actor: `collector/${job.provider}`, action: 'observed protection execution', status: execution.status, at: execution.observedAt, evidence: execution.evidence },
  ...execution.items.map((item) => ({ eventId: `${execution.executionId}:${item.objectId}`, jobId: job.jobId, executionId: execution.executionId, objectId: item.objectId, actor: `collector/${job.provider}`, action: 'observed object result', status: item.status, at: item.observedAt, evidence: item.evidence }))
])
const protectionDetails = Object.fromEntries(protectionJobs.map((job) => [job.jobId, { job, totalCount: (protectionExecutions[job.jobId] || []).length, returnedCount: (protectionExecutions[job.jobId] || []).length, truncated: false, executions: protectionExecutions[job.jobId] || [], recovery: [], audit: protectionAudit(job) }]))
const protection = {
  totalCount: protectionTimeline.length, returnedCount: protectionTimeline.length, truncated: false,
  generatedAt: '2026-08-28T04:00:00.000Z', window: '24h', counts: { ok: 1, warn: 3, fail: 1, unknown: 1 }, jobs: protectionJobs,
  timeline: protectionTimeline, recentFailures: protectionFailures, coverageGaps: protectionJobs.flatMap((job) => job.coverage.gaps), recovery: { status: 'unknown', condition: 'never_verified', lastVerifiedAt: null, verificationCount: 0, verifiedCount: 0 }
}

export const demoFixture = {
  sentinel: 'DEMO_FIXTURE_SENTINEL_NESTWATCH',
  inventory: {
    schemaVersion: 3,
    sites,
    nodes: inventoryNodes,
    edges,
    services: demoServices,
    checks: demoChecks,
    protectionJobs: protectionDefinitions
  },
  overview: {
    generatedAt: '2026-08-24T12:30:05.000Z',
    counts: { ok: 7, warn: 2, fail: 0 },
    nodes,
    running: null,
    queued: [],
    anomalies: [
      ...[upsResult, serviceResult].map((result, index) => ({
        id: 93 + index, module: result.module, target: result.target, checkId: result.checks.at(-1).checkId,
        openedAt: '2026-08-24T11:50:00.000Z', closedAt: null, lastStatus: result.status, lastRunId: result.runId,
        acknowledged: true, ackExpiresAt: null, ackNote: index ? null : '等待更换电池'
      })),
      { id: 91, module: 'proxmox-ve', target: 'demo-pve-main', checkId: 'proxmox-ve.capacity', openedAt: '2026-08-24T12:21:00.000Z', closedAt: null, lastStatus: 'warn', lastRunId: 7001, acknowledged: false, ackExpiresAt: null, ackNote: null },
      { id: 92, module: 'home-assistant', target: 'demo-hass', checkId: 'home-assistant.demo-hass.ha core update', openedAt: '2026-08-24T11:54:00.000Z', closedAt: null, lastStatus: 'warn', lastRunId: 7001, acknowledged: false, ackExpiresAt: null, ackNote: null }
    ]
  },
  details: Object.fromEntries(nodes.map((node) => [node.id, {
    id: node.id,
    name: node.name,
    site: node.site,
    address: node.address,
    x: node.x,
    y: node.y,
    modules: node.modules,
    components: node.components,
    latest: node.id === upsResult.target ? [...latest(node), upsResult] : latest(node)
  }])),
  projectionErrors: { 6981: 'DEMO 历史投影不可用' },
  history: [
    ...[...nodes.flatMap(latest), upsResult, serviceResult].map((result) => ({ ...result, rawOutput: null, configVersion: 'demo-config' })),
    ...Array.from({ length: 12 }, (_, index) => ({
      runId: 6980 + index,
      module: index % 2 ? 'proxmox-ve' : 'openwrt',
      target: index % 2 ? 'demo-pve-main' : 'demo-router-main',
      status: index === 7 ? 'warn' : 'ok',
      error: null,
      observedAt: new Date(Date.parse('2026-08-24T10:00:00.000Z') + index * 12 * 60 * 1000).toISOString(),
      rawOutput: null
    })).reverse()
  ],
  engineStatus: {
    state: 'ready',
    repoRoot: '/demo/nestwatch',
    dataDir: '/demo/data/nestwatch',
    databasePath: '/demo/data/nestwatch/collector.db',
    inventoryPath: '/demo/nestwatch/inventory.yaml',
    inventory: { version: 'inventory-v3-sha256-demo', digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000', state: 'active', nodes: nodes.length, targets: nodes.length, modules: new Set(nodes.flatMap((node) => node.modules)).size },
    lastRun: { id: 7001, status: 'finished', startedAt: '2026-08-24T12:30:00.000Z', finishedAt: '2026-08-24T12:30:05.000Z', error: null },
    nextScheduledAt: '2026-08-24T13:00:00.000Z',
    error: null
  },
  storage: { generatedAt: '2026-08-24T12:30:05.000Z', duration: 'week', disks: storageDisks },
  storageDetails,
  protection,
  protectionDetails
}

export function demoFixtureForScenario(scenario) {
  if (scenario === 'default') return demoFixture
  if (scenario !== 'p0-boundaries') throw new Error(`未知 DEMO 场景：${scenario}`)
  const fixture = JSON.parse(JSON.stringify(demoFixture))
  fixture.overview = {
    ...fixture.overview,
    counts: { ok: 0, warn: fixture.overview.nodes.length - 1, fail: 0, unmonitored: 1 },
    nodes: fixture.overview.nodes.map((node, index) => ({ ...node, modules: index === 0 ? [] : node.modules, status: index === 0 ? 'unmonitored' : 'warn', stale: index !== 0, updatedAt: null })),
    anomalies: []
  }
  fixture.details = Object.fromEntries(Object.entries(fixture.details).map(([id, detail]) => [id, { ...detail, latest: [] }]))
  fixture.history = []
  fixture.runOutcome = { status: 'failed', error: 'slow:timeout', valid: false }
  return fixture
}
