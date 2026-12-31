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
 */
import type { ProviderErrorCategory, ProviderErrorEvent } from './errors.js'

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

  constructor(options: { now?: () => number; onListenerError?: (err: unknown) => void } = {}) {
    const now = options.now ?? (() => Date.now())
    this.onListenerError = options.onListenerError
    this.current = { state: 'idle', since: now(), at: now(), attempt: 0 }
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
    const now = Date.now()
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
 */
export function describeProviderError(event: ProviderErrorEvent): ProviderErrorDescription {
  const category = event.category as ProviderErrorCategory
  switch (category) {
    case 'publish':
      return {
        message: '广播失败，内容暂时没能发出去。',
        hint: '内容已保存在本地，恢复连接后会自动补发。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'stream':
      return {
        message: '与对端的连接中断了。',
        hint: '正在按退避节奏重连，已编辑的内容不会丢。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'sync':
      return {
        message: '与部分节点的同步没成功。',
        hint: '稍后会重试；如果一直失败，多半是对方已经离开房间。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'awareness':
      return {
        message: '光标与选区没能同步给对方。',
        hint: '不影响绘图内容本身。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'bulk':
      return {
        message: '有一批较大的数据没能完整传过去。',
        hint: '可以稍后等兜底同步补齐，或减少一次改动的内容量。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'guard':
      return {
        message: guardMessage(event.code),
        hint: guardHint(event.code),
        fatal: guardFatal(event.code),
        suggestedState: guardFatal(event.code) ? 'failed' : 'reconnecting',
      }
    case 'limit':
      return {
        message: '房间内容已经超过配额。',
        hint: '远端内容按 CRDT 语义不会被丢弃，但本地新增会被拒绝。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
    case 'internal':
    default:
      return {
        message: '发生了一个内部错误。',
        hint: '已记录到错误通道，协同本身不一定受影响。',
        fatal: false,
        suggestedState: 'reconnecting',
      }
  }
}

/** 守卫类错误的具体文案 */
function guardMessage(code: string): string {
  switch (code) {
    case 'missing-key':
    case 'missing-signature':
    case 'key-mismatch':
      return '有一条消息的签名与房间密钥对不上，已被拒收。'
    case 'not-in-allowlist':
      return '有个节点不在这个房间的成员名单里，已被拒收。'
    case 'rate-limited':
      return '发送得太快了，部分消息被限流挡下。'
    case 'payload-too-large':
      return '有一条消息超出了体积上限，已被拒收。'
    case 'payload-empty':
      return '收到了一条空消息，已忽略。'
    default:
      return '有一条消息被安全策略拒收了。'
  }
}

/** 守卫类错误的下一步提示 */
function guardHint(code: string): string | undefined {
  switch (code) {
    case 'missing-key':
    case 'missing-signature':
    case 'key-mismatch':
    case 'not-in-allowlist':
      return '请确认双方使用的是同一条邀请链接；如果你是被管理员移出房间的，那属于预期行为。'
    case 'rate-limited':
      return '不用做任何事，等一下就会继续同步。'
    case 'payload-too-large':
      return '试试把内容分几次改动，或删掉一些大块内容后再同步。'
    default:
      return undefined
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
