/**
 * Canvas2D 渲染器：把 Scene 画到画布上。
 *
 * 性能要点（DESIGN.md §10.3）：
 *   - **批绘制**：样式相同的元素合并成一次 beginPath/fill/stroke，
 *     而不是每个元素一次 fill。1 万元素下这是最大的单点收益。
 *   - **DPR**：`canvas.width = cssWidth * devicePixelRatio`，
 *     由宿主（浏览器页）负责，这里只负责按 CSS 像素绘制。
 *   - **LOD**：由 Scene 决定每个元素画到什么精细度（§10.2）。
 *   - **增量渲染（脏区重绘）**：给出 `dirty` 矩形时只清、只画那一块，
 *     元素级变更（拖一个矩形、改个颜色）不必重画整屏（M5）。
 *   - **抗锯齿**：圆角连接 + 图像平滑（M5）。
 *
 * 本模块**不依赖浏览器全局对象**：只依赖一个结构化的 2D 上下文接口，
 * 因此既能在浏览器里用真 Canvas，也能在 Node 里用假上下文做单测。
 */
import type { LodTier } from './lod.js'
import type { Scene, SceneElement } from './scene.js'
import { applyWorldTransform } from './camera.js'
import { textFont, textLineHeight, textLines } from './text.js'

/**
 * 渲染器用到的 2D 上下文能力（真实 CanvasRenderingContext2D 满足这个结构）。
 * `ellipse` 标为可选——老浏览器/假上下文可能没有。
 *
 * M5 新增的可选能力（缺省即「不支持」，调用前一律判空）：
 *   - `clip` / `quadraticCurveTo`：脏区裁剪与路径平滑；
 *   - `drawImage`：离屏缓存层的位图搬运；
 *   - `lineJoin` / `lineCap` / `imageSmoothingEnabled`：抗锯齿。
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
  quadraticCurveTo?(cpx: number, cpy: number, x: number, y: number): void
  clip?(): void
  drawImage?(source: unknown, dx: number, dy: number): void
  drawImage?(
    source: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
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
  lineJoin?: string
  lineCap?: string
  imageSmoothingEnabled?: boolean
  imageSmoothingQuality?: string
}

/** 屏幕矩形（CSS 像素，相对画布左上角） */
export interface ScreenRect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * 世界→画布的变换覆盖（离屏缓存层用）。
 *
 * 默认用 `scene.camera`（相机左上角 = 画布左上角）；离屏缓存把同一批元素
 * 画进一张更大的离屏画布时，世界原点不是相机原点，必须显式覆盖。
 */
export interface TransformOverride {
  /** 画布左上角对应的世界坐标 */
  originX: number
  originY: number
  /** 像素 / 世界单位 */
  scale: number
}

export interface RenderOptions {
  /** 背景色；null 表示不填充背景（透明） */
  background?: string | null
  /** 是否先清空画布，默认 true */
  clear?: boolean
  /** 视口尺寸（CSS 像素），用于背景铺满 */
  canvasWidth?: number
  canvasHeight?: number
  /**
   * 脏区（屏幕 CSS 像素）。
   *
   * 给了就**只**清这一块、**只**画与这一块相交的元素 —— 元素级增量更新
   * 不必重画整屏（§10.3「脏区重绘」）。
   */
  dirty?: ScreenRect
  /**
   * 抗锯齿，默认 true。
   *
   * 做两件事：① 线段/路径用 round 连接（消除尖角处的锯齿）；
   * ② 打开图像平滑（离屏缓存缩放 blit 时不出现硬边）。
   */
  antialias?: boolean
  /**
   * 路径平滑（二次贝塞尔穿过折线中点），**默认 true**。
   *
   * 折线是「原始采样点」，直接连线会看到折角；平滑后更像手绘曲线。
   * 只对 `type === 'path'` 生效。
   *
   * ⚠️ v2.4 变更：**由「默认关」改为「默认开」**（与抗锯齿的口径对齐）。
   * 要拿原始折线（尖角）就**显式传 `smoothPaths: false`**，
   * 传 `undefined` / 不传 = 平滑。
   */
  smoothPaths?: boolean
  /** 覆盖世界→画布变换（离屏缓存层用） */
  transform?: TransformOverride
}

export interface RenderStats {
  /** 本帧参与渲染的元素数（脏区模式下 = 实际画了的） */
  elements: number
  /** fill/stroke 调用次数（批绘制的收益就看这个） */
  drawCalls: number
  /** 文字绘制次数（文字无法批） */
  textCalls: number
  byLod: Record<LodTier, number>
  /** 渲染耗时（毫秒） */
  ms: number
  /** 是否走了脏区增量重绘 */
  dirty: boolean
  /** 因落在脏区之外而被跳过的元素数 */
  skipped: number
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
    const antialias = options.antialias !== false

    // 有效变换：默认跟随相机；离屏缓存层会覆盖成「离屏画布自己的原点」
    const originX = options.transform?.originX ?? scene.camera.x
    const originY = options.transform?.originY ?? scene.camera.y
    const scale = options.transform?.scale ?? scene.camera.scale

    let drawCalls = 0
    let textCalls = 0
    let skipped = 0

    // 抗锯齿：图像平滑（影响 drawImage 的缩放质量）+ 圆角连接
    if (antialias) {
      if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high'
    }

    const dirty = options.dirty
    if (dirty) {
      // 脏区重绘：只清这一块
      ctx.clearRect(dirty.x, dirty.y, dirty.w, dirty.h)
    } else {
      if (options.clear !== false) {
        ctx.clearRect(0, 0, options.canvasWidth ?? Infinity, options.canvasHeight ?? Infinity)
      }
    }
    if (options.background) {
      ctx.save()
      ctx.fillStyle = options.background
      if (dirty) {
        // 脏区模式：背景只补这一块，别把整屏重铺一遍
        ctx.fillRect(dirty.x, dirty.y, dirty.w, dirty.h)
      } else {
        ctx.fillRect(0, 0, options.canvasWidth ?? 0, options.canvasHeight ?? 0)
      }
      ctx.restore()
    }

    // 脏区对应的世界矩形（用于筛掉不相交的元素）
    let worldDirty: { minX: number; minY: number; maxX: number; maxY: number } | null = null
    if (dirty) {
      worldDirty = {
        minX: originX + dirty.x / scale,
        minY: originY + dirty.y / scale,
        maxX: originX + (dirty.x + dirty.w) / scale,
        maxY: originY + (dirty.y + dirty.h) / scale,
      }
    }

    // 可见元素：脏区模式下按包围盒过滤
    const visible: SceneElement[] = []
    for (const el of scene.elements) {
      if (worldDirty) {
        const b = el.bounds
        if (
          b.maxX < worldDirty.minX ||
          b.minX > worldDirty.maxX ||
          b.maxY < worldDirty.minY ||
          b.minY > worldDirty.maxY
        ) {
          skipped += 1
          continue
        }
      }
      visible.push(el)
    }

    // 脏区裁剪（在**画布空间**裁，随后再切世界变换）
    if (dirty && ctx.clip) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(dirty.x, dirty.y, dirty.w, dirty.h)
      ctx.clip()
    }

    // 世界坐标 → 画布坐标：整体平移 + 缩放一次，后续都用世界坐标画
    // ⚠️ 走 camera 层的 `applyWorldTransform`（与页面覆盖层同一套变换），
    //    免得「元素」与「预览框 / 手柄」各画各的。
    ctx.save()
    applyWorldTransform(ctx, originX, originY, scale)

    // 批绘制：同样式分组，一次 fill/stroke 画一堆
    const groups = new Map<string, SceneElement[]>()
    for (const el of visible) {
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
      if (antialias) {
        if ('lineJoin' in ctx) ctx.lineJoin = 'round'
        if ('lineCap' in ctx) ctx.lineCap = 'round'
      }
      if (style?.dash && ctx.setLineDash) ctx.setLineDash(style.dash)
      if (tier === 'full') {
        ctx.shadowColor = 'rgba(0,0,0,0.25)'
        ctx.shadowBlur = 4
        ctx.shadowOffsetX = 1
        ctx.shadowOffsetY = 1
      }

      // 填充与描边分两趟：填充色不同时不能混在一批。
      //
      // ⚠️ **文字不进这两批**（M13）：文字由下面的「文字单独画」循环负责。
      //    若让 text 落到 appendShape 的 default 分支，它会被 ctx.rect 描成
      //    一个矩形框 —— 每个字都带着一个与内容无关的方框，
      //    且框比字小 → 视觉上就是「文字溢出方框」。
      const fillable = bucket.filter(
        (el) => el.type !== 'line' && el.type !== 'path' && el.type !== 'text',
      )
      if (fillable.length > 0) {
        ctx.beginPath()
        for (const el of fillable) this.appendShape(el, scale, options.smoothPaths !== false)
        ctx.fill()
        drawCalls += 1
      }

      const strokeable = bucket.filter((el) => el.type !== 'text')
      if (strokeable.length > 0) {
        ctx.beginPath()
        for (const el of strokeable) this.appendShape(el, scale, options.smoothPaths !== false)
        ctx.stroke()
        drawCalls += 1
      }

      ctx.restore()
      void key
    }

    // 文字单独画（无法批）。
    //
    // ⚠️ 多行（M13）：文本里的换行符拆成多行，逐行下移 **行距**（字号 × 1.4）。
    //    元素的高由写入方按同一口径算好（见 text.ts 的 measureTextBox），
    //    所以画出来的字与元素的包围盒是吻合的。
    for (const el of visible) {
      if (el.lod !== 'full' && el.lod !== 'simple') continue
      if (!el.text) continue
      const style = el.style
      ctx.save()
      ctx.globalAlpha = style?.opacity ?? DEFAULT_STYLE.opacity
      ctx.fillStyle = style?.stroke ?? DEFAULT_STYLE.stroke
      ctx.font = textFont(style)
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      const lineH = textLineHeight(style)
      const lines = textLines(el.text)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (!line) continue
        ctx.fillText(line, el.x, el.y + i * lineH)
        textCalls += 1
      }
      ctx.restore()
    }

    ctx.restore()

    if (dirty && ctx.clip) ctx.restore()

    return {
      elements: visible.length,
      drawCalls,
      textCalls,
      byLod: { ...scene.stats.byLod },
      ms: nowMs() - started,
      dirty: Boolean(dirty),
      skipped,
    }
  }

  /** 把元素的几何追加到当前路径（世界坐标） */
  private appendShape(el: SceneElement, scale: number, smoothPaths: boolean): void {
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
        const rx = Math.abs(el.w / 2)
        const ry = Math.abs(el.h / 2)
        if (ctx.ellipse) {
          // ⚠️ 必须先 moveTo 到椭圆**自己的起点**（M13）。
          //    批绘制把同样式元素合进同一个 path：上一个元素若是矩形，
          //    rect() 会把「当前点」留在矩形角上；随后的 ellipse() 会从当前点
          //    拉一条直线到椭圆起点 —— 于是椭圆看起来「链」在前一个矩形上
          //    （真 Chrome 实测：连线段上有像素，moveTo 后归零）。
          //    moveTo 开一条新子路径，当前点就落在椭圆起点，连线长度为零。
          ctx.moveTo(cx + rx, cy)
          ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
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
          if (smoothPaths && ctx.quadraticCurveTo && pts.length >= 6) {
            // 二次贝塞尔穿过相邻点的中点：折线被抹平成平滑曲线
            for (let i = 2; i + 1 < pts.length; i += 2) {
              const x0 = pts[i]!
              const y0 = pts[i + 1]!
              const x1 = i + 3 < pts.length ? pts[i + 2]! : x0
              const y1 = i + 3 < pts.length ? pts[i + 3]! : y0
              const mx = (x0 + x1) / 2
              const my = (y0 + y1) / 2
              ctx.quadraticCurveTo(x0, y0, mx, my)
            }
          } else {
            for (let i = 2; i + 1 < pts.length; i += 2) {
              ctx.lineTo(pts[i]!, pts[i + 1]!)
            }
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
