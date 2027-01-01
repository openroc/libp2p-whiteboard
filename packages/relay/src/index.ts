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
 *
 * 本轮（M6 第三轮）新增的三块能力：
 * 1. **字节计量**（`meter.ts`）：relay 侧统计每个对端的收发字节与速率，
 *    用于实测 DESIGN §11.2 的「Relay 中转带宽（每活跃节点 < 20 KB/s）」。
 * 2. **监控端点**（`stats-server.ts`）：`GET /stats` 输出计量快照，`GET /healthz` 存活探针。
 * 3. **接入鉴权**（`auth.ts`）：pnet 共享密钥（对称，浏览器可用）+ peerId 白名单（非对称）。
 *
 * 环境变量：
 * - `WB_RELAY_TCP_PORT`（默认 9001）/ `WB_RELAY_WS_PORT`（默认 9002）
 * - `WB_RELAY_MAX_RESERVATIONS`（默认 128）/ `WB_RELAY_APPLY_DEFAULT_LIMIT`（默认关）
 * - `WB_BOOTSTRAP_PEERS`（逗号分隔）
 * - `WB_RELAY_STATS_PORT`（默认 9201；`0` / `off` 关闭监控端点）
 * - `WB_RELAY_STATS_HOST`（默认 `127.0.0.1`；对公网开放需同时设 token）
 * - `WB_RELAY_STATS_TOKEN`（访问令牌，走 `x-wb-token` 头或 `?token=`）
 * - `WB_RELAY_ALLOWED_PEERS`（逗号分隔的 peerId 白名单；空 = 不启用）
 * - `WB_RELAY_PNET_KEY`（pnet 共享密钥文件路径；空 = 不启用）
 * - `WB_RELAY_KEY_FILE`（**身份密钥文件路径**；空 = 每次启动随机身份）
 */
import fs from 'node:fs'
import path from 'node:path'
import { createLibp2p } from 'libp2p'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { webSockets } from '@libp2p/websockets'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { bootstrap } from '@libp2p/bootstrap'
import { preSharedKey } from '@libp2p/pnet'
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys'
import type { PrivateKey } from '@libp2p/interface'
import { RelayMeter } from './meter.js'
import { startStatsServer } from './stats-server.js'
import { createPeerAllowlistGater, parseAllowedPeers, readSwarmKeyFile } from './auth.js'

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

// ---------- 鉴权 ----------
const allowedPeers = parseAllowedPeers(process.env.WB_RELAY_ALLOWED_PEERS)
const peerAllowlistGater = createPeerAllowlistGater(allowedPeers)
const pnetKeyPath = (process.env.WB_RELAY_PNET_KEY ?? '').trim()
const connectionProtector =
  pnetKeyPath.length > 0 ? preSharedKey({ psk: readSwarmKeyFile(pnetKeyPath) }) : undefined

// ---------- 身份（peerId 稳定性）----------
/**
 * 身份密钥文件路径。为空 = 每次启动都是随机身份（libp2p 默认行为）。
 *
 * 为什么公网部署必须配它：relay 的 peerId 会进客户端邀请链接的 `r=` 参数，
 * 而 `r=` 里的 `/p2p/<relayPeerId>` 是对端经 relay 拨号的前提
 * （应用把 relay 地址拼成 `<addr>/p2p-circuit/p2p/<自己的peerId>` 写进 `p=`）。
 * 身份随重启变化 ⇒ 已经发出去的 `r=` / `p=` 链接全部作废。
 *
 * 文件格式：纯文本，一行 hex —— protobuf 序列化的 Ed25519 私钥。
 * 文件不存在时自动生成（POSIX 下权限 0600）。
 */
const KEY_FILE = (process.env.WB_RELAY_KEY_FILE ?? '').trim()

async function loadIdentity(keyFile: string): Promise<PrivateKey> {
  if (fs.existsSync(keyFile)) {
    const text = fs.readFileSync(keyFile, 'utf8')
    const hex = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .join('')
    if (!/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error(`身份密钥文件格式不对（期望 hex 文本）：${keyFile}`)
    }
    const bytes = new Uint8Array(Buffer.from(hex, 'hex'))
    if (bytes.byteLength === 0) {
      throw new Error(`身份密钥文件为空：${keyFile}`)
    }
    return privateKeyFromProtobuf(bytes)
  }
  const key = await generateKeyPair('Ed25519')
  const hex = Buffer.from(privateKeyToProtobuf(key)).toString('hex')
  const abs = path.resolve(keyFile)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(
    abs,
    `# libp2p-whiteboard relay identity (Ed25519 private key, protobuf, hex)\n${hex}\n`,
    { encoding: 'utf8', mode: 0o600 },
  )
  if (process.platform !== 'win32') {
    fs.chmodSync(abs, 0o600)
  }
  console.log(`已生成新的 relay 身份密钥：${abs}`)
  return key
}

const identity = KEY_FILE.length > 0 ? await loadIdentity(KEY_FILE) : undefined

// ---------- 计量 ----------
const meter = new RelayMeter(Number(process.env.WB_RELAY_METER_INTERVAL_MS ?? 1000))
meter.start()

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
  ...(identity != null ? { privateKey: identity } : {}),
  ...(connectionProtector != null ? { connectionProtector } : {}),
  ...(peerAllowlistGater != null ? { connectionGater: peerAllowlistGater } : {}),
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

// 每条连接都登记到计量器。
// ⚠️ 事件名必须是 **'connection:open'**：实查 `@libp2p/interface` 的事件表
// （`node_modules/@libp2p/interface/dist/src/index.d.ts:341`）里只有
// `connection:open` / `connection:close`（detail = Connection），
// **没有** 'connection' 这个事件（那是 libp2p 0.x/1.x 时代的写法）。
// 曾经误用 'connection'，结果计量器一条连接都没登记到，
// `/stats` 永远返回 peers: []、bytesTotal: 0 —— 而节点之间的数据其实一直在跑。
const relayNode = node as unknown as {
  addEventListener: (
    type: string,
    cb: (evt: { detail: import('@libp2p/interface').Connection }) => void,
  ) => void
}
relayNode.addEventListener('connection:open', (evt) => {
  meter.track(evt.detail)
})
relayNode.addEventListener('connection:close', (evt) => {
  meter.untrack(evt.detail)
})

await node.start()

console.log('whiteboard relay started')
console.log('peerId:', node.peerId.toString())
console.log('multiaddrs:')
for (const addr of node.getMultiaddrs()) {
  console.log('  ', addr.toString())
}
console.log(
  `identity: ${
    identity != null
      ? `persistent(${KEY_FILE}) —— 身份固定，重启后 peerId 不变`
      : 'random —— 未设 WB_RELAY_KEY_FILE，重启后 peerId 会变，已发出去的邀请链接会全部失效'
  }`,
)
const wsAddr = node
  .getMultiaddrs()
  .filter((a) => a.toString().includes('/ws'))
  .map((a) => a.toString())
console.log(
  'client relay multiaddr (粘到白板页面的 relay 输入框；把 0.0.0.0/内网 IP 换成对外可达地址):',
)
for (const a of wsAddr) console.log('  ', a)
console.log(
  `auth: pnet=${connectionProtector != null ? `on(${pnetKeyPath})` : 'off'} allowlist=${
    peerAllowlistGater != null ? `on(${allowedPeers.size} peers)` : 'off'
  }`,
)

// ---------- 监控端点 ----------
const statsPortRaw = (process.env.WB_RELAY_STATS_PORT ?? '9201').trim().toLowerCase()
const statsEnabled = statsPortRaw !== '0' && statsPortRaw !== 'off' && statsPortRaw !== 'none'
/**
 * ⚠️ **监控端口不能与 TCP / WS 端口相同**（本轮踩到并修掉的真 bug）。
 *
 * 在 Windows 上，`0.0.0.0:P` 已被 libp2p 的 TCP 监听占用时，
 * `127.0.0.1:P` 的 HTTP 监控服务**仍然能绑定成功**（不像 Linux 会直接 EADDRINUSE）。
 * 结果是 HTTP 服务抢走了同端口的连接：libp2p 的 noise 握手收到 HTTP 响应，
 * 报 `EncryptionFailedError: Unexpected EOF - stream closed while reading 46/72 bytes`，
 * 症状是「relay 明明起来了却谁也连不上」，极具迷惑性。
 *
 * 所以这里**显式拦截**：端口撞车直接启动失败并给出可读原因，
 * 绝不静默劫持 libp2p 的传输端口。
 */
if (statsEnabled) {
  const statsPort = Number(statsPortRaw)
  if (statsPort === TCP_PORT || statsPort === WS_PORT) {
    throw new Error(
      `WB_RELAY_STATS_PORT=${statsPortRaw} 与 relay 的 TCP/WS 监听端口冲突` +
        `（TCP=${TCP_PORT} / WS=${WS_PORT}）。监控端口必须另取一个，或设 WB_RELAY_STATS_PORT=0 关闭。`,
    )
  }
}
let statsHandle: { port: number; close: () => Promise<void> } | null = null
if (statsEnabled) {
  const statsToken = (process.env.WB_RELAY_STATS_TOKEN ?? '').trim()
  statsHandle = await startStatsServer({
    port: Number(statsPortRaw),
    host: process.env.WB_RELAY_STATS_HOST ?? '127.0.0.1',
    ...(statsToken.length > 0 ? { token: statsToken } : {}),
    meter,
  })
  console.log(
    `stats endpoint: http://${process.env.WB_RELAY_STATS_HOST ?? '127.0.0.1'}:${statsHandle.port}/stats` +
      (statsToken.length > 0 ? ' (需要 token)' : ' (无 token)'),
  )
} else {
  console.log('stats endpoint: disabled')
}

const shutdown = async () => {
  meter.stop()
  await statsHandle?.close()
  await node.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
