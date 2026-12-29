/**
 * 撤销 / 重做（Y.UndoManager 的封装）。
 *
 * 依据：docs/DESIGN.md §12 的 M5 交付项「撤销/重做」。
 *
 * 三个关键设计点（都是实测踩出来的，不是想当然）：
 *
 * 1. **origin 必须是本地专用的**。
 *    Yjs 的事务带一个 `origin`，UndoManager 只捕获 `trackedOrigins` 里的那些。
 *    本项目的远端更新有三种来源（`ORIGIN.GOSSIPSUB` / `ORIGIN.SYNC` / `ORIGIN.SNAPSHOT`），
 *    全部**不在** trackedOrigins 里 → 别人的改动不会被本地撤销吃掉。
 *    而本地编辑必须显式带上 `LOCAL_ORIGIN`，否则它和远端更新混在同一个
 *    「origin = null」的桶里，撤销行为不可控。
 *
 * 2. **scope 限定在 elements 表**。
 *    `UndoManager` 的 scope 可以是整个 Doc，也可以是某个具体类型。
 *    这里选 `elements` 表：撤销只回滚「元素的几何/属性」，
 *    不去动 styles 表（样式是全局共享资源，回滚它会牵连别人的元素）。
 *
 * 3. **captureTimeout 合并连续操作**。
 *    白板里一次「拖动」如果每帧都写文档，会产生几十个撤销步。
 *    本项目的做法是**拖动过程中只改本地预览、松手时才写一次文档**（见
 *    `packages/render/src/interaction.ts`），但用户连续做「拖一下、挪一下」
 *    这类小操作时仍应合并成一步 → `captureTimeout` 默认 400ms。
 */
import * as Y from 'yjs'
import { elementsMap } from './schema.js'

/** 本地编辑的事务 origin（远端更新用 core/protocol/constants.ts 里的 ORIGIN.*） */
export const LOCAL_ORIGIN = 'local-edit'

export interface UndoOptions {
  /**
   * 连续操作合并窗口（毫秒）。
   *
   * Yjs 的 UndoManager 会把 captureTimeout 内产生的多个 stack item 合并成一个，
   * 于是「连续小步操作」只需要一次撤销。
   */
  captureTimeout?: number
  /** 撤销范围：elements 表（默认）或整个文档 */
  scope?: 'elements' | 'document'
}

export interface UndoController {
  /** 底层 UndoManager（需要高级用法时直接用） */
  readonly manager: Y.UndoManager
  /** 栈里还有可撤销的步骤吗 */
  canUndo(): boolean
  /** 栈里还有可重做的步骤吗 */
  canRedo(): boolean
  /**
   * 撤销一步。
   * @returns 是否真的撤销了（栈为空时返回 false）
   */
  undo(): boolean
  /**
   * 重做一步。
   * @returns 是否真的重做了
   */
  redo(): boolean
  /**
   * 结束当前的合并窗口：下一次修改会开一个新的撤销步。
   *
   * 典型用法：一次拖动结束（已提交）、或用户点了「新建图形」——
   * 这类操作不应该和上一步合并。
   */
  stopCapturing(): void
  /** 清空撤销/重做栈 */
  clear(): void
  /** 可撤销步数 */
  undoDepth(): number
  /** 可重做步数 */
  redoDepth(): number
  /**
   * 订阅栈变化（撤销可用性变化时通知 UI 更新按钮的禁用态）。
   * @returns 取消订阅的函数
   */
  onChange(listener: () => void): () => void
  /** 解除所有监听并停用 manager */
  destroy(): void
}

/**
 * 创建一个撤销/重做控制器。
 *
 * @param doc 目标文档
 * @param options 合并窗口与 scope
 */
export function createUndoController(doc: Y.Doc, options: UndoOptions = {}): UndoController {
  const captureTimeout = options.captureTimeout ?? 400
  const scope = options.scope === 'document' ? doc : elementsMap(doc)

  const manager = new Y.UndoManager(scope, {
    trackedOrigins: new Set<unknown>([LOCAL_ORIGIN]),
    captureTimeout,
  })

  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        /* 监听器异常不影响撤销本身 */
      }
    }
  }

  const onAdded = (): void => notify()
  const onPopped = (): void => notify()
  const onCleared = (): void => notify()
  // ⚠️ 'stack-item-updated' 也要监听：captureTimeout 窗口内的**后续**修改
  //    是并进已有 stack item 的，此时 yjs 发的是 updated 而不是 added
  //    （实测：只监听 added 会漏掉合并窗口内的变化）。
  const onUpdated = (): void => notify()
  manager.on('stack-item-added', onAdded)
  manager.on('stack-item-popped', onPopped)
  manager.on('stack-cleared', onCleared)
  manager.on('stack-item-updated', onUpdated)

  return {
    manager,
    canUndo: () => manager.undoStack.length > 0,
    canRedo: () => manager.redoStack.length > 0,
    undo(): boolean {
      if (manager.undoStack.length === 0) return false
      manager.undo()
      return true
    },
    redo(): boolean {
      if (manager.redoStack.length === 0) return false
      manager.redo()
      return true
    },
    stopCapturing(): void {
      manager.stopCapturing()
    },
    clear(): void {
      manager.clear()
    },
    undoDepth: () => manager.undoStack.length,
    redoDepth: () => manager.redoStack.length,
    onChange(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    destroy(): void {
      manager.off('stack-item-added', onAdded)
      manager.off('stack-item-popped', onPopped)
      manager.off('stack-cleared', onCleared)
      manager.off('stack-item-updated', onUpdated)
      listeners.clear()
      // ⚠️ `Y.UndoManager` 的 **.d.ts 里没有声明 destroy()**（本地 yjs@13.6.33
      //    的 UndoManager.d.ts 只声明到 redo()），但运行时实现里确实有：
      //      destroy() { this.doc.off('afterTransaction', this.afterTransactionHandler);
      //                  this.doc.off('destroy', this.destroy); super.destroy(); }
      //    即「把 doc 上的 afterTransaction 监听摘掉」——不调用它的话，
      //    文档销毁后 UndoManager 仍挂在 doc 上（闭包泄漏）。
      //    这里用窄 cast 调用，避免为了一行代码去 patch node_modules。
      const destroyable = manager as unknown as { destroy?: () => void }
      destroyable.destroy?.()
    },
  }
}
