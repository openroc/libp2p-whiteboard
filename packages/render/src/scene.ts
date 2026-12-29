/**
 * 渲染场景构建：Y.Doc + 空间索引 → 一帧要画的东西。
 *
 * 这一层是**纯逻辑**（不碰 Canvas），所以可以在 Node 里直接单测：
 * 剔除数量、LOD 分级、样式解析、文本/路径数据提取都能离线验证。
 *
 * 数据流：
 *   Y.Doc ──attachElementIndex──▶ SpatialIndex
 *      │                              │
 *      │                       index.search(视口外扩)
 *      │                              ▼
 *      └──────────────▶ buildScene() ──▶ SceneElement[] ──▶ 渲染器
 *
 * 设计依据：docs/DESIGN.md §10.1 / §10.2。
 */
import * as Y from 'yjs'
import {
  elementsMap,
  stylesMap,
  readElement,
  readStyle,
  elementBounds,
  boxesIntersect,
  type Box,
  type ElementType,
  type SpatialIndex,
  type Style,
} from '@libp2p-whiteboard/core'
import { expandViewport, viewportOf, viewportToRect, type Camera, type Viewport } from './camera.js'
import { DEFAULT_LOD_THRESHOLDS, lodForScale, type LodThresholds, type LodTier } from './lod.js'

/** 一帧里要画的单个元素（已经算好屏幕无关的数据） */
export interface SceneElement {
  id: string
  type: ElementType
  /** 元素自身的 x/y/w/h（未旋转） */
  x: number
  y: number
  w: number
  h: number
  rotation: number
  z: number
  /** 含旋转的世界包围盒（AABB） */
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** 样式（styleId 在 styles 表里找不到时为 null，渲染层回退默认值） */
  style: Style | null
  /** 该元素当前应使用的绘制精细度 */
  lod: LodTier
  /** 文本内容（type === 'text' 才有） */
  text: string | null
  /** 路径点（type === 'path' 才有，扁平 [x0,y0,x1,y1,...]） */
  points: number[] | null
}

export interface SceneStats {
  /**
   * doc 里活元素总数。
   *
   * ⚠️ 这是**惰性**的：按需计算，且有索引时走 `index.size`（O(1)）。
   * 早期实现每帧无条件 `countLive(doc)` 全表遍历，1 万元素下这一项就占掉
   * 大半帧时间（实测 11.9ms / 帧，见 tools/smoke/m2-perf-smoke.mjs），
   * 而渲染逻辑本身根本不需要这个数——它是给调试面板看的统计值。
   */
  readonly total: number
  /** 本帧可见（通过视口剔除）的元素数 */
  visible: number
  /** 各 LOD 层级的可见元素数 */
  byLod: Record<LodTier, number>
}

export interface Scene {
  camera: Camera
  viewport: Viewport
  /** 实际用于剔除的视口（外扩过） */
  cullViewport: Viewport
  elements: SceneElement[]
  stats: SceneStats
}

export interface SceneOptions {
  /** 视口外扩比例（§10.1 建议 0.25 = 1/4 屏） */
  marginRatio?: number
  /** LOD 阈值 */
  thresholds?: LodThresholds
}

/**
 * 构建一帧的场景。
 *
 * @param index 空间索引；为 null 时退化为「全量遍历 doc」（没有索引也能渲染，只是没有剔除收益）
 */
export function buildScene(
  doc: Y.Doc,
  index: SpatialIndex | null,
  camera: Camera,
  canvasWidth: number,
  canvasHeight: number,
  options: SceneOptions = {},
): Scene {
  const marginRatio = options.marginRatio ?? 0.25
  const thresholds = options.thresholds ?? DEFAULT_LOD_THRESHOLDS
  const viewport = viewportOf(camera, canvasWidth, canvasHeight)
  const cullViewport = expandViewport(viewport, marginRatio)

  const elementsMapRef = elementsMap(doc)
  const lod = lodForScale(camera.scale, thresholds)

  // 样式缓存：同一个 styleId 会被大量元素引用，逐个查表会重复读 Y.Map
  const styleCache = new Map<string, Style | null>()

  const readStyleCached = (styleId: string): Style | null => {
    if (!styleId) return null
    if (styleCache.has(styleId)) return styleCache.get(styleId) ?? null
    const ystyle = stylesMap(doc).get(styleId)
    const style = ystyle ? readStyle(ystyle) : null
    styleCache.set(styleId, style)
    return style
  }

  // 候选元素 id：走索引就只取视口内的；没有索引时全量遍历，**但仍要按包围盒剔除**
  // （退化的是「没有 R-Tree 的加速」，不是「不剔除」——否则可见集合会与索引路径不一致）。
  const cullBox: Box = {
    minX: cullViewport.x,
    minY: cullViewport.y,
    maxX: cullViewport.x + cullViewport.width,
    maxY: cullViewport.y + cullViewport.height,
  }
  let candidates: { id: string; ymap: Y.Map<unknown>; element: ReturnType<typeof readElement> }[]
  if (index) {
    candidates = index
      .search(viewportToRect(cullViewport))
      .map((item) => {
        const ymap = elementsMapRef.get(item.id) as Y.Map<unknown>
        return { id: item.id, ymap, element: readElement(ymap) }
      })
  } else {
    candidates = []
    for (const [id, ymap] of elementsMapRef.entries()) {
      const element = readElement(ymap)
      if (!element || element.deleted) continue
      if (!boxesIntersect(elementBounds(element), cullBox)) continue
      candidates.push({ id, ymap, element })
    }
  }

  const elements: SceneElement[] = []
  const byLod: Record<LodTier, number> = { full: 0, simple: 0, outline: 0, point: 0 }

  for (const { id, ymap, element } of candidates) {
    if (!element) continue
    if (element.deleted) continue

    const rawText = ymap.get('text')
    const rawPoints = ymap.get('points')
    const text = rawText instanceof Y.Text ? rawText.toString() : null
    const points = rawPoints instanceof Y.Array ? (rawPoints.toArray() as number[]) : null

    elements.push({
      id: element.id,
      type: element.type,
      x: element.x,
      y: element.y,
      w: element.w,
      h: element.h,
      rotation: element.rotation,
      z: element.z,
      bounds: elementBounds(element),
      style: readStyleCached(element.styleId),
      lod,
      text,
      points,
    })
    byLod[lod] += 1
  }

  // 绘制顺序 = z 升序（先画的在下）；同 z 按 id 保证稳定
  elements.sort((a, b) => (a.z - b.z) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // total 惰性求值：有索引时索引里装的**就是**全部活元素（墓碑不进索引），
  // 直接用 index.size，O(1)；没索引时退化为遍历计数（该路径本来就是 O(n)）。
  let totalCache = -1

  return {
    camera,
    viewport,
    cullViewport,
    elements,
    stats: {
      get total(): number {
        if (totalCache < 0) totalCache = index ? index.size : countLive(doc)
        return totalCache
      },
      visible: elements.length,
      byLod,
    },
  }
}

/** 统计 doc 里的活元素数（墓碑不算） */
export function countLive(doc: Y.Doc): number {
  let n = 0
  for (const [, ymap] of elementsMap(doc).entries()) {
    const element = readElement(ymap)
    if (element && !element.deleted) n += 1
  }
  return n
}
