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
import { isValidElementId, isFiniteNumber, validateElement, type ElementInvalidReason } from './validation.js'
import {
  evaluateBudget,
  evaluatePathBudget,
  pathPointCount,
  DEFAULT_MAX_ELEMENT_COUNT,
  DEFAULT_MAX_PATH_POINTS,
  type ElementBudget,
  type PathPointsBudget,
} from './limits.js'
import { MAX_ELEMENT_COUNT, MAX_PATH_POINTS } from './protocol/constants.js'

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
  /**
   * path 用：扁平点数组（`[x0,y0,x1,y1,...]`）。
   *
   * 两种形态都接受：
   *   - `Y.Array<number>`：文档内的真实形态（可增量 append，渲染层按 `instanceof Y.Array` 读）；
   *   - `number[]`：写入时会被**自动归一化**成 `Y.Array<number>`
   *     （否则渲染层读不到、点数追踪器也无从挂 observer）。
   */
  points?: Y.Array<number> | number[]
  /** text 用：可协同文本（写入时会自动归一化成 Y.Text） */
  text?: Y.Text | string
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
  /** 每个含 `points` 的元素的点数（key = 元素 id） */
  pathPoints: Map<string, number>
  /** 每个元素的路径追踪器（用于解绑 observer） */
  pathTracks: Map<string, PathTrack>
}

/** 单个元素的路径追踪器 */
interface PathTrack {
  /** 元素自身的 Y.Map */
  ymap: Y.Map<unknown>
  /** 元素 Y.Map 的 observer（用来发现 points 被整体替换） */
  mapHandler: (event: unknown) => void
  /** points 数组（如果元素有路径点） */
  arr?: Y.Array<number>
  /** points 数组的 observer（用来发现点数变化） */
  arrHandler?: (event: unknown) => void
}

/** 每个 elements map 一个计数状态（弱引用，doc 回收即释放） */
const elementCountStates = new WeakMap<Y.Map<unknown>, ElementCountState>()

/**
 * 给某个元素的 points 数组挂上 observer（点数变化时增量更新计数）。
 *
 * 为什么需要它：points 是**嵌套在元素 Y.Map 里的 Y.Array**，
 * 往数组里 push 不会触发顶层 elements map 的 observer，
 * 所以必须直接监听数组本身（数组长度是 O(1)，不会引入性能回退）。
 */
function attachArrayTrack(state: ElementCountState, key: string, ymap: Y.Map<unknown>): void {
  const track = state.pathTracks.get(key)
  const pts = ymap.get('points')

  // 形态一：普通数组（`number[]`）。它没有 observe 钩子，但点数是**静态**的
  //（set 进去之后不会被就地修改），记一次点数即可。
  if (Array.isArray(pts)) {
    if (track?.arr && track.arrHandler) {
      track.arr.unobserve(track.arrHandler as never)
    }
    if (track) {
      track.arr = undefined
      track.arrHandler = undefined
    }
    state.pathPoints.set(key, Math.floor(pts.length / 2))
    return
  }

  // 形态二：Y.Array。必须确认它真的有 observe 方法 —— 否则下面的挂载会抛
  //「arr.observe is not a function」，把一次普通写入变成整轮崩溃。
  const arr =
    pts && typeof (pts as { observe?: unknown }).observe === 'function'
      ? (pts as unknown as Y.Array<number>)
      : undefined

  if (!arr) {
    if (track?.arr && track.arrHandler) {
      track.arr.unobserve(track.arrHandler as never)
    }
    if (track) {
      track.arr = undefined
      track.arrHandler = undefined
    }
    state.pathPoints.delete(key)
    return
  }
  if (track?.arr === arr) return // 已挂

  if (track?.arr && track.arrHandler) {
    track.arr.unobserve(track.arrHandler as never)
  }
  const handler = (): void => {
    state.pathPoints.set(key, Math.floor(arr.length / 2))
  }
  arr.observe(handler as never)
  track!.arr = arr
  track!.arrHandler = handler as never
  state.pathPoints.set(key, Math.floor(arr.length / 2))
}

/**
 * 给某个元素挂上追踪器：既监听「points 整体被替换」，也监听「点数变化」。
 */
function attachElementTrack(
  state: ElementCountState,
  map: Y.Map<unknown>,
  key: string,
): void {
  const ymap = map.get(key) as Y.Map<unknown> | undefined
  if (!ymap) {
    detachElementTrack(state, key)
    return
  }
  const existing = state.pathTracks.get(key)
  if (existing && existing.ymap === ymap) {
    attachArrayTrack(state, key, ymap)
    return
  }
  detachElementTrack(state, key)

  const handler = (event: unknown): void => {
    const changes = (event as { changes?: { keys?: Map<string, unknown> } })?.changes?.keys
    if (!changes) return
    if (changes.has('points')) {
      attachArrayTrack(state, key, ymap)
    }
  }
  ymap.observe(handler as never)
  state.pathTracks.set(key, { ymap, mapHandler: handler as never })
  attachArrayTrack(state, key, ymap)
}

/** 解绑某个元素的全部 observer（元素被删除 / 被替换时） */
function detachElementTrack(state: ElementCountState, key: string): void {
  const track = state.pathTracks.get(key)
  if (!track) return
  try {
    track.ymap.unobserve(track.mapHandler as never)
  } catch {
    /* 已解绑 */
  }
  if (track.arr && track.arrHandler) {
    try {
      track.arr.unobserve(track.arrHandler as never)
    } catch {
      /* 已解绑 */
    }
  }
  state.pathTracks.delete(key)
  state.pathPoints.delete(key)
}

/** 取（必要时初始化）某个 elements map 的计数状态，并挂上 observer */
function elementCountState(map: Y.Map<unknown>): ElementCountState {
  const existing = elementCountStates.get(map)
  if (existing) return existing

  // 首次：O(n) 扫一次（只此一次，之后都是 O(1)）
  const state: ElementCountState = {
    observed: map.size,
    pending: 0,
    pendingKeys: new Set(),
    pathPoints: new Map(),
    pathTracks: new Map(),
  }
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
        attachElementTrack(state, map, key)
      } else if (change.action === 'delete') {
        if (state.pendingKeys.delete(key)) {
          // 同一事务里「加完又删」：从没真正存活过，pending 减掉即可
          state.pending -= 1
        } else {
          state.observed -= 1
        }
        detachElementTrack(state, key)
      } else {
        // 'update'（改值）：条目数不变；但 points 可能被整体替换 → 重挂追踪
        attachElementTrack(state, map, key)
      }
    }
  })

  // 首次挂载时，把**已存在**的元素也纳入路径追踪（observer 只对后续变化生效）
  for (const key of map.keys()) {
    attachElementTrack(state, map, key)
  }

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
  /**
   * 单条路径的点数上限（**点**，不是数值个数）。
   * 默认 `MAX_PATH_POINTS`（2 万点 = 4 万个数值）；传 `0` 或负数表示**不限制**。
   *
   * ⚠️ 与元素数限额口径**不同**：路径点数限额对 path 元素的
   * **任何本地写入都生效**（新增与修改都拒绝），否则「先建短路径再无限追加点」
   * 就能绕过限额（详见 limits.ts 的口径表）。
   */
  maxPathPoints?: number
}

/** 写入被拒绝的原因 */
export type ElementWriteRejection = 'invalid' | 'limit-exceeded' | 'path-points-exceeded'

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
  /** 生效的元素数上限 */
  limit: number
  /** 本次写入的路径点数（没有 points 时为 0） */
  pathPoints?: number
  /** 生效的路径点数上限 */
  pathPointsLimit?: number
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
  const pathLimit = options?.maxPathPoints ?? DEFAULT_MAX_PATH_POINTS
  const map = elementsMap(doc)
  const state = elementCountState(map as unknown as Y.Map<unknown>)
  // O(1) 计数（不能用 `map.size`，那是 O(n) 全量物化 —— 见 elementCountState 的注释）
  const count = state.observed + state.pending

  const validation = validateElement(element)
  if (!validation.ok) {
    return { ok: false, reason: 'invalid', invalidReason: validation.reason, count, limit }
  }

  // 路径点数配额（M6 第二轮）：对 path 元素的**任何**写入都生效
  const pathPoints = element.points !== undefined && element.points !== null
    ? (pathPointCount(element.points) ?? 0)
    : 0
  const pathBudget = evaluatePathBudget(pathPoints, pathLimit)
  if (!pathBudget.ok) {
    return {
      ok: false,
      reason: 'path-points-exceeded',
      count,
      limit,
      pathPoints,
      pathPointsLimit: pathLimit,
    }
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
    if (element.points) {
      // 归一化：普通 `number[]` → `Y.Array<number>`。
      // 必须归一化的原因有两条：
      //   1. 渲染层按 `rawPoints instanceof Y.Array` 读，普通数组会被当成「没有路径」；
      //   2. 点数追踪器要挂 observer 才能发现「点数变了」。
      if (Array.isArray(element.points)) {
        const yarr = new Y.Array<number>()
        ymap!.set('points', yarr)
        if (element.points.length > 0) yarr.insert(0, element.points)
      } else {
        ymap!.set('points', element.points)
      }
    }
    if (element.text) {
      // 归一化：普通字符串 → `Y.Text`。
      // 渲染层按 `rawText instanceof Y.Text` 读，普通字符串会被当成「没有文字」。
      if (typeof element.text === 'string') {
        const ytext = new Y.Text()
        ymap!.set('text', ytext)
        if (element.text.length > 0) ytext.insert(0, element.text)
      } else {
        ymap!.set('text', element.text)
      }
    }
  }, origin)
  return { ok: true, count: state.observed + state.pending, limit, pathPoints, pathPointsLimit: pathLimit }
}

/**
 * 就地改写某个**文字元素**的文本。
 *
 * 为什么不能靠 `writeElement()` 改文字：
 *   1. 那里是 `if (element.text)` 的**假值判断** —— 空字符串写不进去
 *      （旧文字会留着，用户以为没删掉）；
 *   2. `writeElement()` 把字符串归一化成**新的 Y.Text 对象**，
 *      等于整段重写 —— 字符级协同就失效了（两人同时改同一段字会互相覆盖）。
 *
 * 这里**原地改 Y.Text 的内容**（delete + insert），保留同一个 Y.Text 实例：
 * 对端收到的是字符级增量，合并语义与协作输入框一致。
 *
 * @param doc 文档
 * @param elementId 目标元素 id
 * @param text 新文本（空串 = 清空）
 * @param origin 事务 origin（本地编辑传 LOCAL_ORIGIN，撤销栈才管得到）
 * @returns 是否写入成功（元素不存在 / 已删除 / 不是文字元素 → false）
 */
export function writeElementText(
  doc: Y.Doc,
  elementId: string,
  text: string,
  origin?: unknown,
): boolean {
  const map = elementsMap(doc)
  const ymap = map.get(elementId) as Y.Map<unknown> | undefined
  if (!ymap) return false
  const element = readElement(ymap)
  if (!element || element.deleted) return false
  if (element.type !== 'text') return false

  const value = String(text ?? '')
  doc.transact(() => {
    let ytext = ymap!.get('text')
    if (!(ytext instanceof Y.Text)) {
      ytext = new Y.Text()
      ymap!.set('text', ytext)
    }
    const t = ytext as Y.Text
    t.delete(0, t.length)
    if (value.length > 0) t.insert(0, value)
    ymap!.set('version', element.version + 1)
    ymap!.set('updatedAt', Date.now())
  }, origin)
  return true
}

/**
 * 路径点数的统计快照（增量维护，O(#路径元素)）。
 *
 * 「#路径元素」通常远小于「#元素总数」——普通白板里绝大多数元素是矩形/文本，
 * 没有路径点。所以这个统计不会退化成 O(元素总数)。
 */
export interface PathPointsStats {
  /** 含路径点的元素条数 */
  pathElements: number
  /** 全文档路径点数总和 */
  totalPoints: number
  /** 单条路径的最大点数 */
  maxPoints: number
  /** 超过配额上限的路径条数 */
  oversized: number
  /** 生效的配额上限（点） */
  limit: number
}

/**
 * 路径点数统计（供限额判定与监控使用）。
 *
 * 计数是**增量维护**的：给每个含 points 的元素的 Y.Array 挂 observer，
 * 点数变化时 O(1) 更新（见 `attachArrayTrack`）。
 */
export function pathPointsStats(
  doc: Y.Doc,
  limit: number = DEFAULT_MAX_PATH_POINTS,
): PathPointsStats {
  const state = elementCountState(elementsMap(doc) as unknown as Y.Map<unknown>)
  let totalPoints = 0
  let maxPoints = 0
  let oversized = 0
  for (const points of state.pathPoints.values()) {
    totalPoints += points
    if (points > maxPoints) maxPoints = points
    if (limit > 0 && points > limit) oversized += 1
  }
  return {
    pathElements: state.pathPoints.size,
    totalPoints,
    maxPoints,
    oversized,
    limit,
  }
}

/** 超过配额上限的路径条数（只告警口径用） */
export function countOversizedPaths(
  doc: Y.Doc,
  limit: number = DEFAULT_MAX_PATH_POINTS,
): number {
  return pathPointsStats(doc, limit).oversized
}

/**
 * 往一条已有路径**追加**点（增量绘制的写入口）。
 *
 * 为什么需要单独的入口：路径是**逐点追加**画出来的，
 * 如果只靠 `writeElement()`（整体替换 points），要么每次都重发整条路径
 * （update 体积 O(n²)），要么直接操作 Y.Array **绕过配额**。
 * 这个入口让「追加」也走同一套限额判定。
 *
 * @returns 追加后的结果；超限 → 不写入、`reason='path-points-exceeded'`
 */
export function appendPathPoints(
  doc: Y.Doc,
  elementId: string,
  points: readonly number[],
  origin?: unknown,
  options?: WriteElementOptions,
): { ok: boolean; reason?: ElementWriteRejection; pathPoints?: number; pathPointsLimit?: number } {
  const limit = options?.maxPathPoints ?? DEFAULT_MAX_PATH_POINTS
  const map = elementsMap(doc)
  const ymap = map.get(elementId) as Y.Map<unknown> | undefined
  if (!ymap) return { ok: false, reason: 'invalid' }

  const arr = ymap.get('points') as Y.Array<number> | undefined
  if (!arr || typeof arr.length !== 'number') {
    return { ok: false, reason: 'invalid' }
  }
  const current = Math.floor(arr.length / 2)
  const add = Math.floor(points.length / 2)
  const total = current + add
  const budget = evaluatePathBudget(total, limit)
  if (!budget.ok) {
    return { ok: false, reason: 'path-points-exceeded', pathPoints: total, pathPointsLimit: limit }
  }
  doc.transact(() => {
    arr.push(Array.from(points))
  }, origin)
  return { ok: true, pathPoints: total, pathPointsLimit: limit }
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

/**
 * 写入一个样式到 styles 表。
 *
 * ## 为什么补这个函数（M6 第二轮实测发现）
 *
 * 此前 styles 表**只能读不能写**：core 提供了 `stylesMap()` / `readStyle()` /
 * `styleOf()`，但没有任何写入入口。页面想用自定义颜色，只能绕过 styles 表，
 * 把颜色硬编进元素（于是每个元素都冗余一份样式，styles 表形同虚设），
 * 或者自己 `new Y.Map()` —— 但 `Y` 构造函数在 core 的浏览器入口里**没有转出**，
 * 页面根本造不出合法的 Y.Map。
 *
 * 这个函数补齐「样式可写」这一环：客户端可以建/改样式，元素只引用 styleId。
 */
export function writeStyle(doc: Y.Doc, style: Style, origin?: unknown): boolean {
  if (!style || typeof style.id !== 'string' || style.id.length === 0) return false
  if (!isValidElementId(style.id)) return false
  if (typeof style.stroke !== 'string' || style.stroke.length === 0) return false
  if (typeof style.fill !== 'string') return false
  if (!isFiniteNumber(style.strokeWidth) || style.strokeWidth <= 0) return false
  if (!isFiniteNumber(style.opacity) || style.opacity < 0 || style.opacity > 1) return false
  if (style.dash !== undefined) {
    if (!Array.isArray(style.dash)) return false
    for (const d of style.dash) if (!isFiniteNumber(d) || d < 0) return false
  }
  if (style.fontSize !== undefined && (!isFiniteNumber(style.fontSize) || style.fontSize <= 0)) {
    return false
  }

  const styles = stylesMap(doc)
  doc.transact(() => {
    let ymap = styles.get(style.id) as Y.Map<unknown> | undefined
    if (!ymap) {
      ymap = new Y.Map<unknown>()
      styles.set(style.id, ymap)
    }
    ymap!.set('id', style.id)
    ymap!.set('stroke', style.stroke)
    ymap!.set('fill', style.fill)
    ymap!.set('strokeWidth', style.strokeWidth)
    ymap!.set('opacity', style.opacity)
    if (style.fontSize !== undefined) ymap!.set('fontSize', style.fontSize)
    if (style.fontFamily !== undefined) ymap!.set('fontFamily', style.fontFamily)
    if (style.dash !== undefined) ymap!.set('dash', style.dash)
  }, origin)
  return true
}

/** 读取一个样式子 map */
export function readStyle(ymap: Y.Map<unknown>): Style | null {  const id = ymap.get('id')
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
