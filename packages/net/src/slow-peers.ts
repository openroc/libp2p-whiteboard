/**
 * 慢节点识别（M12 · M10-a 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要它
 *
 * M10 做了**僵尸**判定：静默超时 + 主动探测失败 → 断连接。
 * 但还有一类对端**不僵尸、只是慢**：它活着、探测也回，只是
 * 每次往返要 3 秒。
 *
 * 这类对端**不能清理** —— 清理了就等于把一个只是慢的节点踢出房间，
 * 而它在弱网环境下本来就能工作。但它**必须被识别出来**，
 * 因为运营要回答的问题是：
 *
 * - 「这个房间为什么卡？」→ 答案是「有 3 个慢节点」还是「是带宽问题」？
 * - 「要不要扩容 / 换 relay？」→ 慢节点的分布直接决定动作。
 *
 * ## 口径
 *
 * - 用 **EWMA**（指数加权移动平均）而不是「最后一次 RTT」：
 *   单次抖动不该把一个正常节点打成慢节点。
 * - **样本数门槛**（`minSamples`，默认 3）：样本不够就**不下结论**。
 *   只采样过一次的节点不算慢 —— 那一次可能是它正在做别的事。
 * - **阈值**（`slowRttMs`，默认 1500）：EWMA 超过它才算慢。
 *
 * ⚠️ 本模块**只观测不处置**：慢节点不踢、不降权、不影响数据流。
 * 远端写入一律不丢弃（M9/M10 的既有口径）。
 */

/** 慢节点跟踪器的默认参数 */
export interface SlowPeerOptions {
  /** EWMA 的平滑系数（0..1，越大越看重最近一次），默认 0.3 */
  alpha?: number
  /** 判定慢节点所需的**最少样本数**，默认 3 */
  minSamples?: number
  /** 慢节点的往返时延阈值（毫秒），默认 1500 */
  slowRttMs?: number
  /** 时钟（可注入，便于逐值断言） */
  now?: () => number
}

/** 一个对端的慢节点判定结果 */
export interface SlowPeerInfo {
  /** 对端 peerId */
  peerId: string
  /** 当前 EWMA 往返时延（毫秒） */
  ewmaRttMs: number
  /** 已累计的样本数 */
  samples: number
  /** 是否判定为慢节点 */
  slow: boolean
  /** 最近一次采样时刻 */
  lastAt: number
}

/** 慢节点跟踪器 */
export class SlowPeerTracker {
  private readonly alpha: number
  private readonly minSamples: number
  private readonly slowRttMs: number
  private readonly now: () => number
  private readonly peers = new Map<string, SlowPeerInfo>()

  constructor(options: SlowPeerOptions = {}) {
    this.alpha = Math.min(1, Math.max(0.01, options.alpha ?? 0.3))
    this.minSamples = Math.max(1, Math.floor(options.minSamples ?? 3))
    this.slowRttMs = Math.max(0, options.slowRttMs ?? 1500)
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 记一次往返时延采样。
   *
   * @param peerId 对端 peerId
   * @param rttMs 往返时延（毫秒）
   */
  record(peerId: string, rttMs: number, at?: number): SlowPeerInfo {
    const when = at ?? this.now()
    const value = Math.max(0, Number.isFinite(rttMs) ? rttMs : 0)
    const prev = this.peers.get(peerId)
    if (!prev) {
      const info: SlowPeerInfo = {
        peerId,
        ewmaRttMs: value,
        samples: 1,
        slow: false,
        lastAt: when,
      }
      this.peers.set(peerId, info)
      return { ...info }
    }
    const ewma = this.alpha * value + (1 - this.alpha) * prev.ewmaRttMs
    const samples = prev.samples + 1
    const info: SlowPeerInfo = {
      peerId,
      ewmaRttMs: ewma,
      samples,
      slow: samples >= this.minSamples && ewma >= this.slowRttMs,
      lastAt: when,
    }
    this.peers.set(peerId, info)
    return { ...info }
  }

  /** 某个对端当前的判定（没有采样过返回 null） */
  info(peerId: string): SlowPeerInfo | null {
    const v = this.peers.get(peerId)
    return v ? { ...v } : null
  }

  /** 某个对端是否被判为慢节点 */
  isSlow(peerId: string): boolean {
    return this.peers.get(peerId)?.slow === true
  }

  /** 全部被判为慢节点的对端 id */
  slowPeers(): string[] {
    const out: string[] = []
    for (const [id, info] of this.peers) if (info.slow) out.push(id)
    return out
  }

  /** 全部对端的判定结果 */
  snapshot(): SlowPeerInfo[] {
    const out: SlowPeerInfo[] = []
    for (const info of this.peers.values()) out.push({ ...info })
    return out
  }

  /** 忘了某个对端（它离开房间了） */
  forget(peerId: string): void {
    this.peers.delete(peerId)
  }

  /** 清空 */
  clear(): void {
    this.peers.clear()
  }
}
