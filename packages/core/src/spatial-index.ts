/**
 * 视口空间索引（R-Tree 封装，rbush）。
 *
 * 「无限画布」的落地方式不是坐标范围无限，而是：
 * 内存里维护一棵 R-Tree，每次相机平移/缩放只查询与当前视口包围盒相交的元素绘制。
 *
 * 设计依据：docs/DESIGN.md §10.1。
 *
 * ⚠️ v1.7 修正（性能地雷）：
 *   早期实现每次 `upsert()` / `remove()` 都调用 `this.tree.all().find(...)` 来定位
 *   已有元素——`all()` 会把整棵树摊成数组，于是**插入是 O(n)**、批量插入是 **O(n²)**。
 *   1 万元素的场景下每次元素移动都会全表扫描，直接顶爆 §11.2 的 60fps 目标。
 *
 *   修法：自己用 `Map<id, item>` 留存**树里存放的同一个对象引用**。
 *   必须留引用而不是等价副本——rbush@4 的 `remove(item)` 不带 `equalsFn` 时用
 *   `items.indexOf(item)` 查找，也就是**引用相等**；传等价副本会 remove 不到，
 *   反而留下重复项。
 */
import RBush, { type BBox } from 'rbush'
import { isValidRect } from './validation.js'

export interface SpatialItem extends BBox {
  /** 元素 id */
  id: string
  /** 层级，用于同坐标时的稳定排序 */
  z: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export class SpatialIndex {
  private readonly tree: RBush<SpatialItem>

  /**
   * id → 树中存放的**同一个对象引用**。
   * rbush 的 remove 依赖引用相等，这里必须自己留存。
   */
  private readonly items = new Map<string, SpatialItem>()

  /**
   * 被拒绝的非法矩形计数（NaN / ±Infinity / 超范围）。
   *
   * ⚠️ 这不是「防御性编程的摆设」——实测（DESIGN.md 附录 A.20）：
   * 一个 NaN 包围盒进 rbush 后，rbush 的 `extend()` 会把父节点的 minX 变成 NaN，
   * `intersects()` 里 `NaN <= a.maxX` 恒为 false → **整棵树被跳过，
   * `search()` 返回 0 条**，全房间白板一起变空白。
   * 所以这里必须**硬拒绝**，并且把次数暴露出来（可观测、可断言）。
   */
  private rejectedInvalid = 0

  constructor(maxEntries = 16) {
    // ⚠️ rbush@4 的构造函数收的是**数字**（nodeSize / maxEntries），
    // 不是 v3 时代的 `{ maxEntries }` 选项对象。传对象会让 maxEntries 变成 NaN，
    // 随后 load() 的 OMT 建树算出 NaN 的分块数而崩掉。
    this.tree = new RBush<SpatialItem>(maxEntries)
  }

  /**
   * 插入或更新一个元素的空间位置。
   *
   * ⚠️ **非法矩形（NaN / ±Infinity / 超出坐标上限）一律拒绝**，
   * 且如果该 id 之前在树里，会被**移除**（不留脏条目）。
   * 这条是数据结构的**硬边界**：即便调用方漏了校验，NaN 也进不了 rbush。
   */
  upsert(id: string, rect: Rect, z = 0): void {
    if (!isValidRect(rect)) {
      this.rejectedInvalid++
      this.remove(id)
      return
    }

    const minX = Math.min(rect.x, rect.x + rect.w)
    const minY = Math.min(rect.y, rect.y + rect.h)
    const maxX = Math.max(rect.x, rect.x + rect.w)
    const maxY = Math.max(rect.y, rect.y + rect.h)

    const existing = this.items.get(id)
    if (existing) {
      // 先按引用移除——此时字段还没改，避免树内部缓存的 bbox 被写脏；
      // 再原地改值后插回（保持引用不变，Map 里的指针继续有效）。
      this.tree.remove(existing)
      existing.minX = minX
      existing.minY = minY
      existing.maxX = maxX
      existing.maxY = maxY
      existing.z = z
      this.tree.insert(existing)
      return
    }

    const item: SpatialItem = { id, z, minX, minY, maxX, maxY }
    this.tree.insert(item)
    this.items.set(id, item)
  }

  remove(id: string): void {
    const existing = this.items.get(id)
    if (!existing) return
    this.tree.remove(existing)
    this.items.delete(id)
  }

  /** 取单个元素的空间信息 */
  get(id: string): SpatialItem | undefined {
    return this.items.get(id)
  }

  /** 查询与视口包围盒相交的元素，按 z 升序（先画的在下面） */
  search(viewport: Rect): SpatialItem[] {
    const bbox: BBox = {
      minX: Math.min(viewport.x, viewport.x + viewport.w),
      minY: Math.min(viewport.y, viewport.y + viewport.h),
      maxX: Math.max(viewport.x, viewport.x + viewport.w),
      maxY: Math.max(viewport.y, viewport.y + viewport.h),
    }
    return this.tree.search(bbox).sort((a, b) => a.z - b.z)
  }

  /**
   * 批量重建索引。
   * rbush 的 `load()` 是自底向上建树（OMT），比逐条 insert 快一个数量级；
   * 但它**不会清空**已有树，所以必须先 clear()。
   */
  rebuild(entries: readonly { id: string; rect: Rect; z?: number }[]): void {
    this.tree.clear()
    this.items.clear()
    const list: SpatialItem[] = []
    for (const e of entries) {
      if (!isValidRect(e.rect)) {
        // 同 upsert：非法矩形不进树
        this.rejectedInvalid++
        continue
      }
      const item: SpatialItem = {
        id: e.id,
        z: e.z ?? 0,
        minX: Math.min(e.rect.x, e.rect.x + e.rect.w),
        minY: Math.min(e.rect.y, e.rect.y + e.rect.h),
        maxX: Math.max(e.rect.x, e.rect.x + e.rect.w),
        maxY: Math.max(e.rect.y, e.rect.y + e.rect.h),
      }
      this.items.set(item.id, item)
      list.push(item)
    }
    if (list.length > 0) this.tree.load(list)
  }

  /** 被拒绝的非法矩形累计次数（可观测性用） */
  get rejectedInvalidCount(): number {
    return this.rejectedInvalid
  }

  get size(): number {
    return this.items.size
  }

  clear(): void {
    this.tree.clear()
    this.items.clear()
  }
}
