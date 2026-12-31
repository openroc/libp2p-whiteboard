/**
 * 相机与视口。
 *
 * 「无限画布」的「无限」不是坐标范围无限，而是**可见范围随相机移动**：
 * 世界坐标可以任意大，但每帧只处理当前视口（外扩一点余量）内的元素。
 *
 * 坐标系约定：
 *   - 世界坐标（world）：Y.Doc 里元素用的坐标，左上角为原点，y 向下为正。
 *   - 屏幕坐标（screen）：Canvas 像素，左上角为原点。
 *   - 相机 (x, y) 是**视口左上角**在世界坐标中的位置（不是中心）。
 *
 * 设计依据：docs/DESIGN.md §10.1。
 */
export interface Camera {
  /** 视口左上角在世界坐标中的位置 */
  x: number
  y: number
  /** 缩放倍率，1 = 1:1 */
  scale: number
}

export interface Viewport {
  /** 视口左上角在世界坐标中的位置 */
  x: number
  y: number
  width: number
  height: number
}

/** 缩放上下限：太小会糊成一片，太大会到浮点精度边界 */
export const MIN_SCALE = 0.02
export const MAX_SCALE = 64

export function createCamera(x = 0, y = 0, scale = 1): Camera {
  return { x, y, scale: clampScale(scale) }
}

export function clampScale(scale: number, min = MIN_SCALE, max = MAX_SCALE): number {
  if (!Number.isFinite(scale) || scale <= 0) return min
  return Math.min(max, Math.max(min, scale))
}

/** 由相机与画布尺寸算出世界坐标下的视口矩形（用于 R-Tree 查询） */
export function viewportOf(camera: Camera, canvasWidth: number, canvasHeight: number): Viewport {
  return {
    x: camera.x,
    y: camera.y,
    width: canvasWidth / camera.scale,
    height: canvasHeight / camera.scale,
  }
}

/** 世界坐标 → 屏幕坐标 */
export function worldToScreen(
  camera: Camera,
  point: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: (point.x - camera.x) * camera.scale,
    y: (point.y - camera.y) * camera.scale,
  }
}

/** 屏幕坐标 → 世界坐标 */
export function screenToWorld(
  camera: Camera,
  point: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: point.x / camera.scale + camera.x,
    y: point.y / camera.scale + camera.y,
  }
}

/** 最小 2D 上下文能力：世界→画布变换只需要平移与缩放 */
export interface TransformTarget {
  translate(x: number, y: number): void
  scale(x: number, y: number): void
}

/**
 * 把 2D 上下文切到**世界坐标系**（世界坐标 → 画布坐标）。
 *
 * 画布左上角对应世界坐标 (originX, originY)，`scale` 是「像素 / 世界单位」。
 *
 * ⚠️ **必须与 `WhiteboardRenderer.render` 内部用同一套变换**（渲染器自己也调它），
 *    否则「画元素」与「画覆盖层」（拖拽预览框 / 画笔轨迹 / 选中手柄）
 *    会**各画各的**：缩放或平移之后，覆盖层还留在屏幕坐标原处，
 *    看起来就是「虚线框位置不对、没跟着缩放平移走」（M14 实测过的坑）。
 */
export function applyWorldTransform(
  ctx: TransformTarget,
  originX: number,
  originY: number,
  scale: number,
): void {
  ctx.translate(-originX * scale, -originY * scale)
  ctx.scale(scale, scale)
}

/** 同上，但直接吃一个相机 */
export function applyCameraTransform(ctx: TransformTarget, camera: Camera): void {
  applyWorldTransform(ctx, camera.x, camera.y, camera.scale)
}

/**
 * 平移相机：`dx`/`dy` 是**屏幕像素**的拖动量（向右拖 → 视口左边界左移）。
 */
export function panCamera(camera: Camera, dx: number, dy: number): Camera {
  return {
    x: camera.x - dx / camera.scale,
    y: camera.y - dy / camera.scale,
    scale: camera.scale,
  }
}

/**
 * 以某个屏幕点为锚点缩放。
 *
 * 缩放时**锚点下的世界坐标必须保持不动**——否则滚轮缩放会「跳」，
 * 手感是渲染层最容易被投诉的点之一。
 */
export function zoomCameraAt(
  camera: Camera,
  screenPoint: { x: number; y: number },
  factor: number,
): Camera {
  const scale = clampScale(camera.scale * factor)
  if (scale === camera.scale) return camera
  const before = screenToWorld(camera, screenPoint)
  const x = before.x - screenPoint.x / scale
  const y = before.y - screenPoint.y / scale
  return { x, y, scale }
}

/**
 * 视口外扩。
 *
 * §10.1：视口外扩 1/4 屏，避免边缘元素在平移时反复进出集合
 * → 反复重绘 → 抖动。
 */
export function expandViewport(viewport: Viewport, marginRatio = 0.25): Viewport {
  const mx = viewport.width * marginRatio
  const my = viewport.height * marginRatio
  return {
    x: viewport.x - mx,
    y: viewport.y - my,
    width: viewport.width + mx * 2,
    height: viewport.height + my * 2,
  }
}

/** 视口 → R-Tree 查询用的 {x,y,w,h} */
export function viewportToRect(viewport: Viewport): { x: number; y: number; w: number; h: number } {
  return { x: viewport.x, y: viewport.y, w: viewport.width, h: viewport.height }
}
