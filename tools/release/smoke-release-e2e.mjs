/**
 * 内测包端到端 —— 用**发布产物**（release/web）跑真实协作。
 *
 * 与已有的 e2e（run-m5d-e2e 等）的区别：那些跑的是仓库里的 dist / bundle，
 * 本脚本跑的是 **npm run build:release 打出来的产物**，由
 * tools/release/serve-release.mjs 提供（只服务 release/web，不服务仓库）——
 * 也就是说，它验证的是「拿到这个 zip 的人能不能用」，而不是「开发机上能不能用」。
 *
 * 验的路径：
 *   ① 两个独立 Chrome 实例（= 两个独立浏览器）通过本地 relay 入同一个房间；
 *   ② A 写的元素 B 能看到，B 写的元素 A 能看到（CRDT 收敛）；
 *   ③ 成员列表互见（awareness）；
 *   ④ A 撤销 → B 看到元素消失（撤销广播）；
 *   ⑤ 两边页面 console 都没有报错（bundle 只有一份 yjs 的直接证据：
 *      若有两份 yjs，撤销会静默失效，④ 就会红）。
 *
 * 用法：node tools/release/smoke-release-e2e.mjs [--headed] [--timeout 180]
 * 退出码：断言全 PASS → 0；有 FAIL → 1；驱动自身失败 → 2。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome } from '../browser/chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const headless = argv.includes('--headless') || !argv.includes('--headed')
const timeoutMs = Number(argOf('--timeout', '180')) * 1000

const RELAY_TCP_PORT = Number(argOf('--relay-tcp', '9321'))
const RELAY_WS_PORT = Number(argOf('--relay-ws', '9322'))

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

/** 页面求值（自动 JSON 化）；页面返回 undefined 时原样给出 undefined */
async function jcall(cdp, expr) {
  const raw = await cdp.evaluate(`JSON.stringify(${expr})`)
  return raw === undefined ? undefined : JSON.parse(raw)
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
  const relayPeerId = relayAddrs.map((a) => a.match(/\/p2p\/([^/\s]+)/)?.[1]).find(Boolean)
  const relayWsAddr = `/ip4/127.0.0.1/tcp/${RELAY_WS_PORT}/ws/p2p/${relayPeerId}`
  console.log(`relay ws addr = ${relayWsAddr}`)

  // ---------- 2. 内测包静态服务器 ----------
  const serve = spawnLines('serve', process.execPath, ['tools/release/serve-release.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 10000)
  if (!listenLine) throw new Error('内测包服务器没起来\n' + serve.stderr())
  const httpPort = Number(new URL(listenLine.split(' ')[1]).port)
  const base = `http://127.0.0.1:${httpPort}`
  console.log(`release server = ${base}`)

  // ---------- 3. 两个 Chrome ----------
  const chromeA = await launchChrome({ url: `${base}/`, headless, timeoutMs, captureConsole: true })
  const chromeB = await launchChrome({ url: `${base}/`, headless, timeoutMs, captureConsole: true })

  try {
    const readyA = await waitFor(() => chromeA.cdp.evaluate('!!window.__WB_READY__'), 30000, 200)
    const readyB = await waitFor(() => chromeB.cdp.evaluate('!!window.__WB_READY__'), 30000, 200)
    assert('release-page-boots', !!readyA && !!readyB, `A=${readyA} B=${readyB}`)

    // ---------- 4. A 建房间 ----------
    await chromeA.cdp.evaluate(
      `document.getElementById('relay').value = ${JSON.stringify(relayWsAddr)}; true`,
    )
    await chromeA.cdp.evaluate(`document.getElementById('btnNew').click(); true`)
    const invite = await waitFor(async () => {
      const v = await chromeA.cdp.evaluate(`document.getElementById('invite').value || ''`)
      return v.includes('#k=') ? v : undefined
    }, 60000, 500)
    assert('room-created-and-invite-generated', !!invite, invite ? invite.slice(0, 96) + '…' : '超时未生成邀请链接')
    if (!invite) throw new Error('A 端没能建房，放弃后续断言')

    const roomId = await jcall(chromeA.cdp, 'window.__WB__.roomId()')
    assert('room-id-present', !!roomId, `roomId=${roomId}`)

    // ---------- 5. B 用邀请链接入房 ----------
    await chromeB.cdp.evaluate(`location.href = ${JSON.stringify(invite)}; true`)
    const bJoined = await waitFor(async () => {
      const rid = await jcall(chromeB.cdp, 'window.__WB__.roomId()').catch(() => '')
      return rid === roomId ? rid : undefined
    }, 60000, 500)
    assert('second-browser-joined-same-room', !!bJoined, `B roomId=${bJoined} (A=${roomId})`)

    // ---------- 6. A 写 → B 看得见 ----------
    const wroteA = await jcall(
      chromeA.cdp,
      `window.__WB__.addElement({ id: 'eA', type: 'rect', x: 120, y: 160, w: 200, h: 120 })`,
    )
    assert('A-add-element-accepted', wroteA === true, `ret=${wroteA}`)
    const bSawA = await waitFor(async () => {
      const ids = await jcall(chromeB.cdp, 'window.__WB__.elementIds()')
      return ids.includes('eA') ? ids : undefined
    }, 30000, 300)
    assert('B-received-A-element', !!bSawA, bSawA ? `B ids=${JSON.stringify(bSawA)}` : '超时未收到 eA')

    // ---------- 7. B 写 → A 看得见 ----------
    const wroteB = await jcall(
      chromeB.cdp,
      `window.__WB__.addElement({ id: 'eB', type: 'ellipse', x: 400, y: 260, w: 160, h: 100 })`,
    )
    assert('B-add-element-accepted', wroteB === true, `ret=${wroteB}`)
    const aSawB = await waitFor(async () => {
      const ids = await jcall(chromeA.cdp, 'window.__WB__.elementIds()')
      return ids.includes('eB') ? ids : undefined
    }, 30000, 300)
    assert('A-received-B-element', !!aSawB, aSawB ? `A ids=${JSON.stringify(aSawB)}` : '超时未收到 eB')

    // ---------- 8. 成员互见 ----------
    const membersSeen = await waitFor(async () => {
      const m = await jcall(chromeA.cdp, 'window.__WB__.members()')
      return m.length >= 2 ? m : undefined
    }, 30000, 300)
    assert('awareness-cross-visible', !!membersSeen,
      membersSeen ? membersSeen.map((m) => m.name).join(' / ') : 'A 端只看到自己')

    // ---------- 9. A 撤销 → B 看到消失 ----------
    const undone = await jcall(chromeA.cdp, 'window.__WB__.undo()')
    assert('A-undo-executed', undone === true, `ret=${undone}`)
    const bLostE = await waitFor(async () => {
      const ids = await jcall(chromeB.cdp, 'window.__WB__.elementIds()')
      return !ids.includes('eA') ? ids : undefined
    }, 30000, 300)
    assert('B-saw-A-undo', !!bLostE, bLostE ? `B ids=${JSON.stringify(bLostE)}` : '超时未见 eA 消失')

    // ---------- 10. 画布确实画了东西 ----------
    const painted = await chromeA.cdp.evaluate(`(() => {
      const c = document.getElementById('stage');
      const g = c.getContext('2d');
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let nonBg = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] !== 12 || d[i + 1] !== 15 || d[i + 2] !== 19) nonBg++;
      }
      return nonBg;
    })()`)
    assert('canvas-has-rendered-pixels', painted > 0, `非背景像素=${painted}`)

    // ---------- 11. console 无报错 ----------
    for (const [tag, ch] of [['A', chromeA], ['B', chromeB]]) {
      const tail = await ch.cdp.consoleTail(50)
      const bad = tail.filter((l) => /^(error|uncaught|unhandledrejection)/.test(l))
      assert(`page-${tag}-no-console-error`, bad.length === 0,
        bad.length ? bad.slice(0, 3).join(' | ') : `console ${tail.length} 行`)
    }

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n内测包端到端驱动失败：', err.message ?? err)
    for (const [tag, ch] of [['A', chromeA], ['B', chromeB]]) {
      const tail = await ch.cdp.consoleTail(20).catch(() => [])
      if (tail.length) console.error(`页面 ${tag} console（尾部）：\n${tail.join('\n')}`)
    }
    process.exitCode = 2
  } finally {
    await chromeA.close()
    await chromeB.close()
    relay.child.kill()
    serve.child.kill()
  }
}

await main()

const finalCode = process.exitCode ?? 0
setTimeout(() => process.exit(finalCode), 1200)
