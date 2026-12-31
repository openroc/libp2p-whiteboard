/**
 * 协议版本协商（M11 落地，DESIGN.md §10.18）。
 *
 * ## 为什么需要这一层
 *
 * M9 的**房间清单**解决的是「同一个房间里的配额/版本是否一致」，
 * 它是**房间级**的；而本模块解决的是**节点级**的：
 * 「我这个节点支持哪些协议版本，对端支持哪些，能不能挑一个共同的」。
 *
 * 举个真实的演进场景：
 *
 * - v1 节点只会 `/whiteboard/sync/1.0.0`；
 * - v2 节点引入了 `/whiteboard/sync/2.0.0`（比如把 bulk 分片改成
 *   自定义头，或者加了压缩）；
 * - 两个节点连到同一个房间时，**必须先协商出共同的最高版本**，
 *   否则就会出现「A 以为自己在用 2.0.0，B 用 1.0.0 回话」的错位。
 *
 * ## 口径（必须写清楚）
 *
 * - **协商是纯函数式可测的**：`negotiateProtocolVersion(local, remote)`
 *   不碰网络、不读时钟，烟测可逐值断言。
 * - **取最高共同版本**：双方都支持的版本里选语义化版本号最大的那个。
 * - **没有共同版本 = 不兼容**：返回 `null` + 原因码，
 *   调用方据此**拒绝数据交换**（与 M9 同一口径：一个字节都不进来）。
 * - **协商结果按 peerId 记账**：一个节点连多个 peer 时，
 *   每个 peer 可能协商出不同的版本（老节点只能 1.0.0）。
 */

import { SYNC_PROTOCOL, AWARE_PROTOCOL, MANIFEST_PROTOCOL } from './constants.js'
import { createTranslator, type Locale, type MessageParams } from '../i18n.js'

/** 版本协商协议（M11）：独立协议，握手快、失败要尽早暴露 */
export const VERSION_PROTOCOL = '/whiteboard/version/1.0.0'

/** 本实现当前支持的协议版本集合（按语义化版本从新到旧排列） */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['1.0.0']

/** 本实现当前实际使用的协议名 */
export const CURRENT_PROTOCOLS: readonly string[] = [SYNC_PROTOCOL, AWARE_PROTOCOL, MANIFEST_PROTOCOL]

/** 协商不兼容的原因码 */
export type VersionRejectionCode =
  /** 双方没有共同支持的协议版本 */
  | 'no-common-version'
  /** 对端给了一个看不懂的版本列表（格式非法） */
  | 'malformed-versions'
  /**
   * 握手本身没成（超时 / 流错误 / 对端根本不认这个协议）。
   *
   * ⚠️ 这一档**不是不兼容**：老节点不认识 `/whiteboard/version/1.0.0`，
   * 属于「本次没谈成」，必须放行数据交换（否则新版本节点一上线
   * 就把全场老节点拒掉，等于自断手脚）。
   */
  | 'handshake-failed'

/** 协商结果 */
export interface VersionNegotiation {
  /** 协商出来的版本；null = 不兼容 */
  version: string | null
  /** 不兼容时的原因码 */
  reason: VersionRejectionCode | null
  /** 本端支持的版本 */
  local: readonly string[]
  /** 对端支持的版本 */
  remote: readonly string[]
}

/** 解析 `major.minor.patch`；解析不出来返回 null */
export function parseVersion(version: string): { major: number; minor: number; patch: number } | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

/**
 * 比较两个语义化版本号。
 *
 * @returns a > b → 1；a < b → -1；相等 → 0；任一无法解析 → null
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  return 0
}

/**
 * 选出双方共同支持的**最高**版本。
 *
 * @param local 本端支持的版本列表
 * @param remote 对端支持的版本列表
 * @returns 协商结果；不兼容时 `version === null`
 */
export function negotiateProtocolVersion(
  local: readonly string[],
  remote: readonly string[],
): VersionNegotiation {
  const remoteClean = remote.map((v) => v.trim()).filter((v) => v.length > 0)
  if (remoteClean.length === 0) {
    return { version: null, reason: 'malformed-versions', local, remote: remoteClean }
  }
  // ⚠️ 口径（**M11 既有口径，M12 不改**）：
  // 「远端给了非空但一个都解析不出来的版本列表」判 `no-common-version`（= 拒绝对端数据），
  // 「远端版本列表为空」判 `malformed-versions`（= 谈崩了，放行）。
  //
  // 这条分界是 M11 烟测 `negotiate-unparsable-remote` 断言锁定的既有行为，
  // 本轮（M12）曾尝试改成「全不可解析 → malformed-versions 放行」，
  // 但那会**推翻 M11 的 71 条既有断言**，已回退。
  // 语义上也可以解释通：对端报了版本却全都不是本实现认得的版本格式
  //（例如 '2.0'、'v1'）→ 说明双方用的根本不是同一套版本方案 → 真不兼容；
  // 而「列表为空」是对端**什么都没报**（协议没谈成）→ 按兼容处理。
  let best: string | null = null
  for (const lv of local) {
    if (!parseVersion(lv)) continue
    for (const rv of remoteClean) {
      if (!parseVersion(rv)) continue
      if (compareVersions(lv, rv) !== 0) continue
      if (best === null || (compareVersions(lv, best) ?? -1) > 0) best = lv
    }
  }
  if (best === null) {
    return { version: null, reason: 'no-common-version', local, remote: remoteClean }
  }
  return { version: best, reason: null, local, remote: remoteClean }
}

/** 不兼容原因码的说明（M12 起支持多语言；默认中文） */
export function describeVersionRejection(
  code: VersionRejectionCode,
  locale: Locale = 'zh-CN',
  params?: MessageParams,
): string {
  const translator = createTranslator(locale)
  return translator.raw(`version.reject.${code}`, params)
}
