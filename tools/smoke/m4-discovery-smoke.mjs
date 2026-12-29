/**
 * M4：房间发现三策略（S1 邀请链接 / S2 mDNS / S4 pubsub-peer-discovery）。
 *
 * 本脚本跑**原生端**的两条策略（mDNS 与 pubsub-peer-discovery），
 * 外加邀请链接的编解码单元断言；S1 的**浏览器端**完整加入流程在
 * tools/browser/run-m4-invite-e2e.mjs（真 Chrome）里。
 *
 * 验收口径（docs/DESIGN.md §12）：
 *   「三策略各跑通一条完整加入流程」
 *   —— 完整加入流程 = 发现对端 → 拨号 → 进同一个房间 → 双向同步（拉 + 推）。
 *
 * 断言口径沿用 M3（见 packages/net/src/provider.ts 顶部注释）：
 *   - A 侧元素在**入房前**写入（不广播）→ B 只能靠**差量同步（拉）**拿到；
 *   - B 侧元素在**发现 peer 之后**写入 → A 靠 **GossipSub 增量（推）**收到。
 *   两条路径都覆盖才算「完整加入流程」跑通。
 *
 * 实测坑（已踩过，别再踩）：
 *   - libp2p 3.x `dial()`/`dialProtocol()` 要 **PeerId 对象**，传字符串会炸
 *     "multiaddrs[0].getComponents is not a function"。
 *   - **发现 ≠ 连接**：peer:discovery 只把地址 merge 进 peerStore，必须显式 dial。
 *   - `peer:discovery` 只在「peerStore 里原本没有这个 peer」时触发（previous == null）。
 *   - pubsub-peer-discovery 的广播在「topic 上没有已知订阅者」时会被跳过，
 *     所以要有一个中间节点（bootstrap 枢纽）把 topic 的 mesh 撑起来。
 *
 * 用法：node tools/smoke/m4-discovery-smoke.mjs
 * 退出码：全部断言 PASS → 0；有 FAIL → 1。
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const imp = (p) => import(pathToFileURL(path.join(repoRoot, p)).href)

const { createNode, Libp2pYjsProvider, startDiscovery } = await imp('packages/net/dist/index.js')
const core = await imp('packages/core/dist/index.js')
const awarenessProtocol = await import('y-protocols/awareness.js')

const DISCOVERY_TOPIC = '/wb/discovery/v1'

const results = []
function assert(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let v
    try {
      v = await fn()
    } catch {
      v = undefined
    }
    if (v) return v
    await sleep(intervalMs)
  }
  return undefined
}

const el = (id, x) => ({
  id,
  type: 'rect',
  x,
  y: 40,
  w: 120,
  h: 80,
  rotation: 0,
  z: 1,
  styleId: 's1',
  version: 1,
  createdAt: Date.now(),
  updatedAt: Date.now(),
})

/**
 * 房间同步断言：拉（差量同步）+ 推（GossipSub 增量）+ awareness。
 */
async function assertRoomFlow(A, B, topic, label) {
  const docA = core.createDoc()
  const docB = core.createDoc()
  const awA = new awarenessProtocol.Awareness(docA)
  const awB = new awarenessProtocol.Awareness(docB)
  awA.setLocalStateField('user', { name: 'a-side' })
  awB.setLocalStateField('user', { name: 'b-side' })

  // ⚠️ 必须在 provider.start() 之前写入：A 的这次 update 不会被广播，
  //    B 只能靠**差量同步（拉）**拿到它，「拉」这条路径才算被验证。
  core.writeElement(docA, el(`${label}-from-a`, 10))

  const pa = new Libp2pYjsProvider(A, docA, awA, { topic })
  const pb = new Libp2pYjsProvider(B, docB, awB, { topic })
  await pa.start()
  await pb.start()

  // 订阅关系要经 GossipSub 传播（getSubscribers 是同步的唯一依据）
  const subsAB = await waitFor(
    () => (A.services.pubsub.getSubscribers?.(topic) ?? []).some((p) => String(p) === String(B.peerId)),
    20000,
    200,
  )
  const subsBA = await waitFor(
    () => (B.services.pubsub.getSubscribers?.(topic) ?? []).some((p) => String(p) === String(A.peerId)),
    20000,
    200,
  )
  assert(`${label}-topic-subscriptions-propagated`, !!subsAB && !!subsBA,
    `A→B=${!!subsAB} B→A=${!!subsBA}`)

  // 拉：主动双向差量同步
  await pa.syncWithRoomPeers().catch(() => {})
  await pb.syncWithRoomPeers().catch(() => {})
  const pulled = await waitFor(() => core.elementsMap(docB).has(`${label}-from-a`), 20000, 300)
  assert(`${label}-pull-diff-sync`, !!pulled, `B 收到 A 的 ${label}-from-a`)

  // 推：B 写入 → A 靠 GossipSub 增量收到
  core.writeElement(docB, el(`${label}-from-b`, 200))
  const pushed = await waitFor(() => core.elementsMap(docA).has(`${label}-from-b`), 20000, 300)
  assert(`${label}-push-gossipsub`, !!pushed, `A 收到 B 的 ${label}-from-b`)

  // awareness：双方互相看见
  const sawB = await waitFor(
    () => [...awA.getStates().values()].some((s) => s?.user?.name === 'b-side'),
    20000,
    300,
  )
  const sawA = await waitFor(
    () => [...awB.getStates().values()].some((s) => s?.user?.name === 'a-side'),
    20000,
    300,
  )
  assert(`${label}-awareness-mutual`, !!sawB && !!sawA, `A看到B=${!!sawB} B看到A=${!!sawA}`)

  await pa.stop()
  await pb.stop()
  return { pulled, pushed, sawA, sawB }
}

// ---------------------------------------------------------------------------
// S2：mDNS（同局域网零配置）
// ---------------------------------------------------------------------------
async function flowMdns() {
  console.log('\n──── S2 mDNS ────')
  const material = core.deriveRoomMaterial(core.generateRoomKey())
  const A = await createNode({
    role: 'node',
    listen: ['/ip4/127.0.0.1/tcp/9201'],
    discovery: { mdns: true, pubsubPeerDiscovery: false },
  })
  const B = await createNode({
    role: 'node',
    listen: ['/ip4/127.0.0.1/tcp/9202'],
    discovery: { mdns: true, pubsubPeerDiscovery: false },
  })
  // ⚠️ 发现会话要在节点启动**之前**就挂上监听：
  //    `peer:discovery` 只在 peer 第一次进 peerStore 时触发一次，
  //    监听挂晚了就永久错过这个事件（实测会造成间歇性失败）。
  const sessA = startDiscovery(A, 'mdns')
  const sessB = startDiscovery(B, 'mdns')

  await A.start()
  await B.start()
  console.log('  [mdns] 两个节点已启动，等待互相发现…')

  // 双向等待**并行**发起：mDNS 的 query 默认每 10s 一次，
  // 串行等两次会让整体耗时翻倍（实测会把脚本拖到超时）。
  const [peerFromA, peerFromB] = await Promise.all([
    sessA.waitForPeerWhere((p) => String(p.id) === String(B.peerId), 40000),
    sessB.waitForPeerWhere((p) => String(p.id) === String(A.peerId), 40000),
  ])
  assert('mdns-discovered-both-ways', !!peerFromA && !!peerFromB,
    `A→B=${peerFromA?.multiaddrs?.join(',') ?? '(无)'} B→A=${peerFromB?.multiaddrs?.join(',') ?? '(无)'}`)

  // 发现 ≠ 连接：必须显式拨号（libp2p 的 #onDiscoveryPeer 只 merge 地址，不拨号）
  if (peerFromA) {
    try {
      await sessA.dial(peerFromA, 15000)
    } catch (err) {
      console.log('  dial 失败:', String(err?.message ?? err))
    }
  }
  const connected = await waitFor(
    () => A.getPeers().some((p) => String(p) === String(B.peerId)),
    25000,
    200,
  )
  assert('mdns-dial-connected', !!connected,
    `A peers=${A.getPeers().map(String).join(',')}`)

  await assertRoomFlow(A, B, material.topic, 'mdns')

  sessA.stop()
  sessB.stop()
  await A.stop()
  await B.stop()
}

// ---------------------------------------------------------------------------
// S4：pubsub-peer-discovery（在 discovery topic 上交换 multiaddr）
// ---------------------------------------------------------------------------
async function flowPubsub() {
  console.log('\n──── S4 pubsub-peer-discovery ────')
  const material = core.deriveRoomMaterial(core.generateRoomKey())

  // 枢纽：公网部署里的 bootstrap 节点。
  // 它订阅 discovery topic，让 GossipSub 的 mesh 能把 A / B 连起来——
  // 没有它，A 与 B 互相不认识，GossipSub 里没有共同 peer，
  // pubsub-peer-discovery 的广播会被直接跳过（getSubscribers 为空）。
  const hub = await createNode({
    role: 'node',
    listen: ['/ip4/127.0.0.1/tcp/9203'],
    discovery: { mdns: false, pubsubPeerDiscovery: true, topics: [DISCOVERY_TOPIC], listenOnly: true, intervalMs: 1000 },
  })
  await hub.start()
  const hubAddr = hub.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes('/tcp/9203'))
  assert('pubsub-hub-started', !!hubAddr, hubAddr ?? '(无地址)')

  const opts = (port) => ({
    role: 'node',
    listen: [`/ip4/127.0.0.1/tcp/${port}`],
    bootstrapPeers: [hubAddr],
    discovery: { mdns: false, pubsubPeerDiscovery: true, topics: [DISCOVERY_TOPIC], intervalMs: 1000 },
  })
  const A = await createNode(opts(9204))
  const B = await createNode(opts(9205))
  const sessA = startDiscovery(A, 'pubsub-peer-discovery')
  const sessB = startDiscovery(B, 'pubsub-peer-discovery')

  await A.start()
  await B.start()
  console.log('  [pubsub] hub/A/B 已启动，等待地址交换…')

  const [peerFromA, peerFromB] = await Promise.all([
    sessA.waitForPeerWhere((p) => String(p.id) === String(B.peerId), 60000),
    sessB.waitForPeerWhere((p) => String(p.id) === String(A.peerId), 60000),
  ])
  assert('pubsub-discovery-exchanged', !!peerFromA && !!peerFromB,
    `A 看到 B: ${peerFromA?.multiaddrs?.join(',') ?? '(无)'} / B 看到 A: ${peerFromB?.multiaddrs?.join(',') ?? '(无)'}`)

  // 关键：A 拿到的 B 的地址必须是 **B 自己的监听地址**，
  // 而不是 bootstrap 枢纽的地址——这才证明地址是从 discovery topic 的
  // pubsub 消息里换来的。
  //
  // ⚠️ 地址可能**迟到**：`peer:discovery` 只在 peer 第一次进 peerStore 时触发一次，
  //    如果那一次对端广播里还没带地址，后续广播补上地址时不会再有 peer:discovery。
  //    所以这里等地址补齐（发现层会从 `peer:update` 合并地址），而不是立刻断言。
  await waitFor(
    () => (peerFromA?.multiaddrs?.length ?? 0) > 0 && (peerFromB?.multiaddrs?.length ?? 0) > 0,
    20000,
    200,
  )
  assert('pubsub-address-is-peer-own',
    !!peerFromA?.multiaddrs?.some((a) => a.includes('/tcp/9205')),
    `A 看到的 B 地址: ${peerFromA?.multiaddrs?.join(',') ?? '(无)'}`)
  assert('pubsub-address-is-peer-own-reverse',
    !!peerFromB?.multiaddrs?.some((a) => a.includes('/tcp/9204')),
    `B 看到的 A 地址: ${peerFromB?.multiaddrs?.join(',') ?? '(无)'}`)

  if (peerFromA) {
    try {
      await sessA.dial(peerFromA, 20000)
    } catch (err) {
      console.log('  dial 失败:', String(err?.message ?? err))
    }
  }
  const connected = await waitFor(
    () => A.getPeers().some((p) => String(p) === String(B.peerId)),
    25000,
    200,
  )
  assert('pubsub-dial-connected', !!connected, `A peers=${A.getPeers().map(String).join(',')}`)

  await assertRoomFlow(A, B, material.topic, 'pubsub')

  sessA.stop()
  sessB.stop()
  await A.stop()
  await B.stop()
  await hub.stop()
}

// ---------------------------------------------------------------------------
// S1 邀请链接的编解码（完整加入流程在浏览器侧跑）
// ---------------------------------------------------------------------------
function assertInviteCodec() {
  console.log('\n──── S1 邀请链接编解码 ────')
  // base64url 官方向量（RFC 4648 §10，无 padding）
  assert('base64url-empty', core.base64UrlEncode(new Uint8Array(0)) === '')
  assert('base64url-f', core.base64UrlEncode(new TextEncoder().encode('f')) === 'Zg')
  assert('base64url-fo', core.base64UrlEncode(new TextEncoder().encode('fo')) === 'Zm8')
  assert('base64url-foo', core.base64UrlEncode(new TextEncoder().encode('foo')) === 'Zm9v')
  assert('base64url-foob', core.base64UrlEncode(new TextEncoder().encode('foob')) === 'Zm9vYg')
  assert('base64url-fooba', core.base64UrlEncode(new TextEncoder().encode('fooba')) === 'Zm9vYmE')
  assert('base64url-foobar', core.base64UrlEncode(new TextEncoder().encode('foobar')) === 'Zm9vYmFy')
  const roundtrip = core.base64UrlDecode(core.base64UrlEncode(new Uint8Array([0, 1, 250, 255, 128])))
  assert('base64url-roundtrip-binary',
    roundtrip.length === 5 && roundtrip[0] === 0 && roundtrip[1] === 1 &&
    roundtrip[2] === 250 && roundtrip[3] === 255 && roundtrip[4] === 128,
    [...roundtrip].join(','))

  const roomKey = core.generateRoomKey()
  const material = core.deriveRoomMaterial(roomKey)
  const href = core.buildInviteLink('https://app.example', {
    roomId: material.roomId,
    roomKey,
    peers: ['/ip4/1.2.3.4/tcp/4001/p2p/12D3KooWPeerOne'],
    relays: ['/ip4/5.6.7.8/tcp/9002/ws/p2p/12D3KooWRelay'],
  })
  const parsed = core.parseInviteLink(href)
  assert('invite-parsed', !!parsed, href)
  assert('invite-room-id-roundtrip', parsed?.roomId === material.roomId, parsed?.roomId)
  assert('invite-key-roundtrip',
    !!parsed && parsed.roomKey.length === roomKey.length &&
    parsed.roomKey.every((v, i) => v === roomKey[i]))
  assert('invite-peers-parsed', parsed?.peers.length === 1 && parsed.peers[0].includes('/tcp/4001'),
    parsed?.peers.join(','))
  assert('invite-relays-parsed', parsed?.relays.length === 1 && parsed.relays[0].includes('/ws'),
    parsed?.relays.join(','))
  assert('invite-key-in-fragment-only',
    href.includes('#') && !href.slice(0, href.indexOf('#')).includes('k='),
    '密钥只出现在 # 之后')
  assert('invite-rejects-bad-key', core.parseInviteLink('https://app.example/wb/x#k=Zm9v') === null,
    '长度不对的密钥必须被拒')
  assert('invite-rejects-garbage', core.parseInviteLink('not a url') === null)
}

await assertInviteCodec()

try {
  await flowMdns()
} catch (err) {
  console.error('S2 流程异常：', err?.stack ?? err)
  assert('mdns-flow-exception', false, String(err?.message ?? err))
}

try {
  await flowPubsub()
} catch (err) {
  console.error('S4 流程异常：', err?.stack ?? err)
  assert('pubsub-flow-exception', false, String(err?.message ?? err))
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
// ⚠️ 必须**硬退出**：libp2p 的 DHT / mDNS / peerDiscovery 会留下定时器句柄，
//    node.stop() 之后进程仍可能挂住不退出（实测会一直跑到被外部超时杀掉）。
process.exit(failed === 0 ? 0 : 1)
