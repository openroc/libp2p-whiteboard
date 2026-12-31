/**
 * @libp2p-whiteboard/net —— libp2p 层。
 *
 * 分层原则（DESIGN.md §5）：net 不依赖 render。
 */
export * from './discovery.js'
export * from './guard.js'
export * from './provider.js'
export * from './errors.js'
export * from './status.js'
export * from './topology.js'
export * from './resilience.js'
export * from './version.js'
export * from './metrics-export.js'
export * from './node.js'
