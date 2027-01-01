/**
 * 编辑结果落文档：几何补丁 → Y.Doc。
 *
 * 交互层（render/interaction.ts）只产出**几何补丁**，
 * 由本模块统一写回文档，并且**一次交互只写一次**：
 *   - 拖拽过程中不写文档（只改本地预览），松手时一次事务写完 → 一步撤销；
 *   - 多个元素一起动（多选拖动）也只占一个事务 → 仍是一步撤销。
 *
 * origin 用 `LOCAL_ORIGIN`（core/undo.ts）：UndoManager 只捕获这个 origin，
 * 远端更新（gossipsub/sync/snapshot）不在其中 → 撤销不会吃掉别人的改动。
 */
import * as Y from 'yjs'
import {
  elementsMap,
  readElement,
  writeElement,
  LOCAL_ORIGIN,
  type Element,
} from '@libp2p-whiteboard/core'
import type { ElementPatch } from '@libp2p-whiteboard/render'

export interface ApplyOptions {
  /** 事务 origin（默认 `LOCAL_ORIGIN`，即「本地编辑，可撤销」） */
  origin?: unknown
  /** 时间戳（默认 Date.now()，便于测试注入） */
  now?: number
}

/**
 * 把几何补丁写回文档（一个补丁一个元素，全部在一个事务里）。
 *
 * @returns 实际写入的元素数（元素不存在或已是墓碑时跳过）
 */
export function applyElementPatches(
  doc: Y.Doc,
  patches: readonly ElementPatch[],
  options: ApplyOptions = {},
): number {
  if (patches.length === 0) return 0
  const origin = options.origin === undefined ? LOCAL_ORIGIN : options.origin
  const now = options.now ?? Date.now()
  const map = elementsMap(doc)
  let applied = 0

  doc.transact(() => {
    for (const patch of patches) {
      const ymap = map.get(patch.id)
      if (!ymap) continue
      const current = readElement(ymap)
      if (!current || current.deleted) continue
      const next: Element = {
        ...current,
        x: patch.x,
        y: patch.y,
        w: patch.w,
        h: patch.h,
        version: current.version + 1,
        updatedAt: now,
      }
      // path：点集按世界坐标平移后一起写回。
      //
      // ⚠️ `readElement` **不返回** `points`（core/schema.ts），所以点集只能
      //    从补丁里拿；`writeElement` 只在 `points` 存在时才写，
      //    非 path 元素不写 → 不会给 rect 凭空加一个 points 字段。
      if (patch.points) next.points = patch.points
      // ⚠️ 嵌套事务：writeElement 内部也会调 doc.transact，
      //    Yjs 会把它并进当前事务 → origin 仍是外层那个（不会变成 null）。
      writeElement(doc, next, origin)
      applied++
    }
  }, origin)

  return applied
}

/**
 * 删除元素（**墓碑语义**，不是物理删除）。
 *
 * ## 为什么是墓碑
 *
 * 白板是 CRDT 协同文档：本地删除一个元素时，如果真把条目从 elements 表里删掉，
 * 离线节点的「我这边没有这个元素」就会与在线节点的「我这边有」直接冲突 ——
 * 后到的一方会把元素**复活**（Yjs 的删除是「我删了它」这条信息，不是「它不存在」）。
 * 所以删除 = 给元素打一个 `deleted: true` 的墓碑：
 *   - 渲染层跳过墓碑（render/scene.ts）；
 *   - 空间索引把墓碑移出索引（core/element-index.ts）；
 *   - 元素条目仍在表里 → 对端照样收到这条墓碑，不会复活。
 *
 * ## 事务口径
 *
 * 多个元素在**同一个 `doc.transact`** 里写 → 一次交互 = 一步撤销
 * （与 `applyElementPatches` 同一套范式）。
 * origin 用 `LOCAL_ORIGIN` → UndoManager 捕获 → Ctrl+Z 能把整批删除一次撤销，
 * 撤销后墓碑消失、元素复活（Yjs 的 UndoManager 会把 `deleted` 字段还原为 undefined）。
 *
 * ⚠️ 写墓碑用的是 `writeElement` 而不是直接 `ymap.set('deleted', true)`：
 *   `writeElement` **只在字段存在时写**（core/schema.ts），
 *   而 `readElement` 不返回 `points` / `text` ——
 *   于是路径元素的点、文字元素的内容**不会被清空**（原样保留在 ymap 里）。
 *
 * @param ids 要删除的元素 id（不存在的 / 已经是墓碑的会自动跳过）
 * @returns 实际被删除（打上墓碑）的元素 id 列表
 */
export function deleteElements(
  doc: Y.Doc,
  ids: readonly string[],
  options: ApplyOptions = {},
): string[] {
  if (!ids || ids.length === 0) return []
  const origin = options.origin === undefined ? LOCAL_ORIGIN : options.origin
  const now = options.now ?? Date.now()
  const map = elementsMap(doc)
  const deleted: string[] = []

  doc.transact(() => {
    for (const id of ids) {
      const ymap = map.get(id)
      if (!ymap) continue
      const current = readElement(ymap)
      // 已经是墓碑 → 不重复写（否则撤销栈里会多出空步骤）
      if (!current || current.deleted) continue
      const next: Element = {
        ...current,
        deleted: true,
        version: current.version + 1,
        updatedAt: now,
      }
      // ⚠️ 嵌套事务：writeElement 内部也会调 doc.transact，
      //    Yjs 会把它并进当前事务 → origin 仍是外层那个（不会变成 null）。
      writeElement(doc, next, origin)
      deleted.push(id)
    }
  }, origin)

  return deleted
}

/** 读一个元素的几何（测试与调试用） */
export function readGeometry(
  doc: Y.Doc,
  id: string,
): { x: number; y: number; w: number; h: number } | null {
  const ymap = elementsMap(doc).get(id)
  if (!ymap) return null
  const el = readElement(ymap)
  if (!el) return null
  return { x: el.x, y: el.y, w: el.w, h: el.h }
}
