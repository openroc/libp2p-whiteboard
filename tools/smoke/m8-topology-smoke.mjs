/**
 * M8 烟测：房间拓扑（直连/中转分类）+ 规模配额判定 + DHT 引导拨号（DESIGN.md §10.15）。
 *
 * 覆盖四块：
 *
 * 1. **规模判定（纯函数）**
 *    - `assessCapacity`：上限生效 / 不限（limit<=0）/ 超限 / 剩余名额。
 *
 * 2. **拓扑分类（纯函数，输入是构造的假节点）**
 *    - 直连 / 中转 / 未知 三态计数；
 *    - **同一对端多条连接，只要有一条直连就算直连**；
 *    - 非房间成员（relay / bootstrap）的连接**不计入**成员数。
 *
 * 3. **真实节点的拓扑**（真 libp2p 双节点）
 *    - A 直连 B → `collectTopology(A)` 得到 peers=1 / direct=1；
 *    - `provider.health().topology` 与之一致。
 *
 * 4. **DHT 引导拨号**（真 libp2p 三节点）
 *    - C 只被 A 认识；B 只 bootstrap 了 A；
 *    - B 通过 `peerRouting.findPeer` 能查出 C 的地址 → DHT 引导可用。
 *
 * 5. **人数配额上报**（真 libp2p 双节点）
 *    - Provider 开 `maxPeers=1`，房间里进了第 2 个成员 → 只**计数 + 上报**，
 *      **不踢人**（对方仍在房间里、仍能协同）。
 *
 * 运行：npm run smoke:m8
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import {
  createNode,
  Libp2pYjsProvider,
  ROOM_PEER_LIMIT,
  assessCapacity,
  collectTopology,
  dialViaDht,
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

const TOPIC = '/whiteboard/v1/m8-topology'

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
// 1. 规模判定（纯函数）
// =====================================================================
function capacityLayer() {
  console.log('\n[1/4] 规模判定（纯函数）')

  const under = assessCapacity(3, 50)
  check(
    'capacity-under-limit-ok',
    under.ok === true && under.exceeded === false && under.remaining === 47,
    JSON.stringify(under),
  )

  const at = assessCapacity(50, 50)
  check(
    'capacity-at-limit-exceeded',
    at.ok === false && at.exceeded === true && at.remaining === 0,
    JSON.stringify(at),
  )

  const over = assessCapacity(53, 50)
  check(
    'capacity-over-limit-remaining-zero',
    over.exceeded === true && over.remaining === 0,
    JSON.stringify(over),
  )

  const unlimited = assessCapacity(999, 0)
  check(
    'capacity-limit-zero-means-unlimited',
    unlimited.ok === true && unlimited.exceeded === false && unlimited.remaining === Infinity,
    JSON.stringify(unlimited),
  )

  const negative = assessCapacity(999, -5)
  check(
    'capacity-negative-limit-means-unlimited',
    negative.ok === true && negative.exceeded === false,
    JSON.stringify(negative),
  )

  check('capacity-default-limit-is-50', assessCapacity(1).limit === 50, `${assessCapacity(1).limit}`)
  check('room-peer-limit-constant', ROOM_PEER_LIMIT === 50, `${ROOM_PEER_LIMIT}`)
}

// =====================================================================
// 2. 拓扑分类（假节点，纯函数）
// =====================================================================
function topologyLayer() {
  console.log('\n[2/4] 拓扑分类（直连 / 中转 / 未知）')

  const self = 'self-peer'
  const pDirect = 'peer-direct'
  const pRelayed = 'peer-relayed'
  const pBoth = 'peer-both'
  const pUnknown = 'peer-unknown'
  const relayPeer = 'relay-not-member'

  const fakeNode = {
    peerId: self,
    services: {
      pubsub: {
        getSubscribers: () => [self, pDirect, pRelayed, pBoth, pUnknown],
      },
    },
    getConnections: () => [
      { remotePeer: pDirect, direct: true },
      { remotePeer: pRelayed, direct: false },
      // 同一对端两条连接：一条中转、一条直连 → **按直连算**
      { remotePeer: pBoth, direct: false },
      { remotePeer: pBoth, direct: true },
      // 非房间成员：连接数算进 connections，但成员数不算
      { remotePeer: relayPeer, direct: false },
    ],
  }

  const topo = collectTopology(fakeNode, TOPIC)
  check('topology-member-count', topo.peers === 4, `peers=${topo.peers}`)
  check('topology-direct-count', topo.direct === 2, `direct=${topo.direct}`)
  check('topology-relayed-count', topo.relayed === 1, `relayed=${topo.relayed}`)
  check('topology-unknown-count', topo.unknown === 1, `unknown=${topo.unknown}`)
  check(
    'topology-connections-include-non-members',
    topo.connections === 5,
    `connections=${topo.connections}`,
  )
  check(
    'topology-direct-wins-over-relayed',
    topo.links[pBoth] === 'direct',
    `${pBoth}=${topo.links[pBoth]}`,
  )
  check(
    'topology-relayed-marked',
    topo.links[pRelayed] === 'relayed',
    `${pRelayed}=${topo.links[pRelayed]}`,
  )
  check(
    'topology-no-connection-is-unknown',
    topo.links[pUnknown] === 'unknown',
    `${pUnknown}=${topo.links[pUnknown]}`,
  )
  check(
    'topology-self-excluded',
    !topo.peerIds.includes(self) && Object.keys(topo.links).length === 4,
    `ids=${topo.peerIds.length}`,
  )

  // 节点没有 pubsub / getConnections 时不能崩
  const empty = collectTopology({ peerId: 'x' }, TOPIC)
  check(
    'topology-tolerates-bare-node',
    empty.peers === 0 && empty.connections === 0,
    JSON.stringify(empty),
  )
}

// =====================================================================
// 3. 真实节点：直连拓扑 + 人数配额
// =====================================================================
async function realNodeLayer() {
  console.log('\n[3/4] 真实节点：直连拓扑与人数配额')

  let nodeA = null
  let nodeB = null
  let provA = null
  let provB = null
  const errors = []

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

    provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
      maxPeers: 1, // 只允许 1 个房间成员 → 第 2 个进来就该告警
      onError: (e) => errors.push(e),
    })
    provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
      topic: TOPIC,
      antiEntropyIntervalMs: 0,
      maxPeers: 1,
    })

    await provA.start()
    await provB.start()
    try {
      await nodeA.dial(nodeB.getMultiaddrs()[0])
    } catch {
      /* 忽略 */
    }
    await sleep(4000)

    // ---- 拓扑 ----
    const topo = collectTopology(nodeA, TOPIC)
    check(
      'real-topology-has-one-peer',
      topo.peers === 1,
      `peers=${topo.peers}`,
    )
    check(
      'real-topology-direct',
      topo.direct === 1 && topo.relayed === 0,
      `direct=${topo.direct} relayed=${topo.relayed} unknown=${topo.unknown}`,
    )

    const health = provA.health()
    check(
      'health-topology-matches',
      health.topology.peers === 1 && health.topology.direct === 1,
      JSON.stringify(health.topology),
    )
    check('health-max-peers-reflected', health.maxPeers === 1, `${health.maxPeers}`)

    // ---- 人数配额 ----
    const exceeded = provA.metricsSnapshot().peerLimitExceeded
    check(
      'peer-limit-exceeded-counted',
      exceeded > 0,
      `peerLimitExceeded=${exceeded}`,
    )
    check(
      'peer-limit-error-reported',
      errors.some((e) => e.category === 'limit' && e.code === 'peer-count-exceeded'),
      errors.map((e) => `${e.category}/${e.code}`).join(',').slice(0, 120),
    )

    // ⚠️ 只告警不踢人：被"超限"的那一方仍能协同
    writeElement(docA, makeElement('a'))
    writeElement(docB, makeElement('b'))
    await sleep(2500)
    check(
      'peer-limit-does-not-kick-peer',
      elementsMap(docA).size === 2 && elementsMap(docB).size === 2,
      `A=${elementsMap(docA).size} B=${elementsMap(docB).size}`,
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

// =====================================================================
// 4. DHT 引导拨号（三节点）
// =====================================================================
async function dhtLayer() {
  console.log('\n[4/4] DHT 引导拨号（原生节点）')

  let nodeA = null
  let nodeB = null
  let nodeC = null

  try {
    nodeA = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
    })

    const addrA = nodeA.getMultiaddrs()[0]
    // B 只认识 A；C 也只认识 A —— B 只能**通过 DHT** 找到 C
    nodeB = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
      bootstrapPeers: [String(addrA)],
    })
    await nodeB.dial(addrA)
    nodeC = await createNode({
      role: 'node',
      listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
      discovery: { mdns: false },
      bootstrapPeers: [String(addrA)],
    })
    await nodeC.dial(addrA)
    await sleep(1500)

    check(
      'dht-node-has-service',
      Boolean(nodeB.services?.dht),
      nodeB.services?.dht ? '已注册 dht' : '未注册 dht',
    )

    const addrs = await dialViaDht(nodeB, nodeC.peerId, 20_000)
    check(
      'dht-bootstrap-finds-peer',
      addrs.length > 0,
      addrs.join(',').slice(0, 120) || '未查到地址',
    )
    check(
      'dht-dial-established-connection',
      nodeB.getConnections().some((c) => String(c.remotePeer) === String(nodeC.peerId)),
      `connections=${nodeB.getConnections().length}`,
    )

    // 浏览器端（无 dht 服务）必须干净地返回空数组，不能抛错
    const browserish = { peerId: 'x', services: {} }
    const empty = await dialViaDht(browserish, nodeC.peerId, 1000)
    check('dht-browser-node-returns-empty', Array.isArray(empty) && empty.length === 0, JSON.stringify(empty))
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await stopNode(nodeA)
    await stopNode(nodeB)
    await stopNode(nodeC)
  }
}

let summary = ''
try {
  capacityLayer()
  topologyLayer()
  await realNodeLayer()
  await dhtLayer()
  summary = `M8：拓扑与规模 ${results.length} 条断言`
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
