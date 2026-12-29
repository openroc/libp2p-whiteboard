/**
 * M5 第三轮烟测：真多节点下的撤销/重做隔离 + 在线成员栏互见。
 *
 * M5 第二轮（m5c-interaction-smoke.mjs）验证的是**单文档**下的撤销/成员栏逻辑，
 * 但白板真正的难点在多节点：撤销栈是**本地状态**，远端来的更新绝不能被本地撤销吃掉；
 * 成员栏则依赖 awareness 在节点之间流动。
 *
 * 本脚本用**两个真实 libp2p 节点**（TCP 直连、同一 GossipSub topic、真实 Provider）
 * 覆盖 M5 第三轮的全部断言：
 *
 *   1. 远端 origin 不进本地撤销栈（crux 1）
 *   2. 本地编辑进栈
 *   3. 撤销/重做会广播给对端，且对端看到几何复原
 *   4. 对端的撤销不影响本地独立改动（crux 2）
 *   5. awareness 成员跨节点互见、本地成员被标记
 *
 * 运行：npm run smoke:m5d
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  createDoc,
  elementsMap,
  writeElement,
  readElement,
  createUndoController,
  LOCAL_ORIGIN,
} from '@libp2p-whiteboard/core'
import { readMembers, setLocalMember, memberColor } from '@libp2p-whiteboard/app/dist/members.js'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 15_000, step = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let value
    try {
      value = fn()
    } catch {
      value = false
    }
    if (value) return true
    await sleep(step)
  }
  return false
}

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

/** 元素工厂 */
function el(id, extra = {}) {
  return {
    id,
    type: 'rect',
    x: 0,
    y: 0,
    w: 100,
    h: 50,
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

/** 等 GossipSub 的 mesh 成形（双方互相看见对方订阅了 topic） */
async function waitMesh(nodes, topic, timeoutMs = 25_000) {
  return waitFor(() => {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i].services.pubsub.getSubscribers?.(topic) ?? []
        const b = nodes[j].services.pubsub.getSubscribers?.(topic) ?? []
        if (
          !a.some((p) => String(p) === nodes[j].peerId.toString()) ||
          !b.some((p) => String(p) === nodes[i].peerId.toString())
        ) {
          return false
        }
      }
    }
    return true
  }, timeoutMs)
}

/** 建立节点并互相拨号，然后启动 Provider */
async function makeCluster(count, topic, providerOptions = {}) {
  const cluster = []
  for (let i = 0; i < count; i++) {
    const node = await createNode({ role: 'node', listen: ['/ip4/127.0.0.1/tcp/0'] })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    const options =
      typeof providerOptions === 'function' ? providerOptions(i, node) : providerOptions
    const provider = new Libp2pYjsProvider(node, doc, aware, { topic, ...options })
    cluster.push({ node, doc, aware, provider })
  }
  for (let i = 0; i < cluster.length; i++) {
    for (let j = 0; j < cluster.length; j++) {
      if (i === j) continue
      try {
        await cluster[i].node.dial(cluster[j].node.getMultiaddrs()[0])
      } catch {
        /* 忽略拨号失败，等 waitMesh 判断 */
      }
    }
  }
  await waitFor(
    () => cluster.every((c) => c.node.getConnections().length >= count - 1),
    20_000,
  )
  for (const c of cluster) await c.provider.start()
  return cluster
}

async function teardown(cluster) {
  for (const c of cluster) {
    try {
      await c.provider.stop?.()
    } catch {
      /* 忽略 */
    }
    try {
      c.aware.destroy()
    } catch {
      /* 忽略 */
    }
    await stopNode(c.node)
  }
}

// =====================================================================
// 两节点联调
// =====================================================================
{
  const topic = '/whiteboard/v1/m5d-pair'
  let cluster = []
  try {
    cluster = await makeCluster(2, topic, { antiEntropyIntervalMs: 0 })
    const [A, B] = cluster

    // awareness topic 的 mesh 也要成形，否则成员状态发不出去
    const meshReady = await waitMesh(cluster.map((c) => c.node), topic)
    check('pair-mesh-ready', meshReady)
    const awareMeshReady = await waitMesh(
      cluster.map((c) => c.node),
      `${topic}/aw`,
      25_000,
    )
    check('pair-awareness-mesh-ready', awareMeshReady)

    // 等首轮双向同步完成
    await sleep(2000)

    // 撤销控制器必须在**任何本地编辑之前**建好，否则先前的写入不会被记录
    const undoA = createUndoController(A.doc)
    const undoB = createUndoController(B.doc)

    check(
      'undo-stacks-start-empty',
      undoA.undoDepth() === 0 && undoB.undoDepth() === 0,
      `A=${undoA.undoDepth()} B=${undoB.undoDepth()}`,
    )

    // ── 1. A 建元素（不带 origin → 不进撤销栈），B 应看到 ──
    writeElement(A.doc, el('e1', { x: 0, y: 0 }))
    const bSeesE1 = await waitFor(() => elementsMap(B.doc).has('e1'), 15_000)
    check('peer-sees-new-element', bSeesE1)
    check(
      'peer-element-geometry-matches',
      JSON.stringify(geo(B.doc, 'e1')) === JSON.stringify(geo(A.doc, 'e1')),
      `A=${JSON.stringify(geo(A.doc, 'e1'))} B=${JSON.stringify(geo(B.doc, 'e1'))}`,
    )
    check(
      'base-write-not-captured',
      undoA.undoDepth() === 0,
      `depth=${undoA.undoDepth()}`,
    )

    // ── 2. A 带 LOCAL_ORIGIN 改几何 → A 进栈，B 不进栈（crux 1）──
    writeElement(A.doc, el('e1', { x: 10, y: 0 }), LOCAL_ORIGIN)
    check('local-write-captured', undoA.undoDepth() === 1, `depth=${undoA.undoDepth()}`)
    const bGotUpdate = await waitFor(() => geo(B.doc, 'e1')?.x === 10, 15_000)
    check('peer-received-update', bGotUpdate, `B=${JSON.stringify(geo(B.doc, 'e1'))}`)
    check(
      'remote-write-not-captured-locally',
      undoB.undoDepth() === 0,
      `B depth=${undoB.undoDepth()}`,
    )

    // ── 3. B 撤销：B 没有可撤销的东西，更不能吃掉 A 的改动 ──
    const bUndoResult = undoB.undo()
    check('local-undo-cannot-touch-remote-edit', bUndoResult === false, `result=${bUndoResult}`)
    check(
      'remote-edit-survives-peer-undo',
      geo(B.doc, 'e1')?.x === 10 && geo(A.doc, 'e1')?.x === 10,
      `A=${JSON.stringify(geo(A.doc, 'e1'))} B=${JSON.stringify(geo(B.doc, 'e1'))}`,
    )

    // ── 4. A 撤销 → 广播给 B，B 看到几何复原 ──
    const aUndo = undoA.undo()
    check('local-undo-applies', aUndo === true, `result=${aUndo}`)
    check(
      'local-geometry-reverted',
      geo(A.doc, 'e1')?.x === 0,
      `A=${JSON.stringify(geo(A.doc, 'e1'))}`,
    )
    const bSawUndo = await waitFor(() => geo(B.doc, 'e1')?.x === 0, 15_000)
    check('undo-propagates-to-peer', bSawUndo, `B=${JSON.stringify(geo(B.doc, 'e1'))}`)
    check(
      'undo-stack-moved-to-redo',
      undoA.undoDepth() === 0 && undoA.redoDepth() === 1,
      `undo=${undoA.undoDepth()} redo=${undoA.redoDepth()}`,
    )
    check(
      'peer-undo-stack-untouched-by-remote-undo',
      undoB.undoDepth() === 0,
      `B depth=${undoB.undoDepth()}`,
    )

    // ── 5. A 重做 → 同样广播给 B ──
    const aRedo = undoA.redo()
    check('local-redo-applies', aRedo === true, `result=${aRedo}`)
    check('local-geometry-redone', geo(A.doc, 'e1')?.x === 10, `A=${JSON.stringify(geo(A.doc, 'e1'))}`)
    const bSawRedo = await waitFor(() => geo(B.doc, 'e1')?.x === 10, 15_000)
    check('redo-propagates-to-peer', bSawRedo, `B=${JSON.stringify(geo(B.doc, 'e1'))}`)
    check(
      'peer-stack-still-clean-after-redo',
      undoB.undoDepth() === 0,
      `B depth=${undoB.undoDepth()}`,
    )

    // ── 6. B 自己的本地编辑：进 B 的栈，不进 A 的栈（crux 2）──
    writeElement(B.doc, el('e2', { x: 5, y: 5 }))
    await waitFor(() => elementsMap(A.doc).has('e2'), 15_000)
    writeElement(B.doc, el('e2', { x: 6, y: 5 }), LOCAL_ORIGIN)
    const aGotE2 = await waitFor(() => geo(A.doc, 'e2')?.x === 6, 15_000)
    check('peer-local-edit-propagates', aGotE2, `A=${JSON.stringify(geo(A.doc, 'e2'))}`)
    check(
      'peer-local-edit-captured-on-its-owner',
      undoB.undoDepth() === 1,
      `B depth=${undoB.undoDepth()}`,
    )
    check(
      'peer-local-edit-not-captured-remotely',
      undoA.undoDepth() === 1,
      `A depth=${undoA.undoDepth()}（应仍是 A 自己那一步）`,
    )

    // ── 7. B 撤销自己的改动 → 广播；A 的独立改动不受影响 ──
    const bUndo = undoB.undo()
    check('peer-undo-applies', bUndo === true, `result=${bUndo}`)
    const aSawPeerUndo = await waitFor(() => geo(A.doc, 'e2')?.x === 5, 15_000)
    check('peer-undo-propagates', aSawPeerUndo, `A=${JSON.stringify(geo(A.doc, 'e2'))}`)
    check(
      'peer-undo-preserves-other-peers-work',
      geo(A.doc, 'e1')?.x === 10 && geo(B.doc, 'e1')?.x === 10,
      `e1: A=${JSON.stringify(geo(A.doc, 'e1'))} B=${JSON.stringify(geo(B.doc, 'e1'))}`,
    )

    // ── 8. A 再撤销一次：只回滚 A 自己的改动，不碰 B 的 e2 ──
    undoA.undo()
    check(
      'local-undo-does-not-revert-peer-element',
      geo(A.doc, 'e2')?.x === 5 && geo(B.doc, 'e2')?.x === 5,
      `e2: A=${JSON.stringify(geo(A.doc, 'e2'))} B=${JSON.stringify(geo(B.doc, 'e2'))}`,
    )
    check('local-undo-reverted-own-edit', geo(A.doc, 'e1')?.x === 0, `A=${JSON.stringify(geo(A.doc, 'e1'))}`)
    undoA.redo()
    const aRedoAgain = await waitFor(() => geo(B.doc, 'e1')?.x === 10, 15_000)
    check('redo-after-undo-propagates', aRedoAgain, `B=${JSON.stringify(geo(B.doc, 'e1'))}`)

    // ── 9. awareness：成员跨节点互见 ──
    setLocalMember(A.aware, { name: 'alice', cursor: { x: 11, y: 22 } })
    setLocalMember(B.aware, { name: 'bob' })

    const aSeesBoth = await waitFor(() => readMembers(A.aware).length === 2, 20_000)
    check('awareness-members-cross-node', aSeesBoth, JSON.stringify(readMembers(A.aware)))
    const bSeesBoth = await waitFor(() => readMembers(B.aware).length === 2, 20_000)
    check('awareness-members-cross-node-reverse', bSeesBoth, JSON.stringify(readMembers(B.aware)))

    const membersA = readMembers(A.aware)
    const membersB = readMembers(B.aware)
    const namesA = membersA.map((m) => m.name).sort().join(',')
    const namesB = membersB.map((m) => m.name).sort().join(',')
    check('awareness-names-visible-both-sides', namesA === 'alice,bob' && namesB === 'alice,bob', `A=${namesA} B=${namesB}`)

    const localCountA = membersA.filter((m) => m.isLocal).length
    const localCountB = membersB.filter((m) => m.isLocal).length
    check(
      'awareness-local-member-marked',
      localCountA === 1 && localCountB === 1,
      `A local=${localCountA} B local=${localCountB}`,
    )
    check(
      'awareness-local-is-self',
      membersA.find((m) => m.isLocal)?.clientId === A.aware.clientID &&
        membersB.find((m) => m.isLocal)?.clientId === B.aware.clientID,
      `A=${A.aware.clientID} B=${B.aware.clientID}`,
    )

    // 远端光标要能读到
    const aliceOnB = membersB.find((m) => m.name === 'alice')
    check(
      'awareness-remote-cursor-visible',
      aliceOnB?.cursor?.x === 11 && aliceOnB?.cursor?.y === 22,
      JSON.stringify(aliceOnB),
    )
    const bobOnA = membersA.find((m) => m.name === 'bob')
    check('awareness-remote-selection-default-empty', Array.isArray(bobOnA?.selection) && bobOnA.selection.length === 0, JSON.stringify(bobOnA))

    // 颜色由 clientId 稳定散列（不同 id 有极小概率撞色，故只验「同 id 稳定 + 由 id 决定」）
    check(
      'awareness-color-derived-from-clientid',
      membersA.every((m) => m.color === memberColor(m.clientId)) &&
        membersB.every((m) => m.color === memberColor(m.clientId)),
      JSON.stringify(membersA.map((m) => [m.clientId, m.color])),
    )

    // ── 10. Provider 指标：确实收发了更新 ──
    check(
      'provider-applied-updates',
      A.provider.metrics.appliedUpdates > 0 && B.provider.metrics.appliedUpdates > 0,
      `A=${A.provider.metrics.appliedUpdates} B=${B.provider.metrics.appliedUpdates}`,
    )

    undoA.destroy()
    undoB.destroy()
  } catch (err) {
    check('pair-no-uncaught-error', false, String(err && err.stack ? err.stack : err))
  } finally {
    await teardown(cluster)
  }
}

console.log('RESULTS:', JSON.stringify(results, null, 2))
console.log(failed === 0 ? `RESULT: PASS (${results.length} 断言)` : `RESULT: FAIL (${failed}/${results.length})`)
process.exit(failed === 0 ? 0 : 1)
