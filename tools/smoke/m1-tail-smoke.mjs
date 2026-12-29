/**
 * M1 收尾烟测（v1.7）：空间索引性能修正 / 元素索引接线 / 存储层压缩。
 *
 * 与既有脚本的分工：
 *   - m1-smoke.mjs       → M1 首个里程碑（鉴权 / 限流 / 指标 / anti-entropy / SQLite 持久化）
 *   - m1-hardening-smoke.mjs → 加固轮（晚加入同步 / 3 节点收敛 / 重连 / 攻击面 / IndexedDB 后端）
 *   - 本脚本             → 补齐「代码写了但没接线」的三处：
 *                          ① SpatialIndex 的 upsert/remove 是 O(n) 全表扫描（性能地雷）
 *                          ② SpatialIndex 全仓库零调用 —— 渲染层的视口剔除没有数据来源
 *                          ③ snapshot.ts 的压缩能力从未接进持久化，存储层只增不减
 *
 * 运行：npm run smoke:m1c
 */
import * as Y from 'yjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  createDoc,
  writeElement,
  elementsMap,
  SpatialIndex,
  attachElementIndex,
  collectSpatialEntries,
  rotatedAABB,
} from '@libp2p-whiteboard/core'
import { openSqlitePersistence, MemoryPersistence } from '@libp2p-whiteboard/app'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 5000, step = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await sleep(step)
  }
  return false
}

function el(id, extra = {}) {
  return {
    id,
    type: 'rect',
    x: 1,
    y: 2,
    w: 3,
    h: 4,
    rotation: 0,
    z: 1,
    styleId: 's1',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

/** 视口命中数（用一个大视口统计总数） */
function totalIn(index) {
  return index.search({ x: -1e9, y: -1e9, w: 2e9, h: 2e9 }).length
}

// ─────────────────────────────────────────────────────────────────
// 第 1 组：SpatialIndex 的正确性与性能
// ─────────────────────────────────────────────────────────────────
function spatialIndexCorrectness() {
  const index = new SpatialIndex()
  index.upsert('a', { x: 0, y: 0, w: 10, h: 10 }, 2)
  index.upsert('b', { x: 100, y: 100, w: 10, h: 10 }, 1)
  index.upsert('c', { x: 0, y: 0, w: 10, h: 10 }, 5)

  const near = index.search({ x: -1, y: -1, w: 20, h: 20 })
  check(
    'spatial-index-search-filters-by-viewport',
    near.length === 2 && near.every((i) => i.id === 'a' || i.id === 'c'),
    `命中 ${near.map((i) => i.id).join('|')}`,
  )
  check(
    'spatial-index-search-sorts-by-z',
    near.length === 2 && near[0].id === 'a' && near[1].id === 'c',
    `z 序 ${near.map((i) => `${i.id}:${i.z}`).join('|')}`,
  )

  // 同一个 id 再次 upsert → 应该「移动」而不是留下两份
  index.upsert('a', { x: 500, y: 500, w: 10, h: 10 }, 2)
  const oldSpot = index.search({ x: -1, y: -1, w: 20, h: 20 })
  const newSpot = index.search({ x: 495, y: 495, w: 20, h: 20 })
  check(
    'spatial-index-upsert-moves-not-duplicates',
    totalIn(index) === 3 && !oldSpot.some((i) => i.id === 'a') && newSpot.some((i) => i.id === 'a'),
    `总数 ${totalIn(index)}，旧位 ${oldSpot.map((i) => i.id).join('|')}，新位 ${newSpot.map((i) => i.id).join('|')}`,
  )
  check('spatial-index-size-tracks-items', index.size === 3, `size=${index.size}`)

  index.remove('b')
  check(
    'spatial-index-remove-works',
    totalIn(index) === 2 && index.size === 2 && !index.search({ x: 95, y: 95, w: 20, h: 20 }).some((i) => i.id === 'b'),
    `size=${index.size}`,
  )

  // 批量重建
  const rebuilt = new SpatialIndex()
  rebuilt.rebuild([
    { id: 'x', rect: { x: 0, y: 0, w: 5, h: 5 }, z: 1 },
    { id: 'y', rect: { x: 50, y: 50, w: 5, h: 5 }, z: 2 },
  ])
  check(
    'spatial-index-rebuild',
    rebuilt.size === 2 && rebuilt.search({ x: -1, y: -1, w: 10, h: 10 }).length === 1,
    `size=${rebuilt.size}`,
  )
}

/**
 * 性能回归守卫。
 * 旧实现每次 upsert 都 `tree.all().find(...)` → O(n) 全表扫描，批量插入是 O(n²)；
 * 新实现是 O(log n)。这里用一个宽松的上限把旧行为挡住。
 */
function spatialIndexPerformance() {
  const N = 20000
  const index = new SpatialIndex()
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i++) {
    index.upsert(`e${i}`, { x: i * 10, y: 0, w: 5, h: 5 }, i)
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
  check(
    'spatial-index-bulk-upsert-not-quadratic',
    elapsedMs < 3000,
    `${N} 次 upsert 用时 ${elapsedMs.toFixed(1)}ms（上限 3000ms；旧 O(n²) 实现远超）`,
  )
  check('spatial-index-bulk-upsert-correct', index.size === N, `size=${index.size}`)

  // 命中检查：某个中段元素能被查到
  const mid = `e${N >> 1}`
  const hit = index.search({ x: (N >> 1) * 10 - 1, y: -1, w: 10, h: 10 })
  check('spatial-index-bulk-search-correct', hit.some((i) => i.id === mid), `命中 ${hit.map((i) => i.id).join('|')}`)
}

// ─────────────────────────────────────────────────────────────────
// 第 2 组：元素索引接线（doc 变化 → 空间索引变化）
// ─────────────────────────────────────────────────────────────────
function elementIndexWiring() {
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)

  writeElement(doc, el('e1', { x: 10, y: 10, w: 20, h: 20 }))
  check(
    'element-index-tracks-new-element',
    index.size === 1 && index.search({ x: 5, y: 5, w: 30, h: 30 }).some((i) => i.id === 'e1'),
    `size=${index.size}`,
  )

  // 移动元素 → 索引必须跟着动
  writeElement(doc, el('e1', { x: 800, y: 800, w: 20, h: 20 }))
  const oldSpot = index.search({ x: 5, y: 5, w: 30, h: 30 })
  const newSpot = index.search({ x: 795, y: 795, w: 30, h: 30 })
  check(
    'element-index-tracks-move',
    oldSpot.length === 0 && newSpot.some((i) => i.id === 'e1') && totalIn(index) === 1,
    `旧位 ${oldSpot.length} 个，新位 ${newSpot.length} 个，总数 ${totalIn(index)}`,
  )

  // 层级变化也要跟上
  writeElement(doc, el('e1', { x: 800, y: 800, w: 20, h: 20, z: 42 }))
  check(
    'element-index-tracks-z',
    index.get('e1')?.z === 42,
    `z=${index.get('e1')?.z}`,
  )

  // 墓碑 → 从索引移除
  writeElement(doc, el('e1', { x: 800, y: 800, w: 20, h: 20, z: 42, deleted: true }))
  check(
    'element-index-removes-tombstone',
    index.size === 0 && totalIn(index) === 0,
    `size=${index.size}`,
  )

  // 从表里删除 → 也要从索引移除
  writeElement(doc, el('e2', { x: 0, y: 0, w: 10, h: 10 }))
  elementsMap(doc).delete('e2')
  check('element-index-removes-deleted-from-map', index.size === 0, `size=${index.size}`)

  // 多元素 + 稳定性
  writeElement(doc, el('m1', { x: 0, y: 0, w: 10, h: 10, z: 3 }))
  writeElement(doc, el('m2', { x: 20, y: 0, w: 10, h: 10, z: 1 }))
  writeElement(doc, el('m3', { x: 40, y: 0, w: 10, h: 10, z: 2 }))
  const all = index.search({ x: -1, y: -1, w: 100, h: 100 })
  check(
    'element-index-multi-element-order',
    all.length === 3 && all.map((i) => i.id).join(',') === 'm2,m3,m1',
    `序 ${all.map((i) => i.id).join(',')}`,
  )

  // dispose 之后不再跟踪
  handle.dispose()
  writeElement(doc, el('m4', { x: 0, y: 0, w: 10, h: 10 }))
  check('element-index-dispose-stops-tracking', index.size === 3, `size=${index.size}`)

  // 挂载前就存在的元素 → 挂载时要全量同步
  const doc2 = createDoc()
  writeElement(doc2, el('p1', { x: 1, y: 1, w: 5, h: 5 }))
  writeElement(doc2, el('p2', { x: 2, y: 2, w: 5, h: 5 }))
  const index2 = new SpatialIndex()
  const handle2 = attachElementIndex(doc2, index2)
  check('element-index-full-sync-on-attach', index2.size === 2, `size=${index2.size}`)
  check(
    'collect-spatial-entries-matches',
    collectSpatialEntries(doc2).length === 2,
    `entries=${collectSpatialEntries(doc2).length}`,
  )
  handle2.dispose()
}

// ─────────────────────────────────────────────────────────────────
// 第 3 组：SQLite 后端的存储层压缩
// ─────────────────────────────────────────────────────────────────
async function sqliteCompaction() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-tail-'))
  const file = join(dir, 'room.db')

  const doc = createDoc()
  const p = await openSqlitePersistence(file)
  await p.restore(doc)
  p.attach(doc)

  const N = 50
  for (let i = 0; i < N; i++) writeElement(doc, el(`s${i}`, { x: i, y: i * 2, w: 4, h: 4 }))
  const before = p.stats()
  check('sqlite-rows-before-compact', before.updates === N, `rows=${before.updates}`)

  await p.compact()
  const after = p.stats()
  check('sqlite-compact-merges-to-one-row', after.updates === 1, `rows=${after.updates}`)
  check('sqlite-compact-counts', after.compactions === 1, `compactions=${after.compactions}`)

  // 压缩后重开 → 内容必须一点不少
  const doc2 = createDoc()
  const p2 = await openSqlitePersistence(file)
  await p2.restore(doc2)
  const restored = [...elementsMap(doc2).keys()]
  check(
    'sqlite-compact-preserves-content',
    restored.length === N && restored.includes('s0') && restored.includes(`s${N - 1}`),
    `恢复 ${restored.length} 个`,
  )
  const sample = elementsMap(doc2).get('s7')
  check(
    'sqlite-compact-preserves-field-values',
    sample?.get('x') === 7 && sample?.get('y') === 14 && sample?.get('w') === 4,
    `s7 = ${JSON.stringify({ x: sample?.get('x'), y: sample?.get('y'), w: sample?.get('w') })}`,
  )

  // 压缩幂等
  await p2.compact()
  check('sqlite-compact-is-idempotent', p2.stats().updates === 1, `rows=${p2.stats().updates}`)

  // 压缩不能破坏 CRDT 收敛：压缩后的存储重放到新 doc，state vector 应与原 doc 一致
  const svA = Y.encodeStateVector(doc)
  const svB = Y.encodeStateVector(doc2)
  check(
    'sqlite-compact-keeps-state-vector',
    svA.length === svB.length && svA.every((b, i) => b === svB[i]),
    `sv 长度 ${svA.length} vs ${svB.length}`,
  )

  await p.destroy()
  await p2.destroy()

  // 自动压缩：阈值 10，写 40 条 → 存储层条数应被压下去，内容仍完整
  const file2 = join(dir, 'auto.db')
  const doc3 = createDoc()
  const p3 = await openSqlitePersistence(file2, { compactEveryUpdates: 10 })
  await p3.restore(doc3)
  p3.attach(doc3)
  for (let i = 0; i < 40; i++) writeElement(doc3, el(`a${i}`))
  const compacted = await waitFor(() => p3.stats().updates <= 12, 6000)
  check(
    'sqlite-auto-compact-triggers',
    compacted && p3.stats().updates <= 12,
    `rows=${p3.stats().updates} compactions=${p3.stats().compactions}`,
  )
  const doc4 = createDoc()
  const p4 = await openSqlitePersistence(file2)
  await p4.restore(doc4)
  check(
    'sqlite-auto-compact-preserves-content',
    [...elementsMap(doc4).keys()].length === 40,
    `恢复 ${[...elementsMap(doc4).keys()].length} 个`,
  )
  await p3.destroy()
  await p4.destroy()

  rmSync(dir, { recursive: true, force: true })
}

// ─────────────────────────────────────────────────────────────────
// 第 4 组：内存后端的存储层压缩
// ─────────────────────────────────────────────────────────────────
async function memoryCompaction() {
  const doc = createDoc()
  const p = new MemoryPersistence()
  await p.restore(doc)
  p.attach(doc)
  for (let i = 0; i < 20; i++) writeElement(doc, el(`m${i}`))
  check('memory-rows-before-compact', p.stats().updates === 20, `rows=${p.stats().updates}`)

  await p.compact()
  check('memory-compact-merges-to-one', p.stats().updates === 1, `rows=${p.stats().updates}`)

  const doc2 = createDoc()
  await p.restore(doc2)
  check(
    'memory-compact-preserves-content',
    [...elementsMap(doc2).keys()].length === 20,
    `恢复 ${[...elementsMap(doc2).keys()].length} 个`,
  )
  await p.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 第 5 组：压缩不改变 CRDT 语义（与未压缩的文档等价）
// ─────────────────────────────────────────────────────────────────
async function compactionKeepsSemantics() {
  const doc = createDoc()
  const p = new MemoryPersistence()
  await p.restore(doc)
  p.attach(doc)

  // 写 → 删 → 再写，覆盖「被删内容的 struct 还在增量里」这一情形
  writeElement(doc, el('keep', { x: 1, y: 1, w: 2, h: 2 }))
  writeElement(doc, el('gone', { x: 3, y: 3, w: 2, h: 2 }))
  writeElement(doc, el('gone', { x: 3, y: 3, w: 2, h: 2, deleted: true }))
  writeElement(doc, el('keep', { x: 1, y: 1, w: 2, h: 2, version: 2 }))
  const beforeBytes = p.stats().bytes

  await p.compact()
  const doc2 = createDoc()
  await p.restore(doc2)

  const svA = Y.encodeStateVector(doc)
  const svB = Y.encodeStateVector(doc2)
  check(
    'compaction-keeps-state-vector-identical',
    svA.length === svB.length && svA.every((b, i) => b === svB[i]),
    `sv ${svA.length} vs ${svB.length}`,
  )
  // 墓碑语义：deleted 的元素**仍在表里**（DESIGN §6「删除用墓碑，不物理删除」），
  // 只是打了标记；压缩不能把它变成物理删除。
  const goneMap = elementsMap(doc2).get('gone')
  check(
    'compaction-keeps-live-elements',
    elementsMap(doc2).has('keep') &&
      elementsMap(doc2).has('gone') &&
      goneMap?.get('deleted') === true,
    `keys=${[...elementsMap(doc2).keys()].join('|')} gone.deleted=${goneMap?.get('deleted')}`,
  )
  check(
    'compaction-reduces-storage',
    p.stats().bytes < beforeBytes,
    `${beforeBytes} → ${p.stats().bytes} 字节`,
  )
  await p.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 第 2.5 组：旋转元素的包围盒（M2 渲染层的前置依赖）
//
// 问题：Element 有 rotation 字段，但索引若只按 x/y/w/h 建盒，
//       旋转过的元素可能「已在视口内、原始矩形却在视口外」→ 被剔除 → 漏画。
// ─────────────────────────────────────────────────────────────────
function rotatedBounds() {
  // 未旋转：包围盒应等于原矩形
  const plain = rotatedAABB({ x: 10, y: 20, w: 30, h: 40 }, 0)
  check(
    'geometry-plain-aabb',
    plain.minX === 10 && plain.minY === 20 && plain.maxX === 40 && plain.maxY === 60,
    `min(${plain.minX},${plain.minY}) max(${plain.maxX},${plain.maxY})`,
  )

  // 旋转 90°（绕中心）：30×40 的矩形变成 40×30
  const quarter = rotatedAABB({ x: 0, y: 0, w: 30, h: 40 }, Math.PI / 2)
  check(
    'geometry-90deg-aabb-swaps-sides',
    Math.abs(quarter.maxX - quarter.minX - 40) < 1e-9 &&
      Math.abs(quarter.maxY - quarter.minY - 30) < 1e-9,
    `宽=${(quarter.maxX - quarter.minX).toFixed(3)} 高=${(quarter.maxY - quarter.minY).toFixed(3)}（期望 40×30）`,
  )

  // 旋转后的包围盒必须**包住**原矩形（只增不减，绝不漏画）
  const angle = Math.PI / 6
  const rot = rotatedAABB({ x: 10, y: 20, w: 30, h: 40 }, angle)
  check(
    'geometry-rotated-aabb-encloses-original',
    rot.minX <= 10 + 1e-9 &&
      rot.minY <= 20 + 1e-9 &&
      rot.maxX >= 40 - 1e-9 &&
      rot.maxY >= 60 - 1e-9,
    `rot(min(${rot.minX.toFixed(2)},${rot.minY.toFixed(2)}) max(${rot.maxX.toFixed(2)},${rot.maxY.toFixed(2)}))`,
  )

  // 负 w/h（用户拖反了）也要能规整
  const flipped = rotatedAABB({ x: 40, y: 60, w: -30, h: -40 }, 0)
  check(
    'geometry-negative-size-normalized',
    flipped.minX === 10 && flipped.minY === 20 && flipped.maxX === 40 && flipped.maxY === 60,
    `min(${flipped.minX},${flipped.minY}) max(${flipped.maxX},${flipped.maxY})`,
  )

  // 索引侧：旋转元素必须能被视口查到（漏画回归守卫）
  const doc = createDoc()
  const index = new SpatialIndex()
  const handle = attachElementIndex(doc, index)
  // 元素本体在 (0,0)-(10,10)，绕中心旋转 45° 后 AABB 外扩到 (-2.07,-2.07)-(12.07,12.07)。
  // 取一个「只在旋转后才够得着」的角落视口 x/y ∈ [-2.5,-0.5]。
  writeElement(doc, el('r1', { x: 0, y: 0, w: 10, h: 10, rotation: Math.PI / 4 }))
  const nearCorner = index.search({ x: -2.5, y: -2.5, w: 2, h: 2 })
  check(
    'element-index-uses-rotated-bounds',
    nearCorner.some((i) => i.id === 'r1'),
    `旋转后角部命中 ${nearCorner.map((i) => i.id).join('|') || '无'}`,
  )
  // 未旋转时同一视口不该命中（说明上面确实是因为旋转外扩，而不是视口本身覆盖了本体）
  const doc2 = createDoc()
  const index2 = new SpatialIndex()
  const handle2 = attachElementIndex(doc2, index2)
  writeElement(doc2, el('r2', { x: 0, y: 0, w: 10, h: 10, rotation: 0 }))
  const noRot = index2.search({ x: -2.5, y: -2.5, w: 2, h: 2 })
  check(
    'element-index-unrotated-not-at-corner',
    !noRot.some((i) => i.id === 'r2'),
    `未旋转命中 ${noRot.map((i) => i.id).join('|') || '无'}`,
  )
  handle.dispose()
  handle2.dispose()
}

// ─────────────────────────────────────────────────────────────────
async function main() {
  spatialIndexCorrectness()
  spatialIndexPerformance()
  elementIndexWiring()
  rotatedBounds()
  await sqliteCompaction()
  await memoryCompaction()
  await compactionKeepsSemantics()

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
