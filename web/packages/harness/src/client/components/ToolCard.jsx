import * as React from 'react'
import { TOOL_TITLES, readToolRecord } from '../tool-record.js'

export function ToolCard({ toolName, phase, block, useDisclosure, onOpen, inspect }) {
  const record = readToolRecord(phase, block)
  const { expanded: open, setExpanded: setOpen } = useDisclosure()
  const page = record.target ? 'node' : toolName.includes('storage') ? 'storage' : toolName === 'homelab_inventory' ? 'topology' : toolName === 'homelab_history' || toolName.startsWith('homelab_run_') ? 'time' : 'overview'
  return <article className="nw-tool-card" data-state={record.error ? 'error' : phase}>
    <header><strong>{TOOL_TITLES[toolName]}</strong><span role="status">{record.status}</span></header>
    {record.target && <p>{record.target}</p>}
    {record.nodes !== undefined && <p>{record.nodes} 个节点 · {record.anomalies ?? '未知'} 个未恢复异常{record.stale ? ` · ${record.stale} 个 STALE` : ''}</p>}
    {record.runId && <p>run #{record.runId}{toolName === 'homelab_run_check' ? ' · 尚未完成' : ' · 执行状态不代表设备健康'}</p>}
    {record.incomplete && <p className="nw-tool-warning">结果不完整{record.warnings.length ? '：' : ''}{record.warnings.join('；')}</p>}
    {!record.incomplete && record.warnings?.map((warning) => <p className="nw-tool-warning" key={warning}>{warning}</p>)}
    {record.checks?.length > 0 && <ul>{record.checks.slice(0, 6).map((check, index) => <li key={`${check.id}-${index}`}><code>{check.id}</code><span>{check.status || '未知'}</span></li>)}</ul>}
    {record.checks?.length > 6 && <small>其余 {record.checks.length - 6} 项见原始证据</small>}
    {record.evidence?.map((evidence, index) => <small className="nw-tool-evidence" key={index}>{evidence}</small>)}
    {phase === 'result' && <small>当次记录 · {record.at || new Date(block.time).toLocaleString()}{record.configVersion ? ` · config ${record.configVersion}` : ''}</small>}
    <footer>
      {phase === 'result' && <button type="button" onClick={() => onOpen(page, record.target)}>查看当前{PANEL_LABELS[page]}</button>}
      {record.raw && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>原始证据</button>}
      {inspect && <button type="button" onClick={inspect}>调用轨迹</button>}
    </footer>
    {open && record.raw && <pre>{record.raw}</pre>}
  </article>
}
const PANEL_LABELS = { node: '节点', storage: '硬盘', topology: '拓扑', time: '巡检历史', overview: '状态' }
