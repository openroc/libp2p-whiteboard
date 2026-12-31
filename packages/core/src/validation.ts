/**
 * 元素合法性校验（DESIGN.md §11.1「恶意输入」指标的实现基础）。
 *
 * ## 为什么需要这一层
 *
 * CRDT 文档是**任何持有房间 topic 的 peer 都能写**的。一个恶意（或被攻陷）的
 * peer 完全可以往 elements 表里塞进 x = NaN、w = Infinity、id 超长 10 万字符
 * 的元素 —— 而这些值一旦进了 Y.Doc，就会被 GossipSub 广播给全体节点。
 *
 * 实测（tools/smoke/m5g-malicious-smoke.mjs 之前的手工探针，见 DESIGN.md 附录 A.20）：
 *   - `writeElement()` 原先**不做任何坐标校验**，NaN 可以直接写进文档；
 *   - `SpatialIndex.upsert()` 原先用 `Math.min/Math.max` 直接算包围盒，
 *     NaN 会**进入 rbush**；
 *   - rbush 的 `extend()`（node_modules/rbush/index.js:440）做
 *     `a.minX = Math.min(a.minX, b.minX)` → 父节点的 minX 变成 NaN →
 *     `intersects()`（同文件 :476）里 `NaN <= a.maxX` 恒为 false →
 *     **整棵 R-Tree 被跳过，`search()` 返回 0 条**。
 *   也就是说：**一个 NaN 元素就能让所有节点的白板整片变空白**（连先插入的
 *   正常元素也一起消失）。这不是「画错一个元素」，是**全房间不可用**。
 *
 * ## 校验放在哪几层（纵深防御）
 *
 *   1. `readElement()` —— 读出元素时判定合法性，非法元素**当作不存在**
 *      （渲染层、空间索引层因此都不会碰它）；
 *   2. `SpatialIndex.upsert()/rebuild()` —— 数据结构自身的**硬边界**：
 *      非有限矩形**绝不进 rbush**（哪怕调用方忘了校验）；
 *   3. `writeElement()` —— 本地写入路径拒绝非法元素（早失败、别写脏数据）。
 *
 * ⚠️ **文档层仍会接受恶意元素**：Yjs 的 update 是二进制增量，
 * 对端写进来的东西一旦 apply 就进了本端文档（CRDT 语义：全体收敛到同一状态，
 * 无法单方面丢弃而不引入分歧）。本模块保证的是「**不崩溃、不进索引、不被渲染**」。
 */

/** 元素 id 的最大长度（字符） */
export const MAX_ELEMENT_ID_LENGTH = 128

/**
 * 世界坐标的绝对值上限（世界单位）。
 *
 * 「无限画布」指的是**不设固定画布尺寸**，不是「坐标可以是 1e308」。
 * 上限取 1e7（千万世界单位 ≈ 几万屏）足够宽，同时能把
 * `1e12` / `1e308` 这类明显异常的值挡在门外。
 */
export const MAX_ABS_COORDINATE = 1e7

/** 元素非法的原因（用于指标与日志） */
export type ElementInvalidReason =
  | 'id-missing'
  | 'id-not-string'
  | 'id-too-long'
  | 'not-finite'
  | 'not-number'
  | 'out-of-range'
  | 'bad-type'
  | 'bad-points'

export interface ElementValidation {
  ok: boolean
  reason?: ElementInvalidReason
}

const OK: ElementValidation = { ok: true }

/** id 是否合法：非空字符串且长度 ≤ MAX_ELEMENT_ID_LENGTH */
export function isValidElementId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ELEMENT_ID_LENGTH
}

/** 是否是有限数值（NaN / ±Infinity 都算非法） */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 校验一个数值型几何字段。
 * @param allowNegative w/h 允许为负（几何上等价于反向，normalizeRect 会归一化）
 */
function checkNumber(value: unknown, allowNegative = true): ElementValidation {
  if (typeof value !== 'number') return { ok: false, reason: 'not-number' }
  if (!Number.isFinite(value)) return { ok: false, reason: 'not-finite' }
  if (!allowNegative && value < 0) return { ok: false, reason: 'out-of-range' }
  if (Math.abs(value) > MAX_ABS_COORDINATE) return { ok: false, reason: 'out-of-range' }
  return OK
}

/**
 * 校验元素的几何字段（x / y / w / h / rotation / z）。
 *
 * - x/y/w/h/rotation/z 必须**是有限数值**且绝对值 ≤ MAX_ABS_COORDINATE；
 * - w/h 允许为负（矩形反向），x/y 允许为负（画布左上方为负坐标）。
 */
export function validateGeometry(geometry: {
  x: unknown
  y: unknown
  w: unknown
  h: unknown
  rotation: unknown
  z: unknown
}): ElementValidation {
  for (const value of [
    geometry.x,
    geometry.y,
    geometry.w,
    geometry.h,
    geometry.rotation,
    geometry.z,
  ]) {
    const result = checkNumber(value)
    if (!result.ok) return result
  }
  return OK
}

/**
 * 校验路径的点数组（`points`）。
 *
 * ⚠️ **v2.8 更正**：v2.7 的文档曾写「路径点数过多 → 元素判非法」，
 * 但实现里**从来没有这条校验**（点数超限属于「配额」，不属于「合法性」，
 * 两者分开判定，见 `limits.ts` 的 `evaluatePathBudget`）。
 *
 * 这里校验的是**形状**（不是配额）：
 *   - 必须是数组（`Y.Array<number>` 或 `number[]`）；
 *   - 长度必须是**偶数**（每个点两个坐标：x,y）；
 *   - 每个数值必须**有限**（NaN / ±Infinity 会让路径渲染与命中测试全乱）。
 *
 * @param points 待校验的点数组
 */
export function validatePathPoints(points: unknown): ElementValidation {
  if (points === undefined || points === null) return OK
  if (typeof points === 'string') return { ok: false, reason: 'bad-points' }
  const len = (points as { length?: unknown }).length
  if (typeof len !== 'number' || !Number.isFinite(len)) return { ok: false, reason: 'bad-points' }
  // 长度必须是偶数：坐标成对
  if (len % 2 !== 0) return { ok: false, reason: 'bad-points' }
  // 逐个检查有限性（只对普通数组逐项检查；Y.Array 逐项读是 O(n)，但路径点数
  // 本身有配额上限，代价可接受，且这里只在**写入**路径上跑）
  if (Array.isArray(points)) {
    for (const v of points) {
      if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: 'bad-points' }
    }
  }
  return OK
}

/**
 * 校验一个完整元素（id + 几何 + 类型字段）。
 *
 * 用于 `writeElement()` 的写入前检查。
 */
export function validateElement(element: {
  id: unknown
  type?: unknown
  x: unknown
  y: unknown
  w: unknown
  h: unknown
  rotation: unknown
  z: unknown
  styleId?: unknown
  version?: unknown
  createdAt?: unknown
  updatedAt?: unknown
  points?: unknown
}): ElementValidation {
  if (typeof element.id !== 'string') return { ok: false, reason: 'id-not-string' }
  if (element.id.length === 0) return { ok: false, reason: 'id-missing' }
  if (element.id.length > MAX_ELEMENT_ID_LENGTH) return { ok: false, reason: 'id-too-long' }
  if (element.type !== undefined && typeof element.type !== 'string') {
    return { ok: false, reason: 'bad-type' }
  }
  if (element.styleId !== undefined && typeof element.styleId !== 'string') {
    return { ok: false, reason: 'bad-type' }
  }
  const geom = validateGeometry(element)
  if (!geom.ok) return geom
  for (const key of ['version', 'createdAt', 'updatedAt'] as const) {
    const value = element[key]
    if (value === undefined) continue
    if (!isFiniteNumber(value)) return { ok: false, reason: 'not-finite' }
  }
  const points = validatePathPoints(element.points)
  if (!points.ok) return points
  return OK
}

/**
 * 矩形（视口 / 包围盒）是否可用。
 *
 * 用于 `SpatialIndex`：非有限矩形**绝不能进 rbush** —— 进去就会毒化整棵树。
 */
export function isValidRect(rect: { x: unknown; y: unknown; w: unknown; h: unknown }): boolean {
  return (
    isFiniteNumber(rect.x) &&
    isFiniteNumber(rect.y) &&
    isFiniteNumber(rect.w) &&
    isFiniteNumber(rect.h) &&
    Math.abs(rect.x) <= MAX_ABS_COORDINATE &&
    Math.abs(rect.y) <= MAX_ABS_COORDINATE &&
    Math.abs(rect.w) <= MAX_ABS_COORDINATE &&
    Math.abs(rect.h) <= MAX_ABS_COORDINATE
  )
}
