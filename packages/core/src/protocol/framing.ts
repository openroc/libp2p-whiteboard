/**
 * 长度前缀组帧。
 *
 * 为什么必须做：libp2p 的 chunk 边界由传输层决定，可能把一个逻辑消息切成多段，
 * 也可能把多个消息并成一段。lib0/decoding 需要**连续**的 Uint8Array，
 * 直接拿 chunk 解码会在半包时抛错；若把半包喂给 Y.applyUpdate，
 * 还有写入半截更新的风险。
 *
 * 帧格式：varUint(payloadLength) + payload
 *
 * 本文件是 tools/smoke/provider-smoke.mjs 中已跑通实现的 TypeScript 版，
 * 该实现的实测输出见 docs/DESIGN.md 附录 A.2。
 */
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as uint8arrays from 'uint8arrays'

/** libp2p 3.x 的消息可能是 Uint8Array / Uint8Array[] / Uint8ArrayList */
export type ByteSource = Uint8Array | Uint8Array[] | { subarray(): Uint8Array }

export function toBytes(data: ByteSource): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (Array.isArray(data)) return uint8arrays.concat(data)
  return data.subarray()
}

export function encodeFrame(payload: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, payload.length)
  // lib0/encoding 没有 writeBytes。写裸字节用 writeUint8Array；
  // 而 writeVarUint8Array 自带长度前缀，与上面的 writeVarUint(len) 叠加
  // 会让帧头错位一字节，表现为 y-protocols 侧 "Unknown message type"。
  encoding.writeUint8Array(enc, payload)
  return encoding.toUint8Array(enc)
}

export class FrameReader {
  private buffer = new Uint8Array(0)

  push(chunk: Uint8Array): void {
    const next = new Uint8Array(this.buffer.length + chunk.length)
    next.set(this.buffer)
    next.set(chunk, this.buffer.length)
    this.buffer = next
  }

  /** 逐帧吐出；不足一帧时保留在缓冲区等待下一次 push */
  *frames(): Generator<Uint8Array> {
    for (;;) {
      if (this.buffer.length === 0) return
      const dec = decoding.createDecoder(this.buffer)
      let length: number
      try {
        length = decoding.readVarUint(dec)
      } catch {
        return // 长度前缀还没收全
      }
      const headerLen = dec.pos
      if (this.buffer.length < headerLen + length) return
      const payload = this.buffer.slice(headerLen, headerLen + length)
      this.buffer = this.buffer.slice(headerLen + length)
      yield payload
    }
  }

  /** 缓冲区中尚未取出的字节数 */
  get pending(): number {
    return this.buffer.length
  }
}
