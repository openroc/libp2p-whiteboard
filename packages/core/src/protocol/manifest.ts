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
 *
 * ## M12 的扩展：签名信封 + v1→v2 升级路径（§10.20）
 *
 * M9 的清单是**明文**的：谁都能改一份清单然后转发给别人。
 * 对「房间准入」这种安全决策来说，光有版本与配额校验不够 ——
 * 还需要能回答「这份清单**没被人改过**吗」。
 *
 * 但**不能**改 v1 载荷的形状（邀请链接的 `m` 参数里就是它，
 * 老客户端按 5 个键解析），所以本模块采用**信封**方式扩展：
 *
 * ```
 * v1 载荷（不变）: { version, roomId, maxPeers, maxElementCount, maxPathPoints }
 * v2 信封（新增）: { version: 2, manifest: <v1 载荷>, signature, issuedAt? }
 * ```
 *
 * 签名 = `HMAC-SHA256(key = roomKey, msg = canonicalJson(v1 载荷))`，
 * base64url 编码。roomKey 只在 fragment 里（邀请链接），**清单信封里没有密钥**。
 *
 * 兼容判定顺序（固定，先命中先返回）：
 *   `manifest-missing` → `version-mismatch` → `manifest-version-unsupported`
 *   → `signature-mismatch` → `signature-missing`
 *   → `room-id-mismatch` → `peer-quota-mismatch`
 *   → `element-quota-mismatch` → `path-quota-mismatch`
 *
 * ⚠️ **只有一方有信封时默认放行**（向后兼容：老节点没有签名能力，
 * 不能因为它不会签名就把它拒掉）。要强制要求签名就传
 * `requireSignature: true`。
 */
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { MAX_ELEMENT_COUNT, MAX_PATH_POINTS } from './constants.js'
import { base64UrlDecode, base64UrlEncode, timingSafeEqualString } from './base64url.js'
import { defaultTranslator, createTranslator, type Locale, type MessageParams } from '../i18n.js'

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
  // ---- M12 新增（签名信封）----
  /** 双方都签了名，但签名对不上 → 清单被篡改 */
  | 'signature-mismatch'
  /** 强制要求签名，但对端没提供签名信封 */
  | 'signature-missing'
  /** 对端的信封版本本节点不认识 */
  | 'manifest-version-unsupported'

/** 已知的清单**载荷**版本（信封版本另算） */
export const KNOWN_MANIFEST_PAYLOAD_VERSIONS: readonly number[] = [ROOM_MANIFEST_VERSION]

/** 签名信封的版本号（M12） */
export const SIGNED_MANIFEST_VERSION = 2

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

/** 不兼容原因码 → 文案（可直接展示；默认中文，M12 起支持多语言） */
export function describeManifestRejection(
  code: ManifestRejectionCode,
  locale: Locale = 'zh-CN',
  params?: MessageParams,
): string {
  const translator = createTranslator(locale)
  const key = `manifest.reject.${code}`
  return translator.raw(key, params)
}

// =====================================================================
// M12：签名信封（v2）
// =====================================================================

/** 带签名的房间清单信封 */
export interface SignedRoomManifest {
  /** 信封版本（当前固定为 2） */
  version: number
  /** 载荷（v1 形状的清单，**不含密钥**） */
  manifest: RoomManifest
  /** 签名（base64url 的 HMAC-SHA256） */
  signature: string
  /** 签发时刻（毫秒时间戳，可选） */
  issuedAt?: number
}

/** 清单的**规范化 JSON**（签名的被签文本；键序固定） */
export function canonicalManifestJson(manifest: RoomManifest): string {
  return serializeRoomManifest(manifest)
}

/**
 * 计算清单签名。
 *
 * `HMAC-SHA256(key = roomKey, msg = canonicalJson(manifest))`。
 *
 * ⚠️ 签名用的是**规范化后的载荷文本**，不是整个信封 ——
 * 否则 `issuedAt` 之类会跟着一起变，签名就没法跨实现比对了。
 */
export function manifestSignature(manifest: RoomManifest, roomKey: Uint8Array): string {
  const key = new Uint8Array(roomKey.byteLength)
  key.set(roomKey)
  const msg = new TextEncoder().encode(canonicalManifestJson(manifest))
  const mac = hmac(sha256, key, msg)
  return base64UrlEncode(mac)
}

/** 给清单签名，产出 v2 信封 */
export function signRoomManifest(
  manifest: RoomManifest,
  roomKey: Uint8Array,
  issuedAt?: number,
): SignedRoomManifest {
  return {
    version: SIGNED_MANIFEST_VERSION,
    manifest: { ...manifest },
    signature: manifestSignature(manifest, roomKey),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
  }
}

/**
 * 校验信封签名。
 *
 * 用 `timingSafeEqualString`（恒定时间）比较，避免「前缀匹配长度」侧信道。
 */
export function verifyRoomManifestSignature(
  envelope: SignedRoomManifest,
  roomKey: Uint8Array,
): boolean {
  if (!envelope || typeof envelope.signature !== 'string' || envelope.signature.length === 0) {
    return false
  }
  let expected: string
  try {
    expected = manifestSignature(envelope.manifest, roomKey)
  } catch {
    return false
  }
  return timingSafeEqualString(expected, envelope.signature)
}

/** 类型守卫：是不是一个签名信封 */
export function isSignedRoomManifest(value: unknown): value is SignedRoomManifest {
  if (!value || typeof value !== 'object') return false
  const v = value as any
  if (v.version !== SIGNED_MANIFEST_VERSION) return false
  if (typeof v.signature !== 'string' || v.signature.length === 0) return false
  if (!v.manifest || typeof v.manifest !== 'object') return false
  return parseRoomManifest(JSON.stringify(v.manifest)) !== null
}

/**
 * 从「信封」或「裸载荷」里取出清单载荷。
 *
 * @returns 清单；形状不合法时返回 null
 */
export function roomManifestPayload(value: unknown): RoomManifest | null {
  if (!value || typeof value !== 'object') return null
  const v = value as any
  if (isSignedRoomManifest(v)) return { ...v.manifest }
  return parseRoomManifest(JSON.stringify(v))
}

/** 序列化签名信封（JSON 文本） */
export function serializeSignedRoomManifest(envelope: SignedRoomManifest): string {
  return JSON.stringify({
    version: envelope.version,
    manifest: envelope.manifest,
    signature: envelope.signature,
    ...(envelope.issuedAt !== undefined ? { issuedAt: envelope.issuedAt } : {}),
  })
}

/**
 * 解析「清单信封」，**同时兼容**裸 v1 载荷。
 *
 * 线上传输的就是这个函数的结果：老节点只发 v1 载荷，
 * 新节点可能发 v2 信封，两边都要能读。
 *
 * @returns `{ manifest, signed }`；文本非法时返回 null
 */
export function parseRoomManifestEnvelope(
  text: string,
): { manifest: RoomManifest | null; signed: SignedRoomManifest | null } | null {
  if (typeof text !== 'string' || text.length === 0) return null
  if (text.length > MAX_MANIFEST_BYTES * 4) return null
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  if (isSignedRoomManifest(raw)) {
    return { manifest: { ...raw.manifest }, signed: raw }
  }
  const payload = parseRoomManifest(text)
  return { manifest: payload, signed: null }
}

/**
 * v1 → v2：给一份旧清单补上签名信封。
 *
 * 升级路径是**单向无损**的：载荷一个字节都没变，
 * 只是外面套了一层签名。
 */
export function upgradeRoomManifest(
  v1: RoomManifest,
  roomKey: Uint8Array,
  issuedAt?: number,
): SignedRoomManifest {
  return signRoomManifest(v1, roomKey, issuedAt)
}

/**
 * v2 → v1：从信封里取出裸载荷。
 *
 * 降级会**丢掉签名**（老节点看不懂信封），
 * 所以只在「对端只支持 v1」时用。
 */
export function downgradeRoomManifest(envelope: SignedRoomManifest): RoomManifest {
  return { ...envelope.manifest }
}

/** 兼容性判定的附加上下文（签名相关） */
export interface ManifestCompatOptions {
  /** 本端清单的签名信封（没有房间密钥时为 null） */
  localSignature?: SignedRoomManifest | null
  /** 对端清单的签名信封（对端没发签名时为 null） */
  remoteSignature?: SignedRoomManifest | null
  /** 是否**强制**要求对端提供签名（默认 false = 向后兼容放行） */
  requireSignature?: boolean
  /** 房间密钥：有的话可以校验对端签名本身的真实性 */
  roomKey?: Uint8Array
}


/**
 * 判定两份清单是否兼容。
 *
 * @param local 本节点的清单
 * @param remote 对端的清单（`null` = 对端没有清单）
 * @param options 签名相关的附加上下文（M12）
 */
export function checkManifestCompatibility(
  local: RoomManifest,
  remote: RoomManifest | null,
  options: ManifestCompatOptions = {},
): ManifestCompatibility {
  const reject = (code: ManifestRejectionCode): ManifestCompatibility => ({
    compatible: false,
    code,
    message: describeManifestRejection(code),
  })
  if (!remote) return reject('manifest-missing')
  if (local.version !== remote.version) return reject('version-mismatch')
  // 载荷版本必须是已知的（否则连这份清单说的是什么都看不懂）
  if (
    !KNOWN_MANIFEST_PAYLOAD_VERSIONS.includes(local.version) ||
    !KNOWN_MANIFEST_PAYLOAD_VERSIONS.includes(remote.version)
  ) {
    return reject('manifest-version-unsupported')
  }
  // ---- 签名档位（M12）----
  const localEnv = options.localSignature ?? null
  const remoteEnv = options.remoteSignature ?? null
  if (remoteEnv && remoteEnv.version !== SIGNED_MANIFEST_VERSION) {
    return reject('manifest-version-unsupported')
  }
  if (remoteEnv) {
    if (options.roomKey) {
      // 有房间密钥：直接验签。
      // ⚠️ 这一步同时覆盖了「载荷被改过」与「对端用了另一把密钥」两种情况
      // —— 两者都会导致验签失败，一律判为 signature-mismatch。
      if (!verifyRoomManifestSignature(remoteEnv, options.roomKey)) {
        return reject('signature-mismatch')
      }
    } else if (localEnv) {
      // 没有共享密钥可比对：只有当**载荷完全一致**时，签名不同才说明
      // 双方用了不同的密钥；载荷不同的情况留给下面的逐项核对，
      // 否则会把「房间 id 不同」误报成「签名不匹配」。
      const samePayload =
        canonicalManifestJson(localEnv.manifest) === canonicalManifestJson(remoteEnv.manifest)
      if (samePayload && !timingSafeEqualString(localEnv.signature, remoteEnv.signature)) {
        return reject('signature-mismatch')
      }
    }
  } else if (options.requireSignature) {
    // 强制要求签名，但对端没给（老节点不会签名）→ 拒绝
    return reject('signature-missing')
  }
  // ---- 载荷内容逐项核对 ----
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
