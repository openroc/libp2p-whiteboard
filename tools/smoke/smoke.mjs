import { createLibp2p } from 'libp2p'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'

const listen = async (port) => {
  const node = await createLibp2p({
    addresses: { listen: [`/ip4/127.0.0.1/tcp/${port}`] },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), pubsub: gossipsub() }
  })
  await node.start()
  return node
}

const a = await listen(0)
const b = await listen(0)
console.log('A peerId', a.peerId.toString())
console.log('B peerId', b.peerId.toString())

await b.dial(a.getMultiaddrs()[0])
console.log('dialed, connections:', a.getConnections().length, b.getConnections().length)

const topic = 'wb-smoke-test'
const received = []
b.services.pubsub.subscribe(topic)
b.services.pubsub.addEventListener('message', (evt) => {
  received.push(new TextDecoder().decode(evt.detail.data))
})

await new Promise((r) => setTimeout(r, 500))
a.services.pubsub.subscribe(topic)
await new Promise((r) => setTimeout(r, 1000))

await a.services.pubsub.publish(topic, new TextEncoder().encode('hello-from-a'))
await new Promise((r) => setTimeout(r, 1500))

console.log('received:', received)
console.log('RESULT:', received.length === 1 && received[0] === 'hello-from-a' ? 'PASS' : 'FAIL')

await a.stop()
await b.stop()
process.exit(0)
