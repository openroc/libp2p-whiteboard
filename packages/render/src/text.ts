/**
 * 文字度量与排版口径（渲染层与应用层共用）。
 *
 * 存在的理由：**绘制方与写入方必须用同一套字体口径**，
 * 否则元素的包围盒（w/h）会跟画出来的字对不上 —— 表现为
 * 「文字溢出方框」「点不中文字」「视口剔除把字切掉」。
 *
 * 口径（与 renderer.ts 的绘制逻辑严格一致）：
 *   - 字号：style.fontSize ?? 14
 *   - 字体：style.fontFamily ?? 'sans-serif'
 *   - 行距：字号 × 1.4（多行文本逐行下移的步长）
 *   - 对齐：left / 基线 top（即元素左上角 = 第一行文字的左上角）
 *
 * 多行：文本里的 `\n`（或 `\r\n`）会拆成多行，逐行绘制；
 * 元素高度 = 行数 × 行距，宽度 = 各行宽度的最大值。
 */
import type { Style } from '@libp2p-whiteboard/core'

/** 默认字号（style 未指定 fontSize 时） */
export const DEFAULT_TEXT_FONT_SIZE = 14

/** 默认字体族（style 未指定 fontFamily 时） */
export const DEFAULT_TEXT_FONT_FAMILY = 'sans-serif'

/** 行距系数（行高 = 字号 × 该系数） */
export const TEXT_LINE_HEIGHT = 1.4

/** 画文字需要的最小 2D 上下文能力（真实 CanvasRenderingContext2D 满足） */
export interface TextMeasureContext {
  font: string
  measureText(text: string): { width: number }
}

/** 字体描述串（绘制与度量必须完全一致） */
export function textFont(style?: Style | null): string {
  const size = style?.fontSize ?? DEFAULT_TEXT_FONT_SIZE
  const family = style?.fontFamily ?? DEFAULT_TEXT_FONT_FAMILY
  return `${size}px ${family}`
}

/** 实际字号 */
export function textFontSize(style?: Style | null): number {
  return style?.fontSize ?? DEFAULT_TEXT_FONT_SIZE
}

/** 行高（像素） */
export function textLineHeight(style?: Style | null): number {
  return textFontSize(style) * TEXT_LINE_HEIGHT
}

/** 按换行符拆行（兼容 \n / \r\n / \r） */
export function textLines(text: string): string[] {
  return String(text ?? '').split(/\r\n|\r|\n/)
}

/** 文字盒子（元素的 w/h 应该取这个值） */
export interface TextBox {
  /** 最宽一行的宽度 */
  w: number
  /** 总高度（行数 × 行距） */
  h: number
  /** 拆出来的行 */
  lines: string[]
}

/**
 * 量一个文本框。
 *
 * ⚠️ 调用前请把上下文的 transform 归一（`ctx.setTransform(1,0,0,1,0,0)`）：
 *    浏览器的 measureText **不受**变换矩阵影响，但不同实现口径不一，
 *    归一一次最稳。本函数会临时改写 `ctx.font`，调用方负责 save/restore。
 */
export function measureTextBox(
  ctx: TextMeasureContext,
  text: string,
  style?: Style | null,
): TextBox {
  const lines = textLines(text)
  ctx.font = textFont(style)
  let w = 0
  for (const line of lines) {
    const m = ctx.measureText(line)
    if (m && typeof m.width === 'number' && m.width > w) w = m.width
  }
  const lineH = textLineHeight(style)
  return { w, h: lines.length * lineH, lines }
}
