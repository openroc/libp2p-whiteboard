/**
 * 房间准入与限流守卫（DESIGN.md §9.3 / §9.4）。
 *
 * 三道闸（DESIGN.md §9.3 原文口径）：
 *   1. **topic 保密**：topic 由房间密钥派生，未持钥者根本订阅不到；
 *   2. **签名一致性**：GossipSub 的 message 事件必然带发布者公钥与签名，
 *      用 `peerIdFromPublicKey(key)` 反推出 PeerId，必须与 `from` 完全相等；
 *   3. **可选成员白名单**：为空 = 不启用（收紧项，不是必需项）。
 *
 * ⚠️ 实测口径修正（libp2p@3.6.2 + @libp2p/gossipsub@17.2.9，探针 tools/smoke/probe-auth.mjs）：
 *   `detail.from` 是 **PeerId 对象**（不是 string）；
 *   `detail.key`  是 **PublicKey 对象**（不是 Uint8Array）。
 *   因此一致性比较必须写成 `peerIdFromPublicKey(key).toString() === String(from)`。
 *
 * 关于验签：GossipSub 在把消息派发给 `message` 事件**之前**已经用发布者公钥验过签名，
 * 签不过的消息根本不会出现在事件流里。所以本层做的是「公钥 ↔ from 同源」这一层
 * 额外确认（防止上游把 from 与 key 拼错、或未来上游变更），**不重复验签**。
 */
import { peerIdFromPublicKey } from '@libp2p/peer-id'
import type { PeerId } from '@libp2p/interface'
import type { PublicKey } from '@libp2p/interface'
import {
  KeyedRateLimiter,
  DEFAULT_RATE_LIMIT,
  MAX_UPDATE_BYTES,
  type TokenBucketOptions,
} from '@libp2p-whiteboard/core'

/** 一条 GossipSub 消息中我们关心的字段（与 gossipsub 的 SignedMessage 对齐） */
export interface GuardMessage {
  /** 发布者 PeerId（对象，不是字符串） */
  from: PeerId
  /** 发布者公钥（对象，不是字节数组） */
  key?: PublicKey
  /** 发布者签名 */
  signature?: Uint8Array
  /** 消息载荷 */
  data: Uint8Array
}

/** 准入判定结果 */
export type GuardVerdict =
  | { ok: true; peerId: string }
  | { ok: false; reason: GuardRejectReason; peerId?: string }

/** 拒绝原因（用于指标分类） */
export type GuardRejectReason =
  | 'missing-key'
  | 'missing-signature'
  | 'key-mismatch'
  | 'not-in-allowlist'
  | 'rate-limited'
  | 'payload-empty'
  | 'payload-too-large'

export interface GuardOptions {
  /** 可选成员白名单：为空 = 不启用 */
  allowlist?: readonly string[]
  /** 单条载荷体积上限，默认 1 MiB */
  maxPayloadBytes?: number
  /** 单条流允许累计接收的字节上限，默认 = maxPayloadBytes * 8 */
  maxStreamBytes?: number
  /** 令牌桶参数，缺省 DESIGN.md §9.4 的 { tokens: 50, refillPerSec: 25 } */
  rate?: TokenBucketOptions
}

/** 频道：主 topic 与 awareness topic 各自独立计量限流 */
export type GuardChannel = 'topic' | 'awareness'

export interface GuardMetrics {
  /** 放行条数 */
  accepted: number
  /** 按原因分类的拒绝条数 */
  rejected: Record<GuardRejectReason, number>
}

function emptyRejects(): Record<GuardRejectReason, number> {
  return {
    'missing-key': 0,
    'missing-signature': 0,
    'key-mismatch': 0,
    'not-in-allowlist': 0,
    'rate-limited': 0,
    'payload-empty': 0,
    'payload-too-large': 0,
  }
}

/**
 * 从公钥反推 PeerId 字符串。
 * @returns PeerId 字符串；公钥无法反推时返回 null
 */
export function peerIdFromKey(key: PublicKey): string | null {
  try {
    return peerIdFromPublicKey(key).toString()
  } catch {
    return null
  }
}

/**
 * 房间守卫：成员校验 + 白名单 + 限流 + 体积上限。
 *
 * 限流按**发布者**分别计数（DESIGN.md §9.4：「令牌桶按 evt.detail.from 计」），
 * 因此一个洪水 peer 不会拖垮整个房间。
 */
export class RoomGuard {
  private readonly allowlist: Set<string>
  private readonly maxPayloadBytes: number
  /** 单条流累计字节上限：防止对端用「多个小帧」绕过单帧体积上限 */
  readonly maxStreamBytes: number
  /** 主 topic 的令牌桶 */
  private readonly topicLimiter: KeyedRateLimiter
  /** awareness topic 的令牌桶（与主 topic 分开计量，光标流不应挤占 CRDT 流量配额） */
  private readonly awarenessLimiter: KeyedRateLimiter

  readonly metrics: GuardMetrics = { accepted: 0, rejected: emptyRejects() }

  constructor(options: GuardOptions = {}) {
    this.allowlist = new Set(options.allowlist ?? [])
    this.maxPayloadBytes = options.maxPayloadBytes ?? MAX_UPDATE_BYTES
    this.maxStreamBytes = options.maxStreamBytes ?? this.maxPayloadBytes * 8
    const rate = {
      capacity: options.rate?.capacity ?? DEFAULT_RATE_LIMIT.capacity,
      refillPerSec: options.rate?.refillPerSec ?? DEFAULT_RATE_LIMIT.refillPerSec,
    }
    this.topicLimiter = new KeyedRateLimiter(rate)
    this.awarenessLimiter = new KeyedRateLimiter(rate)
  }

  /** 单帧体积上限（供流协议判定用） */
  get payloadLimit(): number {
    return this.maxPayloadBytes
  }

  /**
   * 判定一条消息是否准入。
   * 顺序：体积 → 公钥/签名存在性 → 公钥↔from 同源 → 白名单 → 限流。
   *
   * 体积放在最前：超大包是最廉价的攻击，先扔掉最省 CPU。
   *
   * @param channel 频道，决定用哪个令牌桶计量
   */
  check(message: GuardMessage, channel: GuardChannel = 'topic', now = Date.now()): GuardVerdict {
    const data = message.data
    if (data.length === 0) {
      return this.reject('payload-empty')
    }
    if (data.length > this.maxPayloadBytes) {
      return this.reject('payload-too-large')
    }
    if (!message.key) {
      return this.reject('missing-key')
    }
    if (!message.signature || message.signature.length === 0) {
      return this.reject('missing-signature')
    }

    const derived = peerIdFromKey(message.key)
    if (derived === null) {
      return this.reject('key-mismatch')
    }
    const from = String(message.from)
    if (derived !== from) {
      return this.reject('key-mismatch', from)
    }

    if (this.allowlist.size > 0 && !this.allowlist.has(from)) {
      return this.reject('not-in-allowlist', from)
    }

    const limiter = channel === 'awareness' ? this.awarenessLimiter : this.topicLimiter
    if (!limiter.tryConsume(from, now)) {
      return this.reject('rate-limited', from)
    }

    this.metrics.accepted++
    return { ok: true, peerId: from }
  }

  private reject(reason: GuardRejectReason, peerId?: string): GuardVerdict {
    this.metrics.rejected[reason]++
    return peerId === undefined ? { ok: false, reason } : { ok: false, reason, peerId }
  }

  /**
   * 流级准入：白名单 + 字节配额。
   *
   * libp2p 的连接本身已被 Noise 加密并完成身份认证（connection.remotePeer 就是对端 PeerId），
   * 因此流协议**不再需要验签**，只需确认对端在白名单内（若启用了白名单）。
   */
  checkStreamPeer(peerId: string): GuardVerdict {
    if (this.allowlist.size > 0 && !this.allowlist.has(peerId)) {
      return this.reject('not-in-allowlist', peerId)
    }
    return { ok: true, peerId }
  }

  /**
   * 流级**载荷体积**判定。
   *
   * ⚠️ 为什么流协议也要卡体积：GossipSub 侧的体积上限只能挡住走 topic 的消息。
   * 差量同步流（/whiteboard/sync/1.0.0）不受 GossipSub 管辖，
   * 如果流上没有上限，对端就能用一个合法签名、一条合法连接，
   * 绕过 topic 的体积限制推超大增量 —— 实测正是如此（超大包被 topic 拒绝后，
   * 又经 sync 流进了对端文档）。
   */
  checkStreamPayload(sizeBytes: number, peerId?: string): GuardVerdict {
    if (sizeBytes > this.maxPayloadBytes) {
      return this.reject('payload-too-large', peerId)
    }
    return { ok: true, peerId: peerId ?? '' }
  }

  /** 当前限流桶数量（便于断言） */
  get bucketCount(): number {
    return this.topicLimiter.size + this.awarenessLimiter.size
  }
}
