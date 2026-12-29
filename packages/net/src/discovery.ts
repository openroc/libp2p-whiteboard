/**
 * 房间发现层（DESIGN.md §8 的三种策略的统一封装）。
 *
 * 三条策略的能力边界（**实测结论，不是文档抄写**）：
 *
 * | 策略 | 机制 | 谁提供地址 | 谁来拨号 |
 * |---|---|---|---|
 * | S1 邀请链接 | fragment 里带 roomKey + peer/relay 地址 | 邀请链接 | 本节点 |
 * | S2 mDNS | `@libp2p/mdns` 局域网组播 | mDNS 响应 | 本节点（**发现 ≠ 连接**） |
 * | S4 pubsub-peer-discovery | 在 discovery topic 上交换 peer 描述 | 对端的 pubsub 消息 | 本节点 |
 *
 * ⚠️ 三个必须记住的实测事实：
 * 1. **发现 ≠ 连接**。libp2p 3.x 的 `#onDiscoveryPeer` 只把地址 merge 进 peerStore，
 *    **不会自动拨号**（见 node_modules/libp2p/src/libp2p.ts）。所以发现之后必须显式 dial。
 * 2. **`peer:discovery` 事件来自 `peer:update`**：只有「peerStore 里原本没有这个 peer」
 *    才会触发（previous == null）。因此同一个 peer 重复被发现**不会**再次触发事件，
 *    也不代表连接受理失败。
 * 3. **地址会迟到，`peer:discovery` 不会补发**（实测踩过，见下面 discovery.ts 里的注释）：
 *    pubsub-peer-discovery 的首次广播有可能带上**空地址**（节点刚起来时
 *    `addressManager.getAddresses()` 还是空的）。此时 peerStore 里第一次写入该 peer，
 *    于是 `peer:discovery` 就带着空地址触发了一次；后续广播再补上地址时，
 *    `previous != null`，**不会再有 `peer:discovery`**。
 *    → 所以本层除了听 `peer:discovery`，还听 `peer:update`，
 *      把已知 peer 的地址变化合并进来。
 *
 * 另外 mDNS 的地址有个坑：`@libp2p/mdns` 的 `gotResponse` 会把 multiaddr 里的
 * `/p2p/<peerId>` 段 decap 掉（`query.js` 的 `addr.decapsulateCode(CODE_P2P)`），
 * 所以拿到的地址**不含 peer id**——拨号必须传 PeerId 对象，不能只传地址字符串。
 */
import { multiaddr } from '@multiformats/multiaddr'
import type { PeerId } from '@libp2p/interface'

/** 发现策略标识 */
export type DiscoveryStrategy = 'invite' | 'mdns' | 'pubsub-peer-discovery'

/** 默认的 discovery topic（pubsub-peer-discovery 用） */
export const DEFAULT_DISCOVERY_TOPIC = '/wb/discovery/v1'

/** 一个被发现的 peer */
export interface DiscoveredPeer {
  /** 触发这次发现的策略 */
  strategy: DiscoveryStrategy
  /** 对端 PeerId 对象（**必须传对象**，传字符串拨号会炸） */
  id: PeerId
  /** 对端地址（mDNS 场景下不含 /p2p 段） */
  multiaddrs: string[]
}

/** 发现会话选项 */
export interface DiscoveryOptions {
  /** waitForPeer 的默认超时（毫秒），默认 30s */
  timeoutMs?: number
}

/**
 * 一次发现会话。
 *
 * 生命周期：startDiscovery → （等待 / 监听 peer）→ stop。
 */
export interface DiscoverySession {
  /** 本会话对应的策略 */
  readonly strategy: DiscoveryStrategy
  /** 已经发现到的 peer（按发现顺序） */
  readonly peers: DiscoveredPeer[]
  /** 注册一个「发现到新 peer」的回调，返回取消注册函数 */
  onPeer(cb: (peer: DiscoveredPeer) => void): () => void
  /** 等待第一个对端 peer（不含自己）被发现 */
  waitForPeer(timeoutMs?: number): Promise<DiscoveredPeer | null>
  /** 等待满足条件的 peer */
  waitForPeerWhere(
    predicate: (peer: DiscoveredPeer) => boolean,
    timeoutMs?: number,
  ): Promise<DiscoveredPeer | null>
  /** 拨号到某个已发现的 peer（发现不会自动连接，必须显式拨） */
  dial(peer: DiscoveredPeer, timeoutMs?: number): Promise<void>
  /** 停止监听 */
  stop(): void
}

/**
 * 启动一次发现会话：监听 libp2p 的 `peer:discovery` 事件。
 *
 * @param node libp2p 节点（browser / node 形态都行）
 * @param strategy 本次会话对应的策略标签（用于记录「这个 peer 是谁发现的」）
 */
export function startDiscovery(
  node: any,
  strategy: DiscoveryStrategy,
  options: DiscoveryOptions = {},
): DiscoverySession {
  const defaultTimeout = options.timeoutMs ?? 30_000
  const peers: DiscoveredPeer[] = []
  const callbacks = new Set<(peer: DiscoveredPeer) => void>()

  const mergeAddrs = (peer: DiscoveredPeer, multiaddrs: string[]): void => {
    if (multiaddrs.length === 0) return
    peer.multiaddrs = Array.from(new Set([...peer.multiaddrs, ...multiaddrs]))
  }

  const handler = (evt: any): void => {
    const detail = evt?.detail
    if (!detail?.id) return
    if (String(detail.id) === String(node.peerId)) return
    const multiaddrs = (detail.multiaddrs ?? []).map((m: any) => String(m))
    const existing = peers.find((p) => String(p.id) === String(detail.id))
    if (existing) {
      // 同一个 peer 的地址可能有更新，合并进去
      mergeAddrs(existing, multiaddrs)
      return
    }
    // ⚠️ libp2p 的 `peer:discovery` **分不清**「网络里发现的」和「我们主动拨过去的」：
    //    只要 peerStore 里第一次出现这个 peer 就会触发。所以 bootstrap 枢纽也会出现在
    //    列表里 —— 判断「某个对端是不是被我发现的」只能用 PeerId 匹配，
    //    不能用「列表里没有枢纽」这种间接判据。
    const peer: DiscoveredPeer = { strategy, id: detail.id, multiaddrs }
    peers.push(peer)
    for (const cb of callbacks) {
      try {
        cb(peer)
      } catch {
        /* 回调异常不影响发现流程 */
      }
    }
  }

  /**
   * `peer:update` 的地址合并器。
   *
   * 为什么必须单独听：`peer:discovery` 只在 peer **第一次**进 peerStore 时触发一次。
   * 如果那一次对端广播里没带地址（比如节点刚启动、`addressManager.getAddresses()`
   * 还是空的），后续广播补上地址时 `previous != null`，`peer:discovery` 不会再响，
   * 于是这个 peer 的地址会永远停在空数组——实测把 `smoke:m4` 打成间歇性失败。
   * 所以对**已知** peer，把 `peer:update` 里的地址变化合并进来。
   */
  const updateHandler = (evt: any): void => {
    const detail = evt?.detail
    const peer = detail?.peer
    if (!peer?.id) return
    const known = peers.find((p) => String(p.id) === String(peer.id))
    if (!known) return
    const addrs = (peer.addresses ?? []).map((a: any) => String(a?.multiaddr ?? a))
    mergeAddrs(known, addrs)
  }

  node.addEventListener?.('peer:discovery', handler)
  node.addEventListener?.('peer:update', updateHandler)

  const waitFor = async (
    predicate: (peer: DiscoveredPeer) => boolean,
    timeoutMs: number,
  ): Promise<DiscoveredPeer | null> => {
    const found = peers.find(predicate)
    if (found) return found
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        callbacks.delete(cb)
        resolve(peers.find(predicate) ?? null)
      }, timeoutMs)
      const cb = (peer: DiscoveredPeer): void => {
        if (!predicate(peer)) return
        clearTimeout(timer)
        callbacks.delete(cb)
        resolve(peer)
      }
      callbacks.add(cb)
    })
  }

  const session: DiscoverySession = {
    strategy,
    peers,
    onPeer(cb) {
      callbacks.add(cb)
      return () => callbacks.delete(cb)
    },
    waitForPeer(timeoutMs = defaultTimeout) {
      return waitFor(() => true, timeoutMs)
    },
    waitForPeerWhere(predicate, timeoutMs = defaultTimeout) {
      return waitFor(predicate, timeoutMs)
    },
    async dial(peer, timeoutMs = 15_000) {
      // ⚠️ 必须传 PeerId **对象**：libp2p 3.x 传字符串会在 getPeerAddress 里
      // 抛 "multiaddrs[0].getComponents is not a function"。
      await node.dial(peer.id, timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : undefined)
    },
    stop() {
      callbacks.clear()
      try {
        node.removeEventListener?.('peer:discovery', handler)
        node.removeEventListener?.('peer:update', updateHandler)
      } catch {
        /* 忽略 */
      }
    },
  }

  return session
}

/** 邀请链接里带的接入地址 */
export interface InviteTarget {
  /** 可直接拨号的 peer 地址 */
  peers?: readonly string[]
  /** relay 地址 */
  relays?: readonly string[]
}

/**
 * 按邀请链接提供的地址拨号（S1 策略的「发现」部分：地址来自人，而非网络）。
 *
 * 顺序：**先 relay 后 peer**——浏览器要先连上 relay，
 * 才能用 `/p2p-circuit` 的地址拨到别人。
 *
 * @returns 成功拨通的地址列表
 */
export async function dialViaInvite(
  node: any,
  target: InviteTarget,
  options: { timeoutMs?: number } = {},
): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const ok: string[] = []

  const tryDial = async (addr: string): Promise<void> => {
    try {
      await node.dial(multiaddr(addr), { signal: AbortSignal.timeout(timeoutMs) })
      ok.push(addr)
    } catch (err) {
      // 单个地址失败不阻断整体（可能有多个 relay / peer）
      void err
    }
  }

  for (const addr of target.relays ?? []) await tryDial(addr)
  for (const addr of target.peers ?? []) await tryDial(addr)
  return ok
}
