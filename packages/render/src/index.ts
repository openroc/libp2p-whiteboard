/**
 * @libp2p-whiteboard/render —— 渲染层（M2：Canvas2D）。
 *
 * 分层（DESIGN.md §5）：render 只依赖 core，不依赖 net / app。
 *   - camera.ts：相机与视口（纯逻辑）
 *   - lod.ts：分级细节（纯逻辑）
 *   - scene.ts：Y.Doc + 空间索引 → 一帧要画的东西（纯逻辑）
 *   - renderer.ts：把 Scene 画到 Canvas2D（需要浏览器）
 *
 * 纯逻辑部分不碰 Canvas，可以在 Node 里直接单测。
 */
export * from './camera.js'
export * from './lod.js'
export * from './scene.js'
export * from './renderer.js'
