/**
 * @libp2p-whiteboard/core —— 纯逻辑层：无 UI、无网络依赖，可独立单测。
 *
 * 分层原则（DESIGN.md §5）：core 不依赖 net / render；net 不依赖 render；app 负责编排。
 */
export * from './protocol/auth.js'
export * from './protocol/base64url.js'
export * from './protocol/bulk.js'
export * from './protocol/constants.js'
export * from './protocol/framing.js'
export * from './protocol/invite.js'
export * from './protocol/manifest.js'
export * from './protocol/rate-limit.js'
export * from './protocol/sync.js'
export * from './protocol/version.js'
export * from './schema.js'
export * from './validation.js'
export * from './limits.js'
export * from './geometry.js'
export * from './element-index.js'
export * from './spatial-index.js'
export * from './snapshot.js'
export * from './undo.js'
export * from './i18n.js'
