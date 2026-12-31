/**
 * 灰度发布流程（M12 · M11-c 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要它
 *
 * 一个白板节点改了协议/清单的形状之后，不能**一次性**推给所有人：
 * 新版本一旦有 bug，全房间同时中招。正确做法是**分批**：
 *
 * ```
 * 阶段 1:  5%   ← 只给 5% 的节点
 * 阶段 2: 25%
 * 阶段 3: 50%
 * 阶段 4:100%
 * ```
 *
 * 但「5%」不能是**随机**的：随机分桶每次跑都不一样，
 * 同一个节点昨天在灰度里、今天不在，**问题根本没法复现**。
 * 所以这里用**确定性散列**（FNV-1a + salt）：
 * 同一个 `peerId` 在同一个 `salt` 下**永远**落在同一个桶。
 *
 * ## 口径
 *
 * - 桶号 = `FNV-1a(peerId + salt) % 100`，取值 `0..99`；
 * - 一个阶段（`percentage`）**包含**所有桶号 `< percentage` 的节点；
 * - 阶段推进要过**闸门指标**（错误率、样本量），
 *   达不到就**停在当前阶段** —— 宁可慢，不可翻车。
 */
import { createTranslator, type Locale } from '@libp2p-whiteboard/core'

/** 灰度阶段 */
export interface RolloutStage {
  /** 阶段 id */
  id: string
  /** 覆盖比例（0..100） */
  percentage: number
  /** 阶段说明 */
  description?: string
}

/** 灰度计划 */
export interface RolloutPlan {
  /** 计划 id */
  id: string
  /** 分桶盐（换一个盐 = 换一批人进灰度） */
  salt: string
  /** 阶段列表（按覆盖率从小到大） */
  stages: RolloutStage[]
}

/** 灰度进度 */
export interface RolloutProgress {
  /** 当前命中的阶段 id（没有命中任何阶段时为 null） */
  stageId: string | null
  /** 当前阶段覆盖率（0..100；没命中时为 0） */
  percentage: number
  /** 参与分桶的节点总数 */
  total: number
  /** 命中当前阶段的节点 */
  peers: string[]
  /** 每个节点的桶号 */
  buckets: Record<string, number>
}

/** 阶段推进的闸门指标 */
export interface RolloutGate {
  /** 当前阶段的错误率（0..1） */
  errorRate?: number
  /** 允许的最大错误率（默认 0.01） */
  maxErrorRate?: number
  /** 当前阶段的样本量（参与节点数） */
  sampleSize?: number
  /** 要求的最小样本量（默认 10） */
  minSampleSize?: number
}

/** 推进判定结果 */
export interface RolloutAdvance {
  /** 是否可以推进 */
  ok: boolean
  /** 下一个阶段（不能推进时为 null） */
  next: RolloutStage | null
  /** 判定说明 */
  reason: string
}

/**
 * FNV-1a 32 位散列（确定性）。
 *
 * 不用 `Math.random()`：随机分桶不可复现。
 */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i) & 0xff
    // 32 位乘法（用 imul 保持精度）
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 计算节点落在哪个桶（0..99）。
 *
 * @param peerId 对端 peerId
 * @param salt 分桶盐
 */
export function cohortBucket(peerId: string, salt: string): number {
  return fnv1a32(`${salt}:${peerId}`) % 100
}

/**
 * 判断某个节点命中哪个阶段。
 *
 * @returns 命中的阶段；没有任何阶段覆盖它时返回 null
 */
export function selectRolloutStage(plan: RolloutPlan, peerId: string): RolloutStage | null {
  const bucket = cohortBucket(peerId, plan.salt)
  let hit: RolloutStage | null = null
  for (const stage of plan.stages) {
    if (bucket < stage.percentage) hit = stage
  }
  return hit
}

/**
 * 统计一批节点的灰度进度。
 */
export function rolloutProgress(plan: RolloutPlan, peers: readonly string[]): RolloutProgress {
  const buckets: Record<string, number> = {}
  const hits: Record<string, string[]> = {}
  let stageId: string | null = null
  let percentage = 0
  for (const peer of peers) {
    const bucket = cohortBucket(peer, plan.salt)
    buckets[peer] = bucket
    const stage = selectRolloutStage(plan, peer)
    if (!stage) continue
    const list = hits[stage.id] ?? []
    list.push(peer)
    hits[stage.id] = list
    if (stageId === null || stage.percentage > percentage) {
      stageId = stage.id
      percentage = stage.percentage
    }
  }
  return {
    stageId,
    percentage,
    total: peers.length,
    peers: stageId ? (hits[stageId] ?? []) : [],
    buckets,
  }
}

/**
 * 判定能不能推进到下一个阶段。
 *
 * ⚠️ 闸门不通过时**停在当前阶段**（返回 `next: null`），
 * 绝不允许「跳级」。
 */
export function nextRolloutStage(
  plan: RolloutPlan,
  currentStageId: string | null,
  gate: RolloutGate = {},
  locale: Locale = 'zh-CN',
): RolloutAdvance {
  const t = createTranslator(locale)
  const ordered = [...plan.stages].sort((a, b) => a.percentage - b.percentage)
  const idx = ordered.findIndex((s) => s.id === currentStageId)
  const next = idx >= 0 ? (ordered[idx + 1] ?? null) : (ordered[0] ?? null)
  if (!next) {
    return { ok: false, next: null, reason: t.raw('rollout.gate.no-next-stage') }
  }
  const maxErrorRate = gate.maxErrorRate ?? 0.01
  const minSampleSize = gate.minSampleSize ?? 10
  const errorRate = gate.errorRate ?? 0
  const sampleSize = gate.sampleSize ?? 0
  if (sampleSize < minSampleSize) {
    return {
      ok: false,
      next: null,
      reason: t.raw('rollout.gate.sample-too-small', { n: sampleSize, min: minSampleSize }),
    }
  }
  if (errorRate > maxErrorRate) {
    return {
      ok: false,
      next: null,
      reason: t.raw('rollout.gate.error-rate-too-high', {
        rate: errorRate,
        max: maxErrorRate,
      }),
    }
  }
  return { ok: true, next, reason: t.raw('rollout.gate.passed') }
}
