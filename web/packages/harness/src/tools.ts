// @ts-nocheck -- DSH defineTool currently exposes a schema-dependent generic surface.
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'homelab-readonly-tools'
export const inject = ['tools', 'homelab']

const output = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }]
}
const tool = (name, description, parameters, call) => defineTool({
  name, description, parameters, output, timeoutMs: 185_000,
  async execute(args, exec) { return JSON.stringify(await call(args, exec.signal)) }
})

export function apply(ctx) {
  const homelab = ctx.homelab
  ctx.tools.register(tool('homelab_overview', '读取全局健康投影、未恢复异常和运行队列。', {}, (_args, signal) => homelab.overview(signal)))
  ctx.tools.register(tool('homelab_inventory', '读取只读站点、节点、连线和巡检绑定。', {}, (_args, signal) => homelab.inventory(signal)))
  ctx.tools.register(tool('homelab_observability_context', '读取目标节点的一跳拓扑邻居、真实巡检异常和 Prometheus/Loki 显式标签映射；拓扑相邻不代表因果关系。', {
    target: { type: 'string', required: true, description: 'inventory 中的目标 id' }
  }, (args, signal) => homelab.observabilityContext(args, signal)))
  ctx.tools.register(tool('homelab_metrics_read', '读取目标已登记 selector 下的指标。默认 summary（最长 365 天）；raw 必须用时间、标签、step、数值范围和 limit 主动缩小。禁止任意 PromQL。', {
    target: { type: 'string', required: true, description: 'inventory 目标 id' },
    selector: { type: 'object', additionalProperties: true, required: true, description: '从 homelab_observability_context 原样选择一个 Prometheus selector' },
    metric: { type: 'string', required: true, description: '单个 Prometheus 指标名' },
    labels: { type: 'object', additionalProperties: true, description: '附加精确标签，不得覆盖 selector' },
    transform: { type: 'string', description: 'raw、rate 或 increase' },
    lookback: { type: 'string', description: 'rate/increase 回看窗口，1m 至 24h' },
    mode: { type: 'string', description: 'summary（默认）或 raw' },
    start: { type: 'string', required: true, description: 'RFC3339 起始时间' },
    end: { type: 'string', required: true, description: 'RFC3339 结束时间，最长 365 天' },
    step: { type: 'string', description: '查询步长，至少 15s；raw 应主动设置' },
    bucket: { type: 'string', description: 'auto、1h、1d 或 1w' },
    min: { type: 'number', description: '包含边界的最小值过滤' },
    max: { type: 'number', description: '包含边界的最大值过滤' },
    limit: { type: 'number', description: 'raw 返回点上限，最大 500' },
    order: { type: 'string', description: 'asc 或 desc' }
  }, (args, signal) => homelab.metricsRead(args, signal)))
  ctx.tools.register(tool('homelab_logs_read', '读取目标已登记 selector 下的日志。默认 trend（最长 30 天）；raw 最长 6 小时且必须用时间、标签或文本条件缩小。禁止任意 LogQL。', {
    target: { type: 'string', required: true, description: 'inventory 目标 id' },
    selector: { type: 'object', additionalProperties: true, required: true, description: '从 homelab_observability_context 原样选择一个 Loki selector' },
    labels: { type: 'object', additionalProperties: true, description: '附加精确标签，不得覆盖 selector' },
    contains: { type: 'string', description: '日志正文包含文本' },
    regex: { type: 'string', description: '日志正文 RE2 正则' },
    groupBy: { type: 'array', items: { type: 'string' }, description: 'trend 分组标签，最多 3 个' },
    mode: { type: 'string', description: 'trend（默认）或 raw' },
    start: { type: 'string', required: true, description: 'RFC3339 起始时间' },
    end: { type: 'string', required: true, description: 'RFC3339 结束时间' },
    bucket: { type: 'string', description: 'auto、1h、1d 或 1w' },
    limit: { type: 'number', description: 'raw 行数，默认 50、最大 200' },
    direction: { type: 'string', description: 'forward 或 backward' }
  }, (args, signal) => homelab.logsRead(args, signal)))
  ctx.tools.register(tool('homelab_target', '读取一个 inventory 目标的最新巡检详情。', {
    target: { type: 'string', required: true, description: 'inventory 中的目标 id' }
  }, (args, signal) => homelab.target(args, signal)))
  ctx.tools.register(tool('homelab_history', '读取最多 200 条、最多 365 天的巡检历史。', {
    module: { type: 'string' }, target: { type: 'string' },
    since: { type: 'string', description: 'RFC3339 起始时间' },
    end: { type: 'string', description: 'RFC3339 结束时间（默认当前时间）' },
    bucket: { type: 'string', description: 'auto、1h、1d 或 1w' },
    limit: { type: 'number' }
  }, (args, signal) => homelab.history(args, signal)))
  ctx.tools.register(tool('homelab_storage_overview', '读取 Scrutiny 磁盘清单、当前状态和指定周期温度历史；先用它取得 source 与磁盘 id。', {
    duration: { type: 'string', description: 'week、month、year 或 forever' }
  }, (args, signal) => homelab.storage(args, signal)))
  ctx.tools.register(tool('homelab_storage_read', '读取一块 Scrutiny 磁盘的长期 SMART 指标。默认 summary；raw 必须指定时间、字段，并按需设置数值范围与 limit。', {
    source: { type: 'string', required: true, description: 'homelab_storage_overview 返回的 source' },
    id: { type: 'string', required: true, description: 'homelab_storage_overview 返回的磁盘 id' },
    mode: { type: 'string', description: 'summary（默认）或 raw' },
    start: { type: 'string', required: true, description: 'RFC3339 起始时间' },
    end: { type: 'string', required: true, description: 'RFC3339 结束时间，最长 365 天' },
    fields: { type: 'array', items: { type: 'string' }, description: 'SMART 字段白名单。NVMe：dataUnitsRead/Written、percentageUsed、mediaErrors、unsafeShutdowns 等；ATA/SATA：sectorsRead/sectorsWritten（逻辑块计数，乘 logicalBlockSize 得字节数）、reallocatedSectors、pendingSectors、offlineUncorrectable、crcErrors、commandTimeouts；按磁盘 protocol 选择，选错协议字段会整体缺失' },
    ranges: { type: 'object', additionalProperties: true, description: '字段到 {min,max} 的包含边界过滤，多个条件为 AND' },
    bucket: { type: 'string', description: 'auto、1h、1d 或 1w' },
    limit: { type: 'number', description: 'raw 返回快照上限，最大 500' },
    order: { type: 'string', description: 'asc 或 desc' }
  }, (args, signal) => homelab.storageRead(args, signal)))
  ctx.tools.register(tool('homelab_run_check', '将一次只读全量、模块或目标巡检加入手动优先队列。', {
    module: { type: 'string' }, target: { type: 'string' }
  }, (args, signal) => homelab.run(args, signal)))
  ctx.tools.register(tool('homelab_run_status', '读取指定巡检的队列或执行状态；finished 只表示执行完成，健康结论需读取对应结果。', {
    id: { type: 'number', required: true, description: 'homelab_run_check 返回的运行 id' }
  }, (args, signal) => homelab.runStatus(args, signal)))
}
