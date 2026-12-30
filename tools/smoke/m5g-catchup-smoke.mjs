/**
 * M5 第六轮烟测 ①：1 万元素晚加入追平耗时（DESIGN.md §11.2）。
 *
 * §11.2 的原文门槛与口径：
 *
 *   | 晚加入追平（1 万元素） | < 2s（LAN）/ < 5s（公网） | 从 dialProtocol 到 stateVector 一致 |
 *
 * ## 这一轮之前，为什么这项指标是「不达标」的
 *
 * 不是「慢」，而是**根本同步不过去**。
 *
 * y-protocols 的 sync 协议把「一步的差量」编码成**一帧**（step2 = 差量字节），
 * 而我们的守卫对单帧有 1 MiB 上限（`MAX_UPDATE_BYTES`，§9.4）。
 * 实测（下面的 `full-update-bytes` 断言会现场复核这个数）：
 * 1 万元素文档的全量差量 ≈ 2.49 MiB → **整帧被守卫拒收** →
 * 晚加入的节点永远追不平（stateVector 永远不相等）。
 *
 * 本轮为此新增了 **bulk 分片通道**（`packages/core/src/protocol/bulk.ts`）：
 * 载荷超过 64 KiB 就切成 ≤192 KiB 的片，帧首字节用标签 `3` 区分
 * （y-protocols 的 0/1/2 是 step1/step2/update，不冲突），
 * 接收端重组后再交给 `readSyncFrame()` —— 解析路径与旧格式完全一致。
 * 小载荷仍走旧格式 → 既有的脚本、浏览器端、已部署节点全都不受影响。
 *
 * ## 测量口径
 *
 * 计时起点 = `node.dial()` 调用前（**比 §11.2 的「从 dialProtocol」更保守**：
 *   dialProtocol 发生在 dial 之后，所以从 dial 起算包含全部开销）；
 * 计时终点 = 晚加入节点的 `Y.encodeStateVector` 与房内节点**逐字相等**。
 *
 * ⚠️ 本脚本把 **anti-entropy 兜底关掉**（`antiEntropyIntervalMs: 0`）。
 * 原因：要测的是「入房主动同步」这条路径的**真实耗时**；
 * 若开着 30s 的兜底，万一主动同步失败，兜底会在 30s 后把数据补齐，
 * 测出来的就变成了「30s」而不是「主动同步耗时」。主动同步失败时本脚本会
 * 直接判定 FAIL，不会被兜底掩盖。
 *
 * 运行：npm run smoke:m5g-catchup
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  createDoc,
  writeElement,
  readElement,
  elementsMap,
  MAX_UPDATE_BYTES,
} from '@libp2p-whiteboard/core'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

/** 状态向量签名：stateVector 相等 ⟺ 两端已看到同一批更新 */
function stateVectorSig(doc) {
  return Buffer.from(Y.encodeStateVector(doc)).toString('base64')
}

/** 元素全字段快照（用于跨节点逐元素比对） */
function elementSnapshot(doc) {
  const out = new Map()
  for (const [id, ymap] of elementsMap(doc).entries()) {
    const e = readElement(ymap)
    if (!e) continue
    out.set(id, JSON.stringify(e))
  }
  return out
}

/** 给每个节点分配独立的回环 IP（避开 libp2p 入站连接限流，见 A.19.4） */
let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

// =====================================================================
// 参数
// =====================================================================

/** §11.3 的 v1 元素规模：1 万元素 */
const ELEMENT_COUNT = Number(process.env.M5G_ELEMENTS ?? 10000)
/** §11.2 的 LAN 门槛：2000ms */
const THRESHOLD_MS = Number(process.env.M5G_THRESHOLD_MS ?? 2000)
/** 重复轮数（每轮都是一次全新的晚加入） */
const RUNS = Number(process.env.M5G_RUNS ?? 3)

const TOPIC = '/whiteboard/v1/m5g-catchup'

/** 造一个元素：id 确定、坐标分散在 100×100 的网格上 */
function makeElement(i) {
  return {
    id: `e${i}`,
    type: 'rect',
    x: (i % 100) * 120,
    y: Math.floor(i / 100) * 120,
    w: 100,
    h: 80,
    rotation: 0,
    z: i / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

// =====================================================================
// 主流程
// =====================================================================

const room = { node: null, doc: null, aware: null, provider: null }
const joiners = []
let summary = ''

try {
  console.log(`M5 第六轮 ①  1 万元素晚加入追平（门槛 ${THRESHOLD_MS}ms，LAN）`)

  // ---- 房内节点：装 1 万元素 ----------------------------------------
  const roomNode = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const roomDoc = createDoc()
  const roomAware = new awarenessProtocol.Awareness(roomDoc)
  const roomProvider = new Libp2pYjsProvider(roomNode, roomDoc, roomAware, {
    topic: TOPIC,
    // 兜底关掉：要测的是主动同步路径的真实耗时（见文件头说明）
    antiEntropyIntervalMs: 0,
  })
  Object.assign(room, { node: roomNode, doc: roomDoc, aware: roomAware, provider: roomProvider })

  // 先把 1 万元素写好，再开 provider —— 避免 1 万次 publish 的噪声
  const writeStart = Date.now()
  for (let i = 0; i < ELEMENT_COUNT; i++) {
    writeElement(roomDoc, makeElement(i))
  }
  const writeMs = Date.now() - writeStart
  check(
    'room-has-all-elements',
    elementsMap(roomDoc).size === ELEMENT_COUNT,
    `elements=${elementsMap(roomDoc).size} write=${writeMs}ms`,
  )

  // 全量 update 的字节数 —— 这就是「单帧能不能装下」的关键数
  const fullUpdateBytes = Y.encodeStateAsUpdate(roomDoc).length
  check(
    'full-update-exceeds-single-frame-limit',
    fullUpdateBytes > MAX_UPDATE_BYTES,
    `full=${fullUpdateBytes}B limit=${MAX_UPDATE_BYTES}B ratio=${(fullUpdateBytes / MAX_UPDATE_BYTES).toFixed(2)}x`,
  )

  await roomProvider.start()

  // ---- 逐轮：全新的节点晚加入，测追平耗时 --------------------------
  const roomSig = stateVectorSig(roomDoc)
  const roomSnap = elementSnapshot(roomDoc)
  const elapsedList = []

  for (let run = 1; run <= RUNS; run++) {
    const node = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
    })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    const provider = new Libp2pYjsProvider(node, doc, aware, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
    })
    joiners.push({ node, doc, aware, provider })

    // ★ 计时起点：拨号之前（比「从 dialProtocol 起算」更保守）
    const t0 = Date.now()
    try {
      await node.dial(roomNode.getMultiaddrs()[0])
    } catch (e) {
      check(`run-${run}-dial`, false, String(e))
      continue
    }
    await provider.start()

    // 等 stateVector 逐字相等（轮询 5ms，精度足够）
    let elapsed = -1
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (stateVectorSig(doc) === roomSig) {
        elapsed = Date.now() - t0
        break
      }
      await sleep(5)
    }

    if (elapsed < 0) {
      check(`run-${run}-catchup-under-${THRESHOLD_MS}ms`, false, 'timeout 30s，stateVector 未收敛')
      continue
    }
    elapsedList.push(elapsed)
    check(
      `run-${run}-catchup-under-${THRESHOLD_MS}ms`,
      elapsed < THRESHOLD_MS,
      `elapsed=${elapsed}ms`,
    )

    // 逐元素几何一致（stateVector 相等只是「收到同一批更新」）
    const snap = elementSnapshot(doc)
    let same = snap.size === roomSnap.size
    if (same) {
      for (const [id, json] of roomSnap) {
        if (snap.get(id) !== json) {
          same = false
          break
        }
      }
    }
    check(
      `run-${run}-geometry-identical`,
      same,
      `elements=${snap.size}/${roomSnap.size}`,
    )

    // bulk 通道确实被用上了（否则说明差量没超过阈值，测试没打到点上）
    check(
      `run-${run}-bulk-channel-used`,
      roomProvider.metrics.bulkTransfersSent > 0 && provider.metrics.bulkTransfersReceived > 0,
      `sent=${roomProvider.metrics.bulkTransfersSent} chunks=${roomProvider.metrics.bulkChunksSent} recv=${provider.metrics.bulkTransfersReceived}`,
    )

    // 没有数据丢失：元素数与房内完全一致
    check(
      `run-${run}-no-data-loss`,
      elementsMap(doc).size === ELEMENT_COUNT,
      `elements=${elementsMap(doc).size}`,
    )

    console.log(
      `  第 ${run}/${RUNS} 轮：追平耗时 ${elapsed}ms（门槛 ${THRESHOLD_MS}ms），` +
        `bulk 分片 ${roomProvider.metrics.bulkChunksSent} 片`,
    )

    // 收尾：退订 + 停节点，让下一轮从干净状态开始
    await Promise.race([Promise.resolve(provider.stop()), sleep(2000)])
    await stopNode(node)
  }

  // ---- 汇总 --------------------------------------------------------
  if (elapsedList.length > 0) {
    const max = Math.max(...elapsedList)
    const min = Math.min(...elapsedList)
    const avg = elapsedList.reduce((a, b) => a + b, 0) / elapsedList.length
    check(
      'all-runs-under-threshold',
      elapsedList.every((e) => e < THRESHOLD_MS),
      `runs=${elapsedList.length} min=${min}ms avg=${avg.toFixed(0)}ms max=${max}ms`,
    )
    summary =
      `晚加入追平：${ELEMENT_COUNT} 元素 / ${RUNS} 轮，` +
      `min ${min}ms · avg ${avg.toFixed(0)}ms · max ${max}ms（门槛 ${THRESHOLD_MS}ms，LAN）；` +
      `全量差量 ${(fullUpdateBytes / 1024 / 1024).toFixed(2)} MiB` +
      (fullUpdateBytes > MAX_UPDATE_BYTES
        ? ` > 单帧上限 ${(MAX_UPDATE_BYTES / 1024 / 1024).toFixed(0)} MiB，走 bulk 分片通道` +
          `（${roomProvider.metrics.bulkChunksSent} 片 / ${roomProvider.metrics.bulkTransfersSent} 次传输）`
        : `（未超单帧上限 ${(MAX_UPDATE_BYTES / 1024 / 1024).toFixed(0)} MiB —— 缩小规模时属预期）`)
  } else {
    check('all-runs-under-threshold', false, '没有任何一轮完成')
    summary = '晚加入追平：全部失败'
  }
} catch (e) {
  check('unexpected-error', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
} finally {
  for (const j of joiners) {
    try {
      await Promise.race([Promise.resolve(j.provider.stop()), sleep(1500)])
    } catch {
      /* 忽略 */
    }
    try {
      j.aware.destroy()
    } catch {
      /* 忽略 */
    }
    await stopNode(j.node)
  }
  if (room.node) {
    try {
      await Promise.race([Promise.resolve(room.provider.stop()), sleep(1500)])
    } catch {
      /* 忽略 */
    }
    try {
      room.aware.destroy()
    } catch {
      /* 忽略 */
    }
    await stopNode(room.node)
  }
}

console.log('')
console.log(summary)
console.log('')
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
