/**
 * 房间拓扑与规模评估（M8 落地，DESIGN.md §10.15）。
 *
 * ## 为什么需要这一层
 *
 * §11.3 的「规模与拓扑」指标此前**只有一个数字**（房间人数 50），
 * 既没有代码去**观测**当前房间是什么拓扑，也没有代码去**判定**规模是否越界。
 *
 * 具体缺三样东西：
 *
 * 1. **拓扑分类**：一条连接是**直连**（direct）还是**经 relay 中转**（relayed），
 *    决定了这条链路的延迟与带宽成本。运营时必须能一眼看出
 *    「这个房间现在是 3 个直连 + 12 个中转」，
 *    否则**带宽问题、延迟问题、限流问题全都混在一起，没法定位**。
 * 2. **规模判定**：v1 的口径是「50 人同房」。超了怎么办？
 *    CRDT 语义下不能单方面把别人的写入丢掉，但**可以在准入层拒绝新成员**——
 *    房间已经 50 人了，第 51 个节点**根本不该进来**，
 *    而不是进来之后一起把 mesh 撑爆。
 * 3. **DHT 引导拨号**：原生节点之间除了 mDNS / bootstrap 地址，
 *    还可以通过 **DHT 查地址**（`node.peerRouting.findPeer`）
 *    找到只有 peerId、没有直连地址的对端。
 *    这是 S3 策略在原生端的落地方式，浏览器端用不了。
 *
 * ## 口径（必须写清楚）
 *
 * - **成员数**只数**同房间**的 peer（`pubsub.getSubscribers(topic)`），
 *   不把 relay / bootstrap 算进来——它们不是房间成员。
 * - **直连/中转**按 libp2p 的 `Connection.direct` 判定（实查
 *   `@libp2p/interface` 的 `Connection` 接口确有 `direct: boolean` 字段）。
 * - **规模上限默认不启用**（`limit <= 0` 表示不限），
 *   与元素数限额的口径一致：**不改变既有行为**，由调用方显式打开。
 *
 * ## M12 的扩展：拓扑时间序列 + 房间分裂检测（§10.20）
 *
 * 「此刻的拓扑」只是一个**截面**。运营真正要回答的是三个**过程**问题：
 *
 * 1. **谁走了、谁来了、谁又连回来了** → `TopologyTimeline` 记录时间序列，
 *    `diffTopology` 给出相邻两次的差分。
 * 2. **房间是不是被切开了** → `detectRoomSplit`：房内成员里那些
 *    「我方一条可用连接都没有」的对端，就是**不可达**。
 * 3. **链路形态有没有变**（直连 ↔ 中转）→ 差分里的 `linkChanged`。
 */
import type { PeerId } from '@libp2p/interface'
import { createTranslator, type Locale } from '@libp2p-whiteboard/core'

/** v1 房间人数上限：50 人同房 */
export const ROOM_PEER_LIMIT = 50

/** 一个对端的连接形态 */
export type PeerLink = 'direct' | 'relayed' | 'unknown'

/** 房间拓扑快照 */
export interface RoomTopology {
  /** 房间成员数（不含自己） */
  peers: number
  /** 直连成员数 */
  direct: number
  /** 经 relay 中转的成员数 */
  relayed: number
  /** 形态未知的成员数（连接信息缺失） */
  unknown: number
  /** 本节点的连接总数（含 relay / bootstrap 等非房间连接） */
  connections: number
  /** 每个房间成员的 peerId 字符串 */
  peerIds: string[]
  /** 每个房间成员的连接形态 */
  links: Record<string, PeerLink>
}

/** 规模评估结果 */
export interface CapacityAssessment {
  /** 当前成员数 */
  peers: number
  /** 生效上限（<= 0 表示不限） */
  limit: number
  /** 是否还能再接纳一个新成员 */
  ok: boolean
  /** 是否已经超过上限 */
  exceeded: boolean
  /** 还能接纳多少人（不限时为 Infinity） */
  remaining: number
}

/**
 * 纯函数版的规模判定。
 *
 * @param peers 当前成员数
 * @param limit 上限；`0` 或负数表示**不限制**
 */
export function assessCapacity(peers: number, limit: number = ROOM_PEER_LIMIT): CapacityAssessment {
  const unlimited = limit <= 0
  return {
    peers,
    limit,
    ok: unlimited ? true : peers < limit,
    exceeded: unlimited ? false : peers >= limit,
    remaining: unlimited ? Number.POSITIVE_INFINITY : Math.max(0, limit - peers),
  }
}

/**
 * 采集房间拓扑快照。
 *
 * @param node libp2p 节点
 * @param topic 房间 topic
 *
 * ⚠️ 只读不写：这个函数**不做任何拨号**，
 * 拓扑是「此刻的观测值」，不是「期望的状态」。
 */
export function collectTopology(node: any, topic: string): RoomTopology {
  const self = String(node.peerId)
  const peerIds: string[] = []
  const links: Record<string, PeerLink> = {}

  // 同房间成员
  let members: any[] = []
  try {
    members = node.services.pubsub.getSubscribers(topic) ?? []
  } catch {
    members = []
  }
  for (const peer of members) {
    const id = String(peer)
    if (id === self) continue
    if (!peerIds.includes(id)) peerIds.push(id)
  }

  // 连接形态
  let connections: any[] = []
  try {
    connections = node.getConnections?.() ?? []
  } catch {
    connections = []
  }
  const linkByPeer = new Map<string, PeerLink>()
  for (const conn of connections) {
    const id = String(conn.remotePeer)
    const link: PeerLink =
      typeof conn.direct === 'boolean' ? (conn.direct ? 'direct' : 'relayed') : 'unknown'
    // 同一对端可能有多条连接：**只要有一条直连就算直连**。
    const prev = linkByPeer.get(id)
    if (prev === 'direct') continue
    if (prev === 'relayed' && link === 'relayed') continue
    linkByPeer.set(id, link)
  }

  let direct = 0
  let relayed = 0
  let unknown = 0
  for (const id of peerIds) {
    const link = linkByPeer.get(id) ?? 'unknown'
    links[id] = link
    if (link === 'direct') direct++
    else if (link === 'relayed') relayed++
    else unknown++
  }

  return {
    peers: peerIds.length,
    direct,
    relayed,
    unknown,
    connections: connections.length,
    peerIds,
    links,
  }
}

/**
 * 通过 DHT 找到对端地址并拨号（M8 落地，S3 策略在原生端的实现）。
 *
 * ## 为什么需要它
 *
 * mDNS 只在局域网有效；bootstrap 地址是**静态**的（要提前写死）。
 * DHT 提供的是**第三种**途径：只知道对端的 **peerId**，
 * 也能通过路由表把它的 multiaddr 查出来。
 *
 * ## 前置条件
 *
 * - 节点必须注册了 `dht` 服务（`createNode({ role: 'node' })` 默认注册）；
 * - 节点必须能连上至少一个 bootstrap peer，路由表才有内容；
 * - 浏览器端**没有** DHT 服务，这个函数对它无效（会直接返回失败）。
 *
 * @param node libp2p 节点
 * @param peerId 对端 peerId（**对象**，传字符串会抛错）
 * @param timeoutMs 超时（毫秒），默认 15s
 * @returns 拨号成功返回对端地址字符串数组；失败返回空数组（**不抛错**）
 */
export async function dialViaDht(
  node: any,
  peerId: PeerId,
  timeoutMs = 15_000,
): Promise<string[]> {
  // 浏览器端没有 DHT 服务 → 直接失败，不做无谓的等待
  if (!node.services?.dht) return []
  try {
    const info = await node.peerRouting.findPeer(peerId, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    const addrs = (info.multiaddrs ?? []).map((m: any) => String(m))
    if (addrs.length === 0) return []
    await node.dial(peerId, { signal: AbortSignal.timeout(timeoutMs) })
    return addrs
  } catch {
    // DHT 查询失败是**正常**结果（路由表为空 / 对端离线），不抛错
    return []
  }
}

/**
 * 按顺序尝试多条接入路径：先 DHT 查地址，再直接拨号（已知地址时）。
 *
 * @param node libp2p 节点
 * @param peerId 对端 peerId
 * @param knownAddrs 已知的对端地址（优先尝试）
 * @returns 成功拨通时返回用到的地址；全部失败返回空数组
 */
export async function dialPeer(
  node: any,
  peerId: PeerId,
  knownAddrs: readonly string[] = [],
  timeoutMs = 15_000,
): Promise<string[]> {
  for (const addr of knownAddrs) {
    try {
      await node.dial(addr, { signal: AbortSignal.timeout(timeoutMs) })
      return [addr]
    } catch {
      // 单个地址失败不阻断整体
    }
  }
  return dialViaDht(node, peerId, timeoutMs)
}

// =====================================================================
// M12：拓扑时间序列与房间分裂检测
// =====================================================================

/** 拓扑时间序列的默认容量 */
export const DEFAULT_TOPOLOGY_HISTORY_CAPACITY = 64

/** 一条拓扑样本 */
export interface TopologySample {
  /** 采样时刻（毫秒时间戳） */
  at: number
  /** 房间成员数 */
  peers: number
  /** 直连成员数 */
  direct: number
  /** 中转成员数 */
  relayed: number
  /** 形态未知成员数 */
  unknown: number
  /** 本节点连接总数 */
  connections: number
  /** 房间成员 peerId 列表 */
  peerIds: string[]
  /** 每个成员的连接形态 */
  links: Record<string, PeerLink>
}

/** 相邻两次采样之间的差分 */
export interface TopologyDiff {
  /** 差分发生的时刻 */
  at: number
  /** 新加入的成员 */
  joined: string[]
  /** 离开的成员 */
  left: string[]
  /** 从「不可达」变回「可达」的成员 */
  reconnected: string[]
  /** 链路形态发生变化的成员（不含 `reconnected`） */
  linkChanged: string[]
}

/** 房间分裂检测结果 */
export interface RoomSplitReport {
  /** 是否判定为「疑似分裂」 */
  split: boolean
  /** 当前不可达的房内成员 peerId */
  isolated: string[]
  /** 可达成员数 */
  reachable: number
  /** 房内成员总数 */
  total: number
  /** 说明文案 */
  reason: string
}

/**
 * 拓扑时间序列（环形缓冲）。
 *
 * 容量固定，满了丢最老的 —— 拓扑采样可能很频繁
 * （每次成员变化都采一次），无界增长就是内存泄漏。
 */
export class TopologyTimeline {
  private readonly capacity: number
  private readonly now: () => number
  private readonly buffer: TopologySample[] = []

  constructor(options: { capacity?: number; now?: () => number } = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_TOPOLOGY_HISTORY_CAPACITY))
    this.now = options.now ?? (() => Date.now())
  }

  /** 缓冲区里的样本数 */
  get size(): number {
    return this.buffer.length
  }

  /** 采一条样本 */
  record(topology: RoomTopology, at?: number): TopologySample {
    const sample: TopologySample = {
      at: at ?? this.now(),
      peers: topology.peers,
      direct: topology.direct,
      relayed: topology.relayed,
      unknown: topology.unknown,
      connections: topology.connections,
      peerIds: [...topology.peerIds],
      links: { ...topology.links },
    }
    this.buffer.push(sample)
    while (this.buffer.length > this.capacity) this.buffer.shift()
    return sample
  }

  /** 全部样本（时间升序） */
  samples(): TopologySample[] {
    return this.buffer.map((s) => ({
      ...s,
      peerIds: [...s.peerIds],
      links: { ...s.links },
    }))
  }

  /** 最近一条样本 */
  latest(): TopologySample | null {
    const s = this.buffer[this.buffer.length - 1]
    return s ? { ...s, peerIds: [...s.peerIds], links: { ...s.links } } : null
  }

  /** 相邻两次采样之间的差分序列 */
  diffs(): TopologyDiff[] {
    const out: TopologyDiff[] = []
    for (let i = 1; i < this.buffer.length; i++) {
      out.push(diffTopology(this.buffer[i - 1]!, this.buffer[i]!))
    }
    return out
  }

  /** 清空 */
  clear(): void {
    this.buffer.length = 0
  }
}

/**
 * 比较两次拓扑采样，算出差分。
 *
 * ⚠️ `reconnected` 与 `linkChanged` **不重叠**：
 * 「之前不可达、现在可达」算 `reconnected`，
 * 其余形态变化（直连 ↔ 中转）算 `linkChanged`。
 */
export function diffTopology(prev: TopologySample | null, next: TopologySample): TopologyDiff {
  const diff: TopologyDiff = {
    at: next.at,
    joined: [],
    left: [],
    reconnected: [],
    linkChanged: [],
  }
  if (!prev) {
    diff.joined = [...next.peerIds]
    return diff
  }
  const prevIds = new Set(prev.peerIds)
  const nextIds = new Set(next.peerIds)
  for (const id of next.peerIds) {
    if (!prevIds.has(id)) diff.joined.push(id)
  }
  for (const id of prev.peerIds) {
    if (!nextIds.has(id)) diff.left.push(id)
  }
  for (const id of next.peerIds) {
    if (!prevIds.has(id)) continue
    const before = prev.links[id] ?? 'unknown'
    const after = next.links[id] ?? 'unknown'
    if (before === after) continue
    if (before === 'unknown' && after !== 'unknown') diff.reconnected.push(id)
    else diff.linkChanged.push(id)
  }
  return diff
}

/**
 * 检测房间是否「疑似分裂」。
 *
 * ## 口径
 *
 * - **不可达** = 房内成员里，`links[peer] === 'unknown'`，
 *   也就是**本节点与它没有任何可用连接**（直连和中转都不算）。
 * - **判定为分裂候选** = 房里**至少还有 1 个成员**（`peers >= 1`）
 *   且**存在不可达成员**。
 * - 房里一个成员都没有（`peers === 0`）**不算分裂** ——
 *   那只是「大家都走了」，不是「被切开」。
 *
 * ⚠️ 本函数**只观测不断连**：分裂判定不改变任何连接状态。
 */
export function detectRoomSplit(
  topology: RoomTopology,
  locale: Locale = 'zh-CN',
): RoomSplitReport {
  const translator = createTranslator(locale)
  const isolated = topology.peerIds.filter((id) => (topology.links[id] ?? 'unknown') === 'unknown')
  const total = topology.peerIds.length
  const reachable = total - isolated.length
  const split = total >= 1 && isolated.length > 0
  const reason = split
    ? translator.raw('topology.split.reason', { n: isolated.length })
    : translator.raw('topology.split.ok')
  return { split, isolated, reachable, total, reason }
}