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
  BulkAssembler,
  BULK_CHUNK_BYTES,
  BULK_THRESHOLD_BYTES,
  encodeBulkChunk,
  isBulkFrame,
  decodeBulkFrame,
  splitIntoChunks,
  countElements,
  MAX_ELEMENT_COUNT,
  type Origin,
} from '@libp2p-whiteboard/core'
import { RoomGuard, type GuardOptions, type GuardRejectReason } from './guard.js'
import {
  emptyErrorCounts,
  type ErrorReporter,
  type ProviderErrorCategory,
  type ProviderErrorEvent,
} from './errors.js'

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
  /** 错误上报回调：Provider 每次出错都会调一次（默认不回调 = 保持静默） */
  onError?: ErrorReporter
  /** 元素数配额（默认 `MAX_ELEMENT_COUNT` = 20 万）；传 0 或负数 = 不限制 */
  maxElementCount?: number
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
  /** 按分类计数的错误条数 */
  errors: Record<ProviderErrorCategory, number>
  /** 按原因分类的守卫拒绝条数 */
  rejected: Record<GuardRejectReason, number>
  /** bulk 分片通道的计数 */
  bulk: {
    transfersSent: number
    chunksSent: number
    chunksReceived: number
    transfersReceived: number
    rejected: number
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
  }

  /** 房间守卫：鉴权 + 限流 + 体积上限 */
  readonly guard: RoomGuard

  private readonly syncTimeoutMs: number
  private readonly antiEntropyIntervalMs: number
  private readonly antiEntropyTimeoutMs: number
  private readonly initialSyncDelayMs: number
  private readonly initialSyncAttempts: number
  private readonly initialSyncBackoffMs: number
  private readonly awarenessExchange: boolean
  /** 错误上报回调（可选） */
  private readonly onError?: ErrorReporter
  /** 元素数配额（<= 0 表示不限制） */
  private readonly maxElementCount: number
  private antiEntropyTimer: ReturnType<typeof setInterval> | null = null
  private initialSyncTimer: ReturnType<typeof setTimeout> | null = null
  /** 已完成过一次主动同步的 peer，避免重复拨号 */
  private readonly syncedPeers = new Set<string>()
  /** peer:connect 监听器（stop 时要摘掉） */
  private peerConnectHandler: ((evt: any) => void) | null = null
  /** peer:disconnect 监听器（stop 时要摘掉） */
  private peerDisconnectHandler: ((evt: any) => void) | null = null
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
    this.onError = options.onError
    this.maxElementCount = options.maxElementCount ?? MAX_ELEMENT_COUNT
  }

  async start(): Promise<void> {
    const pubsub = this.node.services.pubsub
    pubsub.subscribe(this.topic)
    pubsub.subscribe(this.awareTopic)
    this.running = true

    // 增量广播：本地变更 → topic
    this.docUpdateHandler = (update: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN.GOSSIPSUB || origin === ORIGIN.SYNC || origin === ORIGIN.SNAPSHOT) return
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
        const data = toBytes(detail.data)
        Y.applyUpdate(this.doc, data, ORIGIN.GOSSIPSUB as unknown as Origin)
        this.metrics.appliedUpdates++
        this.checkRemoteElementBudget()
      } else if (detail.topic === this.awareTopic) {
        if (!this.acceptMessage(detail, 'awareness')) return
        awarenessProtocol.applyAwarenessUpdate(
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
            this.checkRemoteElementBudget()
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
            awarenessProtocol.applyAwarenessUpdate(this.awareness, frame, ORIGIN.STREAM)
          }
        }
      } catch (err) {
        this.metrics.streamErrors++
        this.report('stream', 'awareness-stream-error', 'awareness 流中断', { peer, detail: err })
      }
    })

    // 重连：libp2p 的 'peer:connect' 事件的 detail 就是 PeerId（3.x 实测）
    this.peerConnectHandler = (evt: any) => {
      const peerId = evt?.detail
      if (!peerId) return
      void this.onPeerConnected(peerId)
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
    }
    try {
      this.node.addEventListener?.('peer:disconnect', this.peerDisconnectHandler)
    } catch {
      // 忽略
    }

    this.startAntiEntropy()
    this.scheduleInitialSync()
  }

  /** 停止 Provider：取消订阅、清理 anti-entropy 定时器、摘掉全部监听器 */
  async stop(): Promise<void> {
    this.running = false
    if (this.antiEntropyTimer !== null) {
      clearInterval(this.antiEntropyTimer)
      this.antiEntropyTimer = null
    }
    if (this.initialSyncTimer !== null) {
      clearTimeout(this.initialSyncTimer)
      this.initialSyncTimer = null
    }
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
   * ⚠️ **只告警、不丢弃**（limits.ts 顶部的口径说明）：
   * CRDT 语义下丢弃远端写入会与对端产生分歧，且分歧不可修复。
   */
  private checkRemoteElementBudget(): void {
    if (this.maxElementCount <= 0) return
    const count = countElements(this.doc)
    if (count <= this.maxElementCount) return
    this.metrics.elementLimitExceeded++
    this.report(
      'limit',
      'element-count-exceeded',
      `远端写入使元素数达到 ${count}，超过配额 ${this.maxElementCount}（只告警，不丢弃远端写入）`,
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
    return {
      running: this.running,
      peers,
      elements,
      maxElementCount: this.maxElementCount,
      elementLimitExceeded: this.metrics.elementLimitExceeded,
      errors: { ...this.metrics.errorsReported },
      rejected: { ...this.metrics.rejected },
      bulk: {
        transfersSent: this.metrics.bulkTransfersSent,
        chunksSent: this.metrics.bulkChunksSent,
        chunksReceived: this.metrics.bulkChunksReceived,
        transfersReceived: this.metrics.bulkTransfersReceived,
        rejected: this.metrics.bulkRejected,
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
      try {
        const res = await this.syncWith(peer, this.syncTimeoutMs)
        if (res.gotTheirStep2 || res.sentOurStep2) {
          this.syncedPeers.add(id)
          summary.synced++
          this.metrics.peerSyncs++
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
    try {
      const res = await this.syncWith(roomPeer, this.syncTimeoutMs)
      if (res.gotTheirStep2 || res.sentOurStep2) {
        this.syncedPeers.add(id)
        this.metrics.peerSyncs++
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
   */
  async exchangeAwarenessWith(peerId: any, timeoutMs = this.syncTimeoutMs): Promise<boolean> {
    const stream = await this.node.dialProtocol(peerId, AWARE_PROTOCOL)
    this.sendFullAwareness(stream)

    const reader = new FrameReader()
    const iterator = stream[Symbol.asyncIterator]() // 迭代器只建一次，否则会丢缓冲
    const deadline = Date.now() + timeoutMs
    let got = false
    while (!got && Date.now() < deadline) {
      let result: any
      try {
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        )
        result = await Promise.race([iterator.next(), timer])
      } catch {
        break // 对端重置/关闭
      }
      if (result === null || result.done) break
      reader.push(toBytes(result.value))
      for (const frame of reader.frames()) {
        if (frame.length === 0) continue
        awarenessProtocol.applyAwarenessUpdate(this.awareness, frame, ORIGIN.STREAM)
        got = true
      }
    }
    return got
  }

  /** 让定时器不吊住 Node 进程退出 */
  private unrefTimer(timer: unknown): void {
    const t = timer as { unref?: () => void }
    t?.unref?.()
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

    const reader = new FrameReader()
    const iterator = stream[Symbol.asyncIterator]() // 迭代器只建一次，否则会丢缓冲
    /** 本条流的 bulk 重组器 */
    const assembler = new BulkAssembler(this.guard.maxStreamBytes)
    let gotTheirStep2 = false
    let sentOurStep2 = false
    let theirStateVector: Uint8Array | null = null
    let ourDiffBytes = 0
    const deadline = Date.now() + timeoutMs

    while (!(gotTheirStep2 && sentOurStep2) && Date.now() < deadline) {
      let chunk: Uint8Array
      try {
        // iterator.next() 在没有新数据时会无限期挂起，
        // 因此必须用 Promise.race 加超时保护，否则 deadline 检查形同虚设。
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        )
        const result: any = await Promise.race([iterator.next(), timer])
        if (result === null) break
        if (result.done) break
        chunk = result.value
      } catch {
        break // 对端重置/关闭
      }
      reader.push(toBytes(chunk))
      for (const rawFrame of reader.frames()) {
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
    return { gotTheirStep2, sentOurStep2, theirStateVector, ourDiffBytes }
  }

  /** awareness 走专用点对点流（低延迟通道） */
  async sendAwarenessOverStream(peerId: any, clientIds: number[]): Promise<void> {
    const stream = await this.node.dialProtocol(peerId, AWARE_PROTOCOL)
    const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, clientIds)
    stream.send(encodeFrame(payload))
  }
}
