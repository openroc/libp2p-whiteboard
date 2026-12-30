/**
 * @libp2p-whiteboard/net —— libp2p 层。
 *
 * 分层原则（DESIGN.md §5）：net 不依赖 render。
 */
export * from './discovery.js'
export * from './guard.js'
export * from './provider.js'
export * from './errors.js'
export * from './node.js'
