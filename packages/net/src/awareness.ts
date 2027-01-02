/**
 * awareness 的兜底工具（成员可见性）。
 *
 * ⚠️ 为什么要单独抽一个模块：
 *   awareness 的**成员可见性**曾经是单向的 —— 一端能看到另一端，另一端看不到，
 *   而 CRDT 数据却是双向收敛的（元素数一致、成员数不一致）。
 *   根因有两条，都在这个模块里被收口：
 *
 *   1. **通道**：gossipsub 的 awareness topic 是 best-effort 的，消息**不重放**。
 *      发出时对方还没订阅 / 消息被守卫限流丢掉 → 对方就再也学不到本地的状态。
 *      兜底通路是**点对点 awareness 流**（provider 的 refreshAwareness）。
 *   2. **TTL**：y-protocols 只在「clock 前进」时刷新远端状态的 meta.lastUpdated。
 *      对端状态内容没变（clock 不动）时，即使消息一直到达，
 *      30s 之后本地仍会把该成员当成掉线删掉 —— 表现为「成员数忽高忽低」。
 *      这里按「**收到该成员的消息即视为其存活**」刷新 TTL。
 */
import * as decoding from 'lib0/decoding'
import * as awarenessProtocol from 'y-protocols/awareness.js'

/**
 * 解析一条 awareness 载荷里包含的 clientId 列表。
 *
 * 载荷格式（y-protocols awareness.js 的 encodeAwarenessUpdate）：
 *   varUint(条数) + 每条 { varUint(clientId), varUint(clock), varString(state JSON) }
 *
 * @param payload awareness 载荷
 * @returns 载荷里包含的 clientId；载荷畸形时返回空数组（不抛）
 */
export function decodeAwarenessClientIds(payload: Uint8Array): number[] {
  const ids: number[] = []
  try {
    const decoder = decoding.createDecoder(payload)
    const count = decoding.readVarUint(decoder)
    for (let i = 0; i < count; i++) {
      ids.push(decoding.readVarUint(decoder))
      decoding.readVarUint(decoder) // clock：本模块不需要
      decoding.readVarString(decoder) // state JSON：本模块不需要
    }
  } catch {
    // 载荷畸形：交给上层的 applyAwarenessUpdate 去报错，这里只放弃 TTL 续期
  }
  return ids
}

/**
 * 应用一条 awareness 载荷，并按「收到即存活」的口径刷新远端成员的 TTL。
 *
 * ⚠️ 只刷 `lastUpdated`，**绝不改 clock**：
 *   clock 是协议的排序依据，改了会让对端的状态被误判为「更新」而回声放大。
 *
 * @param awareness 本地 awareness 实例
 * @param payload awareness 载荷
 * @param origin 来源标记（回声过滤用）
 */
export function applyAwarenessKeepAlive(
  awareness: awarenessProtocol.Awareness,
  payload: Uint8Array,
  origin: unknown,
): void {
  awarenessProtocol.applyAwarenessUpdate(awareness, payload, origin)
  // 「收到即存活」：消息到达本身就证明对方还在房间里，
  // 不能因为「状态内容没变（clock 没前进）」就让它在 30s 后被当成掉线删掉。
  const now = Date.now()
  for (const clientId of decodeAwarenessClientIds(payload)) {
    // 本地自己的状态由 y-protocols 自己续期，不碰
    if (clientId === awareness.clientID) continue
    const meta = awareness.meta.get(clientId)
    if (!meta) continue // 没见过这个 client：交给 applyAwarenessUpdate 处理
    awareness.meta.set(clientId, { clock: meta.clock, lastUpdated: now })
  }
}
