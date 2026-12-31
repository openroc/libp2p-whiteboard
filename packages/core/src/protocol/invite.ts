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
// M12：base64url 下沉到独立模块（manifest 的签名信封也要用，避免循环依赖）
import { base64UrlDecode, base64UrlEncode } from './base64url.js'

// 公共 API 不变：从这里导入的调用方（app / net / 烟测）无需改动。
export { base64UrlEncode, base64UrlDecode }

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
