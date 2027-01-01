/**
 * 元素编辑交互：拖拽 / 框选 / 改尺寸（纯状态机）。
 *
 * 这是 DESIGN.md §10.5 里 M5 的另一块未做项，与 hit-test.ts 配套：
 *   - hit-test.ts  回答「点到了谁」
 *   - interaction.ts 回答「按住拖会变成什么样」
 *
 * 三条设计约束（都是为了让「一次操作 = 一步撤销」成立）：
 *
 * 1. **拖动过程不写文档**。pointerMove 只更新 `state.preview`（本地预览），
 *    pointerUp 才产出 `ElementPatch[]` 交给上层写一次文档。
 *    如果每帧都写，一次拖动会变成几十个撤销步。
 *
 * 2. **坐标一律世界坐标**。屏幕坐标由调用方用 `screenToWorld(camera, point)` 换算；
 *    命中容差按**屏幕像素**定义（与 hit-test.ts 一致），再按缩放换算成世界单位。
 *
 * 3. **改尺寸在元素的局部坐标系里做**。元素有 rotation，直接在世界坐标里改
 *    w/h 会让「对面那条边」跑掉；这里把指针点逆变换回元素自身坐标，
 *    算出新的包围盒，再用「对面那个锚点在世界里保持不动」反推元素的新位置。
 *
 * 与其它模块的依赖方向：只依赖同包的 hit-test.ts / scene.js / camera.js，
 * 不依赖 core / net / app —— 保持 render 层的纯逻辑部分可离线单测。
 */
import { boxSelect, hitTest, toLocalPoint, DEFAULT_HIT_TOLERANCE_PX } from './hit-test.js'
import type { Scene, SceneElement } from './scene.js'

/** 编辑模式 */
export type EditMode = 'idle' | 'drag' | 'resize' | 'marquee'

/** 缩放手柄（8 个） */
export type ResizeHandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

/** 全部手柄 id（顺时针，从左上角开始） */
export const RESIZE_HANDLE_IDS: readonly ResizeHandleId[] = [
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
]

/** 一个元素的几何（世界坐标） */
export interface Geometry {
  x: number
  y: number
  w: number
  h: number
  /**
   * 路径点（世界坐标，扁平 `[x0,y0,x1,y1,...]`）——**只有 path 元素有**。
   *
   * ⚠️ path 的 `points` 是**绝对世界坐标**（渲染层、命中测试都按它画/算），
   *    所以移动 path 时**必须把点一起平移**，否则墨迹会原地不动、
   *    而包围盒（x/y/w/h）却跟着跑 —— 两者对不上。
   */
  points?: number[]
}

/**
 * 几何补丁：写回文档用的最小改动集。
 *
 * 只带几何字段——交互层不碰样式、层级、版本号。
 *
 * `points` 只在 path 元素上出现（拖动时带着平移后的点集一起写回）。
 */
export interface ElementPatch {
  id: string
  x: number
  y: number
  w: number
  h: number
  /** path 专用：平移后的点集（世界坐标） */
  points?: number[]
}

/** 手柄的世界坐标位置 */
export interface ResizeHandlePoint {
  id: ResizeHandleId
  /** 世界坐标 */
  x: number
  y: number
}

/** 命中的手柄 */
export interface ResizeHandleHit {
  /** 元素 id */
  id: string
  /** 手柄 id */
  handle: ResizeHandleId
}

/** 编辑状态 */
export interface EditorState {
  mode: EditMode
  /** 选中的元素 id */
  selection: string[]
  /** 本地预览的几何（拖拽/改尺寸进行中；**不写文档**） */
  preview: Map<string, Geometry>
  /** 正在改尺寸的元素 id */
  resizeTargetId: string | null
  /** 正在改尺寸的手柄 */
  handle: ResizeHandleId | null
  /** 按下时的世界坐标 */
  origin: { x: number; y: number } | null
  /** 按下时各选中元素的几何（拖拽/改尺寸的基准） */
  base: Map<string, Geometry>
  /** 框选矩形（世界坐标） */
  marquee: { x: number; y: number; w: number; h: number } | null
}

/** 指针事件选项 */
export interface PointerOptions {
  /** 是否加选（对应 Shift） */
  additive?: boolean
}

/** 最小尺寸：拖到 0 会让元素消失，改尺寸的下限 */
export const MIN_ELEMENT_SIZE = 1

/** 新建一个空的编辑状态 */
export function createEditorState(): EditorState {
  return {
    mode: 'idle',
    selection: [],
    preview: new Map(),
    resizeTargetId: null,
    handle: null,
    origin: null,
    base: new Map(),
    marquee: null,
  }
}

/** 取场景里指定 id 的元素 */
export function sceneElementById(scene: Scene, id: string): SceneElement | null {
  for (const el of scene.elements) if (el.id === id) return el
  return null
}

/**
 * 场景元素的几何。
 *
 * path 元素会把点集一起带上（`points`）—— 因为 path 的墨迹是按**绝对世界坐标**
 * 画的，只搬 x/y/w/h 的话墨迹不会跟着走。
 */
export function geometryOf(
  el: Pick<SceneElement, 'x' | 'y' | 'w' | 'h'> & Partial<Pick<SceneElement, 'points'>>,
): Geometry {
  const geo: Geometry = { x: el.x, y: el.y, w: el.w, h: el.h }
  if (el.points && el.points.length >= 4) geo.points = el.points.slice()
  return geo
}

/**
 * 把一组点平移 (dx, dy)（世界坐标）。
 *
 * 输入输出都是**扁平**数组 `[x0,y0,x1,y1,...]`，奇数长度（残缺的一对）会被忽略。
 */
export function translatePoints(points: readonly number[], dx: number, dy: number): number[] {
  const out: number[] = []
  for (let i = 0; i + 1 < points.length; i += 2) {
    out.push(points[i]! + dx, points[i + 1]! + dy)
  }
  return out
}

/**
 * 旋转向量（弧度，逆时针为正，与 core/geometry.ts 的 rotatedAABB 同一约定）。
 */
function rotateVec(dx: number, dy: number, rotation: number): { x: number; y: number } {
  if (!rotation) return { x: dx, y: dy }
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos }
}

/**
 * 算出 8 个手柄的**世界坐标**位置。
 *
 * 手柄在元素自身坐标系里是固定的 8 个点（nw/n/ne/e/se/s/sw/w），
 * 元素有旋转时它们跟着转 —— 判定「抓到的是哪个手柄」必须在世界坐标里做。
 */
export function resizeHandles(
  el: Pick<SceneElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
): ResizeHandlePoint[] {
  const cx = el.x + el.w / 2
  const cy = el.y + el.h / 2
  const w = el.w
  const h = el.h
  const local: Record<ResizeHandleId, [number, number]> = {
    nw: [0, 0],
    n: [w / 2, 0],
    ne: [w, 0],
    e: [w, h / 2],
    se: [w, h],
    s: [w / 2, h],
    sw: [0, h],
    w: [0, h / 2],
  }
  const out: ResizeHandlePoint[] = []
  for (const id of RESIZE_HANDLE_IDS) {
    const [lx, ly] = local[id]!
    const r = rotateVec(lx - w / 2, ly - h / 2, el.rotation)
    out.push({ id, x: cx + r.x, y: cy + r.y })
  }
  return out
}

/**
 * 命中某个手柄（世界坐标）。
 *
 * 只对**当前选中的最后一个元素**生效：多选时改尺寸以最后一个为准
 * （和主流画布产品一致：多选后拖手柄改的是整体，这里不做整体缩放）。
 *
 * @param tolerancePx 命中容差（屏幕像素）
 */
export function hitResizeHandle(
  state: EditorState,
  scene: Scene,
  point: { x: number; y: number },
  tolerancePx: number = DEFAULT_HIT_TOLERANCE_PX,
): ResizeHandleHit | null {
  const targetId = state.selection[state.selection.length - 1]
  if (!targetId) return null
  const el = sceneElementById(scene, targetId)
  if (!el) return null
  const scale = scene.camera.scale > 0 ? scene.camera.scale : 1
  const tolerance = tolerancePx / scale
  let best: ResizeHandleHit | null = null
  let bestDist = Infinity
  for (const handle of resizeHandles(el)) {
    const d = Math.hypot(handle.x - point.x, handle.y - point.y)
    if (d <= tolerance && d < bestDist) {
      bestDist = d
      best = { id: targetId, handle: handle.id }
    }
  }
  return best
}

/**
 * 按下：决定进入哪种模式。
 *
 * 优先级：手柄 → 拖动 → 框选。
 */
export function pointerDown(
  state: EditorState,
  scene: Scene,
  point: { x: number; y: number },
  options: PointerOptions = {},
): EditorState {
  const handleHit = hitResizeHandle(state, scene, point)
  if (handleHit) {
    const el = sceneElementById(scene, handleHit.id)
    state.mode = 'resize'
    state.resizeTargetId = handleHit.id
    state.handle = handleHit.handle
    state.origin = { x: point.x, y: point.y }
    state.base = new Map()
    if (el) state.base.set(el.id, geometryOf(el))
    state.preview = new Map()
    return state
  }

  const hit = hitTest(scene, point)
  if (hit) {
    if (!state.selection.includes(hit.id)) {
      state.selection = options.additive ? [...state.selection, hit.id] : [hit.id]
    }
    state.mode = 'drag'
    state.origin = { x: point.x, y: point.y }
    state.base = new Map()
    for (const id of state.selection) {
      const el = sceneElementById(scene, id)
      if (el) state.base.set(id, geometryOf(el))
    }
    state.preview = new Map()
    return state
  }

  // 空白处按下 → 框选
  if (!options.additive) state.selection = []
  state.mode = 'marquee'
  state.resizeTargetId = null
  state.handle = null
  state.origin = { x: point.x, y: point.y }
  state.marquee = { x: point.x, y: point.y, w: 0, h: 0 }
  state.base = new Map()
  state.preview = new Map()
  return state
}

/**
 * 移动：只更新本地预览，**不写文档**。
 */
export function pointerMove(
  state: EditorState,
  scene: Scene,
  point: { x: number; y: number },
): EditorState {
  if (state.mode === 'drag' && state.origin) {
    const dx = point.x - state.origin.x
    const dy = point.y - state.origin.y
    for (const [id, base] of state.base) {
      const moved: Geometry = { x: base.x + dx, y: base.y + dy, w: base.w, h: base.h }
      // path：点集按同样的 (dx,dy) 平移，墨迹才会跟着走
      if (base.points) moved.points = translatePoints(base.points, dx, dy)
      state.preview.set(id, moved)
    }
    return state
  }

  if (state.mode === 'resize' && state.origin && state.resizeTargetId && state.handle) {
    const base = state.base.get(state.resizeTargetId)
    const el = sceneElementById(scene, state.resizeTargetId)
    if (base && el) {
      const next = resizeGeometry(el, base, state.handle, point)
      state.preview.set(state.resizeTargetId, next)
    }
    return state
  }

  if (state.mode === 'marquee' && state.origin) {
    state.marquee = {
      x: state.origin.x,
      y: state.origin.y,
      w: point.x - state.origin.x,
      h: point.y - state.origin.y,
    }
    return state
  }

  return state
}

/**
 * 松手：产出几何补丁，并把状态复位。
 *
 * @returns 需要写回文档的几何改动（框选时为空数组——选区不是文档内容）
 */
export function pointerUp(state: EditorState, scene: Scene): ElementPatch[] {
  const patches: ElementPatch[] = []

  if (state.mode === 'drag') {
    for (const [id, geo] of state.preview) {
      const patch: ElementPatch = { id, x: geo.x, y: geo.y, w: geo.w, h: geo.h }
      // path：把平移后的点集一起写回（否则墨迹与包围盒脱节）
      if (geo.points) patch.points = geo.points
      patches.push(patch)
    }
  } else if (state.mode === 'resize') {
    const id = state.resizeTargetId
    const geo = id ? state.preview.get(id) : undefined
    if (id && geo) patches.push({ id, x: geo.x, y: geo.y, w: geo.w, h: geo.h })
  } else if (state.mode === 'marquee' && state.marquee) {
    const rect = state.marquee
    const picked = boxSelect(scene, rect)
    state.selection = picked.map((el) => el.id)
  }

  state.mode = 'idle'
  state.preview = new Map()
  state.base = new Map()
  state.origin = null
  state.marquee = null
  state.resizeTargetId = null
  state.handle = null
  return patches
}

/** 取消当前交互（Esc / 右键） */
export function cancelEdit(state: EditorState): EditorState {
  state.mode = 'idle'
  state.preview = new Map()
  state.base = new Map()
  state.origin = null
  state.marquee = null
  state.resizeTargetId = null
  state.handle = null
  return state
}

/** 取某个元素的预览几何（没有预览则返回 null） */
export function previewGeometry(state: EditorState, id: string): Geometry | null {
  return state.preview.get(id) ?? null
}

/**
 * 改尺寸的核心计算。
 *
 * 步骤：
 *   1. 把指针点**逆变换**回元素自身坐标系（去掉旋转）；
 *   2. 按手柄算出新的包围盒（对面那条边/角固定不动，最小边长 1）；
 *   3. 求「锚点」的世界坐标（改之前的位置）——对面那个角/边；
 *   4. 反推新的中心，使锚点在世界里**保持不动** → 得到新的 x/y。
 *
 * 第 4 步是旋转元素的关键：直接按世界坐标改 x/y/w/h 会让对面的边跟着转走。
 */
export function resizeGeometry(
  el: Pick<SceneElement, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  base: Geometry,
  handle: ResizeHandleId,
  point: { x: number; y: number },
): Geometry {
  // 1. 指针 → 元素自身坐标（相对元素原点的偏移）
  const local = toLocalPoint(el, point)
  const px = local.x - el.x
  const py = local.y - el.y

  // 2. 新包围盒（元素自身坐标系里）
  let left = 0
  let top = 0
  let right = base.w
  let bottom = base.h
  const movesW = handle === 'w' || handle === 'nw' || handle === 'sw'
  const movesE = handle === 'e' || handle === 'ne' || handle === 'se'
  const movesN = handle === 'n' || handle === 'nw' || handle === 'ne'
  const movesS = handle === 's' || handle === 'sw' || handle === 'se'

  if (movesW) left = Math.min(px, right - MIN_ELEMENT_SIZE)
  if (movesE) right = Math.max(px, left + MIN_ELEMENT_SIZE)
  if (movesN) top = Math.min(py, bottom - MIN_ELEMENT_SIZE)
  if (movesS) bottom = Math.max(py, top + MIN_ELEMENT_SIZE)

  const w = Math.max(MIN_ELEMENT_SIZE, right - left)
  const h = Math.max(MIN_ELEMENT_SIZE, bottom - top)

  // 3. 锚点（对面那条边/角）改之前的世界坐标
  const anchorOldOffset = {
    x: (movesW ? base.w : 0) - base.w / 2,
    y: (movesN ? base.h : 0) - base.h / 2,
  }
  const cx = base.x + base.w / 2
  const cy = base.y + base.h / 2
  const rotatedOld = rotateVec(anchorOldOffset.x, anchorOldOffset.y, el.rotation)
  const anchorWorld = { x: cx + rotatedOld.x, y: cy + rotatedOld.y }

  // 4. 反推新中心：锚点世界坐标不动
  const anchorNewOffset = {
    x: (movesW ? right : left) - w / 2,
    y: (movesN ? bottom : top) - h / 2,
  }
  const rotatedNew = rotateVec(anchorNewOffset.x, anchorNewOffset.y, el.rotation)
  const newCx = anchorWorld.x - rotatedNew.x
  const newCy = anchorWorld.y - rotatedNew.y

  return { x: newCx - w / 2, y: newCy - h / 2, w, h }
}
