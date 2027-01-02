/**
 * @libp2p-whiteboard/net —— libp2p 层。
 *
 * 分层原则（DESIGN.md §5）：net 不依赖 render。
 */
export * from './discovery.js'
export * from './guard.js'
export * from './awareness.js'
export * from './provider.js'
export * from './errors.js'
export * from './status.js'
export * from './topology.js'
export * from './resilience.js'
export * from './version.js'
export * from './metrics-export.js'
export * from './node.js'
// 固定身份（持久化 peerId）—— 与浏览器入口共用同一份实现，
// 但**存储是注入式**的（不碰 globalThis.localStorage），所以 Node 侧也能跑。
export * from './identity.js'
// M12：慢节点识别 / 告警规则 / 灰度流程 / 兼容演练
export * from './slow-peers.js'
export * from './alerts.js'
export * from './rollout.js'
export * from './compat-drill.js'
// M12：指标落盘与推送。
// ⚠️ 本模块引用 `node:fs`，**只能**走 Node 入口；
//    浏览器 bundle 用 `net/src/browser.ts`，那里不导出本模块。
export * from './metrics-store.js'
