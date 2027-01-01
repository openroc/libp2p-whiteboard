/**
 * M17 烟测：**固定身份**（持久化 peerId）+ 多标签页守卫。
 *
 * 背景（2027-01-01 实测）：浏览器端 libp2p 默认**每次会话随机生成私钥**，
 * peerId 每次刷新/重启都变 →
 *   - 邀请链接里的 `p=` 立刻作废；
 *   - relay 上给这个 peerId 做的电路预留失效；
 *   - 实测「winlap 关掉浏览器再打开 → 两个节点再也见不到面」。
 *
 * 本烟测覆盖 `packages/net/src/identity.ts` 的纯逻辑层：
 *   1. 首次取身份 → 新建并落盘；
 *   2. 同一浏览器再取 → **复用同一把私钥**（peerId 不变）；
 *   3. 私钥 hex 编解码往返一致；
 *   4. 另一个标签页（占用声明仍新鲜）→ **退回临时身份**（不落盘）；
 *   5. 占用声明过期（模拟持有者崩了）→ 新标签页接管固定身份；
 *   6. 持有者主动释放声明 → 新标签页立刻接管；
 *   7. 存储被写坏 → 自动重建，不崩；
 *   8. 非法 hex → 明确抛错。
 *
 * 运行：npm run smoke:m17
 */
import {
  loadOrCreateIdentity,
  refreshIdentityClaim,
  releaseIdentityClaim,
  identityStorageKey,
  encodePrivateKey,
  decodePrivateKey,
  IDENTITY_CLAIM_TTL_MS,
} from '@libp2p-whiteboard/net'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

/** 内存版存储（模拟 localStorage） */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _dump: () => Object.fromEntries(map),
  }
}

const ROOM = 'm17room'
const KEY = identityStorageKey(ROOM)

async function main() {
  console.log('M17：固定身份（持久化 peerId）+ 多标签页守卫')

  // ── 1. 首次取身份 ────────────────────────────────────────────────
  const storage = memoryStorage()
  let clock = 1_000_000
  const now = () => clock
  const first = await loadOrCreateIdentity({ storage, storageKey: KEY, tabId: 'tab-A', now })
  check('first-created', first.created === true, `created=${first.created}`)
  check('first-not-ephemeral', first.ephemeral === false, `ephemeral=${first.ephemeral}`)
  const peerA1 = peerIdFromPrivateKey(first.privateKey).toString()
  check('first-peerid-present', peerA1.startsWith('12D3Koo'), peerA1)

  // ── 2. 同一浏览器再取 → 复用同一把私钥（peerId 不变）─────────────
  const second = await loadOrCreateIdentity({ storage, storageKey: KEY, tabId: 'tab-A', now })
  const peerA2 = peerIdFromPrivateKey(second.privateKey).toString()
  check('reuse-same-peerid', peerA1 === peerA2, `${peerA1} vs ${peerA2}`)
  check('reuse-not-created', second.created === false, `created=${second.created}`)
  check('reuse-not-ephemeral', second.ephemeral === false, `ephemeral=${second.ephemeral}`)

  // ── 3. 私钥 hex 编解码往返 ───────────────────────────────────────
  const hex = encodePrivateKey(first.privateKey)
  const round = encodePrivateKey(decodePrivateKey(hex))
  check('hex-roundtrip', hex === round, `len=${hex.length}`)
  const peerFromHex = peerIdFromPrivateKey(decodePrivateKey(hex)).toString()
  check('hex-peerid-matches', peerFromHex === peerA1, `${peerFromHex}`)

  // ── 4. 另一个标签页 → 临时身份（不落盘）──────────────────────────
  const other = await loadOrCreateIdentity({ storage, storageKey: KEY, tabId: 'tab-B', now })
  check('second-tab-ephemeral', other.ephemeral === true, `ephemeral=${other.ephemeral}`)
  const peerB = peerIdFromPrivateKey(other.privateKey).toString()
  check('second-tab-different-peerid', peerB !== peerA1, `${peerB}`)
  const dump = storage._dump()
  check('second-tab-not-persisted', dump[KEY] === hex, '存储里仍是 tab-A 的私钥')

  // ── 5. 占用声明过期 → 新标签页接管固定身份 ───────────────────────
  clock += IDENTITY_CLAIM_TTL_MS + 1
  const takeover = await loadOrCreateIdentity({ storage, storageKey: KEY, tabId: 'tab-C', now })
  check('expired-claim-takeover', takeover.ephemeral === false, `ephemeral=${takeover.ephemeral}`)
  check('takeover-same-peerid', peerIdFromPrivateKey(takeover.privateKey).toString() === peerA1, 'peerId 未变')

  // ── 6. 持有者主动释放 → 新标签页立刻接管 ─────────────────────────
  const storage2 = memoryStorage()
  const a = await loadOrCreateIdentity({ storage: storage2, storageKey: KEY, tabId: 'tab-A', now })
  const b0 = await loadOrCreateIdentity({ storage: storage2, storageKey: KEY, tabId: 'tab-B', now })
  check('release-setup-b-ephemeral', b0.ephemeral === true, `ephemeral=${b0.ephemeral}`)
  releaseIdentityClaim({ storage: storage2, storageKey: KEY, tabId: 'tab-A' })
  const b1 = await loadOrCreateIdentity({ storage: storage2, storageKey: KEY, tabId: 'tab-B', now })
  check('after-release-takeover', b1.ephemeral === false, `ephemeral=${b1.ephemeral}`)
  check(
    'after-release-same-peerid',
    peerIdFromPrivateKey(b1.privateKey).toString() === peerIdFromPrivateKey(a.privateKey).toString(),
    'peerId 未变',
  )

  // ── 7. 心跳刷新声明 ──────────────────────────────────────────────
  const storage3 = memoryStorage()
  await loadOrCreateIdentity({ storage: storage3, storageKey: KEY, tabId: 'tab-A', now })
  clock += IDENTITY_CLAIM_TTL_MS - 1000
  refreshIdentityClaim({ storage: storage3, storageKey: KEY, tabId: 'tab-A', now })
  clock += 1500
  const afterBeat = await loadOrCreateIdentity({ storage: storage3, storageKey: KEY, tabId: 'tab-B', now })
  check('heartbeat-keeps-claim', afterBeat.ephemeral === true, `ephemeral=${afterBeat.ephemeral}`)

  // ── 7b. 心跳不抢别人的声明（两个活标签页不能共用同一把私钥）────────
  const stolen = refreshIdentityClaim({ storage: storage3, storageKey: KEY, tabId: 'tab-B', now })
  check('heartbeat-does-not-steal-claim', stolen === false, `stolen=${stolen}`)
  const stillA = await loadOrCreateIdentity({ storage: storage3, storageKey: KEY, tabId: 'tab-B', now })
  check('claim-still-owned-by-holder', stillA.ephemeral === true, `ephemeral=${stillA.ephemeral}`)

  // ── 7c. 持有者已死（浏览器被强杀）→ 新页面接管固定身份 ────────────
  // 声明还在（TTL 内），但持有者已经不在了 → 靠 otherHolderAlive 区分
  const storage5 = memoryStorage()
  const owner5 = await loadOrCreateIdentity({ storage: storage5, storageKey: KEY, tabId: 'tab-A', now })
  const peerOwner5 = peerIdFromPrivateKey(owner5.privateKey).toString()
  const alive = await loadOrCreateIdentity({
    storage: storage5, storageKey: KEY, tabId: 'tab-B', now,
    otherHolderAlive: async () => true,
  })
  check('alive-holder-forces-ephemeral', alive.ephemeral === true, `ephemeral=${alive.ephemeral}`)
  const dead = await loadOrCreateIdentity({
    storage: storage5, storageKey: KEY, tabId: 'tab-C', now,
    otherHolderAlive: async () => false,
  })
  check('dead-holder-taken-over', dead.ephemeral === false, `ephemeral=${dead.ephemeral}`)
  check('dead-holder-same-peerid', peerIdFromPrivateKey(dead.privateKey).toString() === peerOwner5, 'peerId 未变')

  // ── 8. 存储被写坏 → 自动重建 ─────────────────────────────────────
  const storage4 = memoryStorage({ [KEY]: 'not-a-hex' })
  const rebuilt = await loadOrCreateIdentity({ storage: storage4, storageKey: KEY, tabId: 'tab-A', now })
  check('corrupt-storage-rebuilt', rebuilt.created === true, `created=${rebuilt.created}`)
  check('corrupt-storage-usable', peerIdFromPrivateKey(rebuilt.privateKey).toString().startsWith('12D3Koo'), 'peerId 可用')

  // ── 9. 非法 hex 明确抛错 ─────────────────────────────────────────
  let threw = false
  try {
    decodePrivateKey('zz')
  } catch {
    threw = true
  }
  check('bad-hex-throws', threw, 'decodePrivateKey("zz") 应抛错')
}

try {
  await main()
} catch (e) {
  check('fatal', false, String(e?.stack ?? e))
}

console.log('')
console.log(`M17：固定身份与多标签页守卫 ${results.length} 条断言`)
console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
