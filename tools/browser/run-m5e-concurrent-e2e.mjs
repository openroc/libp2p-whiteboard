/**
 * M5 第四轮端到端：**多浏览器并发同房**（真 Chrome × 2 + 原生节点）。
 *
 * 验的是 M5 剩下的一项未做项：「多浏览器并发同房」。M5 第三轮验的是
 * 「浏览器 ↔ 原生」的**两个**节点；这一轮加到**三个**节点、且其中两个
 * 是**并发的浏览器**（各自独立的 Chrome 进程 + 独立 profile + 独立 yjs 实例）。
 *
 * 具体要验的五条：
 *   ① **三节点同房**：两个浏览器 + 原生节点订阅同一 topic、互相看得见；
 *   ② **并发写收敛**：A/B 同时写 → 两端最终都保留双方的元素；
 *   ③ **同元素并发写收敛**：A/B 同时写**同一个 id** → 两端最终几何**完全一致**
 *      （CRDT 的确定性：谁赢不预设，但两端必须一致）；
 *   ④ **origin 隔离**：远端（另一个浏览器）的写入不进本地撤销栈；
 *   ⑤ **撤销互不越界**：A 撤销只回退 A 自己那步，B 的改动纹丝不动。
 *
 * 编排方式沿用第三轮：页面（tools/browser/m5d-multinode.html）只负责
 * 「连上 + 提供 window.__WBAPI__」，动作由本驱动**严格交错**下发。
 * 两个浏览器实例靠 fragment 的 `name` 参数区分（browser-a / browser-b）。
 *
 * 用法：node tools/browser/run-m5e-concurrent-e2e.mjs [--headless] [--timeout 240]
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
const timeoutMs = Number(argOf('--timeout', '240')) * 1000

// 端口与 m5d（9311/9312/9313）错开，避免两轮同时跑时撞端口
const RELAY_TCP_PORT = Number(argOf('--relay-tcp', '9314'))
const RELAY_WS_PORT = Number(argOf('--relay-ws', '9315'))
const NATIVE_TCP_PORT = Number(argOf('--native-tcp', '9316'))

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
    if (process.env.WB_BENCH_VERBOSE) process.stdout.write(`[${name}!] ${d}`)
  })
  return { child, lines, stderr: () => errBuf }
}

const results = []
function assert(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

/** 把一个 CDP 连接包成页面 API 调用器 */
function pageApi(cdp) {
  return {
    snap: async () => JSON.parse(await cdp.evaluate('JSON.stringify(window.__WBAPI__.snapshot())')),
    call: async (expr) => JSON.parse(await cdp.evaluate(`JSON.stringify(${expr})`)),
  }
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
  const pageUrl = `http://127.0.0.1:${httpPort}/m5dmulti`
  console.log(`static server = ${pageUrl}`)

  // ---------- 3. 原生节点 ----------
  const imp = (p) => import(pathToFileURL(path.join(repoRoot, p)).href)
  const { createNode, Libp2pYjsProvider } = await imp('packages/net/dist/index.js')
  const core = await imp('packages/core/dist/index.js')
  const { setLocalMember } = await imp('packages/app/dist/members.js')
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
  setLocalMember(nativeAwareness, { name: 'native-side', cursor: { x: 100, y: 200 } })
  const nativeUndo = core.createUndoController(nativeDoc, { scope: 'elements' })

  const nativeProvider = new Libp2pYjsProvider(nativeNode, nativeDoc, nativeAwareness, {
    topic: material.topic,
  })
  await nativeProvider.start()

  // relay 预留：没有预留，浏览器经 /p2p-circuit 拨不到原生节点
  await nativeNode.components.transportManager.listen([multiaddr(`${relayTcpAddr}/p2p-circuit`)])
  const reserved = await waitFor(
    () => nativeNode.getMultiaddrs().some((a) => a.toString().includes('/p2p-circuit')),
    15000,
  )
  assert('native-reserved-on-relay', !!reserved,
    nativeNode.getMultiaddrs().map((a) => a.toString()).join(' ') || '(无)')

  // ---------- 4. 两个真 Chrome 实例 ----------
  const fragmentFor = (name, cx, cy) => [
    `k=${core.base64UrlEncode(roomKey)}`,
    `relay=${encodeURIComponent(relayWsAddr)}`,
    `peer=${nativePeerId}`,
    `name=${encodeURIComponent(name)}`,
    `cx=${cx}`,
    `cy=${cy}`,
  ].join('&')

  const chromeA = await launchChrome({
    url: `${pageUrl}#${fragmentFor('browser-a', 11, 22)}`,
    headless,
    timeoutMs,
    captureConsole: true,
  })
  const chromeB = await launchChrome({
    url: `${pageUrl}#${fragmentFor('browser-b', 33, 44)}`,
    headless,
    timeoutMs,
    captureConsole: true,
  })
  const A = pageApi(chromeA.cdp)
  const B = pageApi(chromeB.cdp)

  try {
    // ---------- 5. 两个浏览器节点就绪 ----------
    const readyA = await waitFor(async () => {
      const s = await A.snap()
      return s.phase === 'ready' ? s : undefined
    }, 90000, 500)
    const readyB = await waitFor(async () => {
      const s = await B.snap()
      return s.phase === 'ready' ? s : undefined
    }, 90000, 500)
    if (!readyA || !readyB) {
      const sA = await A.snap().catch(() => null)
      const sB = await B.snap().catch(() => null)
      const tailA = await chromeA.cdp.consoleTail(20).catch(() => [])
      const tailB = await chromeB.cdp.consoleTail(20).catch(() => [])
      throw new Error(
        `浏览器节点没就绪\nA: phase=${sA?.phase} error=${sA?.error}\nB: phase=${sB?.phase} error=${sB?.error}\n` +
        `A console：\n${tailA.join('\n')}\nB console：\n${tailB.join('\n')}`,
      )
    }
    assert('browser-a-ready', true, `peerId=${readyA.peerId}`)
    assert('browser-b-ready', true, `peerId=${readyB.peerId}`)
    assert('two-browsers-distinct-peerids', readyA.peerId !== readyB.peerId,
      `${readyA.peerId} vs ${readyB.peerId}`)
    assert('same-room-topic', readyA.topic === readyB.topic && readyA.topic === material.topic,
      `${readyA.topic} / ${readyB.topic}`)
    assert('member-names-distinct', readyA.memberName === 'browser-a' && readyB.memberName === 'browser-b',
      `${readyA.memberName} / ${readyB.memberName}`)

    // native 要同时看到两个浏览器 peer
    const nativePeers = await waitFor(() => {
      const ids = nativeNode.getPeers().map((p) => String(p))
      const both = ids.includes(readyA.peerId) && ids.includes(readyB.peerId)
      return both ? ids : undefined
    }, 60000, 500)
    assert('native-sees-both-browsers', !!nativePeers,
      nativePeers ? JSON.stringify(nativePeers) : '超时：native 只看到部分浏览器')

    // ---------- 6. 基础跨浏览器同步 ----------
    await A.call(`window.__WBAPI__.writeLocal('a1', 100, 100)`)
    const bSawA1 = await waitFor(async () => {
      const s = await B.snap()
      return s.elements?.a1 ? s : undefined
    }, 45000, 300)
    assert('browser-b-sees-browser-a-write', !!bSawA1,
      bSawA1 ? `a1=(${bSawA1.elements.a1.x},${bSawA1.elements.a1.y})` : '超时未收到')

    await B.call(`window.__WBAPI__.writeLocal('b1', 300, 300)`)
    const aSawB1 = await waitFor(async () => {
      const s = await A.snap()
      return s.elements?.b1 ? s : undefined
    }, 45000, 300)
    assert('browser-a-sees-browser-b-write', !!aSawB1,
      aSawB1 ? `b1=(${aSawB1.elements.b1.x},${aSawB1.elements.b1.y})` : '超时未收到')

    // 原生节点写一个 → 两个浏览器都要看到
    core.writeElement(nativeDoc, {
      id: 'n1', type: 'rect', x: 700, y: 700, w: 120, h: 80,
      rotation: 0, z: 1, styleId: 's1', version: 1,
      createdAt: Date.now(), updatedAt: Date.now(),
    }, core.LOCAL_ORIGIN)
    const bothSawN1 = await waitFor(async () => {
      const [sa, sb] = [await A.snap(), await B.snap()]
      return sa.elements?.n1 && sb.elements?.n1 ? { sa, sb } : undefined
    }, 45000, 300)
    assert('both-browsers-see-native-write', !!bothSawN1,
      bothSawN1 ? 'n1 两端都收到' : '超时未收到')

    // ---------- 7. 并发写：双方元素都要活下来 ----------
    await Promise.all([
      A.call(`window.__WBAPI__.writeLocal('a2', 120, 140)`),
      B.call(`window.__WBAPI__.writeLocal('b2', 320, 340)`),
    ])
    const converged = await waitFor(async () => {
      const [sa, sb] = [await A.snap(), await B.snap()]
      const idsA = Object.keys(sa.elements ?? {}).sort()
      const idsB = Object.keys(sb.elements ?? {}).sort()
      const want = ['a1', 'a2', 'b1', 'b2', 'n1']
      return idsA.length === want.length && idsB.length === want.length &&
        want.every((id) => idsA.includes(id) && idsB.includes(id))
        ? { idsA, idsB } : undefined
    }, 45000, 300)
    assert('concurrent-writes-both-survive', !!converged,
      converged ? converged.idsA.join(',') : '超时：两端元素集不一致')

    // ---------- 8. 并发写**同一个元素**：两端最终几何必须一致 ----------
    await Promise.all([
      A.call(`window.__WBAPI__.writeLocal('c1', 10, 20)`),
      B.call(`window.__WBAPI__.writeLocal('c1', 910, 920)`),
    ])
    const sameC1 = await waitFor(async () => {
      const [sa, sb] = [await A.snap(), await B.snap()]
      const ca = sa.elements?.c1
      const cb = sb.elements?.c1
      if (!ca || !cb) return undefined
      return ca.x === cb.x && ca.y === cb.y ? { ca, cb } : undefined
    }, 45000, 300)
    assert('concurrent-same-element-converges', !!sameC1,
      sameC1 ? `c1=(${sameC1.ca.x},${sameC1.ca.y})` : '超时：两端几何不一致')
    assert('concurrent-same-element-single-value',
      !!sameC1 && [10, 910].includes(sameC1.ca.x) && sameC1.ca.y === sameC1.cb.y,
      sameC1 ? `最终 x=${sameC1.ca.x}（两端一致，且取自 A/B 两个写值之一）` : '')

    // ---------- 9. origin 隔离：远端写入不进本地撤销栈 ----------
    await A.call('window.__WBAPI__.clearUndo()')
    await B.call('window.__WBAPI__.clearUndo()')
    const bDepthBefore = (await B.snap()).undoDepth
    await B.call(`window.__WBAPI__.writeLocal('b3', 340, 360)`)
    const aAfterRemote = await waitFor(async () => {
      const s = await A.snap()
      return s.elements?.b3 ? s : undefined
    }, 45000, 300)
    assert('browser-a-sees-remote-write-from-b', !!aAfterRemote, 'b3 收到')
    assert('remote-write-not-in-local-undo-stack', aAfterRemote?.undoDepth === 0,
      `browser-a undoDepth=${aAfterRemote?.undoDepth}（远端写入不应进本地栈）`)
    assert('local-write-tracked-locally', (await B.snap()).undoDepth === bDepthBefore + 1,
      `browser-b undoDepth=${(await B.snap()).undoDepth}`)

    // ---------- 10. 撤销互不越界 ----------
    // A 写 a4（进 A 的栈），然后撤销 → 只回退 a4，B 的 b1/b2/b3 与 c1 纹丝不动
    await A.call("window.__WBAPI__.writeLocal('a4', 160, 180)")
    const aStackBefore = (await A.snap()).undoDepth
    assert('browser-a-local-write-tracked', aStackBefore === 1,
      `browser-a undoDepth=${aStackBefore}`)
    const aUndone = await A.call('window.__WBAPI__.undo()')
    assert('browser-a-undo-applied', aUndone.ok === true, `ok=${aUndone.ok}`)
    const aAfterUndo = await waitFor(async () => {
      const s = await A.snap()
      const ids = Object.keys(s.elements ?? {})
      return !ids.includes('a4') ? s : undefined
    }, 45000, 300)
    assert('browser-a-undo-removed-own-element', !!aAfterUndo, 'a4 已撤销')
    assert('browser-a-undo-kept-peer-elements',
      !!aAfterUndo && ['b1', 'b2', 'b3', 'c1'].every((id) => id in aAfterUndo.elements),
      aAfterUndo ? Object.keys(aAfterUndo.elements).sort().join(',') : '')

    // 反向：B 写 b4 → 撤销 → A 的 a1/a2 与 c1 不受影响
    await B.call("window.__WBAPI__.writeLocal('b4', 360, 380)")
    const bUndone = await B.call('window.__WBAPI__.undo()')
    assert('browser-b-undo-applied', bUndone.ok === true, `ok=${bUndone.ok}`)
    const bAfterUndo = await waitFor(async () => {
      const s = await B.snap()
      const ids = Object.keys(s.elements ?? {})
      return !ids.includes('b4') ? s : undefined
    }, 45000, 300)
    assert('browser-b-undo-removed-own-element', !!bAfterUndo, 'b4 已撤销')
    assert('browser-b-undo-kept-peer-elements',
      !!bAfterUndo && ['a1', 'a2', 'c1', 'n1'].every((id) => id in bAfterUndo.elements),
      bAfterUndo ? Object.keys(bAfterUndo.elements).sort().join(',') : '')

    // 撤销结果也要跨浏览器同步：A 撤销 a4 之后，B 端也该看到 a4 消失
    const bSawA4Gone = await waitFor(async () => {
      const s = await B.snap()
      return !('a4' in (s.elements ?? {})) ? s : undefined
    }, 45000, 300)
    assert('browser-b-saw-browser-a-undo', !!bSawA4Gone, 'a4 在 B 端也消失了')

    // ---------- 11. awareness：三节点互见 ----------
    const membersA = await waitFor(async () => {
      const s = await A.snap()
      const names = s.members.map((m) => m.name)
      return names.includes('native-side') && names.includes('browser-b') ? s : undefined
    }, 60000, 400)
    assert('browser-a-sees-three-members', !!membersA,
      membersA ? membersA.members.map((m) => `${m.name}(${m.color})`).join(' ') : '超时')
    const membersB = await waitFor(async () => {
      const s = await B.snap()
      const names = s.members.map((m) => m.name)
      return names.includes('native-side') && names.includes('browser-a') ? s : undefined
    }, 60000, 400)
    assert('browser-b-sees-three-members', !!membersB,
      membersB ? membersB.members.map((m) => `${m.name}(${m.color})`).join(' ') : '超时')
    assert('member-count-is-three', membersA?.members.length === 3 && membersB?.members.length === 3,
      `A=${membersA?.members.length} B=${membersB?.members.length}`)
    assert('one-local-member-per-side',
      membersA?.members.filter((m) => m.isLocal).length === 1 &&
      membersB?.members.filter((m) => m.isLocal).length === 1,
      `A local=${membersA?.members.filter((m) => m.isLocal).length} B local=${membersB?.members.filter((m) => m.isLocal).length}`)
    const remoteCursorA = membersA?.members.find((m) => m.name === 'browser-b')?.cursor
    assert('remote-cursor-visible-across-browsers', !!remoteCursorA,
      remoteCursorA ? JSON.stringify(remoteCursorA) : '远端光标为空')
    const nativeNames = await waitFor(() => {
      const names = []
      for (const [, st] of nativeAwareness.getStates()) {
        if (st?.user?.name) names.push(st.user.name)
      }
      return names.includes('browser-a') && names.includes('browser-b') ? names : undefined
    }, 60000, 400)
    assert('native-sees-both-browser-members', !!nativeNames,
      nativeNames ? nativeNames.join(',') : '超时')

    // ---------- 12. provider 指标 ----------
    const finalA = await A.snap()
    const finalB = await B.snap()
    assert('browser-a-applied-updates>0', finalA.metrics.appliedUpdates > 0,
      `appliedUpdates=${finalA.metrics.appliedUpdates}`)
    assert('browser-b-applied-updates>0', finalB.metrics.appliedUpdates > 0,
      `appliedUpdates=${finalB.metrics.appliedUpdates}`)
    assert('native-applied-updates>0', nativeProvider.metrics.appliedUpdates > 0,
      `appliedUpdates=${nativeProvider.metrics.appliedUpdates}`)
    assert('no-publish-errors',
      finalA.metrics.publishErrors === 0 && finalB.metrics.publishErrors === 0 &&
      nativeProvider.metrics.publishErrors === 0,
      `A=${finalA.metrics.publishErrors} B=${finalB.metrics.publishErrors} native=${nativeProvider.metrics.publishErrors}`)
    assert('no-rejected-messages',
      Object.values(finalA.metrics.rejected ?? {}).every((v) => v === 0) &&
      Object.values(finalB.metrics.rejected ?? {}).every((v) => v === 0),
      JSON.stringify({ a: finalA.metrics.rejected, b: finalB.metrics.rejected }))

    // ---------- 13. 页面无 JS 报错 ----------
    const consoleA = await chromeA.cdp.consoleTail(50)
    const consoleB = await chromeB.cdp.consoleTail(50)
    const badA = consoleA.filter((l) => l.startsWith('error:') || l.startsWith('uncaught'))
    const badB = consoleB.filter((l) => l.startsWith('error:') || l.startsWith('uncaught'))
    assert('no-page-errors', badA.length === 0 && badB.length === 0,
      [...badA, ...badB].join(' | ') || 'A/B 页面 console 均无 error')

    console.log('\n浏览器 A 最终状态：')
    console.log(JSON.stringify(finalA, null, 2))
    console.log('\n浏览器 B 最终状态：')
    console.log(JSON.stringify(finalB, null, 2))

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n多浏览器并发端到端驱动失败：', err.message ?? err)
    const consoleA = await chromeA.cdp.consoleTail(20).catch(() => [])
    const consoleB = await chromeB.cdp.consoleTail(20).catch(() => [])
    if (consoleA.length) console.error('页面 A console（尾部）：\n' + consoleA.join('\n'))
    if (consoleB.length) console.error('页面 B console（尾部）：\n' + consoleB.join('\n'))
    process.exitCode = 2
  } finally {
    await chromeA.close()
    await chromeB.close()
    try {
      await nativeProvider.stop()
    } catch { /* ignore */ }
    try {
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

const finalCode = process.exitCode ?? 0
setTimeout(() => process.exit(finalCode), 1200)
