/**
 * 鉴权探针：确认 GossipSub 'message' 事件 detail 的真实结构。
 *
 * 要回答的问题（DESIGN.md §9.3 的实现前提，全部必须实测，不许臆造）：
 *   1. detail.from 是字符串还是 PeerId 对象？toString() 后是否等于 peerId.toString()？
 *   2. detail.key 是 Uint8Array（protobuf 序列化的公钥）还是 PublicKey 对象？
 *   3. peerIdFromPublicKey / publicKeyFromProtobuf 能否把它还原成同一个 PeerId？
 *   4. 白名单字符串比较到底要不要用 String(from)？
 *
 * 运行：node tools/smoke/probe-auth.mjs
 */
import { createNode } from '@libp2p-whiteboard/net'
import { peerIdFromPublicKey } from '@libp2p/peer-id'
import { publicKeyFromProtobuf } from '@libp2p/crypto/keys'

const TOPIC = '/whiteboard/v1/probe-auth'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let nodeA, nodeB
const out = []

try {
  nodeA = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  nodeB = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
  await nodeB.dial(nodeA.getMultiaddrs()[0])
  await sleep(1000)

  const pubsubA = nodeA.services.pubsub
  const pubsubB = nodeB.services.pubsub
  pubsubA.subscribe(TOPIC)
  pubsubB.subscribe(TOPIC)
  await sleep(500)

  let detail = null
  pubsubB.addEventListener('message', (evt) => {
    if (evt.detail.topic === TOPIC) detail = evt.detail
  })

  await pubsubA.publish(TOPIC, new TextEncoder().encode('hello-auth'))
  const deadline = Date.now() + 8000
  while (!detail && Date.now() < deadline) await sleep(100)

  if (!detail) {
    out.push({ step: 'publish', ok: false, note: '未收到 message 事件' })
  } else {
    out.push({
      step: 'detail-shape',
      ok: true,
      fromType: typeof detail.from,
      fromIsString: typeof detail.from === 'string',
      fromCtor: detail.from?.constructor?.name,
      fromToString: String(detail.from),
      peerBId: nodeB.peerId.toString(),
      fromEqualsPeerIdStr: String(detail.from) === nodeA.peerId.toString(),
      keyType: typeof detail.key,
      keyCtor: detail.key?.constructor?.name,
      keyIsBytes: detail.key instanceof Uint8Array,
      hasSignature: Boolean(detail.signature),
      signatureIsBytes: detail.signature instanceof Uint8Array,
      messageType: detail.type,
      seqnoType: typeof detail.sequenceNumber,
    })

    // 关键：由 detail.key 还原 PeerId，必须等于 from
    let derived = null
    let derivedErr = null
    try {
      const pk = detail.key instanceof Uint8Array ? publicKeyFromProtobuf(detail.key) : detail.key
      derived = peerIdFromPublicKey(pk).toString()
    } catch (e) {
      derivedErr = String(e && e.message ? e.message : e)
    }
    out.push({
      step: 'peer-id-derivation',
      ok: derived !== null && derived === String(detail.from),
      derived,
      derivedErr,
      from: String(detail.from),
    })
  }
} catch (err) {
  out.push({ step: 'fatal', ok: false, note: String(err && err.stack ? err.stack : err) })
} finally {
  await nodeA?.stop?.().catch(() => {})
  await nodeB?.stop?.().catch(() => {})
}

console.log(JSON.stringify(out, null, 2))
console.log(out.every((r) => r.ok) ? 'PROBE: PASS' : 'PROBE: FAIL')
process.exit(out.every((r) => r.ok) ? 0 : 1)
