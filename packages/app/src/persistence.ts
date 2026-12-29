/**
 * 房间持久化接入（M1 范围，DESIGN.md §6.4 / §12）。
 *
 * 三条路径：
 *   - 浏览器：y-indexeddb（已在 app 依赖里），透明地把 doc 状态写进 IndexedDB；
 *   - Node  侧：内置 `node:sqlite`（Node ≥ 24 已内置，无需引入原生编译依赖），
 *     自己维护一张增量表，启动时按序重放；
 *   - 内存：仅用于测试与「不持久化」模式。
 *
 * ⚠️ 为什么不直接用 Y.encodeStateAsUpdate 存整份快照：
 *   快照每次都要全量重写，大房间下写放大大；而增量表只写变化的部分，
 *   恢复时按序 applyUpdate，语义与「增量合并」一致，且天然幂等（CRDT 幂等）。
 *
 * ⚠️ 红线：绝不手工删除 Yjs 的 GC struct（DESIGN.md §6.4）。本模块只做
 *   「存增量 / 重放增量 / 合并存储层」，不碰 doc 内部结构。
 *   `Y.mergeUpdates` 只作用于**存储层的 update 列表**，不改变 CRDT 语义。
 *
 * ⚠️ 后端一律用**动态 import** 加载：浏览器产物里不能出现 `node:sqlite`，
 *   Node 产物里也不该强依赖 `y-indexeddb`（它在 Node 下没有 indexedDB）。
 *
 * ── 压缩（v1.7 新增）────────────────────────────────────────────
 *   三个后端都实现 `compact()`：把累积的增量合并成一条，减少存储占用。
 *   - SQLite / 内存：`Y.mergeUpdates(payloads)` → 事务内原子替换成一条。
 *   - IndexedDB：调用 y-indexeddb **官方导出的** `storeState(persistence, true)`，
 *     它写一条完整状态并删掉旧增量。注意它内部用的是
 *     `Y.encodeStateAsUpdate(doc)`（完整状态编码）而不是 mergeUpdates——
 *     两者语义等价，**都没有删 GC struct**。
 *
 *   ⚠️ 一个实测事实：y-indexeddb **自己就内建了压缩**——`PREFERRED_TRIM_SIZE = 500`，
 *     增量条数到 500 时会 debounce 1s 自动调 `storeState(p, false)`。
 *     所以浏览器端的存储并不会无限膨胀；我们补的 `compact()` 是**强制**入口
 *     （不必等满 500 条就能立刻压缩），而不是替它兜底。
 */
import * as Y from 'yjs'

/** 持久化后端的种类 */
export type PersistenceKind = 'indexeddb' | 'sqlite' | 'memory'

/**
 * 默认压缩阈值：累积多少条增量后触发一次压缩。
 * 取 500 是为了与 DESIGN §6.4「每 500 个 update 压缩一次」以及
 * y-indexeddb 的 `PREFERRED_TRIM_SIZE = 500` 保持一致。
 */
export const DEFAULT_COMPACT_EVERY_UPDATES = 500

/** 压缩 debounce（毫秒）：把一串密集更新合并成一次压缩 */
const COMPACT_DEBOUNCE_MS = 200

export interface PersistenceStats {
  /** 存储层当前的增量条数 */
  updates: number
  /** 存储层当前占用的字节数 */
  bytes: number
  /** 已执行的压缩次数 */
  compactions: number
}

export interface RoomPersistence {
  readonly kind: PersistenceKind
  /** 把已存历史恢复到 doc（幂等，可重复调用） */
  restore(doc: Y.Doc): Promise<void>
  /** 挂上 doc 的更新监听，把后续增量写进后端 */
  attach(doc: Y.Doc): void
  /** 刷盘 */
  flush(): Promise<void>
  /** 释放资源 */
  destroy(): Promise<void>
  /**
   * 压缩存储层：把累积的增量合并成一条。
   * 只改**存储层**，不改变 CRDT 语义，也不删 Yjs 的 GC struct。
   */
  compact?(): Promise<void>
  /** 存储层统计 */
  stats?(): PersistenceStats
}

/**
 * 内存后端：仅用于测试与「不持久化」模式。
 */
export class MemoryPersistence implements RoomPersistence {
  readonly kind = 'memory' as const
  private updates: Uint8Array[] = []
  private compactions = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false

  constructor(private readonly options: { compactEveryUpdates?: number } = {}) {}

  async restore(doc: Y.Doc): Promise<void> {
    for (const update of this.updates) {
      Y.applyUpdate(doc, update, 'snapshot')
    }
  }

  attach(doc: Y.Doc): void {
    doc.on('update', (update: Uint8Array) => {
      if (this.destroyed) return
      this.updates.push(new Uint8Array(update))
      this.maybeScheduleCompact()
    })
  }

  private get compactThreshold(): number {
    return this.options.compactEveryUpdates ?? DEFAULT_COMPACT_EVERY_UPDATES
  }

  private maybeScheduleCompact(): void {
    const threshold = this.compactThreshold
    if (threshold <= 0) return
    if (this.updates.length < threshold) return
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.compact()
    }, COMPACT_DEBOUNCE_MS)
  }

  async compact(): Promise<void> {
    if (this.updates.length <= 1) return
    this.updates = [Y.mergeUpdates(this.updates as Uint8Array[])]
    this.compactions += 1
  }

  stats(): PersistenceStats {
    let bytes = 0
    for (const u of this.updates) bytes += u.byteLength
    return { updates: this.updates.length, bytes, compactions: this.compactions }
  }

  async flush(): Promise<void> {}

  async destroy(): Promise<void> {
    this.destroyed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.updates = []
  }
}

/**
 * Node 侧 SQLite 后端（内置 node:sqlite）。
 *
 * 表结构：
 *   CREATE TABLE updates (
 *     seq        INTEGER PRIMARY KEY AUTOINCREMENT,
 *     payload    BLOB    NOT NULL,
 *     created_at INTEGER NOT NULL
 *   )
 */
export class SqlitePersistence implements RoomPersistence {
  readonly kind = 'sqlite' as const
  private readonly db: any
  private readonly insertStmt: any
  private attached = false
  private compactions = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false

  /**
   * @param file 数据库文件路径；传 ':memory:' 用内存库
   * @param sqliteModule `node:sqlite` 模块
   * @param options 压缩配置
   */
  constructor(
    file: string,
    sqliteModule: { DatabaseSync: new (path: string) => any },
    private readonly options: { compactEveryUpdates?: number } = {},
  ) {
    this.db = new sqliteModule.DatabaseSync(file)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS updates (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        payload    BLOB    NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
    this.insertStmt = this.db.prepare(
      'INSERT INTO updates (payload, created_at) VALUES (?, ?)',
    )
  }

  async restore(doc: Y.Doc): Promise<void> {
    const rows = this.db.prepare('SELECT payload FROM updates ORDER BY seq ASC').all()
    for (const row of rows) {
      const payload = row.payload
      if (payload instanceof Uint8Array) {
        Y.applyUpdate(doc, payload, 'snapshot')
      }
    }
  }

  attach(doc: Y.Doc): void {
    if (this.attached) return
    this.attached = true
    doc.on('update', (update: Uint8Array) => {
      if (this.destroyed) return
      this.insertStmt.run(new Uint8Array(update), Date.now())
      this.maybeScheduleCompact()
    })
  }

  private get compactThreshold(): number {
    return this.options.compactEveryUpdates ?? DEFAULT_COMPACT_EVERY_UPDATES
  }

  private maybeScheduleCompact(): void {
    const threshold = this.compactThreshold
    if (threshold <= 0) return
    const rows = this.countRows()
    if (rows < threshold) return
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.compact()
    }, COMPACT_DEBOUNCE_MS)
  }

  private countRows(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM updates').get()
    return Number(row?.n ?? 0)
  }

  /**
   * 把所有增量合并成一条，事务内原子替换。
   *
   * 用 `Y.mergeUpdates`（合并**存储层** update 列表）而不是手工挑 struct——
   * 后者就是红线里禁止的「手工删 GC struct」。
   */
  async compact(): Promise<void> {
    if (this.destroyed) return
    const rows = this.db.prepare('SELECT payload FROM updates ORDER BY seq ASC').all()
    if (rows.length <= 1) return
    const payloads: Uint8Array[] = []
    for (const row of rows) {
      const payload = row.payload
      payloads.push(payload instanceof Uint8Array ? payload : new Uint8Array(payload))
    }
    const merged = Y.mergeUpdates(payloads as Uint8Array[])

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM updates').run()
      this.insertStmt.run(new Uint8Array(merged), Date.now())
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败：保留原始错误
      }
      throw err
    }
    this.compactions += 1
  }

  stats(): PersistenceStats {
    const rows = this.db.prepare('SELECT payload FROM updates').all()
    let bytes = 0
    for (const row of rows) {
      const payload = row.payload
      bytes += payload instanceof Uint8Array ? payload.byteLength : 0
    }
    return { updates: rows.length, bytes, compactions: this.compactions }
  }

  async flush(): Promise<void> {
    // node:sqlite 的 StatementSync.run 是同步落盘的，无需额外 flush
  }

  async destroy(): Promise<void> {
    this.destroyed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    try {
      this.db.close()
    } catch {
      // 已关闭
    }
  }
}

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

/** 打开 Node 侧 SQLite 后端（动态 import node:sqlite） */
export async function openSqlitePersistence(
  file: string,
  options: { compactEveryUpdates?: number } = {},
): Promise<SqlitePersistence> {
  const sqlite = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (path: string) => any
  }
  return new SqlitePersistence(file, sqlite, options)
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
