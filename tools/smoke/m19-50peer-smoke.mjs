/**
 * M19 烟测：**真的 50 个 libp2p 节点**进同一个房间，验证规模上限相关的行为。
 *
 * ## 它补的是哪条缺口
 *
 * docs/DEVELOPMENT.md:348 记着：「**50 peer 房间**：M8 的配额与拓扑分类只在小规模
 * （2–3 节点）验证过，50 peer 一次都没跑过」。
 * M8 是**纯函数**（`assessCapacity` / `collectTopology`）+ 2~3 个真节点；
 * 本脚本把规模真的拉起来：**N 个真实 libp2p 节点**
 * （各自独立的 peerId、独立的监听地址、真实的 TCP 连接、真实的 GossipSub 订阅）。
 *
 * ⚠️ **严禁伪造节点数**：这里没有任何「注入式事件」「假 peerId」「伪 awareness」。
 * 每个节点都是 `createNode()` 起出来的真节点，成员数来自
 * `pubsub.getSubscribers(topic)`，元素数来自各自的 Y.Doc。
 *
 * ## 架构：**主进程编排 + worker 各自独立事件循环**
 *
 * ⚠️ 为什么不能把 50 个节点塞进**同一个事件循环**（上一版就是这样）：
 *   libp2p v3 的内置组件 `ConnectionMonitor` 每 10s 会对**每条连接**开一条
 *   `/ipfs/ping/1.0.0` 流做心跳，失败就 `conn.abort(err)`
 *   （`abortConnectionOnPingFailure` 默认 true，超时预算 = AdaptiveTimeout 的
 *   minTimeout = **5s**）。
 *   单进程里 50 个节点 = 2450 条连接 + 事件循环利用率 **elu=1（100% 饱和）**
 *   → 心跳 ping 抢不到事件循环 → 5s 预算用不完 → **2450 条连接被集体 abort**
 *   → 房间在 t≈56~59s 整片塌掉（实测 DEBUG 日志：`aborting connection due to
 *   ping failure` 恰好 2450 次 = 50×49）。
 *
 *   真实部署里 50 个用户分散在 50 台机器上，**每台机器只有 1 个节点、1 条事件循环**，
 *   不会有这个瓶颈。所以这里用 `node:worker_threads` 把节点拆到多个
 *   **独立事件循环**的 worker 里（默认 10 组 × 5 节点），主进程只做编排与断言：
 *   - peer 总数不变（默认仍是 50），断言口径不变；
 *   - 每个 worker 的 elu 独立采样，能直接看出「哪个 worker 饱和了」。
 *
 * ## 断言清单（本脚本自定的阈值，理由见每条注释）
 *
 *   unique-peer-ids          N 个**互不相同**的真实 peerId（本脚本的硬前提）
 *   all-nodes-listening      每个节点都真的起来了（有监听地址 + pubsub 服务）
 *   unique-listen-endpoints  N 个监听端点两两不同（同 IP 时靠端口区分）
 *   mesh-full-connectivity   **每个**节点都与其它每个节点有直连（全网状，**精确集合相等**）
 *   room-subscribers-visible 房内订阅关系成形：每个节点都看到 **N-1** 个同伴
 *                              （口径：`pubsub.getSubscribers(topic)` **不含自己**，
 *                                与 provider.ts 的 roomPeerCount() 一致）
 *   subscriber-visibility-exact 每个节点看到的订阅者**集合**恰好等于其它 N-1 个 peerId
 *                              （不是「≥」，是**逐个 peerId 完全一致**）
 *   topology-members-match    每个节点看到的房间成员数都等于 N-1
 *   topology-classify-exhaustive 拓扑分类穷尽：direct + relayed + unknown === peers
 *   topology-all-direct       每个节点的 N-1 个房间成员**全部是直连**（relayed/unknown 均为 0）
 *   room-peer-limit-constant ROOM_PEER_LIMIT === 50（既有常量，本脚本不改）
 *   capacity-at-limit        assessCapacity(50, 50) → exceeded 且 remaining=0
 *   capacity-under-limit     assessCapacity(49, 50) → ok 且 remaining=1
 *   live-quota-below-limit-not-reported 正常上限的节点**不**报超限
 *                              （口径：roomPeerCount 不含自己，N-1 < 50 → 不算超限）
 *   live-quota-not-kicked    超限时**只计数不踢人**（既有语义，本脚本不改成踢人）
 *   quota-probe-still-receives 探针节点被报了超限，但**依然能收到**房间数据
 *   convergence-all-nodes    一个节点写入后，观察窗内**所有**节点都看到
 *   publish-errors-zero      屏障之后（订阅关系已成形）的发布错误为 0
 *   awareness-members         awareness 成员数达到预期规模（达不到就如实报实际值）
 *
 * ### soak 复检断言（**必须跨过心跳周期**才成立）
 *
 *   ⚠️ 为什么必须有：上一版脚本的断言在 t≈10s 就跑完了，而连接是在 t≈56~59s
 *   才被心跳 abort 掉的 —— **早快照会漏检塌网**（当时 18 条断言 17 PASS，
 *   但房间在断言跑完后 50 秒就塌了）。所以数据阶段之后必须**静置 ≥ 70s**
 *   （跨过两个 10s 心跳周期 + 裕量），然后**重新**采集并断言：
 *
 *   soak-connections-stable  soak 结束后每个节点仍与其它 N-1 个**直连**（精确集合相等）
 *   soak-subscribers-exact   soak 结束后订阅者集合仍**逐个 peerId** 相等
 *   soak-data-intact         soak 结束后每个节点仍看得到那个元素（数据没丢）
 *   soak-awareness-stable    soak 结束后每个节点仍看到 N 个成员（成员没被判掉线）
 *
 * ## 阶段屏障（顺序不能换）
 *
 *   ① 连接阶段：每对节点**只拨一次**（单方向 owner）、有界并发、
 *      每对独立超时 + 有限退避重试；等**直连 peer 集合**逐节点精确等于其它 N-1 个。
 *   ② 订阅阶段：等每个节点的 `getSubscribers(topic)` **精确集合**等于其它 N-1 个 peerId。
 *   ③ 数据阶段：屏障之后**才**启动 provider / 写文档 / 发探针。
 *   ④ soak 阶段：静置 ≥ `--soak-ms`，复检连接 / 订阅 / 数据 / 成员。
 *
 * 为什么 provider 放在屏障**之后**启动：`provider.start()` 一上来就订阅 topic、
 * 安排同步与 awareness 刷新；在订阅关系还没成形时发布，gossipsub 会直接报
 * 「没有订阅者」→ 那些是**环境噪声**而不是产品缺陷。先用裸 `pubsub.subscribe()`
 * 把订阅关系建好（不发任何消息），再启动 provider，数据阶段的发布错误才干净。
 *
 * ## 拓扑：**只有全网状（mesh）这一种口径**
 *
 * ⚠️ 为什么必须是全网状：GossipSub 的**订阅可见性以直连连接为界** ——
 *    SUBSCRIBE 只在**直连**对端之间交换（`handleReceivedSubscription` 只处理
 *    收到的 RPC），所以「每个节点都能看到 N-1 个订阅者」这条断言
 *    **只有在两两直连时才成立**。
 *    之前脚本里的 `star` 拓扑（其余节点只拨 hub）能不能长成全网状
 *    取决于 GossipSub / kad-dht 自己的组网（实测 N=20 能长成、N=50 长不成），
 *    属于**环境相关**，不能拿来当断言 —— 所以本脚本**不再提供 star 口径**。
 *
 * ## 参数
 *
 *   --peers N               节点数（默认 50）。小规模冒烟用 `--peers 5`。
 *   --groups N              worker 组数（默认 min(10, ceil(peers/5))）——
 *                             每组一个**独立事件循环**。组数越多，单循环负载越低。
 *   --soak-ms <ms>          数据阶段之后的静置时长（默认 75000，跨两个心跳周期）
 *   --converge-timeout <s>  收敛观察窗（默认 120s）。
 *   --mesh-timeout <s>      等连接/订阅关系成形的窗口（默认 120s）。
 *   --dial-timeout <s>      **单次**拨号的独立超时（默认 15s）。
 *   --dial-retries <n>      每对节点的有限重试次数（默认 2 → 最多 3 次尝试，退避 1s/2s）。
 *   --dial-concurrency <n>  拨号并发上限（默认 16）。
 *   --probe-max-peers <n>   「配额探针」节点的本地人数上限（默认 2）。
 *                             ⚠️ 必须 **小于** 房间同伴数（N-1）才会触发超限：
 *                             provider 的 roomPeerCount() 不含自己，
 *                             且 `peers >= maxPeers` 才算超限。
 *   --hard-timeout <s>      全流程硬超时（默认 900s），到点强制清理退出。
 *
 * ## 跑法
 *
 *   node tools/smoke/m19-50peer-smoke.mjs --peers 5 --soak-ms 10000   # 冒烟
 *   node tools/smoke/m19-50peer-smoke.mjs --peers 50                 # 满规模
 *
 * ⚠️ 回归期间**不要与其他 libp2p 脚本并发**（端口/连接/CPU 互相干扰）。
 */
import * as Y from 'yjs'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import { createNode, Libp2pYjsProvider, ROOM_PEER_LIMIT, assessCapacity, collectTopology } from '@libp2p-whiteboard/net'
import { createDoc, writeElement, elementsMap } from '@libp2p-whiteboard/core'
import { readMembers, setLocalMember } from '@libp2p-whiteboard/app/dist/members.js'
// multiaddr：libp2p 的 `node.dial()` 收的是 **Multiaddr 对象**，传字符串会在
// `getPeerAddress()` 里炸 "multiaddrs[0].getComponents is not a function"。
// （与 tools/smoke/hub-auth-smoke.mjs、tools/smoke/relay-bandwidth-smoke.mjs 同一做法。）
import { multiaddr } from '@multiformats/multiaddr'
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const results = []
let failed = 0

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  if (!ok) failed++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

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

// =====================================================================
// 参数
// =====================================================================
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const PEERS = Math.max(2, Number(argOf('--peers', '50')))
const CONVERGE_TIMEOUT_MS = Number(argOf('--converge-timeout', '120')) * 1000
const MESH_TIMEOUT_MS = Number(argOf('--mesh-timeout', '120')) * 1000
// 拨号参数：每对一次、有界并发、每对独立超时 + 有限退避重试
const DIAL_TIMEOUT_MS = Math.max(1, Number(argOf('--dial-timeout', '15'))) * 1000
const DIAL_RETRIES = Math.max(0, Number(argOf('--dial-retries', '2')))
const DIAL_CONCURRENCY = Math.max(1, Number(argOf('--dial-concurrency', '16')))
// 探针节点的本地人数上限：必须 **小于** 房间同伴数（N-1），
// 否则 provider 的 `peers >= maxPeers` 判定永远不成立（roomPeerCount 不含自己）。
const PROBE_MAX_PEERS = Math.min(Number(argOf('--probe-max-peers', '2')), PEERS - 1)
const HARD_TIMEOUT_MS = Number(argOf('--hard-timeout', '900')) * 1000
const TOPIC = argOf('--topic', '/whiteboard/v1/m19-50peer')
// 诊断旋钮：不传 = 用产品默认值；传 0 = 关闭对应定时器
const AWARENESS_REFRESH_MS = argv.includes('--awareness-refresh-ms')
  ? Number(argOf('--awareness-refresh-ms', '10000'))
  : null
const ANTI_ENTROPY_MS = argv.includes('--anti-entropy-ms')
  ? Number(argOf('--anti-entropy-ms', '30000'))
  : null
// soak：数据阶段之后的静置时长（必须跨过两个 10s 心跳周期，否则会漏检塌网）
const SOAK_MS = Math.max(0, Number(argOf('--soak-ms', '75000')))
// worker 组数：每组一个独立事件循环
const GROUPS = Math.max(1, Math.min(Number(argOf('--groups', '0')) || Math.min(10, Math.ceil(PEERS / 5)), PEERS))

/**
 * 给每个节点分配回环地址。
 *
 * ⚠️ **Windows 只路由 127.0.0.1**（实测 connect 127.0.0.1 → 127.0.0.7 = ECONNREFUSED），
 *    所以 Windows 上所有节点共用 `127.0.0.1`，靠 **tcp/0 由 OS 分配的唯一端口**区分；
 *    Linux/macOS 保留 `127.0.0.x` 逐节点不同 IP。
 *
 * 端口唯一性由 `tcp/0` 保证（OS 分配的空闲端口），所以不会撞端口。
 */
function loopbackIp(i) {
  if (process.platform === 'win32') return '127.0.0.1'
  return `127.0.${1 + Math.floor(i / 250)}.${1 + (i % 250)}`
}

/**
 * 入站连接的两个闸门（同机多节点压测的脚手架旋钮，**不改产品默认值**）。
 *
 * 闸门 1：入站速率桶 —— libp2p 按**远端源 IP、每 1 秒窗口**计，默认 5/s
 *         （DESIGN.md A.19.4 坑 1）。同机 50 个节点的源 IP 相同（Windows 一律 127.0.0.1）。
 * 闸门 2：**同时**处于升级中的入站连接数，默认 10 —— N 个节点同时拨向同一个 hub 时，
 *         第 11 个起的入站握手直接被拒（`ConnectionDeniedError`），表现为
 *         「连接反复被拒 → gossipsub 反复 removePeer → 订阅集被清空 → 房间不成立」。
 *
 * 两个都是**压测脚手架**参数；**产品侧默认限流值一个字没改**。
 */
const INBOUND_THRESHOLD = Math.max(50, PEERS * 20)
const MAX_INBOUND_PENDING = Math.max(50, PEERS * 4)

/**
 * 闸门 3：gossipsub 的 **P6 IP-colocation 因子**（不是 libp2p 的，是 gossipsub 的）。
 *
 * 同机 N 个节点共享**同一个源 IP**，gossipsub 会按「同 IP 的对端数」扣分：
 *   扣分 = (同IP对端数 - IPColocationFactorThreshold)² × IPColocationFactorWeight(-5)
 * 默认阈值 10 —— 14 个同 IP 对端时扣分就达到 -80 == graylistThreshold，
 * 再往上就**整包丢弃**该对端的 RPC（日志 `received message from unacceptable peer`）。
 * SUBSCRIBE 订阅消息就在 RPC 里 → 订阅关系建立不起来 → 房间成员数恒为 0~3、
 * publish 全部报 `NoPeersSubscribedToTopic`。
 *
 * 压测侧把阈值抬到 N（同 IP 对端数最多 N-1，永远不触发），
 * **产品侧 gossipsub 默认参数一个字没改**。
 */
const IP_COLOCATION_THRESHOLD = PEERS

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

// =====================================================================
// worker 侧：起节点、拨号、采集事实（**只上报事实，不下断言**）
// =====================================================================
async function runWorker() {
  const cfg = workerData
  const {
    group,
    peersPerGroup,
    baseIndex,
    totalPeers,
    topic,
    dialTimeoutMs,
    dialRetries,
    dialConcurrency,
    probeMaxPeers,
    awarenessRefreshMs,
    antiEntropyMs,
    inboundThreshold,
    maxInboundPending,
    ipColocationThreshold,
    convergeTimeoutMs,
    quotaTimeoutMs,
    elementId,
  } = cfg

  const send = (msg) => parentPort.postMessage(msg)
  const cluster = []
  // 基址由主进程算好后下发（`g.group * perGroup`）。不能用
  // `group * peersPerGroup` 推算：末组不满员时两者口径会错位。
  const base = baseIndex

  for (let k = 0; k < peersPerGroup; k++) {
    const i = base + k
    const node = await createNode({
      role: 'node',
      listen: [`/ip4/${loopbackIp(i)}/tcp/0`],
      discovery: { mdns: false },
      // 压测脚手架旋钮：抬高同机多节点的入站闸门（产品默认值不变）
      connectionManager: {
        inboundConnectionThreshold: inboundThreshold,
        maxIncomingPendingConnections: maxInboundPending,
      },
      // 压测脚手架旋钮：抬高 gossipsub 的 IP-colocation 阈值（产品默认值不变）
      gossipsub: {
        scoreParams: { IPColocationFactorThreshold: ipColocationThreshold },
      },
      // 压测脚手架旋钮：关掉 kad-dht（产品默认值不变）。
      // ⚠️ kad-dht 会在后台自己把节点两两连起来，与本脚本**手工建立的全网状**
      //    抢连接、抢拨号队列，让「每对只拨一次」这条前提不再成立。
      dht: false,
    })
    const doc = createDoc()
    const aware = new awarenessProtocol.Awareness(doc)
    setLocalMember(aware, { name: `m19-node-${i}` })
    const errors = []
    const provider = new Libp2pYjsProvider(node, doc, aware, {
      topic,
      // 人数上限按既有语义开着（只计数 + 上报，不踢人）
      maxPeers: i === 1 ? probeMaxPeers : ROOM_PEER_LIMIT,
      onError: (e) => errors.push({ category: e?.category, code: e?.code }),
      // 诊断旋钮：只在本脚本显式传参时覆盖产品默认值（不传 = 产品默认）
      ...(awarenessRefreshMs !== null ? { awarenessRefreshIntervalMs: awarenessRefreshMs } : {}),
      ...(antiEntropyMs !== null ? { antiEntropyIntervalMs: antiEntropyMs } : {}),
    })
    cluster.push({ i, node, doc, aware, provider, errors })
  }

  /**
   * GossipSub 数据通道的两级取证（**只读观测，不改任何行为**）。
   *
   * 目的：把「发布侧候选集 → 出站流覆盖 → 对端原始收包 → provider 应用」
   * 串成一条**按 topic 分桶**的证据链：
   *   ① 发布侧：`publish()` 选中了几个收件人（tosend），`sendRpc` 成功/失败各几次
   *      —— 失败且原因是「没有出站流」= 消息根本没发出去。
   *   ② 接收侧：gossipsub 派发到应用层的**原始** `message` 事件计数
   *      —— 原始事件为 0 = 对端一个包都没收到（发送侧问题）；
   *      原始事件 > 0 但 `appliedUpdates` 不动 = 收到但被校验/准入挡掉。
   */
  const installGossipProbe = (c) => {
    const ps = c.node.services.pubsub
    const probe = {
      publishes: 0,
      recipients: 0,
      sendOk: 0,
      sendFail: 0,
      sendFailNoStream: 0,
      rawByTopic: new Map(),
      pubByTopic: new Map(),
      sendByTopic: new Map(),
      connCloses: 0,
      connCloseSamples: [],
      disconnects: 0,
      timeline: [],
    }
    c.probe = probe
    const bucket = (map, key) => {
      let b = map.get(key)
      if (!b) {
        b = {
          publishes: 0,
          publishFailures: 0,
          recipients: 0,
          lastError: '',
          sendOk: 0,
          sendFail: 0,
          sendFailNoStream: 0,
        }
        map.set(key, b)
      }
      return b
    }
    // ① 发布侧：包住 publish / sendRpc（**成功与失败都记账**，否则失败被吞掉）
    const origPublish = ps.publish.bind(ps)
    ps.publish = async (topic, data, opts) => {
      const b = bucket(probe.pubByTopic, topic)
      b.publishes++
      probe.publishes++
      try {
        const r = await origPublish(topic, data, opts)
        b.recipients += r?.recipients?.length ?? 0
        probe.recipients += r?.recipients?.length ?? 0
        return r
      } catch (err) {
        b.publishFailures++
        b.lastError = String(err?.message ?? err).split('\n')[0]
        throw err
      }
    }
    const origSendRpc = ps.sendRpc.bind(ps)
    ps.sendRpc = (id, rpc) => {
      const topic = rpc?.messages?.[0]?.topic
        ? String(rpc.messages[0].topic)
        : rpc?.control
          ? 'control'
          : 'unknown'
      const b = bucket(probe.sendByTopic, topic)
      const ok = origSendRpc(id, rpc)
      if (ok) {
        b.sendOk++
        probe.sendOk++
      } else {
        b.sendFail++
        probe.sendFail++
        if (!ps.streamsOutbound.get(id)) {
          b.sendFailNoStream++
          probe.sendFailNoStream++
        }
      }
      return ok
    }
    // ② 接收侧：数 gossipsub 派发到应用层的原始 message 事件
    ps.addEventListener('message', (evt) => {
      const t = String(evt?.detail?.topic ?? '')
      probe.rawByTopic.set(t, (probe.rawByTopic.get(t) ?? 0) + 1)
    })
    // ③ 连接生命周期：谁断了、什么时候断的
    c.node.addEventListener('peer:disconnect', () => {
      probe.disconnects++
    })
    c.node.addEventListener('connection:close', (evt) => {
      probe.connCloses++
      if (probe.connCloseSamples.length < 12) {
        probe.connCloseSamples.push({
          t: Date.now(),
          peer: String(evt?.detail?.remotePeer ?? '').slice(0, 12),
          dir: String(evt?.detail?.direction ?? ''),
        })
      }
    })
    // ④ 时间线：连接数 / 出站流数 / mesh / **本 worker 事件循环利用率**
    let lastElu = performance.eventLoopUtilization()
    probe.timer = setInterval(() => {
      const elu = performance.eventLoopUtilization(lastElu)
      lastElu = performance.eventLoopUtilization()
      probe.timeline.push({
        t: Date.now(),
        conns: c.node.getConnections?.().length ?? -1,
        peers: ps.peers?.size ?? -1,
        out: ps.streamsOutbound?.size ?? -1,
        mesh: ps.mesh?.get(topic)?.size ?? -1,
        elu: Number(elu.utilization.toFixed(2)),
      })
    }, 1000)
    probe.timer.unref?.()
    return probe
  }
  for (const c of cluster) installGossipProbe(c)

  // ⚠️ 先用**裸 pubsub.subscribe()** 把房间订阅关系建起来（这一步**不发任何消息**）：
  //    provider 留到「连接 + 订阅」两道屏障都过了之后再 start()，
  //    这样数据阶段的 publishErrors 才不会掺进「环境还没成形」的噪声。
  for (const c of cluster) c.node.services.pubsub.subscribe(topic)

  send({
    t: 'ready',
    group,
    peers: cluster.map((c) => ({
      i: c.i,
      peerId: String(c.node.peerId),
      addr: c.node.getMultiaddrs()[0]?.toString() ?? '',
    })),
  })

  // ---- 阶段屏障①：拨号（每对只拨一次、有界并发、每对独立超时 + 有限退避重试）----
  const DIAL_BACKOFF_MS = 1000
  /**
   * 单次拨号：源节点是**低索引**那一侧的节点（本 worker 内的节点），
   * 目标是另一个 worker 里的节点的 multiaddr —— TCP 双向，所以每对只拨一次即可。
   */
  async function dialOnce(target) {
    const source = cluster.find((c) => c.i === target.from)
    if (!source) throw new Error(`本 worker 内找不到源节点 #${target.from}`)
    // ⚠️ libp2p 的 dial() 只收 **Multiaddr 对象**（DialTarget = PeerId | Multiaddr | Multiaddr[]），
    //    传字符串会在 getPeerAddress() 里炸 "multiaddrs[0].getComponents is not a function"。
    const targetAddr = multiaddr(target.addr)
    let timer = null
    try {
      const p = source.node.dial(targetAddr, { signal: AbortSignal.timeout(dialTimeoutMs) })
      p.catch(() => {})
      return await Promise.race([
        p,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`dial timeout after ${dialTimeoutMs}ms`)),
            dialTimeoutMs + 2000,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  /** 拨号任务队列：每个无序对只出现在一个 worker 的任务表里（owner = 低索引） */
  let dialPairs = []
  let dialFailures = []
  let dialed = 0
  /** 观察器是否已启动（幂等：主进程可能重复下发） */
  let observersStarted = false
  async function runDialQueue() {
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const idx = cursor++
        if (idx >= dialPairs.length) return
        const target = dialPairs[idx]
        let lastErr = ''
        let ok = false
        for (let attempt = 0; attempt <= dialRetries && !ok; attempt++) {
          if (attempt > 0) await sleep(DIAL_BACKOFF_MS * attempt)
          try {
            await dialOnce(target)
            ok = true
          } catch (e) {
            lastErr = String(e?.message ?? e).split('\n')[0]
          }
        }
        dialed++
        if (!ok) dialFailures.push(`#${target.from}→#${target.to}: ${lastErr}`)
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(dialConcurrency, Math.max(1, dialPairs.length)) }, () => worker()),
    )
  }

  // ---- 事实采集 ----
  const connectedView = (c) => ({
    i: c.i,
    conns: c.node.getConnections().length,
    connected: c.node.getConnections().map((conn) => String(conn.remotePeer)),
  })
  const subsView = (c) => ({
    i: c.i,
    subs: (c.node.services.pubsub.getSubscribers?.(topic) ?? []).map((x) => String(x)),
  })
  const topoView = (c) => {
    const t = collectTopology(c.node, topic)
    return {
      i: c.i,
      peers: t.peers,
      direct: t.direct,
      relayed: t.relayed,
      unknown: t.unknown,
      conns: c.node.getConnections().length,
    }
  }
  const healthView = (c) => {
    const h = c.provider.health()
    return {
      i: c.i,
      maxPeers: h.maxPeers,
      peerLimitExceeded: h.peerLimitExceeded,
      limitErrors: c.errors.filter((e) => e.category === 'limit' && e.code === 'peer-count-exceeded').length,
    }
  }
  const finalView = (c) => {
    const ps = c.node.services.pubsub
    return {
      i: c.i,
      conns: c.node.getConnections().length,
      connected: c.node.getConnections().map((conn) => String(conn.remotePeer)),
      subs: (ps.getSubscribers?.(topic) ?? []).map((x) => String(x)),
      members: readMembers(c.aware).length,
      hasElement: elementsMap(c.doc).has(elementId),
      topo: topoView(c),
      health: healthView(c),
      psDiag: {
        psPeers: ps.peers?.size ?? -1,
        topics: ps.topics?.get(topic)?.size ?? -1,
        mesh: ps.mesh?.get(topic)?.size ?? -1,
        fanout: ps.fanout?.get(topic)?.size ?? -1,
        out: ps.streamsOutbound?.size ?? -1,
        in: ps.streamsInbound?.size ?? -1,
        subs: ps.subscriptions?.size ?? -1,
      },
    }
  }
  const probeSummary = (c) => {
    const p = c.probe ?? {}
    return {
      publishes: p.publishes ?? 0,
      recipients: p.recipients ?? 0,
      sendOk: p.sendOk ?? 0,
      sendFail: p.sendFail ?? 0,
      sendFailNoStream: p.sendFailNoStream ?? 0,
      disconnects: p.disconnects ?? 0,
      connCloses: p.connCloses ?? 0,
      rawByTopic: Object.fromEntries(p.rawByTopic ?? []),
      pubByTopic: Object.fromEntries(p.pubByTopic ?? []),
      sendByTopic: Object.fromEntries(p.sendByTopic ?? []),
    }
  }
  const metricsOf = () => {
    const sum = (k) => cluster.reduce((a, c) => a + (c.provider.metrics[k] ?? 0), 0)
    return {
      publishErrors: sum('publishErrors'),
      appliedUpdates: sum('appliedUpdates'),
      awarenessRefreshRuns: sum('awarenessRefreshRuns'),
      awarenessExchanges: sum('awarenessExchanges'),
      awarenessRefreshErrors: sum('awarenessRefreshErrors'),
      peerLimitExceeded: sum('peerLimitExceeded'),
    }
  }
  const timelineOf = (c) => {
    const tl = c.probe?.timeline ?? []
    if (!tl.length) return []
    const t0 = tl[0].t
    return tl.map((x) => ({
      ms: x.t - t0,
      conns: x.conns,
      peers: x.peers,
      out: x.out,
      mesh: x.mesh,
      elu: x.elu,
    }))
  }

  // ---- 命令处理（串行化，避免并发处理互相踩）----
  let chain = Promise.resolve()
  const handle = (msg) => {
    chain = chain.then(async () => {
      const cmd = msg.c
      if (cmd === 'dial') {
        dialPairs = msg.pairs ?? []
        await runDialQueue()
        send({ t: 'dialDone', group, dialed, failures: dialFailures })
      } else if (cmd === 'collect-connected') {
        send({ t: 'connected', group, views: cluster.map(connectedView) })
      } else if (cmd === 'collect-subs') {
        send({ t: 'subs', group, views: cluster.map(subsView) })
      } else if (cmd === 'collect-topology') {
        send({ t: 'topology', group, views: cluster.map(topoView) })
      } else if (cmd === 'start-providers') {
        for (const c of cluster) await c.provider.start()
        send({ t: 'started', group })
        send({ t: 'health', group, views: cluster.map(healthView) })
      } else if (cmd === 'start-observers') {
        // ⚠️ 每个 worker 都必须**自己**观察本组节点：
        //    收敛观察（本组每个节点是否看到那个元素）
        //    awareness 观察（本组每个节点是否看到全房间成员）
        //    之前这两个观察器被塞在 'write-element' 分支里，而
        //    'write-element' 只发给持有 #0 的那个 worker → 其余 worker
        //    永远不回报 → 主进程等 converge 只能收到 1/GROUPS 条。
        if (!observersStarted) {
          observersStarted = true
          // 收敛观察：本 worker 的每个节点是否看到那个元素
          void (async () => {
            const seen = new Map()
            const start = Date.now()
            while (Date.now() - start < convergeTimeoutMs) {
              let all = true
              for (const c of cluster) {
                if (!seen.has(c.i) && elementsMap(c.doc).has(elementId)) seen.set(c.i, Date.now() - start)
                if (!seen.has(c.i)) all = false
              }
              if (all) break
              await sleep(200)
            }
            send({
              t: 'converge',
              group,
              views: cluster.map((c) => ({
                i: c.i,
                seen: seen.has(c.i),
                ms: seen.get(c.i) ?? -1,
                conns: c.node.getConnections().length,
                hasElement: elementsMap(c.doc).has(elementId),
              })),
            })
          })()
          // awareness 观察：每个节点是否看到 N 个成员
          void (async () => {
            const aStart = Date.now()
            while (Date.now() - aStart < convergeTimeoutMs) {
              let all = true
              for (const c of cluster) {
                if (readMembers(c.aware).length < totalPeers) all = false
              }
              if (all) break
              await sleep(500)
            }
            send({
              t: 'awareness',
              group,
              views: cluster.map((c) => ({ i: c.i, members: readMembers(c.aware).length })),
            })
          })()
        }
        send({ t: 'observers', group })
      } else if (cmd === 'write-element') {
        writeElement(cluster[0].doc, { ...makeElement('m19'), id: elementId })
        send({ t: 'wrote', group })
        // 配额观察：探针节点是否被报超限（由 anti-entropy 周期兜底触发）
        // 探针节点是 #1，它在 worker 0 组内 → 这个观察器只由 worker 0 跑。
        const probeNode = cluster.find((c) => c.i === 1)
        if (probeNode) {
          void (async () => {
            const qStart = Date.now()
            while (Date.now() - qStart < quotaTimeoutMs) {
              if (probeNode.provider.metrics.peerLimitExceeded > 0) break
              await sleep(500)
            }
            send({
              t: 'quota',
              group,
              views: cluster.map(healthView),
              probe: healthView(probeNode),
            })
          })()
        }
      } else if (cmd === 'collect-final') {
        send({
          t: 'final',
          group,
          views: cluster.map(finalView),
          metrics: metricsOf(),
          probes: cluster.map(probeSummary),
          timelines: cluster.map((c) => timelineOf(c)),
        })
      } else if (cmd === 'stop') {
        await cleanupWorker()
        send({ t: 'stopped', group })
        parentPort.close()
      }
    }).catch((err) => {
      send({ t: 'error', group, error: String(err?.stack ?? err) })
    })
  }
  parentPort.on('message', (msg) => handle(msg))

  async function cleanupWorker() {
    for (const c of cluster) {
      try {
        c.probe?.timer && clearInterval(c.probe.timer)
      } catch {
        /* 忽略 */
      }
      try {
        await Promise.race([Promise.resolve(c.provider?.stop?.()), sleep(2000)])
      } catch {
        /* 忽略 */
      }
      try {
        c.aware.destroy?.()
      } catch {
        /* 忽略 */
      }
    }
    await Promise.all(
      cluster.map(async (c) => {
        try {
          await Promise.race([Promise.resolve(c.node?.stop?.()), sleep(3000)])
        } catch {
          /* 忽略 */
        }
      }),
    )
  }
}

// =====================================================================
// 主进程：编排 + 断言
// =====================================================================
async function runParent() {
  const cluster = []
  let summary = ''
  let hardTimer = null
  let cleaned = false
  const startedAt = Date.now()

  const forceExit = (code) => {
    console.log('')
    console.log(summary || 'M19：异常终止')
    console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
    process.exit(code)
  }

  // ---- worker 池 ----
  const workers = []
  const inbox = new Map()
  const workerErrors = []
  const onTag = (tag, msg) => {
    const arr = inbox.get(tag) ?? []
    arr.push(msg)
    inbox.set(tag, arr)
  }
  async function waitTag(tag, count, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const arr = inbox.get(tag) ?? []
      if (arr.length >= count) return arr.splice(0, count)
      await sleep(100)
      if (Date.now() > deadline) {
        const got = arr.splice(0, arr.length)
        throw new Error(`等待 ${tag} 超时：只收到 ${got.length}/${count}`)
      }
    }
  }
  const post = (cmd, payload = {}, only = null) => {
    for (const w of workers) {
      if (only !== null && w.group !== only) continue
      w.postMessage({ c: cmd, ...payload })
    }
  }

  try {
    console.log(
      `M19 50 peer 房间烟测：peers=${PEERS} 拓扑=全网状(mesh) groups=${GROUPS} ` +
        `收敛窗口=${CONVERGE_TIMEOUT_MS / 1000}s mesh 窗口=${MESH_TIMEOUT_MS / 1000}s ` +
        `soak=${SOAK_MS / 1000}s`,
    )
    hardTimer = setTimeout(() => {
      console.error(`硬超时 ${HARD_TIMEOUT_MS / 1000}s —— 强制清理退出`)
      void cleanupParent().finally(() => forceExit(1))
    }, HARD_TIMEOUT_MS)

    // ---------- 0. 起 worker（每组一个独立事件循环） ----------
    console.log(`\n[0/7] 起 ${GROUPS} 个 worker（每个 worker 一个独立事件循环）…`)
    const t0 = Date.now()
    const perGroup = Math.ceil(PEERS / GROUPS)
    const groups = []
    for (let g = 0; g < GROUPS; g++) {
      const count = Math.min(perGroup, PEERS - g * perGroup)
      if (count <= 0) break
      groups.push({ group: groups.length, count })
    }
    const elementId = `m19-ping-${Date.now()}`
    for (const g of groups) {
      const worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: {
          group: g.group,
          peersPerGroup: g.count,
          // 起始索引由主进程算好：末组可能不满员（count < perGroup），
          // 若在 worker 里用 group * peersPerGroup 推算会与主进程的分组口径错位。
          baseIndex: g.group * perGroup,
          totalPeers: PEERS,
          topic: TOPIC,
          dialTimeoutMs: DIAL_TIMEOUT_MS,
          dialRetries: DIAL_RETRIES,
          dialConcurrency: DIAL_CONCURRENCY,
          probeMaxPeers: PROBE_MAX_PEERS,
          awarenessRefreshMs: AWARENESS_REFRESH_MS,
          antiEntropyMs: ANTI_ENTROPY_MS,
          inboundThreshold: INBOUND_THRESHOLD,
          maxInboundPending: MAX_INBOUND_PENDING,
          ipColocationThreshold: IP_COLOCATION_THRESHOLD,
          convergeTimeoutMs: CONVERGE_TIMEOUT_MS,
          quotaTimeoutMs: 40_000,
          elementId,
        },
      })
      worker.group = g.group
      worker.on('message', (msg) => {
        // worker 侧异常**立即**打印：否则失败路径只能等到最后才看到原因，
        // 表现为「等待某 tag 超时」，真正的错因被埋掉。
        if (msg.t === 'error') {
          const text = `group${msg.group}: ${msg.error}`
          workerErrors.push(text)
          console.error(`  [worker 错误] ${text}`)
        } else onTag(msg.t, msg)
      })
      worker.on('error', (err) => {
        const text = `group${g.group} worker 异常：${String(err?.stack ?? err)}`
        workerErrors.push(text)
        console.error(`  [worker 错误] ${text}`)
      })
      worker.on('exit', (code) => {
        // ⚠️ 主进程主动收尾时会 `terminate()` worker，那必然是非 0 退出码 ——
        //    那是**我们自己**结束的，不算 worker 异常。
        if (code !== 0 && !worker.stopping) {
          const text = `group${g.group} worker 退出码=${code}`
          workerErrors.push(text)
          console.error(`  [worker 错误] ${text}`)
        }
      })
      workers.push(worker)
    }

    const readyMsgs = await waitTag('ready', workers.length, MESH_TIMEOUT_MS)
    const peerInfo = []
    for (const m of readyMsgs) peerInfo.push(...m.peers)
    peerInfo.sort((a, b) => a.i - b.i)
    console.log(`  ${peerInfo.length} 个节点就绪（已订阅 ${TOPIC}），耗时 ${Date.now() - t0}ms`)

    // ---------- 1. 唯一 peerId ----------
    console.log(`\n[1/7] peerId 唯一性`)
    const peerIds = peerInfo.map((p) => p.peerId)
    const uniqueIds = new Set(peerIds)
    check(
      'unique-peer-ids',
      uniqueIds.size === PEERS && peerIds.every((id) => typeof id === 'string' && id.length > 20),
      `共 ${peerIds.length} 个，唯一 ${uniqueIds.size} 个`,
    )
    console.log('  全部 peerId：')
    for (let i = 0; i < peerIds.length; i++) console.log(`    #${String(i).padStart(2, '0')} ${peerIds[i]}`)

    const listening = peerInfo.filter((p) => p.addr.includes('/tcp/'))
    check(
      'all-nodes-listening',
      listening.length === PEERS,
      `有监听地址 + pubsub 的节点 ${listening.length}/${PEERS}`,
    )
    const endpoints = peerInfo.map((p) => p.addr)
    const uniqueEndpoints = new Set(endpoints)
    check(
      'unique-listen-endpoints',
      uniqueEndpoints.size === PEERS && endpoints.every((e) => e.includes('/tcp/')),
      `唯一监听端点 ${uniqueEndpoints.size}/${PEERS}（示例 ${endpoints[0]}）`,
    )
    console.log(
      `  回环口径：platform=${process.platform} 监听地址前缀=${loopbackIp(0)} ` +
        `入站速率桶=${INBOUND_THRESHOLD}/s 并发入站上限=${MAX_INBOUND_PENDING} ` +
        `IP-colocation 阈值=${IP_COLOCATION_THRESHOLD} ` +
        `awareness刷新=${AWARENESS_REFRESH_MS ?? '产品默认'}ms anti-entropy=${ANTI_ENTROPY_MS ?? '产品默认'}ms ` +
        `worker组数=${workers.length}（每组独立事件循环）`,
    )

    // ---------- 2. 全网状拨号 + 阶段屏障 ----------
    console.log(`\n[2/7] 建立全网状连接（每对只拨一次、有界并发、每对独立超时 + 有限退避重试）…`)
    const infoByIndex = new Map(peerInfo.map((p) => [p.i, p]))
    const groupOfIndex = (i) => Math.floor(i / perGroup)
    const pairs = []
    for (let i = 0; i < PEERS; i++) for (let j = i + 1; j < PEERS; j++) pairs.push([i, j])
    // 每对只由**低索引**所在 worker 发起（TCP 双向，没必要两边都拨）
    const pairsByGroup = new Map()
    for (const [i, j] of pairs) {
      const g = groupOfIndex(i)
      if (!pairsByGroup.has(g)) pairsByGroup.set(g, [])
      pairsByGroup.get(g).push({ from: i, to: j, addr: infoByIndex.get(j).addr })
    }
    const dialStart = Date.now()
    for (const [g, list] of pairsByGroup) {
      const w = workers.find((x) => x.group === g)
      if (w) w.postMessage({ c: 'dial', pairs: list })
    }
    const dialMsgs = await waitTag('dialDone', workers.length, MESH_TIMEOUT_MS)
    const dialed = dialMsgs.reduce((a, m) => a + m.dialed, 0)
    const dialFailures = dialMsgs.flatMap((m) => m.failures.map((f) => `group${m.group}${f}`))
    console.log(
      `  拨号完成：${dialed}/${pairs.length} 对，失败 ${dialFailures.length} 次，` +
        `耗时 ${((Date.now() - dialStart) / 1000).toFixed(1)}s（并发上限 ${DIAL_CONCURRENCY}）`,
    )
    if (dialFailures.length) {
      console.log(`  拨号失败样例（最多 5 条）：`)
      for (const msg of dialFailures.slice(0, 5)) console.log(`    - ${msg}`)
    }

    const expectedSet = (i) => new Set(peerIds.filter((_, k) => k !== i))
    const connByIndex = new Map()
    post('collect-connected')
    const connMsgs = await waitTag('connected', workers.length, MESH_TIMEOUT_MS)
    for (const m of connMsgs) for (const v of m.views) connByIndex.set(v.i, v)
    const connCounts = peerInfo.map((p) => connByIndex.get(p.i)?.conns ?? -1)
    const connBad = peerInfo
      .map((p) => ({ idx: p.i, n: connByIndex.get(p.i)?.conns ?? -1, s: new Set(connByIndex.get(p.i)?.connected ?? []) }))
      .filter(({ n, s }) => n !== PEERS - 1 || s.size !== PEERS - 1)
    const connConverged = await waitFor(
      async () => {
        post('collect-connected')
        const msgs = await waitTag('connected', workers.length, 5_000).catch(() => [])
        const map = new Map()
        for (const m of msgs) for (const v of m.views) map.set(v.i, v)
        return (
          map.size === PEERS &&
          peerInfo.every((p) => {
            const v = map.get(p.i)
            if (!v || v.conns !== PEERS - 1 || v.connected.length !== PEERS - 1) return false
            for (const id of expectedSet(p.i)) if (!v.connected.includes(id)) return false
            return true
          })
        )
      },
      MESH_TIMEOUT_MS,
      500,
    )
    check(
      'mesh-full-connectivity',
      connConverged,
      `每节点直连数 min=${Math.min(...connCounts)} max=${Math.max(...connCounts)}` +
        `（期望每个 ${PEERS - 1}，且集合精确相等）；不达标节点=${connBad.length}` +
        (connBad.length
          ? ` 例：#${connBad[0].idx} 连接 ${connBad[0].n} 条、缺 ${[...expectedSet(connBad[0].idx)]
              .filter((id) => !connBad[0].s.has(id))
              .map((id) => peerIds.indexOf(id))
              .join(',')}`
          : ''),
    )

    // 阶段屏障 ②：**订阅集合**必须逐节点精确等于其它 N-1 个 peerId。
    // ⚠️ 口径：`pubsub.getSubscribers(topic)` **不含自己**（实测 N=5 时返回 4），
    //    与 provider.ts 的 roomPeerCount() 口径一致 → 期望值是 N-1，不是 N。
    const subsConverged = await waitFor(
      async () => {
        post('collect-subs')
        const msgs = await waitTag('subs', workers.length, 5_000).catch(() => [])
        const map = new Map()
        for (const m of msgs) for (const v of m.views) map.set(v.i, v)
        return (
          map.size === PEERS &&
          peerInfo.every((p) => {
            const v = map.get(p.i)
            if (!v || v.subs.length !== PEERS - 1) return false
            for (const id of expectedSet(p.i)) if (!v.subs.includes(id)) return false
            return true
          })
        )
      },
      MESH_TIMEOUT_MS,
      500,
    )
    const lastSubs = new Map()
    {
      // ⚠️ 必须**先发命令再等回包**：否则 waitTag 等的是一条永远不会来的
      //    'subs' 消息 → 5s 超时 → 拿到空数组 → 把所有节点误判成「0 个订阅者」。
      //    同时先清掉 inbox 里的历史 'subs'，避免拿到**上一次轮询**的陈旧快照。
      inbox.delete('subs')
      post('collect-subs')
      const msgs = await waitTag('subs', workers.length, 5_000).catch(() => [])
      for (const m of msgs) for (const v of m.views) lastSubs.set(v.i, v)
    }
    const subsPerNode = peerInfo.map((p) => lastSubs.get(p.i)?.subs.length ?? 0)
    const minSubs = Math.min(...subsPerNode)
    const maxSubs = Math.max(...subsPerNode)
    check(
      'room-subscribers-visible',
      subsConverged && minSubs >= PEERS - 1,
      `每节点看到的订阅者数 min=${minSubs} max=${maxSubs}（期望 ≥ ${PEERS - 1}，口径不含自己）`,
    )
    const subsBad = peerInfo.filter((p) => {
      const v = lastSubs.get(p.i)
      if (!v) return true
      if (v.subs.length !== PEERS - 1) return true
      for (const id of expectedSet(p.i)) if (!v.subs.includes(id)) return true
      return false
    })
    check(
      'subscriber-visibility-exact',
      subsConverged && subsBad.length === 0,
      `逐节点精确集合比对：不一致的节点=${subsBad.length}` +
        (subsBad.length
          ? ` 例：#${subsBad[0].i} 缺 ${[...expectedSet(subsBad[0].i)]
              .filter((id) => !(lastSubs.get(subsBad[0].i)?.subs ?? []).includes(id))
              .map((id) => peerIds.indexOf(id))
              .join(',')}`
          : ''),
    )

    // ---- 两道屏障都过了，才进入数据阶段 ----
    post('start-providers')
    await waitTag('started', workers.length, MESH_TIMEOUT_MS)
    console.log('  全部 provider 已启动（数据阶段开始）')

    // ---------- 3. 拓扑分类 ----------
    console.log(`\n[3/7] 房间拓扑（直连 / 中转 / 未知）`)
    post('collect-topology')
    const topoMsgs = await waitTag('topology', workers.length, MESH_TIMEOUT_MS)
    const topos = new Map()
    for (const m of topoMsgs) for (const v of m.views) topos.set(v.i, v)
    const topoList = peerInfo.map((p) => topos.get(p.i)).filter(Boolean)
    const membersOk = topoList.length === PEERS && topoList.every((t) => t.peers === PEERS - 1)
    check(
      'topology-members-match',
      membersOk,
      `各节点看到的房间成员数=${JSON.stringify(topoList.map((t) => t.peers))}（期望 ${PEERS - 1}）`,
    )
    const exhaustiveOk = topoList.every((t) => t.direct + t.relayed + t.unknown === t.peers)
    check(
      'topology-classify-exhaustive',
      exhaustiveOk,
      `各节点 direct+relayed+unknown === peers：` +
        topoList.every((t) => t.direct + t.relayed + t.unknown === t.peers),
    )
    const allDirect = topoList.every((t) => t.direct === PEERS - 1 && t.relayed === 0 && t.unknown === 0)
    check(
      'topology-all-direct',
      allDirect,
      `各节点直连数=${JSON.stringify(topoList.map((t) => t.direct))} ` +
        `（期望每个都是 ${PEERS - 1}，relayed/unknown 均为 0）`,
    )

    // ---------- 数据阶段的起点：先让每个 worker 起自己的观察器 ----------
    // ⚠️ 顺序很重要：观察器必须**每个 worker 都启动**（否则只有写者那组
    //    会回报，主进程等 converge 只能收到 1/GROUPS 条），并且要在
    //    'quota' / 'converge' / 'awareness' 之前就绪。
    post('start-observers')
    await waitTag('observers', workers.length, 60_000)
    // 写元素只由持有 #0 节点的 worker 执行
    post('write-element', {}, 0)

    // ---------- 4. 配额 / 上限（既有语义：只计数 + 上报，不踢人） ----------
    console.log(`\n[4/7] 人数配额与上限`)
    check('room-peer-limit-constant', ROOM_PEER_LIMIT === 50, `ROOM_PEER_LIMIT=${ROOM_PEER_LIMIT}`)
    const atLimit = assessCapacity(ROOM_PEER_LIMIT, ROOM_PEER_LIMIT)
    check(
      'capacity-at-limit',
      atLimit.exceeded === true && atLimit.remaining === 0 && atLimit.ok === false,
      JSON.stringify(atLimit),
    )
    const underLimit = assessCapacity(ROOM_PEER_LIMIT - 1, ROOM_PEER_LIMIT)
    check(
      'capacity-under-limit',
      underLimit.ok === true && underLimit.remaining === 1 && underLimit.exceeded === false,
      JSON.stringify(underLimit),
    )

    // 探针节点用更小的本地上限，触发「超限只计数 + 上报」这条路径。
    // ⚠️ provider 是「连接 + 订阅」两道屏障**之后**才启动的，
    //    配额检查由 anti-entropy 周期（30s）兜底触发 → worker 会等它落地。
    //    （'quota' 消息在写元素之后才发，所以这里先发写元素命令，见下面 [5/7]）
    const quotaMsg = await waitTag('quota', 1, 90_000).catch(() => [])
    const quota = quotaMsg[0]
    const probeHealth = quota?.probe ?? { peerLimitExceeded: 0, limitErrors: 0 }
    check(
      'live-quota-not-kicked',
      quotaHealthOk(probeHealth),
      `探针节点 maxPeers=${probeHealth.maxPeers} peerLimitExceeded=${probeHealth.peerLimitExceeded} ` +
        `limit 类上报=${probeHealth.limitErrors} 条`,
    )

    // ---------- 5. 收敛 + awareness ----------
    console.log(`\n[5/7] 收敛与 awareness（观察窗 ${CONVERGE_TIMEOUT_MS / 1000}s）`)
    const convMsgs = await waitTag('converge', workers.length, CONVERGE_TIMEOUT_MS + 30_000)
    const convViews = convMsgs.flatMap((m) => m.views)
    const seenCount = convViews.filter((v) => v.seen).length
    // 写者节点 #0 自己**必然**看得到那个元素（它写进去的），
    // 所以期望值是 **全部 PEERS 个节点**都看到，不是 PEERS-1。
    const expectedSeen = PEERS
    const times = convViews
      .filter((v) => v.seen)
      .map((v) => v.ms)
      .sort((a, b) => a - b)
    check(
      'convergence-all-nodes',
      seenCount === expectedSeen && convViews.length === PEERS,
      `${seenCount}/${expectedSeen} 个节点看到（窗口 ${CONVERGE_TIMEOUT_MS / 1000}s，上报节点 ${convViews.length} 个）` +
        (times.length ? ` 最快=${times[0]}ms 最慢=${times[times.length - 1]}ms` : ''),
    )
    const probeView = convViews.find((v) => v.i === 1)
    check(
      'quota-probe-still-receives',
      Boolean(probeView?.hasElement) && (probeView?.conns ?? 0) > 0,
      `探针节点元素=${probeView?.hasElement} 连接数=${probeView?.conns}`,
    )

    const awareMsgs = await waitTag('awareness', workers.length, CONVERGE_TIMEOUT_MS + 30_000)
    const memberCounts = awareMsgs.flatMap((m) => m.views.map((v) => v.members))
    const maxMembers = Math.max(...memberCounts)
    const minMembers = Math.min(...memberCounts)
    const median = [...memberCounts].sort((a, b) => a - b)[Math.floor(memberCounts.length / 2)]
    console.log(
      `  awareness 成员数：min=${minMembers} 中位=${median} max=${maxMembers} ` +
        `（分布 ${JSON.stringify(memberCounts)}）`,
    )
    check(
      'awareness-members',
      memberCounts.length === PEERS && minMembers === PEERS && maxMembers === PEERS,
      `最小成员数=${minMembers} 最大成员数=${maxMembers}（期望每个节点都是 ${PEERS}）；中位=${median}`,
    )

    // ---------- 6. soak：静置跨过心跳周期，再复检 ----------
    console.log(`\n[6/7] soak 静置 ${SOAK_MS / 1000}s（跨过 libp2p 心跳周期，期间塌网会被抓到）…`)
    const soakStart = Date.now()
    while (Date.now() - soakStart < SOAK_MS) {
      await sleep(Math.min(5000, Math.max(0, SOAK_MS - (Date.now() - soakStart))))
      const left = Math.round((SOAK_MS - (Date.now() - soakStart)) / 1000)
      if (left > 0) console.log(`  soak 剩余 ${left}s…`)
    }
    post('collect-final')
    const finalMsgs = await waitTag('final', workers.length, MESH_TIMEOUT_MS)
    const finals = new Map()
    for (const m of finalMsgs) for (const v of m.views) finals.set(v.i, v)
    const finalList = peerInfo.map((p) => finals.get(p.i)).filter(Boolean)

    // --- soak 复检断言（比早快照更强：跨过心跳周期后仍然成立）---
    const soakConnBad = finalList.filter((v) => {
      if (v.conns !== PEERS - 1 || v.connected.length !== PEERS - 1) return true
      for (const id of expectedSet(v.i)) if (!v.connected.includes(id)) return true
      return false
    })
    check(
      'soak-connections-stable',
      finalList.length === PEERS && soakConnBad.length === 0,
      `soak 结束后每节点直连数 min=${Math.min(...finalList.map((v) => v.conns))} ` +
        `max=${Math.max(...finalList.map((v) => v.conns))}（期望每个 ${PEERS - 1}，且集合精确相等）；` +
        `不达标节点=${soakConnBad.length}`,
    )
    const soakSubsBad = finalList.filter((v) => {
      if (v.subs.length !== PEERS - 1) return true
      for (const id of expectedSet(v.i)) if (!v.subs.includes(id)) return true
      return false
    })
    check(
      'soak-subscribers-exact',
      finalList.length === PEERS && soakSubsBad.length === 0,
      `soak 结束后逐节点精确集合比对：不一致的节点=${soakSubsBad.length}`,
    )
    const soakDataMissing = finalList.filter((v) => !v.hasElement).map((v) => v.i)
    check(
      'soak-data-intact',
      finalList.length === PEERS && soakDataMissing.length === 0,
      `soak 结束后仍看到元素的节点=${finalList.length - soakDataMissing.length}/${PEERS}` +
        (soakDataMissing.length ? `；缺失节点索引=${soakDataMissing.join(',')}` : ''),
    )
    const soakMembers = finalList.map((v) => v.members)
    check(
      'soak-awareness-stable',
      finalList.length === PEERS && Math.min(...soakMembers) === PEERS,
      `soak 结束后 awareness 成员数 min=${Math.min(...soakMembers)} max=${Math.max(...soakMembers)}` +
        `（期望每个节点都是 ${PEERS}）`,
    )

    // 正常上限的节点不该报超限（最终态复查，比早快照更强）
    const normalView = finalList.find((v) => v.i !== 1)
    check(
      'live-quota-below-limit-not-reported',
      Boolean(normalView) &&
        normalView.health.peerLimitExceeded === 0 &&
        normalView.health.maxPeers === ROOM_PEER_LIMIT,
      `节点 ${normalView?.i}：maxPeers=${normalView?.health.maxPeers} ` +
        `peerLimitExceeded=${normalView?.health.peerLimitExceeded}` +
        `（口径：roomPeerCount 不含自己，${PEERS - 1} < ${ROOM_PEER_LIMIT} → 不算超限）`,
    )

    // ---------- 7. 诊断汇总 + 发布错误 ----------
    console.log(`\n[7/7] GossipSub 数据通道取证与发布错误`)
    const metrics = finalMsgs.reduce(
      (a, m) => {
        for (const k of Object.keys(m.metrics)) a[k] = (a[k] ?? 0) + m.metrics[k]
        return a
      },
      {},
    )
    const probes = finalMsgs.flatMap((m) => m.probes)
    const rawTopic = {}
    const pubBuckets = {}
    const sendBuckets = {}
    for (const p of probes) {
      for (const [t, n] of Object.entries(p.rawByTopic)) rawTopic[t] = (rawTopic[t] ?? 0) + n
      for (const [t, b] of Object.entries(p.pubByTopic)) {
        const o = (pubBuckets[t] ??= {
          publishes: 0,
          publishFailures: 0,
          recipients: 0,
          lastError: '',
        })
        o.publishes += b.publishes
        o.publishFailures += b.publishFailures
        o.recipients += b.recipients
        if (b.lastError && !o.lastError) o.lastError = b.lastError
      }
      for (const [t, b] of Object.entries(p.sendByTopic)) {
        const o = (sendBuckets[t] ??= { sendOk: 0, sendFail: 0, sendFailNoStream: 0 })
        o.sendOk += b.sendOk
        o.sendFail += b.sendFail
        o.sendFailNoStream += b.sendFailNoStream
      }
    }
    const sum = (k) => probes.reduce((a, p) => a + (p[k] ?? 0), 0)
    console.log(
      `  GossipSub 数据通道取证：发布 ${sum('publishes')} 次  收件人合计=${sum('recipients')}  ` +
        `sendRpc 成功=${sum('sendOk')} 失败=${sum('sendFail')}（其中无出站流=${sum('sendFailNoStream')}）  ` +
        `对端原始收包合计=${sum('publishes') > 0 ? Object.values(rawTopic).reduce((a, b) => a + b, 0) : 0}  ` +
        `按 topic=${JSON.stringify(rawTopic)}`,
    )
    console.log(`  按 topic 的发布侧分桶：${JSON.stringify(pubBuckets)}`)
    console.log(`  按 topic 的出站流分桶：${JSON.stringify(sendBuckets)}`)
    console.log(
      `  provider 指标合计：awarenessRefreshRuns=${metrics.awarenessRefreshRuns} ` +
        `awarenessExchanges=${metrics.awarenessExchanges} awarenessRefreshErrors=${metrics.awarenessRefreshErrors} ` +
        `appliedUpdates=${metrics.appliedUpdates} publishErrors=${metrics.publishErrors}`,
    )
    // 时间线（每个 worker 的第一个节点）：连接数 / 对端数 / 出站流 / mesh / 本 worker 事件循环利用率
    finalMsgs.forEach((m, gi) => {
      const tl = m.timelines?.[0] ?? []
      if (!tl.length) return
      const fmt = (s) =>
        s
          .map(
            (x) =>
              `${(x.ms / 1000).toFixed(0)}s:${x.conns}/${x.peers}/${x.out}/${x.mesh}/elu${x.elu}`,
          )
          .join(' ')
      console.log(`    group${gi} #${m.views[0]?.i} 时间线（conns/peers/out/mesh/elu）：${fmt(tl)}`)
      const pr = m.probes?.[0] ?? {}
      console.log(
        `    group${gi} peer:disconnect=${pr.disconnects} connection:close=${pr.connCloses} ` +
          `样例=${JSON.stringify(pr.connCloseSamples ?? [])}`,
      )
    })

    const publishErrors = metrics.publishErrors ?? 0
    const publishErrorNodes = finalList
      .map((v) => ({ i: v.i, n: v.health?.peerLimitExceeded ?? 0 }))
      .filter((x) => x.n > 0)
    check(
      'publish-errors-zero',
      publishErrors === 0,
      `发布错误合计=${publishErrors}` +
        (publishErrors > 0
          ? `；按 topic 的失败原因=${JSON.stringify(
              Object.fromEntries(
                Object.entries(pubBuckets).filter(([, b]) => b.publishFailures > 0),
              ),
            )}`
          : '（屏障之后没有任何发布失败）'),
    )
    void publishErrorNodes

    const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(0)
    console.log(
      `\n  指标：appliedUpdates 合计=${metrics.appliedUpdates}  ` +
        `发布错误合计=${publishErrors}  ` +
        `RSS=${rssMb}MB  总耗时=${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    )
    if (workerErrors.length) {
      console.log(`  worker 异常 ${workerErrors.length} 条：`)
      for (const e of workerErrors.slice(0, 5)) console.log(`    - ${e}`)
    }

    summary =
      `M19：${PEERS} 个真实节点同房（全网状 mesh，${workers.length} 个独立事件循环）；` +
      `唯一 peerId=${uniqueIds.size}；拨号 ${dialed}/${pairs.length} 对失败 ${dialFailures.length}；` +
      `收敛 ${seenCount}/${expectedSeen}；` +
      `awareness 成员 min=${minMembers}/中位=${median}/max=${maxMembers}；` +
      `soak ${SOAK_MS / 1000}s 后直连异常节点=${soakConnBad.length}；` +
      `发布错误=${publishErrors}；` +
      `RSS=${rssMb}MB`
  } catch (e) {
    check('unexpected-error', false, String(e?.stack ?? e))
    summary = `异常终止：${e}`
    // 失败取证：先抓一份各 worker 的最终快照再收尾，
    // 否则一旦中途抛错，连接/订阅/mesh 现场就没了。
    try {
      post('collect-final')
      const dump = await waitTag('final', workers.length, 15_000).catch(() => [])
      if (!dump.length) {
        console.log('  [诊断] 未能取到 worker 最终快照（worker 可能已退出）')
      }
      for (const m of dump) {
        for (const v of m.views ?? []) {
          const ps = v.psDiag ?? {}
          console.log(
            `  [诊断] group${m.group} #${v.i} conns=${v.conns} subs=${v.subs?.length ?? '?'} ` +
              `mesh=${ps.mesh ?? '?'} topics=${ps.topics ?? '?'} psPeers=${ps.psPeers ?? '?'} ` +
              `members=${v.members ?? '?'} hasElement=${v.hasElement}`,
          )
        }
        const pr = m.probes?.[0] ?? {}
        console.log(
          `  [诊断] group${m.group} probe: publishes=${pr.publishes} recipients=${pr.recipients} ` +
            `sendFail=${pr.sendFail} disconnects=${pr.disconnects} connCloses=${pr.connCloses}`,
        )
      }
    } catch {
      /* 忽略取证失败 */
    }
  } finally {
    await cleanupParent()
    if (hardTimer) clearTimeout(hardTimer)
  }

  console.log('')
  console.log(summary)
  console.log('')
  console.log(`断言 ${results.length} 条，PASS ${results.length - failed}，FAIL ${failed}`)
  // 确定性退出：libp2p 可能留有存活句柄。留 1.2s 让 stdout 冲刷（管道会被截断），再退出。
  const finalCode = failed === 0 ? 0 : 1
  setTimeout(() => process.exit(finalCode), 1200)

  /** 收尾：worker 停掉（provider 退订 → awareness 销毁 → 节点全停） */
  async function cleanupParent() {
    if (cleaned) return
    cleaned = true
    console.log('\n收尾：停掉全部节点…')
    for (const w of workers) {
      try {
        w.stopping = true
        w.postMessage({ c: 'stop' })
      } catch {
        /* 忽略 */
      }
    }
    await sleep(1500)
    for (const w of workers) {
      try {
        await w.terminate()
      } catch {
        /* 忽略 */
      }
    }
    console.log(`  ${workers.length} 个 worker 已停止`)
  }
}

/** 探针节点的超限判定：被报了超限 + 有 limit 类上报，但**没被踢** */
function quotaHealthOk(h) {
  return Boolean(h) && h.peerLimitExceeded > 0 && h.limitErrors > 0
}

// =====================================================================
// 入口
// =====================================================================
if (!isMainThread) {
  await runWorker()
} else {
  await runParent()
}
