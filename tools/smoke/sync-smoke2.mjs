import { createLibp2p } from 'libp2p'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync.js'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as uint8arrays from 'uint8arrays'

const toBytes = (data) => {
  if (data instanceof Uint8Array) return data
  if (data && typeof data.subarray === 'function') return data.subarray()
  return uint8arrays.toUint8Array(data)
}

const SYNC_PROTOCOL = '/whiteboard/sync/1.0.0'
const AWARE_PROTOCOL = '/whiteboard/awareness/1.0.0'
const TOPIC = 'wb-smoke-room'
const AWARE_TOPIC = 'wb-smoke-awareness'

const listen = async () => {
  const node = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), pubsub: gossipsub() }
  })
  await node.start()
  return node
}

const a = await listen()
const b = await listen()

const docA = new Y.Doc()
const docB = new Y.Doc()
const awA = new awarenessProtocol.Awareness(docA)
const awB = new awarenessProtocol.Awareness(docB)

docA.getMap('elements').set('e1', { x: 10, y: 20, kind: 'rect' })
docA.getMap('elements').set('e2', { x: 100, y: 200, kind: 'text' })
docA.getMap('meta').set('title', 'smoke board')
// B 在加入前已离线写入一个元素，用于验证反向同步（A 应拿到 e4）
docB.getMap('elements').set('e4', { x: 7, y: 8, kind: 'rect' })

const results = []

// ---- A: sync responder, reads with for await ----
await a.handle(SYNC_PROTOCOL, async (stream) => {
  for await (const chunk of stream) {
    const dec = decoding.createDecoder(toBytes(chunk))
    const enc = encoding.createEncoder()
    const messageType = syncProtocol.readSyncMessage(dec, enc, docA, 'sync')
    if (encoding.length(enc) > 0) {
      stream.send(encoding.toUint8Array(enc))
    }
    if (messageType === 0) {
      // A also asks B for what it is missing
      const encReq = encoding.createEncoder()
      syncProtocol.writeSyncStep1(encReq, docA)
      stream.send(encoding.toUint8Array(encReq))
    }
  }
})

// ---- B: sync initiator, reads with for await (libp2p 3.x MessageStream) ----
await b.dial(a.getMultiaddrs()[0])
await new Promise((r) => setTimeout(r, 300))

const stream = await b.dialProtocol(a.peerId, SYNC_PROTOCOL)
let replyCount = 0
const reader = (async () => {
  for await (const chunk of stream) {
    replyCount += 1
    const dec = decoding.createDecoder(toBytes(chunk))
    const enc = encoding.createEncoder()
    const messageType = syncProtocol.readSyncMessage(dec, enc, docB, 'sync')
    if (encoding.length(enc) > 0) {
      stream.send(encoding.toUint8Array(enc))
    }
    results.push({ side: 'B', messageType })
  }
})()

const enc1 = encoding.createEncoder()
syncProtocol.writeSyncStep1(enc1, docB)
stream.send(encoding.toUint8Array(enc1))

await new Promise((r) => setTimeout(r, 1200))
const elementsAfterSync = docB.getMap('elements').toJSON()
const metaAfterSync = docB.getMap('meta').toJSON()
const elementsAAfterSync = docA.getMap('elements').toJSON()
console.log('[B] replies received:', replyCount)
console.log('[B] elements after sync:', elementsAfterSync)
console.log('[B] meta after sync:', metaAfterSync)
console.log('[A] elements after sync (push direction):', elementsAAfterSync)
const syncOk =
  elementsAfterSync.e1 &&
  elementsAfterSync.e2 &&
  elementsAfterSync.e4 &&
  metaAfterSync.title === 'smoke board'
results.push({ side: 'B', check: 'sync-pull', ok: syncOk })
const syncPushOk = Boolean(elementsAAfterSync.e4) && Boolean(elementsAAfterSync.e1)
results.push({ side: 'A', check: 'sync-push', ok: syncPushOk })
reader.catch(() => {})

// ---- awareness over dedicated stream (point to point) ----
await a.handle(AWARE_PROTOCOL, async (stream) => {
  for await (const chunk of stream) {
    awarenessProtocol.applyAwarenessUpdate(awA, toBytes(chunk), 'stream')
  }
})
const awStream = await b.dialProtocol(a.peerId, AWARE_PROTOCOL)
awB.setLocalState({ user: { name: 'bob' }, cursor: { x: 1, y: 2 } })
awStream.send(awarenessProtocol.encodeAwarenessUpdate(awB, [awB.clientID]))
await new Promise((r) => setTimeout(r, 800))
const awStreamNames = [...awA.getStates().values()].map((s) => s.user && s.user.name)
const awStreamOk = awStreamNames.includes('bob')
console.log('[A] awareness via stream states:', [...awA.getStates().values()].length)
results.push({ side: 'A', check: 'awareness-stream', ok: awStreamOk })

// ---- awareness over dedicated gossipsub topic (best effort fanout) ----
const docB2 = new Y.Doc()
const awB2 = new awarenessProtocol.Awareness(docB2)
awB2.setLocalState({ user: { name: 'carol' } })
a.services.pubsub.subscribe(AWARE_TOPIC)
b.services.pubsub.subscribe(AWARE_TOPIC)
a.services.pubsub.addEventListener('message', (evt) => {
  if (evt.detail.topic !== AWARE_TOPIC) return
  awarenessProtocol.applyAwarenessUpdate(awA, toBytes(evt.detail.data), 'gossipsub-awareness')
})
await new Promise((r) => setTimeout(r, 2000))
await b.services.pubsub.publish(AWARE_TOPIC, awarenessProtocol.encodeAwarenessUpdate(awB2, [awB2.clientID]))
await new Promise((r) => setTimeout(r, 1500))
await b.services.pubsub.publish(AWARE_TOPIC, awarenessProtocol.encodeAwarenessUpdate(awB2, [awB2.clientID]))
await new Promise((r) => setTimeout(r, 1500))
const names = [...awA.getStates().values()].map((s) => s.user && s.user.name)
console.log('[A] awareness names via topic+stream:', names)
const awTopicOk = names.includes('carol')
results.push({ side: 'A', check: 'awareness-topic', ok: awTopicOk })

// ---- gossipsub incremental ----
b.services.pubsub.subscribe(TOPIC)
b.services.pubsub.addEventListener('message', (evt) => {
  if (evt.detail.topic !== TOPIC) return
  Y.applyUpdate(docB, evt.detail.data, 'gossipsub')
})
await new Promise((r) => setTimeout(r, 400))
a.services.pubsub.subscribe(TOPIC)
await new Promise((r) => setTimeout(r, 1000))

docA.getMap('elements').set('e3', { x: 5, y: 6, kind: 'circle' })
await a.services.pubsub.publish(TOPIC, Y.encodeStateAsUpdate(docA))
await new Promise((r) => setTimeout(r, 1500))

const elements = docB.getMap('elements').toJSON()
const meta = docB.getMap('meta').toJSON()
console.log('[B] elements:', elements)
console.log('[B] meta:', meta)
const gossipsubOk = elements.e3 && meta.title === 'smoke board'
results.push({ side: 'B', check: 'gossipsub-incremental', ok: gossipsubOk })

const allOk = results.every((r) => r.ok !== false)
console.log('RESULTS:', JSON.stringify(results))
console.log('RESULT:', allOk ? 'PASS' : 'FAIL')

await a.stop()
await b.stop()
process.exit(0)
