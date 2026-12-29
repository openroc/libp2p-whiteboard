/**
 * 在线成员栏（awareness → 成员列表）。
 *
 * awareness 里每个客户端有一份「本地状态」（`awareness.getStates()`），
 * 状态是**普通对象**（`{[x: string]: any}`，实测确认），字段本项目约定为：
 *   - `user`      { name: string }        成员名字
 *   - `cursor`    { x, y } | null        光标位置（世界坐标）
 *   - `selection` string[]               当前选中的元素 id
 *
 * 为什么单独抽一个模块：
 *   - awareness 的状态是**弱类型**的（`Map<string, any>`），不收口的话
 *     每个读状态的地方都要自己判类型；
 *   - 成员颜色必须**同一台机器上稳定**（同一个 clientId 每次进来颜色一致），
 *     所以颜色由 clientId 散列而来，不随机。
 *
 * 依赖说明：这里只用到 awareness 的**结构**（clientID / getStates /
 * setLocalStateField / getLocalState），没有运行时 import，
 * 所以浏览器里可以直接加载本文件（不会把 y-protocols 打进产物）。
 */
import type { Awareness } from 'y-protocols/awareness.js'

/** 成员光标位置（世界坐标） */
export interface MemberCursor {
  x: number
  y: number
}

/** 一个在线成员 */
export interface Member {
  /** awareness 的 clientId */
  clientId: number
  /** 显示名 */
  name: string
  /** 颜色（CSS 颜色串） */
  color: string
  /** 是否是本机 */
  isLocal: boolean
  /** 光标位置；没有广播光标时为 null */
  cursor: MemberCursor | null
  /** 选中的元素 id */
  selection: string[]
}

/** 未命名成员的默认显示名 */
export const DEFAULT_MEMBER_NAME = 'anonymous'

/**
 * 由 clientId 散列出一个稳定颜色。
 *
 * 用**黄金角**（137.508°）步进：相邻 id 的色相差最大，
 * 一眼能分清谁是谁；而同一 id 永远得到同一个颜色。
 */
export function memberColor(clientId: number): string {
  const hue = Math.round((Math.abs(clientId) * 137.508) % 360)
  return `hsl(${hue}, 68%, 45%)`
}

/** 读出本地 awareness 的 clientId */
export function localClientId(awareness: Awareness): number {
  return awareness.clientID
}

/**
 * 读出房间里的成员列表。
 *
 * @param awareness awareness 实例
 * @param options.localClientId 本机 clientId（默认取 awareness.clientID）
 */
export function readMembers(
  awareness: Awareness,
  options: { localClientId?: number } = {},
): Member[] {
  const local = options.localClientId ?? awareness.clientID
  const states = awareness.getStates()
  const members: Member[] = []
  for (const [clientId, state] of states) {
    // ⚠️ awareness 的状态是**普通对象**（`{[x: string]: any}`），不是 Map —— 
    //    y-protocols@1.0.7 的 Awareness.states 就是这么存的（实测踩过）。
    const user = state.user as { name?: unknown } | undefined
    const name =
      user && typeof user.name === 'string' && user.name ? user.name : DEFAULT_MEMBER_NAME
    const rawCursor = state.cursor as { x?: unknown; y?: unknown } | null | undefined
    const cursor =
      rawCursor && typeof rawCursor.x === 'number' && typeof rawCursor.y === 'number'
        ? { x: rawCursor.x, y: rawCursor.y }
        : null
    const rawSelection = state.selection as unknown
    const selection = Array.isArray(rawSelection)
      ? rawSelection.filter((v): v is string => typeof v === 'string')
      : []
    members.push({
      clientId,
      name,
      color: memberColor(clientId),
      isLocal: clientId === local,
      cursor,
      selection,
    })
  }
  // 本机排前面，其余按 clientId 升序 → 成员栏顺序稳定
  members.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.clientId - b.clientId
  })
  return members
}

/** 本地成员状态（要广播的内容） */
export interface LocalMemberState {
  /** 显示名；不传表示不改 */
  name?: string
  /** 光标；传 null 表示「鼠标不在画布上」 */
  cursor?: MemberCursor | null
  /** 选中的元素 id */
  selection?: readonly string[]
}

/**
 * 广播本地成员状态。
 *
 * 只写**传了的**字段：光标字段不传就保持原值，
 * 避免「只想改名字」把光标广播成 null。
 */
export function setLocalMember(awareness: Awareness, state: LocalMemberState): void {
  if (state.name !== undefined) {
    awareness.setLocalStateField('user', { name: state.name })
  }
  if (state.cursor !== undefined) {
    awareness.setLocalStateField('cursor', state.cursor)
  }
  if (state.selection !== undefined) {
    awareness.setLocalStateField('selection', [...state.selection])
  }
}

/**
 * 把成员列表渲染成一行行文字（成员栏的纯逻辑部分，便于离线单测）。
 *
 * @param members 成员列表
 * @param withLocal 是否标出「（我）」
 */
export function formatMemberLines(members: readonly Member[], withLocal = true): string[] {
  return members.map((m) => `${m.name}${withLocal && m.isLocal ? '（我）' : ''}`)
}
