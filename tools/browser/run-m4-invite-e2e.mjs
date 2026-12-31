/**
 * M4 端到端（S1 邀请链接）：真 Chrome 打开**带 fragment 的邀请链接**，
 * 浏览器从链接里拿到房间密钥与接入地址，经 relay 连上原生节点并双向同步 Yjs。
 *
 * 这是 §12「三策略各跑通一条完整加入流程」里 S1 的验收口径。
 *
 * 本脚本拉起四个东西：
 *   1. relay 进程（packages/relay）
 *   2. 原生房间节点（packages/net 的 node 形态 + Libp2pYjsProvider）
 *   3. 静态服务器（tools/browser/serve.mjs）
 *   4. 独立无头 Chrome（CDP 驱动，tools/browser/chrome-cdp.mjs）
 *
 * 额外验证一条安全口径：**房间密钥不会随 HTTP 请求发出**——
 * 静态服务器会打印每条请求路径，驱动断言其中不含密钥。
 *
 * 用法：node tools/browser/run-m4-invite-e2e.mjs [--headless] [--timeout 180]
 * 退出码：全部断言 PASS → 0；有 FAIL → 1；驱动本身失败 → 2。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

const RELAY_TCP_PORT = Number(argOf('--relay-tcp', '9301'))
const RELAY_WS_PORT = Number(argOf('--relay-ws', '9302'))
const NATIVE_TCP_PORT = Number(argOf('--native-tcp', '9303'))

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

/** 启动一个子进程并按行收集 stdout */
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

const results = []
function assert(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

async function main() {
  // ---------- 1. relay ----------
  console.log('启动 relay…')
  const relay = spawnLines('relay', process.execPath, ['packages/relay/dist/index.js'], {
    env: {
      WB_RELAY_TCP_PORT: String(RELAY_TCP_PORT),
      WB_RELAY_STATS_PORT: '0',
      WB_RELAY_WS_PORT: String(RELAY_WS_PORT),
    },
  })
  const relayAddrs = await waitFor(() => {
    const addrs = relay.lines.filter((l) => l.trim().startsWith('/'))
    return addrs.length > 0 ? addrs.map((l) => l.trim()) : undefined
  }, 20000)
  if (!relayAddrs) throw new Error('relay 没打印出 multiaddr\n' + relay.stderr())
  const relayPeerId = relayAddrs
    .map((a) => a.match(/\/p2p\/([^/\s]+)/)?.[1])
    .find(Boolean)
  if (!relayPeerId) throw new Error('relay multiaddr 里没有 peerId：' + relayAddrs.join(' '))
  const relayTcpAddr = `/ip4/127.0.0.1/tcp/${RELAY_TCP_PORT}/p2p/${relayPeerId}`
  const relayWsAddr = `/ip4/127.0.0.1/tcp/${RELAY_WS_PORT}/ws/p2p/${relayPeerId}`
  console.log(`relay peerId=${relayPeerId}`)

  // ---------- 2. 静态服务器 ----------
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 10000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const httpPort = Number(new URL(listenLine.split(' ')[1]).port)
  console.log(`static server = http://127.0.0.1:${httpPort}/`)

  // ---------- 3. 原生房间节点（房间主人）----------
  // ⚠️ Windows 上绝对路径必须转成 file:// URL 才能被 ESM loader 接受
  const imp = (p) => import(pathToFileURL(path.join(repoRoot, p)).href)
  const { createNode, Libp2pYjsProvider } = await imp('packages/net/dist/index.js')
  const core = await imp('packages/core/dist/index.js')
  const awarenessProtocol = await import('y-protocols/awareness.js')
  const { multiaddr } = await import('@multiformats/multiaddr')

  const roomKey = core.generateRoomKey()
  const material = core.deriveRoomMaterial(roomKey)

  const nativeNode = await createNode({
    role: 'node',
    listen: [`/ip4/127.0.0.1/tcp/${NATIVE_TCP_PORT}`],
  })
  await nativeNode.start()
  const nativePeerId = nativeNode.peerId.toString()
  console.log(`native peerId=${nativePeerId}`)

  const nativeDoc = core.createDoc()
  const nativeAwareness = new awarenessProtocol.Awareness(nativeDoc)
  nativeAwareness.setLocalStateField('user', { name: 'native-side', color: '#fa4' })

  // ⚠️ 必须在 provider.start() **之前**写入元素：
  //    入房前写入则完全不发广播，浏览器只能靠**差量同步（拉）**拿到它，
  //    「拉」这条路径才算被真正验证。
  core.writeElement(nativeDoc, {
    id: 'from-native',
    type: 'ellipse',
    x: 300, y: 400, w: 80, h: 80,
    rotation: 0, z: 1, styleId: 's1', version: 1,
    createdAt: Date.now(), updatedAt: Date.now(),
  })
  assert('native-element-written', true, 'id=from-native（入房前写入，不广播）')

  const nativeProvider = new Libp2pYjsProvider(nativeNode, nativeDoc, nativeAwareness, {
    topic: material.topic,
  })
  await nativeProvider.start()

  // 在 relay 上建立预留：没有预留，浏览器经 /p2p-circuit 拨不到原生节点
  await nativeNode.components.transportManager.listen([multiaddr(`${relayTcpAddr}/p2p-circuit`)])
  const reserved = await waitFor(
    () => nativeNode.getMultiaddrs().some((a) => a.toString().includes('/p2p-circuit')),
    15000,
  )
  assert('native-reserved-on-relay', !!reserved,
    nativeNode.getMultiaddrs().map((a) => a.toString()).join(' ') || '(无)')

  // ---------- 4. 造邀请链接（S1 的核心产物）----------
  // 链接里带三样东西：房间 id（路径）、房间密钥（fragment 的 k）、接入地址（fragment 的 p / r）。
  const inviteHref = core.buildInviteLink(`http://127.0.0.1:${httpPort}`, {
    roomId: material.roomId,
    roomKey,
    peers: [`${relayWsAddr}/p2p-circuit/p2p/${nativePeerId}`],
    relays: [relayWsAddr],
  })
  console.log(`invite = ${inviteHref}`)

  const parsed = core.parseInviteLink(inviteHref)
  assert('invite-parses-locally', !!parsed, `roomId=${parsed?.roomId} keyBytes=${parsed?.roomKey?.length}`)
  assert('invite-key-not-in-path', !inviteHref.slice(0, inviteHref.indexOf('#')).includes('k='),
    '密钥只在 fragment 里')
  assert('invite-derived-topic-matches-native',
    parsed && core.deriveRoomMaterial(parsed.roomKey).topic === material.topic,
    '链接里的密钥派生出与原生端相同的 topic')

  // ---------- 5. 真 Chrome ----------
  const { cdp, close, stderr } = await launchChrome({ url: inviteHref, headless, timeoutMs, captureConsole: true })

  try {
    let payload = null
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const raw = await cdp.evaluate('window.__RESULTS__ ? JSON.stringify(window.__RESULTS__) : null')
      if (raw) {
        payload = JSON.parse(raw)
        break
      }
      await sleep(500)
    }
    if (!payload) {
      const consoleTail = await cdp.consoleTail(20)
      throw new Error('等待浏览器结果超时\n页面 console：\n' + consoleTail.join('\n'))
    }

    console.log('\n──────── 浏览器侧结果 ────────')
    for (const r of payload.results ?? []) {
      console.log(`[${r.ok ? ' ok ' : 'FAIL'}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
    }
    console.log(`\n浏览器 metrics: ${JSON.stringify(payload.metrics ?? {}, null, 2)}`)

    // ---------- 6. 原生侧断言 ----------
    const gotFromBrowser = await waitFor(
      () => core.elementsMap(nativeDoc).has('from-browser'),
      30000,
      400,
    )
    assert('native-received-browser-element', !!gotFromBrowser, 'id=from-browser')
    assert('native-provider-applied-updates', nativeProvider.metrics.appliedUpdates > 0,
      `appliedUpdates=${nativeProvider.metrics.appliedUpdates}`)
    assert('native-provider-peer-syncs', nativeProvider.metrics.peerSyncs > 0,
      `peerSyncs=${nativeProvider.metrics.peerSyncs}`)
    assert('native-provider-no-publish-errors', nativeProvider.metrics.publishErrors === 0,
      `publishErrors=${nativeProvider.metrics.publishErrors}`)

    const nativePeers = nativeNode.getPeers().map((p) => String(p))
    assert('native-sees-browser-peer', nativePeers.some((id) => id !== relayPeerId),
      JSON.stringify(nativePeers))

    // ---------- 7. 安全口径：密钥没随 HTTP 请求发出 ----------
    const keyB64 = core.base64UrlEncode(roomKey)
    const reqLines = serve.lines.filter((l) => l.startsWith('REQ '))
    const leaked = reqLines.filter((l) => l.includes(keyB64) || l.includes('k='))
    assert('key-not-sent-in-http-request', leaked.length === 0,
      leaked.length ? leaked.join(' | ') : `共 ${reqLines.length} 条请求，无密钥`)

    // 浏览器侧的断言并入总表
    for (const r of payload.results ?? []) {
      results.push({ name: `browser: ${r.name}`, ok: r.ok, detail: r.detail })
    }

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n邀请链接端到端驱动失败：', err.message ?? err)
    const consoleTail = await cdp.consoleTail(30).catch(() => [])
    if (consoleTail.length) console.error('页面 console（尾部）：\n' + consoleTail.join('\n'))
    console.error('chrome stderr（尾部）：\n' + stderr().slice(-1500))
    process.exitCode = 2
  } finally {
    await close()
    try {
      await nativeProvider.stop()
    } catch { /* ignore */ }
    try {
      // ⚠️ nativeNode.stop() 有时不 resolve（DHT/dcutr 内部句柄），不能无限等：
      //    实测这会让 runner 打印完断言后永久挂住，批量回归直接卡死。
      await Promise.race([
        nativeNode.stop(),
        new Promise((r) => setTimeout(r, 3000)),
      ])
    } catch { /* ignore */ }
    relay.child.kill()
    serve.child.kill()
  }
}

await main()

// 确定性退出：libp2p / Chrome 可能留有存活句柄。留 1.2s 让 stdout 冲刷
// （stdout 是管道时 process.exit 会截断输出），然后强制退出。
const finalCode = process.exitCode ?? 0
setTimeout(() => process.exit(finalCode), 1200)
