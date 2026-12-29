/**
 * 编译产物运行期验证（TS 源码 → tsc -b → dist → 直接 import 运行）。
 *
 * 与 tools/smoke/provider-smoke.mjs 的区别：那份是**手写 .mjs**，只验证协议形态；
 * 本脚本验证 packages/* 里**真实的 TypeScript 实现**在 Node 上能跑通，
 * 覆盖：
 *   1. packages/net 的 node 工厂（createNode）能以 ping/dht/dcutr 服务键真实实例化；
 *   2. packages/net 的 Provider（Libp2pYjsProvider）双向差量同步；
 *   3. packages/core 的 schema（createDoc / writeElement）在两个真实 Doc 间收敛；
 *   4. GossipSub 增量实时下发。
 *
 * 运行：npm run smoke:compiled
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import { createDoc, elementsMap, writeElement } from '@libp2p-whiteboard/core'

const TOPIC = '/whiteboard/v1/compiled-smoke'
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

const docA = createDoc()
const docB = createDoc()
const awareA = new awarenessProtocol.Awareness(docA)
const awareB = new awarenessProtocol.Awareness(docB)

let nodeA, nodeB, provA, provB

try {
  // ---- 1. node 工厂真实实例化（services: identify / ping / pubsub / dht / dcutr）----
  nodeA = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  nodeB = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  const addrsA = nodeA.getMultiaddrs().map((a) => a.toString())
  const addrsB = nodeB.getMultiaddrs().map((a) => a.toString())
  check('node-factory-instantiates', addrsA.length > 0 && addrsB.length > 0, `${addrsA[0]} / ${addrsB[0]}`)
  check('ping-service-registered', typeof nodeA.services.ping?.ping === 'function')
  check('dht-service-registered', nodeA.services.dht != null)

  // ---- 2. 建立连接 ----
  await nodeB.dial(nodeA.getMultiaddrs()[0])
  // 监听侧（nodeA）的连接注册比主动拨号侧晚一个事件循环，这里等一下再断言。
  const connected = await waitFor(
    () => nodeA.getConnections().length > 0 && nodeB.getConnections().length > 0,
    10_000,
  )
  check('peers-connected', connected,
    `A conns=${nodeA.getConnections().length} peers=${nodeA.getPeers().length} / B conns=${nodeB.getConnections().length} peers=${nodeB.getPeers().length}`)

  // ---- 3. Provider 启动（sync / awareness 协议处理器 + topic 订阅）----
  provA = new Libp2pYjsProvider(nodeA, docA, awareA, { topic: TOPIC })
  provB = new Libp2pYjsProvider(nodeB, docB, awareB, { topic: TOPIC })
  await provA.start()
  await provB.start()
  check('provider-start', true)

  // ---- 4. 双向差量同步：先各自写入，再互相 syncWith ----
  writeElement(docA, {
    id: 'from-a', type: 'rect', x: 10, y: 20, w: 30, h: 40,
    rotation: 0, z: 1, styleId: 's1', version: 1, createdAt: 1, updatedAt: 1,
  })
  writeElement(docB, {
    id: 'from-b', type: 'ellipse', x: 50, y: 60, w: 70, h: 80,
    rotation: 0, z: 2, styleId: 's2', version: 1, createdAt: 2, updatedAt: 2,
  })

  const syncA = await provA.syncWith(nodeB.peerId, 15_000)
  const syncB = await provB.syncWith(nodeA.peerId, 15_000)
  check('sync-both-directions', syncA.gotTheirStep2 && syncA.sentOurStep2 && syncB.gotTheirStep2 && syncB.sentOurStep2,
    JSON.stringify({ syncA, syncB }))

  check('pull-a-to-b', elementsMap(docB).has('from-a'), `B keys: ${[...elementsMap(docB).keys()].join(',')}`)
  check('push-b-to-a', elementsMap(docA).has('from-b'), `A keys: ${[...elementsMap(docA).keys()].join(',')}`)

  // ---- 5. GossipSub 增量实时下发 ----
  writeElement(docA, {
    id: 'live-1', type: 'rect', x: 1, y: 2, w: 3, h: 4,
    rotation: 0, z: 3, styleId: 's1', version: 1, createdAt: 3, updatedAt: 3,
  })
  const gotLive = await waitFor(() => elementsMap(docB).has('live-1'), 20_000)
  check('gossipsub-live-increment', gotLive, `B keys: ${[...elementsMap(docB).keys()].join(',')}`)

  // ---- 6. Awareness 经 topic 下发 ----
  awareA.setLocalStateField('user', { name: 'alice', color: '#f00' })
  check('awareness-topic', await waitFor(() => awareB.getStates().size > 0, 15_000),
    `B states: ${awareB.getStates().size}`)
} catch (err) {
  check('no-uncaught-error', false, String(err && err.stack ? err.stack : err))
} finally {
  await provA?.node?.stop?.().catch(() => {})
  await nodeA?.stop?.().catch(() => {})
  await nodeB?.stop?.().catch(() => {})
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failed})`)
process.exit(failed === 0 ? 0 : 1)
