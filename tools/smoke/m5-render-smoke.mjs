/**
 * M5 渲染层烟测（纯逻辑 + 假画布）。
 *
 * 覆盖三块 M5 新增能力：
 *   1. **命中测试**（hit-test.ts）：点选 / 框选 / 旋转元素 / 线与路径容差 / z 序；
 *   2. **增量渲染**（renderer.ts 的 dirty）：只清脏区、只画相交元素、裁剪、背景；
 *   3. **抗锯齿**（renderer.ts 的 antialias / smoothPaths）：连接样式与路径平滑；
 *   4. **离屏缓存**（offscreen.ts）：命中缓存走位图搬运、超界重建、脏区更新。
 *
 * 不涉及真浏览器帧率（那部分在 tools/browser/render-m5.html）。
 *
 * 运行：npm run smoke:m5
 */
import * as Y from 'yjs'
import {
  createDoc,
  writeElement,
  stylesMap,
  SpatialIndex,
  attachElementIndex,
} from '@libp2p-whiteboard/core'
import {
  createCamera,
  buildScene,
  WhiteboardRenderer,
  OffscreenLayer,
  hitTest,
  hitTestAll,
  boxSelect,
  elementHit,
  toLocalPoint,
  distanceToSegment,
  distanceToPolyline,
  DEFAULT_HIT_TOLERANCE_PX,
} from '@libp2p-whiteboard/render'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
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

/** 假 2D 上下文：记录所有被调用的操作 */
function makeMockCtx() {
  const calls = {
    fill: 0,
    stroke: 0,
    fillText: 0,
    fillRect: 0,
    rect: 0,
    rotate: 0,
    beginPath: 0,
    save: 0,
    restore: 0,
    clip: 0,
    quadraticCurveTo: 0,
    clearRect: 0,
    drawImage: 0,
    lineTo: 0,
  }
  const clearRects = []
  const drawImages = []
  const rectCalls = []
  const ctx = {
    calls,
    clearRects,
    drawImages,
    rectCalls,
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
    save: () => {
      calls.save++
    },
    restore: () => {
      calls.restore++
    },
    translate: () => {},
    scale: () => {},
    rotate: () => {
      calls.rotate++
    },
    beginPath: () => {
      calls.beginPath++
    },
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {
      calls.lineTo++
    },
    rect: (x, y, w, h) => {
      calls.rect++
      rectCalls.push({ x, y, w, h })
    },
    ellipse: () => {},
    arc: () => {},
    quadraticCurveTo: () => {
      calls.quadraticCurveTo++
    },
    clip: () => {
      calls.clip++
    },
    fill: () => {
      calls.fill++
    },
    stroke: () => {
      calls.stroke++
    },
    fillRect: () => {
      calls.fillRect++
    },
    fillText: () => {
      calls.fillText++
    },
    measureText: () => ({ width: 0 }),
    clearRect: (x, y, w, h) => {
      calls.clearRect++
      clearRects.push({ x, y, w, h })
    },
    drawImage: (...args) => {
      calls.drawImage++
      drawImages.push(args)
    },
  }
  return ctx
}

/** 假离屏画布 */
function makeFakeCanvas() {
  const ctx = makeMockCtx()
  return {
    width: 0,
    height: 0,
    getContext: () => ctx,
    ctx,
  }
}

// ─────────────────────────────────────────────────────────────────
// 第 1 组：命中测试
// ─────────────────────────────────────────────────────────────────
function hitTestBasics() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  writeElement(doc, el('r1', { x: 0, y: 0, w: 100, h: 50, z: 1 }))
  writeElement(doc, el('r2', { x: 200, y: 0, w: 100, h: 50, z: 2 }))

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })

  const hit = hitTest(scene, { x: 50, y: 25 })
  check('hit-test-rect-inside', hit?.id === 'r1', `hit=${hit?.id}`)
  check('hit-test-rect-outside', hitTest(scene, { x: 500, y: 400 }) === null, '应为 null')

  // z 序：重叠时取 z 最大的
  const doc2 = createDoc()
  const index2 = new SpatialIndex()
  const h2 = attachElementIndex(doc2, index2)
  writeElement(doc2, el('low', { x: 0, y: 0, w: 100, h: 100, z: 1 }))
  writeElement(doc2, el('high', { x: 10, y: 10, w: 100, h: 100, z: 9 }))
  const scene2 = buildScene(doc2, index2, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })
  const top = hitTest(scene2, { x: 50, y: 50 })
  check('hit-test-returns-topmost-by-z', top?.id === 'high', `hit=${top?.id}（期望 high）`)

  const all = hitTestAll(scene2, { x: 50, y: 50 })
  check(
    'hit-test-all-returns-both-descending-z',
    all.length === 2 && all[0].id === 'high' && all[1].id === 'low',
    `all=${all.map((e) => e.id).join(',')}`,
  )

  const onlyRect = hitTestAll(scene2, { x: 50, y: 50 }, { includeTypes: ['rect'] })
  check(
    'hit-test-all-filters-by-type',
    onlyRect.length === 2,
    `onlyRect=${onlyRect.length}`,
  )

  const excluded = hitTestAll(scene2, { x: 50, y: 50 }, { excludeTypes: ['rect'] })
  check('hit-test-all-excludes-by-type', excluded.length === 0, `excluded=${excluded.length}`)

  handle.dispose()
  h2.dispose()
}

function hitTestShapes() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  // 椭圆：中心在 (50,50)，半径 50×25
  writeElement(doc, el('e1', { type: 'ellipse', x: 0, y: 25, w: 100, h: 50, z: 1 }))
  // 线：从 (0,0) 到 (100,0)
  writeElement(doc, el('l1', { type: 'line', x: 0, y: 200, w: 100, h: 0, z: 1 }))
  // 折线：绝对世界坐标 (0,300)→(50,350)→(100,300)
  // ⚠️ 约定：path 的 points 是**绝对世界坐标**（渲染层直接 moveTo/lineTo），
  //   元素的 x/y/w/h 只是它的包围盒描述（与 §10.1 的空间索引口径一致）。
  const p = el('p1', { type: 'path', x: 0, y: 300, w: 100, h: 50, z: 1 })
  p.points = new Y.Array()
  // ⚠️ Y.Array 的批量插入要用 insert(index, content[])；
  //   push([...]) 是把整个数组当成**一个元素**塞进去（实测踩过）。
  p.points.insert(0, [0, 300, 50, 350, 100, 300])
  writeElement(doc, p)

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })

  check('hit-test-ellipse-center', hitTest(scene, { x: 50, y: 50 })?.id === 'e1', '中心应命中椭圆')
  check(
    'hit-test-ellipse-corner-outside',
    hitTest(scene, { x: 95, y: 30 }) === null,
    '椭圆外接矩形角上不应命中（形状判定而非 bbox 判定）',
  )

  // 线的容差：屏幕 3px 内命中，20px 外不命中
  check(
    'hit-test-line-within-tolerance',
    hitTest(scene, { x: 50, y: 203 })?.id === 'l1',
    `命中=${hitTest(scene, { x: 50, y: 203 })?.id}`,
  )
  check(
    'hit-test-line-outside-tolerance',
    hitTest(scene, { x: 50, y: 230 }) === null,
    `命中=${hitTest(scene, { x: 50, y: 230 })?.id}（容差 ${DEFAULT_HIT_TOLERANCE_PX}px）`,
  )

  check(
    'hit-test-path-on-vertex',
    hitTest(scene, { x: 50, y: 350 })?.id === 'p1',
    `命中=${hitTest(scene, { x: 50, y: 350 })?.id}`,
  )
  check(
    'hit-test-path-far-away',
    hitTest(scene, { x: 50, y: 380 }) === null,
    `命中=${hitTest(scene, { x: 50, y: 380 })?.id}`,
  )

  // 容差随缩放换算：scale=0.1 时，屏幕 6px = 世界 60 单位
  const sceneSmall = buildScene(doc, index, createCamera(0, 0, 0.1), 800, 600, {
    marginRatio: 0,
  })
  const hitSmall = hitTest(sceneSmall, { x: 5, y: 170 })
  check(
    'hit-test-tolerance-scales-with-zoom',
    hitSmall?.id === 'l1',
    `缩放 0.1 时世界容差 60 单位，离线 30 单位应命中，实际命中=${hitSmall?.id}`,
  )

  handle.dispose()
}

function hitTestRotation() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  // 20×10 的方块绕中心 (10,5) 旋转 90° → 实际占据 x 5..15 / y 0..10
  writeElement(doc, el('rot', { x: 0, y: 0, w: 20, h: 10, rotation: Math.PI / 2, z: 1 }))

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 200, 200, { marginRatio: 0 })

  // 旋转 90° 后图形中心 (10,5) 仍在中心
  const onRotated = hitTest(scene, { x: 10, y: 5 })
  check(
    'hit-test-rotated-element-uses-rotated-shape',
    onRotated?.id === 'rot',
    `命中=${onRotated?.id}（旋转后中心点应在图形内）`,
  )

  // 原 bbox 的左上角 (1,1) 旋转后已空出（该点只在**未旋转**的 bbox 里）
  const offRotated = hitTest(scene, { x: 1, y: 1 })
  check(
    'hit-test-rotated-element-excludes-old-corner',
    offRotated === null,
    `命中=${offRotated?.id}（旋转 90° 后原左上角已空出）`,
  )

  // 逆变换正确性
  const local = toLocalPoint({ x: 0, y: 0, w: 20, h: 10, rotation: Math.PI / 2 }, { x: 10, y: 5 })
  check(
    'hit-test-local-point-inverts-rotation',
    Math.abs(local.x - 10) < 1e-9 && Math.abs(local.y - 5) < 1e-9,
    `local=(${local.x.toFixed(4)},${local.y.toFixed(4)})`,
  )

  const direct = elementHit(scene.elements[0], { x: 5, y: 0.5 })
  check('hit-test-element-hit-direct', direct === true, `elementHit=${direct}`)

  handle.dispose()
}

function hitTestBoxSelect() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  writeElement(doc, el('a', { x: 0, y: 0, w: 50, h: 50, z: 1 }))
  writeElement(doc, el('b', { x: 100, y: 100, w: 50, h: 50, z: 2 }))
  writeElement(doc, el('c', { x: 400, y: 400, w: 50, h: 50, z: 3 }))

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })

  const sel = boxSelect(scene, { x: 0, y: 0, w: 120, h: 120 })
  check(
    'box-select-returns-intersecting',
    sel.length === 2 && sel.map((e) => e.id).sort().join(',') === 'a,b',
    `sel=${sel.map((e) => e.id).join(',')}`,
  )

  // 「相交即选中」：框只压住元素一角也要选中
  const partial = boxSelect(scene, { x: 40, y: 40, w: 20, h: 20 })
  check(
    'box-select-partial-overlap-counts',
    partial.length === 1 && partial[0].id === 'a',
    `partial=${partial.map((e) => e.id).join(',')}`,
  )

  const none = boxSelect(scene, { x: 200, y: 200, w: 10, h: 10 })
  check('box-select-empty-region', none.length === 0, `none=${none.length}`)

  // 几何原语
  check(
    'geometry-distance-to-segment',
    Math.abs(distanceToSegment(5, 3, 0, 0, 10, 0) - 3) < 1e-9,
    `dist=${distanceToSegment(5, 3, 0, 0, 10, 0)}`,
  )
  check(
    'geometry-distance-to-polyline',
    Math.abs(distanceToPolyline(5, 3, [0, 0, 10, 0]) - 3) < 1e-9,
    `dist=${distanceToPolyline(5, 3, [0, 0, 10, 0])}`,
  )

  handle.dispose()
}

// ─────────────────────────────────────────────────────────────────
// 第 2 组：脏区增量渲染
// ─────────────────────────────────────────────────────────────────
function dirtyRender() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  writeElement(doc, el('a', { x: 0, y: 0, w: 50, h: 50, z: 1 }))
  writeElement(doc, el('b', { x: 200, y: 0, w: 50, h: 50, z: 2 }))
  writeElement(doc, el('c', { x: 400, y: 0, w: 50, h: 50, z: 3 }))

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })

  // 全量
  const ctxFull = makeMockCtx()
  const statsFull = new WhiteboardRenderer(ctxFull).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
  })
  check(
    'dirty-off-clears-whole-canvas',
    ctxFull.calls.clearRect === 1 &&
      ctxFull.clearRects[0].w === 800 &&
      ctxFull.clearRects[0].h === 600,
    `clearRect=${JSON.stringify(ctxFull.clearRects[0])}`,
  )
  check(
    'dirty-off-draws-all-elements',
    statsFull.elements === 3 && statsFull.skipped === 0,
    `elements=${statsFull.elements} skipped=${statsFull.skipped}`,
  )
  check('dirty-off-no-clip', ctxFull.calls.clip === 0, `clip=${ctxFull.calls.clip}`)

  // 脏区：只覆盖 a
  const ctxDirty = makeMockCtx()
  const statsDirty = new WhiteboardRenderer(ctxDirty).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    dirty: { x: 0, y: 0, w: 100, h: 100 },
  })
  check(
    'dirty-clears-only-dirty-rect',
    ctxDirty.calls.clearRect === 1 &&
      ctxDirty.clearRects[0].x === 0 &&
      ctxDirty.clearRects[0].w === 100,
    `clearRect=${JSON.stringify(ctxDirty.clearRects[0])}`,
  )
  check(
    'dirty-draws-only-intersecting-elements',
    statsDirty.elements === 1 && statsDirty.skipped === 2,
    `elements=${statsDirty.elements} skipped=${statsDirty.skipped}`,
  )
  check('dirty-clips-to-region', ctxDirty.calls.clip === 1, `clip=${ctxDirty.calls.clip}`)
  check('dirty-flag-in-stats', statsDirty.dirty === true, `dirty=${statsDirty.dirty}`)

  // 背景只补脏区
  const ctxBg = makeMockCtx()
  new WhiteboardRenderer(ctxBg).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    background: '#ffffff',
    dirty: { x: 10, y: 20, w: 30, h: 40 },
  })
  check(
    'dirty-background-fills-only-dirty',
    ctxBg.calls.fillRect === 1,
    `fillRect=${ctxBg.calls.fillRect}`,
  )

  // 脏区外的元素不产生绘制调用：记录 rect 参数，只应出现脏区内那个元素
  const ctxSkip = makeMockCtx()
  new WhiteboardRenderer(ctxSkip).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    dirty: { x: 0, y: 0, w: 100, h: 100 },
  })
  const drawnRects = ctxSkip.rectCalls.filter((r) => r.w !== 100 || r.h !== 100)
  check(
    'dirty-skips-off-region-elements',
    drawnRects.length === 2 &&
      drawnRects.every((r) => r.x === 0 && r.y === 0 && r.w === 50 && r.h === 50),
    `画出的矩形=${JSON.stringify(drawnRects)}（应为元素 a 的 fill/stroke 两趟）`,
  )

  // save/restore 必须配平（脏区裁剪多一层 save）
  check(
    'dirty-save-restore-balanced',
    ctxDirty.calls.save === ctxDirty.calls.restore,
    `save=${ctxDirty.calls.save} restore=${ctxDirty.calls.restore}`,
  )

  handle.dispose()
}

// ─────────────────────────────────────────────────────────────────
// 第 3 组：抗锯齿
// ─────────────────────────────────────────────────────────────────
function antialias() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)
  writeElement(doc, el('a', { x: 0, y: 0, w: 50, h: 50, z: 1 }))

  const p = el('path', { type: 'path', x: 0, y: 100, w: 100, h: 50, z: 1 })
  p.points = new Y.Array()
  p.points.push([0, 0, 50, 50, 100, 0])
  writeElement(doc, p)

  const scene = buildScene(doc, index, createCamera(0, 0, 1), 800, 600, { marginRatio: 0 })

  const ctxAa = makeMockCtx()
  new WhiteboardRenderer(ctxAa).render(scene, { canvasWidth: 800, canvasHeight: 600 })
  check(
    'antialias-default-on-uses-round-join',
    ctxAa.lineJoin === 'round' && ctxAa.lineCap === 'round',
    `lineJoin=${ctxAa.lineJoin} lineCap=${ctxAa.lineCap}`,
  )
  check(
    'antialias-default-on-enables-image-smoothing',
    ctxAa.imageSmoothingEnabled === true,
    `imageSmoothingEnabled=${ctxAa.imageSmoothingEnabled}`,
  )

  const ctxNo = makeMockCtx()
  new WhiteboardRenderer(ctxNo).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    antialias: false,
  })
  check(
    'antialias-off-keeps-miter-join',
    ctxNo.lineJoin === 'miter',
    `lineJoin=${ctxNo.lineJoin}`,
  )

  // v2.4：路径平滑**默认开**（与抗锯齿口径对齐）——不传 = 平滑。
  const ctxSmooth = makeMockCtx()
  new WhiteboardRenderer(ctxSmooth).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    smoothPaths: true,
  })
  check(
    'smooth-paths-explicit-true-uses-quadratic-curve',
    ctxSmooth.calls.quadraticCurveTo > 0,
    `quadraticCurveTo=${ctxSmooth.calls.quadraticCurveTo}`,
  )

  const ctxDefault = makeMockCtx()
  new WhiteboardRenderer(ctxDefault).render(scene, { canvasWidth: 800, canvasHeight: 600 })
  check(
    'smooth-paths-default-uses-quadratic-curve',
    ctxDefault.calls.quadraticCurveTo > 0,
    `quadraticCurveTo=${ctxDefault.calls.quadraticCurveTo}（默认应走平滑）`,
  )

  // 要原始折线（尖角）必须**显式**关掉
  const ctxPlain = makeMockCtx()
  new WhiteboardRenderer(ctxPlain).render(scene, {
    canvasWidth: 800,
    canvasHeight: 600,
    smoothPaths: false,
  })
  check(
    'smooth-paths-explicit-false-uses-straight-lines',
    ctxPlain.calls.quadraticCurveTo === 0 && ctxPlain.calls.lineTo > 0,
    `quadraticCurveTo=${ctxPlain.calls.quadraticCurveTo} lineTo=${ctxPlain.calls.lineTo}`,
  )

  handle.dispose()
}

// ─────────────────────────────────────────────────────────────────
// 第 4 组：离屏缓存
// ─────────────────────────────────────────────────────────────────
function offscreenCache() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)
  for (let i = 0; i < 30; i++) {
    writeElement(doc, el(`e${i}`, { x: i * 40, y: 0, w: 30, h: 30, z: 1 }))
  }

  const target = makeMockCtx()
  const canvas = makeFakeCanvas()
  const layer = new OffscreenLayer(target, {
    createCanvas: (w, h) => {
      const c = makeFakeCanvas()
      c.width = w
      c.height = h
      return c
    },
  })

  const W = 800
  const H = 600
  const cam0 = createCamera(0, 0, 1)
  const scene0 = buildScene(doc, index, cam0, W, H)

  const s1 = layer.render(scene0, { canvasWidth: W, canvasHeight: H })
  check('offscreen-first-frame-rebuilds', s1.rebuilds === 1 && s1.blitted === false, `rebuilds=${s1.rebuilds} blitted=${s1.blitted}`)
  check('offscreen-first-frame-blits-bitmap', target.calls.drawImage === 1, `drawImage=${target.calls.drawImage}`)

  // 小幅平移：仍落在缓存区域内 → 纯 blit，不重建
  const cam1 = createCamera(20, 0, 1)
  const scene1 = buildScene(doc, index, cam1, W, H)
  const s2 = layer.render(scene1, { canvasWidth: W, canvasHeight: H })
  check(
    'offscreen-small-pan-reuses-cache',
    s2.rebuilds === 1 && s2.blits === 1 && s2.blitted === true,
    `rebuilds=${s2.rebuilds} blits=${s2.blits} blitted=${s2.blitted}`,
  )

  // 平移超出缓存区域 → 重建
  const cam2 = createCamera(2000, 0, 1)
  const scene2 = buildScene(doc, index, cam2, W, H)
  const s3 = layer.render(scene2, { canvasWidth: W, canvasHeight: H })
  check(
    'offscreen-pan-out-of-range-rebuilds',
    s3.rebuilds === 2,
    `rebuilds=${s3.rebuilds}`,
  )

  // 缩放变化 → 重建
  const cam3 = createCamera(2000, 0, 0.5)
  const scene3 = buildScene(doc, index, cam3, W, H)
  const s4 = layer.render(scene3, { canvasWidth: W, canvasHeight: H })
  check('offscreen-zoom-change-rebuilds', s4.rebuilds === 3, `rebuilds=${s4.rebuilds}`)

  // 脏区更新：相机不动 → 只更新脏区，不重建
  const before = layer.stats.rebuilds
  const s5 = layer.render(scene3, {
    canvasWidth: W,
    canvasHeight: H,
    dirty: { x: 10, y: 10, w: 50, h: 50 },
  })
  check(
    'offscreen-dirty-update-does-not-rebuild',
    layer.stats.rebuilds === before,
    `rebuilds=${layer.stats.rebuilds}`,
  )
  check(
    'offscreen-dirty-update-still-blits',
    s5.blitted === true && target.calls.drawImage === 5,
    `blitted=${s5.blitted} drawImage=${target.calls.drawImage}`,
  )

  // blit 的源矩形：可见区域在缓存中的位置（scale=0.5，dpr=1）
  // drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh)
  const last = target.drawImages[target.drawImages.length - 1]
  check(
    'offscreen-blit-source-rect-matches-viewport',
    last &&
      last.length === 9 &&
      last[1] === 200 &&
      last[2] === 150 &&
      last[3] === 800 &&
      last[4] === 600 &&
      last[5] === 0 &&
      last[6] === 0 &&
      last[7] === 800 &&
      last[8] === 600,
    `drawImage 参数=${JSON.stringify(last?.slice(1))}（期望 200,150,800,600 → 0,0,800,600）`,
  )

  // invalidate → 下次重建
  layer.invalidate()
  const s6 = layer.render(scene3, { canvasWidth: W, canvasHeight: H })
  check('offscreen-invalidate-forces-rebuild', s6.rebuilds === before + 1, `rebuilds=${s6.rebuilds}`)

  // 不支持 drawImage 的上下文 → 明确报错
  const bare = makeMockCtx()
  delete bare.drawImage
  const layer2 = new OffscreenLayer(bare, { createCanvas: (w, h) => makeFakeCanvas() })
  let threw = false
  try {
    layer2.render(scene0, { canvasWidth: W, canvasHeight: H })
  } catch (err) {
    threw = /drawImage/.test(String(err && err.message ? err.message : err))
  }
  check('offscreen-requires-drawimage', threw, threw ? '已抛出明确错误' : '未抛错')

  handle.dispose()
}

// ─────────────────────────────────────────────────────────────────
hitTestBasics()
hitTestShapes()
hitTestRotation()
hitTestBoxSelect()
dirtyRender()
antialias()
offscreenCache()

const summary = failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed})`
console.log(JSON.stringify({ results, summary }, null, 2))
console.log(summary)
process.exitCode = failed === 0 ? 0 : 1
