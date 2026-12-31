/**
 * M5 第三轮端到端：真 Chrome 里的**浏览器节点** ↔ **原生节点**多节点联调。
 *
 * 验的是两条 crux（都是 M5 第二轮只在单节点里验过、这轮必须跨节点验）：
 *   ① **origin 隔离**：远端节点的写入不进本地撤销栈；
 *      本地编辑进栈，且撤销/重做的结果能广播给对端。
 *   ② **awareness 互见**：两端互相看到对方的成员（名字/光标/颜色）。
 *
 * 与 Node 侧烟测（tools/smoke/m5d-multinode-smoke.mjs）的区别：
 *   烟测是「两个 Node 进程」，验证的是协议层；
 *   本脚本是「真 Chrome 里的浏览器节点」，额外验证
 *     - 浏览器 bundle 只有**一份 yjs**（否则撤销静默失效）；
 *     - 浏览器 gater/传输限制下仍能与原生节点互通。
 *
 * 编排方式：页面（tools/browser/m5d-multinode.html）只负责「连上 + 提供
 * window.__WBAPI__」，动作由本驱动严格交错下发 —— 因为要验的是
 * 「谁先写、谁后撤销」这种**时序**，两侧各跑各的流程对不上账。
 *
 * 用法：node tools/browser/run-m5d-e2e.mjs [--headless] [--timeout 180]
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

const RELAY_TCP_PORT = Number(argOf('--relay-tcp', '9311'))
const RELAY_WS_PORT = Number(argOf('--relay-ws', '9312'))
const NATIVE_TCP_PORT = Number(argOf('--native-tcp', '9313'))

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

  // ---------- 4. 真 Chrome ----------
  const fragment = [
    `k=${core.base64UrlEncode(roomKey)}`,
    `relay=${encodeURIComponent(relayWsAddr)}`,
    `peer=${nativePeerId}`,
  ].join('&')
  const { cdp, close, stderr } = await launchChrome({
    url: `${pageUrl}#${fragment}`,
    headless,
    timeoutMs,
    captureConsole: true,
  })

  const snap = async () => JSON.parse(await cdp.evaluate('JSON.stringify(window.__WBAPI__.snapshot())'))
  const call = async (expr) => JSON.parse(await cdp.evaluate(`JSON.stringify(${expr})`))

  try {
    // ---------- 5. 等浏览器节点就绪 ----------
    const ready = await waitFor(async () => {
      const s = await snap()
      return s.phase === 'ready' ? s : undefined
    }, 60000, 500)
    if (!ready) {
      const tail = await cdp.consoleTail(30)
      const s = await snap().catch(() => null)
      throw new Error(
        `浏览器节点没就绪\nphase=${s?.phase} error=${s?.error}\n页面 console：\n${tail.join('\n')}`,
      )
    }
    assert('browser-node-ready', true, `peerId=${ready.peerId} topic=${ready.topic}`)
    assert('browser-provider-applied-updates', ready.metrics?.appliedUpdates >= 0,
      `appliedUpdates=${ready.metrics?.appliedUpdates}`)

    // ---------- 6. crux ①：远端写入不进本地撤销栈 ----------
    // 先清空浏览器的撤销栈，把「远端写入进不进栈」与本地历史隔离开
    await call('window.__WBAPI__.clearUndo()')
    // 原生节点写一个元素（带 LOCAL_ORIGIN）→ 浏览器应收到，但撤销栈保持空
    core.writeElement(nativeDoc, {
      id: 'n1', type: 'rect', x: 100, y: 150, w: 120, h: 80,
      rotation: 0, z: 1, styleId: 's1', version: 1,
      createdAt: Date.now(), updatedAt: Date.now(),
    }, core.LOCAL_ORIGIN)
    assert('native-local-write-tracked-natively', nativeUndo.undoDepth() === 1,
      `native undoDepth=${nativeUndo.undoDepth()}`)

    const browserSawN1 = await waitFor(async () => {
      const s = await snap()
      return s.elements?.n1 ? s : undefined
    }, 30000, 300)
    assert('browser-received-native-element', !!browserSawN1,
      browserSawN1 ? `n1=(${browserSawN1.elements.n1.x},${browserSawN1.elements.n1.y})` : '超时未收到')
    const afterRemote = await snap()
    assert('browser-undo-stack-empty-after-remote-write', afterRemote.undoDepth === 0,
      `browser undoDepth=${afterRemote.undoDepth}（远端写入不应进本地栈）`)
    assert('browser-canUndo-false-after-remote-write', afterRemote.canUndo === false,
      `canUndo=${afterRemote.canUndo}`)

    // ---------- 7. 本地编辑进栈，且不影响对端 ----------
    const afterBrowserWrite = await call(`window.__WBAPI__.writeLocal('b1', 40, 60)`)
    assert('browser-local-write-tracked-locally', afterBrowserWrite.undoDepth === 1,
      `browser undoDepth=${afterBrowserWrite.undoDepth}`)
    const nativeSawB1 = await waitFor(() => core.elementsMap(nativeDoc).has('b1'), 30000, 300)
    assert('native-received-browser-element', !!nativeSawB1, 'id=b1')
    assert('native-undo-stack-untouched-by-browser-write', nativeUndo.undoDepth() === 1,
      `native undoDepth=${nativeUndo.undoDepth()}（远端写入不应进本地栈）`)

    // ---------- 8. 浏览器撤销 → 对端应看到元素消失 ----------
    const afterUndo = await call('window.__WBAPI__.undo()')
    assert('browser-undo-did-something', afterUndo.ok === true, `ok=${afterUndo.ok}`)
    assert('browser-undo-stack-empty-after-undo', afterUndo.snapshot.undoDepth === 0,
      `undoDepth=${afterUndo.snapshot.undoDepth} redoDepth=${afterUndo.snapshot.redoDepth}`)
    const nativeLostB1 = await waitFor(() => !core.elementsMap(nativeDoc).has('b1'), 30000, 300)
    assert('native-saw-browser-undo', !!nativeLostB1, 'b1 在对端已被撤销掉')
    assert('native-undo-stack-still-untouched', nativeUndo.undoDepth() === 1,
      `native undoDepth=${nativeUndo.undoDepth()}（对端撤销不是本地编辑）`)

    // ---------- 9. 浏览器重做 → 对端应看到元素回来 ----------
    const afterRedo = await call('window.__WBAPI__.redo()')
    assert('browser-redo-did-something', afterRedo.ok === true, `ok=${afterRedo.ok}`)
    const nativeGotB1Back = await waitFor(() => core.elementsMap(nativeDoc).has('b1'), 30000, 300)
    assert('native-saw-browser-redo', !!nativeGotB1Back, 'b1 在对端被重做回来')

    // ---------- 10. 原生端撤销 → 浏览器应看到几何复原 ----------
    await call('window.__WBAPI__.clearUndo()')
    nativeUndo.stopCapturing()
    const n1 = core.readElement(core.elementsMap(nativeDoc).get('n1'))
    core.writeElement(nativeDoc, { ...n1, x: 500, y: 520, version: n1.version + 1 }, core.LOCAL_ORIGIN)
    assert('native-second-edit-tracked', nativeUndo.undoDepth() === 2,
      `native undoDepth=${nativeUndo.undoDepth()}`)
    const browserSawMove = await waitFor(async () => {
      const s = await snap()
      return s.elements?.n1?.x === 500 ? s : undefined
    }, 30000, 300)
    assert('browser-saw-native-edit', !!browserSawMove,
      browserSawMove ? `n1.x=${browserSawMove.elements.n1.x}` : '超时未收到移动')
    const sAfterNativeEdit = await snap()
    assert('browser-undo-stack-still-empty', sAfterNativeEdit.undoDepth === 0,
      `browser undoDepth=${sAfterNativeEdit.undoDepth}（远端编辑不应进本地栈）`)

    const nativeUndone = nativeUndo.undo()
    assert('native-undo-did-something', nativeUndone === true, `ok=${nativeUndone}`)
    const browserSawRevert = await waitFor(async () => {
      const s = await snap()
      return s.elements?.n1?.x === 100 ? s : undefined
    }, 30000, 300)
    assert('browser-saw-native-undo', !!browserSawRevert,
      browserSawRevert ? `n1.x=${browserSawRevert.elements.n1.x}` : '超时未见复原')

    // ---------- 11. app/editor.ts 补丁通道（顺带验证 bundle 只有一份 yjs） ----------
    await call('window.__WBAPI__.clearUndo()')
    const moved = await call(`window.__WBAPI__.moveLocal('n1', 700, 800)`)
    assert('browser-patch-applied', moved.applied === 1, `applied=${moved.applied}`)
    assert('browser-patch-tracked', moved.snapshot.undoDepth === 1,
      `undoDepth=${moved.snapshot.undoDepth}`)
    const nativeSawMove2 = await waitFor(() => {
      const el = core.readElement(core.elementsMap(nativeDoc).get('n1'))
      return el && el.x === 700
    }, 30000, 300)
    assert('native-saw-browser-patch', !!nativeSawMove2, 'n1.x=700（补丁经 provider 广播到对端）')

    const undonePatch = await call('window.__WBAPI__.undo()')
    const nativeSawPatchRevert = await waitFor(() => {
      const el = core.readElement(core.elementsMap(nativeDoc).get('n1'))
      return el && el.x === 100
    }, 30000, 300)
    assert('native-saw-browser-patch-undo', !!nativeSawPatchRevert,
      `browser undo ok=${undonePatch.ok} → 对端 n1.x 复原`)

    // ---------- 12. crux ②：awareness 互见 ----------
    const awarenessSeen = await waitFor(async () => {
      const s = await snap()
      const names = s.members.map((m) => m.name)
      return names.includes('native-side') ? s : undefined
    }, 30000, 300)
    assert('browser-sees-native-member', !!awarenessSeen,
      awarenessSeen ? awarenessSeen.members.map((m) => `${m.name}(${m.color})`).join(' ') : '超时未见 native-side')
    if (awarenessSeen) {
      const local = awarenessSeen.members.find((m) => m.isLocal)
      const remote = awarenessSeen.members.find((m) => m.name === 'native-side')
      assert('browser-local-member-flagged', !!local,
        local ? `local=${local.name} clientId=${local.clientId}` : '没有 isLocal 成员')
      assert('browser-remote-member-not-local', !!remote && remote.isLocal === false,
        remote ? `remote=${remote.name} isLocal=${remote.isLocal}` : '没找到远端成员')
      assert('browser-remote-cursor-visible', !!remote && !!remote.cursor,
        remote ? JSON.stringify(remote.cursor) : '远端光标为空')
      assert('member-color-stable-from-clientid',
        remote ? remote.color === `hsl(${Math.round((Math.abs(remote.clientId) * 137.508) % 360)}, 68%, 45%)` : false,
        remote ? `${remote.clientId} → ${remote.color}` : '')
    }
    const nativeSawBrowser = await waitFor(() => {
      for (const [, st] of nativeAwareness.getStates()) {
        if (st?.user?.name === 'browser-side') return true
      }
      return false
    }, 30000, 300)
    assert('native-sees-browser-member', !!nativeSawBrowser, 'awareness 里看到 browser-side')

    // ---------- 13. provider 指标 ----------
    const final = await snap()
    assert('browser-provider-applied-updates>0', final.metrics.appliedUpdates > 0,
      `appliedUpdates=${final.metrics.appliedUpdates}`)
    assert('browser-provider-no-publish-errors', final.metrics.publishErrors === 0,
      `publishErrors=${final.metrics.publishErrors}`)
    assert('native-provider-applied-updates>0', nativeProvider.metrics.appliedUpdates > 0,
      `appliedUpdates=${nativeProvider.metrics.appliedUpdates}`)
    assert('native-provider-no-publish-errors', nativeProvider.metrics.publishErrors === 0,
      `publishErrors=${nativeProvider.metrics.publishErrors}`)
    const nativePeers = nativeNode.getPeers().map((p) => String(p))
    assert('native-sees-browser-peer', nativePeers.some((id) => id !== relayPeerId),
      JSON.stringify(nativePeers))

    console.log('\n浏览器最终状态：')
    console.log(JSON.stringify(final, null, 2))

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n多节点端到端驱动失败：', err.message ?? err)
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
