const mods = ['@libp2p/dcutr', '@libp2p/kad-dht', '@libp2p/mdns', '@libp2p/bootstrap', '@libp2p/pubsub-peer-discovery', '@libp2p/circuit-relay-v2', '@libp2p/websockets', '@libp2p/webrtc']
for (const name of mods) {
  try {
    const m = await import(name)
    console.log(name, '->', Object.keys(m).join(', '))
  } catch (err) {
    console.log(name, '-> IMPORT FAILED:', err.message)
  }
}
