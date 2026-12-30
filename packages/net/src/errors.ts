/**
 * 错误上报通道（M6 加固轮落地，DESIGN.md §10.12）。
 *
 * ## 为什么需要这一层
 *
 * M1 引入 `ProviderMetrics` 之后，「有多少条消息被守卫拒了」是**可数的**，
 * 但「**具体发生了什么错误**」是**看不见的**：
 *
 *   - provider 里大量 `catch { /* 忽略 *\/ }` —— 发布失败、流被对端重置、
 *     awareness 交换失败、anti-entropy 出错，全部**静默吞掉**；
 *   - 唯一会「自己跳出来」的只有 `publishErrors` 这种计数，
 *     而计数**说不出原因**，更说不出**是谁**干的。
 *
 * 结果就是：**「同步静默失效」这个最难排查的故障模式**（provider.ts 注释里原话）
 * 依然没有出口。线上出问题只能靠猜。
 *
 * ## 设计
 *
 * 一个**窄接口**：Provider 在出错时把一条结构化事件交给调用方。
 *
 *   - 默认：**什么都不做**（保持向后兼容，不改变现有行为）；
 *   - 生产：注入一个 reporter（写日志 / 上报服务 / 弹提示）；
 *   - 测试：注入 `createCollectingReporter()`，断言「确实报了、报的是哪一类」。
 *
 * 事件分类（category）是刻意**粗粒度**的：目的是能按类聚合告警，
 * 而不是复述每一次堆栈。
 */
import type { GuardRejectReason } from './guard.js'

/** 错误分类 */
export type ProviderErrorCategory =
  /** 广播（GossipSub 发布）失败 */
  | 'publish'
  /** 流被对端重置 / 关闭 */
  | 'stream'
  /** 主动同步 / anti-entropy 失败 */
  | 'sync'
  /** awareness 通道失败 */
  | 'awareness'
  /** bulk 分片通道异常（畸形帧、超限丢弃） */
  | 'bulk'
  /** 守卫拒绝（鉴权、限流、体积） */
  | 'guard'
  /** 元素数配额超限 */
  | 'limit'
  /** 其它内部错误 */
  | 'internal'

/** 一条错误事件 */
export interface ProviderErrorEvent {
  /** 错误分类 */
  category: ProviderErrorCategory
  /** 细分错误码（同分类下更精确，如 `payload-too-large`） */
  code: string
  /** 人类可读的一句话描述 */
  message: string
  /** 相关对端（PeerId 字符串），没有则没有 */
  peer?: string
  /** 时间戳（毫秒） */
  at: number
  /** 附加信息（原始错误对象等） */
  detail?: unknown
}

/** 错误上报回调 */
export type ErrorReporter = (event: ProviderErrorEvent) => void

/** 全部错误分类（用于初始化计数表） */
export const PROVIDER_ERROR_CATEGORIES: readonly ProviderErrorCategory[] = [
  'publish',
  'stream',
  'sync',
  'awareness',
  'bulk',
  'guard',
  'limit',
  'internal',
]

/** 空的错误计数表 */
export function emptyErrorCounts(): Record<ProviderErrorCategory, number> {
  const out = {} as Record<ProviderErrorCategory, number>
  for (const c of PROVIDER_ERROR_CATEGORIES) out[c] = 0
  return out
}

/**
 * 写控制台的 reporter（默认实现）。
 *
 * 故意用 `console.error`：错误就该走 stderr，
 * 这样在 CI / 容器里 `2>` 重定向就能收集到。
 */
export function createConsoleReporter(prefix = '[whiteboard]'): ErrorReporter {
  return (event: ProviderErrorEvent): void => {
    const peer = event.peer ? ` peer=${event.peer}` : ''
    // eslint-disable-next-line no-console
    console.error(`${prefix} [${event.category}/${event.code}]${peer} ${event.message}`)
  }
}

/**
 * 收集式 reporter（测试用）：把所有事件攒进数组。
 *
 * @returns `reporter` 直接传给 Provider；`events` 是已收集的事件
 */
export function createCollectingReporter(): {
  reporter: ErrorReporter
  events: ProviderErrorEvent[]
} {
  const events: ProviderErrorEvent[] = []
  return {
    reporter: (event: ProviderErrorEvent): void => {
      events.push(event)
    },
    events,
  }
}

/** 守卫拒绝原因 → 错误码（分类统一为 `guard`） */
export function guardRejectCode(reason: GuardRejectReason): string {
  return reason
}
