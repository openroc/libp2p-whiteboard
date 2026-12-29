/**
 * 令牌桶限流（纯逻辑，无网络依赖）。
 *
 * 口径对应 DESIGN.md §9.4：
 *   - 令牌桶按发布者（peerId）分别计数；
 *   - 突发容量与匀速补充速率分离：capacity 决定单次突发上限，refillPerSec 决定长期速率；
 *   - 超限的包**丢弃并计分，不 disconnect**（避免误伤弱网重传）。
 *
 * 为什么放在 core 而不是 net：
 *   令牌桶是纯算法，不依赖 libp2p，放 core 可以脱离网络单测；
 *   net/guard.ts 只负责把 libp2p 的消息事件翻译成「谁消耗了多少令牌」。
 */

/** 令牌桶默认参数（DESIGN.md §9.4 的 RATE = { tokens: 50, refillPerSec: 25 }） */
export const DEFAULT_RATE_LIMIT = {
  /** 桶容量：允许的突发量 */
  capacity: 50,
  /** 每秒补充的令牌数：长期平均速率 */
  refillPerSec: 25,
} as const

export interface TokenBucketOptions {
  /** 桶容量，默认 50 */
  capacity?: number
  /** 每秒补充速率，默认 25 */
  refillPerSec?: number
  /** 当前令牌数，缺省从 capacity 开始 */
  tokens?: number
  /** 上次补充时间戳（毫秒），缺省视为当前时刻 */
  now?: number
}

export interface TokenBucketState {
  /** 当前剩余令牌（可能是小数） */
  tokens: number
  /** 上次补充时间戳（毫秒） */
  lastRefillAt: number
}

/**
 * 单个令牌桶。
 * 用「惰性补充」实现：不跑定时器，取用时按经过的时间补足令牌，
 * 因此不会有后台句柄泄漏，测试也不需要 fake timer。
 */
export class TokenBucket {
  readonly capacity: number
  readonly refillPerSec: number

  private tokens: number
  /**
   * 上次补充的时间锚点。
   *
   * ⚠️ 初始为 null：**首次使用时的 now 作为锚点**，而不是构造时的 Date.now()。
   *   原因：调用方可能传入自定义时间轴（例如测试里的虚拟时间），
   *   若用构造时刻做锚点，后面传入更早的时间会让 elapsed 为负 → 永远不补充令牌。
   */
  private lastRefillAt: number | null

  constructor(options: TokenBucketOptions = {}) {
    this.capacity = options.capacity ?? DEFAULT_RATE_LIMIT.capacity
    this.refillPerSec = options.refillPerSec ?? DEFAULT_RATE_LIMIT.refillPerSec
    this.tokens = options.tokens ?? this.capacity
    this.lastRefillAt = options.now ?? null
    if (this.capacity <= 0) throw new Error('token bucket capacity must be > 0')
    if (this.refillPerSec < 0) throw new Error('token bucket refillPerSec must be >= 0')
  }

  /** 按经过时间补充令牌 */
  private refill(now: number): void {
    // 首次使用：以当前时刻为锚点，不补充（桶初始就是满的）
    if (this.lastRefillAt === null) {
      this.lastRefillAt = now
      return
    }
    const elapsedMs = now - this.lastRefillAt
    if (elapsedMs <= 0) return
    this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSec)
    this.lastRefillAt = now
  }

  /**
   * 尝试消费 n 个令牌。
   * @returns true = 放行；false = 超限，调用方应丢弃该消息并计分
   */
  tryConsume(n = 1, now = Date.now()): boolean {
    this.refill(now)
    if (this.tokens >= n) {
      this.tokens -= n
      return true
    }
    return false
  }

  /** 当前剩余令牌（只读查询，不修改状态） */
  available(now = Date.now()): number {
    if (this.lastRefillAt === null) return Math.min(this.capacity, this.tokens)
    const elapsedMs = Math.max(0, now - this.lastRefillAt)
    return Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSec)
  }

  /** 导出内部状态（便于持久化 / 断言）；lastRefillAt 为 0 表示「尚未使用过」 */
  snapshot(): TokenBucketState {
    return { tokens: this.tokens, lastRefillAt: this.lastRefillAt ?? 0 }
  }
}

/**
 * 按 key（通常是 peerId）分桶的限流器。
 * 带惰性回收：长时间不活跃的桶会被清掉，避免内存无限增长。
 */
export class KeyedRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>()

  constructor(
    private readonly options: TokenBucketOptions = {},
    /** 桶闲置多久后回收（毫秒），默认 10 分钟 */
    private readonly idleTtlMs = 10 * 60 * 1000,
  ) {}

  /** 某个 key 的桶当前是否还有配额（不消费） */
  hasQuota(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key)
    if (!bucket) return true
    return bucket.available(now) >= 1
  }
  /**
   * 尝试为 key 消费 1 个令牌。
   * @returns true = 放行
   */
  tryConsume(key: string, now = Date.now()): boolean {
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = new TokenBucket({ ...this.options, now })
      this.buckets.set(key, bucket)
    }
    const ok = bucket.tryConsume(1, now)
    this.evictIdle(now)
    return ok
  }

  /** 回收闲置过久的桶 */
  evictIdle(now = Date.now()): void {
    for (const [key, bucket] of this.buckets) {
      const last = bucket.snapshot().lastRefillAt
      // lastRefillAt === 0 表示这个桶从没被用过，不参与回收
      if (last !== 0 && now - last > this.idleTtlMs) {
        this.buckets.delete(key)
      }
    }
  }

  /** 当前桶数量（便于断言 / 指标） */
  get size(): number {
    return this.buckets.size
  }

  /** 清空所有桶 */
  reset(): void {
    this.buckets.clear()
  }
}
