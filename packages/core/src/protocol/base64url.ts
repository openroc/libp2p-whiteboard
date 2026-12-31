/**
 * base64url 编解码（RFC 4648 §5，**无 padding**）。
 *
 * ## 为什么单独抽一个文件
 *
 * `invite.ts` 与 `manifest.ts`（M12 的清单签名）**都要**用 base64url，
 * 而 `invite.ts` 本来就 `import ... from './manifest.js'`。
 * 如果 manifest 再从 invite 里 import，就形成了
 * `invite → manifest → invite` 的**循环依赖**：
 * ESM 虽然能跑，但初始化顺序一旦变化就会出现
 * 「A 还没定义就被 B 用」的 `undefined` 陷阱。
 *
 * 所以把这段 30 行的纯函数下沉到本文件，谁用都从这里 import。
 *
 * ## 为什么不用 `btoa`
 *
 * `btoa` 只接受 latin1 字符串，任意二进制需要先转换，反而更啰嗦；
 * 这里直接按位拼装，浏览器 / Node 双端行为一致。
 */

/** base64url 字母表（RFC 4648 §5，无 padding） */
const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * base64url 编码（无 padding）。
 *
 * @param bytes 待编码字节
 * @returns base64url 字符串（长度 = ceil(n * 4 / 3)，无 `=`）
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

/**
 * 恒定时间比较两个等长字符串。
 *
 * 用于签名比对：**不能**用 `===`，因为 `===` 会在第一个不同字节处
 * 提前返回，比较耗时会泄露「前缀匹配了多少」——对 HMAC 校验来说
 * 这是一个（虽然难利用的）侧信道。
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
