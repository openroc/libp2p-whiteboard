/**
 * `@libp2p-whiteboard/app` 的**浏览器入口**。
 *
 * 存在的理由：浏览器端要同时用到
 *   - net 的传输层（createBrowserNode / Libp2pYjsProvider / Awareness）
 *   - core 的撤销栈（createUndoController / LOCAL_ORIGIN）
 *   - app 的成员栏与补丁落文档（readMembers / setLocalMember / applyElementPatches）
 *
 * ⚠️ **必须打成同一个 bundle**（tools/browser/build-app-bundle.mjs）：
 *    这些模块都依赖 `yjs`，如果页面一部分用 esbuild 打包产物
 *    （内含一份 yjs）、另一部分用 import map 直接 import
 *    `/packages/core/dist/browser.js`（另一份 yjs），
 *    就会出现**两份 Yjs 实例** —— Provider 用的 doc 与撤销栈用的 doc
 *    不属于同一个类，撤销会直接失效（跨副本的 Y.Map 操作会损坏）。
 *    所以这里把三层的浏览器安全入口收成一个文件，由打包器统一处理。
 */
export * from './members.js'
export * from './editor.js'

// core 的浏览器安全入口（schema / geometry / undo；不牵协议层）
export {
  createUndoController,
  LOCAL_ORIGIN,
  type UndoController,
  type UndoOptions,
} from '@libp2p-whiteboard/core/browser'

// net 的浏览器入口：节点、Provider、Awareness、multiaddr、房间材料
export {
  createBrowserNode,
  Libp2pYjsProvider,
  Awareness,
  multiaddr,
  peerIdFromString,
  createDoc,
  elementsMap,
  stylesMap,
  metaMap,
  writeElement,
  readElement,
  readStyle,
  styleOf,
  parseInviteLink,
  buildInviteLink,
  base64UrlEncode,
  base64UrlDecode,
  deriveRoomMaterial,
  generateRoomKey,
  type RoomMaterial,
  type Element,
} from '@libp2p-whiteboard/net/browser'
