/**
 * 顶栏状态条（M12 · M7-c 落地，DESIGN.md §10.20）。
 *
 * ## 为什么单独抽一个模块
 *
 * M7 写好了连接状态机（`idle / connecting / connected / reconnecting /
 * offline / failed`），但状态机只回答「现在是什么状态」，
 * 不回答「顶栏上该显示什么字、什么颜色」。
 *
 * 而这两件事**不该**写在页面里：
 *
 * - 页面里写 → 每次改文案都要动 HTML，跨端（Node 侧监控）没法复用；
 * - 页面里写 → 文案会散落成十几处字符串，翻译时必然漏。
 *
 * 所以这里收口成**纯函数**：
 * - `formatStatusBar()`：状态 + 人数 → `{ tone, text }`（文案走 core 的 i18n 表）；
 * - `statusHistorySeries()`：状态历史样本 → 一排小柱子（画迷你曲线用）。
 *
 * ## 口径
 *
 * - **不碰 DOM**：只产出视图模型，渲染由页面负责
 *   （这样这段逻辑可以离线单测，烟测也能逐字断言）。
 * - **文案走 i18n**：`locale` 参数默认 `zh-CN`，
 *   英文版由同一张表提供（core/i18n.ts）。
 * - **色调只有三档**：`ok / warn / err`，
 *   对应页面上的 `.stat.ok / .stat.warn / .stat.err`（既有 CSS 不需要改）。
 */
import { createTranslator, type Locale } from '@libp2p-whiteboard/core/browser'
import type {
  ConnectionState,
  ConnectionStatus,
  StatusSample,
} from '@libp2p-whiteboard/net/browser'

/** 状态条的三种色调（对应页面上的 .stat.ok / .stat.warn / .stat.err） */
export type StatusTone = 'ok' | 'warn' | 'err'

/** 顶栏状态条的视图模型 */
export interface StatusBarView {
  /** 色调（决定 CSS class） */
  tone: StatusTone
  /** 主文案 */
  text: string
  /** 悬浮提示（可选；没有就不给） */
  title?: string
}

/** 各状态的色调 */
const TONES: Record<ConnectionState, StatusTone> = {
  idle: 'warn',
  connecting: 'warn',
  connected: 'ok',
  reconnecting: 'warn',
  offline: 'err',
  failed: 'err',
}

/**
 * 取某个状态的颜色档位。
 *
 * 未知状态（理论上不会有）回落成 `warn`——
 * 宁可提醒一下，也不要让顶栏显示成「正常」而掩盖问题。
 */
export function statusTone(state: ConnectionState): StatusTone {
  return TONES[state] ?? 'warn'
}

/**
 * 把连接状态渲染成顶栏状态条。
 *
 * @param status provider 的状态快照
 * @param peers 房内人数（含自己）
 * @param locale 文案语言（默认 zh-CN）
 */
export function formatStatusBar(
  status: ConnectionStatus,
  peers = 0,
  locale: Locale = 'zh-CN',
): StatusBarView {
  const t = createTranslator(locale)
  const tone = statusTone(status.state)
  switch (status.state) {
    case 'connected':
      return {
        tone,
        text: t.t('statusbar.connected', { n: peers }),
        ...(status.detail ? { title: status.detail } : {}),
      }
    case 'reconnecting':
      return {
        tone,
        text: t.t('statusbar.reconnecting', { n: status.attempt ?? 0 }),
        ...(status.detail ? { title: status.detail } : {}),
      }
    case 'failed':
      return {
        tone,
        text: t.t('statusbar.failed', { detail: status.detail ?? t.t('state.failed') }),
        ...(status.detail ? { title: status.detail } : {}),
      }
    case 'offline':
      return { tone, text: t.t('statusbar.offline') }
    case 'connecting':
      return { tone, text: t.t('statusbar.connecting') }
    default:
      return { tone, text: t.t('statusbar.idle') }
  }
}

/** 迷你曲线上的一个点 */
export interface StatusHistoryBar {
  /** 该点对应的状态 */
  state: ConnectionState
  /** 该点的色调 */
  tone: StatusTone
  /** 发生时刻（毫秒时间戳） */
  at: number
  /** 状态名（已翻译） */
  label: string
}

/**
 * 把状态历史样本压成一排小柱子（迷你曲线）。
 *
 * @param samples 状态历史样本（时间升序）
 * @param options.limit 最多保留多少个点（默认 32；保留**最近**的那些）
 * @param options.locale 文案语言（默认 zh-CN）
 */
export function statusHistorySeries(
  samples: readonly StatusSample[],
  options: { limit?: number; locale?: Locale } = {},
): StatusHistoryBar[] {
  const t = createTranslator(options.locale ?? 'zh-CN')
  const limit = Math.max(1, Math.floor(options.limit ?? 32))
  const tail = samples.length > limit ? samples.slice(samples.length - limit) : samples
  return tail.map((s) => ({
    state: s.state,
    tone: statusTone(s.state),
    at: s.at,
    label: t.raw(`state.${s.state}`),
  }))
}
