import * as React from 'react'
import { Badge, Group, Paper, ThemeIcon } from '@mantine/core'
import { IconMapPin } from '@tabler/icons-react'
import { NodeList } from './shared.jsx'
import { groupNodesBySite } from '../sites.js'

export function SiteGroups({ nodes, sites, onSelect }) {
  const groups = groupNodesBySite(nodes, sites)
  return <div className="nw-site-grid" data-site-count={groups.length}>{groups.map((site) => <Paper component="section" className="nw-main-panel nw-site-card" radius="lg" key={site.id}
          data-site={site.id} data-nodes={site.nodes.length} data-ok={site.counts.ok} data-warn={site.counts.warn} data-fail={site.counts.fail} data-stale={site.counts.stale}>
        <header className="nw-site-head">
          <Group gap="sm" wrap="nowrap"><ThemeIcon size={38} radius="md" variant="light" color="cyan"><IconMapPin size={19} /></ThemeIcon>
            <div className="nw-site-title"><strong>{site.name}</strong><small>{site.nodes.length} 台设备</small></div></Group>
          <Group gap="xs" className="nw-site-counts">
            {site.counts.ok > 0 && <Badge color="green" variant="light">正常 {site.counts.ok}</Badge>}
            {site.counts.warn > 0 && <Badge color="yellow" variant="light">警告 {site.counts.warn}</Badge>}
            {site.counts.fail > 0 && <Badge color="red" variant="light">失败 {site.counts.fail}</Badge>}
            {site.counts.unknown > 0 && <Badge color="gray" variant="light">未知 {site.counts.unknown}</Badge>}
            {site.counts.unmonitored > 0 && <Badge color="gray" variant="light">未覆盖 {site.counts.unmonitored}</Badge>}
            {site.counts.stale > 0 && <Badge color="gray" variant="outline">过期或缺失 {site.counts.stale}</Badge>}
          </Group>
        </header>
        <NodeList nodes={site.nodes} onSelect={onSelect} empty="该站点暂无节点投影" />
      </Paper>)}</div>
}
