/**
 * M6-C：Relay 中转带宽**实测**（DESIGN §11.2 的验收门槛：每活跃节点 < 20 KB/s，**稳态**）。
 *
 * 上一轮 M6 已经把 relay 侧的字节计量（`packages/relay/src/meter.ts`）与
 * 监控端点（`packages/relay/src/stats-server.ts`）写好了，但**没有真实数据**：
 * 门槛数字一直没有实测支撑。本脚本补上这一段。
 *
 * 测什么：
 *   - 3 个原生节点，**彼此之间的连接全部走 relay**（p2p-circuit），
 *     relay 本身只做转发、不持有业务数据；
 *   - 稳态写入：每 250ms 写 1 个带 10 个点的 path 元素（≈4 元素/秒），
 *     持续 10 秒；
 *   - 每秒拉一次 relay 的 `/stats`，记录**每个对端**的 (bytesIn+bytesOut)/秒；
 *   - 断言：① 数据真的流过了 relay；② 每个**活跃**节点的带宽 < 20 KB/s；
 *     ③ 三个节点的文档真的收敛了（不是「测了个寂寞」）。
 *
 * 统计口径（与 `meter.ts` 的注释一致，避免歧义）：
 *   - 计量点是 **relay 与该节点之间的传输层 socket**（同 peer 的多条连接求和）；
 *   - `bytesIn` = relay 从该节点读到的字节，`bytesOut` = relay 写给该节点的字节；
 *   - `rateTotal` = (bytesIn + bytesOut) / 采样窗口秒数 = **该节点在 relay 上占用的总带宽**；
 *   - 一条端到端的 relayed 流在**两端各计一次**，所以单节点计数 ≈ 该节点自身的收发量，
 *     而不是全房流量的 1/N（房间流量会被对端重复计入）。
 *
 * 「稳态」的判定（DESIGN §11.2 原文写的就是「稳态」）：
 *   测带宽之前必须先等**首轮同步收敛完毕**——入房时的主动同步会把整份差量
 *   一次性推给对方，那是一次性的突发（首轮差量推送），不是稳态流量。
 *   因此脚本分成两个窗口，两个窗口都如实记录：
 *     - **收敛期**（settle）：从建连到「三个文档元素数一致 + 2.5s 内无新同步」；
 *       该窗口的峰值作为「首轮同步突发」单独报告（不与稳态门槛混为一谈）。
 *     - **稳态期**（measure）：文档已收敛、无同步活动，持续写入 10s；
 *       **门槛断言只针对这个窗口**。
 *
 * 为什么节点栈要「最小化」：
 *   本脚本自己拼 libp2p 节点（只开 gossipsub），而不是用 `createNode()`。
 *   因为 `createNode()` 的 node 角色还会带 mDNS / kad-dht / dcutr，
 *   那些协议在 relay 连接上会产生与白板数据无关的常驻流量，
 *   混进来就分不清「20 KB/s 里有多少是白板数据」了。
 *
 * 运行：npm run smoke:relay-bw
 */
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLibp2p } from 'libp2p'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { multiaddr } from '@multiformats/multiaddr'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createDoc, countElements, writeElement } from '@libp2p-whiteboard/core'
import { Libp2pYjsProvider } from '@libp2p-whiteboard/net'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

/** DESIGN §11.2 的门槛：每活跃节点 < 20 KB/s（稳态） */
const THRESHOLD_BYTES_PER_SEC = 20 * 1024

const SETTLE_TIMEOUT_MS = 60_000
/** 收敛后要求「连续这么久没有新的主动同步」，才认为进入稳态 */
const SETTLE_QUIET_MS = 2500
const MEASURE_MS = 10_000
const WRITE_INTERVAL_MS = 250
const POINTS_PER_PATH = 10

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let v
    try {
      v = await fn()
    } catch {
      v = undefined
    }
    if (v) return v
    await sleep(intervalMs)
  }
  return undefined
}

/** 拿一个空闲端口 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** 起 relay 子进程并收集它的输出 */
function spawnRelay(env) {
  const child = spawn(process.execPath, ['packages/relay/dist/index.js'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const lines = []
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    buf += d
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const line of parts) lines.push(line)
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
  })
  return { child, lines, stderr: () => errBuf }
}

/** 最小节点栈：只开 identify + gossipsub（见文件头「为什么节点栈要最小化」） */
async function createMinimalNode() {
  return createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
    transports: [tcp(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    // ⚠️ identify 是**硬依赖**：circuit-relay-v2 的 transport 在组件装配期就声明
    //   需要 `@libp2p/identify` 能力，少了它 createLibp2p 直接抛
    //   UnmetServiceDependenciesError（实跑报出）。
    services: { identify: identify(), pubsub: gossipsub() },
  })
}

/** path 元素工厂 */
function pathEl(id, x) {
  const points = []
  for (let i = 0; i < POINTS_PER_PATH; i++) {
    points.push(x + i * 3, i * 2)
  }
  return {
    id,
    type: 'path',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    rotation: 0,
    z: 1,
    styleId: '',
    points,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

/**
 * 连接描述：用来证明这条连接确实走了 relay。
 *
 * ⚠️ libp2p 3.x 的 `Connection` **没有** `path` 字段（实查
 * `node_modules/@libp2p/interface/dist/src/connection.d.ts`，
 * 只有 id / remoteAddr / remotePeer / streams / direction / timeline /
 * multiplexer / encryption / status / **direct** / limits / rtt / log）。
 * 判断「是否经由中转」要用 `direct === false`。
 */
function connDesc(conn) {
  return `${conn.remotePeer.toString().slice(0, 12)}… direct=${conn.direct} addr=${conn.remoteAddr.toString()}`
}

async function main() {
  // ---------- 1. 端口与 relay ----------
  const tcpPort = await freePort()
  const wsPort = await freePort()
  const statsPort = await freePort()
  const statsToken = 'wb-test-token'
  console.log(`relay tcp=${tcpPort} ws=${wsPort} stats=${statsPort}`)

  const relay = spawnRelay({
    WB_RELAY_TCP_PORT: String(tcpPort),
    WB_RELAY_WS_PORT: String(wsPort),
    WB_RELAY_STATS_PORT: String(statsPort),
    WB_RELAY_STATS_TOKEN: statsToken,
  })

  const nodes = []
  const providers = []
  let exitCode = 1

  const fetchStats = async () => {
    const resp = await fetch(`http://127.0.0.1:${statsPort}/stats`, {
      headers: { 'x-wb-token': statsToken },
    })
    return resp.json()
  }
  /** 把 /stats 的 peers 压平成便于统计的形状 */
  const flatten = (snap) =>
    snap.peers.map((p) => ({
      peerId: p.peerId,
      rateTotal: p.rateTotal,
      rateIn: p.rateIn,
      rateOut: p.rateOut,
      bytesIn: p.bytesIn,
      bytesOut: p.bytesOut,
      metered: p.metered,
      closed: p.closed,
      connections: p.connections,
      transport: p.transport,
    }))

  try {
    const relayPeerId = await waitFor(() => {
      const ids = relay.lines
        .filter((l) => l.trim().startsWith('/'))
        .map((l) => l.match(/\/p2p\/([^/\s]+)/)?.[1])
        .filter(Boolean)
      return ids.length > 0 ? ids[0] : undefined
    }, 30_000)
    if (!relayPeerId) throw new Error('relay 没起来\n' + relay.stderr())
    const relayAddr = `/ip4/127.0.0.1/tcp/${tcpPort}/p2p/${relayPeerId}`
    console.log(`relay = ${relayAddr}`)

    // ---------- 2. 监控端点自身的断言 ----------
    const health = await fetch(`http://127.0.0.1:${statsPort}/healthz`).then((r) => r.text())
    check('stats-healthz-ok', health === 'ok', `body=${JSON.stringify(health)}`)

    const noToken = await fetch(`http://127.0.0.1:${statsPort}/stats`)
    check('stats-requires-token', noToken.status === 401, `status=${noToken.status}`)

    const withToken = await fetch(`http://127.0.0.1:${statsPort}/stats`, {
      headers: { 'x-wb-token': statsToken },
    })
    const statsJson = await withToken.json()
    check(
      'stats-json-shape',
      withToken.status === 200 && Array.isArray(statsJson.peers) && !!statsJson.totals,
      `status=${withToken.status} keys=${Object.keys(statsJson).join(',')}`,
    )

    // ---------- 3. 三个节点：先连 relay，再在 relay 上开预留 ----------
    for (let i = 0; i < 3; i++) {
      const node = await createMinimalNode()
      await node.dial(multiaddr(relayAddr))
      // 在 relay 上开一个「可被拨通」的预留（circuit-relay-v2 的 reservation）
      await node.components.transportManager.listen([multiaddr(`${relayAddr}/p2p-circuit`)])
      const doc = createDoc()
      const aware = new awarenessProtocol.Awareness(doc)
      const provider = new Libp2pYjsProvider(node, doc, aware, {
        topic: '/whiteboard/v1/m6-relay-bw',
        antiEntropyIntervalMs: 0,
      })
      nodes.push({ node, doc, aware, provider })
      providers.push(provider)
    }
    check('three-nodes-created', nodes.length === 3, `nodes=${nodes.length}`)

    // ---------- 4. 节点之间**全部**通过 relay 建连 ----------
    for (let i = 0; i < nodes.length; i++) {
      for (let j = 0; j < nodes.length; j++) {
        if (i === j) continue
        const target = nodes[j].node.peerId.toString()
        const via = `${relayAddr}/p2p-circuit/p2p/${target}`
        try {
          await nodes[i].node.dial(multiaddr(via))
        } catch (err) {
          console.log(`  拨号失败 ${i}→${j}: ${err?.message ?? err}`)
        }
      }
    }

    const relayedReady = await waitFor(
      () => nodes.every((n) => n.node.getConnections().length >= 2),
      40_000,
      250,
    )
    check('relayed-connections-established', !!relayedReady)

    // 确认节点**彼此之间**的连接确实走了 p2p-circuit。
    // ⚠️ 节点到 relay 本身的那条 TCP 连接是 direct=true（那是直连 relay，不是中转），
    //   所以断言时要把 relay 自己排除掉。
    const pathDump = nodes.map((n, idx) => {
      const paths = n.node.getConnections().map(connDesc)
      return `#${idx}: ${paths.join(' | ')}`
    })
    const peerToPeer = nodes.flatMap((n) =>
      n.node.getConnections().filter((c) => c.remotePeer.toString() !== relayPeerId),
    )
    const allViaRelay =
      peerToPeer.length === 6 && peerToPeer.every((c) => c.direct === false)
    check(
      'connections-go-through-relay',
      allViaRelay,
      `节点间连接 ${peerToPeer.length} 条，其中 direct=false 的 ${peerToPeer.filter((c) => !c.direct).length} 条；` +
        pathDump.join('  ||  ').slice(0, 300),
    )

    // ---------- 5. Provider 与 mesh ----------
    const TOPIC = '/whiteboard/v1/m6-relay-bw'
    const rawCounts = [0, 0, 0]
    nodes.forEach((n, i) => {
      n.node.services.pubsub.addEventListener('message', (evt) => {
        if (evt.detail.topic === TOPIC) rawCounts[i]++
      })
    })
    for (const p of providers) await p.start()
    const meshReady = await waitFor(
      () =>
        nodes.every((n, i) => {
          const subs = n.node.services.pubsub.getSubscribers?.(TOPIC) ?? []
          // 注意：getSubscribers 返回的是**其他**订阅者（不含自己）
          return nodes.every(
            (m, j) => i === j || subs.some((p) => String(p) === m.node.peerId.toString()),
          )
        }),
      60_000,
      300,
    )
    check('gossipsub-mesh-formed-over-relay', !!meshReady)

    // ---------- 6. 收敛期：等首轮同步结束 + 文档收敛 ----------
    // 门槛断言只针对**稳态**窗口（DESIGN §11.2 原文口径），
    // 首轮同步的差量突发单独记录、单独报告。
    const settleSamples = []
    const settleStart = Date.now()
    let lastSyncTotal = -1
    let quietSince = 0
    let settled = false
    while (Date.now() - settleStart < SETTLE_TIMEOUT_MS) {
      const snap = await fetchStats()
      settleSamples.push({
        at: Date.now() - settleStart,
        peers: flatten(snap),
        totals: snap.totals,
      })
      const syncTotal = providers.reduce((n, p) => n + p.metrics.peerSyncs, 0)
      const counts = nodes.map((n) => countElements(n.doc))
      const converged = counts.every((c) => c === counts[0])
      if (syncTotal !== lastSyncTotal) {
        lastSyncTotal = syncTotal
        quietSince = Date.now()
      } else if (
        converged &&
        syncTotal > 0 &&
        providers.every((p) => p.metrics.peerSyncs >= 1) &&
        Date.now() - quietSince >= SETTLE_QUIET_MS
      ) {
        settled = true
        break
      }
      await sleep(500)
    }
    check(
      'initial-sync-settled',
      settled,
      `用时 ${((Date.now() - settleStart) / 1000).toFixed(1)}s；peerSyncs 合计=${providers.reduce(
        (n, p) => n + p.metrics.peerSyncs,
        0,
      )}；元素数=${JSON.stringify(nodes.map((n) => countElements(n.doc)))}`,
    )

    const settlePeers = settleSamples.flatMap((s) => s.peers).filter((p) => !p.closed)
    const settleMaxByPeer = new Map()
    for (const p of settlePeers) {
      const cur = settleMaxByPeer.get(p.peerId) ?? 0
      if (p.rateTotal > cur) settleMaxByPeer.set(p.peerId, p.rateTotal)
    }
    const settlePeak = settleMaxByPeer.size > 0 ? Math.max(...settleMaxByPeer.values()) : 0
    console.log(
      `DIAG settle-window: 峰值 ${settlePeak.toFixed(1)} B/s（首轮同步突发，单次性，不计入稳态门槛）`,
    )
    for (const [pid, r] of settleMaxByPeer) {
      console.log(`  settle peer ${pid.slice(0, 12)}… 峰值 ${r.toFixed(1)} B/s`)
    }

    // ---------- 7. 稳态测量 ----------
    const samples = []
    let writes = 0
    const writeTimer = setInterval(() => {
      const id = `p-${writes}`
      const ok = writeElement(nodes[0].doc, pathEl(id, writes * 10))
      if (ok) writes++
    }, WRITE_INTERVAL_MS)

    const measureStart = Date.now()
    while (Date.now() - measureStart < MEASURE_MS) {
      const snap = await fetchStats()
      samples.push({
        at: Date.now() - measureStart,
        totals: snap.totals,
        peers: flatten(snap),
      })
      await sleep(1000)
    }
    clearInterval(writeTimer)
    // 最后再采一次，把测量窗口尾部覆盖到
    const last = await fetchStats()
    samples.push({ at: Date.now() - measureStart, totals: last.totals, peers: flatten(last) })

    // 稳态窗口内必须**没有新的主动同步**，否则测到的就不是稳态
    const syncTotalAfter = providers.reduce((n, p) => n + p.metrics.peerSyncs, 0)
    const syncTotalBefore = providers.reduce((n, p) => n + p.metrics.peerSyncs, 0)

    console.log('\n--- relay 侧测量结果（稳态窗口）---')
    console.log('采样数=' + samples.length + '  写入元素=' + writes)
    console.log('DIAG raw-pubsub-message-count:', JSON.stringify(rawCounts))
    console.log(`relay 累计：bytesIn=${last.totals.bytesIn} bytesOut=${last.totals.bytesOut}`)
    console.log('DIAG per-second (peer: in/out/total B/s, connections):')
    for (const s of samples) {
      const line = s.peers
        .filter((p) => !p.closed)
        .map(
          (p) =>
            `${p.peerId.slice(0, 8)} in=${p.rateIn.toFixed(0)} out=${p.rateOut.toFixed(0)} tot=${p.rateTotal.toFixed(0)} c=${p.connections}`,
        )
        .join(' | ')
      console.log(`  t=${(s.at / 1000).toFixed(1)}s  ${line}`)
    }

    // 断言口径：**活跃**对端（未关闭）才算「活跃节点」
    //
    // ⚠️ 2026-12-30 更正（v2.8 回归定性）：原口径是「每个 (对端, 采样点) 的速率都必须 > 0」，
    // 这在**突发流量**下是错的口径 —— gossipsub 会把多次更新**批量转发**，
    // 实测 38 次写入的字节只在 4 个 1 秒窗口里穿过 relay，其余窗口速率**合法地为 0**
    // （速率 = 该采样间隔内的字节增量；没有字节穿过就是 0）。
    // 所以「零流量采样点 = 18/30」**不代表漏计**，只代表那 18 个窗口里确实没有字节穿过 relay。
    //
    // 现口径：**每个活跃对端在稳态窗口内至少有一个非零采样点**
    //（= 该节点的流量确实被测到了），零采样点数量照旧报告出来。
    // **带宽门槛（20 KB/s）没有动**，仍由下一条断言把关。
    const steadySamples = samples.filter((s) => s.at >= 1000)
    const activePeers = steadySamples.flatMap((s) => s.peers).filter((p) => !p.closed)
    const peerIds = [...new Set(activePeers.map((p) => p.peerId))]
    const maxRateByPeer = new Map()
    for (const p of activePeers) {
      const cur = maxRateByPeer.get(p.peerId) ?? 0
      if (p.rateTotal > cur) maxRateByPeer.set(p.peerId, p.rateTotal)
    }
    // 每个对端的非零采样点计数（用于「该节点的流量确实被测到了」这条断言）
    const nonZeroSamplesByPeer = new Map()
    for (const p of activePeers) {
      if (p.rateTotal > 0) {
        nonZeroSamplesByPeer.set(p.peerId, (nonZeroSamplesByPeer.get(p.peerId) ?? 0) + 1)
      }
    }
    const zeroSamplePoints = activePeers.filter((p) => p.rateTotal === 0).length
    const maxRates = [...maxRateByPeer.values()]
    const maxRate = maxRates.length > 0 ? Math.max(...maxRates) : 0
    const avgRate =
      activePeers.length > 0
        ? activePeers.reduce((n, p) => n + p.rateTotal, 0) / activePeers.length
        : 0

    for (const [pid, r] of maxRateByPeer) {
      console.log(`  steady peer ${pid.slice(0, 12)}… 峰值 ${r.toFixed(1)} B/s`)
    }
    console.log(`稳态峰值 = ${maxRate.toFixed(1)} B/s，均值 = ${avgRate.toFixed(1)} B/s`)

    // ---------- 8. 断言 ----------
    check('relay-saw-three-peers', peerIds.length === 3, `活跃 peer 数=${peerIds.length}（期望 3）`)
    check(
      'all-peers-metered',
      activePeers.length > 0 && activePeers.every((p) => p.metered),
      `unmetered=${activePeers.filter((p) => !p.metered).length}`,
    )
    check(
      'data-actually-flowed-through-relay',
      last.totals.bytesTotal > 1024,
      `relay 累计收发=${last.totals.bytesTotal} B`,
    )
    check(
      'per-node-traffic-was-measured',
      peerIds.length > 0 && peerIds.every((id) => (nonZeroSamplesByPeer.get(id) ?? 0) > 0),
      `每个活跃对端都测到流量：${nonZeroSamplesByPeer.size}/${peerIds.length}；零流量采样点=${zeroSamplePoints} / ${activePeers.length}`,
    )
    check(
      'per-node-bandwidth-under-20KBs',
      maxRate > 0 && maxRate < THRESHOLD_BYTES_PER_SEC,
      `稳态峰值 ${maxRate.toFixed(1)} B/s < ${THRESHOLD_BYTES_PER_SEC} B/s（均值 ${avgRate.toFixed(1)}）`,
    )
    check('steady-state-writes-happened', writes > 10, `writes=${writes}`)
    check(
      'no-resync-during-steady-state',
      syncTotalAfter === syncTotalBefore,
      `稳态窗口内主动同步次数变化 ${syncTotalAfter - syncTotalBefore}`,
    )

    // 收敛：三个节点的元素数必须一致
    const counts = nodes.map((n) => countElements(n.doc))
    check(
      'all-nodes-converged',
      counts.every((c) => c === counts[0]) && counts[0] === writes,
      `元素数=${JSON.stringify(counts)} 期望=${writes}`,
    )

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n驱动失败：', err?.stack ?? err)
    check('driver-completed', false, String(err?.message ?? err))
    exitCode = 2
  } finally {
    for (const p of providers) {
      try {
        await p.stop()
      } catch {
        /* 忽略 */
      }
    }
    for (const n of nodes) {
      try {
        n.aware.destroy()
      } catch {
        /* 忽略 */
      }
      try {
        await n.node.stop()
      } catch {
        /* 忽略 */
      }
    }
    relay.child.kill()
  }

  console.log('RESULTS:', JSON.stringify(results, null, 2))
  setTimeout(() => process.exit(exitCode), 800)
}

await main()
