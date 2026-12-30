/**
 * M5 第五轮烟测：5 节点同 mesh 的**增量同步延迟**采样。
 *
 * §11.2 的第一行指标至今没有实测过：
 *
 *   | 增量同步延迟（同 mesh） | P50 < 100ms，P95 < 300ms | 单元素坐标变更，消息大小 < 1KB，5 节点局域网，采样 ≥10,000 次 |
 *
 * 本脚本按这个口径逐条落实：
 *   - **5 个真实 libp2p 节点**，TCP 直连（局域网口径），同一 GossipSub topic；
 *   - 每次采样只做**一个元素的坐标变更**（不是新建），保证增量消息体小；
 *   - **采样 ≥10,000 次**，串行进行（等所有对端都收到再采下一次），避免延迟互相污染；
 *   - 延迟口径 = 从源节点写入完成 → 对端 doc 里观察到该坐标生效；
 *   - 同时测量**每次采样的消息体大小**（相对上一次 state vector 的差量），
 *     断言 < 1KB。
 *
 * ⚠️ 采样速率必须**低于产品的限流阈值**（实测踩坑，详见 DESIGN.md 附录 A.19.4）：
 * provider 的房间守卫带**按发布者计量的令牌桶**（DESIGN.md §9.4：
 * `capacity = 50`、`refillPerSec = 25`，见 packages/core/src/protocol/rate-limit.ts），
 * 超限的包**丢弃并计分**。若压测以 ~100 次/秒发布（实测），令牌桶约 1 秒内被抽干，
 * 之后对端**全部拒收**（`metrics.rejected['rate-limited']` 持续增长），
 * 采样会卡在第 ~75 次不动 —— 测到的是限流器，不是网络延迟。
 * 因此这里把发布速率压到 **20 次/秒**（< 25/s 的匀速补充速率），
 * 并显式断言 `rate-limited` 拒收数为 0。
 *
 * 匹配方式不能用 update 字节哈希：Yjs 的 `applyUpdate` 会**重新编码**该次 apply 产生的
 * update，字节不保证与源端一致。改用「单调递增的坐标值」做精确匹配：
 * 第 n 次采样把探针元素的 x 写成 n，对端只在读到 x === n 时才记录延迟。
 *
 * 运行：npm run smoke:m5f-latency
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { createDoc, elementsMap, writeElement, readElement } from '@libp2p-whiteboard/core'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 15_000, step = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let value
    try {
      value = fn()
    } catch {
      value = false
    }
    if (value) return true
    await sleep(step)
  }
  return false
}

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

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

async function makeCluster(count, topic, providerOptions = {}) {
  const cluster = []
  for (let i = 0; i < count; i++) {
    const node = await createNode({
      role: 'node',
      listen: ['/ip4/127.0.0.1/tcp/0'],
      // 关掉 mDNS：mesh 由 pubsub 订阅关系成形，mDNS 只贡献后台噪音，
      // 而本脚本测的是延迟（对背景流量敏感）。与收敛脚本口径保持一致。
      discovery: { mdns: false },
    })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    const provider = new Libp2pYjsProvider(node, doc, aware, { topic, ...providerOptions })
    cluster.push({ node, doc, aware, provider })
  }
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
    try {
      c.aware.destroy()
    } catch {
      /* 忽略 */
    }
    await stopNode(c.node)
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

// =====================================================================
// 增量同步延迟采样
// =====================================================================

const NODE_COUNT = 5
/** 采样次数（§11.2 要求 ≥10,000） */
const SAMPLES = Number(process.env.M5F_LAT_SAMPLES ?? 10_000)
/**
 * 采样速率（次/秒）。
 *
 * ⚠️ 必须**低于守卫令牌桶的匀速补充速率 25/s**（§9.4：`capacity 50` / `refillPerSec 25`），
 * 否则超限的包会被丢弃并计分（`rejected['rate-limited']`），压测卡在第 ~75 次采样，
 * 测到的是限流器而不是网络延迟。取 20/s 留 5/s 余量。
 */
const SAMPLE_RATE = Number(process.env.M5F_LAT_RATE ?? 20)
/** 相邻两次写入之间的最小间隔（毫秒） */
const SAMPLE_INTERVAL_MS = 1000 / SAMPLE_RATE
/** P50 门槛（毫秒） */
const P50_LIMIT_MS = 100
/** P95 门槛（毫秒） */
const P95_LIMIT_MS = 300
/** 单条增量消息体上限（字节） */
const MAX_UPDATE_BYTES = 1024
/** 单次采样的等待上限（毫秒） */
const SAMPLE_TIMEOUT_MS = 5_000
const PROBE_ID = 'latency-probe'

{
  const topic = '/whiteboard/v1/m5f-latency'
  let cluster = []
  try {
    cluster = await makeCluster(NODE_COUNT, topic, { antiEntropyIntervalMs: 0 })
    const meshReady = await waitMesh(cluster.map((c) => c.node), topic)
    check('cluster-mesh-ready', meshReady, `nodes=${NODE_COUNT}`)
    await waitMesh(cluster.map((c) => c.node), `${topic}/aw`, 25_000)

    const [src, ...peers] = cluster
    const peersCount = peers.length

    // 探针元素先建一次，之后每次采样只改它的坐标
    const probe = {
      id: PROBE_ID,
      type: 'rect',
      x: 0,
      y: 0,
      w: 100,
      h: 50,
      rotation: 0,
      z: 1,
      styleId: '',
      version: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    writeElement(src.doc, { ...probe })

    /** 每个对端的采样记录：pending = 等待中的采样序号 */
    const peerState = peers.map(() => ({ pending: 0, latencies: [] }))
    /** 源端记录每个采样序号的写入时刻 */
    const writeAt = []

    for (let pi = 0; pi < peers.length; pi++) {
      const peer = peers[pi]
      const st = peerState[pi]
      peer.doc.on('update', () => {
        const ymap = elementsMap(peer.doc).get(PROBE_ID)
        const e = ymap ? readElement(ymap) : null
        if (!e) return
        // 探针 x 是单调递增的采样序号；对端读到第 n 号就说明第 n 次采样已到达
        const n = Math.round(e.x)
        if (st.pending < n && writeAt[n] !== undefined) {
          st.latencies.push(performance.now() - writeAt[n])
          st.pending = n
        }
      })
    }

    // 等探针元素先到达所有对端
    const probeReady = await waitFor(
      () =>
        peers.every((p) => {
          const ymap = elementsMap(p.doc).get(PROBE_ID)
          return ymap !== undefined
        }),
      15_000,
      20,
    )
    check('probe-reached-all-peers', probeReady)

    /** 每次采样的消息体大小（相对上一次 state vector 的差量） */
    const sizes = []
    let prevStateVector = Y.encodeStateVector(src.doc)
    let timedOut = 0

    const t0 = performance.now()
    /** 下一次允许写入的最早时刻（用于把发布速率压到 SAMPLE_RATE） */
    let nextWriteAt = 0
    for (let n = 1; n <= SAMPLES; n++) {
      // 速率控制：相邻两次写入至少间隔 SAMPLE_INTERVAL_MS
      // （必须低于守卫令牌桶的 25/s 补充速率，否则包会被丢弃并计分）
      const idle = nextWriteAt - performance.now()
      if (idle > 0) await sleep(idle)

      // 写坐标（单调递增，便于对端精确匹配）
      const cur = readElement(elementsMap(src.doc).get(PROBE_ID))
      writeElement(src.doc, { ...probe, x: n, y: 0, version: (cur?.version ?? 1) + 1 })
      writeAt[n] = performance.now()
      nextWriteAt = writeAt[n] + SAMPLE_INTERVAL_MS

      // 量一下这条增量有多大
      const diff = Y.encodeStateAsUpdate(src.doc, prevStateVector)
      sizes.push(diff.byteLength)
      prevStateVector = Y.encodeStateVector(src.doc)

      // 等所有对端都收到第 n 次
      const done = await waitFor(
        () => peerState.every((st) => st.pending >= n),
        SAMPLE_TIMEOUT_MS,
        1,
      )
      if (!done) {
        timedOut++
        if (timedOut <= 3) {
          console.log(
            `  ! 采样 ${n} 超时 ${SAMPLE_TIMEOUT_MS}ms，各对端 pending=` +
              peerState.map((st) => st.pending).join(','),
          )
        }
      }
      if (n % Math.max(1, Math.floor(SAMPLES / 20)) === 0) {
        const elapsed = (performance.now() - t0) / 1000
        console.log(
          `  采样进度 ${n}/${SAMPLES}（${elapsed.toFixed(1)}s，${(n / elapsed).toFixed(0)} 次/秒，超时 ${timedOut}）`,
        )
      }
    }
    const totalMs = performance.now() - t0

    // ── 统计 ──
    const all = peerState.flatMap((st) => st.latencies).sort((a, b) => a - b)
    const p50 = percentile(all, 50)
    const p95 = percentile(all, 95)
    const p99 = percentile(all, 99)
    const max = all[all.length - 1]
    const min = all[0]
    const mean = all.reduce((a, b) => a + b, 0) / (all.length || 1)
    const maxSize = Math.max(...sizes)
    const avgSize = sizes.reduce((a, b) => a + b, 0) / (sizes.length || 1)

    console.log(
      `增量同步延迟：${all.length} 个样本（${SAMPLES} 次采样 × ${peersCount} 个对端），` +
        `P50=${p50.toFixed(2)}ms P95=${p95.toFixed(2)}ms P99=${p99.toFixed(2)}ms ` +
        `min=${min.toFixed(2)}ms max=${max.toFixed(2)}ms mean=${mean.toFixed(2)}ms；` +
        `消息体 avg=${avgSize.toFixed(1)}B max=${maxSize}B；总耗时 ${(totalMs / 1000).toFixed(1)}s`,
    )

    check('sample-count-reaches-10000', all.length >= SAMPLES * peersCount, `samples=${all.length}`)
    check('no-sample-timeouts', timedOut === 0, `timeouts=${timedOut}`)
    check('p50-under-100ms', p50 < P50_LIMIT_MS, `p50=${p50.toFixed(2)}ms 门槛=${P50_LIMIT_MS}ms`)
    check('p95-under-300ms', p95 < P95_LIMIT_MS, `p95=${p95.toFixed(2)}ms 门槛=${P95_LIMIT_MS}ms`)
    check('update-size-under-1kb', maxSize < MAX_UPDATE_BYTES, `max=${maxSize}B 门槛=${MAX_UPDATE_BYTES}B`)

    // ⚠️ 限流拒收必须为 0：一旦 > 0，说明采样速率超过了守卫令牌桶的补充速率，
    // 丢包会把「延迟」伪装成「超时」，数据不可信（详见文件头注释）
    const rateLimited = cluster.map((c) => c.provider.metrics.rejected['rate-limited'] ?? 0)
    check(
      'no-rate-limited-rejections',
      rateLimited.every((n) => n === 0),
      `rate-limited=${rateLimited.join(',')} 采样速率=${SAMPLE_RATE}/s 门槛=25/s`,
    )

    const publishErrors = cluster.map((c) => c.provider.metrics.publishErrors)
    check('no-publish-errors', publishErrors.every((n) => n === 0), publishErrors.join(','))
    const rejected = cluster.map((c) => Object.values(c.provider.metrics.rejected).reduce((a, b) => a + b, 0))
    check('no-rejected-messages', rejected.every((n) => n === 0), rejected.join(','))
  } catch (err) {
    check('no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed}/${results.length})`)
process.exit(failed === 0 ? 0 : 1)
