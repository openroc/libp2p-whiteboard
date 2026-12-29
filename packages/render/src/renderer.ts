/**
 * Canvas2D 渲染器：把 Scene 画到画布上。
 *
 * 性能要点（DESIGN.md §10.3）：
 *   - **批绘制**：样式相同的元素合并成一次 beginPath/fill/stroke，
 *     而不是每个元素一次 fill。1 万元素下这是最大的单点收益。
 *   - **DPR**：`canvas.width = cssWidth * devicePixelRatio`，
 *     由宿主（浏览器页）负责，这里只负责按 CSS 像素绘制。
 *   - **LOD**：由 Scene 决定每个元素画到什么精细度（§10.2）。
 *
 * 本模块**不依赖浏览器全局对象**：只依赖一个结构化的 2D 上下文接口，
 * 因此既能在浏览器里用真 Canvas，也能在 Node 里用假上下文做单测。
 */
import type { LodTier } from './lod.js'
import type { Scene, SceneElement } from './scene.js'

/**
 * 渲染器用到的 2D 上下文能力（真实 CanvasRenderingContext2D 满足这个结构）。
 * `ellipse` 标为可选——老浏览器/假上下文可能没有。
 */
export interface Canvas2DLike {
  save(): void
  restore(): void
  translate(x: number, y: number): void
  scale(x: number, y: number): void
  rotate(angle: number): void
  beginPath(): void
  closePath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  rect(x: number, y: number, w: number, h: number): void
  ellipse?(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
  ): void
  arc?(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void
  fill(): void
  stroke(): void
  fillRect(x: number, y: number, w: number, h: number): void
  fillText(text: string, x: number, y: number): void
  measureText(text: string): { width: number }
  setLineDash?(segments: number[]): void
  clearRect(x: number, y: number, w: number, h: number): void
  globalAlpha: number
  fillStyle: unknown
  strokeStyle: unknown
  lineWidth: number
  font: string
  textAlign: string
  textBaseline: string
  shadowColor: string
  shadowBlur: number
  shadowOffsetX: number
  shadowOffsetY: number
}

export interface RenderOptions {
  /** 背景色；null 表示不填充背景（透明） */
  background?: string | null
  /** 是否先清空画布，默认 true */
  clear?: boolean
  /** 视口尺寸（CSS 像素），用于背景铺满 */
  canvasWidth?: number
  canvasHeight?: number
}

export interface RenderStats {
  /** 本帧绘制的元素数 */
  elements: number
  /** fill/stroke 调用次数（批绘制的收益就看这个） */
  drawCalls: number
  /** 文字绘制次数（文字无法批） */
  textCalls: number
  byLod: Record<LodTier, number>
  /** 渲染耗时（毫秒） */
  ms: number
}

const DEFAULT_STYLE = {
  stroke: '#111111',
  fill: 'transparent',
  strokeWidth: 1,
  opacity: 1,
}

/** 样式分组键：同键的元素可以合并成一次 fill/stroke */
function styleKey(el: SceneElement): string {
  const s = el.style
  return [
    el.lod,
    s?.stroke ?? DEFAULT_STYLE.stroke,
    s?.fill ?? DEFAULT_STYLE.fill,
    s?.strokeWidth ?? DEFAULT_STYLE.strokeWidth,
    s?.opacity ?? DEFAULT_STYLE.opacity,
    s?.dash ? s.dash.join(',') : '',
  ].join('|')
}

export class WhiteboardRenderer {
  private readonly ctx: Canvas2DLike

  constructor(ctx: Canvas2DLike) {
    this.ctx = ctx
  }

  /** 画一帧 */
  render(scene: Scene, options: RenderOptions = {}): RenderStats {
    const started = nowMs()
    const ctx = this.ctx
    const scale = scene.camera.scale
    let drawCalls = 0
    let textCalls = 0

    if (options.clear !== false) {
      ctx.clearRect(0, 0, options.canvasWidth ?? Infinity, options.canvasHeight ?? Infinity)
    }
    if (options.background) {
      ctx.save()
      ctx.fillStyle = options.background
      ctx.fillRect(0, 0, options.canvasWidth ?? 0, options.canvasHeight ?? 0)
      ctx.restore()
    }

    // 世界坐标 → 屏幕坐标：整体平移 + 缩放一次，后续都用世界坐标画
    ctx.save()
    ctx.translate(-scene.camera.x * scale, -scene.camera.y * scale)
    ctx.scale(scale, scale)

    // 批绘制：同样式分组，一次 fill/stroke 画一堆
    const groups = new Map<string, SceneElement[]>()
    for (const el of scene.elements) {
      const key = styleKey(el)
      const bucket = groups.get(key)
      if (bucket) bucket.push(el)
      else groups.set(key, [el])
    }

    for (const [key, bucket] of groups) {
      const sample = bucket[0]!
      const style = sample.style
      const tier = sample.lod

      // point 层：不描边不填充，只画一个小点（密度热图的廉价版本）
      if (tier === 'point') {
        ctx.save()
        ctx.fillStyle = style?.stroke ?? DEFAULT_STYLE.stroke
        ctx.globalAlpha = style?.opacity ?? DEFAULT_STYLE.opacity
        for (const el of bucket) {
          ctx.fillRect(el.x - 1 / scale, el.y - 1 / scale, 2 / scale, 2 / scale)
        }
        ctx.restore()
        drawCalls += bucket.length
        continue
      }

      ctx.save()
      ctx.globalAlpha = style?.opacity ?? DEFAULT_STYLE.opacity
      ctx.strokeStyle = style?.stroke ?? DEFAULT_STYLE.stroke
      ctx.fillStyle = style?.fill ?? DEFAULT_STYLE.fill
      ctx.lineWidth = style?.strokeWidth ?? DEFAULT_STYLE.strokeWidth
      if (style?.dash && ctx.setLineDash) ctx.setLineDash(style.dash)
      if (tier === 'full') {
        ctx.shadowColor = 'rgba(0,0,0,0.25)'
        ctx.shadowBlur = 4
        ctx.shadowOffsetX = 1
        ctx.shadowOffsetY = 1
      }

      // 填充与描边分两趟：填充色不同时不能混在一批
      const fillable = bucket.filter((el) => el.type !== 'line' && el.type !== 'path')
      if (fillable.length > 0) {
        ctx.beginPath()
        for (const el of fillable) this.appendShape(el, scale)
        ctx.fill()
        drawCalls += 1
      }

      ctx.beginPath()
      for (const el of bucket) this.appendShape(el, scale)
      ctx.stroke()
      drawCalls += 1

      ctx.restore()
      void key
    }

    // 文字单独画（无法批）
    for (const el of scene.elements) {
      if (el.lod !== 'full' && el.lod !== 'simple') continue
      if (!el.text) continue
      const style = el.style
      ctx.save()
      ctx.globalAlpha = style?.opacity ?? DEFAULT_STYLE.opacity
      ctx.fillStyle = style?.stroke ?? DEFAULT_STYLE.stroke
      const fontSize = style?.fontSize ?? 14
      ctx.font = `${fontSize}px ${style?.fontFamily ?? 'sans-serif'}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillText(el.text, el.x, el.y)
      ctx.restore()
      textCalls += 1
    }

    ctx.restore()

    return {
      elements: scene.elements.length,
      drawCalls,
      textCalls,
      byLod: { ...scene.stats.byLod },
      ms: nowMs() - started,
    }
  }

  /** 把元素的几何追加到当前路径（世界坐标） */
  private appendShape(el: SceneElement, scale: number): void {
    const ctx = this.ctx
    const rotated = el.rotation !== 0
    if (rotated) {
      // 绕中心旋转：单独设变换（旋转元素通常不多，不参与批绘制的合并路径）
      ctx.save()
      ctx.translate(el.x + el.w / 2, el.y + el.h / 2)
      ctx.rotate(el.rotation)
      ctx.translate(-(el.x + el.w / 2), -(el.y + el.h / 2))
    }

    switch (el.type) {
      case 'ellipse': {
        const cx = el.x + el.w / 2
        const cy = el.y + el.h / 2
        if (ctx.ellipse) {
          ctx.ellipse(cx, cy, Math.abs(el.w / 2), Math.abs(el.h / 2), 0, 0, Math.PI * 2)
        } else {
          ctx.rect(el.x, el.y, el.w, el.h)
        }
        break
      }
      case 'line': {
        ctx.moveTo(el.x, el.y)
        ctx.lineTo(el.x + el.w, el.y + el.h)
        break
      }
      case 'path': {
        const pts = el.points
        if (pts && pts.length >= 4) {
          ctx.moveTo(pts[0]!, pts[1]!)
          for (let i = 2; i + 1 < pts.length; i += 2) {
            ctx.lineTo(pts[i]!, pts[i + 1]!)
          }
        }
        break
      }
      default: {
        ctx.rect(el.x, el.y, el.w, el.h)
        break
      }
    }

    if (rotated) ctx.restore()
    void scale
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}
