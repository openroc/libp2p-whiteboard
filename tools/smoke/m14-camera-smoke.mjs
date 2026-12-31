/**
 * M14 烟测：相机（缩放/平移）与覆盖层的坐标对齐。
 *
 * 背景（M14 修的 bug）：页面里的「覆盖层」——拖拽中的**虚线预览框**、
 * **画笔轨迹**、**选中手柄**——都画在**世界坐标**上，却**没有套相机变换**，
 * 于是缩放 / 平移之后它们留在屏幕坐标原处，看起来就是
 * 「虚线框位置不对，没跟着缩放平移一起动」。
 *
 * 本文件覆盖**能在 Node 里离线验证**的部分：
 *   1. `applyWorldTransform` / `applyCameraTransform` 的变换数值正确；
 *   2. **渲染器内部用的变换与覆盖层用的变换完全一致**（同一来源）；
 *   3. 覆盖层世界点 → 屏幕点 与 元素渲染路径 落在同一个像素位置（核心不变量）；
 *   4. 缩放锚点不动、平移量换算正确（回归护栏）；
 *   5. 页面源码里覆盖层确实套了相机变换（静态护栏）。
 *
 * 页面侧（真 Chrome 像素级验证）在 tools/browser/run-m14-camera-e2e.mjs。
 *
 * 运行：npm run smoke:m14
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildScene,
  createCamera,
  panCamera,
  zoomCameraAt,
  screenToWorld,
  worldToScreen,
  applyWorldTransform,
  applyCameraTransform,
  WhiteboardRenderer,
} from '@libp2p-whiteboard/render'
import { createDoc, writeElement } from '@libp2p-whiteboard/core'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

/** 记录全部操作的假 2D 上下文（translate / scale 也记下来） */
function makeCtx() {
  const ops = []
  const ctx = {
    ops,
    globalAlpha: 1,
    fillStyle: null,
    strokeStyle: null,
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'top',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineJoin: 'miter',
    lineCap: 'butt',
    imageSmoothingEnabled: false,
    save: () => ops.push({ op: 'save' }),
    restore: () => ops.push({ op: 'restore' }),
    translate: (x, y) => ops.push({ op: 'translate', x, y }),
    scale: (x, y) => ops.push({ op: 'scale', x, y }),
    rotate: () => {},
    beginPath: () => ops.push({ op: 'beginPath' }),
    closePath: () => {},
    moveTo: (x, y) => ops.push({ op: 'moveTo', x, y }),
    lineTo: (x, y) => ops.push({ op: 'lineTo', x, y }),
    rect: (x, y, w, h) => ops.push({ op: 'rect', x, y, w, h }),
    ellipse: (x, y, rx, ry) => ops.push({ op: 'ellipse', x, y, rx, ry }),
    arc: () => {},
    quadraticCurveTo: () => {},
    clip: () => {},
    fill: () => ops.push({ op: 'fill' }),
    stroke: () => ops.push({ op: 'stroke' }),
    fillRect: () => {},
    fillText: (t, x, y) => ops.push({ op: 'fillText', t, x, y }),
    measureText: (t) => ({ width: String(t).length * 7 }),
    clearRect: () => {},
    setLineDash: () => {},
    drawImage: () => {},
  }
  return ctx
}

/** 元素工厂 */
function el(id, extra = {}) {
  return {
    id,
    type: 'rect',
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    rotation: 0,
    z: 1,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

/** 假上下文的「变换栈」：只关心 translate / scale 的累积效果 */
function transformOf(ops) {
  let tx = 0
  let ty = 0
  let sx = 1
  let sy = 1
  for (const o of ops) {
    if (o.op === 'translate') {
      tx += o.x * sx
      ty += o.y * sy
    } else if (o.op === 'scale') {
      sx *= o.x
      sy *= o.y
    }
  }
  return { tx, ty, sx, sy }
}

/** 点 → 变换后的画布坐标 */
function applyPoint(t, p) {
  return { x: p.x * t.sx + t.tx, y: p.y * t.sy + t.ty }
}

// ── 1. 变换数值本身 ───────────────────────────────────────────────
function transformMath() {
  const cam = createCamera(141.25, 132.18, 1.331)
  const ctx = makeCtx()
  applyCameraTransform(ctx, cam)
  const t = transformOf(ctx.ops)
  check(
    'apply-camera-transform-translate',
    Math.abs(t.tx - -cam.x * cam.scale) < 1e-9 && Math.abs(t.ty - -cam.y * cam.scale) < 1e-9,
    `translate=(${t.tx},${t.ty}) 期望 (${-cam.x * cam.scale},${-cam.y * cam.scale})`,
  )
  check(
    'apply-camera-transform-scale',
    Math.abs(t.sx - cam.scale) < 1e-9 && Math.abs(t.sy - cam.scale) < 1e-9,
    `scale=(${t.sx},${t.sy}) 期望 ${cam.scale}`,
  )

  // 世界点 → 画布点，必须与 worldToScreen 一致
  const world = { x: 366.6, y: 282.4 }
  const ctx2 = makeCtx()
  applyWorldTransform(ctx2, cam.x, cam.y, cam.scale)
  const p = applyPoint(transformOf(ctx2.ops), world)
  const s = worldToScreen(cam, world)
  check(
    'transform-matches-world-to-screen',
    Math.abs(p.x - s.x) < 1e-9 && Math.abs(p.y - s.y) < 1e-9,
    `变换=${JSON.stringify(p)} worldToScreen=${JSON.stringify(s)}`,
  )
}

// ── 2. 渲染器与覆盖层同一套变换（核心不变量）─────────────────────
function rendererUsesSameTransform() {
  const doc = createDoc()
  writeElement(doc, el('r1', { x: 20, y: 20, w: 30, h: 30 }))
  const cam = createCamera(141.25, 132.18, 1.331)
  const scene = buildScene(doc, null, cam, 800, 600, { marginRatio: 0 })
  const ctx = makeCtx()
  new WhiteboardRenderer(ctx).render(scene, { canvasWidth: 800, canvasHeight: 600 })

  const renderT = transformOf(ctx.ops)
  const coverCtx = makeCtx()
  applyCameraTransform(coverCtx, cam)
  const coverT = transformOf(coverCtx.ops)

  check(
    'renderer-transform-equals-overlay-transform',
    Math.abs(renderT.tx - coverT.tx) < 1e-9 &&
      Math.abs(renderT.ty - coverT.ty) < 1e-9 &&
      Math.abs(renderT.sx - coverT.sx) < 1e-9 &&
      Math.abs(renderT.sy - coverT.sy) < 1e-9,
    `渲染器=${JSON.stringify(renderT)} 覆盖层=${JSON.stringify(coverT)}`,
  )

  // 覆盖层的世界点与元素渲染路径落在**同一个画布位置**
  const world = { x: 25, y: 25 }
  const viaRenderer = applyPoint(renderT, world)
  const viaOverlay = applyPoint(coverT, world)
  check(
    'overlay-aligns-with-elements',
    Math.abs(viaRenderer.x - viaOverlay.x) < 1e-9 && Math.abs(viaRenderer.y - viaOverlay.y) < 1e-9,
    `元素路径=${JSON.stringify(viaRenderer)} 覆盖层路径=${JSON.stringify(viaOverlay)}`,
  )
  // 顺带确认：元素路径应当等于 worldToScreen（不做额外偏移）
  const s = worldToScreen(cam, world)
  check(
    'element-path-equals-world-to-screen',
    Math.abs(viaRenderer.x - s.x) < 1e-9 && Math.abs(viaRenderer.y - s.y) < 1e-9,
    `元素路径=${JSON.stringify(viaRenderer)} worldToScreen=${JSON.stringify(s)}`,
  )
}

// ── 3. 缩放锚点与平移（回归护栏）──────────────────────────────────
function cameraInvariants() {
  const cam = createCamera(100, 50, 1.2)
  const anchor = { x: 320, y: 240 }
  const before = screenToWorld(cam, anchor)
  const zoomed = zoomCameraAt(cam, anchor, 1.5)
  const after = screenToWorld(zoomed, anchor)
  check(
    'zoom-keeps-anchor-point-fixed',
    Math.abs(before.x - after.x) < 1e-9 && Math.abs(before.y - after.y) < 1e-9,
    `缩放前=${JSON.stringify(before)} 缩放后=${JSON.stringify(after)}`,
  )

  const panned = panCamera(cam, 60, -30)
  const w = screenToWorld(panned, { x: 0, y: 0 })
  check(
    'pan-shifts-world-origin-by-screen-delta',
    Math.abs(w.x - (cam.x - 60 / cam.scale)) < 1e-9 &&
      Math.abs(w.y - (cam.y + 30 / cam.scale)) < 1e-9,
    `平移后世界原点=${JSON.stringify(w)}`,
  )

  // 往返一致
  const rt = screenToWorld(cam, worldToScreen(cam, { x: 12.5, y: -7.25 }))
  check(
    'screen-world-roundtrip',
    Math.abs(rt.x - 12.5) < 1e-9 && Math.abs(rt.y + 7.25) < 1e-9,
    `往返=${JSON.stringify(rt)}`,
  )
}

// ── 4. 页面源码静态护栏 ───────────────────────────────────────────
function pageSourceGuard() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const html = fs.readFileSync(path.resolve(here, '..', '..', 'app', 'index.html'), 'utf8')
  const previewIdx = html.indexOf('正在画的矩形/椭圆')
  const pathIdx = html.indexOf('正在画的画笔轨迹')
  const handleIdx = html.indexOf('选中元素的手柄')
  check('page-has-preview-block', previewIdx > 0, `previewIdx=${previewIdx}`)
  check('page-has-path-block', pathIdx > 0, `pathIdx=${pathIdx}`)
  check('page-has-handle-block', handleIdx > 0, `handleIdx=${handleIdx}`)

  // 三段覆盖层都必须套上相机变换
  const slice = html.slice(previewIdx, handleIdx + 2000)
  const camTransforms = (slice.match(/applyCameraTransform\(ctx, camera\)/g) || []).length
  check(
    'overlays-apply-camera-transform',
    camTransforms >= 2,
    `覆盖层里的 applyCameraTransform 次数=${camTransforms}（预览框 + 画笔轨迹各一次）`,
  )

  // 手柄是**屏幕坐标**画的（固定 8px），必须走 worldToScreen
  check(
    'handles-use-world-to-screen',
    slice.includes('worldToScreen(camera, h)'),
    '选中手柄应换算到屏幕坐标再画（保持 8px 大小）',
  )
}

// ── 主流程 ─────────────────────────────────────────────────────────
transformMath()
rendererUsesSameTransform()
cameraInvariants()
pageSourceGuard()

for (const r of results) {
  console.log(`${r.ok ? '[ ok ]' : '[FAIL]'} ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) process.exit(1)
