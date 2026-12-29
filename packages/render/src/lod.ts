/**
 * 分级细节（LOD）。
 *
 * §10.2 的分级表是按**缩放倍率**给的（放大时细节多，缩小时细节少）：
 *
 *   | 缩放     | 表现                                       |
 *   |----------|--------------------------------------------|
 *   | > 2.0    | 完整渲染：填充 + 描边 + 文字 + 阴影         |
 *   | 0.5 – 2.0| 简化描边 + 文字                            |
 *   | 0.15 – 0.5| 仅包围盒轮廓，不渲染文字                   |
 *   | < 0.15   | 单色点云 / 密度热图                          |
 *
 * 注意：这些是**设计目标**，不是实测结论（§11.2 的帧率指标仍待验证）。
 */
export type LodTier = 'full' | 'simple' | 'outline' | 'point'

export interface LodThresholds {
  /** ≥ 该倍率 → full */
  full: number
  /** ≥ 该倍率 → simple */
  simple: number
  /** ≥ 该倍率 → outline */
  outline: number
}

/** 与 §10.2 表一致 */
export const DEFAULT_LOD_THRESHOLDS: LodThresholds = {
  full: 2,
  simple: 0.5,
  outline: 0.15,
}

export function lodForScale(scale: number, thresholds: LodThresholds = DEFAULT_LOD_THRESHOLDS): LodTier {
  if (!Number.isFinite(scale)) return 'point'
  if (scale >= thresholds.full) return 'full'
  if (scale >= thresholds.simple) return 'simple'
  if (scale >= thresholds.outline) return 'outline'
  return 'point'
}

/** 该层级是否要渲染文字 */
export function lodHasText(tier: LodTier): boolean {
  return tier === 'full' || tier === 'simple'
}

/** 该层级是否要填充（point 层只有单色点，不填充） */
export function lodHasFill(tier: LodTier): boolean {
  return tier === 'full' || tier === 'simple'
}

/** 该层级是否要描边 */
export function lodHasStroke(tier: LodTier): boolean {
  return tier === 'full' || tier === 'simple'
}

/** 该层级是否画阴影（只有 full 画） */
export function lodHasShadow(tier: LodTier): boolean {
  return tier === 'full'
}
