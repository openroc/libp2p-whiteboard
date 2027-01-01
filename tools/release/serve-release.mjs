/**
 * 内测包静态服务器 —— 只服务 release/web 目录。
 *
 * 与 tools/browser/serve.mjs 的区别：那个服务器服务**整个仓库**（供开发期
 * import map 用），这个只服务发布产物，用来验证「脱离仓库也能跑」。
 *
 * 路由：
 *   /            → web/index.html
 *   /wb/<roomId> → web/index.html（邀请链接的 SPA 回退）
 *   其余         → web/ 下同名文件（不存在 → 404）
 *
 * 用法：node tools/release/serve-release.mjs [--port 8788] [--host 127.0.0.1]
 *
 * `--host` 默认仍是 127.0.0.1（只本机可达）；要对外暴露白板页面时
 * 显式传 `--host 0.0.0.0`。⚠️ 页面本身没有鉴权，任何能连到该端口的人
 * 都能打开并新建房间 —— 只在可信网络里这么开。
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const portIdx = argv.indexOf('--port')
const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : 8788
const hostIdx = argv.indexOf('--host')
const host = hostIdx >= 0 ? String(argv[hostIdx + 1] ?? '127.0.0.1') : '127.0.0.1'
const outIdx = argv.indexOf('--out')
const webRoot = path.resolve(repoRoot, outIdx >= 0 ? argv[outIdx + 1] : 'release', 'web')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // 只记 path，不记 query/fragment —— 房间密钥在 fragment 里，
    // 这条日志就是「密钥不随请求下发」的证据。
    console.log(`REQ ${req.method ?? 'GET'} ${url.pathname}`)

    let file = null
    if (url.pathname === '/' || url.pathname === '/index.html') {
      file = path.join(webRoot, 'index.html')
    } else if (url.pathname === '/wb' || url.pathname.startsWith('/wb/')) {
      file = path.join(webRoot, 'index.html')
    } else {
      const base = path.resolve(webRoot, decodeURIComponent(url.pathname).replace(/^\/+/, ''))
      // 防目录穿越
      if (base.startsWith(webRoot)) file = base
    }
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`404 ${url.pathname}`)
      return
    }
    let body
    try {
      body = await fs.readFile(file)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`404 ${url.pathname}`)
      return
    }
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

server.listen(port, host, () => {
  const address = server.address()
  const actual = typeof address === 'object' && address ? address.port : port
  console.log(`LISTENING http://${host}:${actual}/`)
  console.log(`webRoot=${webRoot}`)
})
