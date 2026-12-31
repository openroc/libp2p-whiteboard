/**
 * M10 烟测：韧性 —— relay 故障转移 + 断线期间本地编辑的重连追平 + 僵尸/慢节点清理。
 *
 * 覆盖五层：
 *
 * 1. **relay 池纯函数**（`RelayPool`）
 *    - 构造 / 列表 / 初始状态；
 *    - 成功与失败记账、连续失败阈值、down 冷却与冷却期满复活；
 *    - `pick` / `order` / `failover` 的轮转与切换口径；
 *    - 快照形状与深拷贝隔离。
 *
 * 2. **连接清扫器纯函数**（`ConnectionSweeper`）
 *    - `touch` / `lastSeen` / `forget` / `messages` 计数；
 *    - `isStale` 的**边界口径**（恰好等于超时值仍算活跃）；
 *    - `stalePeers` / `prune` / `markUnresponsive`。
 *
 * 3. **真实节点 · relay 故障转移**
 *    - 起两个**真实的 relay 服务节点**（circuitRelayServer）；
 *    - `ensureRelays()` 连上第一个；
 *    - **杀掉第一个 relay** → 再次 `ensureRelays()` 自动切到第二个
 *      （`relayFailovers >= 1`，坏的判 `down`）；
 *    - 两个都杀掉 → `connected === false`，失败计数递增。
 *
 * 4. **真实节点 · 断线期间本地编辑 + 重连追平**
 *    - B 离开房间 → A 的本地编辑被记成「断线期间的编辑」；
 *    - B 回来 → A **立刻**把它补上（不等 30s 的 anti-entropy）；
 *    - B 的文档拿到 A 断线期间的全部编辑；A 的待追平计数归零。
 *
 * 5. **真实节点 · 僵尸 / 慢节点清理**
 *    - 对端停止参与房间协作（provider 停掉）→ 静默超时后被清理；
 *    - 清理**只断连接、不丢数据**（之前收到的元素仍在）；
 *    - 心跳探测正常工作。
 *
 * 运行：npm run smoke:m10
 */
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createLibp2p } from 'libp2p'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { ConnectionSweeper, RelayPool, SYNC_PROTOCOL, isStale } from '@libp2p-whiteboard/net'
import { createDoc, elementsMap, writeElement } from '@libp2p-whiteboard/core'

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

const TOPIC = '/whiteboard/v1/m10-resilience'

let elementSeq = 0
function makeElement(tag) {
  const n = elementSeq++
  return {
    id: `${tag}-e${n}`,
    type: 'rect',
    x: n * 10,
    y: 0,
    w: 50,
    h: 40,
    rotation: 0,
    z: n / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

/** 起一对真实节点 + 两个 Provider */
async function makePair(providerOptionsA = {}, providerOptionsB = {}) {
  const nodeA = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const nodeB = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const docA = createDoc()
  const docB = createDoc()
  const awareA = new awarenessProtocol.Awareness(docA)
  const awareB = new awarenessProtocol.Awareness(docB)
  const errorsA = []
  const errorsB = []
  const provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    onError: (e) => errorsA.push(e),
    ...providerOptionsA,
  })
  const provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    onError: (e) => errorsB.push(e),
    ...providerOptionsB,
  })
  await provA.start()
  await provB.start()
  try {
    await nodeA.dial(nodeB.getMultiaddrs()[0])
  } catch {
    /* 忽略 */
  }
  const cleanup = async () => {
    for (const p of [provA, provB]) {
      try {
        await Promise.race([Promise.resolve(p?.stop()), sleep(1500)])
      } catch {
        /* 忽略 */
      }
    }
    try {
      awareA?.destroy?.()
    } catch {
      /* 忽略 */
    }
    try {
      awareB?.destroy?.()
    } catch {
      /* 忽略 */
    }
    await stopNode(nodeA)
    await stopNode(nodeB)
  }
  return { nodeA, nodeB, docA, docB, provA, provB, errorsA, errorsB, cleanup }
}

/** 轮询等待条件成立（超时返回 false） */
async function waitFor(fn, timeoutMs = 10000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(stepMs)
  }
  return await fn()
}

// =====================================================================
// 1. relay 池纯函数
// =====================================================================
function relayPoolLayer() {
  console.log('\n[1/5] relay 池纯函数（记账 / 阈值 / 冷却 / 轮转 / 故障转移）')

  const A = '/ip4/127.0.0.2/tcp/9001'
  const B = '/ip4/127.0.0.3/tcp/9002'
  const C = '/ip4/127.0.0.4/tcp/9003'

  const pool = new RelayPool([A, B, C], { failureThreshold: 2, cooldownMs: 1000 })
  check('pool-size', pool.size === 3, `size=${pool.size}`)
  check('pool-list-order', pool.list().join('|') === `${A}|${B}|${C}`, pool.list().join('|'))
  check('pool-initial-healthy', pool.get(A)?.state === 'healthy', pool.get(A)?.state)
  check('pool-pick-first', pool.pick(0) === A, String(pool.pick(0)))
  check('pool-add-duplicate-ignored', (() => {
    pool.add(A)
    return pool.size === 3
  })(), `size=${pool.size}`)

  // ---- 成功记账 ----
  pool.markSuccess(A, 1000)
  check('pool-success-counted', pool.get(A)?.successes === 1, `successes=${pool.get(A)?.successes}`)
  check('pool-success-sets-current', pool.current === A, String(pool.current))
  check('pool-success-keeps-healthy', pool.get(A)?.state === 'healthy', pool.get(A)?.state)

  // ---- 失败记账：未达阈值 → degraded ----
  pool.markFailure(A, 'boom', 2000)
  check('pool-first-failure-degraded', pool.get(A)?.state === 'degraded', pool.get(A)?.state)
  check('pool-failure-counted', pool.get(A)?.failures === 1, `failures=${pool.get(A)?.failures}`)
  check('pool-failure-reason-kept', pool.get(A)?.lastFailureReason === 'boom', String(pool.get(A)?.lastFailureReason))
  check('pool-first-failure-clears-current', pool.current === null, String(pool.current))
  check('pool-degraded-still-usable', pool.isUsable(A, 2000) === true, 'degraded 仍可用')

  // ---- 连续失败达阈值 → down ----
  pool.markFailure(A, 'boom2', 2100)
  check('pool-second-failure-down', pool.get(A)?.state === 'down', pool.get(A)?.state)
  check('pool-down-not-usable-in-cooldown', pool.isUsable(A, 2500) === false, '冷却期内不可用')
  check('pool-down-usable-after-cooldown', pool.isUsable(A, 2100 + 1000) === true, '冷却期满可再试')
  check('pool-pick-skips-down-in-cooldown', pool.pick(2500) === B, String(pool.pick(2500)))
  check('pool-pick-returns-down-after-cooldown', pool.pick(3101) === A, String(pool.pick(3101)))

  // ---- 成功一次即清零连续失败 ----
  pool.markSuccess(B, 3200)
  pool.markFailure(B, 'x', 3300)
  check('pool-success-resets-consecutive', pool.get(B)?.consecutiveFailures === 1, `consecutive=${pool.get(B)?.consecutiveFailures}`)
  pool.markFailure(B, 'y', 3400)
  check('pool-consecutive-reset-actually-reset', pool.get(B)?.consecutiveFailures === 2, `consecutive=${pool.get(B)?.consecutiveFailures}`)

  // ---- 故障转移 ----
  const next = pool.failover(A, 'relay gone', 5000)
  check('pool-failover-returns-next', next !== null && next !== A, String(next))
  check('pool-failover-counted', pool.get(A)?.failovers === 1, `failovers=${pool.get(A)?.failovers}`)
  check('pool-failover-marks-failed', pool.get(A)?.state === 'down', pool.get(A)?.state)

  // ---- 阈值 = 1：失败一次就下线 ----
  const strict = new RelayPool([A], { failureThreshold: 1 })
  strict.markFailure(A, 'nope', 0)
  check('pool-threshold-one-down', strict.get(A)?.state === 'down', strict.get(A)?.state)

  // ---- order：当前选中的排第一 ----
  const ordered = new RelayPool([A, B, C])
  ordered.markSuccess(B, 0)
  check('pool-order-current-first', ordered.order(0)[0] === B, ordered.order(0).join('|'))

  // ---- 空池 ----
  const empty = new RelayPool([])
  check('pool-empty-size', empty.size === 0, `size=${empty.size}`)
  check('pool-empty-pick-null', empty.pick(0) === null, String(empty.pick(0)))
  check('pool-empty-order', empty.order(0).length === 0, `len=${empty.order(0).length}`)

  // ---- 快照 ----
  const snap = pool.snapshot(4000)
  check('pool-snapshot-size', snap.size === 3, `size=${snap.size}`)
  check('pool-snapshot-entries', snap.entries.length === 3, `entries=${snap.entries.length}`)
  check('pool-snapshot-has-current', typeof snap.current === 'string' || snap.current === null, String(snap.current))
  const snapEntry = snap.entries.find((e) => e.id === A)
  check('pool-snapshot-entry-shape', snapEntry?.state === 'down' && snapEntry?.failovers === 1, JSON.stringify(snapEntry))
  const mutatedId = snap.entries[0].id
  const mutated = snap.entries[0]
  mutated.state = 'healthy'
  mutated.failures = 999
  const afterMutate = pool.get(mutatedId)
  check(
    'pool-snapshot-deep-copy',
    afterMutate !== null && afterMutate.failures !== 999 && afterMutate.state === 'down',
    `state=${afterMutate?.state} failures=${afterMutate?.failures}`,
  )
}

// =====================================================================
// 2. 连接清扫器纯函数
// =====================================================================
function sweeperLayer() {
  console.log('\n[2/5] 连接清扫器纯函数（活跃记账 / 陈旧判定 / 边界 / 清理）')

  check('is-stale-positive', isStale(1000, 5000, 1000) === true, '超出即陈旧')
  check('is-stale-boundary-equal-is-fresh', isStale(1000, 2000, 1000) === false, '恰好等于不算陈旧')
  check('is-stale-within-timeout', isStale(1000, 1500, 1000) === false, '未超时')
  check('is-stale-zero-timeout-disabled', isStale(1000, 999999, 0) === false, '超时<=0 表示不判陈旧')

  const sw = new ConnectionSweeper()
  sw.touch('peer-a', 1000)
  sw.touch('peer-a', 1500)
  check('sweeper-last-seen', sw.lastSeen('peer-a') === 1500, String(sw.lastSeen('peer-a')))
  check('sweeper-message-count', sw.snapshot().tracked[0]?.messages === 2, `messages=${sw.snapshot().tracked[0]?.messages}`)
  check('sweeper-peers-list', sw.peers().length === 1, `peers=${sw.peers().length}`)
  check('sweeper-unknown-peer-null', sw.lastSeen('peer-zzz') === null, String(sw.lastSeen('peer-zzz')))

  sw.touch('peer-b', 1000)
  check('sweeper-not-stale-yet', sw.stalePeers(1500, 1000).length === 0, '未超时')
  // ⚠️ now 必须取 2600：peer-a 的 lastSeen=1500，now=2500 时恰好
  // `now - lastSeen === 1000`，按「严格大于才算陈旧」的口径**不算陈旧**。
  check('sweeper-stale-list', sw.stalePeers(2600, 1000).join(',') === 'peer-a,peer-b', sw.stalePeers(2600, 1000).join(','))
  check('sweeper-stale-not-mutating', sw.peers().length === 2, `peers=${sw.peers().length}`)

  const pruned = sw.prune(2600, 1000)
  check('sweeper-prune-returns', pruned.length === 2, `pruned=${pruned.length}`)
  check('sweeper-prune-removes', sw.peers().length === 0, `peers=${sw.peers().length}`)

  sw.touch('peer-c', 1000)
  sw.markUnresponsive('peer-c', 2000, 1000)
  check('sweeper-mark-unresponsive', sw.stalePeers(2000, 1000).join(',') === 'peer-c', sw.stalePeers(2000, 1000).join(','))
  sw.forget('peer-c')
  check('sweeper-forget', sw.peers().length === 0, `peers=${sw.peers().length}`)

  const snap = sw.snapshot()
  check('sweeper-snapshot-shape', snap.peers === 0 && Array.isArray(snap.tracked), JSON.stringify(snap))
}

// =====================================================================
// 3. 真实节点 · relay 故障转移
// =====================================================================
async function relayFailoverLayer() {
  console.log('\n[3/5] 真实节点：relay 故障转移（杀掉一个 → 自动切到下一个）')

  let relay1 = null
  let relay2 = null
  let client = null
  try {
    relay1 = await createLibp2p({
      addresses: { listen: [`/ip4/${nextLoopbackIp()}/tcp/0`] },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: { identify: identify(), circuitRelay: circuitRelayServer() },
    })
    relay2 = await createLibp2p({
      addresses: { listen: [`/ip4/${nextLoopbackIp()}/tcp/0`] },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: { identify: identify(), circuitRelay: circuitRelayServer() },
    })
    const addr1 = relay1.getMultiaddrs()[0].toString()
    const addr2 = relay2.getMultiaddrs()[0].toString()

    client = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
    })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    const provider = new Libp2pYjsProvider(client, doc, aware, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
      relays: [addr1, addr2],
      relayFailureThreshold: 1,
      relayDialTimeoutMs: 2000,
    })
    await provider.start()

    const first = await provider.ensureRelays()
    check('relay-first-connected', first.connected === true, `relay=${first.relay}`)
    check('relay-first-is-primary', first.relay === addr1, String(first.relay))
    check('relay-pool-marks-healthy', provider.relays.get(addr1)?.state === 'healthy', provider.relays.get(addr1)?.state)

    // **杀掉当前用的 relay** → 再连一次应当自动切到第二个
    await stopNode(relay1)
    relay1 = null
    await sleep(300)
    const second = await provider.ensureRelays()
    check('relay-failover-connected', second.connected === true, `relay=${second.relay}`)
    check('relay-failover-switched', second.relay === addr2, `relay=${second.relay}`)
    check('relay-failover-counted', provider.metricsSnapshot().relayFailovers >= 1, `relayFailovers=${provider.metricsSnapshot().relayFailovers}`)
    check('relay-dead-marked-down', provider.relays.get(addr1)?.state === 'down', provider.relays.get(addr1)?.state)
    check('relay-new-one-healthy', provider.relays.get(addr2)?.state === 'healthy', provider.relays.get(addr2)?.state)
    check('relay-dial-failure-counted', provider.metricsSnapshot().relayDialFailures >= 1, `relayDialFailures=${provider.metricsSnapshot().relayDialFailures}`)
    check('relay-health-snapshot-current', provider.health().resilience.relays.current === addr2, String(provider.health().resilience.relays.current))
    check('relay-health-snapshot-size', provider.health().resilience.relays.size === 2, `size=${provider.health().resilience.relays.size}`)

    // **两个 relay 都杀掉** → 一个都连不上
    await stopNode(relay2)
    relay2 = null
    await sleep(300)
    const third = await provider.ensureRelays()
    check('relay-all-down-not-connected', third.connected === false, `relay=${third.relay}`)
    check('relay-all-down-tried-both', third.attempted.length === 2, `attempted=${third.attempted.length}`)
    check('relay-all-down-failures-counted', provider.metricsSnapshot().relayDialFailures >= 3, `relayDialFailures=${provider.metricsSnapshot().relayDialFailures}`)

    await provider.stop()
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await stopNode(relay1)
    await stopNode(relay2)
    await stopNode(client)
  }
}

// =====================================================================
// 4. 真实节点 · 断线期间本地编辑 + 重连追平
// =====================================================================
async function catchUpLayer() {
  console.log('\n[4/5] 真实节点：断线期间的本地编辑 → 重连后追平')

  const ctx = await makePair()
  try {
    await sleep(4000)
    check('catchup-baseline-synced', ctx.provA.metricsSnapshot().peerSyncs >= 1, `peerSyncs=${ctx.provA.metricsSnapshot().peerSyncs}`)

    // B 离开房间（provider 停掉 → 退订 topic），但节点本身还活着
    await ctx.provB.stop()
    const leftRoom = await waitFor(() => {
      const subs = ctx.nodeA.services.pubsub.getSubscribers(TOPIC) ?? []
      return subs.filter((p) => String(p) !== String(ctx.nodeA.peerId)).length === 0
    }, 12000)
    check('catchup-peer-left-room', leftRoom, 'B 已退订，A 侧成员数归 1')

    // A 在断线期间连写 3 个元素
    writeElement(ctx.docA, makeElement('a'))
    writeElement(ctx.docA, makeElement('a'))
    writeElement(ctx.docA, makeElement('a'))
    await sleep(500)
    const metricsA = ctx.provA.metricsSnapshot()
    check('catchup-offline-edits-counted', metricsA.localEditsWhileOffline === 3, `localEditsWhileOffline=${metricsA.localEditsWhileOffline}`)
    check('catchup-pending-edits-tracked', ctx.provA.pendingEdits === 3, `pending=${ctx.provA.pendingEdits}`)
    check('catchup-health-pending', ctx.provA.health().resilience.pendingLocalEdits === 3, `pending=${ctx.provA.health().resilience.pendingLocalEdits}`)

    // B 回来 → A 立刻追平（不等 30s 的 anti-entropy）
    await ctx.provB.start()
    const delivered = await waitFor(() => elementsMap(ctx.docB).size === 3, 12000)
    check('catchup-data-delivered', delivered, `B=${elementsMap(ctx.docB).size}`)
    check('catchup-local-view-consistent', elementsMap(ctx.docA).size === 3, `A=${elementsMap(ctx.docA).size}`)

    const flushed = await waitFor(() => ctx.provA.pendingEdits === 0, 12000)
    check('catchup-pending-cleared', flushed, `pending=${ctx.provA.pendingEdits}`)
    check('catchup-run-counted', ctx.provA.metricsSnapshot().catchUpRuns >= 1, `catchUpRuns=${ctx.provA.metricsSnapshot().catchUpRuns}`)
    check('catchup-no-failure', ctx.provA.metricsSnapshot().catchUpFailures === 0, `catchUpFailures=${ctx.provA.metricsSnapshot().catchUpFailures}`)
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

// =====================================================================
// 5. 真实节点 · 僵尸 / 慢节点清理
// =====================================================================
async function zombieLayer() {
  console.log('\n[5/5] 真实节点：僵尸 / 慢节点清理（只断连接，不丢数据）')

  const ctx = await makePair(
    { peerTimeoutMs: 1500, sweepIntervalMs: 400, heartbeatIntervalMs: 600 },
    { peerTimeoutMs: 1500, sweepIntervalMs: 400, heartbeatIntervalMs: 600 },
  )
  try {
    await sleep(4000)
    const peerIdB = String(ctx.nodeB.peerId)

    // B 写一个元素 → A 收到（A 侧因此记录了 B 的活动）
    writeElement(ctx.docB, makeElement('b'))
    const got = await waitFor(() => elementsMap(ctx.docA).size === 1, 8000)
    check('zombie-baseline-received', got, `A=${elementsMap(ctx.docA).size}`)
    check('zombie-peer-tracked', ctx.provA.sweeper.peers().includes(peerIdB), ctx.provA.sweeper.peers().length.toString())
    check('zombie-heartbeat-working', ctx.provA.metricsSnapshot().heartbeatsSent >= 1, `heartbeatsSent=${ctx.provA.metricsSnapshot().heartbeatsSent}`)

    // **安静房间里的健康对端不该被当成僵尸**（M10 第一版的真实 bug）：
    // 同步完就没人再往来 → provider 层静默超过 peerTimeoutMs，
    // 但主动探测（sync 往返）应当成功 → 免于清理。
    await sleep(3000)
    const quietMetrics = ctx.provA.metricsSnapshot()
    check('zombie-quiet-peer-not-cleaned', quietMetrics.stalePeersDisconnected === 0, `stalePeersDisconnected=${quietMetrics.stalePeersDisconnected}`)
    check('zombie-quiet-peer-probed', quietMetrics.peerProbes >= 1, `peerProbes=${quietMetrics.peerProbes}`)
    check('zombie-quiet-peer-rescued', quietMetrics.peerProbesRescued >= 1, `peerProbesRescued=${quietMetrics.peerProbesRescued}`)
    check('zombie-quiet-peer-still-tracked', ctx.provA.sweeper.peers().includes(peerIdB), ctx.provA.sweeper.peers().join(','))

    // **僵尸模拟**：B 还在房间里（订阅没退），但已经**不再响应 provider 层**——
    // 撤掉它的 sync 协议处理器 = 「节点还活着、协作却已经死了」的半死状态。
    // （单纯 `provider.stop()` 是「主动退订离开房间」，那是另一回事，不算僵尸。）
    const connsBefore = ctx.nodeA.getConnections().filter((c) => String(c.remotePeer) === peerIdB)
    check('zombie-had-connection', connsBefore.length >= 1, `连接数=${connsBefore.length}`)
    await ctx.nodeB.unhandle(SYNC_PROTOCOL)
    const cleaned = await waitFor(
      () => ctx.provA.metricsSnapshot().stalePeersDisconnected >= 1,
      15000,
    )
    check('zombie-cleaned', cleaned, `stalePeersDisconnected=${ctx.provA.metricsSnapshot().stalePeersDisconnected}`)
    check('zombie-error-reported', ctx.errorsA.some((e) => e.code === 'stale-peer-cleaned'), ctx.errorsA.map((e) => e.code).join(','))
    check('zombie-data-retained', elementsMap(ctx.docA).size === 1, `A=${elementsMap(ctx.docA).size}（清理不断数据）`)
    check('zombie-forgotten', !ctx.provA.sweeper.peers().includes(peerIdB), ctx.provA.sweeper.peers().join(','))
    check('zombie-connection-closed', ctx.provA.metricsSnapshot().staleConnectionsClosed >= 1, `staleConnectionsClosed=${ctx.provA.metricsSnapshot().staleConnectionsClosed}`)
    // 旧连接对象必须已经是关闭状态。
    // ⚠️ 不能断言「到 B 的连接数为 0」：B 还订阅着 topic，
    // libp2p 的 gossipsub PX / autoDial 会立刻把连接建回来。
    const oldConnsClosed = connsBefore.every((c) => c.status !== 'open')
    check('zombie-old-conns-closed', oldConnsClosed, connsBefore.map((c) => c.status).join(','))
    check('zombie-probe-failure-counted', ctx.provA.metricsSnapshot().peerProbeFailures >= 1, `peerProbeFailures=${ctx.provA.metricsSnapshot().peerProbeFailures}`)

    // B 恢复（重启 provider → 重新注册 sync 协议）→ 重新拨号并重新同步
    await ctx.provB.stop()
    await ctx.provB.start()
    try {
      await ctx.nodeB.dial(ctx.nodeA.getMultiaddrs()[0])
    } catch {
      /* 忽略 */
    }
    const resynced = await waitFor(() => ctx.provA.metricsSnapshot().peerSyncs >= 2, 12000)
    check('zombie-resync-after-return', resynced, `peerSyncs=${ctx.provA.metricsSnapshot().peerSyncs}`)
    const consistent = await waitFor(
      () => elementsMap(ctx.docB).size === elementsMap(ctx.docA).size,
      8000,
    )
    check('zombie-reconsistent', consistent, `A=${elementsMap(ctx.docA).size} B=${elementsMap(ctx.docB).size}`)
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

let summary = ''
try {
  relayPoolLayer()
  sweeperLayer()
  await relayFailoverLayer()
  await catchUpLayer()
  await zombieLayer()
  summary = `M10：韧性（relay 故障转移 / 断线追平 / 僵尸清理）${results.length} 条断言`
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
