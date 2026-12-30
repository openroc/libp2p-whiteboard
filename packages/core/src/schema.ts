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
import { isValidElementId, validateElement, type ElementInvalidReason } from './validation.js'
import { evaluateBudget, DEFAULT_MAX_ELEMENT_COUNT, type ElementBudget } from './limits.js'
import { MAX_ELEMENT_COUNT } from './protocol/constants.js'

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
 * 元素计数缓存（**性能关键**，见下方长注释）。
 *
 * ## 为什么不能直接用 `map.size`
 *
 * yjs 的 `YMap.size` 不是 O(1) —— 它的实现是
 * `[...createMapIterator(this)].length`（**把整个 map 物化成数组再取长度**）：
 *
 * ```js
 * // node_modules/yjs/dist/yjs.cjs
 * get size () { return [...createMapIterator(this)].length }
 * ```
 *
 * 于是「每次写入前读一次 size」= **O(n) 每次**，
 * 铺 1 万个元素就是 **O(n²)**：
 *
 * - 实测（v2.7，M6 第一轮）：同样的 1 万元素文档，
 *   旧写法（只在写入前校验合法性）**316ms**，
 *   加了「每次写入读 `map.size`」之后 **7.2 秒**（23 倍），
 *   直接把 `smoke:m2p` 的 `fixture-doc-build-under-budget` 门槛（< 5000ms）打爆。
 *
 * 同一份实测里，**10000 次 `map.size` + `map.has` 共耗时 6.4 秒**，
 * 即 `map.size` 单独就要 ~0.64ms/次（O(n) 扫描）；
 * 而 `map.has` 走的是 `typeMapHas` → `this._map.has(key)`，**是 O(1)**。
 *
 * 所以这里的做法是：**用 observer 维护一个 O(1) 的存活条目计数**。
 *
 * ## 计数怎么保证准
 *
 * - `observed`：由 map 的 `observe` 回调维护 —— 新增 +1、删除 -1、改值不变；
 *   远端 update 应用到本地 doc 时同样会触发 observer，所以**远端带来的元素也计入**。
 * - `pending`：本事务内**同步**写入的新增条目数（observer 要到事务结束才结算）。
 *   写入路径在 `map.set` 之后立刻 +1 并把 key 记进 `pendingKeys`；
 *   observer 结算同一个 key 时把它从 `pending` 挪回 `observed`。
 *   这样**一个事务里批量写 N 个元素**也能被限额正确拦下（否则限额就是个摆设）。
 * - 计数只可能**偏大**（例如同一事务里「加完又删」的 key 不会被 observer 单独结算），
 *   偏大意味着**更早拒绝**，是安全方向。
 */
interface ElementCountState {
  /** observer 结算出来的存活条目数 */
  observed: number
  /** 本事务内已同步计入、尚未被 observer 结算的新增条目数 */
  pending: number
  /** `pending` 对应的 key 集合（用于与 observer 结算对账） */
  pendingKeys: Set<string>
}

/** 每个 elements map 一个计数状态（弱引用，doc 回收即释放） */
const elementCountStates = new WeakMap<Y.Map<unknown>, ElementCountState>()

/** 取（必要时初始化）某个 elements map 的计数状态，并挂上 observer */
function elementCountState(map: Y.Map<unknown>): ElementCountState {
  const existing = elementCountStates.get(map)
  if (existing) return existing

  // 首次：O(n) 扫一次（只此一次，之后都是 O(1)）
  const state: ElementCountState = { observed: map.size, pending: 0, pendingKeys: new Set() }
  elementCountStates.set(map, state)

  map.observe((event) => {
    // ⚠️ 本版 yjs 的 `YMapEvent.keysChanged` 是 **Set\<string\>**（只有变化的 key），
    //    拿不到每个 key 的动作；动作在 `event.changes.keys` 里
    //    （`Map<string, {action: 'add'|'update'|'delete', oldValue}>`）。
    const changes = event.changes?.keys
    if (!changes) return
    for (const [key, change] of changes) {
      if (change.action === 'add') {
        // 本地同步计过的 key：把 pending 挪回 observed（总数不变）
        state.observed += 1
        if (state.pendingKeys.delete(key)) state.pending -= 1
      } else if (change.action === 'delete') {
        if (state.pendingKeys.delete(key)) {
          // 同一事务里「加完又删」：从没真正存活过，pending 减掉即可
          state.pending -= 1
        } else {
          state.observed -= 1
        }
      }
      // 'update'（改值）：条目数不变
    }
  })

  return state
}

/**
 * 写入选项
 */
export interface WriteElementOptions {
  /**
   * 元素数上限（新增元素时判定）。
   * 默认 `MAX_ELEMENT_COUNT`（20 万）；传 `0` 或负数表示**不限制**。
   */
  maxElementCount?: number
}

/** 写入被拒绝的原因 */
export type ElementWriteRejection = 'invalid' | 'limit-exceeded'

/** 写入结果（比 `writeElement()` 的 boolean 更细） */
export interface ElementWriteResult {
  /** 是否真的写入 */
  ok: boolean
  /** 被拒绝的原因（ok 为 true 时没有） */
  reason?: ElementWriteRejection
  /** 校验失败的具体分类（reason === 'invalid' 时有值） */
  invalidReason?: ElementInvalidReason
  /** 判定时的元素条目数 */
  count: number
  /** 生效的上限 */
  limit: number
}

/**
 * 把一个普通对象写进 elements 表（元素整体原子更新）。
 *
 * ⚠️ **写入前先校验合法性**（validation.ts）：x/y/w/h 必须有限、id 不能超长。
 * 非法元素**不写入**并返回 false —— 宁可少一个元素，也不要往文档里塞
 * 一个会毒化全体节点空间索引的 NaN（详见 validation.ts 顶部的实测记录）。
 *
 * ⚠️ **写入前还要看元素数配额**（limits.ts）：新增元素时若已达上限 → 不写入。
 * 修改**已存在**的元素不受配额限制（否则房间一满谁都改不动了）。
 *
 * @param origin 事务的 origin（可选）。
 *   本地编辑请传 `LOCAL_ORIGIN`（见 undo.ts）—— UndoManager 只捕获
 *   `trackedOrigins` 里的 origin，不带 origin 的写入（默认 null）不会被撤销栈记录。
 *   不传时等价于 `null`，与历史行为一致。
 * @returns 是否真的写入（false = 元素非法或已达元素数上限，已被拒绝）
 */
export function writeElement(doc: Y.Doc, element: Element, origin?: unknown): boolean {
  return writeElementDetailed(doc, element, origin).ok
}

/**
 * `writeElement()` 的详细版：能区分「元素非法」与「元素数超限」。
 *
 * 限额口径见 limits.ts 顶部的长注释（本地硬拒绝 / 远端只告警）。
 */
export function writeElementDetailed(
  doc: Y.Doc,
  element: Element,
  origin?: unknown,
  options?: WriteElementOptions,
): ElementWriteResult {
  const limit = options?.maxElementCount ?? DEFAULT_MAX_ELEMENT_COUNT
  const map = elementsMap(doc)
  const state = elementCountState(map as unknown as Y.Map<unknown>)
  // O(1) 计数（不能用 `map.size`，那是 O(n) 全量物化 —— 见 elementCountState 的注释）
  const count = state.observed + state.pending

  const validation = validateElement(element)
  if (!validation.ok) {
    return { ok: false, reason: 'invalid', invalidReason: validation.reason, count, limit }
  }

  // `map.has` 是 O(1)（`typeMapHas` → `_map.has`）
  const exists = map.has(element.id)

  // 配额判定：**只对新增元素**生效（改已有元素不受限）
  const budget = evaluateBudget(count, limit)
  if (!budget.ok && !exists) {
    return { ok: false, reason: 'limit-exceeded', count, limit }
  }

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
      // 新增条目：同步计入 pending（observer 会在事务结束时结算成 observed）
      if (!exists) {
        state.pending += 1
        state.pendingKeys.add(element.id)
      }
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
  return { ok: true, count: state.observed + state.pending, limit }
}

/**
 * 文档里的元素条目数（O(1)，observer 维护的存活条目数）。
 *
 * 含**应用层墓碑**（`deleted: true` 的元素仍占条目，也仍占内存）；
 * 不含 Yjs 层面的键删除（那种元素已经从 map 里摘掉了）。
 */
export function countElements(doc: Y.Doc): number {
  const state = elementCountState(elementsMap(doc) as unknown as Y.Map<unknown>)
  return state.observed + state.pending
}

/** 元素配额快照：当前条目数、生效上限、还能不能新增 */
export function elementBudget(
  doc: Y.Doc,
  limit: number = MAX_ELEMENT_COUNT,
): ElementBudget {
  return evaluateBudget(countElements(doc), limit)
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

/**
 * 读取元素（不含 points / text 的内部结构）。
 *
 * ⚠️ **非法元素一律返回 null**（当作「不存在」）：
 *   - id 不是字符串 / 为空 / 超长（> MAX_ELEMENT_ID_LENGTH）；
 *   - x/y/w/h/rotation/z 存在但不是有限数值（NaN / ±Infinity / 字符串）；
 *   - styleId / parent 不是字符串、deleted 不是布尔。
 *
 * 这样上层（渲染层、空间索引层）自然就把恶意元素挡在外面 —— 它们只认
 * `readElement()` 的返回值。缺失的字段仍然按默认值补齐（x/y/w/h/rotation/z = 0）。
 */
export function readElement(ymap: Y.Map<unknown>): Element | null {
  const id = ymap.get('id')
  if (!isValidElementId(id)) return null

  const num = (key: string): number | null => {
    const value = ymap.get(key)
    if (value === undefined) return 0 // 缺省 → 0（与历史行为一致）
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    return value
  }

  const x = num('x')
  const y = num('y')
  const w = num('w')
  const h = num('h')
  const rotation = num('rotation')
  const z = num('z')
  if (x === null || y === null || w === null || h === null || rotation === null || z === null) {
    return null
  }

  const type = ymap.get('type')
  if (type !== undefined && typeof type !== 'string') return null

  const styleId = ymap.get('styleId')
  if (styleId !== undefined && typeof styleId !== 'string') return null

  const parent = ymap.get('parent')
  if (parent !== undefined && typeof parent !== 'string') return null

  const deleted = ymap.get('deleted')
  if (deleted !== undefined && typeof deleted !== 'boolean') return null

  const version = num('version')
  const createdAt = num('createdAt')
  const updatedAt = num('updatedAt')
  if (version === null || createdAt === null || updatedAt === null) return null

  return {
    id,
    type: (type as ElementType) ?? 'rect',
    x,
    y,
    w,
    h,
    rotation,
    z,
    styleId: (styleId as string) ?? '',
    version,
    createdAt,
    updatedAt,
    ...(parent !== undefined ? { parent: parent as string } : {}),
    ...(deleted !== undefined ? { deleted: deleted as boolean } : {}),
  }
}
