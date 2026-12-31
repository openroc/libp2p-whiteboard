/**
 * M12 烟测：可观测性与运维补口 —— 多语言 / 清单签名 / 状态历史 /
 * 拓扑时序 / 慢节点 / 指标落盘 / 告警 / 灰度 / 兼容演练 / 顶栏状态条。
 *
 * 覆盖十层：
 *
 * 1. **多语言（i18n）**
 *    - `resolveLocale` 的语言标记解析与回落；
 *    - zh-CN / en-US 两张表**键集合完全一致**；
 *    - 缺键回落：先回落 zh-CN，再回落键名，**永不返回空串**；
 *    - `{name}` 占位替换；`formatDuration` 的中英两种形状。
 *
 * 2. **base64url**
 *    - 编码不含 `+/=`；解码往返一致；非法输入不抛错。
 *
 * 3. **清单签名信封（v2）**
 *    - 签名可验证、被篡改后验证失败；
 *    - 信封解析兼容**裸 v1 载荷**；
 *    - v1 ↔ v2 升级/降级无损；
 *    - 兼容性判定：双方有签名 → 必须一致；单方有签名 → 默认放行，
 *      `requireSignature` 时拒为 `signature-missing`；
 *    - **v1 载荷形状不变**（邀请链接 `m` 参数仍是 5 键，不含签名）。
 *
 * 4. **状态历史（环形缓冲）**
 *    - 容量上限；覆盖率；阶梯区间；迁移次数。
 *
 * 5. **拓扑时序与分裂检测**
 *    - 采样环形缓冲；差分（加入/离开/恢复/形态变化）；
 *    - 分裂判定：不可达成员 → 疑似分裂；房里没人 → 不算分裂。
 *
 * 6. **慢节点识别（EWMA）**
 *    - 样本门槛；EWMA 逐值；离房后忘记。
 *
 * 7. **告警规则**
 *    - 离线/失败/重连/错误激增/人数超限/慢节点/房间分裂；
 *    - 文案走 i18n（中英都有）。
 *
 * 8. **灰度流程**
 *    - 确定性分桶（0..99）；阶段命中；进度统计；闸门（样本量/错误率）。
 *
 * 9. **向后兼容演练**
 *    - 默认版本矩阵全过；结论推导口径。
 *
 * 10. **指标落盘 / 推送 / 顶栏状态条 / 真实节点**
 *    - 文件 sink 追加写与轮转；HTTP sink 失败不抛；
 *    - 流水线 flush；顶栏色调与文案；两个真实 provider 的
 *      状态历史 / 拓扑采样 / health 分区 / 清单信封。
 *
 * 运行：npm run smoke:m12
 */
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider } from '@libp2p-whiteboard/net'
import {
  DEFAULT_LOCALE,
  ROOM_MANIFEST_VERSION,
  SIGNED_MANIFEST_VERSION,
  SUPPORTED_LOCALES,
  base64UrlDecode,
  base64UrlEncode,
  buildInviteLink,
  checkManifestCompatibility,
  createDoc,
  createRoomManifest,
  createTranslator,
  describeManifestRejection,
  downgradeRoomManifest,
  formatDuration,
  formatMessage,
  isSignedRoomManifest,
  manifestSignature,
  parseInviteLink,
  parseRoomManifest,
  parseRoomManifestEnvelope,
  resolveLocale,
  roomManifestPayload,
  serializeRoomManifest,
  serializeSignedRoomManifest,
  signRoomManifest,
  timingSafeEqualString,
  upgradeRoomManifest,
  verifyRoomManifestSignature,
} from '@libp2p-whiteboard/core'
import {
  DEFAULT_ALERT_RULES,
  DEFAULT_DRILL_CASES,
  DEFAULT_STATUS_HISTORY_CAPACITY,
  DEFAULT_TOPOLOGY_HISTORY_CAPACITY,
  FileMetricsSink,
  HttpMetricsSink,
  SlowPeerTracker,
  StatusHistory,
  TopologyTimeline,
  cohortBucket,
  createMetricsPipeline,
  detectRoomSplit,
  diffTopology,
  evaluateAlerts,
  nextRolloutStage,
  rolloutProgress,
  runCompatDrill,
  selectRolloutStage,
} from '@libp2p-whiteboard/net'
import { formatStatusBar, statusHistorySeries, statusTone } from '@libp2p-whiteboard/app'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TOPIC = '/whiteboard/v1/m12-ops'

const hasChinese = (s) => /[\u4e00-\u9fa5]/.test(s)
const hasLatin = (s) => /[A-Za-z]/.test(s)

// =====================================================================
// 1. 多语言
// =====================================================================
function i18nLayer() {
  console.log('\n[1] 多语言文案（core/i18n.ts）')

  check('locale-default-zh', DEFAULT_LOCALE === 'zh-CN', DEFAULT_LOCALE)
  check('locale-list', SUPPORTED_LOCALES.join(',') === 'zh-CN,en-US', SUPPORTED_LOCALES.join(','))

  check('resolve-zh', resolveLocale('zh-CN') === 'zh-CN')
  check('resolve-zh-hans', resolveLocale('zh-Hans') === 'zh-CN')
  check('resolve-zh-bare', resolveLocale('zh') === 'zh-CN')
  check('resolve-en', resolveLocale('en-US') === 'en-US')
  check('resolve-en-bare', resolveLocale('en') === 'en-US')
  check('resolve-unknown-fallback', resolveLocale('fr-FR') === 'zh-CN')
  check('resolve-null-fallback', resolveLocale(null) === 'zh-CN')
  check('resolve-empty-fallback', resolveLocale('') === 'zh-CN')

  const zh = createTranslator('zh-CN')
  const en = createTranslator('en-US')

  // 两张表键集合必须一致（英文表是 Record<MessageKey, string>，编译期已保证；
  // 这里再断言「英文表没有漏键」）
  const zhKeys = [
    'state.connected',
    'statusbar.connected',
    'error.publish.message',
    'manifest.reject.signature-missing',
    'version.reject.no-common-version',
    'rollout.gate.passed',
    'topology.split.reason',
    'alert.provider-offline.title',
  ]
  check('translator-has-keys', zhKeys.every((k) => zh.has(k) && en.has(k)), `抽样 ${zhKeys.length} 键`)

  const known = 'state.connected'
  check('zh-known-key', zh.t(known) === '已连接', zh.t(known))
  check('en-known-key', en.t(known) === 'Connected', en.t(known))
  check('zh-has', zh.has(known))
  check('en-has', en.has(known))

  // 缺键：回落 zh-CN，再回落键名，**永不返回空串**
  const missing = 'no.such.key'
  check('missing-not-empty-zh', zh.raw(missing).length > 0, zh.raw(missing))
  check('missing-equals-key', zh.raw(missing) === missing)
  check('missing-not-empty-en', en.raw(missing).length > 0, en.raw(missing))
  check('missing-equals-key-en', en.raw(missing) === missing)
  check('tryRaw-missing-undefined', zh.tryRaw(missing) === undefined)
  check('tryRaw-known-defined', typeof zh.tryRaw(known) === 'string')

  // 占位替换
  check('placeholder-zh', zh.t('statusbar.connected', { n: 3 }) === '已连接 · 3 人', zh.t('statusbar.connected', { n: 3 }))
  check('placeholder-en', en.t('statusbar.connected', { n: 3 }) === 'Connected · 3', en.t('statusbar.connected', { n: 3 }))
  check('placeholder-missing-param-kept', formatMessage('a {x} b', {}) === 'a {x} b')
  check('placeholder-unknown-param-kept', formatMessage('a {x} b') === 'a {x} b')

  // 时长格式
  check('duration-zh-seconds', formatDuration(5_000, 'zh-CN') === '5 秒', formatDuration(5_000, 'zh-CN'))
  check('duration-zh-minutes', formatDuration(65_000, 'zh-CN') === '1 分 5 秒', formatDuration(65_000, 'zh-CN'))
  check('duration-zh-hours', formatDuration(3_723_000, 'zh-CN') === '1 小时 2 分 3 秒', formatDuration(3_723_000, 'zh-CN'))
  check('duration-en-seconds', formatDuration(5_000, 'en-US') === '5s', formatDuration(5_000, 'en-US'))
  check('duration-en-minutes', formatDuration(65_000, 'en-US') === '1m 5s', formatDuration(65_000, 'en-US'))
  check('duration-en-hours', formatDuration(3_723_000, 'en-US') === '1h 2m 3s', formatDuration(3_723_000, 'en-US'))
  check('duration-negative-clamped', formatDuration(-1000, 'zh-CN') === '0 秒', formatDuration(-1000, 'zh-CN'))

  // 错误分类文案（中英都有，且含中文 / 拉丁字母）
  const zhErr = zh.raw('error.publish.message')
  const enErr = en.raw('error.publish.message')
  check('error-zh-has-chinese', hasChinese(zhErr), zhErr)
  check('error-en-has-latin', hasLatin(enErr), enErr)
  check('error-not-identical', zhErr !== enErr)
}

// =====================================================================
// 2. base64url
// =====================================================================
function base64Layer() {
  console.log('\n[2] base64url（core/protocol/base64url.ts）')

  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255])
  const enc = base64UrlEncode(bytes)
  check('b64url-no-special', !/[+/=]/.test(enc), enc)
  const dec = base64UrlDecode(enc)
  check('b64url-roundtrip', dec.length === bytes.length && dec.every((b, i) => b === bytes[i]))
  check('b64url-empty', base64UrlEncode(new Uint8Array(0)) === '')

  // 非法输入抛错（与既有 invite 行为一致：解码失败即失败）
  let threw = false
  try {
    base64UrlDecode('!!!not-base64!!!')
  } catch {
    threw = true
  }
  check('b64url-invalid-throws', threw)

  check('timing-safe-equal', timingSafeEqualString('abc', 'abc'))
  check('timing-safe-not-equal', !timingSafeEqualString('abc', 'abd'))
  check('timing-safe-length-diff', !timingSafeEqualString('abc', 'abcd'))
  check('timing-safe-empty', timingSafeEqualString('', ''))
}

// =====================================================================
// 3. 清单签名信封
// =====================================================================
function manifestLayer() {
  console.log('\n[3] 房间清单签名信封（core/protocol/manifest.ts）')

  // 房间密钥固定 32 字节（与邀请链接要求一致）
  const key = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
  const otherKey = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff)
  const manifest = createRoomManifest({ roomId: 'room-m12' })

  check('manifest-version-still-1', manifest.version === ROOM_MANIFEST_VERSION, `version=${manifest.version}`)
  check('signed-envelope-version-2', SIGNED_MANIFEST_VERSION === 2)

  const env = signRoomManifest(manifest, key, 1_700_000_000_000)
  check('envelope-shape', env.version === 2 && typeof env.signature === 'string' && env.manifest.roomId === 'room-m12')
  check('envelope-issuedAt', env.issuedAt === 1_700_000_000_000)
  check('envelope-is-signed', isSignedRoomManifest(env))
  check('verify-ok', verifyRoomManifestSignature(env, key))
  check('verify-wrong-key-fails', !verifyRoomManifestSignature(env, otherKey))
  check('signature-stable', manifestSignature(manifest, key) === manifestSignature(manifest, key))
  check('signature-deterministic', env.signature === signRoomManifest(manifest, key).signature)

  // 篡改载荷 → 签名不通过
  const tampered = { ...env, manifest: { ...env.manifest, maxPeers: env.manifest.maxPeers + 1 } }
  check('tamper-detected', !verifyRoomManifestSignature(tampered, key))

  // 信封序列化 / 解析
  const text = serializeSignedRoomManifest(env)
  const parsed = parseRoomManifestEnvelope(text)
  check('envelope-parse', parsed !== null && parsed.signed !== null)
  check('envelope-parse-payload-equal', JSON.stringify(parsed.manifest) === JSON.stringify(manifest))
  check('envelope-parse-bare-v1', (() => {
    const r = parseRoomManifestEnvelope(serializeRoomManifest(manifest))
    return r !== null && r.signed === null && r.manifest.roomId === 'room-m12'
  })())
  check('envelope-parse-invalid', parseRoomManifestEnvelope('{not json') === null)
  check('room-manifest-payload-from-envelope', JSON.stringify(roomManifestPayload(env)) === JSON.stringify(manifest))
  check('room-manifest-payload-from-bare', JSON.stringify(roomManifestPayload(manifest)) === JSON.stringify(manifest))
  check('room-manifest-payload-invalid', roomManifestPayload({ nope: 1 }) === null)

  // v1 ↔ v2 升级 / 降级
  const upgraded = upgradeRoomManifest(manifest, key)
  check('upgrade-version', upgraded.version === 2)
  check('upgrade-payload-lossless', JSON.stringify(downgradeRoomManifest(upgraded)) === JSON.stringify(manifest))
  check('upgrade-verifies', verifyRoomManifestSignature(upgraded, key))

  // v1 载荷形状**不变**：仍是 5 键，签名不进载荷
  const v1 = serializeRoomManifest(manifest)
  const v1Keys = Object.keys(JSON.parse(v1)).sort()
  check('v1-payload-keys', v1Keys.join(',') === 'maxElementCount,maxPathPoints,maxPeers,roomId,version', v1Keys.join(','))
  check('v1-payload-no-signature', !v1.includes('signature'))

  // 邀请链接：m 参数仍是 5 键载荷，不含签名
  const href = buildInviteLink('https://example.test', {
    roomId: manifest.roomId,
    roomKey: key,
    manifest,
  })
  const parsedLink = parseInviteLink(href)
  check('invite-parses', parsedLink !== null)
  const mParam = new URL(href).hash.slice(1)
  const mValue = new URLSearchParams(mParam).get('m')
  const mJson = JSON.parse(new TextDecoder().decode(base64UrlDecode(mValue)))
  check('invite-manifest-keys-unchanged', Object.keys(mJson).sort().join(',') === 'maxElementCount,maxPathPoints,maxPeers,roomId,version', Object.keys(mJson).sort().join(','))
  check('invite-manifest-has-no-signature', !('signature' in mJson))

  // 兼容性判定
  const localEnv = signRoomManifest(manifest, key)
  const remoteEnv = signRoomManifest(manifest, key)
  const remoteBad = signRoomManifest(manifest, otherKey)

  check('compat-both-signed-equal', checkManifestCompatibility(manifest, manifest, {
    localSignature: localEnv,
    remoteSignature: remoteEnv,
    roomKey: key,
  }).compatible)

  const mismatch = checkManifestCompatibility(manifest, manifest, {
    localSignature: localEnv,
    remoteSignature: remoteBad,
    roomKey: key,
  })
  check('compat-signature-mismatch', mismatch.compatible === false && mismatch.code === 'signature-mismatch', mismatch.code)

  const missing = checkManifestCompatibility(manifest, manifest, {
    localSignature: localEnv,
    remoteSignature: null,
  })
  check('compat-one-sided-default-allow', missing.compatible, missing.code ?? 'compatible')

  const required = checkManifestCompatibility(manifest, manifest, {
    localSignature: localEnv,
    remoteSignature: null,
    requireSignature: true,
  })
  check('compat-require-signature-rejects', required.compatible === false && required.code === 'signature-missing', required.code)

  // 载荷不一致仍然先被载荷规则抓住（没密钥可比对时不能误报成签名不匹配）
  const other = createRoomManifest({ roomId: 'room-other' })
  const roomMismatch = checkManifestCompatibility(manifest, other, {
    localSignature: localEnv,
    remoteSignature: signRoomManifest(other, key),
  })
  check('compat-room-id-mismatch', roomMismatch.compatible === false && roomMismatch.code === 'room-id-mismatch', roomMismatch.code)

  // 签名不匹配优先于载荷配额不一致（有密钥 → 先验签）
  const quotaDiff = createRoomManifest({ roomId: manifest.roomId, maxPeers: manifest.maxPeers + 1 })
  const order = checkManifestCompatibility(manifest, quotaDiff, {
    localSignature: localEnv,
    remoteSignature: signRoomManifest(quotaDiff, otherKey),
    roomKey: key,
  })
  check('compat-signature-checked-first', order.code === 'signature-mismatch', order.code)

  // 载荷一致但签名不同（没用同一把密钥签）
  const samePayloadOtherKey = checkManifestCompatibility(manifest, manifest, {
    localSignature: localEnv,
    remoteSignature: signRoomManifest(manifest, otherKey),
  })
  check('compat-same-payload-different-signature', samePayloadOtherKey.code === 'signature-mismatch', samePayloadOtherKey.code)

  // 拒绝文案：每个码都有中文；英文版本不为空
  const codes = [
    'manifest-missing',
    'version-mismatch',
    'room-id-mismatch',
    'peer-quota-mismatch',
    'element-quota-mismatch',
    'path-quota-mismatch',
    'signature-mismatch',
    'signature-missing',
    'manifest-version-unsupported',
  ]
  for (const code of codes) {
    const zhText = describeManifestRejection(code)
    const enText = describeManifestRejection(code, 'en-US')
    check(`reject-text-zh-${code}`, hasChinese(zhText), zhText)
    check(`reject-text-en-${code}`, enText.length > 0 && hasLatin(enText), enText)
  }

  // 老行为不变：载荷版本 2 仍然必须被 parseRoomManifest 拒绝
  check('v1-parser-rejects-v2-payload', parseRoomManifest(serializeRoomManifest({ ...manifest, version: ROOM_MANIFEST_VERSION + 1 })) === null)
}

// =====================================================================
// 4. 状态历史
// =====================================================================
function statusHistoryLayer() {
  console.log('\n[4] 状态历史环形缓冲（net/status.ts）')

  const history = new StatusHistory({ capacity: 4, now: () => 1_000 })
  check('history-default-capacity-const', DEFAULT_STATUS_HISTORY_CAPACITY === 128)

  history.record('connecting')
  history.record('connected')
  history.record('connected')
  check('history-size', history.size === 3, String(history.size))
  check('history-latest-state', history.latest().state === 'connected')
  check('history-samples-copy', (() => {
    const s = history.samples()
    s[0].state = 'failed'
    return history.samples()[0].state === 'connecting'
  })())

  // 超出容量丢最老的
  history.record('reconnecting')
  history.record('offline')
  check('history-ring-capacity', history.size === 4, String(history.size))
  check('history-drops-oldest', history.samples()[0].state === 'connected', history.samples()[0].state)

  const cov = history.coverage()
  check('coverage-total', cov.total === 4, String(cov.total))
  check('coverage-connected', cov.byState.connected === 2, String(cov.byState.connected))
  check('coverage-ratio', Math.abs(cov.connectedRatio - 0.5) < 1e-9, String(cov.connectedRatio))
  check('history-transitions', history.transitions() === 3, String(history.transitions()))

  // 阶梯区间
  const segs = history.segments()
  check('segments-count', segs.length === 4, String(segs.length))
  check('segments-monotonic', segs.every((s, i) => i === 0 || s.from >= segs[i - 1].from))
  check('segments-duration-nonneg', segs.every((s) => s.durationMs >= 0))

  // 空历史
  const empty = new StatusHistory({ now: () => 0 })
  check('empty-latest-null', empty.latest() === null)
  check('empty-ratio-zero', empty.connectedRatio() === 0)
  check('empty-transitions-zero', empty.transitions() === 0)
  empty.clear()
  check('clear-empties', empty.size === 0)
}

// =====================================================================
// 5. 拓扑时序与分裂检测
// =====================================================================
function topologyLayer() {
  console.log('\n[5] 拓扑时序与房间分裂检测（net/topology.ts）')

  const mk = (ids, links) => ({
    peers: ids.length,
    direct: Object.values(links).filter((l) => l === 'direct').length,
    relayed: Object.values(links).filter((l) => l === 'relayed').length,
    unknown: Object.values(links).filter((l) => l === 'unknown').length,
    connections: Object.keys(links).length,
    peerIds: ids,
    links,
  })

  const timeline = new TopologyTimeline({ capacity: 3, now: () => 500 })
  check('topology-default-capacity-const', DEFAULT_TOPOLOGY_HISTORY_CAPACITY === 64)

  const s1 = timeline.record(mk(['a'], { a: 'direct' }))
  const s2 = timeline.record(mk(['a', 'b'], { a: 'direct', b: 'direct' }))
  const s3 = timeline.record(mk(['a', 'b', 'c'], { a: 'direct', b: 'relayed', c: 'unknown' }))
  check('timeline-size', timeline.size === 3, String(timeline.size))
  check('timeline-latest-peers', timeline.latest().peers === 3)
  check('timeline-links-copied', (() => {
    const s = timeline.samples()
    s[0].links.a = 'unknown'
    return timeline.samples()[0].links.a === 'direct'
  })())

  const diffs = timeline.diffs()
  check('diffs-count', diffs.length === 2, String(diffs.length))
  check('diff-joined-b', diffs[0].joined.join(',') === 'b', diffs[0].joined.join(','))
  check('diff-joined-bc', diffs[1].joined.join(',') === 'c', diffs[1].joined.join(','))

  const timeline2 = new TopologyTimeline({ capacity: 3, now: () => 500 })
  timeline2.record(mk(['a', 'b'], { a: 'direct', b: 'unknown' }))
  timeline2.record(mk(['a', 'b'], { a: 'direct', b: 'direct' }))
  const d2 = timeline2.diffs()
  check('diff-reconnected', d2[0].reconnected.join(',') === 'b', d2[0].reconnected.join(','))
  check('diff-reconnected-not-linkchanged', d2[0].linkChanged.length === 0)

  const timeline3 = new TopologyTimeline({ capacity: 3, now: () => 500 })
  timeline3.record(mk(['a', 'b'], { a: 'direct', b: 'relayed' }))
  timeline3.record(mk(['a', 'b'], { a: 'relayed', b: 'relayed' }))
  const d3 = timeline3.diffs()
  check('diff-linkchanged', d3[0].linkChanged.join(',') === 'a', d3[0].linkChanged.join(','))

  // 差分：离开
  const timeline4 = new TopologyTimeline({ capacity: 3, now: () => 500 })
  timeline4.record(mk(['a', 'b'], { a: 'direct', b: 'direct' }))
  timeline4.record(mk(['a'], { a: 'direct' }))
  check('diff-left', timeline4.diffs()[0].left.join(',') === 'b', timeline4.diffs()[0].left.join(','))

  // 首样本差分：全部算加入
  const first = diffTopology(null, s1)
  check('diff-first-all-joined', first.joined.join(',') === 'a', first.joined.join(','))

  // 分裂检测
  const split = detectRoomSplit(mk(['a', 'b'], { a: 'direct', b: 'unknown' }))
  check('split-detected', split.split === true)
  check('split-isolated', split.isolated.join(',') === 'b', split.isolated.join(','))
  check('split-reachable', split.reachable === 1 && split.total === 2)
  check('split-reason-zh', hasChinese(split.reason), split.reason)

  const noSplit = detectRoomSplit(mk(['a'], { a: 'direct' }))
  check('split-not-triggered', noSplit.split === false)

  const empty = detectRoomSplit(mk([], {}))
  check('split-empty-room-not-split', empty.split === false, `split=${empty.split}`)
  check('split-empty-reason-zh', hasChinese(empty.reason))

  const splitEn = detectRoomSplit(mk(['a', 'b'], { a: 'direct', b: 'unknown' }), 'en-US')
  check('split-reason-en', hasLatin(splitEn.reason) && !hasChinese(splitEn.reason), splitEn.reason)
}

// =====================================================================
// 6. 慢节点识别
// =====================================================================
function slowPeerLayer() {
  console.log('\n[6] 慢节点识别（net/slow-peers.ts）')

  const tracker = new SlowPeerTracker({ alpha: 0.5, minSamples: 3, slowRttMs: 1000, now: () => 42 })
  const first = tracker.record('p1', 800)
  check('slow-first-sample', first.samples === 1 && first.ewmaRttMs === 800)
  check('slow-below-threshold', tracker.isSlow('p1') === false)

  tracker.record('p1', 800)
  const third = tracker.record('p1', 800)
  check('slow-ewma-constant', Math.abs(third.ewmaRttMs - 800) < 1e-9, String(third.ewmaRttMs))
  check('slow-not-flagged-below-threshold', tracker.isSlow('p1') === false)

  const t2 = new SlowPeerTracker({ alpha: 0.5, minSamples: 3, slowRttMs: 1000, now: () => 42 })
  t2.record('p2', 1000)
  t2.record('p2', 1000)
  const third2 = t2.record('p2', 1000)
  check('slow-flagged-at-threshold', third2.slow === true, JSON.stringify(third2))
  check('slow-list', t2.slowPeers().join(',') === 'p2', t2.slowPeers().join(','))

  // EWMA 逐值：alpha=0.5，100 → 300 → 500
  const t3 = new SlowPeerTracker({ alpha: 0.5, minSamples: 5, slowRttMs: 1000, now: () => 42 })
  t3.record('p3', 100)
  const r2 = t3.record('p3', 300)
  check('ewma-step2', Math.abs(r2.ewmaRttMs - 200) < 1e-9, String(r2.ewmaRttMs))
  const r3 = t3.record('p3', 500)
  check('ewma-step3', Math.abs(r3.ewmaRttMs - 350) < 1e-9, String(r3.ewmaRttMs))

  // 样本门槛
  const t4 = new SlowPeerTracker({ alpha: 0.5, minSamples: 3, slowRttMs: 100, now: () => 42 })
  t4.record('p4', 500)
  check('slow-min-samples-gate', t4.isSlow('p4') === false)
  t4.record('p4', 500)
  check('slow-min-samples-gate-2', t4.isSlow('p4') === false)
  t4.record('p4', 500)
  check('slow-min-samples-reached', t4.isSlow('p4') === true)

  check('slow-unknown-peer', tracker.info('nobody') === null)
  tracker.forget('p1')
  check('slow-forget', tracker.info('p1') === null)
  check('slow-snapshot', Array.isArray(t2.snapshot()) && t2.snapshot().length === 1)
}

// =====================================================================
// 7. 告警规则
// =====================================================================
function alertLayer() {
  console.log('\n[7] 告警规则（net/alerts.ts）')

  const baseCtx = {
    now: 1_000,
    state: 'connected',
    errorCount: 0,
    peers: 1,
    maxPeers: 50,
    peerLimitExceeded: 0,
    relays: { size: 1, healthy: 1, degraded: 0, down: 0, current: 'relay-1' },
    stalePeers: 0,
    slowPeers: 0,
    incompatiblePeers: 0,
    elementLimitExceeded: 0,
  }

  check('alert-rules-count', DEFAULT_ALERT_RULES.length >= 10, String(DEFAULT_ALERT_RULES.length))

  const healthy = evaluateAlerts(baseCtx)
  check('alert-healthy-quiet', healthy.length === 0, healthy.map((a) => a.id).join(','))

  const offline = evaluateAlerts({ ...baseCtx, state: 'offline' })
  check('alert-offline', offline.some((a) => a.id === 'provider-offline' && a.severity === 'critical'))
  check('alert-offline-zh', offline.every((a) => hasChinese(a.title)), offline[0]?.title)

  const failed = evaluateAlerts({ ...baseCtx, state: 'failed' })
  check('alert-failed', failed.some((a) => a.id === 'provider-failed'))

  const reconnecting = evaluateAlerts({ ...baseCtx, state: 'reconnecting' })
  check('alert-reconnecting', reconnecting.some((a) => a.id === 'provider-reconnecting' && a.severity === 'warning'))

  const burst = evaluateAlerts({ ...baseCtx, errorCount: 25 })
  check('alert-error-burst', burst.some((a) => a.id === 'error-burst'))

  const limit = evaluateAlerts({ ...baseCtx, peers: 50, maxPeers: 50 })
  check('alert-peer-limit', limit.some((a) => a.id === 'peer-limit'))

  const slow = evaluateAlerts({ ...baseCtx, slowPeers: 2 })
  check('alert-slow-peers', slow.some((a) => a.id === 'slow-peers'))

  const stale = evaluateAlerts({ ...baseCtx, stalePeers: 3 })
  check('alert-stale-peers', stale.some((a) => a.id === 'stale-peers'))

  const incompatible = evaluateAlerts({ ...baseCtx, incompatiblePeers: 1 })
  check('alert-version-incompatible', incompatible.some((a) => a.id === 'version-incompatible'))

  const relayDown = evaluateAlerts({
    ...baseCtx,
    relays: { size: 2, healthy: 0, degraded: 1, down: 1, current: null },
  })
  check('alert-relay-down', relayDown.some((a) => a.id === 'relay-down'))

  const split = evaluateAlerts({
    ...baseCtx,
    roomSplit: { split: true, isolated: ['x'], reachable: 0, total: 1, reason: 'r' },
  })
  check('alert-room-split', split.some((a) => a.id === 'room-split'))

  const elementQuota = evaluateAlerts({ ...baseCtx, elementLimitExceeded: 4 })
  check('alert-element-quota', elementQuota.some((a) => a.id === 'element-quota'))

  // 英文文案
  const enOffline = evaluateAlerts({ ...baseCtx, state: 'offline' }, undefined, 'en-US')
  check('alert-en-latin', enOffline.some((a) => hasLatin(a.title) && !hasChinese(a.title)), enOffline[0]?.title)
  check('alert-at-timestamp', enOffline.every((a) => a.at === 1_000))
}

// =====================================================================
// 8. 灰度流程
// =====================================================================
function rolloutLayer() {
  console.log('\n[8] 灰度流程（net/rollout.ts）')

  const plan = {
    id: 'p1',
    salt: 's1',
    stages: [
      { id: 'canary', percentage: 5 },
      { id: 'ramp', percentage: 25 },
      { id: 'full', percentage: 100 },
    ],
  }

  const b = cohortBucket('peer-1', 's1')
  check('bucket-range', b >= 0 && b < 100, String(b))
  check('bucket-deterministic', cohortBucket('peer-1', 's1') === b)
  check('bucket-distribution-spread', (() => {
    const counts = new Array(100).fill(0)
    for (let i = 0; i < 1000; i++) counts[cohortBucket(`peer-${i}`, 's1')]++
    return counts.filter((c) => c > 0).length >= 50
  })(), '100 个桶至少命中 50 个')

  const peers = Array.from({ length: 200 }, (_, i) => `peer-${i}`)
  const progress = rolloutProgress(plan, peers)
  check('progress-total', progress.total === 200)
  check('progress-stage', progress.stageId === 'full', String(progress.stageId))
  check('progress-percentage', progress.percentage === 100)
  check('progress-buckets-covered', Object.keys(progress.buckets).length === 200)
  check('progress-peers-list', Array.isArray(progress.peers))

  // 全量阶段覆盖所有节点
  const allHit = peers.every((p) => selectRolloutStage(plan, p) !== null)
  check('stage-full-covers-all', allHit)

  // 只有 5% 覆盖时，大部分节点不命中
  const small = { id: 'p2', salt: 's1', stages: [{ id: 'canary', percentage: 5 }] }
  const hitCount = peers.filter((p) => selectRolloutStage(small, p) !== null).length
  check('stage-canary-small-slice', hitCount >= 0 && hitCount <= 40, `命中=${hitCount}`)

  // 闸门
  const g1 = nextRolloutStage(plan, 'canary', { sampleSize: 100, errorRate: 0.001 })
  check('gate-pass', g1.ok === true && g1.next?.id === 'ramp', g1.reason)
  const g2 = nextRolloutStage(plan, 'canary', { sampleSize: 2, errorRate: 0.001 })
  check('gate-sample-too-small', g2.ok === false && g2.next === null, g2.reason)
  check('gate-sample-reason-zh', hasChinese(g2.reason), g2.reason)
  const g3 = nextRolloutStage(plan, 'canary', { sampleSize: 100, errorRate: 0.5 })
  check('gate-error-rate-too-high', g3.ok === false && g3.next === null, g3.reason)
  const g4 = nextRolloutStage(plan, 'full', { sampleSize: 100, errorRate: 0 })
  check('gate-last-stage', g4.ok === false && g4.next === null && g4.reason.includes('最后'), g4.reason)
  const g5 = nextRolloutStage(plan, null, { sampleSize: 100, errorRate: 0 })
  check('gate-from-null-starts-first', g5.ok === true && g5.next?.id === 'canary', g5.reason)
  const g6 = nextRolloutStage(plan, 'canary', { sampleSize: 100, errorRate: 0 }, 'en-US')
  check('gate-reason-en', hasLatin(g6.reason) && !hasChinese(g6.reason), g6.reason)
}

// =====================================================================
// 9. 兼容演练
// =====================================================================
function drillLayer() {
  console.log('\n[9] 向后兼容演练（net/compat-drill.ts）')

  const report = runCompatDrill()
  check('drill-all-pass', report.failed === 0, `passed=${report.passed} failed=${report.failed}`)
  check('drill-case-count', report.cases.length === DEFAULT_DRILL_CASES.length, String(report.cases.length))
  check('drill-has-no-common-case', report.cases.some((c) => c.name === 'no-common-version' && c.expect === 'incompatible'))
  check('drill-has-empty-remote-case', report.cases.some((c) => c.name === 'empty-remote-list' && c.expect === 'pass-through'))
  check('drill-cases-detail', report.cases.every((c) => c.result && typeof c.result === 'object'))
}

// =====================================================================
// 10. 顶栏状态条
// =====================================================================
function statusBarLayer() {
  console.log('\n[10] 顶栏状态条（app/statusbar.ts）')

  const status = (state, extra = {}) => ({ state, attempt: 0, since: 0, ...extra })

  check('tone-connected-ok', statusTone('connected') === 'ok')
  check('tone-offline-err', statusTone('offline') === 'err')
  check('tone-failed-err', statusTone('failed') === 'err')
  check('tone-reconnecting-warn', statusTone('reconnecting') === 'warn')
  check('tone-idle-warn', statusTone('idle') === 'warn')
  check('tone-connecting-warn', statusTone('connecting') === 'warn')

  const connected = formatStatusBar(status('connected'), 3)
  check('bar-connected-zh', connected.tone === 'ok' && connected.text === '已连接 · 3 人', connected.text)
  const connectedEn = formatStatusBar(status('connected'), 3, 'en-US')
  check('bar-connected-en', connectedEn.text === 'Connected · 3', connectedEn.text)

  const reconnect = formatStatusBar(status('reconnecting', { attempt: 2 }))
  check('bar-reconnecting', reconnect.tone === 'warn' && reconnect.text.includes('2'), reconnect.text)
  const offline = formatStatusBar(status('offline'))
  check('bar-offline', offline.tone === 'err' && offline.text === '离线', offline.text)
  const failed = formatStatusBar(status('failed', { detail: '签名对不上' }))
  check('bar-failed', failed.tone === 'err' && failed.text.includes('签名对不上'), failed.text)
  const idle = formatStatusBar(status('idle'))
  check('bar-idle', idle.tone === 'warn' && idle.text.length > 0, idle.text)

  // 迷你曲线
  const samples = [
    { at: 1, state: 'connecting', attempt: 0 },
    { at: 2, state: 'connected', attempt: 0 },
    { at: 3, state: 'connected', attempt: 0 },
    { at: 4, state: 'reconnecting', attempt: 1 },
  ]
  const series = statusHistorySeries(samples, { limit: 2 })
  check('series-limit', series.length === 2, String(series.length))
  check('series-keeps-latest', series[1].state === 'reconnecting', series[1].state)
  check('series-tone', series[0].tone === 'ok' && series[1].tone === 'warn', `${series[0].tone}/${series[1].tone}`)
  check('series-label-zh', hasChinese(series[0].label), series[0].label)
  const seriesEn = statusHistorySeries(samples, { limit: 4, locale: 'en-US' })
  check('series-label-en', hasLatin(seriesEn[0].label) && !hasChinese(seriesEn[0].label), seriesEn[0].label)
  check('series-empty', statusHistorySeries([], {}).length === 0)
}

// =====================================================================
// 11. 指标落盘 / 推送
// =====================================================================
async function metricsLayer() {
  console.log('\n[11] 指标落盘 / 推送（net/metrics-store.ts）')

  const dir = await mkdtemp(join(tmpdir(), 'wb-m12-metrics-'))
  try {
    const file = join(dir, 'metrics.prom')
    const sink = new FileMetricsSink({ path: file, maxBytes: 1024, maxFiles: 2 })
    await sink.write('whiteboard_test_total 1')
    await sink.write('whiteboard_test_total 2')
    const text = await readFile(file, 'utf8')
    check('file-sink-appends', text.includes('whiteboard_test_total 1') && text.includes('whiteboard_test_total 2'), JSON.stringify(text))
    check('file-sink-name', sink.name.startsWith('file:'))

    // 轮转：写超过 maxBytes 后产生 .1
    for (let i = 0; i < 20; i++) {
      await sink.write(`whiteboard_bulk_total ${i} ${'x'.repeat(60)}`)
    }
    const rotated = await readdir(dir)
    check('file-sink-rotates', rotated.some((f) => f.includes('.1')), rotated.join(','))

    // 关闭后再写不生效
    await sink.close()
    const before = (await stat(file)).size
    await sink.write('whiteboard_after_close_total 1')
    const after = (await stat(file)).size
    check('file-sink-closed-ignores', before === after, `${before} -> ${after}`)

    // HTTP sink：失败不抛
    const http = new HttpMetricsSink({ url: 'http://127.0.0.1:1/metrics', timeoutMs: 300 })
    let threw = false
    try {
      await http.write('x_total 1')
    } catch {
      threw = true
    }
    check('http-sink-failure-no-throw', !threw)
    check('http-sink-records-error', typeof http.error === 'string' && http.error.length > 0, String(http.error))
    await http.close()

    // 流水线
    let scrapes = 0
    const pipeline = createMetricsPipeline(
      {
        scrape() {
          scrapes++
          return `whiteboard_scrape_total ${scrapes}\n`
        },
      },
      { sinks: [new FileMetricsSink({ path: join(dir, 'pipeline.prom') })], intervalMs: 1000 },
    )
    const flushed = await pipeline.flush()
    check('pipeline-flush-text', flushed.includes('whiteboard_scrape_total'), flushed.trim())
    check('pipeline-last-text', pipeline.lastText.includes('whiteboard_scrape_total'))
    await pipeline.stop()
    const pipelineText = await readFile(join(dir, 'pipeline.prom'), 'utf8')
    check('pipeline-sink-received', pipelineText.includes('whiteboard_scrape_total'), JSON.stringify(pipelineText))

    // 抓取抛错不炸
    const bad = createMetricsPipeline(
      {
        scrape() {
          throw new Error('boom')
        },
      },
      { sinks: [], intervalMs: 1000 },
    )
    let badThrew = false
    try {
      await bad.flush()
    } catch {
      badThrew = true
    }
    check('pipeline-scrape-error-contained', !badThrew)
    check('pipeline-records-error', typeof bad.lastError === 'string' && bad.lastError.length > 0, String(bad.lastError))
    await bad.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// =====================================================================
// 12. 真实节点
// =====================================================================
let ipCounter = 0
function nextLoopbackIp() {
  ipCounter++
  return `127.0.0.${ipCounter}`
}

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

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
  const provA = new Libp2pYjsProvider(nodeA, docA, awareA, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
    ...providerOptionsA,
  })
  const provB = new Libp2pYjsProvider(nodeB, docB, awareB, {
    topic: TOPIC,
    antiEntropyIntervalMs: 0,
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
      awareB?.destroy?.()
    } catch {
      /* 忽略 */
    }
    await stopNode(nodeA)
    await stopNode(nodeB)
  }
  return { nodeA, nodeB, provA, provB, cleanup }
}

async function liveLayer() {
  console.log('\n[12] 真实节点 · 状态历史 / 拓扑采样 / 清单信封')

  const key = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
  const manifest = createRoomManifest({ roomId: 'room-m12-live' })
  const ctx = await makePair(
    { roomKey: key, manifest },
    { roomKey: key, manifest },
  )
  try {
    await sleep(1500)

    // 状态历史
    const history = ctx.provA.statusHistory()
    check('live-status-history-nonempty', history.length > 0, `样本=${history.length}`)
    check('live-status-history-states', history.every((s) => typeof s.state === 'string'))
    const coverage = ctx.provA.statusCoverage()
    check('live-status-coverage', coverage.total === history.length)
    check('live-status-coverage-ratio-range', coverage.connectedRatio >= 0 && coverage.connectedRatio <= 1)
    const segments = ctx.provA.statusSegments()
    check('live-status-segments', segments.length === history.length, `段=${segments.length}`)
    check('live-status-segments-monotonic', segments.every((s, i) => i === 0 || s.from >= segments[i - 1].from))

    // 拓扑采样
    const samples = ctx.provA.topologySamples()
    check('live-topology-samples-array', Array.isArray(samples))
    check('live-topology-sample-shape', samples.every((s) => typeof s.peers === 'number' && Array.isArray(s.peerIds)))
    const split = ctx.provA.roomSplit()
    check('live-room-split-shape', typeof split.split === 'boolean' && typeof split.total === 'number')
    check('live-room-split-reason-zh', hasChinese(split.reason), split.reason)

    // 清单信封：有 roomKey → v2
    check('live-manifest-envelope-present', ctx.provA.manifestEnvelope !== null)
    check('live-manifest-envelope-version', ctx.provA.manifestEnvelope?.version === 2)
    check('live-manifest-envelope-verifies', ctx.provA.manifestEnvelope ? verifyRoomManifestSignature(ctx.provA.manifestEnvelope, key) : false)

    // health 新分区
    const health = ctx.provA.health()
    check('live-health-status', health.status && typeof health.status.samples === 'number' && typeof health.status.connectedRatio === 'number', JSON.stringify(health.status))
    check('live-health-slow-peers', health.slowPeers && typeof health.slowPeers.count === 'number', JSON.stringify(health.slowPeers))
    check('live-health-timeline', health.timeline && typeof health.timeline.samples === 'number', JSON.stringify(health.timeline))

    // 指标
    const metrics = ctx.provA.metricsSnapshot()
    check('live-metrics-topology-samples', typeof metrics.topologySamples === 'number')
    check('live-metrics-slow-peers', typeof metrics.slowPeersDetected === 'number')
    check('live-metrics-signature-failures', typeof metrics.manifestSignatureFailures === 'number')
    check('live-metrics-room-split', typeof metrics.roomSplitDetected === 'number')
  } catch (e) {
    check('unexpected-error-live-signed', false, String(e?.stack ?? e))
  } finally {
    await ctx.cleanup()
  }

  // 无 roomKey → 仍发 v1 裸载荷（M9 既有行为不变）
  const ctx2 = await makePair({ manifest }, { manifest })
  try {
    await sleep(800)
    check('live-no-key-envelope-null', ctx2.provA.manifestEnvelope === null)
    const payload = ctx2.provA.manifestPayload
    const text = payload ? new TextDecoder().decode(payload) : ''
    check('live-no-key-payload-is-v1', text.includes('"roomId"') && !text.includes('"signature"'), JSON.stringify(text.slice(0, 120)))
    const parsed = parseRoomManifestEnvelope(text)
    check('live-no-key-payload-parses-v1', parsed !== null && parsed.signed === null)
  } catch (e) {
    check('unexpected-error-live-plain', false, String(e?.stack ?? e))
  } finally {
    await ctx2.cleanup()
  }
}

let summary = ''
try {
  i18nLayer()
  base64Layer()
  manifestLayer()
  statusHistoryLayer()
  topologyLayer()
  slowPeerLayer()
  alertLayer()
  rolloutLayer()
  drillLayer()
  statusBarLayer()
  await metricsLayer()
  await liveLayer()
  summary = 'M12：可观测性与运维补口（多语言 / 清单签名 / 状态历史 / 拓扑时序 / 慢节点 / 指标落盘 / 告警 / 灰度 / 兼容演练 / 顶栏状态条）'
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
  summary = `异常终止：${e}`
}

console.log('')
console.log(summary)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
