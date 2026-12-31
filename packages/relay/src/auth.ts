/**
 * Hub / relay 节点的**接入鉴权**（DESIGN §12 M4「枢纽节点的生产化部署与鉴权」）。
 *
 * 两道闸，可叠加使用：
 *
 * 1. **共享密钥（pnet / PSK）** —— 对称，浏览器与原生节点都能用。
 *    - 实现：libp2p 的 `connectionProtector`（`@libp2p/pnet` 的 `preSharedKey({psk})`）。
 *    - 效果：**密钥不匹配的节点连不上**（噪声握手之后的连接保护阶段直接失败），
 *      未授权节点连 relay 都做不到，更谈不上占用预留名额。
 *    - 密钥文件格式（libp2p pnet v1 标准，实查 `@libp2p/pnet` 的 `decodeV1PSK`）：
 *      ```
 *      /key/swarm/psk/1.0.0/
 *      /base16/
 *      dffb7e3135399a8b1612b2aaca1c36a3a8ac2cd0cca51ceeb2ced87d308cac6d
 *      ```
 *      生成：`node tools/deploy/hub.mjs keygen --out swarm.key`
 *
 * 2. **peerId 白名单** —— 非对称，只放行已登记的对端。
 *    - 实现：libp2p 的 `ConnectionGater.denyInboundEncryptedConnection(peerId, maConn)`。
 *      选这个回调点是因为它**在安全握手之后**才被调用（实查
 *      `node_modules/@libp2p/interface/dist/src/connection-gater.d.ts:50-56`：
 *      「This is called by the upgrader, after it has performed the security handshake」），
 *      此时 peerId 已经确定，可以按身份拒绝。
 *    - 限制：peerId 白名单要求**对端 peerId 固定**。浏览器节点若每次会话都新生成密钥，
 *      白名单对它无效（此时应改用 pnet 共享密钥）。
 */
import fs from 'node:fs'
import type { ConnectionGater, PeerId } from '@libp2p/interface'

/** 解析白名单配置（逗号 / 空白分隔） */
export function parseAllowedPeers(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? '').split(/[\s,;]+/)) {
    const trimmed = part.trim()
    if (trimmed.length > 0) out.add(trimmed)
  }
  return out
}

/**
 * 生成 peerId 白名单 gater。
 *
 * 白名单为空时返回 null（不启用该闸，保持默认行为）。
 */
export function createPeerAllowlistGater(allowed: Set<string>): ConnectionGater | null {
  if (allowed.size === 0) return null
  return {
    /** 安全握手完成后按 peerId 拒绝未登记对端 */
    async denyInboundEncryptedConnection(peerId: PeerId): Promise<boolean> {
      return !allowed.has(String(peerId.toString()))
    },
  }
}

/**
 * 读取 pnet 共享密钥文件。
 *
 * 返回的是**原始文件字节**（libp2p 的 `decodeV1PSK` 直接吃这个字节串，
 * 实查 `@libp2p/pnet/dist/src/crypto.js:195-206`），不做任何再编码。
 */
export function readSwarmKeyFile(path: string): Uint8Array {
  const bytes = new Uint8Array(fs.readFileSync(path))
  if (bytes.byteLength === 0) {
    throw new Error(`共享密钥文件为空：${path}`)
  }
  return bytes
}
