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
      // ⚠️ 嵌套事务：writeElement 内部也会调 doc.transact，
      //    Yjs 会把它并进当前事务 → origin 仍是外层那个（不会变成 null）。
      writeElement(doc, next, origin)
      applied++
    }
  }, origin)

  return applied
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
