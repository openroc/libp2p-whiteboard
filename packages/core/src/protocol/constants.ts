/**
 * 协议常量与版本号。
 *
 * 设计依据：docs/DESIGN.md §5（模块划分）与 §7（Provider 实现）。
 * 协议名一旦发布就不能改，否则旧节点无法与新节点互通；
 * 需要破坏性变更时新增 `/whiteboard/sync/2.0.0` 而不是原地改语义。
 */

/** 差量同步流协议：入房 / 重连时交换 state vector 并拉取差量 */
export const SYNC_PROTOCOL = '/whiteboard/sync/1.0.0'

/** Awareness 流协议：光标 / 选区等瞬态数据的点对点低延迟通道 */
export const AWARE_PROTOCOL = '/whiteboard/awareness/1.0.0'

/**
 * 房间清单交换协议（M9 落地）。
 *
 * 独立的协议而不是复用 sync：清单必须在**任何数据交换之前**完成核对，
 * 不兼容的话一个字节的 CRDT 数据都不该进来。
 */
export const MANIFEST_PROTOCOL = '/whiteboard/manifest/1.0.0'

/** GossipSub topic 前缀；实际 topic = PREFIX + 房间密钥派生串 */
export const TOPIC_PREFIX = '/whiteboard/v1/'

/** Awareness 的专用 topic 后缀：best-effort，与主 topic 分离以免污染 CRDT 流量 */
export const AWARE_TOPIC_SUFFIX = '/aw'

/** 单条 CRDT update 的体积上限（1 MiB），见 DESIGN.md §9.4 */
export const MAX_UPDATE_BYTES = 1 << 20

/** 房间内元素数量上限 */
export const MAX_ELEMENT_COUNT = 200_000

/** 单条路径的最大点数 */
export const MAX_PATH_POINTS = 20_000

/** anti-entropy 兜底间隔（毫秒），见 DESIGN.md §3 同步模型 */
export const ANTI_ENTROPY_INTERVAL_MS = 30_000

/**
 * awareness 兜底刷新间隔（毫秒）。
 *
 * awareness 是**瞬态**数据，走 best-effort 的 gossipsub 通道（消息不重放），
 * 一旦那条通道上的消息被守卫限流丢掉 / 发出时对方还没订阅，
 * 纯靠 gossipsub 是补不回来的。因此 provider 另有一条**不依赖 gossipsub**
 * 的兜底通路：每 10s 与房间内已知 peer 做一次全量 awareness 交换
 * （点对点 awareness 流），并把本地状态重新 publish 一次（幂等续期）。
 *
 * 取 10s 的理由：y-protocols 的 awareness TTL 是 30s（AWARENESS_TIMEOUT_MS），
 * 10s 留了 3 倍余量；再快只会白白增加流与 publish 的开销。
 */
export const AWARENESS_REFRESH_INTERVAL_MS = 10_000

/** Awareness 状态 TTL（毫秒）：超时后本地清空该用户状态 */
export const AWARENESS_TIMEOUT_MS = 30_000

/** 应用层更新来源标记：用于避免回声与循环广播 */
export const ORIGIN = {
  /** 来自 GossipSub 主 topic 的增量 */
  GOSSIPSUB: 'gossipsub',
  /** 来自 GossipSub awareness topic 的瞬态数据 */
  GOSSIPSUB_AWARENESS: 'gossipsub-aw',
  /** 来自差量同步流协议 */
  SYNC: 'sync',
  /** 来自 awareness 流协议 */
  STREAM: 'stream',
  /** 来自本地快照恢复 */
  SNAPSHOT: 'snapshot',
} as const

export type Origin = (typeof ORIGIN)[keyof typeof ORIGIN]

/**
 * 由房间密钥派生 topic 名。
 * @param roomKey 32 字节房间密钥（base64 / hex 解码后的原始字节）
 * @param hashToString 把字节数组转成稳定字符串的哈希（实现方通常用 sha256 + base32）
 * @returns topic 全名，形如 /whiteboard/v1/<base32(sha256(key||"topic"))>
 */
export function deriveTopic(
  roomKey: Uint8Array,
  hashToString: (bytes: Uint8Array) => string,
): string {
  const material = new Uint8Array(roomKey.length + 5)
  material.set(roomKey, 0)
  material.set(new TextEncoder().encode('topic'), roomKey.length)
  return `${TOPIC_PREFIX}${hashToString(material)}`
}

/** 房间 id：只用于展示与邀请链接路径，不参与鉴权 */
export function deriveRoomId(
  roomKey: Uint8Array,
  hashToString: (bytes: Uint8Array) => string,
): string {
  return hashToString(roomKey).slice(0, 16)
}
