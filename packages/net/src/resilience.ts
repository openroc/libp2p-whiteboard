/**
 * 韧性层：relay 故障转移 + 僵尸/慢节点清理（M10 落地，DESIGN.md §10.17）。
 *
 * ## 为什么需要这一层
 *
 * M1–M9 把「正常协作」做扎实了，但**故障**这一侧还缺三样东西：
 *
 * 1. **relay 故障转移**：房间的可达性常常依赖公网 relay。
 *    只有一个 relay 时，它一挂整房就断了；有两个以上时，
 *    运维需要知道「现在用的是哪个、备用的还活着吗、什么时候切的」。
 *    这一层把 relay 候选变成一个**带健康度的池**，
 *    失效时按顺序切到下一个，并把切换次数计入指标。
 * 2. **僵尸连接清理**：libp2p 的连接可能停在「半死不活」的状态
 *    —— socket 没报错，但既不推数据也不响应流。
 *    这种连接会**占着房间名额、拖慢 mesh 收敛**，必须能识别并清掉。
 * 3. **断线期间的本地编辑**：断线时用户还在画，这些编辑必须
 *    在重连后**追平**给对端（而不是等 30s 的 anti-entropy 兜底）。
 *
 * ## 口径（必须写清楚）
 *
 * - **健康度是纯函数式可测的**：`RelayPool` / `ConnectionSweeper`
 *   的所有判定都接受注入的 `now`，不读系统时钟 → 烟测可逐值断言。
 * - **relay 的「down」是相对的**：连续失败达到阈值（默认 2 次）
 *   才判 down；down 之后进入冷却（默认 30s），冷却期满允许重试。
 * - **僵尸判定看的是「provider 层静默」**，不是「TCP 还在不在」：
 *   TCP 活着但对端不再参与房间协作（provider 已停、卡死、网络黑洞），
 *   同样应该被清掉。传输层心跳只用来**加速**判定，不用来维持存活。
 * - **清理只断连接，不动数据**：CRDT 语义下丢弃远端写入会造成
 *   不可修复的分歧（与 limits.ts / M9 同一口径）。
 */

/** relay 的健康状态 */
export type RelayState = 'healthy' | 'degraded' | 'down'

/** 池中单个 relay 的状态 */
export interface RelayEntry {
  /** 稳定标识（multiaddr 字符串） */
  id: string
  /** 当前健康状态 */
  state: RelayState
  /** 累计成功次数 */
  successes: number
  /** 累计失败次数 */
  failures: number
  /** 连续失败次数（成功一次即归零） */
  consecutiveFailures: number
  /** 最近一次成功的时间 */
  lastSuccessAt: number | null
  /** 最近一次失败的时间 */
  lastFailureAt: number | null
  /** 最近一次失败的原因 */
  lastFailureReason: string | null
  /** 从这个 relay 切走的次数 */
  failovers: number
}

/** relay 池快照 */
export interface RelayPoolSnapshot {
  /** 候选总数 */
  size: number
  /** 健康（可用）数量 */
  healthy: number
  /** 降级（可用但刚失败过）数量 */
  degraded: number
  /** 不可用（冷却中）数量 */
  down: number
  /** 当前正在使用的 relay（null = 尚未选定） */
  current: string | null
  /** 逐个 relay 的状态 */
  entries: RelayEntry[]
}

export interface RelayPoolOptions {
  /** 连续失败多少次判为 `down`（默认 2；传 1 = 失败一次就下线） */
  failureThreshold?: number
  /** `down` 状态的冷却时长（毫秒，默认 30_000）；冷却期满允许重新尝试 */
  cooldownMs?: number
}

/**
 * relay 健康度池。
 *
 * ## 轮转与故障转移的口径
 *
 * - `pick(now)`：**当前可用**的 relay（当前选中的若仍可用就继续用它）。
 * - `order(now)`：**尝试顺序** —— 当前选中的排第一，其余按
 *   「健康 → 降级 → 冷却期满的 down → 冷却中的 down（最早失败的先试）」排列。
 *   这样即使全部 relay 都不可用，也会**依次都试一遍**（而不是直接放弃），
 *   恢复能力才不会因为一次误判而永久丢失。
 */
export class RelayPool {
  /** 连续失败多少次判 down */
  readonly failureThreshold: number
  /** down 冷却时长（毫秒） */
  readonly cooldownMs: number

  private readonly items = new Map<string, RelayEntry>()
  private currentRelay: string | null = null

  constructor(relays: readonly string[] = [], options: RelayPoolOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2)
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 30_000)
    for (const addr of relays) this.add(addr)
  }

  /** 候选总数 */
  get size(): number {
    return this.items.size
  }

  /** 当前选中的 relay */
  get current(): string | null {
    return this.currentRelay
  }

  /** 加入一个 relay 候选（重复加入不覆盖已有统计） */
  add(addr: string): void {
    const id = addr.trim()
    if (id.length === 0) return
    if (this.items.has(id)) return
    this.items.set(id, {
      id,
      state: 'healthy',
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureReason: null,
      failovers: 0,
    })
  }

  /** 全部候选（按加入顺序） */
  list(): string[] {
    return Array.from(this.items.keys())
  }

  /** 逐个 relay 的状态（深拷贝） */
  entries(): RelayEntry[] {
    return Array.from(this.items.values()).map((e) => ({ ...e }))
  }

  /** 取某个 relay 的状态（不存在返回 null） */
  get(addr: string): RelayEntry | null {
    const e = this.items.get(addr)
    return e ? { ...e } : null
  }

  /**
   * 判定一个 relay 在 `now` 时刻是否**可用**。
   *
   * - `healthy` / `degraded` → 可用；
   * - `down` → 冷却期满后**重新可用**（允许再试一次）。
   */
  isUsable(addr: string, now: number): boolean {
    const e = this.items.get(addr)
    if (!e) return false
    if (e.state !== 'down') return true
    if (e.lastFailureAt === null) return true
    return now - e.lastFailureAt >= this.cooldownMs
  }

  /**
   * 当前可用的 relay（没有就返回 null）。
   *
   * 优先返回**正在使用**的那个（只要它还可用），
   * 否则返回候选列表里第一个可用的。
   */
  pick(now: number): string | null {
    if (this.currentRelay !== null && this.isUsable(this.currentRelay, now)) {
      return this.currentRelay
    }
    for (const id of this.list()) {
      if (this.isUsable(id, now)) return id
    }
    return null
  }

  /**
   * 尝试顺序：当前选中的排第一，其余按健康度排列。
   *
   * 全部不可用时也会把**所有** relay 按「最早失败优先」排一遍 ——
   * 宁可多试几次，也不要因为一次误判就永远不再尝试。
   */
  order(now: number): string[] {
    const all = this.list()
    const usable = all.filter((id) => this.isUsable(id, now))
    const unusable = all.filter((id) => !this.isUsable(id, now))
    const rank = (id: string): number => {
      const e = this.items.get(id)
      if (!e) return 99
      if (e.state === 'healthy') return 0
      if (e.state === 'degraded') return 1
      return 2
    }
    usable.sort((a, b) => rank(a) - rank(b))
    // 不可用的按「最早失败」优先（冷却中的失败时间更早）
    unusable.sort((a, b) => {
      const ea = this.items.get(a)
      const eb = this.items.get(b)
      return (ea?.lastFailureAt ?? 0) - (eb?.lastFailureAt ?? 0)
    })
    const ordered: string[] = []
    if (this.currentRelay !== null && all.includes(this.currentRelay)) {
      ordered.push(this.currentRelay)
    }
    for (const id of usable) if (!ordered.includes(id)) ordered.push(id)
    for (const id of unusable) if (!ordered.includes(id)) ordered.push(id)
    return ordered
  }

  /** 记一次成功：状态回到 healthy，连续失败计数归零 */
  markSuccess(addr: string, now: number = Date.now()): void {
    const e = this.items.get(addr)
    if (!e) return
    e.successes++
    e.consecutiveFailures = 0
    e.state = 'healthy'
    e.lastSuccessAt = now
    this.currentRelay = addr
  }

  /**
   * 记一次失败。
   *
   * 连续失败达到阈值 → 判 `down`；否则 → `degraded`（仍可用，
   * 只是刚失败过，优先尝试别的）。
   */
  markFailure(addr: string, reason?: string, now: number = Date.now()): void {
    const e = this.items.get(addr)
    if (!e) return
    e.failures++
    e.consecutiveFailures++
    e.lastFailureAt = now
    e.lastFailureReason = reason ?? null
    e.state = e.consecutiveFailures >= this.failureThreshold ? 'down' : 'degraded'
    if (this.currentRelay === addr) this.currentRelay = null
  }

  /**
   * 故障转移：把 `from` 记一次失败（切走），并选出下一个可用 relay。
   *
   * @returns 下一个 relay；没有可用候选时返回 null
   */
  failover(from: string, reason?: string, now: number = Date.now()): string | null {
    const e = this.items.get(from)
    if (e) {
      e.failovers++
      this.markFailure(from, reason, now)
    } else {
      this.currentRelay = null
    }
    const next = this.pick(now)
    if (next !== null) this.currentRelay = next
    return next
  }

  /** 记一次「从这个 relay 切走」（不影响健康状态，只记次数） */
  noteFailover(from: string): void {
    const e = this.items.get(from)
    if (!e) return
    e.failovers++
  }

  /** 池快照（深拷贝） */
  snapshot(now: number = Date.now()): RelayPoolSnapshot {
    const entries = this.entries()
    let healthy = 0
    let degraded = 0
    let down = 0
    for (const e of entries) {
      if (!this.isUsable(e.id, now)) {
        down++
        continue
      }
      if (e.state === 'healthy') healthy++
      else degraded++
    }
    return {
      size: entries.length,
      healthy,
      degraded,
      down,
      current: this.currentRelay,
      entries,
    }
  }
}

/** 单个对端的活动记录 */
export interface PeerActivity {
  /** peerId 字符串 */
  peer: string
  /** 首次见到的时间 */
  firstSeen: number
  /** 最近一次收到该 peer 数据的时间 */
  lastSeen: number
  /** 累计收到的消息条数 */
  messages: number
}

/**
 * 纯函数版的「陈旧」判定。
 *
 * 边界口径：**严格大于**才算陈旧（`now - lastSeen > timeoutMs`）。
 * 恰好等于超时值时仍视为活跃 —— 否则计时断言会在边界上抖动。
 */
export function isStale(lastSeen: number, now: number, timeoutMs: number): boolean {
  if (timeoutMs <= 0) return false
  return now - lastSeen > timeoutMs
}

/**
 * 对端活动跟踪器（僵尸/慢节点判定的依据）。
 *
 * 只在**收到**对端数据时 `touch`；本端自己往外发不算活跃。
 */
export class ConnectionSweeper {
  private readonly tracked = new Map<string, PeerActivity>()

  /** 记录一次来自该 peer 的活动 */
  touch(peer: string, now: number = Date.now()): void {
    const id = peer.trim()
    if (id.length === 0) return
    const prev = this.tracked.get(id)
    if (prev) {
      prev.lastSeen = now
      prev.messages++
      return
    }
    this.tracked.set(id, { peer: id, firstSeen: now, lastSeen: now, messages: 1 })
  }

  /** 标记某个 peer 失联（心跳探测失败时用）：立刻变成「陈旧」 */
  markUnresponsive(peer: string, now: number, timeoutMs: number): void {
    const id = peer.trim()
    if (id.length === 0) return
    const prev = this.tracked.get(id)
    if (prev) {
      prev.lastSeen = now - Math.max(1, timeoutMs) - 1
      return
    }
    this.tracked.set(id, {
      peer: id,
      firstSeen: now,
      lastSeen: now - Math.max(1, timeoutMs) - 1,
      messages: 0,
    })
  }

  /** 忘掉一个 peer（连接已断开 / 已清理） */
  forget(peer: string): void {
    this.tracked.delete(peer.trim())
  }

  /** 最近一次活动时间（没有记录返回 null） */
  lastSeen(peer: string): number | null {
    return this.tracked.get(peer.trim())?.lastSeen ?? null
  }

  /** 当前跟踪的全部 peerId */
  peers(): string[] {
    return Array.from(this.tracked.keys())
  }

  /** 超过 `timeoutMs` 没有活动的 peer（**不修改**内部状态） */
  stalePeers(now: number, timeoutMs: number): string[] {
    const out: string[] = []
    for (const a of this.tracked.values()) {
      if (isStale(a.lastSeen, now, timeoutMs)) out.push(a.peer)
    }
    return out
  }

  /** 清理掉所有陈旧的 peer，返回被清掉的 peerId 列表 */
  prune(now: number, timeoutMs: number): string[] {
    const stale = this.stalePeers(now, timeoutMs)
    for (const p of stale) this.tracked.delete(p)
    return stale
  }

  /** 快照（深拷贝） */
  snapshot(): { peers: number; tracked: PeerActivity[] } {
    return {
      peers: this.tracked.size,
      tracked: Array.from(this.tracked.values()).map((a) => ({ ...a })),
    }
  }
}
