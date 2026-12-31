/**
 * M7 烟测：连接状态机 + 指数退避 + 错误文案映射（DESIGN.md §10.14）。
 *
 * 覆盖三块：
 *
 * 1. **纯函数层**（不需要网络，跑得快且可精确断言）
 *    - `ConnectionStatusTracker`：初始 idle、相同状态不重复通知、
 *      detail 变化要通知、订阅者抛异常不影响状态机；
 *    - `backoffDelay` / `backoffSchedule`：指数增长、封顶、attempt<=0 的处理；
 *    - `describeProviderError`：8 个分类都有可显示文案；
 *      守卫的 4 个致命 code 判定为 fatal（→ 状态机应进 `failed`）。
 *
 * 2. **Provider 集成层**（真 libp2p 双节点）
 *    - 入房 → `connecting`；同步上对端 → `connected`；
 *    - 对端离开 → 房内无 peer → `reconnecting`（需显式开启自动重连）。
 *
 * 3. **重连节奏**（真节点）
 *    - 对端下线后，本端按退避重试；重试耗尽 → `offline`。
 *
 * ⚠️ 「重连耗尽 → offline」这一段用**很短的退避基数**跑，
 * 否则要等 30s 才到终态（默认基数 1s × 2^n 会到十几秒）。
 * 这是**参数**变了，**判定口径没变**。
 *
 * 运行：npm run smoke:m7
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import {
  createNode,
  Libp2pYjsProvider,
  ConnectionStatusTracker,
  backoffDelay,
  backoffSchedule,
  describeProviderError,
} from '@libp2p-whiteboard/net'
import { createDoc, writeElement, elementsMap } from '@libp2p-whiteboard/core'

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

const TOPIC = '/whiteboard/v1/m7-status'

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

// =====================================================================
// 1. 纯函数层
// =====================================================================
function unitLayer() {
  console.log('\n[1/3] 状态机 / 退避 / 文案映射（纯函数）')

  // ---- 状态机 ----
  const tracker = new ConnectionStatusTracker()
  check('tracker-initial-idle', tracker.state === 'idle', `state=${tracker.state}`)

  const seen = []
  const unsub = tracker.onChange((s) => seen.push(s))
  const changed1 = tracker.transition('connecting', '接入中')
  const changed2 = tracker.transition('connecting', '接入中')
  check('tracker-first-transition-emits', changed1 === true && seen.length === 1, `emitted=${seen.length}`)
  check('tracker-same-state-no-emit', changed2 === false && seen.length === 1, `emitted=${seen.length}`)

  const changed3 = tracker.transition('connecting', '接入中（第 2 次）')
  check('tracker-detail-change-emits', changed3 === true && seen.length === 2, `emitted=${seen.length}`)

  const changed4 = tracker.transition('failed', '鉴权失败')
  check('tracker-state-change-emits', changed4 === true && seen.length === 3, `emitted=${seen.length}`)

  const snap = tracker.snapshot()
  check('tracker-snapshot-is-copy', snap !== tracker.snapshot(), '两次取值不是同一对象')
  check('tracker-snapshot-values', snap.state === 'failed' && snap.detail === '鉴权失败', JSON.stringify(snap))

  // 订阅者抛异常不能影响状态机
  tracker.onChange(() => {
    throw new Error('boom')
  })
  let survived = true
  try {
    tracker.transition('offline', '离线')
  } catch {
    survived = false
  }
  check('tracker-listener-throw-isolated', survived && tracker.state === 'offline', `state=${tracker.state}`)

  unsub()
  const before = seen.length
  tracker.transition('connected', '已连接')
  check('tracker-unsubscribe-works', seen.length === before, `emitted=${seen.length - before}`)

  // ---- 退避 ----
  check('backoff-attempt-1', backoffDelay(1, 500, 30000) === 500, `${backoffDelay(1, 500, 30000)}`)
  check('backoff-attempt-2', backoffDelay(2, 500, 30000) === 1000, `${backoffDelay(2, 500, 30000)}`)
  check('backoff-attempt-3', backoffDelay(3, 500, 30000) === 2000, `${backoffDelay(3, 500, 30000)}`)
  check('backoff-attempt-0-clamps', backoffDelay(0, 500, 30000) === 500, `${backoffDelay(0, 500, 30000)}`)
  check('backoff-negative-clamps', backoffDelay(-3, 500, 30000) === 500, `${backoffDelay(-3, 500, 30000)}`)
  check(
    'backoff-caps-at-max',
    backoffDelay(20, 500, 30000) === 30000,
    `${backoffDelay(20, 500, 30000)}`,
  )
  const sched = backoffSchedule(5, 500, 30000)
  check(
    'backoff-schedule-shape',
    JSON.stringify(sched) === JSON.stringify([500, 1000, 2000, 4000, 8000]),
    JSON.stringify(sched),
  )

  // ---- 文案映射 ----
  const categories = [
    'publish',
    'stream',
    'sync',
    'awareness',
    'bulk',
    'guard',
    'limit',
    'internal',
  ]
  const described = categories.map((c) =>
    describeProviderError({ category: c, code: 'x', message: 'm', at: 1 }),
  )
  check(
    'describe-all-categories-have-message',
    described.every((d) => typeof d.message === 'string' && d.message.length > 0),
    described.map((d) => d.message).join(' | ').slice(0, 120),
  )
  check(
    'describe-unknown-category-falls-back',
    describeProviderError({ category: 'nope', code: 'x', message: 'm', at: 1 }).message.length > 0,
    '未知分类有兜底文案',
  )

  const fatalCodes = ['missing-key', 'missing-signature', 'key-mismatch', 'not-in-allowlist']
  const fatals = fatalCodes.map((c) =>
    describeProviderError({ category: 'guard', code: c, message: 'm', at: 1 }),
  )
  check(
    'describe-guard-fatal-codes',
    fatals.every((d) => d.fatal === true && d.suggestedState === 'failed'),
    fatals.map((d) => `${d.fatal}`).join(','),
  )
  const soft = describeProviderError({ category: 'guard', code: 'rate-limited', message: 'm', at: 1 })
  check(
    'describe-guard-soft-code',
    soft.fatal === false && soft.suggestedState === 'reconnecting',
    `fatal=${soft.fatal}`,
  )
}

// =====================================================================
// 2 & 3. Provider 集成层
// =====================================================================
async function providerLayer() {
  console.log('\n[2/3] Provider 状态迁移（真 libp2p 双节点）')

  const statuses = []
  let nodeA = null
  let nodeB = null
  let provA = null
  let provB = null

  try {
    nodeA = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
    })
    nodeB = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
    })

    const docA = createDoc()
    const docB = createDoc()
    const awareA = new awarenessProtocol.Awareness(docA)
    const awareB = new awarenessProtocol.Awareness(docB)

    // 自动重连打开，退避基数调小（参数变化，判定口径不变）
    provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
      reconnectMaxAttempts: 3,
      reconnectBaseDelayMs: 150,
      reconnectMaxDelayMs: 600,
      onStatus: (s) => statuses.push(s),
    })
    provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
    })

    check('provider-status-initial-idle', provA.statusSnapshot().state === 'idle', provA.statusSnapshot().state)

    await provA.start()
    check(
      'provider-status-connecting-after-start',
      provA.statusSnapshot().state === 'connecting',
      provA.statusSnapshot().state,
    )

    // 两节点互拨 + 启动 provider
    try {
      await nodeA.dial(nodeB.getMultiaddrs()[0])
    } catch {
      /* 忽略 */
    }
    await provB.start()
    await sleep(3000)

    const stateA = provA.statusSnapshot().state
    check(
      'provider-status-connected-after-sync',
      stateA === 'connected',
      `state=${stateA} statuses=${statuses.map((s) => s.state).join('>')}`,
    )
    check(
      'provider-status-emitted-connected',
      statuses.some((s) => s.state === 'connected'),
      statuses.map((s) => s.state).join('>'),
    )

    // ---- 协同本身仍然正常（状态机不能破坏原有能力） ----
    writeElement(docA, makeElement('a'))
    writeElement(docB, makeElement('b'))
    await sleep(2500)
    check(
      'provider-still-syncs-after-status-integration',
      elementsMap(docA).size === 2 && elementsMap(docB).size === 2,
      `A=${elementsMap(docA).size} B=${elementsMap(docB).size}`,
    )

    // ---- 对端离开 → 本端应进入 reconnecting ----
    console.log('\n[3/3] 掉线 → 重连 → 离线（退避节奏）')
    const before = statuses.length
    await provB.stop()
    await nodeB.stop()
    await sleep(2500)

    const afterDrop = provA.statusSnapshot()
    check(
      'provider-status-reconnecting-after-peer-left',
      afterDrop.state === 'reconnecting' || afterDrop.state === 'offline',
      `state=${afterDrop.state} detail=${afterDrop.detail ?? ''}`,
    )
    check(
      'provider-status-emitted-reconnecting',
      statuses.slice(before).some((s) => s.state === 'reconnecting'),
      statuses.slice(before).map((s) => s.state).join('>'),
    )

    // 重试耗尽 → offline（3 次 × 150ms 起步，退避很快）
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && provA.statusSnapshot().state !== 'offline') {
      await sleep(200)
    }
    const finalState = provA.statusSnapshot().state
    check(
      'provider-status-offline-after-retries-exhausted',
      finalState === 'offline',
      `state=${finalState} detail=${provA.statusSnapshot().detail ?? ''}`,
    )
    check(
      'provider-status-attempt-counter',
      provA.statusSnapshot().attempt >= 3,
      `attempt=${provA.statusSnapshot().attempt}`,
    )

    // stop() 之后状态回到 idle
    await provA.stop()
    check(
      'provider-status-idle-after-stop',
      provA.statusSnapshot().state === 'idle',
      provA.statusSnapshot().state,
    )
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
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
    await stopNode(nodeA)
    await stopNode(nodeB)
  }
}

let summary = ''
try {
  unitLayer()
  await providerLayer()
  summary = `M7：状态机 ${results.length} 条断言`
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
