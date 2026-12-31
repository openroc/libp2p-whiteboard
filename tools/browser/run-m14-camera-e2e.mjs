/**
 * M14 端到端验收（真 Chrome）：**缩放 / 平移之后，页面覆盖层必须跟着走**。
 *
 * 背景（M14 修的 bug）：页面里的「覆盖层」——拖拽中的**虚线预览框**、
 * **画笔轨迹**、**选中手柄**——画的是**世界坐标**，却**没套相机变换**，
 * 于是缩放 / 平移之后它们还留在屏幕坐标原处：
 * 「虚线框位置不对，没有跟着放大缩小、平移一起变动」。
 *
 * 覆盖：
 *   1. 缩放 + 平移后画矩形 → 虚线预览框**落在鼠标拖的那块屏幕区域**；
 *   2. 阳性对照：按**旧实现**（世界坐标直接画）画一遍 → 位置**明显偏**，
 *      证明这套像素判据确实看得见这个偏差；
 *   3. 松手落地的元素与预览框**在同一处**；
 *   4. 选中手柄落在元素的**屏幕四角**（且大小固定 8px）；
 *   5. 画笔轨迹跟着相机走；
 *   6. 页面无 console 报错。
 *
 * 用法：node tools/browser/run-m14-camera-e2e.mjs [--headless]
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

/**
 * 画布内「蓝色笔画」像素的包围盒（预览框 / 元素 / 轨迹都是 #4c8dff）。
 * 可选区域 [x0, y0, x1, y1]（画布局部坐标）——用来把别的元素排除掉。
 */
const BLUE_BOUNDS_FN = `(() => {
  const region = ${JSON.stringify([0, 0, 1e9, 1e9])}
  const cvs = document.getElementById('stage')
  const c = cvs.getContext('2d')
  const d = c.getImageData(0, 0, cvs.width, cvs.height).data
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0
  for (let j = 0; j < cvs.height; j++) {
    if (j < region[1] || j > region[3]) continue
    for (let i = 0; i < cvs.width; i++) {
      if (i < region[0] || i > region[2]) continue
      const k = (j * cvs.width + i) * 4
      const r = d[k], g = d[k+1], b = d[k+2], a = d[k+3]
      if (a >= 16 && Math.abs(r-76) < 70 && Math.abs(g-141) < 70 && Math.abs(b-255) < 70) {
        n++
        if (i < minX) minX = i
        if (i > maxX) maxX = i
        if (j < minY) minY = j
        if (j > maxY) maxY = j
      }
    }
  }
  return { minX, minY, maxX, maxY, n }
})()`

/** 同上，但带取样区域 */
const blueBoundsIn = (region) =>
  `(() => {
    const region = ${JSON.stringify(region)}
    const cvs = document.getElementById('stage')
    const c = cvs.getContext('2d')
    const d = c.getImageData(0, 0, cvs.width, cvs.height).data
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0
    for (let j = 0; j < cvs.height; j++) {
      if (j < region[1] || j > region[3]) continue
      for (let i = 0; i < cvs.width; i++) {
        if (i < region[0] || i > region[2]) continue
        const k = (j * cvs.width + i) * 4
        const r = d[k], g = d[k+1], b = d[k+2], a = d[k+3]
        if (a >= 16 && Math.abs(r-76) < 70 && Math.abs(g-141) < 70 && Math.abs(b-255) < 70) {
          n++
          if (i < minX) minX = i
          if (i > maxX) maxX = i
          if (j < minY) minY = j
          if (j > maxY) maxY = j
        }
      }
    }
    return { minX, minY, maxX, maxY, n }
  })()`

/** 画布内「白色手柄」像素的包围盒与各白色簇中心 */
const WHITE_BLOBS_FN = `(() => {
  const cvs = document.getElementById('stage')
  const c = cvs.getContext('2d')
  const d = c.getImageData(0, 0, cvs.width, cvs.height).data
  const pts = []
  for (let j = 0; j < cvs.height; j++) {
    for (let i = 0; i < cvs.width; i++) {
      const k = (j * cvs.width + i) * 4
      if (d[k+3] >= 200 && d[k] > 230 && d[k+1] > 230 && d[k+2] > 230) pts.push([i, j])
    }
  }
  // 粗聚类（8px 邻接）
  const blobs = []
  for (const p of pts) {
    let hit = null
    for (const b of blobs) {
      if (Math.abs(b.x - p[0]) <= 8 && Math.abs(b.y - p[1]) <= 8) { hit = b; break }
    }
    if (hit) { hit.x = (hit.x * hit.n + p[0]) / (hit.n + 1); hit.y = (hit.y * hit.n + p[1]) / (hit.n + 1); hit.n++ }
    else blobs.push({ x: p[0], y: p[1], n: 1 })
  }
  return { count: pts.length, blobs: blobs.map((b) => ({ x: Math.round(b.x), y: Math.round(b.y), n: b.n })) }
})()`

async function main() {
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 15000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const port = Number(new URL(listenLine.split(' ')[1]).port)
  const base = `http://127.0.0.1:${port}`
  console.log(`静态服务器 ${base}`)

  const chrome = await launchChrome({
    url: `${base}/app`,
    headless,
    timeoutMs: 120000,
    captureConsole: true,
  })
  const { cdp, close } = chrome
  try {
    await waitFor(() => cdp.evaluate('window.__WB_READY__ === true'), 30000)
    await cdp.evaluate("document.getElementById('btnNew').click()")
    const docReady = await waitFor(() => cdp.evaluate('!!(window.__WB__ && window.__WB__.doc)'), 30000)
    assert('app-room-doc-created', !!docReady, '')

    const rect = await cdp.evaluate(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect()
      return { left: r.left, top: r.top, w: r.width, h: r.height }
    })()`)

    // ── 相机：缩放 1.331 + 平移（非 1:1、非原点）─────────────────
    const cam = await cdp.evaluate(
      "window.__WB__.setCamera({ x: 141.25, y: 132.18, scale: 1.331 })",
    )
    assert(
      'camera-set-to-zoomed-panned-state',
      Math.abs(cam.scale - 1.331) < 1e-9 && cam.x > 100 && cam.y > 100,
      JSON.stringify(cam),
    )

    // ── 画矩形：拖拽中的虚线预览框必须落在鼠标拖的那块屏幕区域 ────
    const X0 = 300
    const Y0 = 200
    const X1 = 420
    const Y1 = 300
    await cdp.evaluate("window.__WB__.setTool('rect')")
    const px = (lx) => Math.round(rect.left + lx)
    const py = (ly) => Math.round(rect.top + ly)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px(X0), y: py(Y0), button: 'left', buttons: 1, clickCount: 1 })
    await sleep(80)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px(X1), y: py(Y1), button: 'left', buttons: 1 })
    await sleep(300)

    const preview = await cdp.evaluate(BLUE_BOUNDS_FN)
    const near = (a, b, tol) => Math.abs(a - b) <= tol
    const previewOk =
      near(preview.minX, X0, 3) &&
      near(preview.minY, Y0, 3) &&
      near(preview.maxX, X1, 3) &&
      near(preview.maxY, Y1, 3)
    assert(
      'preview-follows-camera-zoom-and-pan',
      previewOk,
      `虚线框包围盒=(${preview.minX},${preview.minY})-(${preview.maxX},${preview.maxY}) 期望 (${X0},${Y0})-(${X1},${Y1})±3`,
    )

    // 阳性对照：旧实现（世界坐标直接画）会落在哪里？必须**明显偏**。
    const buggy = await cdp.evaluate(`(() => {
      const cam = window.__WB__.camera
      // 世界坐标：屏幕 → 世界
      const toWorld = (p) => ({ x: p.x / cam.scale + cam.x, y: p.y / cam.scale + cam.y })
      const a = toWorld({ x: ${X0}, y: ${Y0} })
      const b = toWorld({ x: ${X1}, y: ${Y1} })
      // 旧实现：把世界坐标**当屏幕坐标**画 → 包围盒就是世界矩形本身
      return { minX: Math.round(a.x), minY: Math.round(a.y), maxX: Math.round(b.x), maxY: Math.round(b.y) }
    })()`)
    const drift = Math.max(
      Math.abs(buggy.minX - preview.minX),
      Math.abs(buggy.minY - preview.minY),
      Math.abs(buggy.maxX - preview.maxX),
      Math.abs(buggy.maxY - preview.maxY),
    )
    assert(
      'control-old-impl-was-misaligned',
      drift > 20,
      `旧实现位置=(${buggy.minX},${buggy.minY})-(${buggy.maxX},${buggy.maxY}) 与修复后相差 ${drift}px（必须 > 20，说明这套判据看得见这个 bug）`,
    )

    // ── 松手：落地的元素必须与预览框在同一处 ────────────────────
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px(X1), y: py(Y1), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(400)
    const committed = await cdp.evaluate(BLUE_BOUNDS_FN)
    assert(
      'committed-element-lands-where-preview-was',
      near(committed.minX, X0, 3) &&
        near(committed.minY, Y0, 3) &&
        near(committed.maxX, X1, 3) &&
        near(committed.maxY, Y1, 3),
      `元素包围盒=(${committed.minX},${committed.minY})-(${committed.maxX},${committed.maxY}) 期望 (${X0},${Y0})-(${X1},${Y1})±3`,
    )

    // ── 选中手柄：应落在元素的屏幕四角 ──────────────────────────
    await cdp.evaluate("window.__WB__.setTool('select')")
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px((X0 + X1) / 2), y: py((Y0 + Y1) / 2), button: 'left', buttons: 1, clickCount: 1 })
    await sleep(120)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px((X0 + X1) / 2), y: py((Y0 + Y1) / 2), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(300)
    const white = await cdp.evaluate(WHITE_BLOBS_FN)
    const corners = [
      [X0, Y0],
      [X1, Y0],
      [X0, Y1],
      [X1, Y1],
    ]
    const hitCorners = corners.filter(([cx, cy]) =>
      white.blobs.some((b) => Math.abs(b.x - cx) <= 7 && Math.abs(b.y - cy) <= 7),
    )
    assert(
      'selection-handles-on-screen-corners',
      white.blobs.length >= 4 && hitCorners.length >= 4,
      `白色块=${white.blobs.length} 个，命中四角 ${hitCorners.length}/4；四角期望=${JSON.stringify(corners)} 实际=${JSON.stringify(white.blobs.slice(0, 8))}`,
    )

    // ── 画笔轨迹：跟着相机走 ────────────────────────────────────
    await cdp.evaluate("window.__WB__.setTool('path')")
    const P0 = { x: 600, y: 400 }
    const P1 = { x: 700, y: 460 }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px(P0.x), y: py(P0.y), button: 'left', buttons: 1, clickCount: 1 })
    await sleep(80)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px(P1.x), y: py(P1.y), button: 'left', buttons: 1 })
    await sleep(200)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px(P1.x), y: py(P1.y), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(400)
    // 取样区域避开前面画的矩形（它也是蓝色）
    const pathBounds = await cdp.evaluate(blueBoundsIn([520, 340, 780, 520]))
    assert(
      'pen-stroke-follows-camera',
      near(pathBounds.minX, P0.x, 6) &&
        near(pathBounds.minY, P0.y, 6) &&
        near(pathBounds.maxX, P1.x, 6) &&
        near(pathBounds.maxY, P1.y, 6),
      `轨迹包围盒=(${pathBounds.minX},${pathBounds.minY})-(${pathBounds.maxX},${pathBounds.maxY}) 期望 (${P0.x},${P0.y})-(${P1.x},${P1.y})±6`,
    )

    // 页面无 console 报错
    const cons = await cdp.consoleTail(60)
    const errs = cons.filter((c) => String(c).startsWith('error') || String(c).startsWith('uncaught'))
    assert('app-page-no-console-errors', errs.length === 0, errs.join(' | '))

    // 静态护栏：页面源码里的覆盖层必须套相机变换
    const html = await cdp.evaluate(
      "fetch('/app').then(r => r.text()).then(t => ({ n: (t.match(/applyCameraTransform\\(ctx, camera\\)/g) || []).length, screen: t.includes('worldToScreen(camera, h)') }))",
    )
    assert(
      'page-source-applies-camera-transform',
      html.n >= 2 && html.screen === true,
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
