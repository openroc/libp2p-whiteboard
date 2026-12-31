/**
 * @libp2p-whiteboard/core 的**浏览器入口**。
 *
 * 为什么需要单独的入口：core 的主入口 `index.ts` 导出协议层
 * （protocol/auth、protocol/sync …），而协议层依赖
 * `uint8arrays` → `multiformats` → `node:crypto` 这条链——
 * 浏览器里 `node:crypto` 直接被 CORS 拦掉，整条链都跑不起来
 * （实测报 "Access to script at 'node:crypto' … blocked by CORS policy"）。
 *
 * 渲染层/数据层根本不需要协议层，所以这里导出一个**只含纯逻辑模块**的入口：
 *   - schema.ts       文档与元素读写
 *   - geometry.ts     包围盒 / 旋转 AABB
 *   - element-index.ts 元素 → 空间索引的接线
 *   - spatial-index.ts  R-Tree 封装
 *   - undo.ts         撤销/重做（Y.UndoManager 封装，只依赖 yjs）
 * 它们的浏览器可达依赖只有 yjs / rbush / quickselect / lib0，可以直接裸跑。
 *
 * ⚠️ 这是**浏览器工具链**用的入口，不是给最终产品用的：
 *    真正的应用（含 libp2p 传输层）需要打包器（esbuild/vite）处理整棵依赖树。
 */
export * from './schema.js'
export * from './geometry.js'
export * from './element-index.js'
export * from './spatial-index.js'
export * from './undo.js'
export * from './limits.js'
export * from './validation.js'
// M12：多语言文案与 base64url —— 纯 JS、无 Node 依赖，浏览器端直接可用。
//   顶栏的状态文案走 i18n；邀请链接 / 清单签名走 base64url。
export * from './i18n.js'
export * from './protocol/base64url.js'
