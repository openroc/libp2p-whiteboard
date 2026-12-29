/**
 * M5 第二轮烟测：撤销/重做、在线成员栏、编辑交互（拖拽/框选/改尺寸）。
 *
 * 覆盖 M5 第二轮的三块交付：
 *   1. **撤销/重做**（core/undo.ts）：origin 隔离、合并窗口、栈变化回调；
 *   2. **在线成员栏**（app/members.ts）：成员读取、颜色散列、本地状态广播；
 *   3. **编辑交互**（render/interaction.ts）：拖拽 / 框选 / 改尺寸状态机；
 *      以及 app/editor.ts「一次交互 → 一次事务 → 一步撤销」的落地。
 *
 * 全部是**纯逻辑**（Node 里可跑），真浏览器的指针事件在
 * tools/browser/m5c-edit.html + run-m5c-e2e.mjs。
 *
 * 运行：npm run smoke:m5c
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import {
  createDoc,
  writeElement,
  readElement,
  elementsMap,
  createUndoController,
  LOCAL_ORIGIN,
} from '@libp2p-whiteboard/core'
import {
  buildScene,
  createCamera,
  createEditorState,
  pointerDown,
  pointerMove,
  pointerUp,
  resizeHandles,
} from '@libp2p-whiteboard/render'
import { readMembers, setLocalMember, memberColor, formatMemberLines } from '@libp2p-whiteboard/app/dist/members.js'
import { applyElementPatches } from '@libp2p-whiteboard/app/dist/editor.js'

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

/** 读元素几何 */
function geo(doc, id) {
  const ymap = elementsMap(doc).get(id)
  const e = ymap ? readElement(ymap) : null
  return e ? { x: e.x, y: e.y, w: e.w, h: e.h, version: e.version } : null
}

/** 把「世界坐标下的点」写进世界坐标的矩形（测试用简写） */
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps

// ─────────────────────────────────────────────────────────────────
// 1. 撤销 / 重做
// ─────────────────────────────────────────────────────────────────
function undoRedo() {
  const doc = createDoc()
  const undo = createUndoController(doc)

  check('undo-empty-stack', !undo.canUndo() && undo.undoDepth() === 0, `depth=${undo.undoDepth()}`)

  // 先建元素（不带 origin → 不进撤销栈），再改它（带 LOCAL_ORIGIN → 进栈）
  writeElement(doc, el('e1', { x: 0, y: 0, w: 100, h: 50 }))
  writeElement(doc, el('e1', { x: 10, y: 20, w: 100, h: 50 }), LOCAL_ORIGIN)
  check('undo-local-write-captured', undo.canUndo() && undo.undoDepth() === 1, `depth=${undo.undoDepth()}`)

  undo.undo()
  const afterUndo = geo(doc, 'e1')
  check(
    'undo-restores-geometry',
    afterUndo && near(afterUndo.x, 0) && near(afterUndo.y, 0),
    `after undo: ${JSON.stringify(afterUndo)}`,
  )
  check('undo-fills-redo-stack', undo.canRedo() && undo.redoDepth() === 1, `depth=${undo.redoDepth()}`)

  undo.redo()
  const afterRedo = geo(doc, 'e1')
  check(
    'redo-reapplies-geometry',
    afterRedo && near(afterRedo.x, 10) && near(afterRedo.y, 20),
    `after redo: ${JSON.stringify(afterRedo)}`,
  )

  // 远端 origin 不进撤销栈：别人的改动不会被本地撤销吃掉
  const depthBefore = undo.undoDepth()
  writeElement(doc, el('e2', { x: 5, y: 5 }), 'remote-sim')
  check(
    'undo-ignores-foreign-origin',
    undo.undoDepth() === depthBefore,
    `depth ${depthBefore} → ${undo.undoDepth()}`,
  )

  // 合并窗口：captureTimeout 内的两次写入合成一步
  undo.stopCapturing()
  writeElement(doc, el('e3', { x: 1 }), LOCAL_ORIGIN)
  writeElement(doc, el('e3', { x: 2 }), LOCAL_ORIGIN)
  const merged = undo.undoDepth()
  check('undo-merges-within-timeout', merged === depthBefore + 1, `depth=${merged}`)

  undo.stopCapturing()
  writeElement(doc, el('e4', { x: 3 }), LOCAL_ORIGIN)
  check('undo-stopcapturing-splits', undo.undoDepth() === merged + 1, `depth=${undo.undoDepth()}`)

  // 栈变化回调
  let notified = 0
  const off = undo.onChange(() => {
    notified++
  })
  undo.stopCapturing()
  writeElement(doc, el('e5', { x: 4 }), LOCAL_ORIGIN)
  const notifiedAfterWrite = notified
  off()
  undo.undo()
  check(
    'undo-onchange-fires-and-unsubscribes',
    notifiedAfterWrite > 0 && notified === notifiedAfterWrite,
    `notified=${notified}（退订后应不再增长）`,
  )

  undo.clear()
  check('undo-clear-empties-stacks', undo.undoDepth() === 0 && undo.redoDepth() === 0)

  undo.destroy()
  doc.destroy()
  check('undo-destroy-is-safe', true, 'destroy 后销毁文档无异常')
}

// ─────────────────────────────────────────────────────────────────
// 2. 在线成员栏
// ─────────────────────────────────────────────────────────────────
function members() {
  const doc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(doc)

  setLocalMember(awareness, { name: 'alice' })
  const onlyLocal = readMembers(awareness)
  check(
    'members-reads-local',
    onlyLocal.length === 1 &&
      onlyLocal[0].name === 'alice' &&
      onlyLocal[0].isLocal &&
      onlyLocal[0].cursor === null,
    JSON.stringify(onlyLocal),
  )

  // 模拟一个远端成员（awareness 的远端状态就存在这张表里；状态是普通对象）
  awareness.getStates().set(999, {
    user: { name: 'bob' },
    cursor: { x: 12, y: 34 },
    selection: ['e1', 'e2'],
  })
  const all = readMembers(awareness)
  const bob = all.find((m) => m.name === 'bob')
  check('members-counts-remote', all.length === 2, `count=${all.length}`)
  check(
    'members-remote-cursor-and-selection',
    bob && bob.cursor && near(bob.cursor.x, 12) && near(bob.cursor.y, 34) &&
      bob.selection.length === 2 && !bob.isLocal,
    JSON.stringify(bob),
  )
  check('members-local-first', all[0]?.isLocal === true, `first=${all[0]?.name}`)

  setLocalMember(awareness, { name: 'alice2', cursor: { x: 1, y: 2 }, selection: ['e9'] })
  const local = readMembers(awareness).find((m) => m.isLocal)
  check(
    'members-local-state-broadcast',
    local && local.name === 'alice2' && local.cursor && near(local.cursor.x, 1) &&
      local.selection.length === 1 && local.selection[0] === 'e9',
    JSON.stringify(local),
  )

  // 颜色：同一 id 稳定、不同 id 不同
  check('member-color-stable', memberColor(42) === memberColor(42), memberColor(42))
  check('member-color-differs', memberColor(42) !== memberColor(43), `${memberColor(42)} vs ${memberColor(43)}`)

  const lines = formatMemberLines(readMembers(awareness))
  check(
    'member-lines-format',
    lines.length === 2 && lines[0].includes('（我）') && lines[1] === 'bob',
    JSON.stringify(lines),
  )

  awareness.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 3. 编辑交互状态机
// ─────────────────────────────────────────────────────────────────
function buildSceneFor(doc) {
  const camera = createCamera(0, 0, 1)
  return buildScene(doc, null, camera, 1200, 800)
}

/** 元素某个角的世界坐标（测试里独立写一遍，避免和被测代码同源） */
function cornerWorld(el, lx, ly) {
  const cx = el.x + el.w / 2
  const cy = el.y + el.h / 2
  const dx = lx - el.w / 2
  const dy = ly - el.h / 2
  const cos = Math.cos(el.rotation)
  const sin = Math.sin(el.rotation)
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos }
}

/** 旋转向量（测试侧独立实现） */
function rotateVec(dx, dy, rotation) {
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos }
}

function interaction() {
  const doc = createDoc()
  writeElement(doc, el('e1', { x: 100, y: 100, w: 200, h: 100, z: 1 }))
  writeElement(doc, el('e2', { x: 400, y: 400, w: 200, h: 100, rotation: Math.PI / 4, z: 2 }))
  const scene = buildSceneFor(doc)

  // ── 拖拽 ──
  const state = createEditorState()
  pointerDown(state, scene, { x: 150, y: 150 })
  check('drag-mode-on-hit', state.mode === 'drag', `mode=${state.mode}`)
  check('drag-selects-hit-element', state.selection[0] === 'e1', JSON.stringify(state.selection))

  pointerMove(state, scene, { x: 200, y: 180 })
  const preview = state.preview.get('e1')
  check(
    'drag-preview-translates',
    preview && near(preview.x, 150) && near(preview.y, 130),
    JSON.stringify(preview),
  )
  check(
    'drag-does-not-write-doc',
    near(geo(doc, 'e1').x, 100) && near(geo(doc, 'e1').y, 100),
    `doc: ${JSON.stringify(geo(doc, 'e1'))}`,
  )

  const patches = pointerUp(state, scene)
  check('drag-pointerup-returns-patch', patches.length === 1 && patches[0].id === 'e1', JSON.stringify(patches))
  check(
    'drag-patch-geometry',
    patches[0] && near(patches[0].x, 150) && near(patches[0].y, 130),
    JSON.stringify(patches[0]),
  )
  check('drag-resets-mode', state.mode === 'idle', `mode=${state.mode}`)

  // ── 框选 ──
  const mstate = createEditorState()
  pointerDown(mstate, scene, { x: 50, y: 50 })
  check('marquee-mode-on-empty', mstate.mode === 'marquee', `mode=${mstate.mode}`)
  pointerMove(mstate, scene, { x: 350, y: 350 })
  check(
    'marquee-rect-tracked',
    mstate.marquee && near(mstate.marquee.w, 300) && near(mstate.marquee.h, 300),
    JSON.stringify(mstate.marquee),
  )
  const mpatches = pointerUp(mstate, scene)
  check('marquee-returns-no-patches', mpatches.length === 0, JSON.stringify(mpatches))
  check(
    'marquee-selects-intersecting',
    mstate.selection.includes('e1') && !mstate.selection.includes('e2'),
    JSON.stringify(mstate.selection),
  )

  // ── 改尺寸（无旋转）：对面那条边不动 ──
  const rstate = createEditorState()
  pointerDown(rstate, scene, { x: 150, y: 150 })
  pointerUp(rstate, scene)
  check('resize-requires-selection', rstate.selection.length === 1, JSON.stringify(rstate.selection))

  const handles = resizeHandles(scene.elements.find((e) => e.id === 'e1'))
  const se = handles.find((h) => h.id === 'se')
  check('resize-handle-se-position', se && near(se.x, 300) && near(se.y, 200), JSON.stringify(se))

  pointerDown(rstate, scene, { x: se.x, y: se.y })
  check('resize-mode-on-handle', rstate.mode === 'resize' && rstate.handle === 'se', `mode=${rstate.mode} handle=${rstate.handle}`)
  pointerMove(rstate, scene, { x: 400, y: 300 })
  const rp = rstate.preview.get('e1')
  check(
    'resize-grows-box',
    rp && near(rp.w, 300) && near(rp.h, 200),
    JSON.stringify(rp),
  )
  check(
    'resize-keeps-opposite-corner',
    rp && near(rp.x, 100) && near(rp.y, 100),
    `左上角应仍在 (100,100)：${JSON.stringify(rp)}`,
  )
  const rpatches = pointerUp(rstate, scene)
  check('resize-pointerup-returns-patch', rpatches.length === 1, JSON.stringify(rpatches))

  // ── 改尺寸（旋转元素）：对面的角在世界坐标里保持不动 ──
  const rotState = createEditorState()
  const e2 = scene.elements.find((e) => e.id === 'e2')
  const rotHandles = resizeHandles(e2)
  const rotSe = rotHandles.find((h) => h.id === 'se')
  const nwBefore = cornerWorld(e2, 0, 0)

  pointerDown(rotState, scene, { x: 500, y: 450 })
  pointerUp(rotState, scene)
  check('rot-selected', rotState.selection[0] === 'e2', JSON.stringify(rotState.selection))

  pointerDown(rotState, scene, { x: rotSe.x, y: rotSe.y })
  check('rot-resize-mode', rotState.mode === 'resize', `mode=${rotState.mode}`)
  // 沿**元素自身坐标轴**放大 60×60 → 世界方向要把这个向量旋转同样的角度
  const worldDelta = rotateVec(60, 60, e2.rotation)
  pointerMove(rotState, scene, { x: rotSe.x + worldDelta.x, y: rotSe.y + worldDelta.y })
  const rotPatch = rotState.preview.get('e2')
  const nwAfter = rotPatch ? cornerWorld({ ...rotPatch, rotation: e2.rotation }, 0, 0) : null
  check(
    'rot-resize-keeps-anchor-in-world',
    rotPatch && nwAfter && near(nwAfter.x, nwBefore.x, 1e-6) && near(nwAfter.y, nwBefore.y, 1e-6),
    `锚点 ${JSON.stringify(nwBefore)} → ${JSON.stringify(nwAfter)}`,
  )
  check(
    'rot-resize-grows-box',
    rotPatch && near(rotPatch.w, 260, 1e-6) && near(rotPatch.h, 160, 1e-6),
    `${e2.w}x${e2.h} → ${rotPatch?.w}x${rotPatch?.h}`,
  )
  pointerUp(rotState, scene)

  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
// 4. 一次交互 → 一次事务 → 一步撤销
// ─────────────────────────────────────────────────────────────────
function editThenUndo() {
  const doc = createDoc()
  writeElement(doc, el('e1', { x: 100, y: 100, w: 200, h: 100 }))
  const undo = createUndoController(doc)

  const applied = applyElementPatches(doc, [
    { id: 'e1', x: 150, y: 130, w: 200, h: 100 },
  ])
  const after = geo(doc, 'e1')
  check('patch-writes-doc', applied === 1 && near(after.x, 150) && near(after.y, 130), JSON.stringify(after))
  check('patch-bumps-version', after.version === 2, `version=${after.version}`)

  undo.undo()
  const reverted = geo(doc, 'e1')
  check(
    'patch-undoable-in-one-step',
    reverted && near(reverted.x, 100) && near(reverted.y, 100) && reverted.version === 1,
    JSON.stringify(reverted),
  )
  check('patch-undo-depth', undo.undoDepth() === 0 && undo.redoDepth() === 1, `undo=${undo.undoDepth()} redo=${undo.redoDepth()}`)

  undo.redo()
  const redone = geo(doc, 'e1')
  check('patch-redo', redone && near(redone.x, 150), JSON.stringify(redone))

  // 两个元素一起动 → 仍是一步撤销
  writeElement(doc, el('e2', { x: 0, y: 0 }))
  undo.stopCapturing()
  applyElementPatches(doc, [
    { id: 'e1', x: 300, y: 300, w: 200, h: 100 },
    { id: 'e2', x: 30, y: 30, w: 200, h: 100 },
  ])
  const depth = undo.undoDepth()
  undo.undo()
  const e1 = geo(doc, 'e1')
  const e2 = geo(doc, 'e2')
  check(
    'multi-patch-single-undo-step',
    depth === 2 && near(e1.x, 150) && near(e2.x, 0),
    `depth=${depth} e1=${JSON.stringify(e1)} e2=${JSON.stringify(e2)}`,
  )

  // 元素不存在时跳过，不报错
  const skipped = applyElementPatches(doc, [{ id: 'nope', x: 1, y: 1, w: 1, h: 1 }])
  check('patch-skips-missing-element', skipped === 0, `applied=${skipped}`)

  undo.destroy()
  doc.destroy()
}

// ─────────────────────────────────────────────────────────────────
undoRedo()
members()
interaction()
editThenUndo()

const summary = failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed})`
console.log(JSON.stringify({ results, summary }, null, 2))
console.log(summary)
process.exitCode = failed === 0 ? 0 : 1
