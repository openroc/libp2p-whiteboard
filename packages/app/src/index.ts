/**
 * @libp2p-whiteboard/app —— 应用壳：负责编排 core / net / render。
 *
 * 房间生命周期见 ./room.ts，持久化后端见 ./persistence.ts，
 * 在线成员栏见 ./members.ts，编辑结果落文档见 ./editor.ts。
 */
export * from './persistence.js'
export * from './room.js'
export * from './members.js'
export * from './editor.js'
// M12：顶栏状态条（状态机 → 文案/色调 + 迷你曲线数据）
export * from './statusbar.js'
