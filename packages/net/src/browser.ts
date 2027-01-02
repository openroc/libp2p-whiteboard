/**
 * `@libp2p-whiteboard/net` 的**浏览器入口**。
 *
 * 与主入口 `index.ts` 的区别：主入口导出 `node.ts`，
 * 而 `node.ts` 顶层引用了 `@libp2p/tcp` / `@libp2p/mdns` / `@libp2p/kad-dht`
 * 等 Node-only 包；本入口只引用浏览器安全的模块，
 * 可直接被 esbuild（platform=browser）打进浏览器包。
 *
 * ⚠️ core 的符号是**逐个列出**而不是 `export *`：
 * core 的 protocol/constants 与 net/provider 都导出
 * `SYNC_PROTOCOL` / `AWARE_PROTOCOL`（值相同），
 * `export *` 同时存在会触发 TS2308「重复导出」编译错误。
 *
 * 打包方式见 tools/browser/build-browser-bundle.mjs。
 */
export * from './browser-node.js'
export * from './discovery.js'
export * from './guard.js'
export * from './awareness.js'
export * from './provider.js'
export * from './errors.js'
// 固定身份（持久化 peerId）—— 页面层用它把私钥从 localStorage 取出来交给节点
export * from './identity.js'

// 浏览器端要用 Awareness（provider 的构造参数之一），直接从 y-protocols 转出，
// 免得页面再去解析裸模块说明符（浏览器没有 import map 之外的解析能力）。
export { Awareness } from 'y-protocols/awareness.js'

// multiaddr：运行时地址必须转成 Multiaddr 对象（transportManager.listen 收的是 Multiaddr[]），
// 浏览器页面没有解析裸说明符的能力，这里一并转出。
export { multiaddr } from '@multiformats/multiaddr'

// 连接状态机（M7）与状态历史曲线（M12）——
// app 层的顶栏状态条要读这些类型（`packages/app/src/statusbar.ts`）。
export type {
  ConnectionState,
  ConnectionStatus,
  StatusCoverage,
  StatusListener,
  StatusSample,
  StatusSegment,
} from './status.js'

// peerIdFromString：libp2p 3.x 的 dialProtocol / dial 要的是 **PeerId 对象**，
// 传字符串会在 getPeerAddress 里炸 "multiaddrs[0].getComponents is not a function"。
export { peerIdFromString } from '@libp2p/peer-id'

// core 的纯逻辑层（协议编解码 + 元素 schema + 空间几何）
export {
  // constants
  TOPIC_PREFIX,
  AWARE_TOPIC_SUFFIX,
  MAX_UPDATE_BYTES,
  MAX_ELEMENT_COUNT,
  MAX_PATH_POINTS,
  ANTI_ENTROPY_INTERVAL_MS,
  AWARENESS_REFRESH_INTERVAL_MS,
  AWARENESS_TIMEOUT_MS,
  ORIGIN,
  deriveTopic,
  deriveRoomId,
  // bulk（大差量分片通道）
  BULK_TAG,
  BULK_THRESHOLD_BYTES,
  BULK_CHUNK_BYTES,
  MAX_BULK_BYTES,
  BulkAssembler,
  isBulkFrame,
  encodeBulkChunk,
  decodeBulkFrame,
  splitIntoChunks,
  // framing
  toBytes,
  encodeFrame,
  FrameReader,
  // sync
  SYNC_MESSAGE,
  encodeStep1,
  encodeStep2,
  readSyncFrame,
  readSyncStep1StateVector,
  stateVectorEquals,
  // rate limit
  DEFAULT_RATE_LIMIT,
  TokenBucket,
  KeyedRateLimiter,
  // auth
  ROOM_KEY_BYTES,
  base32Encode,
  sha256Bytes,
  hashToString,
  deriveRoomMaterial,
  generateRoomKey,
  validatePayload,
  // invite（S1 邀请链接：浏览器侧要能解析 fragment 里的房间密钥）
  base64UrlEncode,
  base64UrlDecode,
  buildInviteLink,
  parseInviteLink,
  // schema
  createDoc,
  elementsMap,
  stylesMap,
  metaMap,
  writeElement,
  writeElementText,
  writeStyle,
  readStyle,
  styleOf,
  readElement,
  // validation（恶意输入校验层）
  MAX_ELEMENT_ID_LENGTH,
  MAX_ABS_COORDINATE,
  isValidElementId,
  isFiniteNumber,
  validateGeometry,
  validateElement,
  isValidRect,
  // limits（元素数配额）
  DEFAULT_MAX_ELEMENT_COUNT,
  evaluateBudget,
  countElements,
  elementBudget,
  writeElementDetailed,
} from '@libp2p-whiteboard/core'
export type {
  Origin,
  ByteSource,
  SyncMessageType,
  SyncFrame,
  TokenBucketOptions,
  TokenBucketState,
  RoomMaterial,
  PayloadVerdict,
  InviteLinkInput,
  ParsedInviteLink,
  Element,
  ElementType,
  Style,
  RoomMeta,
  BulkHeader,
  ElementInvalidReason,
  ElementValidation,
  ElementBudget,
  ElementWriteRejection,
  ElementWriteResult,
  WriteElementOptions,
} from '@libp2p-whiteboard/core'
