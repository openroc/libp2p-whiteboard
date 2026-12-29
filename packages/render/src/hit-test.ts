/**
 * 命中测试：屏幕点 → 画布元素。
 *
 * M2 留下的未做项之一（§10.5「未做项：元素编辑交互（拖拽/框选/改尺寸）、命中测试」）。
 * 这一层是**纯逻辑**（不碰 Canvas），所以可以在 Node 里直接单测：
 * 点选、框选、旋转元素的逆变换判定、z 序「取最上层」都能离线验证。
 *
 * 判定口径（与 §10.1 空间索引一致）：
 *   - **形状判定**用元素自己的几何（rect/ellipse/line/path），
 *     而不是它的包围盒 —— 否则一个大矩形会吃掉它内部所有小元素；
 *   - 但**粗筛**先用包围盒（`SceneElement.bounds`，已含旋转），
 *     避免对每个元素都做精确判定；
 *   - 命中多条时取 **z 最大**的那条（画在最上面的先被点中）。
 *
 * 坐标约定：对外一律用**世界坐标**。屏幕坐标由调用方用
 * `screenToWorld(camera, point)` 转换（camera.ts）。
 */
import type { Scene, SceneElement } from './scene.js'

/** 屏幕矩形（用于框选） */
export interface WorldRect {
  x: number
  y: number
  w: number
  h: number
}

export interface HitTestOptions {
  /**
   * 线的命中容差（**屏幕像素**）。
   *
   * 线与路径没有「内部」，只能按「离得够近」算命中。
   * 容差用屏幕像素而不是世界单位，是为了让手感与缩放无关：
   * 缩到 0.1 倍时，世界容差要放大 10 倍才等价于屏幕上的 6px。
   */
  tolerancePx?: number
  /** 只对这些类型做命中（缺省 = 全部） */
  includeTypes?: readonly SceneElement['type'][]
  /** 忽略这些类型（例如选中工具下不想点中辅助线） */
  excludeTypes?: readonly SceneElement['type'][]
}

/** 默认容差（屏幕像素） */
export const DEFAULT_HIT_TOLERANCE_PX = 6

/** 点到线段的距离（世界单位） */
export function distanceToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.hypot(px - ax, py - ay)
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq
  if (t < 0) t = 0
  else if (t > 1) t = 1
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/** 点到折线（扁平点数组 [x0,y0,x1,y1,...]）的最短距离 */
export function distanceToPolyline(px: number, py: number, points: readonly number[]): number {
  let best = Infinity
  for (let i = 0; i + 3 < points.length; i += 2) {
    const d = distanceToSegment(px, py, points[i]!, points[i + 1]!, points[i + 2]!, points[i + 3]!)
    if (d < best) best = d
  }
  return best
}

/**
 * 把世界坐标的点换算到元素的**局部坐标**（抵消绕中心的旋转）。
 *
 * 旋转约定与 core/geometry.ts 一致：绕矩形中心、弧度、逆时针为正。
 */
export function toLocalPoint(
  el: Pick<SceneElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  point: { x: number; y: number },
): { x: number; y: number } {
  if (!el.rotation) return { x: point.x, y: point.y }
  const cx = el.x + el.w / 2
  const cy = el.y + el.h / 2
  const dx = point.x - cx
  const dy = point.y - cy
  const cos = Math.cos(-el.rotation)
  const sin = Math.sin(-el.rotation)
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  }
}

/**
 * 判定一个世界坐标点是否落在元素上。
 *
 * @param tolerance 世界单位的容差（线的粗细命中用；由 `hitTest` 按缩放换算）
 */
export function elementHit(
  el: SceneElement,
  point: { x: number; y: number },
  tolerance = 0,
): boolean {
  // 粗筛：包围盒（含旋转）先过一遍
  const b = el.bounds
  const pad = tolerance
  if (
    point.x < b.minX - pad ||
    point.x > b.maxX + pad ||
    point.y < b.minY - pad ||
    point.y > b.maxY + pad
  ) {
    return false
  }

  const p = toLocalPoint(el, point)

  switch (el.type) {
    case 'ellipse': {
      const rx = Math.abs(el.w / 2)
      const ry = Math.abs(el.h / 2)
      if (rx === 0 || ry === 0) return false
      const cx = el.x + el.w / 2
      const cy = el.y + el.h / 2
      const nx = (p.x - cx) / rx
      const ny = (p.y - cy) / ry
      return nx * nx + ny * ny <= 1
    }
    case 'line': {
      return (
        distanceToSegment(p.x, p.y, el.x, el.y, el.x + el.w, el.y + el.h) <= tolerance
      )
    }
    case 'path': {
      if (!el.points || el.points.length < 4) return false
      return distanceToPolyline(p.x, p.y, el.points) <= tolerance
    }
    case 'group':
    case 'image':
    case 'text':
    case 'rect':
    default: {
      return p.x >= el.x && p.x <= el.x + el.w && p.y >= el.y && p.y <= el.y + el.h
    }
  }
}

/**
 * 点选：返回被点中的**最上层**元素。
 *
 * @returns 命中的元素；没有命中返回 null
 */
export function hitTest(
  scene: Scene,
  point: { x: number; y: number },
  options: HitTestOptions = {},
): SceneElement | null {
  const all = hitTestAll(scene, point, options)
  return all.length ? all[0]! : null
}

/**
 * 点选：返回**全部**命中元素，按 z 从高到低排列。
 *
 * 「全部」而不是「一个」有两个用途：
 *   - 框选/多选时需要知道重叠关系；
 *   - 「穿透选择」（按住 Alt 点选下层）需要拿到次顶层。
 */
export function hitTestAll(
  scene: Scene,
  point: { x: number; y: number },
  options: HitTestOptions = {},
): SceneElement[] {
  const tolerance = worldTolerance(scene, options)
  const include = options.includeTypes
  const exclude = options.excludeTypes
  const hits: SceneElement[] = []

  // scene.elements 已按 z 升序排好 → 从后往前扫就是「从顶层往下」
  for (let i = scene.elements.length - 1; i >= 0; i--) {
    const el = scene.elements[i]!
    if (include && !include.includes(el.type)) continue
    if (exclude && exclude.includes(el.type)) continue
    if (elementHit(el, point, tolerance)) hits.push(el)
  }
  return hits
}

/**
 * 框选：返回与矩形相交的元素（用**旋转后**的包围盒判定）。
 *
 * 「相交」而不是「被包含」——框住一半的图形也应该被选中，这是白板的通用手感。
 */
export function boxSelect(scene: Scene, rect: WorldRect): SceneElement[] {
  const minX = Math.min(rect.x, rect.x + rect.w)
  const maxX = Math.max(rect.x, rect.x + rect.w)
  const minY = Math.min(rect.y, rect.y + rect.h)
  const maxY = Math.max(rect.y, rect.y + rect.h)

  const out: SceneElement[] = []
  for (const el of scene.elements) {
    const b = el.bounds
    if (b.maxX < minX || b.minX > maxX || b.maxY < minY || b.minY > maxY) continue
    out.push(el)
  }
  return out
}

/** 把「屏幕像素容差」换算成世界单位（按当前缩放） */
export function worldTolerance(scene: Scene, options: HitTestOptions = {}): number {
  const px = options.tolerancePx ?? DEFAULT_HIT_TOLERANCE_PX
  const scale = scene.camera.scale > 0 ? scene.camera.scale : 1
  return px / scale
}
