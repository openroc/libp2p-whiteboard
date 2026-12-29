/**
 * 用 CDP 驱动真 Chrome 跑 M2 渲染压测页，拿到**未被节流**的真实 rAF 帧率。
 *
 * 为什么不用浏览器扩展自动化：
 *   扩展打开的标签页是**后台标签页**，Chrome 会把它的 requestAnimationFrame
 *   节流到 1Hz（实测帧间隔恰好 1000.8ms），此时 visibilityState 仍报 visible，
 *   靠 visibilityState 判断不出来 → 测出来的 fps=1 是「没被调度」而不是「渲染慢」。
 *
 * 本脚本自己拉起一个独立的 Chrome 实例（独立 user-data-dir），
 * 用 DevTools Protocol 连上去读 window.__RESULTS__。
 *
 * 依赖：Node ≥ 22 的全局 WebSocket + fetch（Node 24 自带），零 npm 依赖。
 *
 * 用法：
 *   node tools/browser/run-render-bench.mjs [--url http://127.0.0.1:8787/render]
 *                                            [--headless] [--timeout 120]
 *
 *   --headless  默认使用。new headless 模式下 Chrome 仍按 vsync 驱动合成器，
 *               rAF 不被节流（实测帧间隔 ≈16.7ms）。
 *   不加 --headless 则弹出可见窗口（前台标签页），同样不被节流。
 *
 * 退出码：压测页有 FAIL 时为 1，全 PASS 为 0。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const hasFlag = (name) => argv.includes(name)

const url = argOf('--url', 'http://127.0.0.1:8787/render')
const headless = hasFlag('--headless')
const timeoutMs = Number(argOf('--timeout', '120')) * 1000

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

async function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (!candidate) continue
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error('找不到 Chrome 可执行文件，请用 --chrome <path> 指定')
}

/** 等待 DevTools 端口就绪：读 user-data-dir 下的 DevToolsActivePort 文件 */
async function waitForDevToolsPort(userDataDir, deadline) {
  const file = path.join(userDataDir, 'DevToolsActivePort')
  while (Date.now() < deadline) {
    try {
      const text = await fs.readFile(file, 'utf8')
      const [port] = text.split('\n')
      if (port && port.trim()) return Number(port.trim())
    } catch {
      /* 文件还没生成 */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('等待 Chrome DevTools 端口超时')
}

/** 极简 CDP 客户端（只用到 Runtime.evaluate） */
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }

  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }
      }, 60000)
    })
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? '页面求值异常')
    }
    return res.result?.value
  }
}

/**
 * 压测页需要静态服务器。
 *
 * 以前这是「手动两步」：先 `node tools/browser/serve.mjs --port 8787`，
 * 再跑本脚本。忘了起服务器的话，页面加载不出来，驱动会一直等到超时，
 * 报「window.__RESULTS__ 未出现」——看起来像渲染层坏了，其实是服务器没起。
 * 这里改成：目标地址连不上就自己拉起 serve.mjs，回归从此是一条命令。
 *
 * @returns 自己拉起的服务器子进程（没起则返回 null）
 */
async function ensureStaticServer() {
  const reachable = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
      return res.status < 500
    } catch {
      return false
    }
  }

  if (await reachable()) {
    console.log('server = 已在运行（复用外部静态服务器）')
    return null
  }

  const port = new URL(url).port || '80'
  console.log(`server = 自启静态服务器（serve.mjs --port ${port}）`)
  const serve = spawn(process.execPath, [path.join(here, 'serve.mjs'), '--port', port], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serve.stdout.setEncoding('utf8')
  serve.stderr.setEncoding('utf8')
  let serveErr = ''
  serve.stderr.on('data', (d) => {
    serveErr += d
  })

  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200))
    if (await reachable()) return serve
    if (serve.exitCode !== null) {
      throw new Error(`静态服务器启动失败（exit=${serve.exitCode}）：${serveErr.slice(-500)}`)
    }
  }
  serve.kill()
  throw new Error('静态服务器启动超时')
}

async function main() {
  const chrome = await findChrome()
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-render-bench-'))
  const args = [
    `--remote-debugging-port=0`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--window-size=1400,1200',
    url,
  ]
  if (headless) args.unshift('--headless=new')

  // 页面依赖静态服务器：连不上就自己拉起一个
  let serve = null
  try {
    serve = await ensureStaticServer()
  } catch (err) {
    console.error('\n压测驱动失败：', err.message ?? err)
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
    process.exitCode = 2
    return
  }

  console.log(`chrome  = ${chrome}`)
  console.log(`mode    = ${headless ? 'headless=new' : 'headed(可见窗口)'}`)
  console.log(`url     = ${url}`)
  console.log(`profile = ${userDataDir}`)

  const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let chromeErr = ''
  child.stderr.on('data', (d) => {
    chromeErr += d
    if (process.env.WB_BENCH_VERBOSE) process.stderr.write(`[chrome] ${d}`)
  })

  let ws = null
  const cleanup = async () => {
    try {
      ws?.close()
    } catch {
      /* ignore */
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    try {
      serve?.kill()
    } catch {
      /* ignore */
    }
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const deadline = Date.now() + timeoutMs
    const port = await waitForDevToolsPort(userDataDir, deadline)

    // 找到页面 target（不是浏览器 target）
    let target = null
    while (Date.now() < deadline) {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) break
      await new Promise((r) => setTimeout(r, 200))
    }
    if (!target) throw new Error('没找到 Chrome 页面 target')

    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
    })
    const cdp = new Cdp(ws)
    await cdp.send('Runtime.enable')

    // 页面可能还在跑压测；轮询直到 window.__RESULTS__ 出现
    let payload = null
    while (Date.now() < deadline) {
      const raw = await cdp.evaluate('window.__RESULTS__ ? JSON.stringify(window.__RESULTS__) : null')
      if (raw) {
        payload = JSON.parse(raw)
        break
      }
      await new Promise((r) => setTimeout(r, 500))
    }
    if (!payload) throw new Error('等待压测结果超时（window.__RESULTS__ 未出现）')

    const { results = [], summary = '', metrics = {} } = payload
    console.log('\n──────── 压测结果 ────────')
    for (const r of results) {
      const tag = r.skipped ? 'skip' : r.ok ? ' ok ' : 'FAIL'
      console.log(`[${tag}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`)
    }
    console.log(`\n${summary}`)
    console.log(`METRICS: ${JSON.stringify(metrics, null, 2)}`)

    const failed = results.filter((r) => !r.ok && !r.skipped).length
    const skipped = results.filter((r) => r.skipped).length
    console.log(
      `\n断言 ${results.length} 条：PASS ${results.length - failed - skipped} / FAIL ${failed} / SKIP ${skipped}`,
    )
    process.exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n压测驱动失败：', err.message ?? err)
    if (chromeErr) console.error('chrome stderr（尾部）：\n' + chromeErr.slice(-1200))
    process.exitCode = 2
  } finally {
    await cleanup()
  }
}

await main()
