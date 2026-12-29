/**
 * Relay + bootstrap 单进程节点（基础设施，**不持有任何业务数据**）。
 *
 * 设计依据：docs/DESIGN.md §14.1。
 *
 * 运维要点：
 * - `circuitRelayServer()` 是 Node 专用，不能用于浏览器；
 * - 建议开 ≥2 个公网 relay；客户端地址列表写死 + 可通过 DHT/配置更新；
 * - Relay 只做转发：限制每连接流数、限制预留数；
 * - 监控：连接数、预留数、转发字节数。
 */
import { createLibp2p } from 'libp2p'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { webSockets } from '@libp2p/websockets'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { bootstrap } from '@libp2p/bootstrap'

const TCP_PORT = Number(process.env.WB_RELAY_TCP_PORT ?? 9001)
/** WebSocket 监听端口必须与 TCP 端口不同：两个监听器不能共用同一个端口，
 *  否则 webSockets 监听会因 EADDRINUSE 失败，整个节点启动直接抛
 *  UnsupportedListenAddressesError。 */
const WS_PORT = Number(process.env.WB_RELAY_WS_PORT ?? 9002)
const MAX_RESERVATIONS = Number(process.env.WB_RELAY_MAX_RESERVATIONS ?? 128)
/**
 * 是否给预留套上默认限额（数据 128KB / 时长 2 分钟）。
 *
 * ⚠️ 这不是「安全 vs 功能」的普通取舍，而是 libp2p 3.x 的**硬耦合**：
 * circuit-relay-v2 的预留一旦带限额，经它建立的 relayed 连接就会带上
 * `connection.limits`；而 libp2p 的 registrar 在 `connection.limits != null` 时
 * **不会**通知 topology（`libp2p/src/registrar.ts` 的 `_onPeerIdentify`），
 * 于是 GossipSub 永远看不到这个 peer —— meshsub 流不会建立、订阅关系不会传播、
 * 白板的实时增量通道在 relay 上彻底失效。
 *
 * 换句话说：**「有限额 relay」与「GossipSub over relay」不可兼得**。
 * 而默认限额本身对白板也完全不够用（128KB 数据量、2 分钟连接寿命）。
 *
 * 因此默认关闭限额；确需防滥用时用环境变量打开，并接受「relay 上只能走
 * 点对点同步流、不能走 pubsub」的取舍（可配合 sync 流的限流另行兜底）。
 */
const APPLY_DEFAULT_LIMIT = process.env.WB_RELAY_APPLY_DEFAULT_LIMIT === '1'
/** 逗号分隔的 bootstrap multiaddr；为空则不启用 bootstrap 发现 */
const bootstrapPeers = (process.env.WB_BOOTSTRAP_PEERS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0)

const node = await createLibp2p({
  addresses: {
    listen: [`/ip4/0.0.0.0/tcp/${TCP_PORT}`, `/ip4/0.0.0.0/tcp/${WS_PORT}/ws`],
  },
  transports: [tcp(), webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  // bootstrap 属于 peerDiscovery，不是 services。
  // ⚠️ bootstrap({ list: [] }) 构造期即抛 "Bootstrap requires a list of peer addresses"，
  // 所以只有拿到非空地址列表时才启用它。
  peerDiscovery: bootstrapPeers.length > 0 ? [bootstrap({ list: bootstrapPeers })] : [],
  services: {
    identify: identify(),
    // 实查 @libp2p/circuit-relay-v2 的 CircuitRelayServerInit：
    // **没有** 顶层 maxReservations / limit，限流项都在 reservations 子对象里；
    // 另有 maxInboundHopStreams / maxOutboundHopStreams / maxOutboundStopStreams。
    circuitRelay: circuitRelayServer({
      reservations: {
        maxReservations: MAX_RESERVATIONS,
        // 见上方 APPLY_DEFAULT_LIMIT 注释：带限额的预留会让 relayed 连接
        // 变成「limited connection」，GossipSub 将完全无法在该连接上工作。
        applyDefaultLimit: APPLY_DEFAULT_LIMIT,
      },
      maxInboundHopStreams: 64,
      maxOutboundStopStreams: 300,
    }),
  },
})

await node.start()

console.log('whiteboard relay started')
console.log('multiaddrs:')
for (const addr of node.getMultiaddrs()) {
  console.log('  ', addr.toString())
}

const shutdown = async () => {
  await node.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
