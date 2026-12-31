/**
 * M6-D：枢纽节点（relay）的**接入鉴权**实测（DESIGN §12 M4「枢纽节点的生产化部署与鉴权」）。
 *
 * 覆盖两道闸（可叠加）：
 *
 *   ① **peerId 白名单**（`ConnectionGater.denyInboundEncryptedConnection`）
 *      - 在名单里的节点能连上 relay；
 *      - 不在名单里的节点连不上。
 *      - 限制：要求对端 peerId 固定（浏览器每次会话新生成密钥时无效）。
 *
 *   ② **pnet 共享密钥**（`@libp2p/pnet` 的 `preSharedKey`）
 *      - 用同一份密钥的节点能连上 relay；
 *      - 密钥不匹配的节点在握手阶段就失败，连不上。
 *      - 浏览器场景**必须**用这道闸（浏览器每次会话换密钥）。
 *
 * 另有一条基线断言：不开鉴权时 relay 正常接受连接（排除「其实是 relay 本身坏了」）。
 *
 * 运行：npm run smoke:hub-auth
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLibp2p } from 'libp2p'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { identify } from '@libp2p/identify'
import { preSharedKey } from '@libp2p/pnet'
import { multiaddr } from '@multiformats/multiaddr'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`)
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

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function spawnRelay(env) {
  const child = spawn(process.execPath, ['packages/relay/dist/index.js'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const lines = []
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    buf += d
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const line of parts) lines.push(line)
  })
  let errBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    errBuf += d
  })
  return { child, lines, stderr: () => errBuf }
}

/** 起 relay 并等它打印出 peerId */
async function startRelay(env) {
  const tcpPort = await freePort()
  const wsPort = await freePort()
  const relay = spawnRelay({
    WB_RELAY_TCP_PORT: String(tcpPort),
    WB_RELAY_WS_PORT: String(wsPort),
    WB_RELAY_STATS_PORT: '0',
    ...env,
  })
  const peerId = await waitFor(() => {
    const ids = relay.lines
      .filter((l) => l.trim().startsWith('/'))
      .map((l) => l.match(/\/p2p\/([^/\s]+)/)?.[1])
      .filter(Boolean)
    return ids.length > 0 ? ids[0] : undefined
  }, 30_000)
  if (!peerId) throw new Error('relay 没起来\n' + relay.stderr())
  return {
    relay,
    peerId,
    addr: `/ip4/127.0.0.1/tcp/${tcpPort}/p2p/${peerId}`,
  }
}

/** 建一个（可选带 pnet 的）节点 */
async function makeNode(pskBytes) {
  return createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify() },
    ...(pskBytes != null ? { connectionProtector: preSharedKey({ psk: pskBytes }) } : {}),
  })
}

/**
 * 拨 relay，然后等 2.5 秒看连接是否**活着**。
 * 返回 { ok, error }：ok=true 表示连接建立且没被踢掉。
 */
async function tryConnect(node, relayAddr) {
  try {
    await node.dial(multiaddr(relayAddr))
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
  await sleep(2500)
  const conns = node.getConnections()
  const alive = conns.filter((c) => c.status === 'open')
  if (alive.length === 0) {
    return { ok: false, error: `连接被关闭（open 连接数=0，共 ${conns.length} 条）` }
  }
  return { ok: true, error: '' }
}

async function stopNode(node) {
  try {
    await Promise.race([Promise.resolve(node?.stop?.()), sleep(3000)])
  } catch {
    /* 忽略 */
  }
}

async function main() {
  let exitCode = 1
  try {
    // ================= 基线：不鉴权 =================
    {
      const { relay, addr } = await startRelay({})
      const node = await makeNode()
      try {
        const r = await tryConnect(node, addr)
        check('baseline-no-auth-allows-connection', r.ok, r.error)
      } finally {
        await stopNode(node)
        relay.child.kill()
      }
    }

    // ================= ① peerId 白名单 =================
    {
      // 先建节点拿到 peerId（白名单需要具体身份）
      const allowed = await makeNode()
      const allowedPeerId = allowed.peerId.toString()
      const { relay, addr } = await startRelay({
        WB_RELAY_ALLOWED_PEERS: allowedPeerId,
      })
      try {
        const okRes = await tryConnect(allowed, addr)
        check('allowlist-allowed-peer-can-connect', okRes.ok, okRes.error)

        const denied = await makeNode()
        try {
          const denyRes = await tryConnect(denied, addr)
          check(
            'allowlist-denied-peer-is-rejected',
            !denyRes.ok,
            denyRes.ok ? '未授权节点竟然连上了' : denyRes.error,
          )
        } finally {
          await stopNode(denied)
        }
      } finally {
        await stopNode(allowed)
        relay.child.kill()
      }
    }

    // ================= ② pnet 共享密钥 =================
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pnet-'))
      const keyA = path.join(dir, 'a.key')
      const keyB = path.join(dir, 'b.key')
      // libp2p v1 PSK 文本格式
      const pskText = () => {
        const hex = Array.from(
          globalThis.crypto.getRandomValues(new Uint8Array(32)),
        )
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
        return `/key/swarm/psk/1.0.0/\n/base16/\n${hex}\n`
      }
      fs.writeFileSync(keyA, pskText(), 'utf8')
      fs.writeFileSync(keyB, pskText(), 'utf8')
      const bytesA = new Uint8Array(fs.readFileSync(keyA))
      const bytesB = new Uint8Array(fs.readFileSync(keyB))

      const { relay, addr } = await startRelay({ WB_RELAY_PNET_KEY: keyA })
      try {
        const same = await makeNode(bytesA)
        try {
          const r = await tryConnect(same, addr)
          check('pnet-matching-key-can-connect', r.ok, r.error)
        } finally {
          await stopNode(same)
        }

        const wrong = await makeNode(bytesB)
        try {
          const r = await tryConnect(wrong, addr)
          check(
            'pnet-wrong-key-is-rejected',
            !r.ok,
            r.ok ? '密钥不匹配竟然连上了' : r.error,
          )
        } finally {
          await stopNode(wrong)
        }
      } finally {
        relay.child.kill()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    const failed = results.filter((r) => !r.ok).length
    console.log(`\n断言 ${results.length} 条：PASS ${results.length - failed} / FAIL ${failed}`)
    exitCode = failed === 0 ? 0 : 1
  } catch (err) {
    console.error('\n驱动失败：', err?.stack ?? err)
    check('driver-completed', false, String(err?.message ?? err))
    exitCode = 2
  }

  console.log('RESULTS:', JSON.stringify(results, null, 2))
  setTimeout(() => process.exit(exitCode), 800)
}

await main()
