import * as React from 'react'
import { Badge, Group, Paper, ThemeIcon } from '@mantine/core'
import { IconMapPin } from '@tabler/icons-react'
import { Empty, NodeList, WorkspaceHead } from './shared.jsx'
import { groupNodesBySite } from '../sites.js'

export function SitesPage({ overview, inventory, selected, onSelect }) {
  const groups = React.useMemo(() => groupNodesBySite(overview?.nodes, inventory?.sites), [overview, inventory])
  return <div className="nw-page nw-sites-page">
    <WorkspaceHead title="站点概览" />
    {!overview
      ? <Paper component="section" className="nw-main-panel" radius="lg"><Empty title="读取站点投影" state="loading">正在从 Collector 获取节点状态；不会把未加载解释为没有站点。</Empty></Paper>
      : !groups.length
      ? <Paper component="section" className="nw-main-panel" radius="lg"><Empty title="没有可分组的节点">仅表示当前投影没有节点；请核对 Collector 与 inventory 状态，不会伪造站点正常。</Empty></Paper>
      : <div className="nw-site-grid" data-site-count={groups.length}>{groups.map((site) => <Paper component="section" className="nw-main-panel nw-site-card" radius="lg" key={site.id}
          data-site={site.id} data-nodes={site.nodes.length} data-ok={site.counts.ok} data-warn={site.counts.warn} data-fail={site.counts.fail} data-stale={site.counts.stale}>
        <header className="nw-site-head">
          <Group gap="sm" wrap="nowrap"><ThemeIcon size={38} radius="md" variant="light" color="cyan"><IconMapPin size={19} /></ThemeIcon>
            <div className="nw-site-title"><strong>{site.name}</strong><small>{site.nodes.length} 台设备</small></div></Group>
          <Group gap="xs" className="nw-site-counts">
            <Badge color="green" variant="light">正常 {site.counts.ok}</Badge>
            <Badge color="yellow" variant="light">警告 {site.counts.warn}</Badge>
            <Badge color="red" variant="light">失败 {site.counts.fail}</Badge>
            {site.counts.unknown > 0 && <Badge color="gray" variant="light">未知 {site.counts.unknown}</Badge>}
            {site.counts.unmonitored > 0 && <Badge color="gray" variant="light">未覆盖 {site.counts.unmonitored}</Badge>}
            {site.counts.stale > 0 && <Badge color="gray" variant="outline">过期 {site.counts.stale}</Badge>}
          </Group>
        </header>
        <NodeList nodes={site.nodes} selected={selected} onSelect={onSelect} empty="该站点暂无节点投影" />
      </Paper>)}</div>}
  </div>
}
