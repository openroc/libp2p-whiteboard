// 镜像 DESIGN.md §7.2 的 Provider 实现（含长度前缀组帧与双向 syncWith），
// 额外加入 200KB 大载荷以验证跨 chunk 组帧。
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
  if (Array.isArray(data)) return uint8arrays.concat(data)
  return data.subarray()
}

function encodeFrame(payload) {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, payload.length)
  // lib0/encoding 没有 writeBytes；writeUint8Array 写裸字节，
  // 而 writeVarUint8Array 自带长度前缀，不能与手写的 writeVarUint(len) 叠加。
  encoding.writeUint8Array(enc, payload)
  return encoding.toUint8Array(enc)
}

class FrameReader {
  constructor() { this.buffer = new Uint8Array(0) }
  push(chunk) {
    const next = new Uint8Array(this.buffer.length + chunk.length)
    next.set(this.buffer)
    next.set(chunk, this.buffer.length)
    this.buffer = next
  }
  *frames() {
    for (;;) {
      if (this.buffer.length === 0) return
      const dec = decoding.createDecoder(this.buffer)
      let length
      try { length = decoding.readVarUint(dec) } catch { return }
      const headerLen = dec.pos
      if (this.buffer.length < headerLen + length) return
      const payload = this.buffer.slice(headerLen, headerLen + length)
      this.buffer = this.buffer.slice(headerLen + length)
      yield payload
    }
  }
}

const SYNC_PROTOCOL = '/whiteboard/sync/1.0.0'
const AWARE_PROTOCOL = '/whiteboard/awareness/1.0.0'
const TOPIC = 'wb-provider-room'
const AWARE_TOPIC = `${TOPIC}/aw`

// topic 上没有订阅者时，gossipsub.publish 会抛 NoPeersSubscribedToTopic，
// 因此发布必须兜底捕获，否则未处理的 rejection 会直接崩掉进程。
const safePublish = (pubsub, topic, data) => {
  pubsub.publish(topic, data).catch(() => {})
}

class Provider {
  constructor(node, doc, awareness, topic) {
    this.node = node
    this.doc = doc
    this.awareness = awareness
    this.topic = topic
    this.awareTopic = `${topic}/aw`
    this.allowlist = new Set()
  }

  async start() {
    this.node.services.pubsub.subscribe(this.topic)
    this.node.services.pubsub.subscribe(this.awareTopic)

    this.doc.on('update', (update, origin) => {
      if (origin === 'gossipsub' || origin === 'sync' || origin === 'snapshot') return
      safePublish(this.node.services.pubsub, this.topic, update)
    })

    this.node.services.pubsub.addEventListener('message', (evt) => {
      if (evt.detail.topic === this.topic) {
        if (!this.guardAccept(evt.detail.data)) return
        Y.applyUpdate(this.doc, toBytes(evt.detail.data), 'gossipsub')
      } else if (evt.detail.topic === this.awareTopic) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, toBytes(evt.detail.data), 'gossipsub-aw')
      }
    })

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      if (origin === 'stream' || origin === 'gossipsub-aw') return
      const changed = added.concat(updated).concat(removed)
      if (changed.length === 0) return
      const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      safePublish(this.node.services.pubsub, this.awareTopic, payload)
    })

    await this.node.handle(SYNC_PROTOCOL, async (stream) => {
      const reader = new FrameReader()
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            const dec = decoding.createDecoder(frame)
            const enc = encoding.createEncoder()
            const type = syncProtocol.readSyncMessage(dec, enc, this.doc, 'sync')
            if (encoding.length(enc) > 0) {
              stream.send(encodeFrame(encoding.toUint8Array(enc)))
            }
            if (type === 0) {
              const req = encoding.createEncoder()
              syncProtocol.writeSyncStep1(req, this.doc)
              stream.send(encodeFrame(encoding.toUint8Array(req)))
            }
          }
        }
      } catch (err) {
        console.log('[server] handler error:', err && err.message, err && err.stack && err.stack.split('\n')[1])
      }
    })

    await this.node.handle(AWARE_PROTOCOL, async (stream) => {
      const reader = new FrameReader()
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            awarenessProtocol.applyAwarenessUpdate(this.awareness, frame, 'stream')
          }
        }
      } catch (err) {
        // 同上
      }
    })
  }

  guardAccept(data) {
    return toBytes(data).length <= (1 << 20)
  }

  async syncWith(peerId, timeoutMs = 15000) {
    const stream = await this.node.dialProtocol(peerId, SYNC_PROTOCOL)
    const req = encoding.createEncoder()
    syncProtocol.writeSyncStep1(req, this.doc)
    const reqFrame = encodeFrame(encoding.toUint8Array(req))
    stream.send(reqFrame)

    const reader = new FrameReader()
    const iterator = stream[Symbol.asyncIterator]()
    let gotTheirStep2 = false
    let sentOurStep2 = false
    const deadline = Date.now() + timeoutMs

    while (!(gotTheirStep2 && sentOurStep2) && Date.now() < deadline) {
      let chunk
      try {
        // iterator.next() 在没有新数据时不会返回，必须用 Promise.race 做超时保护
        const timer = new Promise((resolve) => setTimeout(() => resolve(null), deadline - Date.now()))
        const result = await Promise.race([iterator.next(), timer])
        if (result === null) break
        if (result.done) break
        chunk = result.value
      } catch (err) {
        break            // 对端重置/关闭
      }
      reader.push(toBytes(chunk))
      for (const frame of reader.frames()) {
        const dec = decoding.createDecoder(frame)
        const enc = encoding.createEncoder()
        const type = syncProtocol.readSyncMessage(dec, enc, this.doc, 'sync')
        if (encoding.length(enc) > 0) {
          stream.send(encodeFrame(encoding.toUint8Array(enc)))
          if (type === 0) sentOurStep2 = true
        }
        if (type === 1) gotTheirStep2 = true
      }
    }
    return { gotTheirStep2, sentOurStep2 }
  }
}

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

const pa = new Provider(a, docA, awA, TOPIC)
const pb = new Provider(b, docB, awB, TOPIC)
await pa.start()
await pb.start()

docA.getMap('elements').set('e1', { x: 10, y: 20, kind: 'rect' })
docA.getMap('meta').set('title', 'provider board')
// 200KB 大载荷：验证跨 chunk 的长度前缀组帧
const bigText = 'x'.repeat(200000)
docA.getMap('elements').set('big', { text: bigText })
// B 在加入前离线写入
docB.getMap('elements').set('e4', { x: 7, y: 8, kind: 'rect' })

await b.dial(a.getMultiaddrs()[0])
await new Promise((r) => setTimeout(r, 400))

const syncState = await pb.syncWith(a.peerId)
await new Promise((r) => setTimeout(r, 500))

const bElements = docB.getMap('elements').toJSON()
const aElements = docA.getMap('elements').toJSON()
const bMeta = docB.getMap('meta').toJSON()
console.log('syncState:', JSON.stringify(syncState))
console.log('B elements keys:', Object.keys(bElements))
console.log('A elements keys:', Object.keys(aElements))
console.log('B meta:', JSON.stringify(bMeta))

const checks = []
checks.push({ name: 'sync-completed-both-ways', ok: syncState.gotTheirStep2 && syncState.sentOurStep2 })
checks.push({ name: 'sync-pull', ok: Boolean(bElements.e1) && bMeta.title === 'provider board' })
checks.push({ name: 'sync-push', ok: Boolean(aElements.e4) })
checks.push({ name: 'framed-large-payload', ok: bElements.big && bElements.big.text === bigText })

// 组帧单元断言：帧被强行切成任意分片后必须能还原；
// 一帧里塞两个 payload 也必须按序拆出两个帧。
{
  const payload = new Uint8Array(50000).fill(7)
  const frame = encodeFrame(payload)
  const half = Math.floor(frame.length / 2)
  const r1 = new FrameReader()
  r1.push(frame.slice(0, half))
  const partial = [...r1.frames()]
  r1.push(frame.slice(half))
  const rest = [...r1.frames()]
  const reassembled = partial.length === 0 && rest.length === 1 && rest[0].length === payload.length &&
    rest[0].every((v, i) => v === payload[i])
  checks.push({ name: 'frame-reassembly-across-chunks', ok: reassembled })

  const r2 = new FrameReader()
  const f1 = encodeFrame(new Uint8Array([1, 2, 3]))
  const f2 = encodeFrame(new Uint8Array([4, 5]))
  const joined = new Uint8Array(f1.length + f2.length)
  joined.set(f1, 0); joined.set(f2, f1.length)
  r2.push(joined)
  const out = [...r2.frames()]
  checks.push({
    name: 'frame-split-multiple-in-one-chunk',
    ok: out.length === 2 && out[0].length === 3 && out[1].length === 2 && r2.buffer.length === 0
  })
}

// 实时增量（gossipsub）
await new Promise((r) => setTimeout(r, 800))
docA.getMap('elements').set('e1', { x: 11, y: 20, kind: 'rect' })
await new Promise((r) => setTimeout(r, 1200))
checks.push({ name: 'gossipsub-incremental', ok: docB.getMap('elements').get('e1').x === 11 })

// awareness 走专用流（带帧）
const awStream = await b.dialProtocol(a.peerId, AWARE_PROTOCOL)
awB.setLocalState({ user: { name: 'dave' } })
const awPayload = awarenessProtocol.encodeAwarenessUpdate(awB, [awB.clientID])
awStream.send(encodeFrame(awPayload))
await new Promise((r) => setTimeout(r, 800))
const awNames = [...awA.getStates().values()].map((s) => s.user && s.user.name)
checks.push({ name: 'awareness-framed-stream', ok: awNames.includes('dave') })

// awareness 走 topic
await new Promise((r) => setTimeout(r, 800))
awB.setLocalState({ user: { name: 'erin' } })
await new Promise((r) => setTimeout(r, 1500))
const awNames2 = [...awA.getStates().values()].map((s) => s.user && s.user.name)
checks.push({ name: 'awareness-topic', ok: awNames2.includes('erin') })

console.log('RESULTS:', JSON.stringify(checks))
console.log('RESULT:', checks.every((c) => c.ok) ? 'PASS' : 'FAIL')

await a.stop()
await b.stop()
process.exit(0)
