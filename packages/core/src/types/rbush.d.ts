/**
 * rbush@4 的最小类型声明。
 *
 * ⚠️ rbush@4 未随包发布类型声明（package.json 里 `"types": null`），
 *   这里按其**实际实现**（node_modules/rbush/index.js）与 README 补齐，
 *   不是照着 v3 的 API 想当然。
 *
 * 两个关键差异（v1.7 实测踩到）：
 *   1. 构造函数收的是**数字** `new RBush(16)`，不是 v3 时代的 `{ maxEntries }` 选项对象。
 *      传对象 → `Math.max(4, {...})` 得到 NaN → `load()` 的 OMT 建树算出 NaN 分块 → 崩溃。
 *   2. `remove(item)` 不带 `equalsFn` 时用 `items.indexOf(item)` 查找，即**引用相等**；
 *      要删某个条目必须传回**同一个对象引用**。
 */
declare module 'rbush' {
  export interface BBox {
    minX: number
    minY: number
    maxX: number
    maxY: number
  }

  class RBush<T extends BBox = BBox> {
    /** @param maxEntries 每个节点的最大条目数（rbush@4 收数字） */
    constructor(maxEntries?: number)
    insert(item: T): this
    /** 批量载入；内部用 OMT 自底向上建树，比逐条 insert 快一个数量级 */
    load(items: readonly T[]): this
    /** 不带 equalsFn 时按**引用相等**查找 */
    remove(item: T, equalsFn?: (a: T, b: T) => boolean): this
    clear(): this
    all(): T[]
    search(bbox: BBox): T[]
    collides(bbox: BBox): boolean
  }

  export default RBush
}
