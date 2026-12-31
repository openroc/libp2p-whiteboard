/**
 * 协议版本协商（M11 落地，DESIGN.md §10.18）。
 *
 * ## 定位
 *
 * M9 的**房间清单**是房间级的（配额 / 房间版本是否一致）；
 * 本模块是**节点级**的（我这个节点支持哪些协议版本，对端支持哪些，
 * 挑一个共同的出来）。
 *
 * ## 线格式
 *
 * 一次握手 = 一条流 + 两行 JSON（换行分隔）：
 *
 * ```text
 * 发起方 → 接收方： {"v":["1.0.0"]}\n
 * 接收方 → 发起方： {"v":["1.0.0"]}\n
 * ```
 *
 * 选 JSON 文本而不是二进制帧，是因为这个协议**只在连接建立时跑一次**、
 * 载荷小到几百字节，可读性优先于紧凑性（便于用 `nc`/日志直接看）。
 *
 * ## 口径
 *
 * - 协商结果**按 peerId 记账**：同一个节点连多个 peer 时，
 *   每个 peer 可能协商出不同的版本（老节点只支持 1.0.0）。
 * - 协商不出来（无共同版本）→ 调用方应当**拒绝数据交换**
 *   （与 M9 同一口径：一个字节都不进来）。
 * - 协商失败（超时 / 流错误）**不等于不兼容**：那只是「这次没谈成」，
 *   应当允许重试，不能据此拒绝对端。
 */

import {
  SUPPORTED_PROTOCOL_VERSIONS,
  VERSION_PROTOCOL,
  negotiateProtocolVersion,
  toBytes,
  type VersionNegotiation,
  type VersionRejectionCode,
} from '@libp2p-whiteboard/core'

export interface VersionNegotiatorOptions {
  /** 本端支持的版本（默认 `SUPPORTED_PROTOCOL_VERSIONS`） */
  supportedVersions?: readonly string[]
  /** 握手超时（毫秒；默认 3_000） */
  timeoutMs?: number
}

/** 协商结果快照 */
export interface VersionNegotiatorSnapshot {
  /** 已成功协商的 peer 数 */
  peers: number
  /** peerId → 协商出的版本 */
  versions: Record<string, string>
  /** 判定为不兼容的 peer 数 */
  incompatible: number
  /** 不兼容的 peerId 列表 */
  incompatiblePeers: string[]
}

/** 编码版本列表（线格式） */
export function encodeVersionLine(versions: readonly string[]): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify({ v: versions })}\n`)
}

/** 解析版本列表（线格式）；格式非法返回 null */
export function decodeVersionLine(line: string): string[] | null {
  try {
    const obj = JSON.parse(line)
    if (!obj || !Array.isArray(obj.v)) return null
    return obj.v.filter((x: unknown): x is string => typeof x === 'string')
  } catch {
    return null
  }
}

/**
 * 协议版本协商器。
 *
 * 既能**主动发起**协商（`negotiate()`），也能**被动应答**（`handleStream()`）。
 */
export class VersionNegotiator {
  private readonly node: any
  private readonly supportedVersions: readonly string[]
  private readonly timeoutMs: number
  /** peerId → 协商出的版本 */
  private readonly negotiated = new Map<string, string>()
  /** peerId → 不兼容原因码 */
  private readonly incompatible = new Map<string, VersionRejectionCode>()
  /** 正在进行的协商（避免同一 peer 并发握手） */
  private readonly inFlight = new Map<string, Promise<VersionNegotiation>>()

  constructor(node: any, options: VersionNegotiatorOptions = {}) {
    this.node = node
    this.supportedVersions = options.supportedVersions ?? SUPPORTED_PROTOCOL_VERSIONS
    this.timeoutMs = options.timeoutMs ?? 3_000
  }

  /** 本端支持的版本 */
  get localVersions(): readonly string[] {
    return this.supportedVersions
  }

  /**
   * 主动与对端协商。
   *
   * @param peer 目标 PeerId **对象**（`dialProtocol` 只认对象，传字符串必炸）
   */
  async negotiate(peer: any): Promise<VersionNegotiation> {
    const id = String(peer)
    const running = this.inFlight.get(id)
    if (running) return running
    const task = this.doNegotiate(peer, id).finally(() => {
      this.inFlight.delete(id)
    })
    this.inFlight.set(id, task)
    return task
  }

  private async doNegotiate(peer: any, id: string): Promise<VersionNegotiation> {
    let remote: string[] | null = null
    try {
      const stream = await this.node.dialProtocol(peer, VERSION_PROTOCOL, {
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      stream.send(encodeVersionLine(this.supportedVersions))
      const line = await this.readLine(stream)
      remote = line === null ? null : decodeVersionLine(line)
      try {
        await stream.close?.()
      } catch {
        /* 忽略 */
      }
    } catch {
      // 握手没成 ≠ 不兼容：老节点不认识 `/whiteboard/version/1.0.0`，
      // 或者流在中途断了。这两种都属于「本次没谈成」，
      // 按 `handshake-failed` 记，**不拒绝对端**。
      //
      // ⚠️ 这里**不能**清掉已有的不兼容判定：
      // 被判不兼容的对端会被断连，libp2p 的自动重拨又会把它连回来，
      // 于是「握手失败」反复发生。若每次握手失败都清判定，
      // 不兼容 peer 的记账就会被冲掉（面板上看着像没判过不兼容）。
      // 只有**一次成功的协商**才能解除不兼容判定。
      const result: VersionNegotiation = {
        version: null,
        reason: 'handshake-failed',
        local: this.supportedVersions,
        remote: [],
      }
      return result
    }
    if (remote === null) {
      // 对端回了，但内容不是合法的版本列表 —— 记录下来，仍不拒绝对端
      const result: VersionNegotiation = {
        version: null,
        reason: 'malformed-versions',
        local: this.supportedVersions,
        remote: [],
      }
      return result
    }
    const result = negotiateProtocolVersion(this.supportedVersions, remote)
    if (result.version !== null) {
      this.negotiated.set(id, result.version)
      this.incompatible.delete(id)
    } else {
      this.negotiated.delete(id)
      this.incompatible.set(id, result.reason ?? 'no-common-version')
    }
    return result
  }

  /**
   * 被动应答：读对方报来的版本，回自己的版本。
   *
   * @returns 是否应答成功（失败时对端会看到空响应）
   */
  async handleStream(stream: any): Promise<void> {
    try {
      const line = await this.readLine(stream)
      const remote = line === null ? null : decodeVersionLine(line)
      // 即使对端给的是非法列表，也要回自己的版本 —— 让对端知道自己不兼容
      void remote
      stream.send(encodeVersionLine(this.supportedVersions))
      await stream.close?.()
    } catch {
      /* 忽略 */
    }
  }

  /** 从流里读一行（以 \n 结尾）；超时或出错返回 null */
  private async readLine(stream: any): Promise<string | null> {
    const iterator = stream[Symbol.asyncIterator]()
    const decoder = new TextDecoder()
    let buffer = ''
    const deadline = Date.now() + this.timeoutMs
    try {
      while (Date.now() < deadline) {
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        )
        const result: any = await Promise.race([iterator.next(), timer])
        if (result === null) break
        if (result.done) break
        // ⚠️ libp2p 的流迭代出来的是 **Uint8ArrayList**（不是 Uint8Array），
        // 直接喂给 TextDecoder.decode 会抛
        // `The "list" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView`。
        // 必须先用 uint8arrays 的 toBytes 转成普通字节数组。
        buffer += decoder.decode(toBytes(result.value), { stream: true })
        const idx = buffer.indexOf('\n')
        if (idx >= 0) return buffer.slice(0, idx).trim()
      }
    } catch {
      return null
    }
    return null
  }

  /** 取某个 peer 协商出的版本（没有记录返回 null） */
  versionFor(peer: string): string | null {
    return this.negotiated.get(peer.trim()) ?? null
  }

  /** 某个 peer 是否被判为不兼容（返回原因码，否则 null） */
  incompatibleReason(peer: string): VersionRejectionCode | null {
    return this.incompatible.get(peer.trim()) ?? null
  }

  /**
   * 忘掉一个 peer 的**协商成功记录**（连接断开 / 被清理）。
   *
   * ⚠️ **不兼容的判定要保留**：版本不兼容是「事实」，
   * 断一次线不等于对方突然支持了新版本 —— 抹掉的话，
   * 运维面板上会看到「不兼容 peer 数」掉到 0，掩盖真实问题。
   * 真要解除，得靠一次成功的重新协商（`negotiate()` 会覆盖）。
   */
  forget(peer: string): void {
    const id = peer.trim()
    this.negotiated.delete(id)
  }

  /** 显式清掉某个 peer 的不兼容判定（仅供人工介入 / 测试使用） */
  clearIncompatible(peer: string): void {
    this.incompatible.delete(peer.trim())
  }

  /** 快照（深拷贝） */
  snapshot(): VersionNegotiatorSnapshot {
    const versions: Record<string, string> = {}
    for (const [k, v] of this.negotiated) versions[k] = v
    return {
      peers: this.negotiated.size,
      versions,
      incompatible: this.incompatible.size,
      incompatiblePeers: Array.from(this.incompatible.keys()),
    }
  }
}
