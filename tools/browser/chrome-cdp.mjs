/**
 * 真 Chrome 的 CDP 驱动（零 npm 依赖，用 Node ≥22 自带的全局 WebSocket / fetch）。
 *
 * 为什么自己拉 Chrome 而不是用浏览器扩展：
 *   扩展打开的标签页是**后台标签页**，Chrome 会把 requestAnimationFrame
 *   节流到 1Hz（实测帧间隔恰好 1000.8ms），此时 visibilityState 仍报 visible，
 *   靠 visibilityState 判断不出来 → 测出来的 fps=1 是「没被调度」而不是「渲染慢」。
 *
 * 本模块被 tools/browser/run-render-bench.mjs 与 tools/browser/run-relay-e2e.mjs 共用。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

export async function findChrome() {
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
export async function waitForDevToolsPort(userDataDir, deadline) {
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

/** 极简 CDP 客户端 */
export class Cdp {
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
      // ⚠️ 定时器必须在 settle 时清掉：否则每次 send 都会给事件循环留一个
      //    60 秒的存活句柄，脚本跑完也不退出（实测 runner 打印完结果后挂着不动）。
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }
      }, 60000)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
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

  /** 读取页面的 console 输出（便于定位浏览器侧报错） */
  async consoleTail(limit = 30) {
    try {
      const res = await this.send('Runtime.evaluate', {
        expression: '(window.__CONSOLE__ || []).slice(-' + Number(limit) + ')',
        returnByValue: true,
      })
      return res.result?.value ?? []
    } catch {
      return []
    }
  }
}

/**
 * 启动一个独立的 Chrome 实例并连上它的页面 target。
 *
 * @param {object} options
 * @param {string} options.url            启动时打开的页面
 * @param {boolean} [options.headless]    是否无头（new headless 模式 rAF 不被节流）
 * @param {number} [options.timeoutMs]    全流程超时
 * @param {boolean} [options.captureConsole] 是否把页面 console 收集到 window.__CONSOLE__
 * @returns {Promise<{cdp: Cdp, close: () => Promise<void>, stderr: () => string}>}
 */
export async function launchChrome(options) {
  const { url, headless = true, timeoutMs = 120000 } = options
  const chrome = await findChrome()
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-cdp-'))
  const args = [
    '--remote-debugging-port=0',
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

  const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let chromeErr = ''
  child.stderr.on('data', (d) => {
    chromeErr += d
    if (process.env.WB_BENCH_VERBOSE) process.stderr.write(`[chrome] ${d}`)
  })

  let ws = null
  const close = async () => {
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
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const deadline = Date.now() + timeoutMs
    const port = await waitForDevToolsPort(userDataDir, deadline)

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
    if (options.captureConsole) {
      await cdp.send('Log.enable').catch(() => {})
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (function () {
            window.__CONSOLE__ = [];
            const push = (kind, args) => {
              try {
                window.__CONSOLE__.push(kind + ': ' + Array.from(args).map(a => {
                  try { return typeof a === 'string' ? a : JSON.stringify(a) } catch { return String(a) }
                }).join(' '))
              } catch {}
            };
            for (const k of ['log', 'warn', 'error']) {
              const orig = console[k].bind(console);
              console[k] = (...args) => { push(k, args); orig(...args) };
            }
            window.addEventListener('error', (e) => push('uncaught', [e.message]));
            window.addEventListener('unhandledrejection', (e) => push('unhandledrejection', [String(e.reason)]));
          })();
        `,
      }).catch(() => {})
    }
    return { cdp, close, stderr: () => chromeErr, chromePath: chrome, userDataDir }
  } catch (err) {
    await close()
    throw err
  }
}
