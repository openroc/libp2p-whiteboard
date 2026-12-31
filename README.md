# libp2p-whiteboard

去中心化无限画布白板：**libp2p P2P 传输层 + Yjs CRDT 协同**。

> 完整技术方案（含可行性修正、版本矩阵、Provider 实现、部署、安全、性能与验收指标、逐条实测输出）见 **[docs/DESIGN.md](docs/DESIGN.md)**（当前 **v2.9**，约 5,400 行）。
> 本 README 只是**进度索引**，细节与实测数字一律以 DESIGN.md 为准。

## 当前状态

**M0–M11 全部落地**（M5 六轮、M6 两轮、M7–M11 五个里程碑于 2026-12-31 一次性交付）。

最新提交 `1e5163d`（README）。**工作区包含 M7–M11 的全部改动，尚未提交**。
**全量回归 35 条命令串行跑**（v2.8 的 30 条 + 新增 `smoke:m7`–`smoke:m11` 5 条），
**35 条全部 exit=0、0 条失败**，逐条结果见 DESIGN.md 的 **A.24**。
**性能 / 带宽门槛一律未放宽**。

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

### 已实测的关键数字（本机，门槛未放宽）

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
| **Relay 中转带宽**（v2.8） | 每活跃节点稳态 < 20,480 B/s | ✅ 稳态峰值 **9,273.5 B/s**（余量 2.2 倍；多轮观测区间 **9,273.5 – 18,619.6 B/s**，最差余量 1.10 倍）、均值 5,926.1 B/s；累计 239,237 B；收敛期突发 ≈22,077 B/s **单列**（峰值对 1 秒采样粒度敏感，**门槛未放宽**） |
| **枢纽接入鉴权**（v2.8） | pnet 密钥 + peerId 白名单两道闸 | ✅ **5/5**；部署体检 `hub.mjs check` **13 项全 ok** |
| **浏览器 WebRTC**（v2.8） | 直连不经 relay + 浏览器互连 | ✅ 场景 A **22/22**（`conn.direct=true`）、场景 B **32/32**，合并 **54/54** |
| **连接状态机与退避**（v2.9） | 八态迁移 + 指数退避封顶 | ✅ **30/30**；`failed` 只由确定性错误进入、`offline` 只由重试耗尽进入；**默认自动重连关闭**、退避**不加随机抖动** |
| **拓扑与规模配额**（v2.9） | direct/relayed 分类 + 超限只告警 | ✅ **28/28**；同一 peer 多条连接取最强（direct 优先）；**房间超限不踢人** |
| **房间清单与准入**（v2.9） | 清单逐项相等 + 不兼容拒绝对端数据 | ✅ **60/60**；清单**不含 roomKey**；拒绝语义是「数据通道封死」（pubsub/sync/awareness/acceptStream **四处闸**） |
| **relay 故障转移**（v2.9） | 失败达阈值即冷却并切换 | ✅ **90/90**（M10 三组）；冷却期满可复活，`order()` 按健康度排序 |
| **断线追平**（v2.9） | 重连后自动追平，SV 逐字相等 | ✅ **90/90**（M10 三组）；`autoCatchUp` **默认开** |
| **僵尸连接清理**（v2.9） | 静默超时**且**主动探测失败才清理 | ✅ **90/90**（M10 三组）；**只断连接、不动数据**；心跳 ping 成功**不刷新**僵尸判定时间戳 |
| **协议版本协商**（v2.9） | 取最高共同版本；**只有无共同版本才拒绝** | ✅ **71/71**（M11）；协商失败（超时/流错误/老节点不认协议）**只上报不拒绝**；不兼容判定**只能被一次成功协商解除** |
| **Prometheus 导出**（v2.9） | counter `_total` + 分类展开成 label + 每个指标名只声明一次 HELP/TYPE | ✅ **71/71**（M11）；relay 逐个状态带 `relay` label、`provider_status` one-hot、`protocol_version_info{peer,version}` |

### 尚未做（DESIGN.md 中已如实标注）

- **跨网压测**：公网 relay、不同子网协作（需公网原生节点）
- **公网 relay 实际部署**：部署工具已交付（`hub.mjs render` / `check`），但**没有真的部署到公网**
- **浏览器跨 NAT 打洞**：WebRTC 路径已实测，但用的是 **host candidate**（`iceServers: []`）；真打洞需公网 STUN + TURN + 两个不同子网
- **DHT 公网引导**（S3，浏览器不可用）
- **跨节点元素数 / 路径点数硬限额**（需换 CRDT 模型，属 v2）
- 跨浏览器 + 跨后端组合恢复、崩溃中途的持久化恢复
- 跨网增量延迟、首屏可交互
- **CI workflow 未在 GitHub 上实跑**（v2.9）：`.github/workflows/ci.yml` 已落地，但**本仓库没有远程**，workflow 从未在真实 GitHub Actions 上执行过
- **Prometheus 采集端未实跑**（v2.9）：导出的是**文本格式**并已双路验证格式，但**没有真的让 Prometheus 去抓**（未验证 `/metrics` 的 HTTP 暴露面与抓取间隔）
- **多 relay 真实拓扑下的故障转移**（v2.9）：M10 用注入式故障验证，**没有真的拉起 2 个以上 relay 再杀掉其中一个**
- **50 peer 房间**（v2.9）：M8 的配额与拓扑分类只在小规模（2–3 节点）验证过，**50 peer 一次都没跑过**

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
tools/smoke/      Node 侧烟测脚本（35 条回归命令）
tools/browser/    真 Chrome E2E 页面与驱动（CDP）、esbuild 打包
tools/release/    发布打包：构建 / 校验 / 静态服务 / 零依赖 zip / 内测包 e2e
tools/deploy/     枢纽节点生产化部署工具（keygen / render / check）
docs/DESIGN.md    方案正文 + 全部实测输出
```

分层原则：`core` 不依赖 `net`/`render`（可单测）；`net` 不依赖 `render`；`app` 负责编排。

## 常用命令

```powershell
npm install                 # 安装依赖（npm workspaces，根目录 hoisting）
npm run build               # tsc -b 全量构建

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

## 环境要求

- Node >= 24.22.1（`node --version`）
- npm 11+
- 真 Chrome / Edge（`smoke:m3` / `m4b` / `m5b` / `m5c-e2e` / `m5d-e2e` / `m5e-e2e` / `smoke:webrtc` / `smoke:release` 需要；脚本用 `mkdtemp` 起独立 profile，可与日常浏览器并存）

## 依赖矩阵

实查并锁定：`libp2p@3.6.2` / `@libp2p/gossipsub@17.2.9` / `@libp2p/circuit-relay-v2@4.2.22` /
`@libp2p/kad-dht@16.4.16` / `@libp2p/webrtc@8.0.5` / `yjs@13.6.33` / `y-protocols@1.0.7` /
`y-indexeddb@9.0.12` / `rbush@4.0.1`。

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
- **房间清单口径**（v2.9）：清单走独立协议 `/whiteboard/manifest/1.0.0`，**不含 roomKey**；兼容性**逐项相等**（版本 / roomId / 三种配额）；不兼容对端被**拒绝对端数据**（四处闸），**但不断言 TCP 连接消失**。
- **版本协商口径**（v2.9）：**「协商没成」≠「版本不兼容」** —— 超时 / 流错误 / 老节点不认协议都只**上报**，
  **只有真的「无共同版本」才拒绝对端数据**；不兼容判定**只能被一次成功的重新协商解除**（libp2p 会自动重拨，不能用「一次握手失败」清判定）。
- **僵尸判定口径**（v2.9）：**静默超 `peerTimeoutMs` 且主动探测失败**才算僵尸；**心跳 ping 只做传输层早死探测，成功时不得刷新僵尸判定用的时间戳**；清理**只断连接、不动数据**。
- **CI 口径**（v2.9）：`.github/workflows/ci.yml` 里烟测**必须串行**跑（Node 版本对齐 `engines.node` = 24.22.1）；并发跑同机 libp2p 会互相拖慢到秒级、计时断言误报。

## 参考

- libp2p 文档：https://libp2p.io/docs/
- GossipSub / pub-sub 语义：https://libp2p.io/docs/pubsub/
- 浏览器 WebRTC 连通性：https://libp2p.io/docs/webrtc-browser-connectivity
- 浏览器节点可达性：https://libp2p.io/docs/browser-connectivity
