/**
 * 房间密钥派生与载荷校验（纯逻辑，无网络依赖）。
 *
 * 口径对应 DESIGN.md §9.2：
 *   roomKeyRaw = 32 字节随机数（房间创建时生成）
 *   roomId     = base32(sha256(roomKeyRaw))[0..16]
 *   topic      = "/whiteboard/v1/" + base32(sha256(roomKeyRaw || "topic"))[0..32]
 *
 * 为什么自己实现 base32：
 *   npm 上的 `@multiformats/base32` **并不存在**（实查 npm registry 无此包），
 *   而 multiformats 只导出 cid / multihash / multibase 等，base32 编解码没有现成实现。
 *   base32 只是 topic 名的展示形式（不参与鉴权），RFC4648 足够用，自己实现 30 行更可控。
 *
 * 为什么用 @noble/hashes 而不是 node:crypto：
 *   core 是浏览器 / Node 双端共用层，node:crypto 在浏览器不可用；
 *   @noble/hashes 是纯 JS、零依赖、审计过的实现，同一份代码两端行为一致。
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { deriveRoomId, deriveTopic, MAX_UPDATE_BYTES } from './constants.js'

/** RFC4648 base32 字母表（小写、无填充，与 multiformats 的 base32 风格一致） */
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** 房间密钥长度（字节） */
export const ROOM_KEY_BYTES = 32

/**
 * RFC4648 base32 编码（小写、无填充）。
 * @param bytes 待编码字节
 * @returns base32 字符串，长度 = ceil(bytes.length * 8 / 5)
 */
export function base32Encode(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (let i = 0; i < bytes.length; i++) {
    buffer = (buffer << 8) | bytes[i]!
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(buffer >>> bits) & 31]
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31]
  }
  return out
}

/** sha256 摘要（32 字节） */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  // 复制一份：@noble/hashes 的 CHash 要求 buffer 类型为 ArrayBuffer，
  // 而 Uint8Array 的默认类型参数是 ArrayBufferLike（可能是 SharedArrayBuffer），
  // 直接传会触发 TS2345。
  const copy: Uint8Array<ArrayBuffer> = new Uint8Array(data.byteLength)
  copy.set(data)
  return sha256(copy)
}

/**
 * 把任意字节映射成稳定字符串：base32(sha256(bytes))。
 * 这是 DESIGN.md §9.2 传给 `deriveTopic` / `deriveRoomId` 的 `hashToString` 实现。
 */
export function hashToString(bytes: Uint8Array): string {
  return base32Encode(sha256Bytes(bytes))
}

/** 由房间密钥派生的房间标识材料 */
export interface RoomMaterial {
  /** 原始 32 字节房间密钥 */
  roomKey: Uint8Array
  /** 展示用房间 id（16 字符） */
  roomId: string
  /** GossipSub topic */
  topic: string
}

/**
 * 由房间密钥派生 roomId 与 topic。
 * 同一把密钥在任何节点上都必须派生出完全相同的 topic —— 这是「持钥者才能入房」的基础。
 */
export function deriveRoomMaterial(roomKey: Uint8Array): RoomMaterial {
  if (roomKey.length !== ROOM_KEY_BYTES) {
    throw new Error(`room key must be ${ROOM_KEY_BYTES} bytes, got ${roomKey.length}`)
  }
  return {
    roomKey: new Uint8Array(roomKey),
    roomId: deriveRoomId(roomKey, hashToString),
    topic: deriveTopic(roomKey, hashToString),
  }
}

/**
 * 生成一把新的房间密钥（32 字节 CSPRNG）。
 * @param random 随机源，缺省用 WebCrypto（Node 24 与浏览器都有 globalThis.crypto）
 */
export function generateRoomKey(
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => {
    const c = globalThis.crypto
    if (!c || typeof c.getRandomValues !== 'function') {
      throw new Error('no CSPRNG available: globalThis.crypto.getRandomValues is missing')
    }
    // getRandomValues 的签名要求 ArrayBufferView<ArrayBuffer>，
    // 而 Uint8Array 的默认类型参数是 ArrayBufferLike，直接传会触发 TS2345。
    const target: Uint8Array<ArrayBuffer> = new Uint8Array(ROOM_KEY_BYTES)
    c.getRandomValues(target)
    return target
  },
): Uint8Array {
  return random(new Uint8Array(ROOM_KEY_BYTES))
}

/** 载荷校验结果 */
export type PayloadVerdict =
  | { ok: true }
  | { ok: false; reason: 'empty' | 'too-large'; size: number }

/**
 * 校验一条 GossipSub 载荷（CRDT update）的大小。
 *
 * 只做体积与空包检查，**不做内容解码**：Yjs update 的完整解析成本与载荷体积成正比，
 * 而攻击者可以用大量「体积合法但结构非法」的包消耗 CPU。真正的结构合法性由
 * Y.applyUpdate 在应用阶段保证（非法 update 会抛错，由调用方兜底），体积上限先行拦截
 * 掉最粗糙的攻击（超大包）已经能挡掉主要带宽与解析成本。
 */
export function validatePayload(
  payload: Uint8Array,
  maxBytes: number = MAX_UPDATE_BYTES,
): PayloadVerdict {
  const size = payload.length
  if (size === 0) return { ok: false, reason: 'empty', size }
  if (size > maxBytes) return { ok: false, reason: 'too-large', size }
  return { ok: true }
}
