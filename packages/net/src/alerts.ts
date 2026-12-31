/**
 * 告警规则（M12 · M11-b 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要它
 *
 * M11 已经把 Prometheus 指标**导出**了（`metrics-export.ts`），
 * 但「指标」和「告警」是两件事：
 *
 * - 指标是**连续的量**：`peer_limit_exceeded_total 12`；
 * - 告警是**有语义的判断**：「房间人数已经超限，后续成员会被准入层拒绝」。
 *
 * 让人去盯着几十个计数器并自己判断阈值，既不现实也不可靠。
 * 于是本模块把「阈值 → 判断 → 一句话告警」做成**纯函数**：
 *
 * - `AlertRule.evaluate(ctx)` 不碰网络、不读时钟（时间由 `ctx.now` 注入）；
 * - 默认规则集 `DEFAULT_ALERT_RULES` 覆盖 11 种场景；
 * - 文案走 core 的 i18n 表（`zh-CN` / `en-US`）。
 *
 * ⚠️ **告警只报告、不处置**：不踢人、不降权、不改连接状态。
 * 处置动作由人（或自动化系统）决定。
 */
import { createTranslator, type Locale } from '@libp2p-whiteboard/core'
import type { ConnectionState } from './status.js'
import type { RoomSplitReport } from './topology.js'

/** 告警级别 */
export type AlertSeverity = 'info' | 'warning' | 'critical'

/** 一条告警 */
export interface Alert {
  /** 规则 id（同一规则的告警可去重） */
  id: string
  /** 级别 */
  severity: AlertSeverity
  /** 标题（短句） */
  title: string
  /** 详情（说明发生了什么、影响是什么） */
  detail: string
  /** 发生时刻（毫秒时间戳） */
  at: number
}

/** 告警判定的上下文（全部由调用方提供，规则本身不读任何全局状态） */
export interface AlertContext {
  /** 当前时刻（毫秒时间戳） */
  now: number
  /** 连接状态机的当前状态 */
  state: ConnectionState
  /** 近期错误上报总数 */
  errorCount: number
  /** 错误激增阈值 */
  errorBurstThreshold?: number
  /** 当前房间成员数 */
  peers: number
  /** 房间人数上限（<= 0 表示不限） */
  maxPeers: number
  /** 房间人数超限事件次数 */
  peerLimitExceeded: number
  /** relay 池快照 */
  relays: {
    size: number
    healthy: number
    degraded: number
    down: number
    current: string | null
  }
  /** 僵尸候选对端数 */
  stalePeers: number
  /** 慢节点数 */
  slowPeers: number
  /** 版本不兼容的对端数 */
  incompatiblePeers: number
  /** 元素数超配额事件次数 */
  elementLimitExceeded: number
  /** 房间分裂检测结果 */
  roomSplit?: RoomSplitReport
}

/** 一条告警规则 */
export interface AlertRule {
  /** 规则 id */
  id: string
  /** 触发时的默认级别 */
  severity: AlertSeverity
  /** 判定；不触发返回 null */
  evaluate(ctx: AlertContext, locale: Locale): Alert | null
}

/** 构造一条告警的辅助函数（文案走 i18n 表） */
function alert(
  id: string,
  severity: AlertSeverity,
  ctx: AlertContext,
  locale: Locale,
  params?: Record<string, string | number>,
): Alert {
  const t = createTranslator(locale)
  return {
    id,
    severity,
    title: t.raw(`alert.${id}.title`, params),
    detail: t.raw(`alert.${id}.detail`, params),
    at: ctx.now,
  }
}

/**
 * 默认告警规则集。
 *
 * 每条规则只看 `ctx` 里的字段，**不读时钟、不读全局状态**，
 * 因此可以逐条断言。
 */
export const DEFAULT_ALERT_RULES: readonly AlertRule[] = [
  {
    id: 'provider-offline',
    severity: 'critical',
    evaluate(ctx, locale) {
      if (ctx.state !== 'offline') return null
      return alert('provider-offline', 'critical', ctx, locale)
    },
  },
  {
    id: 'provider-failed',
    severity: 'critical',
    evaluate(ctx, locale) {
      if (ctx.state !== 'failed') return null
      return alert('provider-failed', 'critical', ctx, locale)
    },
  },
  {
    id: 'provider-reconnecting',
    severity: 'warning',
    evaluate(ctx, locale) {
      if (ctx.state !== 'reconnecting') return null
      return alert('provider-reconnecting', 'warning', ctx, locale)
    },
  },
  {
    id: 'error-burst',
    severity: 'warning',
    evaluate(ctx, locale) {
      const threshold = ctx.errorBurstThreshold ?? 10
      if (ctx.errorCount < threshold) return null
      return alert('error-burst', 'warning', ctx, locale, { n: ctx.errorCount })
    },
  },
  {
    id: 'peer-limit',
    severity: 'warning',
    evaluate(ctx, locale) {
      if (ctx.maxPeers <= 0) return null
      if (ctx.peers < ctx.maxPeers) return null
      return alert('peer-limit', 'warning', ctx, locale, { n: ctx.maxPeers })
    },
  },
  {
    id: 'relay-down',
    severity: 'warning',
    evaluate(ctx, locale) {
      const down = ctx.relays.degraded + ctx.relays.down
      if (down <= 0) return null
      return alert('relay-down', 'warning', ctx, locale, { n: down })
    },
  },
  {
    id: 'stale-peers',
    severity: 'info',
    evaluate(ctx, locale) {
      if (ctx.stalePeers <= 0) return null
      return alert('stale-peers', 'info', ctx, locale, { n: ctx.stalePeers })
    },
  },
  {
    id: 'slow-peers',
    severity: 'info',
    evaluate(ctx, locale) {
      if (ctx.slowPeers <= 0) return null
      return alert('slow-peers', 'info', ctx, locale, { n: ctx.slowPeers })
    },
  },
  {
    id: 'version-incompatible',
    severity: 'critical',
    evaluate(ctx, locale) {
      if (ctx.incompatiblePeers <= 0) return null
      return alert('version-incompatible', 'critical', ctx, locale, { n: ctx.incompatiblePeers })
    },
  },
  {
    id: 'element-quota',
    severity: 'warning',
    evaluate(ctx, locale) {
      if (ctx.elementLimitExceeded <= 0) return null
      return alert('element-quota', 'warning', ctx, locale, { n: ctx.elementLimitExceeded })
    },
  },
  {
    id: 'room-split',
    severity: 'critical',
    evaluate(ctx, locale) {
      if (!ctx.roomSplit?.split) return null
      return alert('room-split', 'critical', ctx, locale, { n: ctx.roomSplit.isolated.length })
    },
  },
]

/**
 * 跑一遍告警规则。
 *
 * @param ctx 判定上下文
 * @param rules 规则集（默认 `DEFAULT_ALERT_RULES`）
 * @param locale 语言
 * @returns 触发的告警列表（按规则顺序）
 */
export function evaluateAlerts(
  ctx: AlertContext,
  rules: readonly AlertRule[] = DEFAULT_ALERT_RULES,
  locale: Locale = 'zh-CN',
): Alert[] {
  const out: Alert[] = []
  for (const rule of rules) {
    const hit = rule.evaluate(ctx, locale)
    if (hit) out.push(hit)
  }
  return out
}
