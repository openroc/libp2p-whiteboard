/**
 * 元素数限额（DESIGN.md §9.4 / §11.3，M6 加固轮落地）。
 *
 * ## 为什么必须有这一层
 *
 * M5 第六轮把「恶意输入」的防线做到了三层（validation.ts），
 * 但**元素个数**这一维度一直只定义、没强制：
 *
 *   - `MAX_ELEMENT_COUNT = 200_000` 在 `protocol/constants.ts` 里躺着，
 *     **全仓库没有任何一处引用它**（M5 第六轮文档里如实记为「未修缺口」）。
 *
 * 缺口的实际后果：一个拿到房间写权限的 peer，可以**合法地**（签名正确、
 * 体积合规、坐标有限）往文档里灌 20 万个以上的小元素。
 * 这样的 update 既不会被 `MAX_UPDATE_BYTES` 挡住（每个元素才几百字节），
 * 也不会被 `validation.ts` 挡住（元素本身完全合法）——
 * **CPU、内存、索引规模却是线性膨胀的**：rbush 里 100 万个节点、
 * 每次 `search()` 都要遍历更深的树、每次全量渲染要遍历 100 万个元素。
 * 这是典型的**元素级 DoS**：协议层完全合规，却能把节点压垮。
 *
 * ## 口径（必须写清楚，否则就是假安全）
 *
 * 限额只对**本地写入路径**（`writeElement`）是**硬拒绝**：
 * 新增元素时若已达上限 → 不写入、返回失败。
 * 已存在元素的**修改不受限**（否则房间一满，所有人都不能编辑了）。
 *
 * 对**远端 update**：CRDT 语义下无法单方面丢弃远端写入
 * （丢弃会与对端产生分歧，且分歧不可修复），
 * 因此远端超限**只告警、不丢弃**：
 *   - `Provider.metrics.elementLimitExceeded` 计数 +1；
 *   - 通过错误上报通道（`ErrorReporter`）报出 `limit / element-count-exceeded`；
 *   - 文档 §9.4 / §10.12 如实写明这条口径。
 *
 * 换句话说：**本地不越界，远端看得见**。
 * 真要在跨节点层面硬性限制元素数，得换模型（例如按元素分区 + 房间级配额协商），
 * 那是 v2 的事，不在 v1 的能力范围内。
 */
import { MAX_ELEMENT_COUNT, MAX_PATH_POINTS } from './protocol/constants.js'

/** 默认元素数上限：与 `MAX_ELEMENT_COUNT` 一致（20 万） */
export const DEFAULT_MAX_ELEMENT_COUNT = MAX_ELEMENT_COUNT

/** 默认单条路径点数上限：与 `MAX_PATH_POINTS` 一致（2 万点） */
export const DEFAULT_MAX_PATH_POINTS = MAX_PATH_POINTS

/** 限额检查结果 */
export interface ElementBudget {
  /** 当前文档里的元素条目数（含墓碑 —— 墓碑同样占内存） */
  count: number
  /** 生效的上限 */
  limit: number
  /** 是否还能再新增一个元素 */
  ok: boolean
  /** 当前是否已经超过上限 */
  exceeded: boolean
}

/**
 * 纯函数版的预算判定（不碰 Y.Doc，便于单测与复用）。
 *
 * @param count 当前元素条目数
 * @param limit 上限；`0` 或负数表示**不限制**
 */
export function evaluateBudget(count: number, limit: number = DEFAULT_MAX_ELEMENT_COUNT): ElementBudget {
  const unlimited = limit <= 0
  return {
    count,
    limit,
    ok: unlimited ? true : count < limit,
    exceeded: unlimited ? false : count > limit,
  }
}

/**
 * 单条路径的点数配额（M6 第二轮落地，DESIGN.md §9.4.1）。
 *
 * ## 为什么需要这一层
 *
 * `MAX_PATH_POINTS = 20_000` 在 `protocol/constants.ts` 里定义了整整两年，
 * 却**从来没有被任何代码引用过** —— v2.7 的文档甚至误写成
 * 「目前只体现在 validation.ts 的元素合法性校验里」，而实际上
 * `validation.ts` 里**一行点数校验都没有**（这是文档与实现不符，已在 v2.8 更正）。
 *
 * 缺口的实际后果：一条路径的点数**没有任何上限**。
 * points 用扁平 `Y.Array<number>` 存 `[x0,y0,x1,y1,...]`，
 * 一个有权写房间的 peer 可以塞一条**几百万点**的路径：
 *   - update 体积可以很大（但会被 `MAX_UPDATE_BYTES` 挡住一部分）；
 *   - 更要命的是**渲染**：路径平滑要遍历全部点、
 *     命中测试 `distanceToPolyline` 也要遍历全部点，
 *     一次指针移动 = 一次全量折线遍历 → **CPU 直接被打爆**。
 *
 * ## 口径（与元素数限额**刻意不同**，必须写清楚）
 *
 * | | 元素数限额 | 路径点数限额 |
 * |---|---|---|
 * | 计量单位 | 元素条目数 | **点**（point，不是数值个数） |
 * | 本地新增元素 | 硬拒绝 | 硬拒绝 |
 * | 本地**改已有**元素 | **不受限** | **受限、硬拒绝** |
 * | 远端写入 | 只告警不丢弃 | 只告警不丢弃 |
 *
 * 为什么「改已有元素」这一栏不同：元素数限额放开是为了让「房间满了还能改东西」；
 * 但路径点数限额如果也放开，就等于**先建一条短路径、再无限追加点**，
 * 限额形同虚设。所以路径点数限额对 path 元素的**任何**本地写入都生效。
 *
 * ⚠️ **计数单位**：扁平数组里点数 = `length / 2`（每个点两个坐标），
 * 因此上限 2 万点 = 最多 4 万个数值。数组长度为奇数 = 坐标不成对 = 形状非法
 * （由 `validation.ts` 判为 `bad-points`，不进入配额判定）。
 */
export interface PathPointsBudget {
  /** 该路径的点数（= 扁平数组长度 / 2） */
  points: number
  /** 生效的上限（点）；`0` 或负数表示不限制 */
  limit: number
  /** 是否允许写入 */
  ok: boolean
  /** 是否已经超过上限 */
  exceeded: boolean
}

/**
 * 纯函数版的路径点数预算判定。
 *
 * @param points 路径点数（不是数值个数）
 * @param limit 上限（点）；`0` 或负数表示**不限制**
 */
export function evaluatePathBudget(
  points: number,
  limit: number = DEFAULT_MAX_PATH_POINTS,
): PathPointsBudget {
  const unlimited = limit <= 0
  return {
    points,
    limit,
    ok: unlimited ? true : points <= limit,
    exceeded: unlimited ? false : points > limit,
  }
}

/**
 * 从 points 结构里算出点数。
 *
 * 接受两种形态：
 *   - `Y.Array<number>`（文档里的真实形态）
 *   - `number[]`（普通数组，便于单测与远端数据）
 *
 * @returns 点数（`length / 2` 向下取整）；不是数组 → `null`（形状非法）
 */
export function pathPointCount(points: unknown): number | null {
  if (typeof points === 'string') return null
  if (Array.isArray(points)) return Math.floor(points.length / 2)
  const maybe = points as { length?: unknown } | null
  if (maybe && typeof maybe.length === 'number' && Number.isFinite(maybe.length)) {
    // Y.Array 也有 length；用 duck typing 兼容（避免 core 反向依赖 yjs 类型）
    return Math.floor(maybe.length / 2)
  }
  return null
}
