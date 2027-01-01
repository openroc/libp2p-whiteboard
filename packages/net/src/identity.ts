/**
 * 浏览器端**固定身份**（持久化 peerId）。
 *
 * ## 为什么需要它
 *
 * libp2p 在浏览器里默认**每次会话随机生成一把 Ed25519 私钥**
 * （`createBrowserNode()` 不传 `privateKey` 时就是如此）。
 * 后果是：peerId 每次刷新/重启浏览器都会变，于是
 *   - 邀请链接里的 `p=`（<relay>/p2p-circuit/p2p/<自己>）立刻作废；
 *   - relay 上给这个 peerId 做的电路预留也没了；
 *   - 对方的「回拨地址」再也拨不通我们。
 *
 * 实测（2027-01-01）：winlap 关闭浏览器再打开，Edge 恢复出来的旧页
 * peerId 从 `12D3KooWHNouE6u…` 变成 `12D3KooWSqVLdUs…`，
 * 两个节点就此再也见不到面。
 *
 * 所以这里把私钥**持久化**（按房间隔离存进 localStorage），
 * 再显式交给 libp2p —— peerId 跨浏览器重启保持不变。
 *
 * ## 为什么存储是「注入式」的
 *
 * 本模块**不碰 `globalThis.localStorage`**：
 * - `packages/net` 也会被 Node 侧的烟测 import（那里没有 localStorage）；
 * - 页面层（app/index.html）决定用哪个存储、怎么隔离房间。
 * 调用方把一个 `{ getItem, setItem, removeItem }` 传进来即可。
 *
 * ## 多标签页守卫
 *
 * 同一浏览器开两个白板页，如果它们共用同一把私钥 → **两个节点同 peerId**，
 * libp2p 会把对方当成「自己」，同步与发现都会出岔子。
 * 因此这里带一个「占用声明」（claim）：
 *   - 每个标签页有自己的 `tabId`；
 *   - 声明带时间戳，超时（默认 20s）视为持有者已消失；
 *   - 别的标签页正在持有时，本页**退回临时身份**（本次会话有效、不落盘），
 *     并由调用方在界面上提示。
 */
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys'
import type { PrivateKey } from '@libp2p/interface'

/** 存储适配器（localStorage / sessionStorage 都满足这个形状） */
export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 存储键前缀（后面跟房间号 → 一个房间一把身份） */
export const IDENTITY_STORAGE_PREFIX = 'wb.identity.v1'

/**
 * 占用声明的存活时长（毫秒）。
 *
 * 取 5min（而不是十几秒）：浏览器的后台标签页会被**节流**（Chrome/Edge
 *  intensive throttling 下定时器最慢 1 次/分钟，冷启动后甚至直接冻结），
 * TTL 若只有 20s，心跳一被节流声明就过期 → 第二个标签页会把固定身份
 * 接管走，于是两个活着的节点共用同一个 peerId（同步与发现都会出岔子）。
 * 5min 远大于最坏的节流间隔，又不至于让「浏览器被强杀」的身份锁死太久
 * （正常关闭浏览器会走 pagehide 主动释放）。
 */
export const IDENTITY_CLAIM_TTL_MS = 300_000

/** 某个房间的固定身份存储键 */
export function identityStorageKey(roomId: string): string {
  return `${IDENTITY_STORAGE_PREFIX}.${roomId || 'default'}`
}

/** 占用声明的存储键 */
export function claimStorageKey(storageKey: string): string {
  return `${storageKey}.claim`
}

/** 私钥 → hex（protobuf 序列化，与 relay 的 `WB_RELAY_KEY_FILE` 同一种格式） */
export function encodePrivateKey(key: PrivateKey): string {
  const bytes = privateKeyToProtobuf(key)
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/** hex → 私钥（格式非法时抛错，由调用方决定是重建还是报错） */
export function decodePrivateKey(hex: string): PrivateKey {
  const clean = String(hex).trim().toLowerCase()
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error('私钥 hex 格式非法')
  }
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return privateKeyFromProtobuf(bytes)
}

/** 占用声明 */
export interface IdentityClaim {
  /** 持有者的标签页标识 */
  tabId: string
  /** 最后一次心跳时间（毫秒） */
  ts: number
}

export interface LoadIdentityOptions {
  /** 存储适配器（页面传 localStorage） */
  storage: KeyValueStorage
  /** 身份存储键（用 `identityStorageKey(roomId)` 生成） */
  storageKey: string
  /** 当前标签页标识（页面用 sessionStorage 存，重载不变、跨标签页不同） */
  tabId: string
  /** 当前时间（毫秒）；测试可注入 */
  now?: () => number
  /** 占用声明存活时长（毫秒） */
  claimTtlMs?: number
  /**
   * 「**别的标签页是否还活着**并持有这把身份」的探测（可选）。
   *
   * 占用声明只能说明「某个标签页在 TTL 内拿过这把私钥」，
   * 区分不出「它还在跑」和「它已经被强杀/崩溃了」。
   * 实测（2027-01-01）：浏览器被 `taskkill /F` 强杀时不会触发 pagehide，
   * 声明留在 localStorage 里 → 浏览器重开后新页面以为「别的标签页还占着」，
   * 退回临时身份 → **peerId 又变了**（这正是「关浏览器重开就断」的根因之一）。
   *
   * 调用方可以给一个实时探测（例如 BroadcastChannel 问一声），
   * 返回 true = 确实有活着的持有者 → 本页退回临时身份；
   * 返回 false = 持有者已经没了 → 本页接管这把固定身份。
   * 不提供这个回调时，退回纯 TTL 判定（保守：宁可临时身份也不撞 peerId）。
   */
  otherHolderAlive?: () => Promise<boolean>
}

export interface LoadedIdentity {
  /** 要交给 `createBrowserNode({ privateKey })` 的私钥 */
  privateKey: PrivateKey
  /** 本次是否**新建**了身份（false = 复用了已存的） */
  created: boolean
  /**
   * 是否为**临时身份**：
   * true = 同一浏览器已有别的标签页占用了固定身份，本页退回到一次性身份
   * （不落盘，重启后 peerId 仍会变）。
   */
  ephemeral: boolean
}

function readClaim(storage: KeyValueStorage, key: string): IdentityClaim | null {
  let raw: string | null = null
  try {
    raw = storage.getItem(key)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<IdentityClaim>
    if (typeof parsed?.tabId !== 'string' || typeof parsed?.ts !== 'number') return null
    return { tabId: parsed.tabId, ts: parsed.ts }
  } catch {
    return null
  }
}

function writeClaim(storage: KeyValueStorage, key: string, claim: IdentityClaim): void {
  try {
    storage.setItem(key, JSON.stringify(claim))
  } catch {
    // 存储不可用（隐私模式 / 配额满）→ 忽略：身份仍然可用，只是不防多标签页
  }
}

/**
 * 取固定身份：没有就生成并存下来。
 *
 * 其它标签页正持有同一把私钥时返回**临时身份**（`ephemeral: true`）。
 */
export async function loadOrCreateIdentity(options: LoadIdentityOptions): Promise<LoadedIdentity> {
  const now = options.now?.() ?? Date.now()
  const ttl = options.claimTtlMs ?? IDENTITY_CLAIM_TTL_MS
  const claimKey = claimStorageKey(options.storageKey)

  const claim = readClaim(options.storage, claimKey)
  const heldByOther = claim !== null && claim.tabId !== options.tabId && now - claim.ts < ttl
  if (heldByOther) {
    // 别的标签页拿过这把私钥 —— 但它**现在还活着吗**？
    // 活着 → 本页用一次性身份，避免同 peerId；
    // 已经没了（浏览器被强杀/崩溃）→ 本页接管，peerId 才稳得住。
    let alive = true
    if (options.otherHolderAlive) {
      try {
        alive = (await options.otherHolderAlive()) === true
      } catch {
        alive = true // 探测失败 → 保守起见当它还活着
      }
    }
    if (alive) {
      return { privateKey: await generateKeyPair('Ed25519'), created: true, ephemeral: true }
    }
  }

  let privateKey: PrivateKey | null = null
  let hex: string | null = null
  try {
    hex = options.storage.getItem(options.storageKey)
  } catch {
    hex = null
  }
  if (hex) {
    try {
      privateKey = decodePrivateKey(hex)
    } catch {
      privateKey = null // 存坏了 → 重建
    }
  }

  let created = false
  if (!privateKey) {
    privateKey = await generateKeyPair('Ed25519')
    created = true
    try {
      options.storage.setItem(options.storageKey, encodePrivateKey(privateKey))
    } catch {
      // 落盘失败 → 本次会话仍可用（只是下次又换身份）
    }
  }

  writeClaim(options.storage, claimKey, { tabId: options.tabId, ts: now })
  return { privateKey, created, ephemeral: false }
}

/**
 * 刷新占用声明（页面心跳调用）。
 *
 * **不会抢别人的声明**：如果声明当前由**另一个**标签页持有且还没过期，
 * 说明这个房间的固定身份已经被它接管了 —— 此时本页若再写回去，
 * 就会出现两个活着的节点共用同一把私钥（同 peerId）。
 * 返回 false 表示「固定身份已不属于本页」。
 */
export function refreshIdentityClaim(options: {
  storage: KeyValueStorage
  storageKey: string
  tabId: string
  now?: () => number
  claimTtlMs?: number
}): boolean {
  const now = options.now?.() ?? Date.now()
  const ttl = options.claimTtlMs ?? IDENTITY_CLAIM_TTL_MS
  const key = claimStorageKey(options.storageKey)
  const claim = readClaim(options.storage, key)
  if (claim && claim.tabId !== options.tabId && now - claim.ts < ttl) return false
  writeClaim(options.storage, key, { tabId: options.tabId, ts: now })
  return true
}

/** 释放占用声明（页面关闭时调用，好让别的标签页能接管固定身份） */
export function releaseIdentityClaim(options: {
  storage: KeyValueStorage
  storageKey: string
  tabId: string
}): void {
  const key = claimStorageKey(options.storageKey)
  const claim = readClaim(options.storage, key)
  if (claim && claim.tabId !== options.tabId) return
  try {
    options.storage.removeItem(key)
  } catch {
    // 忽略
  }
}
