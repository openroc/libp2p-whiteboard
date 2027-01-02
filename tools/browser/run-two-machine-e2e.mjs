/**
 * 跨机（双机）验收脚本：真 Chrome × 两台机器，跑同一房间的跨机一致性断言。
 *
 * ## 它固化的是什么
 *
 * docs/DEVELOPMENT.md:344 记着的那条「**跨机验收脚本未固化**」：
 * v2.10 那轮双机联调（本机 + mac13，两台真浏览器、只经一台 relay 的
 * `/p2p-circuit` 中继、源码零改动、A 侧 13/13 与 B 侧 13/13 全绿）
 * 用的是仓库根的临时 `.tmp-*.mjs`，用完即删 —— 口径没法复跑。
 * 本脚本把那次验收固化成仓库里的可复跑脚本。
 *
 * ## 两侧分别怎么连上
 *
 * - **本机侧**：脚本自己起静态服务器（tools/browser/serve.mjs，--port 0 随机端口）
 *   与一个独立无头 Chrome（tools/browser/chrome-cdp.mjs 的 launchChrome），
 *   打开「本机端 URL + 房间链接的 fragment」。
 * - **对端侧**：**不**由本脚本启动 —— 对端是另一台机器上的另一个浏览器，
 *   脚本通过外部传入的 **CDP 端点**（`--peer-cdp`）接进去。
 *   那台机器上开 Chrome 时带 `--remote-debugging-port=9222`，
 *   远端用 `curl http://127.0.0.1:9222/json/list` 看 target；
 *   本机通过 SSH 端口转发等手段把那个端口映射过来，再把地址交给本脚本。
 *   ⚠️ 脚本里**不写死**任何主机名 / IP / 端口 / 房间号。
 *
 * ## 参数
 *
 *   --room <url>        房间邀请链接（含 fragment，**必填**）。
 *                       形如 http://<某台机器>/wb/<roomId>#k=<key>&r=<relay>&p=<peer>
 *   --local-url <base>  本机端 URL（应用站点根）。不给则脚本自起 serve.mjs。
 *   --peer-cdp <url>    对端 CDP 端点，如 http://127.0.0.1:9222（**必填**）。
 *   --peer-url <base>   对端站点根（拼对端房间 URL 用）；默认沿用 --room 的 origin。
 *   --peer-room <url>   直接指定对端要打开的完整 URL（优先于 --peer-url）。
 *   --peer-target <s>   在对端的 page target 里挑 URL 含该子串的那个（默认 '/wb/'）。
 *   --timeout <sec>     全流程超时（默认 180）。
 *   --settle-timeout <sec>  等两端「坐稳」（互相看见 + 顶栏非离线）的窗口（默认 90）。
 *   --propagate-timeout <sec>  元素跨机可见的等待窗口（默认 30）。
 *   --only <a,b,c>      只跑指定断言项（默认全跑）。
 *   --headless / --headed  与既有脚本一致：默认无头。
 *   --dry-run           只校验参数并打印执行计划，不启动任何东西。
 *
 * ## 断言清单（阈值见各自注释）
 *
 *   local-ready            本机页面已入房（有 __WB__ / roomId / provider）
 *   peer-ready             对端页面已入房
 *   room-id-match          两端 roomId 相同（同一把房间密钥派生）
 *   members-mutual         两端成员数都 ≥2，且**互相看得见对方的名字**
 *   net-state-online       两端 netState() 都不是「离线」
 *   element-count-equal    两端 liveElementCount() 相等（跨机写入之后）
 *   element-local-to-peer  本机写入的元素，在窗口内对端可见
 *   element-peer-to-local  对端写入的元素，在窗口内本机可见
 *   no-console-errors      本机页面 console 无 error / uncaught
 *
 * ## 退出码
 *
 *   0 = 全部选中的断言 PASS
 *   1 = 有断言 FAIL（会打印**两端各自**的诊断信息）
 *   2 = 驱动失败（参数缺失 / 对端 CDP 连不上 / Chrome 起不来）
 *
 * ⚠️ **缺参数不假装通过**：没有 `--room` 或 `--peer-cdp` 时直接报错退出 2，
 *    绝不走「没对端就当通过」的路径。
 *
 * 用法示例：
 *
 *   node tools/browser/run-two-machine-e2e.mjs \
 *     --room "http://192.168.3.52:8080/wb/room01#k=...&r=/ip4/.../p2p/..." \
 *     --local-url http://127.0.0.1:8080 \
 *     --peer-cdp http://127.0.0.1:9222 \
 *     --peer-url http://192.168.3.9:8080 \
 *     --headless
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome, Cdp } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(name)

const headless = has('--headless') || !has('--headed')
const timeoutMs = Number(argOf('--timeout', '180')) * 1000
const propagateTimeoutMs = Number(argOf('--propagate-timeout', '30')) * 1000
const dryRun = has('--dry-run')
const only = (argOf('--only', '') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeout, intervalMs = 250) {
  const deadline = Date.now() + timeout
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

/** 起一个子进程并按行收 stdout（与既有脚本同款写法） */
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
    for (const line of parts) lines.push(line)
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
  })
  return { child, lines, stderr: () => errBuf }
}

// =====================================================================
// 参数校验
// =====================================================================
function parseRoom(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`--room 不是合法 URL：${raw}`)
  }
  const roomId = url.pathname.split('/').filter(Boolean).pop() ?? ''
  const fragment = url.hash.replace(/^#/, '')
  if (!fragment.includes('k=')) {
    throw new Error('--room 里没有房间密钥（fragment 缺 k= 参数）：' + raw)
  }
  return { origin: url.origin, roomId, fragment }
}

function validate() {
  const missing = []
  const room = argOf('--room', '')
  const peerCdp = argOf('--peer-cdp', '')
  if (!room) missing.push('--room <房间邀请链接>')
  if (!peerCdp) missing.push('--peer-cdp <对端 CDP 端点，如 http://127.0.0.1:9222>')
  if (missing.length > 0) {
    console.error('缺少必要参数：')
    for (const m of missing) console.error('  - ' + m)
    console.error('')
    console.error('用法：node tools/browser/run-two-machine-e2e.mjs --room <url> --peer-cdp <url> [其余可选]')
    console.error('（没有对端 CDP 时脚本**不会**假装通过 —— 直接退出 2）')
    process.exit(2)
  }
  return { room: parseRoom(room), peerCdp }
}

const { room: roomInfo, peerCdp: peerCdpBase } = validate()

// 本机端 URL：给了就用（真实部署形态，/wb/<roomId> 会回落到应用页）；
// 没给就自起 serve.mjs —— 注意 serve.mjs 把 /wb/* 映射到 M4 测试页，
// 不是应用本体，所以自起服务时用 /app + 同一段 fragment（房间 id 由密钥派生，
// 与路径无关）。
const localUrlArg = argOf('--local-url', '')
const peerUrlArg = argOf('--peer-url', '')
const peerRoomArg = argOf('--peer-room', '')

function localRoomPath() {
  return localUrlArg ? `/wb/${roomInfo.roomId}` : '/app'
}
function peerRoomUrl() {
  if (peerRoomArg) return peerRoomArg
  const base = (peerUrlArg || roomInfo.origin).replace(/\/$/, '')
  return `${base}/wb/${roomInfo.roomId}#${roomInfo.fragment}`
}

// =====================================================================
// 断言
// =====================================================================
const results = []
function check(name, ok, detail) {
  const enabled = only.length === 0 || only.includes(name)
  if (!enabled) return
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

/** 取一侧的完整状态（诊断与断言共用） */
async function sideState(cdp) {
  const raw = await cdp.evaluate(`(() => {
    try {
      const WB = window.__WB__
      if (!WB) return { ready: false }
      const members = (WB.members ? WB.members() : []).map((m) => ({ name: m.name, isLocal: !!m.isLocal }))
      let topology = null
      try {
        const h = WB.provider && WB.provider.health ? WB.provider.health() : null
        topology = h ? h.topology : null
      } catch (e) { topology = { error: String(e && e.message ? e.message : e) } }
      return {
        ready: true,
        roomId: WB.roomId ? WB.roomId() : null,
        live: WB.liveElementCount ? WB.liveElementCount() : -1,
        ids: WB.elementIds ? WB.elementIds() : [],
        members,
        netState: WB.netState ? WB.netState() : '',
        topology,
        selfAddrs: WB.selfPeerAddrs ? WB.selfPeerAddrs() : [],
      }
    } catch (e) {
      return { ready: false, error: String(e && e.message ? e.message : e) }
    }
  })()`)
  return raw
}

async function consoleTail(cdp, limit = 20) {
  try {
    return (await cdp.consoleTail(limit)) ?? []
  } catch {
    return []
  }
}

/** 打印一侧的诊断信息 */
async function dumpSide(label, cdp, state) {
  console.log(`\n──── ${label} 诊断 ────`)
  if (!state || !state.ready) {
    console.log(`  页面未就绪（__WB__ 还没挂上）：${state?.error ?? '未知'}`)
  }
  console.log(
    `  元素数=${state.live}  成员=${JSON.stringify((state.members || []).map((m) => m.name))}  ` +
      `netState=${JSON.stringify(state.netState)}`,
  )
  console.log(
    `  roomId=${state.roomId}  拓扑=${JSON.stringify(state.topology)}  ` +
      `自身中转地址=${JSON.stringify(state.selfAddrs || [])}`,
  )
  if (state.ids && state.ids.length) {
    console.log(`  元素 id=${JSON.stringify(state.ids.slice(0, 20))}`)
  }
  const tail = await consoleTail(cdp, 20)
  console.log(`  console 尾部（${tail.length} 条）：`)
  for (const line of tail) console.log('    ' + line)
}

async function main() {
  // ---------- 计划 ----------
  console.log('跨机验收计划：')
  console.log(`  房间 id=${roomInfo.roomId}`)
  console.log(`  本机端=${localUrlArg || '(自起 tools/browser/serve.mjs)'} → ${localRoomPath()}`)
  console.log(`  对端 CDP=${peerCdpBase}`)
  console.log(`  对端页面=${peerRoomArg || peerRoomUrl()}`)
  console.log(`  断言项=${only.length ? only.join(',') : '全部'}`)
  console.log(`  超时=${timeoutMs / 1000}s 元素传播窗口=${propagateTimeoutMs / 1000}s 浏览器=${headless ? 'headless' : 'headed'}`)

  if (dryRun) {
    console.log('')
    console.log('dry-run：参数校验通过，未启动任何服务 / 浏览器（不算通过，只是没跑）。')
    process.exit(0)
  }

  // ---------- 本机静态服务器 ----------
  let serve = null
  let localBase = localUrlArg.replace(/\/$/, '')
  if (!localUrlArg) {
    serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
    const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 15000)
    if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
    localBase = new URL(listenLine.split(' ')[1]).origin
    console.log(`静态服务器 ${localBase}`)
  }
  const localRoomUrl = `${localBase}${localRoomPath()}#${roomInfo.fragment}`

  // ---------- 本机浏览器 ----------
  const chrome = await launchChrome({
    url: localRoomUrl,
    headless,
    timeoutMs,
    captureConsole: true,
  })
  const { cdp: localCdp, close: closeLocal } = chrome

  // ---------- 对端 CDP ----------
  let peerCdp = null
  let closePeer = null
  try {
    const base = peerCdpBase.replace(/\/$/, '')
    let list
    try {
      list = await fetch(`${base}/json/list`).then((r) => r.json())
    } catch (err) {
      throw new Error(
        `连不上对端 CDP（${base}/json/list）：${err?.message ?? err}。` +
          `请确认对端浏览器带 --remote-debugging-port 启动，且该端口对本机可达` +
          `（跨机通常用 SSH 端口转发把它映射到本机）。`,
      )
    }
    const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (pages.length === 0) {
      throw new Error(
        `对端 CDP 没有可用的 page target（${base}/json/list 返回 ${list.length} 个 target）。` +
          `请确认对端浏览器带 --remote-debugging-port 启动，且该端口对本机可达。`,
      )
    }
    const match = argOf('--peer-target', '/wb/')
    const target = pages.find((t) => String(t.url ?? '').includes(match)) ?? pages[0]
    console.log(`对端 target=${target.url}`)

    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('对端 CDP WebSocket 连接失败')), { once: true })
    })
    peerCdp = new Cdp(ws)
    await peerCdp.send('Runtime.enable')
    closePeer = () => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }

    // 对端页面还没在房间里 → 由本脚本导航过去
    const wantUrl = peerRoomUrl()
    if (String(target.url ?? '') !== wantUrl) {
      console.log(`对端页面导航到 ${wantUrl}`)
      await peerCdp.send('Page.navigate', { url: wantUrl })
    }

    // ---------- 等两端就绪 ----------
    const localReady = await waitFor(
      () => localCdp.evaluate('!!(window.__WB__ && window.__WB__.roomId && window.__WB__.roomId())'),
      Math.min(timeoutMs, 60000),
    )
    check('local-ready', !!localReady, localReady ? '本机页面已入房' : '本机页面未就绪')
    const peerReady = await waitFor(
      () => peerCdp.evaluate('!!(window.__WB__ && window.__WB__.roomId && window.__WB__.roomId())'),
      Math.min(timeoutMs, 60000),
    )
    check('peer-ready', !!peerReady, peerReady ? '对端页面已入房' : '对端页面未就绪')

    let local = await sideState(localCdp)
    let peer = await sideState(peerCdp)

    // ---------- 等房间「坐稳」 ----------
    //
    // ⚠️ 两端刚入房时还没互相看见对方（成员数 = 1、顶栏还是「未连接」）。
    //    跨机场景下这一步要经过 relay 拨号 + GossipSub mesh 成形，
    //    常常要十几秒 —— 断言必须等它坐稳，否则测的是「还没连上」，
    //    不是「连上之后对不对」。
    const settleTimeoutMs = Math.min(Number(argOf('--settle-timeout', '90')) * 1000, timeoutMs)
    const settleStart = Date.now()
    let settled = false
    while (Date.now() - settleStart < settleTimeoutMs) {
      const l = await sideState(localCdp)
      const p = await sideState(peerCdp)
      const online = (s) => s.netState && !String(s.netState).includes('离线') && !String(s.netState).includes('未连接')
      if ((l.members ?? []).length >= 2 && (p.members ?? []).length >= 2 && online(l) && online(p)) {
        settled = true
        break
      }
      await sleep(500)
    }
    console.log(
      `等待两端坐稳：${settled ? '已坐稳' : '超时未坐稳'}（用时 ${((Date.now() - settleStart) / 1000).toFixed(1)}s / 窗口 ${settleTimeoutMs / 1000}s）`,
    )
    // 断言要用**坐稳之后**的状态
    local = await sideState(localCdp)
    peer = await sideState(peerCdp)

    console.log(`本机：${JSON.stringify({ roomId: local.roomId, live: local.live, members: local.members?.length, netState: local.netState })}`)
    console.log(`对端：${JSON.stringify({ roomId: peer.roomId, live: peer.live, members: peer.members?.length, netState: peer.netState })}`)

    check(
      'room-id-match',
      Boolean(local.roomId) && local.roomId === peer.roomId,
      `本机=${local.roomId} 对端=${peer.roomId}`,
    )

    // 成员互见：各自都要看得见对方的「本地成员名」
    const localNames = (local.members ?? []).map((m) => m.name)
    const peerNames = (peer.members ?? []).map((m) => m.name)
    const localSelf = (local.members ?? []).find((m) => m.isLocal)?.name
    const peerSelf = (peer.members ?? []).find((m) => m.isLocal)?.name
    check(
      'members-mutual',
      localNames.length >= 2 &&
        peerNames.length >= 2 &&
        Boolean(peerSelf) &&
        Boolean(localSelf) &&
        localNames.includes(peerSelf) &&
        peerNames.includes(localSelf),
      `本机成员=${JSON.stringify(localNames)} 对端成员=${JSON.stringify(peerNames)}`,
    )

    // 网络状态：顶栏文本里出现「离线」即视为离线
    const offline = (s) => !s || String(s).includes('离线') || String(s).includes('未连接')
    check(
      'net-state-online',
      !offline(local.netState) && !offline(peer.netState),
      `本机=${JSON.stringify(local.netState)} 对端=${JSON.stringify(peer.netState)}`,
    )

    // ---------- 元素跨机可见 ----------
    const writeOn = async (cdp, tag) => {
      const id = `x2m-${tag}-${Date.now()}`
      const ok = await cdp.evaluate(`(() => {
        try {
          window.__WB__.addElement({ id: ${JSON.stringify(id)}, type: 'rect', x: 20, y: 20, w: 60, h: 40 })
          return true
        } catch (e) { return String(e && e.message ? e.message : e) }
      })()`)
      return { id, ok }
    }
    const sees = async (cdp, id) =>
      cdp.evaluate(`!!(window.__WB__ && window.__WB__.elementIds().includes(${JSON.stringify(id)}))`)

    const wrote = await writeOn(localCdp, 'local')
    const seenByPeer = await waitFor(() => sees(peerCdp, wrote.id), propagateTimeoutMs, 200)
    check(
      'element-local-to-peer',
      !!seenByPeer,
      `id=${wrote.id} 对端${seenByPeer ? '已看到' : `窗口 ${propagateTimeoutMs / 1000}s 内没看到`}`,
    )

    const wrote2 = await writeOn(peerCdp, 'peer')
    const seenByLocal = await waitFor(() => sees(localCdp, wrote2.id), propagateTimeoutMs, 200)
    check(
      'element-peer-to-local',
      !!seenByLocal,
      `id=${wrote2.id} 本机${seenByLocal ? '已看到' : `窗口 ${propagateTimeoutMs / 1000}s 内没看到`}`,
    )

    // 跨机写入之后，两端元素数应当相等
    const local2 = await sideState(localCdp)
    const peer2 = await sideState(peerCdp)
    check(
      'element-count-equal',
      local2.live === peer2.live && local2.live >= 2,
      `本机=${local2.live} 对端=${peer2.live}`,
    )

    // console 报错检查（本机页面由本脚本起，钩子一定在；对端页面若由人工打开则通常没有钩子）
    const localTail = await consoleTail(localCdp, 50)
    const localErrs = localTail.filter((c) => String(c).startsWith('error') || String(c).startsWith('uncaught'))
    const peerTail = await consoleTail(peerCdp, 50)
    const peerErrs = peerTail.filter((c) => String(c).startsWith('error') || String(c).startsWith('uncaught'))
    check(
      'no-console-errors',
      localErrs.length === 0 && peerErrs.length === 0,
      `本机报错 ${localErrs.length} 条 / 对端报错 ${peerErrs.length} 条` +
        (localErrs.length ? `：${localErrs.join(' | ')}` : '') +
        (peerErrs.length ? `：${peerErrs.join(' | ')}` : ''),
    )

    // ---------- 失败诊断 ----------
    const failed = results.filter((r) => !r.ok).length
    if (failed > 0) {
      console.log('')
      console.log(`有 ${failed} 条断言 FAIL —— 打印两端诊断：`)
      await dumpSide('本机', localCdp, local2)
      await dumpSide('对端', peerCdp, peer2)
    }

    console.log('')
    console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('')
    console.error('驱动失败：', err && err.stack ? err.stack : err)
    try {
      // 给本机页面一点时间把 __WB__ 挂上，诊断信息才有内容
      await waitFor(() => localCdp.evaluate('!!window.__WB__'), 5000, 200)
      await dumpSide('本机', localCdp, await sideState(localCdp))
    } catch {
      /* ignore */
    }
    process.exitCode = 2
  } finally {
    try {
      await closeLocal()
    } catch {
      /* ignore */
    }
    if (closePeer) {
      try {
        closePeer()
      } catch {
        /* ignore */
      }
    }
    if (serve) serve.child.kill()
  }
}

await main()

// 确定性退出：Chrome / libp2p 可能留有存活句柄。留 1.2s 让 stdout 冲刷，再退出。
const finalCode = process.exitCode ?? 0
setTimeout(() => process.exit(finalCode), 1200)
