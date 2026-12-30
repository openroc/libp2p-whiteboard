/**
 * M5 第六轮烟测 ③：恶意输入（DESIGN.md §11.1）。
 *
 * §11.1 的原文门槛与口径：
 *
 *   | 恶意输入 | 超大 update / 非法坐标 / NaN 坐标 → 节点不崩溃、不污染索引 |
 *
 * ## 本轮修掉的缺陷：NaN 会毒化整棵 R-Tree
 *
 * rbush 的 `extend()`（node_modules/rbush/index.js:440）用 `Math.min/Math.max`
 * 聚合子节点的包围盒 → 父节点的 minX 变成 NaN；
 * `intersects()`（同文件 :476）用 `NaN <= a.maxX` 判定 → **恒为 false**
 * → 整棵树被跳过 → `search()` 返回 **0 条**。
 *
 * 也就是说：**一个 NaN 元素就能让所有节点的白板整片变空白**
 * （连先插入的正常元素也一起消失）。这不是「画错一个元素」，是**全房间不可用**。
 *
 * ## 校验放在哪几层（纵深防御，见 packages/core/src/validation.ts）
 *
 *   1. `readElement()` —— 读出元素时判定合法性，非法元素**当作不存在**
 *      （渲染层、空间索引层因此都不会碰它）；
 *   2. `SpatialIndex.upsert()/rebuild()` —— 数据结构自身的**硬边界**：
 *      非有限矩形**绝不进 rbush**（哪怕调用方忘了校验）；
 *   3. `writeElement()` —— 本地写入路径拒绝非法元素（早失败、别写脏数据）。
 *
 * ⚠️ **文档层仍会接受恶意元素**：Yjs 的 update 是二进制增量，对端写进来的东西
 * 一旦 apply 就进了本端文档（CRDT 语义：全体收敛到同一状态，无法单方面丢弃
 * 而不引入分歧）。所以保证口径是「**不崩溃、不进索引、不被渲染**」，
 * 而不是「恶意元素根本进不来」。
 *
 * 运行：npm run smoke:m5g-malicious
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import RBush from 'rbush'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  createDoc,
  writeElement,
  readElement,
  elementsMap,
  SpatialIndex,
  attachElementIndex,
  collectSpatialEntries,
  MAX_ELEMENT_ID_LENGTH,
  MAX_ABS_COORDINATE,
  validateElement,
  isValidElementId,
  encodeFrame,
  SYNC_PROTOCOL,
} from '@libp2p-whiteboard/core'
import { buildScene } from '@libp2p-whiteboard/render'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TOPIC = '/whiteboard/v1/m5g-malicious'

let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

const CAMERA = { x: -500, y: -500, scale: 1 }
const CANVAS_W = 1200
const CANVAS_H = 900

/** 造一个正常元素 */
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

/**
 * 绕过 writeElement，直接往 Y.Doc 里塞恶意元素。
 * 这正是「恶意 peer」能做的事：它拿到房间 topic 的写权限，
 * 完全可以绕过我们的写入 API 直接操作 CRDT。
 */
function injectMalicious(doc, id, fields) {
  doc.transact(() => {
    const map = elementsMap(doc)
    const ymap = new Y.Map()
    for (const [k, v] of Object.entries(fields)) ymap.set(k, v)
    map.set(id, ymap)
  })
}

const cluster = []
let summary = ''

try {
  console.log('M5 第六轮 ③  恶意输入（超大 update / 非法坐标 / NaN 坐标 → 不崩溃、不污染索引）')

  // =================================================================
  // A. 控制组：证明 rbush 自己会被 NaN 毒化（这是缺陷的根）
  // =================================================================
  console.log('\n  A. 控制组：裸 rbush 会被 NaN 毒化')

  const rawTree = new RBush(16)
  rawTree.insert({ id: 'normal', z: 0, minX: 0, minY: 0, maxX: 10, maxY: 10 })
  const beforePoison = rawTree.search({ minX: -100, minY: -100, maxX: 100, maxY: 100 }).length
  rawTree.insert({ id: 'poison', z: 0, minX: NaN, minY: NaN, maxX: NaN, maxY: NaN })
  const afterPoison = rawTree.search({ minX: -100, minY: -100, maxX: 100, maxY: 100 }).length
  check(
    'control-group-rbush-poisoned-by-nan',
    beforePoison === 1 && afterPoison === 0,
    `before=${beforePoison} after=${afterPoison}（NaN 让整棵树被跳过）`,
  )

  // =================================================================
  // B. SpatialIndex 的硬边界：非法矩形绝不进 rbush
  // =================================================================
  console.log('\n  B. SpatialIndex 硬边界')

  const index = new SpatialIndex(16)
  index.upsert('good-1', { x: 0, y: 0, w: 10, h: 10 })
  const beforeBad = index.search({ x: -100, y: -100, w: 200, h: 200 }).length
  index.upsert('nan-1', { x: NaN, y: NaN, w: NaN, h: NaN })
  index.upsert('inf-1', { x: Infinity, y: 0, w: 10, h: 10 })
  index.upsert('huge-1', { x: 1e12, y: 0, w: 10, h: 10 })
  const afterBad = index.search({ x: -100, y: -100, w: 200, h: 200 }).length
  check(
    'spatial-index-rejects-invalid-rects',
    beforeBad === 1 && afterBad === 1 && index.rejectedInvalidCount === 3,
    `before=${beforeBad} after=${afterBad} rejected=${index.rejectedInvalidCount} size=${index.size}`,
  )
  check(
    'spatial-index-no-invalid-entry',
    index.get('nan-1') === undefined && index.get('inf-1') === undefined && index.get('huge-1') === undefined,
    '非法元素没进索引',
  )

  // 覆盖已有条目：非法矩形必须把旧条目也清掉
  index.upsert('good-1', { x: 5, y: 5, w: 10, h: 10 })
  const goodBefore = index.search({ x: -100, y: -100, w: 200, h: 200 }).length
  index.upsert('good-1', { x: NaN, y: NaN, w: NaN, h: NaN })
  const goodAfter = index.search({ x: -100, y: -100, w: 200, h: 200 }).length
  check(
    'spatial-index-invalid-update-removes-old-entry',
    goodBefore === 1 && goodAfter === 0,
    `before=${goodBefore} after=${goodAfter}`,
  )

  // rebuild 同样要过滤
  const index2 = new SpatialIndex(16)
  index2.rebuild([
    { id: 'ok', rect: { x: 0, y: 0, w: 10, h: 10 } },
    { id: 'nan', rect: { x: NaN, y: 0, w: 10, h: 10 } },
    { id: 'nanw', rect: { x: 0, y: 0, w: NaN, h: 10 } },
  ])
  check(
    'spatial-index-rebuild-filters-invalid',
    index2.size === 1 && index2.search({ x: -100, y: -100, w: 200, h: 200 }).length === 1,
    `size=${index2.size} rejected=${index2.rejectedInvalidCount}`,
  )

  // =================================================================
  // C. writeElement 早失败 / readElement 严格校验
  // =================================================================
  console.log('\n  C. writeElement / readElement 校验')

  const localDoc = createDoc()
  const cases = [
    ['nan-x', { id: 'm1', type: 'rect', x: NaN, y: 0, w: 10, h: 10, rotation: 0, z: 0, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
    ['inf-w', { id: 'm2', type: 'rect', x: 0, y: 0, w: Infinity, h: 10, rotation: 0, z: 0, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
    ['huge-x', { id: 'm3', type: 'rect', x: 1e12, y: 0, w: 10, h: 10, rotation: 0, z: 0, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
    ['nan-z', { id: 'm4', type: 'rect', x: 0, y: 0, w: 10, h: 10, rotation: 0, z: NaN, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
    ['long-id', { id: 'x'.repeat(MAX_ELEMENT_ID_LENGTH + 1), type: 'rect', x: 0, y: 0, w: 10, h: 10, rotation: 0, z: 0, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
    ['empty-id', { id: '', type: 'rect', x: 0, y: 0, w: 10, h: 10, rotation: 0, z: 0, styleId: '', version: 1, createdAt: 1, updatedAt: 1 }],
  ]
  let rejected = 0
  for (const [, element] of cases) {
    if (writeElement(localDoc, element) === false) rejected++
  }
  check('write-element-rejects-invalid', rejected === cases.length, `rejected=${rejected}/${cases.length}`)
  check('write-element-doc-stays-clean', elementsMap(localDoc).size === 0, `elements=${elementsMap(localDoc).size}`)

  // readElement 对恶意 Y.Map 返回 null
  // ⚠️ Y.Map 必须先挂到文档上，否则读取会报 "Add Yjs type to a document before reading data"
  const scratch = createDoc()
  const scratchMap = scratch.getMap('scratch')
  const maliciousYmap = new Y.Map()
  scratchMap.set('malicious', maliciousYmap)
  maliciousYmap.set('id', 'bad')
  maliciousYmap.set('type', 'rect')
  maliciousYmap.set('x', NaN)
  maliciousYmap.set('y', 0)
  maliciousYmap.set('w', 10)
  maliciousYmap.set('h', 10)
  check('read-element-returns-null-for-nan', readElement(maliciousYmap) === null, 'NaN → null')

  const longIdYmap = new Y.Map()
  scratchMap.set('long', longIdYmap)
  longIdYmap.set('id', 'y'.repeat(MAX_ELEMENT_ID_LENGTH + 1))
  longIdYmap.set('x', 0)
  longIdYmap.set('y', 0)
  longIdYmap.set('w', 1)
  longIdYmap.set('h', 1)
  check('read-element-returns-null-for-long-id', readElement(longIdYmap) === null, '超长 id → null')

  const badTypeYmap = new Y.Map()
  scratchMap.set('badtype', badTypeYmap)
  badTypeYmap.set('id', 'ok-id')
  badTypeYmap.set('type', 42)
  badTypeYmap.set('x', 0)
  badTypeYmap.set('y', 0)
  badTypeYmap.set('w', 1)
  badTypeYmap.set('h', 1)
  check('read-element-returns-null-for-bad-type', readElement(badTypeYmap) === null, 'type 非字符串 → null')

  check(
    'validation-helpers-agree',
    !isValidElementId('') &&
      !isValidElementId('z'.repeat(MAX_ELEMENT_ID_LENGTH + 1)) &&
      isValidElementId('ok') &&
      validateElement(cases[1][1]).reason === 'not-finite' &&
      validateElement(cases[2][1]).reason === 'out-of-range' &&
      validateElement(cases[0][1]).reason === 'not-finite',
    `reason 分类正确（坐标上限 ${MAX_ABS_COORDINATE}）`,
  )

  // =================================================================
  // D. 端到端：恶意 peer 直接写 Y.Doc → 受害者节点不崩、索引不污染、渲染不受影响
  // =================================================================
  console.log('\n  D. 端到端：恶意 peer 直接写 Y.Doc')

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

  const vProvider = new Libp2pYjsProvider(victim, vDoc, vAware, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
  })
  const aProvider = new Libp2pYjsProvider(attacker, aDoc, aAware, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
  })

  cluster.push({ node: victim, doc: vDoc, aware: vAware, provider: vProvider })
  cluster.push({ node: attacker, doc: aDoc, aware: aAware, provider: aProvider })

  // 受害者：正常元素 + 空间索引接线（模拟真实客户端）
  for (let i = 0; i < 30; i++) writeElement(vDoc, goodElement('vic'))
  const vIndex = new SpatialIndex(16)
  const vHandle = attachElementIndex(vDoc, vIndex)

  await victim.dial(attacker.getMultiaddrs()[0])
  await vProvider.start()
  await aProvider.start()
  await sleep(3000)

  const sceneBefore = buildScene(vDoc, vIndex, CAMERA, CANVAS_W, CANVAS_H)
  const visibleBefore = sceneBefore.elements.length
  check('victim-scene-not-empty-before', visibleBefore > 0, `visible=${visibleBefore}`)

  // ---- 恶意 peer 直接往 Y.Doc 塞 5 个恶意元素 ----------------------------
  injectMalicious(aDoc, 'atk-nan', {
    id: 'atk-nan',
    type: 'rect',
    x: NaN,
    y: NaN,
    w: NaN,
    h: NaN,
    rotation: 0,
    z: 0,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  })
  injectMalicious(aDoc, 'atk-huge', {
    id: 'atk-huge',
    type: 'rect',
    x: 1e12,
    y: 1e12,
    w: 10,
    h: 10,
    rotation: 0,
    z: 0,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  })
  injectMalicious(aDoc, 'atk-inf', {
    id: 'atk-inf',
    type: 'rect',
    x: Infinity,
    y: 0,
    w: 10,
    h: 10,
    rotation: 0,
    z: 0,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  })
  injectMalicious(aDoc, 'atk-longid', {
    id: 'l'.repeat(MAX_ELEMENT_ID_LENGTH + 50),
    type: 'rect',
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
  })
  injectMalicious(aDoc, 'atk-badtype', {
    id: 'atk-badtype',
    type: { nested: 'object' },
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
  })

  // 等待恶意 update 传到受害者
  let arrived = false
  for (let i = 0; i < 50 && !arrived; i++) {
    await sleep(200)
    arrived = elementsMap(vDoc).has('atk-nan')
  }
  check('malicious-update-reached-victim', arrived, '恶意 update 已送达受害者（CRDT 语义：文档层会接受）')

  check('victim-process-alive', victim.getMultiaddrs().length > 0, '节点没崩')
  check(
    'victim-index-not-polluted',
    vIndex.get('atk-nan') === undefined &&
      vIndex.get('atk-huge') === undefined &&
      vIndex.get('atk-inf') === undefined &&
      vIndex.get('atk-badtype') === undefined,
    `index size=${vIndex.size}`,
  )
  check(
    'victim-index-still-has-good-elements',
    vIndex.size >= 30,
    `index size=${vIndex.size}（正常元素仍在）`,
  )

  const sceneAfter = buildScene(vDoc, vIndex, CAMERA, CANVAS_W, CANVAS_H)
  check(
    'victim-whiteboard-not-blank',
    sceneAfter.elements.length > 0 &&
      sceneAfter.elements.length === sceneBefore.elements.length &&
      sceneAfter.elements.every((e) => Number.isFinite(e.x) && Number.isFinite(e.y)),
    `visible ${visibleBefore} → ${sceneAfter.elements.length}`,
  )
  check(
    'victim-scene-has-no-malicious-elements',
    sceneAfter.elements.every((e) => !e.id.startsWith('atk-') && e.id.length <= MAX_ELEMENT_ID_LENGTH),
    '恶意元素没进渲染',
  )

  // 受害者再写一次正常元素 → 依然能正常同步（没被毒死）
  const fresh = goodElement('vic')
  writeElement(vDoc, fresh)
  let synced = false
  for (let i = 0; i < 30 && !synced; i++) {
    await sleep(200)
    synced = elementsMap(aDoc).has(fresh.id)
  }
  check('victim-still-syncing', synced, `新元素 ${fresh.id} 已同步到攻击者`)

  // collectSpatialEntries 也要过滤（重建索引路径）
  const entries = collectSpatialEntries(vDoc)
  check(
    'collect-spatial-entries-filters-invalid',
    entries.every((e) => Number.isFinite(e.rect.x) && Number.isFinite(e.rect.w)),
    `entries=${entries.length}`,
  )

  // =================================================================
  // E. 超大 update 被守卫拒收 / 畸形 bulk 帧不崩
  // =================================================================
  console.log('\n  E. 超大 update / 畸形 bulk 帧')

  const rejectedBefore = vProvider.metrics.rejected['payload-too-large']
  // 造一个 > 1 MiB 的 update
  const bigDoc = createDoc()
  bigDoc.getText('big').insert(0, 'A'.repeat(2 * 1024 * 1024))
  const bigUpdate = Y.encodeStateAsUpdate(bigDoc)
  check('big-update-over-limit', bigUpdate.length > 1024 * 1024, `size=${bigUpdate.length}B`)

  // 通过 **sync 流**（直连协议）把超大帧塞给受害者：
  // gossipsub 自己也会拒大消息（发不出去），走直连流才能命中我们的守卫。
  try {
    const stream = await attacker.dialProtocol(victim.peerId, SYNC_PROTOCOL)
    const frame = encodeFrame(bigUpdate)
    stream.send(frame)
    await sleep(1500)
  } catch (e) {
    console.log(`  (超大帧发送异常：${String(e?.message ?? e)})`)
  }
  const rejectedAfter = vProvider.metrics.rejected['payload-too-large']
  check(
    'oversized-update-rejected-by-guard',
    rejectedAfter > rejectedBefore,
    `rejected ${rejectedBefore} → ${rejectedAfter}`,
  )

  // 畸形 bulk 帧：随机字节塞进 sync 流 → 接收端不崩
  try {
    const stream = await attacker.dialProtocol(victim.peerId, SYNC_PROTOCOL)
    const malformed = new Uint8Array([0x03, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x01, 0x02, 0x03])
    stream.send(encodeFrame(malformed))
    await sleep(500)
  } catch {
    /* 忽略 */
  }
  await sleep(1000)
  check('malformed-frame-does-not-crash', victim.getMultiaddrs().length > 0, '节点还活着')
  check(
    'malicious-frame-did-not-pollute-index',
    vIndex.get('atk-nan') === undefined && vIndex.size >= 30,
    `index size=${vIndex.size}`,
  )

  summary =
    '恶意输入：控制组复现了 rbush 被 NaN 毒化（search 由 1 条变 0 条）；' +
    '三层校验（writeElement 早失败 / readElement 当作不存在 / SpatialIndex 硬边界）全部生效；' +
    '恶意 peer 直接写 Y.Doc 的 NaN / ±Infinity / 1e12 / 超长 id / 非法 type 元素' +
    '均未进入受害者的空间索引与渲染结果（白板不空白、进程不崩）；' +
    '超大 update 被守卫拒收（payload-too-large 计数递增）'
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
