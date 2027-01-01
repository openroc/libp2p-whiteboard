/**
 * M18 烟测：笔画（path）拖动时**墨迹跟着走**。
 *
 * 缺陷背景（M18 用户报：「使用笔画画的图形选择后移动，笔画没有跟着移动」）：
 *   path 的 `points` 是**绝对世界坐标**（渲染层 `renderer.ts` 直接拿它画，
 *   命中测试 `hit-test.ts` 也按它算），而拖拽只改 `x/y/w/h` —— 于是
 *   「包围盒动了、墨迹没动」，两者对不上。
 *
 * 本测覆盖的修复（点集与包围盒一起平移）：
 *   1. `translatePoints`：点集按 (dx,dy) 平移（残缺的一对被忽略）；
 *   2. `geometryOf`：path 的几何带上点集（非 path 不带）；
 *   3. `pointerMove` 拖拽预览：预览里的点集已平移；
 *   4. `pointerUp`：补丁带平移后的点集；
 *   5. `applyElementPatches`：点集写回文档，包围盒同步更新；
 *   6. **撤销/重做**：一步撤销把点集**一起**还原（不是只还原 bbox）；
 *   7. **pathPointsStats 不漂移**：整体替换 points 数组后点数统计不变；
 *   8. **非 path 元素不受影响**：rect 拖动不产生 points 字段；
 *   9. **多选**：path + rect 一起拖 → 一次事务 → 一步撤销；
 *   10. **跨节点同步**：对端收到平移后的点集；
 *   11. **改尺寸不缩放墨迹**（已知限制，v1 不做）：resize 补丁**不带** points，
 *       不会误改墨迹。
 *
 * 运行：npm run smoke:m16
 */
import * as Y from 'yjs'
import {
  createDoc,
  writeElement,
  readElement,
  elementsMap,
  createUndoController,
  pathPointsStats,
} from '@libp2p-whiteboard/core'
import {
  buildScene,
  createCamera,
  createEditorState,
  pointerDown,
  pointerMove,
  pointerUp,
  geometryOf,
  translatePoints,
} from '@libp2p-whiteboard/render'
import { applyElementPatches } from '@libp2p-whiteboard/app/dist/editor.js'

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

/** 读元素几何 */
function geo(doc, id) {
  const ymap = elementsMap(doc).get(id)
  const e = ymap ? readElement(ymap) : null
  return e ? { x: e.x, y: e.y, w: e.w, h: e.h, version: e.version } : null
}

/** 读元素的点集（文档里的真实形态） */
function pts(doc, id) {
  const ymap = elementsMap(doc).get(id)
  const p = ymap?.get('points')
  return p && p.toArray ? Array.from(p.toArray()) : null
}

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps
const sameArr = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => near(v, b[i]))

function buildSceneFor(doc) {
  return buildScene(doc, null, createCamera(0, 0, 1), 1200, 800)
}

// ─────────────────────────────────────────────────────────────────
// 1. translatePoints / geometryOf（纯函数）
// ─────────────────────────────────────────────────────────────────
function pureHelpers() {
  check(
    'translate-points-offsets-both-axes',
    sameArr(translatePoints([0, 0, 10, 10], 5, -3), [5, -3, 15, 7]),
    JSON.stringify(translatePoints([0, 0, 10, 10], 5, -3)),
  )
  check(
    'translate-points-drops-unpaired-tail',
    sameArr(translatePoints([0, 0, 10], 1, 1), [1, 1]),
    JSON.stringify(translatePoints([0, 0, 10], 1, 1)),
  )
  check('translate-points-empty', translatePoints([], 1, 1).length === 0)

  const src = [1, 2, 3, 4]
  const g = geometryOf({ x: 10, y: 20, w: 30, h: 40, points: src })
  check('geometry-of-carries-points', sameArr(g.points, src), JSON.stringify(g.points))
  check('geometry-of-copies-points', g.points !== src, '点集必须是副本，不能共享引用')
  const g2 = geometryOf({ x: 10, y: 20, w: 30, h: 40, points: null })
  check('geometry-of-no-points-for-non-path', g2.points === undefined, JSON.stringify(g2))
}

// ─────────────────────────────────────────────────────────────────
// 2. 拖拽预览：点集跟着平移
// ─────────────────────────────────────────────────────────────────
function previewFollowsInk() {
  const doc = createDoc()
  writeElement(doc, el('p1', { type: 'path', x: 100, y: 100, w: 200, h: 50, points: [100, 100, 200, 150, 300, 100], z: 1 }))
  const scene = buildSceneFor(doc)

  const state = createEditorState()
  // 点在墨迹上（第一段的中点，且**不在** 8 个缩放手柄上）→ 命中 path
  pointerDown(state, scene, { x: 160, y: 130 })
  check('drag-hits-path', state.mode === 'drag', `mode=${state.mode}`)
  check('drag-selects-path', state.selection[0] === 'p1', JSON.stringify(state.selection))

  pointerMove(state, scene, { x: 200, y: 150 })
  const prev = state.preview.get('p1')
  check(
    'preview-bbox-translated',
    prev && near(prev.x, 140) && near(prev.y, 120),
    JSON.stringify(prev),
  )
  check(
    'preview-points-translated',
    prev && sameArr(prev.points, [140, 120, 240, 170, 340, 120]),
    JSON.stringify(prev?.points),
  )
  check(
    'preview-does-not-write-doc',
    near(geo(doc, 'p1').x, 100) && sameArr(pts(doc, 'p1'), [100, 100, 200, 150, 300, 100]),
    `doc=${JSON.stringify(geo(doc, 'p1'))} pts=${JSON.stringify(pts(doc, 'p1'))}`,
  )

  const patches = pointerUp(state, scene)
  check('pointer-up-returns-one-patch', patches.length === 1 && patches[0].id === 'p1', JSON.stringify(patches))
  check(
    'patch-carries-translated-points',
    patches[0] && sameArr(patches[0].points, [140, 120, 240, 170, 340, 120]),
    JSON.stringify(patches[0]?.points),
  )
  check(
    'patch-bbox-matches-points',
    patches[0] && near(patches[0].x, 140) && near(patches[0].y, 120),
    JSON.stringify(patches[0]),
  )

  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 3. 写回文档 + 撤销/重做（点集一起还原）
// ─────────────────────────────────────────────────────────────────
function writeAndUndo() {
  const doc = createDoc()
  writeElement(doc, el('p1', { type: 'path', x: 100, y: 100, w: 200, h: 50, points: [100, 100, 200, 150, 300, 100] }))
  const undo = createUndoController(doc)
  undo.stopCapturing()

  const statsBefore = pathPointsStats(doc)
  const applied = applyElementPatches(doc, [
    { id: 'p1', x: 140, y: 120, w: 200, h: 50, points: [140, 120, 240, 170, 340, 120] },
  ])

  check('patch-applied', applied === 1, `applied=${applied}`)
  check(
    'doc-points-moved',
    sameArr(pts(doc, 'p1'), [140, 120, 240, 170, 340, 120]),
    JSON.stringify(pts(doc, 'p1')),
  )
  const g = geo(doc, 'p1')
  check('doc-bbox-moved', near(g.x, 140) && near(g.y, 120), JSON.stringify(g))
  check('doc-version-bumped', g.version === 2, `version=${g.version}`)

  const statsAfter = pathPointsStats(doc)
  check(
    'path-points-stats-not-drifted',
    statsAfter.pathElements === statsBefore.pathElements &&
      statsAfter.totalPoints === statsBefore.totalPoints &&
      statsAfter.maxPoints === statsBefore.maxPoints,
    `before=${JSON.stringify(statsBefore)} after=${JSON.stringify(statsAfter)}`,
  )

  // 一步撤销：点集与包围盒**一起**还原
  const depth = undo.undoDepth()
  undo.undo()
  check(
    'undo-restores-points',
    sameArr(pts(doc, 'p1'), [100, 100, 200, 150, 300, 100]),
    JSON.stringify(pts(doc, 'p1')),
  )
  const g2 = geo(doc, 'p1')
  check('undo-restores-bbox', near(g2.x, 100) && near(g2.y, 100), JSON.stringify(g2))
  check('undo-single-step', depth === 1, `undoDepth=${depth}`)

  // 重做：点集再次平移
  undo.redo()
  check(
    'redo-reapplies-points',
    sameArr(pts(doc, 'p1'), [140, 120, 240, 170, 340, 120]),
    JSON.stringify(pts(doc, 'p1')),
  )
  check('redo-restores-bbox', near(geo(doc, 'p1').x, 140), JSON.stringify(geo(doc, 'p1')))

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 4. 非 path 元素不受影响（不凭空长出 points）
// ─────────────────────────────────────────────────────────────────
function nonPathUnaffected() {
  const doc = createDoc()
  writeElement(doc, el('r1', { x: 10, y: 10, w: 40, h: 40 }))
  const undo = createUndoController(doc)
  undo.stopCapturing()

  const state = createEditorState()
  const scene = buildSceneFor(doc)
  pointerDown(state, scene, { x: 20, y: 20 })
  check('rect-drag-mode', state.mode === 'drag', `mode=${state.mode}`)
  pointerMove(state, scene, { x: 60, y: 50 })
  const patches = pointerUp(state, scene)

  check('rect-patch-has-no-points', patches[0] && patches[0].points === undefined, JSON.stringify(patches[0]))
  applyElementPatches(doc, patches)
  check(
    'rect-doc-has-no-points-field',
    elementsMap(doc).get('r1').get('points') === undefined,
    String(elementsMap(doc).get('r1').get('points')),
  )
  check('rect-moved', near(geo(doc, 'r1').x, 50) && near(geo(doc, 'r1').y, 40), JSON.stringify(geo(doc, 'r1')))

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 5. 多选：path + rect 一起拖 → 一次事务 → 一步撤销
// ─────────────────────────────────────────────────────────────────
function multiSelect() {
  const doc = createDoc()
  // 笔画的包围盒与手柄位置要错开：拖拽点必须落在墨迹上、但**不能**落在
  // 8 个缩放手柄上（落在手柄上会进 resize 模式，那就不是本用例要测的了）。
  writeElement(doc, el('p1', { type: 'path', x: 110, y: 130, w: 280, h: 20, points: [110, 130, 250, 150, 390, 130], z: 2 }))
  writeElement(doc, el('r1', { x: 400, y: 300, w: 60, h: 60, z: 1 }))
  const undo = createUndoController(doc)
  undo.stopCapturing()

  const scene = buildSceneFor(doc)
  const state = createEditorState()
  // 先框选：把两个都圈进来
  pointerDown(state, scene, { x: 50, y: 50 })
  pointerMove(state, scene, { x: 500, y: 400 })
  pointerUp(state, scene)
  check('marquee-selects-both', state.selection.length === 2, JSON.stringify(state.selection))

  // (180,140) 落在第一段墨迹上，且不在任何手柄上
  pointerDown(state, scene, { x: 180, y: 140 })
  check('multi-drag-mode', state.mode === 'drag', `mode=${state.mode}`)
  pointerMove(state, scene, { x: 210, y: 150 })
  const patches = pointerUp(state, scene)
  const pPatch = patches.find((p) => p.id === 'p1')
  const rPatch = patches.find((p) => p.id === 'r1')
  check('multi-patch-count', patches.length === 2, JSON.stringify(patches))
  check('multi-path-points-translated', pPatch && sameArr(pPatch.points, [140, 140, 280, 160, 420, 140]), JSON.stringify(pPatch?.points))
  check('multi-path-bbox-translated', pPatch && near(pPatch.x, 140) && near(pPatch.y, 140), JSON.stringify(pPatch))
  check('multi-rect-has-no-points', rPatch && rPatch.points === undefined, JSON.stringify(rPatch))

  const depthBefore = undo.undoDepth()
  applyElementPatches(doc, patches)
  check('multi-move-single-undo-step', undo.undoDepth() === depthBefore + 1, `depth ${depthBefore} → ${undo.undoDepth()}`)

  undo.undo()
  check('multi-undo-restores-path-points', sameArr(pts(doc, 'p1'), [110, 130, 250, 150, 390, 130]), JSON.stringify(pts(doc, 'p1')))
  check('multi-undo-restores-rect', near(geo(doc, 'r1').x, 400) && near(geo(doc, 'r1').y, 300), JSON.stringify(geo(doc, 'r1')))

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 6. 跨节点同步：对端收到平移后的点集
// ─────────────────────────────────────────────────────────────────
function syncAcrossDocs() {
  const docA = createDoc()
  const docB = createDoc()
  writeElement(docA, el('p1', { type: 'path', x: 100, y: 100, w: 200, h: 50, points: [100, 100, 200, 150, 300, 100] }))
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

  applyElementPatches(docA, [
    { id: 'p1', x: 140, y: 120, w: 200, h: 50, points: [140, 120, 240, 170, 340, 120] },
  ])
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

  check(
    'peer-receives-moved-points',
    sameArr(pts(docB, 'p1'), [140, 120, 240, 170, 340, 120]),
    JSON.stringify(pts(docB, 'p1')),
  )
  const gb = geo(docB, 'p1')
  check('peer-receives-moved-bbox', near(gb.x, 140) && near(gb.y, 120), JSON.stringify(gb))
  check(
    'peer-scene-points-match',
    sameArr(buildSceneFor(docB).elements.find((e) => e.id === 'p1')?.points, [140, 120, 240, 170, 340, 120]),
    JSON.stringify(buildSceneFor(docB).elements.find((e) => e.id === 'p1')?.points),
  )

  docA.destroy()
  docB.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 7. 改尺寸不缩放墨迹（v1 已知限制）：resize 补丁不带 points
// ─────────────────────────────────────────────────────────────────
function resizeDoesNotTouchInk() {
  const doc = createDoc()
  writeElement(doc, el('p1', { type: 'path', x: 100, y: 100, w: 200, h: 50, points: [100, 100, 200, 150, 300, 100] }))
  const scene = buildSceneFor(doc)
  const state = createEditorState()

  state.selection = ['p1']
  pointerDown(state, scene, { x: 300, y: 100 }) // 右上角手柄
  check('resize-mode-on-handle', state.mode === 'resize', `mode=${state.mode}`)
  pointerMove(state, scene, { x: 400, y: 150 })
  const patches = pointerUp(state, scene)
  check('resize-patch-has-no-points', patches[0] && patches[0].points === undefined, JSON.stringify(patches[0]))

  applyElementPatches(doc, patches)
  check('resize-keeps-ink-untouched', sameArr(pts(doc, 'p1'), [100, 100, 200, 150, 300, 100]), JSON.stringify(pts(doc, 'p1')))

  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
pureHelpers()
previewFollowsInk()
writeAndUndo()
nonPathUnaffected()
multiSelect()
syncAcrossDocs()
resizeDoesNotTouchInk()

for (const r of results) {
  console.log(`${r.ok ? '[ ok ]' : '[FAIL]'} ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
}
const summary = failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed}/${results.length})`
console.log(summary)
process.exitCode = failed === 0 ? 0 : 1
