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
import { MAX_ELEMENT_COUNT } from './protocol/constants.js'

/** 默认元素数上限：与 `MAX_ELEMENT_COUNT` 一致（20 万） */
export const DEFAULT_MAX_ELEMENT_COUNT = MAX_ELEMENT_COUNT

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
