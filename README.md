# libp2p-whiteboard

去中心化无限画布白板：**libp2p P2P 传输层 + Yjs CRDT 协同**。

> 完整技术方案（含可行性修正、版本矩阵、Provider 实现、部署、安全、性能与验收指标）见 **[docs/DESIGN.md](docs/DESIGN.md)**。

## 当前状态

**已完成（M0 骨架）**

- 依赖矩阵实查并锁定（`libp2p@3.6.2` / `@libp2p/gossipsub@17.2.9` / `yjs@13.6.33` / `y-protocols@1.0.7` / `@libp2p/ping@3.1.22`）
- Provider 核心路径本机烟测通过：双向差量同步、GossipSub 增量、Awareness 双通道、长度前缀组帧（**9/9 断言 PASS**）
- **编译产物（`packages/core` + `packages/net` 的真实 TS 实现）端到端跑通：10/10 PASS**（`npm run smoke:compiled`）
- relay 节点实测可启动并输出 multiaddr（tcp + ws 双监听）
- monorepo 骨架（npm workspaces）、TypeScript 工程（project references，`tsc -b`）

**未完成**

| 项 | 状态 |
|---|---|
| 鉴权（`peerIdFromPublicKey` 签名一致性）、限流、指标 | M1 待实现 |
| 30s anti-entropy 兜底 | M1 待实现 |
| 浏览器端（WebRTC / relay / DCUtR） | M3 待实现 |
| Canvas2D 渲染器、R-Tree 剔除接入、LOD | M2 待实现 |
| 持久化接入（y-indexeddb / SQLite） | M1 待实现 |

## 目录结构

```
packages/
  core/    纯逻辑：Y.Doc schema、组帧、sync 编解码、空间索引、快照压缩
  net/     libp2p 层：node 工厂、YjsProvider
  render/  渲染层：相机、视口（Canvas2D 待实现）
  app/     应用壳：房间编排、邀请链接
  relay/   基础设施节点：Relay + bootstrap 单进程（不存业务数据）
tests/     unit / integration / net / perf / fuzz
tools/smoke/  附录 A 的验证脚本（已跑通）
docs/DESIGN.md  方案正文
```

分层原则：`core` 不依赖 `net`/`render`（可单测）；`net` 不依赖 `render`；`app` 负责编排。

## 常用命令

```powershell
npm install                 # 安装依赖（npm workspaces，根目录 hoisting）
npm run build               # tsc -b 全量构建
npm run typecheck           # 类型检查
npm run smoke               # Provider 烟测（GossipSub + 差量 + Awareness + 组帧）
npm run smoke:compiled      # 编译产物端到端验证（真实 TS 包，10 项断言）
npm run smoke:sync          # 四通道同步烟测
npm run probe               # 校验各 @libp2p/* 包的导出符号
npm run relay               # 启动 Relay + bootstrap 节点（需先 npm run build）
```

## 环境要求

- Node >= 24.22.1（`node --version`）
- npm 11+

## 口径提醒

「去中心化」= **无中心化业务/状态服务器**。Relay / bootstrap 属必需基础设施，只做转发与引导，**不持有任何业务数据**；浏览器端无法真正零信令，必须先连可达的 relay 交换 SDP。

## 参考

- libp2p 文档：https://libp2p.io/docs/
- GossipSub / pub-sub 语义：https://libp2p.io/docs/pubsub/
- 浏览器 WebRTC 连通性：https://libp2p.io/docs/webrtc-browser-connectivity
