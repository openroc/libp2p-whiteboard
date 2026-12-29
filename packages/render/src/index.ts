/**
 * @libp2p-whiteboard/render —— 渲染层（v1 为 Canvas2D）。
 *
 * 当前进度：仅有相机与视口计算的最小实现（DESIGN.md §10 的 M2 阶段尚未开始）。
 */
export interface Camera {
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

export function createCamera(x = 0, y = 0, scale = 1): Camera {
  return { x, y, scale }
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
