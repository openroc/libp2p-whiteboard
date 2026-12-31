/**
 * Relay 的**监控端点**（零依赖，node:http）。
 *
 * 暴露：
 * - `GET /stats`   —— 字节计量快照（JSON）：每个对端的累计收发、瞬时速率、汇总
 * - `GET /healthz` —— 存活探针（文本 "ok"）
 *
 * 安全口径：
 * - 默认只监听 `127.0.0.1`（本机采集用）；对公网暴露必须显式设置
 *   `WB_RELAY_STATS_HOST=0.0.0.0` **并且**设置 `WB_RELAY_STATS_TOKEN`，
 *   否则 /stats 会对所有人开放（里面含对端 peerId 与地址）。
 * - token 通过请求头 `x-wb-token` 或查询参数 `?token=` 传递；
 *   **不要**写进日志。
 */
import http from 'node:http'
import type { RelayMeter } from './meter.js'

export interface StatsServerOptions {
  /** 监听端口；0 表示随机端口 */
  port: number
  /** 监听地址，默认 127.0.0.1 */
  host?: string
  /** 访问令牌；不设置则不校验 */
  token?: string
  /** 计量器 */
  meter: RelayMeter
}

export interface StatsServerHandle {
  /** 实际监听端口 */
  port: number
  /** 关闭服务 */
  close: () => Promise<void>
}

/** 启动监控端点 */
export function startStatsServer(options: StatsServerOptions): Promise<StatsServerHandle> {
  const host = options.host ?? '127.0.0.1'
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('ok')
      return
    }
    if (url.pathname !== '/stats') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    if (options.token != null && options.token.length > 0) {
      const provided = req.headers['x-wb-token'] ?? url.searchParams.get('token') ?? ''
      if (provided !== options.token) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }
    }
    // 这里**不产生新的采样窗口**：读快照前调一次 `sample()` 是为了让
    // 「刚启动、后台定时器还没跑第一拍」时也能拿到首个快照；
    // `RelayMeter` 有**最小采样窗口守卫**（见 meter.ts），
    // 距上次采样不足一个间隔时这次调用会被整次跳过，
    // 所以监控端点的读**不会把速率窗口切碎**（v2.10 回归实测出来的真 bug）。
    options.meter.sample()
    const body = JSON.stringify(options.meter.snapshot())
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  })

  return new Promise<StatsServerHandle>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, host, () => {
      server.removeListener('error', reject)
      const address = server.address()
      const port = typeof address === 'object' && address != null ? address.port : options.port
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}
