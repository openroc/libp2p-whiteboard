/**
 * M11 烟测：运维与发布 —— Prometheus 指标导出 + 协议版本协商 + CI 口径。
 *
 * 覆盖五层：
 *
 * 1. **版本协商纯函数**（`packages/core/src/protocol/version.ts`）
 *    - `parseVersion` 解析与拒绝非法版本号；
 *    - `compareVersions` 的三态（> / < / =）与不可解析返回 null；
 *    - `negotiateProtocolVersion` 取**最高共同版本**；
 *    - 无共同版本 → `no-common-version`；空列表 → `malformed-versions`；
 *    - `describeVersionRejection` 每个码都有中文文案。
 *
 * 2. **版本线格式**
 *    - `encodeVersionLine` 的字节形状（`{"v":[...]}\n`）；
 *    - `decodeVersionLine` 往返一致；
 *    - 非法载荷 → null（不是抛错）。
 *
 * 3. **Prometheus 文本格式（纯函数）**
 *    - `escapeLabelValue` 的转义；
 *    - `renderPrometheusText` 的 HELP/TYPE **每个指标名只出现一次**
 *      （Prometheus 文本格式的硬性要求，重复声明会被解析器拒绝）；
 *    - counter 名字必须以 `_total` 结尾，gauge 不能带；
 *    - 公共标签与样本标签的合并。
 *
 * 4. **真实节点 · 版本协商握手**
 *    - 两节点同版本 → 双方都记下 `1.0.0`；
 *    - 两节点版本无交集 → 判定不兼容：拒绝该对端、状态转 `failed`、
 *      `versionIncompatibilities >= 1`、数据**不互通**。
 *
 * 5. **真实节点 · Prometheus 导出**
 *    - 对活着的 provider 取文本，形状与命名约定全部成立。
 *
 * 运行：npm run smoke:m11
 */
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  VERSION_PROTOCOL,
  compareVersions,
  createDoc,
  describeVersionRejection,
  elementsMap,
  negotiateProtocolVersion,
  parseVersion,
  writeElement,
} from '@libp2p-whiteboard/core'
import {
  VersionNegotiator,
  collectProviderMetrics,
  createPrometheusExporter,
  decodeVersionLine,
  encodeVersionLine,
  escapeLabelValue,
  renderPrometheusText,
} from '@libp2p-whiteboard/net'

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

const TOPIC = '/whiteboard/v1/m11-ops'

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

/** 起一对真实节点 + 两个 Provider */
async function makePair(providerOptionsA = {}, providerOptionsB = {}) {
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
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    onError: (e) => errorsA.push(e),
    ...providerOptionsA,
  })
  const provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    onError: (e) => errorsB.push(e),
    ...providerOptionsB,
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
  return { nodeA, nodeB, docA, docB, provA, provB, errorsA, errorsB, cleanup }
}

// =====================================================================
// 1. 版本协商纯函数
// =====================================================================
function versionPureLayer() {
  console.log('\n[1/5] 版本协商纯函数（解析 / 比较 / 选取 / 文案）')

  check('version-supported-list', Array.isArray(SUPPORTED_PROTOCOL_VERSIONS) && SUPPORTED_PROTOCOL_VERSIONS.length > 0, SUPPORTED_PROTOCOL_VERSIONS.join(','))
  check('version-protocol-path', typeof VERSION_PROTOCOL === 'string' && VERSION_PROTOCOL.startsWith('/whiteboard/version/'), VERSION_PROTOCOL)

  check('parse-valid', parseVersion('1.2.3')?.major === 1 && parseVersion('1.2.3')?.minor === 2 && parseVersion('1.2.3')?.patch === 3, '1.2.3')
  check('parse-trims', parseVersion(' 1.0.0 ')?.major === 1, '带空格')
  check('parse-rejects-two-part', parseVersion('1.0') === null, '1.0')
  check('parse-rejects-garbage', parseVersion('abc') === null, 'abc')
  check('parse-rejects-four-part', parseVersion('1.0.0.0') === null, '1.0.0.0')

  check('compare-greater', compareVersions('1.1.0', '1.0.9') === 1, '1.1.0 > 1.0.9')
  check('compare-lesser', compareVersions('1.0.0', '1.0.1') === -1, '1.0.0 < 1.0.1')
  check('compare-equal', compareVersions('2.3.4', '2.3.4') === 0, '2.3.4 == 2.3.4')
  check('compare-major-wins', compareVersions('2.0.0', '1.99.99') === 1, '2.0.0 > 1.99.99')
  check('compare-unparsable-null', compareVersions('x', '1.0.0') === null, 'x vs 1.0.0')

  // 取最高共同版本
  const pick = negotiateProtocolVersion(['1.0.0', '2.0.0'], ['1.0.0'])
  check('negotiate-picks-common', pick.version === '1.0.0', `version=${pick.version}`)
  const pickHigh = negotiateProtocolVersion(['1.0.0', '2.0.0'], ['1.0.0', '2.0.0', '3.0.0'])
  check('negotiate-picks-highest', pickHigh.version === '2.0.0', `version=${pickHigh.version}`)
  const pickNone = negotiateProtocolVersion(['1.0.0'], ['2.0.0'])
  check('negotiate-no-common', pickNone.version === null && pickNone.reason === 'no-common-version', `reason=${pickNone.reason}`)
  const pickEmpty = negotiateProtocolVersion(['1.0.0'], [])
  check('negotiate-empty-remote', pickEmpty.version === null && pickEmpty.reason === 'malformed-versions', `reason=${pickEmpty.reason}`)
  const pickBad = negotiateProtocolVersion(['1.0.0'], ['not-a-version'])
  check('negotiate-unparsable-remote', pickBad.version === null && pickBad.reason === 'no-common-version', `reason=${pickBad.reason}`)

  check('describe-no-common', describeVersionRejection('no-common-version').includes('共同'), describeVersionRejection('no-common-version'))
  check('describe-malformed', describeVersionRejection('malformed-versions').length > 0, describeVersionRejection('malformed-versions'))
  check('describe-handshake-failed', describeVersionRejection('handshake-failed').length > 0, describeVersionRejection('handshake-failed'))
}

// =====================================================================
// 2. 版本线格式
// =====================================================================
function versionLineLayer() {
  console.log('\n[2/5] 版本线格式（编码 / 解码 / 非法载荷）')

  const line = encodeVersionLine(['1.0.0'])
  const text = new TextDecoder().decode(line)
  check('line-json-shape', text === '{"v":["1.0.0"]}\n', JSON.stringify(text))
  check('line-trailing-newline', text.endsWith('\n'), '以 \\n 结尾')

  const decoded = decodeVersionLine('{"v":["1.0.0","2.0.0"]}')
  check('line-decode-ok', Array.isArray(decoded) && decoded.length === 2 && decoded[1] === '2.0.0', JSON.stringify(decoded))
  check('line-round-trip', JSON.stringify(decodeVersionLine(text.trim())) === JSON.stringify(['1.0.0']), '往返一致')

  check('line-decode-rejects-garbage', decodeVersionLine('not json') === null, 'not json')
  check('line-decode-rejects-non-array', decodeVersionLine('{"v":"1.0.0"}') === null, '{"v":"1.0.0"}')
  check('line-decode-rejects-missing-key', decodeVersionLine('{"x":1}') === null, '{"x":1}')
}

// =====================================================================
// 3. Prometheus 文本格式（纯函数）
// =====================================================================
function prometheusPureLayer() {
  console.log('\n[3/5] Prometheus 文本格式（转义 / HELP-TYPE 唯一性 / 命名约定）')

  check('escape-quote', escapeLabelValue('a"b') === 'a\\"b', escapeLabelValue('a"b'))
  check('escape-backslash', escapeLabelValue('a\\b') === 'a\\\\b', escapeLabelValue('a\\b'))
  check('escape-newline', escapeLabelValue('a\nb') === 'a\\nb', escapeLabelValue('a\nb'))

  const text = renderPrometheusText(
    [
      { name: 'demo_total', type: 'counter', help: '演示计数', value: 3 },
      { name: 'demo_total', type: 'counter', help: '演示计数', value: 4, labels: { kind: 'x' } },
      { name: 'demo_gauge', type: 'gauge', help: '演示仪表', value: 1, labels: { kind: 'y' } },
    ],
    { prefix: 'whiteboard', labels: { room: 'r1' } },
  )
  const helpLines = text.split('\n').filter((l) => l.startsWith('# HELP'))
  const typeLines = text.split('\n').filter((l) => l.startsWith('# TYPE'))
  check('prom-help-once-per-name', helpLines.length === 2, `HELP 行数=${helpLines.length}`)
  check('prom-type-once-per-name', typeLines.length === 2, `TYPE 行数=${typeLines.length}`)
  check('prom-help-content', helpLines.includes('# HELP whiteboard_demo_total 演示计数'), helpLines.join(' | '))
  check('prom-type-counter', typeLines.includes('# TYPE whiteboard_demo_total counter'), typeLines.join(' | '))
  check('prom-type-gauge', typeLines.includes('# TYPE whiteboard_demo_gauge gauge'), typeLines.join(' | '))
  check('prom-sample-common-label', text.includes('whiteboard_demo_total{room="r1"} 3'), '公共标签生效')
  check('prom-sample-merged-labels', text.includes('whiteboard_demo_total{room="r1",kind="x"} 4'), '样本标签与公共标签合并')
  check('prom-ends-with-newline', text.endsWith('\n'), '末尾换行')

  // 命名约定：counter 一律 _total，gauge 不带
  const fakeProvider = {
    metricsSnapshot: () => ({
      publishErrors: 2,
      streamErrors: 0,
      appliedUpdates: 7,
      rejected: { 'rate-limited': 1 },
      errorsReported: { sync: 3, publish: 0 },
    }),
    health: () => ({ running: true, peers: 2, elements: 5, maxElementCount: 100 }),
    relays: { entries: () => [{ id: '/ip4/127.0.0.1/tcp/1', state: 'healthy', failures: 0, successes: 2, failovers: 0 }], snapshot: () => ({ size: 1, healthy: 1, degraded: 0, down: 0, current: null }) },
    statusSnapshot: () => ({ state: 'connected' }),
    versions: { snapshot: () => ({ peers: 1, versions: { peerX: '1.0.0' }, incompatible: 0, incompatiblePeers: [] }) },
  }
  const defs = collectProviderMetrics(fakeProvider)
  const counters = defs.filter((d) => d.type === 'counter')
  const gauges = defs.filter((d) => d.type === 'gauge')
  check('prom-counter-names-total', counters.every((c) => c.name.endsWith('_total')), counters.filter((c) => !c.name.endsWith('_total')).map((c) => c.name).join(','))
  check('prom-gauge-names-no-total', gauges.every((g) => !g.name.endsWith('_total')), gauges.filter((g) => g.name.endsWith('_total')).map((g) => g.name).join(','))

  const errDef = defs.find((d) => d.name === 'error_total' && d.labels?.category === 'sync')
  check('prom-error-expanded-to-label', errDef !== undefined && errDef.value === 3, JSON.stringify(errDef))
  const rejDef = defs.find((d) => d.name === 'guard_rejected_total' && d.labels?.reason === 'rate-limited')
  check('prom-guard-rejected-expanded', rejDef !== undefined && rejDef.value === 1, JSON.stringify(rejDef))

  const statusDef = defs.find((d) => d.name === 'provider_status' && d.labels?.state === 'connected')
  check('prom-status-one-hot', statusDef !== undefined && statusDef.value === 1, JSON.stringify(statusDef))
  const statusOthers = defs.filter((d) => d.name === 'provider_status' && d.labels?.state !== 'connected')
  check('prom-status-others-zero', statusOthers.every((d) => d.value === 0), statusOthers.map((d) => `${d.labels?.state}=${d.value}`).join(','))

  const relayDef = defs.find((d) => d.name === 'relay_up' && d.labels?.relay === '/ip4/127.0.0.1/tcp/1')
  check('prom-relay-label', relayDef !== undefined && relayDef.value === 1, JSON.stringify(relayDef))

  const versionDef = defs.find((d) => d.name === 'protocol_version_info')
  check('prom-version-info-label', versionDef !== undefined && versionDef.labels?.version === '1.0.0', JSON.stringify(versionDef))

  const fullText = renderPrometheusText(defs, { prefix: 'whiteboard' })
  const fullHelp = fullText.split('\n').filter((l) => l.startsWith('# HELP'))
  const fullType = fullText.split('\n').filter((l) => l.startsWith('# TYPE'))
  const distinctNames = new Set(defs.map((d) => d.name))
  check('prom-full-help-once', fullHelp.length === distinctNames.size, `HELP=${fullHelp.length} names=${distinctNames.size}`)
  check('prom-full-type-once', fullType.length === distinctNames.size, `TYPE=${fullType.length} names=${distinctNames.size}`)
  check('prom-empty-input-empty-text', renderPrometheusText([]) === '', '空输入 → 空文本')
}

// =====================================================================
// 4. 真实节点 · 版本协商
// =====================================================================
async function negotiationLayer() {
  console.log('\n[4/5] 真实节点：协议版本协商（相同版本 / 无共同版本）')

  // ---- 4a. 同版本 ----
  const ctx = await makePair()
  try {
    await sleep(5000)
    const peerIdB = String(ctx.nodeB.peerId)
    const versionA = ctx.provA.versions.versionFor(peerIdB)
    check('negotiation-version-recorded', versionA === '1.0.0', `version=${versionA}`)
    const snapA = ctx.provA.versions.snapshot()
    check('negotiation-snapshot-peers', snapA.peers >= 1, `peers=${snapA.peers}`)
    check('negotiation-no-incompatible', snapA.incompatible === 0, `incompatible=${snapA.incompatible}`)
    const health = ctx.provA.health()
    check('negotiation-health-protocol', health.protocol?.peers >= 1 && health.protocol?.localVersions.length > 0, JSON.stringify(health.protocol))
    check('negotiation-metrics-counted', ctx.provA.metricsSnapshot().versionNegotiations >= 1, `versionNegotiations=${ctx.provA.metricsSnapshot().versionNegotiations}`)
    check('negotiation-no-incompatibility', ctx.provA.metricsSnapshot().versionIncompatibilities === 0, `versionIncompatibilities=${ctx.provA.metricsSnapshot().versionIncompatibilities}`)

    // 数据照常互通（版本协商不能挡住正常协同）
    writeElement(ctx.docA, makeElement('a'))
    writeElement(ctx.docB, makeElement('b'))
    await sleep(3000)
    check('negotiation-data-still-syncs', elementsMap(ctx.docA).size === 2 && elementsMap(ctx.docB).size === 2, `A=${elementsMap(ctx.docA).size} B=${elementsMap(ctx.docB).size}`)
  } catch (e) {
    check('unexpected-error-same-version', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }

  // ---- 4b. 无共同版本 ----
  const ctx2 = await makePair(
    { protocolVersions: ['1.0.0'] },
    { protocolVersions: ['2.0.0'] },
  )
  try {
    await sleep(6000)
    const mA = ctx2.provA.metricsSnapshot()
    const mB = ctx2.provB.metricsSnapshot()
    check('incompatible-counted', mA.versionIncompatibilities >= 1 && mB.versionIncompatibilities >= 1, `A=${mA.versionIncompatibilities} B=${mB.versionIncompatibilities}`)
    check('incompatible-guard-reported', (mA.errorsReported?.guard ?? 0) > 0, `A guard=${mA.errorsReported?.guard}`)
    check('incompatible-error-code', ctx2.errorsA.some((e) => e.code === 'version-incompatible'), ctx2.errorsA.map((e) => e.code).join(','))
    check('incompatible-status-failed', ctx2.provA.statusSnapshot().state === 'failed', ctx2.provA.statusSnapshot().state)

    // 数据不互通
    writeElement(ctx2.docA, makeElement('a'))
    writeElement(ctx2.docB, makeElement('b'))
    await sleep(3000)
    check('incompatible-no-data-sync', elementsMap(ctx2.docA).size === 1 && elementsMap(ctx2.docB).size === 1, `A=${elementsMap(ctx2.docA).size} B=${elementsMap(ctx2.docB).size}`)

    // 不兼容的 peer 被记账
    const snapA = ctx2.provA.versions.snapshot()
    check('incompatible-peer-recorded', snapA.incompatiblePeers.length >= 1, snapA.incompatiblePeers.join(','))
  } catch (e) {
    check('unexpected-error-incompatible', false, String(e?.stack ?? e))
  } finally {
    await ctx2.cleanup()
  }
}

// =====================================================================
// 5. 真实节点 · Prometheus 导出
// =====================================================================
async function prometheusLiveLayer() {
  console.log('\n[5/5] 真实节点：Prometheus 文本导出')

  const ctx = await makePair()
  try {
    await sleep(4000)
    writeElement(ctx.docA, makeElement('a'))
    await sleep(2000)

    const exporter = createPrometheusExporter(ctx.provA, { prefix: 'whiteboard' })
    const text = exporter.scrape()
    check('live-scrape-not-empty', text.length > 0, `长度=${text.length}`)
    check('live-has-publish-errors', text.includes('whiteboard_publish_errors_total'), '存在 publish_errors_total')
    check('live-has-status', text.includes('whiteboard_provider_status{state="'), '存在 provider_status')
    check('live-has-version-total', text.includes('whiteboard_version_negotiations_total'), '存在 version_negotiations_total')
    check('live-has-room-elements', text.includes('whiteboard_room_elements'), '存在 room_elements')

    const names = text
      .split('\n')
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .map((l) => l.split(/[{ ]/)[0])
    const dupNames = names.filter((n, i) => names.indexOf(n) !== i)
    // 同一指标名出现多次是正常的（不同 label），但**样本行**不能重复
    const sampleLines = text.split('\n').filter((l) => l.length > 0 && !l.startsWith('#'))
    const dupSamples = sampleLines.filter((l, i) => sampleLines.indexOf(l) !== i)
    check('live-no-duplicate-sample-lines', dupSamples.length === 0, dupSamples.slice(0, 3).join(' | '))
    check('live-counter-names-end-total', text.split('\n').filter((l) => l.includes('whiteboard_') && l.startsWith('# TYPE') && l.endsWith(' counter')).every((l) => l.includes('_total ')), 'counter 一律 _total')

    const defs = exporter.collect()
    check('live-collect-not-empty', defs.length > 0, `条数=${defs.length}`)
    check('live-collect-has-relay-pool', defs.some((d) => d.name === 'relay_pool_size'), 'relay_pool_size 存在')
  } catch (e) {
    check('unexpected-error-prometheus', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }
}

let summary = ''
try {
  versionPureLayer()
  versionLineLayer()
  prometheusPureLayer()
  await negotiationLayer()
  await prometheusLiveLayer()
  summary = `M11：运维与发布（Prometheus 导出 / 协议版本协商）${results.length} 条断言`
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
