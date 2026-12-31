/**
 * Prometheus 指标导出（M11 落地，DESIGN.md §10.19）。
 *
 * ## 为什么需要这一层
 *
 * M6 给了 `provider.health()` / `provider.metricsSnapshot()` 两个**结构化**快照，
 * 但运维侧真正能直接接 Prometheus 的是**文本暴露格式**
 * （`text/plain; version=0.0.4`）。本模块把快照翻译成标准格式，
 * 让现成的 Prometheus / Grafana 不用为白板单独写 exporter。
 *
 * ## 口径
 *
 * - **只导出数值型字段**：`errorsReported` / `rejected` 这类分类计数
 *   会被展开成带 label 的多条（`whiteboard_error_total{category="sync",code="..."}`）。
 * - **counter 只能用 `_total` 结尾**，gauge 不带 `_total`：
 *   这是 Prometheus 的硬性命名约定，违反会被 lint 拒绝。
 * - **高基数要克制**：peerId 这种每房间都不同的值**只**出现在
 *   `*_info` 这类「一条一个标签值」的指标上，不参与聚合。
 * - **纯函数**：`renderPrometheusText()` 不读时钟、不读环境变量，
 *   同样的输入永远得到同样的输出 → 烟测可逐字断言。
 */

/** 指标类型 */
export type PrometheusMetricType = 'counter' | 'gauge'

/** 一条指标定义 */
export interface PrometheusMetric {
  /** 指标名（不含前缀） */
  name: string
  /** counter / gauge */
  type: PrometheusMetricType
  /** HELP 文本 */
  help: string
  /** 当前值 */
  value: number
  /** 标签 */
  labels?: Record<string, string>
}

export interface PrometheusExporterOptions {
  /** 指标名前缀（默认 `whiteboard`） */
  prefix?: string
  /** 附加在所有指标上的公共标签（例如 `room="xxx"`） */
  labels?: Record<string, string>
}

/** 转义标签值：反斜杠 / 双引号 / 换行 */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** 把指标定义渲染成 Prometheus 文本暴露格式 */
export function renderPrometheusText(metrics: readonly PrometheusMetric[], options: PrometheusExporterOptions = {}): string {
  const prefix = options.prefix ?? 'whiteboard'
  const common = options.labels ?? {}
  const lines: string[] = []
  // 同一名字的指标只输出一次 HELP / TYPE
  const types = new Map<string, PrometheusMetricType>()
  const helps = new Map<string, string>()
  const emitted = new Set<string>()
  for (const m of metrics) {
    if (!types.has(m.name)) {
      types.set(m.name, m.type)
      helps.set(m.name, m.help)
    }
  }
  for (const m of metrics) {
    const full = `${prefix}_${m.name}`
    // ⚠️ HELP/TYPE **每个指标名只能出现一次**：
    // Prometheus 的文本格式要求同名指标只声明一次类型，
    // 重复声明会被解析器判为「重复的 HELP/TYPE 行」而拒绝整个文本。
    // 同一个 name 的多条样本（不同 label）只能共用一行声明。
    if (emitted.has(m.name)) continue
    emitted.add(m.name)
    lines.push(`# HELP ${full} ${m.help}`)
    lines.push(`# TYPE ${full} ${m.type}`)
  }
  for (const m of metrics) {
    const full = `${prefix}_${m.name}`
    const labels = { ...common, ...(m.labels ?? {}) }
    const labelText = Object.keys(labels)
      .filter((k) => labels[k] !== undefined && labels[k] !== '')
      .map((k) => `${k}="${escapeLabelValue(String(labels[k]))}"`)
      .join(',')
    const value = Number.isFinite(m.value) ? m.value : 0
    lines.push(labelText.length > 0 ? `${full}{${labelText}} ${value}` : `${full} ${value}`)
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

/** counter 指标构造助手 */
function counter(name: string, help: string, value: number, labels?: Record<string, string>): PrometheusMetric {
  return { name, type: 'counter', help, value, labels }
}

/** gauge 指标构造助手 */
function gauge(name: string, help: string, value: number, labels?: Record<string, string>): PrometheusMetric {
  return { name, type: 'gauge', help, value, labels }
}

/**
 * 从 provider 采集指标定义。
 *
 * @param provider 任意具有 `metricsSnapshot()` / `health()` / `relays` 的对象
 */
export function collectProviderMetrics(provider: any, options: PrometheusExporterOptions = {}): PrometheusMetric[] {
  const out: PrometheusMetric[] = []
  const m: any = provider?.metricsSnapshot?.() ?? {}
  const h: any = provider?.health?.() ?? {}

  // ---- counter：累计量 ----
  const counters: Array<[string, string, string]> = [
    ['publish_errors_total', '发布失败次数', 'publishErrors'],
    ['stream_errors_total', '流异常次数', 'streamErrors'],
    ['applied_updates_total', '收到的 CRDT 增量条数', 'appliedUpdates'],
    ['anti_entropy_runs_total', 'anti-entropy 执行轮次', 'antiEntropyRuns'],
    ['anti_entropy_repairs_total', 'anti-entropy 补回差量次数', 'antiEntropyRepairs'],
    ['anti_entropy_pushes_total', 'anti-entropy 补推差量次数', 'antiEntropyPushes'],
    ['anti_entropy_errors_total', 'anti-entropy 错误次数', 'antiEntropyErrors'],
    ['peer_syncs_total', '主动同步成功次数', 'peerSyncs'],
    ['peer_sync_errors_total', '主动同步失败次数', 'peerSyncErrors'],
    ['awareness_exchanges_total', 'awareness 全量交换次数', 'awarenessExchanges'],
    ['bulk_transfers_sent_total', 'bulk 分片传输发送次数', 'bulkTransfersSent'],
    ['bulk_chunks_sent_total', 'bulk 分片发送的分片总数', 'bulkChunksSent'],
    ['bulk_chunks_received_total', 'bulk 分片接收的分片总数', 'bulkChunksReceived'],
    ['bulk_transfers_received_total', 'bulk 分片传输接收次数', 'bulkTransfersReceived'],
    ['bulk_rejected_total', '畸形 bulk 帧被拒次数', 'bulkRejected'],
    ['element_limit_exceeded_total', '元素数超限次数', 'elementLimitExceeded'],
    ['path_points_exceeded_total', '路径点数超限次数', 'pathPointsExceeded'],
    ['peer_limit_exceeded_total', '房间人数超限次数', 'peerLimitExceeded'],
    ['manifest_rejections_total', '房间清单不兼容被拒次数', 'manifestRejections'],
    ['quota_violations_total', '远端违反房间配额被断连次数', 'quotaViolations'],
    ['relay_failovers_total', 'relay 故障转移次数', 'relayFailovers'],
    ['relay_dial_failures_total', 'relay 拨号失败次数', 'relayDialFailures'],
    ['stale_peers_disconnected_total', '僵尸对端被清理次数', 'stalePeersDisconnected'],
    ['stale_connections_closed_total', '僵尸清理时断开的连接条数', 'staleConnectionsClosed'],
    ['heartbeats_sent_total', '心跳探测成功次数', 'heartbeatsSent'],
    ['heartbeat_timeouts_total', '心跳探测失败次数', 'heartbeatTimeouts'],
    ['local_edits_while_offline_total', '断线期间的本地编辑次数', 'localEditsWhileOffline'],
    ['catch_up_runs_total', '追平同步成功次数', 'catchUpRuns'],
    ['catch_up_failures_total', '追平同步失败次数', 'catchUpFailures'],
    ['peer_probes_total', '主动存活性探测次数', 'peerProbes'],
    ['peer_probe_failures_total', '主动存活性探测失败次数', 'peerProbeFailures'],
    ['peer_probes_rescued_total', '探测成功而免于清理的对端数', 'peerProbesRescued'],
    ['version_negotiations_total', '协议版本协商次数', 'versionNegotiations'],
    ['version_incompatibilities_total', '协议版本不兼容次数', 'versionIncompatibilities'],
  ]
  for (const [name, help, key] of counters) {
    if (typeof m[key] === 'number') out.push(counter(name, help, m[key]))
  }

  // ---- 带 label 的分类计数 ----
  const errorCounts: any = m.errorsReported ?? {}
  for (const [category, value] of Object.entries(errorCounts)) {
    if (typeof value === 'number' && value > 0) {
      out.push(counter('error_total', '按分类统计的错误上报次数', value, { category }))
    }
  }
  const rejected: any = m.rejected ?? {}
  for (const [reason, value] of Object.entries(rejected)) {
    if (typeof value === 'number' && value > 0) {
      out.push(counter('guard_rejected_total', '按原因统计的守卫拒绝次数', value, { reason }))
    }
  }

  // ---- gauge：房间与连接状态 ----
  if (typeof h.elements === 'number') out.push(gauge('room_elements', '房间内元素数', h.elements))
  if (typeof h.peers === 'number') out.push(gauge('room_peers', '房间内 peer 数', h.peers))
  if (typeof h.maxElementCount === 'number') out.push(gauge('room_max_elements', '房间元素数上限', h.maxElementCount))
  if (typeof h.maxPathPoints === 'number') out.push(gauge('room_max_path_points', '单条路径点数上限', h.maxPathPoints))
  if (typeof h.peerLimitExceeded === 'number') {
    out.push(gauge('room_peer_limit_exceeded', '房间人数是否超限（1/0）', h.peerLimitExceeded > 0 ? 1 : 0))
  }
  const resilience: any = h.resilience ?? {}
  if (typeof resilience.trackedPeers === 'number') {
    out.push(gauge('tracked_peers', '活动跟踪表中的对端数', resilience.trackedPeers))
  }
  if (typeof resilience.stalePeers === 'number') {
    out.push(gauge('stale_peers', '静默超时的对端数（僵尸候选）', resilience.stalePeers))
  }
  if (typeof resilience.pendingLocalEdits === 'number') {
    out.push(gauge('pending_local_edits', '断线期间尚未追平的本地编辑条数', resilience.pendingLocalEdits))
  }
  const relays: any = resilience.relays ?? {}
  if (typeof relays.size === 'number') out.push(gauge('relay_pool_size', 'relay 候选总数', relays.size))
  if (typeof relays.healthy === 'number') out.push(gauge('relay_pool_healthy', '健康 relay 数', relays.healthy))
  if (typeof relays.degraded === 'number') out.push(gauge('relay_pool_degraded', '降级 relay 数', relays.degraded))
  if (typeof relays.down === 'number') out.push(gauge('relay_pool_down', '冷却中的 relay 数', relays.down))

  // ---- relay 逐个状态（带 relay 标签） ----
  const entries: any[] = provider?.relays?.entries?.() ?? []
  for (const e of entries) {
    if (typeof e?.id !== 'string') continue
    out.push(gauge('relay_up', 'relay 是否可用（1/0）', e.state === 'down' ? 0 : 1, { relay: e.id }))
    out.push(counter('relay_failures_total', 'relay 拨号失败次数（按 relay）', e.failures ?? 0, { relay: e.id }))
    out.push(counter('relay_successes_total', 'relay 拨号成功次数（按 relay）', e.successes ?? 0, { relay: e.id }))
    out.push(counter('relay_failovers_total', '从该 relay 切走的次数', e.failovers ?? 0, { relay: e.id }))
  }
  if (typeof relays.current === 'string' && relays.current.length > 0) {
    out.push(gauge('relay_current', '当前选中的 relay 是否就是它（1/0）', 1, { relay: relays.current }))
  }

  // ---- provider 状态（one-hot） ----
  const state: string = provider?.statusSnapshot?.()?.state ?? 'unknown'
  for (const s of ['offline', 'connecting', 'connected', 'reconnecting', 'degraded', 'failed', 'unknown']) {
    out.push(gauge('provider_status', 'provider 连接状态（one-hot）', s === state ? 1 : 0, { state: s }))
  }

  // ---- 协议版本（info 型；peerId 高基数，只做信息暴露） ----
  const versions: any = provider?.versions?.snapshot?.() ?? {}
  for (const [peer, version] of Object.entries(versions.versions ?? {})) {
    out.push(gauge('protocol_version_info', '与该 peer 协商出的协议版本', 1, { peer, version: String(version) }))
  }
  for (const peer of versions.incompatiblePeers ?? []) {
    out.push(gauge('protocol_version_incompatible_info', '与该 peer 协议版本不兼容', 1, { peer }))
  }
  return out
}

/** Prometheus exporter：给 HTTP 服务直接用的最小封装 */
export interface PrometheusExporter {
  /** 输出一份完整的文本暴露格式 */
  scrape(): string
  /** 指标定义（便于测试与自检） */
  collect(): PrometheusMetric[]
}

/** 创建一个 Prometheus exporter */
export function createPrometheusExporter(provider: any, options: PrometheusExporterOptions = {}): PrometheusExporter {
  return {
    collect: () => collectProviderMetrics(provider, options),
    scrape: () => renderPrometheusText(collectProviderMetrics(provider, options), options),
  }
}
