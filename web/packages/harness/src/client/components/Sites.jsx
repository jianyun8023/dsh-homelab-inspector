import * as React from 'react'
import { Group, Paper } from '@mantine/core'
import { DEVICE_STATUS } from '../devices.js'
import { NodeList, StatusBadge } from './shared.jsx'
import { groupNodesBySite } from '../sites.js'

export function SiteGroups({ nodes, sites, onSelect }) {
  const groups = groupNodesBySite(nodes, sites)
  return <div className="nw-site-grid" data-site-count={groups.length}>{groups.map((site) => <Paper component="section" className="nw-main-panel nw-site-card" radius="lg" key={site.id}
          data-site={site.id} data-nodes={site.nodes.length} data-ok={site.counts.ok} data-warn={site.counts.warn} data-fail={site.counts.fail} data-stale={site.counts.stale}>
        <header className="nw-site-head">
          <div className="nw-site-title"><strong>{site.name}</strong><small>{site.nodes.length} 台设备</small></div>
          <Group gap="xs" className="nw-site-counts">
            {Object.entries({ ...DEVICE_STATUS, stale: '过期或缺失' }).map(([status, label]) => site.counts[status] > 0 &&
              <StatusBadge key={status} status={status}>{label} {site.counts[status]}</StatusBadge>)}
          </Group>
        </header>
        <NodeList nodes={site.nodes} onSelect={onSelect} empty="该站点暂无节点投影" />
      </Paper>)}</div>
}
