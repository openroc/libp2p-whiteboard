/**
 * 浏览器端实测用的极简静态服务器（零依赖，node:http）。
 *
 * 用途：让浏览器能以 ESM 方式加载仓库里的
 *   - packages/core/dist/schema.js   （createDoc / writeElement / elementsMap）
 *   - packages/app/dist/persistence.js（openIndexedDbPersistence）
 *   - node_modules/yjs、y-indexeddb、lib0（通过 import map 映射裸模块说明符）
 * 并在浏览器里真实访问 IndexedDB。
 *
 * 路由规则：
 *   /                      → tools/browser/indexeddb-smoke.html
 *   /render                → tools/browser/render-smoke.html（M2 rAF 压测页）
 *   /relay                 → tools/browser/relay-e2e.html（M3 relay 端到端页）
 *   /m5render              → tools/browser/render-m5.html（M5 渲染压测页）
 *   /m5cedit              → tools/browser/m5c-edit.html（M5 第二轮编辑交互页）
 *   /m5dmulti             → tools/browser/m5d-multinode.html（M5 第三轮多节点页）
 *   /wb, /wb/<roomId>      → tools/browser/invite-e2e.html（M4 邀请链接端到端页）
 *   /webrtc                → tools/browser/webrtc-e2e.html（M3/M5 浏览器 WebRTC 端到端页）
 *   /node_modules/...      → 仓库 node_modules
 *   /packages/...          → 仓库 packages
 *   其余按仓库根解析；**无扩展名时自动补 .js / /index.js / .mjs**
 *   （import map 的前缀映射会把 'lib0/encoding' 变成 '/node_modules/lib0/encoding'，
 *    这种裸路径没有扩展名，必须由服务器补齐）
 *
 * 用法：node tools/browser/serve.mjs [--port 8787]
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const portArgIdx = argv.indexOf('--port')
const port = portArgIdx >= 0 ? Number(argv[portArgIdx + 1]) : 0

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

/** 依次尝试原路径、补 .js、补 /index.js */
async function resolveFile(urlPath) {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, '')
  const base = path.resolve(repoRoot, rel)
  // 防目录穿越：必须仍在仓库内
  if (!base.startsWith(repoRoot)) return null
  const candidates = [base]
  if (!path.extname(base)) {
    candidates.push(`${base}.js`, path.join(base, 'index.js'), `${base}.mjs`)
  }
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate)
      if (stat.isFile()) return candidate
    } catch {
      /* 继续试下一个 */
    }
  }
  return null
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // ⚠️ 请求日志格式固定为 "REQ <method> <path>"：
    //    1) 不能以 '/' 开头 —— relay 进程的 multiaddr 解析靠 startsWith('/')；
    //       本行属于静态服务器，但保持同一「以 '/' 开头即 multiaddr」的约定更安全。
    //    2) 只记 path（不含 query/fragment）：浏览器端请求永远不该带上房间密钥，
    //       密钥必须留在 fragment 里由前端解析——这条日志就是安全口径的证据。
    console.log(`REQ ${req.method ?? 'GET'} ${url.pathname}`)
    let file = null
    if (url.pathname === '/' || url.pathname === '/index.html') {
      file = path.join(here, 'indexeddb-smoke.html')
    } else if (url.pathname === '/render' || url.pathname === '/render.html') {
      file = path.join(here, 'render-smoke.html')
    } else if (url.pathname === '/relay' || url.pathname === '/relay.html') {
      file = path.join(here, 'relay-e2e.html')
    } else if (url.pathname === '/m5render' || url.pathname === '/m5render.html') {
      file = path.join(here, 'render-m5.html')
    } else if (url.pathname === '/m5cedit' || url.pathname === '/m5cedit.html') {
      file = path.join(here, 'm5c-edit.html')
    } else if (url.pathname === '/m5dmulti' || url.pathname === '/m5dmulti.html') {
      file = path.join(here, 'm5d-multinode.html')
    } else if (url.pathname === '/wb' || url.pathname.startsWith('/wb/')) {
      file = path.join(here, 'invite-e2e.html')
    } else if (url.pathname === '/webrtc' || url.pathname === '/webrtc.html') {
      file = path.join(here, 'webrtc-e2e.html')
    } else if (url.pathname === '/m13ui' || url.pathname === '/m13ui.html') {
      file = path.join(here, 'm13-ui.html')
    } else if (
      url.pathname === '/app' ||
      url.pathname === '/app/' ||
      url.pathname === '/app/index.html'
    ) {
      // 应用本体页面（app/index.html）。它按 <meta name="wb-base"> 解析
      // 入口脚本 → 根路径的 /wb-app.js（见下一条路由）。
      file = path.join(repoRoot, 'app', 'index.html')
    } else if (url.pathname === '/wb-app.js') {
      // 应用 bundle（npm run build:app 产物）
      file = path.join(here, 'dist', 'wb-app.js')
    } else {
      file = await resolveFile(url.pathname)
    }
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`404 ${url.pathname}`)
      return
    }
    const body = await fs.readFile(file)
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(String(err && err.stack ? err.stack : err))
  }
})

server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  const actual = typeof address === 'object' && address ? address.port : port
  console.log(`LISTENING http://127.0.0.1:${actual}/`)
  console.log(`repoRoot=${repoRoot}`)
})
