/**
 * Relay 侧的**字节计量**（DESIGN §11.2「Relay 中转带宽」的统计口径实现）。
 *
 * 为什么要在 relay 上自建计量：
 * - libp2p 3.x 的 `Connection` 接口**不暴露任何字节计数器**
 *   （实查 `node_modules/@libp2p/interface/dist/src/connection.d.ts`：
 *   只有 `status` / `limits.bytes` / `rtt`，没有 bytesRead / bytesWritten），
 *   `libp2p` 自身的 metrics 实现里也没有字节计数（实查 `libp2p/dist/src/metrics.js`）。
 * - 所以「relay 侧统计转发字节数」只能自己实现。
 *
 * 计量点选在**传输层 socket**上：
 * - TCP：libp2p 的 `Connection` 实例持有 `maConn`（实查 `libp2p/dist/src/connection.js:49`
 *   `this.maConn = init.maConn`），而 TCP 的 `MultiaddrConnection` 把原始 socket 挂在
 *   `.socket` 上（实查 `@libp2p/tcp/dist/src/socket-to-conn.js:25` `this.socket = init.socket`），
 *   Node 的 `net.Socket` 自带累计计数 `bytesRead` / `bytesWritten`。
 * - WebSocket：`@libp2p/websockets` 把 `ws` 的 WebSocket 挂在 `.websocket` 上
 *   （实查 `@libp2p/websockets/dist/src/websocket-to-conn.js:13`），
 *   其底层 TCP socket 在 `websocket._socket`；若取不到 socket，退化为
 *   「包装 send + 监听 message」的应用层计数。
 *
 * ⚠️ **同一个 peer 可能有多条连接，必须逐连接计量再求和**（真实踩过的坑）：
 * 一个节点连 relay 时通常会开**两条** TCP 连接 —— 一条是普通拨号
 * （`node.dial(relayAddr)`），另一条是申请 circuit-relay-v2 预留
 * （`transportManager.listen([<relay>/p2p-circuit])`）。
 * 初版实现只在 `track()` 里保留**最后一条**连接的计数器
 * （`existing.read = counter.read`），结果：
 *   - 另一条连接上的真实流量被完全漏计（字节数偏低）；
 *   - 两条连接轮流当「当前计数器」，速率忽高忽低、甚至整秒为 0
 *     （实测 `/stats` 里 3 个对端共 27 个采样点有 18 个速率为 0）。
 * 现在改为**逐连接持有计数器、求和**，口径与「该节点在 relay 上占用的总带宽」一致。
 *
 * 口径（写进设计文档，避免歧义）：
 * - `bytesIn`  = relay 从该对端**读到**的字节；`bytesOut` = relay **写给**该对端的字节。
 * - 一条端到端的 relayed 流（F 字节，从 A 到 B）在 relay 上表现为
 *   「从 A 的 socket 读 F」+「往 B 的 socket 写 F」，因此
 *   **Σ(所有对端的 bytesIn + bytesOut) == relay 的网络 I/O 总量**。
 * - 「每活跃节点的 relay 带宽」= 该节点 socket 上的 (bytesIn + bytesOut) / 秒。
 *   注意：一条流会在**两端各计一次**，所以单节点计数 ≈ 该节点的实际收发量，
 *   而不是全房流量的 1/N（房间流量会被对端重复计入）。
 */
import type { Connection } from '@libp2p/interface'

/** 单个对端的累计与速率统计 */
export interface PeerTraffic {
  /** 对端 peerId（字符串形式） */
  peerId: string
  /** 对端地址（multiaddr 字符串） */
  remoteAddr: string
  /** 传输类型：tcp / websocket / unknown */
  transport: string
  /** 累计读入字节 */
  bytesIn: number
  /** 累计写出字节 */
  bytesOut: number
  /** 累计读写合计 */
  bytesTotal: number
  /** 最近一个采样窗口内的读入速率（字节/秒） */
  rateIn: number
  /** 最近一个采样窗口内的写出速率（字节/秒） */
  rateOut: number
  /** 最近一个采样窗口内的读写合计速率（字节/秒） */
  rateTotal: number
  /** 当前连接数 */
  connections: number
  /** 该对端当前是否已完全断开（累计字节仍保留） */
  closed: boolean
  /** 是否拿到了可信的字节计数（false 表示只能给近似值或无法计量） */
  metered: boolean
}

export interface RelayStatsSnapshot {
  /** 进程启动秒数 */
  uptimeSec: number
  /** 最近一次采样的时间戳（ms） */
  sampledAt: number
  /** 采样窗口长度（秒） */
  windowSec: number
  /** 每个对端的统计 */
  peers: PeerTraffic[]
  /** 汇总 */
  totals: {
    peers: number
    connections: number
    bytesIn: number
    bytesOut: number
    bytesTotal: number
    rateIn: number
    rateOut: number
    rateTotal: number
    unmeteredPeers: number
  }
}

/** 一条连接的字节计数器 */
interface Counter {
  /** 所属连接（用于 untrack 时精确移除） */
  conn: Connection
  /** 读取该连接累计字节的函数 */
  read: () => { in: number; out: number }
  /** 传输类型 */
  transport: string
}

interface Entry {
  peerId: string
  remoteAddr: string
  transport: string
  bytesIn: number
  bytesOut: number
  lastBytesIn: number
  lastBytesOut: number
  lastAt: number
  rateIn: number
  rateOut: number
  /** 该对端当前打开的所有连接的计数器 */
  counters: Counter[]
  closed: boolean
  metered: boolean
}

/** 从 `Connection` 里挖出传输层对象（maConn 不是公开类型，故走 any） */
function maConnOf(conn: Connection): any {
  return (conn as unknown as { maConn?: any }).maConn
}

/**
 * 尝试拿到该连接对应的累计字节计数读取函数。
 *
 * 返回 null 表示这条连接**无法计量**（例如将来换成 UDP 传输）。
 */
function byteCounterOf(conn: Connection): { read: () => { in: number; out: number }; transport: string } | null {
  const maConn = maConnOf(conn)
  if (maConn == null) return null

  // TCP：net.Socket 自带 bytesRead / bytesWritten
  const sock = maConn.socket
  if (sock != null && typeof sock.bytesRead === 'number' && typeof sock.bytesWritten === 'number') {
    return {
      transport: 'tcp',
      read: () => ({ in: sock.bytesRead ?? 0, out: sock.bytesWritten ?? 0 }),
    }
  }

  // WebSocket：ws 的 WebSocket → 底层 net.Socket
  const ws = maConn.websocket
  if (ws != null) {
    const wsSock = ws._socket
    if (wsSock != null && typeof wsSock.bytesRead === 'number') {
      return {
        transport: 'websocket',
        read: () => ({ in: wsSock.bytesRead ?? 0, out: wsSock.bytesWritten ?? 0 }),
      }
    }
    // 退化路径：包装 send / 监听 message 做应用层计数
    let sent = 0
    let received = 0
    const originalSend = ws.send?.bind(ws)
    if (typeof originalSend === 'function') {
      ws.send = (data: unknown, ...rest: unknown[]) => {
        try {
          const len =
            typeof data === 'string'
              ? Buffer.byteLength(data)
              : data instanceof ArrayBuffer
                ? data.byteLength
                : (data as { byteLength?: number })?.byteLength ?? 0
          sent += len
        } catch {
          /* 计数失败不影响传输 */
        }
        // maConn 是 any，原始调用签名不受影响
        return originalSend(data, ...rest)
      }
    }
    ws.addEventListener?.('message', (evt: { data?: unknown }) => {
      const data = evt?.data
      try {
        received +=
          typeof data === 'string'
            ? Buffer.byteLength(data)
            : data instanceof ArrayBuffer
              ? data.byteLength
              : (data as { byteLength?: number })?.byteLength ?? 0
      } catch {
        /* ignore */
      }
    })
    return {
      transport: 'websocket(app-level)',
      read: () => ({ in: received, out: sent }),
    }
  }

  return null
}

/**
 * Relay 字节计量器。
 *
 * 用法：
 * ```ts
 * const meter = new RelayMeter()
 * node.addEventListener('connection:open', (evt) => meter.track(evt.detail))
 * meter.start()          // 起后台采样（默认 1s 一档）
 * const snap = meter.snapshot()
 * ```
 */
export class RelayMeter {
  private readonly entries = new Map<string, Entry>()
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly startedAt = Date.now()
  private lastSampleAt = Date.now()
  private windowSec = 0
  /** 采样间隔（毫秒）；后台定时器与最小窗口都用它 */
  private readonly sampleIntervalMs: number
  /**
   * **最小采样窗口**（毫秒）。
   *
   * 距上次采样不足这个时长时，`sample()` **整次跳过**
   * （不更新 `lastSampleAt`、不更新 `lastBytesIn`）。
   *
   * ⚠️ 为什么需要它（v2.10 全量回归实测出来的真 bug）：
   * 采样有两个触发源 —— 后台定时器（每 `sampleIntervalMs` 一次）
   * **和** `/stats` 监控端点每次 HTTP 请求时的 `meter.sample()`。
   * 两个源交替触发时，速率窗口会被切成碎片（实测窗口最短只有几十毫秒），
   * 而 gossipsub 的流量是**突发**的：一批字节在几十毫秒内穿过 relay，
   * 于是 `delta / 极短窗口` 折算出**假尖峰**（实测 285500 B/s，
   * 而同一时刻的真实吞吐只有 ~6 KB/s），把 DESIGN §11.2 的
   * 「每活跃节点 < 20 KB/s」门槛冲成了假失败。
   *
   * 加上最小窗口后：**被接受的采样窗口恒 ≥ 一个采样间隔**，
   * 速率 = 该窗口内的真实字节增量 / 窗口长度，突发被自然摊平，
   * 门槛数字（20480 B/s）不需要动。
   */
  private readonly minWindowMs: number

  constructor(sampleIntervalMs = 1000, minWindowMs?: number) {
    this.sampleIntervalMs = sampleIntervalMs
    this.minWindowMs = minWindowMs ?? sampleIntervalMs
  }

  /** 记录一条新连接（由 libp2p 的 `connection:open` 事件驱动） */
  track(conn: Connection): void {
    const peerId = String(conn.remotePeer?.toString?.() ?? conn.id ?? 'unknown')
    const counter = byteCounterOf(conn)
    const existing = this.entries.get(peerId)
    if (existing != null) {
      // 同一 peer 可能重复登记同一条连接（事件重放），去重
      if (!existing.counters.some((c) => c.conn === conn)) {
        existing.counters.push({
          conn,
          read: counter?.read ?? (() => ({ in: 0, out: 0 })),
          transport: counter?.transport ?? 'unknown',
        })
      }
      existing.closed = false
      if (counter != null) existing.metered = true
      if (existing.counters.length > 0) {
        existing.transport = existing.counters[existing.counters.length - 1]?.transport ?? existing.transport
      }
      return
    }
    this.entries.set(peerId, {
      peerId,
      remoteAddr: String(conn.remoteAddr?.toString?.() ?? ''),
      transport: counter?.transport ?? 'unknown',
      bytesIn: 0,
      bytesOut: 0,
      lastBytesIn: 0,
      lastBytesOut: 0,
      lastAt: Date.now(),
      rateIn: 0,
      rateOut: 0,
      counters:
        counter == null
          ? []
          : [{ conn, read: counter.read, transport: counter.transport }],
      closed: false,
      metered: counter != null,
    })
  }

  /**
   * 注销一条已关闭的连接（由 libp2p 的 `connection:close` 事件驱动）。
   *
   * 累计字节数**保留**（断线前的流量仍然算在那个对端头上），
   * 只是把当前连接数减回去，速率归零。
   */
  untrack(conn: Connection): void {
    const peerId = String(conn.remotePeer?.toString?.() ?? conn.id ?? 'unknown')
    const existing = this.entries.get(peerId)
    if (existing == null) return
    const idx = existing.counters.findIndex((c) => c.conn === conn)
    if (idx >= 0) existing.counters.splice(idx, 1)
    else if (existing.counters.length > 0) existing.counters.pop()
    if (existing.counters.length === 0) {
      existing.closed = true
      existing.rateIn = 0
      existing.rateOut = 0
    }
  }

  /** 启动后台采样（速率按采样间隔折算成「字节/秒」） */
  start(): void {
    if (this.timer != null) return
    this.timer = setInterval(() => {
      this.sample()
    }, this.sampleIntervalMs)
    // 不阻止进程退出
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer != null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 采样一次：刷新累计值并计算速率。
   *
   * ⚠️ **最小窗口守卫**：距上次采样不足 `minWindowMs` 时整次跳过。
   * 这保证「被接受的采样窗口恒 ≥ 一个采样间隔」，速率不会被
   * 碎片化的窗口放大成假尖峰（见构造函数的说明）。
   */
  sample(): void {
    const now = Date.now()
    const dtMs = now - this.lastSampleAt
    if (dtMs < this.minWindowMs) return
    const dtSec = dtMs / 1000
    this.windowSec = dtSec
    for (const entry of this.entries.values()) {
      // ⚠️ 逐连接求和：一个 peer 可能有多条连接（拨号 + 预留）
      let bytesIn = 0
      let bytesOut = 0
      for (const counter of entry.counters) {
        const r = counter.read()
        bytesIn += r.in
        bytesOut += r.out
      }
      entry.bytesIn = bytesIn
      entry.bytesOut = bytesOut
      if (dtSec > 0) {
        entry.rateIn = Math.max(0, (entry.bytesIn - entry.lastBytesIn) / dtSec)
        entry.rateOut = Math.max(0, (entry.bytesOut - entry.lastBytesOut) / dtSec)
      }
      entry.lastBytesIn = entry.bytesIn
      entry.lastBytesOut = entry.bytesOut
      entry.lastAt = now
    }
    this.lastSampleAt = now
  }

  /** 导出当前统计快照（可直接 JSON.stringify） */
  snapshot(): RelayStatsSnapshot {
    const peers: PeerTraffic[] = []
    let bytesIn = 0
    let bytesOut = 0
    let connections = 0
    let unmetered = 0
    for (const entry of this.entries.values()) {
      bytesIn += entry.bytesIn
      bytesOut += entry.bytesOut
      connections += entry.counters.length
      if (!entry.metered) unmetered += 1
      peers.push({
        peerId: entry.peerId,
        remoteAddr: entry.remoteAddr,
        transport: entry.transport,
        bytesIn: entry.bytesIn,
        bytesOut: entry.bytesOut,
        bytesTotal: entry.bytesIn + entry.bytesOut,
        rateIn: entry.rateIn,
        rateOut: entry.rateOut,
        rateTotal: entry.rateIn + entry.rateOut,
        connections: entry.counters.length,
        closed: entry.closed,
        metered: entry.metered,
      })
    }
    peers.sort((a, b) => b.rateTotal - a.rateTotal)
    return {
      uptimeSec: (Date.now() - this.startedAt) / 1000,
      sampledAt: this.lastSampleAt,
      windowSec: this.windowSec,
      peers,
      totals: {
        peers: peers.length,
        connections,
        bytesIn,
        bytesOut,
        bytesTotal: bytesIn + bytesOut,
        rateIn: peers.reduce((n, p) => n + p.rateIn, 0),
        rateOut: peers.reduce((n, p) => n + p.rateOut, 0),
        rateTotal: peers.reduce((n, p) => n + p.rateTotal, 0),
        unmeteredPeers: unmetered,
      },
    }
  }
}
