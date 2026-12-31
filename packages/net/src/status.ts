/**
 * 连接状态机 + 退避重连 + 错误文案映射（M7 落地，DESIGN.md §10.14）。
 *
 * ## 为什么需要这一层
 *
 * M1–M6 把「协同能不能跑通」这件事做扎实了（收敛、追平、重连、限额、fuzz），
 * 但**用户侧完全看不见这些能力在不在工作**：
 *
 *   - provider 出错只进 `errorsReported` 计数表 —— 那是**给监控看的**，
 *     不是给人看的；用户点进房间只看到一张空白画布，
 *     分不清「房间真的没人」还是「我连不上」；
 *   - 重连全靠 `scheduleInitialSync()` 的**入房期**退避，
 *     运行期掉线之后没有统一的退避节奏（各条路径各自为战）；
 *   - `ProviderErrorEvent.code` 是给开发看的英文短码
 *     （`publish-failed` / `key-mismatch` / `rate-limited`），
 *     直接显示给用户等于「把内部实现扔到脸上」。
 *
 * 于是本模块提供三件事：
 *
 * 1. **连接状态机**（`ConnectionState`）：把「连上了吗」变成一个
 *    **有名字、有历史、可订阅**的状态，而不是散落在各个回调里的布尔值。
 * 2. **指数退避**（`backoffDelay`）：运行期掉线后的重连节奏**只有一份实现**，
 *    入房重试、relay 换址重拨共用它，避免出现「一边 400ms 一边 2s」的分裂。
 * 3. **错误文案映射**（`describeProviderError`）：把内部的
 *    `(category, code)` 翻译成一句**用户看得懂、且能指导下一步**的中文。
 *
 * ## 状态语义
 *
 * | 状态 | 含义 | 用户看到什么 |
 * |---|---|---|
 * | `idle` | 还没入房 / 已离开 | 「准备中」 |
 * | `connecting` | 正在接入（订阅 topic、等待 mesh 成形） | 「连接中…」 |
 * | `connected` | 房间里至少有一个可达对端 | 「已连接 · N 人」 |
 * | `reconnecting` | 掉线了，正在按退避节奏重试 | 「重连中（第 N 次）…」 |
 * | `offline` | 重试已耗尽或明确无网络 | 「离线」 |
 * | `failed` | 明确失败（鉴权/配额/协议不兼容等，非瞬态） | 「连接失败：原因」 |
 *
 * ⚠️ `failed` 与 `offline` 的区别是**是否可自愈**：
 * 瞬态故障（网络抖、relay 挂了）走 `reconnecting` → `offline`；
 * 确定性失败（被白名单拒绝、协议版本不兼容）直接 `failed`，重试没有意义。
 *
 * ## M12 的扩展：状态历史曲线（§10.20）
 *
 * 状态机此前只保留**当前**状态，用户看到的是「现在是好的 / 坏的」，
 * 但运营真正想知道的是「**刚才那 10 分钟抖了几次**」。
 * 于是本模块补了一份**环形缓冲**的历史：
 *
 * - `StatusHistory`：固定容量的样本缓冲（默认 128 条），不增长、不漏；
 * - `StatusSegment`：把连续同状态的样本**合并成区间**，
 *   直接就是一条「时间 → 状态」的阶梯曲线。
 *
 * 同时把 `transition()` 里**硬编码的 `Date.now()`** 换成构造器注入的
 * `now`：不这么做的话，历史曲线没法在烟测里逐值断言
 * （时间戳每次跑都不一样）。
 */
import type { ProviderErrorCategory, ProviderErrorEvent } from './errors.js'
import { createTranslator, type Locale, type MessageParams } from '@libp2p-whiteboard/core'

/** 连接状态 */
export type ConnectionState =
  /** 未入房 / 已离开 */
  | 'idle'
  /** 正在接入 */
  | 'connecting'
  /** 已连接（房内至少一个可达对端） */
  | 'connected'
  /** 掉线后正在按退避重试 */
  | 'reconnecting'
  /** 离线（重试耗尽或明确无网络） */
  | 'offline'
  /** 失败（确定性错误，重试无意义） */
  | 'failed'

/** 状态快照 */
export interface ConnectionStatus {
  /** 当前状态 */
  state: ConnectionState
  /** 进入当前状态的时刻（毫秒时间戳） */
  since: number
  /** 最近一次变更的时刻（毫秒时间戳） */
  at: number
  /** 补充说明（如「重连第 2 次」「被白名单拒绝」） */
  detail?: string
  /** 已发生的重连尝试次数 */
  attempt: number
}

/** 状态变更回调 */
export type StatusListener = (status: ConnectionStatus) => void

/**
 * 状态是否值得通知订阅者。
 *
 * ⚠️ **相同状态不重复通知**是刻意的：provider 的状态在
 * 「连接 → 掉线 → 重连中 → 连接」之间会抖动，
 * 如果每次抖动都推事件，UI 会被刷屏。
 * 但**状态相同而 detail 变了要通知**——
 * 「重连中」→「重连中（第 3 次）」对用户是有信息量的。
 */
function isMeaningfulChange(prev: ConnectionStatus, next: ConnectionStatus): boolean {
  if (prev.state !== next.state) return true
  return prev.detail !== next.detail
}

/**
 * 连接状态跟踪器。
 *
 * 刻意做成**不依赖 libp2p / Yjs** 的纯类：
 * 这样状态机本身可以单测，也可以在没有网络的场景下被复用
 * （例如 app 层用同一套状态驱动顶栏）。
 */
export class ConnectionStatusTracker {
  private current: ConnectionStatus
  private readonly listeners = new Set<StatusListener>()
  /** 状态变化回调自身的异常不能影响状态机 */
  private readonly onListenerError?: (err: unknown) => void
  /** 时钟（可注入，便于逐值断言） */
  private readonly now: () => number
  /** 状态历史环形缓冲（M12） */
  readonly history: StatusHistory

  constructor(
    options: {
      now?: () => number
      onListenerError?: (err: unknown) => void
      /** 历史容量（M12；默认 128） */
      historyCapacity?: number
    } = {},
  ) {
    const now = options.now ?? (() => Date.now())
    this.now = now
    this.onListenerError = options.onListenerError
    this.current = { state: 'idle', since: now(), at: now(), attempt: 0 }
    this.history = new StatusHistory({
      capacity: options.historyCapacity ?? DEFAULT_STATUS_HISTORY_CAPACITY,
      now,
    })
  }

  /** 当前状态快照（深拷贝） */
  snapshot(): ConnectionStatus {
    return { ...this.current }
  }

  /** 当前状态名 */
  get state(): ConnectionState {
    return this.current.state
  }

  /**
   * 迁移到新状态。
   *
   * @param state 目标状态
   * @param detail 补充说明
   * @param attempt 重连尝试次数（只在 `reconnecting` / `offline` 时有意义）
   * @returns 状态**确实变了**返回 true；否则 false（不通知订阅者）
   */
  transition(state: ConnectionState, detail?: string, attempt?: number): boolean {
    const now = this.now()
    const next: ConnectionStatus = {
      state,
      since: now,
      at: now,
      attempt: attempt ?? this.current.attempt,
      ...(detail !== undefined ? { detail } : {}),
    }
    // detail 相同且状态相同时，直接返回 false（不打扰订阅者）
    const probe: ConnectionStatus = { ...next, since: this.current.since }
    if (!isMeaningfulChange(this.current, probe)) return false
    this.current = next
    // M12：历史曲线记录「每次有意义的迁移」
    this.history.record(state, detail, next.attempt, now)
    for (const cb of this.listeners) {
      try {
        cb({ ...next })
      } catch (err) {
        // 订阅者自己的异常不能影响状态机
        try {
          this.onListenerError?.(err)
        } catch {
          /* 忽略 */
        }
      }
    }
    return true
  }

  /** 订阅状态变化；返回取消订阅函数 */
  onChange(cb: StatusListener): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }
}

// =====================================================================
// M12：状态历史曲线
// =====================================================================

/** 历史环形缓冲的默认容量 */
export const DEFAULT_STATUS_HISTORY_CAPACITY = 128

/** 一条状态样本 */
export interface StatusSample {
  /** 发生时刻（毫秒时间戳） */
  at: number
  /** 状态 */
  state: ConnectionState
  /** 补充说明 */
  detail?: string
  /** 重连尝试次数 */
  attempt: number
}

/** 一段「持续处于某状态」的区间 */
export interface StatusSegment {
  /** 状态 */
  state: ConnectionState
  /** 补充说明 */
  detail?: string
  /** 区间起点（毫秒时间戳） */
  from: number
  /** 区间终点（毫秒时间戳；最后一段是「到当前」） */
  to: number
  /** 区间时长（毫秒） */
  durationMs: number
}

/** 历史覆盖率 */
export interface StatusCoverage {
  /** 样本总数 */
  total: number
  /** 各状态的样本数 */
  byState: Record<ConnectionState, number>
  /** `connected` 样本占全部样本的比例（0..1；无样本时为 0） */
  connectedRatio: number
}

/**
 * 状态历史环形缓冲。
 *
 * 容量固定：满了就丢最老的。**不增长、不漏**——
 * 状态机在高频抖动时（比如 relay 反复切换），
 * 无界数组会变成内存泄漏。
 */
export class StatusHistory {
  private readonly capacity: number
  private readonly now: () => number
  private readonly buffer: StatusSample[] = []

  constructor(options: { capacity?: number; now?: () => number } = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_STATUS_HISTORY_CAPACITY))
    this.now = options.now ?? (() => Date.now())
  }

  /** 缓冲区容量 */
  get size(): number {
    return this.buffer.length
  }

  /** 压入一条样本（超出容量时丢最老的） */
  push(sample: StatusSample): void {
    this.buffer.push(sample)
    while (this.buffer.length > this.capacity) this.buffer.shift()
  }

  /**
   * 记录一次状态迁移。
   *
   * @param at 发生时刻（不传用注入的时钟）
   */
  record(
    state: ConnectionState,
    detail?: string,
    attempt = 0,
    at?: number,
  ): StatusSample {
    const sample: StatusSample = {
      at: at ?? this.now(),
      state,
      attempt,
      ...(detail !== undefined ? { detail } : {}),
    }
    this.push(sample)
    return sample
  }

  /** 全部样本（按时间升序；深拷贝） */
  samples(): StatusSample[] {
    return this.buffer.map((s) => ({ ...s }))
  }

  /** 最近一条样本（没有样本时为 null） */
  latest(): StatusSample | null {
    const s = this.buffer[this.buffer.length - 1]
    return s ? { ...s } : null
  }

  /**
   * 把连续同状态的样本合并成区间（阶梯曲线）。
   *
   * 最后一段的终点是「现在」（注入的时钟）——
   * 因为当前状态还在持续中。
   */
  segments(): StatusSegment[] {
    const out: StatusSegment[] = []
    const samples = this.buffer
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!
      const next = samples[i + 1]
      const to = next ? next.at : this.now()
      out.push({
        state: s.state,
        ...(s.detail !== undefined ? { detail: s.detail } : {}),
        from: s.at,
        to: Math.max(s.at, to),
        durationMs: Math.max(0, to - s.at),
      })
    }
    return out
  }

  /** 覆盖率统计 */
  coverage(): StatusCoverage {
    const byState: Record<ConnectionState, number> = {
      idle: 0,
      connecting: 0,
      connected: 0,
      reconnecting: 0,
      offline: 0,
      failed: 0,
    }
    for (const s of this.buffer) byState[s.state]++
    const total = this.buffer.length
    return {
      total,
      byState,
      connectedRatio: total === 0 ? 0 : byState.connected / total,
    }
  }

  /** `connected` 样本占比（0..1） */
  connectedRatio(): number {
    return this.coverage().connectedRatio
  }

  /** 状态迁移次数（样本数 − 1；不足两个样本时为 0） */
  transitions(): number {
    return Math.max(0, this.buffer.length - 1)
  }

  /** 清空 */
  clear(): void {
    this.buffer.length = 0
  }
}

/**
 * 指数退避延迟。
 *
 * @param attempt 第几次尝试（**从 1 开始**；attempt <= 0 视为第 1 次）
 * @param baseMs 基础延迟（毫秒），默认 500
 * @param maxMs 上限（毫秒），默认 30_000
 * @param factor 增长因子，默认 2
 * @returns 本次应等待的毫秒数
 *
 * ⚠️ **不做随机抖动**：本函数是纯函数且被烟测逐值断言，
 * 抖动会让「退避节奏」这条契约无法被精确回归。
 * 真实场景里由**调用方**在多个候选 relay 之间做轮换来错峰，
 * 而不是靠随机数。
 */
export function backoffDelay(
  attempt: number,
  baseMs = 500,
  maxMs = 30_000,
  factor = 2,
): number {
  const n = Math.max(1, Math.floor(attempt))
  if (baseMs <= 0) return 0
  if (maxMs > 0 && baseMs > maxMs) return maxMs
  const raw = baseMs * Math.pow(factor, n - 1)
  if (maxMs > 0) return Math.min(maxMs, Math.round(raw))
  return Math.round(raw)
}

/**
 * 退避重试序列（纯函数，便于断言整条节奏）。
 *
 * @param attempts 最多尝试几次
 * @returns 第 1..attempts 次各自应等待的毫秒数
 */
export function backoffSchedule(attempts: number, baseMs = 500, maxMs = 30_000): number[] {
  const out: number[] = []
  for (let i = 1; i <= attempts; i++) out.push(backoffDelay(i, baseMs, maxMs))
  return out
}

/** 一次错误翻译的结果 */
export interface ProviderErrorDescription {
  /** 一句话结论（可直接显示） */
  message: string
  /** 用户可以采取的下一步（没有就省略） */
  hint?: string
  /** 是否是确定性失败（重试无意义 → 状态机直接进 `failed`） */
  fatal: boolean
  /** 建议的状态（瞬态 → `reconnecting`；确定性 → `failed`） */
  suggestedState: 'reconnecting' | 'failed'
}

/**
 * 把内部错误事件翻译成用户看得懂的一句话。
 *
 * 映射表按 `category` 为主、`code` 为辅：
 * `code` 是**可扩展**的（provider 会不断增加细分错误码），
 * 因此未知 code 必须有**兜底文案**，不能落到 `undefined`。
 *
 * ⚠️ M12 起文案来自 core 的 i18n 表（`zh-CN` / `en-US`），
 * 这里只做「分类 → 键名」的映射。
 */
export function describeProviderError(
  event: ProviderErrorEvent,
  locale: Locale = 'zh-CN',
  params?: MessageParams,
): ProviderErrorDescription {
  const translator = createTranslator(locale)
  const category = event.category as ProviderErrorCategory
  const fatal = guardFatal(event.code)
  switch (category) {
    case 'publish':
    case 'stream':
    case 'sync':
    case 'awareness':
    case 'bulk':
    case 'limit':
    case 'internal':
    default: {
      const key = `error.${category}.message`
      const message = translator.raw(key, params)
      const hint = translator.tryRaw(`error.${category}.hint`, params)
      return {
        message,
        ...(hint ? { hint } : {}),
        fatal: false,
        suggestedState: 'reconnecting',
      }
    }
    case 'guard': {
      const sub = guardKey(event.code)
      const message = translator.raw(`error.guard.${sub}.message`, params)
      const hint = translator.tryRaw(`error.guard.${sub}.hint`, params)
      return {
        message,
        ...(hint ? { hint } : {}),
        fatal,
        suggestedState: fatal ? 'failed' : 'reconnecting',
      }
    }
  }
}

/**
 * 守卫错误码 → i18n 子键。
 *
 * 三个签名类错误（缺密钥 / 缺签名 / 密钥不匹配）共用一句文案：
 * 对用户来说都是「对方和这个房间对不上号」。
 */
function guardKey(code: string): string {
  switch (code) {
    case 'missing-key':
    case 'missing-signature':
    case 'key-mismatch':
      return 'signature'
    case 'not-in-allowlist':
      return 'allowlist'
    case 'rate-limited':
      return 'rate-limited'
    case 'payload-too-large':
      return 'payload-too-large'
    case 'payload-empty':
      return 'payload-empty'
    default:
      return 'default'
  }
}

/** 守卫类错误是否是确定性失败 */
function guardFatal(code: string): boolean {
  return (
    code === 'missing-key' ||
    code === 'missing-signature' ||
    code === 'key-mismatch' ||
    code === 'not-in-allowlist'
  )
}
