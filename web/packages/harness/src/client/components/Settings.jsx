import * as React from 'react'
import { formatTime } from '../utils.js'

const STATE_LABELS = { ready: '就绪', starting: '启动中', disabled: '已禁用', failed: '启动失败' }

function formatInventory(inventory) {
  if (!inventory) return '未加载'
  return `${inventory.version}（${inventory.state || 'unknown'}；${inventory.digest.slice(0, 19)}…；节点 ${inventory.nodes} / 目标 ${inventory.targets} / 模块 ${inventory.modules}）`
}

function formatRun(run) {
  if (!run) return '尚未执行'
  const span = `${formatTime(run.startedAt)} → ${formatTime(run.finishedAt)}`
  return run.error ? `#${run.id} ${run.status}（${span}）；错误：${run.error}` : `#${run.id} ${run.status}（${span}）`
}

/**
 * 采集引擎只读状态。引擎随宿主插件启动，路径与调度由部署配置决定，
 * 设置页只展示 `homelab/engine-status` 返回的真实状态，不再保存连接地址。
 */
export function Settings({ engineStatus }) {
  const [state, setState] = React.useState({ loading: false, value: null, error: null })
  const refresh = React.useCallback(async () => {
    setState((previous) => ({ ...previous, loading: true, error: null }))
    try {
      setState({ loading: false, value: await engineStatus(), error: null })
    } catch (error) {
      setState({ loading: false, value: null, error })
    }
  }, [engineStatus])
  React.useEffect(() => { refresh() }, [refresh])
  const status = state.value
  return <section className="nw-settings">
    <h2>NestWatch 采集引擎</h2>
    <p>采集引擎作为 Harness 宿主插件启动，直接读取 inventory 并执行只读巡检脚本；此处只展示真实状态，不提供连接地址。</p>
    <div><button type="button" onClick={refresh} disabled={state.loading}>刷新状态</button></div>
    {state.loading && <p role="status" aria-live="polite">正在读取引擎状态…</p>}
    {state.error && <p role="alert" aria-live="assertive">读取引擎状态失败：{state.error.message}</p>}
    {status && <dl className="nw-settings-status">
      <dt>状态</dt><dd>{STATE_LABELS[status.state] || status.state}（{status.state}）</dd>
      <dt>仓库根目录</dt><dd>{status.repoRoot}</dd>
      <dt>数据目录</dt><dd>{status.dataDir}</dd>
      <dt>数据库</dt><dd>{status.databasePath}</dd>
      <dt>inventory</dt><dd>{status.inventoryPath}</dd>
      <dt>inventory 摘要</dt><dd>{formatInventory(status.inventory)}</dd>
      <dt>最近一次巡检</dt><dd>{formatRun(status.lastRun)}</dd>
      <dt>下次定时巡检</dt><dd title={status.nextScheduledAt || undefined}>{status.nextScheduledAt ? `${formatTime(status.nextScheduledAt)}（本地时间）` : '未排程'}</dd>
      <dt>引擎错误</dt><dd>{status.error || '无'}</dd>
    </dl>}
  </section>
}
