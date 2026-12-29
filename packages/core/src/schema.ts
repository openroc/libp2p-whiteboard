/**
 * Y.Doc 数据模型。
 *
 * 设计依据：docs/DESIGN.md §6。粒度取舍要点：
 * - 元素整体作为一个 Y.Map value（内部字段为 Y.Map），拖拽一个矩形会产生几十次字段级更新，
 *   整体原子更新在字段级竞争下语义更稳；
 * - path 的 points 用**扁平 Y.Array<number>**（[x0,y0,x1,y1,...]），update 体积约为对象数组的 1/3；
 * - 文本用 Y.Text，支持字符级合并；
 * - 样式抽到独立的 styles 表，高频改属性不必重发整个元素；
 * - z 用分数索引，插入不需重排全表；
 * - 删除用墓碑，物理删除需要全体节点确认，v1 不做。
 */
import * as Y from 'yjs'

export type ElementType = 'rect' | 'ellipse' | 'line' | 'path' | 'text' | 'image' | 'group'

export interface Element {
  id: string
  type: ElementType
  /** 世界坐标，float64 */
  x: number
  y: number
  /** 包围盒宽高 */
  w: number
  h: number
  /** 弧度 */
  rotation: number
  /** 层级（分数索引） */
  z: number
  /** 指向 styles 表，避免每元素冗余样式 */
  styleId: string
  /** path 用：扁平点数组 */
  points?: Y.Array<number>
  /** text 用：可协同文本 */
  text?: Y.Text
  /** group 嵌套父元素 */
  parent?: string
  /** 应用层版本号，防乱序覆盖 */
  version: number
  createdAt: number
  updatedAt: number
  /** 墓碑标记 */
  deleted?: boolean
}

export interface Style {
  id: string
  stroke: string
  fill: string
  strokeWidth: number
  opacity: number
  fontSize?: number
  fontFamily?: string
  dash?: number[]
}

/** 顶层 Y.Doc 结构 */
export const DOC_MAPS = {
  META: 'meta',
  ELEMENTS: 'elements',
  STYLES: 'styles',
} as const

export const DOC_TEXT = {
  ANNOUNCEMENT: 'announcement',
} as const

export interface RoomMeta {
  title: string
  createdAt: number
  createdBy: string
}

export function createDoc(): Y.Doc {
  const doc = new Y.Doc()
  // 预先建好顶层容器，保证各端结构一致
  doc.getMap(DOC_MAPS.META)
  doc.getMap(DOC_MAPS.ELEMENTS)
  doc.getMap(DOC_MAPS.STYLES)
  doc.getText(DOC_TEXT.ANNOUNCEMENT)
  return doc
}

export function elementsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(DOC_MAPS.ELEMENTS) as Y.Map<Y.Map<unknown>>
}

export function stylesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(DOC_MAPS.STYLES) as Y.Map<Y.Map<unknown>>
}

export function metaMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap(DOC_MAPS.META)
}

/**
 * 把一个普通对象写进 elements 表（元素整体原子更新）。
 *
 * @param origin 事务的 origin（可选）。
 *   本地编辑请传 `LOCAL_ORIGIN`（见 undo.ts）—— UndoManager 只捕获
 *   `trackedOrigins` 里的 origin，不带 origin 的写入（默认 null）不会被撤销栈记录。
 *   不传时等价于 `null`，与历史行为一致。
 */
export function writeElement(doc: Y.Doc, element: Element, origin?: unknown): void {
  const map = elementsMap(doc)
  // ⚠️ 创建子 map 与写入字段必须在**同一个事务**里。
  // 若把 `map.set(element.id, ymap)` 放在事务外，Yjs 会把它当成一次独立提交，
  // 于是「元素结构」和「元素正文（如大段 text）」被拆成**两条独立的 update**：
  //   - 结构那条很小（几十字节），会被对端守卫正常放行；
  //   - 正文那条很大，会被体积上限拒绝。
  // 结果是对端留下一个**半截元素**（有 id 没内容），且守卫「拒绝了超大载荷」
  // 却在文档里留下了痕迹。实测 64 KiB 的 text 就是这样漏进去的。
  doc.transact(() => {
    let ymap = map.get(element.id)
    if (!ymap) {
      ymap = new Y.Map<unknown>()
      map.set(element.id, ymap)
    }
    ymap!.set('id', element.id)
    ymap!.set('type', element.type)
    ymap!.set('x', element.x)
    ymap!.set('y', element.y)
    ymap!.set('w', element.w)
    ymap!.set('h', element.h)
    ymap!.set('rotation', element.rotation)
    ymap!.set('z', element.z)
    ymap!.set('styleId', element.styleId)
    ymap!.set('version', element.version)
    ymap!.set('createdAt', element.createdAt)
    ymap!.set('updatedAt', element.updatedAt)
    if (element.parent !== undefined) ymap!.set('parent', element.parent)
    if (element.deleted !== undefined) ymap!.set('deleted', element.deleted)
    if (element.points) ymap!.set('points', element.points)
    if (element.text) ymap!.set('text', element.text)
  }, origin)
}

/** 读取一个样式子 map */
export function readStyle(ymap: Y.Map<unknown>): Style | null {
  const id = ymap.get('id')
  if (typeof id !== 'string') return null
  return {
    id,
    stroke: (ymap.get('stroke') as string) ?? '#000000',
    fill: (ymap.get('fill') as string) ?? 'transparent',
    strokeWidth: (ymap.get('strokeWidth') as number) ?? 1,
    opacity: (ymap.get('opacity') as number) ?? 1,
    ...(ymap.get('fontSize') !== undefined ? { fontSize: ymap.get('fontSize') as number } : {}),
    ...(ymap.get('fontFamily') !== undefined
      ? { fontFamily: ymap.get('fontFamily') as string }
      : {}),
    ...(ymap.get('dash') !== undefined ? { dash: ymap.get('dash') as number[] } : {}),
  }
}

/** 按 styleId 取样式；找不到返回 null（渲染层应回退到默认样式） */
export function styleOf(doc: Y.Doc, styleId: string): Style | null {
  if (!styleId) return null
  const ymap = stylesMap(doc).get(styleId)
  if (!ymap) return null
  return readStyle(ymap)
}

/** 读取元素（不含 points / text 的内部结构） */
export function readElement(ymap: Y.Map<unknown>): Element | null {
  const id = ymap.get('id')
  if (typeof id !== 'string') return null
  return {
    id,
    type: (ymap.get('type') as ElementType) ?? 'rect',
    x: (ymap.get('x') as number) ?? 0,
    y: (ymap.get('y') as number) ?? 0,
    w: (ymap.get('w') as number) ?? 0,
    h: (ymap.get('h') as number) ?? 0,
    rotation: (ymap.get('rotation') as number) ?? 0,
    z: (ymap.get('z') as number) ?? 0,
    styleId: (ymap.get('styleId') as string) ?? '',
    version: (ymap.get('version') as number) ?? 0,
    createdAt: (ymap.get('createdAt') as number) ?? 0,
    updatedAt: (ymap.get('updatedAt') as number) ?? 0,
    ...(ymap.get('parent') !== undefined ? { parent: ymap.get('parent') as string } : {}),
    ...(ymap.get('deleted') !== undefined ? { deleted: ymap.get('deleted') as boolean } : {}),
  }
}
