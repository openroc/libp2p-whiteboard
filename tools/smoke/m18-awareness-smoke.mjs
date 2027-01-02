/**
 * M18 烟测：awareness 成员可见性（对称性 + 不依赖 gossipsub 的兜底通道）。
 *
 * 背景（浏览器实跑观测到的故障）：
 *   同一房间两台机器，**元素数完全一致（937=937）**，但**成员数不一致**：
 *   一侧显示 2 人，另一侧顶栏只显示 1 人（成员列表只有自己）。
 *   被限流的一侧日志里有大量「消息被守卫拒绝（awareness）（重复 850 次）」。
 *
 * 本脚本在 **Node 级**用真实 libp2p 节点复现/证伪这个故障，覆盖 5 个场景：
 *
 *   S1 基线：gossipsub 的 awareness 通道正常
 *      断言两端成员数相等且都 ≥ 2、互相能读到对方的 user.name，
 *      并在 **35s 观察窗**内成员数不下降（覆盖 y-protocols 的 30s TTL）。
 *   S2 降级：**awareness 的 gossipsub 通道对 B 不可用**
 *      （模拟浏览器实跑里「本机一条 awareness 消息都没收到」的那一跳）
 *      断言兜底通路（点对点 awareness 流）仍能让两端互见，并在 **40s 观察窗**内
 *      **持续对称**（熬过 30s TTL：B 收不到 A 的更新 → A 侧把 B 判掉线）。
 *      ⚠️ 这是**区分修复前/后**的关键场景：修复前 B=1 / A=2 的不对称（失败），
 *      修复后两端始终各看到 2 人（通过）。
 *   S3 洪水：接收端守卫限流丢弃 awareness 消息
 *      （对应浏览器侧的「消息被守卫拒绝（awareness）（重复 850 次）」）
 *      打印接收端的守卫计数，把**失败的那一跳**钉死，并断言成员数仍然正确。
 *   S4 掉线：对端彻底离开 → 本地成员数必须在 TTL 之后掉回 1；
 *      再重新入房 → 必须在 30s 内重新互见。
 *      （这条同时证明 TTL 的「收到即存活」续期**不会**把死掉的成员一直吊着。）
 *   S5 TTL 语义（纯本地，不走网络）：对端状态**不再变化**（clock 不前进），
 *      但消息一直到达 → 成员必须仍然可见。
 *      旧语义（y-protocols 只在 clock 前进时刷新 TTL）会在 30s 后把成员删掉；
 *      新语义（收到即存活）不会。
 *      ⚠️ 这是**区分修复前/后**的第二个关键场景。
 *
 * 运行：node tools/smoke/m18-awareness-smoke.mjs
 * 只跑部分场景：M18_SCENARIOS=s2,s5 node tools/smoke/m18-awareness-smoke.mjs
 *
 * ⚠️ 本脚本**不改** package.json（脚本名由主会话统一加 npm script）。
 */
import * as awarenessProtocol from 'y-protocols/awareness.js'
import * as net from '@libp2p-whiteboard/net'
import { createDoc } from '@libp2p-whiteboard/core'

const { createNode, Libp2pYjsProvider } = net

/**
 * 场景开关：M18_SCENARIOS=s2,s5 只跑指定场景（给「修复前/后对比」用，
 * 免得每次都等满 3 分钟）。不设 = 全跑。
 */
const ONLY = (process.env.M18_SCENARIOS ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)
function scenarioEnabled(id) {
  return ONLY.length === 0 || ONLY.includes(id)
}

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`${ok ? '  [PASS]' : '  [FAIL]'} ${name}${detail ? ` - ${detail}` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 15_000, step = 100) {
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

/** 本地 awareness 里的成员数 */
function memberCount(aware) {
  return aware.getStates().size
}

/** 本地 awareness 里能看到的成员名（按 clientId 升序） */
function memberNames(aware) {
  return Array.from(aware.getStates().entries())
    .map(([clientId, state]) => ({
      clientId,
      name: state?.user?.name ?? null,
    }))
    .sort((a, b) => a.clientId - b.clientId)
}

/** 读某个对端成员的 user.name */
function peerName(aware, ownClientId) {
  for (const [clientId, state] of aware.getStates()) {
    if (clientId === ownClientId) continue
    const name = state?.user?.name
    if (typeof name === 'string') return name
  }
  return null
}

/** provider 的关键指标（诊断用：钉死失败的那一跳） */
function metricsOf(provider) {
  const m = provider.metrics
  return {
    publishErrors: m.publishErrors,
    streamErrors: m.streamErrors,
    appliedUpdates: m.appliedUpdates,
    awarenessExchanges: m.awarenessExchanges,
    awarenessRefreshRuns: m.awarenessRefreshRuns ?? '(旧版本没有该指标)',
    awarenessRefreshErrors: m.awarenessRefreshErrors ?? '(旧版本没有该指标)',
    rejectedRateLimited: m.rejected['rate-limited'],
    rejectedTotal: Object.values(m.rejected).reduce((a, b) => a + b, 0),
  }
}

function fmtMetrics(tag, provider) {
  const m = metricsOf(provider)
  console.log(
    `    [${tag}] publishErrors=${m.publishErrors} awarenessExchanges=${m.awarenessExchanges} ` +
      `refreshRuns=${m.awarenessRefreshRuns} refreshErrors=${m.awarenessRefreshErrors} ` +
      `rejected[rate-limited]=${m.rejectedRateLimited} rejected[all]=${m.rejectedTotal} ` +
      `appliedUpdates=${m.appliedUpdates} streamErrors=${m.streamErrors}`,
  )
}

/**
 * 起一个「节点 + 文档 + awareness + provider」的组合。
 *
 * ⚠️ awareness 的本地状态在 provider **之前**就设置好了（与应用层一致：
 * app/index.html 也是先 `new Awareness(doc)` + 设名字，再建 provider）。
 * 因此这份初始状态不会触发任何 publish —— 成员可见性完全依赖
 * 「后续的续期 / 交换」，这正是本脚本要验证的东西。
 */
async function makeNode(name, topic, providerOptions = {}) {
  const node = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  const doc = createDoc()
  const aware = new awarenessProtocol.Awareness(doc)
  aware.setLocalStateField('user', { name })
  const provider = new Libp2pYjsProvider(node, doc, aware, { topic, ...providerOptions })
  return { name, node, doc, aware, provider }
}

/** 让两个节点互相直连，并等 gossipsub 的 mesh 成形 */
async function connect(a, b, topic) {
  try {
    await a.node.dial(b.node.getMultiaddrs()[0])
  } catch {
    /* 忽略拨号失败，等 mesh 判断 */
  }
  await waitFor(
    () => a.node.getConnections().length >= 1 && b.node.getConnections().length >= 1,
    20_000,
  )
  await waitFor(() => {
    const subsA = a.node.services.pubsub.getSubscribers?.(topic) ?? []
    const subsB = b.node.services.pubsub.getSubscribers?.(topic) ?? []
    return (
      subsA.some((p) => String(p) === b.node.peerId.toString()) &&
      subsB.some((p) => String(p) === a.node.peerId.toString())
    )
  }, 25_000)
}

async function teardown(list) {
  for (const c of list) {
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

async function scenario(id, title, fn) {
  if (!scenarioEnabled(id)) {
    console.log(`\n=== ${id} ${title} (skipped) ===`)
    return
  }
  console.log(`\n=== ${id} ${title} ===`)
  await fn()
}

// =====================================================================
// S1：基线 —— gossipsub 的 awareness 通道正常
// =====================================================================
await scenario('s1', '基线：gossipsub awareness 通道正常', async () => {
  const topic = '/whiteboard/v1/m18-s1'
  let cluster = []
  try {
    const A = await makeNode('alice', topic)
    const B = await makeNode('bob', topic)
    cluster = [A, B]
    await connect(A, B, topic)
    await A.provider.start()
    await B.provider.start()

    const converged = await waitFor(
      () => memberCount(A.aware) >= 2 && memberCount(B.aware) >= 2,
      30_000,
    )
    check(
      's1-both-sides-see-2-members',
      converged,
      `A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )
    check(
      's1-peer-name-readable-both-ways',
      peerName(A.aware, A.aware.clientID) === 'bob' &&
        peerName(B.aware, B.aware.clientID) === 'alice',
      `A sees=${peerName(A.aware, A.aware.clientID)} B sees=${peerName(B.aware, B.aware.clientID)}`,
    )

    // 35s 观察窗：成员数不能掉（覆盖 y-protocols 的 30s TTL）
    const OBSERVE_MS = 35_000
    const deadline = Date.now() + OBSERVE_MS
    let minA = Infinity
    let minB = Infinity
    let equalAlways = true
    while (Date.now() < deadline) {
      const ca = memberCount(A.aware)
      const cb = memberCount(B.aware)
      minA = Math.min(minA, ca)
      minB = Math.min(minB, cb)
      if (ca !== cb) equalAlways = false
      await sleep(1000)
    }
    check('s1-no-drop-in-35s-window', minA >= 2 && minB >= 2, `min A=${minA} min B=${minB}`)
    check(
      's1-counts-always-equal',
      equalAlways,
      `final A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )
    fmtMetrics('A', A.provider)
    fmtMetrics('B', B.provider)
  } finally {
    await teardown(cluster)
  }
})

// =====================================================================
// S2：降级 —— awareness 的 gossipsub 通道对 B 不可用
// （对应浏览器实跑：本机一条 awareness 消息都没收到）
// =====================================================================
await scenario('s2', '降级：awareness 的 gossipsub 通道对 B 不可用', async () => {
  const topic = '/whiteboard/v1/m18-s2'
  let cluster = []
  try {
    const A = await makeNode('alice', topic)
    const B = await makeNode('bob', topic)
    cluster = [A, B]
    await connect(A, B, topic)
    await A.provider.start()
    await B.provider.start()
    await waitFor(
      () => (A.node.services.pubsub.getSubscribers?.(`${topic}/aw`) ?? []).length >= 2,
      20_000,
    )

    // ⚠️ 把 B 从 awareness topic 上摘掉：
    //    gossipsub 的 awareness 通道对 B 就此失效（消息不重放，摘掉即永久收不到）。
    //    这正是浏览器实跑里「本机入房后一条 awareness 都没收到」的那一跳。
    B.node.services.pubsub.unsubscribe(`${topic}/aw`)
    console.log('    已把 B 从 awareness topic 摘掉（gossipsub 通道对 B 失效）')
    await sleep(1000)

    const seen = await waitFor(
      () => memberCount(A.aware) >= 2 && memberCount(B.aware) >= 2,
      30_000,
    )
    check(
      's2-fallback-makes-both-sides-see-each-other',
      seen,
      `A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )
    check(
      's2-peer-name-readable-both-ways',
      peerName(A.aware, A.aware.clientID) === 'bob' &&
        peerName(B.aware, B.aware.clientID) === 'alice',
      `A sees=${peerName(A.aware, A.aware.clientID)} B sees=${peerName(B.aware, B.aware.clientID)}`,
    )

    // ⚠️ 关键判别段：降级之后必须**持续**对称。
    //    provider 启动时的那一次流交换早就让双方互见了，所以「刚降级时还看得见」
    //    并不能说明修复有效 —— 必须熬过 y-protocols 的 30s TTL：
    //      · 修复前：B 收不到 A 的 awareness 消息，A 的 clock 在 B 侧不再前进，
    //        B 在 30s 后把 A 判掉线 → **B=1、A=2 的不对称**（浏览器实跑的现象）；
    //      · 修复后：provider 的兜底刷新每 10s 与 A 做一次全量流交换，
    //        B 一直拿得到 A 的新状态 → 始终 B=2、A=2。
    const OBSERVE_MS = 40_000
    const deadline = Date.now() + OBSERVE_MS
    let minA = Infinity
    let minB = Infinity
    let equalAlways = true
    while (Date.now() < deadline) {
      const ca = memberCount(A.aware)
      const cb = memberCount(B.aware)
      minA = Math.min(minA, ca)
      minB = Math.min(minB, cb)
      if (ca !== cb) equalAlways = false
      await sleep(1000)
    }
    check(
      's2-membership-stays-symmetric-after-degradation',
      equalAlways && minA >= 2 && minB >= 2,
      `min A=${minA} min B=${minB} final A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )
    fmtMetrics('A', A.provider)
    fmtMetrics('B', B.provider)
    console.log(`    A members=${JSON.stringify(memberNames(A.aware))}`)
    console.log(`    B members=${JSON.stringify(memberNames(B.aware))}`)
  } finally {
    await teardown(cluster)
  }
})

// =====================================================================
// S3：洪水 —— 接收端守卫限流丢弃 awareness 消息
// （对应浏览器侧的「消息被守卫拒绝（awareness）（重复 850 次）」）
// =====================================================================
await scenario('s3', '洪水：接收端守卫限流丢弃 awareness 消息', async () => {
  const topic = '/whiteboard/v1/m18-s3'
  let cluster = []
  try {
    const A = await makeNode('alice', topic)
    const B = await makeNode('bob', topic)
    cluster = [A, B]
    await connect(A, B, topic)
    await A.provider.start()
    await B.provider.start()
    await waitFor(
      () => memberCount(A.aware) >= 2 && memberCount(B.aware) >= 2,
      30_000,
    )

    // A 像浏览器那样「每帧一次」地广播光标 → awareness 洪水
    console.log('    A 开始以 ~100 次/秒广播光标（模拟 pointermove 每帧广播）')
    const floodUntil = Date.now() + 4000
    let sent = 0
    while (Date.now() < floodUntil) {
      A.aware.setLocalStateField('cursor', { x: sent++, y: sent % 100 })
      await sleep(10)
    }
    await sleep(2000)

    const m = metricsOf(B.provider)
    console.log(
      `    接收端 B: rejected[rate-limited]=${m.rejectedRateLimited} ` +
        `rejected[all]=${m.rejectedTotal} (发布端 A: publishErrors=${m.publishErrors})`,
    )
    check(
      's3-receiver-guard-actually-dropped-messages',
      m.rejectedRateLimited > 0,
      `B rejected[rate-limited]=${m.rejectedRateLimited}`,
    )
    check(
      's3-publisher-side-had-no-publish-error',
      m.publishErrors === 0,
      `A publishErrors=${m.publishErrors}`,
    )
    check(
      's3-membership-still-correct-after-flood',
      memberCount(A.aware) >= 2 &&
        memberCount(B.aware) >= 2 &&
        memberCount(A.aware) === memberCount(B.aware),
      `A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )

    // 洪水停下之后，成员数必须仍然稳定
    let stable = true
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (memberCount(A.aware) !== memberCount(B.aware)) stable = false
      if (memberCount(A.aware) < 2 || memberCount(B.aware) < 2) stable = false
      await sleep(500)
    }
    check(
      's3-membership-stable-after-flood',
      stable,
      `A=${memberCount(A.aware)} B=${memberCount(B.aware)}`,
    )
    fmtMetrics('A', A.provider)
    fmtMetrics('B', B.provider)
  } finally {
    await teardown(cluster)
  }
})

// =====================================================================
// S4：掉线 —— 对端离开后成员数必须掉回 1；重新入房后必须重新互见
// =====================================================================
await scenario('s4', '掉线/重连', async () => {
  const topic = '/whiteboard/v1/m18-s4'
  let cluster = []
  try {
    const A = await makeNode('alice', topic)
    const B = await makeNode('bob', topic)
    cluster = [A, B]
    await connect(A, B, topic)
    await A.provider.start()
    await B.provider.start()
    const converged = await waitFor(
      () => memberCount(A.aware) >= 2 && memberCount(B.aware) >= 2,
      30_000,
    )
    check('s4-initial-convergence', converged, `A=${memberCount(A.aware)} B=${memberCount(B.aware)}`)

    // B 彻底离开（provider.stop + node.stop）
    await B.provider.stop()
    await stopNode(B.node)

    // ⚠️ provider.stop() 会摘掉 awareness 的监听器，因此 B 的「离线」声明发不出去，
    //    A 只能靠 TTL（30s）把 B 判掉线 —— 这正是要验证的点。
    const dropped = await waitFor(() => memberCount(A.aware) === 1, 45_000, 500)
    check('s4-dead-member-dropped-after-ttl', dropped, `A=${memberCount(A.aware)} (期望 1)`)

    // 新节点重新入房 → A 必须重新看到它
    const B2 = await makeNode('bob', topic)
    cluster = [A, B2]
    await connect(A, B2, topic)
    await B2.provider.start()
    const reconnected = await waitFor(() => memberCount(A.aware) >= 2, 30_000)
    check(
      's4-rejoin-restores-membership',
      reconnected,
      `A=${memberCount(A.aware)} B2=${memberCount(B2.aware)}`,
    )
    fmtMetrics('A', A.provider)
    fmtMetrics('B2', B2.provider)
  } finally {
    await teardown(cluster)
  }
})

// =====================================================================
// S5：TTL 语义（纯本地，不走网络）
// 对端状态**不再变化**（clock 不前进），但消息一直到达 → 成员必须仍然可见。
// =====================================================================
await scenario('s5', 'TTL 语义：状态不变但消息一直到达', async () => {
  const keepAlive = net.applyAwarenessKeepAlive
  const apply =
    keepAlive ??
    ((aw, payload, origin) => awarenessProtocol.applyAwarenessUpdate(aw, payload, origin))
  console.log(
    `    使用的落地实现：${keepAlive ? 'applyAwarenessKeepAlive（修复后）' : 'applyAwarenessUpdate（修复前的旧语义）'}`,
  )

  const localDoc = createDoc()
  const remoteDoc = createDoc()
  const local = new awarenessProtocol.Awareness(localDoc)
  const remote = new awarenessProtocol.Awareness(remoteDoc)
  try {
    remote.setLocalStateField('user', { name: 'bob' })
    // 对端此后**不再更新**状态：clock 不再前进（模拟浏览器后台标签页被降频）
    const payload = awarenessProtocol.encodeAwarenessUpdate(remote, [remote.clientID])

    apply(local, payload, 'stream')
    const afterFirst = memberCount(local)
    check('s5-first-delivery-visible', afterFirst === 2, `members=${afterFirst}`)

    // 持续投递 40s（> y-protocols 的 30s TTL），成员数必须始终是 2
    let dropped = false
    const deadline = Date.now() + 40_000
    while (Date.now() < deadline) {
      apply(local, payload, 'stream')
      if (memberCount(local) !== 2) {
        dropped = true
        break
      }
      await sleep(1000)
    }
    check(
      's5-member-survives-40s-of-unchanged-state',
      !dropped && memberCount(local) === 2,
      `members=${memberCount(local)}`,
    )
  } finally {
    local.destroy()
    remote.destroy()
  }
})

// =====================================================================
console.log('\n================ 汇总 ================')
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` - ${r.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) {
  console.error(`\n[FAIL] ${failed} 条断言失败`)
  process.exit(1)
}
console.log('\n[OK] 全部通过')
process.exit(0)
