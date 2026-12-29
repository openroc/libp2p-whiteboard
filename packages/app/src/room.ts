/**
 * 房间生命周期编排（DESIGN.md §5 packages/app/room.ts）。
 *
 * 骨架：
 *   1. 生成或解析邀请链接 → 得到 roomKey 与 topic
 *   2. 建立 libp2p 节点 → 启动 Provider
 *   3. 订阅 topic → 与已在线 peer 交换差量（syncWith）
 *   4. awareness 入房 → 全量广播本地状态
 *   5. 断线重连 → 重新 syncWith + 全量补发 awareness
 *
 * M1 落地：持久化接入（浏览器 IndexedDB / Node SQLite）、anti-entropy 由 Provider 承担。
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider, type WhiteboardNode } from '@libp2p-whiteboard/net'
import {
  deriveRoomMaterial,
  generateRoomKey,
  type RoomMaterial,
} from '@libp2p-whiteboard/core'
import {
  MemoryPersistence,
  openIndexedDbPersistence,
  openSqlitePersistence,
  type RoomPersistence,
} from './persistence.js'

export interface RoomCredentials {
  /** 32 字节房间密钥 */
  roomKey: Uint8Array
  /** 展示用房间 id */
  roomId: string
  /** GossipSub topic */
  topic: string
}

export interface InviteLink {
  /** 形如 https://app.example/wb/<roomId>#k=<base64(roomKey)> */
  href: string
}

export function buildInviteLink(baseUrl: string, credentials: RoomCredentials): InviteLink {
  const key = Buffer.from(credentials.roomKey).toString('base64url')
  // 密钥放在 fragment 里：不会随 HTTP 请求发送，也不会进服务器日志
  return { href: `${baseUrl.replace(/\/$/, '')}/wb/${credentials.roomId}#k=${key}` }
}

export function parseInviteLink(href: string): { roomId: string; roomKey: Uint8Array } | null {
  try {
    const url = new URL(href)
    const roomId = url.pathname.split('/').filter(Boolean).pop() ?? ''
    const key = url.hash.replace(/^#/, '').replace(/^k=/, '')
    if (!roomId || !key) return null
    return { roomId, roomKey: new Uint8Array(Buffer.from(key, 'base64url')) }
  } catch {
    return null
  }
}

/** 持久化配置 */
export type PersistenceConfig =
  | { kind: 'none' }
  | { kind: 'memory' }
  | { kind: 'indexeddb'; name: string }
  | { kind: 'sqlite'; file: string }

export interface RoomOptions {
  /** 房间密钥；不传则新建一把 */
  roomKey?: Uint8Array
  /** 节点角色 */
  role?: 'browser' | 'node'
  /** 可达 relay 的 multiaddr 列表 */
  relays?: string[]
  /** bootstrap 节点的 multiaddr 列表 */
  bootstrapPeers?: string[]
  /** 监听地址（node 端） */
  listen?: string[]
  /** 成员白名单（PeerId 字符串）；为空 = 不启用 */
  allowlist?: readonly string[]
  /** 持久化配置 */
  persistence?: PersistenceConfig
  /** anti-entropy 间隔（毫秒），0 = 关闭 */
  antiEntropyIntervalMs?: number
}

/** 一个已入房的会话 */
export interface RoomSession {
  /** 房间材料 */
  material: RoomMaterial
  /** libp2p 节点 */
  node: WhiteboardNode
  /** 协作文档 */
  doc: Y.Doc
  /** awareness 实例 */
  awareness: awarenessProtocol.Awareness
  /** Provider（含指标） */
  provider: Libp2pYjsProvider
  /** 持久化后端 */
  persistence: RoomPersistence
  /** 邀请链接 */
  inviteHref: string
  /** 离开房间：停 Provider、停节点、销毁持久化 */
  leave(): Promise<void>
}

/**
 * 创建或加入一个房间。
 *
 * @param options 房间配置
 * @param baseUrl 邀请链接的站点根地址（默认 https://app.example）
 */
export async function joinRoom(
  options: RoomOptions = {},
  baseUrl = 'https://app.example',
): Promise<RoomSession> {
  const roomKey = options.roomKey ?? generateRoomKey()
  const material = deriveRoomMaterial(roomKey)

  const doc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(doc)

  // 持久化：先恢复历史，再挂监听，避免把历史重复写回去
  const persistence = await createPersistence(options.persistence ?? { kind: 'memory' }, doc)
  await persistence.restore(doc)
  persistence.attach(doc)

  const node = await createNode({
    role: options.role ?? 'node',
    relays: options.relays,
    bootstrapPeers: options.bootstrapPeers,
    listen: options.listen,
  })

  const provider = new Libp2pYjsProvider(node, doc, awareness, {
    topic: material.topic,
    allowlist: options.allowlist,
    antiEntropyIntervalMs: options.antiEntropyIntervalMs,
  })
  await provider.start()

  // awareness 入房：全量广播本地状态
  awareness.setLocalStateField('user', { name: 'anonymous' })

  const inviteHref = buildInviteLink(baseUrl, {
    roomKey: material.roomKey,
    roomId: material.roomId,
    topic: material.topic,
  }).href

  return {
    material,
    node,
    doc,
    awareness,
    provider,
    persistence,
    inviteHref,
    async leave(): Promise<void> {
      await provider.stop().catch(() => {})
      await persistence.destroy().catch(() => {})
      // node.stop() 的返回类型在不同 libp2p 版本间可能是 void | Promise<void>，
      // 用 try/catch 而不是 .catch() 兜底。
      try {
        await node.stop()
      } catch {
        // 节点已停止
      }
    },
  }
}

/** 按配置创建持久化后端 */
async function createPersistence(
  config: PersistenceConfig,
  doc: Y.Doc,
): Promise<RoomPersistence> {
  switch (config.kind) {
    case 'none':
    case 'memory':
      return new MemoryPersistence()
    case 'indexeddb':
      return openIndexedDbPersistence(config.name, doc)
    case 'sqlite':
      return openSqlitePersistence(config.file)
  }
}
