/**
 * M5 第六轮烟测 ②：断线重连（DESIGN.md §11.1）。
 *
 * §11.1 的原文门槛与口径：
 *
 *   | 断线重连 | 离线 60s 编辑后重连，diff 收敛 100%，无数据丢失 |
 *
 * ## 本轮修掉的两个真实缺陷
 *
 * ① `provider.stop()` **不摘监听器**（doc 'update' / pubsub 'message' / awareness 'update'）。
 *    start→stop→start 之后，同一次本地编辑会被广播**两次**（两个残留监听器都还活着），
 *    而且旧监听器会一直持有旧的 provider 状态。
 *
 * ② `syncedPeers` **从不清理**。节点掉线再上线时，`onPeerConnected()` 会因为
 *    「这个 peer 同步过一次」而直接 return → **重连后不会重新同步**，
 *    只能干等 30s 的 anti-entropy 兜底。
 *    修法：监听 `peer:disconnect` 把断开的 peer 移出 `syncedPeers`；
 *    并且 `stop()` 时清空 `syncedPeers`（离线期间房间里的改动我们一条都没收到）。
 *
 * ## 两个场景
 *
 * - **场景 A（应用层重连）**：C 调用 `provider.stop()`（退订 topic、停兜底），
 *   相当于「退出了房间」；60s 后 `provider.start()` 重新入房。
 * - **场景 B（网络层重连）**：C 的 libp2p 连接被关闭（网络分区），
 *   provider 仍在运行；60s 后重新拨号 → 触发 `peer:connect` → 主动重同步。
 *
 * ⚠️ 场景 B 有个坑：**光关连接造不出离线窗口**。kad-dht 会给路由表里的 peer
 * 打 `keep-alive-kad-dht` 标签，libp2p 的 ReconnectQueue 一看到 `peer:disconnect`
 * 就立刻重拨 → 连接 1 秒内就回来了，C 照样收得到增量（「离线」断言直接失败）。
 * 必须**先摘 keep-alive 标签、再关连接**（实测：摘标签后 12s 内连接数稳定为 0）。
 *
 * ⚠️ 本脚本把 **anti-entropy 兜底关掉**（`antiEntropyIntervalMs: 0`）。
 * 原因：兜底会在 30s 后把数据补齐，若重连同步路径是坏的，
 * 兜底会把「重连后靠兜底慢慢补上」伪装成「重连成功」。
 * 关掉之后，**只有重连同步路径本身**能让 C 收敛 —— 测的才是重连。
 *
 * 运行：npm run smoke:m5g-reconnect
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { createDoc, writeElement, readElement, elementsMap } from '@libp2p-whiteboard/core'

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

function stateVectorSig(doc) {
  return Buffer.from(Y.encodeStateVector(doc)).toString('base64')
}

function elementSnapshot(doc) {
  const out = new Map()
  for (const [id, ymap] of elementsMap(doc).entries()) {
    const e = readElement(ymap)
    if (!e) continue
    out.set(id, JSON.stringify(e))
  }
  return out
}

let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

/**
 * 摘掉 peer store 里的 keep-alive 标签。
 *
 * ⚠️ **这是「网络分区」能成立的前提**（实测，见 DESIGN.md 附录 A.20）：
 *   kad-dht 会给路由表里的 peer 打上 `keep-alive-kad-dht` 标签；
 *   libp2p 的 ReconnectQueue 监听 `peer:disconnect`，只要对方带 keep-alive 标签
 *   就**立刻重拨**（retries=5，退避 1s 起）。
 *   → 直接 `conn.close()` 的话，连接会在 1 秒内被自动接回来，
 *     「离线 60s」窗口根本不存在（C 照样收得到增量）。
 *   实测：摘掉标签后关连接，12s 内连接数稳定为 0。
 *
 * 所以「断线」必须先摘标签、再关连接；「上线」则是显式重新拨号
 * （模拟用户网络恢复后重新连上房间）。
 */
async function stripKeepAliveTags(node) {
  const peers = await node.peerStore.all()
  let stripped = 0
  for (const peer of peers) {
    const keys = [...peer.tags.keys()].filter((k) => k.startsWith('keep-alive'))
    if (keys.length === 0) continue
    const tags = {}
    for (const k of keys) tags[k] = undefined
    await node.peerStore.merge(peer.id, { tags })
    stripped += keys.length
  }
  return stripped
}

// =====================================================================
// 参数
// =====================================================================

/** §11.1 要求的离线时长（毫秒） */
const OFFLINE_MS = Number(process.env.M5G_OFFLINE_MS ?? 60_000)
/** 离线窗口内每隔多久编辑一次 */
const EDIT_INTERVAL_MS = 5_000
/** 每次编辑写几个元素 */
const EDITS_PER_BATCH = 5
/** 收敛等待上限 */
const CONVERGE_TIMEOUT_MS = Number(process.env.M5G_CONVERGE_TIMEOUT_MS ?? 60_000)

const TOPIC = '/whiteboard/v1/m5g-reconnect'

let elementSeq = 0
function makeElement(tag) {
  const n = elementSeq++
  return {
    id: `${tag}-e${n}`,
    type: 'rect',
    x: (n % 100) * 120,
    y: Math.floor(n / 100) * 120,
    w: 100,
    h: 80,
    rotation: 0,
    z: n / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

/** 等所有节点 stateVector 逐字相等且连续两轮稳定 */
async function waitAllConverged(cluster, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastSig = ''
  let stable = 0
  while (Date.now() < deadline) {
    const sigs = cluster.map((c) => stateVectorSig(c.doc))
    const allEqual = sigs.every((s) => s === sigs[0])
    if (allEqual) {
      if (sigs[0] === lastSig) {
        stable++
        if (stable >= 2) return true
      } else {
        stable = 0
        lastSig = sigs[0]
      }
    } else {
      stable = 0
      lastSig = ''
    }
    await sleep(100)
  }
  return false
}

async function makeNode() {
  const node = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const doc = createDoc()
  const aware = new awarenessProtocol.Awareness(doc)
  const provider = new Libp2pYjsProvider(node, doc, aware, {
    topic: TOPIC,
    // 兜底关掉：重连必须靠重连同步路径本身收敛（见文件头说明）
    antiEntropyIntervalMs: 0,
  })
  return { node, doc, aware, provider }
}

const cluster = []
let summary = ''

try {
  console.log(`M5 第六轮 ②  断线重连（离线 ${OFFLINE_MS / 1000}s 编辑后重连，diff 收敛 100%、无数据丢失）`)

  // ---- 建立 3 节点集群 ---------------------------------------------
  for (let i = 0; i < 3; i++) cluster.push(await makeNode())
  const [A, B, C] = cluster

  for (let i = 0; i < cluster.length; i++) {
    for (let j = 0; j < cluster.length; j++) {
      if (i === j) continue
      try {
        await cluster[i].node.dial(cluster[j].node.getMultiaddrs()[0])
      } catch {
        /* 忽略拨号失败 */
      }
    }
  }
  for (const c of cluster) await c.provider.start()

  // 等 mesh 成形（双方都把对方算作订阅者）
  await sleep(3000)

  // ---- 基线：先编辑一轮并收敛 ---------------------------------------
  const baselineTag = 'base'
  for (let i = 0; i < 10; i++) writeElement(A.doc, makeElement(baselineTag))
  for (let i = 0; i < 10; i++) writeElement(B.doc, makeElement(baselineTag))
  const baseOk = await waitAllConverged(cluster, 30_000)
  check('baseline-converged', baseOk, `elements=${elementsMap(A.doc).size}`)

  const scenarios = [
    {
      name: 'A',
      title: '应用层重连（provider.stop() → provider.start()）',
      goOffline: async () => {
        await C.provider.stop()
      },
      comeOnline: async () => {
        await C.provider.start()
      },
    },
    {
      name: 'B',
      title: '网络层重连（关闭连接 → 重新拨号，触发 peer:connect）',
      goOffline: async () => {
        // 造真正的网络分区：先摘 keep-alive 标签（否则 libp2p 会立刻重拨），
        // 再关掉 C 的所有连接（provider 继续运行）。
        for (const c of cluster) await stripKeepAliveTags(c.node)
        for (const conn of C.node.getConnections()) {
          try {
            await conn.close()
          } catch {
            /* 忽略 */
          }
        }
        await sleep(1500) // 等 peer:disconnect 事件被处理
      },
      comeOnline: async () => {
        await C.node.dial(A.node.getMultiaddrs()[0])
      },
    },
  ]

  for (const sc of scenarios) {
    console.log(`\n  场景 ${sc.name}：${sc.title}`)
    const peerSyncsBefore = C.provider.metrics.peerSyncs
    const expectedIds = new Set(elementsMap(A.doc).keys())

    // ---- 离线 -----------------------------------------------------
    await sc.goOffline()
    const offlineSig = stateVectorSig(C.doc)

    // 离线窗口内房间继续编辑（只改 A/B，C 不参与）
    const offlineStart = Date.now()
    let batches = 0
    while (Date.now() - offlineStart < OFFLINE_MS) {
      await sleep(EDIT_INTERVAL_MS)
      for (let i = 0; i < EDITS_PER_BATCH; i++) {
        writeElement(A.doc, makeElement(`s${sc.name}`))
      }
      for (let i = 0; i < EDITS_PER_BATCH; i++) {
        writeElement(B.doc, makeElement(`s${sc.name}`))
      }
      batches++
      for (const id of elementsMap(A.doc).keys()) expectedIds.add(id)
    }

    // C 在离线期间**确实一条都没收到**
    check(
      `scenario-${sc.name}-stayed-offline`,
      stateVectorSig(C.doc) === offlineSig,
      `offline=${OFFLINE_MS / 1000}s batches=${batches} cElements=${elementsMap(C.doc).size}`,
    )
    // A 与 B 期间是收敛的
    const abOk = await waitAllConverged([A, B], 30_000)
    check(`scenario-${sc.name}-room-converged-while-offline`, abOk, `elements=${elementsMap(A.doc).size}`)

    // ---- 重连 -----------------------------------------------------
    const t0 = Date.now()
    await sc.comeOnline()
    const converged = await waitAllConverged(cluster, CONVERGE_TIMEOUT_MS)
    const elapsed = Date.now() - t0

    check(
      `scenario-${sc.name}-reconverged`,
      converged,
      `elapsed=${elapsed}ms sigs=${cluster.map((c) => stateVectorSig(c.doc)).join('|').slice(0, 40)}…`,
    )

    // 走的是「主动重同步」路径而不是别的
    const peerSyncsDelta = C.provider.metrics.peerSyncs - peerSyncsBefore
    check(
      `scenario-${sc.name}-active-resync-used`,
      peerSyncsDelta > 0,
      `peerSyncs+${peerSyncsDelta} elapsed=${elapsed}ms`,
    )

    // 无数据丢失：离线期间写的元素一个都不能少
    const missing = []
    for (const id of expectedIds) {
      const ymap = elementsMap(C.doc).get(id)
      if (!ymap || !readElement(ymap)) missing.push(id)
    }
    check(
      `scenario-${sc.name}-no-data-loss`,
      missing.length === 0,
      `expected=${expectedIds.size} got=${elementsMap(C.doc).size} missing=${missing.length}`,
    )

    // 逐元素几何一致
    const snapC = elementSnapshot(C.doc)
    const snapA = elementSnapshot(A.doc)
    let same = snapC.size === snapA.size
    if (same) {
      for (const [id, json] of snapA) {
        if (snapC.get(id) !== json) {
          same = false
          break
        }
      }
    }
    check(`scenario-${sc.name}-geometry-identical`, same, `elements=${snapC.size}/${snapA.size}`)

    console.log(
      `  场景 ${sc.name}：重连后 ${elapsed}ms 收敛（主动重同步 ${peerSyncsDelta} 次），` +
        `元素 ${snapC.size} 个，离线编辑 ${batches} 批`,
    )

    // 场景 B 之后 C 的连接要恢复，否则下一轮没法做
    if (sc.name === 'B') {
      await C.provider.stop()
      await C.provider.start()
      await sleep(1500)
    }
  }

  // ---- 汇总 --------------------------------------------------------
  const finalConverged = await waitAllConverged(cluster, 30_000)
  check('final-all-converged', finalConverged, `elements=${elementsMap(A.doc).size}`)
  summary =
    `断线重连：3 节点 / 离线 ${OFFLINE_MS / 1000}s 编辑后重连，` +
    `两个场景（应用层 stop→start、网络层断连→重拨）均收敛，` +
    `stateVector 逐字相等、逐元素几何一致、离线期间编辑零丢失`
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
    await stopNode(c.node)
  }
}

console.log('')
console.log(summary)
console.log('')
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
