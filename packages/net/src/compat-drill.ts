/**
 * 向后兼容演练（M12 · M11-d 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要它
 *
 * M11 把版本协商做出来了，但**协商逻辑本身**没有系统性验证过：
 *
 * - 两个都只支持 `1.0.0` 的节点 → 必须兼容；
 * - 一个支持 `1.0.0`、另一个只支持 `2.0.0` → **不兼容**，
 *   且只这一种情况才允许拒绝对端的数据；
 * - 对端**一个版本都没报**（列表为空）→ 不是不兼容，是「谈崩了」，
 *   必须放行（否则新节点一上线就把全场老节点拒掉）；
 * - 对端**根本不认**版本协商协议 → 同样放行；
 * - 对端报了一堆**看不懂的版本**（列表非空但一个都解析不出来）
 *   → 双方用的根本不是同一套版本方案 → 判**不兼容**。
 *   ⚠️ 这一档是 **M11 既有口径**（被 `smoke:m11` 的
 *   `negotiate-unparsable-remote` 断言锁定），M12 不改。
 *
 * 这些判断散落在「函数 + 调用方」两处，最容易在改代码时
 * 悄悄改坏一条分支。所以本模块把它们收成一张**矩阵**：
 * 每个用例写清「双方版本 → 期望结论」，跑一遍就知道有没有回归。
 *
 * ⚠️ 本模块**纯函数**：不碰网络、不读时钟。
 * 它验证的是**判定口径**，不是端到端连通性。
 */
import {
  negotiateProtocolVersion,
  type VersionNegotiation,
} from '@libp2p-whiteboard/core'

/** 一个演练用例的期望结论 */
export type DrillExpectation =
  /** 应判为兼容（可继续数据交换） */
  | 'compatible'
  /** 应判为不兼容（应拒绝对端数据） */
  | 'incompatible'
  /** 握手没成 / 列表看不懂 → **按兼容处理**（放行） */
  | 'pass-through'

/** 一个演练用例 */
export interface DrillCase {
  /** 用例名 */
  name: string
  /** 本端支持的版本 */
  local: readonly string[]
  /** 对端支持的版本 */
  remote: readonly string[]
  /** 期望结论 */
  expect: DrillExpectation
  /** 实际判定 */
  result: VersionNegotiation
  /** 是否通过 */
  passed: boolean
}

/** 演练报告 */
export interface DrillReport {
  /** 全部用例 */
  cases: DrillCase[]
  /** 通过数 */
  passed: number
  /** 失败数 */
  failed: number
}

/**
 * 由协商结果推导结论。
 *
 * 口径（与 M11 一致）：
 * - `no-common-version` → **不兼容**（唯一允许拒绝对端的情况）；
 * - `malformed-versions` / `handshake-failed` → **按兼容处理**。
 *
 * ⚠️ `no-common-version` 覆盖两种情形：版本列表**有交集为空**
 * （对端只支持 `2.0.0`）与对端列表**非空但全解析不出来**
 * （双方不是同一套版本方案）。两者都拒绝对端数据。
 */
export function drillConclusion(result: VersionNegotiation): DrillExpectation {
  if (result.reason === 'no-common-version') return 'incompatible'
  if (result.reason === 'malformed-versions') return 'pass-through'
  if (result.reason === 'handshake-failed') return 'pass-through'
  return 'compatible'
}

/** 默认的版本矩阵 */
export const DEFAULT_DRILL_CASES: readonly {
  name: string
  local: readonly string[]
  remote: readonly string[]
  expect: DrillExpectation
}[] = [
  {
    name: 'same-version',
    local: ['1.0.0'],
    remote: ['1.0.0'],
    expect: 'compatible',
  },
  {
    name: 'pick-highest-common',
    local: ['1.0.0', '2.0.0'],
    remote: ['1.0.0', '2.0.0'],
    expect: 'compatible',
  },
  {
    name: 'old-client-only',
    local: ['1.0.0', '2.0.0'],
    remote: ['1.0.0'],
    expect: 'compatible',
  },
  {
    name: 'no-common-version',
    local: ['1.0.0'],
    remote: ['2.0.0'],
    expect: 'incompatible',
  },
  {
    name: 'empty-remote-list',
    local: ['1.0.0'],
    remote: [],
    expect: 'pass-through',
  },
  {
    // 对端报了一堆看不懂的版本 → 双方不是同一套版本方案 → 不兼容（M11 既有口径）
    name: 'unparsable-remote-list',
    local: ['1.0.0'],
    remote: ['not-a-version'],
    expect: 'incompatible',
  },
]

/**
 * 跑一遍兼容演练。
 *
 * @param cases 用例集（默认 `DEFAULT_DRILL_CASES`）
 */
export function runCompatDrill(
  cases: readonly {
    name: string
    local: readonly string[]
    remote: readonly string[]
    expect: DrillExpectation
  }[] = DEFAULT_DRILL_CASES,
): DrillReport {
  const out: DrillCase[] = []
  let passed = 0
  let failed = 0
  for (const c of cases) {
    const result = negotiateProtocolVersion(c.local, c.remote)
    const conclusion = drillConclusion(result)
    const ok = conclusion === c.expect
    if (ok) passed++
    else failed++
    out.push({
      name: c.name,
      local: [...c.local],
      remote: [...c.remote],
      expect: c.expect,
      result,
      passed: ok,
    })
  }
  return { cases: out, passed, failed }
}
