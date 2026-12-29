/**
 * M2 渲染层烟测（纯逻辑部分）。
 *
 * 覆盖：相机 / 视口 / 缩放锚点、LOD 分级、场景构建（剔除 / 层级 / 样式 / 文本 / 路径）。
 *
 * Canvas 绘制与帧率**不在本脚本范围**（需要真浏览器），放到浏览器压测页。
 *
 * 运行：npm run smoke:m2
 */
import * as Y from 'yjs'
import {
  createDoc,
  writeElement,
  elementsMap,
  stylesMap,
  SpatialIndex,
  attachElementIndex,
} from '@libp2p-whiteboard/core'
import {
  createCamera,
  viewportOf,
  worldToScreen,
  screenToWorld,
  panCamera,
  zoomCameraAt,
  expandViewport,
  clampScale,
  lodForScale,
  lodHasText,
  buildScene,
  countLive,
  WhiteboardRenderer,
} from '@libp2p-whiteboard/render'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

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

/** 往 styles 表写一个样式 */
function writeStyle(doc, id, extra = {}) {
  const styles = stylesMap(doc)
  const ymap = new Y.Map()
  ymap.set('id', id)
  ymap.set('stroke', '#ff0000')
  ymap.set('fill', '#00ff00')
  ymap.set('strokeWidth', 2)
  ymap.set('opacity', 0.5)
  for (const [k, v] of Object.entries(extra)) ymap.set(k, v)
  styles.set(id, ymap)
}

// ─────────────────────────────────────────────────────────────────
// 第 1 组：相机与视口
// ─────────────────────────────────────────────────────────────────
function cameraMath() {
  const cam = createCamera(100, 200, 2)
  const vp = viewportOf(cam, 800, 600)
  check(
    'camera-viewport-of',
    vp.x === 100 && vp.y === 200 && vp.width === 400 && vp.height === 300,
    `vp=${vp.width}x${vp.height} @(${vp.x},${vp.y})`,
  )

  const p = { x: 150, y: 260 }
  const s = worldToScreen(cam, p)
  const back = screenToWorld(cam, s)
  check(
    'camera-coordinate-roundtrip',
    Math.abs(back.x - p.x) < 1e-9 && Math.abs(back.y - p.y) < 1e-9,
    `(${p.x},${p.y}) → (${s.x},${s.y}) → (${back.x},${back.y})`,
  )

  // 平移：向右拖 100 屏幕像素 → 视口左边界左移 100/scale
  const panned = panCamera(cam, 100, -50)
  check(
    'camera-pan-direction',
    Math.abs(panned.x - (100 - 50)) < 1e-9 && Math.abs(panned.y - (200 + 25)) < 1e-9,
    `pan → (${panned.x},${panned.y})`,
  )

  // 缩放锚点：锚点下的世界坐标必须不动
  const anchor = { x: 400, y: 300 }
  const worldBefore = screenToWorld(cam, anchor)
  const zoomed = zoomCameraAt(cam, anchor, 1.25)
  const worldAfter = screenToWorld(zoomed, anchor)
  check(
    'camera-zoom-keeps-anchor-fixed',
    Math.abs(worldBefore.x - worldAfter.x) < 1e-9 && Math.abs(worldBefore.y - worldAfter.y) < 1e-9,
    `世界坐标 ${worldBefore.x.toFixed(6)},${worldBefore.y.toFixed(6)} → ${worldAfter.x.toFixed(6)},${worldAfter.y.toFixed(6)}`,
  )
  check('camera-zoom-applies-factor', Math.abs(zoomed.scale - 2.5) < 1e-9, `scale=${zoomed.scale}`)

  // 缩放上下限
  check(
    'camera-scale-clamped',
    clampScale(0) === clampScale(-3) && clampScale(1e9) > 0 && clampScale(1e9) < 1e9,
    `clamp(0)=${clampScale(0)} clamp(1e9)=${clampScale(1e9)}`,
  )

  // 视口外扩 1/4 屏
  const expanded = expandViewport({ x: 0, y: 0, width: 400, height: 300 }, 0.25)
  check(
    'camera-viewport-margin',
    expanded.x === -100 && expanded.y === -75 && expanded.width === 600 && expanded.height === 450,
    `expanded=${expanded.width}x${expanded.height} @(${expanded.x},${expanded.y})`,
  )
}

// ─────────────────────────────────────────────────────────────────
// 第 2 组：LOD 分级（§10.2 的表）
// ─────────────────────────────────────────────────────────────────
function lodTiers() {
  check('lod-full-at-high-zoom', lodForScale(3) === 'full', `scale=3 → ${lodForScale(3)}`)
  check('lod-simple-at-mid-zoom', lodForScale(1) === 'simple', `scale=1 → ${lodForScale(1)}`)
  check('lod-outline-at-low-zoom', lodForScale(0.3) === 'outline', `scale=0.3 → ${lodForScale(0.3)}`)
  check('lod-point-at-far-zoom', lodForScale(0.1) === 'point', `scale=0.1 → ${lodForScale(0.1)}`)
  check(
    'lod-text-rules',
    lodHasText('full') && lodHasText('simple') && !lodHasText('outline') && !lodHasText('point'),
    '文字只在 full/simple 渲染',
  )
}

// ─────────────────────────────────────────────────────────────────
// 第 3 组：场景构建（剔除 / 层级 / 样式 / 文本 / 路径）
// ─────────────────────────────────────────────────────────────────
function sceneBuilding() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)
  writeStyle(doc, 's1', { fontSize: 16, fontFamily: 'sans-serif' })

  // 视口内 2 个 + 视口外 1 个 + 1 个墓碑
  writeElement(doc, el('in1', { x: 10, y: 10, w: 20, h: 20, z: 2, styleId: 's1' }))
  writeElement(doc, el('in2', { x: 40, y: 40, w: 20, h: 20, z: 1, styleId: 's1' }))
  writeElement(doc, el('out1', { x: 5000, y: 5000, w: 20, h: 20, z: 3, styleId: 's1' }))
  writeElement(doc, el('dead1', { x: 10, y: 10, w: 20, h: 20, z: 4, deleted: true }))

  const cam = createCamera(0, 0, 1)
  const scene = buildScene(doc, index, cam, 200, 200, { marginRatio: 0 })

  check(
    'scene-culls-out-of-viewport',
    scene.elements.length === 2 &&
      scene.elements.every((e) => e.id === 'in1' || e.id === 'in2'),
    `可见 ${scene.elements.map((e) => e.id).join(',') || '无'}`,
  )
  check('scene-total-counts-live-only', scene.stats.total === 3, `total=${scene.stats.total}`)
  check('scene-visible-count', scene.stats.visible === 2, `visible=${scene.stats.visible}`)
  check(
    'scene-draw-order-by-z',
    scene.elements.map((e) => e.id).join(',') === 'in2,in1',
    `序 ${scene.elements.map((e) => e.id).join(',')}`,
  )
  check(
    'scene-resolves-style',
    scene.elements.every((e) => e.style && e.style.stroke === '#ff0000' && e.style.strokeWidth === 2),
    `style=${scene.elements[0]?.style?.stroke}`,
  )

  // 无索引时退化为全量遍历，但可见集合必须一致
  const sceneNoIndex = buildScene(doc, null, cam, 200, 200, { marginRatio: 0 })
  check(
    'scene-no-index-matches',
    sceneNoIndex.elements.length === 2 &&
      sceneNoIndex.elements.map((e) => e.id).join(',') === scene.elements.map((e) => e.id).join(','),
    `无索引可见 ${sceneNoIndex.elements.map((e) => e.id).join(',') || '无'}`,
  )

  // 视口外扩：把视口外一点但在外扩范围内的元素拉进来
  const sceneWide = buildScene(doc, index, cam, 200, 200, { marginRatio: 0.5 })
  check(
    'scene-margin-widens-cull',
    sceneWide.cullViewport.width > scene.cullViewport.width,
    `cull ${scene.cullViewport.width} → ${sceneWide.cullViewport.width}`,
  )

  // 文本元素
  const doc2 = createDoc()
  const index2 = new SpatialIndex()
  const h2 = attachElementIndex(doc2, index2)
  const textEl = el('t1', { x: 0, y: 0, w: 50, h: 20, type: 'text', styleId: 's1' })
  const ytext = new Y.Text('hello 协作')
  textEl.text = ytext
  writeElement(doc2, textEl)
  const s2 = buildScene(doc2, index2, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })
  check(
    'scene-reads-text',
    s2.elements[0]?.text === 'hello 协作',
    `text=${JSON.stringify(s2.elements[0]?.text)}`,
  )

  // 路径元素
  const doc3 = createDoc()
  const index3 = new SpatialIndex()
  const h3 = attachElementIndex(doc3, index3)
  const pathEl = el('p1', { x: 0, y: 0, w: 30, h: 30, type: 'path' })
  const ypts = new Y.Array()
  ypts.push([0, 0, 10, 10, 20, 0])
  pathEl.points = ypts
  writeElement(doc3, pathEl)
  const s3 = buildScene(doc3, index3, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })
  check(
    'scene-reads-path-points',
    Array.isArray(s3.elements[0]?.points) && s3.elements[0].points.length === 6,
    `points=${JSON.stringify(s3.elements[0]?.points)}`,
  )

  // LOD 会随缩放变化
  const s4 = buildScene(doc3, index3, createCamera(0, 0, 0.1), 200, 200, { marginRatio: 0 })
  check('scene-lod-follows-scale', s4.elements[0]?.lod === 'point', `lod=${s4.elements[0]?.lod}`)

  // 旋转元素的场景包围盒含旋转
  const doc4 = createDoc()
  const index4 = new SpatialIndex()
  const h4 = attachElementIndex(doc4, index4)
  writeElement(doc4, el('r1', { x: 0, y: 0, w: 10, h: 10, rotation: Math.PI / 4 }))
  const s5 = buildScene(doc4, index4, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })
  check(
    'scene-bounds-include-rotation',
    s5.elements[0]?.bounds.minX < -2 && s5.elements[0]?.bounds.maxX > 12,
    `bounds minX=${s5.elements[0]?.bounds.minX.toFixed(2)} maxX=${s5.elements[0]?.bounds.maxX.toFixed(2)}`,
  )

  check('count-live-excludes-tombstone', countLive(doc) === 3, `countLive=${countLive(doc)}`)

  handle.dispose()
  h2.dispose()
  h3.dispose()
  h4.dispose()
}

// ─────────────────────────────────────────────────────────────────
// 第 4 组：渲染器（用假 2D 上下文，验证批绘制与 LOD 行为）
// ─────────────────────────────────────────────────────────────────
function makeMockCtx() {
  const calls = { fill: 0, stroke: 0, fillText: 0, fillRect: 0, rotate: 0, beginPath: 0, save: 0 }
  const ctx = {
    calls,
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
    save: () => { calls.save++ },
    restore: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => { calls.rotate++ },
    beginPath: () => { calls.beginPath++ },
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    rect: () => {},
    ellipse: () => {},
    arc: () => {},
    fill: () => { calls.fill++ },
    stroke: () => { calls.stroke++ },
    fillRect: () => { calls.fillRect++ },
    fillText: (t) => { calls.fillText++ },
    measureText: () => ({ width: 10 }),
    setLineDash: () => {},
    clearRect: () => {},
  }
  return ctx
}

function rendererBatching() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)
  writeStyle(doc, 's1')
  writeStyle(doc, 's2', { stroke: '#0000ff', fill: '#ffff00' })

  // 100 个同样式 + 1 个异样式
  for (let i = 0; i < 100; i++) {
    writeElement(doc, el(`a${i}`, { x: i * 12, y: 0, w: 10, h: 10, styleId: 's1' }))
  }
  writeElement(doc, el('b0', { x: 0, y: 500, w: 10, h: 10, styleId: 's2' }))

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 1400, 700, { marginRatio: 0 })
  const ctx = makeMockCtx()
  const stats = new WhiteboardRenderer(ctx).render(scene, { canvasWidth: 1400, canvasHeight: 700 })

  check('renderer-draws-all-visible', stats.elements === 101, `elements=${stats.elements}`)
  check(
    'renderer-batches-by-style',
    // 2 种样式 → 2 组 × (1 次 fill + 1 次 stroke) = 4；不批绘制的话会是 101 次
    stats.drawCalls === 4,
    `drawCalls=${stats.drawCalls}（不批绘制会是 101）`,
  )

  // 异样式确实分成两组
  check('renderer-style-groups', ctx.calls.beginPath === 4, `beginPath=${ctx.calls.beginPath}`)

  // LOD：outline 层不画文字
  const doc2 = createDoc()
  const index2 = new SpatialIndex()
  const h2 = attachElementIndex(doc2, index2)
  const t = el('t1', { x: 0, y: 0, w: 50, h: 20, type: 'text', styleId: 's1' })
  t.text = new Y.Text('你好')
  writeElement(doc2, t)
  const ctx2 = makeMockCtx()
  const sFull = buildScene(doc2, index2, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })
  new WhiteboardRenderer(ctx2).render(sFull, { canvasWidth: 200, canvasHeight: 200 })
  check('renderer-draws-text-at-full-lod', ctx2.calls.fillText === 1, `fillText=${ctx2.calls.fillText}`)

  const ctx3 = makeMockCtx()
  const sOutline = buildScene(doc2, index2, createCamera(0, 0, 0.3), 200, 200, { marginRatio: 0 })
  new WhiteboardRenderer(ctx3).render(sOutline, { canvasWidth: 200, canvasHeight: 200 })
  check('renderer-skips-text-at-outline-lod', ctx3.calls.fillText === 0, `fillText=${ctx3.calls.fillText}`)

  // 旋转元素要设置旋转变换（填充、描边各一趟，所以是 2 次）
  const doc3 = createDoc()
  const index3 = new SpatialIndex()
  const h3 = attachElementIndex(doc3, index3)
  writeElement(doc3, el('r1', { x: 0, y: 0, w: 10, h: 10, rotation: Math.PI / 4, styleId: 's1' }))
  const ctx4 = makeMockCtx()
  const sRot = buildScene(doc3, index3, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })
  new WhiteboardRenderer(ctx4).render(sRot, { canvasWidth: 200, canvasHeight: 200 })
  check(
    'renderer-applies-rotation-transform',
    ctx4.calls.rotate === 2,
    `rotate=${ctx4.calls.rotate}（填充 1 次 + 描边 1 次；未旋转时应为 0）`,
  )

  handle.dispose()
  h2.dispose()
  h3.dispose()
}

// ─────────────────────────────────────────────────────────────────
async function main() {
  cameraMath()
  lodTiers()
  sceneBuilding()
  rendererBatching()

  console.log('RESULTS:', JSON.stringify(results, null, 2))
  console.log(failed === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed})`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  check('no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  console.log('RESULTS:', JSON.stringify(results, null, 2))
  console.log(`RESULT: FAIL (${failed})`)
  process.exit(1)
})
