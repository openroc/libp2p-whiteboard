import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

const payload = new Uint8Array(300).fill(7)
const enc = encoding.createEncoder()
encoding.writeVarUint(enc, payload.length)
encoding.writeVarUint8Array(enc, payload)
const frame = encoding.toUint8Array(enc)
console.log('frame length:', frame.length)

const dec = decoding.createDecoder(frame)
const length = decoding.readVarUint(dec)
console.log('decoded length:', length, 'dec.pos:', dec.pos)
console.log('expected payload len:', payload.length)

// 空 buffer 的行为
try {
  const d2 = decoding.createDecoder(new Uint8Array(0))
  console.log('empty varuint:', decoding.readVarUint(d2))
} catch (err) {
  console.log('empty varuint threw:', err.constructor.name, err.message)
}

// 只有半个长度前缀的 buffer
const partial = frame.slice(0, 1)
try {
  const d3 = decoding.createDecoder(partial)
  console.log('partial varuint:', decoding.readVarUint(d3))
} catch (err) {
  console.log('partial varuint threw:', err.constructor.name, err.message)
}
