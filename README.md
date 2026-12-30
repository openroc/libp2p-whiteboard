# libp2p-whiteboard

去中心化无限画布白板：**libp2p P2P 传输层 + Yjs CRDT 协同**。

> 完整技术方案（含可行性修正、版本矩阵、Provider 实现、部署、安全、性能与验收指标、逐条实测输出）见 **[docs/DESIGN.md](docs/DESIGN.md)**（当前 **v2.7**，约 4,400 行）。
> 本 README 只是**进度索引**，细节与实测数字一律以 DESIGN.md 为准。

## 当前状态

**M0–M4 已完成，M5 六轮迭代完成，M6 进行中（第一轮已交付）**。

最新提交 `1034085`（M6 第一轮：元素数限额 / 错误上报 / 监控 / fuzz 烟测 + 快照恢复）。
**全量回归 26 条命令串行跑，26 条全部 exit=0，0 flaky。**

| 里程碑 | 状态 | 一句话 |
|---|---|---|
| **M0 骨架** | ✅ 完成 | 双 Node 进程，GossipSub 增量 + sync 差量 + awareness 双通道（9/9） |
| **M1 Provider** | ✅ 全部闭合 | 鉴权 + 30s anti-entropy + 限流 + 指标 + 持久化（y-indexeddb / node:sqlite / 内存）；R-Tree 空间索引去 O(n) 全表扫描（2 万次 upsert 6226ms → **48ms**，129.3 倍） |
| **M2 渲染层** | 🚧 只读渲染 + 相机 | Canvas2D 渲染器 + 相机 + LOD；1 万元素 / 500 可见 ≈57fps，常驻堆 56.1MB |
| **M3 基础设施** | ✅ 最小闭环 | Relay + bootstrap 单进程；**真 Chrome 页面经 relay 连上原生节点并双向同步 Yjs 成功** |
| **M4 房间发现** | ✅ 三策略跑通 | S1 邀请链接（含密钥 fragment）/ S2 mDNS / S4 pubsub-peer-discovery |
| **M5 性能与体验** | 🚧 六轮迭代 | LOD、离屏缓存、增量渲染、抗锯齿、命中测试、撤销/重做、在线成员栏、元素编辑交互、多浏览器并发同房；**§11 六项本机可测硬指标全部实测** |
| **M6 加固与发布** | 🚧 第一轮 | 元素数限额、错误上报通道、监控快照、fuzz 烟测、快照恢复 |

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
| **fuzz 无崩溃**（v2.7） | 随机畸形输入不崩、不污染状态 | ✅ **33/33**，三种子（`20261230` / `1` / `987654321`）全绿 |
| **快照恢复**（v2.7） | 元素数 / 几何 / stateVector 一致 | ✅ Node 侧 `node:sqlite`：50 元素 → 销毁 → restore，三项全部一致 |

### 尚未做（DESIGN.md 中已如实标注）

- **跨网压测**：公网 relay、不同子网协作（需公网原生节点）
- **发布打包与内测包**：含浏览器端产物 —— **M6 第二轮的主线**
- **浏览器 WebRTC 打洞**（DCUtR 路径）
- **DHT 公网引导**（S3，浏览器不可用）
- **跨节点元素数硬限额**（需换 CRDT 模型，属 v2）
- **`MAX_PATH_POINTS`（2 万）** 仍只定义未强制
- 跨浏览器 + 跨后端组合恢复、崩溃中途的持久化恢复
- 跨网增量延迟、首屏可交互、Relay 中转带宽

## 目录结构

```
packages/
  core/    纯逻辑：Y.Doc schema、组帧、sync 编解码、空间索引、快照压缩、
           撤销栈、输入校验、元素数限额、协议常量
  net/     libp2p 层：node 工厂、YjsProvider、房间守卫、发现层、错误上报
  render/  渲染层：相机、视口、LOD、离屏缓存、增量渲染、命中测试、编辑交互
  app/     应用壳：房间编排、邀请链接、成员栏、元素编辑写回、持久化接入
  relay/   基础设施节点：Relay + bootstrap 单进程（不存业务数据）
tests/     unit / integration / net / perf / fuzz
tools/smoke/      Node 侧烟测脚本（26 条回归命令）
tools/browser/    真 Chrome E2E 页面与驱动（CDP）、esbuild 打包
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
npm run smoke:m6-fuzz       # M6：限额 / 计数一致性 / 错误上报 / 监控 / 快照恢复（33 断言）
```

> **fuzz 脚本可用 `M6_FUZZ_SEED` 覆盖种子**（默认 `20261230`）：
> `$env:M6_FUZZ_SEED='1'; npm run smoke:m6-fuzz`
>
> **回归必须串行单跑** —— 两个同机 libp2p 脚本并发会互相拖慢到秒级，计时类断言会误报。

## 环境要求

- Node >= 24.22.1（`node --version`）
- npm 11+
- 真 Chrome / Edge（`smoke:m3` / `m4b` / `m5b` / `m5c-e2e` / `m5d-e2e` / `m5e-e2e` 需要；脚本用 `mkdtemp` 起独立 profile，可与日常浏览器并存）

## 依赖矩阵

实查并锁定：`libp2p@3.6.2` / `@libp2p/gossipsub@17.2.9` / `@libp2p/circuit-relay-v2@4.2.22` /
`@libp2p/kad-dht@16.4.16` / `@libp2p/webrtc@8.0.5` / `yjs@13.6.33` / `y-protocols@1.0.7` /
`y-indexeddb@9.0.12` / `rbush@4.0.1`。

## 口径提醒

- 「去中心化」= **无中心化业务/状态服务器**。Relay / bootstrap 属必需基础设施，只做转发与引导，**不持有任何业务数据**；浏览器端无法真正零信令，必须先连可达的 relay 交换 SDP。
- **限额口径**：本地新增元素超限**硬拒绝**，**改已有元素仍允许**，**远端超限只告警不丢弃**（CRDT 语义下远端写入无法单方丢弃）。
- **yjs 的 `Y.Map.size` 是 O(n)**（`[...createMapIterator(this)].length`，全量物化）。在写入口读它会让复杂度变 O(n²) —— 本仓库的元素数统计改用 observer 维护的 O(1) 计数，详见 DESIGN.md §10.12.1。
- **阈值一律不放宽**。计时类断言偶发波动时是查产品代码，不是调门槛。

## 参考

- libp2p 文档：https://libp2p.io/docs/
- GossipSub / pub-sub 语义：https://libp2p.io/docs/pubsub/
- 浏览器 WebRTC 连通性：https://libp2p.io/docs/webrtc-browser-connectivity
- 浏览器节点可达性：https://libp2p.io/docs/browser-connectivity
