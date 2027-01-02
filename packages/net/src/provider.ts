/**
 * Yjs ↔ libp2p 的桥接层（对外唯一入口）。
 *
 * 本文件是 tools/smoke/provider-smoke.mjs（实测 9/9 PASS）的 TypeScript 版，
 * 该脚本的实测输出见 docs/DESIGN.md 附录 A.2。
 *
 * 同步模型（DESIGN.md §3）：
 *   1. 入房 / 重连 → /whiteboard/sync/1.0.0 交换 state vector 拉差量（**双向**）
 *   2. 实时      → GossipSub topic 广播增量
 *   3. 兜底      → 30s anti-entropy（**M1 已实现**）
 *
 * M1 落地内容：
 *   - 鉴权：RoomGuard 做「公钥 ↔ from 同源」一致性校验 + 可选白名单（DESIGN.md §9.3）
 *   - 限流：按发布者计数的令牌桶 + 体积上限（DESIGN.md §9.4）
 *   - 指标：扩展 ProviderMetrics，拒绝原因分类计数
 *   - anti-entropy：每 30s 与 mesh 内 peer 比对 state vector 并补差量
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import {
  FrameReader,
  encodeFrame,
  toBytes,
  readSyncFrame,
  readSyncStep1StateVector,
  stateVectorEquals,
  encodeStep1,
  SYNC_MESSAGE,
  ORIGIN,
  MAX_UPDATE_BYTES,
  ANTI_ENTROPY_INTERVAL_MS,
  AWARENESS_REFRESH_INTERVAL_MS,
  BulkAssembler,
  BULK_CHUNK_BYTES,
  BULK_THRESHOLD_BYTES,
  encodeBulkChunk,
  isBulkFrame,
  decodeBulkFrame,
  splitIntoChunks,
  countElements,
  countOversizedPaths,
  pathPointsStats,
  MAX_ELEMENT_COUNT,
  MAX_PATH_POINTS,
  MANIFEST_PROTOCOL,
  VERSION_PROTOCOL,
  describeVersionRejection,
  checkManifestCompatibility,
  parseRoomManifest,
  parseRoomManifestEnvelope,
  serializeRoomManifest,
  serializeSignedRoomManifest,
  signRoomManifest,
  type ManifestCompatibility,
  type ManifestRejectionCode,
  type RoomManifest,
  type SignedRoomManifest,
  type Locale,
  type Origin,
} from '@libp2p-whiteboard/core'
import { RoomGuard, type GuardOptions, type GuardRejectReason } from './guard.js'
import { applyAwarenessKeepAlive } from './awareness.js'
import {
  emptyErrorCounts,
  type ErrorReporter,
  type ProviderErrorCategory,
  type ProviderErrorEvent,
} from './errors.js'
import {
  ConnectionStatusTracker,
  backoffDelay,
  describeProviderError,
  type ConnectionState,
  type ConnectionStatus,
  type StatusCoverage,
  type StatusListener,
  type StatusSegment,
  type StatusSample,
} from './status.js'
import {
  collectTopology,
  detectRoomSplit,
  TopologyTimeline,
  type RoomSplitReport,
  type TopologySample,
} from './topology.js'
import { ConnectionSweeper, RelayPool } from './resilience.js'
import { SlowPeerTracker } from './slow-peers.js'
import { VersionNegotiator } from './version.js'
import { multiaddr } from '@multiformats/multiaddr'

export const SYNC_PROTOCOL = '/whiteboard/sync/1.0.0'
export const AWARE_PROTOCOL = '/whiteboard/awareness/1.0.0'

export interface ProviderMetrics {
  /** 发布失败（含 NoPeersSubscribedToTopic） */
  publishErrors: number
  /** 流异常（对端重置/关闭） */
  streamErrors: number
  /** 收到的增量条数 */
  appliedUpdates: number
  /** anti-entropy 执行轮次 */
  antiEntropyRuns: number
  /** anti-entropy 从对端补回的差量次数（本地 state vector 发生变化） */
  antiEntropyRepairs: number
  /** anti-entropy 向对端补推差量的次数 */
  antiEntropyPushes: number
  /** anti-entropy 中的错误次数 */
  antiEntropyErrors: number
  /** 主动同步（入房 / 重连）成功完成的 peer 数 */
  peerSyncs: number
  /** 主动同步失败的次数 */
  peerSyncErrors: number
  /** 主动与对端交换全量 awareness 的次数 */
  awarenessExchanges: number
  /** awareness 兜底刷新（provider 定时器）的执行轮数 */
  awarenessRefreshRuns: number
  /** awareness 兜底刷新里**失败**的对端数（对端数 - 成功数） */
  awarenessRefreshErrors: number
  /** 因守卫拒绝的消息条数（按原因分类） */
  rejected: Record<GuardRejectReason, number>
  /** 走 bulk 分片通道发出的传输次数 */
  bulkTransfersSent: number
  /** 走 bulk 分片通道发出的分片总数 */
  bulkChunksSent: number
  /** 收到的 bulk 分片总数 */
  bulkChunksReceived: number
  /** 收到的 bulk 传输中重组完成的次数 */
  bulkTransfersReceived: number
  /** 因超出字节上限被丢弃的 bulk 传输次数 */
  bulkRejected: number
  /** 按分类计数的错误条数（错误上报通道，详见 errors.ts） */
  errorsReported: Record<ProviderErrorCategory, number>
  /** 远端写入导致元素数超出配额的事件次数（只告警、不丢弃，详见 limits.ts） */
  elementLimitExceeded: number
  /** 远端写入导致路径点数超出配额的事件次数（只告警、不丢弃，详见 limits.ts） */
  pathPointsExceeded: number
  /** 房间人数超限的事件次数（M8；只告警不踢人） */
  peerLimitExceeded: number
  /** 因房间清单不兼容而被拒绝的 peer 数（M9） */
  manifestRejections: number
  /** 因违反房间清单配额而被断连的发布者数（M9；数据保留不丢弃） */
  quotaViolations: number
  /** relay 故障转移次数（M10；切换到另一个 relay 的次数） */
  relayFailovers: number
  /** relay 拨号失败次数（M10） */
  relayDialFailures: number
  /** 被判定为僵尸/慢节点并清理的连接数（M10） */
  stalePeersDisconnected: number
  /** 僵尸清理时**真正断开**的连接条数（M10） */
  staleConnectionsClosed: number
  /** 心跳探测成功次数（M10） */
  heartbeatsSent: number
  /** 心跳探测失败次数（M10） */
  heartbeatTimeouts: number
  /** 断线（房内无 peer）期间发生的本地编辑次数（M10） */
  localEditsWhileOffline: number
  /** 追平（catch-up）同步成功完成的次数（M10） */
  catchUpRuns: number
  /** 追平同步失败的次数（M10） */
  catchUpFailures: number
  /** 主动存活性探测（provider 层 sync 往返）的次数（M10） */
  peerProbes: number
  /** 主动存活性探测判定「对端已死」的次数（M10） */
  peerProbeFailures: number
  /** 因为探测成功而**免于**被清理的对端数（M10；安静房间里的健康对端） */
  peerProbesRescued: number
  /** 协议版本协商次数（M11） */
  versionNegotiations: number
  /** 协议版本不兼容（无共同版本）的次数（M11） */
  versionIncompatibilities: number
  /** 当前被判定为慢节点的对端数（M12；只观测不处置） */
  slowPeersDetected: number
  /** 因清单签名校验失败而被拒绝的次数（M12） */
  manifestSignatureFailures: number
  /** 疑似房间分裂的检测次数（M12；只观测不断连） */
  roomSplitDetected: number
  /** 拓扑采样次数（M12） */
  topologySamples: number
}

export interface ProviderOptions extends GuardOptions {
  /** GossipSub 主 topic */
  topic: string
  /** 同步超时（毫秒） */
  syncTimeoutMs?: number
  /** anti-entropy 间隔（毫秒），默认 core 常量 30s；传 0 表示关闭 */
  antiEntropyIntervalMs?: number
  /** 单次 anti-entropy 的 peer 超时（毫秒），默认取 syncTimeoutMs */
  antiEntropyTimeoutMs?: number
  /** 入房后自动同步的首轮延迟（毫秒）：等 GossipSub 把订阅关系传播出去 */
  initialSyncDelayMs?: number
  /** 入房后自动同步的最大尝试轮数 */
  initialSyncAttempts?: number
  /** 入房后自动同步每轮之间的递增退避基数（毫秒） */
  initialSyncBackoffMs?: number
  /** 是否在同步差量的同时交换全量 awareness（默认开） */
  awarenessExchange?: boolean
  /**
   * awareness 兜底刷新的间隔（毫秒），默认 10s；传 0 表示关闭。
   *
   * 每轮会做两件事（见 `refreshAwareness`）：
   *   1. 把本地 awareness 重新 publish 一次（幂等续期），并把本地 clock 往前推一格；
   *   2. 与房间内已知 peer 逐个做一次**全量** awareness 交换（点对点流，不依赖 gossipsub）。
   */
  awarenessRefreshIntervalMs?: number
  /** 单次 awareness 全量交换的超时（毫秒），默认 min(syncTimeoutMs, 5s) */
  awarenessExchangeTimeoutMs?: number
  /** 错误上报回调：Provider 每次出错都会调一次（默认不回调 = 保持静默） */
  onError?: ErrorReporter
  /** 元素数配额（默认 `MAX_ELEMENT_COUNT` = 20 万）；传 0 或负数 = 不限制 */
  maxElementCount?: number
  /**
   * 单条路径点数配额（默认 `MAX_PATH_POINTS` = 2 万**点**）。
   * 传 0 或负数 = 不限制。
   */
  maxPathPoints?: number
  /**
   * 连接状态变化回调（M7 落地）。
   *
   * 传了就订阅；不传则状态仍然内部维护（`provider.status()` 可读），
   * 只是没有推送。**回调抛异常不会影响 Provider 主流程。**
   */
  onStatus?: StatusListener
  /**
   * 运行期自动重连的最大尝试次数（M7 落地）。
   *
   * 0 或负数 = **关闭自动重连**（默认关闭，保持 M1–M6 的既有行为不变）。
   */
  reconnectMaxAttempts?: number
  /** 自动重连的退避基数（毫秒），默认 1000 */
  reconnectBaseDelayMs?: number
  /** 自动重连的退避上限（毫秒），默认 30_000 */
  reconnectMaxDelayMs?: number
  /**
   * 房间人数上限（M8 落地）。
   *
   * `0` 或负数 = **不限制**（默认，保持既有行为不变）。
   * 超过上限时只**计数与上报**，不踢人、不丢数据 ——
   * 真正的准入拒绝在 M9 的房间清单里做（那里才有版本协商的上下文）。
   */
  maxPeers?: number
  /**
   * 房间清单（M9 落地）。
   *
   * 传了就意味着「本节点加入了带清单的房间」：
   * - 入房前先与对端交换清单，**不兼容就明确拒绝**（断连 + 报错 + 状态转 failed）；
   * - 清单里的配额是**房间级契约**，远端写入越过配额 → **断连该发布者**
   *   （数据**保留不丢弃**，避免 CRDT 分歧）。
   *
   * 不传 = 沿用 M1–M8 的行为（超配额只告警、不踢人）。
   */
  manifest?: RoomManifest
  /**
   * relay 候选地址（M10 落地）。
   *
   * 传了就意味着「本节点通过这些 relay 接入房间所在的网络」。
   * Provider 会维护一份**带健康度的 relay 池**：某个 relay 拨不通时
   * 自动切到下一个（`relayFailovers` 计数），并在
   * `health().resilience.relays` 里暴露当前选中的那个。
   *
   * 不传 = 不做 relay 故障转移（沿用 M1–M9 行为）。
   */
  relays?: string[]
  /** relay 连续失败多少次判为 down（M10；默认 2，传 1 = 失败一次就切走） */
  relayFailureThreshold?: number
  /** relay 判 down 后的冷却时长（毫秒，M10；默认 30_000） */
  relayCooldownMs?: number
  /** 单个 relay 的拨号超时（毫秒，M10；默认 5_000） */
  relayDialTimeoutMs?: number
  /**
   * 对端静默多久算「僵尸/慢节点」的**候选**（毫秒，M10；默认 60_000）。
   *
   * 口径：**看 provider 层的静默**，不是看 TCP 还在不在。
   * TCP 活着但对端已经不再参与房间协作（provider 停了 / 卡死 / 网络黑洞），
   * 同样属于要清理的对象。
   *
   * ⚠️ 静默**只是候选**：安静房间里没人画画的健康对端同样会静默。
   * 因此判定僵尸还必须满足「**主动探测失败**」
   * （见 `peerProbeTimeoutMs`）。
   */
  peerTimeoutMs?: number
  /**
   * 主动存活性探测的超时（毫秒，M10；默认 3_000）。
   *
   * 探测方式：与对端做一次 **provider 层 sync 往返**
   * （走 `/whiteboard/sync/1.0.0`）。对端还活着 → 会回帧；
   * provider 已停 / 卡死 → 连协议都不认，探测必然失败。
   */
  peerProbeTimeoutMs?: number
  /** 心跳探测间隔（毫秒，M10；默认 0 = 关闭） */
  heartbeatIntervalMs?: number
  /** 僵尸连接巡检间隔（毫秒，M10；默认 0 = 关闭） */
  sweepIntervalMs?: number
  /**
   * 房间成员变化时是否自动追平（M10；默认开）。
   *
   * 对端重新加入房间（或被判定为僵尸后回来）时，
   * 立刻把断线期间攒下的本地编辑补给它，
   * 而不是干等 30s 的 anti-entropy 兜底。
   */
  autoCatchUp?: boolean
  /**
   * 本节点支持的协议版本列表（M11；默认 `SUPPORTED_PROTOCOL_VERSIONS`）。
   *
   * 协商时与对端取**最高共同版本**；没有共同版本 → 判定为不兼容，
   * 该 peer 的数据一律不落地（与 M9 同一口径）。
   */
  protocolVersions?: readonly string[]
  /** 协议版本协商握手的超时（毫秒，M11；默认 3_000） */
  versionTimeoutMs?: number
  /**
   * 房间密钥（M12 · M9-a 落地）。
   *
   * 给了密钥 → 本节点的房间清单以**签名信封**（v2）发出，
   * 并在核对对端清单时校验签名；
   * 没给 → 仍按 v1 裸载荷走（M9 既有行为不变，向后兼容）。
   */
  roomKey?: Uint8Array
  /**
   * 是否**强制**要求对端清单带签名（M12；默认 false = 向后兼容放行）。
   *
   * 打开后：不会签名的老节点会被判为 `signature-missing` 而拒绝接入。
   */
  requireManifestSignature?: boolean
  /** 面向用户的文案语言（M12；默认 zh-CN） */
  locale?: Locale
  /** 慢节点的往返时延阈值（毫秒，M12；默认 1500） */
  slowPeerThresholdMs?: number
  /** 判定慢节点所需的最少样本数（M12；默认 3） */
  slowPeerMinSamples?: number
}

/** 一次主动同步（入房 / 重连）的结果 */
export interface SyncSummary {
  /** topic 上的候选 peer 数 */
  candidates: number
  /** 本轮成功同步的 peer 数 */
  synced: number
  /** 本轮失败的 peer 数 */
  errors: number
}

/** 一次 anti-entropy 的执行报告 */
export interface AntiEntropyReport {
  /** topic 上的订阅 peer 数（含自己） */
  peers: number
  /** 实际检查的 peer 数 */
  checked: number
  /** 从对端补回差量的 peer 数 */
  repaired: number
  /** 向对端补推差量的 peer 数 */
  pushed: number
  /** 出错的 peer 数 */
  errors: number
}

/** 一次 relay 故障转移的结果（M10） */
export interface RelayConnectResult {
  /** 选中的 relay（null = 一个都没连上） */
  relay: string | null
  /** 是否连上了 */
  connected: boolean
  /** 本轮尝试过的地址（按尝试顺序） */
  attempted: string[]
  /** 本轮发生的故障转移次数 */
  failovers: number
}

/** 健康快照（监控 / 状态栏用） */
export interface ProviderHealth {
  /** Provider 是否在运行 */
  running: boolean
  /** 本 topic 上的订阅 peer 数（含自己） */
  peers: number
  /** 文档里的元素条目数 */
  elements: number
  /** 生效的元素数配额 */
  maxElementCount: number
  /** 远端写入导致超配额的事件次数 */
  elementLimitExceeded: number
  /** 生效的路径点数配额（点） */
  maxPathPoints: number
  /** 远端写入导致路径点数超配额的事件次数 */
  pathPointsExceeded: number
  /** 当前文档里的路径点数统计 */
  pathPoints: {
    pathElements: number
    totalPoints: number
    maxPoints: number
    oversized: number
  }
  /** 按分类计数的错误条数 */
  errors: Record<ProviderErrorCategory, number>
  /** 按原因分类的守卫拒绝条数 */
  rejected: Record<GuardRejectReason, number>
  /** 生效的房间人数上限（<= 0 表示不限制） */
  maxPeers: number
  /** 房间人数超限的事件次数 */
  peerLimitExceeded: number
  /** 房间拓扑快照（M8） */
  topology: {
    peers: number
    direct: number
    relayed: number
    unknown: number
    connections: number
  }
  /** bulk 分片通道的计数 */
  bulk: {
    transfersSent: number
    chunksSent: number
    chunksReceived: number
    transfersReceived: number
    rejected: number
  }
  /** 韧性快照（M10） */
  resilience: {
    /** relay 池的当前状态 */
    relays: {
      size: number
      healthy: number
      degraded: number
      down: number
      current: string | null
    }
    /** 当前被跟踪的对端数 */
    trackedPeers: number
    /** 判定为僵尸（静默超时）的对端数 */
    stalePeers: number
    /** 断线期间攒下、尚未追平的本地编辑条数 */
    pendingLocalEdits: number
  }
  /** 协议版本协商快照（M11） */
  protocol: {
    /** 本端支持的协议版本 */
    localVersions: string[]
    /** 已成功协商的 peer 数 */
    peers: number
    /** peerId → 协商出的版本 */
    versions: Record<string, string>
    /** 判定为不兼容的 peer 数 */
    incompatible: number
    /** 不兼容的 peerId 列表 */
    incompatiblePeers: string[]
  }
  /** 连接状态历史（M12 · M7-a） */
  status: {
    /** 历史样本数（环形缓冲，默认容量 128） */
    samples: number
    /** 状态迁移次数 */
    transitions: number
    /** `connected` 样本占比（0..1） */
    connectedRatio: number
  }
  /** 慢节点快照（M12 · M10-a；只观测不处置） */
  slowPeers: {
    /** 被判为慢节点的对端数 */
    count: number
    /** peerId → EWMA 往返时延（毫秒，四舍五入） */
    ewmaRttMs: Record<string, number>
  }
  /** 拓扑时间序列与分裂检测（M12 · M8） */
  timeline: {
    /** 已记录的拓扑样本数 */
    samples: number
    /** 当前疑似分裂判定（只观测不断连） */
    split: RoomSplitReport
  }
}

type AnyStream = any

/**
 * 发布兜底：topic 上没有订阅者时，pubsub.publish 会 reject
 * `PublishError.NoPeersSubscribedToTopic`；若不接住，这个未处理的 rejection
 * 会直接崩掉进程。失败不是致命错误——对端尚未入房而已，
 * 由 30s anti-entropy 兜底补齐。但必须计数上报，否则「同步静默失效」无从发现。
 */
function safePublish(
  pubsub: any,
  topic: string,
  data: Uint8Array,
  onError?: (e: unknown) => void,
): void {
  pubsub.publish(topic, data).catch((err: unknown) => {
    onError?.(err)
  })
}

/**
 * 「差量为空」的判定阈值。
 *
 * Y.encodeStateAsUpdate(doc, 相同 stateVector) 返回的不是严格空数组 ——
 * 它仍会带上 diff 的头部编码（struct 数 / delete set）。实测该头部约 2 字节，
 * 因此用 `> 2` 判定「确有差量」比 `> 0` 更准确。
 */
export const EMPTY_DIFF_THRESHOLD = 2

export class Libp2pYjsProvider {
  readonly topic: string
  readonly awareTopic: string
  readonly metrics: ProviderMetrics = {
    publishErrors: 0,
    streamErrors: 0,
    appliedUpdates: 0,
    antiEntropyRuns: 0,
    antiEntropyRepairs: 0,
    antiEntropyPushes: 0,
    antiEntropyErrors: 0,
    peerSyncs: 0,
    peerSyncErrors: 0,
    awarenessExchanges: 0,
    awarenessRefreshRuns: 0,
    awarenessRefreshErrors: 0,
    rejected: {
      'missing-key': 0,
      'missing-signature': 0,
      'key-mismatch': 0,
      'not-in-allowlist': 0,
      'rate-limited': 0,
      'payload-empty': 0,
      'payload-too-large': 0,
    },
    bulkTransfersSent: 0,
    bulkChunksSent: 0,
    bulkChunksReceived: 0,
    bulkTransfersReceived: 0,
    bulkRejected: 0,
    errorsReported: emptyErrorCounts(),
    elementLimitExceeded: 0,
    pathPointsExceeded: 0,
    peerLimitExceeded: 0,
    manifestRejections: 0,
    quotaViolations: 0,
    relayFailovers: 0,
    relayDialFailures: 0,
    stalePeersDisconnected: 0,
    staleConnectionsClosed: 0,
    heartbeatsSent: 0,
    heartbeatTimeouts: 0,
    localEditsWhileOffline: 0,
    catchUpRuns: 0,
    catchUpFailures: 0,
    peerProbes: 0,
    peerProbeFailures: 0,
    peerProbesRescued: 0,
    versionNegotiations: 0,
    versionIncompatibilities: 0,
    slowPeersDetected: 0,
    manifestSignatureFailures: 0,
    roomSplitDetected: 0,
    topologySamples: 0,
  }

  /** 房间守卫：鉴权 + 限流 + 体积上限 */
  readonly guard: RoomGuard

  /**
   * 连接状态机（M7 落地）。
   *
   * 状态迁移的触发点：
   * - `start()` → `connecting`
   * - 与房内 peer 同步成功 → `connected`
   * - 房内 peer 全部掉线 → `reconnecting`（并按退避节奏重试）
   * - 重试耗尽 → `offline`
   * - 确定性失败（鉴权/配额类致命错误）→ `failed`
   */
  readonly status = new ConnectionStatusTracker()

  /**
   * 拓扑时间序列（M12 · M8-a）。
   *
   * 每次成员变化都会记一条，容量固定（满了丢最老的）。
   */
  readonly topologyTimeline: TopologyTimeline
  /**
   * 慢节点跟踪器（M12 · M10-a）。
   *
   * ⚠️ **只观测不处置**：慢节点不踢、不降权、不影响数据流。
   */
  readonly slowPeers: SlowPeerTracker
  /**
   * 本端房间清单的签名信封（M12 · M9-a）。
   *
   * 有房间密钥时才有；为 null 表示「按 v1 裸载荷走」。
   */
  readonly manifestEnvelope: SignedRoomManifest | null
  /** 房间密钥的副本（M12；签名的密钥） */
  private readonly roomKeyBytes: Uint8Array | null
  /** 是否强制要求对端清单带签名（M12；默认 false = 向后兼容放行） */
  private readonly requireManifestSignature: boolean
  /** 面向用户的文案语言（M12） */
  private readonly locale: Locale
  /** 当前被判为慢节点的对端（M12；用于计数与告警） */
  private readonly slowPeerIds = new Set<string>()
  /** 是否已经处于「疑似分裂」状态（M12；用于去重计数） */
  private splitSuspected = false

  private readonly syncTimeoutMs: number
  private readonly antiEntropyIntervalMs: number
  private readonly antiEntropyTimeoutMs: number
  private readonly initialSyncDelayMs: number
  private readonly initialSyncAttempts: number
  private readonly initialSyncBackoffMs: number
  private readonly awarenessExchange: boolean
  /** awareness 兜底刷新的间隔（毫秒）；<= 0 = 关闭 */
  private readonly awarenessRefreshIntervalMs: number
  /** 单次 awareness 全量交换的超时（毫秒） */
  private readonly awarenessExchangeTimeoutMs: number
  /** 错误上报回调（可选） */
  private readonly onError?: ErrorReporter
  /** 元素数配额（<= 0 表示不限制） */
  private readonly maxElementCount: number
  /** 单条路径点数配额（<= 0 表示不限制，单位：点） */
  private readonly maxPathPoints: number
  /** 自动重连的最大尝试次数（<= 0 表示关闭） */
  private readonly reconnectMaxAttempts: number
  /** 自动重连的退避基数（毫秒） */
  private readonly reconnectBaseDelayMs: number
  /** 自动重连的退避上限（毫秒） */
  private readonly reconnectMaxDelayMs: number
  /** 已发生的重连尝试次数 */
  private reconnectAttempt = 0
  /** 重连定时器 */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** 已取消订阅的状态回调 */
  private unsubscribeStatus: (() => void) | null = null
  /** 房间人数上限（<= 0 表示不限制） */
  private readonly maxPeers: number
  /** 上一次已上报的成员数（用于只报增量） */
  private lastPeerCount = 0
  /** 上一次已上报的「超限路径条数」（用于只报增量，避免重复刷屏） */
  private lastOversizedPaths = 0
  private antiEntropyTimer: ReturnType<typeof setInterval> | null = null
  /** awareness 兜底刷新的定时器（stop 时要清掉） */
  private awarenessRefreshTimer: ReturnType<typeof setInterval> | null = null
  /** awareness 兜底刷新是否正在执行（避免轮次重叠） */
  private awarenessRefreshInFlight = false
  private initialSyncTimer: ReturnType<typeof setTimeout> | null = null
  /** 已完成过一次主动同步的 peer，避免重复拨号 */
  private readonly syncedPeers = new Set<string>()
  /** peer:connect 监听器（stop 时要摘掉） */
  private peerConnectHandler: ((evt: any) => void) | null = null
  /** peer:disconnect 监听器（stop 时要摘掉） */
  private peerDisconnectHandler: ((evt: any) => void) | null = null
  /** subscription-change 监听器（stop 时要摘掉，M8 人数配额用） */
  private subscriptionChangeHandler: ((evt: any) => void) | null = null
  /**
   * doc 'update' 监听器（stop 时要摘掉）。
   *
   * ⚠️ 以前 stop() 只退订 topic，却**没有摘掉 doc 上的监听** ——
   * 于是 start→stop→start 之后，同一次本地编辑会被**广播两次**
   * （两个残留监听器都还活着）。断线重连场景必然踩到。
   */
  private docUpdateHandler: ((update: Uint8Array, origin: unknown) => void) | null = null
  /** pubsub 'message' 监听器（stop 时要摘掉，否则旧订阅规则会残留） */
  private pubsubMessageHandler: ((evt: any) => void) | null = null
  /** awareness 'update' 监听器（stop 时要摘掉） */
  private awarenessUpdateHandler: ((evt: any, origin: unknown) => void) | null = null
  /** bulk 传输编号（同一流内唯一） */
  private bulkTransferSeq = 0
  private running = false
  /** 房间清单（M9）；null = 不带清单（沿用 M1–M8 行为） */
  private readonly manifest: RoomManifest | null
  /** 清单的线缆字节（UTF-8 JSON），预先编码好避免每次交换都重新序列化 */
  private readonly manifestPayload: Uint8Array | null
  /** 已完成清单协商的 peer */
  private readonly negotiatedPeers = new Set<string>()
  /** 因清单不兼容被拒绝的 peer（不再同步、不再接受其数据） */
  private readonly rejectedPeers = new Set<string>()
  /** 元素数配额是否已被突破（跨线那一次才断连发布者，之后只记录不重复断） */
  private elementQuotaBreached = false
  /** 路径点数配额是否已被突破 */
  private pathQuotaBreached = false
  // ------------------------------------------------------------------
  // M10：韧性（relay 故障转移 / 僵尸清理 / 断线追平）
  // ------------------------------------------------------------------

  /** relay 健康度池（M10；公开，便于运维直接读状态） */
  readonly relays: RelayPool
  /** 对端活动跟踪器（M10；公开，僵尸判定的依据） */
  readonly sweeper = new ConnectionSweeper()
  /** 协议版本协商器（M11；公开，可直接读协商结果） */
  readonly versions: VersionNegotiator
  /** relay 拨号超时（毫秒） */
  private readonly relayDialTimeoutMs: number
  /** 对端静默超时（毫秒；静默只是「候选」，还要探测确认） */
  private readonly peerTimeoutMs: number
  /** 主动存活性探测超时（毫秒） */
  private readonly peerProbeTimeoutMs: number
  /** 每个对端最近一次探测时间（用于限流，避免每次巡检都打一次流） */
  private readonly lastProbeAt = new Map<string, number>()
  /** 心跳探测间隔（毫秒；0 = 关闭） */
  private readonly heartbeatIntervalMs: number
  /** 僵尸巡检间隔（毫秒；0 = 关闭） */
  private readonly sweepIntervalMs: number
  /** 是否在房间成员变化时自动追平 */
  private readonly autoCatchUp: boolean
  /** 断线期间攒下、尚未追平的本地编辑条数 */
  private pendingLocalEdits = 0
  /** 心跳定时器 */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** 僵尸巡检定时器 */
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  /** 追平同步的防抖定时器 */
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null
  /** 追平同步是否已在进行（避免并发叠加） */
  private catchUpInFlight = false

  constructor(
    private readonly node: any,
    private readonly doc: Y.Doc,
    private readonly awareness: awarenessProtocol.Awareness,
    options: ProviderOptions,
  ) {
    this.topic = options.topic
    this.awareTopic = `${options.topic}/aw`
    this.guard = new RoomGuard({
      allowlist: options.allowlist,
      maxPayloadBytes: options.maxPayloadBytes ?? MAX_UPDATE_BYTES,
      rate: options.rate,
    })
    this.syncTimeoutMs = options.syncTimeoutMs ?? 15_000
    this.antiEntropyIntervalMs = options.antiEntropyIntervalMs ?? ANTI_ENTROPY_INTERVAL_MS
    this.antiEntropyTimeoutMs = options.antiEntropyTimeoutMs ?? this.syncTimeoutMs
    this.initialSyncDelayMs = options.initialSyncDelayMs ?? 300
    this.initialSyncAttempts = options.initialSyncAttempts ?? 6
    this.initialSyncBackoffMs = options.initialSyncBackoffMs ?? 400
    this.awarenessExchange = options.awarenessExchange ?? true
    this.awarenessRefreshIntervalMs =
      options.awarenessRefreshIntervalMs ?? AWARENESS_REFRESH_INTERVAL_MS
    this.awarenessExchangeTimeoutMs =
      options.awarenessExchangeTimeoutMs ?? Math.min(this.syncTimeoutMs, 5_000)
    this.onError = options.onError
    this.maxElementCount = options.maxElementCount ?? MAX_ELEMENT_COUNT
    this.maxPathPoints = options.maxPathPoints ?? MAX_PATH_POINTS
    this.reconnectMaxAttempts = options.reconnectMaxAttempts ?? 0
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000
    this.maxPeers = options.maxPeers ?? 0
    // M9：清单里的配额是**房间级契约**，优先级高于本地选项
    this.manifest = options.manifest ?? null
    // M12：给了房间密钥 → 清单以**签名信封**（v2）发出；没有密钥仍按 v1 裸载荷，
    // 这样 M9 的既有行为（不带密钥的房间）一个字节都不变。
    this.roomKeyBytes = options.roomKey ? new Uint8Array(options.roomKey) : null
    this.requireManifestSignature = options.requireManifestSignature ?? false
    this.locale = options.locale ?? 'zh-CN'
    this.manifestEnvelope =
      this.manifest && this.roomKeyBytes ? signRoomManifest(this.manifest, this.roomKeyBytes) : null
    this.manifestPayload = this.manifestEnvelope
      ? new TextEncoder().encode(serializeSignedRoomManifest(this.manifestEnvelope))
      : this.manifest
        ? new TextEncoder().encode(serializeRoomManifest(this.manifest))
        : null
    if (this.manifest) {
      this.maxElementCount = this.manifest.maxElementCount
      this.maxPathPoints = this.manifest.maxPathPoints
      this.maxPeers = this.manifest.maxPeers
    }
    if (options.onStatus) {
      this.unsubscribeStatus = this.status.onChange(options.onStatus)
    }
    // M10：relay 池 / 韧性参数
    this.relays = new RelayPool(options.relays ?? [], {
      ...(options.relayFailureThreshold !== undefined
        ? { failureThreshold: options.relayFailureThreshold }
        : {}),
      ...(options.relayCooldownMs !== undefined ? { cooldownMs: options.relayCooldownMs } : {}),
    })
    this.relayDialTimeoutMs = options.relayDialTimeoutMs ?? 5_000
    this.peerTimeoutMs = options.peerTimeoutMs ?? 60_000
    this.peerProbeTimeoutMs = options.peerProbeTimeoutMs ?? 3_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 0
    this.sweepIntervalMs = options.sweepIntervalMs ?? 0
    this.autoCatchUp = options.autoCatchUp ?? true
    // M11：协议版本协商器（协商失败 ≠ 不兼容，只有真的没有共同版本才拒绝对端）
    this.versions = new VersionNegotiator(this.node, {
      timeoutMs: options.versionTimeoutMs,
      ...(options.protocolVersions ? { supportedVersions: options.protocolVersions } : {}),
    })
    // M12：拓扑时间序列 + 慢节点跟踪器（只观测不处置）
    this.topologyTimeline = new TopologyTimeline()
    this.slowPeers = new SlowPeerTracker({
      ...(options.slowPeerThresholdMs !== undefined
        ? { slowRttMs: options.slowPeerThresholdMs }
        : {}),
      ...(options.slowPeerMinSamples !== undefined ? { minSamples: options.slowPeerMinSamples } : {}),
    })
  }

  /**
   * 当前连接状态快照（M7 落地）。
   *
   * @returns 状态机快照（深拷贝）
   */
  statusSnapshot(): ConnectionStatus {
    return this.status.snapshot()
  }

  /**
   * 状态历史样本（M12 · M7-a）。
   *
   * 环形缓冲（默认容量 128），按时间升序；满了丢最老的。
   */
  statusHistory(): StatusSample[] {
    return this.status.history.samples()
  }

  /** 状态历史覆盖率（M12 · M7-a） */
  statusCoverage(): StatusCoverage {
    return this.status.history.coverage()
  }

  /** 状态历史曲线（阶梯区间；M12 · M7-a） */
  statusSegments(): StatusSegment[] {
    return this.status.history.segments()
  }

  /**
   * 记录一次拓扑采样（M12 · M8-a）。
   *
   * 顺带做**房间分裂检测**：判定为疑似分裂时计一次数并上报
   * （只观测，**不断连**）。
   */
  sampleTopology(): TopologySample {
    const topo = collectTopology(this.node, this.topic)
    this.metrics.topologySamples++
    const sample = this.topologyTimeline.record(topo)
    const split = detectRoomSplit(topo, this.locale)
    if (split.split && !this.splitSuspected) {
      this.splitSuspected = true
      this.metrics.roomSplitDetected++
      this.report('internal', 'room-split-suspected', split.reason, {})
    } else if (!split.split && this.splitSuspected) {
      this.splitSuspected = false
    }
    return sample
  }

  /** 拓扑时间序列快照（M12 · M8-a） */
  topologySamples(): TopologySample[] {
    return this.topologyTimeline.samples()
  }

  /**
   * 房间分裂检测（M12 · M8-b）。
   *
   * ⚠️ 只观测不断连：判定为分裂不代表本节点会踢人。
   */
  roomSplit(): RoomSplitReport {
    return detectRoomSplit(collectTopology(this.node, this.topic), this.locale)
  }

  /**
   * 订阅连接状态变化（M7 落地）。
   *
   * @returns 取消订阅函数
   */
  onStatus(cb: StatusListener): () => void {
    return this.status.onChange(cb)
  }

  async start(): Promise<void> {
    const pubsub = this.node.services.pubsub
    pubsub.subscribe(this.topic)
    pubsub.subscribe(this.awareTopic)
    this.running = true
    // M7：入房即进入「连接中」，等到真正同步上对端才转 `connected`
    this.status.transition('connecting', '正在接入房间')

    // 增量广播：本地变更 → topic
    this.docUpdateHandler = (update: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN.GOSSIPSUB || origin === ORIGIN.SYNC || origin === ORIGIN.SNAPSHOT) return
      // M10：断线期间（房内一个 peer 都没有）的本地编辑要**记账**，
      // 否则「重连后追平」既没有触发条件，也没有可观测的结果。
      if (this.roomPeerCount() === 0) {
        this.pendingLocalEdits++
        this.metrics.localEditsWhileOffline++
      }
      safePublish(pubsub, this.topic, update, (err) => {
        this.metrics.publishErrors++
        this.report('publish', 'publish-failed', '向主 topic 广播失败', { detail: err })
      })
    }
    this.doc.on('update', this.docUpdateHandler)

    this.pubsubMessageHandler = (evt: any) => {
      const detail = evt.detail
      if (detail.topic === this.topic) {
        if (!this.acceptMessage(detail, 'topic')) return
        // M9：**被拒绝的对端的数据一律不落地**。
        // 清单不兼容时对方已经明确被拒（rejectedPeers），
        // 但 gossipsub 的连接拆解有延迟 —— 不加这道闸，
        // 「拒绝」就只是断了个连接，内容其实已经流进来了。
        const publisher = detail.from ? String(detail.from) : undefined
        if (publisher && this.rejectedPeers.has(publisher)) return
        // M10：收到对端数据 = 对端还活着（僵尸判定的依据）
        if (publisher) this.sweeper.touch(publisher)
        const data = toBytes(detail.data)
        Y.applyUpdate(this.doc, data, ORIGIN.GOSSIPSUB as unknown as Origin)
        this.metrics.appliedUpdates++
        // M9：发布者（gossipsub 消息的 from 字段）= 越限时要断连的那一方
        this.checkRemoteElementBudget(publisher)
        this.checkRemotePathBudget(publisher)
      } else if (detail.topic === this.awareTopic) {
        if (!this.acceptMessage(detail, 'awareness')) return
        if (detail.from && this.rejectedPeers.has(String(detail.from))) return
        if (detail.from) this.sweeper.touch(String(detail.from))
        applyAwarenessKeepAlive(
          this.awareness,
          toBytes(detail.data),
          ORIGIN.GOSSIPSUB_AWARENESS,
        )
      }
    }
    pubsub.addEventListener('message', this.pubsubMessageHandler)

    // awareness 广播（best-effort）。必须按 origin 过滤来源，
    // 否则从 topic 收到的更新会被再次 publish，形成回声放大。
    this.awarenessUpdateHandler = ({ added, updated, removed }: any, origin: unknown) => {
      if (origin === ORIGIN.STREAM || origin === ORIGIN.GOSSIPSUB_AWARENESS) return
      const changed = added.concat(updated).concat(removed)
      if (changed.length === 0) return
      const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      safePublish(pubsub, this.awareTopic, payload, (err) => {
        this.metrics.publishErrors++
        this.report('publish', 'awareness-publish-failed', '向 awareness topic 广播失败', { detail: err })
      })
    }
    this.awareness.on('update', this.awarenessUpdateHandler)

    await this.node.handle(SYNC_PROTOCOL, async (stream: AnyStream, connection: any) => {
      // 流级准入：libp2p 连接本身已由 Noise 加密并认证身份（connection.remotePeer），
      // 这里做白名单与**体积**判定，不再验签（流协议没有 gossipsub 的签名）。
      if (!this.acceptStream(connection)) return
      const peer = connection?.remotePeer ? String(connection.remotePeer) : undefined
      // M9：**被拒绝的对端的数据一律不落地**（gossipsub 通道已有同样的闸）。
      // 清单不兼容时对方已进 rejectedPeers，但 sync 流可能已经在途 ——
      // 不在这里拦住，就等于「拒绝了房间，却把房间的数据收了」。
      if (peer && this.rejectedPeers.has(peer)) return
      // M10：对端在 sync 流上有往来 = 还活着
      if (peer) this.sweeper.touch(peer)
      const reader = new FrameReader()
      /** 本条流的 bulk 重组器（每条流一个） */
      const assembler = new BulkAssembler(this.guard.maxStreamBytes)
      let streamBytes = 0
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const rawFrame of reader.frames()) {
            // ⚠️ 体积判定必须作用在**线上帧**（分片）上，不能作用在重组后的整体载荷上：
            // 重组后的载荷本来就可能 > 1 MiB（那正是 bulk 通道要解决的问题）。
            if (!this.acceptFrame(rawFrame.length, peer)) return
            streamBytes += rawFrame.length
            if (streamBytes > this.guard.maxStreamBytes) {
              this.metrics.rejected['payload-too-large']++
              return // 累计超限，直接掐断这条流
            }

            // bulk 分片：重组完成后当作一条普通 sync 帧处理
            let frame = rawFrame
            if (isBulkFrame(frame)) {
              this.metrics.bulkChunksReceived++
              if (decodeBulkFrame(frame) === null) {
                // 头部自洽性检查没过（片数为 0 / 序号越界 / 总量超协议上限）
                // → 这是**畸形帧**，必须计数并上报，不能悄悄当成分片攒着
                this.metrics.bulkRejected++
                this.report('bulk', 'malformed-chunk', '收到畸形的 bulk 分片帧（已丢弃）', { peer })
                continue
              }
              const complete = assembler.accept(frame)
              if (complete === null) continue // 等后续分片
              this.metrics.bulkTransfersReceived++
              frame = complete
            }

            const { type, reply } = readSyncFrame(frame, this.doc)
            if (reply) this.sendSyncPayload(stream, reply)
            this.checkRemoteElementBudget(peer)
            this.checkRemotePathBudget(peer)
            if (type === SYNC_MESSAGE.STEP1) {
              // 对端给了我们的 state vector：再发一次自己的 step1，
              // 让对端也能把差量发给我们（双向同步的另一半）
              stream.send(encodeFrame(encodeStep1(this.doc)))
            }
          }
        }
      } catch (err) {
        this.metrics.streamErrors++ // 对端重置/关闭，属正常
        this.report('stream', 'sync-stream-error', 'sync 流中断', { peer, detail: err })
      }
    })

    await this.node.handle(AWARE_PROTOCOL, async (stream: AnyStream, connection: any) => {
      if (!this.acceptStream(connection)) return
      const peer = connection?.remotePeer ? String(connection.remotePeer) : undefined
      // M9：与 sync / gossipsub 同一口径——被拒对端的 awareness 不落地
      if (peer && this.rejectedPeers.has(peer)) return
      // M10：对端在 awareness 流上有往来 = 还活着
      if (peer) this.sweeper.touch(peer)
      // 重连/晚加入的「全量补发」（DESIGN.md §2 M8）：
      // awareness 是 best-effort 的瞬态数据，对端刚连上时手里没有我们的状态，
      // 因此一旦对方拨了 awareness 流，就把本地**全量**状态推过去。
      this.sendFullAwareness(stream)
      const reader = new FrameReader()
      let streamBytes = 0
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            if (frame.length === 0) continue // 空帧 = 心跳占位，无内容
            if (!this.acceptFrame(frame.length, peer)) return
            streamBytes += frame.length
            if (streamBytes > this.guard.maxStreamBytes) {
              this.metrics.rejected['payload-too-large']++
              return
            }
            applyAwarenessKeepAlive(this.awareness, frame, ORIGIN.STREAM)
          }
        }
      } catch (err) {
        this.metrics.streamErrors++
        this.report('stream', 'awareness-stream-error', 'awareness 流中断', { peer, detail: err })
      }
    })

    // M9：房间清单交换（**独立协议**，先于任何 CRDT 数据交换）
    //
    // 为什么不用 sync 协议带：清单必须在**任何数据进来之前**核对完，
    // 不兼容的话一个字节的 CRDT 数据都不该落地。sync 协议里塞清单
    // 会让「先同步后核对」变成默认路径 —— 那正是要避免的。
    await this.node.handle(MANIFEST_PROTOCOL, async (stream: AnyStream, connection: any) => {
      if (!this.acceptStream(connection)) return
      const peer = connection?.remotePeer ? String(connection.remotePeer) : undefined
      if (!peer) return
      const reader = new FrameReader()
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            // M12：同时兼容裸 v1 载荷与 v2 签名信封
            const envelope = parseRoomManifestEnvelope(new TextDecoder().decode(frame))
            const verdict = this.negotiateManifest(
              peer,
              envelope?.manifest ?? null,
              envelope?.signed ?? null,
            )
            // 把本节点的清单回过去，让对端也能核对
            if (this.manifestPayload) {
              try {
                await stream.send(encodeFrame(this.manifestPayload))
              } catch {
                // 忽略：对端可能已经走了
              }
            }
            if (!verdict.compatible) {
              await this.disconnectPeer(peer)
              return
            }
            return
          }
        }
      } catch (err) {
        // 主动断连（abort）会把本节点自己正在读的那条流也打断 —— 那不是错误。
        if (peer && this.rejectedPeers.has(peer)) return
        this.metrics.streamErrors++
        this.report('stream', 'manifest-stream-error', '清单流中断', { peer, detail: err })
      }
    })

    // M11：协议版本协商协议（独立协议，握手快、失败要尽早暴露）
    try {
      await this.node.handle(VERSION_PROTOCOL, async (stream: AnyStream, connection: any) => {
        const peer = connection?.remotePeer ? String(connection.remotePeer) : undefined
        await this.versions.handleStream(stream)
        if (peer) this.sweeper.touch(peer)
      })
    } catch {
      // 忽略：协商不可用时按「老节点」处理，不阻塞其他功能
    }

    // 重连：libp2p 的 'peer:connect' 事件的 detail 就是 PeerId（3.x 实测）
    this.peerConnectHandler = (evt: any) => {
      const peerId = evt?.detail
      if (!peerId) return
      // M10：新连接建立时**只刷新已在册的房间对端**。
      // ⚠️ 不能对所有新连接都 touch：relay / bootstrap 节点也会连上来，
      // 它们不是房间成员，把它们记进活动表会让僵尸巡检去断开 relay 连接。
      if (this.sweeper.peers().includes(String(peerId))) {
        this.sweeper.touch(String(peerId))
      }
      void this.onPeerConnected(peerId)
      this.checkPeerBudget()
    }
    try {
      this.node.addEventListener?.('peer:connect', this.peerConnectHandler)
    } catch {
      // 极老版本没有 addEventListener，退化成只靠 anti-entropy 兜底
    }

    // 断线：把断开的 peer 从 syncedPeers 里摘掉。
    // ⚠️ 不摘的话，节点掉线再上线时 onPeerConnected 会因为
    // 「这个 peer 同步过一次」而直接 return → **重连后不会重新同步**，
    // 只能干等 30s 的 anti-entropy 兜底。
    this.peerDisconnectHandler = (evt: any) => {
      const peerId = evt?.detail
      if (!peerId) return
      this.syncedPeers.delete(String(peerId))
      // M11：对端断开 → 忘掉它的版本协商结果（下次连上要重新谈）
      this.versions.forget(String(peerId))
      this.checkPeerBudget()
      // M7：房内一个 peer 都不剩了 → 进入重连节奏
      this.maybeReconnect()
    }
    try {
      this.node.addEventListener?.('peer:disconnect', this.peerDisconnectHandler)
    } catch {
      // 忽略
    }

    // M8：房间成员数变化 → 重算人数配额。
    // ⚠️ 只靠 peer:connect / peer:disconnect **不够**：
    // 两个节点可能早就连上了，其中一个**后来**才订阅房间 topic，
    // 这时不会产生新的 peer:connect 事件，人数却实实在在变了。
    // gossipsub 的 'subscription-change' 才是成员增减的正确信号源。
    //
    // ⚠️ 监听器挂在 **pubsub 服务**上，不是 node 上：
    // 实测（libp2p 3.6.2 + @libp2p/gossipsub 17.2.9）——
    // GossipSub 自带 TypedEventEmitter，它的 'subscription-change' **不会**
    // 转发到 node 的事件总线；挂在 node 上永远收不到（探测已验证）。
    this.subscriptionChangeHandler = (evt: any) => {
      const detail = evt?.detail
      const subs = detail?.subscriptions
      // 只关心**本房间 topic** 的订阅变化
      if (Array.isArray(subs) && !subs.some((s: any) => s?.topic === this.topic)) return
      this.checkPeerBudget()
      // M10：成员增减 → 决定是否追平
      this.handleSubscriptionChange(detail)
    }
    try {
      this.node.services?.pubsub?.addEventListener?.(
        'subscription-change',
        this.subscriptionChangeHandler,
      )
    } catch {
      // 忽略：退化成只靠连接事件 + anti-entropy 兜底
    }

    this.startAntiEntropy()
    this.startAwarenessRefresh()
    this.startHeartbeat()
    this.startSweeper()
    this.scheduleInitialSync()
  }

  /** 停止 Provider：取消订阅、清理 anti-entropy 定时器、摘掉全部监听器 */
  async stop(): Promise<void> {
    this.running = false
    if (this.antiEntropyTimer !== null) {
      clearInterval(this.antiEntropyTimer)
      this.antiEntropyTimer = null
    }
    if (this.awarenessRefreshTimer !== null) {
      clearInterval(this.awarenessRefreshTimer)
      this.awarenessRefreshTimer = null
    }
    if (this.initialSyncTimer !== null) {
      clearTimeout(this.initialSyncTimer)
      this.initialSyncTimer = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // M10：心跳 / 僵尸巡检 / 追平防抖定时器
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.catchUpTimer !== null) {
      clearTimeout(this.catchUpTimer)
      this.catchUpTimer = null
    }
    this.catchUpInFlight = false
    this.reconnectAttempt = 0
    if (this.peerConnectHandler !== null) {
      try {
        this.node.removeEventListener?.('peer:connect', this.peerConnectHandler)
      } catch {
        // 忽略
      }
      this.peerConnectHandler = null
    }
    if (this.peerDisconnectHandler !== null) {
      try {
        this.node.removeEventListener?.('peer:disconnect', this.peerDisconnectHandler)
      } catch {
        // 忽略
      }
      this.peerDisconnectHandler = null
    }
    if (this.subscriptionChangeHandler !== null) {
      try {
        this.node.services?.pubsub?.removeEventListener?.(
          'subscription-change',
          this.subscriptionChangeHandler,
        )
      } catch {
        // 忽略
      }
      this.subscriptionChangeHandler = null
    }

    // ⚠️ 必须摘掉 doc / pubsub / awareness 上的监听器。
    // 以前没摘 → start→stop→start 之后，一次本地编辑会被广播**两次**，
    // 而且旧监听器会一直持有旧的 provider 状态。
    if (this.docUpdateHandler !== null) {
      try {
        this.doc.off('update', this.docUpdateHandler)
      } catch {
        // 忽略
      }
      this.docUpdateHandler = null
    }
    if (this.pubsubMessageHandler !== null) {
      try {
        this.node.services.pubsub.removeEventListener?.('message', this.pubsubMessageHandler)
      } catch {
        // 节点可能已停止，忽略
      }
      this.pubsubMessageHandler = null
    }
    if (this.awarenessUpdateHandler !== null) {
      try {
        this.awareness.off('update', this.awarenessUpdateHandler)
      } catch {
        // 忽略
      }
      this.awarenessUpdateHandler = null
    }

    // 已同步过的 peer 要清空：重新 start 时这些 peer 的状态**已经过时**
    // （离线期间房间里的改动我们一条都没收到），必须重新同步。
    this.syncedPeers.clear()

    // M7：停止后状态回到 `idle`；订阅回调也要摘掉，
    // 否则 stop 之后状态变化还会推给已经离开的调用方。
    if (this.unsubscribeStatus !== null) {
      this.unsubscribeStatus()
      this.unsubscribeStatus = null
    }
    this.status.transition('idle', '已离开房间', 0)

    const pubsub = this.node.services.pubsub
    try {
      pubsub.unsubscribe(this.topic)
      pubsub.unsubscribe(this.awareTopic)
    } catch {
      // 节点可能已停止，忽略
    }
    // ⚠️ unhandle 是**异步**的，必须 await。
    // 不 await 的话，stop() 之后紧接着 start() 会撞上「协议已注册」——
    // 因为 stop() 里的 unhandle 还没生效，start() 的 handle 先跑了。
    try {
      await this.node.unhandle?.(SYNC_PROTOCOL)
    } catch {
      // 老版本 libp2p 没有 unhandle，忽略
    }
    try {
      await this.node.unhandle?.(AWARE_PROTOCOL)
    } catch {
      // 忽略
    }
    // M9：清单协议同样要摘掉，否则 start→stop→start 会撞上「协议已注册」
    try {
      await this.node.unhandle?.(MANIFEST_PROTOCOL)
    } catch {
      // 忽略
    }
    // M11：版本协商协议同样要摘掉
    try {
      await this.node.unhandle?.(VERSION_PROTOCOL)
    } catch {
      // 忽略
    }
  }

  /**
   * 把一条 sync 载荷写进流里：**超过阈值就走 bulk 分片通道**。
   *
   * ⚠️ 为什么必须有这一步：sync 协议把「一步的差量」编码成**一帧**，
   * 而守卫对单帧有 1 MiB 上限（`MAX_UPDATE_BYTES`）。实测 1 万元素文档的
   * 全量差量是 2.49 MiB → 整帧被拒收 → **晚加入的节点永远追不平**
   * （不是慢，是根本同步不过去）。
   *
   * 小载荷（绝大多数情况）原样单帧发送 → 既有的协议、脚本、浏览器端全不受影响。
   */
  private sendSyncPayload(stream: AnyStream, payload: Uint8Array): void {
    if (payload.length <= BULK_THRESHOLD_BYTES) {
      stream.send(encodeFrame(payload))
      return
    }
    const transferId = ++this.bulkTransferSeq
    const chunks = splitIntoChunks(payload, BULK_CHUNK_BYTES)
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      if (!chunk) continue
      stream.send(
        encodeFrame(
          encodeBulkChunk(
            { transferId, chunkIndex: i, chunkCount: chunks.length, totalBytes: payload.length },
            chunk,
          ),
        ),
      )
      this.metrics.bulkChunksSent++
    }
    this.metrics.bulkTransfersSent++
  }

  // ------------------------------------------------------------------
  // 错误上报与健康快照（M6 加固轮）
  // ------------------------------------------------------------------

  /**
   * 报一条错误：先计数，再交给调用方的 reporter。
   *
   * ⚠️ 计数**一定**会发生，reporter 挂了也不能影响计数
   * （reporter 是用户的代码，它自己抛异常的话不能把 Provider 带崩）。
   */
  private report(
    category: ProviderErrorCategory,
    code: string,
    message: string,
    extra?: { peer?: string; detail?: unknown },
  ): void {
    this.metrics.errorsReported[category]++
    // M7：确定性错误（鉴权不匹配 / 不在白名单）直接进 `failed`，
    // 重试没有意义，不应该让用户看着「重连中」干等。
    const desc = describeProviderError({
      category,
      code,
      message,
      at: Date.now(),
      ...(extra?.peer !== undefined ? { peer: extra.peer } : {}),
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    })
    if (desc.fatal) {
      this.status.transition('failed', desc.message)
    }
    if (!this.onError) return
    const event: ProviderErrorEvent = {
      category,
      code,
      message,
      at: Date.now(),
      ...(extra?.peer !== undefined ? { peer: extra.peer } : {}),
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    }
    try {
      this.onError(event)
    } catch {
      // reporter 自身出错：吞掉（不能让它影响 Provider 的主流程）
    }
  }

  /**
   * 远端写入后检查元素数配额。
   *
   * ## 两档口径
   *
   * - **没有房间清单**（M1–M8 行为）：⚠️ **只告警、不丢弃**
   *   （limits.ts 顶部的口径说明：CRDT 语义下丢弃远端写入会与对端产生分歧，
   *   且分歧不可修复）。
   * - **有房间清单**（M9）：清单是房间级契约，越线的一方要被**断连**，
   *   但**数据仍然保留**——断的是「继续写」的权利，不是「已经写下的内容」。
   *
   * 只在**跨线的那一次**断连发布者：之后文档已经超限，
   * 再来一条写入也断一次会把整房的人依次踢光。
   *
   * @param publisher 越限写入的发布者（gossipsub 的 from / 流协议的 peer）
   */
  private checkRemoteElementBudget(publisher?: string): void {
    if (this.maxElementCount <= 0) return
    const count = countElements(this.doc)
    if (count <= this.maxElementCount) {
      this.elementQuotaBreached = false
      return
    }
    this.metrics.elementLimitExceeded++
    const crossed = !this.elementQuotaBreached
    this.elementQuotaBreached = true
    if (!this.manifest) {
      this.report(
        'limit',
        'element-count-exceeded',
        `远端写入使元素数达到 ${count}，超过配额 ${this.maxElementCount}（只告警，不丢弃远端写入）`,
      )
      return
    }
    if (crossed && publisher) {
      this.metrics.quotaViolations++
      this.report(
        'limit',
        'quota-violation-elements',
        `远端写入使元素数达到 ${count}，超过房间清单配额 ${this.maxElementCount}；已断开发送方（数据保留，不丢弃）`,
        { peer: publisher },
      )
      void this.disconnectPeer(publisher)
      return
    }
    this.report(
      'limit',
      'element-count-exceeded',
      `远端写入使元素数达到 ${count}，超过房间清单配额 ${this.maxElementCount}（已断开发送方，数据保留）`,
    )
  }

  /**
   * 远端写入后检查**路径点数**配额。
   *
   * ⚠️ **不丢弃**（与元素数限额同口径，理由见 limits.ts）：
   * CRDT 语义下丢弃远端写入会与对端产生分歧，且分歧不可修复。
   *
   * 只报**增量**（`oversized - lastOversizedPaths`）：同一条超限路径在后续
   * 每一次远端 update 时都还在，重复上报会把告警刷爆。
   *
   * @param publisher 越限写入的发布者
   */
  private checkRemotePathBudget(publisher?: string): void {
    if (this.maxPathPoints <= 0) return
    const oversized = countOversizedPaths(this.doc, this.maxPathPoints)
    if (oversized <= this.lastOversizedPaths) {
      this.lastOversizedPaths = oversized
      return
    }
    const delta = oversized - this.lastOversizedPaths
    this.lastOversizedPaths = oversized
    this.metrics.pathPointsExceeded += delta
    const stats = pathPointsStats(this.doc, this.maxPathPoints)
    if (this.manifest && !this.pathQuotaBreached) {
      this.pathQuotaBreached = true
      if (publisher) {
        this.metrics.quotaViolations++
        this.report(
          'limit',
          'quota-violation-path-points',
          `远端写入使 ${delta} 条路径超出房间清单点数配额 ${this.maxPathPoints}（最大 ${stats.maxPoints} 点）；已断开发送方（数据保留，不丢弃）`,
          { peer: publisher },
        )
        void this.disconnectPeer(publisher)
        return
      }
    }
    this.report(
      'limit',
      'path-points-exceeded',
      `远端写入使 ${delta} 条路径超出点数配额 ${this.maxPathPoints}（最大 ${stats.maxPoints} 点，只告警，不丢弃远端写入）`,
    )
  }

  /**
   * 断开与某个 peer 的连接（M9 落地）。
   *
   * ⚠️ **只断连接，不动数据**：已经写进 doc 的内容原样保留
   * （CRDT 语义下丢弃远端写入会造成不可修复的分歧）。
   *
   * 用「遍历全部连接再比对 remotePeer」而不是 `getConnections(peerId)`：
   * 后者在不同 libp2p 版本里对入参的要求不一致（有的要 PeerId 对象，
   * 有的会直接调 `peerId.toBytes()`，传字符串会抛错）。
   */
  private async disconnectPeer(peer: string): Promise<void> {
    this.syncedPeers.delete(peer)
    this.rejectedPeers.add(peer)
    try {
      const connections = this.node.getConnections?.() ?? []
      for (const conn of connections) {
        if (String(conn.remotePeer) !== peer) continue
        try {
          // ⚠️ 必须用 **abort** 而不是 close()：
          // libp2p 的 close() 是**优雅**关闭 —— 它会等对方把所有流关完才真正断开。
          // 清单协商失败时，本节点自己还开着 manifest / sync 流，
          // close() 会一直挂着 → 连接留着不断 → 「拒绝了却还在一条连接上」。
          //
          // ⚠️ abort **不带错误载荷**：libp2p 会把 abort 的 error 抛给
          // 底层 socket / muxer，若无人监听就会变成未捕获异常直接把进程带走。
          // 断开的原因已经通过 report() 上报了，这里只管断得干净。
          conn.abort?.(undefined as unknown as Error)
        } catch {
          // 单条连接断不掉就跳过
        }
      }
    } catch {
      // 忽略：拿不到连接列表就放弃断连（不影响数据）
    }
  }

  /**
   * 房间清单协商（M9 落地）。
   *
   * @param peer 对端 peerId
   * @param remote 对端清单（`null` = 对端没有清单 / 清单无法解析）
   * @returns 兼容性判定结果；不兼容时**已经**做了上报与状态迁移
   */
  private negotiateManifest(
    peer: string,
    remote: RoomManifest | null,
    remoteEnvelope: SignedRoomManifest | null = null,
  ): ManifestCompatibility {
    if (!this.manifest) {
      // 本节点没有清单：无法核对口径 → 明确拒绝（而不是「先同步着看」）
      const verdict: ManifestCompatibility = {
        compatible: false,
        code: 'manifest-missing',
        message: '对方带房间清单，本节点没有，无法核对口径，已拒绝接入',
      }
      this.metrics.manifestRejections++
      this.rejectedPeers.add(peer)
      this.report('guard', 'manifest-incompatible', verdict.message, { peer })
      this.status.transition('failed', verdict.message)
      return verdict
    }
    const verdict = checkManifestCompatibility(this.manifest, remote, {
      localSignature: this.manifestEnvelope,
      remoteSignature: remoteEnvelope,
      requireSignature: this.requireManifestSignature,
      ...(this.roomKeyBytes ? { roomKey: this.roomKeyBytes } : {}),
    })
    if (!verdict.compatible) {
      this.metrics.manifestRejections++
      if (verdict.code === 'signature-mismatch' || verdict.code === 'signature-missing') {
        this.metrics.manifestSignatureFailures++
      }
      this.rejectedPeers.add(peer)
      this.report('guard', 'manifest-incompatible', verdict.message, { peer })
      // 明确拒绝：状态机进入 failed，用户能直接看到「为什么没连上」
      this.status.transition('failed', verdict.message)
      return verdict
    }
    this.negotiatedPeers.add(peer)
    return verdict
  }

  /**
   * 主动发起协议版本协商（M11 落地）。
   *
   * ## 口径（与 M9 的清单协商同构，但更宽松）
   *
   * - 协商出共同版本 → 放行，继续做清单核对与数据同步。
   * - **无共同版本** → 判定不兼容：拒绝该对端的数据（`rejectedPeers`），
   *   上报 `version-incompatible`，状态机进入 `failed`。
   * - **握手没成**（超时 / 老节点不认 `/whiteboard/version/1.0.0`）→ **不拒绝**。
   *   老节点不支持协商 ≠ 版本不兼容，拒掉它等于自断手脚。
   *
   * @param peer 对端 PeerId **对象**（`dialProtocol` 只认对象）
   * @param id   对端 peerId 字符串（记账用）
   * @returns true = 可以继续数据交换；false = 已拒绝该对端
   */
  private async negotiateVersionWith(peer: any, id: string): Promise<boolean> {
    this.metrics.versionNegotiations++
    const result = await this.versions.negotiate(peer)
    if (result.version !== null) {
      // 协商成功：记一次「协商出了版本」
      return true
    }
    if (result.reason === 'no-common-version') {
      this.metrics.versionIncompatibilities++
      this.rejectedPeers.add(id)
      const message = describeVersionRejection('no-common-version')
      this.report('guard', 'version-incompatible', message, { peer: id })
      this.status.transition('failed', message)
      await this.disconnectPeer(id)
      return false
    }
    // 握手没成 / 列表不可解析：放行（老节点也得能协同）
    this.report(
      'internal',
      'version-negotiation-incomplete',
      describeVersionRejection(result.reason ?? 'handshake-failed'),
      { peer: id },
    )
    return true
  }

  /**
   * 主动发起清单交换（M9 落地）。
   *
   * @param peer 对端 peerId 对象（dialProtocol 只认 PeerId 对象）
   * @returns 兼容返回 true；不兼容返回 false（此时已断连并上报）
   */
  private async requestManifest(peer: any): Promise<boolean> {
    if (!this.manifest) return true
    const id = String(peer)
    if (this.negotiatedPeers.has(id)) return true
    if (this.rejectedPeers.has(id)) return false
    try {
      const stream = await this.node.dialProtocol(peer, MANIFEST_PROTOCOL, {
        signal: AbortSignal.timeout(this.syncTimeoutMs),
      })
      const reader = new FrameReader()
      // M12：同时兼容裸 v1 载荷与 v2 签名信封
      const readFrame = (async (): Promise<{
        manifest: RoomManifest | null
        signed: SignedRoomManifest | null
      } | null> => {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            return parseRoomManifestEnvelope(new TextDecoder().decode(frame))
          }
        }
        return null
      })()
      if (this.manifestPayload) {
        await stream.send(encodeFrame(this.manifestPayload))
      }
      // ⚠️ 必须给读取设上限：对端不回应时不能无限期挂住
      const timeout = new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), this.syncTimeoutMs)
        ;(t as unknown as { unref?: () => void }).unref?.()
      })
      const parsed = await Promise.race([readFrame, timeout])
      try {
        await stream.close?.()
      } catch {
        // 忽略：关闭失败不影响结果
      }
      const verdict = this.negotiateManifest(id, parsed?.manifest ?? null, parsed?.signed ?? null)
      if (!verdict.compatible) {
        await this.disconnectPeer(id)
        return false
      }
      return true
    } catch (err) {
      // 拿不到清单 = 无法核对 → 按不兼容处理（宁可拒绝，不要带着未知的口径协同）
      this.metrics.manifestRejections++
      this.rejectedPeers.add(id)
      this.report('guard', 'manifest-unreachable', '无法与对端完成房间清单核对，已拒绝接入', {
        peer: id,
        detail: err,
      })
      this.status.transition('failed', '无法与对端完成房间清单核对，已拒绝接入')
      return false
    }
  }

  // ------------------------------------------------------------------
  // 韧性（M10 落地）：relay 故障转移 / 僵尸清理 / 断线追平
  // ------------------------------------------------------------------

  /**
   * 房间成员变化时的处理（M10）。
   *
   * - **对端离开**（subscribe = false）：把它从「已同步」名单里摘掉。
   *   不摘的话，它再回来时 `syncWithRoomPeers()` 会因为「同步过一次」直接跳过，
   *   **断线期间攒下的编辑就永远补不过去**。
   * - **对端加入**（subscribe = true）且还没同步过：排一次追平同步。
   */
  private handleSubscriptionChange(detail: any): void {
    if (!this.autoCatchUp) return
    const subs = detail?.subscriptions
    if (!Array.isArray(subs)) return
    const peerId = detail?.peerId ? String(detail.peerId) : ''
    if (!peerId || peerId === String(this.node.peerId)) return
    // M12：成员变化 → 记一条拓扑样本（拓扑时间序列的驱动力）
    this.sampleTopology()
    // ⚠️ 同一个 topic 可能出现多条（一次事件里既有退订又有订阅），
    // 因此不能只看「第一条匹配」——只要**还有一条**是订阅状态，就认为对方还在房间里。
    const mine = subs.filter((s: any) => s?.topic === this.topic)
    if (mine.length === 0) return
    const stillSubscribed = mine.some((s: any) => s?.subscribe === true)
    if (!stillSubscribed) {
      // 对端离开房间：把「已同步」的记账清掉，
      // 不摘的话，它再回来时 `syncWithRoomPeers()` 会因为「同步过一次」直接跳过，
      // **断线期间攒下的编辑就永远补不过去**。
      this.syncedPeers.delete(peerId)
      this.sweeper.forget(peerId)
      // M12：对端离开了 → 忘掉它的慢节点判定（不留陈旧样本）
      this.slowPeers.forget(peerId)
      if (this.slowPeerIds.delete(peerId)) {
        this.metrics.slowPeersDetected = Math.max(0, this.metrics.slowPeersDetected - 1)
      }
      return
    }
    if (this.syncedPeers.has(peerId)) return
    if (this.rejectedPeers.has(peerId)) return
    this.scheduleCatchUp()
  }

  /** 排一次追平同步（防抖，避免成员批量变化时叠加多轮同步） */
  private scheduleCatchUp(): void {
    if (this.catchUpTimer !== null) return
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null
      void this.catchUpWithRoomPeers()
    }, 500)
    this.unrefTimer(this.catchUpTimer)
  }

  /**
   * 追平同步：把房间内**还没同步过**的 peer 同步一遍。
   *
   * 用途：某个 peer 掉线期间我们攒下的本地编辑，
   * 在它重新加入房间后**立刻**补给它，而不是干等 30s 的 anti-entropy。
   *
   * @returns 本轮的候选 peer 数、成功数与失败数
   */
  async catchUpWithRoomPeers(): Promise<SyncSummary> {
    if (!this.running) return { candidates: 0, synced: 0, errors: 0 }
    if (this.catchUpInFlight) return { candidates: 0, synced: 0, errors: 0 }
    this.catchUpInFlight = true
    try {
      const summary = await this.syncWithRoomPeers()
      if (summary.errors > 0) {
        this.metrics.catchUpFailures += summary.errors
      } else if (summary.synced > 0) {
        this.metrics.catchUpRuns++
      }
      return summary
    } catch (err) {
      this.metrics.catchUpFailures++
      this.report('sync', 'catch-up-failed', '追平同步失败', { detail: err })
      return { candidates: 0, synced: 0, errors: 1 }
    } finally {
      this.catchUpInFlight = false
    }
  }

  /** 断线期间攒下、尚未追平的本地编辑条数 */
  get pendingEdits(): number {
    return this.pendingLocalEdits
  }

  /**
   * 保证至少有一条 relay 通道可用；当前 relay 不通时**自动切到下一个**（M10）。
   *
   * 尝试顺序由 `RelayPool.order()` 决定：
   * 当前选中的 → 健康的 → 降级的 → 冷却期满的 → 冷却中的（最早失败的先试）。
   *
   * @returns 选中的 relay、是否连通、尝试过的地址列表与本轮故障转移次数
   */
  async ensureRelays(): Promise<RelayConnectResult> {
    const attempted: string[] = []
    let failovers = 0
    const previous = this.relays.current
    const order = this.relays.order(Date.now())
    for (const relay of order) {
      attempted.push(relay)
      try {
        // ⚠️ libp2p 3.x 的 `dial()` **只接受 Multiaddr 对象**：
        // 传字符串会抛 `multiaddrs[0].getComponents is not a function`。
        // 所以这里必须先把字符串解析成 Multiaddr。
        const target = multiaddr(relay)
        await this.node.dial(target, { signal: AbortSignal.timeout(this.relayDialTimeoutMs) })
        this.relays.markSuccess(relay)
        if (previous !== null && previous !== relay) {
          failovers++
          this.metrics.relayFailovers++
          this.relays.noteFailover(previous)
        }
        return { relay, connected: true, attempted, failovers }
      } catch (err) {
        this.relays.markFailure(relay, err instanceof Error ? err.message : String(err))
        this.metrics.relayDialFailures++
      }
    }
    return { relay: null, connected: false, attempted, failovers }
  }

  /**
   * 清理僵尸/慢节点连接（M10）。
   *
   * 判定口径是**两条同时成立**：
   *
   * 1. **provider 层静默**超过 `peerTimeoutMs`
   *    ——不是「TCP 还在不在」。TCP 活着但对端已经不参与房间协作
   *    （provider 停了、卡死、网络黑洞）同样是该清的对象。
   * 2. **主动探测失败** —— 对一次 provider 层 sync 往返
   *    （`/whiteboard/sync/1.0.0`）没有收到任何回帧。
   *
   * ⚠️ 第 2 条是必需的：安静房间里**没人画画**的健康对端同样会静默，
   * 只看静默就会把活人当僵尸清掉（这正是 M10 第一版的 bug）。
   * 探测成功 → 刷新活跃时间戳并**免于**清理（`peerProbesRescued` 计数）。
   *
   * ⚠️ **只断连接，不动数据**：与 limits.ts / M9 同一口径，
   * CRDT 语义下丢弃远端写入会造成不可修复的分歧。
   *
   * @returns 被清理的 peerId 列表
   */
  async sweepZombieConnections(now: number = Date.now()): Promise<string[]> {
    const cleaned: string[] = []
    const stale = this.sweeper.stalePeers(now, this.peerTimeoutMs)
    for (const peer of stale) {
      const connections = this.connectionsOf(peer)
      if (connections.length === 0) {
        // 连接早就没了，只是记账没清 —— 清掉记账即可
        this.sweeper.forget(peer)
        this.lastProbeAt.delete(peer)
        continue
      }
      // 探测限流：同一个对端最多每 peerTimeoutMs/2 探测一次
      const lastProbe = this.lastProbeAt.get(peer)
      if (lastProbe !== undefined && now - lastProbe < Math.max(500, Math.floor(this.peerTimeoutMs / 2))) {
        continue
      }
      this.lastProbeAt.set(peer, now)
      const alive = await this.probePeer(peer, connections)
      if (alive) {
        // 探测通过 → 对端还活着，只是安静。刷新时间戳，下一轮不再算候选。
        this.sweeper.touch(peer, now)
        this.metrics.peerProbesRescued++
        continue
      }
      const closed = await this.closeConnections(connections)
      this.metrics.staleConnectionsClosed += closed
      this.syncedPeers.delete(peer)
      this.sweeper.forget(peer)
      this.lastProbeAt.delete(peer)
      this.metrics.stalePeersDisconnected++
      cleaned.push(peer)
      this.report(
        'internal',
        'stale-peer-cleaned',
        `对端长时间无响应（超过 ${this.peerTimeoutMs}ms）且主动探测失败，已清理其连接（数据保留）`,
        { peer },
      )
    }
    return cleaned
  }

  /**
   * 主动存活性探测：与对端做一次 provider 层 sync 往返。
   *
   * 走 `/whiteboard/sync/1.0.0`：
   * - 对端 provider 还活着 → 会回 step1/step2 帧 → 判定为存活；
   * - 对端 provider 已停 / 卡死 → 连协议都不认（`dialProtocol` 直接抛）
   *   或迟迟不回帧 → 判定为失联。
   *
   * @returns true = 对端还活着
   */
  private async probePeer(peer: string, connections: any[]): Promise<boolean> {
    const remote = connections[0]?.remotePeer
    if (!remote) return false
    this.metrics.peerProbes++
    try {
      const res = await this.syncWith(remote, this.peerProbeTimeoutMs)
      if (res.gotTheirStep2 || res.sentOurStep2) return true
      this.metrics.peerProbeFailures++
      return false
    } catch {
      this.metrics.peerProbeFailures++
      return false
    }
  }

  /**
   * 关闭一批连接。
   *
   * ⚠️ 用 `close({ timeout })` 而不是 `abort()`：
   * - `abort(err)` 带 Error 载荷会被抛给底层 socket，无人监听就变成
   *   未捕获异常把进程带走（同 M9 的口径）；
   * - `abort(undefined)` 不崩，但**连接不会真的消失**；
   * - `close({ timeout })` 会真正断开（实测 `getConnections()` 立即归零），
   *   且带超时兜底，不会像无参 `close()` 那样挂死。
   *
   * ⚠️ libp2p 之后**可能立刻重建连接**（gossipsub PX / autoDial）：
   * 对端只要还订阅着 topic，连接就会回来。
   * 因此「僵尸已被清理」的判据是**协作层**（记账、对端名单），
   * 而不是「TCP 连接必须永远消失」。
   *
   * @returns 成功断开的连接条数
   */
  private async closeConnections(connections: any[]): Promise<number> {
    let closed = 0
    for (const conn of connections) {
      try {
        await Promise.race([
          Promise.resolve(conn.close?.({ timeout: 2_000 })),
          new Promise((resolve) => setTimeout(resolve, 2_500)),
        ])
        closed++
      } catch {
        // 单条连接断不掉就跳过
      }
    }
    return closed
  }

  /** 取某个 peer 相关的全部连接 */
  private connectionsOf(peer: string): any[] {
    try {
      const connections = this.node.getConnections?.() ?? []
      return connections.filter((c: any) => String(c.remotePeer) === peer)
    } catch {
      return []
    }
  }

  /** 启动心跳探测（默认关闭；由 `heartbeatIntervalMs` 显式打开） */
  private startHeartbeat(): void {
    if (this.heartbeatIntervalMs <= 0) return
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatTick()
    }, this.heartbeatIntervalMs)
    this.unrefTimer(this.heartbeatTimer)
  }

  /**
   * 一轮心跳：对房内每个 peer 做一次 ping 探测。
   *
   * ⚠️ 心跳**成功不刷新「僵尸判定」用的时间戳**：
   * 僵尸看的是「provider 层有没有数据往来」，
   * 传输层活着但 provider 层不说话的节点（慢节点）照样要清理。
   * 心跳只在**失败**时加速判定。
   */
  private async heartbeatTick(): Promise<void> {
    if (!this.running) return
    const ping = this.node.services?.ping
    if (!ping?.ping) return // 浏览器节点可能没有 ping 服务
    const timeout = Math.max(1_000, this.relayDialTimeoutMs)
    for (const peer of this.roomPeers()) {
      const id = String(peer)
      try {
        await ping.ping(peer, { signal: AbortSignal.timeout(timeout) })
        this.metrics.heartbeatsSent++
      } catch {
        this.metrics.heartbeatTimeouts++
        // 传输层也不通 → 立刻标记为陈旧，下一轮巡检就清理
        this.sweeper.markUnresponsive(id, Date.now(), this.peerTimeoutMs)
      }
    }
  }

  /** 启动僵尸巡检（默认关闭；由 `sweepIntervalMs` 显式打开） */
  private startSweeper(): void {
    if (this.sweepIntervalMs <= 0) return
    this.sweepTimer = setInterval(() => {
      void this.sweepZombieConnections()
    }, this.sweepIntervalMs)
    this.unrefTimer(this.sweepTimer)
  }

  /**
   * 一次同步结束后判断「断线期间的本地编辑是否已经送出去了」。
   *
   * 两种判据都算「已送达」：
   * 1. 我们把差量发出去了（`ourDiffBytes > 2`）—— 对端收到就会应用；
   * 2. 对端的 state vector 已经覆盖了我们的最新时钟 —— 对端已经有了。
   */
  private noteSyncOutcome(res: { ourDiffBytes: number; theirStateVector: Uint8Array | null }): void {
    if (this.pendingLocalEdits <= 0) return
    if (res.ourDiffBytes > EMPTY_DIFF_THRESHOLD) {
      this.pendingLocalEdits = 0
      return
    }
    if (res.theirStateVector !== null && this.peerHasOurLatest(res.theirStateVector)) {
      this.pendingLocalEdits = 0
    }
  }

  /** 对端的 state vector 是否已经包含我们本地的一切改动 */
  private peerHasOurLatest(theirSv: Uint8Array): boolean {
    try {
      const ours = Y.decodeStateVector(Y.encodeStateVector(this.doc))
      const theirs = Y.decodeStateVector(theirSv)
      for (const [client, clock] of ours) {
        const t = theirs.get(client)
        if ((t ?? 0) < clock) return false
      }
      return true
    } catch {
      return false
    }
  }

  // ------------------------------------------------------------------
  // 连接状态机（M7 落地）
  // ------------------------------------------------------------------

  /**
   * 判断「房内是不是一个 peer 都不剩了」。
   *
   * 只认 `pubsub.getSubscribers(topic)`：它反映的是**房间成员**，
   * 而不是 node 上连着的所有 peer（后者含 relay / bootstrap）。
   */
  private roomPeerCount(): number {
    try {
      const subs = this.node.services.pubsub.getSubscribers(this.topic) ?? []
      const self = String(this.node.peerId)
      return subs.filter((p: any) => String(p) !== self).length
    } catch {
      return 0
    }
  }

  /**
   * 触发重连流程（M7 落地）。
   *
   * 触发条件：掉线事件之后，房内**一个 peer 都不剩**。
   * （只掉了一个 peer 不算「掉线」——房间里还有人，就不需要重连。）
   *
   * ⚠️ 默认**关闭**（`reconnectMaxAttempts <= 0`）：
   * M1–M6 的既有行为里 provider 不主动重拨，
   * 打开它会改变既有烟测的时序（例如 `smoke:m5g-reconnect`
   * 依赖「离线窗口内对端一条都收不到」这个断言）。
   * 因此**必须由调用方显式开启**。
   */
  private maybeReconnect(): void {
    if (!this.running) return
    if (this.reconnectMaxAttempts <= 0) return
    if (this.reconnectTimer !== null) return // 已在重连节奏中
    if (this.roomPeerCount() > 0) return // 房里还有人
    this.reconnectAttempt = 0
    this.status.transition('reconnecting', '房间内已无其他节点，开始重连', 0)
    this.scheduleReconnectAttempt()
  }

  /** 按指数退避排下一次重连尝试 */
  private scheduleReconnectAttempt(): void {
    if (!this.running) return
    if (this.reconnectAttempt >= this.reconnectMaxAttempts) {
      this.status.transition(
        'offline',
        `重连 ${this.reconnectAttempt} 次仍未连上，已进入离线状态`,
        this.reconnectAttempt,
      )
      return
    }
    this.reconnectAttempt++
    const delay = backoffDelay(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
    )
    this.status.transition(
      'reconnecting',
      `第 ${this.reconnectAttempt}/${this.reconnectMaxAttempts} 次重连，${Math.round(delay / 100) / 10}s 后重试`,
      this.reconnectAttempt,
    )
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.runReconnectAttempt()
    }, delay)
    this.unrefTimer(this.reconnectTimer)
  }

  /**
   * 一次重连尝试：把已知对端重新拨一遍，再走一遍主动同步。
   *
   * 对端地址从 **peerStore** 里取（peer 掉线后地址仍在 peerStore，
   * 这正是 libp2p 能自动重连的依据）。
   */
  private async runReconnectAttempt(): Promise<void> {
    if (!this.running) return
    try {
      const peers = this.roomPeers()
      for (const peer of peers) {
        try {
          await this.node.dial(peer, { signal: AbortSignal.timeout(this.syncTimeoutMs) })
        } catch {
          // 拨不通就跳过，等下一轮退避
        }
      }
      const summary = await this.syncWithRoomPeers()
      if (summary.synced > 0) {
        this.reconnectAttempt = 0
        this.status.transition('connected', `重连成功，已同步 ${summary.synced} 个节点`, 0)
        return
      }
    } catch {
      // 忽略：本轮失败不算致命，继续退避
    }
    this.scheduleReconnectAttempt()
  }

  /**
   * 房间人数配额检查（M8 落地）。
   *
   * ⚠️ **只计数与上报，不踢人**：
   * 房间里已经存在的成员不能被单方面踢掉（CRDT 语义下踢人会造成分歧），
   * 真正的「准入拒绝」在 M9 的房间清单层做（那里才有版本与配额协商上下文）。
   */
  private checkPeerBudget(): void {
    if (this.maxPeers <= 0) return
    const peers = this.roomPeerCount()
    if (peers < this.maxPeers) {
      this.lastPeerCount = peers
      return
    }
    const delta = peers - this.lastPeerCount
    this.lastPeerCount = peers
    if (delta <= 0) return
    this.metrics.peerLimitExceeded += delta
    this.report(
      'limit',
      'peer-count-exceeded',
      `房间人数达到 ${peers}，超过上限 ${this.maxPeers}（只告警，不踢人）`,
    )
  }

  /** 指标快照（深拷贝）：外部拿到后随便改都不会污染内部状态 */
  metricsSnapshot(): ProviderMetrics {
    return {
      ...this.metrics,
      rejected: { ...this.metrics.rejected },
      errorsReported: { ...this.metrics.errorsReported },
    }
  }

  /**
   * 健康快照：给监控面板 / 状态栏用的一次性视图。
   */
  health(): ProviderHealth {
    let peers = 0
    try {
      peers = this.node.services.pubsub.getSubscribers(this.topic)?.length ?? 0
    } catch {
      // pubsub 未就绪
    }
    const elements = countElements(this.doc)
    const paths = pathPointsStats(this.doc, this.maxPathPoints)
    const topo = collectTopology(this.node, this.topic)
    return {
      running: this.running,
      peers,
      elements,
      maxElementCount: this.maxElementCount,
      elementLimitExceeded: this.metrics.elementLimitExceeded,
      maxPathPoints: this.maxPathPoints,
      pathPointsExceeded: this.metrics.pathPointsExceeded,
      pathPoints: {
        pathElements: paths.pathElements,
        totalPoints: paths.totalPoints,
        maxPoints: paths.maxPoints,
        oversized: paths.oversized,
      },
      errors: { ...this.metrics.errorsReported },
      rejected: { ...this.metrics.rejected },
      maxPeers: this.maxPeers,
      peerLimitExceeded: this.metrics.peerLimitExceeded,
      topology: {
        peers: topo.peers,
        direct: topo.direct,
        relayed: topo.relayed,
        unknown: topo.unknown,
        connections: topo.connections,
      },
      bulk: {
        transfersSent: this.metrics.bulkTransfersSent,
        chunksSent: this.metrics.bulkChunksSent,
        chunksReceived: this.metrics.bulkChunksReceived,
        transfersReceived: this.metrics.bulkTransfersReceived,
        rejected: this.metrics.bulkRejected,
      },
      resilience: {
        relays: (() => {
          const snap = this.relays.snapshot()
          return {
            size: snap.size,
            healthy: snap.healthy,
            degraded: snap.degraded,
            down: snap.down,
            current: snap.current,
          }
        })(),
        trackedPeers: this.sweeper.snapshot().peers,
        stalePeers: this.sweeper.stalePeers(Date.now(), this.peerTimeoutMs).length,
        pendingLocalEdits: this.pendingLocalEdits,
      },
      protocol: (() => {
        const snap = this.versions.snapshot()
        return {
          localVersions: [...this.versions.localVersions],
          peers: snap.peers,
          versions: { ...snap.versions },
          incompatible: snap.incompatible,
          incompatiblePeers: [...snap.incompatiblePeers],
        }
      })(),
      // M12：状态历史曲线 / 慢节点 / 拓扑时间序列
      status: {
        samples: this.status.history.size,
        transitions: this.status.history.transitions(),
        connectedRatio: this.status.history.connectedRatio(),
      },
      slowPeers: {
        count: this.slowPeers.slowPeers().length,
        ewmaRttMs: Object.fromEntries(
          this.slowPeers.snapshot().map((i) => [i.peerId, Math.round(i.ewmaRttMs)]),
        ),
      },
      timeline: {
        samples: this.topologyTimeline.size,
        split: this.roomSplit(),
      },
    }
  }

  // ------------------------------------------------------------------
  // 入房 / 重连：主动双向同步（DESIGN.md §3 同步模型第 1 条）
  // ------------------------------------------------------------------

  /**
   * 入房后的自动同步排程。
   *
   * 为什么不能只做一次：GossipSub 的订阅关系需要时间传播，
   * 刚 subscribe 完就查 getSubscribers() 多半是空的。实测 mesh 成形需要
   * 数百毫秒到数秒，因此这里做**递增退避的多轮尝试**，
   * 一旦成功同步到至少一个 peer 就提前结束。
   */
  private scheduleInitialSync(): void {
    let attempt = 0
    const run = (): void => {
      attempt++
      void this.syncWithRoomPeers()
        .then((summary) => {
          if (!this.running) return
          if (summary.synced > 0 || attempt >= this.initialSyncAttempts) return
          this.initialSyncTimer = setTimeout(run, this.initialSyncBackoffMs * attempt)
          this.unrefTimer(this.initialSyncTimer)
        })
        .catch(() => {
          /* 同步失败不影响 Provider 运行，anti-entropy 会兜底 */
        })
    }
    this.initialSyncTimer = setTimeout(run, this.initialSyncDelayMs)
    this.unrefTimer(this.initialSyncTimer)
  }

  /**
   * 找到房间里的其他 peer。
   *
   * ⚠️ 只认 `pubsub.getSubscribers(topic)`，**不把 `node.getPeers()` 混进来**：
   * getPeers 会包含 bootstrap / relay 等非本房间节点，
   * 向它们请求差量会把别的房间的内容拉进来（跨房间数据泄漏）。
   * topic 由房间密钥派生，订阅了这个 topic 才算是同房间。
   *
   * ⚠️ 返回的是**原始 PeerId 对象**而不是字符串：`dialProtocol()` 要的是 PeerId，
   * 传字符串会直接抛错（踩过一次：主动同步全部失败，anti-entropy 却正常）。
   */
  private roomPeers(): any[] {
    const self = String(this.node.peerId)
    const peers: any[] = []
    const seen = new Set<string>()
    try {
      const subs = this.node.services.pubsub.getSubscribers(this.topic) ?? []
      for (const peer of subs) {
        const id = String(peer)
        if (id === self || seen.has(id)) continue
        seen.add(id)
        peers.push(peer)
      }
    } catch {
      // pubsub 尚未就绪
    }
    return peers
  }

  /**
   * 与房间内所有已知 peer 主动做一次双向差量同步（并交换全量 awareness）。
   *
   * @returns 本轮的候选 peer 数、成功数与失败数
   */
  async syncWithRoomPeers(): Promise<SyncSummary> {
    const candidates = this.roomPeers()
    const summary: SyncSummary = { candidates: candidates.length, synced: 0, errors: 0 }
    for (const peer of candidates) {
      const id = String(peer)
      if (this.syncedPeers.has(id)) continue
      // M9：同步之前先核对房间清单（不兼容 → 拒绝，不同步）
      if (this.manifest && !(await this.requestManifest(peer))) continue
      try {
        const res = await this.syncWith(peer, this.syncTimeoutMs)
        if (res.gotTheirStep2 || res.sentOurStep2) {
          this.syncedPeers.add(id)
          summary.synced++
          this.metrics.peerSyncs++
          // M7：同步上对端即视为「已连接」
          this.status.transition('connected', `已连接房间（${summary.synced} 个节点）`, 0)
        }
      } catch (err) {
        summary.errors++
        this.metrics.peerSyncErrors++
        this.report('sync', 'peer-sync-failed', '与房间内 peer 的主动同步失败', {
          peer: id,
          detail: err,
        })
        continue
      }
      if (this.awarenessExchange) {
        try {
          if (await this.exchangeAwarenessWith(peer, this.syncTimeoutMs)) {
            this.metrics.awarenessExchanges++
          }
        } catch (err) {
          // awareness 是 best-effort，失败不影响同步结果
          this.report('awareness', 'exchange-failed', 'awareness 全量交换失败', {
            peer: id,
            detail: err,
          })
        }
      }
    }
    return summary
  }

  /**
   * 重连回调：新连接建立后，等订阅关系传播一小会儿，
   * 确认对方确实在同一个房间（是本房间订阅者）再同步。
   */
  private async onPeerConnected(peerId: any): Promise<void> {
    if (!this.running) return
    const id = String(peerId)
    if (id === String(this.node.peerId)) return
    if (this.syncedPeers.has(id)) return
    // 订阅关系可能还没传播到本地，稍等一拍再判断
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (!this.running) return
    // 取房间成员的**原始 PeerId 对象**（不是字符串）：dialProtocol() 只认 PeerId 对象，
    // 传字符串会抛 `multiaddrs[0].getComponents is not a function`。
    const roomPeer = this.roomPeers().find((p) => String(p) === id)
    if (!roomPeer) return // 不是本房间成员，不主动同步
    // M11：数据交换之前先协商协议版本 —— 没有共同版本就**明确拒绝**
    if (!(await this.negotiateVersionWith(roomPeer, id))) return
    // M9：数据交换之前先核对房间清单 —— 不兼容就**明确拒绝**，一个字节都不同步
    if (this.manifest && !(await this.requestManifest(roomPeer))) return
    try {
      const res = await this.syncWith(roomPeer, this.syncTimeoutMs)
      if (res.gotTheirStep2 || res.sentOurStep2) {
        this.syncedPeers.add(id)
        this.metrics.peerSyncs++
        this.status.transition('connected', '已重新连接房间', 0)
      }
    } catch (err) {
      this.metrics.peerSyncErrors++
      this.report('sync', 'peer-connect-sync-failed', '重连后的主动同步失败', {
        peer: id,
        detail: err,
      })
      return
    }
    if (this.awarenessExchange) {
      try {
        if (await this.exchangeAwarenessWith(roomPeer, this.syncTimeoutMs)) {
          this.metrics.awarenessExchanges++
        }
      } catch (err) {
        // best-effort
        this.report('awareness', 'exchange-failed', '重连后的 awareness 交换失败', {
          peer: id,
          detail: err,
        })
      }
    }
  }

  /**
   * 把本地全量 awareness 状态写进一条流。
   *
   * @returns 实际写出的字节数（无状态时为 0）
   */
  private sendFullAwareness(stream: AnyStream): number {
    const ids = Array.from(this.awareness.getStates().keys())
    if (ids.length === 0) return 0
    try {
      const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids)
      stream.send(encodeFrame(payload))
      return payload.length
    } catch {
      return 0
    }
  }

  /**
   * 与对端交换**全量** awareness 状态。
   *
   * 方向是双向的：我们先把自己的全量状态推过去，再读对方的全量状态。
   * 对端的 awareness 流 handler 在被拨通时就会主动推全量状态，
   * 因此这里只要读一帧即可。
   *
   * ⚠️ 流必须**显式关掉**：这条流是「一次性」的（读完一帧就没用了），
   * 不关的话每次兜底刷新都会漏一条流（libp2p 虽有 idle timeout 兜底，
   * 但那是 30s 级别的资源占用，不该依赖）。
   */
  async exchangeAwarenessWith(peerId: any, timeoutMs = this.syncTimeoutMs): Promise<boolean> {
    const stream = await this.node.dialProtocol(peerId, AWARE_PROTOCOL)
    try {
      this.sendFullAwareness(stream)

      const reader = new FrameReader()
      const iterator = stream[Symbol.asyncIterator]() // 迭代器只建一次，否则会丢缓冲
      const deadline = Date.now() + timeoutMs
      let got = false
      /**
       * 还没结束的 `iterator.next()`。
       *
       * ⚠️ 超时那一轮会**放弃**这次 next()，但那个 promise 还挂着。
       *    等流被关掉时它会 reject（reason 可能是 libp2p 的 close 事件对象），
       *    而此时已经没人 await 它 → **未捕获 rejection**（Node 默认直接打死进程）。
       *    所以必须留着它，循环结束后显式吞掉。
       */
      let pendingNext: Promise<any> | null = null
      while (!got && Date.now() < deadline) {
        let result: any
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          // iterator.next() 没有新数据时会一直挂着，因此必须用 race 加超时保护
          const timerPromise = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))
          })
          this.unrefTimer(timer) // Node 下别让超时定时器吊住进程退出
          const nextPromise = iterator.next()
          pendingNext = nextPromise
          result = await Promise.race([nextPromise, timerPromise])
          // 本轮 next() 已经落地（成功或失败），不再是「悬空」的 promise
          if (pendingNext === nextPromise) pendingNext = null
        } catch {
          break // 对端重置/关闭
        } finally {
          // 定时器必须清掉：否则每轮循环都会留一个 pending 的 setTimeout
          if (timer !== null) clearTimeout(timer)
        }
        if (result === null || result.done) break
        reader.push(toBytes(result.value))
        for (const frame of reader.frames()) {
          if (frame.length === 0) continue
          applyAwarenessKeepAlive(this.awareness, frame, ORIGIN.STREAM)
          got = true
        }
      }
      if (pendingNext !== null) {
        // 悬空的 next()：流关闭时它会 reject，必须显式吞掉，否则进程被未捕获 rejection 带走
        pendingNext.catch(() => {})
      }
      return got
    } finally {
      await this.closeStreamQuietly(stream)
    }
  }

  /**
   * 安静地关掉一条流。
   *
   * ⚠️ **必须 await**，否则会打死进程：
   *   libp2p 的 `close()` 内部用 `pEvent(this, 'idle'|'drain', { rejectionEvents: ['close'] })`
   *   —— 流在关闭过程中被对端重置/断开时，这个 promise 会**以 close 事件对象为 reason reject**。
   *   不 await 的话，rejection 就成了「未捕获的 promise rejection」，
   *   Node 默认行为是 `ERR_UNHANDLED_REJECTION` **直接终止进程**。
   *   （M5f 回归实测：awareness 兜底刷新关流时把整个烟测进程带走了。）
   *
   * 同时加超时兜底：对端异常时 close() 可能一直挂着，不能把调用方拖住。
   *
   * @param stream 要关闭的流
   * @param timeoutMs 最长等待时间（毫秒），默认 2s
   */
  private async closeStreamQuietly(stream: AnyStream, timeoutMs = 2_000): Promise<void> {
    try {
      const closing = stream?.close?.()
      if (!closing || typeof closing.then !== 'function') return
      // close() 的 rejection 已被这里接住：吞掉「对端已走」这类预期错误
      const settled = closing.catch(() => {})
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        })
        this.unrefTimer(timer)
        await Promise.race([settled, timeout])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    } catch {
      // 忽略：关闭失败不影响结果
    }
  }

  /** 让定时器不吊住 Node 进程退出 */
  private unrefTimer(timer: unknown): void {
    const t = timer as { unref?: () => void }
    t?.unref?.()
  }

  // ------------------------------------------------------------------
  // awareness 兜底刷新（成员可见性的第二条腿）
  //
  // 为什么需要：gossipsub 的 awareness topic 是 **best-effort** 的，消息不重放。
  // 发出时对方还没订阅 / 消息被守卫限流丢掉 → 对方就再也学不到本地的状态，
  // 于是出现「CRDT 数据双向收敛（元素数一致）但成员数单向可见」的不对称。
  // 这条兜底通路**不依赖 gossipsub**：走点对点 awareness 流。
  // ------------------------------------------------------------------

  /** 启动 awareness 兜底刷新定时器（start() 调用；stop() 里清掉） */
  private startAwarenessRefresh(): void {
    if (this.awarenessRefreshIntervalMs <= 0) return
    this.awarenessRefreshTimer = setInterval(() => {
      void this.refreshAwareness().catch(() => {
        // 兜底刷新失败不能冒泡成未捕获异常（provider 已停止 / 节点已关闭）
      })
    }, this.awarenessRefreshIntervalMs)
    this.unrefTimer(this.awarenessRefreshTimer)
  }

  /**
   * 执行一轮 awareness 兜底刷新（provider 定时器每 10s 调一次；也可由 app 层手动调）。
   *
   * 两件事：
   *   1. **本地续期**：把本地 awareness 的 clock 往前推一格并重新 publish 到
   *      awareTopic。y-protocols 自己每 15s 续一次，但浏览器后台标签页的定时器
   *      会被降频（最快 1 分钟一次），一旦超过 30s 的 TTL，
   *      对端就会把本地成员当成掉线删掉 —— 这里用 10s 把它兜住。
   *   2. **全量交换**：与房间内已知 peer 逐个做一次全量 awareness 交换
   *      （点对点流）。这是**不依赖 gossipsub** 的兜底通道：
   *      即使 gossipsub 那条通道的消息全丢了，双方仍能互见。
   *
   * @returns 本轮**成功**读到对端全量状态的对端数（0 = 没有对端或全部失败）
   */
  async refreshAwareness(): Promise<number> {
    if (!this.running) return 0
    // 上一轮还没跑完就跳过：避免慢对端把轮次叠成雪崩
    if (this.awarenessRefreshInFlight) return 0
    this.awarenessRefreshInFlight = true
    try {
      this.metrics.awarenessRefreshRuns++
      const peers = this.roomPeers()
      // 房间里没人时不做续期：publish 会因为「没有订阅者」而失败，
      // 白白在错误日志里刷屏（单人房间最常见）。
      if (peers.length > 0) this.renewLocalAwareness()

      let exchanged = 0
      const results = await Promise.all(
        peers.map(async (peer) => {
          try {
            return await this.exchangeAwarenessWith(peer, this.awarenessExchangeTimeoutMs)
          } catch (err) {
            this.report('awareness', 'exchange-failed', 'awareness 全量交换失败', {
              peer: String(peer),
              detail: err,
            })
            return false
          }
        }),
      )
      for (const ok of results) {
        if (ok) {
          this.metrics.awarenessExchanges++
          exchanged++
        }
      }
      this.metrics.awarenessRefreshErrors += peers.length - exchanged
      return exchanged
    } finally {
      this.awarenessRefreshInFlight = false
    }
  }

  /**
   * 本地 awareness 续期：把本地 clock 往前推一格（内容不变）。
   *
   * 走 y-protocols 自己的 `setLocalState` 通道：它会 emit 'update'，
   * 于是 provider 既有的 awareness 广播逻辑会把本地状态重新 publish 到
   * awareTopic —— **不需要**在这里重复实现一遍 publish。
   *
   * ⚠️ 状态**内容**不变，所以 y-protocols 不会 emit 'change'，
   * 应用层的成员栏不会因此重渲染。
   */
  private renewLocalAwareness(): void {
    const state = this.awareness.getLocalState?.()
    if (state === null || state === undefined) return
    try {
      this.awareness.setLocalState(state)
    } catch {
      // 忽略：awareness 已被销毁（app 层离开房间）时不该影响主流程
    }
  }

  /**
   * 消息准入：走 RoomGuard（一致性 + 白名单 + 限流 + 体积）。
   * 拒绝一律计数上报 —— 静默丢弃是最难排查的故障模式。
   */
  private acceptMessage(detail: any, channel: 'topic' | 'awareness'): boolean {
    const verdict = this.guard.check(
      {
        from: detail.from,
        key: detail.key,
        signature: detail.signature,
        data: toBytes(detail.data),
      },
      channel,
    )
    if (verdict.ok) return true
    this.metrics.rejected[verdict.reason]++
    this.report('guard', verdict.reason, `消息被守卫拒绝（${channel}）`, {
      peer: verdict.peerId,
    })
    return false
  }

  /** 流级准入：白名单 + 字节配额 */
  private acceptStream(connection: any): boolean {
    if (!connection || !connection.remotePeer) return true // 无连接信息时不误杀
    const peer = String(connection.remotePeer)
    // M9：**被拒绝的对端，其入站协议流一律拒收**。
    //
    // 这是「拒绝」最硬的一道闸。传输层的 TCP 连接并不一定能靠
    // `conn.close()` / `conn.abort()` 立刻消失 —— libp2p 的自动重拨
    // （auto-dial、gossipsub peer exchange）可能很快又把连接建回来。
    // 所以「拒绝」不能建立在「连接断了」这个不稳定的前提上，
    // 必须建立在「这个 peer 的任何流都开不起来、数据一律不落地」上。
    if (this.rejectedPeers.has(peer)) return false
    const verdict = this.guard.checkStreamPeer(peer)
    if (verdict.ok) return true
    this.metrics.rejected[verdict.reason]++
    this.report('guard', verdict.reason, '流级准入被拒', { peer })
    return false
  }

  /** 流级单帧体积判定：超过上限直接拒收并计数 */
  private acceptFrame(sizeBytes: number, peer?: string): boolean {
    const verdict = this.guard.checkStreamPayload(sizeBytes, peer)
    if (verdict.ok) return true
    this.metrics.rejected[verdict.reason]++
    this.report('guard', verdict.reason, `帧体积超限（${sizeBytes} B）`, { peer })
    return false
  }

  // ------------------------------------------------------------------
  // anti-entropy（DESIGN.md §3 兜底机制，间隔 30s）
  // ------------------------------------------------------------------

  private startAntiEntropy(): void {
    if (this.antiEntropyIntervalMs <= 0) return
    this.antiEntropyTimer = setInterval(() => {
      void this.antiEntropyTick()
    }, this.antiEntropyIntervalMs)
    // Node 下不要让定时器吊住进程退出
    const timer = this.antiEntropyTimer as unknown as { unref?: () => void }
    timer?.unref?.()
  }

  /**
   * 执行一轮 anti-entropy：与 topic 上的每个 peer 双向交换 state vector 并补差量。
   *
   * 复用既有的 sync 流协议（step1/step2），不另造协议：
   *   - 收到对端 step1 → 我们的 handler 会回 step2（差量），同时我们也把自己的 step1 发过去；
   *   - 收到对端 step2 → 差量被 applyUpdate 进本地 doc。
   * 因此一轮下来双方都收敛，**不需要额外的「是否收敛」协议**。
   *
   * 收敛判定口径：
   *   - 「我们从对端补回了数据」= 本地 state vector 在这一轮中发生变化；
   *   - 「我们向对端补推了数据」= 我们发给对端的 step2 差量字节数 > EMPTY_DIFF_THRESHOLD。
   */
  async antiEntropyTick(): Promise<AntiEntropyReport> {
    const report: AntiEntropyReport = { peers: 0, checked: 0, repaired: 0, pushed: 0, errors: 0 }
    if (!this.running) return report
    this.metrics.antiEntropyRuns++
    // M8 兜底：即使订阅变更事件丢了，这一轮也能把人数配额补上
    this.checkPeerBudget()

    let peers: any[] = []
    try {
      const pubsub = this.node.services.pubsub
      peers = pubsub.getSubscribers(this.topic) ?? []
    } catch {
      return report
    }
    report.peers = peers.length

    const self = String(this.node.peerId)
    for (const peer of peers) {
      const peerId = String(peer)
      if (peerId === self) continue
      try {
        const before = Y.encodeStateVector(this.doc)
        const res = await this.syncWith(peer, this.antiEntropyTimeoutMs)
        const after = Y.encodeStateVector(this.doc)
        report.checked++
        if (res.gotTheirStep2 || res.sentOurStep2) {
          // 已经同步过，后续的入房/重连主动同步可以跳过这个 peer
          this.syncedPeers.add(peerId)
        }
        if (!stateVectorEquals(before, after)) {
          report.repaired++
          this.metrics.antiEntropyRepairs++
        }
        if (res.ourDiffBytes > EMPTY_DIFF_THRESHOLD) {
          report.pushed++
          this.metrics.antiEntropyPushes++
        }
      } catch (err) {
        report.errors++
        this.metrics.antiEntropyErrors++
        this.report('sync', 'anti-entropy-error', 'anti-entropy 与某个 peer 交互失败', {
          peer: peerId,
          detail: err,
        })
      }
    }
    return report
  }

  /**
   * 记一次往返时延采样（M12 · M10-a）。
   *
   * ⚠️ 慢节点**只标记不处置**：不踢、不降权、不影响数据流。
   * 远端写入一律不丢弃（M9/M10 的既有口径）。
   */
  private notePeerRtt(peerId: string, rttMs: number): void {
    const info = this.slowPeers.record(peerId, rttMs)
    if (info.slow && !this.slowPeerIds.has(info.peerId)) {
      this.slowPeerIds.add(info.peerId)
      this.metrics.slowPeersDetected++
      this.report(
        'internal',
        'slow-peer-detected',
        `对端往返时延偏高（EWMA ${Math.round(info.ewmaRttMs)}ms），已标记为慢节点（只提示，不处置）`,
        { peer: info.peerId },
      )
    } else if (!info.slow && this.slowPeerIds.has(info.peerId)) {
      this.slowPeerIds.delete(info.peerId)
      this.metrics.slowPeersDetected = Math.max(0, this.metrics.slowPeersDetected - 1)
    }
  }

  /**
   * 晚加入 / 重连：与 peer **双向**交换差量。
   * 完成条件有两个：收到对方 step2（拉到对方增量）且已回送自己的 step2
   * （对方才能拉到自己的增量）。收到第一个 step2 就 break 会丢掉反向数据。
   */
  async syncWith(peerId: any, timeoutMs = this.syncTimeoutMs): Promise<{
    gotTheirStep2: boolean
    sentOurStep2: boolean
    /** 对端发来的 state vector（对方 step1 帧里解析出来的） */
    theirStateVector: Uint8Array | null
    /** 我们发给对端的差量字节数（step2 帧长度） */
    ourDiffBytes: number
  }> {
    const stream = await this.node.dialProtocol(peerId, SYNC_PROTOCOL)
    stream.send(encodeFrame(encodeStep1(this.doc)))
    // M12：慢节点识别的时延采样起点（发出 step1 → 收到对端首帧 ≈ 一次往返）
    const rttStartedAt = Date.now()

    const reader = new FrameReader()
    const iterator = stream[Symbol.asyncIterator]() // 迭代器只建一次，否则会丢缓冲
    /** 本条流的 bulk 重组器 */
    const assembler = new BulkAssembler(this.guard.maxStreamBytes)
    let gotTheirStep2 = false
    let sentOurStep2 = false
    let theirStateVector: Uint8Array | null = null
    let ourDiffBytes = 0
    let firstFrameSeen = false
    const deadline = Date.now() + timeoutMs
    /**
     * 还没结束的 `iterator.next()`（详见 exchangeAwarenessWith 里的同名变量）：
     * 超时那一轮会放弃这次 next()，但 promise 还挂着；等流被关掉时它会 reject，
     * 届时已无人 await → **未捕获 rejection**（Node 默认直接终止进程）。
     */
    let pendingNext: Promise<any> | null = null

    while (!(gotTheirStep2 && sentOurStep2) && Date.now() < deadline) {
      let chunk: Uint8Array
      try {
        // iterator.next() 在没有新数据时会无限期挂起，
        // 因此必须用 Promise.race 加超时保护，否则 deadline 检查形同虚设。
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        )
        const nextPromise = iterator.next()
        pendingNext = nextPromise
        const result: any = await Promise.race([nextPromise, timer])
        if (pendingNext === nextPromise) pendingNext = null
        if (result === null) break
        if (result.done) break
        chunk = result.value
      } catch {
        break // 对端重置/关闭
      }
      reader.push(toBytes(chunk))
      for (const rawFrame of reader.frames()) {
        // M12：收到对端首帧 = 一次往返完成 → 记一次时延样本（慢节点识别的输入）
        if (!firstFrameSeen) {
          firstFrameSeen = true
          this.notePeerRtt(String(peerId), Date.now() - rttStartedAt)
        }
        // bulk 分片：重组完成前先攒着
        let frame = rawFrame
        if (isBulkFrame(frame)) {
          this.metrics.bulkChunksReceived++
          if (decodeBulkFrame(frame) === null) {
            this.metrics.bulkRejected++
            this.report('bulk', 'malformed-chunk', '收到畸形的 bulk 分片帧（已丢弃）', { peer: String(peerId) })
            continue
          }
          const complete = assembler.accept(frame)
          if (complete === null) continue // 等后续分片
          this.metrics.bulkTransfersReceived++
          frame = complete
        }
        // step1 帧里带着对端的 state vector —— 先取出来做差量度量
        const theirSv = readSyncStep1StateVector(frame)
        if (theirSv !== null) theirStateVector = theirSv
        const { type, reply } = readSyncFrame(frame, this.doc)
        this.checkRemoteElementBudget()
    this.checkRemotePathBudget()
        if (reply) {
          // 自己的差量也可能很大（对端落后很多时）→ 同样要能走分片
          this.sendSyncPayload(stream, reply)
          if (type === SYNC_MESSAGE.STEP1) {
            sentOurStep2 = true // 已回送自己的差量
            ourDiffBytes += reply.length
          }
        }
        if (type === SYNC_MESSAGE.STEP2) gotTheirStep2 = true // 已收到对方的差量
      }
    }
    if (pendingNext !== null) {
      // 悬空的 next()：流关闭时它会 reject，必须显式吞掉，否则进程被未捕获 rejection 带走
      pendingNext.catch(() => {})
    }
    const result = { gotTheirStep2, sentOurStep2, theirStateVector, ourDiffBytes }
    // M10：判断断线期间的本地编辑是否已经送出去了
    this.noteSyncOutcome(result)
    return result
  }

  /** awareness 走专用点对点流（低延迟通道） */
  async sendAwarenessOverStream(peerId: any, clientIds: number[]): Promise<void> {
    const stream = await this.node.dialProtocol(peerId, AWARE_PROTOCOL)
    const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, clientIds)
    stream.send(encodeFrame(payload))
  }
}
