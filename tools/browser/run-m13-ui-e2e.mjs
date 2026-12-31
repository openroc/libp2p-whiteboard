/**
 * M13 端到端验收（真 Chrome）：
 *   1. **椭圆不再与前一个矩形连成一条线**（像素级；带「旧实现」对照组，
 *      证明这套断言确实看得见那条连线）；
 *   2. **文字元素没有方框**，且**完全落在自己的包围盒里**；
 *   3. **群聊**：发消息 → 侧栏出现；超过上限自动裁剪；撤销不吃聊天；
 *   4. **细滚动条**：小屏下侧栏/聊天框的滚动条宽度 ≤ 8px，平时透明（自动隐藏）。
 *
 * 用法：node tools/browser/run-m13-ui-e2e.mjs [--headless]
 * 退出码：全部 PASS → 0；有 FAIL → 1；驱动本身失败 → 2。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const headless = argv.includes('--headless') || !argv.includes('--headed')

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

const results = []
function assert(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

/** 颜色是否「看不见」（透明） */
function isTransparent(color) {
  const s = String(color ?? '').trim().toLowerCase()
  return s === '' || s === 'transparent' || s === 'rgba(0, 0, 0, 0)'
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
    for (const line of parts) lines.push(line)
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
  })
  return { child, lines, stderr: () => errBuf }
}

async function main() {
  // ---------- 静态服务器 ----------
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 15000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const port = Number(new URL(listenLine.split(' ')[1]).port)
  const base = `http://127.0.0.1:${port}`
  console.log(`静态服务器 ${base}`)

  const chrome = await launchChrome({
    url: `${base}/m13ui`,
    headless,
    timeoutMs: 120000,
    captureConsole: true,
  })
  const { cdp, close } = chrome
  try {
    // ═══════════ 第一部分：渲染口径（像素级）═══════════
    await waitFor(() => cdp.evaluate('!!(window.__M13__ && window.__M13__.ready)'), 20000)

    // 对照组：旧实现（rect 后直接 ellipse，不 moveTo）确实会连线
    const ctrl = await cdp.evaluate('window.__M13__.drawBuggyControl()')
    assert(
      'control-old-impl-does-chain-ellipse',
      ctrl.region > 0,
      `旧实现两图形之间的墨迹=${ctrl.region}（期望 > 0，否则这套断言不敏感）`,
    )

    // 修复后：矩形 + 椭圆（同一样式批）之间**整片空白区域**没有墨迹。
    //
    // ⚠️ 判据用区域而不是某条线段：旧实现的连线起点是 rect() 留下的
    //    「当前点」（实测在矩形**右上角** (50,20)，不是 (50,50)），
    //    斜率与直觉不同，按某条假想线段采样容易采空 —— 改采整片空白区域。
    //    区域 x∈[65,190] 避开矩形右缘(50)、椭圆左缘(200)，也避开阴影(blur 4)。
    await cdp.evaluate(`window.__M13__.draw([
      { id: 'r1', type: 'rect', x: 20, y: 20, w: 30, h: 30, z: 1 },
      { id: 'e1', type: 'ellipse', x: 200, y: 100, w: 80, h: 60, z: 2 },
    ])`)
    const between = await cdp.evaluate('window.__M13__.inkInRegion(65, 10, 190, 145)')
    const whole = await cdp.evaluate('window.__M13__.inkInRegion(0, 0, 400, 300)')
    assert(
      'ellipse-no-longer-chained-to-rect',
      between === 0,
      `两图形之间的墨迹=${between}（期望 0；整幅=${whole}）`,
    )

    // 文字：无方框 + 落在包围盒内
    //
    // 判据用**盒子四条边的像素**（而不是四个角）：字形本身会落在左上角附近，
    // 角上有墨是正常的；但方框的四条边会被整条描出来。
    // 实测（14px sans-serif，单行）：字形墨迹在 y∈[201,211]、x∈[21,33]，
    // 盒子是 (20,200,14.04,19.6) → 上下左右四条边都应该是 0。
    const textCase = await cdp.evaluate(`(() => {
      const box = window.__M13__.measure('Hi')
      window.__M13__.draw([
        { id: 't1', type: 'text', x: 20, y: 200, w: box.w, h: box.h, text: 'Hi' },
      ])
      const edges = window.__M13__.inkOnBoxEdges(20, 200, box.w, box.h)
      return {
        box,
        edges,
        mid: window.__M13__.inkInRect(20, 200, Math.max(1, box.w), Math.max(1, box.h)),
        bounds: window.__M13__.inkBounds(),
      }
    })()`)
    assert(
      'text-has-no-rectangle-frame',
      Object.values(textCase.edges).every((n) => n === 0),
      `四边墨迹=${JSON.stringify(textCase.edges)}（有方框的话边上是整条墨迹）`,
    )
    assert('text-glyphs-are-drawn', textCase.mid > 0, `盒内墨迹=${textCase.mid}`)

    // 阳性对照：同样的盒子画成**矩形**时，边上必须被检出墨迹 ——
    // 否则上面的「无方框」断言可能只是探针不灵敏。
    const rectCtrl = await cdp.evaluate(`(() => {
      const box = window.__M13__.measure('Hi')
      window.__M13__.draw([
        { id: 'r1', type: 'rect', x: 20, y: 200, w: box.w, h: box.h, z: 1 },
      ])
      return window.__M13__.inkOnBoxEdges(20, 200, box.w, box.h)
    })()`)
    assert(
      'control-rect-frame-is-detected',
      Object.values(rectCtrl).some((n) => n > 0),
      `矩形四边墨迹=${JSON.stringify(rectCtrl)}（必须 > 0，说明探针灵敏）`,
    )
    const bb = textCase.bounds
    const fits =
      !!bb &&
      bb.minX >= 20 - 1 &&
      bb.minY >= 200 - 1 &&
      bb.maxX <= 20 + textCase.box.w + 1 &&
      bb.maxY <= 200 + textCase.box.h + 1
    assert(
      'text-stays-inside-its-own-box',
      fits,
      `墨迹包围盒=${JSON.stringify(bb)} 元素盒=(20,200,${textCase.box.w.toFixed(1)},${textCase.box.h.toFixed(1)})`,
    )

    // ═══════════ 第二部分：应用页面（群聊 + 滚动条）═══════════
    await cdp.send('Page.navigate', { url: `${base}/app` })
    await waitFor(() => cdp.evaluate('window.__WB_READY__ === true'), 30000)

    // 小屏（模拟「屏幕小时」）
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 900,
      height: 420,
      deviceScaleFactor: 1,
      mobile: false,
    })

    // 新建房间（拿到 doc）
    await cdp.evaluate("document.getElementById('btnNew').click()")
    const docReady = await waitFor(
      () => cdp.evaluate('!!(window.__WB__ && window.__WB__.doc)'),
      30000,
    )
    assert('app-room-doc-created', !!docReady, '')

    // 群聊：发一条
    const sent = await cdp.evaluate(`(() => {
      const ok = window.__WB__.sendChat('hello 群聊')
      const msgs = window.__WB__.chatMessages()
      const dom = document.getElementById('chatLog').innerHTML
      return { ok, count: msgs.length, text: msgs[0] && msgs[0].text, author: msgs[0] && msgs[0].author, dom }
    })()`)
    assert('chat-send-records-message', sent.ok && sent.count === 1 && sent.text === 'hello 群聊', JSON.stringify(sent))
    assert(
      'chat-message-shows-in-sidebar',
      sent.dom.includes('hello 群聊') && sent.dom.includes(String(sent.author ?? '')),
      `DOM 含消息=${sent.dom.includes('hello 群聊')} 含作者=${sent.dom.includes(String(sent.author ?? ''))}`,
    )

    // 上限裁剪：发 305 条 → 只留最近 300 条
    const trimmed = await cdp.evaluate(`(() => {
      for (let i = 0; i < 305; i++) window.__WB__.sendChat('m' + i)
      const msgs = window.__WB__.chatMessages()
      return { len: msgs.length, first: msgs[0] && msgs[0].text, last: msgs[msgs.length-1] && msgs[msgs.length-1].text }
    })()`)
    assert(
      'chat-trims-to-max-300',
      trimmed.len === 300 && trimmed.first === 'm5' && trimmed.last === 'm304',
      `保留=${trimmed.len} 首=${trimmed.first} 尾=${trimmed.last}`,
    )

    // 撤销不吃聊天
    const undoRes = await cdp.evaluate(`(() => {
      const before = window.__WB__.chatMessages().length
      window.__WB__.addElement({ id: 'x1', type: 'rect', x: 0, y: 0, w: 10, h: 10 })
      window.__WB__.undo()
      return { before, after: window.__WB__.chatMessages().length, elements: window.__WB__.elementCount() }
    })()`)
    assert(
      'undo-does-not-remove-chat',
      undoRes.after === undoRes.before && undoRes.elements === 0,
      JSON.stringify(undoRes),
    )

    // 滚动条：细 + 平时透明（自动隐藏）+ 悬停显形
    //
    // ⚠️ 宽度要**扣掉边框**：offsetWidth 含 border，clientWidth 不含，
    //    差值 = 边框 + 滚动条。侧栏右边框 1px、聊天框上下左右 1px，
    //    不扣边框会把边框算成滚动条宽度。
    const sb = await cdp.evaluate(`(() => {
      const measure = (el) => {
        const cs = getComputedStyle(el)
        const borders =
          parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)
        return {
          bar: Math.max(0, el.offsetWidth - el.clientWidth - borders),
          pseudoWidth: getComputedStyle(el, '::-webkit-scrollbar').width,
          thumbBg: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor,
          scrollbarWidth: cs.scrollbarWidth,
          scrollbarColor: cs.scrollbarColor,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          rect: el.getBoundingClientRect().toJSON(),
        }
      }
      return {
        side: measure(document.getElementById('side')),
        chat: measure(document.getElementById('chatLog')),
      }
    })()`)
    assert(
      'scrollbar-is-thin-on-small-screen',
      sb.side.bar <= 8 && sb.chat.bar <= 8,
      `侧栏滚动条宽=${sb.side.bar}px 聊天框=${sb.chat.bar}px（期望 ≤ 8）`,
    )
    assert(
      'scrollbar-uses-custom-7px-rule',
      sb.side.pseudoWidth === '7px' && sb.chat.pseudoWidth === '7px',
      `::--webkit-scrollbar 宽度=${sb.side.pseudoWidth}/${sb.chat.pseudoWidth}`,
    )

    // 悬停侧栏 → 滑块显形；移开 → 再次隐藏
    //
    // ⚠️ 判据用**截图像素**，不用 getComputedStyle(el,'::-webkit-scrollbar-thumb')：
    //    Blink 对滚动条伪元素的 computed style 不可靠（同一位置有时读到
    //    thumb:hover 的颜色，有时读到透明），只有真正画出来的像素说了算。
    //    做法：截屏 → 在页面里把 PNG 解码进 canvas → 读滚动条那一列的像素，
    //    比较「悬停」与「移开」两态。
    const hover = await (async () => {
      const r = sb.side.rect
      const x = Math.round(r.left + r.width / 2)
      const y = Math.round(r.top + Math.min(r.height / 2, 40))
      // 滚动条列：侧栏右缘往里 6px（滑块宽 7px）
      const colX = Math.round(r.left + r.width) - 4
      const y0 = Math.round(r.top + 20)
      const y1 = Math.min(Math.round(r.top + r.height) - 10, y0 + 200)
      const bandH = y1 - y0

      const shoot = async () => {
        const res = await cdp.send('Page.captureScreenshot', { format: 'png' })
        return cdp.evaluate(`(async () => {
          const img = new Image()
          img.src = 'data:image/png;base64,${res.data}'
          await img.decode()
          const cv = document.createElement('canvas')
          cv.width = img.width
          cv.height = img.height
          const c = cv.getContext('2d')
          c.drawImage(img, 0, 0)
          const d = c.getImageData(${colX} - 3, ${y0}, 7, ${bandH}).data
          const px = []
          for (let i = 0; i < d.length; i += 4) px.push([d[i], d[i + 1], d[i + 2]])
          return { w: img.width, h: img.height, px }
        })()`)
      }

      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 4, y, buttons: 0 })
      await sleep(120)
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 })
      await sleep(400)
      const on = await shoot()

      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, buttons: 0 })
      await sleep(400)
      const off = await shoot()

      // 悬停态那一列里应该出现「灰蓝色滑块」（#3d4652 / #4f5b6b），
      // 移开后应该回到面板底色（#171b21 一带）。
      const isThumb = ([r0, g0, b0]) => r0 > 45 && r0 < 120 && g0 > 50 && g0 < 130 && b0 > 60 && b0 < 150
      const isPanel = ([r0, g0, b0]) => r0 < 40 && g0 < 45 && b0 < 55
      return {
        onThumb: on.px.filter(isThumb).length,
        onPanel: on.px.filter(isPanel).length,
        offThumb: off.px.filter(isThumb).length,
        offPanel: off.px.filter(isPanel).length,
        sample: on.px.slice(0, 4),
      }
    })()
    assert(
      'scrollbar-reveals-on-hover',
      hover.onThumb > 0,
      `悬停时滑块像素=${hover.onThumb}（期望 > 0）`,
    )
    assert(
      'scrollbar-hidden-when-not-needed',
      hover.offThumb === 0 && hover.offPanel > 0,
      `移开后滑块像素=${hover.offThumb} 面板像素=${hover.offPanel}（期望滑块 0、面板 > 0 → 看不见）`,
    )

    // 页面无 console 报错
    const cons = await cdp.consoleTail(50)
    const errs = cons.filter((c) => String(c).startsWith('error') || String(c).startsWith('uncaught'))
    assert('app-page-no-console-errors', errs.length === 0, errs.join(' | '))

    // 静态检查：显形规则确实写进了页面
    const html = await cdp.evaluate(
      "fetch('/app').then(r => r.text()).then(t => ({ show: t.includes('#side.wb-sb-on::-webkit-scrollbar-thumb'), thin: t.includes('scrollbar-width: thin'), fallback: t.includes('@supports not (selector(::-webkit-scrollbar))') }))",
    )
    assert(
      'scrollbar-css-has-hover-reveal',
      html.show === true && html.thin === true && html.fallback === true,
      JSON.stringify(html),
    )
  } finally {
    await close()
    serve.child.kill()
  }

  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed}/${results.length} 通过`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('驱动失败：', e && e.stack ? e.stack : e)
  process.exit(2)
})
