/**
 * 指标落盘 / 推送（M12 · M11-a 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要它
 *
 * M11 的 `metrics-export.ts` 把指标**导出成 Prometheus 文本**，
 * 但那只解决了「怎么格式化」。剩下的问题没人回答：
 *
 * - **落到哪儿去**？运维不可能一直开着 `/metrics` 页面看；
 * - **推到哪儿去**？生产环境通常是 Pushgateway，不是 Prometheus 拉取；
 * - **写失败怎么办**？指标写失败**绝不能**把节点带崩 ——
 *   监控是辅助，协同才是主线。
 *
 * 于是本模块提供两个 sink 与一条流水线：
 *
 * - `FileMetricsSink`：JSONL/Prometheus 文本**追加**落盘，超体积自动轮转；
 * - `HttpMetricsSink`：`POST` 到远端（Pushgateway / 自建收集器）；
 * - `createMetricsPipeline`：定时抓取 → 分发给所有 sink → **吞掉错误**。
 *
 * ⚠️ **本模块只能在 Node 端用**：`node:fs` 在浏览器里不存在。
 * 所以它**只从 `net/src/index.ts` 导出**，**不进 `net/src/browser.ts`**
 * （浏览器 bundle 由 browser 入口打包，见 packages/net/src/browser.ts 顶部说明）。
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 一个指标落地目标 */
export interface MetricsSink {
  /** sink 名字（用于日志与排查） */
  readonly name: string
  /** 写入一批指标文本 */
  write(text: string): Promise<void>
  /** 收尾（释放资源） */
  close(): Promise<void>
}

/** 落盘 sink 的选项 */
export interface FileMetricsSinkOptions {
  /** 目标文件路径 */
  path: string
  /** 单文件体积上限（字节）；超过则轮转，默认 5 MB */
  maxBytes?: number
  /** 保留的历史文件数，默认 3 */
  maxFiles?: number
}

/**
 * 文件 sink：追加写 + 体积轮转。
 *
 * 轮转策略：`path` → `path.1` → `path.2` …，超出 `maxFiles` 的最老文件被丢弃。
 * （用 `rename` 而不是 `unlink`：先改名再删，删失败也不会丢当前文件。）
 */
export class FileMetricsSink implements MetricsSink {
  readonly name: string
  private readonly path: string
  private readonly maxBytes: number
  private readonly maxFiles: number
  private bytes = 0
  private closed = false

  constructor(options: FileMetricsSinkOptions) {
    this.path = options.path
    this.maxBytes = Math.max(1024, options.maxBytes ?? 5 * 1024 * 1024)
    this.maxFiles = Math.max(1, options.maxFiles ?? 3)
    this.name = `file:${options.path}`
  }

  async write(text: string): Promise<void> {
    if (this.closed) return
    if (!text || text.length === 0) return
    const payload = text.endsWith('\n') ? text : `${text}\n`
    try {
      await mkdir(dirname(this.path), { recursive: true })
      if (this.bytes === 0) {
        try {
          const st = await stat(this.path)
          this.bytes = st.size
        } catch {
          this.bytes = 0
        }
      }
      if (this.bytes + payload.length > this.maxBytes) {
        await this.rotate()
        this.bytes = 0
      }
      await appendFile(this.path, payload, 'utf8')
      this.bytes += Buffer.byteLength(payload, 'utf8')
    } catch {
      // ⚠️ 写指标失败**只记录不抛**：监控是辅助，协同才是主线。
    }
  }

  /** 轮转：path → path.1 → path.2 … */
  private async rotate(): Promise<void> {
    try {
      for (let i = this.maxFiles; i >= 1; i--) {
        const from = i === 1 ? this.path : `${this.path}.${i - 1}`
        const to = `${this.path}.${i}`
        try {
          await rename(from, to)
        } catch {
          // 文件不存在 → 跳过
        }
      }
    } catch {
      // 忽略
    }
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

/** HTTP 推送 sink 的选项 */
export interface HttpMetricsSinkOptions {
  /** 目标 URL */
  url: string
  /** 单次请求超时（毫秒，默认 10_000） */
  timeoutMs?: number
  /** 额外请求头 */
  headers?: Record<string, string>
}

/**
 * HTTP sink：`POST` Prometheus 文本。
 *
 * ⚠️ **失败不抛**：网络不通不该影响节点。
 * 失败会记到 `lastError`（供排查），下一轮继续。
 */
export class HttpMetricsSink implements MetricsSink {
  readonly name: string
  private readonly url: string
  private readonly timeoutMs: number
  private readonly headers: Record<string, string>
  private lastError: string | null = null
  private closed = false

  constructor(options: HttpMetricsSinkOptions) {
    this.url = options.url
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 10_000)
    this.headers = { 'Content-Type': 'text/plain; version=0.0.4', ...(options.headers ?? {}) }
    this.name = `http:${options.url}`
  }

  /** 最近一次失败的原因（没有失败过为 null） */
  get error(): string | null {
    return this.lastError
  }

  async write(text: string): Promise<void> {
    if (this.closed) return
    if (!text || text.length === 0) return
    try {
      await fetch(this.url, {
        method: 'POST',
        headers: this.headers,
        body: text,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      this.lastError = null
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
    }
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

/** 指标来源（能吐出 Prometheus 文本即可） */
export interface MetricsSource {
  /** 抓取一次指标文本 */
  scrape(): string
}

/** 流水线选项 */
export interface MetricsPipelineOptions {
  /** 落地目标 */
  sinks: MetricsSink[]
  /** 抓取间隔（毫秒；默认 30_000） */
  intervalMs?: number
  /** 时钟（可注入） */
  now?: () => number
}

/** 流水线句柄 */
export interface MetricsPipeline {
  /** 停止定时抓取（并关闭所有 sink） */
  stop(): Promise<void>
  /** 立刻抓取一次并分发 */
  flush(): Promise<string>
  /** 最近一次抓取的文本 */
  readonly lastText: string
  /** 最近一次错误（没有错误过为 null） */
  readonly lastError: string | null
}

/**
 * 建一条「定时抓取 → 分发」的指标流水线。
 *
 * ⚠️ **错误全部吞掉**：任何 sink 抛错都不会影响抓取循环，
 * 也不会影响 Provider 本身。
 */
export function createMetricsPipeline(
  source: MetricsSource,
  options: MetricsPipelineOptions,
): MetricsPipeline {
  const intervalMs = Math.max(1000, options.intervalMs ?? 30_000)
  const state = { lastText: '', lastError: null as string | null, stopped: false }
  const timer = setInterval(() => {
    void doFlush()
  }, intervalMs)
  ;(timer as unknown as { unref?: () => void }).unref?.()

  async function doFlush(): Promise<string> {
    if (state.stopped) return state.lastText
    let text = ''
    try {
      text = source.scrape()
      state.lastText = text
    } catch (err) {
      state.lastError = err instanceof Error ? err.message : String(err)
      return state.lastText
    }
    for (const sink of options.sinks) {
      try {
        await sink.write(text)
      } catch (err) {
        state.lastError = err instanceof Error ? err.message : String(err)
      }
    }
    return text
  }

  return {
    async stop(): Promise<void> {
      state.stopped = true
      clearInterval(timer)
      for (const sink of options.sinks) {
        try {
          await sink.close()
        } catch {
          // 忽略
        }
      }
    },
    flush: doFlush,
    get lastText(): string {
      return state.lastText
    },
    get lastError(): string | null {
      return state.lastError
    },
  }
}
