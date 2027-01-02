# 开发与验证指南（libp2p-whiteboard）

面向**开发者与维护者**。软件功能与使用方法见仓库根目录的 **[README.md](../README.md)**（英文）
或 **[README.zh-CN.md](../README.zh-CN.md)**（中文）；
技术方案正文与逐条实测输出见 **[DESIGN.md](DESIGN.md)**（v2.15）。

本文汇总：**目录结构 · 构建与命令 · 里程碑与实测数字 · 回归记录 · 已知缺口 · 口径提醒**。

---

## 当前状态

**M0–M18 全部落地**（M5 六轮、M6 两轮、M7–M12 六个里程碑于 2026-12-31 一次性交付；M13 交互与渲染修复、M14 相机对齐修复于 2026-12-31 收尾；M17 删除功能、M18 笔画拖动于 2026-12-31～2027-01-01 收尾）。

最新提交 **`7f532b5`**（docs: v2.13 补记 CI 复验绿（run 52956909090），DEVELOPMENT 同步），
其前 `b66704b`（fix(smoke): m5f 投放降到真实 UI 速率，修 CI 上 rate-limited 必现）、
`24d94df`（feat: M13 交互与渲染修复、M14 相机对齐修复、M15 文档改版）；
**均已推送到 GitHub**：https://github.com/openroc/libp2p-whiteboard （public）。
**M17（删除功能）+ M18（笔画拖动：墨迹跟随）见本次提交**，DESIGN.md 同步到 **v2.15**。

**M18 全量回归（2027-01-01，串行单跑）**：修复用户实测报障「使用笔画画的图形选择后移动，笔画没有跟着移动」。
根因是源码层面的不一致 —— path 的 `points` 是**绝对世界坐标**（渲染与命中都按它算），
而拖拽补丁只带 `x/y/w/h` → **外框动了、墨迹原地不动**。
修法：**保持 `points` 的绝对坐标口径不变**，拖拽时把点集与 x/y 按**同一个 (dx,dy) 一起平移**。
`npm run build` / `build:app` / `build:release` 均 exit 0；新增 `smoke:m16` **43/43**；
既有回归 **20/20 项 exit=0**（`smoke:m15` 27 / `smoke:m13` 16/16 / `smoke:m14` 14/14 / `smoke:m12` 235/235 /
`smoke:m11` 71/71 / `smoke:m10` 90/90 / `smoke:m9` 60/60 / `smoke:m8` 28/28 / `smoke:m7` 30/30 /
`smoke:m5` 48 / `smoke:m5c` 47 / `smoke:m5f` 19/19 / `smoke:m5g-reconnect` 14 / `smoke:m5g-catchup` 15 /
`smoke:m5g-malicious` 24 / `smoke:release` 14）—— **既有断言一条没被推翻，阈值一律未放宽**。
真 Chrome 端到端（真实指针拖动 → 墨迹跟随 → `Ctrl+Z` 还原）+ **像素级差分**（旧位置 379→0、新位置 0→866 像素）。
逐条结果见 DESIGN.md 的 **A.31**。
**已知限制**：缩放手柄只改外框、**不缩放墨迹**（v1 不做，烟测有断言守着）。

**M17 全量回归（2026-12-31，串行单跑）**：删除走**墓碑**（`deleted: true`）语义而非物理抹除；
新增 `smoke:m15` **27 断言** + 真 Chrome 端 **12 断言**。详见 DESIGN.md 的 **A.30**。

**GitHub CI 首跑（2026-12-31，run `52916983507`）**：`npm ci` + `npm run build` + 11 个烟测串行
—— **`smoke:m1 / m7 / m8 / m9 / m10 / m11 / m12` 全绿**；**`smoke:m5f` FAIL 18/19**
（`no-rejected-messages` = `4949×5`，`applied 3051 + rejected 4949 = 8000`，消息未丢、被限流拒收后由
anti-entropy 补回）。根因：原投放是 `sleep(0)` 不限速，runner 82s 跑完 10,000 次编辑 → 单发布者 ~63/s，
超过守卫按发布者的 25/s。**处置按「投放降到真实 UI 速率」**（用户拍板）：`m5f` 投放改为
**按发布者 10/s** 绝对时钟节流（真实 UI 落盘口径 = 一次手势一次写入，上限 ≈10/s）；
**产品守卫 `50/25` 与 `no-rejected-messages` 阈值（全 0）一条没改**。改后本机 `smoke:m5f`
**PASS 19/19**（`rejected=0×5`、`applied=8000×5`、晚加入 100/100）、`npm run build` exit 0；
**CI 复验（run `52956909090`，head `b66704b`）conclusion=success，11 个烟测全绿**，
runner 上 `m5f` 读数 `no-rejected-messages=0×5` / `applied=8000×5` / 晚加入 100/100。
详见 DESIGN.md 的 **v2.13 变更** 与 **A.29**。

**M14 全量回归（2026-12-31，串行单跑）**：`npm run build` exit 0、`npm run build:app` 成功；新增 `smoke:m14` **14/14**、
`smoke:m14-e2e` **9/9**（真 Chrome 159 像素级验收）；既有回归 `probe` / `smoke:compiled` /
`smoke:m5`（48）/ `smoke:m5c`（47）/ `smoke:m9`（60/60）/ `smoke:m11`（71/71）/ `smoke:m12`（235/235）/ `smoke:m13`（16/16）
**全部 exit=0** —— **既有断言一条没被推翻**。逐条结果见 DESIGN.md 的 **A.28**。
**性能 / 带宽门槛一律未放宽**。

**M13 全量回归（2026-12-31，串行单跑）**：`npm run build` exit 0；新增 `smoke:m13` **16/16**、
`smoke:m13-e2e` **17/17**（真 Chrome 159 像素级验收）；既有回归 `probe` / `smoke:compiled` /
`smoke:m5`（48）/ `smoke:m5c`（47）/ `smoke:m9`（60/60）/ `smoke:m11`（71/71）/ `smoke:m12`（235/235）
**全部 exit=0** —— **既有断言一条没被推翻**。逐条结果见 DESIGN.md 的 **A.27**。
**性能 / 带宽门槛一律未放宽**。

**（v2.9 时期）全量回归 36 条命令串行跑**（v2.9 的 35 条 + 新增 `smoke:m12` 1 条）：
**35 条 exit=0、1 条失败**（`smoke:m5f` 的 `no-rejected-messages`，限流桶在 10,000 次并发编辑下偶发触发；
**已在 v2.13 定为压测构造问题并修掉脚本投放速率**，断言与守卫阈值未动），
逐条结果见 DESIGN.md 的 **A.25.14**。

---

## 目录结构

```
packages/
  core/    纯逻辑：Y.Doc schema、组帧、sync 编解码、空间索引、快照压缩、
           撤销栈、输入校验、元素数限额、路径点数限额、协议常量
  net/     libp2p 层：node 工厂、YjsProvider、房间守卫、发现层、错误上报
  render/  渲染层：相机、视口、LOD、离屏缓存、增量渲染、命中测试、编辑交互
  app/     应用壳：房间编排、邀请链接、成员栏、元素编辑写回、持久化接入
  relay/   基础设施节点：Relay + bootstrap 单进程（不存业务数据）+ 字节计量 + 接入鉴权
tests/     unit / integration / net / perf / fuzz
tools/smoke/      Node 侧烟测脚本（38 条 smoke / probe 脚本）
tools/browser/    真 Chrome E2E 页面与驱动（CDP）、esbuild 打包
tools/release/    发布打包：构建 / 校验 / 静态服务 / 零依赖 zip / 内测包 e2e
tools/deploy/     枢纽节点生产化部署工具（keygen / render / check）
app/index.html    应用本体页面（加载构建产物 app/wb-app.js）
docs/DESIGN.md    方案正文 + 全部实测输出
docs/DEVELOPMENT.md  本文件
docs/STRESS-TEST.md  压力测试报告：画布元素容量与各层天花板实测
```

分层原则：`core` 不依赖 `net`/`render`（可单测）；`net` 不依赖 `render`；`app` 负责编排。

---

## 常用命令

```powershell
npm install                 # 安装依赖（npm workspaces，根目录 hoisting）
npm run build               # tsc -b 全量构建
npm run build:app           # 构建页面 bundle（app/wb-app.js 的产物，gitignored）

# 基础烟测
npm run smoke               # Provider 烟测（GossipSub + 差量 + Awareness + 组帧）
npm run smoke:compiled      # 编译产物端到端（10 断言）
npm run smoke:sync          # 四通道同步烟测
npm run probe               # 校验各 @libp2p/* 包的导出符号
npm run relay               # 启动 Relay + bootstrap 节点（需先 npm run build）

# 分里程碑烟测
npm run smoke:m1            # Provider 鉴权 / 限流 / anti-entropy / 持久化
npm run smoke:m2            # 渲染层（Node 侧，30 断言）
npm run smoke:m2p           # 渲染性能（18 断言，doc build 门槛 5000ms）
npm run smoke:m3            # 真 Chrome ↔ 原生节点经 relay 双向同步
npm run smoke:m4            # 房间发现三策略
npm run smoke:m5            # 渲染细节（48 断言）
npm run smoke:m5b           # 真 Chrome rAF 三场景 + 像素级探针（28 断言）
npm run smoke:m5c           # 撤销/重做 + 成员栏 + 编辑交互（47 断言）
npm run smoke:m5c-e2e       # 真 Chrome + CDP 真鼠标事件（19 断言）
npm run smoke:m5d           # Node 侧多节点（38 断言）
npm run smoke:m5d-e2e       # 真 Chrome ↔ 原生多节点（36 断言）
npm run smoke:m5e-e2e       # relay + 原生 + 两个真 Chrome 同房（36 断言）
npm run smoke:m5f           # 收敛性 + 晚加入一致性（19 断言，约 200s）
npm run smoke:m5f-latency   # 增量同步延迟（10 断言，约 612s）
npm run smoke:m5g-reconnect # 断线重连（14 断言，约 133s）
npm run smoke:m5g-catchup   # 1 万元素晚加入追平（15 断言）
npm run smoke:m5g-malicious # 恶意输入（24 断言）
npm run smoke:m6-fuzz       # M6：限额 / 计数一致性 / 错误上报 / 监控 / 快照恢复（46 断言，含路径点数限额）
npm run smoke:relay-bw     # relay 字节计量与带宽实测（16 断言，稳态 < 20 KB/s）
npm run smoke:hub-auth     # 枢纽接入鉴权：pnet 密钥 + peerId 白名单（5 断言）
npm run smoke:webrtc       # 浏览器 WebRTC：直连 + 浏览器互连（54 断言）
npm run smoke:m7            # M7：连接状态机 + 退避节奏 + 错误文案（30 断言）
npm run smoke:m8            # M8：拓扑分类 + 规模配额 + DHT 引导拨号（28 断言）
npm run smoke:m9            # M9：房间清单编解码 + 兼容性 + 准入拒绝（60 断言）
npm run smoke:m10           # M10：relay 故障转移 + 断线追平 + 僵尸连接清理（90 断言）
npm run smoke:m11           # M11：协议版本协商 + Prometheus 导出格式（71 断言）
npm run smoke:m12           # M12：多语言 / 清单签名 / 状态历史 / 拓扑时序 / 慢节点 / 告警 / 灰度 / 兼容演练 / 顶栏状态条 / 指标落盘（235 断言）
npm run smoke:m13           # M13：椭圆断链 / 文字排版与去框 / 细滚动条 + 闲置隐藏 / 房间群聊（16 断言）
npm run smoke:m13-e2e       # M13 真 Chrome 像素级验收（17 断言，每项带阳性对照）
npm run smoke:m14           # M14：相机变换单一来源（渲染器 ≡ 覆盖层）+ 缩放锚点 / 平移换算（14 断言）
npm run smoke:m14-e2e       # M14 真 Chrome 像素级验收（9 断言，虚线框 / 落地元素 / 手柄 / 轨迹）

# 发布与部署
npm run build:release      # 打内测包（单文件 bundle + SHA256 清单 + zip，三道硬自检）
npm run release:verify     # 校验内测包（21 项）
npm run release:serve      # 只服务 release/web（验证「脱离仓库也能跑」）
npm run smoke:release      # 内测包端到端（14 断言）
npm run deploy:hub         # 枢纽部署工具：keygen / render / check
```

> **fuzz 脚本可用 `M6_FUZZ_SEED` 覆盖种子**（默认 `20261230`）：
> `$env:M6_FUZZ_SEED='1'; npm run smoke:m6-fuzz`
>
> **回归必须串行单跑** —— 两个同机 libp2p 脚本并发会互相拖慢到秒级，计时类断言会误报。
>
> **改过 `app/index.html` 或 app 层源码后必须先 `npm run build:app`** ——
> 页面加载的是构建产物 `app/wb-app.js`，不重建就跑测试会拿到旧 bundle。

### 运行时排障：链接打不开 / 两端互不可见（本机实测）

| 症状 | 实测原因 | 处理 |
|---|---|---|
| `http://127.0.0.1:8788/wb/<roomId>#...` 打不开 | 8788 没人监听（页面服务进程退出），或被**开发版** `tools/browser/serve.mjs` 占用——它把 `/wb/*` 映射到 M4 邀请链接测试页，页面能开但不是应用 | 停掉占用进程，改跑**发布版** `node tools/release/serve-release.mjs --port 8788`（它把 `/wb/*` 回退到应用页） |
| 页面开了但房间里只有自己，日志刷 `awareness-publish-failed` | 链接只有 `#k=`，没有 `r=` / `p=` | 换用应用「复制邀请链接」产出的链接（自带 `r=`+`p=`） |
| 两个浏览器都连上了中继，却互相看不见 | 中继只是 circuit relay（`packages/relay/src/index.ts` 明写：有限额 relay 与 GossipSub 不可兼得），只带 `r=` 时两端各连各的 | 链接必须带 `p=`（对方的 relay 中转地址）→ 对端经 relay 拨到你，双方才连通 |
| 改了 URL 的 `#` 部分但页面没变 | 只改 fragment 不触发重载，应用只在启动时解析一次链接 | 整页刷新（`location.reload()` / F5） |
| 之前分享出去的链接突然失效 | 重启 relay 会换 peerId，旧链接里的 `r=` / `p=` 指向不存在的节点 | 重新生成链接 |

> 实测（2027-01-01，本机）：发布版服务（PID 30160）起于 8788，`/wb/uxh2i6tfuidxbgdt`
> 返回标题「去中心化协作白板」200、`/wb-app.js` 200 / 805595 字节；两个浏览器各带
> `p=`+`r=` 整页重载后 `members=2 / elems=3 / awarenessExchanges=2 / publishErrors=0`，
> 双向同步成立。

### 公网 relay 部署：`WB_RELAY_KEY_FILE`（身份固定）

relay 的 peerId 会进客户端邀请链接的 `r=` 参数，而 `r=` 里的 `/p2p/<relayPeerId>`
是对端经 relay 拨号的前提（应用把 relay 地址拼成 `<addr>/p2p-circuit/p2p/<自己的peerId>`
写进 `p=`）。**relay 每次重启换 peerId ⇒ 已经发出去的链接全部作废**，这在公网部署下
是硬伤（运维重启一次，用户手里的链接集体失效）。

- 新增环境变量 `WB_RELAY_KEY_FILE`：身份密钥文件路径（protobuf 序列化的 Ed25519 私钥，
  存成一行 hex；首启自动生成，POSIX 下权限 0600）。设置后**重启 peerId 不变**。
- 实测（2027-01-01，本机）：同一 key 文件连续两次启动，peerId 均为
  `12D3KooWQfiBCHrJEW2Et58JgMMJF7BGobuQ7rEBuH2b2gKt9PAA`；不设该变量则每次随机。
- 启动日志新增 `peerId:`、`identity:` 与 `client relay multiaddr` 三段，后者就是
  **粘进白板页面 relay 输入框**的地址（把内网 IP 换成对外可达地址，`/p2p/<peerId>` 后缀不能删）。

部署产物仍由仓库自带工具生成：

```bash
node tools/deploy/hub.mjs render --out-dir deploy   # systemd unit / docker-compose / Dockerfile / nginx / env 模板
node tools/deploy/hub.mjs check --env-file /etc/libp2p-whiteboard/relay.env
```

> ⚠️ **面向浏览器的 relay 不能开 pnet**（口径更正）：`packages/net/src/browser-node.ts`
> 从不传 `connectionProtector`，浏览器产物 `wb-app.js` 里 `preSharedKey` / `decodeV1PSK`
> 出现次数均为 **0** —— 浏览器端根本没有 pnet 实现，一开 pnet 所有浏览器都连不上；
> peerId 白名单对浏览器同样无效（浏览器每次会话换 peerId）。
> 公开给浏览器的 relay 应把 `WB_RELAY_PNET_KEY` 与 `WB_RELAY_ALLOWED_PEERS` 都留空。

### 环境要求

- Node >= 24.22.1（`node --version`）
- npm 11+
- 真 Chrome / Edge（`smoke:m3` / `m4b` / `m5b` / `m5c-e2e` / `m5d-e2e` / `m5e-e2e` / `smoke:m13-e2e` / `smoke:m14-e2e` / `smoke:webrtc` / `smoke:release` 需要；脚本用 `mkdtemp` 起独立 profile，可与日常浏览器并存）

### 依赖矩阵

实查并锁定：`libp2p@3.6.2` / `@libp2p/gossipsub@17.2.9` / `@libp2p/circuit-relay-v2@4.2.22` /
`@libp2p/kad-dht@16.4.16` / `@libp2p/webrtc@8.0.5` / `yjs@13.6.33` / `y-protocols@1.0.7` /
`y-indexeddb@9.0.12` / `rbush@4.0.1`。

---

## 里程碑

| 里程碑 | 状态 | 一句话 |
|---|---|---|
| **M0 骨架** | ✅ 完成 | 双 Node 进程，GossipSub 增量 + sync 差量 + awareness 双通道（9/9） |
| **M1 Provider** | ✅ 全部闭合 | 鉴权 + 30s anti-entropy + 限流 + 指标 + 持久化（y-indexeddb / node:sqlite / 内存）；R-Tree 空间索引去 O(n) 全表扫描（2 万次 upsert 6226ms → **48ms**，129.3 倍） |
| **M2 渲染层** | 🚧 只读渲染 + 相机 | Canvas2D 渲染器 + 相机 + LOD；1 万元素 / 500 可见 ≈57fps，常驻堆 56.1MB |
| **M3 基础设施** | ✅ 最小闭环 | Relay + bootstrap 单进程；**真 Chrome 页面经 relay 连上原生节点并双向同步 Yjs 成功** |
| **M4 房间发现** | ✅ 三策略跑通 | S1 邀请链接（含密钥 fragment）/ S2 mDNS / S4 pubsub-peer-discovery |
| **M5 性能与体验** | 🚧 六轮迭代 | LOD、离屏缓存、增量渲染、抗锯齿、命中测试、撤销/重做、在线成员栏、元素编辑交互、多浏览器并发同房；**§11 六项本机可测硬指标全部实测** |
| **M6 加固与发布** | ✅ 两轮 | 第一轮：元素数限额 / 错误上报 / 监控 / fuzz / 快照恢复；第二轮：**路径点数限额**、**发布打包与内测包**、**relay 字节计量与带宽实测**、**枢纽接入鉴权 + 部署工具**、**浏览器 WebRTC（直连 + 浏览器互连）** |
| **M7 连接状态与体验**（v2.9） | ✅ 完成 | 八态连接状态机 + 指数退避重连（**默认关闭、不加随机抖动**）+ 错误码→用户文案映射；**30/30** |
| **M8 规模与拓扑**（v2.9） | ✅ 完成 | 对端拓扑分类（direct/relayed/unknown）+ 规模配额判定（**超限只告警不踢人**）+ DHT 引导拨号；**28/28** |
| **M9 房间清单**（v2.9） | ✅ 完成 | 房间 manifest 随邀请分发（独立协议，**不含 roomKey**）+ 兼容性逐项相等 + 不兼容对端**四处闸**封死数据；**60/60** |
| **M10 韧性**（v2.9） | ✅ 完成 | relay 故障转移（阈值 + 冷却 + 复活）+ 断线自动追平（默认开）+ 僵尸连接清理（**静默超时且主动探测失败**）；**90/90** |
| **M11 运维与发布**（v2.9） | ✅ 完成 | Prometheus 文本导出 + 协议版本协商（**只有无共同版本才拒绝对端**）+ GitHub Actions workflow + 故障演练 runbook；**71/71** |
| **M12 可观测性与运维补口**（v2.10） | ✅ 完成 | 多语言文案（zh-CN/en-US）+ 清单签名信封（**载荷版本仍是 1**）+ 状态历史曲线 + 拓扑时序与房间分裂检测 + 慢节点识别 + 指标落盘/推送 + 告警规则 + 灰度流程 + 兼容演练 + 顶栏状态条；**235/235** |
| **M13 交互与渲染修复**（v2.11） | ✅ 完成 | 椭圆断链（批绘制路径当前点）+ 文字排版与去框（文字度量单一来源）+ 细滚动条（7px）+ 闲置自动隐藏 + 房间群聊（上限 300、不进撤销栈）；**smoke:m13 16/16 + smoke:m13-e2e 17/17** |
| **M14 相机对齐修复**（v2.12） | ✅ 完成 | 缩放 / 平移后覆盖层必须跟着走（变换**单一来源**：渲染器与覆盖层共用 `applyWorldTransform`）+ 预览框 / 轨迹套相机变换 + 选中手柄走 `worldToScreen`（固定 8px）；**smoke:m14 14/14 + smoke:m14-e2e 9/9** |

---

## 已实测的关键数字（本机，门槛未放宽）

| 指标 | 门槛 | 实测 |
|---|---|---|
| 收敛性 | N=5 节点、10,000 次并发编辑，stateVector 全等 | ✅ 5 轮全收敛，逐元素几何快照完全一致，84.7s |
| 晚加入一致性 | 100 次 stateVector 相等 | ✅ **100/100** 逐字相等 |
| 增量同步延迟 | P50 < 100ms / P95 < 300ms | ✅ **P50 4.16ms / P95 6.47ms**（40,000 样本，消息体 max 187B，超时 0） |
| 断线重连 | 离线 60s 后重连收敛、零丢失 | ✅ 应用层重连 **545ms** / 网络层重拨 **757ms**，三节点 SV 全等、零丢失 |
| 晚加入追平（1 万元素） | LAN < 2s | ✅ **759–911ms**（2.44 MiB 差量走 bulk 分片 56 片） |
| 恶意输入 | 不崩溃、不污染索引 | ✅ 24/24（含裸 rbush 控制组证明 NaN 毒化真实存在） |
| 渲染帧率 | 1 万元素 | ✅ 缩放中 40.9fps / 2000 可见 59.9fps / 增量更新 59.6fps |
| 内存 | 1 万元素 < 250MB | ✅ 常驻堆 **56.1MB** |
| **元素数限额**（v2.7） | 本地超限硬拒绝；远端只告警 | ✅ 本地新增被拒 / 改已有仍允许 / 远端元素**不丢弃** |
| **路径点数限额**（v2.8） | 本地超限硬拒绝；远端只告警 | ✅ **46/46**（fuzz 断言 33 → 46）；改已有 path 再追加点**也拒**；`maxPathPoints=0` = 不限制 |
| **fuzz 无崩溃**（v2.7） | 随机畸形输入不崩、不污染状态 | ✅ **33/33**（v2.7）/ **46/46**（v2.8 含路径点数），三种子（`20261230` / `1` / `987654321`）全绿 |
| **快照恢复**（v2.7） | 元素数 / 几何 / stateVector 一致 | ✅ Node 侧 `node:sqlite`：50 元素 → 销毁 → restore，三项全部一致 |
| **发布包校验**（v2.8） | SHA256 清单 / zip CRC / 无 `node:` 内建模块 / yjs 唯一 / 页面只引用 `./wb-app.js` | ✅ **21/21** |
| **内测包端到端**（v2.8） | 脱离仓库也能连房协作 | ✅ **14/14**（只 `release/web` 起静态服务器 + 真 Chrome × 2 + relay） |
| **Relay 中转带宽**（v2.8 / v2.10 复测） | 每活跃节点稳态 < 20,480 B/s | ✅ 稳态峰值 **9,273.5 B/s**（余量 2.2 倍；多轮观测区间 **9,273.5 – 18,619.6 B/s**，最差余量 1.10 倍）、均值 5,926.1 B/s；累计 239,237 B；收敛期突发 ≈22,077 B/s **单列**（峰值对 1 秒采样粒度敏感，**门槛未放宽**）。**v2.10 修掉「采样窗口碎裂」伪影后复测**：峰值 **8,729.6 B/s** / 均值 **5,913.9 B/s**、零流量采样点 **0/30**，**16/16**（累计字节 239,237 B 与修复前**逐字节相同** → 流量本身没变） |
| **枢纽接入鉴权**（v2.8） | pnet 密钥 + peerId 白名单两道闸 | ✅ **5/5**；部署体检 `hub.mjs check` **13 项全 ok** |
| **浏览器 WebRTC**（v2.8） | 直连不经 relay + 浏览器互连 | ✅ 场景 A **22/22**（`conn.direct=true`）、场景 B **32/32**，合并 **54/54** |
| **连接状态机与退避**（v2.9） | 八态迁移 + 指数退避封顶 | ✅ **30/30**；`failed` 只由确定性错误进入、`offline` 只由重试耗尽进入；**默认自动重连关闭**、退避**不加随机抖动** |
| **拓扑与规模配额**（v2.9） | direct/relayed 分类 + 超限只告警 | ✅ **28/28**；同一 peer 多条连接取最强（direct 优先）；**房间超限不踢人** |
| **房间清单与准入**（v2.9） | 清单逐项相等 + 不兼容拒绝对端数据 | ✅ **60/60**；清单**不含 roomKey**；拒绝语义是「数据通道封死」（pubsub/sync/awareness/acceptStream **四处闸**） |
| **relay 故障转移**（v2.9） | 失败达阈值即冷却并切换 | ✅ **90/90**（M10 三组）；冷却期满可复活，`order()` 按健康度排序 |
| **断线追平**（v2.9） | 重连后自动追平，SV 逐字相等 | ✅ **90/90**（M10 三组）；`autoCatchUp` **默认开** |
| **僵尸连接清理**（v2.9） | 静默超时**且**主动探测失败才清理 | ✅ **90/90**（M10 三组）；**只断连接、不动数据**；心跳 ping 成功**不刷新**僵尸判定时间戳 |
| **协议版本协商**（v2.9） | 取最高共同版本；**只有无共同版本才拒绝** | ✅ **71/71**（M11）；协商失败（超时/流错误/老节点不认协议）**只上报不拒绝**；不兼容判定**只能被一次成功协商解除**；**「列表非空但全不可解析」也判不兼容**、「列表为空」才放行（M11 既有断言锁定，见 DESIGN §10.18.2） |
| **Prometheus 导出**（v2.9） | counter `_total` + 分类展开成 label + 每个指标名只声明一次 HELP/TYPE | ✅ **71/71**（M11）；relay 逐个状态带 `relay` label、`provider_status` one-hot、`protocol_version_info{peer,version}` |
| **多语言文案**（v2.10） | zh-CN / en-US 双语；缺键不回落成空串 | ✅ **35/35**（M12 第 1 层）；缺键回落链「英文 → 中文 → **键名**」；时长、告警、拒绝原因全部走 i18n |
| **清单签名信封**（v2.10） | 载荷版本仍是 1，签名装在**信封**里 | ✅ **51/51**（M12 第 3 层）；**签名是对各自载荷算的** → 有 roomKey 直接验签、无密钥且载荷一致才比签名；邀请链接 `m` 参数**仍只放 5 键 v1 载荷** |
| **状态历史与拓扑时序**（v2.10） | 环形缓冲 + 分段 + 房间分裂检测 | ✅ **37/37**（M12 第 4/5 层）；状态历史容量 128、拓扑容量 64；空房间**不判分裂** |
| **慢节点 / 告警 / 灰度 / 兼容演练**（v2.10） | 只标记不处置；闸门不通过不推进 | ✅ **52/52**（M12 第 6–9 层）；EWMA α=0.3、样本门槛 3、阈值 1500ms；11 条告警规则；灰度 FNV-1a 确定性分桶 + 样本量/错误率双闸门 |
| **指标落盘与顶栏状态条**（v2.10） | 追加写 + 体积轮转；推送失败**不抛** | ✅ **29/29**（M12 第 10/11 层）；三档 tone（ok/warn/err），`failed` 与 `offline` 同为 err |
| **双机跨机联调**（v2.10 补记） | 两台真机器 × 两个真浏览器；两节点**之间无直连**，只经一台 relay 的 `/p2p-circuit` | ✅ **A 13/13 / B 13/13**；顶栏「**已连接 · 2 人**」且成员双向互见；A 用**真实鼠标**拖出的矩形 B 收到；B 写的 `b1` A 收到；A 用**真实 `Ctrl+Z`** 撤销 → B 侧元素消失；B 撤销 → A 侧 `b1` 消失；两侧 console **无 error**；跨机晚加入追平 **192ms**；跨机增量延迟 A→B **P50 62ms** / B→A **P50 109ms**（各 5 样本，**同网段 LAN，不是公网**）。**源码零改动**，驱动是临时脚本。详见 DESIGN §10.21 / A.26 |
| **winlap 笔记本 SSH 部署 + 人工联调**（v2.10 补记） | 另一台**真实在用**的 Windows 笔记本，**可见会话**里开真浏览器入房 | ✅ 投放到 `D:\remote` + 自起 `127.0.0.1:8080` + 计划任务拉起 **Edge**；顶栏「**已连接 · 2 人**」双向互见；winlap 真实鼠标拖拽 → A 侧元素 **1→2**；winlap 真实 `Ctrl+Z` → A 侧 **2→1**；A 侧写入/撤销在 winlap 侧同步生效；winlap 侧人工在屏幕上画的元素 A 侧实时收到。**未测延迟口径**（无事件中枢）。详见 DESIGN §10.21.1 / A.26.1 |
| **M13 交互与渲染修复**（v2.11） | 像素级验收（每项都带阳性对照） | ✅ **smoke:m13 16/16** + **smoke:m13-e2e 17/17**；椭圆与矩形之间空白区墨迹 **240 → 0**；文字盒子四边 **0/0/0/0**（对照：同盒画成矩形 → 四边 **14/14/20/20**）；滚动条 **7px**、悬停 **788** 滑块像素 / 移开 **0**；群聊上限 **300**、**撤销不吞聊天**。详见 DESIGN §10.22 / A.27 |
| **M14 相机对齐修复**（v2.12） | 像素级验收（每项都带阳性对照） | ✅ **smoke:m14 14/14** + **smoke:m14-e2e 9/9**；缩放+平移后虚线框包围盒 **(366,282)–(457,358)（偏差 83px）→ (299,199)–(420,301)（偏差 ±1px）**；落地元素与预览框**同位**；选中手柄**四角命中 4/4**（固定 8px）；画笔轨迹 **±6px**；阳性对照：与旧实现位置相差 **83px > 20px**。详见 DESIGN §10.23 / A.28 |

---

## 最近两轮修复的细节

### M13 四项交互 / 渲染修复（v2.11）

1. **画椭圆会链上前一个矩形** —— 批绘制把同样式元素合进一条 path，`ctx.rect()` 把当前点留在矩形**右上角**，
   随后的 `ctx.ellipse()` 从那里拉出一条直线 → ellipse 分支先 `moveTo` 到椭圆自身起点
   （实测两图形之间整片空白区墨迹 **240 → 0**）。
2. **文字超出方框、而且被一个方框围着** —— text 元素原来落进 `appendShape()` 的 default 分支被 `ctx.rect`
   描成方框、元素盒子又写死 `w:10 / h:24` → text **排除出形状批**、盒子改用 `measureTextBox()` 实测值、
   多行逐行绘制（盒子四边墨迹 **0/0/0/0**；阳性对照：同样盒子画成矩形 → 四边 **14/14/20/20**）。
3. **小屏时垂直滚动条改细、闲置自动隐藏** —— `::-webkit-scrollbar` 收窄到 **7px**，滑块默认透明，
   悬停 / 聚焦时由 JS 挂 `.wb-sb-on` 才显形（悬停 **788** 个滑块像素 / 移开 **0** 个）。
4. **房间群聊** —— `doc.getArray('chat')` 随整份 doc 同步，写入 origin `'chat'`（**不进撤销栈**），
   条数上限 **300**（超限从头裁剪），Enter 发送 / Shift+Enter 换行。

详见 DESIGN.md 的 **§10.22** 与 **A.27**。

### M14 相机对齐修复（v2.12）

1. **放大缩小、平移后再画矩形，虚线预览框位置不对** —— 根因是**页面里同时存在两套坐标系**：
   元素由 `WhiteboardRenderer.render()` **自己**套了一次相机变换（位置是对的），
   而覆盖层（虚线预览框 / 画笔轨迹 / 选中手柄）由页面**直接用世界坐标**画在**未变换**的 ctx 上
   → 缩放、平移之后两者必然错开。
2. **修法：把变换收敛成单一来源** —— 渲染层新增 `applyWorldTransform(ctx, originX, originY, scale)`
   与 `applyCameraTransform(ctx, camera)`（`packages/render/src/camera.ts`），
   **渲染器内部也改成调它**（不再自己写 translate/scale）→ 元素与覆盖层**不可能再分叉**；
   页面覆盖层改为 `ctx.save()` → `applyCameraTransform` → 画 → `ctx.restore()`；
   **选中手柄反过来走 `worldToScreen`**（保持固定 8px 屏幕尺寸，缩放到 2 倍也不会变成 16px 抓不住）。
3. **修复前后实测**（真 Chrome 159，相机 `scale=1.331` / `origin=(141.25,132.18)`，
   鼠标在画布局部 (300,200)→(420,300) 拖拽）：虚线框包围盒由 **(366,282)–(457,358)（偏差 83px）**
   变为 **(299,199)–(420,301)（偏差 ±1px）**；落地元素与预览框同位；手柄四角命中 **4/4**；
   画笔轨迹 **±6px**。e2e 里同时算出旧实现位置并要求两者相差 **> 20px**（**阳性对照**，防假阴性）。
4. **记下一个会重复踩的坑**：`app/wb-app.js` 是 `npm run build:app` 产出的**构建产物**（gitignored）——
   改完 app 层代码**不重跑 `build:app`**，浏览器跑的还是旧 bundle（本轮实测
   `applyCameraTransform` 为 `undefined` → 虚线框**直接不画**，看起来像另一套 bug）。

详见 DESIGN.md 的 **§10.23** 与 **A.28**。

---

## 跨机联调记录

**双机跨机联调已实测**（2026-12-31，**源码零改动**）：本机（192.168.3.52）+ mac13（192.168.3.9）
两台真 Chrome，两节点**之间没有任何直连**，只各自连**同一台 relay 宿主**、经 `/p2p-circuit` 中继通信 →
**A 侧 13/13、B 侧 13/13 全绿**（顶栏「已连接 · 2 人」双向互见 / 真实鼠标画图对端收到 /
真实 `Ctrl+Z` 撤销对端消失 / 跨机晚加入追平 192ms / 两侧 console 无报错）。
跨机增量延迟 **A→B P50 62ms / B→A P50 109ms**（各 5 样本，时间戳统一取 A 机时钟）。
⚠️ **公网与「≥1,000 次采样」的原门槛口径仍未闭合**（本轮是同网段 LAN、样本 10 个）；

**winlap 笔记本侧（Windows）SSH 部署 + 人工联调已实测**（同日，**源码零改动**）：
`release/wb-two-machine-kit.zip` 经 SSH 投放到 winlap 的 `D:\remote`，自起页面服务 `127.0.0.1:8080`，
用**计划任务 + Interactive 令牌**在**可见会话**里拉起 **Edge**（winlap 上无 Chrome）入同一房间 →
顶栏「已连接 · 2 人」双向互见、**真实鼠标拖拽**画图 A 侧元素 1→2、**真实 `Ctrl+Z`** 撤销 A 侧 2→1、
A 侧写入/撤销在 winlap 侧同步生效、winlap 侧人工在屏幕上画的元素 A 侧实时收到。
⚠️ **本轮未测跨机延迟口径**（无事件中枢，不出 P50 数字）；详见 DESIGN §10.21.1 / A.26.1；
详见 DESIGN.md 的 **§10.21** 与 **A.26**。

---

## 尚未做（DESIGN.md 中已如实标注）

- **跨网压测**：公网 relay、不同子网协作（需公网原生节点）
- **公网 relay 实际部署**：部署工具已交付（`hub.mjs render` / `check`），但**没有真的部署到公网**
- **浏览器跨 NAT 打洞**：WebRTC 路径已实测，但用的是 **host candidate**（`iceServers: []`）；真打洞需公网 STUN + TURN + 两个不同子网
- **DHT 公网引导**（S3，浏览器不可用）
- **跨节点元素数 / 路径点数硬限额**（需换 CRDT 模型，属 v2）
- 跨浏览器 + 跨后端组合恢复、崩溃中途的持久化恢复
- **跨网增量延迟、首屏可交互**（公网口径仍未实测；**跨机 LAN 经 relay 的参考值已实测**：A→B P50 62ms / B→A P50 109ms，样本 10 个，**不构成公网达标证据**）
- ~~**winlap 笔记本侧的手工联调**（v2.10 补记）~~ ✅ **已实测**（见上表与 DESIGN §10.21.1 / A.26.1）：走 SSH 部署 + 计划任务拉起 Edge 入房，验收项逐条通过；本轮**未测跨机延迟口径**（无事件中枢），公网与「≥1,000 次采样」口径**仍按原样未闭合**
- **跨机验收脚本固化**（v2.10 补记）：本轮双机驱动是仓库根临时 `.tmp-*.mjs`（用完即删），尚未固化为 `tools/browser/run-two-machine-e2e.mjs`（属代码改动，待确认）
- **CI workflow 未在 GitHub 上实跑**（v2.9）：`.github/workflows/ci.yml` 已落地，但**本仓库没有远程**，workflow 从未在真实 GitHub Actions 上执行过
- **Prometheus 采集端未实跑**（v2.9）：导出的是**文本格式**并已双路验证格式，但**没有真的让 Prometheus 去抓**（未验证 `/metrics` 的 HTTP 暴露面与抓取间隔）
- **多 relay 真实拓扑下的故障转移**（v2.9）：M10 用注入式故障验证，**没有真的拉起 2 个以上 relay 再杀掉其中一个**
- **50 peer 房间**（v2.9）：M8 的配额与拓扑分类只在小规模（2–3 节点）验证过，**50 peer 一次都没跑过**
- **灰度流程未在真实多版本生产环境推进过**（v2.10）：闸门逻辑（样本量 / 错误率双闸门）用**注入样本**验证，
  **没有真的按阶段放量观察线上指标**
- **指标推送端点未实跑**（v2.10）：M12 验证了**导出文本格式**与「推送失败只记录不抛」的容错口径，
  但**没有真的让 Prometheus / 收集器去抓**（`/metrics` 的 HTTP 暴露面与抓取间隔仍未验证）
- **房间分裂未在真实网络分区下复现**（v2.10）：分裂检测用**拓扑注入**（把某成员从可达集合里摘掉）验证，
  **没有真的用防火墙 / 断网把两个节点切开**
- **清单签名未做跨节点真实对接**（v2.10）：签名信封与升级路径在**同进程双节点**上验证过，
  但**没有跨进程 / 跨浏览器**验证签名不一致时的拒绝路径

---

## 口径提醒

- 「去中心化」= **无中心化业务/状态服务器**。Relay / bootstrap 属必需基础设施，只做转发与引导，**不持有任何业务数据**；浏览器端无法真正零信令，必须先连可达的 relay 交换 SDP。
- **限额口径**：本地新增元素超限**硬拒绝**，**改已有元素仍允许**，**远端超限只告警不丢弃**（CRDT 语义下远端写入无法单方丢弃）。
- **路径点数限额口径**（v2.8）：本地写 path 超 2 万点**硬拒绝**，**改已有 path 再追加点也拒**（点数是体积不是条目数），**远端超限只告警不丢弃**。
- **relay 的监控端口不得与 TCP / WS 传输端口相同**：Windows 上 `0.0.0.0:P` 与 `127.0.0.1:P` 能共存绑定 → HTTP 会劫持 libp2p 连接 → 报 `EncryptionFailedError: Unexpected EOF`。relay 已在启动期**直接拦截**端口撞车（不是静默劫持）。
- **yjs 的 `Y.Map.size` 是 O(n)**（`[...createMapIterator(this)].length`，全量物化）。在写入口读它会让复杂度变 O(n²) —— 本仓库的元素数统计改用 observer 维护的 O(1) 计数，详见 DESIGN.md §10.12.1。
- **阈值一律不放宽**。计时类断言偶发波动时是查产品代码，不是调门槛。
- **relay 上的流量是突发的**（gossipsub 批量转发）：没有字节穿过的 1 秒窗口，速率**合法为 0**；
  所以「每个采样点都必须非零」是错的口径，正确口径是「每个活跃对端**至少有一个**非零采样点」；
  稳态峰值对 1 秒采样粒度敏感（实测区间 9,273.5 – 18,619.6 B/s），长期守门槛应改**滑动窗口**计量。
- **relay 计量口径**（v2.10）：采样有**两个触发源**（后台定时器 1s 一次 **和** `/stats` 每次 HTTP 读时的 `sample()`）。
  没有**最小采样窗口守卫**时，两个源交替触发会把速率窗口切成碎片（最短几十毫秒），
  而流量是突发的 → `delta / 极短窗口` 折算出**假尖峰**（实测 285,500 B/s，真实吞吐只有 ~6 KB/s，
  relay 累计字节与修复前**逐字节相同**）。`RelayMeter` 现在**距上次采样不足一个间隔就整次跳过**，
  于是**被接受的窗口恒 ≥ 1 秒**。改计量时**不要动 20,480 B/s 门槛**，也不要把监控端点的读当成新窗口。
- **版本协商的两档分界**（v2.10 澄清）：「对端列表**非空但一个版本都解析不出来**」→ `no-common-version`
  （双方不是同一套版本方案 → **拒绝对端**）；「对端列表**为空**」→ `malformed-versions`
  （对端什么都没报 → 谈崩了 → **放行**）。这条分界由 **M11 既有断言**（`negotiate-unparsable-remote`）锁定，
  改它等于**推翻既有口径**，不是「顺手修个 bug」。
- **E2E 端口口径**（v2.10）：`smoke:m3` 的 9101 / 9102 / 9103 只是**默认端口**；
  本机被别的项目占用时（实测撞到另一个 p2p demo 的 `serve --port 9101`）会**自动顺延**，
  显式传 `--relay-tcp` / `--relay-ws` / `--native-tcp` 则**照用不改**（占用即失败）。
- **房间清单口径**（v2.9）：清单走独立协议 `/whiteboard/manifest/1.0.0`，**不含 roomKey**；兼容性**逐项相等**（版本 / roomId / 三种配额）；不兼容对端被**拒绝对端数据**（四处闸），**但不断言 TCP 连接消失**。
- **版本协商口径**（v2.9）：**「协商没成」≠「版本不兼容」** —— 超时 / 流错误 / 老节点不认协议都只**上报**，
  → **只有真的「无共同版本」才拒绝对端数据**；不兼容判定**只能被一次成功的重新协商解除**（libp2p 会自动重拨，不能用「一次握手失败」清判定）。
- **僵尸判定口径**（v2.9）：**静默超 `peerTimeoutMs` 且主动探测失败**才算僵尸；**心跳 ping 只做传输层早死探测，成功时不得刷新僵尸判定用的时间戳**；清理**只断连接、不动数据**。
- **CI 口径**（v2.9）：`.github/workflows/ci.yml` 里烟测**必须串行**跑（Node 版本对齐 `engines.node` = 24.22.1）；并发跑同机 libp2p 会互相拖慢到秒级、计时断言误报。
- **清单签名口径**（v2.10）：**载荷版本仍是 1**，签名装在**信封**里（`{version:2, manifest:<v1载荷>, signature}`）——
  因为 v1 载荷若把版本改成 2，**既有 `parseRoomManifest` 会直接拒绝它**（M9 的 60 条断言要求「未来版本必须解析失败」）。
  签名 = `HMAC-SHA256(key=roomKey, msg=canonicalJson(v1载荷))` → base64url；比较用 `timingSafeEqualString`。
  **签名是对各自载荷算的** → 载荷不同必然签名不同，**不能**用「签名不等」直接判篡改：
  **有 roomKey 才直接验签**；**无密钥时只有载荷完全一致**才用签名不等判 `signature-mismatch`，其余交回载荷逐项核对。
- **三个默认关闭的开关**（v2.10）：自动重连 `reconnectMaxAttempts`、心跳 `heartbeatIntervalMs`、巡检 `sweepIntervalMs`
  **默认仍是 0（关闭）** —— 改默认值会改变既有烟测的流量特征与延迟指标，属于**改门槛**而非加功能；
  推荐配置预设见 DESIGN.md §14.4.6。
- **灰度口径**（v2.10）：分桶用 **FNV-1a 32 位**哈希 → 0..99，**确定性**（同一 peerId 永远落同一桶）；
  闸门是**双闸门**（样本量下限 + 错误率上限），任一不满足就**不推进**（`next: null`）。
- **滚动条口径**（v2.11）：Blink 里 `scrollbar-width` 只要不是 `auto` 就**忽略** `::-webkit-scrollbar`
  （实测 `thin` → 10px，只写 `::-webkit-scrollbar{width:7px}` → 7px，两者同挂 → 10px）→
  标准属性必须放进 `@supports not (selector(::-webkit-scrollbar))` 块（Chrome 求值 false / Firefox true）；
  且滚动条伪元素**不吃祖先的 `:hover`**、`getComputedStyle(el,'::-webkit-scrollbar-thumb')` 不可靠 →
  「显形 / 隐藏」只能靠**截图像素**判定，闲置隐藏改用 JS 挂 `.wb-sb-on` 类。
- **文字排版口径**（v2.11）：文字尺寸**只有一个来源** —— `packages/render/src/text.ts` 的
  `measureTextBox()` / `textFont()`；app 层测量前必须**先归一 transform**（`setTransform(1,0,0,1,0,0)`），
  否则相机缩放会把量出来的盒子算大。text 元素**不进形状批**，否则会被 `ctx.rect` 描成方框。
- **群聊口径**（v2.11）：聊天数据落在 **app 层**的 `doc.getArray('chat')`（**不改 core 的 `DOC_MAPS`**）；
  写入 origin 固定 `'chat'` —— 撤销栈只跟踪 `LOCAL_ORIGIN` 且 scope 只含 elements 表，
  所以 **`Ctrl+Z` 不会把聊天记录吃掉**（已有断言锁定）。
- **相机变换口径**（v2.12）：**变换只有单一来源** —— `packages/render/src/camera.ts` 的
  `applyWorldTransform` / `applyCameraTransform`；**渲染器内部也调它**（不再自己写 translate/scale）
  → 元素与覆盖层**不可能分叉**。覆盖层（虚线预览框 / 画笔轨迹）套**世界变换**（描边宽度按世界单位缩放，
  与最终落地的元素一致）；**选中手柄走 `worldToScreen`**（保持固定 8px 屏幕尺寸）。
  凡是「元素走变换、覆盖层不走变换」的分叉都必须从这两个入口修，不要在页面里另写一份。
- **构建产物口径**（v2.12）：`app/wb-app.js` 是 `npm run build:app` 产出的**构建产物**（gitignored）——
  **改完 app 层代码必须先 `npm run build:app` 再跑测试**，否则浏览器跑的是旧 bundle
  （症状：页面报的函数是 `undefined`、覆盖层干脆不画，极易误判成另一套 bug）。
- **邀请链接的路径口径**：邀请链接固定是 `{origin}/wb/<roomId>#k=...&p=...&r=...[&m=...]`
  （`packages/core/src/protocol/invite.ts` 的 `buildInviteLink`），**开发用的 `tools/browser/serve.mjs`
  把 `/wb/*` 映射到 M4 的邀请链接测试页**（M4 e2e 依赖这条路由，不能改），
  而 `tools/release/serve-release.mjs` 对 `/wb/<roomId>` 做 **SPA 回退到应用页** ——
  所以「点链接直接打开应用」只在发布包下成立，开发时走「粘贴链接 → 加入房间」。

---

## 参考

- libp2p 文档：https://libp2p.io/docs/
- GossipSub / pub-sub 语义：https://libp2p.io/docs/pubsub/
- 浏览器 WebRTC 连通性：https://libp2p.io/docs/webrtc-browser-connectivity
- 浏览器节点可达性：https://libp2p.io/docs/browser-connectivity
