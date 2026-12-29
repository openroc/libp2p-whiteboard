/**
 * 离屏缓存层（§10.3「离屏缓存：静态内容层渲染到 OffscreenCanvas，相机移动时位图 blit」）。
 *
 * 做法：
 *   1. 维护一张**比视口大**（外扩 marginRatio）的离屏画布，它覆盖的世界区域
 *      记作 cache rect；
 *   2. 相机在 cache rect 内移动时，**不重画**，直接把离屏位图按偏移 blit 到主画布；
 *   3. 相机移出 cache rect（或缩放变了）才重建离屏画布。
 *
 * 为什么外扩而不是「刚好等于视口」：
 *   刚好等于视口时，任何一次平移都会让边缘内容失效 → 每帧都要重建，
 *   缓存就退化成了「多画一遍」。外扩 25%（与 §10.1 的剔除外扩一致）后，
 *   连续平移在缓存耗尽前都是纯 blit。
 *
 * 与 DPR 的关系：
 *   离屏画布按 `scale * dpr` 像素/世界单位渲染，主画布按 `scale` CSS 像素/世界单位
 *   绘制，两者密度必须一致，否则高���屏上会糊。所以缓存画布的放大倍数里要带 dpr。
 *
 * 本模块不直接引用 `OffscreenCanvas` / `document` 全局对象：
 * 画布由调用方通过 `createCanvas` 工厂提供（浏览器里传 OffscreenCanvas，
 * Node 测试里传假画布），因此可以离线单测。
 */
import type { Camera } from './camera.js'
import type { Scene } from './scene.js'
import { WhiteboardRenderer, type Canvas2DLike, type RenderOptions, type RenderStats } from './renderer.js'

/** 离屏画布（OffscreenCanvas 与 <canvas> 都满足） */
export interface OffscreenCanvasLike {
  width: number
  height: number
  getContext(contextId: '2d'): Canvas2DLike | null
}

export interface OffscreenLayerOptions {
  /**
   * 创建离屏画布的工厂。
   *
   * 不传时用浏览器原生 `OffscreenCanvas`（若存在），退化到 `document.createElement('canvas')`；
   * 两者都不可用时抛错（Node 里必须自己传工厂）。
   */
  createCanvas?: (width: number, height: number) => OffscreenCanvasLike
  /** 设备像素比，默认 1 */
  devicePixelRatio?: number
  /** 缓存视口外扩比例，默认 0.25（与 §10.1 剔除外扩一致） */
  marginRatio?: number
}

export interface OffscreenRenderStats extends RenderStats {
  /** 本帧是否走了位图搬运（true）而不是重建（false） */
  blitted: boolean
  /** 累计重建次数 */
  rebuilds: number
  /** 累计位图搬运次数 */
  blits: number
  /** 累计真正画进离屏画布的元素数（重建/脏区更新时） */
  redrawnElements: number
}

interface CacheState {
  /** 缓存覆盖的世界区域左上角 */
  originX: number
  originY: number
  /** 缓存覆盖的世界区域尺寸 */
  worldW: number
  worldH: number
  /** 相机缩放（变了就必须重建） */
  scale: number
  /** 缓存画布 */
  canvas: OffscreenCanvasLike
  /** 缓存上下文 */
  ctx: Canvas2DLike
  /** 缓存画布像素尺寸 */
  pxW: number
  pxH: number
  /** 像素 / 世界单位（含 dpr） */
  cacheScale: number
}

export class OffscreenLayer {
  private readonly target: Canvas2DLike
  private readonly createCanvas: (width: number, height: number) => OffscreenCanvasLike
  private readonly dpr: number
  private readonly marginRatio: number
  private cache: CacheState | null = null
  private rebuilds = 0
  private blits = 0
  private redrawnElements = 0

  constructor(target: Canvas2DLike, options: OffscreenLayerOptions = {}) {
    this.target = target
    this.dpr = options.devicePixelRatio ?? 1
    this.marginRatio = options.marginRatio ?? 0.25
    this.createCanvas = options.createCanvas ?? defaultCreateCanvas
  }

  /** 丢弃缓存（内容大改或窗口尺寸变化时调用） */
  invalidate(): void {
    this.cache = null
  }

  /** 当前缓存统计 */
  get stats(): { rebuilds: number; blits: number; redrawnElements: number; cached: boolean } {
    return {
      rebuilds: this.rebuilds,
      blits: this.blits,
      redrawnElements: this.redrawnElements,
      cached: this.cache !== null,
    }
  }

  render(scene: Scene, options: RenderOptions = {}): OffscreenRenderStats {
    const width = options.canvasWidth ?? 0
    const height = options.canvasHeight ?? 0
    const camera: Camera = scene.camera
    const scale = camera.scale > 0 ? camera.scale : 1

    // 可见世界区域
    const visX = camera.x
    const visY = camera.y
    const visW = width / scale
    const visH = height / scale

    // 缓存世界区域（外扩）
    const marginX = visW * this.marginRatio
    const marginY = visH * this.marginRatio
    const originX = visX - marginX
    const originY = visY - marginY
    const worldW = visW + marginX * 2
    const worldH = visH + marginY * 2
    const cacheScale = scale * this.dpr

    const cache = this.cache
    // 复用条件：当前**可见区域**必须完整落在缓存区域里。
    //
    // ⚠️ 这里判定的是「可见区域」而不是「外扩后的区域」——
    //   缓存区域本身就是建缓存时按外扩比例画出来的（比可见区域大一圈），
    //   而缓存里的内容也正是那一圈的范围。用外扩区域去判定的话，
    //   相机每平移 1px，外扩边界就会越过缓存边界 → **每次平移都重建**，
    //   缓存直接退化（这是实测踩到的坑）。
    const reusable =
      cache !== null &&
      cache.scale === scale &&
      visX >= cache.originX - 1e-9 &&
      visY >= cache.originY - 1e-9 &&
      visX + visW <= cache.originX + cache.worldW + 1e-9 &&
      visY + visH <= cache.originY + cache.worldH + 1e-9

    let stats: RenderStats
    let blitted = false
    let active: CacheState

    if (!reusable || !cache) {
      // 重建：整张缓存画布重画一遍
      const state = this.ensureCache(cacheScale, worldW, worldH)
      state.originX = originX
      state.originY = originY
      state.worldW = worldW
      state.worldH = worldH
      state.scale = scale
      state.cacheScale = cacheScale

      const renderer = new WhiteboardRenderer(state.ctx)
      stats = renderer.render(scene, {
        ...options,
        // ⚠️ 缓存画布比视口大（外扩过），清理/铺底必须按**缓存画布尺寸**，
        //    否则外扩区域会残留上一次的像素（重建时看起来像"擦不干净"）。
        canvasWidth: state.pxW,
        canvasHeight: state.pxH,
        dirty: undefined,
        transform: { originX, originY, scale: cacheScale },
      })
      this.redrawnElements += stats.elements
      this.rebuilds += 1
      this.cache = state
      active = state
    } else {
      if (!cache) throw new Error('离屏缓存状态丢失')
      // 复用：只把脏区画进缓存
      if (options.dirty) {
        const dirty = options.dirty
        // 屏幕脏区 → 世界区域
        const wx = camera.x + dirty.x / scale
        const wy = camera.y + dirty.y / scale
        const ww = dirty.w / scale
        const wh = dirty.h / scale
        // 世界区域 → 缓存画布像素
        const sx = (wx - cache.originX) * cacheScale
        const sy = (wy - cache.originY) * cacheScale
        const sw = ww * cacheScale
        const sh = wh * cacheScale

        const renderer = new WhiteboardRenderer(cache.ctx)
        stats = renderer.render(scene, {
          ...options,
          dirty: { x: sx, y: sy, w: sw, h: sh },
          transform: { originX: cache.originX, originY: cache.originY, scale: cacheScale },
        })
        this.redrawnElements += stats.elements
      } else {
        // 没有脏区 = 内容没变，直接搬运
        stats = {
          elements: scene.elements.length,
          drawCalls: 0,
          textCalls: 0,
          byLod: { ...scene.stats.byLod },
          ms: 0,
          dirty: false,
          skipped: 0,
        }
      }
      blitted = true
      this.blits += 1
      active = cache
    }

    // 位图搬运：缓存像素 → 主画布 CSS 像素
    this.blit(active, visX, visY, visW, visH, width, height)

    return {
      ...stats,
      blitted,
      rebuilds: this.rebuilds,
      blits: this.blits,
      redrawnElements: this.redrawnElements,
    }
  }

  /** 把缓存里对应可见区域的部分画到主画布 */
  private blit(
    cache: CacheState,
    visX: number,
    visY: number,
    visW: number,
    visH: number,
    destW: number,
    destH: number,
  ): void {
    const drawImage = this.target.drawImage
    if (!drawImage) {
      throw new Error('主画布上下文不支持 drawImage，无法使用离屏缓存层')
    }
    const sx = (visX - cache.originX) * cache.cacheScale
    const sy = (visY - cache.originY) * cache.cacheScale
    const sw = visW * cache.cacheScale
    const sh = visH * cache.cacheScale
    drawImage.call(
      this.target,
      cache.canvas,
      sx,
      sy,
      sw,
      sh,
      0,
      0,
      destW,
      destH,
    )
  }

  /** 取得（或按新尺寸重建）缓存画布 */
  private ensureCache(cacheScale: number, worldW: number, worldH: number): CacheState {
    const pxW = Math.max(1, Math.ceil(worldW * cacheScale))
    const pxH = Math.max(1, Math.ceil(worldH * cacheScale))
    const existing = this.cache
    if (
      existing &&
      existing.pxW === pxW &&
      existing.pxH === pxH &&
      existing.cacheScale === cacheScale
    ) {
      return existing
    }
    const canvas = this.createCanvas(pxW, pxH)
    canvas.width = pxW
    canvas.height = pxH
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('离屏画布拿不到 2D 上下文')
    return {
      originX: 0,
      originY: 0,
      worldW,
      worldH,
      scale: 0,
      canvas,
      ctx,
      pxW,
      pxH,
      cacheScale,
    }
  }
}

/** 默认工厂：优先 OffscreenCanvas，退化到 <canvas> */
function defaultCreateCanvas(width: number, height: number): OffscreenCanvasLike {
  const g = globalThis as unknown as {
    OffscreenCanvas?: new (w: number, h: number) => OffscreenCanvasLike
    document?: { createElement(tag: string): OffscreenCanvasLike }
  }
  if (typeof g.OffscreenCanvas === 'function') return new g.OffscreenCanvas(width, height)
  if (g.document && typeof g.document.createElement === 'function') {
    return g.document.createElement('canvas')
  }
  throw new Error('当前环境没有 OffscreenCanvas / document，请显式传入 createCanvas 工厂')
}
