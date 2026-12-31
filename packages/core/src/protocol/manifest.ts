/**
 * 房间清单（Room Manifest）——M9 落地，DESIGN.md §10.16。
 *
 * ## 为什么需要这一层
 *
 * M8 只做了「**本节点视角**」的规模判定：房间里现在有几个人、谁是直连。
 * 但协作白板是**多人共享状态**的，缺三样东西就没法真正落地：
 *
 * 1. **房间的口径必须一致**：房间人数上限、元素数上限、路径点数上限，
 *    如果 A 认为是 50 人、B 认为是 500 人，那么「谁说了算」就说不清 ——
 *    超限时有的节点保留数据、有的节点丢弃，**CRDT 直接分歧**。
 * 2. **不兼容要明确拒绝**：版本不同（比如 v1 与 v2 的元素 schema 不同）
 *    必须**当场拒绝并给出理由**，不能连上了再在数据层面互相污染。
 * 3. **配额要能随链接分发**：光有「本地配额」不够，房间的配额必须
 *    跟着邀请链接一起走，新成员拿到的链接里就带着房间的清单。
 *
 * ## 清单长什么样
 *
 * ```
 * { version, roomId, maxPeers, maxElementCount, maxPathPoints }
 * ```
 *
 * 刻意**不放** roomKey：清单会跟着邀请链接走，链接是可以被转发、
 * 被存在聊天记录里的，清单里绝不能出现密钥（密钥只在 fragment 的 `k` 参数里，
 * 两者互相独立）。
 *
 * ## 兼容性判定口径（固定顺序，先命中先返回）
 *
 * 1. `manifest-missing`：一边有清单、一边没有 → 不兼容
 * 2. `version-mismatch`：版本号不同
 * 3. `room-id-mismatch`：房间 id 不同（串房间了）
 * 4. `peer-quota-mismatch` / `element-quota-mismatch` / `path-quota-mismatch`：配额不同
 *
 * 配额必须**逐项相等**，不是「取小的」。取小的意味着两个人对同一条数据的
 * 处理方式不同 → 分歧。逐项相等才是「同一份契约」。
 */
import { MAX_ELEMENT_COUNT, MAX_PATH_POINTS } from './constants.js'

/** 房间清单版本号（当前为 1） */
export const ROOM_MANIFEST_VERSION = 1

/** 房间人数默认上限（50 人同房，DESIGN.md §11.3） */
export const DEFAULT_MAX_PEERS = 50

/** 房间清单的体积上限（字节）：清单会进邀请链接的 fragment，不能无限长 */
export const MAX_MANIFEST_BYTES = 1024

/** 房间清单 */
export interface RoomManifest {
  /** 清单格式版本 */
  version: number
  /** 房间 id（与 deriveRoomId 产出一致） */
  roomId: string
  /** 房间人数上限（不含自己）；<= 0 表示不限 */
  maxPeers: number
  /** 元素数上限；<= 0 表示不限 */
  maxElementCount: number
  /** 单条路径点数上限；<= 0 表示不限 */
  maxPathPoints: number
}

/** 不兼容的原因码 */
export type ManifestRejectionCode =
  | 'manifest-missing'
  | 'version-mismatch'
  | 'room-id-mismatch'
  | 'peer-quota-mismatch'
  | 'element-quota-mismatch'
  | 'path-quota-mismatch'

/** 兼容性判定结果 */
export interface ManifestCompatibility {
  /** 是否兼容 */
  compatible: boolean
  /** 不兼容原因码；兼容时为 null */
  code: ManifestRejectionCode | null
  /** 可直接展示给用户的中文说明 */
  message: string
}

/** 构造房间清单 */
export function createRoomManifest(input: {
  roomId: string
  maxPeers?: number
  maxElementCount?: number
  maxPathPoints?: number
  version?: number
}): RoomManifest {
  return {
    version: input.version ?? ROOM_MANIFEST_VERSION,
    roomId: input.roomId,
    maxPeers: input.maxPeers ?? DEFAULT_MAX_PEERS,
    maxElementCount: input.maxElementCount ?? MAX_ELEMENT_COUNT,
    maxPathPoints: input.maxPathPoints ?? MAX_PATH_POINTS,
  }
}

/** 序列化（JSON 文本） */
export function serializeRoomManifest(manifest: RoomManifest): string {
  return JSON.stringify({
    version: manifest.version,
    roomId: manifest.roomId,
    maxPeers: manifest.maxPeers,
    maxElementCount: manifest.maxElementCount,
    maxPathPoints: manifest.maxPathPoints,
  })
}

/**
 * 解析清单文本。
 *
 * 严格校验：缺字段、类型不对、版本不认识、体积超限 → 一律返回 null。
 * 宁可「没有清单」也不要「半份清单」——半份清单会让兼容性判定得出错误结论。
 */
export function parseRoomManifest(text: string): RoomManifest | null {
  if (typeof text !== 'string' || text.length === 0) return null
  if (text.length > MAX_MANIFEST_BYTES * 4) return null
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  if (!Number.isInteger(raw.version)) return null
  if (raw.version > ROOM_MANIFEST_VERSION) return null // 未来版本：不认识就不认
  if (typeof raw.roomId !== 'string' || raw.roomId.length === 0) return null
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null
  const maxPeers = num(raw.maxPeers)
  const maxElementCount = num(raw.maxElementCount)
  const maxPathPoints = num(raw.maxPathPoints)
  if (maxPeers === null || maxElementCount === null || maxPathPoints === null) return null
  return {
    version: raw.version,
    roomId: raw.roomId,
    maxPeers,
    maxElementCount,
    maxPathPoints,
  }
}

/** 不兼容原因码 → 中文文案（可直接展示） */
export function describeManifestRejection(code: ManifestRejectionCode): string {
  switch (code) {
    case 'manifest-missing':
      return '对方没有房间清单，版本与配额无法核对，已拒绝接入'
    case 'version-mismatch':
      return '双方房间清单版本不一致，已拒绝接入'
    case 'room-id-mismatch':
      return '双方属于不同的房间，已拒绝接入'
    case 'peer-quota-mismatch':
      return '双方房间人数上限不一致，已拒绝接入'
    case 'element-quota-mismatch':
      return '双方元素数上限不一致，已拒绝接入'
    case 'path-quota-mismatch':
      return '双方路径点数上限不一致，已拒绝接入'
    default:
      return '房间清单不兼容，已拒绝接入'
  }
}

/**
 * 判定两份清单是否兼容。
 *
 * @param local 本节点的清单
 * @param remote 对端的清单（`null` = 对端没有清单）
 */
export function checkManifestCompatibility(
  local: RoomManifest,
  remote: RoomManifest | null,
): ManifestCompatibility {
  const reject = (code: ManifestRejectionCode): ManifestCompatibility => ({
    compatible: false,
    code,
    message: describeManifestRejection(code),
  })
  if (!remote) return reject('manifest-missing')
  if (local.version !== remote.version) return reject('version-mismatch')
  if (local.roomId !== remote.roomId) return reject('room-id-mismatch')
  if (local.maxPeers !== remote.maxPeers) return reject('peer-quota-mismatch')
  if (local.maxElementCount !== remote.maxElementCount) {
    return reject('element-quota-mismatch')
  }
  if (local.maxPathPoints !== remote.maxPathPoints) return reject('path-quota-mismatch')
  return { compatible: true, code: null, message: '房间清单一致' }
}

/**
 * 清单是否越过了房间人数上限（用于准入判定）。
 *
 * @param peers 当前房间成员数（不含自己）
 * @param manifest 房间清单
 */
export function manifestAdmits(peers: number, manifest: RoomManifest): boolean {
  if (manifest.maxPeers <= 0) return true
  return peers < manifest.maxPeers
}
