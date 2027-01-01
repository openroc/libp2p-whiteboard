#!/usr/bin/env node
/**
 * 枢纽（relay / bootstrap）节点的**生产化部署工具**（DESIGN §12 M4）。
 *
 * 三个子命令：
 *
 *   `keygen`  生成 pnet 共享密钥文件（libp2p v1 PSK 文本格式）
 *   `render`  渲染部署产物：systemd unit / docker-compose / Dockerfile / nginx 片段 / env 模板 / 运维说明
 *   `check`   **本机可跑**的部署前体检：环境变量、端口冲突、密钥文件权限、监控端点暴露面
 *
 * 设计约束：
 * - 零依赖（只用 Node 内置模块 + @libp2p/pnet 的 generateKey）；
 * - `render --dry-run` 只打印不落盘，方便在 CI / 本机核对；
 * - `check` 是**只读**的：不连网、不起进程，纯静态校验；
 * - 所有示例里的密钥、token 都是占位符，**不内置任何真实凭据**。
 *
 * 用法：
 *   node tools/deploy/hub.mjs keygen --out ./swarm.key
 *   node tools/deploy/hub.mjs render --out-dir ./deploy
 *   node tools/deploy/hub.mjs check --env-file ./.env.example --key ./swarm.key
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

// ---------------------------------------------------------------- 参数解析
function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        out[key] = true
      } else {
        out[key] = next
        i++
      }
    } else {
      out._.push(a)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const cmd = args._[0] ?? 'help'

// ---------------------------------------------------------------- 工具函数
function log(...parts) {
  console.log(...parts)
}

function fail(msg) {
  console.error(`错误：${msg}`)
  process.exit(2)
}

/** 解析 env 文件（KEY=VALUE，忽略 # 注释与空行） */
function parseEnvFile(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** 生成 libp2p pnet v1 共享密钥文件内容（95 字节文本） */
function generateSwarmKey() {
  const psk = Buffer.from(crypto.randomBytes(32)).toString('hex')
  return `/key/swarm/psk/1.0.0/\n/base16/\n${psk}\n`
}

/** peerId 形态校验：Qm…（base58btc）或 12D3Koo…（base32） */
function looksLikePeerId(value) {
  return /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|1[2-9A-HJ-NP-Za-km-z]{50,})$/.test(value)
}

// ---------------------------------------------------------------- keygen
function cmdKeygen() {
  const out = args.out ?? path.join(process.cwd(), 'swarm.key')
  if (fs.existsSync(out) && !args.force) {
    fail(`目标已存在：${out}（要覆盖请加 --force）`)
  }
  const content = generateSwarmKey()
  fs.writeFileSync(out, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    fs.chmodSync(out, 0o600)
  }
  log(`已生成共享密钥：${out}`)
  log('把这个文件安全地分发给需要连上 relay 的节点（不要放进代码仓库）。')
  log('格式：/key/swarm/psk/1.0.0/ + /base16/ + 64 位十六进制')
  return 0
}

// ---------------------------------------------------------------- render
function buildArtifacts(opts) {
  const {
    user = 'whiteboard',
    tcpPort = '9001',
    wsPort = '9002',
    statsPort = '9101',
    statsHost = '127.0.0.1',
    workdir = '/opt/libp2p-whiteboard',
    serviceName = 'whiteboard-relay',
  } = opts

  const systemd = `# ${serviceName}.service
[Unit]
Description=libp2p-whiteboard relay / bootstrap node
Documentation=file://${workdir}/docs/DESIGN.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${workdir}
ExecStart=/usr/bin/env node ${workdir}/packages/relay/dist/index.js
EnvironmentFile=-/etc/libp2p-whiteboard/relay.env
Restart=always
RestartSec=5
# 关键：共享密钥与 token 文件必须只能被服务账号读到
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${workdir}
# 打开文件描述符上限（relay 的预留连接数上限 128 → 建议放宽）
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`

  const dockerfile = `# libp2p-whiteboard relay 镜像
FROM node:24-alpine
WORKDIR /app
# 只装 relay 需要的依赖（workspace monorepo 的构建产物）
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --omit=dev --workspace @libp2p-whiteboard/relay --include-workspace-root
RUN npm run build
ENV WB_RELAY_TCP_PORT=${tcpPort} \\
    WB_RELAY_WS_PORT=${wsPort} \\
    WB_RELAY_STATS_PORT=${statsPort} \\
    WB_RELAY_STATS_HOST=${statsHost}
EXPOSE ${tcpPort} ${wsPort} ${statsPort}
USER node
ENTRYPOINT ["node", "packages/relay/dist/index.js"]
`

  const compose = `# 枢纽节点编排（relay + 可选的第二个 relay）
services:
  relay:
    build:
      context: ..
      dockerfile: tools/deploy/Dockerfile
    image: libp2p-whiteboard/relay:latest
    restart: unless-stopped
    env_file:
      - ../relay.env
    environment:
      WB_RELAY_TCP_PORT: "${tcpPort}"
      WB_RELAY_WS_PORT: "${wsPort}"
      WB_RELAY_STATS_PORT: "${statsPort}"
      WB_RELAY_STATS_HOST: "${statsHost}"
      # 身份密钥（决定 peerId 是否稳定）—— 挂在可写卷上，容器首启自动生成
      WB_RELAY_KEY_FILE: "/etc/libp2p-whiteboard/relay.key"
    ports:
      - "${tcpPort}:${tcpPort}/tcp"   # 原生节点（libp2p TCP）
      - "${wsPort}:${wsPort}/tcp"     # 浏览器（WebSocket）
      # ⚠️ 监控端点默认**不要**对公网暴露；要开就绑 127.0.0.1 并用 nginx 反代 + token
      - "127.0.0.1:${statsPort}:${statsPort}/tcp"
    volumes:
      # 身份密钥卷需要可写（首启自动生成）；生产上建议 bind 到宿主机目录
      - ../relay-key:/etc/libp2p-whiteboard
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
`

  const nginx = `# nginx 片段：WebSocket 入口 + 监控端点（带 token）
#
# 放到 /etc/nginx/conf.d/whiteboard-relay.conf 后 reload。
# ⚠️ 监控端点用 query 参数传 token，token 会进 nginx 的 access log ——
#    生产上请关掉该 location 的 access_log，或改走 header。

map $http_x_wb_token $wb_stats_token_ok {
    default 0;
}

server {
    listen 443 ssl http2;
    server_name relay.example.com;

    # WebSocket 入口（浏览器连 relay 用）
    location / {
        proxy_pass http://127.0.0.1:${wsPort};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }

    # 监控端点：默认只允许内网
    location /stats {
        allow 10.0.0.0/8;
        allow 172.16.0.0/12;
        allow 192.168.0.0/16;
        deny all;
        proxy_pass http://127.0.0.1:${statsPort};
        access_log off;
    }
}
`

  const envExample = `# 枢纽节点环境变量模板
# 复制成 /etc/libp2p-whiteboard/relay.env 后按需修改，并 chmod 600。

# ---- 监听端口 ----
WB_RELAY_TCP_PORT=${tcpPort}
WB_RELAY_WS_PORT=${wsPort}
# WebSocket 与 TCP 必须是**不同**端口：两个监听器共用同一端口会让节点启动直接抛
# UnsupportedListenAddressesError（EADDRINUSE）。

# ---- 监控端点（§11.2 带宽口径的采集入口）----
WB_RELAY_STATS_PORT=${statsPort}
# 0 / off = 关闭监控端点
WB_RELAY_STATS_HOST=${statsHost}
# 对外暴露时**必须**设置 token（走 x-wb-token 头或 ?token=）
WB_RELAY_STATS_TOKEN=

# ---- 接入鉴权（两道闸，可叠加）----
# 共享密钥文件路径（pnet）。空 = 不启用。
# ⚠️⚠️ **面向浏览器的 relay 绝对不能开 pnet**：
#    浏览器端根本没有实现 pnet —— packages/net/src/browser-node.ts 从不传
#    connectionProtector，浏览器产物 wb-app.js 里 preSharedKey / decodeV1PSK
#    出现次数均为 0。一开 pnet，所有浏览器都连不上（握手阶段直接失败）。
# ⚠️ peerId 白名单对浏览器同样无效：浏览器每次会话都换 peerId。
# ⇒ 面向浏览器的公开 relay：这两道闸都留空，防护交给防火墙与限流。
WB_RELAY_PNET_KEY=
# peerId 白名单（逗号分隔）。空 = 不启用。
WB_RELAY_ALLOWED_PEERS=

# ---- 身份（peerId 稳定性）----
# relay 身份密钥文件路径。**公网部署强烈建议必配**：
# relay 的 peerId 会进客户端邀请链接的 r= 参数，而 r= 里的 /p2p/<relayPeerId>
# 是对端经 relay 拨号的前提。身份固定 ⇒ relay 重启后 peerId 不变 ⇒
# 已经发出去的邀请链接不会集体作废。
# 文件不存在时自动生成（POSIX 下权限 0600）。
WB_RELAY_KEY_FILE=/etc/libp2p-whiteboard/relay.key

# ---- 预留与限额 ----
WB_RELAY_MAX_RESERVATIONS=128
# ⚠️ 默认关闭。开启后 relayed connection 会带 limits，
#    libp2p 的 registrar 在 connection.limits != null 时不通知 topology，
#    于是 GossipSub 完全失效（实时增量通道断掉），只适合纯同步流场景。
WB_RELAY_APPLY_DEFAULT_LIMIT=0

# ---- 引导 ----
WB_BOOTSTRAP_PEERS=
`

  const readme = `# 枢纽节点部署说明（relay / bootstrap）

本目录由 \`node tools/deploy/hub.mjs render --out-dir <dir>\` 生成，
对应 DESIGN.md §12 M4「枢纽节点的生产化部署与鉴权」。

## 组成

| 文件 | 用途 |
| --- | --- |
| \`${serviceName}.service\` | systemd 单元，systemd 部署用 |
| \`Dockerfile\` / \`docker-compose.yml\` | 容器化部署用 |
| \`nginx.conf\` | WebSocket 入口 + 监控端点反代片段 |
| \`relay.env.example\` | 环境变量模板（复制后改成 \`relay.env\`） |
| \`swarm.key\` | pnet 共享密钥（由 \`hub.mjs keygen\` 生成，**不要提交进仓库**；⚠️ 仅原生节点可用，浏览器端没有 pnet 实现） |
| \`relay.key\` | relay 身份密钥（**首启自动生成**，不要提交进仓库；它决定 peerId 是否稳定） |

## 上线步骤（systemd）

\`\`\`bash
# 1. 部署代码
sudo mkdir -p ${workdir}
sudo rsync -a --exclude node_modules ../ ${workdir}/
cd ${workdir} && npm ci && npm run build

# 2. 生成配置
#    relay 身份密钥（relay.key）不需要手工生成：首启时按 WB_RELAY_KEY_FILE 自动创建。
sudo mkdir -p /etc/libp2p-whiteboard
sudo cp tools/deploy/relay.env.example /etc/libp2p-whiteboard/relay.env
sudo chmod 600 /etc/libp2p-whiteboard/relay.env
sudo chmod 700 /etc/libp2p-whiteboard

# 3. 体检（只读，不起服务）
node tools/deploy/hub.mjs check --env-file /etc/libp2p-whiteboard/relay.env

# 4. 起服务
sudo cp tools/deploy/${serviceName}.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ${serviceName}
sudo systemctl status ${serviceName}
\`\`\`

## 鉴权（两道闸，**面向浏览器时都别开**）

1. **pnet 共享密钥**（对称）
   - relay 侧：\`WB_RELAY_PNET_KEY=/etc/libp2p-whiteboard/swarm.key\`
   - 客户端：把**同一份**密钥文件交给节点（浏览器通过 URL 参数或构建期注入）。
   - 效果：密钥不匹配的节点在握手阶段就失败，连不上 relay。
   - ⚠️ **当前浏览器端没有 pnet 实现**（\`packages/net/src/browser-node.ts\` 从不传
     \`connectionProtector\`；浏览器产物 \`wb-app.js\` 里 \`preSharedKey\`/\`decodeV1PSK\`
     出现次数均为 0）—— 给面向浏览器的 relay 开 pnet = **所有浏览器都连不上**。
2. **peerId 白名单**（非对称）
   - relay 侧：\`WB_RELAY_ALLOWED_PEERS=<peerId1>,<peerId2>\`
   - 实现在 \`ConnectionGater.denyInboundEncryptedConnection\`（安全握手之后才调用，
     此时 peerId 已确定）。
   - 限制：要求对端 peerId **固定**；浏览器每次会话新生成密钥 → 对浏览器无效。

⇒ **公开给浏览器的 relay**：两道闸都留空（\`WB_RELAY_PNET_KEY=\`、
\`WB_RELAY_ALLOWED_PEERS=\`），防护交给防火墙与限流。

## 身份（peerId 稳定性）

- \`WB_RELAY_KEY_FILE=/etc/libp2p-whiteboard/relay.key\`
- relay 的 peerId 会进客户端邀请链接的 \`r=\` 参数，而 \`r=\` 里的
  \`/p2p/<relayPeerId>\` 是对端经 relay 拨号的前提（应用把 relay 地址拼成
  \`<addr>/p2p-circuit/p2p/<自己的peerId>\` 写进 \`p=\`）。
- **不配这个文件 ⇒ 每次重启换 peerId ⇒ 已发出去的链接全部作废。**
- 文件首启自动生成（POSIX 下 0600）；备份好它，丢了就等于换了一个 relay。

## 监控

- \`GET /stats\`：每个对端的累计收发字节、瞬时速率、汇总（JSON）。
- \`GET /healthz\`：存活探针（文本 "ok"）。
- 统计口径见 DESIGN.md §11.2：计量点是 relay 与该节点之间的传输层 socket，
  \`rateTotal = (bytesIn + bytesOut) / 采样窗口秒数\`。

## 运维要点

- 建议至少 **2 个**公网 relay；客户端地址列表写死 + 可通过 DHT/配置更新。
- \`WB_RELAY_APPLY_DEFAULT_LIMIT\` 默认关闭，**不要**随手打开：
  带限额的 relayed connection 会让 GossipSub 完全失效。
- 升级前先停服务，确认没有进程占用安装目录（Windows 上尤其容易踩到）。

## 客户端怎么填 relay 地址

1. 服务启动日志会打印 \`client relay multiaddr (粘到白板页面的 relay 输入框…)\`，
   形如 \`/ip4/192.168.0.5/tcp/9002/ws/p2p/12D3KooW…\`。
2. 把内网/0.0.0.0 换成**对外可达的地址**（公网 IP 或域名）。
   **\`/p2p/<relayPeerId>\` 后缀不能删** —— 对端经 relay 拨号要求地址里同时带
   relay 与 destination 两个 peerId。
3. 把这串填进白板页面的 relay 输入框 → 生成邀请链接（链接里带 \`r=\` 与 \`p=\`）。
4. 页面走 https 时必须用 \`wss://\`（\`/dns4/<域名>/tcp/443/wss/p2p/<peerId>\`），
   否则浏览器混合内容策略会拦掉明文 ws；本片段的 nginx 就是干这个的。
5. 两端浏览器都要一直开着：\`p=\` 指向发起方浏览器的电路地址，它一重载链接即失效。
`

  return {
    [`${serviceName}.service`]: systemd,
    'Dockerfile': dockerfile,
    'docker-compose.yml': compose,
    'nginx.conf': nginx,
    'relay.env.example': envExample,
    'README.md': readme,
  }
}

function cmdRender() {
  const outDir = args['out-dir'] ?? path.join(process.cwd(), 'deploy')
  const artifacts = buildArtifacts({
    user: args.user,
    tcpPort: args['tcp-port'],
    wsPort: args['ws-port'],
    statsPort: args['stats-port'],
    statsHost: args['stats-host'],
    workdir: args.workdir,
    serviceName: args.service,
  })
  if (args['dry-run']) {
    log('# dry-run：只打印，不落盘')
    for (const [name, content] of Object.entries(artifacts)) {
      log(`\n===== ${name} =====`)
      log(content)
    }
    return 0
  }
  fs.mkdirSync(outDir, { recursive: true })
  for (const [name, content] of Object.entries(artifacts)) {
    const target = path.join(outDir, name)
    fs.writeFileSync(target, content, 'utf8')
    log(`写入 ${target}`)
  }
  log(`\n下一步：node tools/deploy/hub.mjs keygen --out ${path.join(outDir, 'swarm.key')}`)
  log(`然后： node tools/deploy/hub.mjs check --env-file ${path.join(outDir, 'relay.env.example')}`)
  return 0
}

// ---------------------------------------------------------------- check
function cmdCheck() {
  const checks = []
  const add = (name, ok, detail, level = 'error') => checks.push({ name, ok, detail, level })

  // 环境来源：--env-file 优先，其次当前进程环境
  const env = { ...process.env }
  if (args['env-file']) {
    const p = path.resolve(String(args['env-file']))
    if (!fs.existsSync(p)) {
      add('env-file-exists', false, `找不到 ${p}`)
    } else {
      Object.assign(env, parseEnvFile(fs.readFileSync(p, 'utf8')))
      add('env-file-exists', true, p)
    }
  }

  const tcpPort = Number(env.WB_RELAY_TCP_PORT ?? 9001)
  const wsPort = Number(env.WB_RELAY_WS_PORT ?? 9002)
  add(
    'tcp-port-valid',
    Number.isInteger(tcpPort) && tcpPort > 0 && tcpPort < 65536,
    `WB_RELAY_TCP_PORT=${env.WB_RELAY_TCP_PORT ?? '(默认 9001)'}`,
  )
  add(
    'ws-port-valid',
    Number.isInteger(wsPort) && wsPort > 0 && wsPort < 65536,
    `WB_RELAY_WS_PORT=${env.WB_RELAY_WS_PORT ?? '(默认 9002)'}`,
  )
  add(
    'tcp-and-ws-ports-differ',
    tcpPort !== wsPort,
    `tcp=${tcpPort} ws=${wsPort}`,
  )

  const statsRaw = (env.WB_RELAY_STATS_PORT ?? '9101').trim().toLowerCase()
  const statsOn = statsRaw !== '0' && statsRaw !== 'off' && statsRaw !== 'none'
  const statsHost = (env.WB_RELAY_STATS_HOST ?? '127.0.0.1').trim()
  const statsToken = (env.WB_RELAY_STATS_TOKEN ?? '').trim()
  add('stats-port-valid', !statsOn || Number.isInteger(Number(statsRaw)), `WB_RELAY_STATS_PORT=${statsRaw}`)
  if (statsOn) {
    const publicHost = statsHost === '0.0.0.0' || statsHost === '::' || statsHost === ''
    add(
      'stats-token-required-when-public',
      !publicHost || statsToken.length > 0,
      publicHost
        ? `WB_RELAY_STATS_HOST=${statsHost}（公网）→ 必须设置 WB_RELAY_STATS_TOKEN`
        : `WB_RELAY_STATS_HOST=${statsHost}（仅本机）→ 无需 token`,
    )
    add('stats-token-not-too-short', statsToken.length === 0 || statsToken.length >= 16, 'token 建议 ≥16 位随机串')
  } else {
    add('stats-token-required-when-public', true, '监控端点已关闭，无需 token')
  }

  // 共享密钥
  const keyPath = args.key ?? env.WB_RELAY_PNET_KEY
  if (keyPath && String(keyPath).length > 0) {
    const p = path.resolve(String(keyPath))
    if (!fs.existsSync(p)) {
      add('pnet-key-file-exists', false, `找不到 ${p}`)
    } else {
      const st = fs.statSync(p)
      const content = fs.readFileSync(p, 'utf8')
      const formatOk = content.startsWith('/key/swarm/psk/1.0.0/')
      add('pnet-key-file-exists', true, p)
      add('pnet-key-not-empty', st.size > 0, `${st.size} 字节`)
      add('pnet-key-format-valid', formatOk, formatOk ? '标准 libp2p v1 PSK 文本格式' : '缺少 /key/swarm/psk/1.0.0/ 头')
      if (process.platform !== 'win32') {
        const mode = st.mode & 0o777
        add('pnet-key-permission-600', mode === 0o600, `当前权限 ${mode.toString(8)}（应为 600）`)
      } else {
        add('pnet-key-permission-600', true, 'Windows 平台跳过 POSIX 权限检查')
      }
    }
  } else {
    add(
      'pnet-key-file-exists',
      true,
      '未配置 WB_RELAY_PNET_KEY → 不启用 pnet（面向浏览器的 relay 就该如此：浏览器端没有 pnet 实现，开了谁都连不上）',
      'warn',
    )
  }

  // 身份密钥（peerId 稳定性）
  const idPath = String(env.WB_RELAY_KEY_FILE ?? '').trim()
  if (idPath.length > 0) {
    const p = path.resolve(idPath)
    const exists = fs.existsSync(p)
    add(
      'relay-identity-key',
      true,
      exists
        ? `WB_RELAY_KEY_FILE=${p}（已存在 ⇒ peerId 固定）`
        : `WB_RELAY_KEY_FILE=${p}（尚不存在，首启会自动生成 ⇒ peerId 固定）`,
    )
    if (exists) {
      const content = fs.readFileSync(p, 'utf8')
      const hex = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'))
        .join('')
      add('relay-identity-key-format', /^[0-9a-fA-F]+$/.test(hex), /^[0-9a-fA-F]+$/.test(hex) ? 'hex 文本格式正确' : '不是预期的 hex 文本格式')
    }
  } else {
    add(
      'relay-identity-key',
      false,
      '未配置 WB_RELAY_KEY_FILE → 每次重启换 peerId，已发出去的邀请链接会全部失效（公网部署应必配）',
      'warn',
    )
  }

  // peerId 白名单
  const allowed = (env.WB_RELAY_ALLOWED_PEERS ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const badPeers = allowed.filter((p) => !looksLikePeerId(p))
  add(
    'allowed-peers-format-valid',
    badPeers.length === 0,
    badPeers.length === 0
      ? `${allowed.length} 个 peerId 形态正确`
      : `形态不对：${badPeers.join(', ')}`,
  )

  // 限额开关的风险提示
  const limitOn = env.WB_RELAY_APPLY_DEFAULT_LIMIT === '1'
  add(
    'apply-default-limit-warning',
    !limitOn,
    limitOn
      ? 'WB_RELAY_APPLY_DEFAULT_LIMIT=1：relayed connection 会带 limits，GossipSub 将完全失效（实时增量通道断掉）'
      : 'WB_RELAY_APPLY_DEFAULT_LIMIT 未开启（默认，推荐）',
    limitOn ? 'error' : 'info',
  )

  // 汇总
  const errors = checks.filter((c) => !c.ok && c.level === 'error')
  const warns = checks.filter((c) => !c.ok && c.level === 'warn')
  const infos = checks.filter((c) => c.level === 'info' && !c.ok)
  log('=== 部署体检 ===')
  for (const c of checks) {
    const mark = c.ok ? ' ok ' : c.level === 'warn' ? 'warn' : c.level === 'info' ? 'info' : 'FAIL'
    log(`[${mark}] ${c.name}${c.detail ? '  — ' + c.detail : ''}`)
  }
  log(`\n合计 ${checks.length} 项：失败 ${errors.length}、告警 ${warns.length}、提示 ${infos.length}`)
  return errors.length === 0 ? 0 : 1
}

// ---------------------------------------------------------------- 入口
function usage() {
  log(`用法：
  node tools/deploy/hub.mjs keygen --out <swarm.key> [--force]
  node tools/deploy/hub.mjs render --out-dir <dir> [--dry-run] [--user <u>] [--tcp-port N] [--ws-port N] [--stats-port N] [--stats-host H]
  node tools/deploy/hub.mjs check  [--env-file <file>] [--key <swarm.key>]
`)
}

let code = 0
switch (cmd) {
  case 'keygen':
    code = cmdKeygen()
    break
  case 'render':
    code = cmdRender()
    break
  case 'check':
    code = cmdCheck()
    break
  default:
    usage()
    code = 0
}
process.exit(code)
