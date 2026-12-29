/**
 * 浏览器专用的 libp2p 节点工厂。
 *
 * 为什么与 `node.ts` 分开：`node.ts` 在模块顶层 import 了
 * `@libp2p/tcp` / `@libp2p/mdns` / `@libp2p/kad-dht` / `@libp2p/dcutr`，
 * 这些包的依赖链里带 `node:net` / `node:dgram` / `node:os`，
 * 浏览器打包时要么直接构建失败，要么被 esbuild 的 browser 字段
 * 映射成不可用的空实现。因此浏览器入口**只**引用浏览器安全的包。
 *
 * 浏览器侧能力边界（DESIGN.md §14.1 / §2 M5、M7）：
 * - 有：webSockets（连 relay）、webRTC（浏览器之间打洞）、circuitRelayTransport（经 relay 拨号）
 * - 无：mDNS（局域网发现）、kad-dht（UDP 拨号，浏览器做不到）、
 *   独立 tcp 监听（浏览器不能当服务端）、circuitRelayServer（Node 专用）
 *
 * 加密用 `@libp2p/noise`（其 package.json 的 browser 字段把
 * `./dist/src/crypto/index.js` 映射到 `index.browser.js`，走 WebCrypto）。
 */
import { createLibp2p, type Libp2p } from 'libp2p'
import type { ServiceMap } from '@libp2p/interface'
import { identify, type Identify } from '@libp2p/identify'
import { gossipsub, type GossipSub } from '@libp2p/gossipsub'
import { ping, type Ping } from '@libp2p/ping'
import { noise } from '@libp2p/noise'
import { yamux } from '@libp2p/yamux'
import { webSockets } from '@libp2p/websockets'
import { webRTC } from '@libp2p/webrtc'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { bootstrap } from '@libp2p/bootstrap'
import { pubsubPeerDiscovery } from '@libp2p/pubsub-peer-discovery'
import { DEFAULT_DISCOVERY_TOPIC } from './discovery.js'

/** 浏览器端注册的服务集合（与 node.ts 的 BrowserServiceMap 同构，但独立声明避免拉进 Node-only 模块） */
export type BrowserServiceMap = ServiceMap & {
  identify: Identify
  ping: Ping
  pubsub: GossipSub
}

export type BrowserNode = Libp2p<BrowserServiceMap>

export interface BrowserNodeOptions {
  /** 可达 relay 的 multiaddr 列表（浏览器用它连 relay，再经 relay 拨别人） */
  relays?: string[]
  /** bootstrap 节点的 multiaddr 列表 */
  bootstrapPeers?: string[]
  /** 是否启用 WebRTC 传输（浏览器之间打洞；默认开） */
  webRTC?: boolean
  /** 发现 topic（pubsub-peer-discovery） */
  discoveryTopic?: string
  /**
   * 发现模块开关（DESIGN.md §8）。
   *
   * 默认行为保持 M3：开 pubsub-peer-discovery、topic 用 discoveryTopic。
   * 验收「每种策略单独跑一条加入流程」时需要能关掉它，
   * 否则 S1（邀请链接）这条流程会被 pubsub 发现干扰，测不出「只靠链接」的效果。
   */
  discovery?: {
    /** 是否启用 pubsub-peer-discovery（默认 true） */
    pubsubPeerDiscovery?: boolean
    /** 广播间隔（毫秒） */
    intervalMs?: number
    /** 只监听不广播 */
    listenOnly?: boolean
  }
  /**
   * 是否允许拨号「明文 ws + 私有地址」目标。
   *
   * libp2p 3.x 的**浏览器版默认 gater**（`libp2p/src/config/connection-gater.browser.ts`）
   * 会默认拒绝两件事：明文 ws（`WebSockets.matches()`）与私有地址（`isPrivate()`），
   * 报错形态是 `DialDeniedError: The connection gater denied all addresses ...`。
   * 本地 relay 调试用的正是 `ws://127.0.0.1`，因此必须显式放开；
   * 公网部署应保持默认 false，并使用 `wss://` + 公网地址。
   */
  allowInsecureDial?: boolean
}

/** 默认 discovery topic 定义在 discovery.ts（这里只做转出，避免浏览器入口重复导出） */
export { DEFAULT_DISCOVERY_TOPIC }


/**
 * 创建一个浏览器 libp2p 节点。
 *
 * 注意：浏览器节点 `addresses.listen` 恒为空数组——浏览器无法作为
 * TCP/WS 服务端被直接拨号，只能作为 dialer 主动连别人。
 *
 * `createLibp2p()` 在 libp2p 3.x 返回 Promise（节点构造是异步的），
 * 因此这里是 async。
 */
export async function createBrowserNode(options: BrowserNodeOptions = {}): Promise<BrowserNode> {
  const transports = options.webRTC === false
    ? [webSockets(), circuitRelayTransport()]
    : [webSockets(), webRTC(), circuitRelayTransport()]

  const peerDiscovery = [
    ...(options.bootstrapPeers && options.bootstrapPeers.length > 0
      ? [bootstrap({ list: options.bootstrapPeers })]
      : []),
    ...(options.discovery?.pubsubPeerDiscovery === false
      ? []
      : [
          pubsubPeerDiscovery({
            topics: [options.discoveryTopic ?? DEFAULT_DISCOVERY_TOPIC],
            ...(options.discovery?.intervalMs !== undefined
              ? { interval: options.discovery.intervalMs }
              : {}),
            ...(options.discovery?.listenOnly === true ? { listenOnly: true } : {}),
          }),
        ]),
  ]

  const services = {
    identify: identify(),
    ping: ping(),
    pubsub: gossipsub(),
  }

  return createLibp2p<BrowserServiceMap>({
    addresses: { listen: [] },
    transports,
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services,
    peerDiscovery,
    // 浏览器默认 gater 拒绝明文 ws 与私有地址；显式传入后不会被默认值覆盖
    // （浏览器版 `connectionGater()` 只在 `denyDialMultiaddr == null` 时才填默认值）。
    ...(options.allowInsecureDial === true
      ? { connectionGater: { denyDialMultiaddr: () => false } }
      : {}),
  })
}