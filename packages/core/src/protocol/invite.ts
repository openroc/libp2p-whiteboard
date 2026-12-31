/**
 * 邀请链接（S1 发现策略）的构造与解析。
 *
 * 设计依据：docs/DESIGN.md §8（S1 邀请链接）与 §9.2（房间密钥派生）。
 *
 * 链接形态：
 *   https://app.example/wb/<roomId>#k=<base64url(roomKey)>&p=<peer 地址>&r=<relay 地址>
 *
 * 两条硬约束：
 * 1. **密钥只出现在 fragment（`#` 之后）**：浏览器不会把 fragment 发给服务器，
 *    也不会进服务端访问日志。这是「邀请链接即入场券」的安全基础。
 * 2. **浏览器与 Node 双端可用**：这里**不能**用 Node 的 `Buffer`——
 *    浏览器没有 Buffer。所以 base64url 编解码自己实现（30 行），
 *    地址列表用 `URLSearchParams` 做 percent-encoding（`encodeURIComponent`
 *    会把 `,` 转成 `%2C`，所以逗号可以安全地当分隔符）。
 *
 * 为什么放在 core 而不是 app：
 *   core 是「浏览器 / Node 双端共用」的纯逻辑层，链接的**生成**在 app 侧、
 *   **解析**在浏览器侧，两边都要用；放 core 才能被浏览器打包直接引用。
 */
import { ROOM_KEY_BYTES } from './auth.js'
import {
  parseRoomManifest,
  serializeRoomManifest,
  type RoomManifest,
} from './manifest.js'

/** base64url 字母表（RFC 4648 §5，无 padding） */
const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * base64url 编码（无 padding）。
 *
 * 不用 `btoa`：btoa 只接受 latin1 字符串，任意二进制需要先转换，
 * 反而更啰嗦；这里直接按位拼装。
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : undefined
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : undefined
    out += BASE64URL_ALPHABET[b0 >> 2]
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)]
    if (b1 === undefined) break
    out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)]
    if (b2 === undefined) break
    out += BASE64URL_ALPHABET[b2 & 0x3f]
  }
  return out
}

/**
 * base64url 解码（容忍缺失的 padding）。
 * @throws 输入含非法字符时抛错
 */
export function base64UrlDecode(text: string): Uint8Array {
  const s = text.replace(/=+$/, '')
  const out = new Uint8Array(Math.floor((s.length * 3) / 4))
  let o = 0
  for (let i = 0; i < s.length; i += 4) {
    const c0 = BASE64URL_ALPHABET.indexOf(s[i]!)
    const c1 = BASE64URL_ALPHABET.indexOf(s[i + 1] ?? '')
    if (c0 < 0 || c1 < 0) throw new Error('invalid base64url input')
    out[o++] = ((c0 << 2) | (c1 >> 4)) & 0xff
    if (i + 2 >= s.length) break
    const c2 = BASE64URL_ALPHABET.indexOf(s[i + 2]!)
    if (c2 < 0) throw new Error('invalid base64url input')
    out[o++] = (((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff
    if (i + 3 >= s.length) break
    const c3 = BASE64URL_ALPHABET.indexOf(s[i + 3]!)
    if (c3 < 0) throw new Error('invalid base64url input')
    out[o++] = (((c2 & 0x03) << 6) | c3) & 0xff
  }
  return out.subarray(0, o)
}

/** 构造邀请链接所需的材料 */
export interface InviteLinkInput {
  /** 房间 id（展示用） */
  roomId: string
  /** 房间密钥（32 字节） */
  roomKey: Uint8Array
  /** 可选：可直接拨号的 peer multiaddr 列表 */
  peers?: readonly string[]
  /** 可选：relay multiaddr 列表（浏览器经 relay 接入时必需） */
  relays?: readonly string[]
  /**
   * 可选：房间清单（M9 落地）。
   *
   * 清单**不含密钥**，与 `k` 参数互相独立：清单可以被转发、被缓存，
   * 里面绝不能出现房间密钥。
   */
  manifest?: RoomManifest
}

/** 解析邀请链接的结果 */
export interface ParsedInviteLink {
  /** 房间 id */
  roomId: string
  /** 房间密钥（32 字节） */
  roomKey: Uint8Array
  /** peer multiaddr 列表 */
  peers: string[]
  /** relay multiaddr 列表 */
  relays: string[]
  /**
   * 房间清单（M9 落地）。
   *
   * 老版本链接没有 `m` 参数 → 这里返回 `null`（表示「没有清单」，
   * 不是「解析失败」）。链接本身仍然有效。
   */
  manifest: RoomManifest | null
}

/**
 * 构造邀请链接。
 *
 * 密钥放在 fragment 的 `k` 参数里；`p` / `r` 是可选的接入地址
 * （peer 直连地址 / relay 地址），缺省时链接仍可解析——只是拿不到接入地址。
 *
 * @param baseUrl 站点根地址（如 https://app.example）
 */
export function buildInviteLink(baseUrl: string, input: InviteLinkInput): string {
  const params = new URLSearchParams()
  params.set('k', base64UrlEncode(input.roomKey))
  for (const p of input.peers ?? []) params.append('p', p)
  for (const r of input.relays ?? []) params.append('r', r)
  // M9：房间清单随链接分发（fragment 的 `m` 参数，同样不会进服务器日志）
  if (input.manifest) {
    const json = serializeRoomManifest(input.manifest)
    params.set('m', base64UrlEncode(new TextEncoder().encode(json)))
  }
  const fragment = params.toString()
  return `${baseUrl.replace(/\/$/, '')}/wb/${input.roomId}#${fragment}`
}

/**
 * 解析邀请链接。
 *
 * @param href 完整链接（含 fragment）
 * @returns 解析结果；链接不合法时返回 null
 */
export function parseInviteLink(href: string): ParsedInviteLink | null {
  try {
    const url = new URL(href)
    const roomId = url.pathname.split('/').filter(Boolean).pop() ?? ''
    const hash = url.hash.replace(/^#/, '')
    if (!roomId || !hash) return null
    const params = new URLSearchParams(hash)
    const key = params.get('k')
    if (!key) return null
    const roomKey = base64UrlDecode(key)
    if (roomKey.length !== ROOM_KEY_BYTES) return null
    // M9：解析房间清单（没有 `m` 参数 → null，属于合法情况）
    let manifest: RoomManifest | null = null
    const m = params.get('m')
    if (m) {
      try {
        manifest = parseRoomManifest(new TextDecoder().decode(base64UrlDecode(m)))
      } catch {
        manifest = null
      }
    }
    return {
      roomId,
      roomKey,
      peers: params.getAll('p').filter((s) => s.length > 0),
      relays: params.getAll('r').filter((s) => s.length > 0),
      manifest,
    }
  } catch {
    return null
  }
}
