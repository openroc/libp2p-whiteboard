/**
 * M17 烟测：删除功能（墓碑语义）。
 *
 * 覆盖 UI 入口背后的**数据语义**（页面入口在 app/index.html，
 * 真浏览器的点击/按键在 tools/browser/run-m15-delete-e2e.mjs）：
 *   1. **墓碑删除**：元素被标记 `deleted: true`，条目仍在 elements 表里
 *      （不物理删除 —— 否则离线节点会把它「复活」）；
 *   2. **渲染跳过墓碑**：场景与 countLive 都不再统计墓碑；
 *   3. **points / text 不丢**：路径元素与文字元素打墓碑后，
 *      路径点与文字内容仍在（writeElement 只写存在的字段）；
 *   4. **多选删除 = 一步撤销**：一次事务写全部墓碑 → Ctrl+Z 一次全撤销，
 *      撤销后元素复活（deleted 字段被还原为 undefined）；
 *   5. **重做**再次变回墓碑；
 *   6. **跨节点同步**：墓碑会同步到对端，对端不再渲染它；
 *   7. **幂等**：已是墓碑 / 不存在的 id 直接跳过，不产生空撤销步。
 *
 * 运行：npm run smoke:m15
 */
import * as Y from 'yjs'
import {
  createDoc,
  writeElement,
  readElement,
  elementsMap,
  createUndoController,
  LOCAL_ORIGIN,
} from '@libp2p-whiteboard/core'
import { buildScene, createCamera, countLive } from '@libp2p-whiteboard/render'
import { deleteElements } from '@libp2p-whiteboard/app/dist/editor.js'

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

/** 读元素的墓碑标记（没有则 undefined） */
function tombstone(doc, id) {
  const ymap = elementsMap(doc).get(id)
  if (!ymap) return 'missing'
  const e = readElement(ymap)
  if (!e) return 'invalid'
  return e.deleted
}

/** 场景里出现过的元素 id（按世界坐标全量取，viewport 给足） */
function sceneIds(doc) {
  const scene = buildScene(doc, null, createCamera(0, 0, 1), 2000, 2000, { marginRatio: 0 })
  return scene.elements.map((e) => e.id).sort()
}

// ─────────────────────────────────────────────────────────────────
// 1. 墓碑删除：条目还在，标记变了
// ─────────────────────────────────────────────────────────────────
function tombstoneWrite() {
  const doc = createDoc()
  writeElement(doc, el('r1', { x: 10, y: 10 }))
  const before = elementsMap(doc).size

  const deleted = deleteElements(doc, ['r1'])

  check('delete-returns-deleted-ids', deleted.length === 1 && deleted[0] === 'r1', JSON.stringify(deleted))
  check('delete-marks-tombstone', tombstone(doc, 'r1') === true, `deleted=${tombstone(doc, 'r1')}`)
  check('delete-keeps-entry', elementsMap(doc).size === before, `size ${before} → ${elementsMap(doc).size}`)
  check('delete-keeps-geometry', (() => {
    const ymap = elementsMap(doc).get('r1')
    const e = readElement(ymap)
    return e && e.x === 10 && e.y === 10
  })(), '墓碑不应改动几何')

  // 渲染层跳过墓碑
  check('scene-skips-tombstone', !sceneIds(doc).includes('r1'), JSON.stringify(sceneIds(doc)))
  check('count-live-excludes-tombstone', countLive(doc) === 0, `countLive=${countLive(doc)}`)

  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 2. points / text 打墓碑后不丢
// ─────────────────────────────────────────────────────────────────
function payloadPreserved() {
  const doc = createDoc()
  writeElement(doc, el('p1', { type: 'path', x: 0, y: 0, w: 20, h: 20, points: [0, 0, 10, 10, 20, 0] }))
  writeElement(doc, el('t1', { type: 'text', x: 0, y: 40, w: 40, h: 20, text: '你好' }))

  const pathPts = () => elementsMap(doc).get('p1').get('points').toArray()
  const textVal = () => elementsMap(doc).get('t1').get('text').toString()

  check('path-points-present-before', JSON.stringify(pathPts()) === JSON.stringify([0, 0, 10, 10, 20, 0]), JSON.stringify(pathPts()))
  check('text-present-before', textVal() === '你好', textVal())

  deleteElements(doc, ['p1', 't1'])

  check('path-points-survive-tombstone', JSON.stringify(pathPts()) === JSON.stringify([0, 0, 10, 10, 20, 0]), JSON.stringify(pathPts()))
  check('text-survives-tombstone', textVal() === '你好', textVal())
  check('both-tombstoned', tombstone(doc, 'p1') === true && tombstone(doc, 't1') === true)

  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 3. 多选删除 = 一步撤销；撤销后元素复活
// ─────────────────────────────────────────────────────────────────
function undoResurrect() {
  const doc = createDoc()
  writeElement(doc, el('r1', { x: 0, y: 0 }))
  writeElement(doc, el('r2', { x: 50, y: 50 }))
  writeElement(doc, el('p1', { type: 'path', x: 100, y: 0, w: 20, h: 20, points: [0, 0, 10, 10] }))
  const undo = createUndoController(doc)
  undo.stopCapturing()

  const depthBefore = undo.undoDepth()
  const deleted = deleteElements(doc, ['r1', 'r2', 'p1'])

  check('multi-delete-returns-three', deleted.length === 3, JSON.stringify(deleted))
  check('multi-delete-single-undo-step', undo.undoDepth() === depthBefore + 1, `depth ${depthBefore} → ${undo.undoDepth()}`)
  check('multi-delete-all-tombstoned', countLive(doc) === 0, `countLive=${countLive(doc)}`)

  undo.undo()

  check('undo-resurrects-all', tombstone(doc, 'r1') === undefined && tombstone(doc, 'r2') === undefined && tombstone(doc, 'p1') === undefined,
    `r1=${tombstone(doc, 'r1')} r2=${tombstone(doc, 'r2')} p1=${tombstone(doc, 'p1')}`)
  check('undo-restores-live-count', countLive(doc) === 3, `countLive=${countLive(doc)}`)
  check('undo-restores-scene', sceneIds(doc).length === 3, JSON.stringify(sceneIds(doc)))
  check('undo-keeps-path-points', JSON.stringify(elementsMap(doc).get('p1').get('points').toArray()) === JSON.stringify([0, 0, 10, 10]),
    JSON.stringify(elementsMap(doc).get('p1').get('points').toArray()))

  // 重做 → 再次变回墓碑
  undo.redo()
  check('redo-reapplies-tombstone', tombstone(doc, 'r1') === true && tombstone(doc, 'r2') === true && tombstone(doc, 'p1') === true)
  check('redo-live-count-zero', countLive(doc) === 0, `countLive=${countLive(doc)}`)

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 4. 幂等：墓碑 / 不存在的 id 不产生新的撤销步
// ─────────────────────────────────────────────────────────────────
function idempotent() {
  const doc = createDoc()
  writeElement(doc, el('r1'))
  const undo = createUndoController(doc)
  undo.stopCapturing()

  deleteElements(doc, ['r1'])
  const depthAfterFirst = undo.undoDepth()
  const second = deleteElements(doc, ['r1', 'nope'])

  check('re-delete-returns-empty', second.length === 0, JSON.stringify(second))
  check('re-delete-adds-no-undo-step', undo.undoDepth() === depthAfterFirst, `depth ${depthAfterFirst} → ${undo.undoDepth()}`)

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 5. 跨节点同步：墓碑会同步，对端不再渲染
// ─────────────────────────────────────────────────────────────────
function syncAcrossDocs() {
  const docA = createDoc()
  const docB = createDoc()
  writeElement(docA, el('r1', { x: 10, y: 10 }))
  writeElement(docA, el('r2', { x: 80, y: 80 }))
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

  deleteElements(docA, ['r1'])
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

  check('peer-receives-tombstone', tombstone(docB, 'r1') === true, `deleted=${tombstone(docB, 'r1')}`)
  check('peer-keeps-live-element', tombstone(docB, 'r2') === undefined)
  check('peer-count-live-drops', countLive(docB) === 1, `countLive=${countLive(docB)}`)
  check('peer-scene-skips-tombstone', !sceneIds(docB).includes('r1'), JSON.stringify(sceneIds(docB)))

  // 反向同步后两边一致
  Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB))
  check('both-sides-converge', countLive(docA) === 1 && countLive(docB) === 1, `A=${countLive(docA)} B=${countLive(docB)}`)

  docA.destroy()
  docB.destroy()
}

// ─────────────────────────────────────────────────────────────────
tombstoneWrite()
payloadPreserved()
undoResurrect()
idempotent()
syncAcrossDocs()

for (const r of results) {
  console.log(`${r.ok ? '[ ok ]' : '[FAIL]'} ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
}
const summary = failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed}/${results.length})`
console.log(summary)
process.exitCode = failed === 0 ? 0 : 1
