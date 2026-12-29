/**
 * y-protocols sync 消息的编解码薄封装。
 *
 * y-protocols@1.0.7 只提供三个函数：writeSyncStep1 / writeSyncStep2 / readSyncMessage
 * （**没有** SyncEncoder / SyncDecoder 类，见 DESIGN.md §1 M4 与附录 A.4）。
 *
 * 关键细节：收到 step1 时 readSyncMessage 返回 0，但 encoder 里已经写入了 step2 响应，
 * 因此**必须用 encoding.length(enc) > 0 判定是否需要回复**，不能用返回类型判断。
 */
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as syncProtocol from 'y-protocols/sync.js'
import { ORIGIN } from './constants.js'

/** y-protocols 的消息类型 */
export const SYNC_MESSAGE = {
  STEP1: 0,
  STEP2: 1,
  UPDATE: 2,
} as const

export type SyncMessageType = (typeof SYNC_MESSAGE)[keyof typeof SYNC_MESSAGE]

export interface SyncFrame {
  /** 0 = 收到 step1，1 = 收到 step2，2 = 收到 update */
  type: SyncMessageType
  /** 需要回送给对端的字节（可能为空） */
  reply: Uint8Array | null
}

export function encodeStep1(doc: Y.Doc): Uint8Array {
  const enc = encoding.createEncoder()
  syncProtocol.writeSyncStep1(enc, doc)
  return encoding.toUint8Array(enc)
}

export function encodeStep2(doc: Y.Doc, stateVector?: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder()
  syncProtocol.writeSyncStep2(enc, doc, stateVector)
  return encoding.toUint8Array(enc)
}

/** 解析一条完整的 sync 消息（一帧的 payload） */
export function readSyncFrame(frame: Uint8Array, doc: Y.Doc): SyncFrame {
  const dec = decoding.createDecoder(frame)
  const enc = encoding.createEncoder()
  const type = syncProtocol.readSyncMessage(dec, enc, doc, ORIGIN.SYNC)
  const reply = encoding.length(enc) > 0 ? encoding.toUint8Array(enc) : null
  return { type: type as SyncMessageType, reply }
}

/**
 * 从一条 step1 帧里取出对端的 state vector。
 *
 * y-protocols 的 sync 消息格式：`varUint(messageType)` + 载荷。
 * step1 的载荷写法是 `writeVarUint8Array(sv)` —— **带 varUint 长度前缀**，
 * 所以不能直接把剩余字节当 state vector，必须用 readVarUint8Array 解。
 *
 * 用途：anti-entropy 需要知道「对端缺我哪些数据」，
 * 即 `Y.encodeStateAsUpdate(ourDoc, theirStateVector)` 的长度 ——
 * 这就是「我推给对端的差量字节数」，可作为「对端是否落后」的量化指标。
 *
 * @returns 对端的 state vector；不是 step1 或格式非法时返回 null
 */
export function readSyncStep1StateVector(frame: Uint8Array): Uint8Array | null {
  const dec = decoding.createDecoder(frame)
  let type: number
  try {
    type = decoding.readVarUint(dec)
    if (type !== SYNC_MESSAGE.STEP1) return null
    return decoding.readVarUint8Array(dec)
  } catch {
    return null
  }
}

/** 两个 state vector 是否逐字节一致（收敛判定的精确口径，比 isConverged 更轻量） */
export function stateVectorEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
