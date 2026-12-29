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
import { createLibp2p, type Libp2p } from 'libp2p'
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

export type NodeRole = 'browser' | 'node'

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
      ping: ping(),
      pubsub: gossipsub(),
      dht: kadDHT({
        protocol: '/ipfs/lan/kad/1.0.0',
        peerInfoMapper: removePublicAddressesMapper,
        clientMode: false,
      }),
      dcutr: dcutr(),
    }
    const peerDiscovery = [
      mdns(),
      // ⚠️ bootstrap({ list: [] }) 会在构造期直接抛
      // "Bootstrap requires a list of peer addresses"，空列表必须整项跳过。
      ...(options.bootstrapPeers && options.bootstrapPeers.length > 0
        ? [bootstrap({ list: options.bootstrapPeers })]
        : []),
    ]
    return createLibp2p<NodeServiceMap>({
      addresses,
      transports,
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services,
      peerDiscovery,
    })
  }

  // 浏览器没有 mDNS / DHT 能力，靠 relay + 邀请链接 + pubsub-peer-discovery
  const services = {
    identify: identify(),
    ping: ping(),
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
