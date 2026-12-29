/**
 * 测试用的元素生成器（Node 与浏览器共用）。
 *
 * 放在 tools/ 而不是 packages/ 里：它是**测试夹具**，不是产品代码。
 * 但它必须能被两边同时加载，所以它 import 的是**包名**
 * '@libp2p-whiteboard/core' —— Node 走 workspace 软链，浏览器走 import map。
 */
import { writeElement } from '@libp2p-whiteboard/core'

/** 造一个符合 schema 的元素 */
export function makeElement(id, extra = {}) {
  return {
    id,
    type: 'rect',
    x: 0,
    y: 0,
    w: 40,
    h: 40,
    rotation: 0,
    z: 1,
    styleId: 's1',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

/**
 * 在 doc 里铺一片网格元素。
 *
 * @param doc     目标文档
 * @param count   元素个数
 * @param options.cols     列数（行数 = ceil(count / cols)）
 * @param options.pitch    网格间距（世界单位）
 * @param options.size     元素边长
 * @param options.originX/originY  网格左上角（世界坐标）
 * @param options.styleIds  可选的 styleId 列表，按下标轮换（制造多种样式 → 验证批绘制分组）
 * @param options.types     可选的元素类型列表，按下标轮换
 * @param options.rotatedEvery  每隔多少个元素给一个非零 rotation
 * @returns 网格的世界尺寸 { width, height }
 */
export function generateGrid(doc, count, options = {}) {
  const {
    cols = 100,
    pitch = 50,
    size = 40,
    originX = 0,
    originY = 0,
    styleIds = ['s1'],
    types = ['rect'],
    rotatedEvery = 0,
  } = options

  for (let i = 0; i < count; i++) {
    const cx = i % cols
    const cy = Math.floor(i / cols)
    const type = types[i % types.length]
    const styleId = styleIds[i % styleIds.length]
    const rotation = rotatedEvery > 0 && i % rotatedEvery === 0 ? Math.PI / 4 : 0
    writeElement(
      doc,
      makeElement(`e${i}`, {
        type,
        x: originX + cx * pitch,
        y: originY + cy * pitch,
        w: size,
        h: size,
        z: i,
        styleId,
        rotation,
      }),
    )
  }

  const rows = Math.ceil(count / cols)
  return { width: cols * pitch, height: rows * pitch }
}
