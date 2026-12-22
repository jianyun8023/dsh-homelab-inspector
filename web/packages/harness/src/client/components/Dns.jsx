import * as React from 'react'
import { Badge, Button, Paper } from '@mantine/core'
import { IconArrowRight, IconShieldLock } from '@tabler/icons-react'
import { Empty, InlineError, NoProjection, WorkspaceHead } from './shared.jsx'
import { statusColor } from '../utils.js'
import { DEVICE_STATUS, freshnessLabel } from '../devices.js'

function nodeOf(overview, id) {
  return (overview?.nodes || []).find((node) => node.id === id)
}

function NodeStatus({ node }) {
  if (!node) return <Badge size="xs" color="gray" variant="outline">不在投影中</Badge>
  return <Badge size="xs" color={statusColor(node.status)} variant="light">{DEVICE_STATUS[node.status] || '未知'}{node.stale && ` · ${freshnessLabel(node)}`}</Badge>
}

function latestResultOf(entry) {
  return (entry?.detail?.latest || []).find((item) => Array.isArray(item.checks) && item.checks.length)
}

function checksOf(entry) {
  return latestResultOf(entry)?.checks || []
}

function collectionErrorOf(entry) {
  if (!entry) return null
  if (entry.error) return `详情读取失败：${entry.error}`
  const result = latestResultOf(entry)
  if (result?.error) return `采集失败：${result.error}`
  return null
}

function CheckRow({ label, check }) {
  return <div className="nw-dns-check-row" data-check-label={label}>
    <span className="nw-dns-check-name">{label}</span>
    {check
      ? <><Badge size="xs" color={statusColor(check.status)} variant="light">{DEVICE_STATUS[check.status] || check.status}</Badge><code>{check.message || '无 message'}</code></>
      : <em>未采集</em>}
  </div>
}

function ServiceSummary({ checks }) {
  const parts = ['adguard', '监听 53', 'web 管理']
    .map((label) => checks.find((check) => check.label === label)?.message)
    .filter(Boolean)
  if (!parts.length) return null
  return <div className="nw-dns-check-row" data-check-label="服务摘要">
    <span className="nw-dns-check-name">服务摘要</span>
    <em>{parts.join(' · ')}</em>
  </div>
}

function DnsNodeCard({ overview, node, entry }) {
  const checks = checksOf(entry)
  const error = collectionErrorOf(entry)
  const rewrites = checks.filter((check) => check.label === '重定向规则')
  return <div className="nw-dns-compare-node" data-node={node.id}>
    <div className="nw-dns-compare-title"><strong>{node.name}</strong><NodeStatus node={nodeOf(overview, node.id) || node} /></div>
    {error && <div className="nw-dns-check-row" role="alert" aria-live="assertive"><span className="nw-dns-check-name">采集状态</span><em className="nw-error-text">{error}</em></div>}
    <CheckRow label="上游 DNS" check={checks.find((check) => check.label === '上游 DNS')} />
    <CheckRow label="bootstrap" check={checks.find((check) => check.label === 'bootstrap')} />
    <CheckRow label="重定向" check={checks.find((check) => check.label === '重定向')} />
    {rewrites.map((rule) => <CheckRow key={rule.checkId} label="重定向规则" check={rule} />)}
    <CheckRow label="dns 查询" check={checks.find((check) => check.label === 'dns 查询')} />
    <ServiceSummary checks={checks} />
  </div>
}

function OpenwrtNodeCard({ overview, node, entry }) {
  const checks = checksOf(entry)
  const error = collectionErrorOf(entry)
  return <div className="nw-dns-compare-node" data-node={node.id}>
    <div className="nw-dns-compare-title"><strong>{node.name}</strong><NodeStatus node={nodeOf(overview, node.id) || node} /></div>
    {error && <div className="nw-dns-check-row" role="alert" aria-live="assertive"><span className="nw-dns-check-name">采集状态</span><em className="nw-error-text">{error}</em></div>}
    <CheckRow label="mosdns" check={checks.find((check) => check.label === 'mosdns')} />
    <CheckRow label="mosdns 监听" check={checks.find((check) => check.label === 'mosdns 监听')} />
    <CheckRow label="mosdns 上游" check={checks.find((check) => check.label === 'mosdns 上游')} />
    <CheckRow label="DHCP 下发" check={checks.find((check) => check.label === 'DHCP 下发')} />
  </div>
}

export function DnsPage({ overview, inventory, inventoryError, details, loading }) {
  const nodes = overview?.nodes || []
  const links = (inventory?.edges || []).filter((edge) => edge.kind === 'dns')
  const dnsNodes = nodes.filter((node) => node.components?.includes('adguard-home'))
  const openwrtNodes = nodes.filter((node) => node.components?.includes('openwrt'))
  const primary = dnsNodes[0]
  const primaryEntry = primary ? details?.[primary.id] : null
  const primaryChecks = checksOf(primaryEntry)
  return <div className="nw-page nw-dns-page">
    <WorkspaceHead eyebrow="DNS / CLIENT RESOLUTION" title="DNS" sub="客户端到公共加密上游的实采解析链路。"><Badge color="gray" variant="light">登记与实采分开展示</Badge></WorkspaceHead>
    {inventoryError && <InlineError className="nw-inline-error">inventory：{inventoryError}</InlineError>}
    <div className="nw-dns-grid" aria-busy={!overview || loading}>
      <Paper component="main" className="nw-main-panel nw-dns-main" radius="lg">
        {!overview && <NoProjection />}
        {overview && <>
        <section className="nw-dns-section">
          <div className="nw-section-title"><h3>登记的 DNS 链路</h3><span>来自 inventory 的登记关系，不代表实采结果</span></div>
          {!links.length
            ? <Empty title="没有登记的 DNS 链路">inventory.edges 中没有 kind 为 dns 的边；请核对 inventory，不会据此推断实际链路状态。</Empty>
            : <div className="nw-dns-links" data-link-count={links.length}>
              {links.map((edge) => {
                const from = nodeOf(overview, edge.from)
                const to = nodeOf(overview, edge.to)
                return <div className="nw-dns-link" key={`${edge.from}->${edge.to}`} data-from={edge.from} data-to={edge.to}>
                  <span className="nw-dns-link-end"><strong>{from?.name || edge.from}</strong><NodeStatus node={from} /></span>
                  <span className="nw-dns-link-mid"><IconArrowRight size={15} /><small>{edge.label || 'dns'}</small></span>
                  <span className="nw-dns-link-end"><strong>{to?.name || edge.to}</strong><NodeStatus node={to} /></span>
                  <Badge size="xs" color="gray" variant="outline">登记关系</Badge>
                </div>
              })}
            </div>}
        </section>
        <section className="nw-dns-section">
          <div className="nw-section-title"><h3>实际采集对照</h3><span>来自各节点最近一次巡检的检查项；与登记关系相互独立，不做一致性推断</span></div>
          {loading
            ? <Empty title="读取实采数据" state="loading">正在从 Collector 获取节点最新检查项。</Empty>
            : <div className="nw-dns-compare" data-dns-compare="true">
              <div className="nw-dns-compare-group">
                <small>DNS 服务节点（adguard-home 组件）</small>
                {!dnsNodes.length
                  ? <Empty title="没有 adguard-home 节点">当前投影中没有绑定 adguard-home 组件的节点。</Empty>
                  : dnsNodes.map((node) => <DnsNodeCard key={node.id} overview={overview} node={node} entry={details?.[node.id]} />)}
              </div>
              <div className="nw-dns-compare-group">
                <small>OpenWrt 节点（mosdns 与 DHCP 下发）</small>
                {!openwrtNodes.length
                  ? <Empty title="没有 OpenWrt 节点">当前投影中没有绑定 openwrt 模块的节点。</Empty>
                  : openwrtNodes.map((node) => <OpenwrtNodeCard key={node.id} overview={overview} node={node} entry={details?.[node.id]} />)}
              </div>
            </div>}
        </section>
        </>}
      </Paper>
      <Paper component="aside" className="nw-context-panel nw-dns-side" radius="lg">
        <header><div><small>DNS MODULE</small><h2>{primary?.name || 'AdGuard Home 节点健康'}</h2></div>{primary && <NodeStatus node={primary} />}</header>
        {!overview
          ? <NoProjection />
          : !primary
          ? <Empty title="未绑定 adguard-home">inventory 中没有节点绑定 adguard-home 组件，无法展示健康卡。</Empty>
          : loading
            ? <Empty title="读取节点详情" state="loading">正在从 Collector 获取 adguard-home 最新检查项。</Empty>
            : primaryEntry?.error
              ? <InlineError className="nw-inline-error">详情读取失败：{primaryEntry.error}</InlineError>
              : !primaryChecks.length
                ? <Empty title="无有效检查项">该节点还没有可展示的 adguard-home 巡检结果。</Empty>
                : <div className="nw-checks nw-dns-health">{primaryChecks.map((check) => <Paper className={`nw-check status-${check.status}`} key={check.checkId} radius="md"><Badge size="xs" color={statusColor(check.status)} variant="light">{DEVICE_STATUS[check.status] || check.status}</Badge><span><strong>{check.label}</strong><small>{check.message}</small><code>{check.checkId}</code></span></Paper>)}</div>}
        <div className="nw-dns-control">
          <Button fullWidth disabled leftSection={<IconShieldLock size={17} />}>管理重定向规则</Button>
          <small>写操作未授权，见 AGENTS.md P1；此入口仅为预留，无任何实际功能。</small>
        </div>
      </Paper>
    </div>
  </div>
}
