import * as React from 'react'
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Group,
  MultiSelect,
  NumberInput,
  Paper,
  SegmentedControl,
  Select,
  Textarea,
  TextInput,
  Tooltip
} from '@mantine/core'
import {
  IconAlertTriangle,
  IconDeviceFloppy,
  IconPlus,
  IconRefresh,
  IconRotate,
  IconSparkles,
  IconTrash
} from '@tabler/icons-react'
import { Empty, InlineError, WorkspaceHead } from './shared.jsx'
import {
  CONFIG_SECTIONS,
  COVERAGE_FIELDS,
  protectionFields,
  switchProvider,
  SELECTOR_SOURCES,
  appendAt,
  appendSelectorLabel,
  canSave,
  fieldInputValue,
  formatList,
  generatedFileCount,
  issueSection,
  issuesBySection,
  modelFromYaml,
  nestedFields,
  optionValues,
  parseList,
  removeAt,
  removeSelectorLabel,
  sectionLabel,
  sectionById,
  selectorEntries,
  tableFields,
  updateAt,
  updateField,
  updateSelectorLabel,
  updateSelectorValue,
  validationSummary,
  yamlFromModel
} from '../config-model.js'

const VALIDATE_DEBOUNCE_MS = 400

/** 当前值不在候选里时仍要显示（例如引用了已被删除的站点），否则用户看不到也无法修正。 */
function withCurrent(options, value) {
  const current = Array.isArray(value) ? value : typeof value === 'string' && value !== '' ? [value] : []
  const missing = current.filter((item) => typeof item === 'string' && item !== '' && !options.includes(item))
  return [...missing, ...options]
}

/** 逗号分隔字段需要保留输入过程中的原文（例如刚敲下的分隔逗号）。 */
function ListField({ label, value, placeholder, onChange }) {
  const [text, setText] = React.useState(formatList(value))
  const [editing, setEditing] = React.useState(false)
  React.useEffect(() => { if (!editing) setText(formatList(value)) }, [value, editing])
  return <TextInput
    size="xs"
    aria-label={label}
    placeholder={placeholder}
    value={text}
    onFocus={() => setEditing(true)}
    onBlur={() => { setEditing(false); setText(formatList(value)) }}
    onChange={(event) => { setText(event.currentTarget.value); onChange(parseList(event.currentTarget.value)) }}
  />
}

function FieldControl({ field, value, model, label, onChange }) {
  if (field.kind === 'select') {
    const options = field.options ?? optionValues(model, field.optionSource)
    return <Select
      size="xs"
      aria-label={label}
      placeholder={options.length ? '选择' : '暂无可选项'}
      data={withCurrent([...new Set(options)], value)}
      value={typeof value === 'string' && value !== '' ? value : null}
      onChange={(next) => onChange(next || '')}
      searchable
      allowDeselect={false}
      nothingFoundMessage="没有匹配项"
    />
  }
  if (field.kind === 'multi') {
    const options = optionValues(model, field.optionSource)
    const selected = Array.isArray(value) ? value : []
    return <MultiSelect
      size="xs"
      aria-label={label}
      placeholder={!options.length ? '暂无可选项' : selected.length ? undefined : (field.placeholder || '选择')}
      data={withCurrent(options, value)}
      value={Array.isArray(value) ? value : []}
      onChange={onChange}
      searchable
      clearable
      nothingFoundMessage="没有匹配项"
    />
  }
  if (field.kind === 'number') {
    return <NumberInput
      size="xs"
      aria-label={label}
      value={typeof value === 'number' ? value : ''}
      onChange={(next) => onChange(fieldInputValue(field, next))}
      min={field.min}
      max={field.max}
      allowDecimal={false}
      hideControls
    />
  }
  if (field.kind === 'list') return <ListField label={label} value={value} placeholder={field.placeholder} onChange={onChange} />
  return <TextInput
    size="xs"
    aria-label={label}
    placeholder={field.placeholder}
    value={value === undefined || value === null ? '' : String(value)}
    onChange={(event) => onChange(event.currentTarget.value)}
  />
}

/** 可观测性 selector：每个 selector 是一组「标签 = 值」，保持多标签语义。 */
function SelectorSource({ sourceLabel, selectors, labelPrefix, onChange }) {
  const list = Array.isArray(selectors) ? selectors : []
  return <div className="nw-config-selector-source">
    <div className="nw-config-nested-head">
      <strong>{sourceLabel}</strong>
      <Button size="compact-xs" variant="subtle" leftSection={<IconPlus size={12} />} aria-label={`新增 ${labelPrefix} ${sourceLabel} selector`} onClick={() => onChange([...list, { '': '' }])}>selector</Button>
    </div>
    {!list.length && <p className="nw-config-hint">未登记 selector；不会按地址自动猜测。</p>}
    {list.map((selector, selectorIndex) => <div className="nw-config-selector" key={selectorIndex}>
      <div className="nw-config-selector-head">
        <span>selector {selectorIndex + 1}</span>
        <Tooltip label="删除该 selector">
          <ActionIcon variant="subtle" color="gray" size="sm" aria-label={`删除 ${labelPrefix} ${sourceLabel} selector ${selectorIndex + 1}`} onClick={() => onChange(removeAt(list, [], selectorIndex))}><IconTrash size={14} /></ActionIcon>
        </Tooltip>
      </div>
      <div className="nw-config-pairs">
        {selectorEntries(selector).map(([name, current], labelIndex) => <div className="nw-config-pair" key={labelIndex}>
          <TextInput
            size="xs"
            aria-label={`${labelPrefix} ${sourceLabel} selector ${selectorIndex + 1} 标签 ${labelIndex + 1}`}
            placeholder="label"
            value={name}
            onChange={(event) => onChange(updateSelectorLabel(list, selectorIndex, labelIndex, event.currentTarget.value))}
          />
          <TextInput
            size="xs"
            aria-label={`${labelPrefix} ${sourceLabel} selector ${selectorIndex + 1} 值 ${labelIndex + 1}`}
            placeholder="value"
            value={current}
            onChange={(event) => onChange(updateSelectorValue(list, selectorIndex, labelIndex, event.currentTarget.value))}
          />
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={`删除 ${labelPrefix} ${sourceLabel} selector ${selectorIndex + 1} 标签 ${labelIndex + 1}`}
            onClick={() => onChange(removeSelectorLabel(list, selectorIndex, labelIndex))}
          ><IconTrash size={13} /></ActionIcon>
        </div>)}
        {!selectorEntries(selector).length && <p className="nw-config-hint">该 selector 没有标签，补一个「标签 = 值」。</p>}
        <Button size="compact-xs" variant="subtle" aria-label={`为 ${labelPrefix} ${sourceLabel} selector ${selectorIndex + 1} 增加标签`} onClick={() => onChange(appendSelectorLabel(list, selectorIndex))}>+ 标签</Button>
      </div>
    </div>)}
  </div>
}

function ObservabilityEditor({ value, labelPrefix, onChange }) {
  const observability = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return <details className="nw-config-nested">
    <summary>可观测性 selector（Prometheus / Loki）</summary>
    <div className="nw-config-selector-sources">
      {SELECTOR_SOURCES.map((source) => <SelectorSource
        key={source.id}
        sourceLabel={source.label}
        labelPrefix={labelPrefix}
        selectors={observability[source.id]?.selectors}
        onChange={(selectors) => onChange({ ...observability, [source.id]: { ...(observability[source.id] || {}), selectors } })}
      />)}
    </div>
  </details>
}

/** 嵌套数组字段（服务端点）：一行一个对象，可增删。 */
function RowsEditor({ field, rows, model, labelPrefix, onChange }) {
  const list = Array.isArray(rows) ? rows : []
  return <div className="nw-config-nested-rows">
    <div className="nw-config-nested-head">
      <strong>{field.label}</strong>
      <Button size="compact-xs" variant="subtle" leftSection={<IconPlus size={12} />} aria-label={`新增 ${labelPrefix} ${field.singular}`} onClick={() => onChange([...list, field.createRow()])}>添加{field.singular}</Button>
    </div>
    {!list.length && <p className="nw-config-hint">未登记{field.singular}。</p>}
    {list.map((row, index) => <div className="nw-config-pair" key={index}>
      {field.fields.map((sub) => <FieldControl
        key={sub.key}
        field={sub}
        value={row?.[sub.key]}
        model={model}
        label={`${labelPrefix} ${field.singular} ${index + 1} ${sub.label}`}
        onChange={(next) => onChange(updateAt(list, [index, sub.key], next))}
      />)}
      <ActionIcon variant="subtle" color="gray" size="sm" aria-label={`删除 ${labelPrefix} ${field.singular} ${index + 1}`} onClick={() => onChange(removeAt(list, [], index))}><IconTrash size={13} /></ActionIcon>
    </div>)}
  </div>
}

function ProtectionJobEditor({ job, index, model, forms, onChange, onRemove }) {
  const form = forms.find(item => item.id === job.provider)
  const prefix = '保护任务 ' + (index + 1)
  const fields = protectionFields(model, forms, form)
  const initialOpen = React.useRef(!job.provider)
  function edit(field, next) {
    if (field.key !== 'provider') return onChange({ ...job, [field.key]: next })
    const selected = forms.find(item => item.id === next)
    if (!selected || next === job.provider) return
    const updated = switchProvider(job, selected)
    const removed = Object.keys(job.params ?? {}).filter(key => !Object.hasOwn(updated.params ?? {}, key))
    if (removed.length && !window.confirm('切换 Provider 将从草稿中移除参数 ' + removed.join('、') + '。继续？')) return
    onChange(updated)
  }
  return <details className="nw-config-job" open={initialOpen.current}>
    <summary>
      <strong>{job.name || job.jobId || '新保护任务'}</strong>
      <span>{job.provider}</span>
      {job.source && <span>{job.source} → {job.target}</span>}
    </summary>
    <div className="nw-config-job-body">
      <div className="nw-config-fields">
        {fields.map(field => <div key={field.key}>
          <span>{field.label}</span>
          <FieldControl field={field} model={model} label={prefix + ' ' + field.label}
            value={job[field.key]} onChange={next => edit(field, next)} />
        </div>)}
      </div>
      {form?.params.length > 0 && <div className="nw-config-fields nw-provider-fields">
        {form.params.map(field => <div key={field.key}>
          <span>{field.label}</span>
          <FieldControl field={field} label={prefix + ' ' + field.label} value={job.params?.[field.key]}
            onChange={next => onChange(updateAt(job, ['params', field.key], next))} />
        </div>)}
      </div>}
      {form && <small>覆盖对象数量{form.minObjects === form.maxObjects ? '固定为 ' + form.minObjects :
        '至少 ' + form.minObjects + (form.maxObjects == null ? '' : '，最多 ' + form.maxObjects)}</small>}
      {COVERAGE_FIELDS.map(field => <RowsEditor key={field.key} field={field} model={model}
        rows={job[field.key]} labelPrefix={prefix} onChange={next => edit(field, next)} />)}
      <Button size="compact-xs" color="red" variant="subtle" aria-label={'删除第 ' + (index + 1) + ' 个保护任务'}
        onClick={onRemove}>删除任务</Button>
    </div>
  </details>
}

function SectionPanel({ section, rows, model, issueCount, onEdit, forms }) {
  const columns = tableFields(section)
  const nested = nestedFields(section)
  return <Paper component="section" className="nw-config-section" radius="lg">
    <header className="nw-config-section-head">
      <div>
        <h2>{section.label}</h2>
        <small>{rows.length} 条</small>
        {issueCount > 0 && <Badge size="xs" color="red" variant="light">{issueCount} 个校验问题</Badge>}
      </div>
      <Button size="compact-sm" variant="default" leftSection={<IconPlus size={14} />} aria-label={`新增${section.singular}`} onClick={() => onEdit(appendAt(model, [section.id], section.createRow()))}>新增{section.singular}</Button>
    </header>
    <p className="nw-config-hint">{section.hint}</p>
    {!rows.length
      ? <Empty title={`还没有${section.singular}`}>可通过右上角的新增按钮添加{section.singular}。</Empty>
      : section.id === 'protectionJobs'
        ? rows.map((job, index) => <ProtectionJobEditor key={index} job={job ?? {}} index={index}
            model={model} forms={forms}
            onChange={next => onEdit(updateAt(model, [section.id, index], next))}
            onRemove={() => onEdit(removeAt(model, [section.id], index))} />)
        : <div className="nw-config-table-wrap">
        <table className="nw-config-table" aria-label={`${section.label}表单`}>
          <thead><tr>
            {columns.map((field) => <th key={field.key} scope="col">{field.label}</th>)}
            <th scope="col" className="nw-config-actions-head">操作</th>
          </tr></thead>
          <tbody>
            {rows.map((row, index) => <React.Fragment key={index}>
              <tr>
                {columns.map((field) => <td key={field.key} data-field={field.key} data-label={field.label}>
                  <FieldControl
                    field={field}
                    value={row?.[field.key]}
                    model={model}
                    label={`${section.singular} ${index + 1} ${field.label}`}
                    onChange={(value) => onEdit(updateField(model, section.id, index, field.key, value))}
                  />
                </td>)}
                <td className="nw-config-actions">
                  <Tooltip label={`删除第 ${index + 1} 个${section.singular}`}>
                    <ActionIcon variant="subtle" color="gray" size="sm" aria-label={`删除第 ${index + 1} 个${section.singular}`} onClick={() => onEdit(removeAt(model, [section.id], index))}><IconTrash size={14} /></ActionIcon>
                  </Tooltip>
                </td>
              </tr>
              {nested.map((field) => <tr className="nw-config-nested-row" key={field.key}>
                <td colSpan={columns.length + 1}>
                  {field.kind === 'selectors'
                    ? <ObservabilityEditor value={row?.[field.key]} labelPrefix={`${section.singular} ${index + 1}`} onChange={(value) => onEdit(updateField(model, section.id, index, field.key, value))} />
                    : <RowsEditor field={field} rows={row?.[field.key]} model={model} labelPrefix={`${section.singular} ${index + 1}`} onChange={(value) => onEdit(updateField(model, section.id, index, field.key, value))} />}
                </td>
              </tr>)}
            </React.Fragment>)}
          </tbody>
        </table>
      </div>}
  </Paper>
}

function PageHead({ demoMode, busy, canWrite, onReload, onReset, onSave }) {
  return <WorkspaceHead eyebrow="INVENTORY / CONFIG" title="巡检配置" sub="表单编辑站点、节点、服务、组件、可观测性 selector、保护任务与连线；巡检目标由组件推导；保存时校验、原子写入并热重载。">
    <Group gap="xs">
      <Button variant="default" size="sm" leftSection={<IconRefresh size={15} />} onClick={onReload} disabled={demoMode || busy !== null}>重新读取</Button>
      <Button variant="default" size="sm" leftSection={<IconRotate size={15} />} onClick={onReset} disabled={demoMode || busy !== null}>恢复默认</Button>
      <Button className="nw-primary" size="sm" leftSection={<IconDeviceFloppy size={15} />} onClick={onSave} loading={busy === 'save'} disabled={!canWrite || busy !== null}>保存配置</Button>
    </Group>
  </WorkspaceHead>
}

/**
 * 配置页的纯展示视图：只消费 `state` 与 `actions`，不持有状态、不调用 API。
 * 容器 `ConfigEditor` 负责读取/校验/保存；这里集中表单、高级 YAML 与 AI 草稿区域。
 */
export function ConfigEditorBody({ state, actions, demoMode = false, onAiDraft }) {
  const { snapshot, model, yamlText, dirty, tab, validation, validating, notice, loadError, busy, aiText, aiBusy } = state
  const [sectionId, setSectionId] = React.useState(CONFIG_SECTIONS[0].id)
  const section = sectionById(sectionId)
  const summary = validationSummary(validation)
  const grouped = issuesBySection(validation?.issues)
  const issues = Array.isArray(validation?.issues) ? validation.issues : []
  const warnings = Array.isArray(validation?.warnings) ? validation.warnings : []
  return <div className="nw-page nw-config-page">
    <PageHead demoMode={demoMode} busy={busy} canWrite={dirty && !validating && canSave(validation)} onReload={actions.reload} onReset={actions.reset} onSave={actions.save} />
    <div className="nw-config-status" role="status" aria-live="polite">
      <Badge color={summary.tone} variant="light">{validating ? '校验中…' : summary.label}</Badge>
      {dirty && <Badge color="yellow" variant="light">未保存</Badge>}
      {!validating && validation?.changed && <span>{summary.detail}</span>}
      <details className="nw-config-meta">
        <summary>{snapshot?.source === 'user' ? '用户配置' : '插件默认'} · 版本与路径</summary>
        <dl>
          <dt>版本</dt><dd>{snapshot?.version || '—'}</dd>
          <dt>摘要</dt><dd>{snapshot?.digest || '—'}</dd>
          <dt>工作区</dt><dd>{snapshot?.workspacePath || '—'}</dd>
          <dt>清单</dt><dd>{snapshot?.inventoryPath || '—'}</dd>
        </dl>
      </details>
    </div>
    {notice && <InlineError
      className="nw-config-notice"
      color={notice.tone === 'ok' ? 'green' : notice.tone === 'warn' ? 'yellow' : 'red'}
      title={notice.tone === 'ok' ? '操作完成' : notice.tone === 'warn' ? '提示' : '操作未完成'}
    ><span>{notice.text}</span></InlineError>}
    {loadError && <InlineError title="读取巡检配置失败">{loadError}</InlineError>}
    {(issues.length > 0 || warnings.length > 0) && <Paper component="section" className="nw-config-validation" radius="lg">
      {issues.length > 0 && <>
        <h3>校验问题 {issues.length}</h3>
        <ul>{issues.map((issue, index) => <li key={index}>
          <Badge size="xs" color="red" variant="light">{sectionLabel(issueSection(issue))}</Badge>
          {issue.path && <code>{issue.path}</code>}
          <span>{issue.message}</span>
        </li>)}</ul>
      </>}
      {warnings.length > 0 && <>
        <h3>警告 {warnings.length}</h3>
        <ul>{warnings.map((warning, index) => <li key={index}><Badge size="xs" color="yellow" variant="light">警告</Badge><span>{warning}</span></li>)}</ul>
      </>}
    </Paper>}
    <div className="nw-config-toolbar">
      <SegmentedControl
        value={tab}
        onChange={actions.changeTab}
        aria-label="配置编辑模式"
        data={[{ value: 'form', label: '表单' }, { value: 'yaml', label: '高级 YAML' }]}
      />
      <small>{tab === 'form'
        ? '所有分区一起校验和保存。'
        : '切回表单时会使用这份 YAML，解析失败时保留原表单。'}</small>
    </div>
    {tab === 'form'
      ? <div className="nw-config-sections">
        <nav aria-label="配置分区" className="nw-section-picker">
          {CONFIG_SECTIONS.map((item) => <button type="button" key={item.id} aria-pressed={item.id === sectionId} onClick={() => setSectionId(item.id)}>
            {item.label}<span>{Array.isArray(model?.[item.id]) ? model[item.id].length : 0}</span>
            {grouped[item.id]?.length > 0 && <strong>{grouped[item.id].length} 项有误</strong>}
          </button>)}
        </nav>
        <SectionPanel key={section.id} section={section} forms={snapshot.providerForms}
          rows={Array.isArray(model?.[section.id]) ? model[section.id] : []}
          model={model}
          issueCount={grouped[section.id]?.length || 0}
          onEdit={actions.editModel}
        />
      </div>
      : <Paper component="section" className="nw-config-yaml" radius="lg">
        <Textarea
          className="nw-config-yaml-input"
          aria-label="inventory.yaml 文本"
          value={yamlText}
          onChange={(event) => actions.changeYaml(event.currentTarget.value)}
          autosize
          minRows={24}
          maxRows={44}
          spellCheck={false}
        />
      </Paper>}
    <Paper component="section" className="nw-config-ai" radius="lg">
      <div className="nw-config-section-head">
        <div><h2>AI 生成草稿</h2><Badge color="cyan" variant="light">只读 Agent</Badge></div>
      </div>
      <p className="nw-config-hint">在对话中生成草稿后，复制到「高级 YAML」校验。只有点击保存才会生效。</p>
      <div className="nw-config-ai-form">
        <Textarea
          aria-label="巡检配置变更描述"
          placeholder="例如：异地站新增一台 NAS，登记 proxmox-ve 与 scrutiny 巡检，prometheus selector 用 edge-nas"
          value={aiText}
          onChange={(event) => actions.setAiText(event.currentTarget.value)}
          autosize
          minRows={2}
          disabled={demoMode}
        />
        <Button leftSection={<IconSparkles size={15} />} onClick={actions.requestDraft} loading={aiBusy} disabled={demoMode || !aiText.trim() || !onAiDraft}>{demoMode ? 'DEMO 不可用' : '生成草稿'}</Button>
      </div>
      {demoMode && <p className="nw-config-hint">DEMO 模式不支持修改配置。</p>}
      {!demoMode && !onAiDraft && <p className="nw-config-hint">当前环境未提供 AI 会话入口。</p>}
    </Paper>
  </div>
}

/**
 * 巡检配置页：`config-read` 载入 YAML，表单基于解析出的模型编辑；任何修改后
 * debounce 校验，`ok && changed` 才允许保存。高级 YAML 兜底；AI 草稿只在对话里
 * 生成、由用户粘贴回高级 YAML，不自动写盘。demoMode 不调用 config API。
 */
export function ConfigEditor({ config, demoMode = false, onAiDraft, onDraftChange }) {
  const [snapshot, setSnapshot] = React.useState(null)
  const [model, setModel] = React.useState(null)
  const [yamlText, setYamlText] = React.useState('')
  const [dirty, setDirty] = React.useState(false)
  const [tab, setTab] = React.useState('form')
  const [loading, setLoading] = React.useState(!demoMode)
  const [loadError, setLoadError] = React.useState(null)
  const [validation, setValidation] = React.useState(null)
  const [validating, setValidating] = React.useState(false)
  const [notice, setNotice] = React.useState(null)
  const [busy, setBusy] = React.useState(null)
  const [aiText, setAiText] = React.useState('')
  const [aiBusy, setAiBusy] = React.useState(false)
  const validateSeq = React.useRef(0)

  const hasDraft = dirty || Boolean(aiText.trim())
  React.useEffect(() => { onDraftChange?.(hasDraft) }, [hasDraft, onDraftChange])

  const applySnapshot = React.useCallback((value) => {
    validateSeq.current++
    setValidation(null)
    setSnapshot(value)
    setModel(modelFromYaml(value.yaml))
    setYamlText(value.yaml)
    setDirty(false)
  }, [])

  const load = React.useCallback(async () => {
    if (!config) { setLoadError('配置 API 不可用'); setLoading(false); return }
    setLoading(true)
    setLoadError(null)
    try {
      applySnapshot(await config.read())
    } catch (error) {
      setLoadError(error.message)
    } finally {
      setLoading(false)
    }
  }, [config, applySnapshot])

  React.useEffect(() => { if (!demoMode) void load() }, [demoMode, load])

  const runValidate = React.useCallback(async (text) => {
    const seq = validateSeq.current + 1
    validateSeq.current = seq
    setValidating(true)
    try {
      const result = await config.validate(text)
      if (validateSeq.current === seq) setValidation(result)
    } catch (error) {
      if (validateSeq.current === seq) setValidation({ ok: false, issues: [{ path: '', message: error.message }], version: null, digest: null, changed: false, files: [], warnings: [] })
    } finally {
      if (validateSeq.current === seq) setValidating(false)
    }
  }, [config])

  React.useEffect(() => {
    if (demoMode || !config || model === null) return undefined
    const timer = setTimeout(() => { void runValidate(yamlText) }, VALIDATE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [demoMode, config, model, yamlText, runValidate])

  // 输入变化时即撤销上一次校验；等待防抖期间也不允许使用旧结果保存。
  const changeYaml = React.useCallback((next) => {
    if (next === yamlText) return
    validateSeq.current++
    setValidation(null)
    setValidating(true)
    setNotice(null)
    setYamlText(next)
    setDirty(next !== snapshot.yaml)
  }, [yamlText, snapshot])

  const editModel = React.useCallback((next) => {
    setModel(next)
    changeYaml(yamlFromModel(next))
  }, [changeYaml])

  const changeTab = React.useCallback((next) => {
    if (next === tab) return
    if (next === 'form') {
      try {
        setModel(modelFromYaml(yamlText))
      } catch (error) {
        setNotice({ tone: 'fail', text: `${error.message}；表单保留上次解析的模型，未覆盖。` })
        return
      }
    }
    setNotice(null)
    setTab(next)
  }, [tab, yamlText])

  const save = React.useCallback(async () => {
    if (!dirty || validating || !canSave(validation) || busy) return
    setBusy('save')
    setNotice(null)
    try {
      const result = await config.save(yamlText)
      applySnapshot(await config.read())
      setNotice({ tone: 'ok', text: `已保存并热重载，新版本 ${result.version}；生成 ${generatedFileCount(result)} 个目标清单文件。` })
    } catch (error) {
      setNotice({ tone: 'fail', text: `保存失败：${error.message}` })
    } finally {
      setBusy(null)
    }
  }, [dirty, validating, validation, busy, config, yamlText, applySnapshot])

  const reset = React.useCallback(async () => {
    if (busy || demoMode) return
    if (typeof window !== 'undefined' && !window.confirm('恢复插件自带的默认 inventory？当前未保存的修改会丢失。')) return
    setBusy('reset')
    setNotice(null)
    try {
      const result = await config.reset()
      applySnapshot(await config.read())
      setNotice({ tone: 'ok', text: `已恢复默认 inventory（版本 ${result.version}）。` })
    } catch (error) {
      setNotice({ tone: 'fail', text: `恢复默认失败：${error.message}` })
    } finally {
      setBusy(null)
    }
  }, [busy, demoMode, config, applySnapshot])

  const reload = React.useCallback(async () => {
    if (busy) return
    if (dirty && typeof window !== 'undefined' && !window.confirm('重新读取会丢弃当前未保存的修改，继续？')) return
    await load()
  }, [busy, dirty, load])

  const requestDraft = React.useCallback(async () => {
    const description = aiText.trim()
    if (!description || aiBusy) return
    if (demoMode || !onAiDraft) {
      setNotice({ tone: 'warn', text: 'DEMO 模式不支持修改配置' })
      return
    }
    setAiBusy(true)
    setNotice(null)
    try {
      await onAiDraft(description, yamlText)
      setNotice({ tone: 'ok', text: '已启动只读 Agent 会话：草稿会出现在对话里，请复制到「高级 YAML」后校验并保存。' })
    } catch (error) {
      setNotice({ tone: 'fail', text: `启动 AI 草稿失败：${error.message}` })
    } finally {
      setAiBusy(false)
    }
  }, [aiText, aiBusy, demoMode, onAiDraft])

  if (demoMode) return <div className="nw-page nw-config-page">
    <PageHead demoMode busy={null} canWrite={false} onReload={() => {}} onReset={() => {}} onSave={() => {}} />
    <Alert color="yellow" icon={<IconAlertTriangle size={18} />} role="status" aria-live="polite">DEMO 模式不支持修改配置：演示 fixture 没有可写的 workspace，config-read/validate/save 只在真实引擎下可用。</Alert>
    <Empty title="DEMO 模式不支持修改配置">切换到真实 Harness 后，本页会读取 workspace/inventory.yaml，并支持表单编辑、高级 YAML 与校验后保存。</Empty>
    <Paper component="section" className="nw-config-ai" radius="lg">
      <div className="nw-config-section-head">
        <div><h2>AI 生成草稿</h2><Badge color="cyan" variant="light">只读 Agent</Badge></div>
      </div>
      <p className="nw-config-hint">DEMO 模式不支持修改配置：没有可写的 workspace，草稿生成后也无处校验保存。</p>
      <div className="nw-config-ai-form">
        <Textarea aria-label="巡检配置变更描述" placeholder="DEMO 模式不可用" minRows={2} disabled value="" onChange={() => {}} />
        <Button leftSection={<IconSparkles size={15} />} disabled>DEMO 不可用</Button>
      </div>
    </Paper>
  </div>

  if (!model) return <div className="nw-page nw-config-page">
    <PageHead demoMode={false} busy={busy} canWrite={false} onReload={() => void reload()} onReset={() => void reset()} onSave={() => void save()} />
    {loading && <Empty title="读取巡检配置" state="loading">正在调用 config-read 读取 workspace/inventory.yaml。</Empty>}
    {loadError && <InlineError title="读取巡检配置失败">{loadError}</InlineError>}
    {loadError && <div><Button variant="default" onClick={() => void load()} leftSection={<IconRefresh size={15} />}>重试</Button></div>}
  </div>

  return <ConfigEditorBody
    demoMode={demoMode}
    onAiDraft={onAiDraft}
    state={{ snapshot, model, yamlText, dirty, tab, validation, validating, notice, loadError, busy, aiText, aiBusy }}
    actions={{
      reload: () => void reload(),
      reset: () => void reset(),
      save: () => void save(),
      changeTab,
      changeYaml,
      editModel,
      setAiText,
      requestDraft: () => void requestDraft()
    }}
  />
}
