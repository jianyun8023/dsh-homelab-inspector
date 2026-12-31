import * as React from 'react'
import { Button } from '@mantine/core'
import { IconArrowRight, IconChevronRight } from '@tabler/icons-react'
import { DeviceIcon } from './DeviceIcon.jsx'
import { Empty, InlineError, NoProjection, SectionTitle, StatusBadge, WorkspaceHead } from './shared.jsx'
import { formatTime } from '../utils.js'
import { freshnessLabel, statusLabel } from '../devices.js'

function nodeOf(overview, id) {
  return (overview?.nodes || []).find((node) => node.id === id)
}

function NodeStatus({ node }) {
  if (!node) return <StatusBadge status="unknown">不在投影中</StatusBadge>
  return <StatusBadge status={node.status}>{statusLabel(node.status)}{node.stale && ` · ${freshnessLabel(node)}`}</StatusBadge>
}

function CheckRow({ label, check }) {
  return <div className="nw-dns-check-row" data-check-label={label}>
    <span className="nw-dns-check-name">{label}</span>
    {check
      ? <><StatusBadge status={check.status} /><code title={check.checkId}>{check.message || '无检查说明'}</code></>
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

function DnsNodeCard({ node, entry, module, onSelect }) {
  // 多组件节点可能同时有其他巡检结果，只展示对应模块的证据。
  const result = entry?.detail?.latest?.find((item) => item.module === module)
  const checks = result?.checks || []
  const service = module === 'adguard-home'
  const labels = service ? ['上游 DNS', 'bootstrap', '重定向', 'dns 查询'] : ['mosdns', 'mosdns 监听', 'mosdns 上游', 'DHCP 下发']
  return <article className="nw-dns-compare-node" data-node={node.id}>
    <div className="nw-dns-compare-title">
      <DeviceIcon components={[module]} /><strong>{node.name}</strong><NodeStatus node={node} />
    </div>
    {(entry?.error || result?.error) && <div className="nw-dns-check-row" role="alert" aria-live="assertive">
      <span>{entry.error ? '详情读取失败' : '采集失败'}</span><em className="nw-error-text">{entry.error || result.error}</em>
    </div>}
    {labels.map((label) => <CheckRow key={label} label={label} check={checks.find((check) => check.label === label)} />)}
    {service && checks.filter((check) => check.label === '重定向规则').map((rule) => <CheckRow key={rule.checkId} label="重定向规则" check={rule} />)}
    {service && <ServiceSummary checks={checks} />}
    <footer>
      <small>{result ? `#${result.runId} · ${formatTime(result.observedAt)}` : '暂无巡检记录'}</small>
      <Button size="compact-sm" variant="subtle" rightSection={<IconChevronRight size={14} />}
        data-node-link={node.id} aria-label={`查看 ${node.name} 设备详情`} onClick={() => onSelect(node.id)}>设备详情</Button>
    </footer>
  </article>
}

export function DnsPage({ overview, inventory, inventoryError, details, loading, onSelect }) {
  const nodes = overview?.nodes || []
  const links = (inventory?.edges || []).filter((edge) => edge.kind === 'dns')
  const dnsNodes = nodes.filter((node) => node.components?.includes('adguard-home'))
  const openwrtNodes = nodes.filter((node) => node.components?.includes('openwrt'))
  return <div className="nw-page nw-dns-page">
    <WorkspaceHead title="DNS 解析" />
    {inventoryError && <InlineError className="nw-inline-error">inventory：{inventoryError}</InlineError>}
    <main className="nw-dns-main" aria-busy={!overview || loading}>
        {!overview && <NoProjection />}
        {overview && <>
        <section className="nw-dns-section">
          <SectionTitle title="登记的 DNS 链路">来自巡检配置</SectionTitle>
          {!links.length
            ? <Empty title="没有登记的 DNS 链路">inventory.edges 中没有 kind 为 dns 的边；请核对 inventory，不会据此推断实际链路状态。</Empty>
            : <div className="nw-dns-links" data-link-count={links.length}>
              {links.map((edge) => {
                const from = nodeOf(overview, edge.from)
                const to = nodeOf(overview, edge.to)
                return <div className="nw-dns-link" key={`${edge.from}->${edge.to}`} data-from={edge.from} data-to={edge.to}>
                  <span className="nw-dns-link-end"><DeviceIcon components={from?.components} /><strong>{from?.name || edge.from}</strong><NodeStatus node={from} /></span>
                  <span className="nw-dns-link-mid"><IconArrowRight size={15} /><small>{edge.label || 'dns'}</small></span>
                  <span className="nw-dns-link-end"><DeviceIcon components={to?.components} /><strong>{to?.name || edge.to}</strong><NodeStatus node={to} /></span>
                </div>
              })}
            </div>}
        </section>
        <section className="nw-dns-section">
          <SectionTitle title="实际采集对照">按最近一次巡检展示，不推断与登记链路一致</SectionTitle>
          {loading
            ? <Empty title="读取实采数据" state="loading">正在从 Collector 获取节点最新检查项。</Empty>
            : <div className="nw-dns-compare" data-dns-compare="true">
              <div className="nw-dns-compare-group">
                <small>AdGuard Home</small>
                {!dnsNodes.length
                  ? <Empty title="没有 adguard-home 节点">当前投影中没有绑定 adguard-home 组件的节点。</Empty>
                  : dnsNodes.map((node) => <DnsNodeCard key={node.id} module="adguard-home" onSelect={onSelect} node={node} entry={details?.[node.id]} />)}
              </div>
              <div className="nw-dns-compare-group">
                <small>OpenWrt · mosdns 与 DHCP</small>
                {!openwrtNodes.length
                  ? <Empty title="没有 OpenWrt 节点">当前投影中没有绑定 openwrt 模块的节点。</Empty>
                  : openwrtNodes.map((node) => <DnsNodeCard key={node.id} module="openwrt" onSelect={onSelect} node={node} entry={details?.[node.id]} />)}
              </div>
            </div>}
        </section>
        </>}
    </main>
  </div>
}
