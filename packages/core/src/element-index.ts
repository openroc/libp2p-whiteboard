/**
 * 元素 → 空间索引的接线（v1.7 新增）。
 *
 * 为什么需要这一层：`SpatialIndex` 本身只是个数据结构，之前**全仓库没有任何地方
 * 往里写数据**——渲染层要按视口剔除元素，就必须有一条「doc 变化 → 索引变化」的通路。
 *
 * 监听点有两处，缺一不可：
 *   1. `elements` 顶层 map：元素**新增 / 删除**（keysChanged）；
 *   2. 每个元素的子 map：元素**自身字段**变化（x/y/w/h/z/deleted）。
 *      子 map 的字段变化**不会**冒泡到顶层 map 的 observe，所以必须逐元素挂监听。
 *
 * 墓碑（deleted=true）的元素要从索引里移除——渲染层只画活元素。
 */
import * as Y from 'yjs'
import { elementsMap, readElement } from './schema.js'
import { SpatialIndex, type Rect } from './spatial-index.js'
import { boxToRect, elementBounds } from './geometry.js'

export interface ElementIndexHandle {
  /** 当前索引中的元素数 */
  readonly size: number
  /** 解除所有监听（doc 销毁前调用） */
  dispose(): void
}

/** 元素 id → 空间项；便于外部直接查询单个元素 */
export type ElementIndexLookup = (id: string) => SpatialIndex | undefined

/**
 * 把 doc 的元素表接到空间索引上。
 *
 * @param doc 协作文档
 * @param index 目标空间索引（会被就地更新）
 * @returns 句柄：调用 dispose() 解除监听
 */
export function attachElementIndex(doc: Y.Doc, index: SpatialIndex): ElementIndexHandle {
  const map = elementsMap(doc)
  /** id → 该元素子 map 上的 observer（用于精确 unobserve） */
  const watchers = new Map<string, (event: Y.YMapEvent<unknown>, tr: Y.Transaction) => void>()

  const reindex = (id: string): void => {
    const ymap = map.get(id)
    if (!ymap) {
      // 元素被从表里删掉了
      index.remove(id)
      return
    }
    const element = readElement(ymap)
    if (!element || element.deleted) {
      // 墓碑：不进渲染索引
      index.remove(id)
      return
    }
    index.upsert(
      id,
      // ⚠️ 必须用**含旋转**的包围盒：只按 x/y/w/h 建盒的话，
      // 旋转过的元素可能「已经在视口里、但原始矩形还在视口外」→ 被剔除 → 漏画。
      boxToRect(elementBounds(element)),
      element.z,
    )
  }

  const watch = (id: string): void => {
    if (watchers.has(id)) return
    const ymap = map.get(id)
    if (!ymap) return
    const onChange = (): void => reindex(id)
    watchers.set(id, onChange)
    ymap.observe(onChange)
  }

  // 全量同步一次（doc 里已有的元素）
  for (const id of map.keys()) {
    watch(id)
    reindex(id)
  }

  // 注意泛型：elements 顶层 map 的值类型是 Y.Map<unknown>，
  // 所以事件类型是 YMapEvent<Y.Map<unknown>>（不是 YMapEvent<unknown>）。
  const onMapChange = (event: Y.YMapEvent<Y.Map<unknown>>): void => {
    for (const id of event.keysChanged) {
      watch(id)
      reindex(id)
    }
  }
  map.observe(onMapChange)

  return {
    get size() {
      return index.size
    },
    dispose(): void {
      map.unobserve(onMapChange)
      for (const [id, fn] of watchers) {
        const ymap = map.get(id)
        if (ymap) ymap.unobserve(fn)
      }
      watchers.clear()
    },
  }
}

/** 把 doc 的元素表一次性算成空间条目（用于不需要增量的场景，如重建索引） */
export function collectSpatialEntries(doc: Y.Doc): { id: string; rect: Rect; z: number }[] {
  const map = elementsMap(doc)
  const out: { id: string; rect: Rect; z: number }[] = []
  for (const [id, ymap] of map.entries()) {
    const element = readElement(ymap)
    if (!element || element.deleted) continue
    out.push({
      id,
      rect: boxToRect(elementBounds(element)),
      z: element.z,
    })
  }
  return out
}
