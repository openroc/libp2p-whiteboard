/**
 * M2 性能烟测（Node 侧，1 万元素）。
 *
 * 目标：把「1 万元素能不能 60fps」这个 M2 的核心风险，拆成**可离线回归**的几项：
 *   1. 文档规模：能生成 1 万元素的 Y.Doc 并建立空间索引；
 *   2. 剔除有效：视口只画出可见的少数元素（不是把 1 万个全画出来）；
 *   3. 索引有效：走 R-Tree 的场景构建明显快于全量遍历（这正是 §10.1 的设计前提）；
 *   4. 批绘制有效：1 万元素同一样式 → fill/stroke 调用次数是**样式组数**，不是元素数；
 *   5. 单帧 CPU 耗时在预算内（≤16.7ms 即具备 60fps 能力）。
 *
 * ⚠️ 本脚本的「渲染耗时」用的是**假 2D 上下文**（没有真实的 GPU/光栅化），
 *   所以它衡量的是 **JS 侧的场景构建 + 绘制指令下发**成本，
 *   不是真 Chrome 的端到端帧率。真帧率由 tools/browser/render-smoke.html 用 rAF 实测。
 *
 * 运行：npm run smoke:m2p
 */
import * as Y from 'yjs'
import { createDoc, stylesMap, SpatialIndex, attachElementIndex } from '@libp2p-whiteboard/core'
import { buildScene, WhiteboardRenderer, createCamera, countLive } from '@libp2p-whiteboard/render'
import { generateGrid } from '../shared/elements-fixture.mjs'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

const COUNT = 10000
const CANVAS_W = 1200
const CANVAS_H = 800

function now() {
  return performance.now()
}

function median(arr) {
  if (arr.length === 0) return 0
  const s = [...arr].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** 写一个样式 */
function writeStyle(doc, id, extra = {}) {
  const styles = stylesMap(doc)
  const ymap = new Y.Map()
  ymap.set('id', id)
  ymap.set('stroke', '#111111')
  ymap.set('fill', '#dddddd')
  ymap.set('strokeWidth', 1)
  ymap.set('opacity', 1)
  for (const [k, v] of Object.entries(extra)) ymap.set(k, v)
  styles.set(id, ymap)
}

/** 假 2D 上下文：只统计调用次数，不真的光栅化 */
function makeMockCtx() {
  const calls = { fill: 0, stroke: 0, fillText: 0, fillRect: 0, rect: 0, beginPath: 0 }
  return {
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
    save: () => {},
    restore: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    beginPath: () => { calls.beginPath++ },
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    rect: () => { calls.rect++ },
    ellipse: () => {},
    arc: () => {},
    fill: () => { calls.fill++ },
    stroke: () => { calls.stroke++ },
    fillRect: () => { calls.fillRect++ },
    fillText: () => { calls.fillText++ },
    measureText: () => ({ width: 10 }),
    setLineDash: () => {},
    clearRect: () => {},
  }
}

/**
 * 二分找出让「可见元素数」最接近 target 的缩放倍率。
 *
 * visible 随 scale 增大而**减少**（画得越大，视野里装得越少）：
 *   visible(mid) > target → 需要**更大**的 scale → 下界抬到 mid
 *   visible(mid) ≤ target → 需要**更小**的 scale → 上界压到 mid
 */
function findScaleForVisible(doc, index, target) {
  let lo = 0.02
  let hi = 8
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    const scene = buildScene(doc, index, createCamera(0, 0, mid), CANVAS_W, CANVAS_H)
    if (scene.stats.visible > target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

function main() {
  // ── 1. 造 1 万元素的文档 ─────────────────────────────────────────
  const doc = createDoc()
  writeStyle(doc, 's1', { stroke: '#3355ff', fill: '#aabbff' })
  writeStyle(doc, 's2', { stroke: '#ff5533', fill: '#ffbbaa' })
  writeStyle(doc, 's3', { stroke: '#22aa55', fill: '#bbffdd' })

  const t0 = now()
  const grid = generateGrid(doc, COUNT, { cols: 100, pitch: 50, size: 40, styleIds: ['s1', 's2', 's3'] })
  const docBuildMs = now() - t0

  check(
    'fixture-grid-size',
    grid.width === 5000 && grid.height === 5000,
    `世界 ${grid.width}x${grid.height}`,
  )
  check(
    'fixture-element-count',
    countLive(doc) === COUNT,
    `countLive=${countLive(doc)}`,
  )
  check('fixture-doc-build-under-budget', docBuildMs < 5000, `${docBuildMs.toFixed(1)}ms`)

  // ── 2. 建立空间索引 ─────────────────────────────────────────────
  const index = new SpatialIndex()
  const t1 = now()
  const handle = attachElementIndex(doc, index)
  const indexBuildMs = now() - t1

  check('index-size-matches-doc', index.size === COUNT, `index.size=${index.size}`)
  check('perf-index-build-under-budget', indexBuildMs < 3000, `${indexBuildMs.toFixed(1)}ms`)

  // ── 3. 场景 A：视口只可见约 500 个 ─────────────────────────────
  const scaleA = findScaleForVisible(doc, index, 500)
  const camA = createCamera(0, 0, scaleA)
  const sceneA = buildScene(doc, index, camA, CANVAS_W, CANVAS_H)

  check(
    'perf-scene-a-visible-near-500',
    sceneA.stats.visible >= 200 && sceneA.stats.visible <= 1200,
    `scale=${scaleA.toFixed(4)} visible=${sceneA.stats.visible} total=${sceneA.stats.total}`,
  )
  check(
    'perf-culling-works',
    sceneA.stats.visible < sceneA.stats.total / 10,
    `可见 ${sceneA.stats.visible} / 总数 ${sceneA.stats.total}`,
  )

  // ── 4. 索引 vs 全量遍历 ─────────────────────────────────────────
  const N = 30
  const withIndex = []
  const withoutIndex = []
  for (let i = 0; i < N; i++) {
    let t = now()
    buildScene(doc, index, camA, CANVAS_W, CANVAS_H)
    withIndex.push(now() - t)

    t = now()
    buildScene(doc, null, camA, CANVAS_W, CANVAS_H)
    withoutIndex.push(now() - t)
  }
  const medWith = median(withIndex)
  const medWithout = median(withoutIndex)

  check('perf-scene-with-index-under-budget', medWith < 20, `中位 ${medWith.toFixed(2)}ms`)
  check(
    'perf-index-is-faster-than-scan',
    medWithout > medWith * 1.5,
    `有索引 ${medWith.toFixed(2)}ms vs 全量 ${medWithout.toFixed(2)}ms（${(medWithout / medWith).toFixed(1)}×）`,
  )

  // ── 5. 批绘制：1 万元素不应该变成 1 万次 fill ───────────────────
  const ctxA = makeMockCtx()
  const t2 = now()
  const statsA = new WhiteboardRenderer(ctxA).render(sceneA, {
    canvasWidth: CANVAS_W,
    canvasHeight: CANVAS_H,
  })
  const renderMsA = now() - t2

  // 3 种样式 → 3 组 × (1 次 fill + 1 次 stroke) = 6
  check(
    'perf-renderer-batches-by-style',
    statsA.drawCalls === 6,
    `drawCalls=${statsA.drawCalls}（逐个画会是 ${sceneA.elements.length * 2}）`,
  )
  check('perf-render-under-budget', renderMsA < 200, `${renderMsA.toFixed(2)}ms`)

  // 场景 A 的**完整帧成本** = 场景构建 + 绘制指令下发。
  // §10.4 的 60fps 目标就是针对「1 万元素 / 视口 500 可见」这个场景提的，
  // 所以这条才是真正对应设计目标的口径。
  const frameA = []
  const ctxA2 = makeMockCtx()
  const rendererA = new WhiteboardRenderer(ctxA2)
  for (let i = 0; i < N; i++) {
    const t = now()
    const s = buildScene(doc, index, camA, CANVAS_W, CANVAS_H)
    rendererA.render(s, { canvasWidth: CANVAS_W, canvasHeight: CANVAS_H })
    frameA.push(now() - t)
  }
  const medFrameA = median(frameA)
  check(
    'perf-scene-a-frame-within-60fps-budget',
    medFrameA < 16.7,
    `场景 A 单帧 ${medFrameA.toFixed(2)}ms（60fps 预算 16.7ms）`,
  )
  check(
    'perf-stats-total-lazy-but-correct',
    sceneA.stats.total === COUNT,
    `stats.total=${sceneA.stats.total}（走 index.size，O(1)）`,
  )

  // ── 6. 场景 B：1 万元素全部可见（最坏情况） ─────────────────────
  const scaleB = 0.2
  const camB = createCamera(0, 0, scaleB)
  const sceneB = buildScene(doc, index, camB, CANVAS_W, CANVAS_H)
  check(
    'perf-scene-b-shows-all',
    sceneB.stats.visible === COUNT,
    `scale=${scaleB} visible=${sceneB.stats.visible}`,
  )

  const ctxB = makeMockCtx()
  const t3 = now()
  const statsB = new WhiteboardRenderer(ctxB).render(sceneB, {
    canvasWidth: CANVAS_W,
    canvasHeight: CANVAS_H,
  })
  const renderMsB = now() - t3

  check(
    'perf-scene-b-batches-by-style',
    statsB.drawCalls === 6,
    `drawCalls=${statsB.drawCalls}（逐个画会是 ${COUNT * 2}）`,
  )

  // 场景 B 的完整帧成本（构建 + 绘制）：全部 1 万个元素都要画，是最坏情况。
  // 注意 §10.4 的 60fps 目标**只针对**「视口 500 可见」，全量可见不在目标内，
  // 这里用 30fps（33.4ms）作底线断言，60fps 达标与否单独如实报告。
  const frameB = []
  const ctxB2 = makeMockCtx()
  const rendererB = new WhiteboardRenderer(ctxB2)
  for (let i = 0; i < 10; i++) {
    const t = now()
    const s = buildScene(doc, index, camB, CANVAS_W, CANVAS_H)
    rendererB.render(s, { canvasWidth: CANVAS_W, canvasHeight: CANVAS_H })
    frameB.push(now() - t)
  }
  const medFrameB = median(frameB)
  check(
    'perf-scene-b-frame-within-30fps-budget',
    medFrameB < 33.4,
    `场景 B 单帧 ${medFrameB.toFixed(2)}ms（30fps 底线 33.4ms）`,
  )
  const sceneBMatches60fps = medFrameB < 16.7

  // ── 7. 相机移动后仍要正确剔除（索引随视口变化） ──────────────────
  const camMoved = createCamera(2400, 2400, scaleA)
  const sceneMoved = buildScene(doc, index, camMoved, CANVAS_W, CANVAS_H)
  check(
    'perf-scene-follows-camera',
    sceneMoved.stats.visible > 0 &&
      sceneMoved.stats.visible < sceneA.stats.total,
    `移动后可见 ${sceneMoved.stats.visible}`,
  )
  check(
    'perf-scene-moved-differs',
    sceneMoved.elements[0]?.id !== sceneA.elements[0]?.id,
    `首位元素 ${sceneA.elements[0]?.id} → ${sceneMoved.elements[0]?.id}`,
  )

  handle.dispose()

  console.log('RESULTS:', JSON.stringify(results, null, 2))
  console.log(
    'PERF:',
    JSON.stringify(
      {
        docBuildMs: +docBuildMs.toFixed(2),
        indexBuildMs: +indexBuildMs.toFixed(2),
        sceneA: {
          scale: +scaleA.toFixed(4),
          visible: sceneA.stats.visible,
          buildMs: +medWith.toFixed(3),
          renderMs: +renderMsA.toFixed(3),
          frameMs: +medFrameA.toFixed(3),
          meets60fps: medFrameA < 16.7,
          drawCalls: statsA.drawCalls,
        },
        sceneNoIndexBuildMs: +medWithout.toFixed(3),
        sceneB: {
          scale: scaleB,
          visible: sceneB.stats.visible,
          renderMs: +renderMsB.toFixed(3),
          frameMs: +medFrameB.toFixed(3),
          meets60fps: sceneBMatches60fps,
          drawCalls: statsB.drawCalls,
        },
      },
      null,
      2,
    ),
  )
  console.log(failed === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed})`)
  process.exit(failed === 0 ? 0 : 1)
}

main()
