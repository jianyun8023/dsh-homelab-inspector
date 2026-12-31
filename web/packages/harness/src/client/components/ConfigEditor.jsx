import * as React from 'react'
import { Alert, Badge, Button, Group, Paper, Textarea } from '@mantine/core'
import { IconArrowBackUp, IconArrowForwardUp, IconRefresh } from '@tabler/icons-react'
import { WorkspaceHead } from './shared.jsx'
import { ConfigWorkspace } from './ConfigWorkspace.jsx'
import { canSave, validationSummary } from '../config-model.js'
import { lineChanges, patchDraft, readDraft } from '../config-document.js'
import { shortConfigVersion } from '../utils.js'

const VALIDATE_DEBOUNCE_MS = 400
const labels = { targets: '巡检目标', jobs: '数据保护', selectors: '查询范围', resources: '设备与关系', files: '目标清单' }
const kinds = { added: '新增', removed: '移除', changed: '修改', connection: '连接变化', role: '角色变化', order: '顺序变化', display: '说明变化' }

function Changes({ original, draft }) {
  return <details className="nw-config-diff"><summary>查看 YAML 差异</summary>
    <pre>{lineChanges(original, draft) || '原文一致'}</pre>
  </details>
}

function Review({ validation, acknowledged, onToggle, original, draft, onBack, onSave, busy }) {
  const { impact, reviewKeys } = validation
  const ready = reviewKeys.every(key => acknowledged.includes(key))
  const changedConnections = impact.targets.filter(item => ['added', 'removed', 'connection', 'role'].includes(item.kind))
  return <section className="nw-review" aria-label="变更预览">
    <h2>查看变更</h2>
    <p>巡检连接变化 {changedConnections.length} 项 · 数据保护变化 {impact.jobs.length} 项 · 本次校验未连接设备</p>
    <p>生成清单 {validation.files.length} 份 · 数据变化 {impact.files.length} 份 · 停用 {impact.files.filter(item => item.kind === 'removed').length} 份</p>
    {!validation.changed && <p>仅文本变化，保留当前配置版本。</p>}
    {Object.entries(labels).map(([group, title]) => {
      const rows = impact[group]
      if (!rows.length) return null
      return <div key={group}>
        <h3>{title} · {rows.length}</h3>
        {rows.map((item, index) => <div key={index} className="nw-change">
          <span><b>{kinds[item.kind] || item.kind}</b> {item.key} <small>{item.fields.join(' · ')}</small></span>
          {item.before != null && <code>− {item.before}</code>}
          {item.after != null && <code>+ {item.after}</code>}
        </div>)}
      </div>
    })}
    <Changes original={original} draft={draft} />
    {validation.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
    {reviewKeys.map(key => {
      const item = Object.values(impact).flat().find(item => item.reviewKey === key)
      return <label key={key}><input type="checkbox" checked={acknowledged.includes(key)} onChange={() => onToggle(key)} />
        已核对 {item ? (kinds[item.kind] || item.kind) + ' · ' + item.key : key}
      </label>
    })}
    <Group><Button variant="default" onClick={onBack}>返回编辑</Button>
      <Button className="nw-primary" disabled={!ready || busy} onClick={onSave}>应用变更</Button></Group>
  </section>
}

function download(text) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/yaml;charset=utf-8' }))
  link.download = 'inventory.yaml'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function historyGroups(entries) {
  const groups = []
  for (const entry of entries) {
    const last = groups.at(-1)
    if (last && entry.newVersion === last[0].newVersion && entry.oldVersion === entry.newVersion) last.push(entry)
    else groups.push([entry])
  }
  return groups
}

function Advanced({ text, onChange, snapshot, config, replace, onAiDraft, aiText, setAiText, showError, onNotice, inputRef }) {
  const [history, setHistory] = React.useState(null)
  const [comparison, setComparison] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  async function action(load) {
    setBusy(true)
    try { await load() }
    catch (error) { showError(error.message) }
    finally { setBusy(false) }
  }
  function loadHistory(before) {
    void action(async () => {
      const result = await config.history(before)
      setHistory({ ...result, entries: before ? [...history.entries, ...result.entries] : result.entries })
    })
  }
  function inspect(request) {
    void action(async () => setComparison(await config.draft(request)))
  }
  return <div className="nw-advanced">
    <textarea ref={inputRef} aria-label="inventory.yaml 文本" value={text} spellCheck={false}
      onChange={event => onChange(text.includes('\r\n') ? event.currentTarget.value.replaceAll('\n', '\r\n') : event.currentTarget.value)} />
    <Group gap="xs">
      <Button size="xs" variant="default" onClick={() => download(text)}>导出草稿</Button>
      <Button size="xs" variant="default" onClick={() => download(snapshot.yaml)}>导出工作区原文</Button>
      <Button size="xs" variant="default" disabled={busy} onClick={() => loadHistory()}>变更历史</Button>
      <Button size="xs" variant="default" disabled={busy} onClick={() => inspect({ kind: 'template' })}>载入插件示例</Button>
    </Group>
    <label>导入或对比本地清单 <input type="file" accept=".yaml,.yml" disabled={busy} onChange={event => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file) void action(async () => setComparison({ kind: 'file', yaml: await file.text(), warnings: [] }))
    }} /></label>
    {history && <section className="nw-versions"><h3>变更历史</h3>
      {history.entries.length === 0 && <p>没有保留的发布记录</p>}
      {historyGroups(history.entries).map(([entry, ...restarts]) => <div key={entry.sequence}>
        <span>#{entry.sequence} · {new Date(entry.occurredAt).toLocaleString()} · {shortConfigVersion(entry.newVersion, 12)}</span>
        {restarts.length > 0 && <details><summary>同版本重载 {restarts.length} 次</summary>
          {restarts.map(item => <p key={item.sequence}>#{item.sequence} · {new Date(item.occurredAt).toLocaleString()}</p>)}
        </details>}
        <Button size="compact-xs" variant="default" disabled={busy || !entry.restorable}
          onClick={() => inspect({ kind: 'version', version: entry.newVersion })}>{entry.restorable ? '比较版本' : '快照不可用'}</Button>
      </div>)}
      {history.nextBeforeSequence != null && <Button variant="subtle" onClick={() => loadHistory(history.nextBeforeSequence)}>更早记录</Button>}
    </section>}
    {comparison && <section className="nw-compare">
      <h3>{{ version: '历史版本', template: '插件示例', file: '本地文件' }[comparison.kind]} {shortConfigVersion(comparison.version, 12)}</h3>
      {comparison.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      <Changes original={snapshot.yaml} draft={comparison.yaml} />
      <Group><Button variant="default" onClick={() => setComparison(null)}>取消比较</Button>
        <Button onClick={() => { if (replace(comparison.yaml)) setComparison(null) }}>载入草稿</Button></Group>
    </section>}
    <details><summary>AI 生成草稿 · 只读 Agent</summary>
      <p>会话会带上当前 YAML。发送前可在对话里检查，生成后复制回此处校验。</p>
      <Textarea aria-label="巡检配置变更描述" value={aiText} onChange={event => setAiText(event.currentTarget.value)} />
      <Button size="xs" disabled={busy || !onAiDraft || !aiText.trim()} onClick={() => void action(async () => {
        await onAiDraft(aiText.trim(), text)
        onNotice('已打开草稿会话，尚未写入配置。')
      })}>生成草稿</Button>
    </details>
  </div>
}

export function ConfigEditor({ config, demoMode, onAiDraft, onDraftChange, target, evidence, onInspect, onBack, onApplied, onRun, activeRun, onProtection }) {
  const [snapshot, setSnapshot] = React.useState(null)
  const [recoveryPath, setRecoveryPath] = React.useState(null)
  const [yamlText, setText] = React.useState('')
  const [tab, setTab] = React.useState('form')
  const [focus, setFocus] = React.useState(null)
  const [aiText, setAiText] = React.useState('')
  const [validation, setValidation] = React.useState(null)
  const [review, setReview] = React.useState(false)
  const [acknowledged, setAcknowledged] = React.useState([])
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState(null)
  const [applied, setApplied] = React.useState(null)
  const [wizardOpen, setWizardOpen] = React.useState(false)
  const [conflict, setConflict] = React.useState(null)
  const undo = React.useRef([])
  const redo = React.useRef([])
  const input = React.useRef(null)
  const lastParsed = React.useRef(null)
  const seq = React.useRef(0)
  const dirty = Boolean(snapshot && yamlText !== snapshot.yaml)
  const draft = React.useMemo(() => {
    try { return readDraft(yamlText) } catch { return null }
  }, [yamlText])
  const showError = text => setNotice({ text, color: 'red' })
  const inform = text => setNotice({ text, color: 'green' })
  const clearFocus = React.useCallback(() => setFocus(null), [])
  React.useEffect(() => { onDraftChange(dirty || wizardOpen || Boolean(aiText.trim())) }, [dirty, aiText, wizardOpen, onDraftChange])
  React.useEffect(() => {
    if (target) {
      const [type, id, tab] = target.split('/')
      setFocus({ resource: type + '/' + id, tab })
      setTab('form')
      setReview(false)
    }
  }, [target])
  React.useEffect(() => { if (draft) lastParsed.current = yamlText }, [draft, yamlText])

  function invalidate() {
    seq.current++
    setValidation(null)
    setAcknowledged([])
    setReview(false)
    setNotice(null)
    setConflict(null)
  }
  function change(text, history = true) {
    if (text === yamlText) return
    if (history) {
      undo.current.push(yamlText)
      if (undo.current.length > 100) undo.current.shift()
      redo.current = []
    }
    invalidate()
    setText(text)
  }
  function applySnapshot(value) {
    invalidate()
    setSnapshot(value)
    setText(value.yaml)
    undo.current = []
    redo.current = []
    lastParsed.current = null
    try { lastParsed.current = readDraft(value.yaml) && value.yaml }
    catch { setTab('yaml') }
  }
  async function load() {
    if (dirty && !window.confirm('重新读取将放弃当前草稿，继续？')) return
    setBusy(true)
    try { applySnapshot(await config.read()); setApplied(null) }
    catch (error) {
      showError(error.message)
      if (!snapshot) {
        try { setRecoveryPath((await config.status()).inventoryPath) }
        catch (statusError) { showError(error.message + ' · ' + statusError.message) }
      }
    } finally { setBusy(false) }
  }
  React.useEffect(() => { if (!demoMode) void load() }, [config, demoMode])
  React.useEffect(() => {
    if (!snapshot || demoMode) return
    const current = ++seq.current
    const timer = setTimeout(async () => {
      try {
        const result = await config.validate(yamlText)
        if (current !== seq.current) return
        setValidation(result)
        if (result.baseVersion !== snapshot.version || result.baseSourceDigest !== snapshot.sourceDigest) {
          const disk = await config.read()
          if (current === seq.current) setConflict(disk)
        }
      } catch (error) {
        if (current === seq.current) setValidation({ ok: false, issues: [{ message: error.message }] })
      }
    }, VALIDATE_DEBOUNCE_MS)
    return () => { clearTimeout(timer); seq.current++ }
  }, [config, snapshot, yamlText, demoMode])

  function edit(next) {
    try { change(patchDraft(yamlText, draft, next)) }
    catch (error) { showError(error.message + '。草稿原文未覆盖。'); setTab('yaml') }
  }
  async function save() {
    if (!canSave(validation) || !review || busy || conflict) return
    setBusy(true)
    try {
      const result = await config.save(yamlText, { baseVersion: snapshot.version, baseSourceDigest: snapshot.sourceDigest, acknowledged })
      const { targets, jobs } = validation.impact
      setApplied({ version: result.version, targets: targets.filter(row => ['added', 'connection', 'role'].includes(row.kind)), jobs })
      setReview(false)
      onApplied()
      try {
        applySnapshot(await config.read())
        inform('已应用配置 ' + shortConfigVersion(result.version, 12) + (result.warnings.length ? ' · ' + result.warnings.join(' · ') : ''))
      } catch (error) {
        applySnapshot({ ...snapshot, yaml: yamlText, version: result.version, digest: result.digest, sourceDigest: result.sourceDigest, state: 'active', error: null })
        showError('配置已应用，界面刷新失败，请重新读取。' + error.message)
      }
    } catch (error) {
      setReview(false)
      showError(error.message)
      try {
        const disk = await config.read()
        if (disk.state !== snapshot.state || disk.version !== snapshot.version || disk.sourceDigest !== snapshot.sourceDigest) setConflict(disk)
      } catch (readError) { showError(error.message + ' · 重新读取失败 ' + readError.message) }
    } finally { setBusy(false) }
  }

  function locate(issue) {
    if (draft && issue.path && tab === 'form') { setFocus({ path: issue.path, resource: issue.resource }); return }
    setTab('yaml')
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      const lines = el.value.split('\n')
      const offset = lines.slice(0, (issue.line || 1) - 1).reduce((sum, line) => sum + line.length + 1, 0) + (issue.column || 1) - 1
      el.focus()
      el.setSelectionRange(offset, offset)
      el.scrollTop = Math.max(0, ((issue.line || 1) - 4) * 20)
    })
  }

  if (demoMode) return <div className="nw-page nw-config-page"><WorkspaceHead title="巡检配置" />
    <Alert color="yellow">DEMO 模式不支持修改配置</Alert></div>
  if (!snapshot) return <div className="nw-page nw-config-page">
    <WorkspaceHead title="巡检配置" />
    {notice ? <Alert color="red">{notice.text}
      <p>请先从引擎设置核对工作区路径。若没有可用快照，退出宿主并备份工作区和数据库，用已核对的 v3 清单修复 inventory.yaml，再重新打开宿主。</p>
      {recoveryPath && <code>{recoveryPath}</code>}
      <Button onClick={load}>重试</Button></Alert> : '正在读取配置…'}
  </div>
  const summary = validationSummary(validation)
  const needsReview = review && validation?.impact
  return <div className="nw-page nw-config-page" aria-busy={busy}>
    <WorkspaceHead title="巡检配置">
      <Group gap="xs" className="nw-editor-actions">
        {target?.startsWith('node/') && <Button size="xs" variant="subtle" onClick={onBack}>返回设备</Button>}
        {!needsReview && <>
          <Button size="xs" variant="default" disabled={busy || wizardOpen || !undo.current.length}
            leftSection={<IconArrowBackUp size={14} />} onClick={() => { redo.current.push(yamlText); change(undo.current.pop(), false) }}>撤销</Button>
          <Button size="xs" variant="default" disabled={busy || wizardOpen || !redo.current.length}
            leftSection={<IconArrowForwardUp size={14} />} onClick={() => { undo.current.push(yamlText); change(redo.current.pop(), false) }}>重做</Button>
          <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} onClick={load} disabled={busy || wizardOpen}>重新读取</Button>
          <Button size="xs" className="nw-primary" onClick={() => setReview(true)}
            disabled={busy || wizardOpen || !canSave(validation) || Boolean(conflict)}>查看变更</Button>
        </>}
      </Group>
    </WorkspaceHead>
    <div className="nw-config-status" role="status">
      <Badge color={summary.tone} variant="light">{validation ? summary.label : '校验中…'}</Badge>
      {wizardOpen ? <span>请先完成或取消当前操作</span> : dirty && <span>未保存</span>}
      {snapshot.state !== 'active' && <strong>正在使用最后可用版本 · {snapshot.error?.message || snapshot.state}</strong>}
      <details className="nw-config-meta">
        <summary>{snapshot.source === 'user' ? '工作区' : '插件示例'} · {shortConfigVersion(snapshot.version, 12)}</summary>
        <dl><dt>运行版本</dt><dd>{snapshot.version}</dd><dt>原文摘要</dt><dd>{snapshot.sourceDigest}</dd>
          <dt>路径</dt><dd>{snapshot.inventoryPath}</dd>
          <dt>数据源</dt><dd>{['prometheus', 'loki'].map(name => name + (snapshot.dataSources[name] ? ' 已配置' : ' 未配置')).join(' · ')}</dd></dl>
      </details>
    </div>
    {notice && <Alert color={notice.color} role="status">{notice.text}</Alert>}
    {conflict && <section className="nw-compare"><h3>运行版本或工作区原文已变化</h3>
      <p>原基线 {shortConfigVersion(snapshot.version, 12)} → 当前 {shortConfigVersion(conflict.version, 12)}。请核对手工修改与草稿。</p>
      <Changes original={snapshot.yaml} draft={conflict.yaml} />
      <Changes original={conflict.yaml} draft={yamlText} />
      <Button size="xs" onClick={() => {
        if (!window.confirm('以当前工作区为新基线继续，草稿可能覆盖手工改动。继续？')) return
        invalidate()
        setSnapshot(conflict)
      }}>保留草稿并重新核对</Button>
    </section>}
    {validation?.issues?.length > 0 && <Paper component="section" className="nw-config-validation" radius="lg">
      <h3>校验问题 {validation.issues.length}</h3>
      <ul>{validation.issues.map((issue, i) => <li key={i}><button type="button" disabled={wizardOpen} onClick={() => locate(issue)}>
        <code>{issue.path || (issue.line && '行 ' + issue.line)}</code> {issue.message}
      </button></li>)}</ul>
    </Paper>}
    {applied && !dirty && <div className="nw-after-save">
      {applied.targets.map(item => {
        const [module, ...parts] = item.key.split('/')
        const id = parts.join('/')
        return <Button key={item.key} variant="default" size="xs" onClick={async () => {
          const run = await onRun(module, id)
          if (run) setApplied(current => current === applied ? { ...current, runId: run.id } : current)
        }}>只读验证 {item.key}</Button>
      })}
      {activeRun && applied.runId === activeRun.id &&
        <span>巡检 #{activeRun.id} · {!activeRun.configVersion ? '版本待确认' : activeRun.configVersion === applied.version ? '版本一致' : '版本已变化'} · {activeRun.status}</span>}
      {applied.jobs.length > 0 && <Button variant="subtle" size="xs" onClick={onProtection}>查看数据保护，等待来源刷新</Button>}
    </div>}
    {needsReview && <Review validation={validation} original={snapshot.yaml} draft={yamlText} busy={busy}
      acknowledged={acknowledged} onToggle={key => setAcknowledged(list => list.includes(key) ? list.filter(v => v !== key) : [...list, key])}
      onBack={() => { setReview(false); setAcknowledged([]) }} onSave={save} />}
    <fieldset className="nw-config-body" hidden={Boolean(needsReview)} disabled={busy}>
      <div className="nw-config-toolbar" role="group" aria-label="配置编辑模式">
        <Button size="compact-sm" variant={tab === 'form' ? 'light' : 'subtle'} disabled={!draft} onClick={() => setTab('form')}>表单</Button>
        <Button size="compact-sm" variant={tab === 'yaml' ? 'light' : 'subtle'} disabled={wizardOpen} onClick={() => setTab('yaml')}>高级 YAML</Button>
        {!draft && lastParsed.current && <Button size="compact-xs" variant="default" onClick={() => change(lastParsed.current)}>回到上次可解析文本</Button>}
        {dirty && <Button size="compact-xs" variant="subtle" color="red" disabled={wizardOpen} onClick={load}>放弃全部草稿</Button>}
      </div>
      <div hidden={tab !== 'form' || !draft}>
        {draft && <ConfigWorkspace model={draft.model} evidence={evidence} onInspect={onInspect} forms={snapshot.providerForms}
          issues={validation?.issues || []} onEdit={edit} onWizardChange={setWizardOpen} focus={focus} onFocusHandled={clearFocus}
          capabilities={snapshot.capabilities} dataSources={snapshot.dataSources} />}
      </div>
      {(tab === 'yaml' || !draft) && <Advanced key={snapshot.sourceDigest} snapshot={snapshot} config={config} text={yamlText}
        inputRef={input} onChange={change} showError={showError} onNotice={inform}
        onAiDraft={onAiDraft} aiText={aiText} setAiText={setAiText}
        replace={text => {
          if (dirty && !window.confirm('用所选内容替换当前草稿？')) return false
          change(text)
          return true
        }} />}
    </fieldset>
  </div>
}
