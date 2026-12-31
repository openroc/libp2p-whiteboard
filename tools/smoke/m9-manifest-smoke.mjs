/**
 * M9 烟测：房间清单（Room Manifest）——版本 + 配额随邀请分发、
 * 不兼容明确拒绝、远端越配额断连（数据保留）（DESIGN.md §10.16）。
 *
 * 覆盖五层：
 *
 * 1. **清单纯函数**
 *    - `createRoomManifest` 默认值；
 *    - `serializeRoomManifest` / `parseRoomManifest` 往返一致；
 *    - `parseRoomManifest` 严格拒绝垃圾输入
 *      （空串 / 非 JSON / 缺字段 / 类型错 / 未来版本 / 体积超限）；
 *    - `checkManifestCompatibility` 六种不兼容原因码；
 *    - `describeManifestRejection` 每个码都有中文文案；
 *    - `manifestAdmits` 准入判定。
 *
 * 2. **邀请链接携带清单**
 *    - 带清单的链接往返一致；
 *    - 老链接（无 `m` 参数）→ `manifest === null`，**链接仍合法**；
 *    - 清单里**绝不含密钥**（清单与 `k` 参数互相独立）。
 *
 * 3. **真实节点 · 清单兼容**
 *    - 两节点同一份清单 → 协同正常（元素 2 = 2）；
 *    - `manifestRejections === 0`（没有误拒）。
 *
 * 4. **真实节点 · 清单不兼容**
 *    - 两节点人数上限不同 → **明确拒绝**：
 *      数据不互通、状态转 `failed`、`guard` 分类有上报、
 *      `manifestRejections >= 1`、被拒后对方的数据**再也送不进来**。
 *
 *    ⚠️ 断言的是「数据通道被封死」而不是「TCP 连接消失」：
 *    libp2p 的自动重拨（auto-dial / gossipsub peer exchange）会把传输层
 *    连接很快重建，`conn.close()` / `conn.abort()` 拦不住。
 *    稳定的保证只能建立在「这个 peer 的流开不起来、数据不落地」上。
 *
 * 5. **真实节点 · 远端越配额**
 *    - 清单 `maxElementCount = 2`，B 发 3 个元素 →
 *      A 侧元素数**仍为 3**（数据保留，不丢弃），且 **B 被断连**。
 *
 * 运行：npm run smoke:m9
 */
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  MAX_ELEMENT_COUNT,
  MAX_PATH_POINTS,
  ROOM_MANIFEST_VERSION,
  base64UrlDecode,
  buildInviteLink,
  checkManifestCompatibility,
  createDoc,
  createRoomManifest,
  describeManifestRejection,
  elementsMap,
  manifestAdmits,
  parseInviteLink,
  parseRoomManifest,
  serializeRoomManifest,
  writeElement,
} from '@libp2p-whiteboard/core'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

const TOPIC = '/whiteboard/v1/m9-manifest'
const ROOM_ID = 'm9-room'

let elementSeq = 0
function makeElement(tag) {
  const n = elementSeq++
  return {
    id: `${tag}-e${n}`,
    type: 'rect',
    x: n * 10,
    y: 0,
    w: 50,
    h: 40,
    rotation: 0,
    z: n / 1000,
    styleId: '',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

let ipCursor = 1
function nextLoopbackIp() {
  ipCursor += 1
  const octet = ((ipCursor - 1) % 254) + 1
  return `127.0.0.${octet}`
}

/** 起一对真实节点 + 两个 Provider，返回它们与清理函数 */
async function makePair(manifestA, manifestB, topic = TOPIC) {
  const nodeA = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const nodeB = await createNode({
    role: 'node',
    listen: [`/ip4/${nextLoopbackIp()}/tcp/0`],
    discovery: { mdns: false },
  })
  const docA = createDoc()
  const docB = createDoc()
  const awareA = new awarenessProtocol.Awareness(docA)
  const awareB = new awarenessProtocol.Awareness(docB)
  const errorsA = []
  const errorsB = []
  const provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
    topic,
    antiEntropyIntervalMs: 0,
    manifest: manifestA,
    onError: (e) => errorsA.push(e),
  })
  const provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
    topic,
    antiEntropyIntervalMs: 0,
    manifest: manifestB,
    onError: (e) => errorsB.push(e),
  })
  await provA.start()
  await provB.start()
  try {
    await nodeA.dial(nodeB.getMultiaddrs()[0])
  } catch {
    /* 忽略 */
  }
  const cleanup = async () => {
    for (const p of [provA, provB]) {
      try {
        await Promise.race([Promise.resolve(p?.stop()), sleep(1500)])
      } catch {
        /* 忽略 */
      }
    }
    try {
      awareA?.destroy?.()
    } catch {
      /* 忽略 */
    }
    try {
      awareB?.destroy?.()
    } catch {
      /* 忽略 */
    }
    await stopNode(nodeA)
    await stopNode(nodeB)
  }
  return {
    nodeA,
    nodeB,
    docA,
    docB,
    provA,
    provB,
    errorsA,
    errorsB,
    cleanup,
  }
}

// =====================================================================
// 1. 清单纯函数
// =====================================================================
function manifestLayer() {
  console.log('\n[1/5] 清单纯函数（构造 / 解析 / 兼容性 / 文案 / 准入）')

  const m = createRoomManifest({ roomId: ROOM_ID })
  check('manifest-default-version', m.version === ROOM_MANIFEST_VERSION, `version=${m.version}`)
  check('manifest-default-max-peers', m.maxPeers === 50, `maxPeers=${m.maxPeers}`)
  check(
    'manifest-default-element-quota',
    m.maxElementCount === MAX_ELEMENT_COUNT,
    `${m.maxElementCount}`,
  )
  check(
    'manifest-default-path-quota',
    m.maxPathPoints === MAX_PATH_POINTS,
    `${m.maxPathPoints}`,
  )
  check('manifest-room-id-kept', m.roomId === ROOM_ID, m.roomId)

  // ---- 序列化往返 ----
  const round = parseRoomManifest(serializeRoomManifest(m))
  check(
    'manifest-round-trip',
    round !== null &&
      round.version === m.version &&
      round.roomId === m.roomId &&
      round.maxPeers === m.maxPeers &&
      round.maxElementCount === m.maxElementCount &&
      round.maxPathPoints === m.maxPathPoints,
    JSON.stringify(round),
  )

  // ---- 严格拒绝垃圾输入 ----
  check('parse-rejects-empty', parseRoomManifest('') === null, '空串')
  check('parse-rejects-non-json', parseRoomManifest('not-json{') === null, '非 JSON')
  check('parse-rejects-null-text', parseRoomManifest(null) === null, 'null')
  check(
    'parse-rejects-missing-field',
    parseRoomManifest(JSON.stringify({ version: 1, roomId: ROOM_ID, maxPeers: 50 })) === null,
    '缺 maxElementCount / maxPathPoints',
  )
  check(
    'parse-rejects-bad-type',
    parseRoomManifest(
      JSON.stringify({
        version: 1,
        roomId: ROOM_ID,
        maxPeers: '50',
        maxElementCount: 1,
        maxPathPoints: 1,
      }),
    ) === null,
    'maxPeers 是字符串',
  )
  check(
    'parse-rejects-future-version',
    parseRoomManifest(serializeRoomManifest({ ...m, version: ROOM_MANIFEST_VERSION + 1 })) === null,
    '未来版本',
  )
  check(
    'parse-rejects-empty-room-id',
    parseRoomManifest(
      JSON.stringify({
        version: 1,
        roomId: '',
        maxPeers: 50,
        maxElementCount: 1,
        maxPathPoints: 1,
      }),
    ) === null,
    'roomId 为空',
  )
  check(
    'parse-rejects-oversized',
    parseRoomManifest(JSON.stringify({ ...m, roomId: 'x'.repeat(5000) })) === null,
    '体积超限',
  )

  // ---- 兼容性判定（六种原因码）----
  const other = createRoomManifest({ roomId: ROOM_ID })
  const okVerdict = checkManifestCompatibility(m, other)
  check(
    'compat-same-ok',
    okVerdict.compatible === true && okVerdict.code === null,
    JSON.stringify(okVerdict),
  )

  const cases = [
    ['manifest-missing', checkManifestCompatibility(m, null)],
    ['version-mismatch', checkManifestCompatibility(m, { ...other, version: 2 })],
    ['room-id-mismatch', checkManifestCompatibility(m, { ...other, roomId: 'other-room' })],
    ['peer-quota-mismatch', checkManifestCompatibility(m, { ...other, maxPeers: 10 })],
    ['element-quota-mismatch', checkManifestCompatibility(m, { ...other, maxElementCount: 7 })],
    ['path-quota-mismatch', checkManifestCompatibility(m, { ...other, maxPathPoints: 7 })],
  ]
  for (const [code, verdict] of cases) {
    check(
      `compat-code-${code}`,
      verdict.compatible === false && verdict.code === code,
      `code=${verdict.code}`,
    )
    const text = describeManifestRejection(code)
    check(
      `reject-text-${code}`,
      typeof text === 'string' && text.length > 0 && /[一-龥]/.test(text),
      text,
    )
  }

  // 配额必须逐项相等（不是取小的）
  const partial = checkManifestCompatibility(
    m,
    { ...other, maxPeers: 10 },
  )
  check(
    'compat-quota-not-min-merged',
    partial.compatible === false && partial.code === 'peer-quota-mismatch',
    `code=${partial.code}`,
  )

  // ---- 准入判定 ----
  check('admits-below-limit', manifestAdmits(3, m) === true, 'peers=3 / max=50')
  check('admits-at-limit', manifestAdmits(50, m) === false, 'peers=50 / max=50')
  check(
    'admits-unlimited',
    manifestAdmits(9999, { ...m, maxPeers: 0 }) === true,
    'maxPeers=0 表示不限',
  )
}

// =====================================================================
// 2. 邀请链接携带清单
// =====================================================================
function inviteLayer() {
  console.log('\n[2/5] 邀请链接携带清单')

  const key = new Uint8Array(32)
  for (let i = 0; i < key.length; i++) key[i] = (i * 7 + 3) & 0xff
  const manifest = createRoomManifest({ roomId: ROOM_ID, maxPeers: 30 })

  const href = buildInviteLink('https://app.example', {
    roomId: ROOM_ID,
    roomKey: key,
    peers: ['/ip4/127.0.0.1/tcp/4001'],
    relays: ['/ip4/127.0.0.1/tcp/4002'],
    manifest,
  })
  const parsed = parseInviteLink(href)
  check('invite-parses', parsed !== null, href.slice(0, 80))
  check(
    'invite-manifest-round-trip',
    parsed?.manifest !== null &&
      parsed?.manifest?.roomId === ROOM_ID &&
      parsed?.manifest?.maxPeers === 30 &&
      parsed?.manifest?.maxElementCount === manifest.maxElementCount &&
      parsed?.manifest?.maxPathPoints === manifest.maxPathPoints,
    JSON.stringify(parsed?.manifest),
  )
  check('invite-keeps-peers', parsed?.peers.length === 1, `peers=${parsed?.peers.length}`)
  check('invite-keeps-relays', parsed?.relays.length === 1, `relays=${parsed?.relays.length}`)
  check(
    'invite-key-round-trip',
    parsed?.roomKey.length === 32 &&
      parsed.roomKey.every((v, i) => v === key[i]),
    `keyLen=${parsed?.roomKey.length}`,
  )

  // 老链接（无 m 参数）→ manifest === null，链接仍合法
  const legacyHref = buildInviteLink('https://app.example', {
    roomId: ROOM_ID,
    roomKey: key,
  })
  const legacy = parseInviteLink(legacyHref)
  check(
    'legacy-link-manifest-null',
    legacy !== null && legacy.manifest === null,
    legacy === null ? '链接解析失败' : `manifest=${String(legacy.manifest)}`,
  )
  check(
    'legacy-link-still-valid',
    legacy !== null && legacy.roomId === ROOM_ID && legacy.roomKey.length === 32,
    '老链接仍可用',
  )

  // 清单里绝不含密钥
  const fragment = new URL(href).hash.replace(/^#/, '')
  const params = new URLSearchParams(fragment)
  const mParam = params.get('m') ?? ''
  const kParam = params.get('k') ?? ''
  check('invite-has-m-param', mParam.length > 0, `m.len=${mParam.length}`)
  check('invite-m-differs-from-k', mParam !== kParam, 'm 与 k 不是同一个值')
  const decodedM = new TextDecoder().decode(
    base64UrlDecode(mParam),
  )
  const decodedK = new TextDecoder().decode(base64UrlDecode(kParam))
  check(
    'invite-manifest-has-no-key',
    !decodedM.includes('roomKey') &&
      !decodedM.includes("k") &&
      !decodedM.includes(decodedK),
    decodedM.slice(0, 120),
  )
  check(
    'invite-manifest-json-shape',
    (() => {
      try {
        const obj = JSON.parse(decodedM)
        return (
          Object.keys(obj).sort().join(',') ===
          'maxElementCount,maxPathPoints,maxPeers,roomId,version'
        )
      } catch {
        return false
      }
    })(),
    decodedM.slice(0, 120),
  )
}

// =====================================================================
// 3. 真实节点 · 清单兼容
// =====================================================================
async function compatibleLayer() {
  console.log('\n[3/5] 真实节点：清单兼容 → 协同正常')

  const manifest = createRoomManifest({ roomId: ROOM_ID })
  const ctx = await makePair(manifest, manifest)
  try {
    await sleep(4000)

    writeElement(ctx.docA, makeElement('a'))
    writeElement(ctx.docB, makeElement('b'))
    await sleep(3000)

    const countA = elementsMap(ctx.docA).size
    const countB = elementsMap(ctx.docB).size
    check('compatible-sync-elements', countA === 2 && countB === 2, `A=${countA} B=${countB}`)

    const mA = ctx.provA.metricsSnapshot()
    const mB = ctx.provB.metricsSnapshot()
    check(
      'compatible-no-manifest-rejection',
      mA.manifestRejections === 0 && mB.manifestRejections === 0,
      `A=${mA.manifestRejections} B=${mB.manifestRejections}`,
    )
    check(
      'compatible-no-guard-error',
      (mA.errorsReported?.guard ?? 0) === 0 && (mB.errorsReported?.guard ?? 0) === 0,
      `A=${mA.errorsReported?.guard} B=${mB.errorsReported?.guard}`,
    )
    check(
      'compatible-status-connected',
      ctx.provA.statusSnapshot().state !== 'failed',
      ctx.provA.statusSnapshot().state,
    )
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

// =====================================================================
// 4. 真实节点 · 清单不兼容
// =====================================================================
async function incompatibleLayer() {
  console.log('\n[4/5] 真实节点：清单不兼容 → 明确拒绝')

  const manifestA = createRoomManifest({ roomId: ROOM_ID, maxPeers: 50 })
  const manifestB = createRoomManifest({ roomId: ROOM_ID, maxPeers: 10 })
  const ctx = await makePair(manifestA, manifestB)
  try {
    await sleep(5000)

    writeElement(ctx.docA, makeElement('a'))
    writeElement(ctx.docB, makeElement('b'))
    await sleep(3000)

    const countA = elementsMap(ctx.docA).size
    const countB = elementsMap(ctx.docB).size
    check(
      'incompatible-no-data-sync',
      countA === 1 && countB === 1,
      `A=${countA} B=${countB}（各自只有本地那一个）`,
    )

    const mA = ctx.provA.metricsSnapshot()
    const mB = ctx.provB.metricsSnapshot()
    check(
      'incompatible-rejection-counted',
      mA.manifestRejections >= 1 && mB.manifestRejections >= 1,
      `A=${mA.manifestRejections} B=${mB.manifestRejections}`,
    )
    check(
      'incompatible-guard-error-reported',
      (mA.errorsReported?.guard ?? 0) > 0 && (mB.errorsReported?.guard ?? 0) > 0,
      `A=${mA.errorsReported?.guard} B=${mB.errorsReported?.guard}`,
    )
    check(
      'incompatible-error-code',
      ctx.errorsA.some((e) => e.code === 'manifest-incompatible') &&
        ctx.errorsB.some((e) => e.code === 'manifest-incompatible'),
      `A=${ctx.errorsA.map((e) => e.code).join(',')} B=${ctx.errorsB.map((e) => e.code).join(',')}`,
    )

    const sA = ctx.provA.statusSnapshot()
    const sB = ctx.provB.statusSnapshot()
    check(
      'incompatible-status-failed',
      sA.state === 'failed' && sB.state === 'failed',
      `A=${sA.state} B=${sB.state}`,
    )
    check(
      'incompatible-status-detail-explains',
      typeof sA.detail === 'string' && sA.detail.length > 0,
      sA.detail ?? '(无)',
    )

    // 本节点一次都没跟被拒对端同步过
    const syncA = ctx.provA.metricsSnapshot().peerSyncs
    check('incompatible-no-peer-sync', syncA === 0, `peerSyncs=${syncA}`)

    // ⚠️ 这里断言的是「**数据通道被封死**」，而不是「TCP 连接消失」：
    // libp2p 的自动重拨（auto-dial / gossipsub peer exchange）会把传输层连接
    // 很快重建起来，`conn.close()` / `conn.abort()` 也拦不住。
    // 真正稳定的保证是：被拒对端**再也送不进任何数据**。
    const before = elementsMap(ctx.docA).size
    writeElement(ctx.docB, makeElement('b2'))
    await sleep(2500)
    check(
      'incompatible-later-data-blocked',
      elementsMap(ctx.docA).size === before,
      `A=${elementsMap(ctx.docA).size}（被拒后 B 再写的数据没有落地）`,
    )
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

// =====================================================================
// 5. 真实节点 · 远端越配额
// =====================================================================
async function quotaLayer() {
  console.log('\n[5/5] 真实节点：远端写入越配额 → 断开发送方（数据保留）')

  const manifest = createRoomManifest({
    roomId: ROOM_ID,
    maxElementCount: 2,
    maxPathPoints: 1000,
  })
  const ctx = await makePair(manifest, manifest)
  try {
    await sleep(4000)

    // B 连续发 3 个元素（超过清单配额 2）
    writeElement(ctx.docB, makeElement('b1'))
    writeElement(ctx.docB, makeElement('b2'))
    writeElement(ctx.docB, makeElement('b3'))
    await sleep(4000)

    const countA = elementsMap(ctx.docA).size
    const countB = elementsMap(ctx.docB).size
    check('quota-data-retained', countA === 3, `A=${countA}（数据保留，不丢弃）`)
    check('quota-local-view', countB === 3, `B=${countB}`)

    const mA = ctx.provA.metricsSnapshot()
    check('quota-violation-counted', mA.quotaViolations >= 1, `quotaViolations=${mA.quotaViolations}`)
    check(
      'quota-element-limit-exceeded',
      mA.elementLimitExceeded >= 1,
      `elementLimitExceeded=${mA.elementLimitExceeded}`,
    )
    check(
      'quota-error-reported',
      ctx.errorsA.some((e) => e.code === 'quota-violation-elements'),
      ctx.errorsA.map((e) => `${e.category}/${e.code}`).join(',').slice(0, 160),
    )

    const connected = ctx.nodeA
      .getConnections()
      .some((c) => String(c.remotePeer) === String(ctx.nodeB.peerId))
    check('quota-publisher-disconnected', !connected, connected ? '连接仍在' : '已断开')
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

let summary = ''
try {
  manifestLayer()
  inviteLayer()
  await compatibleLayer()
  await incompatibleLayer()
  await quotaLayer()
  summary = `M9：房间清单与配额协商 ${results.length} 条断言`
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
