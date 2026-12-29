/**
 * 几何工具：世界坐标下的包围盒计算。
 *
 * 存在的理由：`Element` schema 里有 `rotation` 字段，而 R-Tree 的包围盒必须覆盖
 * **旋转之后**的真实外形，否则会出现「元素已经转到视口里、但它的原始 x/y/w/h
 * 矩形还在视口外」→ 被剔除 → **漏画**。
 *
 * 约定：旋转围绕矩形**中心**，单位是**弧度**（与 schema 注释一致）。
 */
import type { Rect } from './spatial-index.js'
import type { Element } from './schema.js'

/** 轴对齐包围盒（世界坐标） */
export interface Box {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/** 把 {x,y,w,h} 规整成 min/max 形式（w/h 为负时也正确） */
export function normalizeRect(rect: Rect): Box {
  return {
    minX: Math.min(rect.x, rect.x + rect.w),
    minY: Math.min(rect.y, rect.y + rect.h),
    maxX: Math.max(rect.x, rect.x + rect.w),
    maxY: Math.max(rect.y, rect.y + rect.h),
  }
}

/**
 * 计算矩形绕中心旋转后的**轴对齐**包围盒。
 *
 * 旋转后外形是 OBB，但 R-Tree 只能存 AABB —— 这里取 OBB 四角点的 min/max，
 * 得到的是**包住旋转后外形的最小轴对齐盒**（必然偏大，不会偏小，
 * 所以宁可多画也不漏画）。
 */
export function rotatedAABB(rect: Rect, rotation = 0): Box {
  const box = normalizeRect(rect)
  if (!rotation || !Number.isFinite(rotation)) return box

  const cx = (box.minX + box.maxX) / 2
  const cy = (box.minY + box.maxY) / 2
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  const corners: [number, number][] = [
    [box.minX, box.minY],
    [box.maxX, box.minY],
    [box.maxX, box.maxY],
    [box.minX, box.maxY],
  ]
  for (const [px, py] of corners) {
    const dx = px - cx
    const dy = py - cy
    const rx = cx + dx * cos - dy * sin
    const ry = cy + dx * sin + dy * cos
    if (rx < minX) minX = rx
    if (ry < minY) minY = ry
    if (rx > maxX) maxX = rx
    if (ry > maxY) maxY = ry
  }
  return { minX, minY, maxX, maxY }
}

/**
 * 元素的世界包围盒（含旋转）。
 *
 * 渲染层剔除与空间索引用的是**同一个**函数，保证两边口径一致——
 * 两边各算一套是漏画 bug 的经典来源。
 */
export function elementBounds(element: Element): Box {
  return rotatedAABB({ x: element.x, y: element.y, w: element.w, h: element.h }, element.rotation)
}

/** Box → Rect（{x,y,w,h}），便于交给 SpatialIndex.upsert */
export function boxToRect(box: Box): Rect {
  return {
    x: box.minX,
    y: box.minY,
    w: box.maxX - box.minX,
    h: box.maxY - box.minY,
  }
}

/** 两个 AABB 是否相交（含边界接触） */
export function boxesIntersect(a: Box, b: Box): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}

/** 点是否落在 AABB 内 */
export function boxContainsPoint(box: Box, x: number, y: number): boolean {
  return x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY
}
