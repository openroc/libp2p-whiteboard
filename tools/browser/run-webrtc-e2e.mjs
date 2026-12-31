/**
 * 浏览器 **WebRTC 路径**端到端（DESIGN §12 M3/M4/M5 的「浏览器 WebRTC 打洞」未做项）。
 *
 * 跑两个场景：
 *
 *   A) **direct**（浏览器 ↔ 原生节点，WebRTC Direct）
 *      - 原生节点用 `webRTCDirect()` 监听 `/ip4/127.0.0.1/udp/0/webrtc-direct`，
 *        对外公布 `/ip4/…/udp/…/webrtc-direct/certhash/…/p2p/<peerId>`；
 *      - 真 Chrome 拨号这个地址 —— **全程没有 relay、没有第三方信令**
 *        （WebRTC Direct 的 SDP 由地址里的 certhash 直接推导）；
 *      - 断言：连接确实是 WebRTC（remoteAddr 含 webrtc-direct）、`conn.direct === true`、
 *        白板 Yjs 双向收敛。
 *
 *   B) **signaled**（浏览器 ↔ 浏览器，private-to-private WebRTC）
 *      - 两个**独立 Chrome 进程**（各自独立 profile 与 yjs 实例）；
 *      - 监听方在 relay 上建预留，`/webrtc` 地址从预留派生出来；
 *        拨号方拨 `<relay>/p2p-circuit/p2p/<listenerId>/webrtc`，
 *        **SDP 经 relay 中转交换**（这就是浏览器之间唯一可行的握手方式）；
 *      - ⚠️ relay 开了 `WB_RELAY_APPLY_DEFAULT_LIMIT=true`：中转连接带限额 →
 *        GossipSub 视其为 limited connection 直接忽略 → 两个浏览器之间**唯一可用的
 *        数据通道就是那条 WebRTC 直连**。否则数据可能走 relay，测试就测不到 WebRTC 了。
 *      - 断言：两条浏览器之间的连接里 relayed 那条是 limited、直连那条是 WebRTC，
 *        白板数据双向收敛。
 *
 * 本机（127.0.0.1）能验的是 **host candidate 路径**：两端的 ICE 候选都是本机地址，
 * 不需要公网 STUN，也**不代表跨 NAT 打洞成功**（那需要公网 STUN/TURN + 两个不同子网，
 * 本机无法验证，文档里如实标注为「需外部条件」）。
 *
 * 用法：node tools/browser/run-webrtc-e2e.mjs [--scenario both|direct|signaled] [--headless] [--timeout 180]
 * 退出码：全部断言 PASS → 0；有 FAIL → 1；驱动本身失败 → 2。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLibp2p } from 'libp2p'
import { noise } from '@libp2p/noise'
import { yamux } from '@libp2p/yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { webRTCDirect } from '@libp2p/webrtc'
import { multiaddr } from '@multiformats/multiaddr'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import {
  createDoc,
  elementsMap,
  writeElement,
  generateRoomKey,
  deriveRoomMaterial,
  base64UrlEncode,
} from '@libp2p-whiteboard/core'
import { Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { launchChrome } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const headless = argv.includes('--headless') || !argv.includes('--headed')
const timeoutMs = Number(argOf('--timeout', '180')) * 1000
const scenario = argOf('--scenario', 'both')

const RELAY_TCP_PORT = Number(argOf('--relay-tcp', '9321'))
const RELAY_WS_PORT = Number(argOf('--relay-ws', '9322'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, intervalMs = 300) {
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

/** 起一个子进程并按行收集 stdout */
function spawnLines(name, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(opts.env ?? {}) },
  })
  const lines = []
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    buf += d
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const line of parts) {
      lines.push(line)
      if (process.env.WB_BENCH_VERBOSE) process.stdout.write(`[${name}] ${line}\n`)
    }
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
    if (process.env.WB_BENCH_VERBOSE) process.stderr.write(`[${name}!] ${d}`)
  })
  return { child, lines, stderr: () => errBuf }
}

/** 起 relay 子进程，返回它的 ws multiaddr */
async function startRelay(applyDefaultLimit) {
  const relay = spawnLines('relay', process.execPath, ['packages/relay/dist/index.js'], {
    env: {
      WB_RELAY_TCP_PORT: String(RELAY_TCP_PORT),
      WB_RELAY_STATS_PORT: '0',
      WB_RELAY_WS_PORT: String(RELAY_WS_PORT),
      WB_RELAY_APPLY_DEFAULT_LIMIT: applyDefaultLimit ? 'true' : 'false',
    },
  })
  const relayAddrs = await waitFor(() => {
    const addrs = relay.lines.filter((l) => l.trim().startsWith('/'))
    return addrs.length > 0 ? addrs.map((l) => l.trim()) : undefined
  }, 20000)
  if (!relayAddrs) throw new Error('relay 没打印出 multiaddr\n' + relay.stderr())
  const relayPeerId = relayAddrs.map((a) => a.match(/\/p2p\/([^/\s]+)/)?.[1]).find(Boolean)
  if (!relayPeerId) throw new Error('relay multiaddr 里没有 peerId：' + relayAddrs.join(' '))
  return {
    relay,
    peerId: relayPeerId,
    wsAddr: `/ip4/127.0.0.1/tcp/${RELAY_WS_PORT}/ws/p2p/${relayPeerId}`,
    tcpAddr: `/ip4/127.0.0.1/tcp/${RELAY_TCP_PORT}/p2p/${relayPeerId}`,
  }
}

/** 起静态服务器，返回 http 端口 */
async function startServe() {
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 10000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const httpPort = Number(new URL(listenLine.split(' ')[1]).port)
  return { serve, httpPort }
}

/** 页面参数全部放 fragment（query 会随 HTTP 请求发出去，不能带房间密钥） */
function pageUrl(httpPort, params) {
  const frag = new URLSearchParams(params).toString()
  return `http://127.0.0.1:${httpPort}/webrtc#${frag}`
}

/** 等页面的 window.__RESULTS__ */
async function waitResults(cdp, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const raw = await cdp.evaluate('window.__RESULTS__ ? JSON.stringify(window.__RESULTS__) : null')
    if (raw) return JSON.parse(raw)
    await sleep(500)
  }
  throw new Error(`等待 ${label} 的结果超时`)
}

/** 把页面断言并进总表 */
function mergeBrowserResults(label, payload) {
  for (const r of payload.results ?? []) {
    results.push({ name: `${label}: ${r.name}`, ok: r.ok, detail: r.detail })
  }
}

/** 原生节点：最小栈（gossipsub + webrtc-direct），不引入 mDNS/DHT 等无关流量 */
async function createNativeNode(opts = {}) {
  return createLibp2p({
    addresses: { listen: opts.listen ?? [] },
    transports: opts.transports ?? [],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), pubsub: gossipsub() },
  })
}

// ---------------------------------------------------------------- 场景 A
async function scenarioDirect() {
  console.log('\n======== 场景 A：浏览器 ↔ 原生节点（WebRTC Direct，无 relay 无信令）========')
  const roomKey = generateRoomKey()
  const material = deriveRoomMaterial(roomKey)
  const { serve, httpPort } = await startServe()

  const native = await createNativeNode({
    listen: ['/ip4/127.0.0.1/udp/0/webrtc-direct'],
    transports: [webRTCDirect()],
  })
  await native.start()
  const nativeAddr = native.getMultiaddrs().find((a) => a.toString().includes('webrtc-direct'))
  check('native-webrtc-direct-listening', !!nativeAddr, nativeAddr ? nativeAddr.toString() : '(无)')
  if (!nativeAddr) {
    await native.stop()
    serve.child.kill()
    return
  }

  const nativeDoc = createDoc()
  const nativeAwareness = new awarenessProtocol.Awareness(nativeDoc)
  nativeAwareness.setLocalStateField('user', { name: 'native-side', color: '#fa4' })
  // ⚠️ 浏览器入房前写入：这条不会广播，浏览器只能靠**差量同步（拉）**拿到
  writeElement(nativeDoc, {
    id: 'from-native',
    type: 'ellipse',
    x: 300, y: 400, w: 80, h: 80,
    rotation: 0, z: 1, styleId: 's1', version: 1,
    createdAt: Date.now(), updatedAt: Date.now(),
  })
  const nativeProvider = new Libp2pYjsProvider(native, nativeDoc, nativeAwareness, {
    topic: material.topic,
  })
  await nativeProvider.start()

  const url = pageUrl(httpPort, {
    mode: 'direct',
    target: nativeAddr.toString(),
    k: base64UrlEncode(roomKey),
    tag: 'b1',
    'peer-element': 'from-native',
    'peer-live-element': 'from-native-live',
  })
  console.log(`打开 ${url.replace(/#k=[^&]*/, '#k=***')}`)
  const chrome = await launchChrome({ url, headless, timeoutMs, captureConsole: true })

  // 原生侧的「实时广播」写入器：
  // 等浏览器的 live 元素（from-b1-live）到达后再写 from-native-live ——
  // 这样浏览器的差量同步已经跑完，from-native-live 只能经 **gossipsub 广播**到达，
  // appliedUpdates 才是「广播通道可用」的干净证据。
  const nativeLiveWriter = (async () => {
    const got = await waitFor(() => elementsMap(nativeDoc).has('from-b1-live'), 60000, 300)
    if (!got) return { ok: false, detail: '没等到浏览器 live 元素' }
    const before = nativeProvider.metrics.publishErrors
    for (let i = 0; i < 3; i++) {
      writeElement(nativeDoc, {
        id: 'from-native-live',
        type: 'ellipse',
        x: 500 + i * 7, y: 500, w: 80, h: 80,
        rotation: 0, z: 2, styleId: 's1', version: 1 + i,
        createdAt: Date.now(), updatedAt: Date.now(),
      })
      await sleep(1200)
      if (nativeProvider.metrics.publishErrors === before) {
        return { ok: true, attempts: i + 1 }
      }
    }
    return { ok: false, attempts: 3, detail: `publishErrors=${nativeProvider.metrics.publishErrors}` }
  })()

  try {
    const payload = await waitResults(chrome.cdp, '浏览器')
    console.log('\n──────── 浏览器侧结果 ────────')
    for (const r of payload.results ?? []) {
      console.log(`[${r.ok ? ' ok ' : 'FAIL'}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
    }
    console.log(`浏览器 metrics: ${JSON.stringify(payload.metrics ?? {}, null, 2)}`)
    mergeBrowserResults('browser', payload)

    // 原生侧
    const gotBrowser = await waitFor(() => elementsMap(nativeDoc).has('from-b1'), 30000, 400)
    check('native-received-browser-element', !!gotBrowser, 'id=from-b1（经 WebRTC 直连）')
    const gotBrowserLive = elementsMap(nativeDoc).has('from-b1-live')
    check('native-received-browser-live-element', gotBrowserLive, 'id=from-b1-live（实时广播）')
    const liveWrite = await nativeLiveWriter
    check('native-live-element-published', liveWrite.ok,
      liveWrite.ok ? `第 ${liveWrite.attempts} 次尝试广播成功` : (liveWrite.detail ?? '广播失败'))
    check('native-provider-applied-updates', nativeProvider.metrics.appliedUpdates > 0,
      `appliedUpdates=${nativeProvider.metrics.appliedUpdates}`)
    check('native-provider-peer-syncs', nativeProvider.metrics.peerSyncs > 0,
      `peerSyncs=${nativeProvider.metrics.peerSyncs}`)
    check('native-provider-no-publish-errors', nativeProvider.metrics.publishErrors === 0,
      `publishErrors=${nativeProvider.metrics.publishErrors}`)

    const browserPeer = native.getPeers().map((p) => String(p)).find((id) => id !== String(native.peerId))
    const conns = browserPeer ? native.getConnections(browserPeer) : []
    const conn = conns[0]
    check('native-sees-webrtc-peer', !!conn,
      conn ? `remoteAddr=${String(conn.remoteAddr)} direct=${conn.direct}` : '没有连上')
    check('native-connection-is-webrtc', !!conn && String(conn.remoteAddr).includes('webrtc'),
      conn ? String(conn.remoteAddr) : '')
    check('native-connection-is-direct', !!conn && conn.direct === true,
      conn ? `direct=${conn.direct}` : '')
  } catch (err) {
    console.error('\n场景 A 驱动失败：', err.message ?? err)
    const tail = await chrome.cdp.consoleTail(30).catch(() => [])
    if (tail.length) console.error('页面 console（尾部）：\n' + tail.join('\n'))
    results.push({ name: 'scenario-direct-driver', ok: false, detail: String(err.message ?? err) })
  } finally {
    await chrome.close().catch(() => {})
    try {
      await nativeProvider.stop()
    } catch { /* ignore */ }
    await Promise.race([native.stop(), sleep(3000)]).catch(() => {})
    serve.child.kill()
  }
}

// ---------------------------------------------------------------- 场景 B
async function scenarioSignaled() {
  console.log('\n======== 场景 B：浏览器 ↔ 浏览器（private-to-private WebRTC，SDP 经 relay）========')
  const roomKey = generateRoomKey()
  const material = deriveRoomMaterial(roomKey)
  const { serve, httpPort } = await startServe()
  // ⚠️ 开默认限额：中转连接变成 limited connection → GossipSub 忽略它 →
  //    两个浏览器之间唯一的数据通道就是 WebRTC 直连（否则测试证明不了数据走了 WebRTC）
  const { relay, wsAddr } = await startRelay(true)

  const listenerUrl = pageUrl(httpPort, {
    mode: 'signaled',
    role: 'listener',
    relay: wsAddr,
    k: base64UrlEncode(roomKey),
    tag: 'b1',
    'peer-element': 'from-b2',
    'peer-live-element': 'from-b2-live',
  })
  console.log(`打开监听方 ${listenerUrl.replace(/#k=[^&]*/, '#k=***')}`)
  const chromeA = await launchChrome({ url: listenerUrl, headless, timeoutMs, captureConsole: true })
  let chromeB = null

  try {
    // 等监听方给出「别人该怎么拨我」的地址
    let target = null
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !target) {
      const raw = await chromeA.cdp.evaluate('window.__WEBRTC_TARGET__ || null')
      if (raw) target = raw
      else await sleep(400)
    }
    check('listener-published-webrtc-addr', !!target, target ?? '超时没拿到 /webrtc 地址')
    if (!target) throw new Error('监听方没给出 /webrtc 拨号地址')

    const dialerUrl = pageUrl(httpPort, {
      mode: 'signaled',
      role: 'dialer',
      relay: wsAddr,
      target,
      k: base64UrlEncode(roomKey),
      tag: 'b2',
      'peer-element': 'from-b1',
      'peer-live-element': 'from-b1-live',
    })
    console.log(`打开拨号方 ${dialerUrl.replace(/#k=[^&]*/, '#k=***')}`)
    chromeB = await launchChrome({ url: dialerUrl, headless, timeoutMs, captureConsole: true })

    const [payloadA, payloadB] = await Promise.all([
      waitResults(chromeA.cdp, '监听方'),
      waitResults(chromeB.cdp, '拨号方'),
    ])
    console.log('\n──────── 监听方结果 ────────')
    for (const r of payloadA.results ?? []) {
      console.log(`[${r.ok ? ' ok ' : 'FAIL'}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
    }
    console.log('\n──────── 拨号方结果 ────────')
    for (const r of payloadB.results ?? []) {
      console.log(`[${r.ok ? ' ok ' : 'FAIL'}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
    }
    mergeBrowserResults('listener', payloadA)
    mergeBrowserResults('dialer', payloadB)

    const dialerMetrics = payloadB.metrics ?? {}
    check('dialer-connected-via-webrtc',
      String(dialerMetrics.connInfo?.remoteAddr ?? '').includes('webrtc'),
      `remoteAddr=${dialerMetrics.connInfo?.remoteAddr}`)
    check('dialer-connection-is-direct', dialerMetrics.connInfo?.direct === true,
      `direct=${dialerMetrics.connInfo?.direct}`)
    check('both-sides-applied-updates',
      (payloadA.metrics?.appliedUpdates ?? 0) > 0 && (payloadB.metrics?.appliedUpdates ?? 0) > 0,
      `A=${payloadA.metrics?.appliedUpdates} B=${payloadB.metrics?.appliedUpdates}`)
    check('both-sides-peer-syncs',
      (payloadA.metrics?.peerSyncs ?? 0) > 0 && (payloadB.metrics?.peerSyncs ?? 0) > 0,
      `A=${payloadA.metrics?.peerSyncs} B=${payloadB.metrics?.peerSyncs}`)
  } catch (err) {
    console.error('\n场景 B 驱动失败：', err.message ?? err)
    for (const [label, ch] of [['监听方', chromeA], ['拨号方', chromeB]]) {
      if (!ch) continue
      const tail = await ch.cdp.consoleTail(20).catch(() => [])
      if (tail.length) console.error(`${label} console（尾部）：\n` + tail.join('\n'))
    }
    results.push({ name: 'scenario-signaled-driver', ok: false, detail: String(err.message ?? err) })
  } finally {
    await chromeA.close().catch(() => {})
    if (chromeB) await chromeB.close().catch(() => {})
    relay.child.kill()
    serve.child.kill()
  }
}

// ---------------------------------------------------------------- 主流程
async function main() {
  if (scenario === 'both' || scenario === 'direct') await scenarioDirect()
  if (scenario === 'both' || scenario === 'signaled') await scenarioSignaled()

  const failed = results.filter((r) => !r.ok).length
  console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
  process.exitCode = failed === 0 ? 0 : 1
}

await main()

const finalCode = process.exitCode ?? 0
setTimeout(() => process.exit(finalCode), 1200)
