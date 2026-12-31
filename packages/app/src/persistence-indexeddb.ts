/**
 * 浏览器 IndexedDB 持久化后端（y-indexeddb）—— **浏览器安全模块**。
 *
 * ## 为什么要从 persistence.ts 里拆出来
 *
 * `persistence.ts` 里同时有两条后端：
 *   - Node 侧 `node:sqlite`（动态 import）；
 *   - 浏览器侧 `y-indexeddb`（动态 import）。
 *
 * 浏览器产物（esbuild, platform=browser）如果把 `persistence.ts` 整个打进去，
 * 就会**连带把 `import('node:sqlite')` 也打进 bundle**：
 *   - esbuild 会直接报「Could not resolve node:sqlite」而构建失败；
 *   - 就算用 `external` 绕过去，浏览器里也会留下一个一调用就炸的死代码路径。
 *
 * 所以这里把 IndexedDB 后端单独成文件，**只依赖 yjs 与 y-indexeddb**，
 * `persistence.ts` 再从本文件 re-export（对外 API 不变，调用方无感）。
 *
 * ## 与 Node 侧的关系
 *
 * 两条后端实现同一套语义（`RoomPersistence` 接口）：
 *   - `restore()`：把已存历史恢复到 doc（幂等）；
 *   - `attach()`：挂上 doc 更新监听，统计增量条数；
 *   - `compact()`：把累积增量合并成一条，减少存储占用；
 *   - `flush()` / `destroy()`。
 *
 * ⚠️ 红线同 persistence.ts：**绝不手工删除 Yjs 的 GC struct**。
 */
import type * as Y from 'yjs'
import type { PersistenceStats, RoomPersistence } from './persistence.js'

/**
 * 默认压缩阈值：累积多少条增量后触发一次压缩。
 * 与 DESIGN §6.4「每 500 个 update 压缩一次」以及 y-indexeddb 的
 * `PREFERRED_TRIM_SIZE = 500` 保持一致。
 */
export const DEFAULT_COMPACT_EVERY_UPDATES = 500

/** 压缩 debounce（毫秒）：把一串密集更新合并成一次压缩 */
export const COMPACT_DEBOUNCE_MS = 200

/**
 * 浏览器 IndexedDB 后端（y-indexeddb）。
 *
 * y-indexeddb 自己监听 doc 更新并持久化，所以这里：
 *   - restore = 等 whenSynced（它会自动把历史 apply 到 doc）；
 *   - attach  = 统计增量条数，超过阈值时调一次 compact()。
 *
 * 压缩走 y-indexeddb **官方导出**的 `storeState(persistence, forceStore)`：
 * 它写一条完整状态并删掉旧增量（y-indexeddb 自己在 500 条时也会做同样的事，
 * 见 PREFERRED_TRIM_SIZE）。我们额外提供的是「立刻强制压缩」的能力。
 */
export class IndexedDbPersistenceAdapter implements RoomPersistence {
  readonly kind = 'indexeddb' as const
  private readonly persistence: any
  private readonly storeState?: (p: unknown, forceStore: boolean) => Promise<unknown>
  private readonly compactEveryUpdates: number
  private compactions = 0
  private observedUpdates = 0
  private observedBytes = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false

  constructor(
    persistence: { whenSynced: Promise<unknown>; destroy(): Promise<void> },
    options: {
      storeState?: (p: unknown, forceStore: boolean) => Promise<unknown>
      compactEveryUpdates?: number
    } = {},
  ) {
    this.persistence = persistence
    this.storeState = options.storeState
    this.compactEveryUpdates = options.compactEveryUpdates ?? DEFAULT_COMPACT_EVERY_UPDATES
  }

  async restore(_doc: Y.Doc): Promise<void> {
    await this.persistence.whenSynced
  }

  attach(doc: Y.Doc): void {
    doc.on('update', (update: Uint8Array) => {
      if (this.destroyed) return
      this.observedUpdates += 1
      this.observedBytes += update.byteLength
      if (this.compactEveryUpdates <= 0) return
      if (this.observedUpdates < this.compactEveryUpdates) return
      if (this.timer !== null) return
      this.timer = setTimeout(() => {
        this.timer = null
        void this.compact()
      }, COMPACT_DEBOUNCE_MS)
    })
  }

  async compact(): Promise<void> {
    if (this.destroyed) return
    if (!this.storeState) return
    await this.storeState(this.persistence, true)
    this.compactions += 1
  }

  stats(): PersistenceStats {
    // ⚠️ 这是「我们交给 y-indexeddb 的增量」统计，不是 IndexedDB 里实际的行数
    // （真实行数要读 IndexedDB 的 updates 表，见 tools/browser 的实测页）。
    return {
      updates: this.observedUpdates,
      bytes: this.observedBytes,
      compactions: this.compactions,
    }
  }

  async flush(): Promise<void> {}

  async destroy(): Promise<void> {
    this.destroyed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.persistence.destroy()
  }
}

/** 打开浏览器 IndexedDB 后端（动态 import y-indexeddb） */
export async function openIndexedDbPersistence(
  name: string,
  doc: Y.Doc,
  options: { compactEveryUpdates?: number } = {},
): Promise<IndexedDbPersistenceAdapter> {
  const mod = (await import('y-indexeddb')) as unknown as {
    IndexeddbPersistence: new (name: string, doc: Y.Doc) => any
    storeState?: (p: unknown, forceStore: boolean) => Promise<unknown>
  }
  const persistence = new mod.IndexeddbPersistence(name, doc)
  return new IndexedDbPersistenceAdapter(persistence, {
    storeState: mod.storeState,
    compactEveryUpdates: options.compactEveryUpdates,
  })
}
