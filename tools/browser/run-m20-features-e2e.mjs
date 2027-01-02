/**
 * M20 端到端验收（真 Chrome）：① 空间索引接线 + ⑥ 产品功能面
 *
 *   ① 空间索引：index.size 必须与**独立基准** countLive(doc) 相等
 *      （不能用 liveElementCount() 自证 —— 它也优先读 index.size，是循环论证）；
 *      顶栏「元素」计数与场景 total 也必须一致。
 *
 *   ⑥-a 文字就地编辑：双击/编程进入编辑 → 改字 → 提交 → 文字与包围盒都更新；
 *      一步撤销能整体还原；Escape 取消不写文档；提交后不会再重复提交。
 *   ⑥-b 复制粘贴：复制选中元素 → 粘贴生成新 id、偏移 24、置于最上层；一步撤销。
 *   ⑥-c 导出 PNG：导出的是**当前可见视口**，像素尺寸 = 视口 CSS 尺寸 × DPR，
 *      且画面里真的画上了元素（像素级校验，不是只看「有 dataURL」）。
 *   ⑥-d 图层顺序：上移/下移/置顶/置底都按文档**完整逻辑顺序**（含视口外的元素）生效。
 *
 * 用法：node tools/browser/run-m20-features-e2e.mjs [--headless]
 * 退出码：全部 PASS → 0；有 FAIL → 1；驱动本身失败 → 2。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChrome } from './chrome-cdp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const headless = argv.includes('--headless') || !argv.includes('--headed')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let v
    try {
      v = await fn()
    } catch {
      v = undefined
    }
    if (v) return v
    await sleep(intervalMs)
  }
  return undefined
}

const results = []
function assert(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
}

function spawnLines(name, cmd, args) {
  const child = spawn(cmd, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines = []
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    buf += d
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const line of parts) lines.push(line)
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
  })
  return { child, lines, stderr: () => errBuf }
}

async function main() {
  // ---------- 静态服务器 ----------
  const serve = spawnLines('serve', process.execPath, ['tools/browser/serve.mjs', '--port', '0'])
  const listenLine = await waitFor(() => serve.lines.find((l) => l.startsWith('LISTENING')), 15000)
  if (!listenLine) throw new Error('静态服务器没起来\n' + serve.stderr())
  const port = Number(new URL(listenLine.split(' ')[1]).port)
  const base = `http://127.0.0.1:${port}`
  console.log(`静态服务器 ${base}`)

  const chrome = await launchChrome({
    url: `${base}/app`,
    headless,
    timeoutMs: 120000,
    captureConsole: true,
  })
  const { cdp, close } = chrome
  try {
    await waitFor(() => cdp.evaluate('window.__WB_READY__ === true'), 30000)
    await cdp.evaluate("document.getElementById('btnNew').click()")
    const docReady = await waitFor(() => cdp.evaluate('!!(window.__WB__ && window.__WB__.doc)'), 30000)
    assert('app-room-doc-created', !!docReady, '')

    // ═══════════ ① 空间索引接线 ═══════════
    const idx0 = await cdp.evaluate(`(() => ({
      index: window.__WB__.indexSize(),
      live: window.__WB__.countLiveDoc(),
      header: document.getElementById('elemCount').textContent,
      stats: window.__WB__.sceneStats(),
    }))()`)
    assert(
      'index-mounted-and-matches-independent-count',
      idx0.index === idx0.live && idx0.index >= 0,
      `index.size=${idx0.index} countLive(doc)=${idx0.live}`,
    )
    assert(
      'header-count-matches-independent-count',
      String(idx0.header) === String(idx0.live),
      `顶栏元素=${idx0.header} countLive=${idx0.live}`,
    )
    assert(
      'scene-total-matches-independent-count',
      idx0.stats && idx0.stats.total === idx0.live,
      `scene.total=${idx0.stats && idx0.stats.total} countLive=${idx0.live}`,
    )

    // 加一批元素 + 删一批（墓碑）→ 索引仍与独立基准一致
    const idx1 = await cdp.evaluate(`(() => {
      const ids = []
      for (let i = 0; i < 30; i++) {
        const id = 'ix' + i
        window.__WB__.addElement({ id, type: 'rect', x: i * 10, y: i * 10, w: 20, h: 20 })
        ids.push(id)
      }
      window.__WB__.setSelection(ids.slice(0, 10))
      window.__WB__.deleteSelection()
      return {
        index: window.__WB__.indexSize(),
        live: window.__WB__.countLiveDoc(),
        header: document.getElementById('elemCount').textContent,
        total: window.__WB__.elementCount(),
      }
    })()`)
    assert(
      'index-tracks-adds-and-tombstone-deletes',
      idx1.index === idx1.live && idx1.live === 20,
      `index.size=${idx1.index} countLive=${idx1.live}（30 加 - 10 删 = 20）`,
    )
    // 顶栏计数是 UI 刷新（500ms 兜底 + 变更时立即刷新）→ 轮询等它跟上，
    // 但**等不到就是失败**，不允许放宽成「大概相等」。
    const headerText = await waitFor(
      async () => {
        const t = await cdp.evaluate("document.getElementById('elemCount').textContent")
        return t === String(idx1.live) ? t : undefined
      },
      3000,
      100,
    )
    assert(
      'header-count-follows-index',
      headerText !== undefined && String(headerText) === String(idx1.live),
      `顶栏元素=${headerText} countLive=${idx1.live}`,
    )

    // ═══════════ ⑥-d 图层顺序（先做：后面的用例会用到顺序）═══════════
    //
    // 口径（数组自底向上）：上移一层 = 与紧邻的**上一个**元素交换；
    // 置顶 = 整块放到最后；置底 = 整块放到最前。
    // 这里不只看「选中项挪没挪」，而是拿**完整顺序**跟期望顺序逐项比：
    // 别的元素相对顺序被动过 = FAIL。
    const layer = await cdp.evaluate(`(() => {
      const a = 'L-a', b = 'L-b', c = 'L-c'
      window.__WB__.addElement({ id: a, type: 'rect', x: 0, y: 0, w: 10, h: 10 })
      window.__WB__.addElement({ id: b, type: 'rect', x: 50, y: 0, w: 10, h: 10 })
      window.__WB__.addElement({ id: c, type: 'rect', x: 100, y: 0, w: 10, h: 10 })
      const before = window.__WB__.layerOrder().map((e) => e.id)
      const mid = before[1]
      window.__WB__.setSelection([mid])
      const depth0 = window.__WB__.undoDepth()
      const okForward = window.__WB__.layerOp('forward')
      const afterForward = window.__WB__.layerOrder().map((e) => e.id)
      const depth1 = window.__WB__.undoDepth()
      const okFront = window.__WB__.layerOp('front')
      const afterFront = window.__WB__.layerOrder().map((e) => e.id)
      const okBack = window.__WB__.layerOp('back')
      const afterBack = window.__WB__.layerOrder().map((e) => e.id)
      const depth2 = window.__WB__.undoDepth()
      return { before, mid, afterForward, afterFront, afterBack, depth0, depth1, depth2, okForward, okFront, okBack }
    })()`)
    // 期望顺序：从「上移前的真实顺序」推出来（不依赖被测代码的输出）
    const swapUp = (arr, i) => {
      const c = arr.slice()
      const t = c[i]
      c[i] = c[i + 1]
      c[i + 1] = t
      return c
    }
    const toTop = (arr, id) => arr.filter((x) => x !== id).concat([id])
    const toBottom = (arr, id) => [id].concat(arr.filter((x) => x !== id))
    const midIdx = layer.before.indexOf(layer.mid)
    const expectedForward = swapUp(layer.before, midIdx)
    const expectedFront = toTop(expectedForward, layer.mid)
    const expectedBack = toBottom(expectedFront, layer.mid)
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
    assert(
      'layer-forward-moves-one-step-up',
      layer.okForward === true && same(layer.afterForward, expectedForward),
      `期望=${expectedForward.join(',')}\n      实际=${layer.afterForward.join(',')}`,
    )
    assert(
      'layer-front-puts-selection-on-top',
      layer.okFront === true &&
        same(layer.afterFront, expectedFront) &&
        layer.afterFront[layer.afterFront.length - 1] === layer.mid,
      `期望=${expectedFront.join(',')}\n      实际=${layer.afterFront.join(',')}`,
    )
    assert(
      'layer-back-puts-selection-at-bottom',
      layer.okBack === true && same(layer.afterBack, expectedBack) && layer.afterBack[0] === layer.mid,
      `期望=${expectedBack.join(',')}\n      实际=${layer.afterBack.join(',')}`,
    )
    assert(
      'layer-ops-are-single-undo-steps',
      layer.depth1 === layer.depth0 + 1 && layer.depth2 === layer.depth1 + 2,
      `undoDepth ${layer.depth0}→${layer.depth1}→${layer.depth2}`,
    )

    // ═══════════ ⑥-a 文字就地编辑 ═══════════
    const textEdit = await cdp.evaluate(`(() => {
      const box = window.__WB__.measureText('hello')
      window.__WB__.addElement({ id: 'T1', type: 'text', x: 200, y: 200, w: Math.ceil(box.w), h: Math.ceil(box.h), text: 'hello' })
      const opened = window.__WB__.beginTextEdit('T1')
      const visible = window.__WB__.textEditorVisible()
      const st0 = window.__WB__.textEditState()
      const ta = document.getElementById('textEditor')
      ta.value = 'hello world'
      const depth0 = window.__WB__.undoDepth()
      window.__WB__.commitTextEdit()
      const snap = window.__WB__.elementSnapshot('T1')
      const depth1 = window.__WB__.undoDepth()
      const st1 = window.__WB__.textEditState()
      // 提交后再触发一次 blur：不得重复提交（否则会多一步撤销）
      ta.dispatchEvent(new Event('blur'))
      const depth2 = window.__WB__.undoDepth()
      const snap2 = window.__WB__.elementSnapshot('T1')
      // Escape 取消：不得写文档
      window.__WB__.beginTextEdit('T1')
      const ta2 = document.getElementById('textEditor')
      ta2.value = 'SHOULD-NOT-APPLY'
      window.__WB__.cancelTextEdit()
      const snap3 = window.__WB__.elementSnapshot('T1')
      // 撤销：文字与包围盒一起还原
      window.__WB__.undo()
      const snap4 = window.__WB__.elementSnapshot('T1')
      return { opened, visible, st0, snap, depth0, depth1, depth2, st1, snap2, snap3, snap4, box }
    })()`)
    assert(
      'text-edit-opens-editor-on-element',
      textEdit.opened && textEdit.visible && textEdit.st0 && textEdit.st0.id === 'T1',
      `state=${JSON.stringify(textEdit.st0)}`,
    )
    assert(
      'text-edit-commits-new-text',
      textEdit.snap && textEdit.snap.text === 'hello world',
      `text=${textEdit.snap && textEdit.snap.text}`,
    )
    assert(
      'text-edit-resizes-bounding-box',
      textEdit.snap && textEdit.snap.w > textEdit.box.w && textEdit.snap.h >= textEdit.box.h,
      `新盒=${textEdit.snap && textEdit.snap.w}x${textEdit.snap && textEdit.snap.h} 旧盒=${textEdit.box.w}x${textEdit.box.h}`,
    )
    assert(
      'text-edit-is-one-undo-step',
      textEdit.depth1 === textEdit.depth0 + 1,
      `undoDepth ${textEdit.depth0}→${textEdit.depth1}`,
    )
    assert(
      'text-edit-does-not-commit-twice-on-blur',
      textEdit.depth2 === textEdit.depth1 && textEdit.st1 === null,
      `undoDepth ${textEdit.depth1}→${textEdit.depth2} state=${JSON.stringify(textEdit.st1)}`,
    )
    assert(
      'text-edit-escape-cancels',
      textEdit.snap3 && textEdit.snap3.text === 'hello world',
      `取消后 text=${textEdit.snap3 && textEdit.snap3.text}`,
    )
    assert(
      'text-edit-undo-restores-text-and-box',
      textEdit.snap4 && textEdit.snap4.text === 'hello' && Math.abs(textEdit.snap4.w - Math.ceil(textEdit.box.w)) <= 1,
      `撤销后=${textEdit.snap4 && textEdit.snap4.text} w=${textEdit.snap4 && textEdit.snap4.w}`,
    )

    // ═══════════ ⑥-b 复制 / 粘贴 ═══════════
    const clip = await cdp.evaluate(`(async () => {
      try {
        const a = 'P-a', b = 'P-b'
        window.__WB__.addElement({ id: a, type: 'rect', x: 10, y: 20, w: 30, h: 40 })
        window.__WB__.addElement({ id: b, type: 'text', x: 60, y: 70, w: 20, h: 20, text: '粘贴我' })
        const before = window.__WB__.layerOrder().map((e) => e.id)
        window.__WB__.setSelection([a, b])
        const copied = window.__WB__.copySelection()
        const count = window.__WB__.clipboardCount()
        const depth0 = window.__WB__.undoDepth()
        const pasted = await window.__WB__.pasteClipboard()
        const after = window.__WB__.layerOrder().map((e) => e.id)
        const newIds = after.filter((id) => !before.includes(id))
        const snaps = newIds.map((id) => window.__WB__.elementSnapshot(id))
        const depth1 = window.__WB__.undoDepth()
        const sel = window.__WB__.selection()
        // 撤销：粘贴是一次交互 → 一步撤销全部还原
        window.__WB__.undo()
        const afterUndo = window.__WB__.layerOrder().map((e) => e.id)
        const depth2 = window.__WB__.undoDepth()
        return {
          ok: true, copied, pasted, count, before, after, newIds, snaps,
          depth0, depth1, depth2, sel, afterUndo,
          srcA: window.__WB__.elementSnapshot(a),
        }
      } catch (e) {
        // 页面里抛异常必须**看得见**，不能变成 undefined 让驱动崩在半路
        return { ok: false, error: String((e && e.stack) || e) }
      }
    })()`)
    assert(
      'clip-evaluate-succeeded',
      clip && clip.ok === true,
      clip && clip.ok === true ? '' : clip && clip.error ? clip.error : '页面求值失败',
    )
    if (!clip || clip.ok !== true) {
      // 页面段都挂了，后面的断言只会噪声 → 直接进收尾
      throw new Error('复制粘贴段失败：' + (clip && clip.error))
    }
    assert(
      'copy-selection-collects-elements',
      clip.copied && clip.count === 2,
      `copied=${clip.copied} clipboardCount=${clip.count}`,
    )
    assert(
      'paste-creates-new-elements',
      clip.newIds.length === 2,
      `新元素=${clip.newIds.join(',')}`,
    )
    assert(
      'paste-offsets-and-stacks-on-top',
      clip.snaps.length === 2 &&
        clip.snaps[0].x === clip.srcA.x + 24 &&
        clip.snaps[0].y === clip.srcA.y + 24 &&
        clip.snaps.every((s) => s.z > 0),
      `粘贴后=${JSON.stringify(clip.snaps.map((s) => ({ x: s.x, y: s.y, z: s.z })))} 源=${clip.srcA.x},${clip.srcA.y}`,
    )
    assert(
      'paste-keeps-text-content',
      clip.snaps.some((s) => s.text === '粘贴我'),
      `文字=${JSON.stringify(clip.snaps.map((s) => s.text))}`,
    )
    assert(
      'paste-is-one-undo-step',
      clip.depth1 === clip.depth0 + 1,
      `undoDepth ${clip.depth0}→${clip.depth1}`,
    )
    assert(
      'paste-undo-restores',
      clip.afterUndo.length === clip.after.length - 2,
      `撤销后元素数=${clip.afterUndo.length}（粘贴前=${clip.after.length - 2}）`,
    )

    // ═══════════ ⑥-c 导出 PNG（当前可见视口）═══════════
    const png = await cdp.evaluate(`(async () => {
      const info = window.__WB__.exportPngCanvas()
      const url = window.__WB__.exportPngDataUrl()
      const size = window.__WB__.screenSize()
      // 把 PNG 解码回 canvas，逐像素看「有没有画上东西」
      const img = new Image()
      img.src = url
      await img.decode()
      const cv = document.createElement('canvas')
      cv.width = img.width
      cv.height = img.height
      const c = cv.getContext('2d')
      c.drawImage(img, 0, 0)
      const d = c.getImageData(0, 0, img.width, img.height).data
      let painted = 0
      for (let i = 0; i < d.length; i += 4) {
        // 背景 #0c0f13 = (12,15,19)
        if (Math.abs(d[i] - 12) > 8 || Math.abs(d[i+1] - 15) > 8 || Math.abs(d[i+2] - 19) > 8) painted++
      }
      return { info, w: img.width, h: img.height, painted, screen: size, dpr: window.devicePixelRatio }
    })()`)
    assert(
      'export-png-size-matches-viewport-times-dpr',
      png.info &&
        png.info.width === Math.floor(png.screen.w * Math.min(2, png.dpr || 1)) &&
        png.info.height === Math.floor(png.screen.h * Math.min(2, png.dpr || 1)),
      `PNG=${png.info && png.info.width}x${png.info && png.info.height} 视口=${JSON.stringify(png.screen)} dpr=${png.dpr}`,
    )
    assert(
      'export-png-actually-paints-elements',
      png.painted > 0,
      `非背景像素=${png.painted}`,
    )
    assert(
      'export-png-produces-payload',
      png.info && png.info.dataUrlLength > 1000,
      `dataURL 长度=${png.info && png.info.dataUrlLength}`,
    )

    // ═══════════ 输入框里不劫持 Ctrl+C / Ctrl+V ═══════════
    //
    // ⚠️ 不能断言「剪贴板为空」：上一段复制粘贴刚放了两份进剪贴板，
    //    那是**正常状态**。真正要验的是：这次 Ctrl+C 没有被应用的复制逻辑接管
    //    —— 表现为 ①事件没被 preventDefault ②没有新增「已复制」日志
    //    ③剪贴板内容（计数）没变。
    const noHijack = await cdp.evaluate(`(() => {
      const input = document.getElementById('chatInput')
      input.focus()
      const logEl = document.getElementById('log')
      const countCopies = () => (logEl ? (logEl.textContent.match(/复制 \d+ 个元素/g) || []).length : -1)
      const before = countCopies()
      const clipBefore = window.__WB__.clipboardCount()
      const ev = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(ev)
      return {
        prevented: ev.defaultPrevented,
        before,
        after: countCopies(),
        clipBefore,
        clipAfter: window.__WB__.clipboardCount(),
      }
    })()`)
    assert(
      'ctrl-c-not-hijacked-inside-input',
      noHijack.prevented === false &&
        noHijack.after === noHijack.before &&
        noHijack.clipAfter === noHijack.clipBefore,
      `defaultPrevented=${noHijack.prevented} 复制日志 ${noHijack.before}→${noHijack.after} 剪贴板 ${noHijack.clipBefore}→${noHijack.clipAfter}`,
    )

    // 页面无 console 报错
    const cons = await cdp.consoleTail(50)
    const errs = cons.filter((c) => String(c).startsWith('error') || String(c).startsWith('uncaught'))
    assert('app-page-no-console-errors', errs.length === 0, errs.join(' | '))
  } finally {
    await close()
    serve.child.kill()
  }

  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed}/${results.length} 通过`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('驱动失败：', e && e.stack ? e.stack : e)
  process.exit(2)
})
