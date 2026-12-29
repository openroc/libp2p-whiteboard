/**
 * 快照与存储层压缩。
 *
 * 红线：**绝不手工删除 Yjs 的 GC struct**（DESIGN.md §6.4 / M11）。
 * Yjs 的 GC 是自动的：被删除内容对应的 struct 会被标记 GC。
 * 手工删 struct 会破坏 CRDT 收敛——其他节点缺 struct 后无法正确合并。
 *
 * `Y.encodeStateAsUpdate` 是**完整状态编码**，不是「增量压缩格式」；
 * `Y.mergeUpdates` 只作用于存储层的 update 列表，作用是减少磁盘占用，不改变 CRDT 语义。
 */
import * as Y from 'yjs'

/** 建议的快照触发条件：每 500 个 update 或每 5 分钟（DESIGN.md §6.4） */
export const SNAPSHOT_EVERY_UPDATES = 500
export const SNAPSHOT_EVERY_MS = 5 * 60 * 1000

export interface Snapshot {
  /** 完整状态编码 */
  state: Uint8Array
  /** 合并压缩后的存储层 update 列表（可为空） */
  compressed: Uint8Array
  createdAt: number
}

/** 生成一份快照：物化完整状态 + 合并存储层 update 列表 */
export function createSnapshot(doc: Y.Doc, updates: readonly Uint8Array[] = []): Snapshot {
  const state = Y.encodeStateAsUpdate(doc)
  const compressed = updates.length > 0 ? Y.mergeUpdates(updates as Uint8Array[]) : new Uint8Array(0)
  return { state, compressed, createdAt: Date.now() }
}

/** 从快照恢复（把 state 直接 apply 到 doc 即可） */
export function restoreSnapshot(doc: Y.Doc, snapshot: Snapshot, origin = 'snapshot'): void {
  Y.applyUpdate(doc, snapshot.state, origin)
}

/**
 * 存储层压缩：把已累积的 update 列表合并成一份，减少 IndexedDB / SQLite 的占用。
 * 这**不改变 CRDT 语义**，只是压缩存储。
 */
export function compactUpdates(updates: readonly Uint8Array[]): Uint8Array {
  if (updates.length === 0) return new Uint8Array(0)
  return Y.mergeUpdates(updates as Uint8Array[])
}

/** 当前 state vector（用于 anti-entropy 比对） */
export function stateVector(doc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(doc)
}

/** 两端 state vector 是否一致（收敛判定的粗粒度指标） */
export function isConverged(a: Y.Doc, b: Y.Doc): boolean {
  const sa = stateVector(a)
  const sb = stateVector(b)
  if (sa.length !== sb.length) return false
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false
  }
  return true
}
