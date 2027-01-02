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
// M12：顶栏状态条（状态机 → 文案/色调 + 迷你曲线数据）
export * from './statusbar.js'

// 浏览器持久化（IndexedDB）—— 独立模块，**不含 node:sqlite**，
// 所以可以被浏览器 bundle 直接引用（见 persistence-indexeddb.ts 顶部说明）。
export {
  openIndexedDbPersistence,
  IndexedDbPersistenceAdapter,
  DEFAULT_COMPACT_EVERY_UPDATES,
} from './persistence-indexeddb.js'

// ── render 层（相机 / 场景 / 命中测试 / 编辑交互 / Canvas2D 渲染）────────
//
// ⚠️ 逐个列出而不是 `export *`：render 与 core/net 有同名符号
//   （例如 core 的 `Element` 与 render 的 `SceneElement` 语义不同），
//   `export *` 冲突会在 tsc 阶段报 TS2308。
export {
  // camera
  createCamera,
  panCamera,
  zoomCameraAt,
  screenToWorld,
  worldToScreen,
  applyWorldTransform,
  applyCameraTransform,
  viewportOf,
  clampScale,
  MIN_SCALE,
  MAX_SCALE,
  // scene
  buildScene,
  countLive,
  // lod
  lodForScale,
  DEFAULT_LOD_THRESHOLDS,
  // hit-test
  elementHit,
  hitTest,
  hitTestAll,
  boxSelect,
  worldTolerance,
  distanceToPolyline,
  // interaction
  createEditorState,
  pointerDown,
  pointerMove,
  pointerUp,
  cancelEdit,
  resizeHandles,
  hitResizeHandle,
  previewGeometry,
  // renderer
  WhiteboardRenderer,
  // text（文字度量与排版口径：写入方与绘制方共用）
  measureTextBox,
  textFont,
  textFontSize,
  textLineHeight,
  textLines,
  DEFAULT_TEXT_FONT_SIZE,
  DEFAULT_TEXT_FONT_FAMILY,
  TEXT_LINE_HEIGHT,
} from '@libp2p-whiteboard/render'
export type {
  Camera,
  Viewport,
  TransformTarget,
  Scene,
  SceneElement,
  SceneStats,
  SceneOptions,
  EditorState,
  EditMode,
  ElementPatch,
  Geometry,
  ResizeHandleId,
  ResizeHandlePoint,
  HitTestOptions,
  WorldRect,
  LodTier,
  RenderOptions,
  RenderStats,
  Canvas2DLike,
  TextBox,
  TextMeasureContext,
} from '@libp2p-whiteboard/render'


// core 的浏览器安全入口（schema / geometry / undo；不牵协议层）
export {
  createUndoController,
  LOCAL_ORIGIN,
  type UndoController,
  type UndoOptions,
  // 空间索引：doc 变化 → 索引变化 的接线（app 层挂上它，
  // 渲染层就能按视口剔除，而不是每帧全表遍历）。
  SpatialIndex,
  attachElementIndex,
  type ElementIndexHandle,
  type SpatialItem,
  type Rect,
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
  writeElementText,
  writeStyle,
  readElement,
  readStyle,
  styleOf,
  parseInviteLink,
  buildInviteLink,
  base64UrlEncode,
  base64UrlDecode,
  deriveRoomMaterial,
  generateRoomKey,
  // 固定身份（持久化 peerId）：页面把 localStorage 适配器传进来
  loadOrCreateIdentity,
  refreshIdentityClaim,
  releaseIdentityClaim,
  identityStorageKey,
  type LoadedIdentity,
  type KeyValueStorage,
  type RoomMaterial,
  type Element,
} from '@libp2p-whiteboard/net/browser'
