/**
 * M5 第二轮端到端：真 Chrome + 真鼠标事件驱动编辑交互。
 *
 * 测的是**真实输入路径**，不是页面里自说自话的假数据：
 *   - 用 CDP `Input.dispatchMouseEvent` 派发 mousePressed / mouseMoved / mouseReleased，
 *     由 Chrome 自己派生出 pointerdown / pointermove / pointerup，
 *     页面里的 pointer 监听器走的是和用户手指完全一样的代码路径；
 *   - 每一步都读页面暴露的 `window.__WB__` 状态（几何、选区、模式、撤销栈、成员栏）。
 *
 * 覆盖：
 *   1. 真拖拽 → 元素几何变化
 *   2. 点「撤销」→ 几何恢复
 *   3. 点「重做」→ 几何恢复
 *   4. 选中元素后拖 'se' 手柄改尺寸 → 对面角（nw）世界坐标不动
 *   5. 空白处框选 → 选区包含目标元素
 *   6. 成员栏：2 人、颜色互异、本人标记
 *
 * 退出码：断言全 PASS 为 0，有 FAIL 为 1，驱动本身出错为 2。
 *
 * 用法：node tools/browser/run-m5c-e2e.mjs [--url http://127.0.0.1:8787/m5cedit]
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const hasFlag = (name) => argv.includes(name)

const url = argOf('--url', 'http://127.0.0.1:8787/m5cedit')
const headless = !hasFlag('--headed')
const timeoutMs = Number(argOf('--timeout', '120')) * 1000

// ── 断言 ─────────────────────────────────────────────────────────────
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}
const near = (a, b, eps = 0.001) => Math.abs(a - b) <= eps

// ── 静态服务器（连不上就自己拉起 serve.mjs）────────────────────────
async function ensureStaticServer() {
  const reachable = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
      return res.status < 500
    } catch {
      return false
    }
  }
  if (await reachable()) {
    console.log('server = 已在运行（复用外部静态服务器）')
    return null
  }
  const port = new URL(url).port || '80'
  console.log(`server = 自启静态服务器（serve.mjs --port ${port}）`)
  const serve = spawn(process.execPath, [path.join(here, 'serve.mjs'), '--port', port], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serve.stdout.setEncoding('utf8')
  serve.stderr.setEncoding('utf8')
  let serveErr = ''
  serve.stderr.on('data', (d) => {
    serveErr += d
  })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200))
    if (await reachable()) return serve
    if (serve.exitCode !== null) {
      throw new Error(`静态服务器启动失败（exit=${serve.exitCode}）：${serveErr.slice(-500)}`)
    }
  }
  serve.kill()
  throw new Error('静态服务器启动超时')
}

// ── 页面交互原语 ────────────────────────────────────────────────────
async function main() {
  let serve = null
  let chrome = null
  try {
    serve = await ensureStaticServer()
  } catch (err) {
    console.error('\n驱动失败：', err.message ?? err)
    process.exitCode = 2
    return
  }

  console.log(`url     = ${url}`)
  console.log(`mode    = ${headless ? 'headless=new' : 'headed(可见窗口)'}`)

  try {
    chrome = await launchChrome({ url, headless, timeoutMs, captureConsole: true })
  } catch (err) {
    console.error('\n驱动失败（Chrome 启动）：', err.message ?? err)
    serve?.kill()
    process.exitCode = 2
    return
  }

  const { cdp, close, stderr } = chrome
  const deadline = Date.now() + timeoutMs

  /** 派发一个鼠标事件 */
  async function mouse(type, x, y, extra = {}) {
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      ...extra,
    })
  }

  /** 世界坐标 → 页面坐标（相机 scale=1、origin=0 → 画布像素即世界坐标） */
  let origin = { x: 0, y: 0 }
  const toPage = (world) => ({ x: origin.x + world.x, y: origin.y + world.y })

  try {
    // 等待页面 ready
    let ready = false
    while (Date.now() < deadline) {
      try {
        ready = await cdp.evaluate('Boolean(window.__WB__ && window.__WB__.ready)')
      } catch {
        ready = false
      }
      if (ready) break
      await new Promise((r) => setTimeout(r, 200))
    }
    if (!ready) throw new Error('等待页面 ready 超时')

    // 画布在页面里的偏移（含边框）
    const off = await cdp.evaluate(`(() => {
      const c = document.getElementById('stage');
      const r = c.getBoundingClientRect();
      return { x: r.left + c.clientLeft, y: r.top + c.clientTop };
    })()`)
    origin = { x: off.x, y: off.y }

    const geom = (id) => cdp.evaluate(`JSON.stringify(window.__WB__.geometry(${JSON.stringify(id)}))`).then(JSON.parse)
    const sel = () => cdp.evaluate('JSON.stringify(window.__WB__.selection())').then(JSON.parse)
    const mode = () => cdp.evaluate('window.__WB__.mode()')
    const undoDepth = () => cdp.evaluate('window.__WB__.undoDepth()')
    const redoDepth = () => cdp.evaluate('window.__WB__.redoDepth()')
    const members = () => cdp.evaluate('JSON.stringify(window.__WB__.members())').then(JSON.parse)
    const memberLines = () => cdp.evaluate('JSON.stringify(window.__WB__.memberLines())').then(JSON.parse)

    /** 点一个页面元素（按钮等） */
    async function clickSelector(selector) {
      const r = await cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      })()`)
      if (!r) throw new Error(`找不到元素 ${selector}`)
      await mouse('mousePressed', r.x, r.y)
      await mouse('mouseReleased', r.x, r.y)
      await new Promise((res) => setTimeout(res, 120))
    }

    // ── 1. 真拖拽 e1 ─────────────────────────────────────────────
    const before = await geom('e1')
    check('e1 初始几何正确', before && before.x === 120 && before.y === 120 && before.w === 200 && before.h === 120,
      JSON.stringify(before))

    const from = toPage({ x: before.x + before.w / 2, y: before.y + before.h / 2 })
    const to = toPage({ x: before.x + before.w / 2 + 100, y: before.y + before.h / 2 + 50 })
    await mouse('mousePressed', from.x, from.y)
    // 分几步移动，模拟真实拖拽轨迹
    for (let i = 1; i <= 5; i++) {
      await mouse('mouseMoved', from.x + ((to.x - from.x) * i) / 5, from.y + ((to.y - from.y) * i) / 5)
      await new Promise((r) => setTimeout(r, 16))
    }
    await mouse('mouseReleased', to.x, to.y)
    await new Promise((r) => setTimeout(r, 150))

    const afterDrag = await geom('e1')
    check('真拖拽后 e1 几何变化', afterDrag && near(afterDrag.x, before.x + 100) && near(afterDrag.y, before.y + 50),
      JSON.stringify(afterDrag))
    check('拖拽未改变尺寸', afterDrag && near(afterDrag.w, before.w) && near(afterDrag.h, before.h),
      JSON.stringify(afterDrag))
    check('一次拖拽 = 一步撤销', (await undoDepth()) === 1, `undoDepth=${await undoDepth()}`)

    // ── 2. 撤销 ─────────────────────────────────────────────────
    await clickSelector('#undo')
    const afterUndo = await geom('e1')
    check('点「撤销」后几何恢复', afterUndo && near(afterUndo.x, before.x) && near(afterUndo.y, before.y),
      JSON.stringify(afterUndo))
    check('撤销栈已空且重做栈有一项', (await undoDepth()) === 0 && (await redoDepth()) === 1,
      `undo=${await undoDepth()} redo=${await redoDepth()}`)

    // ── 3. 重做 ─────────────────────────────────────────────────
    await clickSelector('#redo')
    const afterRedo = await geom('e1')
    check('点「重做」后几何恢复', afterRedo && near(afterRedo.x, before.x + 100) && near(afterRedo.y, before.y + 50),
      JSON.stringify(afterRedo))

    // ── 4. 改尺寸：拖 'se' 手柄，对面角不动 ──────────────────────
    // 先点选 e1（命中元素 → 进入 drag 模式；没有位移 → 不产生补丁）
    const cur = await geom('e1')
    const pick = toPage({ x: cur.x + cur.w / 2, y: cur.y + cur.h / 2 })
    await mouse('mousePressed', pick.x, pick.y)
    await mouse('mouseReleased', pick.x, pick.y)
    await new Promise((r) => setTimeout(r, 120))
    const selAfterPick = await sel()
    check('点选 e1 成功', Array.isArray(selAfterPick) && selAfterPick.includes('e1'), JSON.stringify(selAfterPick))

    const nwBefore = await cdp.evaluate('JSON.stringify(window.__WB__.corner("e1", 0, 0))').then(JSON.parse)
    const handles = await cdp.evaluate('JSON.stringify(window.__WB__.handles())').then(JSON.parse)
    const se = Array.isArray(handles) ? handles.find((h) => h.id === 'se') : null
    check('选中后有 8 个手柄', Array.isArray(handles) && handles.length === 8, `n=${handles && handles.length}`)
    check('存在 se 手柄', Boolean(se), JSON.stringify(se))

    if (se) {
      const hp = toPage({ x: se.x, y: se.y })
      const tp = toPage({ x: se.x + 40, y: se.y + 30 })
      await mouse('mousePressed', hp.x, hp.y)
      for (let i = 1; i <= 4; i++) {
        await mouse('mouseMoved', hp.x + ((tp.x - hp.x) * i) / 4, hp.y + ((tp.y - hp.y) * i) / 4)
        await new Promise((r) => setTimeout(r, 16))
      }
      await mouse('mouseReleased', tp.x, tp.y)
      await new Promise((r) => setTimeout(r, 150))

      const resized = await geom('e1')
      check('拖 se 手柄后尺寸变大', resized && near(resized.w, cur.w + 40) && near(resized.h, cur.h + 30),
        JSON.stringify(resized))
      const nwAfter = await cdp.evaluate('JSON.stringify(window.__WB__.corner("e1", 0, 0))').then(JSON.parse)
      check('改尺寸后对面角（nw）世界坐标不动',
        nwBefore && nwAfter && near(nwBefore.x, nwAfter.x, 0.5) && near(nwBefore.y, nwAfter.y, 0.5),
        `${JSON.stringify(nwBefore)} → ${JSON.stringify(nwAfter)}`)
    }

    // ── 5. 空白处框选 ───────────────────────────────────────────
    const mFrom = toPage({ x: 60, y: 60 })
    const marqueeTo = toPage({ x: 450, y: 320 })
    await mouse('mousePressed', mFrom.x, mFrom.y)
    await mouse('mouseMoved', marqueeTo.x, marqueeTo.y)
    await mouse('mouseReleased', marqueeTo.x, marqueeTo.y)
    await new Promise((r) => setTimeout(r, 150))
    const selAfterMarquee = await sel()
    check('框选后选区包含 e1', Array.isArray(selAfterMarquee) && selAfterMarquee.includes('e1'),
      JSON.stringify(selAfterMarquee))
    check('框选结束后回到 idle', (await mode()) === 'idle', await mode())

    // ── 6. 成员栏 ───────────────────────────────────────────────
    const ms = await members()
    check('成员栏有 2 人', Array.isArray(ms) && ms.length === 2, JSON.stringify(ms && ms.map((m) => m.name)))
    if (Array.isArray(ms) && ms.length === 2) {
      check('两个成员颜色互异', ms[0].color !== ms[1].color, `${ms[0].color} / ${ms[1].color}`)
      check('本机成员被标记', ms.filter((m) => m.isLocal).length === 1,
        JSON.stringify(ms.map((m) => ({ n: m.name, l: m.isLocal }))))
      check('成员栏 DOM 渲染出 2 行', (await memberLines()).length === 2, JSON.stringify(await memberLines()))
    }

    const consoleTail = await cdp.consoleTail(20)
    const errors = consoleTail.filter((l) => l.startsWith('error:') || l.startsWith('uncaught'))
    check('页面无 JS 报错', errors.length === 0, errors.join(' | '))
  } catch (err) {
    console.error('\n驱动失败：', err.message ?? err)
    const tail = await cdp.consoleTail(20).catch(() => [])
    if (tail.length) console.error('页面 console（尾部）：\n' + tail.join('\n'))
    const cerr = stderr()
    if (cerr) console.error('chrome stderr（尾部）：\n' + cerr.slice(-800))
    results.push({ name: '驱动执行', ok: false, detail: String(err.message ?? err) })
    process.exitCode = 2
  } finally {
    await close()
    serve?.kill()
  }

  const failed = results.filter((r) => !r.ok).length
  console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
  if (failed > 0 && process.exitCode !== 2) process.exitCode = 1
}

await main()
