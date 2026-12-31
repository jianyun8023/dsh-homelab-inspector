import * as React from 'react'
import { Button, Group } from '@mantine/core'
import { BackButton, ChoiceGroup } from './shared.jsx'
import { freshnessLabel, statusLabel } from '../devices.js'
import { formatTime } from '../utils.js'
import { COMPONENTS, componentById } from '../../registry/components.js'
import { EDGE_KINDS, RELATION_KINDS } from '../../registry/relations.js'
import {
  COVERAGE_FIELDS, SELECTOR_SOURCES, appendAt, appendSelectorLabel, fieldInputValue,
  formatList, protectionFields, removeAt, removeSelectorLabel, sectionById, selectorEntries,
  switchProvider, updateAt, updateSelectorLabel, updateSelectorValue
} from '../config-model.js'
import {
  COLLECTIONS, CATEGORIES, RPO_UNITS, connections, duration, locate, memberOf, moveMember,
  references, rehost, resolveRemoval, roots
} from '../config-workspace-model.js'

const TITLES = { node: '设备', cluster: '集群', site: '站点', service: '服务', job: '保护任务' }
const SECTIONS = ['站点与设备', '服务与集群', '数据保护']
const NODE_TABS = ['概览', '连接与巡检', '服务', '数据保护', '关联关系']
const IssueContext = React.createContext([])
const names = rows => rows.map(row => ({ value: row.id, label: row.name + ' · ' + row.id + (row.site ? ' / ' + row.site : '') }))
const optionsOf = data => Object.entries(data).map(([value, label]) => ({ value, label }))
const componentsOf = type => COMPONENTS.filter(item => item.attach.includes(type))
const idOf = row => row.jobId ?? row.id
const titleOf = row => row.name || idOf(row)
const targetOf = ({ type, id }) => type + '/' + id
const sectionOf = type => type === 'job' ? 2 : type === 'service' || type === 'cluster' ? 1 : 0

function Action({ children, primary, danger, ...props }) {
  return <Button size="compact-sm" variant={primary ? 'filled' : 'default'} color={danger ? 'red' : undefined}
    className={danger ? 'nw-cw-danger' : primary ? 'nw-primary' : undefined} {...props}>{children}</Button>
}

function Field({ label, aria, path, value, options, onChange, type = 'text', min, max, placeholder, disabled, hint }) {
  const issue = React.useContext(IssueContext).find(item => path && item.path === path)
  const [typing, setTyping] = React.useState(null)
  const props = {
    'aria-label': aria || label, 'aria-invalid': Boolean(issue), disabled,
    value: type === 'list' ? typing ?? formatList(value) : value ?? '',
    onChange: event => {
      const raw = event.currentTarget.value
      if (type === 'list') setTyping(raw)
      onChange(fieldInputValue({ kind: type }, raw))
    }
  }
  const choices = options?.map(item => typeof item === 'string' ? { value: item, label: item } : item)
  return <label className="nw-cw-field" data-path={path}>
    <span>{label}</span>
    {choices ? <select {...props}>
      <option value="">{placeholder || '选择'}</option>
      {value && !choices.some(item => item.value === value) && <option value={value}>{value}（不适用）</option>}
      {choices.map((item, index) => <option key={index} value={item.value}>{item.label}</option>)}
    </select> : <input {...props} type={type === 'list' ? 'text' : type} placeholder={placeholder} min={min} max={max}
      onBlur={() => setTyping(null)} />}
    {hint && <small>{hint}</small>}
    {issue && <small role="alert">{issue.message}</small>}
  </label>
}

function Fields({ fields, row, path, prefix, onChange }) {
  return <div className="nw-cw-fields">{fields.map(field => <Field key={field.key}
    label={field.label} aria={prefix && prefix + ' ' + field.label} path={path + '.' + field.key}
    value={row[field.key]} options={field.options} min={field.min} max={field.max} type={field.kind}
    placeholder={field.placeholder} hint={field.hint} onChange={value => onChange(field.key, value)} />)}</div>
}

function RowsEditor({ field, rows = [], path, onChange }) {
  return <section className="nw-cw-stack" data-path={path}>
    <Group justify="space-between"><strong>{field.label} · {rows.length}</strong>
      <Action onClick={() => onChange([...rows, field.createRow()])}>新增{field.singular}</Action></Group>
    {rows.map((row, i) => <div className="nw-cw-unit" key={i} data-path={path + '[' + i + ']'}>
      <Fields fields={field.fields} row={row} path={path + '[' + i + ']'} prefix={field.singular + ' ' + (i + 1)}
        onChange={(key, value) => onChange(updateAt(rows, [i, key], value))} />
      <Action danger onClick={() => onChange(removeAt(rows, [], i))}>删除{field.singular} {i + 1}</Action>
    </div>)}
  </section>
}

function Selectors({ value = {}, path, dataSources = {}, onChange }) {
  const [duplicate, setDuplicate] = React.useState('')
  return <div className="nw-cw-stack" data-path={path}>
    {SELECTOR_SOURCES.map(({ id, label }) => {
      const list = value[id]?.selectors || []
      function edit(selectors) {
        setDuplicate('')
        onChange({ ...value, [id]: { ...value[id], selectors } })
      }
      const state = dataSources[id]
      return <section className="nw-cw-unit" key={id} data-path={path + '.' + id}>
        <Group justify="space-between"><strong>{label} · {state == null ? '配置未知' : state ? '已配置' : '未配置'}</strong>
          <Action onClick={() => edit([...list, { '': '' }])}>添加 {label} 选择器</Action></Group>
        {list.map((selector, index) => {
          const prefix = label + ' 选择器 ' + (index + 1)
          const selectorPath = path + '.' + id + '.selectors[' + index + ']'
          return <div key={index} data-path={selectorPath} className="nw-cw-stack">
            {selectorEntries(selector).map(([key, val], i) => <div className="nw-cw-fields" key={i}>
              <Field label="标签" aria={prefix + ' 标签 ' + (i + 1)} value={key}
                onChange={next => {
                  if (next !== key && Object.hasOwn(selector, next)) return setDuplicate(prefix + ' 已有此标签，原值已保留')
                  edit(updateSelectorLabel(list, index, i, next))
                }} />
              <Field label="值" path={selectorPath + '.' + key} aria={prefix + ' 值 ' + (i + 1)} value={val}
                onChange={next => edit(updateSelectorValue(list, index, i, next))} />
              <Action danger onClick={() => edit(removeSelectorLabel(list, index, i))}>删除标签 {i + 1}</Action>
            </div>)}
            <Group><Action disabled={Object.hasOwn(selector, '')} onClick={() => edit(appendSelectorLabel(list, index))}>添加标签</Action>
              <Action danger onClick={() => edit(removeAt(list, [], index))}>删除{prefix}</Action></Group>
          </div>
        })}
      </section>
    })}
    {duplicate && <span role="alert">{duplicate}</span>}
  </div>
}

function Components({ model, row, type, path, capabilities, forms = [], onChange }) {
  const selected = row.components || []
  const primary = selected[0]
  const [notice, setNotice] = React.useState('')
  function toggle(id) {
    setNotice('')
    if (!selected.includes(id)) return onChange([...selected, id])
    if (id === 'kubernetes' && model.edges.some(edge => edge.kind === 'cluster-member' && [edge.from, edge.to].includes(row.id))) {
      return setNotice('请先在成员页迁移或解除集群成员关系。')
    }
    const jobs = model.protectionJobs.filter(job => {
      const form = forms.find(item => item.id === job.provider)
      return type === 'node' ? job.source === row.id && form?.sourceComponent === id
        : job.target === row.id && form?.targetComponent === id
    })
    if (jobs.length) return setNotice('请先改绑或移除任务 · ' + jobs.map(titleOf).join('、'))
    onChange(selected.filter(item => item !== id))
  }
  return <section className="nw-cw-stack" data-path={path + '.components'}>
    <strong>运行组件</strong>
    <div className="nw-cw-checks">
      {componentsOf(type).map(({ id, label }) => <label key={id}>
        <input type="checkbox" checked={selected.includes(id)} onChange={() => toggle(id)} />{label}
      </label>)}
    </div>
    {notice && <span role="alert">{notice}</span>}
    {selected.length > 1 && <Field label="主组件" value={primary} hint="首个组件决定设备图标。"
      options={selected.map(id => ({ value: id, label: componentById(id)?.label || id }))}
      onChange={id => id && onChange([id, ...selected.filter(item => item !== id)])} />}
    {type === 'node' && <div className="nw-cw-unit" data-path={path + '.access'}>
      <strong>实际连接</strong>
      {connections(model, row, capabilities).map(({ label, target }) => <div key={label}>{label} · {target}</div>)}
      {!selected.length && <small>仅加入拓扑，未配置巡检。</small>}
      {row.access && <small>已配置 {row.access.kind} 覆盖。请在高级 YAML 核对访问身份。</small>}
    </div>}
  </section>
}

const RETENTION = { keepLast: '最近份数', daily: '按天保留', weekly: '按周保留', monthly: '按月保留', yearly: '按年保留' }

function Rpo({ value, path, onChange }) {
  const [unit, setUnit] = React.useState(duration(value).unit)
  const selected = value && value % RPO_UNITS[unit] !== 0 ? duration(value).unit : unit
  const amount = value ? value / RPO_UNITS[selected] : ''
  return <div className="nw-cw-fields">
    <Field label="RPO" path={path} type="number" value={amount} min={1} placeholder="未设置"
      onChange={next => onChange(next == null ? undefined : next * RPO_UNITS[selected])} />
    <Field label="RPO 单位" value={selected} options={Object.keys(RPO_UNITS)}
      onChange={next => {
        if (!next) return
        setUnit(next)
        if (amount) onChange(amount * RPO_UNITS[next])
      }} />
  </div>
}

function JobEditor({ model, forms, job, path, onChange, creating, source }) {
  const form = forms.find(item => item.id === job.provider)
  const sourceNode = model.nodes.find(node => node.id === source)
  const providers = forms.filter(item => (!sourceNode || (!sourceNode.access &&
    (!item.sourceComponent || sourceNode.components?.includes(item.sourceComponent)))) &&
    (!creating || !job.category || !item.category || item.category === job.category))
  const common = protectionFields(model, forms, form)
    .filter(field => !['jobId', 'name', 'rpoSeconds'].includes(field.key))
    .map(field => {
      if (field.key === 'category') return { ...field, options: optionsOf(CATEGORIES) }
      if (field.key === 'provider') return { ...field, options: providers.map(item => ({ value: item.id, label: item.label ? item.label + ' · ' + item.id : item.id })) }
      if (field.key === 'schedule') return { ...field, hint: form?.scheduleHint }
      if (field.key === 'source' || field.key === 'target' && field.options) {
        const rows = field.key === 'source' ? model.nodes : model.services
        return { ...field, options: names(rows.filter(row => field.options.includes(row.id))) }
      }
      return field
    })
  function edit(key, next) {
    if (key === 'provider') {
      const selected = forms.find(item => item.id === next)
      if (!selected || next === job.provider) return
      const updated = switchProvider(job, selected)
      const removed = Object.keys(job.params || {}).filter(name => !Object.hasOwn(updated.params || {}, name))
      if (job.provider && !window.confirm('更换 Provider 后需核对来源、目标、计划和覆盖对象。' +
        (removed.length ? '将移除参数 ' + removed.join('、') + '。' : '') + '继续？')) return
      if (creating && selected.category) updated.category = selected.category
      onChange(updated)
    } else {
      const updated = { ...job, [key]: next }
      if (next == null) delete updated[key]
      onChange(updated)
    }
  }
  return <section className="nw-cw-stack nw-config-job">
    <Fields row={job} path={path} fields={common} onChange={edit} />
    {form?.params.length > 0 && <div data-path={path + '.params'}>
      <Fields fields={form.params} row={job.params || {}} path={path + '.params'}
        onChange={(key, next) => onChange(updateAt(job, ['params', key], next))} />
    </div>}
    <Rpo path={path + '.rpoSeconds'} value={job.rpoSeconds} onChange={next => edit('rpoSeconds', next)} />
    <details><summary>保留策略</summary>
      <div className="nw-cw-fields">{Object.entries(RETENTION).map(([key, label]) =>
        <Field key={key} label={label} value={job.retention?.[key]} min={0} type="number" path={path + '.retention.' + key}
          onChange={next => {
            const retention = { ...job.retention }
            if (next == null) delete retention[key]
            else retention[key] = next
            edit('retention', Object.keys(retention).length ? retention : undefined)
          }} />)}</div>
    </details>
    {form && <small>覆盖对象至少 {form.minObjects} 个{form.maxObjects != null ? '，最多 ' + form.maxObjects + ' 个' : ''}</small>}
    {COVERAGE_FIELDS.map(field => <RowsEditor key={field.key} field={field} rows={job[field.key]}
      path={path + '.' + field.key} onChange={next => edit(field.key, next)} />)}
    <div className="nw-cw-unit">
      <strong>{job.source || '待选来源'} → {job.target || '待选目标'}</strong>
      <div>{job.schedule || '待填计划'} · {job.timezone} · {job.rpoSeconds ? 'RPO ' + Object.values(duration(job.rpoSeconds)).join(' ') : '未设置 RPO'}</div>
      <small>仅检查和记录预期状态，不更改远端任务。</small>
    </div>
  </section>
}

function Members({ row, model, onEdit, forms }) {
  const [selected, setSelected] = React.useState('')
  const parent = memberOf(model, row.id)
  const candidates = roots(model)
  const available = candidates.filter(n => n.id !== row.id && !n.access &&
    !model.edges.some(e => e.kind === 'cluster-member' && n.id === e.from))
  const members = model.edges.filter(e => e.kind === 'cluster-member' &&
    (parent ? e.to === row.id : e.from === row.id))
  function move(member, root) {
    if (root === '' && model.protectionJobs.some(job => job.source === member &&
      forms.find(item => item.id === job.provider)?.sourceComponent === 'kubernetes')) {
      window.alert('请先迁移此节点上的 Kubernetes 保护任务。')
      return
    }
    const old = memberOf(model, member)?.from ?? member
    const current = model.nodes.find(n => n.id === old)
    const next = model.nodes.find(n => n.id === root)
    const target = root === '' ? '移除 Kubernetes 巡检' : (next?.access?.value || root || member)
    const tasks = model.protectionJobs.filter(job => job.source === old || job.source === member)
    if (window.confirm(member + ' · context ' + (current?.access?.value || old) + ' → ' + target +
      '。宿主和存储边保留。' + (tasks.length ? '需核对任务 ' + tasks.map(titleOf).join('、') + '。' : '') + '继续？')) {
      onEdit(moveMember(model, member, root))
      setSelected('')
    }
  }
  return <div className="nw-cw-stack">
    {!parent && <Group align="end">
      <Field label="添加成员" value={selected} options={names(available)} onChange={setSelected} />
      <Action disabled={!selected} onClick={() => move(selected, row.id)}>加入集群</Action>
    </Group>}
    {members.map(edge => <section className="nw-cw-unit" key={model.edges.indexOf(edge)} data-path={'edges[' + model.edges.indexOf(edge) + ']'}>
      <strong>{edge.to}</strong>
      <Field label="所属集群" value={edge.from} options={names(candidates.filter(root => root.id !== edge.to))}
        onChange={root => root && root !== edge.from && move(edge.to, root)} />
      <Group><Action onClick={() => move(edge.to, null)}>改为独立 context</Action>
        <Action danger onClick={() => move(edge.to, '')}>移除 Kubernetes 巡检</Action></Group>
    </section>)}
    {!members.length && <small>当前使用独立 context。添加已声明 Kubernetes 的节点作为成员。</small>}
  </div>
}

function Links({ model, row, type, onEdit }) {
  const [reserved, setReserved] = React.useState('')
  return (type === 'service' ? ['relations'] : ['edges', 'relations']).map(section => {
    const edge = section === 'edges'
    const kinds = (edge ? EDGE_KINDS : RELATION_KINDS).filter(value => value !== 'cluster-member')
    const endpoints = names(edge ? model.nodes : [...model.nodes, ...model.services])
    const fields = sectionById(section).fields
    return <section className="nw-cw-stack" key={section}>
      <Group justify="space-between"><strong>{edge ? '设备连线' : '资源关系'}</strong>
        <Action onClick={() => onEdit(appendAt(model, [section], { from: row.id, to: '', kind: edge ? 'lan' : 'hosts' }))}>
          {edge ? '新增连线' : '新增关系'}
        </Action></Group>
      {model[section].map((item, index) => {
        if (item.kind === 'cluster-member' || ![item.from, item.to].includes(row.id)) return null
        const path = section + '[' + index + ']'
        const custom = !kinds.includes(item.kind)
        const edit = (key, next) => onEdit(updateAt(model, [section, index, key], next))
        return <div key={index} data-path={path} className="nw-cw-unit">
          <div className="nw-cw-fields">{['from', 'to'].map((key, i) =>
            <Field key={key} path={path + '.' + key} label={fields[i].label} value={item[key]} options={endpoints}
              onChange={value => edit(key, value)} />)}
            <Field label="类型" path={path + '.kind'} value={custom ? '*' : item.kind}
              options={[...kinds, { value: '*', label: '自定义类型' }]}
              onChange={value => value && edit('kind', value === '*' ? '' : value)} />
            {custom && <Field label="自定义类型" value={item.kind} hint={reserved === path ? '请在成员页维护集群关系。' : ''}
              onChange={value => {
                if (value === 'cluster-member') return setReserved(path)
                setReserved('')
                edit('kind', value)
              }} />}
            <Field label={fields[3].label} value={item[fields[3].key]} path={path + '.' + fields[3].key}
              onChange={value => edit(fields[3].key, value)} />
          </div>
          <Group>
            <Action onClick={() => onEdit(updateAt(model, [section, index], { ...item, from: item.to, to: item.from }))}>交换起终点</Action>
            <Action danger onClick={() => onEdit(removeAt(model, [section], index))}>{edge ? '删除连线' : '删除关系'}</Action>
          </Group>
        </div>
      })}
    </section>
  })
}

function RemoveResource({ model, type, row, index, forms, onRemove, close }) {
  const [choices, setChoices] = React.useState({})
  const refs = references(model, forms, type, idOf(row))
  const next = resolveRemoval(model, COLLECTIONS[type], index, refs, choices)
  return <div className="nw-cw-stack">
    <h3>删除{TITLES[type]} · {titleOf(row)}</h3>
    <span>受影响的引用 {refs.length} 项，历史记录保留。</span>
    {row.components?.length > 0 && <small>移除组件 · {row.components.join('、')}</small>}
    {refs.map(ref => <Field key={ref.key} label={ref.label} value={choices[ref.key]}
      hint={!ref.remove && !ref.options.length ? '请先迁移关联资源或在原页面显式移除。' : ref.key}
      options={[...names(ref.options).map(item => ({ ...item, value: 'replace:' + item.value })),
        ...(ref.remove ? [{ value: 'remove', label: '同时删除这条记录' }] : [])]}
      onChange={value => setChoices({ ...choices, [ref.key]: value })} />)}
    <Group><Action onClick={close}>取消</Action><Action danger disabled={!next} onClick={() => onRemove(next)}>确认删除</Action></Group>
  </div>
}

function Identity({ type, row, path, disabled, edit }) {
  const idKey = type === 'job' ? 'jobId' : 'id'
  return <div className="nw-cw-fields">
    <Field label={type === 'job' ? 'Job ID' : TITLES[type] + ' ID'} path={path + '.' + idKey}
      value={row[idKey]} disabled={disabled} onChange={value => edit(idKey, value)} />
    <Field label="名称" path={path + '.name'} value={row.name} onChange={value => edit('name', value)} />
  </div>
}

function ServiceFields({ model, row, path, edit, capabilities, forms }) {
  const endpoints = sectionById('services').fields.find(f => f.key === 'endpoints')
  return <>
    <Field label="运行于" value={row.runsOn} path={path + '.runsOn'} options={names(model.nodes)} onChange={value => edit('runsOn', value)} />
    <Components type="service" model={model} row={row} path={path} capabilities={capabilities} forms={forms} onChange={value => edit('components', value)} />
    <RowsEditor field={endpoints} path={path + '.endpoints'} rows={row.endpoints} onChange={value => edit('endpoints', value)} />
  </>
}

function DeviceFields({ model, row, path, edit }) {
  const usesAddress = row.components?.some(id => componentById(id)?.access === 'http')
  return <div className="nw-cw-fields">
    <Field label="站点" value={row.site} path={path + '.site'} options={names(model.sites)} onChange={value => edit('site', value)} />
    <Field label="地址" value={row.address} path={path + '.address'} onChange={value => edit('address', value)}
      hint={usesAddress ? '此地址用于 HTTP 采集。' : '展示地址，修改后 SSH 别名和集群 context 不变。'} />
  </div>
}

function Wizard({ model, type, source, copy, capabilities, dataSources, forms, close, finish }) {
  const isDevice = type === 'node'
  const [step, setStep] = React.useState(1)
  const heading = React.useRef(null)
  React.useEffect(() => { heading.current?.focus() }, [step])
  const [parent, setParent] = React.useState('')
  const [kind, setKind] = React.useState('lan')
  const [task, setTask] = React.useState(null)
  const [row, setRow] = React.useState(() => {
    const initial = sectionById(COLLECTIONS[type]).createRow()
    if (copy) return { ...copy, jobId: '', name: copy.name + ' 副本' }
    if (isDevice) return { ...initial, site: source || model.sites[0]?.id || '' }
    if (type === 'service') return { ...initial, runsOn: source || '' }
    if (type === 'job') return { ...initial, source: source || '', category: '', included: [], excluded: [] }
    return initial
  })
  const edit = (key, value) => setRow({ ...row, [key]: value })
  const id = idOf(row)
  const duplicate = (['node', 'service'].includes(type) ? [...model.nodes, ...model.services] : model[COLLECTIONS[type]])
    .some(item => idOf(item) === id)
  const identityValid = type === 'job' ? /^[a-z0-9][a-z0-9-]+$/.test(id) : /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(id)
  const ready = row.name?.trim() && id && !duplicate && identityValid && (!isDevice || row.site && row.address?.trim())
  const taskValid = !task || task.name?.trim() && /^[a-z0-9][a-z0-9-]+$/.test(task.jobId) && !model.protectionJobs.some(j => j.jobId === task.jobId)
  const peers = model.nodes.filter(item => item.site === row.site)
  const candidate = isDevice ? { ...row, x: peers[0]?.x || 0, y: peers.length ? Math.max(...peers.map(item => item.y || 0)) + 130 : 0 } : row
  const next = appendAt(model, [COLLECTIONS[type]], candidate)
  function apply() {
    let updated = next
    if (parent) updated = appendAt(updated, ['edges'], { from: parent, to: id, kind })
    if (task) updated = appendAt(updated, ['protectionJobs'], { ...task, source: id })
    finish(updated, { type, id })
  }
  return <div className="nw-cw-stack">
    <h3 ref={heading} tabIndex={-1}>{copy ? '复制为新任务' : '添加' + TITLES[type]}{isDevice ? ' · ' + step + '/2' : ''}</h3>
    {step === 1 && <>
      {isDevice && <Field label="设备模板" value={row.components[0] || ''} placeholder="仅加入拓扑"
        options={componentsOf('node').map(item => ({ value: item.id, label: item.label }))}
        hint="SSH 和集群模板默认使用设备 ID 作为 SSH 别名或 context。"
        onChange={value => edit('components', value ? [value] : [])} />}
      <Identity row={row} type={type} path="new" edit={edit} />
      {id && (duplicate || !identityValid) && <span role="alert">{duplicate ? '标识已存在' :
        type === 'job' ? 'Job ID 至少两位，使用小写字母、数字或连字符，以字母或数字开头。' : 'ID 以字母或数字开头，可含点、连字符和下划线，最长 63 位。'}</span>}
      {isDevice && <DeviceFields model={model} row={row} path="new" edit={edit} />}
      {type === 'site' && <Field label="CIDR" type="list" value={row.cidrs} onChange={value => edit('cidrs', value)} />}
      {type === 'service' && <ServiceFields model={model} row={row} path="new" edit={edit} capabilities={capabilities} />}
      {type === 'job' && <>
        {copy && <strong>请核对来源、目标和覆盖对象。</strong>}
        <JobEditor model={model} forms={forms} job={row} path="new" onChange={setRow} creating source={source} />
      </>}
    </>}
    {step === 2 && <>
      <Components model={model} row={row} path="new" type="node" capabilities={capabilities} onChange={value => edit('components', value)} />
      <div className="nw-cw-fields">
        <Field label="上游或宿主" placeholder="稍后关联" options={names(model.nodes)} value={parent} onChange={setParent} />
        {parent && <Field label="连线类型" value={kind} options={EDGE_KINDS.filter(k => k !== 'cluster-member')} onChange={value => value && setKind(value)} />}
      </div>
      <small>建议位置 · X {candidate.x}，Y {candidate.y}</small>
      <details><summary>指标与日志</summary>
        <Selectors path="new.observability" value={row.observability} dataSources={dataSources} onChange={value => edit('observability', value)} />
      </details>
      {task ? <section className="nw-cw-unit">
        <Identity type="job" row={task} path="newJob" edit={(key, value) => setTask({ ...task, [key]: value })} />
        <JobEditor model={next} forms={forms} job={{ ...task, source: id }} path="newJob" creating source={id} onChange={setTask} />
        {!taskValid && <span role="alert">请填写任务名称和唯一的 Job ID，至少两位小写字母、数字或连字符。</span>}
        <Action onClick={() => setTask(null)}>取消添加任务</Action>
      </section> : <Action onClick={() => setTask({ ...sectionById('protectionJobs').createRow(), source: id, category: '', included: [], excluded: [] })}>添加保护任务</Action>}
    </>}
    <Group justify="space-between">
      <Action onClick={close}>取消</Action>
      {step === 2 && <Action onClick={() => setStep(1)}>上一步</Action>}
      {isDevice && step === 1 ? <Action primary disabled={!ready} onClick={() => setStep(2)}>下一步</Action>
        : <Action primary disabled={!ready || !taskValid} onClick={apply}>加入草稿</Action>}
    </Group>
  </div>
}

function ResourceDetail({ model, type, row, index, evidence, onInspect, forms, capabilities, dataSources, onEdit, open, create, tab, setTab, remove }) {
  const section = COLLECTIONS[type]
  const path = section + '[' + index + ']'
  const isNode = section === 'nodes'
  const tabs = isNode ? [...NODE_TABS] : type === 'service' ? ['概览', '关联关系'] : []
  if (isNode && (row.components?.includes('kubernetes') || model.edges.some(e => e.kind === 'cluster-member' && [e.from, e.to].includes(row.id)))) tabs.splice(2, 0, '成员')
  const current = tabs.includes(tab) ? tab : '概览'
  const services = model.services.filter(s => s.runsOn === row.id)
  const jobs = model.protectionJobs.filter(job => job.source === row.id)
  function change(value) {
    onEdit(updateAt(model, [section, index], value))
  }
  function edit(key, value) {
    if (key === 'runsOn' && value !== row.runsOn) {
      const related = model.relations.filter(r => r.kind === 'hosts' && r.from === row.runsOn && r.to === row.id)
      if (related.length) {
        const move = window.confirm('是否同步迁移 ' + related.length + ' 条 hosts 关系？取消将只更改运行节点，保留旧关系。')
        return onEdit(rehost(model, index, value, move))
      }
    }
    change({ ...row, [key]: value })
  }
  function related(type, rows) {
    return rows.map(item => <button type="button" key={idOf(item)} className="nw-cw-row" onClick={() => open({ type, id: idOf(item) })}>
      <strong>{titleOf(item)}</strong><small>{idOf(item)}</small>
    </button>)
  }
  return <article className="nw-cw-stack" data-path={path}>
    <header><small>{TITLES[type]} / {idOf(row)}</small><h3>{titleOf(row)}</h3></header>
    {tabs.length > 0 && <ChoiceGroup aria-label="配置详情" variant="tabs" value={current} onChange={setTab}
      options={tabs.map(label => ({ value: label, label }))} />}
    {current === '概览' && <>
      <Identity type={type} row={row} path={path} disabled={Boolean(idOf(row))} edit={edit} />
      {type === 'site' && <>
        <Field label="CIDR" type="list" path={path + '.cidrs'} value={row.cidrs} onChange={value => edit('cidrs', value)} />
        <Action onClick={() => create('node', row.id)}>在此站点添加设备</Action>
        {related('node', model.nodes.filter(n => n.site === row.id))}
      </>}
      {isNode && <>
        <Group justify="space-between">
          <small>上次巡检 · {evidence?.updatedAt
            ? [statusLabel(evidence.status), freshnessLabel(evidence), formatTime(evidence.updatedAt)].filter(Boolean).join(' · ')
            : '暂无证据'}</small>
          {evidence && <Action onClick={() => onInspect(row.id)}>查看巡检</Action>}
        </Group>
        <DeviceFields model={model} row={row} path={path} edit={edit} />
        <button type="button" className="nw-cw-row" onClick={() => setTab('连接与巡检')}>
          <strong>实际连接</strong>
          {connections(model, row, capabilities).map(({ label, target }) => <span key={label}>{label} · {target}</span>)}
          {!row.components?.length && <small>未配置巡检</small>}
        </button>
        <Group>
          <Action onClick={() => setTab('服务')}>运行服务 · {services.length}</Action>
          <Action onClick={() => setTab('数据保护')}>保护任务 · {jobs.length}</Action>
        </Group>
        <details><summary>拓扑位置</summary><div className="nw-cw-fields">
          {['x', 'y'].map(key => <Field key={key} label={key.toUpperCase()} type="number" path={path + '.' + key} value={row[key]} onChange={value => edit(key, value)} />)}
        </div></details>
      </>}
      {type === 'service' && <ServiceFields model={model} row={row} path={path} edit={edit} capabilities={capabilities} forms={forms} />}
      {type === 'job' && <>
        <Action onClick={() => create('job', undefined, row)}>复制为新任务</Action>
        <JobEditor model={model} job={row} forms={forms} path={path} onChange={change} />
      </>}
      <Group justify="end"><Action danger onClick={remove}>删除{TITLES[type]}</Action></Group>
    </>}
    {current === '连接与巡检' && <>
      <Components type="node" model={model} row={row} path={path} capabilities={capabilities} forms={forms} onChange={value => edit('components', value)} />
      <Selectors value={row.observability} path={path + '.observability'} dataSources={dataSources} onChange={value => edit('observability', value)} />
    </>}
    {current === '成员' && <Members row={row} model={model} forms={forms} onEdit={onEdit} />}
    {current === '服务' && <><Action onClick={() => create('service', row.id)}>在此运行新服务</Action>{related('service', services)}</>}
    {current === '数据保护' && <><Action disabled={Boolean(row.access)} onClick={() => create('job', row.id)}>添加保护任务</Action>
      {row.access && <small>已覆盖访问身份的节点不能作为保护来源。</small>}
      {related('job', jobs)}</>}
    {current === '关联关系' && <Links model={model} row={row} type={type} onEdit={onEdit} />}
  </article>
}

function ResourceList({ page, model, selected, choose, issues, create, capabilities, filters, filter }) {
  const { query = '', site = '', component = '', category = '', source = '', flagged = '' } = filters
  const nodes = model.nodes
  const ids = new Set(capabilities.filter(c => c.inspection).map(c => c.id))
  function list(type, rows) {
    const section = COLLECTIONS[type]
    return rows.map(row => {
      const id = idOf(row)
      const index = model[section].indexOf(row)
      const resource = targetOf({ type, id })
      const bad = issues.some(item => item.path?.startsWith(section + '[' + index + ']'))
      const unmonitored = type === 'node' && !row.components?.some(id => ids.has(id))
      const text = [row.name, id, row.address, row.target, row.source, row.provider, row.site,
        ...(row.components || []).map(key => componentById(key)?.label || key)].join(' ').toLowerCase()
      if (!text.includes(query.trim().toLowerCase()) || flagged === 'errors' && !bad ||
        type === 'node' && (site && row.site !== site || component && !row.components?.includes(component) || flagged === 'unmonitored' && !unmonitored) ||
        type === 'job' && (category && row.category !== category || source && row.source !== source || flagged === 'rpo' && row.rpoSeconds != null)) return null
      return <button type="button" className="nw-cw-row" data-resource={resource} key={index}
        aria-pressed={selected && targetOf(selected) === resource}
        onClick={() => choose({ type, id, index, tab: type === 'cluster' ? '成员' : undefined })}>
        <strong>{titleOf(row) || '待填写 ID'}</strong>
        <small>{row.address || row.provider || id}{unmonitored && ' · 未配置巡检'}</small>
        {bad && <span className="nw-cw-issue">有校验问题</span>}
      </button>
    })
  }
  return <aside className="nw-cw-stack nw-cw-list">
    <Group gap="xs">
      {page === 0 && <><Action primary onClick={() => create('node', site)}>添加设备</Action><Action onClick={() => create('site')}>新增站点</Action></>}
      {page === 1 && <Action primary onClick={() => create('service')}>添加服务</Action>}
      {page === 2 && <Action primary onClick={() => create('job')}>新增保护任务</Action>}
    </Group>
    <input aria-label="搜索资源" placeholder={page === 2 ? '名称、来源或目标' : '名称、ID 或地址'} value={query} onChange={event => filter('query', event.currentTarget.value)} />
    <details className="nw-cw-filter"><summary>{Object.keys(filters).some(k => k !== 'query' && filters[k]) ? '筛选中' : '筛选'}</summary>
      {page === 0 && <>
        <Field label="按站点筛选" placeholder="全部" value={site} options={names(model.sites)} onChange={value => filter('site', value)} />
        <Field label="按组件筛选" placeholder="全部" value={component} options={componentsOf('node').map(c => ({ label: c.label, value: c.id }))} onChange={value => filter('component', value)} />
      </>}
      {page === 2 && <>
        <Field label="按分类筛选" placeholder="全部" value={category} options={optionsOf(CATEGORIES)} onChange={value => filter('category', value)} />
        <Field label="按来源筛选" placeholder="全部" value={source} options={names(nodes)} onChange={value => filter('source', value)} />
      </>}
      <Field label="按状态筛选" value={flagged} placeholder="全部" onChange={value => filter('flagged', value)}
        options={optionsOf({ errors: '有校验问题', ...(page === 0 ? { unmonitored: '未配置巡检' } : page === 2 ? { rpo: '未设置 RPO' } : {}) })} />
    </details>
    {page === 0 && <>
      {model.sites.filter(item => !site || item.id === site).map((item, i) => <section key={i}>
        <button type="button" className="nw-cw-group" data-resource={'site/' + item.id}
          onClick={() => choose({ type: 'site', id: item.id, index: model.sites.indexOf(item) })}>{item.name || '未命名站点'} ›</button>
        {list('node', nodes.filter(n => n.site === item.id))}
      </section>)}
      {list('node', nodes.filter(n => !model.sites.some(item => item.id === n.site)))}
    </>}
    {page === 1 && <><section><small>集群</small>{list('cluster', roots(model))}</section>
      <section><small>服务</small>{list('service', model.services)}</section></>}
    {page === 2 && <section>{list('job', model.protectionJobs)}</section>}
  </aside>
}

export function ConfigWorkspace({ model, evidence, onInspect, forms = [], onEdit, issues = [], focus, onFocusHandled, onWizardChange, capabilities = [], dataSources }) {
  const [page, setPage] = React.useState(0)
  const [selected, setSelected] = React.useState(null)
  const [trail, setTrail] = React.useState([])
  const [filters, setFilters] = React.useState({})
  const [wizard, setWizard] = React.useState(null)
  const [removing, setRemoving] = React.useState(false)
  const detail = React.useRef(null)
  const root = React.useRef(null)
  const trigger = React.useRef(null)
  const fieldPath = React.useRef(null)
  React.useEffect(() => { onWizardChange?.(Boolean(wizard || removing)) }, [wizard, removing, onWizardChange])
  React.useEffect(() => {
    if (wizard) return
    if (removing) {
      (detail.current?.querySelector('input, select, button') || detail.current)?.focus()
    } else if (selected && fieldPath.current) {
      const path = fieldPath.current
      fieldPath.current = null
      const fields = Array.from(detail.current.querySelectorAll('[data-path]'))
      const target = fields.filter(item => {
        const key = item.dataset.path
        return path === key || path.startsWith(key + '.') || path.startsWith(key + '[')
      }).sort((a, b) => b.dataset.path.length - a.dataset.path.length)[0]
      const panel = target?.closest('details')
      if (panel) panel.open = true
      const input = target?.querySelector('input:not(:disabled),select,button') || detail.current
      input.focus()
      input.scrollIntoView({ block: 'nearest' })
    } else if (selected && !detail.current.contains(document.activeElement)) {
      detail.current.focus({ preventScroll: true })
      detail.current.scrollIntoView({ block: 'nearest' })
    }
  }, [wizard, removing, selected])
  function choose(item) {
    setWizard(null)
    setRemoving(false)
    setSelected(item)
  }
  function open(item) {
    if (selected) setTrail([...trail, { selected, page }])
    setPage(sectionOf(item.type))
    choose(item)
  }
  function create(type, source, copy) {
    trigger.current = document.activeElement
    setRemoving(false)
    setWizard({ type, source, copy })
  }
  function back() {
    if (wizard || removing) {
      setWizard(null)
      setRemoving(false)
      requestAnimationFrame(() => {
        if (trigger.current?.isConnected) trigger.current.focus()
        else detail.current?.querySelector('.nw-cw-danger')?.focus()
      })
      return
    }
    const last = trail.at(-1)
    setTrail(trail.slice(0, -1))
    if (last) setPage(last.page)
    choose(last?.selected ?? null)
    requestAnimationFrame(() => {
      const buttons = root.current?.querySelectorAll('[data-resource]') ?? []
      const button = Array.from(buttons).find(item => item.dataset.resource === (selected && targetOf(selected)))
      if (last?.selected) detail.current?.focus()
      else button?.focus()
    })
  }
  React.useEffect(() => {
    if (!focus) return
    if (wizard || removing) {
      onFocusHandled?.()
      return
    }
    const found = locate(model, focus)
    if (COLLECTIONS[found.type]) {
      setPage(sectionOf(found.type))
      setTrail([])
      fieldPath.current = focus.path
      choose(found)
    }
    onFocusHandled?.()
  }, [focus])
  const { type, id, tab } = selected || {}
  const rows = model[COLLECTIONS[type]] || []
  const index = rows[selected?.index] && idOf(rows[selected.index]) === id ? selected.index : rows.findIndex(item => idOf(item) === id)
  const row = rows[index]
  const active = Boolean(wizard || selected)
  return <IssueContext.Provider value={issues}>
    <div className="nw-cw" ref={root} onKeyDown={event => {
      if (event.key === 'Escape' && active && event.target.tagName !== 'SELECT') {
        event.stopPropagation()
        back()
      }
    }}>
      <nav aria-label="配置分区">
        <ChoiceGroup aria-label="选择资源类型" variant="tabs" value={page}
          options={SECTIONS.map((label, value) => ({ label, value, disabled: Boolean(wizard) }))}
          onChange={value => { setPage(value); choose(null); setTrail([]) }} />
      </nav>
      <div className="nw-cw-content" data-active={active}>
        <fieldset className="nw-cw-rail" disabled={Boolean(wizard)}>
          <ResourceList page={page} model={model} selected={selected} choose={item => { choose(item); setTrail([]) }}
            issues={issues} create={create} capabilities={capabilities}
            filters={filters[page] || {}} filter={(key, value) => setFilters({ ...filters, [page]: { ...filters[page], [key]: value } })} />
        </fieldset>
        <div className="nw-cw-detail" ref={detail} tabIndex={-1}>
          {active && !wizard && !removing && <BackButton onClick={back}>{trail.length ? '返回上一级' : '返回列表'}</BackButton>}
          {wizard ? <Wizard {...wizard} model={model} forms={forms} capabilities={capabilities} dataSources={dataSources} close={back}
            finish={(next, target) => { onEdit(next); open(target) }} />
            : !selected ? <div className="nw-cw-empty">
              <h3>{SECTIONS[page]}</h3>
              <p>{[model.sites.length + ' 个站点 · ' + model.nodes.length + ' 台设备',
                roots(model).length + ' 个集群 · ' + model.services.length + ' 个服务',
                model.protectionJobs.length + ' 个保护任务'][page]}</p>
              <small>在左侧选择{['站点或设备', '集群或服务', '保护任务'][page]}查看配置</small>
            </div>
            : !row ? <p>此资源已被移除。</p>
            : removing ? <RemoveResource type={type} row={row} model={model} forms={forms} index={index} close={back}
              onRemove={next => { onEdit(next); setTrail([]); choose(null) }} />
            : <ResourceDetail key={targetOf(selected)} model={model} forms={forms} capabilities={capabilities} dataSources={dataSources}
              evidence={evidence?.find(item => item.id === row.id)} onInspect={onInspect}
              {...{ type, row, index, onEdit, open, create, tab }} setTab={value => setSelected({ ...selected, tab: value })}
              remove={() => setRemoving(true)} />}
        </div>
      </div>
    </div>
  </IssueContext.Provider>
}
