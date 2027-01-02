/**
 * libp2p 节点配置工厂（browser / node 双形态）。
 *
 * 实查结论（libp2p@3.6.2 与各 @libp2p/* 3.x 系列的 .d.ts）：
 * - `peerDiscovery` 是数组：mdns、bootstrap、pubsubPeerDiscovery
 * - `services` 是对象，key 即服务名：identify、ping、pubsub(gossipsub)、dcutr、dht
 * - `createLibp2p<T>({ services })` 中 services 的类型为
 *   `ServiceFactoryMap<T> = { [K in keyof T]: (components: Components & T) => T[K] }`，
 *   即「注册了哪些服务」决定 `components` 里能拿到哪些键。
 *   注意 `ServiceMap = Record<string, unknown>`，所以 T 必须带字符串索引签名，
 *   否则不满足 `T extends ServiceMap` 约束 → 用 `ServiceMap & { ... }` 交叉类型。
 * - kad-dht 的组件要求里有 `ping: Ping`，必须显式注册 `ping` 服务，
 *   否则 `kadDHT()` 的工厂函数在类型层就不可赋值给 `ServiceFactoryMap`。
 * - `dcutr()` 的工厂返回 `unknown`，故 ServiceMap 中该项声明为 unknown。
 *
 * 浏览器端注意：@libp2p/tcp 与 circuitRelayServer 是 Node 专用，
 * 浏览器只能用 webSockets / webRTC / circuitRelayTransport。
 */
import { createLibp2p, type Libp2p, type ServiceFactoryMap } from 'libp2p'
import type { ServiceMap } from '@libp2p/interface'
import { identify, type Identify } from '@libp2p/identify'
import { gossipsub, type GossipSub } from '@libp2p/gossipsub'
import { ping, type Ping } from '@libp2p/ping'
import { noise } from '@libp2p/noise'
import { yamux } from '@libp2p/yamux'
import { tcp } from '@libp2p/tcp'
import { webSockets } from '@libp2p/websockets'
import { webRTC } from '@libp2p/webrtc'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { dcutr } from '@libp2p/dcutr'
import { kadDHT, removePublicAddressesMapper, type KadDHT } from '@libp2p/kad-dht'
import { mdns } from '@libp2p/mdns'
import { bootstrap } from '@libp2p/bootstrap'
import { pubsubPeerDiscovery } from '@libp2p/pubsub-peer-discovery'
import { DEFAULT_DISCOVERY_TOPIC } from './discovery.js'

export type NodeRole = 'browser' | 'node'

/**
 * 发现模块开关（DESIGN.md §8）。
 *
 * 为什么需要开关：libp2p 的 `peerDiscovery` 是**构造期**数组，
 * 三种策略（mDNS / bootstrap / pubsub-peer-discovery）没法在运行期开关，
 * 因此要「只跑一种策略的验收流程」就必须能在建节点时选。
 *
 * 默认值保持 M0–M3 的既有行为：
 * - node 角色：开 mDNS，bootstrap 有地址才开，**不开** pubsub-peer-discovery
 * - browser 角色：开 pubsub-peer-discovery，bootstrap 有地址才开
 */
export interface DiscoveryConfig {
  /** 是否启用 mDNS（仅原生端有意义） */
  mdns?: boolean
  /** 是否启用 pubsub-peer-discovery */
  pubsubPeerDiscovery?: boolean
  /** pubsub-peer-discovery 的广播间隔（毫秒） */
  intervalMs?: number
  /** pubsub-peer-discovery 的 topic 列表 */
  topics?: readonly string[]
  /** pubsub-peer-discovery 只监听不广播 */
  listenOnly?: boolean
}

/** 浏览器端注册的服务集合 */
export type BrowserServiceMap = ServiceMap & {
  identify: Identify
  ping: Ping
  pubsub: GossipSub
}

/** Node 端注册的服务集合（多 DHT / DCUtR / mDNS） */
export type NodeServiceMap = BrowserServiceMap & {
  dht: KadDHT
  dcutr: unknown
}

export type WhiteboardNode = Libp2p<BrowserServiceMap> | Libp2p<NodeServiceMap>

export interface NodeOptions {
  role: NodeRole
  /** 可达 relay 的 multiaddr 列表 */
  relays?: string[]
  /** bootstrap 节点的 multiaddr 列表 */
  bootstrapPeers?: string[]
  /** 节点监听的地址；浏览器通常留空 */
  listen?: string[]
  /** 发现模块开关 */
  discovery?: DiscoveryConfig
  /**
   * libp2p 连接管理器覆盖项（**压测脚手架专用**）。
   *
   * ⚠️ 默认**不传** → libp2p 用自己的默认入站限流
   * （`INBOUND_CONNECTION_THRESHOLD = 5`，**按远端源 IP、每 1 秒窗口**计）。
   * 同机多节点压测时所有连接的源 IP 相同（Windows 一律 `127.0.0.1`），
   * 5/s 的入站桶会把绝大多数连接拒掉，表现为「后加入的节点全被隔离」。
   * 详见 docs/DESIGN.md A.19.4 坑 1。
   *
   * 所以：**产品默认值一个字没改**，只有压测脚本显式抬高阈值。
   */
  connectionManager?: {
    /** 每秒允许的入站连接数（按源 IP 计）；不传 = libp2p 默认 5 */
    inboundConnectionThreshold?: number
    /**
     * 允许**同时**处于升级中的入站连接数（默认 10）。
     *
     * ⚠️ 同机多节点压测时，N 个节点会**同时**拨向同一个 hub，
     *    默认的 10 会把第 11 个起的入站握手直接拒掉（`ConnectionDeniedError`），
     *    表现为「连接反复被拒 → gossipsub 反复 removePeer → 订阅集被清空 → 房间不成立」。
     *    与上面的入站速率桶是**两个**独立的闸门，两个都要抬。
     */
    maxIncomingPendingConnections?: number
  }
  /**
   * GossipSub 选项覆盖项（**压测脚手架专用**）。
   *
   * ⚠️ 默认**不传** → gossipsub 用自己的默认 peer score 参数。
   *
   * 同机多节点压测时，所有节点共享**同一个源 IP**（Windows 一律 `127.0.0.1`），
   * 于是 gossipsub 的 **P6 IP-colocation 因子**开始扣分：
   * 同 IP 的对端数超过 `IPColocationFactorThreshold`（默认 10）后，
   * 扣分 = `(同IP对端数 - 阈值)² × IPColocationFactorWeight(-5)`。
   * 14 个同 IP 对端时扣分就已经是 -80 == `graylistThreshold`，
   * 再多就**整包丢弃**该对端的 RPC（`received message from unacceptable peer`）——
   * 订阅 SUBSCRIBE 也在 RPC 里，于是**订阅关系建立不起来**、房间成员数恒为 0~3。
   *
   * 所以：**产品默认值一个字没改**，只有压测脚本显式抬阈值。
   */
  gossipsub?: {
    /**
     * peer score 参数覆盖（同机压测用）。
     * `IPColocationFactorThreshold` = 同 IP 对端数超过多少才开始扣分。
     */
    scoreParams?: {
      IPColocationFactorThreshold?: number
      IPColocationFactorWeight?: number
    }
  }
  /**
   * 是否注册 kad-dht（**压测脚手架专用开关**，默认 `true` = 保持既有行为）。
   *
   * ⚠️ 同机多节点压测时，kad-dht 是纯噪音：
   *    它会在后台自己把节点两两连起来（`error pinging old contact ... Can not dial self`），
   *    与压测脚本**手工建立的全网状连接**抢连接、抢拨号队列，
   *    让「每对只拨一次」这条前提不再成立、也拖慢整轮压测。
   *
   * 所以：**产品默认值一个字没改**（不传 = 注册 kad-dht），
   * 只有压测脚本显式传 `dht: false` 才关掉。
   */
  dht?: boolean
  /**
   * ping 协议选项（默认保持 @libp2p/ping 的规范值）。
   *
   * `@libp2p/ping` 的 `MAX_OUTBOUND_STREAMS = 1`（libp2p ping 规范：拨号方对每个
   * 对端最多保留一条出站 ping 流）。当同一对端上出现**两条并发**出站 ping 流时，
   * libp2p 会在 `connection.ts` 里抛
   * `TooManyOutboundProtocolStreamsError("Too many outbound protocol streams ... 2/1")`
   * 并 abort 掉那条流；而 `connection-monitor` 会把这个错误当成「ping 失败」，
   * 在 `abortConnectionOnPingFailure`（默认 true）下直接 `conn.abort(err)`——
   * **整条连接被掐掉**，不是只丢一个流。
   *
   * 同机多节点压测 / 大房间场景下，connection-monitor 的 10s 心跳 ping 与
   * kad-dht 的 contact ping 很容易撞在一起，于是连接成片消失。
   */
  ping?: {
    /** 允许同时存在的出站 ping 流数；不传 = @libp2p/ping 默认 1 */
    maxOutboundStreams?: number
  }
}

export async function createNode(options: NodeOptions): Promise<WhiteboardNode> {
  const transports =
    options.role === 'node'
      ? [tcp(), circuitRelayTransport()]
      : [webSockets(), webRTC(), circuitRelayTransport()]

  const addresses = {
    listen: options.listen ?? (options.role === 'node' ? ['/ip4/0.0.0.0/tcp/0'] : []),
  }

  if (options.role === 'node') {
    const services = {
      identify: identify(),
      ping: ping(options.ping ?? {}),
      pubsub: gossipsub(options.gossipsub?.scoreParams ? { scoreParams: options.gossipsub.scoreParams } : {}),
      // ⚠️ `dht: false` 只在压测里用：关掉 kad-dht 后 services 里就没有 dht 这个键，
      //    createLibp2p 只会注册**实际存在**的服务。类型上用断言补齐（NodeServiceMap）。
      ...(options.dht === false
        ? {}
        : {
            dht: kadDHT({
              protocol: '/ipfs/lan/kad/1.0.0',
              peerInfoMapper: removePublicAddressesMapper,
              clientMode: false,
            }),
          }),
      dcutr: dcutr(),
    } as unknown as ServiceFactoryMap<NodeServiceMap>
    const peerDiscovery = [
      ...(options.discovery?.mdns === false ? [] : [mdns()]),
      // ⚠️ bootstrap({ list: [] }) 会在构造期直接抛
      // "Bootstrap requires a list of peer addresses"，空列表必须整项跳过。
      ...(options.bootstrapPeers && options.bootstrapPeers.length > 0
        ? [bootstrap({ list: options.bootstrapPeers })]
        : []),
      ...(options.discovery?.pubsubPeerDiscovery === true
        ? [
            pubsubPeerDiscovery({
              topics: [...(options.discovery.topics ?? [DEFAULT_DISCOVERY_TOPIC])],
              ...(options.discovery.intervalMs !== undefined
                ? { interval: options.discovery.intervalMs }
                : {}),
              ...(options.discovery.listenOnly === true ? { listenOnly: true } : {}),
            }),
          ]
        : []),
    ]
    return createLibp2p<NodeServiceMap>({
      addresses,
      transports,
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services,
      peerDiscovery,
      ...(options.connectionManager ? { connectionManager: options.connectionManager } : {}),
    })
  }

  // 浏览器没有 mDNS / DHT 能力，靠 relay + 邀请链接 + pubsub-peer-discovery
  const services = {
    identify: identify(),
    ping: ping(options.ping ?? {}),
    pubsub: gossipsub(),
  }
  const peerDiscovery = [
    ...(options.bootstrapPeers && options.bootstrapPeers.length > 0
      ? [bootstrap({ list: options.bootstrapPeers })]
      : []),
    pubsubPeerDiscovery({ topics: ['/wb/discovery/v1'] }),
  ]
  return createLibp2p<BrowserServiceMap>({
    addresses,
    transports,
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services,
    peerDiscovery,
  })
}
