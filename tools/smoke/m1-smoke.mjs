/**
 * M1 里程碑烟测：鉴权 / 限流 / 指标 / 30s anti-entropy / 持久化。
 *
 * 覆盖（全部针对 packages/* 里**真实的 TypeScript 实现**，即 dist 产物）：
 *   1. 纯逻辑：base32 向量 / 房间密钥派生 / 载荷校验 / 令牌桶 / 按 key 分桶
 *   2. 鉴权：RoomGuard 单测（缺 key、缺签名、from↔key 不同源、白名单、限流、体积）
 *   3. 指标：ProviderMetrics 字段齐全 + 拒绝原因分类计数
 *   4. anti-entropy：真实网络里「gossip 漏掉的增量」被 anti-entropy 补齐
 *   5. 持久化：node:sqlite 后端写入 → 重新打开 → 重放恢复
 *
 * 运行：npm run smoke:m1
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider, RoomGuard } from '@libp2p-whiteboard/net'
import {
  createDoc,
  elementsMap,
  writeElement,
  TokenBucket,
  KeyedRateLimiter,
  deriveRoomMaterial,
  generateRoomKey,
  base32Encode,
  validatePayload,
  ORIGIN,
} from '@libp2p-whiteboard/core'
import { openSqlitePersistence } from '@libp2p-whiteboard/app'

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

/** node.stop() 的返回类型是 void | Promise<void>，统一用这个 helper 关停 */
async function stopNode(node) {
  try {
    await Promise.resolve(node?.stop?.())
  } catch {
    // 忽略
  }
}

const TOPIC = '/whiteboard/v1/m1-smoke'

const ELEMENT_A = {
  id: 'ok-1', type: 'rect', x: 1, y: 2, w: 3, h: 4,
  rotation: 0, z: 1, styleId: 's1', version: 1, createdAt: 1, updatedAt: 1,
}
const ELEMENT_AE = {
  id: 'ae-1', type: 'ellipse', x: 9, y: 9, w: 9, h: 9,
  rotation: 0, z: 5, styleId: 's2', version: 1, createdAt: 5, updatedAt: 5,
}

// =====================================================================
// 1. 纯逻辑：base32 / 密钥派生 / 载荷校验
// =====================================================================
{
  // base32 已知向量（RFC 4648）：'foo' → 'MZXW6'
  // 本实现按 multiformats 风格输出**小写无填充**，因此断言小写，并同时校验
  // 与 RFC4648 大写标准向量等价（只差大小写）。
  const b32 = base32Encode(new TextEncoder().encode('foo'))
  check(
    'base32-rfc4648-vector',
    b32 === 'mzxw6' && b32.toUpperCase() === 'MZXW6',
    b32,
  )

  // 密钥派生：同一把密钥必须派生出同一个 topic（否则房间对不上）
  const key = generateRoomKey()
  const m1 = deriveRoomMaterial(key)
  const m2 = deriveRoomMaterial(key)
  check(
    'derive-room-material-stable',
    m1.topic === m2.topic && m1.roomId === m2.roomId,
    `${m1.topic} vs ${m2.topic}`,
  )
  check(
    'derive-room-material-lengths',
    m1.roomId.length === 16 && m1.topic.startsWith('/whiteboard/v1/'),
    `roomId=${m1.roomId} topic=${m1.topic}`,
  )

  // 不同密钥必须派生出不同 topic
  const other = deriveRoomMaterial(generateRoomKey())
  check('derive-room-material-distinct', other.topic !== m1.topic)

  // 载荷校验
  check('payload-empty-rejected', validatePayload(new Uint8Array(0)).ok === false)
  check('payload-too-large-rejected', validatePayload(new Uint8Array(10), 5).ok === false)
  check('payload-normal-accepted', validatePayload(new Uint8Array(10), 100).ok === true)
}

// =====================================================================
// 2. 限流：令牌桶（纯逻辑）
// =====================================================================
{
  const bucket = new TokenBucket({ capacity: 3, refillPerSec: 0 })
  const t0 = 1_000_000
  check(
    'token-bucket-allows-burst',
    bucket.tryConsume(1, t0) && bucket.tryConsume(1, t0) && bucket.tryConsume(1, t0),
  )
  check('token-bucket-rejects-over-capacity', bucket.tryConsume(1, t0) === false)

  // 补充速率：refillPerSec=10，1 秒后应补充 10 个
  const b2 = new TokenBucket({ capacity: 5, refillPerSec: 10 })
  for (let i = 0; i < 5; i++) b2.tryConsume(1, t0)
  check('token-bucket-does-not-refill-immediately', b2.tryConsume(1, t0) === false)
  check('token-bucket-refills-over-time', b2.tryConsume(1, t0 + 1000) === true)

  // 按 key 分桶：一个 key 超限不影响另一个
  const limiter = new KeyedRateLimiter({ capacity: 2, refillPerSec: 0 })
  check('rate-limiter-key-a-ok', limiter.tryConsume('a', t0) && limiter.tryConsume('a', t0))
  check('rate-limiter-key-a-exhausted', limiter.tryConsume('a', t0) === false)
  check('rate-limiter-key-b-independent', limiter.tryConsume('b', t0) === true)
}

// =====================================================================
// 3. 鉴权：RoomGuard 单测（不依赖网络）
// =====================================================================
{
  const node = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  try {
    const peerId = node.peerId
    const pubKey = peerId.publicKey
    const other = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    try {
      const data = new Uint8Array([1, 2, 3])
      const sig = new Uint8Array(64)

      // 3.1 缺 key → 拒绝
      const g1 = new RoomGuard()
      check(
        'guard-rejects-missing-key',
        g1.check({ from: peerId, signature: sig, data }).reason === 'missing-key',
      )

      // 3.2 缺签名 → 拒绝
      const g2 = new RoomGuard()
      check(
        'guard-rejects-missing-signature',
        g2.check({ from: peerId, key: pubKey, data }).reason === 'missing-signature',
      )

      // 3.3 from 与 key 不同源 → 拒绝（伪造 from）
      const g3 = new RoomGuard()
      check(
        'guard-rejects-key-mismatch',
        g3.check({ from: other.peerId, key: pubKey, signature: sig, data }).reason === 'key-mismatch',
      )

      // 3.4 同源 → 放行
      const g4 = new RoomGuard()
      const v4 = g4.check({ from: peerId, key: pubKey, signature: sig, data })
      check(
        'guard-accepts-matching-key',
        v4.ok === true && v4.peerId === peerId.toString(),
        JSON.stringify(v4),
      )

      // 3.5 白名单外 → 拒绝
      const g5 = new RoomGuard({ allowlist: [other.peerId.toString()] })
      check(
        'guard-rejects-not-in-allowlist',
        g5.check({ from: peerId, key: pubKey, signature: sig, data }).reason === 'not-in-allowlist',
      )

      // 3.6 白名单内 → 放行
      const g6 = new RoomGuard({ allowlist: [peerId.toString()] })
      check(
        'guard-accepts-in-allowlist',
        g6.check({ from: peerId, key: pubKey, signature: sig, data }).ok === true,
      )

      // 3.7 超限 → 拒绝
      const g7 = new RoomGuard({ rate: { capacity: 1, refillPerSec: 0 } })
      check(
        'guard-accepts-first',
        g7.check({ from: peerId, key: pubKey, signature: sig, data }).ok === true,
      )
      check(
        'guard-rate-limits-second',
        g7.check({ from: peerId, key: pubKey, signature: sig, data }).reason === 'rate-limited',
      )

      // 3.8 超大载荷 → 拒绝
      const g8 = new RoomGuard({ maxPayloadBytes: 4 })
      check(
        'guard-rejects-too-large',
        g8.check({ from: peerId, key: pubKey, signature: sig, data: new Uint8Array(10) }).reason ===
          'payload-too-large',
      )

      // 3.9 指标分类计数
      check(
        'guard-metrics-counting',
        g3.metrics.rejected['key-mismatch'] === 1 && g4.metrics.accepted === 1,
        JSON.stringify(g4.metrics),
      )
    } finally {
      await stopNode(other)
    }
  } finally {
    await stopNode(node)
  }
}

// =====================================================================
// 4. 端到端：真实网络 + 鉴权 + 指标 + anti-entropy
// =====================================================================
{
  const docA = createDoc()
  const docB = createDoc()
  const awareA = new awarenessProtocol.Awareness(docA)
  const awareB = new awarenessProtocol.Awareness(docB)

  let nodeA, nodeB, provA, provB

  try {
    nodeA = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    nodeB = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    await nodeB.dial(nodeA.getMultiaddrs()[0])
    const connected = await waitFor(
      () => nodeA.getConnections().length > 0 && nodeB.getConnections().length > 0,
      10_000,
    )
    check('e2e-peers-connected', connected)

    // A 允许 B 加入（白名单含 B）；B 不设白名单
    // A 保留默认 30s anti-entropy 定时器；B 关掉定时器，避免干扰测试时序
    provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
      topic: TOPIC,
      allowlist: [nodeB.peerId.toString()],
    })
    provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
    })
    await provA.start()
    await provB.start()

    // 4.1 等 GossipSub 的 mesh 建立起来。
    //     实测：订阅信息传播 + mesh 心跳需要时间，mesh 未成形时发布的包
    //     不会投递给对端（且 publish 不报错），所以必须先等 mesh 成形再写。
    const meshReady = await waitFor(() => {
      const aSubs = nodeA.services.pubsub.getSubscribers?.(TOPIC) ?? []
      const bSubs = nodeB.services.pubsub.getSubscribers?.(TOPIC) ?? []
      return (
        aSubs.some((p) => String(p) === nodeB.peerId.toString()) &&
        bSubs.some((p) => String(p) === nodeA.peerId.toString())
      )
    }, 20_000)
    check('e2e-gossipsub-mesh-ready', meshReady)
    await sleep(2000) // 等 mesh 心跳把对端纳入转发组

    // 4.2 白名单内的合法消息被放行并应用（走 GossipSub 实时路径）
    writeElement(docB, ELEMENT_A)
    let got = await waitFor(() => elementsMap(docA).has('ok-1'), 10_000)
    if (!got) {
      // 兜底：mesh 偶发未成形时重写一次（Yjs 幂等，不会产生重复元素）
      writeElement(docB, ELEMENT_A)
      got = await waitFor(() => elementsMap(docA).has('ok-1'), 10_000)
    }
    check(
      'e2e-allowed-message-applied',
      got,
      `A keys: ${[...elementsMap(docA).keys()].join(',')}`,
    )
    check(
      'e2e-appliedUpdates-counted',
      provA.metrics.appliedUpdates >= 1,
      `appliedUpdates=${provA.metrics.appliedUpdates}`,
    )
    check('e2e-no-rejection-for-allowed', provA.metrics.rejected['not-in-allowlist'] === 0)

    // 4.3 制造「gossip 漏包」：把增量用 ORIGIN.SNAPSHOT 注入 B 的 doc。
    //     Provider 的广播钩子会跳过 snapshot 来源，因此这条增量**不会**走 GossipSub，
    //     A 只能靠 anti-entropy 的 sync 流协议补回来。
    const shadow = createDoc()
    writeElement(shadow, ELEMENT_AE)
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(shadow), ORIGIN.SNAPSHOT)

    const gapCreated = await waitFor(() => elementsMap(docB).has('ae-1'), 5_000)
    check('e2e-gap-injected-into-B', gapCreated)
    await sleep(1500)
    check(
      'e2e-gossip-gap-created',
      !elementsMap(docA).has('ae-1'),
      `A keys before AE: ${[...elementsMap(docA).keys()].join(',')}`,
    )

    // 等待 gossipsub 把「B 订阅了 topic」这条信息传播到 A
    const subscribersReady = await waitFor(() => {
      const subs = nodeA.services.pubsub.getSubscribers?.(TOPIC) ?? []
      return subs.some((p) => String(p) === nodeB.peerId.toString())
    }, 15_000)
    check('e2e-gossipsub-subscriber-visible', subscribersReady)

    // 4.4 跑一轮 anti-entropy
    const report = await provA.antiEntropyTick()
    check('e2e-anti-entropy-ran', provA.metrics.antiEntropyRuns >= 1, JSON.stringify(report))
    check('e2e-anti-entropy-found-peer', report.checked >= 1, JSON.stringify(report))

    const repaired = await waitFor(() => elementsMap(docA).has('ae-1'), 15_000)
    check(
      'e2e-anti-entropy-repaired-gap',
      repaired,
      `A keys after AE: ${[...elementsMap(docA).keys()].join(',')} report=${JSON.stringify(report)}`,
    )
    check(
      'e2e-anti-entropy-repair-counted',
      provA.metrics.antiEntropyRepairs >= 1,
      `repairs=${provA.metrics.antiEntropyRepairs}`,
    )

    // 4.5 anti-entropy 幂等：再跑一轮不应再产生修复
    const repairsBefore = provA.metrics.antiEntropyRepairs
    await provA.antiEntropyTick()
    check(
      'e2e-anti-entropy-idempotent',
      provA.metrics.antiEntropyRepairs === repairsBefore,
      `repairs before=${repairsBefore} after=${provA.metrics.antiEntropyRepairs}`,
    )

    // 4.6 指标字段齐全
    const m = provA.metrics
    check(
      'e2e-metrics-shape',
      typeof m.publishErrors === 'number' &&
        typeof m.streamErrors === 'number' &&
        typeof m.appliedUpdates === 'number' &&
        typeof m.antiEntropyRuns === 'number' &&
        typeof m.antiEntropyRepairs === 'number' &&
        typeof m.antiEntropyPushes === 'number' &&
        typeof m.antiEntropyErrors === 'number' &&
        typeof m.rejected === 'object',
      JSON.stringify(m),
    )

    await provA.stop()

    // 4.7 定时器本身会按间隔自动触发（这里把间隔压到 300ms 以便观测）
    const timerProv = new Libp2pYjsProvider(nodeA, docA, awareA, {
      topic: `${TOPIC}-timer`,
      antiEntropyIntervalMs: 300,
    })
    await timerProv.start()
    await sleep(1000)
    check(
      'e2e-anti-entropy-timer-fires',
      timerProv.metrics.antiEntropyRuns >= 2,
      `runs=${timerProv.metrics.antiEntropyRuns}`,
    )
    await timerProv.stop()
  } catch (err) {
    check('e2e-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    try {
      await provA?.stop?.()
    } catch {
      /* 忽略 */
    }
    try {
      await provB?.stop?.()
    } catch {
      /* 忽略 */
    }
    await stopNode(nodeA)
    await stopNode(nodeB)
  }
}

// =====================================================================
// 5. 持久化：node:sqlite 后端写入 → 重放恢复
// =====================================================================
{
  const file = `m1-smoke-${Date.now()}.sqlite`
  const doc1 = createDoc()
  const p1 = await openSqlitePersistence(file)
  await p1.restore(doc1)
  p1.attach(doc1)
  writeElement(doc1, {
    id: 'persist-1', type: 'rect', x: 1, y: 1, w: 1, h: 1,
    rotation: 0, z: 1, styleId: 's1', version: 1, createdAt: 1, updatedAt: 1,
  })
  await sleep(300)
  await p1.flush()
  await p1.destroy()

  const doc2 = createDoc()
  const p2 = await openSqlitePersistence(file)
  await p2.restore(doc2)
  check(
    'persistence-sqlite-restores',
    elementsMap(doc2).has('persist-1'),
    `keys: ${[...elementsMap(doc2).keys()].join(',')}`,
  )
  await p2.destroy()

  // 清理临时文件
  const { rmSync } = await import('node:fs')
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(file + suffix)
    } catch {
      /* 忽略 */
    }
  }
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed})`)
process.exit(failed === 0 ? 0 : 1)
