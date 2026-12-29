/**
 * M1 加固烟测：晚加入自动同步 / 三节点收敛 / 重连 / 攻击面 / 浏览器 IndexedDB。
 *
 * 与 m1-smoke.mjs 的分工：
 *   - m1-smoke.mjs      → M1 首个里程碑（鉴权 / 限流 / 指标 / anti-entropy / SQLite 持久化）
 *   - 本脚本            → 补齐 m1-smoke 明确列为「未做」的那几项：
 *                          ① 晚加入**自动**同步（此前只有手动 syncWith）
 *                          ② 多节点（>2）收敛
 *                          ③ 重连后重新同步 + awareness 全量补发
 *                          ④ 攻击面（洪泛限流 / 超大载荷）在真实网络下的表现
 *                          ⑤ 浏览器 IndexedDB 后端（用 fake-indexeddb 提供浏览器 API）
 *
 * 运行：npm run smoke:m1b
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { createDoc, elementsMap, writeElement, ORIGIN } from '@libp2p-whiteboard/core'
import { openIndexedDbPersistence } from '@libp2p-whiteboard/app'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 15_000, step = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await sleep(step)
  }
  return false
}

async function stopNode(node) {
  try {
    await Promise.resolve(node?.stop?.())
  } catch {
    // 忽略
  }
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

/** 等 GossipSub 的 mesh 成形：双方互相看见对方订阅了 topic */
async function waitMesh(nodes, topic, timeoutMs = 25_000) {
  return waitFor(() => {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i].services.pubsub.getSubscribers?.(topic) ?? []
        const b = nodes[j].services.pubsub.getSubscribers?.(topic) ?? []
        if (
          !a.some((p) => String(p) === nodes[j].peerId.toString()) ||
          !b.some((p) => String(p) === nodes[i].peerId.toString())
        ) {
          return false
        }
      }
    }
    return true
  }, timeoutMs)
}

/** 建立节点并互相拨号 */
async function makeCluster(count, topic, providerOptions = {}) {
  const cluster = []
  for (let i = 0; i < count; i++) {
    const node = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    const options =
      typeof providerOptions === 'function' ? providerOptions(i, node) : providerOptions
    const provider = new Libp2pYjsProvider(node, doc, aware, { topic, ...options })
    cluster.push({ node, doc, aware, provider })
  }
  // 全互联
  for (let i = 0; i < cluster.length; i++) {
    for (let j = 0; j < cluster.length; j++) {
      if (i === j) continue
      try {
        await cluster[i].node.dial(cluster[j].node.getMultiaddrs()[0])
      } catch {
        // 忽略拨号失败，等 waitMesh 判断
      }
    }
  }
  await waitFor(
    () => cluster.every((c) => c.node.getConnections().length >= count - 1),
    20_000,
  )
  for (const c of cluster) await c.provider.start()
  return cluster
}

async function teardown(cluster) {
  for (const c of cluster) {
    try {
      await c.provider.stop?.()
    } catch {
      /* 忽略 */
    }
    await stopNode(c.node)
  }
}

// =====================================================================
// 1. 三节点收敛：>2 节点时 anti-entropy 必须逐个补齐，且幂等
// =====================================================================
{
  const topic = '/whiteboard/v1/hard-3node'
  let cluster = []
  try {
    cluster = await makeCluster(3, topic, { antiEntropyIntervalMs: 0 })
    const meshReady = await waitMesh(cluster.map((c) => c.node), topic)
    check('3node-mesh-ready', meshReady)
    await sleep(2000)

    const [A, B, C] = cluster

    // 1.1 三方各写一条，实时路径应让所有人收敛
    writeElement(A.doc, el('n-a'))
    writeElement(B.doc, el('n-b'))
    writeElement(C.doc, el('n-c'))
    const converged = await waitFor(
      () =>
        cluster.every((c) => {
          const keys = elementsMap(c.doc)
          return keys.has('n-a') && keys.has('n-b') && keys.has('n-c')
        }),
      20_000,
    )
    check(
      '3node-realtime-convergence',
      converged,
      cluster
        .map((c, i) => `${'ABC'[i]}:${[...elementsMap(c.doc).keys()].join('|')}`)
        .join(' '),
    )

    // 1.2 人为造漏包：把一条增量以 SNAPSHOT 来源注入 C（绕过 GossipSub 广播）
    const shadow = createDoc()
    writeElement(shadow, el('n-gap'))
    Y.applyUpdate(C.doc, Y.encodeStateAsUpdate(shadow), ORIGIN.SNAPSHOT)
    await sleep(1500)
    check(
      '3node-gap-injected',
      elementsMap(C.doc).has('n-gap') &&
        !elementsMap(A.doc).has('n-gap') &&
        !elementsMap(B.doc).has('n-gap'),
      `A:${[...elementsMap(A.doc).keys()].join('|')} B:${[...elementsMap(B.doc).keys()].join('|')} C:${[...elementsMap(C.doc).keys()].join('|')}`,
    )

    // 1.3 C 发起一轮 anti-entropy：它要逐个补推给 A 和 B（**推**的方向）
    const pushReport = await C.provider.antiEntropyTick()
    check(
      '3node-anti-entropy-checks-all-peers',
      pushReport.checked >= 2,
      JSON.stringify(pushReport),
    )
    check(
      '3node-anti-entropy-push-counted',
      C.provider.metrics.antiEntropyPushes >= 2,
      `pushes=${C.provider.metrics.antiEntropyPushes} report=${JSON.stringify(pushReport)}`,
    )
    const repaired = await waitFor(
      () => elementsMap(A.doc).has('n-gap') && elementsMap(B.doc).has('n-gap'),
      20_000,
    )
    check(
      '3node-anti-entropy-repairs-both-peers',
      repaired,
      `A:${[...elementsMap(A.doc).keys()].join('|')} B:${[...elementsMap(B.doc).keys()].join('|')} report=${JSON.stringify(pushReport)}`,
    )

    // 1.4 **拉**的方向：再造一条只存在于 B 的漏包，A 跑一轮 anti-entropy 应从 B 拉回来。
    // ⚠️ 指标口径（DESIGN.md §149）：`antiEntropyRepairs` = 「本地 state vector 发生变化」，
    // 也就是**本端从对端补回数据**。C 是数据最多的那端，它的 repairs 本来就该是 0，
    // 它做的是「推」（antiEntropyPushes）；能拉回来的是缺数据的 A。
    const shadow2 = createDoc()
    writeElement(shadow2, el('n-gap2'))
    Y.applyUpdate(B.doc, Y.encodeStateAsUpdate(shadow2), ORIGIN.SNAPSHOT)
    await sleep(1000)
    const pullReport = await A.provider.antiEntropyTick()
    const pulled = await waitFor(() => elementsMap(A.doc).has('n-gap2'), 20_000)
    check(
      '3node-anti-entropy-pull-repairs',
      pulled && pullReport.repaired >= 1,
      `A:${[...elementsMap(A.doc).keys()].join('|')} report=${JSON.stringify(pullReport)}`,
    )
    check(
      '3node-anti-entropy-repair-counted',
      A.provider.metrics.antiEntropyRepairs >= 1,
      `A repairs=${A.provider.metrics.antiEntropyRepairs} C repairs=${C.provider.metrics.antiEntropyRepairs}`,
    )

    // 1.5 幂等：再跑一轮不应产生新修复
    const before = A.provider.metrics.antiEntropyRepairs
    await A.provider.antiEntropyTick()
    check(
      '3node-anti-entropy-idempotent',
      A.provider.metrics.antiEntropyRepairs === before,
      `before=${before} after=${A.provider.metrics.antiEntropyRepairs}`,
    )

    // 1.6 C 再跑一轮把 n-gap2 拉回来，三方最终状态一致
    await C.provider.antiEntropyTick()
    await waitFor(() => elementsMap(C.doc).has('n-gap2'), 20_000)
    const svA = Buffer.from(Y.encodeStateVector(A.doc)).toString('base64')
    const svB = Buffer.from(Y.encodeStateVector(B.doc)).toString('base64')
    const svC = Buffer.from(Y.encodeStateVector(C.doc)).toString('base64')
    check('3node-state-vectors-identical', svA === svB && svB === svC, `${svA} | ${svB} | ${svC}`)
  } catch (err) {
    check('3node-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

// =====================================================================
// 2. 晚加入自动同步：新人**不手动调 syncWith** 也应拿到全量历史
// =====================================================================
{
  const topic = '/whiteboard/v1/hard-latejoin'
  let cluster = []
  try {
    cluster = await makeCluster(2, topic, { antiEntropyIntervalMs: 0 })
    const [A] = cluster
    await waitMesh(cluster.map((c) => c.node), topic)
    await sleep(1500)

    writeElement(A.doc, el('late-1'))
    await sleep(1000)
    check('latejoin-seed-written', elementsMap(A.doc).has('late-1'))

    // 新人入房：只 start()，不做任何手工 syncWith
    const nodeC = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    const docC = createDoc()
    const awareC = new awarenessProtocol.Awareness(docC)
    const provC = new Libp2pYjsProvider(nodeC, docC, awareC, {
      topic,
      antiEntropyIntervalMs: 0,
    })
    try {
      await nodeC.dial(A.node.getMultiaddrs()[0])
      await waitFor(() => nodeC.getConnections().length > 0, 10_000)
      await provC.start()

      const got = await waitFor(() => elementsMap(docC).has('late-1'), 30_000)
      check(
        'latejoin-auto-sync',
        got,
        `C keys: ${[...elementsMap(docC).keys()].join('|')} peerSyncs=${provC.metrics.peerSyncs}`,
      )
      check(
        'latejoin-peer-sync-counted',
        provC.metrics.peerSyncs >= 1,
        `peerSyncs=${provC.metrics.peerSyncs} peerSyncErrors=${provC.metrics.peerSyncErrors}`,
      )
      // 反向：新人的数据也要能推给老成员
      writeElement(docC, el('late-2'))
      const back = await waitFor(() => elementsMap(A.doc).has('late-2'), 20_000)
      check('latejoin-push-back', back, `A keys: ${[...elementsMap(A.doc).keys()].join('|')}`)
    } finally {
      try {
        await provC.stop?.()
      } catch {
        /* 忽略 */
      }
      await stopNode(nodeC)
    }
  } catch (err) {
    check('latejoin-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

// =====================================================================
// 3. 重连：换节点后自动重新同步 + awareness 全量补发
// =====================================================================
{
  const topic = '/whiteboard/v1/hard-reconnect'
  let cluster = []
  try {
    cluster = await makeCluster(2, topic, { antiEntropyIntervalMs: 0 })
    const [A, B] = cluster
    await waitMesh(cluster.map((c) => c.node), topic)
    await sleep(1500)

    // A 设置 awareness 状态
    A.aware.setLocalStateField('user', { name: 'alice' })
    await sleep(1500)

    // 3.1 awareness 通过通道到 B
    const awareReached = await waitFor(
      () => {
        const state = B.aware.getStates().get(A.aware.clientID)
        return state?.user?.name === 'alice'
      },
      20_000,
    )
    check(
      'reconnect-awareness-reaches-peer',
      awareReached,
      JSON.stringify([...B.aware.getStates().entries()].map(([k, v]) => [k, v])),
    )

    // 3.2 断开 B，再来一个「新 B」重连
    await stopNode(B.node)
    writeElement(A.doc, el('after-reconnect'))
    await sleep(500)

    const nodeB2 = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    const docB2 = createDoc()
    const awareB2 = new awarenessProtocol.Awareness(docB2)
    const provB2 = new Libp2pYjsProvider(nodeB2, docB2, awareB2, {
      topic,
      antiEntropyIntervalMs: 0,
    })
    try {
      await nodeB2.dial(A.node.getMultiaddrs()[0])
      await waitFor(() => nodeB2.getConnections().length > 0, 10_000)
      await provB2.start()

      const gotData = await waitFor(() => elementsMap(docB2).has('after-reconnect'), 30_000)
      check(
        'reconnect-auto-resync',
        gotData,
        `B2 keys: ${[...elementsMap(docB2).keys()].join('|')} peerSyncs=${provB2.metrics.peerSyncs}`,
      )

      // 3.3 awareness 全量补发：老成员 alice 的状态必须到新节点
      const awareAfter = await waitFor(
        () => {
          const state = awareB2.getStates().get(A.aware.clientID)
          return state?.user?.name === 'alice'
        },
        25_000,
      )
      check(
        'reconnect-awareness-full-resend',
        awareAfter,
        JSON.stringify([...awareB2.getStates().entries()].map(([k, v]) => [k, v])),
      )
      check(
        'reconnect-awareness-exchange-counted',
        provB2.metrics.awarenessExchanges >= 1 || A.provider.metrics.awarenessExchanges >= 1,
        `B2 exchanges=${provB2.metrics.awarenessExchanges} A exchanges=${A.provider.metrics.awarenessExchanges}`,
      )
    } finally {
      try {
        await provB2.stop?.()
      } catch {
        /* 忽略 */
      }
      await stopNode(nodeB2)
    }
  } catch (err) {
    check('reconnect-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

// =====================================================================
// 4. 攻击面（真实网络）：洪泛限流 / 超大载荷 / 单 peer 不拖垮全房
// =====================================================================
{
  const topic = '/whiteboard/v1/hard-attack'
  let cluster = []
  try {
    cluster = await makeCluster(3, topic, (i) =>
      i === 0
        ? {
            // A 收紧：容量 3、不补充、单包上限 4 KiB
            antiEntropyIntervalMs: 0,
            rate: { capacity: 3, refillPerSec: 0 },
            maxPayloadBytes: 4096,
          }
        : { antiEntropyIntervalMs: 0 },
    )
    const [A, B, C] = cluster

    await waitMesh(cluster.map((c) => c.node), topic)
    await sleep(1500)

    // 4.1 洪泛：B 连发 30 条
    for (let i = 0; i < 30; i++) writeElement(B.doc, el(`flood-${i}`))
    await sleep(2500)
    const rateLimited = A.provider.metrics.rejected['rate-limited']
    check('attack-flood-rate-limited', rateLimited > 0, `rate-limited=${rateLimited}`)
    check(
      'attack-flood-bounded-by-capacity',
      rateLimited >= 25,
      `期望大部分被限流（容量 3），实际 rate-limited=${rateLimited}`,
    )

    // 4.2 单个洪水 peer 不拖垮整个房间：C 的消息按自己的桶计量，应被放行
    writeElement(C.doc, el('c-legit'))
    const legitOk = await waitFor(() => elementsMap(A.doc).has('c-legit'), 15_000)
    check('attack-isolated-peer-not-blocked', legitOk, `A keys: ${[...elementsMap(A.doc).keys()].join('|')}`)

    // 4.3 超大载荷：C 发一个远大于 4 KiB 的增量
    const big = 'x'.repeat(64 * 1024)
    writeElement(C.doc, el('big-1', { text: big }))
    await sleep(2500)
    check(
      'attack-oversized-rejected',
      A.provider.metrics.rejected['payload-too-large'] > 0,
      `payload-too-large=${A.provider.metrics.rejected['payload-too-large']}`,
    )
    check(
      'attack-oversized-not-applied',
      !elementsMap(A.doc).has('big-1'),
      `A keys: ${[...elementsMap(A.doc).keys()].join('|')}`,
    )

    // 4.4 Provider 没崩，且拒绝原因分类计数齐全
    const m = A.provider.metrics
    check(
      'attack-metrics-alive',
      typeof m.rateLimited === 'undefined' &&
        m.rejected['rate-limited'] > 0 &&
        m.rejected['payload-too-large'] > 0 &&
        m.appliedUpdates > 0,
      JSON.stringify(m),
    )
  } catch (err) {
    check('attack-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

// =====================================================================
// 5. 浏览器 IndexedDB 后端（fake-indexeddb 提供浏览器 API）
// =====================================================================
{
  try {
    // fake-indexeddb 在 Node 里实现 indexedDB / IDBKeyRange 等浏览器 API
    await import('fake-indexeddb/auto')
    check(
      'indexeddb-api-available',
      typeof globalThis.indexedDB !== 'undefined' &&
        typeof globalThis.IDBKeyRange !== 'undefined',
    )

    const name = `wb-smoke-${Date.now()}`
    const doc1 = createDoc()
    const p1 = await openIndexedDbPersistence(name, doc1)
    await p1.restore(doc1)
    writeElement(doc1, el('idb-1'))
    await sleep(500)
    await p1.flush()
    await p1.destroy()
    check('indexeddb-adapter-kind', p1.kind === 'indexeddb')

    // 重新打开同一个库 → 历史应被恢复
    const doc2 = createDoc()
    const p2 = await openIndexedDbPersistence(name, doc2)
    await p2.restore(doc2)
    check(
      'indexeddb-restores-history',
      elementsMap(doc2).has('idb-1'),
      `keys: ${[...elementsMap(doc2).keys()].join('|')}`,
    )
    await p2.destroy()
  } catch (err) {
    check('indexeddb-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  }
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed})`)
process.exit(failed === 0 ? 0 : 1)
