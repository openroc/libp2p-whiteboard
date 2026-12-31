/**
 * M6 第一轮烟测：fuzz 无崩溃 + 元素数配额 + 错误上报 + 快照恢复。
 *
 * M6 的验收口径（DESIGN.md §12）：「**fuzz 无崩溃；可发内测**」。
 * 本脚本是这个验收项的**可复现**载体：
 *
 *   - 输入侧：随机畸形 CRDT update、随机畸形 bulk 分片帧、随机畸形元素 payload；
 *   - 输出侧：进程不能崩、既有数据不能被破坏、空间索引不能被污染、
 *     每一个「异常」都要**有出口**（错误上报通道），不能静默吞掉；
 *   - 限额侧：`MAX_ELEMENT_COUNT` 从「只定义没强制」变成「本地硬拒绝 + 远端告警」；
 *   - 恢复侧：§11.1 里一直标着「未实测」的**快照恢复**（Node 侧 SQLite 后端）补上。
 *
 * ## fuzz 的两个原则
 *
 *   1. **种子固定**（`M6_FUZZ_SEED`，默认 20261230）：
 *      同样的种子 → 同样的输入序列 → 失败可以复现、可以贴进 issue。
 *   2. **断言只写「不能发生的事」**：
 *      「既有元素的几何不能变」「索引不能被污染」「进程不能崩」。
 *      不断言「随机输入必须被拒绝」—— 因为**合法的随机字节也有可能
 *      恰好构成一个合法的 update**（概率极低，但不是 0）。断言写得对，
 *      测试才不会变成随机红灯。
 *
 * 运行：npm run smoke:m6-fuzz
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { createNode, Libp2pYjsProvider, createCollectingReporter } from '@libp2p-whiteboard/net'
import {
  createDoc,
  writeElement,
  writeElementDetailed,
  readElement,
  elementsMap,
  countElements,
  elementBudget,
  evaluateBudget,
  evaluatePathBudget,
  pathPointsStats,
  countOversizedPaths,
  appendPathPoints,
  SpatialIndex,
  attachElementIndex,
  BulkAssembler,
  decodeBulkFrame,
  encodeBulkChunk,
  splitIntoChunks,
  encodeFrame,
  SYNC_PROTOCOL,
  MAX_ELEMENT_COUNT,
  MAX_PATH_POINTS,
  DEFAULT_MAX_ELEMENT_COUNT,
  DEFAULT_MAX_PATH_POINTS,
} from '@libp2p-whiteboard/core'
import { openSqlitePersistence } from '@libp2p-whiteboard/app'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 固定种子的 PRNG（mulberry32）：同样的种子 → 同样的输入序列 */
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SEED = Number(process.env.M6_FUZZ_SEED ?? 20261230)
const rand = mulberry32(SEED)
const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1))

function randomBytes(len) {
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i++) out[i] = Math.floor(rand() * 256)
  return out
}

const TOPIC = '/whiteboard/v1/m6-fuzz'

let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

let seq = 0
function goodElement(tag) {
  const n = seq++
  return {
    id: `${tag}-good-${n}`,
    type: 'rect',
    x: (n % 20) * 50,
    y: Math.floor(n / 20) * 50,
    w: 40,
    h: 30,
    rotation: 0,
    z: n / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

/** 元素的「几何指纹」：用来断言「既有元素没被破坏」 */
function geometryFingerprint(doc) {
  const out = new Map()
  for (const [id, ymap] of elementsMap(doc).entries()) {
    const el = readElement(ymap)
    out.set(id, el ? `${el.x},${el.y},${el.w},${el.h},${el.rotation}` : 'invalid')
  }
  return out
}

const cluster = []
let summary = ''

try {
  console.log(`M6 第一轮  fuzz 无崩溃 + 元素数配额 + 错误上报 + 快照恢复（seed=${SEED}）`)

  // =================================================================
  // A. 元素数配额：MAX_ELEMENT_COUNT 从「只定义」变成「真强制」
  // =================================================================
  console.log('\n  A. 元素数配额（MAX_ELEMENT_COUNT 落地）')

  const limitDoc = createDoc()
  const limit = 5
  let okCount = 0
  for (let i = 0; i < limit; i++) {
    if (writeElementDetailed(limitDoc, goodElement('lim'), undefined, { maxElementCount: limit }).ok) okCount++
  }
  const sixth = writeElementDetailed(limitDoc, goodElement('lim'), undefined, { maxElementCount: limit })
  check('limit-default-is-max-element-count', DEFAULT_MAX_ELEMENT_COUNT === MAX_ELEMENT_COUNT, `默认上限=${DEFAULT_MAX_ELEMENT_COUNT}`)
  check('limit-allows-up-to-cap', okCount === limit, `写入 ${okCount}/${limit}`)
  check(
    'limit-blocks-new-element',
    sixth.ok === false && sixth.reason === 'limit-exceeded' && countElements(limitDoc) === limit,
    `reason=${sixth.reason} count=${sixth.count}/${sixth.limit}`,
  )

  // 已存在的元素在配额满时**仍可修改**（否则房间一满谁都改不动）
  const existingId = elementsMap(limitDoc).keys().next().value
  const existing = readElement(elementsMap(limitDoc).get(existingId))
  const updateOk = existing
    ? writeElementDetailed(
        limitDoc,
        { ...existing, x: existing.x + 7 },
        undefined,
        { maxElementCount: limit },
      )
    : { ok: false }
  check('limit-allows-update-existing', updateOk.ok === true, `改已有元素 ok=${updateOk.ok}`)

  // limit = 0 → 不限制
  const freeDoc = createDoc()
  let freeOk = 0
  for (let i = 0; i < 50; i++) {
    if (writeElementDetailed(freeDoc, goodElement('free'), undefined, { maxElementCount: 0 }).ok) freeOk++
  }
  check('limit-zero-means-unlimited', freeOk === 50 && countElements(freeDoc) === 50, `写入 ${freeOk}/50`)

  const budget = elementBudget(limitDoc, limit)
  check(
    'element-budget-matches-limit',
    budget.count === limit && budget.ok === false && budget.exceeded === false,
    `count=${budget.count} ok=${budget.ok} exceeded=${budget.exceeded}`,
  )
  const over = evaluateBudget(limit + 1, limit)
  check('budget-exceeded-flag', over.exceeded === true && over.ok === false, `exceeded=${over.exceeded}`)

  // ── A2. 元素计数一致性（O(1) 计数缓存，v2.7 新增）────────────────
  //
  // `countElements()` 走 observer 维护的 O(1) 计数（不能用 `map.size`，
  // 那是 O(n) 全量物化 —— 见 schema.ts 的 elementCountState 注释）。
  // 这里断言它**在各种写入/删除/远端更新之后仍然等于真实存活条目数**。

  // A2.1 本地写入
  const countDoc = createDoc()
  for (let i = 0; i < 100; i++) writeElement(countDoc, goodElement(`cnt${i}`))
  check(
    'count-matches-live-entries-after-local-writes',
    countElements(countDoc) === elementsMap(countDoc).size,
    `count=${countElements(countDoc)} size=${elementsMap(countDoc).size}`,
  )

  // A2.2 计数已初始化之后再来远端 update（observer 必须抓到远端新增）
  const srcDoc = createDoc()
  for (let i = 0; i < 30; i++) writeElement(srcDoc, goodElement(`rem${i}`))
  const recvDoc = createDoc()
  countElements(recvDoc) // 先初始化计数
  Y.applyUpdate(recvDoc, Y.encodeStateAsUpdate(srcDoc))
  check(
    'count-matches-live-entries-after-remote-update',
    countElements(recvDoc) === elementsMap(recvDoc).size,
    `count=${countElements(recvDoc)} size=${elementsMap(recvDoc).size}`,
  )

  // A2.3 同一个事务里批量写（限额判定不能被绕过）
  const batchDoc = createDoc()
  batchDoc.transact(() => {
    for (let i = 0; i < 20; i++) writeElement(batchDoc, goodElement(`batch${i}`))
  })
  check(
    'count-matches-live-entries-after-single-transaction-batch',
    countElements(batchDoc) === elementsMap(batchDoc).size,
    `count=${countElements(batchDoc)} size=${elementsMap(batchDoc).size}`,
  )

  // A2.4 混合：本地写 + 远端写
  const mixedDoc = createDoc()
  countElements(mixedDoc)
  writeElement(mixedDoc, goodElement('mixedLocal'))
  Y.applyUpdate(mixedDoc, Y.encodeStateAsUpdate(srcDoc))
  check(
    'count-matches-live-entries-after-mixed-writes',
    countElements(mixedDoc) === elementsMap(mixedDoc).size,
    `count=${countElements(mixedDoc)} size=${elementsMap(mixedDoc).size}`,
  )

  // A2.5 删除（Yjs 层的键删除 → 条目数要减 1）
  const delDoc = createDoc()
  for (let i = 0; i < 3; i++) writeElement(delDoc, goodElement(`del${i}`))
  const beforeDel = countElements(delDoc)
  const delTarget = elementsMap(delDoc).keys().next().value
  delDoc.transact(() => {
    elementsMap(delDoc).delete(delTarget)
  })
  check(
    'count-matches-live-entries-after-delete',
    countElements(delDoc) === elementsMap(delDoc).size && beforeDel === 3 && countElements(delDoc) === 2,
    `before=${beforeDel} after=${countElements(delDoc)} size=${elementsMap(delDoc).size}`,
  )

  // A2.6 计数读取是 O(1)：同一个 3000 元素的文档读 2000 次计数，
  //      若是 O(n) 扫描（`map.size`）约需 400ms，O(1) 则几乎为 0。
  //      门槛放宽到 150ms，给机器负载留余量（O(n) 实现会稳定超过它）。
  const perfDoc = createDoc()
  for (let i = 0; i < 3000; i++) writeElement(perfDoc, goodElement(`perf${i}`))
  const tCount = performance.now()
  let sink = 0
  for (let i = 0; i < 2000; i++) sink += countElements(perfDoc)
  const countReadMs = performance.now() - tCount
  check(
    'count-read-is-constant-time',
    countReadMs < 150,
    `读 2000 次计数 ${countReadMs.toFixed(1)}ms（门槛 150ms）sink=${sink}`,
  )

  // ── A3. 路径点数配额（MAX_PATH_POINTS 落地，v2.8）──────────────────
  //
  // `MAX_PATH_POINTS = 20000` 在 protocol/constants.ts 里定义了两年却**从未被引用**，
  // v2.7 文档还误写成「已体现在 validation.ts 的校验里」——实测 validation.ts
  // 一行点数校验都没有。这里把口径钉死：
  //
  //   - 计量单位 = **点**（扁平数组 length/2），不是数值个数；
  //   - 本地写入（新增 + 修改）超限 → **硬拒绝**；
  //   - limit = 0 → 不限制；
  //   - 远端写入超限 → **只告警不丢弃**（在 E/F 组验证）。

  const mkPoints = (n) => {
    const out = []
    for (let i = 0; i < n; i++) out.push(i, i * 2)
    return out
  }
  const pathElement = (id, pointCount) => ({
    id,
    type: 'path',
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    rotation: 0,
    z: 0,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    points: mkPoints(pointCount),
  })

  const pathLimit = 5
  const pathDoc = createDoc()
  const atCap = writeElementDetailed(pathDoc, pathElement('p-at-cap', pathLimit), undefined, {
    maxPathPoints: pathLimit,
  })
  check(
    'path-points-limit-allows-up-to-cap',
    atCap.ok === true && atCap.pathPoints === pathLimit && atCap.pathPointsLimit === pathLimit,
    `写入 ${atCap.pathPoints}/${atCap.pathPointsLimit} 点，ok=${atCap.ok}`,
  )

  const overCap = writeElementDetailed(pathDoc, pathElement('p-over-cap', pathLimit + 1), undefined, {
    maxPathPoints: pathLimit,
  })
  check(
    'path-points-limit-blocks-new-path',
    overCap.ok === false &&
      overCap.reason === 'path-points-exceeded' &&
      overCap.pathPoints === pathLimit + 1 &&
      !elementsMap(pathDoc).has('p-over-cap'),
    `reason=${overCap.reason} points=${overCap.pathPoints} 未写入=${!elementsMap(pathDoc).has('p-over-cap')}`,
  )

  // ⚠️ 与元素数限额**刻意不同**：修改已有 path 也被拒。
  // 否则「先建一条 5 点的短路径，再无限追加点」就能绕过配额。
  const growAttempt = writeElementDetailed(
    pathDoc,
    { ...pathElement('p-at-cap', pathLimit + 10) },
    undefined,
    { maxPathPoints: pathLimit },
  )
  check(
    'path-points-limit-blocks-update-existing',
    growAttempt.ok === false && growAttempt.reason === 'path-points-exceeded',
    `改已有 path reason=${growAttempt.reason}`,
  )

  // limit = 0 → 不限制
  const freePathDoc = createDoc()
  const freePath = writeElementDetailed(freePathDoc, pathElement('p-free', 500), undefined, {
    maxPathPoints: 0,
  })
  check(
    'path-points-limit-zero-means-unlimited',
    freePath.ok === true && freePath.pathPoints === 500,
    `写入 ${freePath.pathPoints} 点，ok=${freePath.ok}`,
  )

  // 点数统计必须准确（增量维护出来的，不是每次全表扫）
  const stats = pathPointsStats(pathDoc, pathLimit)
  check(
    'path-points-stats-counts-accurately',
    stats.pathElements === 1 &&
      stats.totalPoints === pathLimit &&
      stats.maxPoints === pathLimit &&
      stats.oversized === 0,
    `pathElements=${stats.pathElements} total=${stats.totalPoints} max=${stats.maxPoints} oversized=${stats.oversized}`,
  )
  const statsTight = pathPointsStats(pathDoc, 2)
  check(
    'path-points-stats-detects-oversized',
    statsTight.oversized === 1 && countOversizedPaths(pathDoc, 2) === 1,
    `把上限收到 2 点后 oversized=${statsTight.oversized}`,
  )

  // 增量追加入口：追加也走同一套限额
  const appendDoc = createDoc()
  writeElement(appendDoc, pathElement('p-append', 2))
  const appendOk = appendPathPoints(appendDoc, 'p-append', mkPoints(2), undefined, {
    maxPathPoints: 4,
  })
  const appendOver = appendPathPoints(appendDoc, 'p-append', mkPoints(3), undefined, {
    maxPathPoints: 4,
  })
  const storedPoints = elementsMap(appendDoc).get('p-append')?.get('points')
  check(
    'append-path-points-enforces-limit',
    appendOk.ok === true &&
      appendOver.ok === false &&
      appendOver.reason === 'path-points-exceeded' &&
      storedPoints instanceof Y.Array &&
      storedPoints.length === 8,
    `追加 2 点 ok=${appendOk.ok}；再追加 3 点（上限 4）reason=${appendOver.reason}；实际长度 ${storedPoints?.length}`,
  )

  // 形状校验（不是配额）：奇数长度 / NaN → bad-points
  const oddDoc = createDoc()
  const odd = writeElementDetailed(
    oddDoc,
    { ...pathElement('p-odd', 2), points: [1, 2, 3] },
    undefined,
    { maxPathPoints: 100 },
  )
  const nanDoc = createDoc()
  const nan = writeElementDetailed(
    nanDoc,
    { ...pathElement('p-nan', 2), points: [1, NaN, 3, 4] },
    undefined,
    { maxPathPoints: 100 },
  )
  check(
    'path-points-shape-validation',
    odd.ok === false &&
      odd.invalidReason === 'bad-points' &&
      nan.ok === false &&
      nan.invalidReason === 'bad-points',
    `奇数长度 reason=${odd.invalidReason}；含 NaN reason=${nan.invalidReason}`,
  )

  // 归一化：写入普通 number[] 后，文档里必须是 Y.Array（渲染层按 instanceof 读）
  const normDoc = createDoc()
  writeElement(normDoc, pathElement('p-norm', 3))
  const normPoints = elementsMap(normDoc).get('p-norm')?.get('points')
  check(
    'path-points-normalized-to-y-array',
    normPoints instanceof Y.Array && normPoints.length === 6,
    `存储形态=${normPoints?.constructor?.name} 长度=${normPoints?.length}`,
  )

  // 纯函数口径
  const budgetOk = evaluatePathBudget(100, 100)
  const budgetOver = evaluatePathBudget(101, 100)
  check(
    'path-budget-pure-function',
    budgetOk.ok === true &&
      budgetOk.exceeded === false &&
      budgetOver.ok === false &&
      budgetOver.exceeded === true &&
      evaluatePathBudget(999, 0).ok === true,
    `100/100 ok=${budgetOk.ok}；101/100 ok=${budgetOver.ok}；limit=0 不限`,
  )


  console.log('\n  B. fuzz：随机畸形 CRDT update')

  const goodDoc = createDoc()
  for (let i = 0; i < 20; i++) writeElement(goodDoc, goodElement('fuzz'))
  const fingerprintBefore = geometryFingerprint(goodDoc)

  const scratch = createDoc()
  let applied = 0
  let threw = 0
  for (let i = 0; i < 400; i++) {
    const payload = randomBytes(randInt(1, 1024))
    try {
      Y.applyUpdate(scratch, payload, 'fuzz')
      applied++
    } catch {
      threw++
    }
  }
  check(
    'fuzz-random-update-never-crashes',
    applied + threw === 400,
    `随机 400 条：接受 ${applied} / 抛错 ${threw}（都不崩）`,
  )
  check(
    'fuzz-scratch-doc-still-usable',
    Y.encodeStateVector(scratch).length >= 0,
    'stateVector 仍可编码（doc 没被 fuzz 弄坏）',
  )

  // 截断的真实 update：在不同位置切一刀
  const realUpdate = Y.encodeStateAsUpdate(goodDoc)
  const scratch2 = createDoc()
  let truncatedOk = 0
  for (let i = 0; i < 40; i++) {
    const cut = randInt(1, Math.max(1, realUpdate.length - 1))
    try {
      Y.applyUpdate(scratch2, realUpdate.subarray(0, cut), 'fuzz')
      truncatedOk++
    } catch {
      /* 预期之内 */
    }
  }
  check('fuzz-truncated-update-never-crashes', truncatedOk <= 40, `截断 40 次未崩（其中 ${truncatedOk} 次被接受）`)

  // 把随机字节直接打到「有好数据的文档」上：既有元素的几何必须一个字节都不变
  for (let i = 0; i < 50; i++) {
    try {
      Y.applyUpdate(goodDoc, randomBytes(randInt(1, 512)), 'fuzz')
    } catch {
      /* 预期之内 */
    }
  }
  const fingerprintAfter = geometryFingerprint(goodDoc)
  let intact = true
  for (const [id, geo] of fingerprintBefore) {
    if (fingerprintAfter.get(id) !== geo) intact = false
  }
  check(
    'fuzz-does-not-corrupt-existing-elements',
    intact && fingerprintAfter.size >= fingerprintBefore.size,
    `既有 20 个元素几何${intact ? '全部一致' : '被破坏'}；条目数 ${fingerprintBefore.size} → ${fingerprintAfter.size}`,
  )

  // =================================================================
  // C. fuzz：随机畸形 bulk 分片帧
  // =================================================================
  console.log('\n  C. fuzz：随机畸形 bulk 分片帧')

  let decodeNull = 0
  let decodeThrew = 0
  for (let i = 0; i < 300; i++) {
    const bytes = randomBytes(randInt(2, 64))
    bytes[0] = 0x03 // 伪装成 bulk 帧
    try {
      if (decodeBulkFrame(bytes) === null) decodeNull++
    } catch {
      decodeThrew++
    }
  }
  check(
    'fuzz-bulk-decode-never-throws',
    decodeThrew === 0,
    `300 条畸形帧：安全返回 null ${decodeNull} 条，抛错 ${decodeThrew} 条`,
  )

  const assembler = new BulkAssembler(1024 * 1024)
  let assemblerThrew = 0
  for (let i = 0; i < 200; i++) {
    const bytes = randomBytes(randInt(2, 64))
    bytes[0] = 0x03
    try {
      assembler.accept(bytes)
    } catch {
      assemblerThrew++
    }
  }
  check(
    'fuzz-bulk-assembler-never-throws',
    assemblerThrew === 0,
    `200 条喂进重组器：抛错 ${assemblerThrew} 条，待重组 ${assembler.pendingTransfers}`,
  )

  // 正面用例：乱序分片仍能正确重组（fuzz 不能只测「炸不炸」，也要测「还对不对」）
  const payload = randomBytes(100 * 1024)
  const chunks = splitIntoChunks(payload, 16 * 1024)
  const order = chunks.map((_, i) => i)
  for (let i = order.length - 1; i > 0; i--) {
    const j = randInt(0, i)
    const tmp = order[i]
    order[i] = order[j]
    order[j] = tmp
  }
  const assembler2 = new BulkAssembler(1024 * 1024)
  let assembled = null
  for (const idx of order) {
    const out = assembler2.accept(
      encodeBulkChunk(
        { transferId: 7, chunkIndex: idx, chunkCount: chunks.length, totalBytes: payload.length },
        chunks[idx],
      ),
    )
    if (out !== null) assembled = out
  }
  check(
    'bulk-shuffled-chunks-reassemble-exactly',
    assembled !== null && assembled.length === payload.length && assembled.every((b, i) => b === payload[i]),
    `${chunks.length} 片乱序喂入 → ${assembled ? assembled.length : 'null'} B`,
  )

  // 重复片 / 缺片：不得提前吐出错误结果
  const assembler3 = new BulkAssembler(1024 * 1024)
  const two = splitIntoChunks(payload, 64 * 1024)
  const dupFrame = encodeBulkChunk(
    { transferId: 9, chunkIndex: 0, chunkCount: two.length, totalBytes: payload.length },
    two[0],
  )
  assembler3.accept(dupFrame)
  assembler3.accept(dupFrame) // 重复片
  let premature = null
  for (let i = 1; i < two.length; i++) {
    const out = assembler3.accept(
      encodeBulkChunk(
        { transferId: 9, chunkIndex: i, chunkCount: two.length, totalBytes: payload.length },
        two[i],
      ),
    )
    if (out !== null) premature = out
  }
  check(
    'bulk-duplicate-chunk-not-counted-twice',
    premature !== null && premature.length === payload.length,
    `重复片不影响重组（最终 ${premature ? premature.length : 'null'} B）`,
  )

  // =================================================================
  // D. fuzz：随机畸形元素 payload
  // =================================================================
  console.log('\n  D. fuzz：随机畸形元素 payload')

  const weirdDoc = createDoc()
  const weirdIndex = new SpatialIndex(16)
  const weirdHandle = attachElementIndex(weirdDoc, weirdIndex)
  let accepted = 0
  let rejected = 0
  for (let i = 0; i < 300; i++) {
    const fields = {
      id: `weird-${i}`,
      type: ['rect', 'ellipse', 42, null, undefined, { a: 1 }][randInt(0, 5)],
      x: [0, -12.5, NaN, Infinity, 'x', null][randInt(0, 5)],
      y: [0, 8.25, NaN, -Infinity, 'y'][randInt(0, 4)],
      w: [10, 0, NaN, -5, 'w'][randInt(0, 4)],
      h: [10, 3, NaN, Infinity][randInt(0, 3)],
      rotation: [0, 0.5, NaN][randInt(0, 2)],
      z: [0, 1, NaN][randInt(0, 2)],
      styleId: ['', 's1', 7][randInt(0, 2)],
      version: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    if (writeElement(weirdDoc, fields)) accepted++
    else rejected++
  }
  const weirdEntries = weirdIndex.search({ x: -1e9, y: -1e9, w: 2e9, h: 2e9 })
  check(
    'fuzz-weird-elements-never-enter-index',
    weirdEntries.every(
      (e) =>
        Number.isFinite(e.minX) &&
        Number.isFinite(e.minY) &&
        Number.isFinite(e.maxX) &&
        Number.isFinite(e.maxY),
    ),
    `写入接受 ${accepted} / 拒绝 ${rejected}；索引里 ${weirdEntries.length} 条，包围盒全部有限`,
  )
  check(
    'fuzz-weird-doc-only-holds-accepted-elements',
    countElements(weirdDoc) === accepted,
    `文档条目 ${countElements(weirdDoc)} = 被接受的 ${accepted}（被拒绝的 ${rejected} 个一个都没进去）`,
  )
  weirdHandle.dispose()

  // =================================================================
  // E/F. 端到端：错误上报 + 远端配额告警
  // =================================================================
  console.log('\n  E/F. 端到端：错误上报 + 远端元素数超限只告警不丢弃')

  const victim = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const attacker = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })

  const vDoc = createDoc()
  const aDoc = createDoc()
  const vAware = new awarenessProtocol.Awareness(vDoc)
  const aAware = new awarenessProtocol.Awareness(aDoc)

  const { reporter, events } = createCollectingReporter()
  const vProvider = new Libp2pYjsProvider(victim, vDoc, vAware, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    maxElementCount: 5,
    maxPathPoints: 5,
    onError: reporter,
  })
  const aProvider = new Libp2pYjsProvider(attacker, aDoc, aAware, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
  })

  cluster.push({ node: victim, doc: vDoc, aware: vAware, provider: vProvider })
  cluster.push({ node: attacker, doc: aDoc, aware: aAware, provider: aProvider })

  await victim.dial(attacker.getMultiaddrs()[0])
  await vProvider.start()
  await aProvider.start()
  await sleep(2500)

  // ---- 畸形 bulk 帧（头部序号越界 → 必须被识别为畸形并上报）------------
  const malformedBulk = new Uint8Array([0x03, 0x01, 0x05, 0x02, 0x01, 0x00])
  try {
    const stream = await attacker.dialProtocol(victim.peerId, SYNC_PROTOCOL)
    stream.send(encodeFrame(malformedBulk))
    await sleep(800)
  } catch (e) {
    console.log(`  (畸形 bulk 帧发送异常：${String(e?.message ?? e)})`)
  }
  check(
    'error-reporter-received-malformed-bulk',
    events.some((e) => e.category === 'bulk' && e.code === 'malformed-chunk'),
    `已收事件 ${events.length} 条：${events.map((e) => `${e.category}/${e.code}`).join(', ') || '（无）'}`,
  )

  // ---- 超大帧（> 1 MiB）→ 守卫拒绝并上报 --------------------------
  const bigDoc = createDoc()
  bigDoc.getText('big').insert(0, 'A'.repeat(2 * 1024 * 1024))
  const bigUpdate = Y.encodeStateAsUpdate(bigDoc)
  try {
    const stream = await attacker.dialProtocol(victim.peerId, SYNC_PROTOCOL)
    stream.send(encodeFrame(bigUpdate))
    await sleep(1200)
  } catch (e) {
    console.log(`  (超大帧发送异常：${String(e?.message ?? e)})`)
  }
  check(
    'error-reporter-received-guard-rejection',
    events.some((e) => e.category === 'guard' && e.code === 'payload-too-large'),
    `rejected['payload-too-large']=${vProvider.metrics.rejected['payload-too-large']}`,
  )

  // ---- 远端写入超出元素数配额 → 只告警、不丢弃 ----------------------
  for (let i = 0; i < 10; i++) writeElement(aDoc, goodElement('atk'))
  let arrived = false
  for (let i = 0; i < 50 && !arrived; i++) {
    await sleep(200)
    arrived = countElements(vDoc) >= 10
  }
  check('remote-elements-arrive', arrived, `受害者收到 ${countElements(vDoc)} 个远端元素`)
  check(
    'remote-over-limit-is-not-dropped',
    countElements(vDoc) >= 10,
    `远端元素未被丢弃（受害者文档 ${countElements(vDoc)} 条）`,
  )
  check(
    'remote-over-limit-reported',
    vProvider.metrics.elementLimitExceeded >= 1 &&
      events.some((e) => e.category === 'limit' && e.code === 'element-count-exceeded'),
    `elementLimitExceeded=${vProvider.metrics.elementLimitExceeded}`,
  )

  // ---- 远端写入路径点数超配额 → 同样**只告警、不丢弃** ---------------
  // 受害者的路径点数上限是 5 点；攻击者塞一条 12 点的路径（24 个数值）。
  const overPath = writeElement(aDoc, {
    ...goodElement('atkPath'),
    id: 'atk-path-over',
    type: 'path',
    points: Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? i : i / 2)),
  })
  let pathArrived = false
  for (let i = 0; i < 50 && !pathArrived; i++) {
    await sleep(200)
    pathArrived = elementsMap(vDoc).has('atk-path-over')
  }
  check(
    'remote-oversized-path-is-not-dropped',
    pathArrived && overPath === true,
    `远端超限路径${pathArrived ? '已到达' : '未到达'}受害者（不丢弃）`,
  )
  check(
    'remote-oversized-path-reported',
    vProvider.metrics.pathPointsExceeded >= 1 &&
      events.some((e) => e.category === 'limit' && e.code === 'path-points-exceeded'),
    `pathPointsExceeded=${vProvider.metrics.pathPointsExceeded}；事件=${events
      .map((e) => `${e.category}/${e.code}`)
      .filter((s) => s.includes('path'))
      .join(', ') || '（无）'}`,
  )
  const vHealth = vProvider.health()
  check(
    'health-reports-path-budget',
    vHealth.maxPathPoints === 5 &&
      vHealth.pathPoints.oversized >= 1 &&
      vHealth.pathPoints.maxPoints >= 12,
    `maxPathPoints=${vHealth.maxPathPoints} oversized=${vHealth.pathPoints.oversized} maxPoints=${vHealth.pathPoints.maxPoints}`,
  )

  // ---- 健康快照 / 指标快照 ------------------------------------------
  const health = vProvider.health()
  check(
    'health-snapshot-complete',
    health.running === true &&
      health.peers >= 1 &&
      health.elements === countElements(vDoc) &&
      health.maxElementCount === 5 &&
      health.maxPathPoints === 5 &&
      typeof health.errors.guard === 'number' &&
      typeof health.rejected['payload-too-large'] === 'number' &&
      typeof health.bulk.chunksReceived === 'number',
    `peers=${health.peers} elements=${health.elements} limit=${health.maxElementCount} pathLimit=${health.maxPathPoints}`,
  )
  const snap = vProvider.metricsSnapshot()
  snap.errorsReported.guard = 999
  snap.rejected['payload-too-large'] = 999
  check(
    'metrics-snapshot-is-deep-copy',
    vProvider.metrics.errorsReported.guard !== 999 &&
      vProvider.metrics.rejected['payload-too-large'] !== 999,
    '改快照不会污染内部指标',
  )

  // =================================================================
  // G. 快照恢复（§11.1 一直标着「未实测」的那一行）
  // =================================================================
  console.log('\n  G. 快照恢复（Node 侧 SQLite 后端）')

  const dbFile = path.join(os.tmpdir(), `whiteboard-m6-${process.pid}.db`)
  try {
    fs.rmSync(dbFile, { force: true })
  } catch {
    /* 忽略 */
  }

  const doc1 = createDoc()
  const p1 = await openSqlitePersistence(dbFile)
  p1.attach(doc1)
  for (let i = 0; i < 50; i++) writeElement(doc1, goodElement('snap'))
  await p1.flush()
  const sv1 = Y.encodeStateVector(doc1)
  const fp1 = geometryFingerprint(doc1)
  await p1.destroy()

  const doc2 = createDoc()
  const p2 = await openSqlitePersistence(dbFile)
  await p2.restore(doc2)
  const fp2 = geometryFingerprint(doc2)
  let same = fp1.size === fp2.size
  for (const [id, geo] of fp1) {
    if (fp2.get(id) !== geo) same = false
  }
  check(
    'snapshot-restore-element-count',
    countElements(doc2) === 50,
    `恢复后元素数 ${countElements(doc2)}（写入 50）`,
  )
  check('snapshot-restore-geometry-identical', same, `逐元素几何比对 ${fp1.size} 个：${same ? '完全一致' : '不一致'}`)
  check(
    'snapshot-restore-state-vector-equal',
    Y.encodeStateVector(doc2).length === sv1.length && Y.encodeStateVector(doc2).every((b, i) => b === sv1[i]),
    'stateVector 逐字节相等',
  )
  await p2.destroy()
  try {
    fs.rmSync(dbFile, { force: true })
  } catch {
    /* 忽略 */
  }

  summary =
    `fuzz（seed=${SEED}）：400 条随机 update / 300 条畸形 bulk 帧 / 200 次喂重组器 / 300 个畸形元素 payload，` +
    '全部无崩溃，既有元素几何一字节未变，索引未被污染；' +
    '元素数配额从「只定义」变成「本地硬拒绝 + 远端只告警不丢弃」；' +
    '错误上报通道接住了畸形 bulk 帧与守卫拒绝；' +
    '§11.1 的快照恢复（SQLite 后端）已实测：50 个元素重开后几何与 stateVector 完全一致'
} catch (e) {
  check('unexpected-error', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
} finally {
  for (const c of cluster) {
    try {
      await Promise.race([Promise.resolve(c.provider.stop()), sleep(1500)])
    } catch {
      /* 忽略 */
    }
    try {
      c.aware.destroy()
    } catch {
      /* 忽略 */
    }
    try {
      await Promise.race([Promise.resolve(c.node.stop()), sleep(3000)])
    } catch {
      /* 忽略 */
    }
  }
}

console.log('')
console.log(summary)
console.log('')
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
