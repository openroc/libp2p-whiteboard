/**
 * M13 烟测：渲染口径修正 + 群聊语义。
 *
 * 覆盖本轮四项需求里**能在 Node 里离线验证**的部分：
 *   1. **椭圆不再与前一个矩形连成一条线**（批绘制里 rect() 把「当前点」
 *      留在矩形角上，随后的 ellipse() 会拉一条直线过去）；
 *   2. **文字元素不进形状批**（否则每个字都被 ctx.rect 描成一个方框）；
 *   3. **文字多行排版**（按 \n 拆行，逐行下移行距）；
 *   4. **文字度量口径**（measureTextBox：宽 = 最宽一行，高 = 行数 × 行距）；
 *   5. **群聊 CRDT 语义**（'chat' 顶层数组跨 doc 同步；撤销栈不吃聊天）。
 *
 * 页面侧（真浏览器像素级验证 + 群聊 UI）在 tools/browser/run-m13-ui-e2e.mjs。
 *
 * 运行：npm run smoke:m13
 */
import * as Y from 'yjs'
import { createDoc, writeElement, createUndoController, LOCAL_ORIGIN } from '@libp2p-whiteboard/core'
import {
  buildScene,
  createCamera,
  WhiteboardRenderer,
  measureTextBox,
  textLineHeight,
  DEFAULT_TEXT_FONT_SIZE,
} from '@libp2p-whiteboard/render'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

/** 元素工厂 */
function el(id, extra = {}) {
  return {
    id,
    type: 'rect',
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    rotation: 0,
    z: 1,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

/** 记录全部路径操作的假 2D 上下文 */
function makeCtx() {
  const ops = []
  const ctx = {
    ops,
    globalAlpha: 1,
    fillStyle: null,
    strokeStyle: null,
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'top',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineJoin: 'miter',
    lineCap: 'butt',
    imageSmoothingEnabled: false,
    save: () => {},
    restore: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    beginPath: () => ops.push({ op: 'beginPath' }),
    closePath: () => {},
    moveTo: (x, y) => ops.push({ op: 'moveTo', x, y }),
    lineTo: (x, y) => ops.push({ op: 'lineTo', x, y }),
    rect: (x, y, w, h) => ops.push({ op: 'rect', x, y, w, h }),
    ellipse: (x, y, rx, ry) => ops.push({ op: 'ellipse', x, y, rx, ry }),
    arc: () => {},
    quadraticCurveTo: () => {},
    clip: () => {},
    fill: () => ops.push({ op: 'fill' }),
    stroke: () => ops.push({ op: 'stroke' }),
    fillRect: () => {},
    fillText: (t, x, y) => ops.push({ op: 'fillText', t, x, y }),
    measureText: (t) => ({ width: String(t).length * 7 }),
    clearRect: () => {},
    setLineDash: () => {},
    drawImage: () => {},
  }
  return ctx
}

// ── 1. 椭圆断链 + 文字不进形状批 + 多行排版 ─────────────────────────
function renderFixes() {
  const doc = createDoc()
  writeElement(doc, el('r1', { x: 20, y: 20, w: 30, h: 30, z: 1 }))
  writeElement(doc, el('e1', { type: 'ellipse', x: 200, y: 100, w: 80, h: 60, z: 2 }))
  writeElement(doc, el('t1', { type: 'text', x: 20, y: 200, w: 90, h: 40, z: 3, text: 'Hello\nWorld' }))

  const scene = buildScene(doc, null, createCamera(0, 0, 1), 400, 300, { marginRatio: 0 })
  const ctx = makeCtx()
  const stats = new WhiteboardRenderer(ctx).render(scene, { canvasWidth: 400, canvasHeight: 300 })

  const ops = ctx.ops
  const ellipseIdx = ops.map((o) => o.op).indexOf('ellipse')
  check('ellipse-present-in-scene', ellipseIdx >= 0, `ellipseIdx=${ellipseIdx}`)

  // 椭圆之前必须是 moveTo 到**椭圆自己的起点**（否则会与前一个矩形连成一条线）
  const prev = ellipseIdx > 0 ? ops[ellipseIdx - 1] : null
  const cx = 200 + 80 / 2
  const cy = 100 + 60 / 2
  check(
    'ellipse-breaks-path-with-moveTo',
    !!prev && prev.op === 'moveTo' && prev.x === cx + 40 && prev.y === cy,
    `prev=${JSON.stringify(prev)} 期望 moveTo(${cx + 40},${cy})`,
  )

  // 文字元素不得产生任何 rect（那是被描出来的方框）
  const rectOps = ops.filter((o) => o.op === 'rect')
  check(
    'text-element-not-stroked-as-rect',
    rectOps.length === 2 && rectOps.every((o) => o.x === 20 && o.y === 20 && o.w === 30 && o.h === 30),
    `rect 操作数=${rectOps.length}（期望 2：矩形的 fill + stroke 各一次）`,
  )

  // 多行文字：逐行绘制，第二行下移一个行距
  const textOps = ops.filter((o) => o.op === 'fillText')
  const lineH = textLineHeight(null)
  check(
    'text-renders-per-line',
    textOps.length === 2 && textOps[0].t === 'Hello' && textOps[1].t === 'World',
    `fillText=${JSON.stringify(textOps.map((o) => o.t))}`,
  )
  check(
    'text-second-line-offset-by-line-height',
    textOps.length === 2 && textOps[1].y === 200 + lineH,
    `第二行 y=${textOps[1]?.y} 期望 ${200 + lineH}`,
  )
  check('text-calls-counted', stats.textCalls === 2, `textCalls=${stats.textCalls}`)

  // 字体口径：字号 14、行距 14×1.4
  check(
    'text-line-height-uses-default-font-size',
    Math.abs(lineH - DEFAULT_TEXT_FONT_SIZE * 1.4) < 1e-9,
    `lineH=${lineH}`,
  )
}

// ── 2. 文字度量口径 ────────────────────────────────────────────────
function textMetrics() {
  const ctx = makeCtx()
  const box = measureTextBox(ctx, 'ab\ncdef', null)
  check('measure-splits-lines', box.lines.join('|') === 'ab|cdef', `lines=${box.lines.join('|')}`)
  check('measure-width-is-max-line', box.w === 28, `w=${box.w}（期望 4×7=28）`)
  check(
    'measure-height-is-lines-times-line-height',
    Math.abs(box.h - 2 * DEFAULT_TEXT_FONT_SIZE * 1.4) < 1e-9,
    `h=${box.h}`,
  )
  check('measure-sets-font', ctx.font === `${DEFAULT_TEXT_FONT_SIZE}px sans-serif`, `font=${ctx.font}`)
}

// ── 3. 群聊 CRDT 语义 ─────────────────────────────────────────────
function chatCrdt() {
  const docA = createDoc()
  const docB = createDoc()
  const chatA = docA.getArray('chat')
  const chatB = docB.getArray('chat')

  chatA.push([{ id: 'm1', author: '用户-a', text: '你好', ts: 1 }])

  // A → B
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))
  check(
    'chat-syncs-a-to-b',
    chatB.length === 1 && chatB.get(0).text === '你好',
    `B 侧消息=${JSON.stringify(chatB.toArray())}`,
  )

  // B → A（B 侧也发一条）
  chatB.push([{ id: 'm2', author: '用户-b', text: '收到', ts: 2 }])
  Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB))
  check(
    'chat-syncs-b-to-a',
    chatA.length === 2 && chatA.get(1).text === '收到',
    `A 侧消息数=${chatA.length}`,
  )

  // 双向再同步一次 → 应收敛
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))
  check(
    'chat-converges-both-sides',
    chatA.length === chatB.length &&
      JSON.stringify(chatA.toArray()) === JSON.stringify(chatB.toArray()),
    `A=${chatA.length} B=${chatB.length}`,
  )
}

// ── 4. 撤销不吃聊天记录 ───────────────────────────────────────────
function undoIsolation() {
  const doc = createDoc()
  const undo = createUndoController(doc)
  const chat = doc.getArray('chat')

  writeElement(doc, el('r1', { x: 0, y: 0, w: 10, h: 10 }), LOCAL_ORIGIN)
  chat.push([{ id: 'm1', author: '我', text: '别撤我', ts: 1 }])

  check('undo-has-element-step', undo.undoDepth() === 1, `undoDepth=${undo.undoDepth()}`)
  undo.undo()
  check(
    'undo-removes-element-but-keeps-chat',
    chat.length === 1 && chat.get(0).text === '别撤我',
    `chat=${JSON.stringify(chat.toArray())}`,
  )
  undo.destroy()
}

// ── 主流程 ─────────────────────────────────────────────────────────
renderFixes()
textMetrics()
chatCrdt()
undoIsolation()

for (const r of results) {
  console.log(`${r.ok ? '[ ok ]' : '[FAIL]'} ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) process.exit(1)
