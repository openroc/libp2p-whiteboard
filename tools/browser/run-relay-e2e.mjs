/**
 * M3 端到端：真 Chrome 里的浏览器节点 **经 relay** 连上原生节点，双向同步 Yjs。
 *
 * 这是 M3 的验收口径（docs/DESIGN.md §12）：
 *   「浏览器能经 relay 连上原生节点并双向通信」
 * 也是文档里长期挂着的一条缺口：浏览器端的 libp2p 传输**一次都没真跑过**。
 *
 * 本脚本拉起四个东西：
 *   1. relay 进程（packages/relay，Node 专用电路中继）
 *   2. 原生房间节点（packages/net 的 node 形态 + Libp2pYjsProvider）
 *   3. 静态服务器（tools/browser/serve.mjs）
 *   4. 独立无头 Chrome（CDP 驱动，tools/browser/chrome-cdp.mjs）
 *
 * 依赖：Node ≥22 的全局 WebSocket / fetch，零额外 npm 依赖。
 *
 * 用法：node tools/browser/run-relay-e2e.mjs [--headless] [--timeout 180]
 * 退出码：全部断言 PASS → 0；有 FAIL → 1；驱动本身失败 → 2。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchChrome } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const inline = argv.find((a) => a.startsWith(`${name}=`))
  if (inline) return inline.slice(name.length + 1)
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const headless = argv.includes('--headless') || !argv.includes('--headed')
const timeoutMs = Number(argOf('--timeout', '180')) * 1000

/** 是否**显式**指定了某个 flag（同时兼容 `--flag value` 与 `--flag=value` 两种写法）。 */
const hasFlag = (name) => argv.includes(name) || argv.some((a) => a.startsWith(`${name}=`))

/**
 * 端口策略：**默认全走临时端口（0）**，真实端口从 relay 启动日志里读回来。
 *
 * ⚠️ 为什么不用「固定端口 + 冲突就顺延」（v2.10 踩过坑）：
 * 先前那版用 `bind(0.0.0.0:P)` 探测端口是否空闲，在本机（Windows）**被骗了** ——
 * 另一个项目正占着 9101（它绑的是 127.0.0.1:P），我们这边 `bind(0.0.0.0:9101)`
 * 却照样成功，于是 relay "以为"自己独占 9101，浏览器/原生节点实际连到了**别人的 relay**，
 * 报错形态是
 *   `Payload peer id <别人的> does not match expected remote peer id <我们的>`
 * —— 看着像产品 bug，其实纯粹是端口冲突 + Windows 上 0.0.0.0/127.0.0.1 各自可绑。
 *
 * 改成「端口 0 = 由内核分配空闲端口」之后，这一类冲突**根本不会发生**：
 * relay 自己打印出实际监听的 multiaddr，脚本按打印结果拼地址。
 * 显式传 `--relay-tcp` / `--relay-ws` / `--native-tcp` 时照用指定端口（占用就照旧失败，
 * 显式指定就该由使用者负责）。
 */
const RELAY_TCP_PORT_ARG = hasFlag('--relay-tcp') ? Number(argOf('--relay-tcp', '0')) : 0
const RELAY_WS_PORT_ARG = hasFlag('--relay-ws') ? Number(argOf('--relay-ws', '0')) : 0
const NATIVE_TCP_PORT_ARG = hasFlag('--native-tcp') ? Number(argOf('--native-tcp', '0')) : 0
const TOPIC = argOf('--topic', '/wb/test/m3')

/**
 * 从 relay 打印的 multiaddr 里解析真实端口。
 *
 * relay 启动后逐行打印自己的监听地址，形如：
 *   /ip4/0.0.0.0/tcp/54321/p2p/<peerId>
 *   /ip4/0.0.0.0/tcp/54322/ws/p2p/<peerId>
 * TCP 与 WS 是**两个独立监听**（共用一个端口会 EADDRINUSE），
 * 所以这里按「带 /ws / 不带 /ws」分开取。
 */
function parseRelayPorts(addrs) {
  const tcpLine = addrs.find((a) => a.includes('/p2p/') && !a.includes('/ws/'))
  const wsLine = addrs.find((a) => a.includes('/p2p/') && a.includes('/ws/'))
  const tcpPort = Number(tcpLine?.match(/\/tcp\/(\d+)/)?.[1])
  const wsPort = Number(wsLine?.match(/\/tcp\/(\d+)/)?.[1])
  if (!tcpPort || !wsPort) {
    throw new Error(`无法从 relay 打印的地址里解析端口：\n${addrs.join('\n')}`)
  }
  return { tcpPort, wsPort }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let v
    try { v = await fn() } catch { v = undefined }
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
      WB_RELAY_TCP_PORT: String(RELAY_TCP_PORT_ARG),
      WB_RELAY_STATS_PORT: '0',
      WB_RELAY_WS_PORT: String(RELAY_WS_PORT_ARG),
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
  // 端口以 relay **实际打印**的为准（端口 0 时是内核分配的临时端口）
  const { tcpPort: relayTcpPort, wsPort: relayWsPort } = parseRelayPorts(relayAddrs)
  const relayTcpAddr = `/ip4/127.0.0.1/tcp/${relayTcpPort}/p2p/${relayPeerId}`
  const relayWsAddr = `/ip4/127.0.0.1/tcp/${relayWsPort}/ws/p2p/${relayPeerId}`
  console.log(`relay peerId=${relayPeerId}`)
  console.log(`relay tcp=${relayTcpAddr}`)
  console.log(`relay ws =${relayWsAddr}`)

  // ---------- 2. 静态服务器 ----------
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 10000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const httpPort = Number(new URL(listenLine.split(' ')[1]).port)
  console.log(`static server = http://127.0.0.1:${httpPort}/`)

  // ---------- 3. 原生房间节点 ----------
  // ⚠️ Windows 上绝对路径必须转成 file:// URL 才能被 ESM loader 接受
  const imp = (p) => import(pathToFileURL(path.join(repoRoot, p)).href)
  const { createNode, Libp2pYjsProvider } = await imp('packages/net/dist/index.js')
  const core = await imp('packages/core/dist/index.js')
  const Y = await import('yjs')
  const awarenessProtocol = await import('y-protocols/awareness.js')

  const nativeNode = await createNode({
    role: 'node',
    // 端口 0 = 内核分配临时端口（原生节点的直连地址不参与本次断言，
    // 浏览器是通过 relay 的 /p2p-circuit 拨到它的）
    listen: [`/ip4/127.0.0.1/tcp/${NATIVE_TCP_PORT_ARG}`],
  })
  await nativeNode.start()
  const nativePeerId = nativeNode.peerId.toString()
  console.log(`native peerId=${nativePeerId}`)

  const nativeDoc = core.createDoc()
  const nativeAwareness = new awarenessProtocol.Awareness(nativeDoc)
  nativeAwareness.setLocalStateField('user', { name: 'native-side', color: '#fa4' })

  // ⚠️ 必须在 provider.start() **之前**写入元素：
  // provider 起来之后 doc 的每次 update 都会往 gossipsub topic 广播，
  // 而此时浏览器还没入房 → publish 必然以「无订阅者」失败一次。
  // 入房前写入则完全不发广播，浏览器只能靠**差量同步（拉）**拿到它，
  // 「拉」这条路径才算被真正验证；同时原生侧 publishErrors 保持为 0。
  core.writeElement(nativeDoc, {
    id: 'from-native',
    type: 'ellipse',
    x: 300, y: 400, w: 80, h: 80,
    rotation: 0, z: 1, styleId: 's1', version: 1,
    createdAt: Date.now(), updatedAt: Date.now(),
  })
  assert('native-element-written', true, 'id=from-native（入房前写入，不广播）')

  const nativeProvider = new Libp2pYjsProvider(nativeNode, nativeDoc, nativeAwareness, { topic: TOPIC })
  await nativeProvider.start()

  // 在 relay 上建立预留（确定性入口：listen('<relay>/p2p-circuit')）
  // ⚠️ libp2p 3.x 的 transportManager 在 node.components 下，
  //    且 listen() 收的是 Multiaddr 对象数组（不是字符串）。
  const { multiaddr } = await import('@multiformats/multiaddr')
  await nativeNode.components.transportManager.listen([multiaddr(`${relayTcpAddr}/p2p-circuit`)])
  const reserved = await waitFor(
    () => nativeNode.getMultiaddrs().some((a) => a.toString().includes('/p2p-circuit')),
    15000,
  )
  assert('native-reserved-on-relay', !!reserved,
    nativeNode.getMultiaddrs().map((a) => a.toString()).join(' ') || '(无)')

  // ---------- 4. 真 Chrome ----------
  const url = `http://127.0.0.1:${httpPort}/relay` +
    `?relay=${encodeURIComponent(relayWsAddr)}` +
    `&relayPeer=${encodeURIComponent(relayPeerId)}` +
    `&target=${encodeURIComponent(nativePeerId)}` +
    `&topic=${encodeURIComponent(TOPIC)}`
  console.log(`page = ${url}`)

  const { cdp, close, stderr } = await launchChrome({ url, headless, timeoutMs, captureConsole: true })

  try {
    let payload = null
    const deadline = Date.now() + timeoutMs
    let lastSubs = ''
    while (Date.now() < deadline) {
      const raw = await cdp.evaluate('window.__RESULTS__ ? JSON.stringify(window.__RESULTS__) : null')
      if (raw) {
        payload = JSON.parse(raw)
        break
      }
      // 诊断：原生侧的 gossipsub 订阅者（浏览器订阅是否传播过来）
      try {
        const subs = (nativeNode.services.pubsub.getSubscribers?.(TOPIC) ?? []).map(String).join(',')
        if (subs !== lastSubs) {
          lastSubs = subs
          console.log(`  [native] topic 订阅者: ${subs || '(无)'}`)
        }
      } catch { /* ignore */ }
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

    // ---------- 5. 原生侧断言 ----------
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
    console.log(`native provider metrics: ${JSON.stringify(nativeProvider.metrics)}`)

    // libp2p 3.x 的 getPeers() 返回 PeerId[]（不是 {id, addr} 对象数组）
    const nativePeers = nativeNode.getPeers().map((p) => ({
      id: typeof p === 'string' ? p : String(p?.id ?? p),
    }))
    assert('native-sees-browser-peer',
      nativePeers.some((p) => p.id !== relayPeerId),
      JSON.stringify(nativePeers))

    // 浏览器侧的断言并入总表
    for (const r of payload.results ?? []) {
      results.push({ name: `browser: ${r.name}`, ok: r.ok, detail: r.detail })
    }

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\nrelay 端到端驱动失败：', err.message ?? err)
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
