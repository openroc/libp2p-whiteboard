/**
 * M5 第五轮烟测：N=5 节点规模收敛 + 晚加入一致性。
 *
 * M5 前四轮验的都是「功能对不对」（撤销、成员栏、多浏览器并发），
 * 但 §11.1 的**收敛性**指标一直没有被真正压过：
 *
 *   | 收敛性 | N=5 节点随机并发编辑 10,000 次，最终 `Y.encodeStateVector` 全等，100% 通过 |
 *   | 晚加入一致性 | 新节点加入后 `stateVector` 与房间内节点一致（100 次重复） |
 *
 * 本脚本用**五个真实 libp2p 节点**（TCP 直连、同一 GossipSub topic、真实 Provider）
 * 把这两条指标压出来：
 *
 *   1. 收敛性：R 轮 × 每轮 2,000 次**随机并发编辑**（轮转节点 + 随机操作类型），
 *      轮末等 5 个节点 stateVector 全等且稳定 → R 轮全部全等即「100% 通过」。
 *      总编辑次数 = R × 每轮次数 = 10,000。
 *   2. 晚加入一致性：分批让**新节点**加入已收敛的房间，等其 stateVector 与房内节点
 *      一致 → 重复 100 次。
 *
 * 随机操作类型覆盖五种写路径：新建 / 移动 / 改尺寸 / 改样式 / 墓碑删除。
 * 编辑在**多个节点之间轮转**（不是单节点自嗨），且分批投放让网络上的更新真正交错。
 *
 * 运行：npm run smoke:m5f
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

async function waitFor(fn, timeoutMs = 15_000, step = 50) {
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

/** 状态向量签名：stateVector 相等 ⟺ 两端已看到同一批更新 */
function stateVectorSig(doc) {
  return Buffer.from(Y.encodeStateVector(doc)).toString('base64')
}

/** 元素 id 集合（排序） */
function elementIds(doc) {
  return [...elementsMap(doc).keys()].sort()
}

/** 元素全字段快照（用于跨节点逐元素比对） */
function elementSnapshot(doc) {
  const out = new Map()
  for (const id of elementIds(doc)) {
    const ymap = elementsMap(doc).get(id)
    const e = ymap ? readElement(ymap) : null
    if (!e) continue
    out.set(id, JSON.stringify(e))
  }
  return out
}

/** 等 GossipSub 的 mesh 成形 */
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

/**
 * 给每个节点分配**独立的回环 IP**。
 *
 * ⚠️ 必须这么做，否则批量建连必然失败（实测踩坑，详见 DESIGN.md 附录 A.19.4）：
 * libp2p 连接管理器对**入站连接**按「远端 host IP」限流，
 * 默认 `inboundConnectionThreshold = 5`（次/秒/host，见
 * node_modules/libp2p/dist/src/connection-manager/constants.defaults.js）。
 * 同机多节点若全用 127.0.0.1，就共用同一个 host 桶：
 * 第 6 个起的入站连接会被 `acceptIncomingConnection()` 直接拒掉
 * （ConnectionDeniedError: Connection denied），
 * 拨号方在 Noise 握手中途看到连接被关 → 表象为 `EncryptionFailedError: Encryption failed`。
 *
 * 这**不是产品缺陷**（真实部署里对端是不同主机/IP），
 * 但同机压测必须规避，否则「晚加入」压测测的是限流器而不是一致性。
 * Windows 上 127.0.0.0/8 整段都可绑定，已实测 127.0.0.2/.3/.4 均 OK。
 */
let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  // 1..254 用 127.0.0.x；超过则回绕（测试节点数远小于 254）
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

/** 建立节点集群并互相拨号，然后启动 Provider */
async function makeCluster(count, topic, providerOptions = {}) {
  const cluster = []
  for (let i = 0; i < count; i++) {
    const node = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
      // 压测脚手架旋钮：关掉 kad-dht（产品默认值不变）。
      // ⚠️ 同机压测里 kad-dht 会持续 ping 每个 contact（RoutingTable.pingContact），
      //    而 connection-monitor 的心跳 ping **不走 ping service**、直接
      //    `conn.newStream('/ipfs/ping/1.0.0')`；两者撞上时超过 @libp2p/ping 的
      //    出站流上限（MAX_OUTBOUND_STREAMS = 1）→ 抛 TooManyOutboundProtocolStreamsError
      //    → libp2p 直接 `conn.abort(err)` 掐掉整条连接 → 晚加入节点失去唯一连接，
      //    于是永远追不平（stateVector 不一致）。A/B 实测：开 DHT 时房间侧约 890 次
      //    连接关闭（含 5 次 "Too many outbound protocol streams 2/1"）、丢包 17；
      //    关 DHT 后 ping 调用数归零、连接关闭 0、丢包 0。
      //    本脚本的一致性断言走 pubsub + provider 的主动同步，与 DHT 无关，
      //    关掉它不降低任何断言强度。
      dht: false,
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
        /* 忽略拨号失败，等 waitMesh 判断 */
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
    // provider.stop() 会取消订阅 / 清定时器，但若仍有 pending 的同步流可能不返回
    // → 必须加超时，否则 100 个晚加入节点的收尾会拖成几分钟
    try {
      await Promise.race([Promise.resolve(c.provider.stop?.()), sleep(2000)])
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

/**
 * 等集群收敛：所有节点 stateVector 全等，且**连续多轮保持不变**（排除「恰好同帧相等」
 * 的假阳性 —— 编辑还在飞的时候也可能是全等的快照）。
 */
async function waitConverged(cluster, timeoutMs, stableRounds = 3) {
  const deadline = Date.now() + timeoutMs
  let lastSig = ''
  let stable = 0
  while (Date.now() < deadline) {
    const sigs = cluster.map((c) => stateVectorSig(c.doc))
    const allEqual = sigs.every((s) => s === sigs[0])
    if (allEqual) {
      const joined = sigs[0]
      if (joined === lastSig) {
        stable++
        if (stable >= stableRounds) return true
      } else {
        stable = 0
        lastSig = joined
      }
    } else {
      stable = 0
      lastSig = ''
    }
    await sleep(100)
  }
  return false
}

// =====================================================================
// 随机编辑器
// =====================================================================

/** 可复现的伪随机（xorshift32），保证同一 seed 跑出同一序列 */
function makeRng(seed) {
  let s = seed >>> 0 || 0x9e3779b9
  return function next() {
    s ^= s << 13
    s >>>= 0
    s ^= s >>> 17
    s ^= s << 5
    s >>>= 0
    return s / 0x100000000
  }
}

const OPS = ['create', 'move', 'resize', 'style', 'delete']
const OP_WEIGHTS = [0.4, 0.3, 0.15, 0.1, 0.05]

function pickOp(rng) {
  const r = rng()
  let acc = 0
  for (let i = 0; i < OPS.length; i++) {
    acc += OP_WEIGHTS[i]
    if (r < acc) return OPS[i]
  }
  return 'create'
}

function randInt(rng, n) {
  return Math.floor(rng() * n) % n
}

/**
 * 造一个元素。id 池按轮次隔离，避免不同轮的随机编辑互相干扰。
 */
function makeElement(rng, id, existing, op) {
  const base = {
    id,
    type: 'rect',
    x: randInt(rng, 100000) / 10,
    y: randInt(rng, 100000) / 10,
    w: 10 + randInt(rng, 500),
    h: 10 + randInt(rng, 500),
    rotation: 0,
    z: 1 + randInt(rng, 1000) / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
  if (!existing) return base
  // 改尺寸 / 移动 / 改样式 / 墓碑都基于「当前已知的几何」继续改
  const e = existing
  switch (op) {
    case 'move':
      return { ...base, x: e.x + randInt(rng, 200) - 100, y: e.y + randInt(rng, 200) - 100, version: e.version + 1 }
    case 'resize':
      return { ...base, x: e.x, y: e.y, w: Math.max(1, e.w + randInt(rng, 100) - 50), h: Math.max(1, e.h + randInt(rng, 100) - 50), version: e.version + 1 }
    case 'style':
      return { ...base, x: e.x, y: e.y, w: e.w, h: e.h, styleId: `s${randInt(rng, 5)}`, version: e.version + 1 }
    case 'delete':
      return { ...base, x: e.x, y: e.y, w: e.w, h: e.h, version: e.version + 1, deleted: true }
    default:
      return base
  }
}

// =====================================================================
// 指标一：收敛性（N=5，随机并发编辑 10,000 次）
// =====================================================================

const NODE_COUNT = 5
/**
 * anti-entropy 兜底间隔（毫秒）。
 *
 * ⚠️ 关键事实：把 anti-entropy **关掉**（0）跑这个压测，第 3 轮会**卡住不收敛** ——
 * GossipSub 在这种编辑速率下会丢更新，丢了就再也补不回来（provider 只靠 anti-entropy
 * 兜底）。这正是 provider 内置 anti-entropy 的意义，也是 §11.1「最终 stateVector 全等」
 * 必须在**产品默认机制开启**的前提下评估的原因。
 *
 * core 的默认值是 30s（ANTI_ENTROPY_INTERVAL_MS）；压测里用 2s，让兜底在轮内就能完成，
 * 否则 5 轮要等 150s。
 */
const ANTI_ENTROPY_MS = Number(process.env.M5F_ANTI_ENTROPY_MS ?? 2000)
/**
 * 规模参数可用环境变量调小（仅用于开发期快速验证机制）；
 * **正式跑必须用默认值**（R=5 × 2,000 = 10,000 次编辑，晚加入 100 次重复）。
 */
const ROUNDS = Number(process.env.M5F_ROUNDS ?? 5)
const EDITS_PER_ROUND = Number(process.env.M5F_EDITS_PER_ROUND ?? 2000)
const TOTAL_EDITS = ROUNDS * EDITS_PER_ROUND
/** 每批投放的编辑数（批间让出事件循环，让网络上的更新真正交错） */
const BATCH_SIZE = 100
const CONVERGE_TIMEOUT_MS = 180_000
/**
 * **每个发布者**每秒最多投放几次编辑（= 真实 UI 的落盘速率上限）。
 *
 * ⚠️ 口径来自源码实测（不是拍脑袋的数字）：
 *   页面里**一次手势 = 一次落盘** —— 拖动/画框过程中 `pointerMove` 只改本地预览
 *   （interaction.ts「移动：只更新本地预览，不写文档」），`pointerup` 才
 *   `applyElementPatches`/`writeElement` 落一次盘；颜色/线宽 `input` 只改本地变量不写文档。
 *   真实用户连点/短拖的极限 ≈ **10 次/秒**，这里就按 10/s 投放。
 *
 * 为什么必须限速：守卫令牌桶按**发布者**计量（DESIGN.md §9.4：capacity 50 / refillPerSec 25）。
 * 本压测轮转 5 个节点（= 模拟 5 个并发用户），每节点 10/s ⇒ 全局 50/s、
 * 单发布者 10/s < 25/s —— 恒不触发 `rate-limited`。
 * 以前不节流时，快机器上单发布者能跑到 ~63/s，超过 25/s 的部分全被判
 * `rate-limited` 拒收（GitHub CI 上实测 3051/8000 放行、4949 拒收），
 * 测到的就是限流器而不是收敛性。
 *
 * 10,000 次编辑 / 50/s ≈ 200s 投放，与原本的总时长同量级。
 */
const PUBLISH_PER_PEER = Number(process.env.M5F_PUBLISH_PER_PEER ?? 10)
/** 同一发布者两次写入的最小间隔（毫秒） */
const PUBLISH_INTERVAL_MS = 1000 / PUBLISH_PER_PEER

{
  const topic = '/whiteboard/v1/m5f-converge'
  let cluster = []
  try {
    const t0 = Date.now()
    cluster = await makeCluster(NODE_COUNT, topic, { antiEntropyIntervalMs: ANTI_ENTROPY_MS })
    const meshReady = await waitMesh(cluster.map((c) => c.node), topic)
    check('cluster-mesh-ready', meshReady, `nodes=${NODE_COUNT}`)
    await waitMesh(cluster.map((c) => c.node), `${topic}/aw`, 25_000)

    const rng = makeRng(0x5eed1234)
    const opCount = { create: 0, move: 0, resize: 0, style: 0, delete: 0 }
    let totalEdits = 0
    let idSeq = 0
    /** 每轮独立记账：轮内新建的元素 id */
    let roundIds = []

    for (let round = 0; round < ROUNDS; round++) {
      roundIds = []
      const roundStart = Date.now()
      const batches = Math.ceil(EDITS_PER_ROUND / BATCH_SIZE)
      console.log(
        `  收敛轮 ${round + 1}/${ROUNDS} 开始（每轮 ${EDITS_PER_ROUND} 次编辑 / ${batches} 批）`,
      )

      /**
       * 每个发布者的「下一次允许写入」时刻（绝对时钟）。
       * 按**发布者**分桶计时，与守卫令牌桶的计量口径（按发布者）对齐。
       */
      const nextAt = new Array(NODE_COUNT).fill(0)

      for (let b = 0; b < batches; b++) {
        const inBatch = Math.min(BATCH_SIZE, EDITS_PER_ROUND - b * BATCH_SIZE)
        for (let k = 0; k < inBatch; k++) {
          // **轮转节点** —— 每次写落到不同节点上，避免单节点自嗨
          const peerIdx = (round * BATCH_SIZE + b * inBatch + k) % NODE_COUNT
          const c = cluster[peerIdx]
          // 按发布者节流到真实 UI 落盘速率（10/s，见 PUBLISH_PER_PEER 注释）：
          // 不节流时快机器上单发布者能跑到 ~60/s，超出守卫 25/s 的部分会被
          // rate-limited 拒收（CI 实测 4949/8000），压测测到的就是限流器。
          const waitMs = nextAt[peerIdx] - Date.now()
          if (waitMs > 0) await sleep(waitMs)
          // 用「现在 + 间隔」而不是「上一次 + 间隔」：某次写入被事件循环拖慢时
          // 不把延迟滚雪球式累加到后面（宁可整体略慢于 10/s，也不突发超速）。
          nextAt[peerIdx] = Date.now() + PUBLISH_INTERVAL_MS
          const op = pickOp(rng)
          opCount[op]++

          if (op === 'create' || roundIds.length === 0) {
            const id = `r${round}-e${idSeq++}`
            roundIds.push(id)
            writeElement(c.doc, makeElement(rng, id, null, op))
          } else {
            // 随机挑一个本轮已知元素继续改
            const id = roundIds[randInt(rng, roundIds.length)]
            const ymap = elementsMap(c.doc).get(id)
            const cur = ymap ? readElement(ymap) : null
            if (!cur) {
              // 本节点还没收到该元素（还在路上）→ 退化成新建，避免写出空几何
              const newId = `r${round}-e${idSeq++}`
              roundIds.push(newId)
              writeElement(c.doc, makeElement(rng, newId, null, 'create'))
              opCount[op]--
              opCount.create++
            } else {
              writeElement(c.doc, makeElement(rng, id, cur, op))
            }
          }
          totalEdits++
        }
        // 批间让出事件循环：网络 IO 与消息处理在这段时间里跑
        await sleep(0)
      }

      // 轮末等收敛
      const converged = await waitConverged(cluster, CONVERGE_TIMEOUT_MS)
      const sigs = cluster.map((c) => stateVectorSig(c.doc))
      const allEqual = sigs.every((s) => s === sigs[0])
      check(
        `round-${round + 1}-converged`,
        converged && allEqual,
        `edits=${totalEdits} elapsed=${((Date.now() - roundStart) / 1000).toFixed(1)}s sigsEqual=${allEqual}`,
      )

      // 轮内几何也必须逐元素一致（stateVector 相等只是「收到同一批更新」，
      // 几何一致才是「看到同一张画布」）
      const snaps = cluster.map((c) => elementSnapshot(c.doc))
      const ref = snaps[0]
      const geomSame = snaps.every((s) => {
        if (s.size !== ref.size) return false
        for (const [id, json] of ref) if (s.get(id) !== json) return false
        return true
      })
      check(
        `round-${round + 1}-geometry-identical`,
        geomSame,
        `elements=${ref.size} perNode=${snaps.map((s) => s.size).join(',')}`,
      )
    }

    check('total-edits-reaches-10000', totalEdits === TOTAL_EDITS, `edits=${totalEdits}`)
    check(
      'all-rounds-converged',
      results.filter((r) => r.name.startsWith('round-') && r.name.endsWith('-converged')).every((r) => r.ok),
      `rounds=${ROUNDS}`,
    )
    check(
      'all-rounds-geometry-identical',
      results.filter((r) => r.name.endsWith('-geometry-identical')).every((r) => r.ok),
      '',
    )

    // 五个节点的 stateVector 最终全等（收尾再确认一次）
    const finalSigs = cluster.map((c) => stateVectorSig(c.doc))
    check(
      'final-state-vectors-identical',
      finalSigs.every((s) => s === finalSigs[0]),
      `sig=${finalSigs[0].slice(0, 24)}… len=${finalSigs[0].length}`,
    )

    // provider 侧不能有发布错误
    const publishErrors = cluster.map((c) => c.provider.metrics.publishErrors)
    check(
      'no-publish-errors',
      publishErrors.every((n) => n === 0),
      publishErrors.join(','),
    )
    const applied = cluster.map((c) => c.provider.metrics.appliedUpdates)
    check(
      'all-nodes-applied-updates',
      applied.every((n) => n > 0),
      applied.join(','),
    )
    const rejected = cluster.map((c) => Object.values(c.provider.metrics.rejected).reduce((a, b) => a + b, 0))
    check(
      'no-rejected-messages',
      rejected.every((n) => n === 0),
      rejected.join(','),
    )

    console.log(
      `收敛性：${NODE_COUNT} 节点 / ${totalEdits} 次随机并发编辑 / ${ROUNDS} 轮全部收敛，` +
        `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s；操作分布 ${JSON.stringify(opCount)}`,
    )

    // =============================================================
    // 指标二：晚加入一致性（新节点加入后 stateVector 与房内一致，100 次重复）
    // =============================================================
    const LATE_JOIN_ROUNDS = Number(process.env.M5F_LATE_ROUNDS ?? 10)
    const LATE_JOIN_PER_ROUND = Number(process.env.M5F_LATE_PER_ROUND ?? 10)
    /**
     * 新节点加入的**拨号错峰间隔**（毫秒）。
     *
     * ⚠️ 必须错峰，否则必然有节点连不上（实测踩坑，详见 DESIGN.md 附录 A.19.4）：
     * libp2p 连接管理器对**入站连接**按「远端 host IP」限流，默认
     * `inboundConnectionThreshold = 5`（次/秒/host，固定 1s 窗口，
     * 见 node_modules/libp2p/dist/src/connection-manager/constants.defaults.js 与
     * node_modules/@libp2p/utils/dist/src/rate-limiter.js）。
     *
     * 坑在「远端 host」取的是**连接源地址**：本机所有节点都从 127.0.0.1 发起
     * （Windows 对 127.0.0.x 目标一律选 127.0.0.1 作源地址，实测；除非显式绑定
     * 源地址，而 @libp2p/tcp 的 dial 选项只有 noDelay/keepAlive/allowHalfOpen，
     * 没有 localAddress），于是**全部落在同一个 host 桶** → 第 6 个起被拒
     * （ConnectionDeniedError → 拨号方表象为 EncryptionFailedError）。
     *
     * 所以：每 1s 窗口内到 cluster[0] 的入站连接必须 ≤ 5。
     * 300ms 错峰 ⇒ 每窗口最多 4 个，留出抖动余量。
     * 这**不是产品缺陷**（真实部署里对端是不同主机），也**没有改产品默认限流值**，
     * 只是让压测测的是一致性而不是限流器。
     */
    const JOIN_PACE_MS = Number(process.env.M5F_JOIN_PACE_MS ?? 300)
    let lateJoinOk = 0
    let lateJoinFail = 0
    const roomSig = stateVectorSig(cluster[0].doc)

    for (let r = 0; r < LATE_JOIN_ROUNDS; r++) {
      const joiners = []
      const batchStart = Date.now()
      try {
        for (let i = 0; i < LATE_JOIN_PER_ROUND; i++) {
          // 同样分配独立回环 IP：否则 10 个新节点同 IP 并发建连会被 libp2p
          // 入站限流拒掉（见 nextLoopbackIp 的注释）
          const node = await createNode({
            role: 'node',
            listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
            discovery: { mdns: false },
            // 同 makeCluster：关掉 kad-dht，否则它的 contact ping 会和
            // connection-monitor 的心跳 ping 撞上出站流上限（上限 = 1），
            // 导致对端 `conn.abort(err)` 把晚加入节点唯一的连接掐掉 → 永远追不平。
            dht: false,
          })
          const doc = createDoc()
          const aware = new awarenessProtocol.Awareness(doc)
          const provider = new Libp2pYjsProvider(node, doc, aware, {
            topic,
            antiEntropyIntervalMs: ANTI_ENTROPY_MS,
            // 新节点入房要追上全部历史更新，靠的是 provider 的主动同步；
            // 这里给足重试窗口，避免「订阅关系还没传播开就放弃」
            initialSyncDelayMs: 200,
            initialSyncAttempts: 20,
            initialSyncBackoffMs: 250,
          })
          joiners.push({ node, doc, aware, provider })
          // 拨号 + **错峰**：见 JOIN_PACE_MS 注释（libp2p 入站限流按源 IP，5 次/秒）
          try {
            await node.dial(cluster[0].node.getMultiaddrs()[0])
          } catch {
            /* 忽略拨号失败 */
          }
          // 拨完就开 provider，让追平过程与后续节点的拨号并行
          await provider.start()
          await sleep(JOIN_PACE_MS)
        }

        // 补拨：万一某次拨号没建起来（限流余量不够 / 抖动），再错峰补一次
        for (const j of joiners) {
          if (j.node.getConnections().length > 0) continue
          try {
            await j.node.dial(cluster[0].node.getMultiaddrs()[0])
          } catch {
            /* 忽略 */
          }
          await sleep(JOIN_PACE_MS)
        }

        // 等这一批新节点全部追平房内状态
        const ok = await waitFor(
          () => joiners.every((j) => stateVectorSig(j.doc) === roomSig),
          60_000,
          100,
        )
        if (ok) lateJoinOk += LATE_JOIN_PER_ROUND
        else lateJoinFail += LATE_JOIN_PER_ROUND
        console.log(
          `  晚加入批 ${r + 1}/${LATE_JOIN_ROUNDS}：${LATE_JOIN_PER_ROUND} 个新节点，` +
            `${ok ? '全部追平' : '有节点未追平'}（${((Date.now() - batchStart) / 1000).toFixed(1)}s）`,
        )
      } finally {
        await teardown(joiners)
      }
    }

    const lateJoinTotal = LATE_JOIN_ROUNDS * LATE_JOIN_PER_ROUND
    check(
      'late-join-state-vector-matches-room',
      lateJoinOk === lateJoinTotal,
      `ok=${lateJoinOk}/${lateJoinTotal} fail=${lateJoinFail}`,
    )
    console.log(
      `晚加入一致性：${lateJoinTotal} 次新节点加入，stateVector 与房内一致 ${lateJoinOk}/${lateJoinTotal}`,
    )
  } catch (err) {
    check('no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed}/${results.length})`)
process.exit(failed === 0 ? 0 : 1)
