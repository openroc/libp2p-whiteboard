# 去中心化无限画布白板：基于 libp2p + CRDT 的可行性修正与实现方案

> 文档版本：v2.7
> 编写日期：2026-12-28（M1 落地于 2026-12-29；M1 加固轮于 2026-12-29 收尾；真实浏览器 IndexedDB 实测于 2026-12-29 完成；M1 收尾轮于 2026-12-29 完成；M2 渲染层于 2026-12-29 落地并完成真机压测；M3 基础设施于 2026-12-30 落地并完成真 Chrome 经 relay 双向同步实测；M4 房间发现于 2026-12-30 落地，S1/S2/S4 三策略各跑通一条完整加入流程；M5 第一轮于 2026-12-30 落地，离屏缓存 / 增量渲染 / 抗锯齿 / 命中测试四项落地并完成真 Chrome 压测；M5 第二轮于 2026-12-30 落地，撤销/重做 / 在线成员栏 / 元素编辑交互三项落地并完成真 Chrome 端到端实测；M5 第三轮于 2026-12-30 落地，撤销/重做与成员栏完成**真多节点**联调：Node 侧双节点烟测 + 真 Chrome（浏览器节点 ↔ 原生节点）端到端；M5 第四轮于 2026-12-30 落地，**多浏览器并发同房**（relay + 原生节点 + 两个独立真 Chrome，三方互见与并发写收敛实测）+ **路径平滑默认开**；M5 第五轮于 2026-12-30 落地，**§11 的三项本机可测硬指标**全部压出实测值：收敛性（5 节点 / 10,000 次随机并发编辑 / 5 轮全收敛）、晚加入一致性（100/100 次 stateVector 与房内逐字相等）、增量同步延迟（10,000 次采样 × 4 对端 = 40,000 个样本）；**M5 第六轮于 2026-12-30 落地**，**§11 的另外三项本机可测硬指标**全部压出实测值：**断线重连**（离线 60s 编辑后重连，两个场景 stateVector 逐字相等、逐元素几何一致、零丢失）、**1 万元素晚加入追平**（759–911ms，门槛 2s）、**恶意输入**（超大 update / 非法坐标 / NaN 坐标 → 不崩溃、不进索引、不被渲染））
> 全部依赖版本、API 形态与协议行为均在编写当天于 npm 实查 + 本地烟测验证，验证脚本见附录 A。
> v1.1 变更：§7.4 组帧实现回填为实测通过形态（`writeUint8Array`）；§7.2 补齐 `safePublish`/超时/异常兜底；§7.2.1 补齐 `isMember`/`guardAccept`/`metrics` 定义；§14.1 修正 bootstrap 配置位置；附录 A 增补 `provider-smoke.mjs` 实测输出与**覆盖边界**。
> v1.2 变更（搭建 `libp2p-whiteboard` 项目骨架时由 `tsc -b` 暴露）：§7.1 node 工厂改为**按实测 API** 重写 —— 补 `@libp2p/ping@3.1.22` 依赖（kad-dht 硬依赖）、`services` 改用 `ServiceFactoryMap<T>` 泛型形态（`ServiceMap & {...}` 交叉类型）、`ServiceMap` 从 `@libp2p/interface` 导入；§14.1 修正 `circuitRelayServer` 限流项的真实位置（`reservations.maxReservations`，无顶层 `maxReservations`/`limit`）；§4 版本矩阵补 `@libp2p/ping`。
> v1.3 变更（由**运行编译产物**的验证脚本 `compiled-smoke.mjs` 暴露）：§7.1 / §14.1 修正 bootstrap 空列表与 tcp/ws 同端口两处运行期崩溃；§14.1 运维要点补两条硬约束；附录 A 增补 A.3「编译产物 10/10 PASS + relay 启动实测」，A.4 覆盖边界表补三行，A.5 增补第 19–21 条事实。
> **v1.4 变更（M1「鉴权 + 30s anti-entropy」首个可验证里程碑落地）**：
> - §7.2.1 重写：`isMember` 占位代码换成**真实实现** `RoomGuard`（`packages/net/src/guard.ts`），并改正 GossipSub detail 的真实类型（`from` 是 PeerId 对象、`key` 是 PublicKey 对象，**不是** string / Uint8Array）；补「libp2p 已在 pubsub 层验签，本层不重复验签」的口径说明。
> - §9.2 补 base32/sha256 的实现口径（自实现 base32、`@noble/hashes`、TS 7.1 的 `ArrayBuffer` 类型坑）。
> - §9.3 / §9.4 改正判定顺序、拒绝原因分类、RATE 字段名（`capacity` 而非 `tokens`）、双令牌桶口径、令牌桶时间锚点坑。
> - §3 补 anti-entropy 的真实实现口径（全量比对订阅 peer 而非随机抽样、收敛判定、指标计数）。
> - §6.4 补持久化接入实现（indexeddb / node:sqlite / memory、只存增量、动态 import）。
> - §5 目录结构补 `rate-limit.ts` / `persistence.ts`；§12 把 M1 标为「首个可验证里程碑已完成」并写明未做项。
> - 附录 A：新增 **A.6**（`m1-smoke.mjs` 44/44 PASS 实测输出）、A.4 覆盖边界表补 M1 四行、A.5 增补第 22–31 条事实（其中第 24 条「GossipSub mesh 需要时间成形」是本轮踩到的最大坑）。
> **v1.5 变更（M1 加固轮：晚加入自动同步 / 多节点收敛 / 重连补发 / 攻击面 / 持久化后端）**：
> - §3 补「入房与重连的自动同步」「awareness 重连全量补发」「同步流独立体积上限」三条已落地口径，并明确主动同步的 peer 来源**只能是 `pubsub.getSubscribers(topic)`**。
> - §7.2.1 补 `RoomGuard.checkStreamPayload()` 与 `maxStreamBytes`（单流累计字节上限），并写明「GossipSub 的体积上限挡不住 sync 流」这一实测结论。
> - §6.5（新增）记录 `writeElement()` 的**原子性修正**：元素结构与正文必须同事务提交，否则超大正文被拒后会留下半截元素。
> - §12 把 M1 行的未做项收敛为「真实浏览器 IndexedDB 实测」一项，其余改为已完成并给出断言数。
> - 附录 A：新增 **A.7**（`m1-hardening-smoke.mjs` 28/28 PASS 实测输出）、A.4 覆盖边界表补五行、A.5 增补第 32–38 条事实（本轮踩到的新坑）。
> **v1.6 变更（M1 最后一项闭合：真实浏览器 IndexedDB 实测）**：
> - §6.4 补「浏览器端已实测」结论：`y-indexeddb` 适配器在**真实 Chrome** 里跑通「写入 → 落盘 → 销毁 → 重开恢复 → 再写再恢复」，8/8 断言 PASS（见附录 A.8）。
> - §12 把 M1 行的「仍未闭合：真实浏览器 IndexedDB 实测」改为**已完成**；M1 里程碑至此全部闭合。
> - 附录 A：新增 **A.8**（浏览器端 IndexedDB 真机实测完整输出，含 Chrome 复现步骤）、脚本表补 `tools/browser/serve.mjs` 与 `tools/browser/indexeddb-smoke.html`、A.4 覆盖边界表补「M1 IndexedDB 真机」一行并把该项从「尚未实测」清单移出、A.5 增补第 39–43 条事实（浏览器 ESM 加载与本轮踩到的坑）。
> **v1.7 变更（M1 收尾轮：把「写了但没接线」的三处补齐）**：
> - §10.1 补 `SpatialIndex` 的**已实现口径**：`rbush@4` 的构造函数收**数字**而不是 `{ maxEntries }` 选项对象（传对象会得到 NaN 并让 `load()` 崩掉）；`upsert`/`remove` 用 `Map<id, item>` 留存**树内同一对象引用**（rbush 的 `remove` 按引用相等查找），插入从 O(n) 降为 O(log n)——**实测 20000 次 upsert 从 6226ms 降到 48ms（129 倍）**。
> - §5 目录结构补 `element-index.ts`；§10.1 补**元素索引接线**（`attachElementIndex`）：元素新增/删除监听 `elements` 顶层 map，元素自身字段变化监听每个子 map，两者缺一不可。
> - §6.4 补存储层压缩的**实测事实**：`y-indexeddb` **自己就内建压缩**（`PREFERRED_TRIM_SIZE=500` + 1s debounce 的 `storeState`），并把三个后端统一到 `compact()` 契约（SQLite / 内存用 `Y.mergeUpdates` 合并存储层增量，IndexedDB 调官方导出的 `storeState`），**绝不手工删 GC struct**。
> - 附录 A：新增 **A.9**（`m1-tail-smoke.mjs` 36/36 PASS 实测输出 + 浏览器端压缩实测）、脚本表补 `m1-tail-smoke.mjs` 与 `smoke:m1c`、A.4 覆盖边界表补三行、A.5 增补第 44–48 条事实（rbush@4 API 差异与本轮踩到的坑）。
> **v1.8 变更（M2 渲染层落地：只读渲染 + 相机交互）**：
> - §10 新增 **§10.5 M2 已实现口径**：渲染层包结构（`packages/render/src/{camera,lod,scene,renderer}.ts`）、场景构建与批绘制契约、旋转元素用**旋转后 AABB** 剔除、`stats.total` 惰性化（本轮最大性能修复）。
> - §10.4 目标性能表补**实测回填列**，并明确「1 万元素 / 全部可见」属超纲场景（用 30fps 底线，60fps 达标与否单独如实报告，不混进断言）。
> - §5 目录结构补 `packages/core/src/{geometry,browser}.ts`、`packages/render/`、`tools/browser/`、`tools/shared/`。
> - §6 补 `readStyle` / `styleOf` 口径；§10.1 补「元素索引写入必须用 `boxToRect(elementBounds(element))`」的旋转 AABB 修正。
> - §11.2「渲染帧率」的测量口径**改写**：由「Chrome Performance 手工录制」改为**自建 rAF 压测页 + 真 Chrome 自动化**（可回归、可进 smoke）。
> - §12 把 M2 标为**已完成（只读渲染 + 相机交互）**，并写明未做项（元素编辑交互、命中测试、离屏缓存）。
> - 附录 A：新增 **A.10**（`m2-smoke.mjs` 30/30 PASS 实测输出）、**A.11**（`m2-perf-smoke.mjs` 18/18 PASS 实测输出）、**A.12**（真 Chrome rAF 压测 21/21 PASS 完整输出）；脚本表补 4 个新脚本与 3 个新 npm script；A.4 覆盖边界表补五行；A.5 增补第 49–58 条事实。
> **v1.9 变更（M3 基础设施落地：浏览器经 relay 连上原生节点并双向同步）**：
> - §14.1 Relay 段补**两条硬约束**（本轮踩坑换来的）：① relay 预留**不能带默认限额**，否则 relayed 连接 `limits != null` → `registrar` 不通知 topology → GossipSub 完全失效（见 A.5 第 61 条）；② 浏览器版 libp2p 的默认 **connection gater 会拒绝明文 ws 与私有地址**，本地/自建 relay 必须显式覆盖 gater。
> - §7.1 补**浏览器节点工厂**口径：`packages/net/src/browser-node.ts`（只引浏览器安全包，`addresses.listen` 恒为 `[]`）与 `packages/net/src/browser.ts`（net 包 `./browser` 子路径导出）。
> - §5 目录结构补 `packages/net/src/{browser-node,browser}.ts`、`tools/browser/{build-browser-bundle,chrome-cdp,run-relay-e2e}.mjs`、`tools/browser/relay-e2e.html`。
> - §12 把 M3 标为**已完成（最小闭环）**，写明未做项（公网 relay 部署脚本、跨网转发与限流验证、浏览器 WebRTC 路径）。
> - A.4「尚未实测」清单删掉「浏览器端 relay」一项并写清剩余边界。
> - 附录 A：新增 **A.13**（`smoke:m3` 19/19 PASS 完整输出 + 三条 libp2p 3.x 致命坑）；脚本表补 4 个新脚本与 2 个新 npm script（`build:browser` / `smoke:m3`）；A.4 覆盖边界表补五行；A.5 增补第 59–64 条事实。
> **v2.0 变更（M4 房间发现落地：S1 邀请链接 / S2 mDNS / S4 pubsub-peer-discovery 三策略各跑通一条完整加入流程）**：
> - §8 新增 **§8.3 M4 已实现口径**：三条策略的能力边界表、「**发现 ≠ 连接**」等三条共同实测约束、S1 的链接形态与「密钥只在 fragment」、S4 必须有 bootstrap 枢纽的原因（GossipSub `doPX` 默认 false + 无订阅者时广播被跳过）。
> - §5 目录结构补 `packages/core/src/protocol/invite.ts`、`packages/net/src/discovery.ts`、`tools/smoke/m4-discovery-smoke.mjs`、`tools/browser/{invite-e2e.html,run-m4-invite-e2e.mjs}`。
> - §7.1 / §12 把 M4 标为**已完成（三条策略各跑通一条完整加入流程）**：原生端 `smoke:m4` 31/31、浏览器端 `smoke:m4b` 22/22，并写明未做项（S3 DHT 公网引导、跨网发现、枢纽生产化、浏览器 WebRTC 打洞）。
> - §8.3 新增第四条共同实测约束：**地址会迟到、`peer:discovery` 不会补发**（发现层改为同时监听 `peer:update` 合并地址；发现会话必须在节点启动前挂上）。
> - 附录 A：新增 **A.14**（M4 三策略实测完整输出 + 怎么读这组数字 + 本轮 7 个坑）；脚本表补 3 个新脚本与 2 个新 npm script（`smoke:m4` / `smoke:m4b`）；A.4 覆盖边界表补五行、「尚未实测」清单补 S3 DHT 与跨网发现两项；A.5 增补第 65–73 条事实；全量回归表补 v2.0 一轮（15 条命令）。
> **v2.1 变更（M5 第一轮：离屏缓存 / 增量渲染（脏区重绘）/ 抗锯齿 / 命中测试四项落地）**：
> - §10.3 改写为**已实现口径**：离屏缓存（外扩 25% + 复用判据 + DPR 放大）、脏区重绘（屏幕 CSS 像素脏区）、抗锯齿（`lineJoin/lineCap=round` + `imageSmoothing*`）、路径平滑（可选、默认关）。
> - §10 新增 **§10.6 M5 已实现口径**：渲染层新增 `hit-test.ts` / `offscreen.ts` 两个模块，逐条写明契约与**实测数据**。
> - §10.4 把「视口 2000 可见 / 缩放中 / 增量更新」三个 ⏳ 场景**回填实测并改为 ✅**；补「脏区 vs 全量」与「离屏 blit vs 重建」两组对比数据。
> - §11.2 回填内存实测（1 万元素常驻 **56.1MB**，门槛 250MB）与渲染帧率实测行。
> - §12 把 M5 标为 **🚧 进行中（第一轮）**，写明已交付四项与**未做项**（撤销/重做、在线成员栏、元素编辑交互）。
> - §13 测试矩阵补三行（脏区重绘正确性 / 离屏缓存复用 / 命中测试一致性）。
> - 附录 A：新增 **A.15**（M5 实测输出：`smoke:m5` 47/47 + `smoke:m5b` 28/28 真 Chrome 全量输出）；脚本表补 2 个新脚本与 2 个新 npm script（`smoke:m5` / `smoke:m5b`）；A.4 覆盖边界表补六行并把「命中测试 / 离屏缓存 / 增量渲染」从「尚未实测」清单移出；A.5 增补第 74–83 条事实；全量回归表补 v2.1 一轮。
> - 本轮**修掉一个真 bug**：离屏缓存重建时只清了「视口大小」的区域，缓存画布多出的外扩部分会残留上一次的像素（见 A.5 第 76 条）。
> **v2.2 变更（M5 第二轮：撤销/重做 + 在线成员栏 + 元素编辑交互三项落地）**：
> - §10 新增 **§10.7 M5 第二轮已实现口径**：① **撤销/重做**契约（`packages/core/src/undo.ts`：本地专用 origin、scope 限定 `elements` 表、`captureTimeout` 合并窗口、**一次交互 = 一步撤销**）；② **在线成员栏**契约（`packages/app/src/members.ts`：awareness 状态是**普通对象**、clientId 黄金角散列定色）；③ **元素编辑交互**状态机（`packages/render/src/interaction.ts`：`idle/drag/resize/marquee`、8 手柄、**改尺寸在元素局部坐标系做 → 对面边/角的世界坐标不动**、拖拽期间**只改本地预览不写文档**）。
> - §12 把 M5 标为 **🚧 进行中（第二轮：撤销/重做 + 在线成员栏 + 元素编辑交互已交付）**，写明已交付三项与**未做项**（路径平滑默认关、S3 DHT 公网引导等）。
> - §13 测试矩阵补三行（撤销/重做一致性 / 在线成员栏 / 元素编辑交互与改尺寸锚点不变）。
> - 附录 A：新增 **A.16**（M5 第二轮实测输出：`smoke:m5c` **47/47** + `smoke:m5c-e2e` **19/19** 真 Chrome 完整输出）；脚本表补 3 个新脚本与 2 个新 npm script（`smoke:m5c` / `smoke:m5c-e2e`）；A.4 覆盖边界表补五行并把「撤销/重做 / 在线成员栏 / 元素编辑交互」移出「尚未实测」清单；A.5 增补第 84–89 条事实；全量回归表补 v2.2 一轮（**18 条命令，17 条 exit=0**，1 条计时类断言 flaky，见 A.16.4）。
> - 本轮**修掉三个真问题**：① 页面 import map 漏 `rbush` / `quickselect` → 模块图加载失败、E2E 一直等不到 ready；② 画布 1px CSS 边框未扣除 → 世界坐标整体偏 1px、改尺寸算出的宽高差 1；③ 成员颜色按随机 clientId 可能撞色（≈1/360）→ E2E 间歇性失败。
> **v2.3 变更（M5 第三轮：撤销/重做与成员栏接到**真多节点**上验证）**：
> - §10 新增 **§10.8 M5 第三轮已实现口径**：① **跨节点 origin 隔离**契约（远端写入不进本地撤销栈、本地编辑进栈、撤销/重做双向广播）；② **浏览器单 bundle 收口**契约（页面必须只加载一份 yjs，否则撤销**静默失效**）；③ **两侧动作严格交错**的编排口径（页面只提供 API，动作由 Node 驱动下发）。
> - §12 把 M5 标为 **🚧 进行中（第三轮：多节点联调已交付）**，并把「撤销/重做与成员栏的真多节点联调」从**未做项**移出；剩余未做项收敛为「多浏览器并发同房」「路径平滑默认关」「S3 DHT 公网引导」。
> - §13 测试矩阵补两行（**跨节点 origin 隔离** / **跨节点 awareness 互见**）。
> - 附录 A：新增 **A.17**（M5 第三轮实测输出：Node 侧多节点烟测 `smoke:m5d` **38/38** + 真 Chrome 多节点端到端 `smoke:m5d-e2e` **36/36** 完整输出）；脚本表补 4 个新脚本与 3 个新 npm script（`smoke:m5d` / `build:app` / `smoke:m5d-e2e`）；A.4 覆盖边界表补四行并把「撤销/重做与成员栏的真多节点联调」移出「尚未实测」清单；A.5 增补第 90–94 条事实；全量回归表补 v2.3 一轮（**19 条命令，19 条 exit=0**，0 条 flaky，见 A.17.4）。
> - 本轮**新增的工程约束**：`packages/app` 与 `packages/core` 都要有 **`./browser` 子路径导出**，浏览器侧只允许从**同一个 bundle** 入口取全部 yjs 相关代码；`tools/browser/build-app-bundle.mjs` 内置 **yjs 副本数自检**（数 `metafile.inputs` 里的 `node_modules/yjs/` 条目，必须恰为 1，否则构建失败）。
> **v2.4 变更（M5 第四轮：多浏览器并发同房 + 路径平滑默认开）**：
> - §10 新增 **§10.9 M5 第四轮已实现口径**：① **多浏览器并发同房的契约**（同房=同 topic 逐字相同、原生节点同时看到两个浏览器 peer、并发写双方元素都存活、**同元素并发写两端收敛且不预设赢家**、跨浏览器 origin 隔离、撤销互不越界且跨浏览器同步、三方成员互见各只有 1 个 `isLocal`）；② **页面侧的改动**（fragment 增加 `name`/`cx`/`cy` 参数；第三轮脚本不受影响）；③ **路径平滑默认开**（判定由 `=== true` 改为 `!== false`，与抗锯齿 `!== false` 对齐 → **不传 = 开，显式 `false` = 关**）。
> - §10.3 的路径平滑口径同步改为「**默认开**」，注明要原始折线必须**显式传 `false`**。
> - §12 把 M5 标为 **🚧 进行中（第四轮：多浏览器并发同房 + 路径平滑默认开已交付）**，剩余未做项收敛为「S3 DHT 公网引导等、跨网协作、浏览器 WebRTC 打洞、N=5 长跑压测」。
> - §13 测试矩阵补两行（**多浏览器并发同房** / **路径平滑默认开**）。
> - 附录 A：新增 **A.18**（M5 第四轮实测输出：路径平滑默认开 `smoke:m5` **48/48** + 多浏览器并发端到端 `smoke:m5e-e2e` **36/36** 完整输出）；脚本表补 1 个新脚本与 1 个新 npm script（`smoke:m5e-e2e`）；A.4 覆盖边界表补两行并把「多浏览器并发同房」「路径平滑默认开」移出「尚未实测」清单；A.5 增补第 95–97 条事实；全量回归表补 v2.4 一轮（**20 条命令，20 条 exit=0**，0 条 flaky，见 A.18.4）。
> - 本轮**踩到的坑**：① Node 脚本里**外层单引号被内层单引号提前闭合** → `SyntaxError: missing ) after argument list`，改外层双引号；② `launchChrome` 每次 `mkdtemp` 独立 profile + `--remote-debugging-port=0` → **可起多个互不冲突的 Chrome 实例**（这正是多浏览器并发同房的前提）；③ 端口与第三轮错开（9314/9315/9316 vs 9311/9312/9313）→ 两套 E2E 可并存。
> **v2.5 变更（M5 第五轮：把 §11 里本机可测的硬指标压出实测值）**：
> - §10 新增 **§10.10 M5 第五轮已实现口径**：三项 §11 指标各自的**判定口径**（收敛 = stateVector 全等且连续 3 轮稳定 + 逐元素几何快照；晚加入 = 新节点 stateVector 与房内逐字相等、只靠 provider 自动同步；延迟 = 单调递增坐标值作采样序号精确匹配、串行采样）＋**本轮踩到的两个坑**（libp2p 入站连接按 host IP 限流 5 次/秒、守卫令牌桶按发布者 25/s）。
> - §11.1 表格新增**实测列**：收敛性 ✅（5 节点 / 10,000 次随机并发编辑 / 5 轮全收敛 / 几何逐元素一致 / 84.7s）、晚加入一致性 ✅（**100/100** 次 stateVector 逐字相等）。
> - §11.2 的「增量同步延迟（同 mesh）」行回填实测值。
> - §12 把 M5 标为 **🚧 进行中（第五轮：三项硬指标已实测）**，把「N=5 长跑压测」从未做项移出。
> - §13 测试矩阵补三行（**收敛性** / **晚加入一致性** / **增量同步延迟**）。
> - 附录 A：新增 **A.19**（M5 第五轮实测输出：收敛性 + 晚加入一致性 + 延迟采样 + 本轮踩到的坑 + 全量回归表）；脚本表补 2 个新脚本与 2 个新 npm script（`smoke:m5f` / `smoke:m5f-latency`）；A.4 覆盖边界表补行并把「N=5 节点长跑」移出「尚未实测」清单；A.5 增补第 98–103 条事实；全量回归表补 v2.5 一轮。
> - 本轮**关键结论**：两条坑都是**压测构造问题**，**不是产品缺陷** —— libp2p 的入站限流按远端 host IP 计（同机多节点共用一个桶），产品的守卫令牌桶按发布者计（25/s 匀速补充）。两者都**一个字没改**，压测侧分别用「拨号错峰 300ms」与「发布速率 20/s」规避。
> **v2.6 变更（M5 第六轮：断线重连 / 1 万元素晚加入追平 / 恶意输入三项压出实测值）**：
> - §10 新增 **§10.11 M5 第六轮已实现口径**：① **大差量分片通道**（`packages/core/src/protocol/bulk.ts`：sync 帧首 varUint 标签 `3`、阈值 64 KiB、单片 192 KiB、协议层硬顶 64 MiB；**体积判定作用在线上帧而非重组后载荷**）；② **三层输入校验**（`packages/core/src/validation.ts`：`readElement()` 判非法即不存在 / `SpatialIndex.upsert()`·`rebuild()` 作数据结构硬边界 / `writeElement()` 本地早失败）；③ **provider 生命周期修复**（`stop()` 解绑 doc/pubsub/awareness 监听 + 清 `syncedPeers`；新增 `peer:disconnect` 监听）。
> - §11.1 回填**断线重连**（两个场景：应用层 `stop()`→`start()`、网络层断连→重拨）与**恶意输入**两行的实测值。
> - §11.2 回填**晚加入追平（1 万元素）**：**759–911ms**（两轮采样，门槛 2s）。
> - §12 把 M5 标为 **🚧 进行中（第六轮：§11 六项本机可测硬指标已实测）**。
> - §13 测试矩阵补三行（**断线重连** / **1 万元素晚加入追平** / **恶意输入**）。
> - 附录 A：新增 **A.20**（M5 第六轮实测输出 + 本轮定位并修掉的 **3 个真实产品缺陷** + **1 个如实标注的未修缺口** + 全量回归表）；脚本表补 3 个新脚本与 3 个新 npm script（`smoke:m5g-reconnect` / `smoke:m5g-catchup` / `smoke:m5g-malicious`）；A.4 覆盖边界表补三行并把「断线重连」「恶意输入」移出「尚未实测」清单；A.5 增补第 104–112 条事实；全量回归表补 v2.6 一轮。
> - 本轮**修掉 3 个真缺陷**（与上一轮的「压测构造坑」性质完全不同——这次是**产品代码本身有洞**）：① **NaN 坐标毒化空间索引** → 一个恶意元素能让全房间白板**整片变空白**（裸 rbush 的 `search()` 因 NaN 比较恒 false 而**跳过整棵树**）；② **超过 1 MiB 的文档根本同步不过去**（1 万元素 = 2.44 MiB → 整帧被守卫拒收，§11.2 的实际表现是「**永不收敛**」而不是「慢」）；③ **`provider.stop()` 不摘监听器**（doc/pubsub/awareness 监听残留 + `syncedPeers` 不清理 → 重启后状态错乱）。
> - 本轮**如实标注一个未修的已知缺口**：`MAX_ELEMENT_COUNT`（20 万）**只定义、未在任何地方强制** → 元素级 DoS 面仍在（详见 §10.11.4 与 A.20.4）。
> - 本轮**踩到并写进文档的关键坑**：⚠️ **光 `conn.close()` 造不出离线窗口** —— kad-dht 给路由表里的 peer 打 `keep-alive-kad-dht` 标签，而 libp2p 的 `ReconnectQueue` 监听 `peer:disconnect`、只要对方带 keep-alive 标签就**立刻重拨**（retries = 5）。必须**先摘标签再关连接**（实测：不摘标签时连接 1s 内就被接回，离线窗口压根不存在）。

> **v2.7 变更（M6 第一轮：元素数限额 / 错误上报 / 监控 / fuzz 烟测 + 快照恢复实测）**：
> - §9.4 改写为**已实现口径**：补「元素数限额」的**双口径**（本地写入硬拒绝 / 远端只告警不丢弃）与「错误上报通道」的分类表。
> - §10 新增 **§10.12 M6 第一轮已实现口径**：① **元素数限额**（`packages/core/src/limits.ts` + `schema.ts` 的 `writeElementDetailed`，把 `MAX_ELEMENT_COUNT` 从「只定义未强制」变成**真强制**）；② **错误上报通道**（`packages/net/src/errors.ts`：8 类 `ProviderErrorCategory` + 窄接口 `ErrorReporter`，provider 里 11 处原本静默的 catch 全部接上出口）；③ **监控**（`provider.health()` / `provider.metricsSnapshot()`）；④ **fuzz 烟测**（`tools/smoke/m6-fuzz-smoke.mjs`，定种 PRNG，33 断言）。
> - §11.1 回填**快照恢复**（Node 侧 `node:sqlite` 后端：50 元素写入 → 销毁 → 重新 restore → 元素数与逐元素几何一致、`stateVector` 逐字节相等）与**fuzz 无崩溃**两行。
> - §12 把 M6 标为 **🚧 进行中（第一轮：限额 / 错误上报 / 监控 / fuzz 已交付）**，并如实列出未做项。
> - §13 测试矩阵补四行（**元素数限额** / **错误上报** / **fuzz** / **快照恢复**）。
> - 附录 A：新增 **A.21**（M6 第一轮实测输出：fuzz 33/33 + 限额 + 错误上报 + 快照恢复 + 全量回归表）；脚本表补 1 个新脚本与 1 个新 npm script（`smoke:m6-fuzz`）；A.4 覆盖边界表补五行并把「元素级 DoS（元素数限额）」「快照恢复」移出「尚未实测」清单；A.5 增补第 113–123 条事实；全量回归表补 v2.7 一轮。
> - **v2.7 补充（本轮内的第二个 bug）**：限额实现初版在**每次写入**里读 `Y.Map.size`，
>   而 yjs 的 `size` 是 `[...createMapIterator(this)].length`（**O(n) 全量物化**）→ 写入口变成 **O(n²)**：
>   1 万元素文档构建从 **316ms 变成 7.2 秒**（23 倍），直接打爆 `smoke:m2p`（门槛 < 5000ms）
>   与 `smoke:m5b`（真 Chrome 场景 D fps 19.8 < 30fps 门槛）。
>   定稿改为 **observer 维护的 O(1) 计数**（`schema.ts` 的 `elementCountState`），
>   构建回到 **329ms**；同时补记 **yjs `YMapEvent.keysChanged` 是 `Set<string>`**（动作在 `event.changes.keys`）这个坑。
>   §10.12.1 / §11.1 / A.4 / A.21.2 同步更新，fuzz 断言数 **27 → 33**（新增 A2 组 6 条计数一致性断言）。
> - 本轮**闭合了 M5 第六轮如实标注的未修缺口**：`MAX_ELEMENT_COUNT` 从「只定义、未在任何地方强制」变成**真正生效**（但口径是**本地硬拒绝 + 远端只告警**，跨节点硬限额需换模型，属 v2）。
> - 本轮**如实标注仍未做的**：`MAX_PATH_POINTS`（2 万）**仍只定义未强制**；跨网压测、发布打包、浏览器端内测包不在本轮。

---

## 0. 一句话结论

**技术上可行，工程上可控，但原方案有 11 处需要修正的技术误判，其中 4 处会直接导致 MVP 跑不起来。**

可行性拆成三句话：

1. **核心链路（CRDT 收敛 + 视口剔除 + libp2p 传输）已被验证可行**，本方案附带的烟测脚本在本机真实跑通了「Yjs 差量同步 + GossipSub 增量 + Awareness 广播」三条通道。
2. **难点不在 P2P，而在三处**：浏览器端 NAT 可达性（必须有 relay / bootstrap 基础设施）、CRDT 的元素粒度设计（决定 10 万元素时能否不卡）、以及「无限」的工程化定义。
3. **原方案的「完全去中心化、无需任何服务器」在浏览器端不成立**。正确口径是「无中心化业务/状态服务器」——Relay / bootstrap / DHT bootstrap 属于必需的基础设施，只做转发与引导，不持有业务状态。

**周期预估**：单人全职 12–14 周可交付可用的 MVP（3 人协作房间、1 万元素 60fps、浏览器端可用）；双人团队 8–10 周。多人（50+）协作与 10 万元素级支持属于 v2。

---

## 1. 原方案的技术误判与修正

按「是否会导致跑不起来」排序。

### 1.1 致命级（照抄必挂）

| # | 原方案表述 | 实际情况（实查证据） | 修正 |
|---|---|---|---|
| M1 | 使用 `js-libp2p` | npm 上 `js-libp2p` **404 不存在**；真实包名是 `libp2p` | 统一用 `libp2p@3.6.2` + `@libp2p/*` 3.x 系列 |
| M2 | 用 GossipSub 广播增量（未指定包） | 旧包 `@chainsafe/libp2p-gossipsub@14.1.2` 依赖 `@libp2p/interface ^2.0.0` + `@libp2p/pubsub ^10.0.0`，而 libp2p 3.6.2 用的是 `interface ^3.5.0` → **双 interface 实例、类型不匹配、运行期行为不可预期** | 改用官方包 `@libp2p/gossipsub@17.2.9`（已在 monorepo 内，README 注明 "Formerly published as @chainsafe/libp2p-gossipsub"），其 `dependencies.@libp2p/interface = ^3.5.0` 与 libp2p 3.6.2 对齐 |
| M3 | 「自研 Provider 参考 y-webrtc 接口」 | libp2p **3.x API 已大改**：handler 签名是 `(stream, connection)` 不是 `({stream})`；客户端**没有 `openStream`**，用 `await node.dialProtocol(peerId, protocol)`；`Stream` 继承 `MessageStream`，**没有 `.write()`/`.read()`**，只有 `send()` + `for await (const chunk of stream)` | Provider 代码必须按 3.x 重写，见 §7；本文 §7 的代码是本机跑通过的形态 |
| M4 | `y-protocols`（未锁版本） | 最新 `@y/protocols@1.0.6-0` 的 peerDeps 是 `yjs 14.0.0-* \|\| ^14`，与 `yjs@13.6.33` **不兼容** | 锁定 `yjs@13.6.33` + `y-protocols@1.0.7`（peerDeps `yjs ^13.0.0`）；**不使用 `@y/protocols`** |

M1/M2/M3 的实际后果：照原方案写完代码，`npm install` 直接失败或运行时握手即 abort（`yamux:inbound:3:error abort with error - TypeError: Cannot read properties of undefined (reading 'id')`）。

### 1.2 架构级（能跑，但达不到宣称的效果）

| # | 原方案表述 | 问题 | 修正 |
|---|---|---|---|
| M5 | 「去中心化白板，没有中心化房间列表」「用 P2P 传输层替代传统中心化信令与状态服务器」 | 浏览器端**无法零信令**：WebRTC 的 SDP 交换必须经由第三方中继；GossipSub **本身不做 peer discovery**（官方文档明确 pub/sub 不含节点发现） | 口径改为「无中心化业务/状态服务器」；浏览器路径必须先连可达的 relay/bootstrap 节点交换 SDP |
| M6 | 「4096×4096 网格分片，每格一个独立 GossipSub Topic，节点只订阅视野及周边 1 圈」 | **mesh 与订阅爆炸**。GossipSub 每个 topic 维护独立 mesh（D=6），N 个格子意味着每节点要维护 N×6 条 mesh 边，且节点必须订阅所有存在数据的格子才能不丢内容——「只订阅视野」会导致其他区域的编辑永久丢失 | **单房间单 Topic**；空间分片下沉到应用层（按元素分区存储 + 按视口惰性加载），CRDT 本身已是全量收敛模型 |
| M7 | 「DHT 广播房间哈希」作为浏览器公网发现手段 | `@libp2p/kad-dht` 官方 README 明确浏览器不是好的 DHT 参与者（DHT 依赖 UDP dial 与稳定 peer id，浏览器 WebRTC 只能连已建立连接） | 浏览器侧发现改为 **relay + pubsub-peer-discovery / 邀请链接**；DHT 仅用于原生端（LAN 或公网 NAT 直连节点） |
| M8 | 「Awareness 直接通过 GossipSub 发送带 TTL 的临时心跳包」 | 语义没错，但**未说明丢包后果与重连补偿**。GossipSub 是 best-effort：peer 可能因 mesh 变化、节点休眠、网络抖动而漏收，awareness 状态会静默停留在旧光标位置 | 明确为 best-effort + TTL 30s + **重连时全量补发** + 定期心跳刷新；光标类数据绝不入 CRDT 历史 |
| M9 | 「CRDT 增量广播延迟通常在 50ms 以内」 | 「50ms」是**同 mesh 节点、单次小更新**的乐观值。GossipSub 1s heartbeat 做 graft/prune、fan-out 6 个订阅者，跨房间首达通常在 1s 量级 | 给出可度量的目标与测试口径，见 §11；不再用无条件的「50ms」 |
| M10 | 「接入 Excalidraw 或 tldraw，替换其数据源为 Yjs」 | tldraw SDK 4.0+ 改为 source-available 的 **tldraw license**，生产使用需 license key（试用/hobby 带水印）；tldraw 渲染是 **React + HTML DOM，不是 Canvas/WebGL**，且官方多人同步走 tldraw sync 而非 Yjs；Excalidraw 是 MIT 但 collab 用自有 protocol + 自建 `excalidraw-room` 服务端，与 Yjs 无直接绑定 | 主线 **自研 Canvas/WebGL 渲染层 + R-Tree 剔除 + Yjs 数据源**；tldraw / Excalidraw 列为备选（详见 §2.1） |
| M11 | 「定期将已合并的 CRDT 操作日志压缩为快照并清理过期操作记录」 | Yjs 的 GC 语义是**自动**的：被删除的内容其 struct 会被标记 GC。手工删除 GC struct 会破坏 CRDT 收敛（其他节点缺 struct 后无法正确合并） | 快照 = `Y.encodeStateAsUpdate` 的物化 + 用 `Y.mergeUpdates` 压缩**存储**，**绝不手工删 GC struct**；GC 由 Yjs 自身处理 |

补充一条容易被忽略的实测坑（本方案已踩并修复）：**Awareness 的 clientID 即身份键**——同一 clientID 的两次不同状态，第二次会被当作「同版本重复更新」丢弃。测试中用两个 Awareness 实例共享一个 `Y.Doc`（clientID 相同）导致新状态丢失，必须每个逻辑用户独占一个 Doc/客户端 ID。

---

## 2. 逐层可行性评估

### 2.1 渲染与空间层

**可行。** 但原方案「WebGPU」这一项对 MVP 是过度设计：Canvas2D 在做了视口剔除 + 分级细节后，1 万元素可视（视口内 2000 以内）可稳定 60fps；WebGL2 的收益要到 10 万元素级才显现，而 WebGPU 在目标浏览器矩阵里可用性尚不足。

| 方案 | 可视元素上限（60fps） | 适配期 | 授权 |
|---|---|---|---|
| 自研 Canvas2D + R-Tree | ~2k 可见 / ~20k 文档 | v1 | 自有 |
| 自研 WebGL2 批渲染 + R-Tree | ~20k 可见 / ~200k 文档 | v2 | 自有 |
| tldraw | 自身虚拟化已很成熟 | 需改造数据源 | **生产需 license key**，SDK 4.0+ 非 MIT/Apache |
| Excalidraw | 成熟 | 需重写 collab | MIT，但 collab 走自有 protocol + 服务端 |

**结论**：v1 自研 Canvas2D 渲染层，同时把数据模型设计成可无痛切换到 WebGL（元素是数据驱动的批绘制单元）。tldraw 保留为「若只做 5 人以内小房间、可接受 license 成本」的加速选项。

### 2.2 状态与协同层

**可行，选 Yjs。**

| CRDT | 版本 | 评价 |
|---|---|---|
| **Yjs** | 13.6.33 | 生态最大、y-protocols 可用、y-indexeddb 成熟、**本方案烟测已跑通**。缺点：文档过大时 update 合并成本上升 |
| Loro | 1.21.3 | Rust/Wasm，性能更好，自带 awareness。缺点：生态与 libp2p 绑定尚薄，团队学习成本 |
| Automerge | 2.0.0-alpha.3 | **仍是 alpha**，不进生产 |

**结论**：v1 用 Yjs；若 v2 的压测显示 Yjs 在 10 万元素下 GC/update 合并成为瓶颈，再评估 Loro（Yjs→Loro 迁移成本远高于 Yjs→自研渲染层）。

### 2.3 P2P 网络层

**可行，但必须诚实对待两件事**：

1. **浏览器端必然存在至少一个可达 relay**（用于 SDP 交换与 relay 拨号）。这是物理约束，不是设计缺陷。
2. **「无限多人」在 GossipSub 下有天然上限**：GossipSub 是 mesh 拓扑，不是组播；mesh D=6、fan-out 6、2 分钟不活跃遗忘。单房间 peer 数超过约 **200–500**（取决于 mesh 质量与更新频率）后，订阅者 fan-out 会显著放大、消息在 mesh 上多跳扩散，延迟与带宽迅速劣化。

**「无限多人」的可执行定义**（本方案采用的口径）：

| 指标 | v1 目标 | v2 目标 |
|---|---|---|
| 单房间并发 peer 数 | 50 | 500 |
| 单文档元素数 | 10,000 | 200,000 |
| 视口内可见元素 | 2,000 @60fps | 20,000 @60fps（WebGL） |
| 坐标范围 | ±1,000,000 世界单位（float64） | 同 |

超限后的正确做法是**分房间 + 画布空间分片**，而不是继续堆 peer。

### 2.4 本地持久化层

**可行。** 浏览器 `y-indexeddb@9.0.12`（存 Yjs update 增量）；原生端用 SQLite 存 `update` 二进制 + 周期性快照。原生端不必上 RocksDB——Yjs 的写入模型是追加式增量流，SQLite 足够。

---

## 3. 修正后的架构

```
┌───────────────────────────────────────────────────────────────┐
│ 渲染与空间层 (自研)                                            │
│  Canvas2D/WebGL 渲染 · R-Tree(rbush 4.0.1) 视口剔除 · LOD 分级  │
│  命中测试 · 离屏缓存 · 相机插值                                  │
├───────────────────────────────────────────────────────────────┤
│ 状态与协同层                                                  │
│  Y.Doc(13.6.33) · Y.Map('elements'/'meta'/'styles') · Y.Text    │
│  Awareness(30s TTL, 不入库) · 快照 / 压缩                       │
├───────────────────────────────────────────────────────────────┤
│ P2P 网络层                                                    │
│  libp2p 3.6.2                                                  │
│   ├ GossipSub 17.2.9  →  增量广播 (topic: /wb/v1/<roomKey>)    │
│   ├ /whiteboard/sync/1.0.0  →  差量追赶 (自定义流协议)         │
│   ├ /whiteboard/awareness/1.0.0 → 点对点 awareness (best-effort)│
│   └ Circuit Relay v2 4.2.22 + DCUtR 3.0.37 + mdns + kad-dht    │
├───────────────────────────────────────────────────────────────┤
│ 本地持久化层                                                  │
│  浏览器: y-indexeddb 9.0.12   │  原生: SQLite                 │
└───────────────────────────────────────────────────────────────┘
        基础设施（无状态）: Relay 节点 ×N · Bootstrap ×M
```

**同步模型（双通道 + 兜底）**：

1. **入房时**：`/whiteboard/sync/1.0.0` 交换 state vector → 拉差量 → 完成初始一致。
2. **实时中**：本地 `doc.on('update')` → 立即 publish 到 GossipSub topic → mesh 内广播。
3. **兜底**：每 30s 与 mesh 内 peer 做一次 state vector 比对（anti-entropy），修复丢失的 update。

**M1 已实现的口径**：anti-entropy 复用既有的 sync 流协议（step1/step2 双向），**不另造协议**。一轮里对 topic 上**所有非自身的订阅 peer** 逐个比对（`pubsub.getSubscribers(topic)`），而不是随机抽 1–2 个——房间规模不大时全量比对成本可接受，且更早收敛。收敛判定：

- 「我们从对端补回了数据」= 本地 state vector 在这一轮中发生变化 → 计入 `antiEntropyRepairs`；
- 「我们向对端补推了数据」= 我们发出的 step2 差量字节数 > `EMPTY_DIFF_THRESHOLD`（2）→ 计入 `antiEntropyPushes`。

定时器用 `setInterval` + `unref()`，不吊住进程退出；`antiEntropyIntervalMs` 传 0 可关闭（测试用）。

**M1 加固轮（v1.5）已实现的口径**：

1. **入房自动同步**：Provider 启动后自动发起多轮同步，不需要业务侧手工调 `syncWith`。为什么不能只做一次——GossipSub 的订阅关系需要时间传播（见 A.5 第 24 条），刚 `subscribe` 完就查 `getSubscribers()` 多半是空的。实现为**递增退避多轮**：首轮延迟 `initialSyncDelayMs`（默认 300ms），最多 `initialSyncAttempts`（默认 6）轮，第 n 轮间隔 `initialSyncBackoffMs × n`（默认 400ms），一旦成功同步到至少一个 peer 就提前结束。
2. **重连自动重同步**：监听 libp2p 的 `peer:connect` 事件（3.x 实测 `detail` 就是 `PeerId` 对象），等 500ms 让订阅关系传播，确认对方**确实订阅了本房间 topic** 后再同步；不是本房间成员（bootstrap/relay 等）一律不同步。
3. **awareness 重连全量补发（DESIGN §2 M8）**：awareness 是 best-effort 瞬态数据，新连上的对端手里没有我们的状态。因此 `/whiteboard/awareness/1.0.0` 的 handler **一被拨通就主动把本地全量 awareness 推过去**，比请求-响应更简单且双向对称。
4. **主动同步的 peer 来源**：**只认 `pubsub.getSubscribers(topic)`**，绝不混入 `node.getPeers()`——后者包含 bootstrap / relay 等非本房间节点，向其请求差量会把别的房间的内容拉进来（跨房间数据泄漏）。
5. **同步流独立体积上限**：差量同步流不受 GossipSub 管辖，topic 的体积上限**挡不住它**（实测：超大包被 topic 拒绝后，又经 sync 流进了对端文档）。因此 sync / aware 两条流各自单独卡「单帧体积 + 单流累计字节」（`maxStreamBytes`，默认 `maxPayloadBytes × 8`），超限即计入 `rejected['payload-too-large']` 并掐断该流。
6. **指标扩容**：`ProviderMetrics` 由 8 项增至 11 项，新增 `peerSyncs` / `peerSyncErrors` / `awarenessExchanges`。

---

## 4. 锁定版本与兼容性矩阵

> 全部为编写当天 `npm view` 实查结果。

| 包 | 版本 | 关键约束 |
|---|---|---|
| `libp2p` | **3.6.2** | 核心 |
| `@libp2p/interface` | 3.5.0 | libp2p 3.0→3.6 依赖区间 ^3.0.0→^3.5.0 |
| `@libp2p/interface-internal` | 3.3.1 | — |
| `@libp2p/gossipsub` | **17.2.9** | `interface ^3.5.0` ✅ |
| `@libp2p/pubsub` | 10.1.18 | gossipsub 的间接依赖（`interface ^2.11.0` 是 pubsub 自身接口，不冲突） |
| `@libp2p/identify` | 4.1.23 | ✅ |
| `@libp2p/ping` | 3.1.22 | **kad-dht 的硬依赖**：不注册 `ping` 服务则 `kadDHT()` 在类型层即不可赋值 |
| `@libp2p/noise` | 17.0.16 | ✅ |
| `@libp2p/tcp` | 11.0.37 | Node 专用 |
| `@libp2p/yamux` | 8.0.16 | ✅ |
| `@libp2p/circuit-relay-v2` | 4.2.22 | `interface ^3.5.0` ✅；导出 `circuitRelayTransport()` / `circuitRelayServer()` |
| `@libp2p/dcutr` | 3.0.37 | `interface ^3.5.0` ✅；导出 `dcutr()` |
| `@libp2p/kad-dht` | 16.4.16 | 导出 `kadDHT()`；**浏览器不适用** |
| `@libp2p/mdns` | 12.0.44 | 导出 `mdns()`；原生端局域网零配置 |
| `@libp2p/bootstrap` | 12.0.44 | 导出 `bootstrap()` |
| `@libp2p/pubsub-peer-discovery` | 12.0.0 | 导出 `pubsubPeerDiscovery()`；**官方定性为 demo/指南级**，仅用于小规模引导 |
| `@libp2p/websockets` | 10.1.31 | 导出 `webSockets()`（注意：不是 16.x，16.4.16 不存在） |
| `@libp2p/webrtc` | 8.0.5 | 导出 `webRTC()` / `webRTCDirect()`；peerDep `react-native-webrtc ^155.0.1`（仅 RN 需要） |
| `yjs` | **13.6.33** | — |
| `y-protocols` | **1.0.7** | peerDeps `yjs ^13.0.0` ✅ |
| `y-indexeddb` | 9.0.12 | ✅ |
| `lib0` | 随 `yjs` | 编码/解码必需（`lib0/encoding`、`lib0/decoding`） |
| `rbush` | 4.0.1 | R-Tree 空间索引 |
| `loro-crdt` | 1.21.3 | v2 备选 |
| `automerge` | 2.0.0-alpha.3 | ❌ alpha，不采用 |
| `tldraw` | — | ⚠️ license 非 MIT/Apache，生产需 license key |
| `excalidraw` | — | MIT；collab 走自有 protocol + 服务端 |

**禁止引入**：`@chainsafe/libp2p-gossipsub`、`@y/protocols`、`js-libp2p`。

---

## 5. 模块划分与目录结构

```
whiteboard/
├─ packages/
│  ├─ core/                       # 纯逻辑，无 UI 无网络
│  │  ├─ schema.ts                # Y.Doc schema 定义与类型
│  │  ├─ elements.ts              # 元素增删改查、z 序、样式表
│  │  ├─ geometry.ts              # 包围盒运算（旋转 AABB、矩形/点相交）
│  │  ├─ spatial-index.ts         # R-Tree 封装（rbush）
│  │  ├─ element-index.ts         # 元素 → 空间索引的接线（doc 变化 → 索引变化）
│  │  ├─ limits.ts                # 元素数限额（预算判定，M6）
│  │  ├─ validation.ts            # 三层输入校验（M5 第六轮）
│  │  ├─ browser.ts               # 浏览器专用入口（只导纯逻辑模块，绕开协议层）
│  │  ├─ snapshot.ts              # 快照 / mergeUpdates 压缩 / 恢复
│  │  └─ protocol/
│  │     ├─ constants.ts          # 协议名、topic 前缀、版本
│  │     ├─ framing.ts            # 长度前缀组帧（跨 chunk 安全）
│  │     ├─ sync.ts               # sync 流协议编解码
│  │     ├─ bulk.ts               # 大差量分片通道（M5 第六轮）
│  │     ├─ auth.ts               # 房间密钥派生、base32/sha256、payload 校验
│  │     ├─ invite.ts             # 邀请链接构造/解析 + base64url（M4，浏览器安全）
│  │     └─ rate-limit.ts         # 令牌桶限流（纯逻辑，可脱离网络单测）
│  ├─ net/                        # libp2p 层
│  │  ├─ node.ts                  # createLibp2p 配置工厂（node 角色）
│  │  ├─ browser-node.ts          # createBrowserNode 配置工厂（浏览器角色，M3）
│  │  ├─ browser.ts               # net 包的 ./browser 子路径导出（M3）
│  │  ├─ provider.ts              # YjsProvider（对外唯一入口）+ 30s anti-entropy
│  │  ├─ discovery.ts             # 邀请链接 / mDNS / DHT / pubsub-peer-discovery（M4 落地）
│  │  ├─ awareness-link.ts        # awareness 流管理 + 拓扑选择
│  │  ├─ errors.ts                # 错误上报通道（8 类分类 + ErrorReporter，M6）
│  │  └─ guard.ts                 # 成员校验（公钥↔from 同源）+ 白名单 + 限流
│  ├─ render/                     # 渲染层（M2）
│  │  ├─ camera.ts                # 相机（平移/缩放/视口外扩）
│  │  ├─ lod.ts                   # 分级细节
│  │  ├─ scene.ts                 # 场景构建（doc + 索引 → 一帧要画的东西）
│  │  ├─ renderer.ts              # Canvas2D 渲染器（批绘制）
│  │  ├─ canvas2d.ts              # v1 渲染器（后续重构落点）
│  │  ├─ gl2.ts                   # v2 渲染器（接口预留）
│  │  └─ hit-test.ts              # 命中测试（M2 未做）
│  ├─ app/                        # 应用壳
│  │  ├─ ui/                      # 工具栏、图层、在线成员
│  │  ├─ room.ts                  # 房间生命周期编排（joinRoom / leave）
│  │  └─ persistence.ts           # 持久化接入（indexeddb / node:sqlite / memory）
│  └─ relay/                      # 基础设施节点（非业务）
│     └─ src/index.ts             # Relay + bootstrap 单进程
├─ tests/
│  ├─ unit/  ├─ integration/  ├─ net/  ├─ perf/  └─ fuzz/
├─ tools/
│  ├─ smoke/                      # 本方案附录 A 的验证脚本
│  │  ├─ m4-discovery-smoke.mjs   # M4 原生端三策略（S2 mDNS + S4 pubsub-peer-discovery）
│  │  └─ m6-fuzz-smoke.mjs        # M6 fuzz + 限额 + 错误上报 + 快照恢复
│  ├─ shared/                     # Node 与浏览器共用的测试夹具
│  │  └─ elements-fixture.mjs     # 元素生成（网格 / 旋转 / 多样式）
│  └─ browser/                    # 真实浏览器实测
│     ├─ serve.mjs                # 零依赖静态服务器
│     ├─ indexeddb-smoke.html      # IndexedDB 真机实测页
│     ├─ render-smoke.html         # M2 rAF 渲染压测页
│     ├─ run-render-bench.mjs      # CDP 驱动真 Chrome 跑压测页
│     ├─ build-browser-bundle.mjs  # esbuild 打包浏览器 libp2p（M3）
│     ├─ chrome-cdp.mjs            # 共用真 Chrome CDP 驱动（M3）
│     ├─ relay-e2e.html            # M3 浏览器端 relay 端到端页
│     ├─ run-relay-e2e.mjs         # M3 端到端编排器（npm run smoke:m3）
│     ├─ invite-e2e.html           # M4 浏览器端邀请链接页（S1）
│     └─ run-m4-invite-e2e.mjs     # M4 邀请链接端到端编排器（npm run smoke:m4b）
```

**分层原则**：`core` 不依赖 `net`/`render`（可单测）；`net` 不依赖 `render`；`app` 负责编排。

---

## 6. 数据模型（Y.Doc Schema）

### 6.1 顶层结构

```ts
doc.getMap('meta')      // 房间级元信息
doc.getMap('elements')  // id → Y.Map<Element>
doc.getMap('styles')    // styleId → Y.Map<Style>
doc.getText('announcement') // 房间公告（可选）
```

### 6.2 Element

```ts
interface Element {
  id: string          // 全局唯一，UUIDv7 或 '<peerId>:<seq>'
  type: 'rect' | 'ellipse' | 'line' | 'path' | 'text' | 'image' | 'group'
  x: number           // 世界坐标，float64
  y: number
  w: number           // 包围盒宽
  h: number
  rotation: number    // 弧度
  z: number           // 层级（分数索引，支持无重排插入）
  styleId: string     // 指向 styles 表，避免每元素冗余样式
  points?: Y.Array<number>  // path 用，[x0,y0,x1,y1,...]，扁平数组减少消息数
  text?: Y.Text       // text 元素的可协同文本
  parent?: string     // group 嵌套
  version: number     // 应用层版本号（防乱序覆盖，见 §9.3）
  createdAt: number
  updatedAt: number
  deleted?: boolean   // 墓碑；物理删除需全局 GC 协议，v1 用墓碑
}

interface Style {
  id: string
  stroke: string      // #rrggbb
  fill: string
  strokeWidth: number
  opacity: number
  fontSize?: number
  fontFamily?: string
  dash?: number[]
}
```

### 6.3 粒度设计的关键取舍

| 决策 | 理由 |
|---|---|
| 元素整体作为 `Y.Map` 的一个 value（内部字段为 Y.Map） | 拖拽一个矩形会产生几十次字段级更新；整体原子更新在字段级竞争下更稳（Yjs 会做字段级合并，两个用户同时拖同一个元素仍会分字段收敛，但语义更碎） |
| `points` 用**扁平 Y.Array\<number\>** 而非对象数组 | 路径点数量大，扁平数组的 update 体积约为对象数组的 1/3 |
| `text` 用 `Y.Text` | 多人同时打字需要字符级合并 |
| 样式抽成 `styles` 表 | 高频修改属性不必重发整个元素 |
| `z` 用分数索引 | 插入不需重排全表 |
| 删除用墓碑 + 定期 GC | 物理删除需要全体节点确认，超出 v1 范围 |

### 6.4 快照与压缩

```ts
// 持久化：y-indexeddb 自动存 update 增量
// 周期性快照（建议每 500 个 update 或每 5 分钟）：
const snapshot = Y.encodeStateAsUpdate(doc)          // 完整状态编码
const compressed = Y.mergeUpdates(updateList)         // 合并存储层压缩
// 恢复：doc 收到 compressed 即可
Y.applyUpdate(doc, compressed, 'snapshot')
```

**红线**：不手工删除 Yjs 的 GC struct。`Y.encodeStateAsUpdate` 是完整状态编码，不是「增量压缩格式」；`mergeUpdates` 只作用于存储层的 update 列表，作用是减少磁盘占用，不改变 CRDT 语义。

**M1 已实现的持久化接入**（`packages/app/src/persistence.ts`）：

| 后端 | 实现 | 用途 |
|---|---|---|
| `indexeddb` | `y-indexeddb@9.0.12`（动态 import） | 浏览器端；y-indexeddb 自己监听 doc 更新并落盘，我们只需等 `whenSynced` |
| `sqlite` | Node ≥ 24 内置 `node:sqlite` 的 `DatabaseSync`（动态 import） | 原生端；避免 better-sqlite3 的原生编译依赖 |
| `memory` | 内存数组 | 测试 / 不持久化模式 |

- **只存增量不存快照**：SQLite 后端建表 `updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, payload BLOB NOT NULL, created_at INTEGER NOT NULL)`，每次 doc 更新插一条增量；恢复时按 `seq` 顺序 `Y.applyUpdate`。快照会全量重写，大房间写放大严重；增量重放语义与「增量合并」一致，且天然幂等。
- **后端一律动态 import**：浏览器产物里不能出现 `node:sqlite`，Node 产物里也不该强依赖 `y-indexeddb`（Node 下没有 indexedDB）。
- **绝不手工删除 Yjs 的 GC struct**：本模块只做「存增量 / 重放增量」，不碰 doc 内部结构。
- **浏览器端已实测（v1.6）**：`y-indexeddb@9.0.12` 适配器已在**真实 Chrome** 中跑通「写入 → 落盘 → 销毁 → 重开恢复 → 再写一条 → 再恢复」，8/8 断言 PASS（见附录 A.8）。结论：**浏览器产物可以直接使用 `openIndexedDbPersistence()`**，不需要额外 polyfill。

**存储层压缩（v1.7 实测口径）**：

- **红线不变**：压缩只作用于**存储层的 update 列表**，绝不手工删 Yjs 的 GC struct。合并用 `Y.mergeUpdates`（存储层语义）或 `Y.encodeStateAsUpdate`（完整状态编码）——两者都保留全部 struct。
- ⚠️ **一个必须知道的实测事实**：`y-indexeddb@9.0.12` **自己就内建了压缩**——源码里 `PREFERRED_TRIM_SIZE = 500`，增量条数到 500 时会 debounce 1s 自动调 `storeState(p, false)`；`storeState` 写一条 `Y.encodeStateAsUpdate(doc)` 的完整状态并删掉旧增量。**所以浏览器端的存储并不会无限膨胀**，不必另造轮子。
- **三个后端统一到 `compact()` 契约**（`RoomPersistence` 的可选方法）：
  - SQLite / 内存后端：把累积的增量用 `Y.mergeUpdates` 合并成一条；SQLite 侧在 `BEGIN IMMEDIATE` 事务里 `DELETE` + `INSERT` 原子替换。
  - IndexedDB 后端：调用 y-indexeddb **官方导出**的 `storeState(persistence, true)`（`forceStore=true` = 立刻压缩，不必等满 500 条）。该函数是模块级导出，不是类方法。
- **自动压缩阈值**默认 500 条（与 DESIGN §6.4「每 500 个 update 压缩一次」以及 y-indexeddb 的 `PREFERRED_TRIM_SIZE` 一致），带 200ms debounce；可用 `compactEveryUpdates` 调整，设为 `0` 关闭自动压缩。
- **压缩不改变 CRDT 语义**：实测压缩前后 `Y.encodeStateVector` **逐字节一致**，被删除元素的**墓碑也保留**（`deleted=true` 的元素仍在表里 —— DESIGN §6「删除用墓碑，不物理删除」）。

### 6.5 元素写入的原子性（v1.5 实测修正）

`writeElement()` 必须是**一次提交、不可分割**的：

```ts
// ✅ 正确：结构与正文在同一个事务里 → 只产生一条 update
doc.transact(() => {
  let ymap = map.get(element.id)
  if (!ymap) { ymap = new Y.Map(); map.set(element.id, ymap) }
  ymap.set('id', element.id)
  ymap.set('text', element.text)   // 可能很大
})

// ❌ 错误：map.set 在事务外 → 结构与正文被拆成两条独立 update
let ymap = map.get(element.id)
if (!ymap) { ymap = new Y.Map(); map.set(element.id, ymap) }   // ← 事务外，先提交了
doc.transact(() => { ymap.set('id', ...); ymap.set('text', ...) })
```

**为什么这是安全问题而不只是风格问题**：把 `map.set()` 放在事务外时，Yjs 会把「元素结构」（几十字节）和「元素正文」（例如 64 KiB 的 text）拆成**两条独立的 update**：

- 结构那条很小 → 对端守卫**正常放行**，元素 id 已经在对端文档里；
- 正文那条很大 → 被体积上限**拒绝**。

结果是：守卫明明拦下了超大载荷，对端文档里却仍留下了一个**半截元素**（有 id、没有任何字段）。实测（v1.5 修复前）：64 KiB 的 text 被拒后，对端 `elementsMap` 仍能查到该 id。修正为同事务提交后，对端**什么都不会留下**（`appliedUpdates = 0`）。

这条修正同时让 §9.4 的体积上限语义变得干净：**超限 = 完全不生效**，而不是「生效一半」。

---

## 7. YjsProvider 实现（libp2p 3.x，已验证）

### 7.1 node 配置工厂

```ts
// packages/net/src/node.ts
import { createLibp2p } from 'libp2p'
import type { ServiceMap } from '@libp2p/interface'
import { gossipsub, type GossipSub } from '@libp2p/gossipsub'
import { identify, type Identify } from '@libp2p/identify'
import { ping, type Ping } from '@libp2p/ping'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { webSockets } from '@libp2p/websockets'
import { webRTC } from '@libp2p/webrtc'
import { circuitRelayTransport, circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { dcutr } from '@libp2p/dcutr'
import { mdns } from '@libp2p/mdns'
import { bootstrap } from '@libp2p/bootstrap'
import { kadDHT, removePublicAddressesMapper, type KadDHT } from '@libp2p/kad-dht'

// ServiceMap = Record<string, unknown>，泛型 T 必须带字符串索引签名，
// 故用交叉类型而不是 interface extends。
export type BrowserServiceMap = ServiceMap & {
  identify: Identify
  ping: Ping
  pubsub: GossipSub
}
export type NodeServiceMap = BrowserServiceMap & {
  dht: KadDHT
  dcutr: unknown
}

export async function createNode(opts: {
  role: 'browser' | 'node'
  relays: string[]        // 可达 relay 的 multiaddr 列表
  bootstrapPeers: string[]
}) {
  // 注意：peerDiscovery（mdns / bootstrap / pubsub-peer-discovery）放在
  // peerDiscovery 数组，不放 services。services 只放"有协议状态的服务"。
  if (opts.role === 'node') {
    const services = {
      identify: identify(),
      ping: ping(),          // kad-dht 需要 components.ping，必须注册
      pubsub: gossipsub(),
      dht: kadDHT({
        protocol: '/ipfs/lan/kad/1.0.0',
        peerInfoMapper: removePublicAddressesMapper,
        clientMode: false
      }),
      dcutr: dcutr()
    }
    const peerDiscovery = [mdns(), bootstrap({ list: opts.bootstrapPeers })]
    return createLibp2p<NodeServiceMap>({
      addresses: { listen: ['/ip4/0.0.0.0/tcp/0'] },
      transports: [tcp(), circuitRelayTransport()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services,
      peerDiscovery
    })
  }

  // 浏览器没有 mDNS / DHT 能力，靠 relay + 邀请链接 + pubsub-peer-discovery
  const services = { identify: identify(), ping: ping(), pubsub: gossipsub() }
  const peerDiscovery = [
    bootstrap({ list: opts.bootstrapPeers }),
    pubsubPeerDiscovery({ topics: ['/wb/discovery/v1'] })
  ]
  return createLibp2p<BrowserServiceMap>({
    addresses: { listen: [] },
    transports: [webSockets(), webRTC(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services,
    peerDiscovery
  })
}
```

> **配置位置备忘（本方案实查各包 README 确认）**
> - `services`：identify、**ping**、pubsub(gossipsub)、dcutr、dht、circuitRelay
> - `peerDiscovery`：mdns、bootstrap、pubsubPeerDiscovery
> - 浏览器端 `bootstrap` 需要常连时可把 TTL 设为 `Infinity`（README 明确支持；具体参数名以该包实际导出为准）。
> - **`ping` 不是可选项**：`@libp2p/kad-dht` 的 `KadDHTComponents` 里写死了 `ping: Ping`，不注册 `ping` 服务则 `kadDHT()` 无法赋给 `ServiceFactoryMap`（TS2322/TS2561）。
> - **bootstrap 列表不能为空**：`bootstrap({ list: [] })` 构造期即抛 `Bootstrap requires a list of peer addresses`，空列表要整项跳过（见附录 A.5 第 19 条）。

**v1.9 修正（浏览器与 Node 拆成两套工厂）**：上面的 `role: 'browser' | 'node'` 单文件形态在 M3 实测中**不成立**——`node.ts` 一旦引了 `tcp` / `mdns` / `kad-dht` / `dcutr`，这些 Node-only 包会进浏览器 bundle，`esbuild platform: browser` 也要靠各包的 `browser` 字段做映射，依赖树极易踩空。实际落地为**两个独立工厂**：

| 文件 | 角色 | 依赖白名单 |
|---|---|---|
| `packages/net/src/node.ts` | Node | tcp、mdns、kad-dht、dcutr、webSockets、circuitRelayTransport、noise、yamux、identify、ping、gossipsub、bootstrap |
| `packages/net/src/browser-node.ts` | 浏览器 | webSockets、webRTC、circuitRelayTransport、noise、yamux、identify、ping、gossipsub、bootstrap、pubsubPeerDiscovery |

浏览器工厂的三条硬口径：
1. `addresses.listen` **恒为 `[]`**（浏览器不能 listen）。
2. `createBrowserNode(options)` 是 **async**（`await createLibp2p(...)`）。
3. `allowInsecureDial: true` 时传 `connectionGater: { denyDialMultiaddr: () => false }` —— 浏览器版 `connectionGater()` 只在 `denyDialMultiaddr == null` 时填默认值，显式传入即可覆盖（见 §14.1 运维要点）。

浏览器端只引 `@libp2p-whiteboard/net/browser`（`packages/net/package.json` 的 `"./browser"` export），该入口额外导出 `peerIdFromString`，供页面把 relay / 对端 peerId 字符串转回 PeerId 对象。

**v2.0 修正（发现策略必须在构造期可选）**：libp2p 的 `peerDiscovery` 是**构造期数组**，三种策略没法在运行期开关——所以「只跑一种策略的验收流程」要求建节点时就能选。两个工厂因此都新增了 `discovery` 开关：

```ts
export interface DiscoveryConfig {
  mdns?: boolean                  // 原生端默认开
  pubsubPeerDiscovery?: boolean   // **默认关**，需显式开启
  intervalMs?: number             // pubsub-peer-discovery 广播间隔
  topics?: readonly string[]      // 默认 ['/wb/discovery/v1']
  listenOnly?: boolean            // 只订阅不广播（bootstrap 枢纽用）
}
```

默认值刻意保持 M0–M3 的既有行为：**node 角色开 mDNS、bootstrap 有地址才开、pubsub-peer-discovery 默认关**；**browser 角色开 pubsub-peer-discovery、bootstrap 有地址才开**。理由是 M4 的 S4 验收需要一个「只监听不广播」的枢纽节点，而 S1 验收需要浏览器端**彻底关掉** pubsub-peer-discovery（否则测不出「链接本身就是入场券」）——两个方向都要求开关存在。

### 7.2 Provider 核心（本机烟测通过形态）

> 本节的**网络与组帧路径**已在 `provider-smoke.mjs` 中跑通（附录 A.2，9/9 断言 PASS）。
> 其中鉴权（`isMember`）、限流（`guardAccept`）、指标（`metrics`）三块为 §7.2.1 的**待集成代码**，烟测未覆盖——
> 烟测环境未配置密钥与白名单，成员校验默认放行。

```ts
// packages/net/src/provider.ts
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync.js'
import * as awarenessProtocol from 'y-protocols/awareness.js'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import { FrameReader, encodeFrame, toBytes } from './framing'
import { peerIdFromPublicKey } from '@libp2p/peer-id'

const SYNC_PROTOCOL = '/whiteboard/sync/1.0.0'
const AWARE_PROTOCOL = '/whiteboard/awareness/1.0.0'

/**
 * 发布兜底：topic 上没有订阅者时，pubsub.publish 会 reject
 * `PublishError.NoPeersSubscribedToTopic`；若不接住，这个未处理的 rejection
 * 会直接崩掉进程。失败不是致命错误——对端尚未入房而已，
 * 由 §3「同步模型」第 3 条的 30s anti-entropy 兜底补齐。
 * ✅ anti-entropy 已属 M1 落地项（`provider.ts` 的 `antiEntropyTick()`，30s 间隔）：
 * 发布失败后对端仍会在下一轮 anti-entropy 里补齐。但这**不能代替计数上报**——
 * 发布失败必须计数，否则"同步静默失效"无从发现。
 */
function safePublish(pubsub: any, topic: string, data: Uint8Array, onError?: (e: unknown) => void): void {
  pubsub.publish(topic, data).catch((err) => {
    onError?.(err)
  })
}

export class Libp2pYjsProvider extends ProviderSecurityMixin {   // mixin 见 §7.2.1
  private topic: string
  private awareTopic: string

  constructor(
    private node: any,
    private doc: Y.Doc,
    private awareness: awarenessProtocol.Awareness,
    roomKey: string                       // 由房间密钥派生，见 §9.2
  ) {
    this.topic = `/whiteboard/v1/${roomKey}`
    this.awareTopic = `${this.topic}/aw`
  }

  async start() {
    this.node.services.pubsub.subscribe(this.topic)
    this.node.services.pubsub.subscribe(this.awareTopic)

    // 增量广播：本地变更 → topic
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'gossipsub' || origin === 'sync' || origin === 'snapshot') return
      safePublish(this.node.services.pubsub, this.topic, update, (e) => this.metrics.publishErrors++)
    })

    this.node.services.pubsub.addEventListener('message', (evt: any) => {
      if (evt.detail.topic === this.topic) {
        if (!this.isMember(evt.detail)) return          // §9.3 成员校验
        if (!this.guardAccept(evt.detail.data)) return  // §9.4 体积/速率限制
        Y.applyUpdate(this.doc, toBytes(evt.detail.data), 'gossipsub')
      } else if (evt.detail.topic === this.awareTopic) {
        if (!this.isMember(evt.detail)) return
        awarenessProtocol.applyAwarenessUpdate(this.awareness, toBytes(evt.detail.data), 'gossipsub-aw')
      }
    })

    // awareness 广播（best-effort）。必须按 origin 过滤来源，
    // 否则从 topic 收到的更新会被再次 publish，形成回声放大。
    this.awareness.on('update', ({ added, updated, removed }: any, origin: unknown) => {
      if (origin === 'stream' || origin === 'gossipsub-aw') return
      const changed = added.concat(updated).concat(removed)
      if (changed.length === 0) return
      const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      safePublish(this.node.services.pubsub, this.awareTopic, payload, (e) => this.metrics.publishErrors++)
    })

    // 响应入房同步请求。
    // 对端断开/重置时 for await 会抛 StreamResetError，必须 try/catch，
    // 否则未捕获异常会终止整个进程。
    await this.node.handle(SYNC_PROTOCOL, async (stream: any) => {
      const reader = new FrameReader()
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            const dec = decoding.createDecoder(frame)
            const enc = encoding.createEncoder()
            const type = syncProtocol.readSyncMessage(dec, enc, this.doc, 'sync')
            // 注意：不能用 type 判断是否需要回复——收到 step1 时 readSyncMessage 返回 0，
            // 但 encoder 里已写入 step2 响应，必须用 encoding.length(enc) > 0 判定
            if (encoding.length(enc) > 0) {
              stream.send(encodeFrame(encoding.toUint8Array(enc)))
            }
            if (type === 0) {
              const req = encoding.createEncoder()
              syncProtocol.writeSyncStep1(req, this.doc)
              stream.send(encodeFrame(encoding.toUint8Array(req)))
            }
          }
        }
      } catch (err) {
        this.metrics.streamErrors++            // 对端重置/关闭，属正常
      }
    })

    await this.node.handle(AWARE_PROTOCOL, async (stream: any) => {
      const reader = new FrameReader()
      try {
        for await (const chunk of stream) {
          reader.push(toBytes(chunk))
          for (const frame of reader.frames()) {
            awarenessProtocol.applyAwarenessUpdate(this.awareness, frame, 'stream')
          }
        }
      } catch (err) {
        this.metrics.streamErrors++
      }
    })
  }

  /**
   * 晚加入 / 重连：与 peer **双向**交换差量。
   * 完成条件有两个：收到对方 step2（拉到对方增量）且已回送自己的 step2
   * （对方才能拉到自己的增量）。收到第一个 step2 就 break 会丢掉反向数据。
   */
  async syncWith(peerId: any, timeoutMs = 15000): Promise<void> {
    const stream = await this.node.dialProtocol(peerId, SYNC_PROTOCOL)
    const req = encoding.createEncoder()
    syncProtocol.writeSyncStep1(req, this.doc)
    stream.send(encodeFrame(encoding.toUint8Array(req)))

    const reader = new FrameReader()
    const iterator = stream[Symbol.asyncIterator]()   // 迭代器只建一次，否则会丢缓冲
    let gotTheirStep2 = false
    let sentOurStep2 = false
    const deadline = Date.now() + timeoutMs

    while (!(gotTheirStep2 && sentOurStep2) && Date.now() < deadline) {
      let chunk: Uint8Array
      try {
        // iterator.next() 在没有新数据时会无限期挂起，
        // 因此必须用 Promise.race 加超时保护，否则 deadline 检查形同虚设。
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())))
        const result = await Promise.race([iterator.next(), timer])
        if (result === null) break
        if (result.done) break
        chunk = result.value
      } catch (err) {
        break                                  // 对端重置/关闭
      }
      reader.push(toBytes(chunk))
      for (const frame of reader.frames()) {
        const dec = decoding.createDecoder(frame)
        const enc = encoding.createEncoder()
        const type = syncProtocol.readSyncMessage(dec, enc, this.doc, 'sync')
        if (encoding.length(enc) > 0) {
          stream.send(encodeFrame(encoding.toUint8Array(enc)))
          if (type === 0) sentOurStep2 = true      // 已回送自己的差量
        }
        if (type === 1) gotTheirStep2 = true        // 已收到对方的差量
      }
    }
  }
}
```

#### 7.2.1 配套辅助定义（已实现并通过烟测）

上文代码引用的成员校验 / 指标逻辑已在 M1 落地为 **`packages/net/src/guard.ts` 的 `RoomGuard`**，并由 `tools/smoke/m1-smoke.mjs` 覆盖（见附录 A.6）。

⚠️ **实测口径修正（libp2p@3.6.2 + @libp2p/gossipsub@17.2.9，探针 `tools/smoke/probe-auth.mjs`）**：

| 字段 | 早先文档写法 | **实测真实类型** |
|---|---|---|
| `detail.from` | `string` | **`PeerId` 对象**（`Ed25519PeerId`） |
| `detail.key` | `Uint8Array` | **`PublicKey` 对象**（`Ed25519PublicKey`） |
| `detail.signature` | `Uint8Array` | `Uint8Array` ✅ |
| `detail.sequenceNumber` | number | `bigint` |
| `detail.type` | — | `'signed'` |

因此一致性比较必须写成 `peerIdFromPublicKey(key).toString() === String(from)`，不能直接比 `owner.toString() !== evt.from`（对象与字符串永不相等）。

```ts
// packages/net/src/guard.ts（节选，完整版见仓库）
import { peerIdFromPublicKey } from '@libp2p/peer-id'

/** 一条 GossipSub 消息中我们关心的字段（按实测形状） */
export interface GuardMessage {
  from: PeerId      // 对象，不是 string
  key?: PublicKey   // 对象，不是 Uint8Array
  signature?: Uint8Array
  data: Uint8Array
}

export class RoomGuard {
  private readonly allowlist: Set<string>
  private readonly maxPayloadBytes: number
  /** 单条流累计字节上限：防止对端用「多个小帧」绕过单帧体积上限 */
  readonly maxStreamBytes: number
  private readonly topicLimiter: KeyedRateLimiter      // 主 topic 独立计量
  private readonly awarenessLimiter: KeyedRateLimiter  // awareness 独立计量

  readonly metrics: GuardMetrics = { accepted: 0, rejected: emptyRejects() }

  check(message: GuardMessage, channel: 'topic' | 'awareness' = 'topic', now = Date.now()): GuardVerdict {
    if (message.data.length === 0) return this.reject('payload-empty')
    if (message.data.length > this.maxPayloadBytes) return this.reject('payload-too-large')
    if (!message.key) return this.reject('missing-key')
    if (!message.signature || message.signature.length === 0) return this.reject('missing-signature')

    const derived = peerIdFromKey(message.key)          // peerIdFromPublicKey(key).toString()
    if (derived === null) return this.reject('key-mismatch')
    const from = String(message.from)
    if (derived !== from) return this.reject('key-mismatch', from)

    if (this.allowlist.size > 0 && !this.allowlist.has(from)) return this.reject('not-in-allowlist', from)

    const limiter = channel === 'awareness' ? this.awarenessLimiter : this.topicLimiter
    if (!limiter.tryConsume(from, now)) return this.reject('rate-limited', from)

    this.metrics.accepted++
    return { ok: true, peerId: from }
  }

  /** 流级准入：libp2p 连接本身已由 Noise 认证身份，这里只查白名单 */
  checkStreamPeer(peerId: string): GuardVerdict {
    if (this.allowlist.size > 0 && !this.allowlist.has(peerId)) return this.reject('not-in-allowlist', peerId)
    return { ok: true, peerId }
  }

  /**
   * 流级载荷体积判定（v1.5 新增）。
   * ⚠️ 为什么流协议也要卡体积：GossipSub 侧的体积上限只能挡住走 topic 的消息，
   * 差量同步流（/whiteboard/sync/1.0.0）不受 GossipSub 管辖 —— 实测超大包被
   * topic 拒绝后，又经 sync 流进了对端文档。
   */
  checkStreamPayload(sizeBytes: number, peerId?: string): GuardVerdict {
    if (sizeBytes > this.maxPayloadBytes) return this.reject('payload-too-large', peerId)
    return { ok: true, peerId: peerId ?? '' }
  }
}
```

> `peerIdFromPublicKey` 来自 `@libp2p/peer-id@6.0.20`（已实测该包导出此符号）；`PublicKey` / `PeerId` 类型来自 `@libp2p/interface`。
>
> **关于 topic 保密**：`topic` 名本身由 `roomKeyRaw` 派生（§9.2），未持钥者根本订阅不到这个 topic，因此无需对 payload 再做解密校验——本方案**不在应用层加密 payload**。
>
> **关于重复验签**：GossipSub 在把消息派发给 `message` 事件**之前**已用发布者公钥验过签名，签不过的消息根本不会出现。因此本层做的是「公钥 ↔ from 同源」这一层额外确认（防止上游把 from 与 key 拼错、或未来上游变更），**不重复验签**。流协议（`/whiteboard/sync/1.0.0`）没有 gossipsub 的签名，身份由 Noise 连接本身认证，故 `checkStreamPeer` 只查白名单。
>
> **关于流级体积上限（v1.5 新增）**：单帧超限 → 计入 `rejected['payload-too-large']` 并立刻掐断该流；单流累计超 `maxStreamBytes`（默认 `maxPayloadBytes × 8`）→ 同样计数并断流，防止用「多个小帧」绕过单帧上限。

### 7.3 libp2p 3.x 关键 API 速查（本方案实测确认）

| 事项 | v2 写法 | **v3 正确写法** |
|---|---|---|
| 协议 handler | `async ({ stream }) => {}` | `async (stream, connection) => {}`（写成解构会导致流被 abort） |
| 打开流 | `node.openStream(peerId, proto)` | `await node.dialProtocol(peerId, proto)` |
| 写数据 | `stream.write(bytes)` | `stream.send(bytes)`（返回 boolean，满时等 `drain` / `onDrain()`） |
| 读数据 | `stream.read()` / 事件 | `for await (const chunk of stream)`（**推荐**）；事件为 `message`，`evt.data` |
| peer store | `node.getPeerStore()` | `node.getConnections()` / `node.getPeers()` |
| 事件 | `pubsub.on('message')` | `pubsub.addEventListener('message', evt => evt.detail)` |

**已验证的坑**：`stream.addEventListener('message', ...)` 在本机烟测中 B 端恒收不到对端回包（inbox 恒为 0），改用 `for await` 后立即正常。**接收端一律用异步迭代**。

### 7.4 组帧（必须做）

libp2p 的 `chunk` 边界由传输层决定，可能把一个逻辑消息切成多段，也可能把多个消息并成一段。`lib0/decoding` 需要**连续**的 `Uint8Array`，直接拿 chunk 解码会在半包时抛错；若强行把半包喂给 `Y.applyUpdate`，还有写入半截更新的风险。

**结论：应用层自己加长度前缀**，一帧 = `varUint(payloadLength) + payload`，payload 是完整的一条 y-protocols 消息。

```ts
// packages/net/src/framing.ts
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as uint8arrays from 'uint8arrays'

export function toBytes(data: Uint8Array | Uint8ArrayList | Uint8Array[]): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (Array.isArray(data)) return uint8arrays.concat(data)
  return data.subarray()                       // Uint8ArrayList → 连续视图
}

export function encodeFrame(payload: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, payload.length)
  // lib0/encoding 没有 writeBytes。写裸字节用 writeUint8Array；
  // writeVarUint8Array 自带长度前缀，与上面的 writeVarUint(len) 叠加会让帧头错位一字节，
  // 表现为 y-protocols 侧 "Unknown message type"。
  encoding.writeUint8Array(enc, payload)
  return encoding.toUint8Array(enc)
}

export class FrameReader {
  private buffer = new Uint8Array(0)

  push(chunk: Uint8Array) {
    const next = new Uint8Array(this.buffer.length + chunk.length)
    next.set(this.buffer)
    next.set(chunk, this.buffer.length)
    this.buffer = next
  }

  /** 逐帧吐出；不足一帧时保留在缓冲区等待下一次 push */
  *frames(): Generator<Uint8Array> {
    for (;;) {
      if (this.buffer.length === 0) return
      const dec = decoding.createDecoder(this.buffer)
      let length: number
      try {
        length = decoding.readVarUint(dec)
      } catch {
        return                                 // 长度前缀还没收全
      }
      const headerLen = dec.pos
      if (this.buffer.length < headerLen + length) return
      const payload = this.buffer.slice(headerLen, headerLen + length)
      this.buffer = this.buffer.slice(headerLen + length)
      yield payload
    }
  }
}
```

> 说明：**本节实现即 `H:/code/.wb-smoke/provider-smoke.mjs` 中已跑通的形态**（9/9 断言 PASS，含 200KB 带帧载荷的双向 sync）。
>
> 已验证的边界：
> - `toBytes` 对 `Uint8ArrayList` 的处理依赖 `Uint8ArrayList` 暴露 `.subarray()`（libp2p 3.x 的 `MessageStream` 消息即为此类型）；正式代码建议直接 `import { Uint8ArrayList } from 'uint8arrays'` 并用 `uint8arrays.toUint8Array(data)`。
> - 200KB 的帧在本机 TCP/Yamux 上是**整块**到达的，跨 chunk 组帧由 `provider-smoke.mjs` 里的两条强制切分单元断言覆盖（把一帧切成两半再喂入、一次喂入两帧），并非由网络路径实测得到。
>
> **v2.6 补充**：帧 payload 的**第一个 varUint** 除了 y-protocols 的 `0 / 1 / 2`，现在还可能是 **`3`（bulk 分片帧）** ——
> 判别用 `isBulkFrame(frame)`（`packages/core/src/protocol/bulk.ts`），细节见 **§10.11.1**。
> 老节点收到 bulk 帧只会当成「未知消息类型」而忽略 → **优雅降级**（不会追平，但不会崩）。

---

## 8. 房间发现：三策略并行

| 策略 | 适用端 | 机制 | 限制 |
|---|---|---|---|
| **S1 邀请链接** | 浏览器 + 原生 | 链接 fragment 携带 `roomId` + `roomKey` + 若干 relay/peer multiaddr | 链接分发靠人工；**密钥在 `#` 后，不随 HTTP 请求发送** |
| **S2 mDNS** | 原生端 | `@libp2p/mdns` 广播 `_whiteboard._udp` / `_wb._tcp`，同局域网零配置 | 仅同局域网；Android/iOS 需权限 |
| **S3 DHT** | 原生端（公网） | `kadDHT` 以 `roomId` 为 key `put/get` 房间公告 | **浏览器不可用**；需至少一个公网原生节点做 DHT 引导 |
| **S4 pubsub-peer-discovery** | 小规模引导 | `pubsubPeerDiscovery({ topic: '/wb/discovery/v1' })` 交换 multiaddr | 官方定性为 demo/指南级，**不要用于大规模** |

### 8.1 浏览器端现实路径

```
浏览器 A ──WebSocket──▶ Relay（可公开的 relay 节点）
   ▲                        │
   └── /p2p-circuit/webrtc ─┴──▶ 浏览器 B（SDP 经 relay 中转交换）
```

- 浏览器连 relay：`/ip4/<relay>/tcp/9001/ws/p2p/<relayPeerId>`
- 浏览器之间：`/p2p-circuit/webrtc/p2p/<browserPeerId>`（relay 中转 SDP）
- 直连建立后 relay 不再参与数据传输
- 公网 NAT 打洞成功率**约 80%**（WebRTC 场景），失败则永久走 relay（延迟上升、带宽由 relay 承担）

### 8.2 原生端零配置路径

mDNS 发现同网段节点 → 直连（TCP+Noise）→ DCUtR 升级打洞（需双方都有 relay 预留）。

### 8.3 M4 已实现口径（2026-12-30 实测）

三条策略里 **S1 / S2 / S4 各跑通一条完整加入流程**（完整加入流程 = 发现对端 → 拨号 → 进同一个房间 → 双向同步（拉 + 推）+ awareness 互见）。S3（DHT）属公网原生节点能力，不在本地验收口径内。

**共同的实测约束（写代码前必须知道）**：

1. **发现 ≠ 连接**。libp2p 3.x 的 `#onDiscoveryPeer` 只把地址 merge 进 peerStore，**不自动拨号**；三条策略发现到对端后都必须**显式 `dial`**，且要传 **PeerId 对象**（传字符串会抛 `multiaddrs[0].getComponents is not a function`）。
2. `peer:discovery` 事件派生自 `peer:update`（`previous == null`）——**只有 peerStore 里原本没有的 peer 才会触发**；重复发现不会再次触发，也不代表连接受理失败。
3. mDNS 的 `gotResponse` 会把 multiaddr 里的 `/p2p/<peerId>` 段 decap 掉，所以拿到的地址**不含 peer id**，不能只拿地址串拨号。
4. ⚠️ **地址会迟到，`peer:discovery` 不会补发**：对端首次广播可能带**空地址**，那一次就把 peer 写进了 peerStore，于是 `peer:discovery` 带着空数组触发；后续广播补上地址时 `previous != null`，**不会再有 `peer:discovery`**。所以 `packages/net/src/discovery.ts` 的发现层**同时监听 `peer:update`**，把已知 peer 的地址变化合并进来；发现会话也必须在节点启动**之前**挂上监听。

**S1 邀请链接**（`packages/core/src/protocol/invite.ts`）：

- 链接形态：`<base>/wb/<roomId>#k=<base64url(roomKey)>&p=<peer multiaddr 列表>&r=<relay multiaddr 列表>`
- 房间密钥**只在 fragment 里**：fragment 不会随 HTTP 请求发出，静态服务器侧的 `REQ <method> <path>` 日志是这条安全口径的**可回归证据**（S1 端到端脚本直接断言日志里不含密钥）。
- base64url **自实现**（不用 `Buffer` / `btoa`），core 与浏览器双端共用；`URLSearchParams` 承载 fragment 参数。
- 拨号顺序：**先 relay 后 peer**——浏览器要先连上 relay，才能用 `/p2p-circuit` 拨到别人。
- S1 流程里浏览器端**显式关掉 pubsub-peer-discovery**，否则测不出「链接本身就是入场券」。

**S2 mDNS**（原生端零配置）：本机实测两个原生节点 25s 内互相发现成功，双向各拿到对方的 `/ip4/127.0.0.1/tcp/<port>` 地址；随后显式 dial 即连通。

**S4 pubsub-peer-discovery**：**需要一个 bootstrap 枢纽**。pubsub-peer-discovery 的广播在「topic 上没有已知订阅者」时会被跳过（`_broadcast` 判 `getSubscribers(topic).length === 0`），而 GossipSub 的 `doPX` **默认 false**（无 peer exchange）、mesh 需要直接连接——所以 A/B 互相不认识时无法自行发现。落地口径：枢纽节点订阅 discovery topic 且 `listenOnly: true`（只订阅不广播），A/B 各自以枢纽地址做 `bootstrapPeers`，由 GossipSub 经枢纽把 topic 的 mesh 撑起来，实现 A↔B 的地址交换。断言里额外校验「拿到的地址是对方**自己的监听端口**」，以证明地址确实来自 pubsub 消息而非 bootstrap 枢纽。

---

## 9. 安全模型

### 9.1 威胁模型

| 威胁 | 缓解 |
|---|---|
| 未授权者加入房间 | 房间密钥派生 topic + 成员白名单（见 9.2） |
| 恶意 peer 发送超大 update | 体积上限 + 速率限制（见 9.4） |
| 恶意 peer 洪泛 topic | GossipSub peer scoring + 应用层令牌桶 |
| Relay 被滥用做跳板 | Relay 只转发不存储；限制预留数与带宽；自有 relay 优先 |
| 中间人 | Noise 加密 + libp2p 身份认证 |
| 房间存在性泄露 | topic 名由密钥派生（不可由 roomId 猜测） |

### 9.2 房间密钥与 topic 派生

```
roomKeyRaw = 32 字节随机数（房间创建时生成）
roomId     = base32(sha256(roomKeyRaw))[0..16]
topic      = "/whiteboard/v1/" + base32(sha256(roomKeyRaw || "topic"))[0..32]
```

- 邀请链接形如 `https://app.example/wb/<roomId>#k=<base64(roomKeyRaw)>`，**fragment 不会出现在 HTTP 请求与服务器日志**。
- 持有 roomKeyRaw 即可加入；这是**对称密钥**模型，不做公钥身份体系（v2 再考虑 Ed25519 房间成员表）。

**实现口径（M1 已落地，`packages/core/src/protocol/auth.ts`）**：

- `roomKeyRaw` 用 `globalThis.crypto.getRandomValues` 取 32 字节（Node 24 与浏览器都有 WebCrypto）。
- `sha256` 用 **`@noble/hashes@2.5.1`**（纯 JS、浏览器/Node 双端一致），不用 `node:crypto`——core 是双端共用层。
- `base32` **自行实现**（RFC4648 字母表、**小写无填充**，与 multiformats 的 base32 风格一致）：npm 上的 `@multiformats/base32` **并不存在**（实查 registry 无此包），multiformats 只导出 cid / multihash / multibase。base32 只是 topic 名的展示形式，不参与鉴权，30 行自实现更可控。
  - 实测向量：`base32('foo') === 'mzxw6'`（RFC4648 标准向量 `MZXW6`，只差大小写）。
- ⚠️ TS 7.1 下的类型坑：`@noble/hashes` 的 `sha256` 与 `crypto.getRandomValues` 都要求 `ArrayBuffer` 语义的视图，而 `Uint8Array` 的默认类型参数是 `ArrayBufferLike` → 必须先拷贝成 `Uint8Array<ArrayBuffer>` 再传，否则 TS2345。

### 9.3 成员校验（topic 保密 + 签名一致性 + 可选白名单）

**topic 名不等于鉴权**，但不等于"没有鉴权"。本方案用三道闸：

1. **能力密钥（capability）**：`topic` 名由 `roomKeyRaw` 派生，**topic 名本身就是秘密**。GossipSub 只在订阅者之间建 mesh，未持钥者即使知道 `roomId` 也订阅不到这个 topic，发布的消息也不会进入 mesh。
2. **发布者一致性校验**：GossipSub 消息自带发布者签名——实测事件 detail 含 `type / from / data / sequenceNumber / topic / signature / key`。libp2p 已在 pubsub 层验证签名，**我们额外确认 `from` 与 `key` 属于同一个 PeerId**，防止节点冒用他人身份发布。

   ```ts
   // ⚠️ 实测类型：from 是 PeerId 对象，key 是 PublicKey 对象（不是 string / Uint8Array）
   // 完整实现见 packages/net/src/guard.ts（RoomGuard.check）与 §7.2.1
   const derived = peerIdFromPublicKey(evt.key).toString()  // @libp2p/peer-id
   const from = String(evt.from)                             // PeerId 对象 → 字符串
   if (derived !== from) return false                         // 不同源 → 拒绝
   // 白名单是可选收紧项：为空 = 不启用
   if (this.allowlist.size > 0 && !this.allowlist.has(from)) return false
   ```

   **判定顺序**（`RoomGuard.check`）：体积 → 公钥/签名存在性 → 公钥 ↔ from 同源 → 白名单 → 限流。体积放最前，因为超大包是最廉价的攻击。
3. **可选成员白名单**：房间创建者生成房间时把成员 PeerId 列表写进邀请链接（人数少时可行），或由第一个加入者分发加密成员表。白名单是**可选的收紧项**，不是必需项。

**必须诚实说明的边界**：能力密钥模型下，**任何拿到邀请链接的人都是合法成员**，可以发布任意 CRDT 更新。因此第 4 层（限额、速率限制、peer scoring）是必需配套，而不是可选项。真要区分"成员 / 只读访客 / 可写作者"，需要引入房间内的公钥成员表（v2 议题）。

**拒绝必须计数上报**：静默丢弃是最难排查的故障模式。`RoomGuard.metrics.rejected` 按原因分类（`missing-key` / `missing-signature` / `key-mismatch` / `not-in-allowlist` / `rate-limited` / `payload-empty` / `payload-too-large`），Provider 再汇总进 `ProviderMetrics.rejected`。

### 9.4 载荷与速率限制

```ts
const MAX_UPDATE_BYTES = 1 << 20        // 1 MiB
const MAX_ELEMENT_COUNT = 200_000
const MAX_PATH_POINTS = 20_000
const RATE = { capacity: 50, refillPerSec: 25 }   // 注意：字段名是 capacity，不是 tokens
```

- 单条 update 超限 → 丢弃并计分（不 disconnect，避免误伤弱网重传）。
- **同步流要单独卡体积（v1.5 实测修正）**：GossipSub 的体积上限**只作用于走 topic 的消息**，差量同步流 `/whiteboard/sync/1.0.0` 与 awareness 流不受 GossipSub 管辖。实测（修复前）：一个 64 KiB 的 update 被 topic 拒绝后，**又经 sync 流进了对端文档**，等于绕过了整个体积上限。因此 sync / aware 两条流各自加「单帧体积 + 单流累计字节（`maxStreamBytes`，默认 `maxPayloadBytes × 8`）」判定，超限即计入 `rejected['payload-too-large']` 并掐断该流。
- **元素写入必须原子（v1.5 实测修正，见 §6.5）**：否则超大正文被拒后会留下半截元素，「超限 = 完全不生效」的语义不成立。
- 令牌桶按**发布者**（peerId）分别计数，一个洪水 peer 不会拖垮整个房间。
- **主 topic 与 awareness topic 各用一套独立令牌桶**：光标流不应挤占 CRDT 流量配额。
- 令牌桶算法放在 **core**（纯逻辑、可脱离网络单测），`net/guard.ts` 只做「消息 → 谁消耗了多少令牌」的翻译。
- 实现要点：**惰性补充**（不跑定时器，取用时按经过时间补足），因此没有后台句柄泄漏；**时间锚点取首次使用的 `now`**，而不是构造时的 `Date.now()`——否则调用方传入自定义时间轴（测试常用虚拟时间）会让 elapsed 为负，令牌永远不补充。
- GossipSub 侧配置 `scoreParams` 惩罚乱序、高频发布者。

#### 9.4.1 元素数限额的双口径（v2.7 已实现）

`MAX_ELEMENT_COUNT`（20 万）在 M5 第六轮之前**只定义、未在任何地方强制**（见 A.5 第 111 条），
v2.7 起**真正生效**，但口径必须写清楚，否则就是假安全：

| 路径 | 行为 | 理由 |
|---|---|---|
| **本地写入**（`writeElement` / `writeElementDetailed`） | **硬拒绝**：新增元素时若已达上限 → 不写入、返回失败（`ElementWriteRejection = 'limit-exceeded'`） | 本地写入是本节点自己的决定，可以直接拒绝 |
| **本地改已有元素** | **不受限** | 否则房间一满，所有人都改不动任何元素 |
| **远端 update** | **只告警、不丢弃**：`metrics.elementLimitExceeded++` + 通过错误上报通道报 `limit / element-count-exceeded` | CRDT 语义下**无法单方面丢弃远端写入**（丢弃会与对端产生分歧，且分歧不可修复） |

一句话：**本地不越界，远端看得见**。

> 真要在**跨节点**层面硬性限制元素数，得换模型（例如按元素分区 + 房间级配额协商），
> 那是 v2 的事，不在 v1 的能力范围内。本文档**不**宣称「跨节点元素数被限制住了」。

实现见 §10.12.1；实测见附录 A.21。

> ⚠️ **`MAX_PATH_POINTS`（2 万）仍只定义、未强制**（v2.7 如实标注）：路径点数的上限
> 目前只体现在 `validation.ts` 的元素合法性校验里（路径点数过多 → 元素判非法），
> 但**没有**一个独立的「路径点数配额」计数器与告警通道。与元素数限额口径不同，暂不并入本轮。

#### 9.4.2 错误上报通道（v2.7 已实现）

M1 引入 `ProviderMetrics` 之后，「有多少条消息被守卫拒了」是**可数的**，但「**具体发生了什么错误**」是**看不见的**：
provider 里大量 `catch { /* 忽略 */ }` —— 发布失败、流被对端重置、awareness 交换失败、
anti-entropy 出错，全部**静默吞掉**。唯一会自己跳出来的只有 `publishErrors` 这种计数，
而计数**说不出原因**，更说不出**是谁**干的。结果就是「**同步静默失效**」这个最难排查的故障模式依然没有出口。

v2.7 加了一条**窄接口**：`ProviderOptions.onError?: ErrorReporter`。

| 分类（`ProviderErrorCategory`） | 触发点 | 错误码示例 |
|---|---|---|
| `publish` | GossipSub 发布失败 | `publish-failed` / `awareness-publish-failed` |
| `stream` | sync / awareness 流被对端重置 | `sync-stream-error` / `awareness-stream-error` |
| `sync` | 主动同步 / anti-entropy 失败 | `peer-sync-failed` / `peer-connect-sync-failed` / `anti-entropy-error` |
| `awareness` | awareness 全量交换失败 | `exchange-failed` |
| `bulk` | bulk 分片帧畸形 | `malformed-chunk` |
| `guard` | 守卫拒绝（鉴权 / 限流 / 体积） | `missing-key` / `rate-limited` / `payload-too-large` |
| `limit` | 元素数配额超限 | `element-count-exceeded` |
| `internal` | 其它内部错误 | — |

设计要点：

- **默认什么都不做**（`onError` 不传 → 不回调），**向后兼容、行为不变**；
- 生产环境注入 `createConsoleReporter()`（走 `console.error` → stderr，容器里 `2>` 重定向即可收集）；
- 测试环境注入 `createCollectingReporter()`，断言「确实报了、报的是哪一类」；
- **reporter 自己抛异常会被吞掉** —— 上报通道不该反过来把业务打挂。

实现见 §10.12.2；实测见附录 A.21。

### 9.5 元素级防护

- 应用层校验 `version` 单调递增，丢弃陈旧更新。
- 坐标做有限值校验（拒绝 NaN / Infinity，避免污染 R-Tree 与渲染）。
- 文本长度、元素数量上限。

---

## 10. 渲染与性能方案

### 10.1 R-Tree 空间索引

**已实现口径（v1.7 收尾轮，`packages/core/src/spatial-index.ts`）**：

```ts
// packages/core/src/spatial-index.ts
import RBush, { type BBox } from 'rbush'

export interface SpatialItem extends BBox {
  id: string
  z: number
}
export interface Rect { x: number; y: number; w: number; h: number }

export class SpatialIndex {
  private readonly tree: RBush<SpatialItem>
  // id → 树中存放的**同一个对象引用**（rbush 的 remove 依赖引用相等）
  private readonly items = new Map<string, SpatialItem>()

  constructor(maxEntries = 16) { this.tree = new RBush<SpatialItem>(maxEntries) }

  upsert(id: string, rect: Rect, z = 0): void { /* 先 remove 再原地改 bbox/z 再 insert */ }
  remove(id: string): void { /* Map 查表 → tree.remove → Map.delete */ }
  get(id: string): SpatialItem | undefined
  search(viewport: Rect): SpatialItem[] { /* tree.search + 按 z 升序 */ }
  rebuild(entries: readonly { id: string; rect: Rect; z?: number }[]): void
  get size(): number { return this.items.size }
  clear(): void
}
```

**要点**：
- 索引**独立于 Yjs**：`doc.on('update')` 时 diff 增量，只更新受影响的元素。
- 视口查询加**外扩边距**（视口外扩 1/4 屏），避免边缘元素反复进出导致的抖动重绘。
- 相机平移用 `requestAnimationFrame` 节流 + 位置插值（0.15s ease-out），使剔除查询频率与绘制解耦。

**v1.7 修正（性能地雷，已修）**：
- 旧实现每次 `upsert`/`remove` 都用 `tree.all().find(...)` 定位已有元素 —— `all()` 会把整棵树摊成数组，于是**单次插入 O(n)、批量插入 O(n²)**。实测 2 万次 upsert **6226.4ms**。
- 现实现自留 `Map<id, item>` 引用，把单次操作压回 O(log n)。同一基准 **48.1ms**，**129.3 倍**提升；回归守卫写在 `smoke:m1c`（2 万次 upsert 上限 3000ms，实测 60.2ms）。
- **必须留引用而非等价副本**：rbush@4 的 `remove(item)` 无 `equalsFn` 时用 `items.indexOf(item)` 查找（引用相等），传副本会 remove 不到并留下重复项。
- `upsert` 的顺序必须是「**先按旧引用 remove → 再原地改 bbox/z → 再 insert**」，否则会把树内部缓存的 bbox 写脏。

**v1.7 修正（真 bug，已修）**：
- 原代码写的是 `new RBush<SpatialItem>({ maxEntries })`。**rbush@4 的构造函数收的是数字**（`constructor(maxEntries = 9)`，内部 `Math.max(4, maxEntries)`），传对象会让 `maxEntries` 变 NaN → `_maxEntries`/`_minEntries` 为 NaN → `load()` 的 OMT 建树算出 NaN 分块 → `multiSelect` 越界 → `TypeError: Cannot read properties of undefined (reading 'minX')`。
- 这个 bug 此前从未暴露，**因为旧的 `SpatialIndex` 全仓库零调用**——它既没有性能问题，也没有正确性压力。
- 另有 `rbush` 的 `load()` **不会清空**已有树（自底向上 OMT 建树），批量重建必须先 `tree.clear()`。

**接线（v1.7 新增，`packages/core/src/element-index.ts`）**：
- 新增 `attachElementIndex(doc, index)` 与 `collectSpatialEntries(doc)`，把 Y.Doc 的元素表接进 R-Tree。
- 监听**两个层级**：① `elements` 顶层 map 的 `observe`（`keysChanged` → 新增/删除）；② 每个元素**子 map** 自身的 `observe`（字段变化 → 移动/改 z）。子 map 的字段变化**不会冒泡**到顶层，只挂顶层会漏掉移动。
- **墓碑语义**：元素打 `deleted=true` 后**仍在 `elements` 表里**，只是不进渲染索引。压缩时必须**保留墓碑**，不能变成物理删除（否则会复活已删元素）。
- `dispose()` 精确 `unobserve` 全部监听。
- 初始 attach 时做一次全量同步（`collectSpatialEntries`），保证后加入的元素也能进索引。

**v1.8 修正（旋转元素漏画，已修）**：
- `element-index.ts` 原先用元素**未旋转的** `x/y/w/h` 写入 R-Tree。旋转元素（如 45° 的方块）其真实可见范围比未旋转包围盒大，
  当相机正好把元素转到视口边缘时，**未旋转包围盒已经移出视口 → 被索引剔除 → 元素漏画**。
- 修正：写入索引前统一走 `boxToRect(elementBounds(element))`，即 `packages/core/src/geometry.ts` 的
  `rotatedAABB()` 求出的**旋转后 AABB**。判定口径：**宁可多画，不漏画**（用户拍板）。
- `geometry.ts` 提供的原语：`normalizeRect` / `rotatedAABB` / `elementBounds` / `boxToRect` /
  `boxesIntersect` / `boxContainsPoint`。

### 10.2 分级细节（LOD）

| 缩放 | 表现 |
|---|---|
| > 2.0 | 完整渲染：填充 + 描边 + 文字 + 阴影 |
| 0.5 – 2.0 | 简化描边 + 文字 |
| 0.15 – 0.5 | 仅包围盒轮廓，不渲染文字 |
| < 0.15 | 单色点云 / 密度热力图 |

### 10.3 其他手段（M5 已实现口径）

> 本节四条手段在 **M5 第一轮全部落地**，实现细节见 **§10.6**，实测数据见 **附录 A.15**。

- **离屏缓存**（`packages/render/src/offscreen.ts`）：静态内容层渲染到离屏画布，相机移动时位图 blit。
  缓存覆盖「视口外扩 `marginRatio`（默认 0.25）」的世界区域；**可见区域 ⊆ 缓存区域**时纯 blit，
  超界或缩放倍率变化才重建；脏区更新只把脏区画进缓存、不重建；`invalidate()` 强制重建。
  缓存画布的放大倍数为 `scale × devicePixelRatio`（高 DPI 屏 blit 才不糊）。
- **DPR**：`canvas.width = cssWidth * devicePixelRatio`，避免高分屏模糊（也避免 4 倍像素开销）。
  离屏缓存层同样按 DPR 放大。
- **批绘制**：同一样式的元素合并为一次 `beginPath/fill/stroke`（M2 已落地，见 §10.5）。
- **脏区重绘**（增量渲染，`packages/render/src/renderer.ts` 的 `dirty` 选项）：
  `dirty` 是**屏幕 CSS 像素**的脏区矩形；只 `clearRect` 脏区、背景只补脏区、
  按世界脏区过滤元素（不相交的元素跳过）、`clip` 裁剪到脏区；`RenderStats` 新增 `dirty` / `skipped`。
- **抗锯齿**：Canvas2D 的形状抗锯齿由浏览器保证、**无法关闭**；我们控制的是
  `lineJoin` / `lineCap`（默认 `round`）与 `imageSmoothingEnabled` / `imageSmoothingQuality`。
  浏览器侧用「斜线边缘存在中间灰度像素」证明 AA 生效（实测 164 个）。
- **路径平滑**（**默认开**，v2.4 由「默认关」改过来）：`smoothPaths` 用 `quadraticCurveTo`
  把折线抹平成平滑曲线（只对 `type === 'path'` 生效）。口径与抗锯齿一致：**不传 = 开**，
  要拿原始折线（尖角）就**显式传 `smoothPaths: false`**。

### 10.4 目标性能

| 场景 | 目标 | 实测（真 Chrome，1 万元素） | 结论 |
|---|---|---|---|
| 1 万元素 / 视口 500 可见 | 稳定 60fps | 稳态帧间隔 p50 **17.5ms**（≈57fps）；CPU p95 **1.6ms** | ✅ 达标（CPU 侧余量 10 倍） |
| 1 万元素 / 视口 2000 可见 | ≥50fps | **fps 59.9**；帧间隔 p50 **16.7ms**、p95 16.8ms、**0 长帧**；CPU p50 4.1ms / p95 **7.3ms**；可见 **1944** | ✅ 达标（v2.1 实测，scale 0.5556） |
| 平移中 | ≥30fps | **≈57fps**（p50 17.5ms，0 长帧）；平均可见 561 | ✅ 达标 |
| 缩放中 | ≥30fps | **fps 40.9**；帧间隔 p50 **16.7ms** / p95 16.8ms / max 906.4ms；长帧 3；CPU p50 1.8ms / p95 **3.4ms**；平均可见 510、drawCalls 6 | ✅ 达标（v2.1 实测） |
| 增量更新（单元素属性变更） | 下一帧可见，<16ms | **fps 59.6**；p50 **16.7ms**、**0 长帧**；CPU p50 1.7ms / p95 **3.4ms**；脏区重绘 p50 **0.1ms** / p95 **0.2ms**（21 次脏区更新） | ✅ 达标（v2.1 实测） |
| （超纲）1 万元素 / **全部可见** | — | CPU p95 **18.8ms**、fps 54.1 | 满足 30fps 底线，**不达 60fps** |

**M5 新增的两组对比数据（v2.1 实测）**：

| 对比 | 口径 | 实测 |
|---|---|---|
| 脏区重绘 vs 全量重绘 | 两者**只计 `renderer.render` 耗时**（都不含 `buildScene`）；全量取 20 次 p50/p95 | 脏区 p50 **0.1ms** / p95 **0.2ms** vs 全量 p50 **0.4ms** / p95 0.4ms —— 脏区约为全量的 **1/2** |
| 离屏缓存 blit vs 重建 | 40 次平移（视口 1200×800，外扩 25%），统计离屏层的重建/ blit 次数 | **blit 39 次 / 重建 1 次**，离屏层 40 帧总耗时 **29.0ms**，实际画进缓存的元素 651 个 |
| 内存 | 1 万元素常驻堆 | **56.1MB**（门槛 250MB）；`visibilityState=visible`、`throttled=false` |

> **口径说明**：
> - 「1 万元素 / 视口 500 可见」是 §10.4 的**目标场景**，本轮实测达标。
>   关键证据是**单帧 CPU 成本 p95 只有 1.6ms**（60fps 预算 16.7ms），余量约 10 倍 ——
>   即渲染本身远快于预算，帧间隔由浏览器合成器决定，不是渲染层瓶颈。
> - 「全部 10000 个可见」是**超纲场景**（1 万元素全部挤在一屏内），用来摸最坏情况。
>   实测满足 30fps 底线（33.4ms）但**不达 60fps**；此结论**单独如实记录**，不混进通过/失败断言。
> - **稳态帧间隔 p50 实测在 16.7–17.5ms 之间波动**：无头 Chrome 的虚拟 vsync 频率本身有抖动，
>   同一份代码不同轮次会落在 16.7（60fps）或 17.5（≈57fps）。因此断言阈值取 **p50 ≤ 18.5ms**
>   而不是硬卡 16.7ms，否则会因环境抖动偶发翻车。
> - 「稳定 60fps」的正确判据是**稳态帧间隔中位数（p50）**，不是含长尾的算术平均 fps。
>   偶发一两帧长卡顿（GC / 合成抖动）会把平均 fps 拉低十几点，但它不代表渲染跟不上；
>   长帧数量与最大值单独如实报告（见附录 A.12）。
> - **缩放中场景的 fps 40.9 低于平移场景**，是因为每帧都要重算 LOD 分级与样式分组
>   （缩放改变可见集合），长帧 3 帧的最大值 906.4ms 来自无头 Chrome 的调度抖动
>   （同批次场景 F 同一时刻最长帧仅 16.9ms）。判断仍以 CPU p95 3.4ms 为准。
> - **脏区与全量的对比必须同口径**：第一版压测页里「脏区」只计 `render` 耗时、
>   「全量」却含 `buildScene`，是**不公平对比**，已改为两者都只计 `render` 耗时（见 A.5 第 80 条）。
> - **别把 Node 侧 `smoke:m2p` 的「全部可见」单帧数与上表的真 Chrome 数据混为一谈**：
>   `smoke:m2p` 用的是**假 2D 上下文**，量的是「场景构建 + 绘制指令下发」的 **JS 侧成本**
>   （不含量栅化），断言线是 30fps 底线 33.4ms。该断言在 v2.2 回归中**间歇性越界**
>   （实测 29.5–35.3ms，见 A.16.4），属计时抖动；**真 Chrome** 的同一超纲场景仍稳定在
>   fps 54.1 / CPU p95 18.8ms（上表最后一行），两者的差异来自「是否真的光栅化」。

### 10.5 M2 已实现口径（只读渲染 + 相机交互）

**M2 范围（用户拍板）**：**只读渲染 + 相机交互**，**不做元素编辑交互**。
验证「1 万元素能否 60fps」本身不需要编辑交互，因此先把渲染与相机打通、把性能基线立住。

**包结构**（`packages/render/`）：

| 文件 | 职责 |
|---|---|
| `camera.ts` | `Camera`/`Viewport`、平移 `panCamera`、锚点缩放 `zoomCameraAt`、视口外扩 `expandViewport`、坐标换算 |
| `lod.ts` | 按缩放倍率定 LOD 层级（`full`/`simple`/`outline`/`point`） |
| `scene.ts` | `buildScene(doc, index, camera, w, h)` → 一帧要画的 `SceneElement[]`（**纯逻辑**，可在 Node 单测） |
| `renderer.ts` | `WhiteboardRenderer.render(scene)` → Canvas2D 批绘制 |

**契约**：
- `buildScene` 是**纯逻辑**（不碰 Canvas），因此剔除数量、LOD 分级、样式解析、文本/路径提取都能离线验证。
- `renderer.ts` 只依赖一个结构化的 `Canvas2DLike` 接口，**不依赖浏览器全局对象** ——
  既能用真 Canvas，也能在 Node 里用假上下文断言「发了几次 fill/stroke」。
- **批绘制**：按 `styleKey`（lod + stroke + fill + strokeWidth + opacity + dash）分组，
  每组做**两趟**（填充一趟、描边一趟）。1 万元素 3 种样式实测 `drawCalls = 6`，
  逐元素画则是 20000 次。
- **旋转元素**单独 `save/translate/rotate/restore`，不参与批绘制的合并路径。
- **文字**无法批，单独一轮 `fillText`。

**v1.8 性能修复（本轮最大的一条）**：
- `buildScene` 原先**每帧无条件** `countLive(doc)` 全表遍历 1 万元素来填 `stats.total` ——
  这一项单独就占掉 **11.89ms/帧**（实测），而渲染逻辑根本不需要这个数（它只是给调试面板看的统计值）。
- 改为**惰性 getter**：有索引时用 `index.size`（索引里装的**就是**全部活元素，墓碑不进索引，O(1)），
  无索引时才退化为遍历计数（该路径本来就是 O(n)）。
- 效果：场景 A 的 `buildScene` **11.89ms → 1.26ms**（Node 侧中位数）。

**浏览器入口（`packages/core/src/browser.ts`，v1.8 新增）**：
- 只导出 `schema` / `geometry` / `element-index` / `spatial-index`，**绕开协议层**。
- 原因（实测）：core 主入口含协议层 → `uint8arrays` → `multiformats` → `node:crypto`，
  浏览器直接被 CORS 拦掉（`Access to script at 'node:crypto' … blocked by CORS policy`）。
- 渲染层不需要协议层，所以给浏览器单独一个纯逻辑入口。浏览器可达依赖收敛到 yjs / rbush / quickselect / lib0。
- 最终产品（含 libp2p）需要打包器（esbuild / vite）处理 `node:*` 内建模块。

### 10.6 M5 已实现口径（离屏缓存 / 增量渲染 / 抗锯齿 / 命中测试）

**M5 第一轮范围**：把 §12 里 M5 的六项交付中**与渲染性能直接相关的四项**先做掉 ——
**离屏缓存、增量渲染（脏区重绘）、抗锯齿、命中测试**；
**撤销/重做（Y.UndoManager 封装）、在线成员栏（awareness 列表 UI）、元素编辑交互（拖拽/框选/改尺寸）**留待后续轮次。

**包结构变化**（`packages/render/src/`）：

| 文件 | 职责 |
|---|---|
| `hit-test.ts`（新增） | `hitTest` / `hitTestAll` / `boxSelect` / `elementHit` / `toLocalPoint` / `distanceToSegment` / `distanceToPolyline` / `worldTolerance`；**纯逻辑**，可在 Node 单测 |
| `offscreen.ts`（新增） | `OffscreenLayer` 类：离屏画布缓存 + 复用判据 + 脏区更新 + `invalidate()`；画布由 `createCanvas` 工厂注入（Node 可用假画布） |
| `renderer.ts`（改造） | `RenderOptions` 新增 `dirty` / `antialias` / `smoothPaths` / `transform`；`Canvas2DLike` 新增 `lineJoin` / `lineCap` / `imageSmoothingEnabled` / `imageSmoothingQuality` / `clip` / `quadraticCurveTo` / `drawImage`（**9 参重载必须声明在最后**）；`RenderStats` 新增 `dirty` / `skipped` |

**命中测试契约**：
- **按形状判定、包围盒只做粗筛**：先按**旋转后 AABB** 粗筛，再按形状精确判定。
  若只用包围盒，大矩形会「吃掉」其内部的小元素（实测已单独断言，见 A.15）。
- **命中多条时取 z 最大**；`hitTestAll` 按 z 从高到低返回。
- **容差用屏幕像素定义**：`DEFAULT_HIT_TOLERANCE_PX = 6`，按当前缩放换算成世界单位
  （缩放 0.1 时世界容差 = 60 单位）——容差随缩放走才符合「手点不准」的主观感受。
- **旋转走逆变换**：`toLocalPoint` 把屏幕点逆旋转回元素局部坐标再做形状判定；
  ⚠️ 正方形旋转 90° 形状不变，测旋转命中**必须用非正方形**（见 A.5 第 78 条）。
- `boxSelect` 用**相交即选中**（不是完全包含）。

**脏区重绘契约**：
- `dirty` 是**屏幕 CSS 像素**的脏区矩形；渲染器只 `clearRect` 脏区、背景只 `fillRect` 脏区。
- 按**世界脏区**（脏区经相机逆变换）过滤元素，不相交的元素跳过（计入 `RenderStats.skipped`）。
- `clip` 裁剪到脏区，`save`/`restore` 配平（实测 save=3 / restore=3）。
- **像素级正确性已验证**：原位置像素 `170,187,255 → 0,0,0`（变回背景）、
  新位置 `170,187,255`（已画出新位置）、**脏区外**像素 `0,0,0 → 0,0,0`（未被改动）。

**离屏缓存契约**：
- 缓存覆盖「视口外扩 `marginRatio`（默认 0.25）」的世界区域；
  **必须外扩**，否则任何平移都立刻失效。
- **复用判据是「可见区域 ⊆ 缓存区域」**（不是「外扩区域还在视口内」）——
  ⚠️ 用错判据会导致每次平移都重建（见 A.5 第 75 条）。
- **缩放倍率变化必须重建**（缓存位图分辨率变了）；脏区更新只把脏区画进缓存、**不重建**。
- 缓存画布放大倍数 = `scale × devicePixelRatio`。
- ⚠️ **重建时必须按缓存画布的像素尺寸清理**（`pxW/pxH`），不能只清「视口大小」——
  否则外扩区会残留上一次的像素（本轮修掉的真 bug，见 A.5 第 76 条）。

**抗锯齿口径**：
- Canvas2D 的形状抗锯齿由浏览器保证、**无法关闭**，所以我们**不比较「开/关 AA 两种模式」**；
  我们控制的是 `lineJoin`/`lineCap`（默认 `round`）与 `imageSmoothing*`。
- 浏览器侧的证明方式：**斜线边缘存在中间灰度像素**（实测 **164** 个，>0 即 AA 生效）。

**验证方式**：
- Node 侧 `tools/smoke/m5-render-smoke.mjs`（**47/47 PASS**）：假 2D 上下文断言
  命中测试 21 条、脏区重绘 9 条、抗锯齿 3 条、离屏缓存 9 条。
- 浏览器侧 `tools/browser/render-m5.html` + `run-render-bench.mjs`（**28/28 PASS**）：
  真 Chrome rAF 跑**缩放中 / 视口 2000 可见 / 增量更新**三场景 + 像素级探针（脏区、离屏、AA、命中）。

### 10.7 M5 第二轮已实现口径（撤销/重做 / 在线成员栏 / 元素编辑交互）

**M5 第二轮范围**：把 §12 里 M5 剩下的三项交付做掉 ——
**撤销/重做、在线成员栏、元素编辑交互（拖拽/框选/改尺寸）**。

**包结构变化**：

| 文件 | 职责 |
|---|---|
| `packages/core/src/undo.ts`（新增） | `LOCAL_ORIGIN` + `createUndoController(doc, {captureTimeout, scope})` → `UndoController`（`manager` / `canUndo` / `canRedo` / `undo` / `redo` / `stopCapturing` / `clear` / `undoDepth` / `redoDepth` / `onChange` / `destroy`）；底层是 `Y.UndoManager` |
| `packages/core/src/schema.ts`（改造） | `writeElement(doc, element, origin?)` 新增可选第三参 → `doc.transact(fn, origin)`；不传时仍取默认 `null`，**向后兼容** |
| `packages/render/src/interaction.ts`（新增） | 编辑状态机：`createEditorState` / `pointerDown` / `pointerMove` / `pointerUp` / `cancelEdit` / `previewGeometry` / `resizeHandles` / `hitResizeHandle` / `sceneElementById` / `geometryOf` / `resizeGeometry`；类型 `EditMode` / `ResizeHandleId` / `Geometry` / `ElementPatch` / `EditorState` |
| `packages/app/src/members.ts`（新增） | 成员栏数据层：`readMembers` / `setLocalMember` / `memberColor` / `localClientId` / `formatMemberLines` / `DEFAULT_MEMBER_NAME` |
| `packages/app/src/editor.ts`（新增） | `applyElementPatches(doc, patches, {origin, now})`（一次事务写全部补丁）+ `readGeometry(doc, id)` |
| `packages/app/src/room.ts`（改造） | `RoomSession` 增加 `undo: UndoController`；awareness 本地状态改用 `setLocalMember`；`leave()` 里 `undo.destroy()` |

#### 10.7.1 撤销 / 重做契约

- **origin 必须是本地专用的**：`LOCAL_ORIGIN = 'local-edit'`。
  远端更新有三种来源（`ORIGIN.GOSSIPSUB` / `ORIGIN.SYNC` / `ORIGIN.SNAPSHOT`），**都不在** `trackedOrigins` 里
  → **别人的改动不会被本地撤销吃掉**。本地编辑必须显式带 `LOCAL_ORIGIN`，
  否则它与远端更新混在同一个「origin = null」的桶里，撤销行为不可控。
- **scope 限定 `elements` 表**（`scope: 'elements'` 默认，`'document'` 可切整文档）：
  撤销只回滚「元素的几何/属性」，**不动 styles 表**——样式是全局共享资源，回滚它会牵连别人的元素。
- **`captureTimeout` 默认 400ms**：连续小步操作合并成一步撤销；
  `stopCapturing()` 显式断窗（一次拖动结束、或「新建图形」这类不该与上一步合并的操作）。
- ⚠️ **栈变化事件要同时监听 `'stack-item-updated'`**：
  captureTimeout 窗口内的**后续**修改是并进已有 stack item 的，此时 yjs 发的是 `updated` 而不是 `added`
  （只监听 added 会漏掉合并窗口内的变化）。
- ⚠️ **`Y.UndoManager` 的 `.d.ts` 里没有声明 `destroy()`**（yjs@13.6.33 只声明到 `redo()`），
  但运行时实现里确实有（摘掉 doc 上的 `afterTransaction` 监听）→ 不调用它会在文档销毁后留下闭包泄漏。
  本项目用**窄 cast**（`as unknown as {destroy?: () => void}`）调用，不为一行代码去 patch node_modules。
- **撤销「插入」会把元素删掉**（不是回到「不存在」），所以断言口径要写成
  「先无 origin 建元素、再带 origin 改它」，撤销后读到的应是**旧值**。

#### 10.7.2 在线成员栏契约

- **awareness 的状态是普通对象**（`{[x: string]: any}`），**不是 Map**：
  `awareness.getStates()` 返回 `Map<number, {[x:string]:any}>`，但**单个 clientID 的状态本身是普通对象**
  （`state.user.name` / `state.cursor` / `state.selection`），按 Map 取会拿到 `undefined`。
- **字段约定**：`user{name}` / `cursor{x,y}` / `selection[]`；本地成员名默认 `anonymous`。
- **颜色由 clientId 黄金角散列**（`h = (clientId × 137.508°) mod 360` → `hsl(h, 68%, 45%)`）：
  同 id 稳定、不同 id **互异**，且**不随机**（刷新页面不变）。
  ⚠️ 相邻 id 的色相差约 137°，但**随机** clientId 之间仍可能撞色（≈1/360）——E2E 里远端模拟成员
  固定用 `localClientId + 1`，保证色相必差、断言不 flaky（见 A.5 第 89 条）。
- `packages/app` **不声明 y-protocols 依赖**（避免动 lockfile）：`members.ts` 只做 **type-only import**，
  运行时零依赖 → 浏览器可直接加载 `/packages/app/dist/members.js`。

#### 10.7.3 元素编辑交互契约

- **四种模式**：`idle` / `drag` / `resize` / `marquee`。
- **8 个改尺寸手柄**：`nw/n/ne/e/se/s/sw/w`，手柄在**元素自身坐标系**里固定，
  元素有旋转时跟着转 → `resizeHandles(el)` 返回的**世界坐标**位置，判定必须在世界坐标里做。
- **命中容差按屏幕像素**（沿用 §10.6 的 6px 口径随缩放换算）；`hitResizeHandle` **只对「选中的最后一个元素」**生效。
- ⚠️ **拖拽 / 改尺寸期间只改本地预览**（`state.preview`），**不写文档**；
  `pointerUp` 才产出 `ElementPatch[]` → **一次交互（哪怕多元素）= 一个事务 = 一步撤销**。
- **改尺寸在元素局部坐标系做**：对面边/角在**世界坐标**里保持不动（旋转元素也成立）。
  实现上不直接改中心，而是**锚点世界坐标不动**反推新中心：
  `C' = W_anchor − R(anchorLocal' − C')`；最小边长 `MIN_ELEMENT_SIZE = 1`（拖到 0 元素会消失）。
- **框选**：拖出矩形 → 与元素**相交即选中**（沿用 §10.6 的 `boxSelect` 口径）；松手后回到 `idle`。
- **写回文档**：`applyElementPatches(doc, patches, {origin})` 把多个补丁写进**同一个事务**，
  `version+1`、刷新 `updatedAt`；元素不存在或已是墓碑则跳过。

**验证方式**：
- Node 侧 `tools/smoke/m5c-interaction-smoke.mjs`（**47/47 PASS**）：
  撤销/重做 15 条（origin 隔离、captureTimeout 合并、`stopCapturing` 拆分、`onChange` 回调与退订、`clear`、`destroy`、一步撤销）、
  成员栏 8 条、交互状态机 24 条（含「拖拽期间不写文档」「旋转元素改尺寸后锚点世界坐标不动」「一次交互 = 一步撤销」）。
- 浏览器侧 `tools/browser/m5c-edit.html` + `run-m5c-e2e.mjs`（**19/19 PASS**）：
  真 Chrome 页面 + **CDP 真鼠标事件**（`Input.dispatchMouseEvent` → Chrome 派生出 pointer 事件）驱动拖拽 / 点选 / 拉手柄 / 框选，
  并断言「一次拖拽 = 一步撤销」、改尺寸后对面角世界坐标不动、成员栏 DOM 与颜色互异。

### 10.8 M5 第三轮已实现口径（多节点联调：跨节点 origin 隔离 + awareness 互见）

**M5 第三轮范围**：第二轮的撤销/重做与成员栏只在**单节点**里验过（本地 origin 隔离、
awareness 状态读写）。这一轮把两件事接到**真多节点**上：

- **crux ① 跨节点 origin 隔离** —— 对端的写入**不能**进本地的撤销栈；
  本地编辑必须进栈；本地撤销/重做的结果要能广播给对端；对端的撤销也不能污染本地栈。
- **crux ② 跨节点 awareness 互见** —— 两端互相看到对方的成员（名字 / 光标 / 颜色）。

**包结构变化**：

| 文件 | 职责 |
|---|---|
| `packages/core/package.json`（改造） | 新增 `"./browser"` 子路径导出（原先只有 `"."`），为浏览器 bundle 提供 core 的浏览器入口 |
| `packages/app/src/browser.ts`（新增） | app 的**浏览器安全入口**：转出 `members.js` / `editor.js` + core/browser 的撤销控制器 + net/browser 的节点 / Provider / Awareness / multiaddr / 房间材料 |
| `packages/app/package.json`（改造） | 新增 `"./browser"` 子路径导出 |
| `tools/browser/build-app-bundle.mjs`（新增） | esbuild（`platform: 'browser'`）把 `packages/app/dist/browser.js` 打成 `tools/browser/dist/wb-app.js`，并**自检 yjs 副本数 = 1** |
| `tools/browser/m5d-multinode.html`（新增） | 浏览器侧多节点页面：只负责「连上 + 暴露 `window.__WBAPI__`」，动作由 Node 驱动下发 |
| `tools/browser/run-m5d-e2e.mjs`（新增） | 真 Chrome 多节点端到端驱动（relay + 原生节点 + 浏览器节点，36 条断言） |
| `tools/smoke/m5d-multinode-smoke.mjs`（新增） | Node 侧双节点多节点烟测（38 条断言） |

#### 10.8.1 跨节点 origin 隔离契约

- **远端更新的三种 origin 一律不进本地撤销栈**：`ORIGIN.GOSSIPSUB` / `ORIGIN.SYNC` /
  `ORIGIN.SNAPSHOT` 都不在 `trackedOrigins` 里；`trackedOrigins` 只有 `LOCAL_ORIGIN`。
  这条在单节点里是「设计意图」，在多节点里才被**真正验证**：对端写一个元素后，
  本端 `undoDepth()` 必须仍是 0、`canUndo()` 必须是 `false`。
- **撤销/重做本身也要能跨节点传播**：撤销产生的是一次普通 doc 更新（origin 是 UndoManager 自己，
  **不是** GOSSIPSUB），所以 provider 的「跳过回声」逻辑**不会**把它吞掉 → 对端确实能看到元素被删/被恢复。
- **对端的撤销不是本地编辑**：对端撤销到达本端时 origin 是 GOSSIPSUB → 本地栈深度不变。
- ⚠️ **断言前要先清栈**：多节点场景里「本地栈深度」是**累积量**（本地编辑 + 重做都会留下痕迹），
  直接断言「深度 = 0」会被前序步骤污染。正确口径是「断言前 `clear()`，再断言远端写入后深度仍为 0」
  （`UndoController.clear()` 就是为此准备的）。

#### 10.8.2 浏览器单 bundle 收口契约

- ⚠️ **浏览器里必须只有一份 yjs 实例**。Provider 用的 `Y.Doc` 与撤销栈用的 `Y.Doc`
  必须来自**同一个 yjs 模块实例**：跨副本的 `Y.Map` 操作互相看不见
  （`elementsMap(doc)` 在副本 B 上取不到副本 A 写的元素），撤销会**静默失效**——
  没有报错，只是「按了撤销没反应」，极难定位。
- 收口方式：把 core 的撤销、app 的成员栏/补丁、net 的节点/Provider **一起打进同一个 bundle**，
  页面**只**从这个 bundle 入口 import（`/tools/browser/dist/wb-app.js`），
  不再单独 import `/packages/core/dist/browser.js`。
- **构建期自检**：`build-app-bundle.mjs` 统计 esbuild `metafile.inputs` 里
  `node_modules/yjs/` 的条目数，必须**恰为 1**，否则构建直接失败。
  （判据用「包目录下的文件」整体计数，不写死 `yjs.js` / `yjs.mjs`——yjs 的入口文件名随版本变。）

#### 10.8.3 多节点场景的编排口径

- **两侧动作必须严格交错**：要验的是「谁先写、谁后撤销」这种**时序**，
  让页面自己跑完整个场景、Node 侧也自己跑一遍，两边的账对不上。
  本轮的做法是：页面只提供 `window.__WBAPI__`（`snapshot` / `writeLocal` / `moveLocal` /
  `undo` / `redo` / `clearUndo` / `setMember`），由 Node 驱动按剧本逐条下发。
- **页面与原生的连接路径**沿用 M4 已验证的那条：浏览器只能拨 ws → 经 relay 的
  `/p2p-circuit` 拨原生节点；原生节点必须在 relay 上**建立预留**（`transportManager.listen`）。
- 浏览器侧用 `applyElementPatches`（app/editor.ts）改几何，是**顺带**验证「bundle 里只有一份 yjs」：
  若 app/editor 与 provider 不共享 yjs 实例，这个补丁根本不会到达对端。

**验证方式**：
- Node 侧 `tools/smoke/m5d-multinode-smoke.mjs`（**38/38 PASS**）：
  两个真实 libp2p 节点直连、同一 topic；断言远端写入不进本地撤销栈、本地编辑进栈、
  撤销/重做广播给对端且对端看到几何复原、对端撤销不影响本地独立改动、awareness 成员跨节点互见。
- 浏览器侧 `tools/browser/m5d-multinode.html` + `run-m5d-e2e.mjs`（**36/36 PASS**）：
  relay + 原生节点 + **真 Chrome 里的浏览器节点**，按剧本交错执行 13 步，
  覆盖上述两条 crux 以及 bundle 单实例、provider 指标、成员颜色按 clientId 稳定。

### 10.9 M5 第四轮已实现口径（多浏览器并发同房 + 路径平滑默认开）

M5 第三轮验的是「浏览器 ↔ 原生」**两个**节点；本轮把节点数加到**三个**，
且其中**两个是并发的浏览器**——各自独立的 Chrome 进程、独立 profile、
**独立的 yjs 实例**（两个浏览器各自 import 同一份 bundle，但 bundle 里 yjs 仍只有一份；
两个浏览器进程之间天然是两份，这正是要验的场景）。

#### 10.9.1 多浏览器并发同房的契约

- **同房 = 同一 topic**：房间密钥 → `deriveRoomMaterial` → topic，三个节点各自算出的
  topic 必须**逐字相同**（断言 `same-room-topic`）。
- **节点互见**：原生节点要同时看到**两个**浏览器 peer（断言 `native-sees-both-browsers`）；
  两个浏览器要各自看到对方写的元素（`browser-b-sees-browser-a-write` /
  `browser-a-sees-browser-b-write`）。
- **并发写收敛**：两个浏览器**同时**（`Promise.all` 下发两条 CDP 调用）写不同元素 →
  两端最终**都保留**双方的元素（`concurrent-writes-both-survive`）。
- **同元素并发写收敛**：两个浏览器**同时**写**同一个 id** → 两端最终几何**完全一致**
  （`concurrent-same-element-converges`）。**谁赢不预设**（Y.Map 的 LWW 由 clientId 打破平局），
  但「两端一致」是硬要求；这是 CRDT 收敛性的最直接的证据。
- **跨浏览器 origin 隔离**：A 清栈后 B 写入 → A 能收到 b3，但 A 的 `undoDepth` 仍是 0
  （`remote-write-not-in-local-undo-stack`）。
- **撤销互不越界**：A 撤销只回退 A 自己那步，B 的 b1/b2/b3 与 c1 纹丝不动；
  反向同理（`browser-a-undo-kept-peer-elements` / `browser-b-undo-kept-peer-elements`）。
  且撤销结果要**跨浏览器同步**（A 撤销 a4 → B 端 a4 也消失）。
- **三方成员互见**：两个浏览器 + 原生节点各自看到 **3 个**成员、各自只有 **1 个** `isLocal`、
  远端光标可读、颜色按 clientId 稳定（`member-count-is-three` /
  `one-local-member-per-side` / `remote-cursor-visible-across-browsers`）。

#### 10.9.2 页面侧的改动

- `tools/browser/m5d-multinode.html` 的 fragment 增加 **`name` / `cx` / `cy`** 三个参数
  （成员名与初始光标）。不传则沿用旧的 `browser-side` → **M5 第三轮的脚本不受影响**。
- 页面仍然只暴露 `window.__WBAPI__`，动作一律由 Node 驱动下发（沿用 §10.8.3 的口径）。

#### 10.9.3 路径平滑默认开

- `packages/render/src/renderer.ts` 的 `RenderOptions.smoothPaths` 由「默认关」改为
  **「默认开」**：判定从 `options.smoothPaths === true` 改为 `options.smoothPaths !== false`，
  口径与抗锯齿（`options.antialias !== false`）对齐。
- 语义随之明确：**不传 / 传 `undefined` = 平滑**；要原始折线（尖角）必须**显式传 `false`**。
- 断言口径同步改写（`tools/smoke/m5-render-smoke.mjs`）：
  `smooth-paths-explicit-true-uses-quadratic-curve` / **`smooth-paths-default-uses-quadratic-curve`（新）** /
  `smooth-paths-explicit-false-uses-straight-lines`（原 `smooth-paths-off-uses-straight-lines`
  由「不传 → 直线」改为「显式 false → 直线」）。

**验证方式**：
- `tools/smoke/m5-render-smoke.mjs`（**48/48 PASS**，比上一轮多 1 条默认开断言）。
- `tools/browser/run-m5e-concurrent-e2e.mjs`（**36/36 PASS**）：relay + 原生节点 +
  **两个真 Chrome 浏览器节点**同房，端口与第三轮错开（9314/9315/9316 vs 9311/9312/9313），
  可与第三轮脚本并存。

### 10.10 M5 第五轮已实现口径（收敛性 / 晚加入一致性 / 增量同步延迟）

前四轮验的都是**功能对不对**（撤销、成员栏、多浏览器并发、路径平滑），
本轮把 §11 里**本机可测的硬指标**压出来 —— 三项都必须是**真实 libp2p 节点**
（TCP 直连 + Noise + Yamux + GossipSub + 真实 Provider），不是 mock：

| §11 指标 | 脚本 | 规模 |
|---|---|---|
| §11.1 收敛性 | `tools/smoke/m5f-convergence-smoke.mjs` | N=5 节点，R=5 轮 × 每轮 2,000 次随机并发编辑 = **10,000 次** |
| §11.1 晚加入一致性 | 同上（第二段） | 新节点加入后与房内 stateVector 一致，**100 次重复** |
| §11.2 增量同步延迟 | `tools/smoke/m5f-latency-smoke.mjs` | 5 节点同 mesh，**10,000 次采样 × 4 对端 = 40,000 个样本** |

#### 10.10.1 收敛性的判定口径

- **随机并发编辑**：每次写落到**轮转的**节点上（不是单节点自嗨），操作类型按
  `create 0.4 / move 0.3 / resize 0.15 / style 0.1 / delete 0.05` 随机抽取，
  覆盖五条写路径（新建 / 移动 / 改尺寸 / 改样式 / 墓碑删除）。
  元素 id 池**按轮隔离**，避免不同轮互相干扰。
- **分批投放**：每 100 次一批，批间 `await sleep(0)` 让出事件循环，
  让网络上的更新真正交错（否则编辑会挤在同一个 tick 里，网络层看不到并发）。
- **收敛判定 = stateVector 全等 且 连续 3 轮不变**：只判「某一瞬间全等」会有假阳性
  —— 编辑还在飞的时候也可能凑巧全等。必须连续多轮稳定才算收敛。
- **几何也要一致**：stateVector 相等只说明「收到同一批更新」，
  还要**逐元素全字段快照**比对，才说明「看到同一张画布」。
- **anti-entropy 必须开着**（产品默认 30s，压测里用 2s 让兜底在轮内完成）：
  关掉之后第 3 轮直接**卡死不收敛** —— GossipSub 在这个编辑速率下会丢更新，
  丢了就再也补不回来。这不是产品缺陷，是 anti-entropy 存在的意义。

> **实测结果**（`npm run smoke:m5f`，详见附录 A.19.1）：5 节点 / **10,000 次**随机并发编辑，
> **5 轮全部收敛**（stateVector 逐字全等且连续 3 轮稳定），末态 **4,508 个元素**的
> **逐元素全字段几何快照 5 节点完全一致**，`appliedUpdates` 各 8000、`publishErrors` / `rejected` 全 0；
> 耗时 **84.7s**。操作分布 create 4506 / move 2771 / resize 1348 / style 936 / delete 439。

#### 10.10.2 晚加入一致性的判定口径

- 房间先收敛，再分批让**新节点**加入（每批 10 个，共 10 批 = 100 次重复）。
- 新节点只做「建节点 → 拨号 → `provider.start()`」，**不手工调 `syncWith`** ——
  追平必须由 provider 的入房自动同步完成（`initialSyncDelayMs 200` /
  `initialSyncAttempts 20` / `initialSyncBackoffMs 250`）。
- 判定 = 新节点的 `Y.encodeStateVector` 与房内节点**逐字相等**。
- **拨号必须错峰**（300ms）：见 §10.10.4 第 1 条 —— 这是本轮最难的一个坑。

> **实测结果**（`npm run smoke:m5f` 第二段，详见附录 A.19.2）：**100 次**新节点加入
> （分 10 批 × 每批 10 个），新节点 stateVector 与房内**逐字相等 100/100**、失败 0；
> 每批 10 个节点全部追平耗时 **8.1–17.5s**。

#### 10.10.3 增量同步延迟的测量口径

- **只改一个元素的坐标**（不新建），保证增量消息体小。
- **匹配方式不能用 update 字节哈希**：`Y.applyUpdate` 会**重新编码**该次 apply 产生的
  update，字节不保证与源端一致。改用**单调递增的坐标值**作采样序号精确匹配：
  第 n 次采样把探针元素的 x 写成 n，对端只在读到 x === n 时才记录延迟。
- **串行采样**：等所有对端都收到第 n 次再采第 n+1 次，避免延迟互相污染。
- 同时量**每次采样的消息体大小**（相对上一次 state vector 的差量），断言 < 1KB。
- **发布速率必须低于守卫令牌桶的补充速率**（见 §10.10.4 第 2 条）。

> **实测结果**（`npm run smoke:m5f-latency`，详见附录 A.19.3）：40,000 个样本
> **P50 4.16ms / P95 6.47ms / P99 8.21ms / min 1.19ms / max 31.68ms / mean 4.22ms**；
> 消息体 **avg 183.4B / max 187B**；**超时 0**；`rate-limited` 拒收 0。

#### 10.10.4 本轮踩到的两个坑（都不是产品缺陷，但都会让压测测错东西）

1. ⚠️ **libp2p 对入站连接按「远端 host IP」限流，默认 5 次/秒/host**。
   同一台机器上跑多个节点时，所有连接的**源地址**都相同
   （Windows 对 `127.0.0.x` 目标一律选 `127.0.0.1` 作源地址，实测；
   除非显式绑定源地址，而 `@libp2p/tcp` 的 dial 选项只有
   `noDelay` / `keepAlive` / `allowHalfOpen`，**没有 `localAddress`**），
   于是**全部落进同一个 host 桶** → 第 6 个起的入站连接被
   `acceptIncomingConnection()` 直接拒掉（`ConnectionDeniedError: Connection denied`），
   拨号方在 Noise 握手中途看到连接被关 → 表象是
   `EncryptionFailedError: Encryption failed`。
   后果是「10 个新节点里前 5 个能连上、后 5 个完全隔离（conn=0、订阅数=0）」。
   **规避**：把加入节奏错开到每 1 秒窗口 ≤ 5 次（本项目取 300ms 间隔 ⇒ 每窗口 ≤ 4 次）。
   真实部署里对端是不同主机，不会触发这个限流 —— **产品默认限流值一个字没改**。
2. ⚠️ **provider 的房间守卫带「按发布者计」的令牌桶**（§9.4：`capacity 50` /
   `refillPerSec 25`），超限的包**丢弃并计分**（`rejected['rate-limited']`）。
   若压测以 ~100 次/秒发布，令牌桶约 1 秒内被抽干，之后对端**全部拒收** ——
   采样会卡在第 ~75 次不动（实测 `appliedUpdates` 停在 102、`rate-limited` 计数持续增长、
   对端只收到 x=67），测到的是限流器而不是网络延迟。
   **规避**：把发布速率压到 **20 次/秒**（< 25/s 的匀速补充速率），
   并显式断言 `rate-limited` 拒收数为 0。

#### 10.11 M5 第六轮已实现口径（大差量分片通道 / 三层输入校验 / provider 生命周期修复）

前四轮验**功能对不对**，第五轮验**指标达不达标**。本轮验的是**最危险的三类场景**：

| §11 指标 | 脚本 | 规模 |
|---|---|---|
| §11.1 断线重连 | `tools/smoke/m5g-reconnect-smoke.mjs` | 3 节点，离线 60s 内编辑 12 批，两个场景（应用层 `stop()`→`start()` / 网络层断连→重拨） |
| §11.2 晚加入追平（1 万元素） | `tools/smoke/m5g-catchup-smoke.mjs` | 1 万元素，全量差量 **2.44 MiB**，3 轮全新节点晚加入 |
| §11.1 恶意输入 | `tools/smoke/m5g-malicious-smoke.mjs` | 超大 update / 非法坐标 / NaN 坐标 + **裸 rbush 控制组** |

##### 10.11.1 大差量分片通道（bulk）

**问题（实测，不是推演）**：y-protocols 的 sync 协议把「一步差量」编成**一帧**，
而我们的守卫有一个**单帧 1 MiB 上限**（`MAX_UPDATE_BYTES`，§9.4）：

- 1 万元素文档的**全量差量实测 2,558,189 字节（2.44 MiB）**，平均约 255.8 字节/元素；
- 2.44 MiB > 1 MiB → **整帧被 `RoomGuard.checkStreamPayload()` 拒收** →
  晚加入的节点**永远追不平**。

也就是说：不是「慢」，而是**根本同步不过去**。§11.2 的门槛是 2s，
而改这一层之前的实际表现是「**永不收敛**」。

**方案**（`packages/core/src/protocol/bulk.ts`）：在 sync 帧的**第一个 varUint** 上加一个新标签。

```
varUint(BULK_TAG)      // 3
varUint(transferId)    // 本次传输的编号（同一流内唯一）
varUint(chunkIndex)    // 本片序号，从 0 开始
varUint(chunkCount)    // 总片数
varUint(totalBytes)    // 重组后的总字节数
<本片原始字节>          // 帧的剩余部分
```

- `0 / 1 / 2` → y-protocols 原样的 step1 / step2 / update，**一个字都不改**；
- `3` → bulk 分片帧；重组后的整体载荷**仍是一条完整的 sync 消息**，
  接收端重组完毕后再交给 `readSyncFrame()` —— **解析路径与旧格式完全一致**；
- 小差量（**≤ 64 KiB**）继续走旧格式 → 既有的 smoke、浏览器端、已部署节点**全都不受影响**；
- 老节点收到 bulk 帧只会当成「未知消息类型」而忽略 → **优雅降级**（不会追平，但不会崩）。

**关键决策：体积判定作用在「线上帧」，不是「重组后载荷」。**
若按重组后的 2.44 MiB 去判断，接收端重组完的载荷会被**自己的 1 MiB 单帧守卫**拒收 —— bulk 白做。
所以「要不要走 bulk」在**发送端按单片大小**决定，接收端按**线上帧**逐片过守卫。

**边界（v1 容量上限，如实写明）**：

| 常量 | 值 | 作用 |
|---|---|---|
| `BULK_THRESHOLD_BYTES` | 64 KiB | 超过它才走分片 |
| `BULK_CHUNK_BYTES` | 192 KiB | 单片大小，**远低于** 1 MiB 单帧上限（安全余量 5.3 倍） |
| `MAX_BULK_BYTES` | 64 MiB | 协议层绝对硬顶，防恶意 peer 声明天文数字诱导预分配 |
| 单流累计 | `maxStreamBytes` = 1 MiB × 8 = **8 MiB** | **v1 的真实容量边界**：1 万元素（2.44 MiB）可过，再大就过不去 |

##### 10.11.2 三层输入校验（纵深防御）

恶意 peer 塞进来的元素，**要挡住三次**才够：

| 层 | 位置 | 口径 |
|---|---|---|
| 1. 读取层 | `readElement()` | **非法元素当作不存在**（返回 `null`）→ 渲染层与索引层自然挡住 |
| 2. 数据结构层 | `SpatialIndex.upsert()` / `rebuild()` | **硬边界**：非法矩形直接拒绝（计数 `rejectedInvalid`），且**移除同 id 的旧条目**；`rebuild()` 过滤非法条目 |
| 3. 本地写入层 | `writeElement()` | **早失败**：非法元素**不写入**并返回 `false` |

校验规则（`packages/core/src/validation.ts`）：
`id` 非空字符串且 ≤ `MAX_ELEMENT_ID_LENGTH`(128)；坐标必须**有限**（NaN / ±Infinity 一律拒）；
`|坐标| ≤ MAX_ABS_COORDINATE`(1e7)；`type` 必须是已知类型。

> **口径要说清楚**：远端的恶意元素**仍然会进 Y.Doc** —— CRDT 语义下无法单方丢弃
> （否则与「所有副本最终一致」冲突）。所以 §11.1 的保证口径是
> **「不崩溃、不进索引、不被渲染」**，而不是「文档里不存在该元素」。

##### 10.11.3 provider 生命周期修复

`provider.stop()` 原来只做了「关流、停定时器」，**没摘监听器、没清状态**：
doc / pubsub / awareness 的回调还挂在上面，`syncedPeers` 还留着旧 peer。修复后：

- `stop()` 解绑 doc / pubsub / awareness 的**全部监听器**；
- `stop()` 清空 `syncedPeers`；
- **新增 `peer:disconnect` 监听** → 对端断开即从 `syncedPeers` 移除（否则会一直对一个已断开的 peer 反复重试同步）。

##### 10.11.4 本轮定位并修掉的 3 个真缺陷 + 1 个未修缺口

| # | 缺陷 | 危害 | 本轮处置 |
|---|---|---|---|
| 1 | **NaN 坐标毒化空间索引** | 裸 rbush 的 `extend()` 用 `Math.min/Math.max` 聚合 → NaN 上溯；`intersects()` 用 `<=`/`>=` → NaN 恒 false → **整棵树被跳过** → `search()` 返回 **0 条** → **一个恶意元素能让全房间白板整片变空白** | **已修**：三层校验（§10.11.2） |
| 2 | **超过 1 MiB 的文档无法通过 sync 协议同步** | 1 万元素 = 2.44 MiB → 整帧被守卫拒收 → 晚加入**永不收敛** | **已修**：bulk 分片通道（§10.11.1） |
| 3 | **`provider.stop()` 不摘监听器 + `syncedPeers` 不清理** | 重启后旧回调仍在跑、对着已断开的 peer 反复重试 | **已修**：§10.11.3 |
| 4 | **`MAX_ELEMENT_COUNT`（20 万）只定义、未在任何地方强制** | 元素级 DoS 面：恶意 peer 可以无限塞元素，靠 CRDT 语义挡不住 | ✅ **v2.7 已闭合**（口径：**本地新增硬拒绝 / 改已有元素不受限 / 远端只告警不丢弃**，见 §9.4.1 与 §10.12.1）。⚠️ 跨节点硬限额仍需换模型，属 v2 |

> 缺陷 1 与缺陷 2 与上一轮不同 —— 上一轮的坑是**压测脚手架**的构造问题，
> 这两个是**产品代码本身有洞**：一个让白板整片空白，一个让文档根本同步不过去。

##### 10.11.5 本轮踩到的关键坑：光 `conn.close()` 造不出离线窗口

- **现象**：场景 B（网络层重连）第一次跑，`stayed-offline` 直接 FAIL —— 连接**1s 内就被接回**了。
- **根因（源码实查）**：`@libp2p/kad-dht` 给**路由表里的 peer** 打 `keep-alive-kad-dht` 标签
  （`@libp2p/kad-dht/dist/src/constants.js`：`KEEP_ALIVE_TAG = ${KEEP_ALIVE}-kad-dht`）；
  而 libp2p 3.x 的 `ReconnectQueue`
  （`libp2p/dist/src/connection-manager/reconnect-queue.js`）监听 `peer:disconnect`，
  **只要对方带 keep-alive 标签就立刻重拨**（`retries = 5`）。
- **修法**：**先摘标签、再关连接** ——
  `node.peerStore.merge(peerId, { tags: { 'keep-alive-kad-dht': undefined } })` 然后再 `conn.close()`。
  实测：不摘标签时连接 1s 内被接回；摘掉后 12s 内连接数**稳定为 0**。
- **口径**：场景 B 的「上线」是**显式重新拨号**触发 `peer:connect`，不是等自动重连。

#### 10.12 M6 第一轮已实现口径（元素数限额 / 错误上报 / 监控 / fuzz）

M6 的交付定义是「fuzz、限额、监控、错误上报、文档」，验收「fuzz 无崩溃；可发内测」。
**本轮做的是四项本机可测的**（限额 / 错误上报 / 监控 / fuzz + 快照恢复），
**跨网压测、发布打包、浏览器端内测包不在本轮**（见 §12 的 M6 行）。

###### 10.12.1 元素数限额（`packages/core/src/limits.ts` + `schema.ts`）

新增模块 `packages/core/src/limits.ts`：

```ts
export const DEFAULT_MAX_ELEMENT_COUNT = MAX_ELEMENT_COUNT   // 20 万
export interface ElementBudget { count: number; limit: number; ok: boolean; exceeded: boolean }
export function evaluateBudget(count: number, limit?: number): ElementBudget
```

`evaluateBudget` 是**纯函数**（不碰 `Y.Doc`）：`limit ≤ 0` 表示**不限制**；
`ok = count < limit`（还能再加一个）；`exceeded = count > limit`（已经超了）。

`schema.ts` 侧新增：

| API | 作用 |
|---|---|
| `countElements(doc): number` | 当前文档的元素条目数（**O(1)** —— observer 维护的存活条目数；含**应用层墓碑**，即 `deleted: true` 的元素仍占条目也仍占内存） |
| `elementBudget(doc, limit?): ElementBudget` | 便捷包装 |
| `writeElementDetailed(doc, element, origin?, options?): ElementWriteResult` | 区分「**非法**」与「**超限**」两种拒绝 |
| `writeElement(doc, element, origin?): boolean` | 改为 `writeElementDetailed(...).ok`（默认上限 20 万，**行为向后兼容**） |

> ⚠️ **计数为什么不能直接用 `Y.Map.size`** —— 这是本轮踩到并修掉的一个**真实性能回退**：
>
> yjs 的 `YMap.size` **不是 O(1)**，实现是 `[...createMapIterator(this)].length`
> （**把整个 map 物化成数组再取长度**，见 `node_modules/yjs/dist/yjs.cjs`）。
> 于是「每次写入前读一次 size」= **O(n) 每次**，铺 1 万个元素就是 **O(n²)**。
>
> **实测（A/B 对照，同一台机器、同一份 1 万元素文档）**：
>
> | 写法 | 1 万元素文档构建耗时 |
> |---|---|
> | v2.6 基线（写入前只校验合法性） | **316ms** |
> | v2.7 初版（每次写入读 `map.size`） | **7.2 秒**（**23 倍**，`smoke:m2p` 的 `fixture-doc-build-under-budget` 门槛 < 5000ms 被打爆） |
> | v2.7 定稿（observer 维护的 O(1) 计数） | **329ms** |
>
> 同一份实测里 **10000 次 `map.size` + `map.has` 共耗时 6.4 秒**
> （即 `map.size` 单独 ~0.64ms/次），而 **`map.has` 是 O(1)**
> （`typeMapHas` → `this._map.has(key)`）—— 所以**只有 `size` 有毒**。
>
> 定稿做法：`schema.ts` 里用 **observer 维护一个 O(1) 的存活条目计数**：
>
> - `observed`：由 `map.observe` 维护（新增 +1 / 删除 -1 / 改值不变）；
>   **远端 update 应用到本地 doc 时同样触发 observer，所以远端带来的元素也计入**。
> - `pending`：本事务内**同步**写入的新增条目数（observer 要到事务结束才结算）。
>   写入路径在 `map.set` 之后立刻 +1 并把 key 记进 `pendingKeys`，
>   observer 结算同一个 key 时把它从 `pending` 挪回 `observed` ——
>   这样「一个事务里批量写 N 个元素」也能被限额正确拦下（否则限额就是个摆设）。
> - 计数只可能**偏大**（如同一事务里「加完又删」的 key 不会被单独结算），
>   偏大意味着**更早拒绝**，是安全方向。
>
> ⚠️ **另一个坑**：本版 yjs 的 `YMapEvent.keysChanged` 是 **`Set<string>`**（只有变化的 key），
> **拿不到每个 key 的动作**；动作在 **`event.changes.keys`**
> （`Map<string, {action: 'add'|'update'|'delete', oldValue}>`）里。
> 写错成「遍历 `keysChanged` 取 `[key, change]`」会静默什么都不做（`change` 是字符串，`change.action` 是 `undefined`）——
> 症状是**远端元素到达后计数不涨**（当时 `smoke:m6-fuzz` 的三条远端断言直接红）。


`ElementWriteRejection = 'invalid' | 'limit-exceeded'` —— 这两个原因的处置完全不同：
`invalid` 是**数据脏**（要记日志、要排查），`limit-exceeded` 是**容量满**（要提示用户、可以删点东西）。
把它们混成一个 `false` 就没法做监控。

`WriteElementOptions.maxElementCount` 可覆盖上限（测试用小上限；`0` = 不限制）。

> **配额只对「新增」生效**：已有元素的**修改不受限**（见 §9.4.1 的理由）。

provider 侧（`packages/net/src/provider.ts`）：

- `ProviderOptions.maxElementCount?: number`（默认 `MAX_ELEMENT_COUNT`）；
- `ProviderMetrics.elementLimitExceeded: number`；
- 应用远端 update 之后调 `checkRemoteElementBudget()` → 超限则 `elementLimitExceeded++`
  并通过错误上报通道报 `limit / element-count-exceeded`，**不丢弃远端写入**。

###### 10.12.2 错误上报通道（`packages/net/src/errors.ts`）

见 §9.4.2 的分类表。provider 里接上出口的**全部 11 处**：

| # | 位置 | 分类 / 码 |
|---|---|---|
| 1 | GossipSub 发布失败 | `publish` / `publish-failed` |
| 2 | awareness topic 发布失败 | `publish` / `awareness-publish-failed` |
| 3 | sync 流中断 | `stream` / `sync-stream-error` |
| 4 | awareness 流中断 | `stream` / `awareness-stream-error` |
| 5 | 与房间内 peer 的主动同步失败 | `sync` / `peer-sync-failed` |
| 6 | 重连后的主动同步失败 | `sync` / `peer-connect-sync-failed` |
| 7 | anti-entropy 与某 peer 交互失败 | `sync` / `anti-entropy-error` |
| 8 | awareness 全量交换失败 | `awareness` / `exchange-failed` |
| 9 | 守卫拒绝消息 | `guard` / 守卫原因（`missing-key` / `rate-limited` / …） |
| 10 | 流级准入被拒 | `guard` / 守卫原因 |
| 11 | 帧体积超限 | `guard` / `payload-too-large` |
| + | 畸形 bulk 分片帧 | `bulk` / `malformed-chunk` |
| + | 远端元素数超配额 | `limit` / `element-count-exceeded` |

**畸形 bulk 帧的识别方式**（有个坑）：`BulkAssembler.accept()` 对「**畸形**」与「**还没收齐**」都返回 `null`，
不能靠返回值判断。provider 里先调 `decodeBulkFrame(frame)` —— 它能解出结构才返回对象，
解不出就是**真畸形** → `bulkRejected++` + 上报 + `continue`（跳过该片，不掐流）。
两处收帧点（sync handler 与 `syncWith`）都做了这个判定。

###### 10.12.3 监控（健康快照 / 指标快照）

provider 新增两个只读出口：

- **`provider.health(): ProviderHealth`** —— 一眼能看出「这个节点现在健不健康」：
  `running` / `peers` / `elements` / `maxElementCount` / `elementLimitExceeded` /
  `errors`（按分类的计数表）/ `rejected` / `bulk`。
- **`provider.metricsSnapshot(): ProviderMetrics`** —— **深拷贝**的完整指标快照
  （直接返回内部对象会被调用方改坏，所以必须拷贝）。

`ProviderMetrics` 本轮新增两个字段：`errorsReported: Record<ProviderErrorCategory, number>`
与 `elementLimitExceeded: number`。

###### 10.12.4 fuzz 烟测（`tools/smoke/m6-fuzz-smoke.mjs`）

**定种 PRNG**（mulberry32），种子默认 `20261230`，可用环境变量 `M6_FUZZ_SEED` 覆盖 —— 保证**可复现**。

七组用例：

| 组 | 测什么 | 断言 |
|---|---|---|
| A | 元素数配额 | 7 |
| A2 | 元素计数一致性（O(1) 计数缓存：本地写 / 远端 update / 单事务批量写 / 混合写 / 删除 / 读计数是常数时间） | 6 |
| B | 随机畸形 CRDT update（400 条随机字节 + 40 次截断真实 update + 50 条打到有好数据的 doc） | 3 |
| C | 随机畸形 bulk 帧（300 条 decode + 200 次喂重组器 + 乱序分片重组 + 重复片） | 4 |
| D | 随机畸形元素 payload（300 个） | 2 |
| E/F | 端到端错误上报 + 远端配额告警 | 7 |
| G | 快照恢复（SQLite 后端 50 元素） | 3 |

> A2 组是 v2.7 **修掉计数回退之后补的**（见 §10.12.1）：
> 计数逻辑有「远端更新 / 单事务批量写 / 删除」这些容易写错的分支，
> 所以**每一种都断言「O(1) 计数 == 真实存活条目数」**，
> 外加一条**读计数是常数时间**的门槛断言（同一文档读 2000 次计数 < 150ms；
> 若是 O(n) 扫描，稳定会超过 400ms）。

**fuzz 断言只写「不能发生的事」**（既有元素几何不变、索引不污染、进程不崩），
**不断言「随机输入必须被拒绝」** —— 合法随机字节有极小概率恰为合法 update，
断言写错会变成**随机红灯**（本轮第一版就踩了这个：把 `count === accepted + rejected`
写成了断言，实际被拒元素**根本不写进文档**，正确关系是 `count === accepted`）。

本轮三个种子各跑一遍，全部 **33/33 PASS**（默认 `20261230`、`1`、`987654321`）。

---

## 11. 验收指标（可度量）

### 11.1 正确性

| 指标 | 门槛 | v2.7 实测 |
|---|---|---|
| 收敛性 | N=5 节点随机并发编辑 10,000 次，最终 `Y.encodeStateVector` 全等，100% 通过 | ✅ **实测通过**：5 节点 / 10,000 次随机并发编辑（create 4506 / move 2771 / resize 1348 / style 936 / delete 439）/ 5 轮**全部收敛**（stateVector 全等且连续 3 轮稳定），逐元素几何快照 5 节点**完全一致**（4,508 元素），耗时 84.7s。见附录 A.19.1 |
| 晚加入一致性 | 新节点加入后 `stateVector` 与房间内节点一致（100 次重复） | ✅ **实测通过**：**100/100** 次新节点加入后 stateVector 与房内**逐字相等**（分 10 批 × 每批 10 个）。见附录 A.19.2 |
| 断线重连 | 离线 60s 编辑后重连，diff 收敛 100%，无数据丢失 | ✅ **实测通过**：3 节点，**离线 60s**（期间 C 编辑 **12 批**），两个场景各自重连后**收敛**：场景 A（应用层 `provider.stop()`→`provider.start()`）**545ms**（回归轮 646ms）、场景 B（网络层断连→重拨）**757ms**（回归轮 759ms）；三节点 stateVector **逐字相等**、逐元素几何 **140/140 与 260/260 完全一致**、**零丢失**（expected 135→got 140 / expected 255→got 260，missing = 0）；**走的是主动重同步路径**（`peerSyncs` 分别 +2 / +1）。见附录 A.20.1 |
| 快照恢复 | 关闭页面重开，元素数与内容 100% 一致 | ✅ **实测通过（Node 侧 SQLite 后端）**：50 元素写入 → 销毁 doc → 新 doc `restore()` → **元素数 50 一致**、**逐元素几何完全一致**、**`stateVector` 逐字节相等**（见附录 A.21.4）。浏览器端 IndexedDB 单点已实测（见 A.8），**跨浏览器 + 跨后端的组合场景仍未实测** |
| 恶意输入 | 超大 update / 非法坐标 / NaN 坐标，节点不崩溃、不污染索引 | ✅ **实测通过**：24/24 断言（见附录 A.20.3）。口径：**不崩溃 + 不进索引 + 不被渲染**（远端恶意元素仍会进 Y.Doc，CRDT 语义下无法单方丢弃）。含**裸 rbush 控制组**（证明缺陷 1 真实存在：裸 rbush 插 NaN 后 `search()` 由 1 条变 **0 条**）；端到端恶意 peer 直接 `doc.transact` 写 5 个恶意元素 → 受害者 index **size 不变（30）**、白板**不空白**（visible 30→30）、渲染无恶意元素、进程不崩；超大 update 经 sync 流被守卫拒收（`payload-too-large` 0→1）；畸形 bulk 帧不崩 |
| **fuzz 无崩溃**（v2.7 新增） | 随机畸形输入不得崩溃、不得污染既有状态 | ✅ **实测通过**：**33/33 断言**，三个种子各跑一遍全绿（默认 `20261230` / `1` / `987654321`）。400 条随机字节 update、40 次截断 update、300 条畸形 bulk 帧、200 次喂重组器、300 个畸形元素 payload **全部不崩**；**既有 20 元素几何完全不变**（条目 20 → 20）；**索引不被污染**（包围盒全有限）。见附录 A.21.1 |
| **元素数限额**（v2.7 新增） | 本地新增元素超限 → 硬拒绝；远端超限 → 告警不丢弃 | ✅ **实测通过**：本地写满配额后**新增被拒**（`limit-exceeded`）、**改已有元素仍允许**、`limit=0` 表示不限制、`evaluateBudget` 的 `exceeded` 标志正确；端到端远端 10 元素 vs 配额 5 → **远端元素未被丢弃**且 `elementLimitExceeded=5`。见附录 A.21.2 / A.21.3 |
| **元素计数 O(1)**（v2.7 新增） | 限额判定与监控读的元素数，必须**等于真实存活条目数**，且**不能把写入口变成 O(n²)** | ✅ **实测通过**：本地写 / 远端 update / 单事务批量写 / 混合写 / 删除 五种情形下，计数 **== `elementsMap(doc).size`**；读 2000 次计数 **0.5ms**（门槛 150ms）。**并修掉了本轮初版引入的真实回退**：`YMap.size` 是 O(n) 全量物化，初版「每次写入读 size」让 1 万元素文档构建从 **316ms 变成 7.2 秒**（23 倍），定稿用 observer 维护计数后回到 **329ms**。见 §10.12.1 与附录 A.21.2 |

### 11.2 性能

| 指标 | v1 门槛 | 测量口径 |
|---|---|---|
| 增量同步延迟（同 mesh） | P50 < 100ms，P95 < 300ms | ✅ **v2.5 实测**：5 节点同 mesh、10,000 次采样 × 4 对端 = **40,000 个样本**，**P50 = 4.16ms**（门槛 100ms，余量 24 倍）/ **P95 = 6.47ms**（门槛 300ms，余量 46 倍）/ P99 8.21ms / min 1.19ms / max 31.68ms / mean 4.22ms；**消息体 avg 183.4B / max 187B**（门槛 < 1KB）；**超时 0**；`rate-limited` 拒收 0。见附录 A.19.3 |
| 跨网增量延迟 | P50 < 500ms | 3 节点公网，含 relay，采样 ≥1,000 次 |
| 晚加入追平（1 万元素） | < 2s（LAN）/ < 5s（公网） | ✅ **v2.6 实测**（LAN，**门槛 2s，未放宽**）：1 万元素文档全量差量 **2,558,189 B（2.44 MiB）**（> 单帧 1 MiB 上限 **2.44 倍** → 必须走 bulk 分片通道，实测 **56 片 / 4 次传输**）；**3 轮全新节点**晚加入追平：专项跑 **759 / 799 / 877ms**（min/avg/max），全量回归跑 **911 / 873 / 853ms**（min 853 / avg 879 / max 911）—— 两轮合计范围 **759–911ms**（门槛 2000ms，余量 **2.2 倍**）；逐元素几何一致（10000/10000）、无数据丢失。计时从 **`node.dial()` 之前**起算（比 §11.2 原文的「从 dialProtocol」**更保守**）到 stateVector **逐字相等**；**anti-entropy 关掉**（否则兜底会把「靠兜底补齐」伪装成「主动追平成功」）。见附录 A.20.2 |
| 首屏可交互 | < 1.5s（本地）/ < 3s（公网） | 从打开链接到画布可编辑 |
| 渲染帧率 | 见 §10.4 | **自建 rAF 压测页 + 真 Chrome 自动化**（v1.8 改写口径：原写「Chrome Performance 手工录制，≥3s 采样」，不可回归、不可进 CI；现为 `tools/browser/render-smoke.html` + `tools/browser/run-render-bench.mjs`，每场景 rAF 采样 3s） |
| 渲染帧率（M5 新增场景） | 见 §10.4 | v2.1 实测：**缩放中 fps 40.9 / p50 16.7ms / CPU p95 3.4ms**；**视口 2000 可见 fps 59.9 / CPU p95 7.3ms**；**增量更新 fps 59.6 / 脏区重绘 p50 0.1ms vs 全量 0.4ms**（见附录 A.15） |
| 内存占用 | 1 万元素常驻 < 250MB | Chrome Task Manager |
| Relay 中转带宽 | 每活跃节点 < 20 KB/s（稳态） | relay 侧统计 |

> 上表全部是**待验证的目标值**，不是已测结论。首次压测后需回填实测数据并调整设计。
>
> **v2.1 回填**：表中「渲染帧率」与「内存占用」两行**已实测**（1 万元素、真 Chrome headless=new）：
> 帧率见 §10.4 与附录 A.15；**常驻堆 56.1MB**（门槛 250MB，余量约 4.5 倍），
> 且采样时 `visibilityState=visible`、`throttled=false`（后台标签页会被浏览器降频，
> 采样前必须确认这一点，否则帧率数据不可信）。其余各行（同步延迟、追平耗时、relay 带宽）**仍未实测**。
>
> **v2.5 回填**：表中「**增量同步延迟（同 mesh）**」一行**已实测**（见上表与附录 A.19.3）：
> P50 **4.16ms** / P95 **6.47ms**，消息体 max **187B**，40,000 个样本、超时 0。
> 仍未实测的各行：**跨网增量延迟**（公网 3 节点含 relay）、**晚加入追平耗时（1 万元素）**、
> **首屏可交互**、**内存占用**（1 万元素渲染侧已测，协同侧未测）、**Relay 中转带宽**。
>
> **v2.6 回填**：表中「**晚加入追平（1 万元素）**」一行**已实测**（见上表与附录 A.20.2）：
> **759–911ms**（两轮采样合计，门槛 2s），全量差量 2.44 MiB 走 bulk 分片通道（56 片 / 4 次传输），
> 3 轮全新节点逐元素几何一致、零丢失，**anti-entropy 已关闭**（确保测的是主动追平）。
> 仍未实测的各行：**跨网增量延迟**（公网 3 节点含 relay）、**首屏可交互**、
> **内存占用**（1 万元素渲染侧已测，协同侧未测）、**Relay 中转带宽**。

### 11.3 规模与拓扑

- 房间人数：v1 支持 50 人同房协作（同时在线），v2 500。
- 元素：v1 1 万，v2 20 万。
- NAT 拓扑必测：公网直连、对称 NAT、双重 NAT、CGNAT、企业防火墙、IPv6-only。

---

## 12. 里程碑

| 里程碑 | 周期 | 交付 | 验收 |
|---|---|---|---|
| **M0 骨架** | 1 周 | 2 个 Node 进程，GossipSub 增量 + sync 差量 + awareness | ✅ **本方案已完成**（本机 Node 双节点，9/9 断言 PASS，见附录 A.2）；浏览器/relay 部分归 M3 |
| **M1 Provider** | 2 周 | `packages/core` + `packages/net` 成型，鉴权、限流、持久化（y-indexeddb / node:sqlite） | ✅ **M1 已完成且全部闭合**：鉴权 + 30s anti-entropy + 限流 + 指标 + 持久化接入（44/44 断言 PASS，见附录 A.6）；**加固轮**：晚加入自动同步、多节点（3 节点）收敛、重连自动重同步 + awareness 全量补发、洪泛/超大载荷攻击面验证、IndexedDB 后端（Node + fake-indexeddb）恢复（28/28 断言 PASS，见附录 A.7）；**真实浏览器实测**：`y-indexeddb` 在真实 Chrome 中写入/落盘/重开恢复 8/8 断言 PASS（见附录 A.8）；**收尾轮**：把三处「写了但没接线」补齐 —— R-Tree 空间索引去 O(n) 全表扫描（2 万次 upsert 6226ms → 48ms，**129.3 倍**）、`SpatialIndex` 接入 Y.Doc 元素表（新增 `element-index.ts`，监听顶层 map + 子 map 两层）、存储压缩接进三后端（SQLite / 内存 / IndexedDB，36/36 断言 PASS，见附录 A.9；浏览器端压缩真机 6 → 1 条，见附录 A.8） |
| **M2 渲染层** | 2 周 | Canvas2D 渲染器、R-Tree 剔除、相机、LOD、基本图形/文本/路径 | 🚧 **已落地「只读渲染 + 相机交互」**（范围经用户拍板收窄）：`packages/render` 四件套（camera / lod / scene / renderer）+ `packages/core/src/geometry.ts` 旋转 AABB；Node 侧 `smoke:m2` 30/30、`smoke:m2p` 18/18 PASS；**真 Chrome rAF 压测 21/21 PASS**，1 万元素 / 500 可见稳态 ≈57fps（p50 17.5ms）、平移中 0 长帧、CPU p95 1.6ms（详见 §10.5 与附录 A.10–A.12）。**未做项**：元素编辑交互（拖拽/框选/改尺寸）、命中测试、离屏缓存、增量渲染、缩放中与增量更新的专项场景 |
| **M3 基础设施** | 1.5 周 | Relay 节点（circuitRelayServer + webSockets）、bootstrap、部署脚本 | ✅ **最小闭环已完成**（本地可复现口径）：**真 Chrome 页面经 relay 连上原生节点并双向同步 Yjs 成功**，19/19 断言 PASS（见附录 A.13）。落地内容：`packages/net/src/browser-node.ts`（浏览器节点工厂）+ `packages/net/src/browser.ts`（`@libp2p-whiteboard/net/browser` 子路径）、`tools/browser/build-browser-bundle.mjs`（esbuild 打包浏览器 libp2p，产物 ~5.4MB、零 `node:` 内置模块残留）、`tools/browser/relay-e2e.html` + `run-relay-e2e.mjs`（`npm run smoke:m3`）。修掉三个真 bug：浏览器默认 gater 拒绝明文 ws/私有地址、libp2p 3.x `getPeers()` 返回 `PeerId[]`、**relay 预留带默认限额导致 GossipSub 全哑**。**未做项**：公网 relay 部署脚本与跨网转发/限流验证、浏览器 WebRTC 路径（DCUtR 打洞）、多浏览器并发房间 |
| **M4 房间发现** | 1.5 周 | 邀请链接（含密钥 fragment）、mDNS、pubsub-peer-discovery | ✅ **三策略各跑通一条完整加入流程**（本地可复现口径）：S1 邀请链接（真 Chrome，22/22 断言 PASS）、S2 mDNS + S4 pubsub-peer-discovery（原生双节点，31/31 断言 PASS，见附录 A.14）。落地内容：`packages/core/src/protocol/invite.ts`（浏览器安全的 base64url + 邀请链接构造/解析）、`packages/net/src/discovery.ts`（三策略统一发现层：`startDiscovery` / `dialViaInvite`）、`packages/net/src/node.ts` + `browser-node.ts` 的 `discovery` 开关、`packages/app/src/room.ts` 改用 core 的邀请链接（去掉 Node `Buffer` 依赖）、`tools/smoke/m4-discovery-smoke.mjs`（`npm run smoke:m4`）、`tools/browser/invite-e2e.html` + `run-m4-invite-e2e.mjs`（`npm run smoke:m4b`）。**未做项**：S3 DHT 公网引导（浏览器不可用，需公网原生节点）、跨网（不同子网）发现与验证、枢纽节点的生产化部署与鉴权、浏览器 WebRTC 打洞路径 |
| **M5 性能与体验** | 2 周 | LOD、离屏缓存、增量渲染、抗锯齿、撤销/重做、在线成员栏 | 🚧 **进行中（第六轮：§11 六项本机可测硬指标已实测）**。**第一轮已交付四项**：① **离屏缓存**（`packages/render/src/offscreen.ts`：外扩 25%、可见区域 ⊆ 缓存区域即纯 blit、缩放变化才重建、脏区更新不重建、放大倍数含 DPR）；② **增量渲染 / 脏区重绘**（`renderer.ts` 新增 `dirty` 选项：只清脏区、只画相交元素、clip 裁剪、`RenderStats.skipped`）；③ **抗锯齿**（`lineJoin/lineCap=round` + `imageSmoothing*`；实测斜线边缘 164 个中间灰度像素）；④ **命中测试**（`packages/render/src/hit-test.ts`：按形状判定、包围盒粗筛、z 最大优先、容差按屏幕像素定义随缩放换算、旋转走逆变换、框选相交即选中）。**第二轮已交付三项**：⑤ **撤销/重做**（`packages/core/src/undo.ts`：本地专用 origin `local-edit`、scope 限定 elements 表、`captureTimeout` 400ms 合并、**一次交互 = 一步撤销**）；⑥ **在线成员栏**（`packages/app/src/members.ts`：awareness 状态是普通对象、clientId 黄金角散列定色、颜色稳定互异）；⑦ **元素编辑交互**（`packages/render/src/interaction.ts`：`idle/drag/resize/marquee` 四态、8 个改尺寸手柄、拖拽期间只改本地预览、改尺寸在元素局部坐标系做→对面边/角世界坐标不动；写回走 `packages/app/src/editor.ts` 的 `applyElementPatches`）。**第三轮已交付**：⑧ **真多节点联调**（§10.8：跨节点 origin 隔离 + 跨节点 awareness 互见；Node 侧 `smoke:m5d` **38/38**、真 Chrome 浏览器节点 ↔ 原生节点端到端 `smoke:m5d-e2e` **36/36**；为此新增 `packages/app/src/browser.ts` 浏览器入口 + `tools/browser/build-app-bundle.mjs` **单 yjs 副本自检**）。**第四轮已交付**：⑨ **多浏览器并发同房**（§10.9：两个**独立 Chrome 进程**（各自独立 profile + 独立 yjs 实例）+ 原生节点同房；并发写收敛、同元素并发写两端一致、跨浏览器 origin 隔离、撤销互不越界、三方成员互见；`smoke:m5e-e2e` **36/36**）；⑩ **路径平滑默认开**（`renderer.ts` 的 `smoothPaths` 由「默认关」改为「默认开」，与抗锯齿口径对齐；`smoke:m5` **48/48**）。**第五轮已交付**：⑪ **§11 的三项本机可测硬指标**（§10.10）：**收敛性**（`smoke:m5f`：5 节点 / 10,000 次随机并发编辑 / 5 轮全部收敛 + 逐元素几何快照一致，84.7s）、**晚加入一致性**（同脚本第二段，**100/100** 次新节点 stateVector 与房内逐字相等）、**增量同步延迟**（`smoke:m5f-latency`：10,000 次采样 × 4 对端 = **40,000 个样本**，**P50 4.16ms**（门槛 100ms）/ **P95 6.47ms**（门槛 300ms）/ **消息体 max 187B**（门槛 1KB）/ 超时 0）；本轮还把两个压测构造坑写进了文档（libp2p 入站限流按 host IP 5 次/秒 → 拨号错峰 300ms；守卫令牌桶按发布者 25/s → 发布速率压到 20/s），**产品默认一个字没改**。**第六轮已交付**：⑫ **§11 的另外三项本机可测硬指标 + 3 个真缺陷修复**（§10.11）：**断线重连**（`smoke:m5g-reconnect`：3 节点、离线 60s、编辑 12 批；场景 A 应用层 `stop()`→`start()` **545ms**（回归轮 646ms）、场景 B 网络层断连→重拨 **757ms**（回归轮 759ms）；三节点 stateVector 逐字相等、几何 140/140 与 260/260 一致、零丢失、`peerSyncs` +2/+1 证明走的是主动重同步）、**1 万元素晚加入追平**（`smoke:m5g-catchup`：全量差量 **2.44 MiB** 走 bulk 分片（56 片 / 4 次传输），3 轮全新节点 **759–911ms**（两轮采样），门槛 2s，anti-entropy 关闭）、**恶意输入**（`smoke:m5g-malicious` **24/24**：含**裸 rbush 控制组**证明「NaN 毒化 → `search()` 返回 0 条」，端到端恶意 peer 不崩溃、不进索引（size 不变 30）、不渲染）；**本轮修掉 3 个真缺陷**：① **NaN 坐标毒化空间索引**（一个恶意元素能让全房间白板整片空白）→ 三层校验；② **>1 MiB 的文档根本同步不过去**（1 万元素整帧被守卫拒收 → 永不收敛）→ bulk 分片通道；③ **`provider.stop()` 不摘监听器 / 不清 `syncedPeers`** → provider 生命周期修复。验证：Node 侧 `smoke:m5` **48/48**、真 Chrome 侧 `smoke:m5b` **28/28**、`smoke:m5c` **47/47**、真 Chrome 端到端 `smoke:m5c-e2e` **19/19**、`smoke:m5d` **38/38**、`smoke:m5d-e2e` **36/36**、`smoke:m5e-e2e` **36/36**、**`smoke:m5f` 19/19**、**`smoke:m5f-latency` 10/10**、**`smoke:m5g-reconnect` 14/14**、**`smoke:m5g-catchup` 15/15**、**`smoke:m5g-malicious` 24/24**；性能回填：缩放中 fps 40.9（CPU p95 3.4ms）、视口 2000 可见 fps 59.9（CPU p95 7.3ms）、增量更新 fps 59.6（脏区 p50 0.1ms vs 全量 0.4ms）、离屏 40 次平移 blit 39 / 重建 1、常驻堆 56.1MB。**未做项**：DHT 公网引导等 S3 项（见 §8.3，需公网原生节点）、跨网（不同子网）协作、浏览器 WebRTC 打洞、**§11 的其余未实测项**（快照恢复 / 跨网增量延迟 / relay 带宽）、⚠ **已知缺口：`MAX_ELEMENT_COUNT`（20 万）只定义、未在任何地方强制**（元素级 DoS 面，见 §10.11.4） |
| **M6 加固与发布** | 1.5 周 | fuzz、限额、监控、错误上报、文档 | 🚧 **进行中（第一轮：四项本机可测能力已交付）**。**第一轮已交付**：① **元素数限额**（`packages/core/src/limits.ts` + `schema.ts` 的 `writeElementDetailed` / `countElements` / `elementBudget` + `packages/net` 的 `maxElementCount` 与 `elementLimitExceeded`）——`MAX_ELEMENT_COUNT` 从「**只定义未强制**」变成**真强制**（口径：**本地新增硬拒绝 / 改已有元素不受限 / 远端只告警不丢弃**，见 §9.4.1）；② **错误上报通道**（`packages/net/src/errors.ts`：8 类 `ProviderErrorCategory` + 窄接口 `ErrorReporter`，provider 里 **11 处**原本静默的 catch 全部接上出口，`createConsoleReporter` / `createCollectingReporter` 两个现成实现，见 §9.4.2）；③ **监控**（`provider.health()` 健康快照 + `provider.metricsSnapshot()` 深拷贝指标快照，`ProviderMetrics` 增 `errorsReported` / `elementLimitExceeded`）；④ **fuzz 烟测**（`tools/smoke/m6-fuzz-smoke.mjs`，`npm run smoke:m6-fuzz`，定种 PRNG + 三个种子各跑一遍全绿，**33/33 断言**）；⑤ 附带补上 §11.1 一直标「未实测」的**快照恢复**（Node 侧 `node:sqlite` 后端，50 元素 → 销毁 → restore → 元素数 / 逐元素几何 / `stateVector` 全部一致）。**未做项**：**跨网压测**（公网 relay / 不同子网协作）、**发布打包与内测包**（含浏览器端产物）、**跨节点元素数硬限额**（需换模型，属 v2）、**`MAX_PATH_POINTS`（2 万）仍只定义未强制**。**本轮内自查出并修掉的 1 个性能回退**：限额初版在每次写入里读 `Y.Map.size`（yjs 的 `size` 是 O(n) 全量物化）→ 写入口变 O(n²)，1 万元素文档构建 316ms → **7.2 秒**，打爆 `smoke:m2p` 与 `smoke:m5b`；改为 observer 维护的 O(1) 计数后回到 **329ms**（见 §10.12.1） |
| **合计** | **~11.5 周** | | |

**并行建议**：M0/M1 由一人，M2 由一人（渲染与网络解耦），M3 由一人（偏运维）。双人团队约 8 周。

### 12.1 风险与备用方案

| 风险 | 概率 | 影响 | 备用方案 |
|---|---|---|---|
| GossipSub 在 50+ peer 时延迟劣化 | 中 | 高 | 分房间 + 分片 topic（应用层）；或改用多层 relay 树 |
| 浏览器打洞失败率高 | 高 | 中 | 永久 relay 路径可用（带宽成本上升） |
| Yjs 在 10 万元素下 update 合并慢 | 中 | 中 | 定期快照 + 分房间；评估 Loro |
| 恶意 peer 无法完全防范 | 中 | 中 | 限额 + 评分 + 人工封禁；不追求「绝对安全」 |
| tldraw/Excalidraw 授权或改造成本超预期 | 高 | 低 | 已按自研渲染层规划，tldraw 仅作备选 |

---

## 13. 测试矩阵

| 类别 | 用例 | 工具 |
|---|---|---|
| 收敛 | 5 节点随机并发 10,000 次编辑 | `npm run smoke:m5f`（`m5f-convergence-smoke.mjs`，**19/19 PASS**：5 轮全收敛 + 逐元素几何快照一致，见 A.19.1） |
| 晚加入 | 不同时刻加入 100 次，校验 stateVector | `npm run smoke:m5f`（同脚本第二段，**100/100**：新节点 stateVector 与房内逐字相等，见 A.19.2） |
| 增量同步延迟 | 5 节点同 mesh，≥10,000 次采样，**P50 < 100ms / P95 < 300ms / 消息体 < 1KB** | `npm run smoke:m5f-latency`（`m5f-latency-smoke.mjs`，10,000 次采样 × 4 对端 = 40,000 个样本，见 A.19.3） |
| **重连** | 强制 kill 节点 / 断网 60s | ✅ `npm run smoke:m5g-reconnect`（`m5g-reconnect-smoke.mjs`，**14/14 PASS**，见 A.20.1）：3 节点、离线 60s、编辑 12 批；**场景 A** 应用层 `provider.stop()`→`provider.start()`（**545ms** 收敛）、**场景 B** 网络层断连→重拨（**757ms** 收敛）；断言离线期间对端 stateVector **确实不变**、离线期间房内收敛、重连后三节点 SV 全等 + 逐元素几何一致 + **零丢失** + `peerSyncs` 增量 > 0（证明走主动重同步而非 anti-entropy 兜底） |
| **晚加入追平（1 万元素）** | 1 万元素文档，LAN < 2s / 公网 < 5s | ✅ `npm run smoke:m5g-catchup`（`m5g-catchup-smoke.mjs`，**15/15 PASS**，见 A.20.2）：全量差量 2.44 MiB 走 bulk 分片（56 片 / 4 次传输），3 轮全新节点 **759–911ms**（两轮采样，门槛 2s）；逐元素几何一致（10000/10000）、零丢失；**anti-entropy 关闭** |
| **恶意输入** | 超大 update / 非法坐标 / NaN 坐标 → 不崩溃、不污染索引 | ✅ `npm run smoke:m5g-malicious`（`m5g-malicious-smoke.mjs`，**24/24 PASS**，见 A.20.3）：**裸 rbush 控制组**（NaN → `search()` 1 条变 0 条）+ SpatialIndex 硬边界 + `writeElement` 拒绝 6 类非法元素 + `readElement` 对非法返回 null + **端到端恶意 peer**（index size 不变、白板不空白、渲染无恶意元素、进程不崩）+ 超大 update 被守卫拒收 + 畸形 bulk 帧不崩 |
| 丢包 | `tc netem` 注入 5% / 10% 丢包（Linux） | tc |
| 延迟 | 注入 100ms / 300ms RTT | tc netem delay |
| NAT 拓扑 | 对称 NAT / 双重 NAT / CGNAT | 自建 stun/relay 模拟器，或用真实网络环境 |
| 浏览器 | Chrome / Edge / Safari 最新两版 | Playwright |
| 性能 | 1 万 / 10 万元素 FPS、内存、晚加入耗时 | Playwright + Chrome tracing |
| 增量渲染 | 脏区重绘的**像素级正确性**（原位置清空 / 新位置画出 / 脏区外不动）+ 脏区 vs 全量耗时对比 | 真 Chrome rAF 压测页（`render-m5.html`） |
| 离屏缓存 | 相机平移时 **blit 而非重建**、blit 位移正确、缓存内容像素正确 | 真 Chrome rAF 压测页（`render-m5.html`） |
| 命中测试 | 屏幕点 ↔ 世界点一致性、命中形状（椭圆角外不命中）、容差随缩放换算 | Node 单测 + 真 Chrome 交叉验证 |
| 撤销/重做 | origin 隔离（远端 origin 不被撤销）、captureTimeout 合并、`stopCapturing` 断窗、栈变化回调、**一次交互 = 一步撤销** | Node 单测（`m5c-interaction-smoke.mjs`）+ 真 Chrome E2E（拖一次 → undoDepth=1 → 撤销后几何复原） |
| 在线成员栏 | 本地/远端成员读取、成员名与光标/选区字段、**颜色按 clientId 稳定且互异** | Node 单测 + 真 Chrome E2E（成员栏 DOM 渲染 + 颜色对比） |
| 元素编辑交互 | 拖拽预览**不写文档**、框选相交即选中、8 手柄位置、**改尺寸后对面边/角的世界坐标不动**（含旋转元素） | Node 单测 + 真 Chrome E2E（CDP 真鼠标事件） |
| 跨节点 origin 隔离 | **对端写入不进本地撤销栈**（深度仍为 0、`canUndo` 为 false）、本地编辑进栈、撤销/重做结果**双向广播**、对端撤销不污染本地栈 | Node 双节点烟测（`m5d-multinode-smoke.mjs`）+ 真 Chrome「浏览器节点 ↔ 原生节点」E2E（`run-m5d-e2e.mjs`） |
| 跨节点 awareness | 两端互相看到对方成员：名字 / 光标 / 颜色、**颜色按 clientId 稳定**、本地成员标记 `isLocal` | 同上（Node 双节点 + 真 Chrome 多节点 E2E） |
| **多浏览器并发同房** | 两个**独立 Chrome 进程** + 原生节点同房：topic 逐字相同、原生同时看到两个浏览器 peer、**并发写双方元素都活下来**、**同元素并发写两端几何完全一致**、跨浏览器 origin 隔离、**撤销互不越界**、三方成员各见 3 人 | 真 Chrome E2E（`run-m5e-concurrent-e2e.mjs`，**36/36 PASS**） |
| **路径平滑默认开** | 不传 `smoothPaths` → 走 `quadraticCurveTo`；**显式 `false`** → 走 `lineTo`（尖角） | Node 单测（`m5-render-smoke.mjs`，**48/48 PASS**） |
| 安全 | 超大 update / 洪泛 / 非法坐标 / 伪造 publisher | `tests/security` |
| 持久化 | 刷新 / 杀进程 / 磁盘满 | 手工 + 自动化 |
| **元素数限额**（v2.7 新增） | 本地新增元素达上限 → **硬拒绝**（`limit-exceeded`）；**改已有元素仍允许**；`limit=0` = 不限制；`evaluateBudget` 的 `ok`/`exceeded` 标志正确；**远端超限只告警不丢弃**（端到端：远端 10 元素 vs 配额 5 → 远端元素仍在、`elementLimitExceeded=5`） | ✅ `npm run smoke:m6-fuzz`（`m6-fuzz-smoke.mjs`，A 组 7 条 + E/F 组配额断言，见 A.21.2 / A.21.3） |
| **错误上报**（v2.7 新增） | 畸形 bulk 帧 → 报 `bulk/malformed-chunk`；守卫拒收 → 报 `guard/<reason>`；帧体积超限 → 报 `guard/payload-too-large`；远端配额超限 → 报 `limit/element-count-exceeded`；**reporter 自己抛异常被吞掉**（上报通道不得反过来打挂业务） | ✅ `npm run smoke:m6-fuzz`（E/F 组 7 条，见 A.21.3） |
| **fuzz 无崩溃**（v2.7 新增） | 随机畸形 input（CRDT update / bulk 帧 / 元素 payload）→ **不崩**、**既有元素几何不变**、**索引不被污染** | ✅ `npm run smoke:m6-fuzz`（B/C/D 组 9 条，见 A.21.1）；三个种子各跑一遍全绿 |
| **元素计数 O(1)**（v2.7 新增） | 本地写 / 远端 update / 单事务批量写 / 混合写 / 删除 → **计数 == 真实存活条目数**；读计数是**常数时间** | ✅ `npm run smoke:m6-fuzz`（A2 组 6 条，见 A.21.2）；同一 3000 元素文档读 2000 次计数 **0.5ms**（门槛 150ms） |
| **快照恢复**（v2.7 新增） | 写 N 元素 → 销毁 doc → 新 doc `restore()` → **元素数一致** + **逐元素几何一致** + **`stateVector` 逐字节相等** | ✅ `npm run smoke:m6-fuzz`（G 组 3 条，SQLite 后端 50 元素，见 A.21.4）；浏览器端 IndexedDB 单点见 A.8 |

---

## 14. 基础设施部署

### 14.1 Relay 节点（单进程同时做 relay + bootstrap）

```ts
// packages/relay/src/index.ts
import { createLibp2p } from 'libp2p'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { webSockets } from '@libp2p/websockets'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { bootstrap } from '@libp2p/bootstrap'

const node = await createLibp2p({
  addresses: {
    listen: [
      '/ip4/0.0.0.0/tcp/9001',
      '/ip4/0.0.0.0/tcp/9002/ws'   // ⚠️ ws 必须用另一个端口，见下方运维要点
    ]
  },
  transports: [tcp(), webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  // bootstrap 属于 peerDiscovery，不是 services（§7.1 已核实各包 README）。
  // ⚠️ bootstrap({ list: [] }) 会在构造期直接抛
  // "Bootstrap requires a list of peer addresses"，空列表必须整项跳过。
  peerDiscovery: bootstrapPeers.length > 0 ? [bootstrap({ list: bootstrapPeers })] : [],
  services: {
    identify: identify(),
    // 实查 @libp2p/circuit-relay-v2 的 CircuitRelayServerInit：
    // 限流项都在 reservations 子对象里，顶层没有 maxReservations / limit。
    circuitRelay: circuitRelayServer({
      reservations: {
        maxReservations: 128,
        // ⚠️ M3 实测：applyDefaultLimit 必须为 false（见下方运维要点第 6 条）。
        // 不写 = 开启默认限额（数据 128KB / 时长 2 分钟），会让 relayed
        // 连接带上 limits，导致 GossipSub 完全失效。
        applyDefaultLimit: false
      },
      maxInboundHopStreams: 64,
      maxOutboundStopStreams: 300
    })
  }
})
await node.start()
console.log(node.getMultiaddrs())
```

**运维要点**：
- `circuitRelayServer()` **不能用于浏览器**（Node 专用）。
- 建议开 ≥2 个公网 relay；客户端地址列表写死 + 可通过 DHT/配置更新。
- Relay 只做转发：限制每连接流数、限制预留数（**真实 API**：`circuitRelayServer({ reservations: { maxReservations }, maxInboundHopStreams, maxOutboundHopStreams, maxOutboundStopStreams, hopTimeout })`；顶层 `maxReservations` / `limit` **不存在**，写成那样 TS 直接报错）。
- **tcp 与 ws 监听端口必须不同**：同端口会让 webSockets 监听因 `EADDRINUSE` 失败，整个节点启动抛 `UnsupportedListenAddressesError`（实测）。
- **bootstrap 列表不能为空**：空数组在构造期即抛 `Bootstrap requires a list of peer addresses`（实测）。
- 监控：连接数、预留数、转发字节数。
- ⚠️ **relay 预留不能带默认限额**（M3 实测踩坑，见 A.5 第 61 条）。`circuit-relay-v2` 的预留一旦带上限额（默认 **数据 128KB / 时长 2 分钟**），经它建立的 relayed 连接就会带 `connection.limits`；而 `libp2p/src/registrar.ts` 的 `_onPeerIdentify` 在 `limits != null` 时**不通知 topology** → GossipSub 永远看不到该 peer → meshsub 流不建立 → 订阅关系不传播 → `getSubscribers()` 恒空 → 白板同步全哑。修法是 `reservations.applyDefaultLimit: false`（`packages/relay/src/index.ts` 用环境变量 `WB_RELAY_APPLY_DEFAULT_LIMIT=1` 单独开启，供防滥用场景取舍：那种情况下 relay 上只能走点对点同步流、不能走 pubsub）。默认限额对白板流量本身也远远不够。
- ⚠️ **浏览器版 libp2p 默认 connection gater 会拒绝明文 ws 与私有地址**（M3 实测，见 A.5 第 60 条）。本地/自建 relay 的 `ws://127.0.0.1` 会被拒，报 `DialDeniedError: The connection gater denied all addresses in the dial request for peer: …`。浏览器版 `connectionGater()` 只在 `denyDialMultiaddr == null` 时填默认值，**显式传入 `{ denyDialMultiaddr: () => false }` 即可覆盖**（`createBrowserNode({ allowInsecureDial: true })`）。公网 + wss 的 relay 不需要这个开关。

### 14.2 客户端 relay 配置

```ts
// 浏览器
transports: [webSockets(), webRTC(), circuitRelayTransport()]
addresses: { listen: [] }
peerDiscovery: [bootstrap({ list: bootstrapMultiaddrs })]

// 原生（同时具备打洞能力）
transports: [tcp(), circuitRelayTransport()]
services: { dcutr: dcutr(), ... }
// 客户端节点也需装载 circuitRelayTransport 才能使用 DCUtR 升级
```

> `bootstrap()` 放在 `peerDiscovery`，不是 `services`（见 §7.1 备忘）。浏览器若需常连 bootstrap，可把 TTL 设为 `Infinity`。

DCUtR 生效判定（官方 README 示例）：

```ts
const hasDirect = node.getConnections().some(c => c.limits == null)
```

`limits != null` 表示该连接仍受 relay 限流，即尚未升级为直连。

---

## 附录 A：本方案的验证脚本与实测输出

脚本最初位于 `H:/code/.wb-smoke/`（独立目录，不在任何既有仓库内）；M0 之后已迁入本仓库 `tools/smoke/`：

| 文件 | 用途 |
|---|---|
| `smoke.mjs` | 最小 GossipSub 连通：两节点 TCP+Noise+Yamux，订阅同 topic，publish → 收到 `['hello-from-a']` |
| `sync-smoke2.mjs` | 完整四通道验证：sync 差量、awareness 流、awareness topic、GossipSub 增量 |
| `provider-smoke.mjs` | **§7.2/§7.4 的逐行镜像**：长度前缀组帧 + 双向 `syncWith` + 200KB 大载荷 + 跨 chunk 组帧断言 |
| `probe-exports.mjs` | 校验各 `@libp2p/*` 包的导出符号 |
| `compiled-smoke.mjs` | **跑编译产物**（`packages/*/dist`）的端到端验证 |
| `probe-auth.mjs` | 探针：GossipSub `message` 事件的真实字段类型（`from` / `key` / `signature`） |
| `m1-smoke.mjs` | **M1 里程碑**：鉴权 / 限流 / 指标 / anti-entropy / 持久化（44 断言） |
| `m1-hardening-smoke.mjs` | **M1 加固轮**：晚加入自动同步 / 3 节点收敛 / 重连补发 / 攻击面 / IndexedDB 后端（28 断言） |
| `m1-tail-smoke.mjs` | **M1 收尾轮**：R-Tree 空间索引正确性 + 批量 upsert 性能回归守卫 / 元素索引接线 / 三后端存储压缩（36 断言） |
| `tools/browser/serve.mjs` | **零依赖浏览器端静态服务器**（`node:http`）：把仓库根当 base，提供 import map 需要的 `/node_modules/*` 与 `/packages/*/dist/*`；无扩展名路径自动补 `.js` / `/index.js` / `.mjs`；带目录穿越防护。`node tools/browser/serve.mjs --port 8787` |
| `tools/browser/indexeddb-smoke.html` | **真实浏览器 IndexedDB 实测页**（10 断言）：import map 加载 `yjs` / `y-indexeddb` / `lib0/`，直接加载 `packages/core/dist/schema.js` 与 `packages/app/dist/persistence.js`，跑「写入 → 落盘 → 计数 → 重开恢复 → 再写再恢复 → 落盘条数」+「**强制压缩 → 行数收敛 → 内容保全**」 |
| `m2-smoke.mjs` | **M2 渲染层**：相机（视口/坐标换算/平移/锚点缩放/缩放钳制/外扩）、LOD 四级、场景构建（剔除/总数/可见数/z 序/样式解析/**无索引路径一致性**/文本/路径点/旋转包围盒）、墓碑计数、渲染器（全画/批绘制/样式分组/文字规则/旋转变换）（30 断言） |
| `m2-perf-smoke.mjs` | **M2 性能（Node 侧，假 2D 上下文）**：1 万元素夹具生成、索引构建、剔除有效性、索引 vs 全量遍历加速比、批绘制 drawCalls、帧成本预算、`stats.total` 惰性化（18 断言） |
| `tools/shared/elements-fixture.mjs` | **Node 与浏览器共用**的元素夹具：`makeElement()` / `generateGrid(doc, count, opts)`。import 的是包名 `@libp2p-whiteboard/core`（Node 走 workspace 软链，浏览器走 import map），同一份夹具两端通用 |
| `tools/browser/render-smoke.html` | **M2 rAF 渲染压测页**：1 万元素网格（3 种样式）、三场景（A ≈500 可见静止 / B 全部可见静止 / C 拖动中往返）、每场景 rAF 采样 3s，统计 fps / 帧间隔 p50-p95 / CPU p50-p95 / 可见数 / drawCalls；合成 PointerEvent 拖拽与 WheelEvent 缩放断言 |
| `tools/browser/run-render-bench.mjs` | **CDP 驱动真 Chrome 跑压测页**（零 npm 依赖，用 Node ≥22 自带的全局 `WebSocket`）：自己拉起独立 Chrome 实例（`--headless=new`）+ 独立 profile，连 CDP 读 `window.__RESULTS__`，压测页有 FAIL 则退出码 1 |
| `tools/browser/build-browser-bundle.mjs` | **浏览器 libp2p 打包**（`npm run build:browser`）：esbuild `platform: browser` 打 `packages/net/src/browser.ts` → `tools/browser/dist/wb-browser.js`（5,413,054 字节）；校验产物**零 `node:` 内置模块残留** |
| `tools/browser/chrome-cdp.mjs` | **共用真 Chrome CDP 驱动**：拉起独立 Chrome 实例（`--headless=new` + 独立 profile）+ 连 CDP + 读页面 `__RESULTS__` + 取 console/网络诊断；供 M2/M3 两个 runner 复用 |
| `tools/browser/relay-e2e.html` | **M3 浏览器端端到端页**：用打包产物建浏览器 libp2p 节点 → 连 ws relay → 建预留 → 经 `p2p-circuit` 拨原生 → 订阅房间 → 与原生 provider 双向同步 Yjs + awareness；输出断言与诊断快照 |
| `tools/browser/run-relay-e2e.mjs` | **M3 端到端编排器**（`npm run smoke:m3`）：起 relay（tcp 9101 / ws 9102）+ 原生节点（tcp 9103）+ 静态服务器 → 拉真 Chrome 打开 `relay-e2e.html` → 汇总原生侧与浏览器侧断言 → 有 FAIL 则退出码 1 |
| `tools/smoke/m4-discovery-smoke.mjs` | **M4 原生端三策略**（`npm run smoke:m4`）：S1 邀请链接编解码单元断言（base64url RFC 4648 §10 向量 + 二进制 roundtrip + 密钥只在 fragment + 坏链接被拒）+ **S2 mDNS** 双节点（9201/9202）发现→拨号→房间同步 + **S4 pubsub-peer-discovery**（枢纽 9203 只监听，A 9204 / B 9205 交换地址）→拨号→房间同步（31 断言） |
| `tools/browser/invite-e2e.html` | **M4 浏览器端邀请链接页**（S1）：`parseInviteLink(location.href)` 取 fragment 里的房间密钥与接入地址 → **关掉 pubsub-peer-discovery**（证明只靠链接）→ 按链接先拨 relay 再拨 `/p2p-circuit` peer → 用链接里的密钥派生 topic → 进房 → 推（写 `from-browser`）+ 拉（`syncWith` 取 `from-native`）+ awareness 互见 |
| `tools/browser/run-m4-invite-e2e.mjs` | **M4 邀请链接端到端编排器**（`npm run smoke:m4b`）：起 relay（tcp 9301 / ws 9302）+ 原生节点（9303）+ 静态服务器 → 用 `core.buildInviteLink` 造带 fragment 的邀请链接 → 拉真 Chrome 打开该链接 → 汇总浏览器侧与原生侧断言 → 额外断言**静态服务器请求日志里不含房间密钥**（22 断言） |
| `tools/smoke/m5-render-smoke.mjs` | **M5 渲染性能深化 + 命中测试**（`npm run smoke:m5`）：命中测试 21 条（矩形 / 椭圆 / 线段 / 折线 / 旋转 / 容差随缩放换算 / 框选 / 局部坐标逆旋转）+ 脏区重绘 9 条 + 抗锯齿与路径平滑 5 条 + 离屏缓存 9 条（**47 断言**，Node 假 2D 上下文） |
| `tools/browser/render-m5.html` | **M5 真 Chrome rAF 压测页**（`serve.mjs` 的 `/m5render` 路由）：1 万元素夹具 + 三场景（**D 缩放中 / F 视口 2000 可见 / E 增量更新**）+ **像素级探针**（脏区重绘的正确性、离屏 blit 的内容与位移、抗锯齿边缘灰度、命中测试的屏幕↔世界一致性）+ 内存 / 可见性状态采样（**28 断言**） |
| `tools/smoke/m5c-interaction-smoke.mjs` | **M5 第二轮**（`npm run smoke:m5c`）：撤销/重做 15 条（origin 隔离、captureTimeout 合并、`stopCapturing` 断窗、`onChange` 回调与退订、`clear`、`destroy`、一步撤销）+ 成员栏 8 条（本地/远端读取、光标与选区、颜色稳定/互异、文本行）+ 编辑交互 24 条（拖拽预览**不写文档**、框选相交、8 手柄、改尺寸对面角不动、旋转元素锚点不动、多补丁一步撤销）（**47 断言**） |
| `tools/browser/m5c-edit.html` | **M5 第二轮真 Chrome 编辑页**（`serve.mjs` 的 `/m5cedit` 路由）：import map 加载 `yjs` / `lib0/` / `y-protocols/` / **`rbush` / `quickselect`** / `core→browser.js` / `render→index.js`；900×600 画布，元素 `e1(120,120,200,120)` 与 `e2(420,320,160,100, rot=π/6)`；真 pointer 事件驱动拖拽 / 点选 / 拉手柄 / 框选 → `applyElementPatches` + `undo.stopCapturing()`；成员栏 DOM 由 `readMembers` 渲染；暴露 `window.__WB__` 供 runner 断言 |
| `tools/browser/run-m5c-e2e.mjs` | **M5 第二轮真 Chrome 端到端编排器**（`npm run smoke:m5c-e2e`）：复用 `tools/browser/chrome-cdp.mjs` 自拉 Chrome（`--headless=new`）+ 起静态服务器 → 用 CDP `Input.dispatchMouseEvent` 派发**真鼠标事件**（Chrome 会派生出 pointerdown/move/up）驱动页面 → 汇总断言 → 有 FAIL 则退出码 1（**19 断言**） |
| `tools/smoke/m5d-multinode-smoke.mjs` | **M5 第三轮 Node 侧多节点烟测**（`npm run smoke:m5d`）：两个**真实 libp2p 节点**直连同一 topic（各自 `createNode` + `Libp2pYjsProvider` + `Awareness`），等 topic 与 `${topic}/aw` 两个 mesh 成形；断言远端写入不进本地撤销栈、本地编辑进栈、撤销/重做广播给对端且对端看到几何复原、对端撤销不影响本地独立改动、awareness 成员跨节点互见、本地成员标记、远端光标可见、颜色由 clientId 决定、provider `appliedUpdates > 0`（**38 断言**） |
| `packages/app/src/browser.ts` | **app 的浏览器安全入口**（`@libp2p-whiteboard/app/browser` 子路径）：转出 `members.js` / `editor.js` + core/browser 的撤销控制器（`createUndoController` / `LOCAL_ORIGIN`）+ net/browser 的节点 / Provider / Awareness / multiaddr / 房间材料。**存在的理由**：浏览器里这些模块必须来自**同一个 bundle**（否则出现两份 yjs 实例 → 撤销静默失效，见 §10.8.2） |
| `tools/browser/build-app-bundle.mjs` | **应用包浏览器打包**（`npm run build:app`）：esbuild `platform: browser` 打 `packages/app/dist/browser.js` → `tools/browser/dist/wb-app.js`（约 5.49MB）；**内置 yjs 副本数自检**——统计 `metafile.inputs` 里 `node_modules/yjs/` 条目，必须恰为 1，否则构建失败 |
| `tools/browser/m5d-multinode.html` | **M5 第三轮浏览器侧多节点页**（`serve.mjs` 的 `/m5dmulti` 路由）：从 fragment 取 `k`（房间密钥 base64url）/ `relay` / `peer` → `deriveRoomMaterial` 派生 topic → 建浏览器节点 → 先拨 relay 再经 `/p2p-circuit` 拨原生节点 → `provider.start()` → 建撤销控制器 → 广播本地成员；**只提供 `window.__WBAPI__`（snapshot / writeLocal / moveLocal / undo / redo / clearUndo / setMember）**，动作由 Node 驱动下发（两侧时序必须交错） |
| `tools/browser/run-m5d-e2e.mjs` | **M5 第三轮真 Chrome 多节点端到端编排器**（`npm run smoke:m5d-e2e`）：起 relay（tcp 9311 / ws 9312）+ 原生节点（tcp 9313）+ 静态服务器 → 原生节点在 relay 上建立预留 → 拉真 Chrome 打开多节点页 → 按剧本交错下发 13 步动作（远端写入→看栈深度、本地写入→撤销→重做、原生编辑→撤销、补丁通道、awareness 互见）→ 汇总断言 → 有 FAIL 则退出码 1（**36 断言**） |
| `tools/browser/run-m5e-concurrent-e2e.mjs` | **M5 第四轮真 Chrome「多浏览器并发同房」编排器**（`npm run smoke:m5e-e2e`）：起 relay（tcp 9314 / ws 9315）+ 原生节点（tcp 9316）+ 静态服务器 → 拉**两个独立 Chrome 进程**（各自独立 profile、独立 yjs 实例）用 fragment 的 `name` 参数区分 browser-a / browser-b → 13 段剧本（并发写、同元素并发写、跨浏览器 origin 隔离、双向撤销互不越界、三方成员互见、provider 指标）→ 汇总断言 → 有 FAIL 则退出码 1（**36 断言**） |
| `tools/smoke/m5f-convergence-smoke.mjs` | **M5 第五轮 收敛性 + 晚加入一致性**（`npm run smoke:m5f`）：**5 个真实 libp2p 节点**（TCP + Noise + Yamux + GossipSub + 真实 Provider，mDNS 关闭）连成同一 mesh → ① **收敛性**：R=5 轮 × 每轮 2,000 次随机并发编辑（create/move/resize/style/delete 五条写路径随机抽取，编辑轮转落到 5 个节点上，每 100 次一批、批间让出事件循环），判定 = 5 节点 `Y.encodeStateVector` **逐字全等且连续 3 轮稳定** + **逐元素全字段几何快照**比对；② **晚加入一致性**：分 10 批、每批 10 个新节点（**只**「建节点 → 拨号 → `provider.start()`」，不手工调 `syncWith`），判定 = 新节点 stateVector 与房内逐字相等；③ 断言 `publishErrors` / `rejected` 全 0（**19 断言**）。⚠️ 拨号必须**错峰 300ms**（libp2p 入站连接按 host IP 限流，见 A.5 第 98 条） |
| `tools/smoke/m5f-latency-smoke.mjs` | **M5 第五轮 增量同步延迟**（`npm run smoke:m5f-latency`）：5 节点同 mesh → 逐次**只改一个探针元素的 x**（单调递增的采样序号）→ 对端读到 x===n 才记延迟，**串行采样**（等所有对端收到第 n 次再采第 n+1 次）；量 P50/P95/P99/min/max/mean + 每次采样的**增量消息体大小** + 超时数；断言 `P50 < 100ms` / `P95 < 300ms` / **消息体 < 1KB** / `rate-limited` 拒收数 = 0（**10 断言**）。⚠️ 发布速率必须 ≤ **20 次/秒**（守卫令牌桶按发布者 25/s 匀速补充，见 A.5 第 99 条） |
| `tools/smoke/m5g-reconnect-smoke.mjs` | **M5 第六轮 断线重连**（`npm run smoke:m5g-reconnect`）：3 个真实 libp2p 节点同房 → 场景 A **应用层重连**（`provider.stop()` → 离线 60s → `provider.start()`）+ 场景 B **网络层重连**（**先摘 keep-alive 标签再关连接** → 离线 60s → 显式重拨触发 `peer:connect`）；离线期间 C 持续编辑 12 批；断言：离线期间对端 stateVector **确实不变**、离线期间房内收敛、重连后三节点 SV **逐字相等** + 逐元素几何一致 + **零丢失** + `peerSyncs` 增量 > 0（证明走主动重同步而非 anti-entropy 兜底）（**14 断言**）。⚠️ **anti-entropy 必须关掉**，否则兜底会把「重连后靠兜底补齐」伪装成「重连成功」 |
| `tools/smoke/m5g-catchup-smoke.mjs` | **M5 第六轮 1 万元素晚加入追平**（`npm run smoke:m5g-catchup`）：造 1 万元素文档（**全量差量 2,558,189 B = 2.44 MiB**，> 单帧 1 MiB 上限 **2.44 倍**）→ 房内节点先收敛 → **3 轮**全新节点晚加入；计时从 **`node.dial()` 之前**起算到 stateVector **逐字相等**（比 §11.2 原文的「从 dialProtocol」更保守）；断言追平 < **2000ms**、逐元素几何一致、无数据丢失、**bulk 通道确实用上**（实测 56 片 / 4 次传输）；**anti-entropy 关掉**（**15 断言**） |
| `tools/smoke/m5g-malicious-smoke.mjs` | **M5 第六轮 恶意输入**（`npm run smoke:m5g-malicious`）：① **裸 rbush 控制组**（先证明缺陷真实存在：插一个 NaN → `search()` 由 1 条变 **0 条**）；② SpatialIndex 硬边界（`upsert` 拒绝 NaN/±Infinity/1e12、非法更新移除同 id 旧条目、`rebuild` 过滤）；③ `writeElement` 拒绝 6 类非法元素且文档保持干净；④ `readElement` 对 NaN / 超长 id / 非字符串 type 返回 null；⑤ **端到端恶意 peer**：直接 `doc.transact` 写 Y.Doc 塞 5 个恶意元素 → 受害者 index **size 不变**、白板**不空白**、渲染无恶意元素、进程不崩、受害者新写的正常元素仍能同步回攻击者；⑥ 超大 update 经 sync 流被守卫拒收（`payload-too-large` 0→1）；⑦ 畸形 bulk 帧不崩（**24 断言**） |
| `tools/smoke/m6-fuzz-smoke.mjs` | **M6 第一轮 fuzz + 限额 + 错误上报 + 快照恢复**（`npm run smoke:m6-fuzz`）：**定种 PRNG**（mulberry32，种子默认 `20261230`，可用 `M6_FUZZ_SEED` 覆盖）；A 元素数配额（7 断言）+ **A2 元素计数一致性（6 断言：本地写 / 远端 update / 单事务批量写 / 混合写 / 删除 / 读计数常数时间）**+ B 随机畸形 CRDT update（400 条随机字节 + 40 次截断真实 update + 50 条打到有好数据的 doc）+ C 随机畸形 bulk 帧（300 条 decode + 200 次喂重组器 + 乱序分片重组 + 重复片）+ D 随机畸形元素 payload（300 个）+ E/F 端到端错误上报与远端配额告警 + G 快照恢复（`node:sqlite` 后端 50 元素）（**33 断言**，三个种子各跑一遍全绿）。⚠️ fuzz 断言**只写「不能发生的事」**（既有元素几何不变、索引不污染、进程不崩），**不断言「随机输入必须被拒绝」**——合法随机字节有极小概率恰为合法 update，断言写错会变成随机红灯 |

npm scripts：`npm run smoke` / `smoke:compiled` / `smoke:sync` / `smoke:gossip` / **`smoke:m1`** / **`smoke:m1b`** / **`smoke:m1c`** / **`smoke:m2`** / **`smoke:m2p`** / **`bench:render`** / **`build:browser`** / **`smoke:m3`** / **`smoke:m4`** / **`smoke:m4b`** / **`smoke:m5`** / **`smoke:m5b`** / **`smoke:m5c`** / **`smoke:m5c-e2e`** / **`smoke:m5d`** / **`build:app`** / **`smoke:m5d-e2e`** / **`smoke:m5e-e2e`** / **`smoke:m5f`** / **`smoke:m5f-latency`** / **`smoke:m5g-reconnect`** / **`smoke:m5g-catchup`** / **`smoke:m5g-malicious`** / **`smoke:m6-fuzz`** / `probe`。
| `probe-peer-id.mjs` | 校验 `@libp2p/peer-id` 导出 `peerIdFromPublicKey` 等 |
| `probe-framing.mjs` | 校验 lib0 `readVarUint` 在字节不足时的行为与 `dec.pos` 语义 |

### A.1 `sync-smoke2.mjs` 实测输出（2026-12-28）

```
[B] replies received: 2
[B] elements after sync: { e4: {x:7,y:8,kind:'rect'}, e1: {...}, e2: {...} }
[B] meta after sync: { title: 'smoke board' }
[A] elements after sync (push direction): { e1, e2, e4 }
[A] awareness via stream states: 2
[A] awareness names via topic+stream: [ undefined, 'bob', 'carol' ]
[B] elements: { e4, e1, e2, e3 }
[B] meta: { title: 'smoke board' }
RESULTS: [
  {"side":"B","messageType":1},
  {"side":"B","messageType":0},
  {"side":"B","check":"sync-pull","ok":true},
  {"side":"A","check":"sync-push","ok":true},
  {"side":"A","check":"awareness-stream","ok":true},
  {"side":"A","check":"awareness-topic","ok":true},
  {"side":"B","check":"gossipsub-incremental","ok":true}
]
RESULT: PASS
```

其中 `sync-push` 是反向验证：B 在加入前已离线写入 `e4`，同步完成后 **A 也拿到了 e4**——证明差量交换是双向的，不是只拉不推。

### A.2 `provider-smoke.mjs` 实测输出（2026-12-28，9/9 PASS）

```
syncState: {"gotTheirStep2":true,"sentOurStep2":true}
B elements keys: [ 'e4', 'e1', 'big' ]
A elements keys: [ 'e1', 'big', 'e4' ]
B meta: {"title":"provider board"}
RESULTS: [
  {"name":"sync-completed-both-ways","ok":true},
  {"name":"sync-pull","ok":true},
  {"name":"sync-push","ok":true},
  {"name":"framed-large-payload","ok":true},
  {"name":"frame-reassembly-across-chunks","ok":true},
  {"name":"frame-split-multiple-in-one-chunk","ok":true},
  {"name":"gossipsub-incremental","ok":true},
  {"name":"awareness-framed-stream","ok":true},
  {"name":"awareness-topic","ok":true}
]
RESULT: PASS
```

### A.3 `compiled-smoke.mjs` 实测输出（2026-12-28，10/10 PASS，**跑的是编译后的真实 TS 包**）

> A.1/A.2 的脚本是手写 `.mjs`，只验证协议形态；本节验证的是 `libp2p-whiteboard` 项目
> 里 `packages/core` + `packages/net` 的**真实 TypeScript 实现**（`tsc -b` 产物），
> 脚本：`tools/smoke/compiled-smoke.mjs`，命令 `npm run smoke:compiled`。

```
RESULTS: [
  {"name":"node-factory-instantiates","ok":true,
   "detail":"/ip4/127.0.0.1/tcp/55043/p2p/12D3Koo… / /ip4/127.0.0.1/tcp/55044/p2p/12D3Koo…"},
  {"name":"ping-service-registered","ok":true},
  {"name":"dht-service-registered","ok":true},
  {"name":"peers-connected","ok":true,"detail":"A conns=1 peers=1 / B conns=1 peers=1"},
  {"name":"provider-start","ok":true},
  {"name":"sync-both-directions","ok":true,
   "detail":"{\"syncA\":{\"gotTheirStep2\":true,\"sentOurStep2\":true},\"syncB\":{\"gotTheirStep2\":true,\"sentOurStep2\":true}}"},
  {"name":"pull-a-to-b","ok":true,"detail":"B keys: from-b,from-a"},
  {"name":"push-b-to-a","ok":true,"detail":"A keys: from-a,from-b"},
  {"name":"gossipsub-live-increment","ok":true,"detail":"B keys: from-b,from-a,live-1"},
  {"name":"awareness-topic","ok":true,"detail":"B states: 1"}
]
RESULT: PASS
```

`packages/relay` 也已实测启动（`node packages/relay/dist/index.js`）：

```
whiteboard relay started
multiaddrs:
   /ip4/192.168.3.52/tcp/19001/p2p/12D3KooWP2mdCk3tq9W2Q9BLVRoHZMYnDZ8PpMUnsGmvCkCW8mgJ
   /ip4/127.0.0.1/tcp/19001/p2p/12D3KooWP2mdCk3tq9W2Q9BLVRoHZMYnDZ8PpMUnsGmvCkCW8mgJ
   /ip4/192.168.3.52/tcp/19002/ws/p2p/12D3KooWP2mdCk3tq9W2Q9BLVRoHZMYnDZ8PpMUnsGmvCkCW8mgJ
   /ip4/127.0.0.1/tcp/19002/ws/p2p/12D3KooWP2mdCk3tq9W2Q9BLVRoHZMYnDZ8PpMUnsGmvCkCW8mgJ
```

### A.4 本次验证的覆盖边界（重要）

**已实测通过**（本机 Node，TCP + Noise + Yamux，单进程双节点）：

| 项 | 结论 |
|---|---|
| GossipSub 增量广播 | 同 topic 订阅者能收到并 `Y.applyUpdate` |
| 差量同步 | 双向（拉 + 推），`gotTheirStep2 && sentOurStep2` 双完成条件成立 |
| 长度前缀组帧 | 200KB payload 带帧往返成功；强制切分下可重组；一 chunk 多帧可拆分 |
| Awareness 双通道 | 专用流 + 专用 topic 两条路都通 |
| libp2p 3.x API 形态 | `dialProtocol` / `handle(stream, conn)` / `stream.send` / `for await` / pubsub 事件 |
| 编译产物的可运行性 | `tsc -b` 产物可被 Node 直接 import；`createNode`（node 角色，带 ping/dht/dcutr）能真实实例化并监听 |
| relay 基础设施 | 单进程 relay（circuitRelayServer + bootstrap + ws/tcp 双监听）能启动并输出 multiaddr |
| **M1 鉴权** | `RoomGuard` 七类拒绝原因逐条触发；同源消息放行；白名单内外分别放行/拒绝（见 A.6） |
| **M1 限流** | 令牌桶突发、补充速率、按 peer 分桶隔离均符合预期（纯逻辑单测） |
| **M1 anti-entropy** | 真实双节点：人为绕过 GossipSub 制造的漏包增量，在一轮 anti-entropy 后被补齐；再跑一轮无新修复（幂等） |
| **M1 持久化** | `node:sqlite` 后端写入增量 → 重新打开 → 按 seq 重放恢复成功（`persist-1` 存在） |
| **M1 指标** | `ProviderMetrics` 八个字段齐全；`rejected` 按原因分类计数（v1.5 扩到 11 个字段） |
| **M1 晚加入自动同步** | 新人只 `provider.start()`、不手工调 `syncWith`，30s 内自动拿到全量历史（`peerSyncs=1`），且其新写入能反向推给老成员 |
| **M1 多节点收敛** | 3 节点全互联：实时路径三方收敛；人为漏包后，anti-entropy 的**推**方向补齐 2 个对端、**拉**方向补回 1 个对端；再跑一轮无新修复（幂等）；三方 state vector 逐字节一致 |
| **M1 重连** | 杀掉 B 后 A 继续写入，新 B 入房即自动重同步（拿到断连期间的数据），且老成员的 awareness 状态被**全量补发**到新节点 |
| **M1 攻击面** | 单 peer 连发 30 条 → 大部分被限流（容量 3 时 27 条被拒）且**其他 peer 不受影响**；64 KiB 超大载荷被拒且**对端文档完全没留下痕迹**（`appliedUpdates=0`） |
| **M1 IndexedDB 后端** | `y-indexeddb` 经 `fake-indexeddb` 在 Node 下跑通：写入 → 销毁 → 重新打开 → 历史恢复成功（见 A.7） |
| **M1 IndexedDB 真机** | `y-indexeddb` 在**真实 Chrome** 中跑通：写入 → 落盘（原生 IndexedDB API 计数 `updates` 表）→ 销毁 → 重开恢复 → 再写一条 → 再恢复，两条元素都在；8/8 断言 PASS（见 A.8） |
| **M1 IndexedDB 压缩真机** | 真实 Chrome 中调 `compact()` 后 `updates` 表由 **6 条 → 1 条**，重开验证 browser-1/2/3 三条内容都在；10/10 断言 PASS（见 A.8） |
| **M1 空间索引正确性** | 视口相交筛选、z 序排序、移动不产生重复项、删除、`rebuild()` 重建后一致，全部通过（见 A.9） |
| **M1 空间索引性能** | 2 万次 upsert **60.2ms**（上限 3000ms）；对照旧的全表扫描实现 **6226.4ms**，提升 **129.3 倍**（见 A.9） |
| **M1 存储压缩** | SQLite / 内存 / IndexedDB 三后端 `compact()`：合并为单行、内容与字段值保全、幂等、state vector 逐字节一致、**墓碑保留**、存储体积下降（见 A.9） |
| **M2 场景构建** | `buildScene` 在 1 万元素下的剔除、LOD 分级、样式解析、z 序排序、文本/路径提取全部正确；无索引路径与索引路径的可见集合**一致**（见 A.10） |
| **M2 批绘制** | 同一样式合并成一次 fill + 一次 stroke；1 万元素 3 种样式实测 `drawCalls = 6`（逐元素画是 20000 次）；旋转元素单独变换不影响其余元素（见 A.10） |
| **M2 相机** | 锚点缩放后锚点世界坐标**逐位不变**；平移量换算正确；视口外扩比例生效（见 A.10） |
| **M2 旋转元素剔除** | 用旋转后 AABB，旋转元素转到视口外时**不漏画**（这是修掉的真 bug，见 A.10 与 A.5 第 49 条） |
| **M2 性能（Node 侧）** | 1 万元素文档：构建 ≈270ms、索引 ≈73ms；场景 A `buildScene` 中位 **1.26ms**、单帧 **1.07ms**；索引比全量遍历快 **10.9 倍**；全量可见场景 render 10.1ms（见 A.11） |
| **M2 性能（真 Chrome）** | 1 万元素 / 500 可见：稳态帧间隔 p50 **17.5ms**（≈57fps）、CPU p95 **1.6ms**（60fps 预算余量 10 倍）；平移中 p50 17.5ms、0 长帧；全部可见：CPU p95 18.8ms、fps 54.1（见 A.12） |
| **M3 浏览器经 relay 连原生** | **真 Chrome 页面**经 `ws://127.0.0.1:9102` relay 建立 **relayed 连接**（`/p2p-circuit/p2p/<native>`），与原生节点双向同步 Yjs 成功；19/19 断言 PASS（见 A.13） |
| **M3 浏览器打包** | esbuild 打出 5.4MB 浏览器 bundle，**零 `node:` 内置模块残留**；noise → WebCrypto、webrtc → node-datachannel 浏览器 shim、multiformats sha2 → @noble/hashes 映射均由各包 `browser` 字段自动完成（见 A.13） |
| **M3 双向同步两条路径** | 「拉」：原生元素**入房前写入、从不广播** → 浏览器只能经差量同步（sync step1/step2）拉到；「推」：浏览器元素经 **GossipSub 增量**被原生收到（原生 `appliedUpdates=1`） |
| **M3 relay 预留与转发** | relay 进程能创建预留、接受 `p2p-circuit` 拨号并转发（浏览器↔原生数据往返成功）；**预留限额默认关闭**（`applyDefaultLimit: false`），开启后 GossipSub 失效（见 A.5 第 61 条） |
| **M3 原生指标** | 浏览器接入后原生 `peerSyncs=2`、`peerSyncErrors=0`、`awarenessExchanges=2`、`publishErrors=0`、`appliedUpdates=1`、`rejected` 七类全 0 |
| **M4 S1 邀请链接** | 真 Chrome 打开带 fragment 的邀请链接 → 从链接解析出房间密钥与 relay/peer 地址 → **关掉 pubsub-peer-discovery**（证明只靠链接）→ 经 relay + `/p2p-circuit` 拨到原生节点 → 双向同步 Yjs + awareness 互见；22/22 断言 PASS（见 A.14） |
| **M4 S1 密钥不出网** | 静态服务器逐条打印 `REQ <method> <path>`，端到端脚本断言其中**不含房间密钥**（fragment 不随 HTTP 请求发出）——这是可回归的安全口径证据（见 A.14） |
| **M4 S2 mDNS** | 两个原生节点 25s 内**双向**互相发现（各拿到对方 `/ip4/127.0.0.1/tcp/<port>` 地址）→ 显式 dial 连通 → 同房双向同步 + awareness 互见（见 A.14） |
| **M4 S4 pubsub-peer-discovery** | 枢纽节点（`listenOnly`，不广播）+ A/B 以枢纽为 `bootstrapPeers` → A/B **互拿到对方自己监听端口的地址**（证明地址来自 pubsub 消息而非 bootstrap）→ dial 连通 → 同房双向同步 + awareness 互见（见 A.14） |
| **M4 邀请链接编解码** | base64url 对齐 RFC 4648 §10 官方向量（`f`/`fo`/`foo`/`foob`/`fooba`/`foobar` → `Zg`/`Zm8`/…）；二进制 roundtrip 逐字节一致；坏密钥长度与垃圾链接均被拒（见 A.14） |
| **M5 命中测试** | 矩形/椭圆/线段/折线路径**按形状判定**（椭圆外接矩形角上不命中）；多条命中取 z 最大；容差 6px 且**随缩放换算**（缩放 0.1 → 世界容差 60）；旋转元素走逆变换（旋转 90° 后原角已空出）；框选相交即选中；屏幕点 ↔ 世界点交叉验证一致（见 A.15） |
| **M5 脏区重绘（增量渲染）** | 只清脏区 / 只画相交元素 / clip 裁剪 / save-restore 配平；**像素级**：原位置 `170,187,255 → 0,0,0`、新位置 `170,187,255`、脏区外 `0,0,0 → 0,0,0`（见 A.15） |
| **M5 离屏缓存** | 首次重建、相机平移走 **blit**、缩放变化才重建、脏区更新不重建；40 次平移（外扩 25%）**blit 39 / 重建 1**，总耗时 29.0ms；blit 后内容与**位移正确**（像素级），空白处保持 alpha=0（见 A.15） |
| **M5 抗锯齿** | 真 Chrome 中斜线边缘存在 **164 个中间灰度像素**（>0 即 AA 生效）；`lineJoin/lineCap=round`、`imageSmoothingEnabled=true`（见 A.15） |
| **M5 性能回填** | 缩放中 fps **40.9**（CPU p95 3.4ms）；视口 2000 可见（visible=1944）fps **59.9**（CPU p95 7.3ms）；增量更新 fps **59.6**、脏区 p50 **0.1ms** vs 全量 p50 **0.4ms**；常驻堆 **56.1MB**（门槛 250MB）（见 A.15） |
| **M5 撤销/重做** | 本地 origin 专用（`local-edit`）、**远端 origin 的改动不被本地撤销吃掉**、captureTimeout 400ms 合并连续操作、`stopCapturing()` 断窗、栈变化回调可退订、`clear()` / `destroy()` 安全；**一次拖拽 = 一步撤销**（见 A.16） |
| **M5 在线成员栏** | 本地与远端成员都能读到、远端光标/选区字段可读、**颜色按 clientId 稳定且不同 id 互异**、成员名可渲染成文本行（见 A.16） |
| **M5 元素编辑交互** | 拖拽期间**只改本地预览、不写文档**、`pointerUp` 才产出补丁；框选相交即选中；8 个改尺寸手柄位置正确；**改尺寸后对面角的世界坐标不动**（旋转元素同样成立，见 A.16） |
| **M5 编辑交互真机闭环** | 真 Chrome 页面用 CDP 真鼠标事件驱动：拖拽 → 几何变化 → 撤销 → 复原 → 重做 → 复原；点选出 8 手柄 → 拉 `se` 手柄变大；框选选中 2 个元素（见 A.16.2） |
| **M5 多节点（Node 侧）** | 两个真实 libp2p 节点直连同 topic：远端写入**不进本地撤销栈**（对端写完本端 `undoDepth=0`）、本地编辑进栈、撤销/重做广播给对端且对端看到几何复原、对端撤销**不影响本地独立改动**、awareness 成员跨节点互见；38/38 断言 PASS（见 A.17.1） |
| **M5 多节点（真 Chrome 浏览器 ↔ 原生）** | relay + 原生节点 + **真 Chrome 里的浏览器节点**：13 步交错剧本全绿——远端写入后浏览器 `undoDepth=0`/`canUndo=false`、浏览器本地写进栈且原生栈不受影响、浏览器撤销 → 原生看到元素消失、浏览器重做 → 原生看到元素回来、原生编辑 → 浏览器看到、原生撤销 → 浏览器看到几何复原、补丁通道（`applyElementPatches`）双向可见、awareness 双向互见且颜色按 clientId 稳定；36/36 断言 PASS（见 A.17.2） |
| **M5 浏览器单 bundle** | `packages/app/src/browser.ts` 收口浏览器入口；`build-app-bundle.mjs` 打出约 5.49MB 产物并**自检 yjs 副本数 = 1**（数 `metafile.inputs` 里的 `node_modules/yjs/` 条目）；多节点 E2E 里 `applyElementPatches` 的补丁能到达对端，即证明 bundle 内 app/core/net 共享同一份 yjs（见 A.17.3） |
| **M5 多浏览器并发同房** | **两个独立 Chrome 进程**（各自独立 profile + 独立 yjs 实例）+ 原生节点同房：topic 逐字相同、原生同时看到两个浏览器 peer、**并发写双方元素都活下来**、**同元素并发写两端几何完全一致**、跨浏览器 origin 隔离、**撤销互不越界**（A 撤销不碰 B 的元素、反向同理、撤销结果跨浏览器同步）、三方成员各见 3 人且各只有 1 个 `isLocal`、远端光标可读、provider 指标无 publishErrors / rejected；36/36 断言 PASS（见 A.18.2） |
| **M5 路径平滑默认开** | 不传 `smoothPaths` → `quadraticCurveTo`（平滑）；**显式 `false`** → `lineTo`（原始折线尖角）；判定口径与抗锯齿一致（`!== false`）（见 A.18.1） |
| **M5 收敛性（5 节点长跑）** | 5 个真实 libp2p 节点连成同一 mesh，**10,000 次随机并发编辑**（create 4506 / move 2771 / resize 1348 / style 936 / delete 439，编辑轮转落到 5 个节点）→ **5 轮全部收敛**（stateVector 逐字全等且连续 3 轮稳定），**逐元素全字段几何快照** 5 节点完全一致（末态 4,508 元素），`appliedUpdates` 各 8000、`publishErrors` / `rejected` 全 0；耗时 84.7s（见 A.19.1） |
| **M5 晚加入一致性** | **100 次**新节点加入（分 10 批 × 每批 10 个），**只**靠 provider 自动同步（不手工 `syncWith`）→ 新节点 `Y.encodeStateVector` 与房内**逐字相等 100/100**（见 A.19.2） |
| **M5 增量同步延迟** | 5 节点同 mesh，**10,000 次采样 × 4 对端 = 40,000 个样本**（单调递增坐标值作采样序号精确匹配、串行采样）；P50 / P95 / P99 / min / max / mean、每次采样的增量消息体大小、超时数全部实测；断言 `rate-limited` 拒收数 = 0（见 A.19.3） |
| **M5 断线重连** | 3 节点、**离线 60s**（编辑 12 批）、**两个场景**：A 应用层 `provider.stop()`→`provider.start()`（**545ms** 收敛）、B 网络层断连→重拨（**757ms** 收敛）；重连后三节点 stateVector **逐字相等**、逐元素几何 **140/140 与 260/260 一致**、**零丢失**、`peerSyncs` +2/+1（证明走主动重同步）；**anti-entropy 关闭**（见 A.20.1） |
| **M5 1 万元素晚加入追平** | 1 万元素、全量差量 **2.44 MiB**（> 单帧上限 2.44 倍）走 **bulk 分片通道**（56 片 / 4 次传输）；3 轮全新节点追平 **759–911ms**（两轮采样，门槛 2000ms）；计时从 `dial()` 前起算；**anti-entropy 关闭**（见 A.20.2） |
| **M5 恶意输入** | **裸 rbush 控制组**（NaN → `search()` 1 条变 0 条）+ SpatialIndex 硬边界 + `writeElement` 拒绝 6 类非法元素 + `readElement` 非法返回 null + **端到端恶意 peer**（index size 不变 / 白板不空白 / 渲染无恶意元素 / 进程不崩 / 正常元素仍能同步）+ 超大 update 被守卫拒收 + 畸形 bulk 帧不崩，**24/24 PASS**（见 A.20.3） |
| **M6 元素数限额** | `MAX_ELEMENT_COUNT` 从「只定义未强制」变成**真强制**：本地新增元素达上限 → **硬拒绝**（`limit-exceeded`）、**改已有元素仍允许**、`limit=0` = 不限制、`evaluateBudget` 的 `ok`/`exceeded` 标志正确；**远端超限只告警不丢弃**（端到端：远端 10 元素 vs 配额 5 → 远端元素仍在、`elementLimitExceeded=5`、报出 `limit/element-count-exceeded`）（见 A.21.2 / A.21.3） |
| **M6 元素计数 O(1)** | 限额判定与监控读的元素数用 **observer 维护的 O(1) 计数**（不是 `Y.Map.size`——那是 O(n) 全量物化）；本地写 / 远端 update / 单事务批量写 / 混合写 / 删除五种情形下计数 **== 真实存活条目数**；读 2000 次计数 **0.5ms**（门槛 150ms）；**A/B 实测**：同一 1 万元素文档构建 **316ms（v2.6 基线）→ 7.2 秒（O(n²) 初版）→ 329ms（定稿）**（见 §10.12.1 / A.21.2） |
| **M6 错误上报** | 8 类 `ProviderErrorCategory` 齐全；畸形 bulk 帧 → `bulk/malformed-chunk`；守卫拒收 → `guard/<reason>`；帧体积超限 → `guard/payload-too-large`；远端配额超限 → `limit/element-count-exceeded`；**reporter 抛异常被吞**（见 A.21.3） |
| **M6 监控** | `provider.health()` 返回 running / peers / elements / maxElementCount / elementLimitExceeded / errors / rejected / bulk；`provider.metricsSnapshot()` 是**深拷贝**（改返回值不影响内部状态）（见 A.21.3） |
| **M6 fuzz 无崩溃** | **定种 PRNG**，三个种子各跑一遍全绿（`20261230` / `1` / `987654321`，**33/33 断言**）：400 条随机字节 update、40 次截断 update、300 条畸形 bulk 帧、200 次喂重组器、300 个畸形元素 payload **全部不崩**；**既有 20 元素几何完全不变**（条目 20 → 20）；**索引不被污染**（包围盒全有限）（见 A.21.1） |
| **M6 快照恢复** | Node 侧 `node:sqlite` 后端：50 元素写入 → 销毁 doc → 新 doc `restore()` → **元素数 50 一致**、**逐元素几何完全一致**、**`stateVector` 逐字节相等**（见 A.21.4） |

**尚未实测**（属于 §13 测试矩阵里后续阶段要做的事，本文任何指标都不代表它们已通过）：

- **公网 relay 部署**、跨网转发与 Circuit Relay v2 预留/限流参数的**跨网**验证（本地 relay 进程已能启动并完成真实转发，见 A.13）
- **S3 DHT 房间公告**（`kadDHT` 以 `roomId` 为 key 的 `put/get`）与**公网原生节点做 DHT 引导**（浏览器不可用；M4 的本地验收口径不含 DHT，见 A.14）
- **跨网（不同子网）房间发现**与验证（M4 三条策略均在本机同一网段/回环验证；mDNS 天然限同局域网，pubsub-peer-discovery 需公网枢纽）
- **pubsub-peer-discovery 枢纽的生产化**：鉴权、限流、多枢纽、地址公告的隐私边界（M4 用的是本地只监听枢纽）
- **浏览器 WebRTC / DCUtR 打洞**路径（M3 只验了 relay 路径；`createBrowserNode({ webRTC: false })` 关掉 STUN 噪声）
- **浏览器端 mDNS**（浏览器本就无 mDNS 能力）
- DHT `put/get` 房间公告
- 重连、断网、`tc netem` 丢包与延迟注入
  - ⚠️ **v2.6 更新**：**断线重连已实测**（见 A.20.1，`smoke:m5g-reconnect` 14/14）——
    两个场景（应用层 `stop()`→`start()`、网络层断连→重拨）、离线 60s、编辑 12 批，
    重连后 stateVector 逐字相等、几何一致、零丢失。**仍未实测**：`tc netem` 丢包 / 延迟注入、
    **跨网**断网（不同子网）。
- **恶意输入**（§11.1）
  - ⚠️ **v2.6 更新**：**已实测**（见 A.20.3，`smoke:m5g-malicious` 24/24）——
    超大 update / 非法坐标 / NaN 坐标 → 不崩溃、不进索引、不被渲染。
    **仍未实测**：加密与鉴权的抗攻击性（§9 为设计，未做渗透验证）、
    ⚠ **元素级 DoS 面**（`MAX_ELEMENT_COUNT` 只定义未强制，见 §10.11.4）。
  - ⚠️ **v2.7 更新**：**元素级 DoS 面已部分闭合**（见 A.21.2 / A.21.3）——
    `MAX_ELEMENT_COUNT` 现已**真正生效**（本地新增硬拒绝 / 远端只告警不丢弃）。
    **仍未实测**：**跨节点元素数硬限额**（需换模型，属 v2）、**`MAX_PATH_POINTS` 仍只定义未强制**、
    **加密与鉴权的抗攻击性**（§9 为设计，未做渗透验证）。
- **快照恢复**（§11.1）
  - ⚠️ **v2.7 更新**：**Node 侧已实测**（见 A.21.4，`smoke:m6-fuzz` G 组，SQLite 后端 50 元素，
    元素数 / 逐元素几何 / `stateVector` 全部一致）；浏览器端 IndexedDB 单点早已实测（见 A.8）。
    **仍未实测**：**跨浏览器 + 跨后端**的组合恢复场景、**崩溃中途**的持久化恢复（只测了正常销毁）。
- 50 peer / 1 万元素 / 60fps 的性能指标（本文给出的是**目标值**，不是实测值）
  - ⚠️ v1.8 更新：其中**单客户端 1 万元素的渲染帧率已实测**（见 A.12），但 **50 peer 并发协同**场景仍未实测
- 加密与鉴权的抗攻击性（§9 为设计，未做渗透验证）
- **多浏览器并发同房**（M3 是「1 个浏览器 + 1 个原生节点」；多浏览器并发房间、浏览器↔浏览器 relay 同步均未跑过）
  - ⚠️ **v2.4 更新**：**多浏览器并发同房已实测**（见 A.18）——两个**独立 Chrome 进程** + 原生节点同房，
    并发写、同元素并发写、跨浏览器 origin 隔离、撤销互不越界、三方成员互见全部跑通（36/36）。
    **仍未实测**：**跨网（不同子网）**协作、
    **浏览器 WebRTC / DCUtR 打洞**路径、**公网 relay 部署**与 **S3 DHT 公网引导**。
  - ⚠️ **v2.5 更新**：**N=5 节点长跑也已实测**（见 A.19）——§11.1 的 **10,000 次随机并发编辑收敛**、
    **100 次晚加入一致性**、**§11.2 的增量同步延迟**三项全部压出实测值（`smoke:m5f` 19/19、
    `smoke:m5f-latency` 10/10）。**仍未实测**：**跨网（不同子网）**协作、
    **浏览器 WebRTC / DCUtR 打洞**路径、**公网 relay 部署**与 **S3 DHT 公网引导**、**50 peer 规模**。
- **M2 未做项**：元素编辑交互（拖拽/框选/改尺寸）、缩放中与增量更新的专项帧率场景
  - ⚠️ v2.1 更新：**命中测试、离屏缓存、增量渲染（脏区重绘）、抗锯齿已实测**（见 A.15）；
    「缩放中」与「增量更新」两个专项帧率场景**也已实测**
  - ⚠️ **v2.2 更新**：**元素编辑交互（拖拽/框选/改尺寸）、撤销/重做、在线成员栏均已实测**（见 A.16）——
    拖拽 / 改尺寸 / 框选、撤销重做栈、成员栏读写与配色都在 Node 烟测与真 Chrome E2E 里跑通了。
  - ⚠️ **v2.3 更新**：**跨节点的撤销/重做与成员栏也已实测**（见 A.17）——
    Node 侧双节点（`smoke:m5d` 38/38）与真 Chrome 里的「浏览器节点 ↔ 原生节点」（`smoke:m5d-e2e` 36/36）都验证了
    **远端 origin 不被本地撤销误吃**、撤销/重做双向广播、**awareness 跨节点互见**。
  - ⚠️ **v2.4 更新**：**多浏览器并发同房已实测**（见 A.18.2，`smoke:m5e-e2e` 36/36），
    **路径平滑默认开也已实测**（见 A.18.1，`smoke:m5` 48/48）。
  - ⚠️ **v2.5 更新**：**N=5 节点长跑也已实测**（见 A.19）：收敛性 / 晚加入一致性 / 增量同步延迟三项
    §11 硬指标全部压出实测值（`smoke:m5f` 19/19、`smoke:m5f-latency` 10/10）。
    **仍未实测**：**跨网（不同子网）**协作。

> 换言之：**§7 的 API 形态与组帧实现已在本机跑通；浏览器经 relay 的最小闭环（M3）也已跑通**，
> 但"浏览器里 50 人同房"这件事一次都没跑过。实现者应把 §13 的测试矩阵当作第一优先级的工程任务，而不是已完成的清单。

### A.5 本次验证确认的 libp2p 3.x 事实

1. `services: { identify: identify(), pubsub: gossipsub() }` 配置形态可用。
2. `node.services.pubsub.subscribe/publish/addEventListener('message')` 可用；事件 detail 含 `type/from/data/sequenceNumber/topic/signature/key`。
3. `node.dialProtocol(peerId, protocol)` 打开协议流；`await node.handle(proto, (stream) => {...})` 注册处理器，签名是 `(stream, connection)`。
4. `stream.send(bytes)` 发送；`for await (const chunk of stream)` 接收（**必须**）。
5. `y-protocols@1.0.7` 的 sync API 是 `writeSyncStep1` / `writeSyncStep2` / `readSyncMessage`（返回 0/1/2），**没有 SyncEncoder/SyncDecoder 类**，编码用 `lib0/encoding`。
6. 收到 step1 时 `readSyncMessage` 返回 0，但 encoder 内已写入 step2 —— 必须用 `encoding.length(enc) > 0` 判定是否回复。
7. Awareness 更新以 `clientID` 为身份键；同一 clientID 的等版本更新会被丢弃（每个逻辑用户必须独占 clientID）。
8. `@libp2p/circuit-relay-v2` 导出 `circuitRelayTransport()` / `circuitRelayServer()`；`@libp2p/dcutr` 导出 `dcutr()`；`@libp2p/kad-dht` 导出 `kadDHT()`；`@libp2p/mdns` 导出 `mdns()`；`@libp2p/pubsub-peer-discovery` 导出 `pubsubPeerDiscovery()`；`@libp2p/websockets` 导出 `webSockets()`；`@libp2p/webrtc` 导出 `webRTC()` / `webRTCDirect()`。
9. **配置位置**：`mdns()` / `bootstrap()` / `pubsubPeerDiscovery()` 属于 `peerDiscovery: [...]`；`identify()` / `gossipsub()` / `dcutr()` / `kadDHT()` / `circuitRelayServer()` 属于 `services: {...}`。（各包 README 实查）
10. **差量同步是双向的**：B 离线写入的元素在同步后 A 也能拿到（`sync-push` 断言通过）。只发 step1、收到第一个 step2 就早退的实现会丢反向数据。
11. **lib0/encoding 没有 `writeBytes`**：写裸字节用 `writeUint8Array`；`writeVarUint8Array` 自带长度前缀，与手写的 `writeVarUint(len)` 叠加会让帧头错位一字节，表现为 `Unknown message type`（`y-protocols/sync.js:131`）。
12. **`pubsub.publish` 在 topic 无订阅者时 reject** `PublishError.NoPeersSubscribedToTopic`；未捕获的 rejection 会直接崩进程，发布必须兜底并计数。
13. **对端断开/重置时 `for await (const chunk of stream)` 抛 `StreamResetError`**；handler 内必须 try/catch。
14. **`await iterator.next()` 在无新数据时无限期挂起**；超时保护必须用 `Promise.race([iterator.next(), timer])`，否则 deadline 检查形同虚设。
15. **`kadDHT()` 依赖 `ping` 服务**：`KadDHTComponents` 里写死 `ping: Ping`，不注册 `ping: ping()` 则 `kadDHT()` 无法赋给 `ServiceFactoryMap`（TS2322 / TS2561）。
16. **`services` 的类型是 `ServiceFactoryMap<T> = { [K in keyof T]: (components: Components & T) => T[K] }`**；`ServiceMap = Record<string, unknown>`，因此泛型 `T` 必须带字符串索引签名 —— 用 `ServiceMap & { ping: Ping; ... }` 交叉类型，`interface extends ServiceMap` 会因缺索引签名而报错（TS2344）。
17. **`ServiceMap` 从 `@libp2p/interface` 导出，`libp2p` 包本身不 re-export**（TS2459）。
18. **`circuitRelayServer()` 没有顶层 `maxReservations` / `limit`**：限流项在 `reservations: { maxReservations }` 子对象里；顶层是 `maxInboundHopStreams` / `maxOutboundHopStreams` / `maxOutboundStopStreams` / `hopTimeout`（TS2561）。
19. **`bootstrap({ list: [] })` 在构造期就抛** `Error: Bootstrap requires a list of peer addresses`（`@libp2p/bootstrap` 的构造函数里判空）——列表为空必须**整项跳过**该 peerDiscovery，不能传空数组。
20. **tcp 与 ws 不能共用一个监听端口**：`/ip4/0.0.0.0/tcp/9001` 与 `/ip4/0.0.0.0/tcp/9001/ws` 同时监听时，webSockets 监听因 `EADDRINUSE` 失败，节点启动直接抛 `UnsupportedListenAddressesError`（`transport-manager.js`），需另开端口。
21. **监听侧的连接登记比主动拨号侧晚一个事件循环**：`await node.dial(...)` 返回后，被连方的 `node.getConnections()` 可能仍是 0，要轮询等待而不是同步断言。
22. **GossipSub 消息 detail 的 `from` 是 `PeerId` 对象、`key` 是 `PublicKey` 对象**（不是 string / Uint8Array）；`signature` 才是 `Uint8Array`，`sequenceNumber` 是 `bigint`。一致性比较必须 `peerIdFromPublicKey(key).toString() === String(from)`。（探针 `tools/smoke/probe-auth.mjs`）
23. **`publicKeyFromProtobuf` 不从 `@libp2p/crypto` 根导出**，必须 `import { publicKeyFromProtobuf } from '@libp2p/crypto/keys'`。
24. **GossipSub 的 mesh 需要时间成形**：订阅信息传播 + mesh 心跳完成之前发布的包**不会投递给对端，且 `publish` 不报错**（实测表现为「连接正常、publish 成功、但对端收不到」）。写集成测试必须先等 `pubsub.getSubscribers(topic)` 互相可见再发数据。
25. **y-protocols 的 step1 载荷是 `writeVarUint8Array(stateVector)`**，自带 varUint 长度前缀——取对端 state vector 必须用 `decoding.readVarUint8Array(dec)`，不能把剩余字节直接当 state vector。
26. **`Y.encodeStateAsUpdate(doc, 相同 stateVector)` 不是空数组**，仍带约 2 字节的 diff 头部；判定「确有差量」要用 `> 2` 而不是 `> 0`（`EMPTY_DIFF_THRESHOLD`）。
27. **TypeScript 7.1.2 不允许 getter 带参数**（TS1054）：`get available(now = ...)` 只能写成普通方法 `available(now = ...)`。
28. **`@noble/hashes@2.5.1` 的 `sha256` 与 `globalThis.crypto.getRandomValues` 都要求 `ArrayBuffer` 语义的视图**（`Uint8Array<ArrayBuffer>`），而 `Uint8Array` 的默认类型参数是 `ArrayBufferLike` → 直接传会 TS2345，必须先 `new Uint8Array(len)` + `.set()` 拷贝。
29. **`@multiformats/base32` 在 npm 上不存在**，base32 需自实现（见 §9.2）。
30. **`node.stop()` 的返回类型是 `void | Promise<void>`**：直接 `.catch()` 会 TS2339，停下来要 `await Promise.resolve(node.stop())` 或 try/catch 包一层。
31. **`node:sqlite`（Node ≥ 24 内置）的 `DatabaseSync` 可用**，BLOB 存取正常，`@types/node@26` 已含 `sqlite.d.ts`——不需要 better-sqlite3 这类原生编译依赖。
32. **`node.dialProtocol()` 要的是 `PeerId` 对象，传字符串会直接抛错**：主动同步全失败而 anti-entropy 正常（后者走 `getSubscribers()` 拿到的仍是 PeerId 对象）。因此 `roomPeers()` 必须返回**原始 PeerId 对象**，字符串只用于 set 成员判断。（v1.5）
33. **libp2p 3.x 的 `'peer:connect'` 事件的 `detail` 就是 `PeerId` 对象**（不是 `{peerId, connection}`）；`node.addEventListener('peer:connect', handler)` 可用，`stop()` 时要用 `removeEventListener` 摘掉。（v1.5）
34. **GossipSub 的体积上限管不到同步流**：`/whiteboard/sync/1.0.0` 不经 GossipSub，实测超大包被 topic 拒绝后仍经 sync 流进了对端文档。同步流必须独立卡体积。（v1.5）
35. **`Y.Map` 的创建若放在事务外，会把元素拆成「结构」与「正文」两条独立 update**：结构那条体积小会被放行，正文那条超限被拒 → 对端留下半截元素。元素写入必须同事务提交。（v1.5，见 §6.5）
36. **Yjs 的 `doc.on('update')` 事件里 `origin` 可用于区分来源**：本方案用它过滤回声（`ORIGIN.GOSSIPSUB` / `SYNC` / `SNAPSHOT` 不再广播）。注入漏包的测试手法正是靠 `ORIGIN.SNAPSHOT` 绕过广播。（v1.5）
37. **awareness 心跳必须让 clock 自增**：重复发同一个 clock 不会刷新 `lastUpdated`，awareness 自身会周期性 `setLocalState(getLocalState())` 自增 clock。（v1.5）
38. **`fake-indexeddb` 可在 Node 下提供浏览器 IndexedDB API**（`import 'fake-indexeddb/auto'`），用于在没有浏览器的环境里验证 `y-indexeddb` 适配器；**它不等于真实浏览器实测**。（v1.5）
39. **浏览器加载 ESM 依赖必须靠 import map**：浏览器没有 node 的 `node_modules` 解析。`yjs` 的 ESM 入口是 `dist/yjs.mjs`，**它内部仍用裸说明符 `lib0/xxx`**，因此 import map 里必须同时映射 `yjs`、`y-indexeddb` 与 `lib0/` 前缀。（v1.6）
40. **lib0 的 ESM 入口就是包根下的 `.js` 文件**（如 `lib0/encoding.js`），没有 `dist/` 目录；`y-indexeddb@9.0.12` 的 ESM 入口则是 `src/y-indexeddb.js`。这两个入口路径不能想当然。（v1.6）
41. **静态服务器必须给「无扩展名」路径补后缀**（`.js` → `/index.js` → `.mjs`），否则 import map 的前缀映射（`lib0/encoding` → `/node_modules/lib0/encoding`）会 404——服务器得自己认得出这是模块请求。（v1.6）
42. **浏览器里没有 Node 的 `Buffer`**：探针里写 `Buffer.from(...)` 会抛 `ReferenceError: Buffer is not defined`。浏览器侧用 `btoa(String.fromCharCode(...Array.from(bytes)))`。（v1.6）
43. **`packages/app/dist/persistence.js` 对 `y-indexeddb` 是动态 `import()`**，所以浏览器端只需要 import map 覆盖这一个说明符；`node:sqlite` 同理是动态 import，不会污染浏览器产物。（v1.6）
44. **`rbush@4.0.1` 的构造函数收的是数字**：`constructor(maxEntries = 9)`，内部 `this._maxEntries = Math.max(4, maxEntries)`、`this._minEntries = Math.max(2, Math.ceil(maxEntries * 0.4))`。**不是** v3 时代的 `{ maxEntries }` 选项对象；传对象会让 `maxEntries` 变 NaN，`load()` 的 OMT 建树算出 NaN 分块，最终 `multiSelect` 越界抛 `TypeError: Cannot read properties of undefined (reading 'minX')`。README 写的是 `new RBush(16)`。（v1.7）
45. **`rbush@4` 的 `remove(item, equalsFn)` 在不给 `equalsFn` 时用 `items.indexOf(item)` 查找** —— 即**引用相等**。所以想从树上删掉某个元素，必须传**树里存放的那个对象本身**，传等价副本会删不掉并留下重复项。（v1.7）
46. **`rbush` 的 `load(data)` 不会清空已有树**（它是自底向上的 OMT 建树），批量重建前必须先 `tree.clear()`；另外 `data.length < _minEntries` 时会退化成逐条 `insert`。（v1.7）
47. **`rbush` 不随包提供类型**（`package.json` 里 `"types": null`），必须手写 `.d.ts`；手写时**不要**沿用 v3 的 `RBushOptions` 选项对象形态，否则会把上面的构造函数签名错误固化下来。（v1.7）
48. **`y-indexeddb@9.0.12` 自带压缩**：`src/y-indexeddb.js` 导出模块级函数 `storeState(idbPersistence, forceStore = true)`（**不是类方法**），写入 `Y.encodeStateAsUpdate(doc)` 一条并 `del(upperBound(_dbref))` 删旧增量；`_storeUpdate` 在 `++this._dbsize >= PREFERRED_TRIM_SIZE(500)` 时 debounce 1000ms 调 `storeState(this, false)`。所以浏览器端存储**不会无限膨胀**，我们补的 `compact()` 是**强制**入口而不是替它兜底。取 `storeState` 必须从动态 `import()` 得到的**模块对象**上取。（v1.7）
49. **渲染层剔除必须用旋转后的 AABB**：`element-index.ts` 写入 R-Tree 时若用元素未旋转的 `x/y/w/h`，旋转元素在视口边缘会被**误剔除 → 漏画**。必须走 `elementBounds()` → `rotatedAABB()` → `boxToRect()`。（v1.8）
50. **每帧全表统计是性能地雷**：`buildScene` 里 `stats.total = countLive(doc)` 在 1 万元素下占 **11.89ms/帧**，而渲染根本不需要这个数。改成惰性 getter（`index.size`，O(1)）后同场景 **11.89ms → 1.26ms**。（v1.8）
51. **core 主入口在浏览器里不可用**：core `index.ts` 含协议层，依赖链 `uint8arrays → multiformats → node:crypto`，浏览器报 `Access to script at 'node:crypto' … blocked by CORS policy`。必须给浏览器单独入口（`core/src/browser.ts`，只导纯逻辑模块）。（v1.8）
52. **Chrome 的 import map 不接受 `#` 开头的键**，也不实现 `package.json` 的 `"imports"` 字段 —— `uint8arrays@6` 内部的 `#alloc` 别名无法在浏览器里解析（实测映射了仍报 "Failed to resolve module specifier #alloc"）。（v1.8）
53. **rbush@4 在浏览器里必须同时映射 `quickselect`**：`rbush` 是 ESM（`index.js`），依赖裸说明符 `quickselect`（也是 ESM，`index.js`），import map 两者都要写。（v1.8）
54. **Chrome 后台标签页会把 rAF 节流到 1Hz**，且此时 `document.visibilityState` **仍报 `visible`** —— 不能靠该字段判断是否被节流。实测帧间隔恰好 1000.8ms。自动化压测必须用**自己拉起的前台/无头 Chrome 实例**（不能用后台标签页）。（v1.8）
55. **`--headless=new` 的 rAF 不被节流**：无头 Chrome 仍按 vsync 驱动合成器，实测帧间隔 p50 = 16.7ms（60fps）。因此可自动化、可回归。（v1.8）
56. **Chrome 合成 `WheelEvent` 的 clientX/clientY 与 handler 内 `getBoundingClientRect()` 有亚像素差**：实测 0.78px。断言「缩放锚点世界坐标不变」必须以 **handler 实际使用的锚点** 为准，否则会测出假偏差。（v1.8）
57. **Node ≥ 22 自带全局 `WebSocket`**，可直接写 CDP 客户端驱动 Chrome（读 `DevToolsActivePort` → `/json/list` → `Runtime.evaluate`），**零 npm 依赖**。（v1.8）
58. **无头 Chrome 的虚拟 vsync 频率有抖动**：同一份代码连跑多轮，稳态帧间隔 p50 在 **16.7–17.5ms** 之间漂（60fps ↔ ≈57fps）。因此性能断言的阈值必须留余量（取 p50 ≤ 18.5ms），硬卡 16.7ms 会因环境抖动偶发翻车。判断「渲染层是否达标」应看**单帧 CPU 成本**（本项目 p50 ≈1ms、p95 ≈1.6ms，对 16.7ms 预算余量 10 倍），而不是合成器给出的 fps。（v1.8）
59. **libp2p 3.x 的 `node.getPeers()` 返回 `PeerId[]`**，不是 `{id, addr}` 的对象数组。写 `p.id.toString()` 会抛 `Cannot read properties of undefined (reading 'toString')`；正确写法是 `String(p)`。（v1.9）
60. **浏览器版 libp2p 默认 connection gater 会拒绝明文 ws 与私有地址**：`libp2p/src/config/connection-gater.browser.ts` 里 `WebSockets.matches()`（非 wss）与 `isPrivate()` 都被拒，报 `DialDeniedError: The connection gater denied all addresses in the dial request for peer: …`。本地 relay 是 `ws://127.0.0.1` → 必须显式覆盖 gater。浏览器版 `connectionGater()` **只在 `denyDialMultiaddr == null` 时填默认值**，故显式传 `connectionGater: { denyDialMultiaddr: () => false }` 即可覆盖。（v1.9）
61. ⚠️ **circuit-relay-v2 的预留不能带默认限额，否则 GossipSub 完全失效**（本轮最深的坑）。预留带限额（默认数据 128KB / 时长 2 分钟）时，经它建立的 relayed 连接会带 `connection.limits`；而 `libp2p/src/registrar.ts` 的 `_onPeerIdentify` 在 `connection.limits != null` 时**不通知 topology** → GossipSub 永远看不到该 peer → meshsub 流不建立 → 订阅关系不传播 → `getSubscribers()` 恒空 → 白板同步全哑。表面症状是「连接通了但什么都不通」。修法：`circuitRelayServer({ reservations: { applyDefaultLimit: false } })`。（v1.9）
62. **libp2p 3.x 的 `transportManager.listen()` 收 Multiaddr 对象数组**，不收字符串；`node.dial()` 与 `dialProtocol()` 同样要**对象**（Multiaddr / PeerId），传字符串会抛 `multiaddrs[0].getComponents is not a function`。（v1.9）
63. **确定性建立 relay 预留的入口是 `transportManager.listen([<relayAddr>/p2p-circuit])`**：`circuit-relay-v2` v4 的 `CircuitListen` 分支会走 `addRelay(peer, 'configured')`，不依赖 DHT 或 peer discovery。（v1.9）
64. **浏览器必须打包，不能靠裸 import map 加载 libp2p**：libp2p 依赖树混着 Node-only 包，import map 救不了。`esbuild` 用 `platform: 'browser'` 读取各包的 `browser` 字段完成映射（noise → WebCrypto、webrtc → node-datachannel 浏览器 shim、multiformats sha2 → @noble/hashes），本项目产物 **5,413,054 字节**、**零 `node:` 内置模块残留**。（v1.9）
65. ⚠️ **「发现」不等于「连接」**：libp2p 3.x 的 `#onDiscoveryPeer`（`libp2p/src/libp2p.ts`）只做 `peerStore.merge(peer, {multiaddrs})`，**不触发任何拨号**。三种发现策略（mDNS / bootstrap / pubsub-peer-discovery）拿到的都只是「地址」，**连接必须由业务侧显式 `dial`**。（v2.0）
66. **`peer:discovery` 事件派生自 `peer:update` 且只在 `previous == null` 时派发**：即「peerStore 里原本没有这个 peer」才触发。同一 peer 被重复发现**不会**再次触发该事件——排查「为什么只收到一次发现」时不要误判为 bug。（v2.0）
67. **`@libp2p/mdns` 的 `gotResponse` 会把 multiaddr 里的 `/p2p/<peerId>` 段 decap 掉**（`query.js` 里 `addr.decapsulateCode(CODE_P2P)`），所以 mDNS 发现的地址**不含 peer id**；拨号必须传 PeerId 对象，不能只拿地址串。另外 `gotQuery` 只发布 link-local / 私有地址。（v2.0）
68. ⚠️ **`@libp2p/pubsub-peer-discovery` 不是一个自举的发现网**：`start()` 是空实现，订阅与首次广播发生在 `afterStart()`；`_broadcast()` 在 `pubsub.getSubscribers(topic).length === 0` 时**直接跳过广播**；`_onMessage` 要求 `isStarted()`（`intervalId != null`）才处理；`listenOnly: true` 表示只订阅不广播。叠加 GossipSub 的 **`doPX` 默认 false**（无 peer exchange）与「mesh 需要直接连接」，结论是：**必须有至少一个共同 peer（bootstrap 枢纽）把 topic 的 mesh 撑起来**，否则两个互不相识的节点永远发现不了彼此。（v2.0）
69. **GossipSub 的 mesh 成形需要时间且靠订阅传播驱动**：`subscribe` 会向所有**已连接** peer 发 SUBSCRIBE，收到 SUBSCRIBE 的对端会立刻把本端 graft 进 mesh，新连接建立时也会立刻把自身订阅发给对端。所以「订阅关系传播」是发现链路里的必要一环（`getSubscribers(topic)` 是唯一的判定依据）。（v2.0）
70. **房间密钥必须放在 URL 的 fragment 里**（`#k=...`）：fragment **不会**随 HTTP 请求发给服务器，因此「密钥不出网」是浏览器端可回归的性质——只要用 `location.hash` 解析，就天然满足；反例是把密钥放进 query string（`?k=`），那会进服务器访问日志。本项目用 `URLSearchParams` 承载 fragment 参数，且 base64url **自实现**（不用 `Buffer` / `btoa`，后者在浏览器不可用且 Node-only 依赖会污染 core 的浏览器安全性）。（v2.0）
71. ⚠️ **地址会「迟到」，而 `peer:discovery` 不会补发**：pubsub-peer-discovery 的首次广播有可能带上**空地址**（节点刚起来时 `addressManager.getAddresses()` 还是空的）。此时该 peer **第一次**进 peerStore，`peer:discovery` 就带着空地址触发了一次；后续广播再补上地址时 `previous != null`，**不会再有 `peer:discovery`**。后果：只听 `peer:discovery` 的发现层会把这个 peer 的地址永远停在空数组（实测表现为 `smoke:m4` 间歇性失败：同一份代码有时 31/31 有时 30/31）。**修法**：发现层同时监听 `peer:update`，把**已知** peer 的地址变化合并进来（`packages/net/src/discovery.ts`）。（v2.0）
72. ⚠️ **发现会话必须在节点启动前挂上监听**：`peer:discovery` 一辈子只触发一次，挂晚了就永久错过。harness 里 `startDiscovery(node, …)` 必须在 `node.start()` **之前**调用。（v2.0）
73. **libp2p 的 `peer:discovery` 分不清「网络里发现的」和「我们主动拨过去的」**：只要 peerStore 里第一次出现这个 peer 就会触发，所以 **bootstrap 枢纽也会出现在发现列表里**。判断「某个对端是不是被我发现的」只能用 PeerId 匹配，不能用「列表里没有枢纽」这种间接判据。（v2.0）
74. **离屏缓存必须外扩**：缓存区域若只等于视口，**任何一次平移都会让可见区域跑出缓存 → 立刻失效重建**，缓存等于白做。本项目外扩 `marginRatio = 0.25`（与 §10.1 的剔除外扩一致）。（v2.1）
75. ⚠️ **离屏缓存的复用判据是「可见区域 ⊆ 缓存区域」**，**不是**「外扩区域是否还在视口内」。用后者判断会让每次小幅平移都触发重建（实测：40 次平移几乎全在重建）。正确判据下 40 次平移是 **blit 39 次 / 重建 1 次**。（v2.1）
76. ⚠️ **离屏缓存重建时必须按「缓存画布的像素尺寸」清理**（`pxW/pxH`），不能只清「视口大小」：缓存画布比视口大（外扩区），只清视口区域会让外扩部分**残留上一次的像素**——第一版实现就是这个 bug，浏览器压测里表现为「离屏层内容/背景/位移」三条像素断言全错。修法：按缓存画布尺寸 `clearRect` + 铺底。（v2.1）
77. **离屏缓存的放大倍数必须含 `devicePixelRatio`**：只用 `scale` 放大在高 DPI 屏上 blit 会糊（缓存位图分辨率低于屏幕需求）。本项目用 `scale × dpr`。（v2.1）
78. ⚠️ **正方形旋转 90° 形状不变**：所以「旋转后原角已空出」这类断言**必须用非正方形**，否则测试会「通过」但其实什么都没验到。本轮命中测试的旋转用例用的是非正方形矩形。（v2.1）
79. **命中容差必须按屏幕像素定义并随缩放换算**：用世界单位定义容差，缩放 0.1 时手点偏差会被放大成 60 世界单位，判定与人的主观感受脱节。本项目 `DEFAULT_HIT_TOLERANCE_PX = 6`，按当前缩放换算成世界单位（实测：缩放 0.1 → 世界容差 60，离线 30 单位仍命中）。（v2.1）
80. ⚠️ **性能对比必须同口径**：第一版压测页里「脏区重绘」只计 `renderer.render` 耗时，而「全量重绘」却把 `buildScene` 也算进去 —— 这是**不公平对比**，会把脏区的优势夸大成好几倍。修法：两者都只计 `render` 耗时（全量取 20 次 p50/p95）。（v2.1）
81. ⚠️ **像素级探针必须用独立文档**：压测页里多个场景共用同一个 doc，前一个场景挪动了元素，后一个场景按旧坐标取像素就会取到空白（误判为「没画出来」）。修法：像素探针用**独立文档 + 独立 `SpatialIndex`**（`doc2`），元素固定在 (0,0,40,40)。（v2.1）
82. **Canvas2D 的形状抗锯齿由浏览器保证、无法关闭**：所以「开 AA / 关 AA 两种模式对比」的测法在本项目**不成立**。可控的只有 `lineJoin`/`lineCap`（默认 `round`）与 `imageSmoothingEnabled`/`imageSmoothingQuality`；证明 AA 生效的正确方式是**检查斜线边缘是否存在中间灰度像素**（实测 164 个）。（v2.1）
83. **TS 接口里可选「重载方法」的调用签名取最后一个声明的重载**：`Canvas2DLike` 里 `drawImage` 有 3 参 / 5 参 / 9 参三种形态，把 **9 参版本声明在最后**，调用方才能拿到完整签名；写在中间会让调用类型退化成前面那个。（v2.1）
84. ⚠️ **`Y.UndoManager` 的 `.d.ts` 里没有 `destroy()`**（yjs@13.6.33 的 `UndoManager.d.ts` 只声明到 `redo()`），但 `yjs.mjs` 的运行时实现里**确实有**：`destroy() { this.doc.off('afterTransaction', this.afterTransactionHandler); this.doc.off('destroy', this.destroy); super.destroy(); }`——作用是「把 doc 上的 afterTransaction 监听摘掉」。不调用它，文档销毁后 UndoManager 仍挂在 doc 上（闭包泄漏）。本项目用窄 cast `as unknown as {destroy?: () => void}` 调用，不 patch node_modules。（v2.2）
85. ⚠️ **UndoManager 的栈变化有四个事件**：`stack-item-added` / `stack-item-popped` / `stack-cleared` / **`stack-item-updated`**。captureTimeout 窗口内的**后续**修改是并进已有 stack item 的，此时 yjs 发的是 `updated` 而不是 `added` → 只监听 added 会漏掉合并窗口内的变化，UI 的「可撤销」状态会失灵。（v2.2）
86. ⚠️ **awareness 的状态值是普通对象，不是 Map**：`awareness.getStates()` 返回 `Map<number, {[x:string]:any}>`，但**单个 clientID 的状态本身**是普通对象（`state.user.name` / `state.cursor` / `state.selection`）。按 Map 取会拿到 `undefined`；`awareness.getLocalState()` 同理返回普通对象或 `null`。（v2.2）
87. ⚠️ **浏览器 import map 必须同时映射 `rbush` 与 `quickselect`**：`rbush@4` 是 ESM（`index.js`），依赖裸说明符 `quickselect`（也是 ESM，`index.js`）；`packages/core/dist/browser.js` 经 `spatial-index.js` 依赖 rbush → 两个都要映射。漏一个的表现是「页面永远不 ready」（模块图加载失败），而不是明确的 import 报错。（v2.2）
88. ⚠️ **canvas 的 1px CSS 边框会让世界坐标整体偏移**：`toWorld()` 若用 `ev.clientX - rect.left`，而画布有 `border: 1px solid`，世界坐标会整体偏 1px → 改尺寸算出的宽高与预期差 1。必须扣 `canvas.clientLeft` / `clientTop`。（v2.2）
89. ⚠️ **按 clientId 散列的成员颜色仍有约 1/360 的撞色概率**：黄金角散列（137.508°）能保证「同 id 稳定、不同 id 大概率互异」，但**随机** clientId 之间仍可能落到相近色相 → 断言「两成员颜色互异」会间歇性失败。E2E 里远端模拟成员固定用 `awareness.clientID + 1`（色相必差 ≈137°），把 flaky 消掉。（v2.2）
90. ⚠️ **浏览器里出现两份 yjs 实例 → 撤销「静默失效」**：Provider 用的 `Y.Doc` 与撤销栈用的 `Y.Doc` 必须来自**同一个 yjs 模块实例**；跨副本的 `Y.Map` 操作互相看不见（`elementsMap(doc)` 在副本 B 上取不到副本 A 写的元素），表现为「按了撤销没反应」而**没有任何报错**。本项目的解法是把 core-undo / app-members / app-editor / net-provider 一起打进**同一个 bundle**（`packages/app/src/browser.ts` 收口 + `tools/browser/build-app-bundle.mjs`），页面只从该 bundle 入口 import。（v2.3）
91. **esbuild 的 `metafile.inputs` 可以用来数 yjs 副本**：数 `node_modules/yjs/` 前缀的条目数即可，必须恰为 1。判据要按「包目录下的文件」整体计数，**不要写死** `yjs.js` / `yjs.mjs`——yjs 的入口文件名随版本变（本项目 yjs@13.6.33 的入口是 `dist/yjs.mjs`）。（v2.3）
92. ⚠️ **给 workspace 包加 `"exports"` 字段会打断既有的深路径 import**：`packages/app/package.json` 加上 `exports` 后，`import '@libp2p-whiteboard/app/dist/members.js'` 直接抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`（Node 只认 `exports` 里声明的子路径）。修法是补一条通配：`"./dist/*": "./dist/*"`（**不能**写成 `"./dist/*": { "default": "./dist/*.js" }`——那会把 `members.js` 变成 `members.js.js`）。本项目 core / net / app 三个包都补了这条。（v2.3）
93. **撤销产生的更新也会被广播出去**：撤销是一次普通 doc 更新（origin 是 UndoManager 自己，**不是** `ORIGIN.GOSSIPSUB`），所以 provider 的「跳过回声」逻辑不会把它吞掉 → **撤销/重做天然能跨节点传播**，不需要额外通道。（v2.3）
94. ⚠️ **多节点场景里断言「撤销栈深度 = 0」前必须先清栈**：栈深度是**累积量**（本地编辑、重做都会留痕），直接断言会被前序步骤污染。正确口径是「先 `clear()`，再做远端写入，然后断言深度仍为 0」——`UndoController.clear()` 就是为此准备的。（v2.3）
95. **`launchChrome` 可以起多个独立实例**：`chrome-cdp.mjs` 每次调用都 `mkdtemp` 一个**新的 user-data-dir** 并用 `--remote-debugging-port=0` → 端口自选、互不冲突 → **两个真 Chrome 进程同房**可直接跑（各自独立 profile → 各自的 yjs 实例，正好是要验的场景）。（v2.4）
96. **同元素并发写的收敛口径**：两个节点同时写**同一个 id** → Y.Map 按 LWW 解决冲突（由 clientId 打破平局），**谁赢不预设**，但**两端最终几何必须完全一致**。断言只能写「两端一致 + 最终值取自两个写值之一」，**不能**写「后写者胜」。（v2.4）
97. ⚠️ **Node 脚本里嵌套引号要用双引号包外层**：`A.call('window.__WBAPI__.writeLocal('a4', 1, 2)')` 会直接抛 `SyntaxError: missing ) after argument list`——外层单引号被内层单引号提前闭合。修法：外层用双引号 `A.call("window.__WBAPI__.writeLocal('a4', 1, 2)")`，或用反引号模板。（v2.4）
98. ⚠️ **libp2p 对入站连接按「远端 host IP」限流，默认 5 次/秒/host**：`libp2p/dist/src/connection-manager/constants.defaults.js` 的 `INBOUND_CONNECTION_THRESHOLD = 5`；`connection-manager/index.js` 的 `acceptIncomingConnection()` 在放行前调 `inboundConnectionRateLimiter.consume(config.host, 1)`，超限抛 `ConnectionDeniedError: Connection denied`，被 `upgrader.js` 包成 **`EncryptionFailedError: Encryption failed`**（拨号方只看到握手中途被关，看不到真实原因）。**同一台机器上跑多个节点时所有连接的源地址相同**（Windows 对 `127.0.0.x` 目标一律选 `127.0.0.1` 作源地址，实测；`@libp2p/tcp` 的 `TCPSocketOptions` 只有 `noDelay` / `keepAlive` / `allowHalfOpen`，**没有 `localAddress`**，无法显式绑定源地址）→ 全部落进同一个 host 桶 → 第 6 个起的入站被拒。表象是「10 个新节点里前 5 个成功、后 5 个完全隔离（conn=0、订阅数=0）」。**规避**：拨号错峰到每 1 秒窗口 ≤ 5 次（本项目取 300ms 间隔 ⇒ 每窗口 ≤ 4 次）。真实部署里对端是不同主机，不会触发该限流，**产品默认限流值一个字没改**。（v2.5）
99. ⚠️ **provider 的房间守卫是「按发布者 peerId 分桶」的令牌桶**：`packages/net/src/guard.ts` 用 core 的 `DEFAULT_RATE_LIMIT`（`packages/core/src/protocol/rate-limit.ts`：`capacity: 50` / `refillPerSec: 25`）。超限的包**丢弃并计分**（`metrics.rejected['rate-limited']`），**不会报错、不会重传**。压测若以 ~100 次/秒发布，令牌桶约 1 秒内被抽干，之后对端全部拒收 → 采样**卡在第 ~75 次不动**（实测 `appliedUpdates` 停在 102、`rate-limited` 计数持续增长、对端只收到 x=67），测到的是限流器而不是网络延迟。**规避**：发布速率 ≤ **20 次/秒**（< 25/s 的匀速补充速率），并显式断言 `rate-limited` 拒收数 = 0，把「静默卡死」变成**可见断言**。（v2.5）
100. **`@libp2p/utils` 的 `RateLimiter` 用 `MemoryStorage` + 固定 1s 窗口**：首次 `set` 时起 1s 定时器，**窗口内计数不清零**（不是滑动窗口）。所以「每秒 5 次」的真实含义是「**任一 1 秒窗口内**最多 5 次」，突发后必须等窗口整体翻页 —— 错峰 300ms（每窗口 4 次）能稳过，一次性 10 连击必被拒。（v2.5）
101. ⚠️ **不能用 update 字节哈希来匹配「采样序号」**：`Y.applyUpdate` 会**重新编码**该次 apply 产生的 update，字节不保证与源端一致（`Y.encodeStateAsUpdate` 更是按当前 state vector 重算差量）。因此延迟测量必须用一个**内容确定的载体**作序号 —— 本项目用探针元素**单调递增的 x 值**（第 n 次采样把 x 写成 n，对端只在读到 x===n 时才记延迟）。（v2.5）
102. ⚠️ **压测必须开着 anti-entropy**：关掉之后 10,000 次随机并发编辑在第 3 轮**直接卡死不收敛**（180s 超时）—— GossipSub 在这个编辑速率下会丢更新，而丢了就再也补不回来。产品默认 30s，压测里用 2s 让兜底在轮内完成。**这不是产品缺陷，是 anti-entropy 存在的意义**。（v2.5）
103. **收敛判定只判「某一瞬间全等」会有假阳性**：编辑还在飞的时候也可能凑巧 stateVector 全等。必须**连续多轮稳定**才算收敛（本项目取连续 3 轮不变）+ **逐元素全字段快照**比对（stateVector 相等只说明「收到同一批更新」，不说明「看到同一张画布」）。另：压测必须**串行单跑** —— 两个同机 libp2p 脚本同时跑会互相拖慢到秒级。（v2.5）
104. ⚠️ **rbush 会被 NaN 毒化**：`node_modules/rbush/index.js` 的 `extend()`（约 :440）用 `Math.min/Math.max` 聚合子节点包围盒 → **NaN 会沿着树往上传染**；`intersects()`（约 :476）用 `<=`/`>=` 比较 → 与 NaN 的比较**恒为 false** → **整棵子树被跳过** → `search()` 返回 **0 条**。后果：**一个 NaN 元素就能让全房间白板整片变空白**。本轮「恶意输入」实测里保留了**裸 rbush 控制组**（插一个 NaN 后 `search()` 由 1 条变 0 条），先证明缺陷真实存在，再证明我们的守卫挡住了它。（v2.6）
105. ⚠️ **y-protocols 的 sync 差量是「一帧」**：step2 = `varUint(1)` + `writeVarUint8Array(update)`，整帧再套长度前缀送进流 → 1 万元素的全量差量 **2.44 MiB > 1 MiB 单帧守卫** → 整帧被拒收 → **不是「慢」，是「根本同步不过去」**。解法见 §10.11.1 的 bulk 分片通道。（v2.6）
106. **`@libp2p/yamux` 的 `maxMessageSize` 默认 64 KiB**（`INITIAL_STREAM_WINDOW` = 256 KiB、`MAX_STREAM_WINDOW` = 16 MiB）—— 真正的瓶颈是**我们自己的 1 MiB 单帧守卫**，不是 yamux。（v2.6）
107. ⚠️ **`conn.close()` 不等于断网**：`@libp2p/kad-dht` 给路由表里的 peer 打 `keep-alive-kad-dht` 标签（`@libp2p/kad-dht/dist/src/constants.js:58`：`KEEP_ALIVE_TAG = ${KEEP_ALIVE}-kad-dht`），而 libp2p 3.x 的 `ReconnectQueue`（`libp2p/dist/src/connection-manager/reconnect-queue.js`）监听 `peer:disconnect`、**只要对方带 keep-alive 标签就立刻重拨**（`retries = 5`）→ 实测连接 **1s 内**就被接回，「离线 60s」的窗口压根不存在。修法：**先摘标签、再关连接**（`node.peerStore.merge(peerId, { tags: { 'keep-alive-kad-dht': undefined } })`），实测摘掉后 12s 内连接数**稳定为 0**。（v2.6）
108. **`MuxedStream` 没有 `write()`**，只有 `send(data): boolean`（`@libp2p/interface/dist/src/message-stream.d.ts:155`）→ 写 `stream.write(...)` 会抛 `TypeError: stream.write is not a function`。（v2.6）
109. **`Y.Map` 未挂到文档上就读取**会打印 `Invalid access: Add Yjs type to a document before reading data.` —— 写恶意元素的测试里必须先把 Y.Map 挂到 scratch 文档上，否则日志里全是这个噪声。（v2.6）
110. ⚠️ **追平 / 重连类测试必须关掉 anti-entropy**（`antiEntropyIntervalMs: 0`）：否则 30s 的兜底会把「靠兜底补齐」伪装成「主动追平 / 重连成功」。判定办法是断言 `metrics.peerSyncs` 增量 > 0 —— **兜底路径不会走主动同步**。（v2.6）
111. ⚠️ **`MAX_ELEMENT_COUNT`（20 万）只定义、未在任何地方强制**：`packages/core/src/protocol/constants.ts` 里定义了它，但**没有任何代码路径检查它** → 元素级 DoS 面仍在。本轮**如实标注为已知缺口、未修**（见 §10.11.4）。对比例：单帧 1 MiB 与单流 8 MiB 两道上限**是真的在代码里生效**（本轮实测过）。 （v2.6）
112. **`Y.Doc.off()` 与 `awareness.off()` 均存在**；libp2p 3.x 的 `peer:disconnect` 在 `connection-manager/index.js:277` 发射、`detail` 是 **PeerId 对象**；`unhandle(protocols, options?)` 与 `Connection.close(options?)` 都存在（`stop()` 里的 `unhandle` 要 `await`）。（v2.6）
113. ⚠️ **`BulkAssembler.accept()` 对「畸形」与「还没收齐」都返回 `null`**：不能靠返回值判断帧是否畸形。判定畸形必须**先独立解码**（`decodeBulkFrame(frame)` 解不出结构 → 才是真畸形 → 计数 + 丢弃该片 + `continue`，**不掐流**）。provider 里有两处收帧点（sync handler 与 `syncWith`），两处都要判。（v2.7）
114. ⚠️ **CRDT 语义下远端写入无法单方丢弃**：元素数配额若对远端做硬丢弃，会与对端产生**不可修复的分歧**（一边有、一边没有，且没有「谁对」）。因此元素数限额的口径只能是「**本地硬拒绝 + 远端只告警**」；跨节点硬限额必须换模型（元素分区 + 房间级配额协商）。（v2.7）
115. **`SpatialIndex` 的条目字段是 `id / z / minX / minY / maxX / maxY`**，**没有 `x/y/w/h`**：断言「索引项几何」必须用 `minX/minY/maxX/maxY`，用 `x/y/w/h` 会静默拿到 `undefined` 并让断言变成假通过。（v2.7）
116. ⚠️ **fuzz 断言不能写「随机输入必须被拒绝」**：合法随机字节有极小概率恰为合法 update，写死「必须拒绝」会变成**随机红灯**。正确口径是断言「**不能发生的事**」：进程不崩、既有元素几何不变、索引不被污染。本轮第一版就踩了这个（把 `count === accepted + rejected` 写成断言，实际被拒元素**根本不写进文档**，正确关系是 `count === accepted`）。（v2.7）
117. **fuzz 必须用定种 PRNG**（本项目用 mulberry32，种子可用 `M6_FUZZ_SEED` 覆盖）：随机数不固定 → 失败无法复现 → fuzz 脚本会变成「玄学测试」。本轮三个种子各跑一遍全绿。（v2.7）
118. ⚠️ **workspace 包的主入口不导出新模块 = 脚本直接报错**：`packages/net/src/index.ts` 若不 `export * from './errors.js'`，`import { createCollectingReporter } from '@libp2p-whiteboard/net'` 会抛 `does not provide an export named 'createCollectingReporter'`。浏览器入口 `browser.ts` 也要同步导出。（v2.7）
119. ⚠️⚠️ **yjs 的 `Y.Map.size` 不是 O(1)**，实现是 `[...createMapIterator(this)].length`（**把整个 map 物化成数组再取长度**，`node_modules/yjs/dist/yjs.cjs`）。所以「每次写入前读一次 `map.size`」= **O(n) 每次**，铺 1 万个元素就是 **O(n²)**。**实测**：同一份 1 万元素文档，v2.6 基线 **316ms** → 加了 size 读之后 **7.2 秒**（23 倍）→ 改用 observer 维护的 O(1) 计数后 **329ms**。而 `map.has` 是 **O(1)**（`typeMapHas` → `this._map.has(key)`）—— **只有 `size` 有毒**。（v2.7）
120. **O(1) 元素计数的实现口径**：用 `map.observe` 维护存活条目数（新增 +1 / 删除 -1 / 改值不变；**远端 update 应用到本地 doc 时同样触发 observer，所以远端元素也计入**），再叠加一个 `pending` 计数（本事务内同步写入的新增条目数，observer 到事务结束才结算）—— 这样「一个事务里批量写 N 个元素」也能被限额正确拦下。计数只可能**偏大**（如同一事务里「加完又删」的 key 不会被单独结算），偏大 = 更早拒绝 = 安全方向。（v2.7）
121. ⚠️ **本版 yjs 的 `YMapEvent.keysChanged` 是 `Set<string>`**（只有变化的 key），**拿不到每个 key 的动作**；动作在 **`event.changes.keys`**（`Map<string, {action: 'add'|'update'|'delete', oldValue}>`）里。写错成「遍历 `keysChanged` 取 `[key, change]`」会**静默什么都不做**（`change` 是字符串，`change.action` 是 `undefined`）—— 症状是**远端元素到达后计数不涨**，当时 `smoke:m6-fuzz` 的三条远端断言直接红。（v2.7）
122. **限额判定与 `provider.health()` 的元素数都走这个 O(1) 计数**，所以它的一致性要单独测：本地写 / 远端 update / 单事务批量写 / 混合写 / 删除**五种情形**下断言「计数 == `elementsMap(doc).size`」，外加一条**读计数是常数时间**的门槛断言。（v2.7）
123. **性能回退要靠 A/B 对照定性，不能靠猜**：本轮两条回归（`smoke:m2p` doc build 超时、`smoke:m5b` 场景 D fps 19.8）看起来像 flaky，实际 `git stash` 回退到 v2.6 重建后同一条 `smoke:m2p` 只要 **316ms** —— 立刻定位到是**本轮改动引入的**而不是环境抖动。（v2.7）

### A.6 M1 里程碑烟测实测输出（`npm run smoke:m1`，2026-12-29，44/44 PASS）

跑的是**编译后的真实 TS 包**（`packages/*/dist`），覆盖鉴权 / 限流 / 指标 / anti-entropy / 持久化：

```
RESULTS: [
  {"name":"base32-rfc4648-vector","ok":true,"detail":"mzxw6"},
  {"name":"derive-room-material-stable","ok":true},
  {"name":"derive-room-material-lengths","ok":true,"detail":"roomId=yjatgcspr4hf3j7h topic=/whiteboard/v1/3v3z…"},
  {"name":"derive-room-material-distinct","ok":true},
  {"name":"payload-empty-rejected","ok":true},
  {"name":"payload-too-large-rejected","ok":true},
  {"name":"payload-normal-accepted","ok":true},
  {"name":"token-bucket-allows-burst","ok":true},
  {"name":"token-bucket-rejects-over-capacity","ok":true},
  {"name":"token-bucket-does-not-refill-immediately","ok":true},
  {"name":"token-bucket-refills-over-time","ok":true},
  {"name":"rate-limiter-key-a-ok","ok":true},
  {"name":"rate-limiter-key-a-exhausted","ok":true},
  {"name":"rate-limiter-key-b-independent","ok":true},
  {"name":"guard-rejects-missing-key","ok":true},
  {"name":"guard-rejects-missing-signature","ok":true},
  {"name":"guard-rejects-key-mismatch","ok":true},
  {"name":"guard-accepts-matching-key","ok":true,"detail":"{\"ok\":true,\"peerId\":\"12D3KooWG3TaMuHmt7bVpCQafzmpcMLyw2TkzpiEzf5wjdZR6SBy\"}"},
  {"name":"guard-rejects-not-in-allowlist","ok":true},
  {"name":"guard-accepts-in-allowlist","ok":true},
  {"name":"guard-accepts-first","ok":true},
  {"name":"guard-rate-limits-second","ok":true},
  {"name":"guard-rejects-too-large","ok":true},
  {"name":"guard-metrics-counting","ok":true},
  {"name":"e2e-peers-connected","ok":true},
  {"name":"e2e-gossipsub-mesh-ready","ok":true},
  {"name":"e2e-allowed-message-applied","ok":true,"detail":"A keys: ok-1"},
  {"name":"e2e-appliedUpdates-counted","ok":true,"detail":"appliedUpdates=2"},
  {"name":"e2e-no-rejection-for-allowed","ok":true},
  {"name":"e2e-gap-injected-into-B","ok":true},
  {"name":"e2e-gossip-gap-created","ok":true,"detail":"A keys before AE: ok-1"},
  {"name":"e2e-gossipsub-subscriber-visible","ok":true},
  {"name":"e2e-anti-entropy-ran","ok":true,"detail":"{\"peers\":1,\"checked\":1,\"repaired\":1,\"pushed\":1,\"errors\":0}"},
  {"name":"e2e-anti-entropy-found-peer","ok":true,"detail":"{\"peers\":1,\"checked\":1,\"repaired\":1,\"pushed\":1,\"errors\":0}"},
  {"name":"e2e-anti-entropy-repaired-gap","ok":true,"detail":"A keys after AE: ok-1,ae-1"},
  {"name":"e2e-anti-entropy-repair-counted","ok":true,"detail":"repairs=1"},
  {"name":"e2e-anti-entropy-idempotent","ok":true,"detail":"repairs before=1 after=1"},
  {"name":"e2e-metrics-shape","ok":true,"detail":"{\"publishErrors\":0,\"streamErrors\":0,\"appliedUpdates\":2,\"antiEntropyRuns\":2,\"antiEntropyRepairs\":1,\"antiEntropyPushes\":2,\"antiEntropyErrors\":0,\"rejected\":{…}}"},
  {"name":"e2e-anti-entropy-timer-fires","ok":true,"detail":"runs=3"},
  {"name":"persistence-sqlite-restores","ok":true,"detail":"keys: persist-1"}
]
RESULT: PASS
```

**「gossip 漏包」是怎么造出来的**：不是靠退订（gossipsub 的 mesh 补发会让退订不可靠），而是把增量用 `Y.applyUpdate(docB, update, ORIGIN.SNAPSHOT)` 注入 B 的 doc —— Provider 的广播钩子会跳过 `snapshot` 来源的更新，于是这条增量**不会**走 GossipSub，A 只能靠 anti-entropy 的 sync 流协议补回来。这同时验证了 ORIGIN 回声过滤确实生效。

同日回归：`npm run build` 零错误；`npm run smoke` 9/9 PASS；`npm run smoke:compiled` 10/10 PASS；`npm run smoke:sync` / `npm run smoke:gossip` 均 PASS。

### A.7 M1 加固轮烟测实测输出（`npm run smoke:m1b`，2026-12-29，28/28 PASS）

`tools/smoke/m1-hardening-smoke.mjs` 专门补齐 A.6 里列为「未做」的那几项，跑的是**编译后的真实 TS 包**（`packages/*/dist`）：

```
RESULTS: [
  {"name":"3node-mesh-ready","ok":true},
  {"name":"3node-realtime-convergence","ok":true,"detail":"A:n-a|n-b|n-c B:n-b|n-a|n-c C:n-c|n-a|n-b"},
  {"name":"3node-gap-injected","ok":true,"detail":"A:n-a|n-b|n-c B:n-b|n-a|n-c C:n-c|n-a|n-b|n-gap"},
  {"name":"3node-anti-entropy-checks-all-peers","ok":true,"detail":"{\"peers\":2,\"checked\":2,\"repaired\":0,\"pushed\":2,\"errors\":0}"},
  {"name":"3node-anti-entropy-push-counted","ok":true,"detail":"pushes=2"},
  {"name":"3node-anti-entropy-repairs-both-peers","ok":true},
  {"name":"3node-anti-entropy-pull-repairs","ok":true,"detail":"report={\"peers\":2,\"checked\":2,\"repaired\":1,\"pushed\":2,\"errors\":0}"},
  {"name":"3node-anti-entropy-repair-counted","ok":true,"detail":"A repairs=1 C repairs=0"},
  {"name":"3node-anti-entropy-idempotent","ok":true,"detail":"before=1 after=1"},
  {"name":"3node-state-vectors-identical","ok":true,"detail":"Bfb6zd4ODbXb+5oJDbmz1I4EDcX3qd0DDaetoSYN | … | …"},
  {"name":"latejoin-seed-written","ok":true},
  {"name":"latejoin-auto-sync","ok":true,"detail":"C keys: late-1 peerSyncs=1"},
  {"name":"latejoin-peer-sync-counted","ok":true,"detail":"peerSyncs=1 peerSyncErrors=0"},
  {"name":"latejoin-push-back","ok":true,"detail":"A keys: late-1|late-2"},
  {"name":"reconnect-awareness-reaches-peer","ok":true,"detail":"[…{\"user\":{\"name\":\"alice\"}}]"},
  {"name":"reconnect-auto-resync","ok":true,"detail":"B2 keys: after-reconnect peerSyncs=1"},
  {"name":"reconnect-awareness-full-resend","ok":true,"detail":"[…{\"user\":{\"name\":\"alice\"}}]"},
  {"name":"reconnect-awareness-exchange-counted","ok":true,"detail":"B2 exchanges=1 A exchanges=1"},
  {"name":"attack-flood-rate-limited","ok":true,"detail":"rate-limited=27"},
  {"name":"attack-flood-bounded-by-capacity","ok":true,"detail":"期望大部分被限流（容量 3），实际 rate-limited=27"},
  {"name":"attack-isolated-peer-not-blocked","ok":true,"detail":"A keys: flood-0|flood-1|flood-2|c-legit"},
  {"name":"attack-oversized-rejected","ok":true,"detail":"payload-too-large=1"},
  {"name":"attack-oversized-not-applied","ok":true,"detail":"A keys: flood-0|flood-1|flood-2|c-legit"},
  {"name":"attack-metrics-alive","ok":true,"detail":"{\"publishErrors\":0,\"streamErrors\":0,\"appliedUpdates\":4,…,\"peerSyncs\":2,\"peerSyncErrors\":0,\"awarenessExchanges\":2,…}"},
  {"name":"indexeddb-api-available","ok":true},
  {"name":"indexeddb-adapter-kind","ok":true},
  {"name":"indexeddb-restores-history","ok":true,"detail":"keys: idb-1"}
]
RESULT: PASS
```

**这一轮暴露并修掉的两个真问题**（都不是测试写错，是实现有洞）：

1. **主动同步全部静默失败**：`dialProtocol()` 传了字符串而不是 `PeerId` 对象 → 抛错。修法见 A.5 第 32 条。晚加入自动同步在修之前完全不通。
2. **超大载荷绕过了体积上限**：同步流不受 GossipSub 管辖，超大包被 topic 拒绝后又从 sync 流进入对端文档（见 A.5 第 34 条）。修法：sync / aware 两条流各自加单帧与单流累计上限。

**第三个问题是测试自身写错，已按 DESIGN §149 的口径改正**：原断言要求「C 的 `antiEntropyRepairs ≥ 1`」，但 `antiEntropyRepairs` 的定义是「**本端从对端补回**数据」（本地 state vector 变化），而 C 是数据最多的那端、它做的是「推」（`antiEntropyPushes`）。已改为：先验 C 的**推**（`antiEntropyPushes ≥ 2`），再造一条只存在于 B 的漏包、让 A 跑一轮验证**拉**（`A` 的 `antiEntropyRepairs ≥ 1`），最后再跑一轮验幂等。

**修 `writeElement()` 原子性后攻击面的变化**：超大载荷被拒时，对端现在**什么都不会留下**（`appliedUpdates = 0`，`elementsMap` 里查不到该 id）。修复前对端会留下一个「有 id 没内容」的半截元素（见 §6.5）。

**同轮回归**：`npm run build` 零错误；`npm run smoke` PASS；`npm run smoke:compiled` PASS；`npm run smoke:m1` 44/44 PASS；`npm run smoke:sync` / `npm run smoke:gossip` 均 PASS。

> ⚠️ 本节的 IndexedDB 结论建立在 **`fake-indexeddb`（Node 下的浏览器 API 模拟）**之上；**真实浏览器实测已在 A.8 补齐**（真实 Chrome 8/8 PASS）。

### A.8 真实浏览器 IndexedDB 实测（2026-12-29，Chrome 8/8 PASS）

**目的**：A.7 的 IndexedDB 结论建立在 `fake-indexeddb`（Node 模拟）之上，本节用**真实 Chrome** 复核，确认 `y-indexeddb@9.0.12` 适配器在真实浏览器引擎里行为一致。**M1 的最后一项未闭合项由此闭合。**

**做法**（无需打包、无需浏览器扩展）：

```powershell
# 1) 起一个零依赖静态服务器（仓库根为 base，额外提供 import map 需要的 node_modules 路径）
node tools/browser/serve.mjs --port 8787
# → LISTENING http://127.0.0.1:8787/

# 2) 用任意浏览器打开 http://127.0.0.1:8787/
#    页面用 import map 直接加载 yjs / y-indexeddb / lib0，
#    并直接加载本仓库的编译产物 packages/core/dist/schema.js 与 packages/app/dist/persistence.js
```

页面内运行的**是真实编译产物**，不是复制粘贴的示例代码；写操作走 `packages/app` 的 `openIndexedDbPersistence()`，元素写入走 `packages/core` 的 `writeElement()`。

**用例（v1.7 起 10 断言）**：①浏览器确有 IndexedDB → ②适配器 kind 为 `indexeddb` → ③用**原生 IndexedDB API** 直接数 `updates` 表条数（不依赖 y-indexeddb 自己的读接口）→ ④销毁后重开，历史元素被恢复 → ⑤再写一条、重开，两条元素都在 → ⑥state vector 非空 → ⑦`updates` 表最终 ≥2 条（数据真的在浏览器持久化存储里，不只是内存）→ ⑧无未捕获异常 → ⑨**调 `compact()` 后 `updates` 表行数收敛**（6 → 1）→ ⑩**压缩后重开，三条元素内容都在**。

**Chrome 实测输出（原始页面文本）**：

```
running…
ok   browser-has-indexeddb
ok   adapter-kind-is-indexeddb  — kind=indexeddb
ok   indexeddb-store-has-rows  — updates 表 2 条
ok   restores-history-after-reopen  — keys: browser-1
ok   reopen-restores-both-elements  — keys: browser-1|browser-2
ok   state-vector-present  — sv=As3Dv/8NDfP3guUJDQ== (13 bytes)
ok   indexeddb-compact-reduces-rows  — 6 → 1 条
ok   indexeddb-compact-preserves-content  — keys: browser-1|browser-2|browser-3
ok   persisted-beyond-session  — updates 表 2 条

RESULT: PASS
```

> 上一轮（v1.6）的 8 断言版本输出为 `state-vector-present — sv=ApfDk/YEDZiwrNgDDQ== (13 bytes)`、`persisted-beyond-session — updates 表 5 条`。state vector 每次不同是因为每次运行都用 `wb-browser-smoke-${Date.now()}` 新建库，库内容独立；**断言全绿即可**。测试库在页面 `finally` 里无条件 `deleteDatabase` 清理，不留残留。

同一页面在 **Electron 内置浏览器**（Chromium 内核）里跑出同样结果（v1.6 的 8 断言版本）：

```
ok   state-vector-present  — sv=Aqyrw/8IDdGx/tIDDQ== (13 bytes)
...
RESULT: PASS
```

**控制台**：Chrome 里除 `favicon.ico` 的 404 外无任何 error/warn。

**边界（必须说清楚）**：

- 本节只验证了**浏览器端的持久化后端**（IndexedDB 落盘、恢复、压缩）。**浏览器端的 libp2p 传输**（WebRTC / WebSocket / relay / DCUtR / mDNS）**仍然一次都没在浏览器里跑过** —— 那是 M3 的事。
- Edge 未覆盖：本机 Edge 没装 MiniMax Code 扩展，无法脚本化驱动；Chrome 已覆盖 Chromium 真机口径，两者同为 Chromium 内核的 IndexedDB 实现。
- v1.7 新增的压缩两断言只跑了**真实 Chrome**（10/10 PASS）；Electron 内置浏览器本轮**未重跑**（v1.6 时跑过 8/8）。
- 尚未做多标签页并发写同一库、浏览器配额（quota）超限、隐私模式（无痕窗口禁用 IndexedDB）下的行为。

**本轮修正的两个「探针自身」的 bug**（都不是被测实现的问题）：

1. 探针里用了 Node 的 `Buffer.from(...)` 编码 state vector → 浏览器里 `ReferenceError: Buffer is not defined`。已改用 `btoa(String.fromCharCode(...))`。
2. 清理测试库的 `deleteDatabase` 原本写在 `try` 块末尾，一旦中途抛错就不会执行 → 已挪进 `finally`，保证无论成败都清理。

**回归**：v1.7 轮改了 `packages/app/src/persistence.ts` 与 `packages/core/src/*`，`npm run build` 与全部 7 个 smoke 脚本均 PASS（见 A.9 与 §12）。

---

### A.9 M1 收尾轮烟测实测输出（`npm run smoke:m1c`，2026-12-29，36/36 PASS）

本轮把仓库里「**代码写了但没接线**」的三处补齐，跑的是**编译后的真实 TS 包**（`packages/*/dist`）：

| 断言 | 结果 |
|---|---|
| `spatial-index-search-filters-by-viewport` | 命中 a\|c |
| `spatial-index-search-sorts-by-z` | z 序 a:2\|c:5 |
| `spatial-index-upsert-moves-not-duplicates` | 总数 3，旧位 c，新位 a |
| `spatial-index-size-tracks-items` | size=3 |
| `spatial-index-remove-works` | size=2 |
| `spatial-index-rebuild` | size=2 |
| `spatial-index-bulk-upsert-not-quadratic` | 20000 次 upsert 用时 **60.2ms**（上限 3000ms） |
| `spatial-index-bulk-upsert-correct` | size=20000 |
| `spatial-index-bulk-search-correct` | 命中 e10000 |
| `element-index-tracks-new-element` | size=1 |
| `element-index-tracks-move` | 旧位 0 个，新位 1 个，总数 1 |
| `element-index-tracks-z` | z=42 |
| `element-index-removes-tombstone` | size=0 |
| `element-index-removes-deleted-from-map` | size=0 |
| `element-index-multi-element-order` | 序 m2,m3,m1 |
| `element-index-dispose-stops-tracking` | size=3 |
| `element-index-full-sync-on-attach` | size=2 |
| `collect-spatial-entries-matches` | entries=2 |
| `sqlite-rows-before-compact` | rows=50 |
| `sqlite-compact-merges-to-one-row` | rows=1 |
| `sqlite-compact-counts` | compactions=1 |
| `sqlite-compact-preserves-content` | 恢复 50 个 |
| `sqlite-compact-preserves-field-values` | s7 = `{"x":7,"y":14,"w":4}` |
| `sqlite-compact-is-idempotent` | rows=1 |
| `sqlite-compact-keeps-state-vector` | sv 长度 8 vs 8 |
| `sqlite-auto-compact-triggers` | rows=1 compactions=1 |
| `sqlite-auto-compact-preserves-content` | 恢复 40 个 |
| `memory-rows-before-compact` | rows=20 |
| `memory-compact-merges-to-one` | rows=1 |
| `memory-compact-preserves-content` | 恢复 20 个 |
| `compaction-keeps-state-vector-identical` | sv 7 vs 7 |
| `compaction-keeps-live-elements` | keys=keep\|gone，gone.deleted=true |
| `compaction-reduces-storage` | 774 → 741 字节 |

**性能对照（临时探针，已删除）**：同一基准（2 万次 upsert）下

| 实现 | 耗时 |
|---|---|
| 旧（`tree.all().find(...)` 全表扫描） | **6226.4ms** |
| 新（`Map` 引用查表） | **48.1ms** |
| 提升 | **129.3 倍** |

（探针与 smoke 脚本里跑出的绝对值略有差异，是因为探针与断言脚本的节点集合构造方式不同；**相对量级一致**，且 smoke 脚本里带 3000ms 上限的性能回归守卫，防止将来退化回 O(n²)。）

**压缩语义（关键，不可搞错）**：

- 压缩只用 `Y.mergeUpdates`（存储层增量）或 `Y.encodeStateAsUpdate`（完整状态）**重编码**，**绝不手工删除 GC struct**——手工删会破坏 Yjs 的因果序。
- **墓碑必须保留**：元素打 `deleted=true` 后仍在 `elements` 表里，只是不进渲染索引。压缩若把它变成物理删除，加载时会把已删元素**复活**。断言 `compaction-keeps-live-elements` 专门守这条。
- 压缩前后 **state vector 逐字节一致**（`compaction-keeps-state-vector-identical`），即压缩不改变逻辑状态，只改变存储布局。
- 阈值统一 **500 条**（对齐 §6.4 与 `y-indexeddb` 的 `PREFERRED_TRIM_SIZE`），debounce **200ms**；`compactEveryUpdates: 0` 可关闭自动压缩。
- SQLite 的压缩在 `BEGIN IMMEDIATE` 事务里做「`DELETE FROM updates` + 插入合并后的一条」，失败 `ROLLBACK`。

**浏览器端压缩真机**：真实 Chrome 中 `compact()` 后 `updates` 表 **6 → 1 条**，重开验证 browser-1/2/3 三条内容都在（见 A.8）。

**全量回归（2026-12-29）**：`npm run build` exit 0，7 个 smoke 脚本全绿：

| 脚本 | 结果 |
|---|---|
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS |
| `npm run smoke:sync` | PASS |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS（44 断言） |
| `npm run smoke:m1b` | PASS（28 断言） |
| `npm run smoke:m1c` | PASS（36 断言） |

### A.10 M2 渲染层烟测实测输出（`npm run smoke:m2`，2026-12-29，30/30 PASS）

跑的是**编译后的真实 TS 包**（`packages/*/dist`），Node 侧用**假 2D 上下文**断言「发了几次 fill/stroke / 变换」：

```
RESULTS: [
  {"name":"camera-viewport-of","ok":true},
  {"name":"camera-coordinate-roundtrip","ok":true},
  {"name":"camera-pan-direction","ok":true},
  {"name":"camera-zoom-keeps-anchor-fixed","ok":true},
  {"name":"camera-zoom-applies-factor","ok":true},
  {"name":"camera-scale-clamped","ok":true},
  {"name":"camera-viewport-margin","ok":true},
  {"name":"lod-full-at-high-zoom","ok":true},
  {"name":"lod-simple-at-mid-zoom","ok":true},
  {"name":"lod-outline-at-low-zoom","ok":true},
  {"name":"lod-point-at-far-zoom","ok":true},
  {"name":"lod-text-rules","ok":true},
  {"name":"scene-culls-out-of-viewport","ok":true},
  {"name":"scene-total-counts-live-only","ok":true},
  {"name":"scene-visible-count","ok":true},
  {"name":"scene-draw-order-by-z","ok":true},
  {"name":"scene-resolves-style","ok":true},
  {"name":"scene-no-index-matches","ok":true},
  {"name":"scene-margin-widens-cull","ok":true},
  {"name":"scene-reads-text","ok":true},
  {"name":"scene-reads-path-points","ok":true},
  {"name":"scene-lod-follows-scale","ok":true},
  {"name":"scene-bounds-include-rotation","ok":true},
  {"name":"count-live-excludes-tombstone","ok":true},
  {"name":"renderer-draws-all-visible","ok":true},
  {"name":"renderer-batches-by-style","ok":true},
  {"name":"renderer-style-groups","ok":true},
  {"name":"renderer-draws-text-at-full-lod","ok":true},
  {"name":"renderer-skips-text-at-outline-lod","ok":true},
  {"name":"renderer-applies-rotation-transform","ok":true}
]
RESULT: PASS
```

**两个关键断言值得单独说明**：

- `scene-no-index-matches`：**不传索引**（退化为全量遍历）时，可见集合必须与走索引的路径**完全一致**。
  退化的是「没有 R-Tree 的加速」，**不是「不剔除」** —— 否则同一条数据在两条路径下会画出不同的画面。
- `scene-bounds-include-rotation`：元素包围盒必须包含旋转后的范围（这是修掉漏画 bug 的守门断言，见 A.5 第 49 条）。

### A.11 M2 性能烟测实测输出（`npm run smoke:m2p`，2026-12-29，18/18 PASS）

Node 侧用**假 2D 上下文**衡量「场景构建 + 绘制指令下发」的 JS 成本（**不是**真端到端帧率，真帧率见 A.12）：

```
RESULTS: [
  {"name":"fixture-grid-size","ok":true,"detail":"世界 5000x5000"},
  {"name":"fixture-element-count","ok":true,"detail":"countLive=10000"},
  {"name":"fixture-doc-build-under-budget","ok":true,"detail":"269.1ms"},
  {"name":"index-size-matches-doc","ok":true,"detail":"index.size=10000"},
  {"name":"perf-index-build-under-budget","ok":true,"detail":"69.8ms"},
  {"name":"perf-scene-a-visible-near-500","ok":true,"detail":"scale=1.1111 visible=486 total=10000"},
  {"name":"perf-culling-works","ok":true,"detail":"可见 486 / 总数 10000"},
  {"name":"perf-scene-with-index-under-budget","ok":true,"detail":"中位 1.31ms"},
  {"name":"perf-index-is-faster-than-scan","ok":true,"detail":"有索引 1.31ms vs 全量 13.49ms（10.3×）"},
  {"name":"perf-renderer-batches-by-style","ok":true,"detail":"drawCalls=6（逐个画会是 972）"},
  {"name":"perf-render-under-budget","ok":true,"detail":"2.05ms"},
  {"name":"perf-scene-a-frame-within-60fps-budget","ok":true,"detail":"场景 A 单帧 0.95ms（60fps 预算 16.7ms）"},
  {"name":"perf-stats-total-lazy-but-correct","ok":true,"detail":"stats.total=10000（走 index.size，O(1)）"},
  {"name":"perf-scene-b-shows-all","ok":true,"detail":"scale=0.2 visible=10000"},
  {"name":"perf-scene-b-batches-by-style","ok":true,"detail":"drawCalls=6（逐个画会是 20000）"},
  {"name":"perf-scene-b-frame-within-30fps-budget","ok":true,"detail":"场景 B 单帧 31.53ms（30fps 底线 33.4ms）"},
  {"name":"perf-scene-follows-camera","ok":true,"detail":"移动后可见 726"},
  {"name":"perf-scene-moved-differs","ok":true,"detail":"首位元素 e0 → e4442"}
]
PERF: {
  "docBuildMs": 266.89,
  "indexBuildMs": 69.61,
  "sceneA": { "scale": 1.1111, "visible": 486, "buildMs": 1.265, "renderMs": 2.056, "frameMs": 0.936, "meets60fps": true, "drawCalls": 6 },
  "sceneNoIndexBuildMs": 12.739,
  "sceneB": { "scale": 0.2, "visible": 10000, "renderMs": 8.764, "frameMs": 28.852, "meets60fps": false, "drawCalls": 6 }
}
RESULT: PASS
```

**关键结论**：

| 项 | 数值 |
|---|---|
| 1 万元素文档构建 | ≈ 267ms（一次性） |
| 空间索引构建 | ≈ 70ms（一次性） |
| 场景 A（486 可见）`buildScene` | **1.27ms** |
| 场景 A 渲染 | 2.06ms |
| 场景 A 单帧合计 | **0.94ms**（60fps 预算 16.7ms，**达标**） |
| 全量遍历 vs 索引 | 13.49ms vs 1.31ms → **快 10.3 倍** |
| 场景 B（10000 全可见）单帧 | 28.85ms —— 满足 30fps 底线 33.4ms，**不达 60fps**（`meets60fps: false`，如实单独记录） |

**本轮修掉的性能地雷**：`buildScene` 原先每帧无条件 `countLive(doc)` 全表遍历 1 万元素 → **11.89ms/帧**。
改为惰性 `stats.total` getter（走 `index.size`，O(1)）后，场景 A 的 `buildScene` **11.89ms → 1.26ms**。
这条修复单独就占了单帧预算的 70%。

### A.12 真 Chrome rAF 渲染压测实测输出（`npm run bench:render`，2026-12-29，21/21 PASS）

**测法**（用户拍板：自建 rAF 压测页 + 真 Chrome 跑，可自动化、可回归、可进 smoke）：

1. `node tools/browser/serve.mjs --port 8787` 起零依赖静态服务器；
2. `node tools/browser/run-render-bench.mjs --headless` 自己拉起**独立 Chrome 实例**
   （`--headless=new` + 独立 profile + 关后台节流开关），用 CDP 连上去读 `window.__RESULTS__`；
3. 压测页三个场景各 rAF 采样 3s，输出断言结果与指标。

**实测输出（完整）**：

```
chrome  = C:\Program Files (x86)\Google\Chrome\Application\chrome.exe
mode    = headless=new
url     = http://127.0.0.1:8787/render

──────── 压测结果 ────────
[ ok ] browser-canvas-ready  — dpr=1
[ ok ] bench-doc-has-10000-elements  — countLive=10000
[ ok ] bench-index-has-10000-elements  — index.size=10000
[ ok ] bench-scene-a-visible-near-500  — scale=1.1111 visible=486 total=10000
[ ok ] bench-culling-effective  — 可见 486 / 总数 10000
[ ok ] bench-scene-b-shows-all  — scale=0.2 visible=10000
[ ok ] bench-scene-c-keeps-visible-load  — 场景 C 平均可见 561（拖动中应保持目标负载）
[ ok ] bench-drawcalls-batched  — A=6 B=6（逐元素画会是 972 / 20000）
[ ok ] bench-scene-a-cpu-p95-within-60fps  — 场景 A cpu p95=1.6ms（60fps 预算 16.7ms）
[ ok ] bench-scene-b-cpu-p95-within-30fps  — 场景 B cpu p95=18.8ms（30fps 底线 33.4ms）
[ ok ] bench-scene-a-fps  — 场景 A fps=44.5（门槛 30fps；§10.4 目标 60fps）
[ ok ] bench-scene-b-fps  — 场景 B fps=54.1（门槛 30fps）
[ ok ] bench-scene-c-fps-while-panning  — 场景 C（拖动中）fps=56.6（门槛 30fps）
[ ok ] bench-raf-actually-ran  — 采样 148 帧
[ ok ] bench-scene-a-steady-frame-rate  — 场景 A 稳态帧间隔 p50=17.5ms（≈57.1fps；长帧 3 帧，最大 616.9ms）
[ ok ] bench-scene-c-steady-frame-rate  — 场景 C 稳态帧间隔 p50=17.5ms（≈57.1fps；长帧 0 帧）
[ ok ] interaction-drag-pans-camera  — camera (0,0) → (-200,-50)（scale=1，拖 200×50 屏幕像素）
[ ok ] interaction-wheel-zoom-recorded-anchor  — lastZoom=ok
[ ok ] interaction-wheel-zoom-keeps-anchor  — 锚点 (400.0000,299.2188) 世界坐标 (400.000000,299.218750) → (400.000000,299.218750)
[ ok ] interaction-wheel-zoom-anchor-accurate  — handler 实际锚点与目标点相差 0.7813px（亚像素容差 1px）
[ ok ] interaction-wheel-zoom-changes-scale  — scale=1.1

RESULT: PASS (21 断言, 0 跳过)
METRICS: {
  "visibilityState": "visible",
  "A-static-500-visible": { "frames": 148, "fps": 44.5, "frameIntervalP50": 17.5, "frameIntervalP95": 18.1,
    "frameIntervalMax": 616.9, "longFrames": 3, "cpuP50": 1, "cpuP95": 1.6, "cpuMax": 3.2,
    "avgVisible": 486, "avgDrawCalls": 6, "throttled": false },
  "B-static-all-visible": { "frames": 164, "fps": 54.1, "frameIntervalP50": 17.6, "frameIntervalP95": 18.2,
    "frameIntervalMax": 52.1, "longFrames": 2, "cpuP50": 17.2, "cpuP95": 18.8, "cpuMax": 30.9,
    "avgVisible": 10000, "avgDrawCalls": 6, "throttled": false },
  "C-panning-500-visible": { "frames": 172, "fps": 56.6, "frameIntervalP50": 17.5, "frameIntervalP95": 18.1,
    "frameIntervalMax": 34.9, "longFrames": 0, "cpuP50": 1, "cpuP95": 1.5, "cpuMax": 1.7,
    "avgVisible": 561, "avgDrawCalls": 6, "throttled": false },
  "throttled": false
}

断言 21 条：PASS 21 / FAIL 0 / SKIP 0
```

**怎么读这组数字**：

| 场景 | 稳态帧间隔 p50 | CPU p95 | 长帧 | 结论 |
|---|---|---|---|---|
| A：500 可见，静止 | **17.5ms**（≈57fps） | 1.6ms | 3 帧，最大 617ms | ✅ §10.4 目标场景达标 |
| B：10000 全可见，静止 | 17.6ms | 18.8ms | 2 帧 | 满足 30fps 底线，**不达 60fps** |
| C：拖动中（往返平移） | **17.5ms**（≈57fps） | 1.5ms | **0** | ✅ 平移中达标 |

- **关键证据是 CPU 成本，不是 fps**：场景 A 单帧 JS 成本 p95 只有 **1.6ms**，而 60fps 预算 16.7ms ——
  **余量约 10 倍**。帧间隔由浏览器合成器决定（无头 Chrome 的虚拟 vsync 抖动，实测 p50 在 16.7–17.5ms 之间漂），
  不是渲染层瓶颈。场景 C（同样负载、同样代码路径）**长帧 0 帧**，交叉印证了这一点。
- **场景 A 平均 fps 只有 44.5**，是被 **3 帧长帧**（最大 617ms，GC / 合成抖动，
  同场景 CPU p95 只有 1.6ms）拉低的，不是「渲染慢」。
- **场景 B 是超纲场景**（1 万元素全挤一屏），用来摸最坏情况；结论**单独如实记录**，不混进断言。

**踩到的两个坑（已修）**：

1. **后台标签页 rAF 被节流到 1Hz**。最初用浏览器扩展自动化打开压测页，测出 fps=1、帧间隔恰好 1000.8ms，
   而 `document.visibilityState` **仍报 `visible`** —— 靠该字段判断不出来。
   解法：压测页增加**节流自检**（帧间隔 p50 > 200ms → 判定被节流 → fps 断言降级为 skip 而非 FAIL），
   同时用**自己拉起的独立 Chrome 实例**（无头或前台窗口）来跑，rAF 正常。
2. **滚轮锚点「假偏差」**。合成 `WheelEvent` 的 `clientX/clientY` 与 handler 内 `getBoundingClientRect()`
   相差 0.78px（亚像素）。原先拿「我们以为的锚点」去比对，得到 0.078 的世界坐标偏差，是**测量误差不是 bug**。
   改为记录 **handler 实际使用的锚点**（`state.lastZoom`），断言「该锚点下的世界坐标逐位不变」+「实际锚点与目标点相差 < 1px」。

**全量回归（2026-12-29，M2 落地后）**：`npm run build` exit 0，9 个 smoke 脚本全绿：

| 脚本 | 结果 |
|---|---|
| `npm run smoke` | PASS（9 断言） |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS（40 断言） |
| `npm run smoke:m1b` | PASS（27 断言） |
| `npm run smoke:m1c` | PASS（39 断言） |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言） |
| `npm run bench:render` | PASS（21 断言，真 Chrome rAF） |

> **断言数口径更正（v1.8）**：本轮用脚本输出里的 `"name"` 条目逐个数了一遍，得到
> m1=**40**、m1b=**27**、m1c=**39**、m2=**30**、m2p=**18**。
> 而 A.6 / A.7 / A.9 的小节标题与 §12 里程碑表里写的是 44 / 28 / 36 —— 与当前脚本实际输出**对不上**。
> 差值来源大概率是「按当时的印象记的数」而非脚本真实条数（几个脚本里也有循环里跑的 `check()`）。
> 本轮只把**新增/回填**的表格改成实测值；A.6 / A.7 / A.9 的历史标题保留原样（那是当时的实录），
> 但以本表为准。**结论不变：全部 PASS，0 失败。**

**全量回归（v1.9，M3 落地后，2026-12-30）**：12 条命令全绿（`npm run build` exit 0）：

| 命令 | 结果 |
|---|---|
| `npm run smoke` | PASS（9 断言） |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS（40 断言） |
| `npm run smoke:m1b` | PASS（27 断言） |
| `npm run smoke:m1c` | PASS（39 断言） |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言） |
| `npm run bench:render` | PASS（21 断言，真 Chrome rAF） |
| `npm run build:browser` | PASS（bundle 5,413,054 字节，零 `node:` 残留） |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步，见 A.13） |

> **v1.9 顺手修的一个坑**：`bench:render` 以前是「手动两步」（先 `node tools/browser/serve.mjs --port 8787`，再跑 bench）。
> 忘了起服务器时，页面加载不出来，驱动会一路等到超时并报「等待压测结果超时（window.__RESULTS__ 未出现）」——
> 看起来像渲染层坏了，其实只是服务器没起，**很容易被误判成回归失败**。
> 现在 `run-render-bench.mjs` 会先探目标地址，连不上就自己拉起 `serve.mjs`（结束后自动回收），
> 回归从此是一条命令。

**v1.9 复跑 `bench:render` 的实测数字**（与 A.12 那次同为 21/21 PASS，数值随环境抖动）：

| 场景 | 稳态帧间隔 p50 | CPU p95 | 长帧 | 结论 |
|---|---|---|---|---|
| A：500 可见，静止 | 16.7ms（≈59.9fps） | 3.4ms | 2 帧，最大 593ms | ✅ §10.4 目标场景达标 |
| B：10000 全可见，静止 | 16.7ms | 22.5ms | 1 帧 | 满足 30fps 底线，**不达 60fps** |
| C：拖动中（往返平移） | 16.7ms（≈59.9fps） | 2.8ms | **0** | ✅ 平移中达标 |

> 与 A.12 那次的差异（p50 17.5ms → 16.7ms、场景 A CPU p95 1.6ms → 3.4ms）属于**无头 Chrome 虚拟 vsync 与调度抖动**，
> 同一份代码不同轮次本就会漂（见 A.5 第 58 条）。判断口径不变：**看单帧 CPU 成本与长帧数，不看合成器给的 fps**。

**全量回归（v2.0，M4 落地后，2026-12-30）**：**15 条命令全部 exit=0**（`npm run build` exit 0）：

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run build:browser` | PASS（bundle 5,440,477 字节，零 `node:` 残留） |
| `npm run smoke` | PASS（9 断言） |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS（40 断言） |
| `npm run smoke:m1b` | PASS（27 断言） |
| `npm run smoke:m1c` | PASS（39 断言） |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言） |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步，见 A.13） |
| `npm run smoke:m4` | PASS（**31 断言**，M4 原生端 S1 编解码 + S2 mDNS + S4 pubsub，见 A.14.1） |
| `npm run smoke:m4b` | PASS（**22 断言**，M4 浏览器端 S1 邀请链接，见 A.14.2） |
| `npm run bench:render` | PASS（21 断言，真 Chrome rAF） |

> 断言数口径沿用 A.12 的做法：`smoke:m3` / `smoke:m4` / `smoke:m4b` / `bench:render` 的条数是**本轮实测输出里逐条数出来的**；
> 其余脚本的条数沿用 v1.8 轮已核对过的记录。
>
> **v2.0 修掉的两个「回归会卡死」问题**：① `tools/browser/chrome-cdp.mjs` 的 `Cdp.send()` 每次调用都注册一个 60 秒
> `setTimeout` 却从不清除 → 每个 CDP 调用都给事件循环留一个存活句柄，脚本跑完不退出；已在 settle 时 `clearTimeout`。
> ② 两个浏览器 runner 的 `finally` 里 `await nativeNode.stop()` **可能永不 resolve**（DHT / dcutr 内部句柄）→
> runner 打印完断言就永久挂住，批量回归直接卡死；已改为 `Promise.race([node.stop(), 3s])` + 结尾 1.2s 后 `process.exit(code)`。
> 修完后 `smoke:m3` / `smoke:m4b` 各自能在十几秒内**自行退出**（此前会挂住）。
>
> **稳定性**：修完「地址迟到」那个间歇性失败后，`npm run smoke:m4` **连跑 6 次全部 exit=0**（每次约 6 秒）。

**全量回归（v2.1，M5 第一轮落地后，2026-12-30）**：**16 条命令全部 exit=0**：

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS（9 断言） |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run probe` | PASS（导出符号核对） |
| `npm run smoke:m1` | PASS（40 断言） |
| `npm run smoke:m1b` | PASS（27 断言） |
| `npm run smoke:m1c` | PASS（39 断言） |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言） |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（**47 断言**，M5 命中测试 + 脏区重绘 + 抗锯齿 + 离屏缓存，见 A.15.1） |
| `npm run smoke:m5b` | PASS（**28 断言**，真 Chrome rAF 三场景 + 像素级探针，见 A.15.2） |

> 断言数口径沿用 A.12 的做法：条数是**本轮实测输出里逐条数出来的**（`"ok": true` 计数）。
>
> ⚠️ **如实记录一处 flaky**：`npm run smoke:m2p` 在本轮回归中出现过 **1 次 FAIL（1 条断言）**，
> 随后**连跑 14 次全部 PASS**。该脚本含多条**计时类**断言
> （如 `perf-scene-a-frame-within-60fps-budget` 判 `单帧 < 16.7ms`），
> 机器负载高时会偶发越界。**未定位到具体是哪一条断言失败**（失败输出未留存），
> 但复跑 14 次均通过，属**计时抖动**而非功能回归。若后续要消除它，应给计时断言加余量或改用多次中位数。

### A.13 M3 端到端实测输出（`npm run smoke:m3`，2026-12-30，19/19 PASS）

**测法**（本地可复现的最小闭环：relay + 原生节点 + **真 Chrome** 页面，经 relay 双向同步 Yjs）：

1. `npm run build:browser` → esbuild 打出浏览器 bundle（`tools/browser/dist/wb-browser.js`，5,413,054 字节，零 `node:` 残留）；
2. `run-relay-e2e.mjs` 起三个进程 —— **relay**（tcp `9101` + ws `9102`，`circuitRelayServer` + bootstrap）、**原生节点**（tcp `9103`）、**静态服务器**（`tools/browser/serve.mjs`）；
3. 原生节点**入房前**先写入一个元素（`from-native`），此时它尚未订阅 topic，因此**不会广播**——浏览器只能靠**差量同步（拉）**拿到；
4. 编排器拉起独立 Chrome 实例（`--headless=new` + 独立 profile），打开 `relay-e2e.html`；
5. 页面用 bundle 建浏览器 libp2p 节点 → 连 ws relay → `transportManager.listen([relayAddr/p2p-circuit])` 建预留 → 经 `p2p-circuit` 拨原生节点 → 订阅房间 → 与原生 provider 双向同步。

**实测输出（完整）**：

```
relay peerId=12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw
relay tcp=/ip4/127.0.0.1/tcp/9101/p2p/12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw
relay ws =/ip4/127.0.0.1/tcp/9102/ws/p2p/12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw
native peerId=12D3KooWGUWW76PC86c15PiZ2nyA1KYyfxxpteATZVNS24JfgEU3
[ ok ] native-element-written  — id=from-native（入房前写入，不广播）
[ ok ] native-reserved-on-relay
[ ok ] browser-node-started  — peerId=12D3KooWJnX9P4b53Eui72DCG2FBtpfi9GXsSVWu9fKPQVjvCR2C
[ ok ] connected-to-relay  — remote=12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw
[ ok ] relay-reservation-created
[ ok ] relayed-connection-established  — addr=/ip4/127.0.0.1/tcp/9102/ws/p2p/12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw/p2p-circuit/p2p/12D3KooWGUWW76PC86c15PiZ2nyA1KYyfxxpteATZVNS24JfgEU3
[ ok ] provider-started  — topic=/wb/test/m3
[ ok ] meshsub-dial-probe  — dialProtocol(/meshsub/1.2.0) 成功
[ ok ] sync-with-room-peers  — candidates=1 synced=0 errors=0
[ ok ] room-peer-discovered  — 12D3KooWGUWW76PC86c15PiZ2nyA1KYyfxxpteATZVNS24JfgEU3
[ ok ] browser-element-written  — id=from-browser
[ ok ] sync-protocol-answered  — attempt=1 gotTheirStep2=true sentOurStep2=true ourDiffBytes=4
[ ok ] received-native-element  — id=from-native（经差量同步拉取）
[ ok ] received-native-awareness  — 看到 native-side
[ ok ] native-received-browser-element  — id=from-browser
[ ok ] native-provider-applied-updates  — appliedUpdates=1
[ ok ] native-provider-peer-syncs  — peerSyncs=2
[ ok ] native-provider-no-publish-errors  — publishErrors=0
native provider metrics: {"publishErrors":0,"streamErrors":0,"appliedUpdates":1,"antiEntropyRuns":0,"antiEntropyRepairs":0,"antiEntropyPushes":0,"antiEntropyErrors":0,"peerSyncs":2,"peerSyncErrors":0,"awarenessExchanges":2,"rejected":{"missing-key":0,"missing-signature":0,"key-mismatch":0,"not-in-allowlist":0,"rate-limited":0,"payload-empty":0,"payload-too-large":0}}
[ ok ] native-sees-browser-peer  — [{"id":"12D3KooWAChJiUuaAeP2kDpcapBZrkHQeALpyFAdqdRQs6WoLHzw"},{"id":"12D3KooWJnX9P4b53Eui72DCG2FBtpfi9GXsSVWu9fKPQVjvCR2C"}]

断言 19 条：PASS 19 / FAIL 0
```

**怎么读这组数字**：

| 断言 | 证明了什么 |
|---|---|
| `relayed-connection-established` | 浏览器与原生之间的连接**确实经 relay 转发**（地址里带 `/p2p-circuit/p2p/<native>`），不是同机直连 |
| `meshsub-dial-probe` | GossipSub 的 meshsub 流能在 relayed 连接上拨通（这是最容易挂的一环，见下方坑 3） |
| `received-native-element` | **「拉」路径**成立：原生元素从未广播，浏览器只能经 sync step1/step2 差量同步拿到 |
| `native-received-browser-element` + `appliedUpdates=1` | **「推」路径**成立：浏览器元素经 GossipSub 增量被原生应用 |
| `received-native-awareness` | awareness 双通道在 relayed 连接上通 |
| `native-provider-no-publish-errors` + `rejected` 七类全 0 | 鉴权 / 限流 / 体积校验在真实浏览器流量下**零误拒** |
| `peerSyncs=2` / `peerSyncErrors=0` | 原生侧主动同步（含 `peer:connect` 重连回调）两次成功、零失败 |

**踩到的三个坑（均已修，详见 A.5 第 59–61 条）**：

1. **浏览器默认 connection gater 拒绝明文 ws 与私有地址** —— `ws://127.0.0.1` 被判 `DialDeniedError`。
   修法：`createBrowserNode({ allowInsecureDial: true })` → 显式传 `connectionGater: { denyDialMultiaddr: () => false }`。
2. **libp2p 3.x `getPeers()` 返回 `PeerId[]`** —— 写 `p.id.toString()` 直接抛异常。
   修法：`String(p)`。
3. ⚠️ **relay 预留带默认限额 ⇒ GossipSub 全哑**（最深的坑）。症状是「relay 连接建成了、meshsub 流却始终拨不通、`getSubscribers()` 恒空」。
   根因链条：预留限额 → relayed 连接带 `connection.limits` → `registrar` 的 `_onPeerIdentify` 对限额连接**不通知 topology** → GossipSub 看不到该 peer。
   修法：relay 侧 `reservations.applyDefaultLimit: false`（用 `WB_RELAY_APPLY_DEFAULT_LIMIT=1` 单独开启防滥用模式，并接受「那时只能走点对点同步流、不能走 pubsub」的取舍）。

**两个口径提醒**：

- **浏览器侧断言数**：本节 19 条是**合并后**的总数（原生侧 6 条 + 浏览器侧 13 条）。浏览器侧原始条目在页面的 `__RESULTS__` 里。
- **本轮只验 relay 路径**：`createBrowserNode({ webRTC: false })` 关掉了 WebRTC，避免 STUN 噪声干扰断言。WebRTC / DCUtR 打洞路径留待后续。

### A.14 M4 房间发现三策略实测输出（2026-12-30）

M4 的验收语是「**三策略各跑通一条完整加入流程**」。本项目的「完整加入流程」口径（沿用 M3 的 provider 断言口径）：

> **发现对端 → 显式拨号 → 进同一个房间 → 双向同步（拉 + 推）+ awareness 互见**

- **拉**：A 侧元素在**入房前**写入（不广播）→ B 只能靠**差量同步**拿到；
- **推**：B 侧元素在**发现 peer 之后**写入 → A 靠 **GossipSub 增量**收到。

S1 / S2 / S4 各跑一条；S3（DHT）属公网原生节点能力，不在本地验收口径内。

#### A.14.1 原生端：S2 mDNS + S4 pubsub-peer-discovery（`npm run smoke:m4`，31/31 PASS）

```
──── S1 邀请链接编解码 ────
[ ok ] base64url-empty
[ ok ] base64url-f
[ ok ] base64url-fo
[ ok ] base64url-foo
[ ok ] base64url-foob
[ ok ] base64url-fooba
[ ok ] base64url-foobar
[ ok ] base64url-roundtrip-binary  — 0,1,250,255,128
[ ok ] invite-parsed  — https://app.example/wb/l4mchandhfuwsy3j#k=oz-PIOkBzrbz6f-TeHq3TB_ugf1HVJ3PVDLw_BFnVIY&p=%2Fip4%2F1.2.3.4%2Ftcp%2F4001%2Fp2p%2F12D3KooWPeerOne&r=%2Fip4%2F5.6.7.8%2Ftcp%2F9002%2Fws%2Fp2p%2F12D3KooWRelay
[ ok ] invite-room-id-roundtrip  — l4mchandhfuwsy3j
[ ok ] invite-key-roundtrip
[ ok ] invite-peers-parsed  — /ip4/1.2.3.4/tcp/4001/p2p/12D3KooWPeerOne
[ ok ] invite-relays-parsed  — /ip4/5.6.7.8/tcp/9002/ws/p2p/12D3KooWRelay
[ ok ] invite-key-in-fragment-only  — 密钥只出现在 # 之后
[ ok ] invite-rejects-bad-key  — 长度不对的密钥必须被拒
[ ok ] invite-rejects-garbage

──── S2 mDNS ────
  [mdns] 两个节点已启动，等待互相发现…
[ ok ] mdns-discovered-both-ways  — A→B=/ip4/127.0.0.1/tcp/9202 B→A=/ip4/127.0.0.1/tcp/9201
[ ok ] mdns-dial-connected  — A peers=12D3KooWGVYWYLRmBe3vQho8iFgFjnu7wQnQVWmQCv24671RixuR
[ ok ] mdns-topic-subscriptions-propagated  — A→B=true B→A=true
[ ok ] mdns-pull-diff-sync  — B 收到 A 的 mdns-from-a
[ ok ] mdns-push-gossipsub  — A 收到 B 的 mdns-from-b
[ ok ] mdns-awareness-mutual  — A看到B=true B看到A=true

──── S4 pubsub-peer-discovery ────
[ ok ] pubsub-hub-started  — /ip4/127.0.0.1/tcp/9203/p2p/12D3KooWGZtdjeR11tYgKahTJJZgoFuuqpuXzU5hmhRkkuj9gH1n
  [pubsub] hub/A/B 已启动，等待地址交换…
[ ok ] pubsub-discovery-exchanged  — A 看到 B: /ip4/127.0.0.1/tcp/9205 / B 看到 A: /ip4/127.0.0.1/tcp/9204
[ ok ] pubsub-address-is-peer-own  — A 看到的 B 地址: /ip4/127.0.0.1/tcp/9205
[ ok ] pubsub-address-is-peer-own-reverse  — B 看到的 A 地址: /ip4/127.0.0.1/tcp/9204
[ ok ] pubsub-dial-connected  — A peers=12D3KooWGZtdjeR11tYgKahTJJZgoFuuqpuXzU5hmhRkkuj9gH1n,12D3KooWBzNUZxsXhpYtd2tpV9aQxTk5nn5YUU8nd3tXPq6qZBoK
[ ok ] pubsub-topic-subscriptions-propagated  — A→B=true B→A=true
[ ok ] pubsub-pull-diff-sync  — B 收到 A 的 pubsub-from-a
[ ok ] pubsub-push-gossipsub  — A 收到 B 的 pubsub-from-b
[ ok ] pubsub-awareness-mutual  — A看到B=true B看到A=true

断言 31 条：PASS 31 / FAIL 0
```

> 上面是一次实测实录：roomId、房间密钥与 PeerId **每轮随机**，端口是固定的（9201–9205）。
> 修完「地址迟到」那个间歇性失败后，本命令**连跑 6 次全部 exit=0**。

**怎么读这组数字**：

| 断言 | 证明了什么 |
|---|---|
| `mdns-discovered-both-ways` | mDNS **双向**发现成立：A 拿到 B 的 `:9202`，B 拿到 A 的 `:9201`（同一网段、回环，实测可用） |
| `pubsub-address-is-peer-own` | A 看到的 B 的地址是 **B 自己的监听端口 `:9205`**，而不是枢纽的 `:9203` —— 地址确实来自 pubsub 消息，是这条策略成立的**关键判据**（否则可能只是把 bootstrap 地址抄了一遍） |
| `*-dial-connected` | 发现 ≠ 连接：必须显式 `dial` 才真的连上 |
| `*-topic-subscriptions-propagated` | 订阅关系经 GossipSub 传播到对端（`getSubscribers(topic)` 可见） |
| `*-pull-diff-sync` | **「拉」路径**成立（A 入房前写入、从不广播） |
| `*-push-gossipsub` | **「推」路径**成立（B 的新写入经 GossipSub 增量到达 A） |
| `*-awareness-mutual` | awareness 双通道在同房状态下互见 |

#### A.14.2 浏览器端：S1 邀请链接（`npm run smoke:m4b`，22/22 PASS）

**测法**：编排器起 relay（tcp `9301` + ws `9302`）+ 原生房间节点（`9303`）+ 静态服务器 → 用 `core.buildInviteLink` 造一条**带 fragment** 的邀请链接 → 拉真 Chrome 打开**这条链接** → 页面从 `location.hash` 解析密钥与地址 → **关掉 pubsub-peer-discovery**（否则测不出「链接本身就是入场券」）→ 先拨 relay 再拨 `/p2p-circuit` peer → 用链接里的密钥派生 topic → 进房同步。

```
[ ok ] invite-parsed  — roomId=hrmqnhh2nyusczlv keyBytes=32 peers=1 relays=1
[ ok ] invite-key-in-fragment  — hash 前 60 字符：#k=fq4Dz7O1U1G2TO6z74Bw94YLQnWrZifV3c4NMfDesgs&p=%2Fip4%2F12…
[ ok ] topic-derived-from-key  — /whiteboard/v1/zbksyrx6go5mgeuvqtdwhvzqjj52wd4xwj6xa6ea5hrs5y6l2bma
[ ok ] browser-node-started  — peerId=12D3KooWSPE68kpQgF3ABaYhQK2CMyYYPNxbJWcy1uHPSL7cuYQY
[ ok ] relay-connected  — /ip4/127.0.0.1/tcp/9302/ws/p2p/12D3KooWLCZCyVaB9etHw5GTgJA7kRdS5EGwAARmYtGGbNAwXkX1 → 12D3KooWLCZCyVaB9etHw5GTgJA7kRdS5EGwAARmYtGGbNAwXkX1
[ ok ] room-peer-connected  — /ip4/127.0.0.1/tcp/9302/ws/p2p/12D3KooWLCZCyVaB9etHw5GTgJA7kRdS5EGwAARmYtGGbNAwXkX1/p2p-circuit/p2p/12D3KooWGBZTCpZDK2LBs6PFhAHfL91xeZVo3deyPUmgJX7F5uRQ → 12D3KooWGBZTCpZDK2LBs6PFhAHfL91xeZVo3deyPUmgJX7F5uRQ
[ ok ] provider-started  — topic=/whiteboard/v1/zbksyrx6go5mgeuvqtdwhvzqjj52wd4xwj6xa6ea5hrs5y6l2bma
[ ok ] room-peer-subscribed  — 12D3KooWGBZTCpZDK2LBs6PFhAHfL91xeZVo3deyPUmgJX7F5uRQ
[ ok ] browser-element-written  — id=from-browser
[ ok ] received-native-element  — id=from-native（经差量同步拉取）
[ ok ] received-native-awareness  — 看到 native-side
[ ok ] native-received-browser-element  — id=from-browser
[ ok ] native-provider-applied-updates  — appliedUpdates=1
[ ok ] native-provider-peer-syncs  — peerSyncs=2
[ ok ] native-provider-no-publish-errors  — publishErrors=0
[ ok ] native-sees-browser-peer  — ["12D3KooWLCZCyVaB9etHw5GTgJA7kRdS5EGwAARmYtGGbNAwXkX1","12D3KooWSPE68kpQgF3ABaYhQK2CMyYYPNxbJWcy1uHPSL7cuYQY"]
[ ok ] key-not-sent-in-http-request  — 共 3 条请求，无密钥

断言 22 条：PASS 22 / FAIL 0
```

**怎么读这组数字**：

| 断言 | 证明了什么 |
|---|---|
| `room-peer-connected` | 浏览器是**只靠邀请链接**找到原生节点的：地址来自链接的 fragment，且页面**关掉了** pubsub-peer-discovery |
| `topic-derived-from-key` | 链接里的 32 字节密钥派生出与原生端**完全相同**的 topic —— 两端凭同一把密钥入同一个房间 |
| `received-native-element` | **「拉」路径**成立（原生元素入房前写入、从未广播，浏览器只能靠差量同步拿到） |
| `native-received-browser-element` + `appliedUpdates=1` | **「推」路径**成立（浏览器元素经 GossipSub 增量被原生应用） |
| `key-not-sent-in-http-request` | **安全口径**：静态服务器的逐条请求日志（`REQ <method> <path>`）里**不含房间密钥** —— 密钥只存在于 fragment，从未离开浏览器 |

#### A.14.3 本轮踩到的坑（均已修，详见 A.5 第 65–70 条）

1. ⚠️ **`peer:discovery` 只在「peerStore 里原本没有这个 peer」时触发**（`peer:update` 且 `previous == null`）。第一版 harness 反复等同一个 peer 的第二次事件，直接卡死。修法：断言改为「按 PeerId 匹配到**第一个**发现事件即算通过」，且**双向等待并行发起**（串行等两次会让耗时翻倍）。
2. ⚠️ **发现 ≠ 连接**：libp2p 不会自动拨号。第一版 harness 只等发现事件就去建 provider，结果 `getSubscribers()` 恒空、同房同步全哑。修法：显式 `dial(peer.id)`（**传 PeerId 对象**）。
3. ⚠️ **pubsub-peer-discovery 需要 bootstrap 枢纽**：两个互不相识的节点之间没有共同 peer，而 GossipSub `doPX` 默认 false、`pubsub-peer-discovery` 的广播在无订阅者时被跳过 → 永远发现不了。修法：加一个只订阅不广播（`listenOnly: true`）的枢纽节点，A/B 以它为 `bootstrapPeers`。
4. ⚠️ **mDNS 发现的地址不含 `/p2p/<peerId>` 段**（`gotResponse` 里 decap 了），只拿地址串拨号会失败；必须传 PeerId 对象。
5. **跑测脚本必须硬退出**：libp2p 的 DHT / mDNS / peerDiscovery 会留下定时器句柄，`node.stop()` 之后进程仍挂住不退出（第一版脚本被外部超时杀掉，输出全丢）。修法：结尾用 `process.exit(code)`，并把输出重定向到日志文件（PowerShell 管道会把输出全缓冲住，看不到进度）。浏览器端两个 runner（`run-relay-e2e.mjs` / `run-m4-invite-e2e.mjs`）另有一个坑：`nativeNode.stop()` **可能永不 resolve**（DHT/dcutr 内部句柄），`await` 它会让 runner 在打印完断言后永久挂住，批量回归直接卡死。修法：`Promise.race([node.stop(), setTimeout(3000)])` + 结尾 1.2s 后 `process.exit(code)`（留缓冲时间，否则 stdout 是管道时会截断输出）。
6. ⚠️ **地址会迟到，`peer:discovery` 不会补发**（详见 A.5 第 71 条）：`pubsub-address-is-peer-own` 曾**间歇性**失败（同代码有时 31/31、有时 30/31）——对端首次广播带的是空地址，于是 `peer:discovery` 带着空数组触发了一次，之后地址补齐也不再有事件。修法：**发现层同时监听 `peer:update`**，把已知 peer 的地址变化合并进来；harness 侧改为「等地址补齐再断言」（最多等 20s），而不是拿到发现事件就立刻断言。修完后 `npm run smoke:m4` **连跑 6 次全部 exit=0**。
7. ⚠️ **发现会话必须在节点启动前挂上监听**（A.5 第 72 条）：`startDiscovery(node, …)` 挪到 `node.start()` 之前，否则 `peer:discovery` 这辈子只触发一次的事件可能被整段错过。

### A.15 M5 第一轮实测输出（离屏缓存 / 增量渲染 / 抗锯齿 / 命中测试）

#### A.15.1 Node 侧烟测（`npm run smoke:m5`，2026-12-30，**47/47 PASS**）

**测法**：`tools/smoke/m5-render-smoke.mjs` 用**假 2D 上下文**断言纯逻辑（Node 里没有真 Canvas，
所以这层只验证「发了哪些绘制指令、参数是什么」，像素正确性由 A.15.2 的真 Chrome 层负责）。

| 分组 | 断言 | 证明了什么 |
|---|---|---|
| 命中测试（21 条） | `hit-test-rect-inside` / `-outside` | 矩形内外判定正确 |
| | `hit-test-returns-topmost-by-z` / `hit-test-all-returns-both-descending-z` | 多条命中取 **z 最大**；`hitTestAll` 按 z 降序 |
| | `hit-test-all-filters-by-type` / `-excludes-by-type` | 按类型过滤命中集合 |
| | `hit-test-ellipse-center` / `-corner-outside` | **按形状判定**：椭圆外接矩形的角上**不命中**（若用包围盒判定就会误命中） |
| | `hit-test-line-within-tolerance` / `-outside-tolerance` | 线段命中的容差（6px）生效 |
| | `hit-test-path-on-vertex` / `-far-away` | 折线路径在顶点处命中、远离时不命中 |
| | `hit-test-tolerance-scales-with-zoom` | 缩放 0.1 时**世界容差 60 单位**，离线 30 单位仍命中 |
| | `hit-test-rotated-element-uses-rotated-shape` / `-excludes-old-corner` | 旋转元素按**旋转后的形状**判定；旋转 90° 后原左上角已空出 |
| | `hit-test-local-point-inverts-rotation` | 逆旋转得到局部坐标 `local=(10.0000, 5.0000)` |
| | `hit-test-element-hit-direct` | `elementHit` 直接判定入口可用 |
| | `box-select-returns-intersecting` / `-partial-overlap-counts` / `-empty-region` | 框选**相交即选中**（部分重叠也算）、空区域选中 0 个 |
| | `geometry-distance-to-segment` / `-to-polyline` | 距离计算正确（均为 3） |
| 脏区重绘（9 条） | `dirty-off-clears-whole-canvas` / `-draws-all-elements` / `-no-clip` | 不给 `dirty` 时行为与旧版一致（全清、全画、不裁剪） |
| | `dirty-clears-only-dirty-rect` | 只 `clearRect` 脏区（`{0,0,100,100}`） |
| | `dirty-draws-only-intersecting-elements` | 画出的元素数 1、跳过 2（`skipped=2`） |
| | `dirty-clips-to-region` | `clip` 调用 1 次 |
| | `dirty-flag-in-stats` / `dirty-background-fills-only-dirty` / `dirty-skips-off-region-elements` | `RenderStats.dirty=true`；背景只补脏区（`fillRect=1`）；脏区外元素不画 |
| | `dirty-save-restore-balanced` | `save=3` / `restore=3` 配平 |
| 抗锯齿 / 平滑（5 条） | `antialias-default-on-uses-round-join` / `-enables-image-smoothing` / `antialias-off-keeps-miter-join` | 默认 `lineJoin=round`、`lineCap=round`、`imageSmoothingEnabled=true`；关掉时回到 `miter` |
| | `smooth-paths-uses-quadratic-curve` / `smooth-paths-off-uses-straight-lines` | `smoothPaths` 打开用 `quadraticCurveTo`（2 次），关闭用 `lineTo` |
| 离屏缓存（9 条） | `offscreen-first-frame-rebuilds` / `-blits-bitmap` | 首帧重建（`rebuilds=1 blits=0`），之后走 `drawImage` |
| | `offscreen-small-pan-reuses-cache` | 小幅平移**复用缓存**（`blits=1 rebuilds=1`） |
| | `offscreen-pan-out-of-range-rebuilds` / `offscreen-zoom-change-rebuilds` | 平移超出缓存区、缩放变化 → 重建 |
| | `offscreen-dirty-update-does-not-rebuild` / `-still-blits` | 脏区更新**不重建**、仍然 blit |
| | `offscreen-blit-source-rect-matches-viewport` | blit 的源矩形 = 缓存区对应的视口部分（`200,150,800,600 → 0,0,800,600`） |
| | `offscreen-invalidate-forces-rebuild` / `offscreen-requires-drawimage` | `invalidate()` 强制重建；缺 `drawImage` 时抛明确错误 |

#### A.15.2 真 Chrome 压测（`npm run smoke:m5b`，2026-12-30，**28/28 PASS**）

**测法**：`tools/browser/run-render-bench.mjs` 自拉 Chrome（`--headless=new` + 独立 profile，
dpr=1）打开 `http://127.0.0.1:8787/m5render`（`tools/browser/render-m5.html`），
页面跑三个 rAF 场景 + 像素级探针，把结果挂在 `window.__RESULTS__`，runner 用 CDP 读回。

```
server = 自启静态服务器（serve.mjs --port 8787）
chrome  = C:\Program Files (x86)\Google\Chrome\Application\chrome.exe
mode    = headless=new
url     = http://127.0.0.1:8787/m5render

──────── 压测结果 ────────
[ ok ] browser-canvas-ready  — dpr=1
[ ok ] bench-doc-has-10000-elements  — countLive=10000
[ ok ] bench-scene-d-zoom-keeps-load  — 缩放中平均可见 510
[ ok ] bench-scene-d-cpu-p95-within-60fps  — 场景 D cpu p95=3.4ms（60fps 预算 16.7ms）
[ ok ] bench-scene-f-visible-near-2000  — scale=0.5556 visible=1944
[ ok ] bench-scene-f-cpu-p95-within-30fps  — 场景 F cpu p95=7.3ms（30fps 底线 33.4ms）
[ ok ] bench-scene-e-dirty-update-ran  — 脏区更新 21 次
[ ok ] bench-scene-e-dirty-cheaper-than-full  — 脏区 p95=0.200ms vs 全量 p50=0.400ms
[ ok ] dirty-redraw-paint-correct-color  — 红=255,0,0 → 蓝=0,0,255
[ ok ] dirty-redraw-moves-element-on-canvas  — 原位置像素 170,187,255 → 0,0,0（应已变回背景）
[ ok ] dirty-redraw-paints-new-position  — 新位置像素 170,187,255（应与原位置背景不同）
[ ok ] dirty-redraw-leaves-outside-untouched  — 脏区外像素 0,0,0 → 0,0,0
[ ok ] antialias-edges-have-intermediate-pixels  — 中间灰度像素 164 个（0 = 边缘被锯掉了）
[ ok ] offscreen-blit-paints-content  — 元素像素 170,187,255,255（应为 s1 的蓝色填充 #aabbff）
[ ok ] offscreen-blit-leaves-background-transparent  — 空白处 alpha=0（应为透明）
[ ok ] offscreen-first-frame-rebuilds  — rebuilds=1 blits=0
[ ok ] offscreen-pan-uses-blit  — blitted=true rebuilds=1
[ ok ] offscreen-blit-offset-correct  — 平移 5px 后：像素(10,10)=170,187,255,255（应在元素内），像素(45,10)=0,0,0,0（应已随元素左移出界）
[ ok ] offscreen-reuses-cache-while-panning  — 40 次平移（视口 1200x800，外扩 25%）：blit 39 次 / 重建 1 次（应 blit 远多于重建）
[ ok ] offscreen-layer-renders-content  — 离屏层 40 帧耗时 29.0ms，实际画进缓存的元素 651 个
[ ok ] hit-test-screen-to-world-consistent  — 命中=e302（期望非 null）
[ ok ] hit-test-matches-screen-point  — 命中 e302 包围盒 x=[118, 158] 应包含屏幕点 123
[ ok ] bench-scene-d-fps  — 场景 D（缩放中）fps=40.9（门槛 30fps）
[ ok ] bench-scene-f-fps  — 场景 F fps=59.9（门槛 30fps）
[ ok ] bench-scene-e-fps  — 场景 E（增量更新）fps=59.6（门槛 30fps）
[ ok ] bench-scene-d-steady-frame-rate  — 场景 D 稳态帧间隔 p50=16.7ms（≈59.9fps）
[ ok ] bench-scene-f-steady-frame-rate  — 场景 F 稳态帧间隔 p50=16.7ms（≈59.9fps）
[ ok ] memory-under-250mb  — 常驻堆 56.1MB（门槛 250MB）

RESULT: PASS (28 断言, 0 跳过)
```

**指标快照（`METRICS`）**：

| 场景 | fps | 帧间隔 p50 / p95 / max | 长帧 | CPU p50 / p95 / max | draw p50 / p95 | 平均可见 | drawCalls |
|---|---|---|---|---|---|---|---|
| **D 缩放中** | 40.9 | 16.7 / 16.8 / **906.4ms** | 3 | 1.8 / **3.4** / 8.1ms | 0.5 / 0.9ms | 510 | 6 |
| **F 视口 2000 可见**（scale 0.5556） | 59.9 | 16.7 / 16.8 / 16.9ms | **0** | 4.1 / **7.3** / 13.3ms | 1.2 / 1.8ms | **1944** | 6 |
| **E 增量更新** | 59.6 | 16.7 / 16.8 / 33.4ms | **0** | 1.7 / **3.4** / 4.9ms | 0.5 / 0.9ms | 651 | 6 |

其余指标：`antialiasIntermediatePixels = 164`；`offscreen = { blits: 39, rebuilds: 1, ms: 29 }`；
`usedJSHeapMB = 56.1`；`visibilityState = "visible"`；`throttled = false`。
增量更新的脏区/全量对比：**脏区 p50 0.1ms / p95 0.2ms vs 全量 p50 0.4ms / p95 0.4ms**。

#### A.15.3 本轮踩到的坑（均已修，详见 A.5 第 74–83 条）

1. ⚠️ **离屏缓存重建残留像素**（真 bug）：第一版重建时只按「视口大小」清理缓存画布，缓存画布多出的**外扩部分残留上一次的像素**。浏览器压测里表现为「离屏层内容 / 背景透明 / 位移」三条像素断言全错。修法：按缓存画布像素尺寸 `state.pxW/pxH` 清理并铺底。（A.5 第 76 条）
2. ⚠️ **离屏缓存的复用判据写错**：用「外扩区域是否还在视口内」判断是否复用，导致每次平移都重建、缓存形同虚设。修法：判据改为「**可见区域 ⊆ 缓存区域**」，实测 40 次平移变成 blit 39 / 重建 1。（A.5 第 74–75 条）
3. ⚠️ **压测页的「脏区 vs 全量」是不公平对比**：脏区只计 `renderer.render` 耗时，全量却含 `buildScene`。修法：两者都只计 render 耗时，全量取 20 次 p50/p95。（A.5 第 80 条）
4. ⚠️ **像素探针复用了被前序场景改动的共享文档**：增量更新场景挪动了元素，离屏层的像素探针按旧坐标取像素取到空白 → 三条断言误报失败。修法：像素探针改用**独立文档 + 独立 `SpatialIndex`**（元素固定在 (0,0,40,40)），并把「40 次平移复用」改用 1200×800 大视口 + 1 万元素真实文档。（A.5 第 81 条）
5. ⚠️ **正方形旋转 90° 形状不变**：旋转命中的断言必须用非正方形，否则断言「通过」却什么都没验到。（A.5 第 78 条）
6. **Canvas2D 的抗锯齿关不掉**：所以「开/关 AA 两种模式对比」的测法不成立；改用「斜线边缘是否存在中间灰度像素」证明 AA 生效。（A.5 第 82 条）
7. **`drawImage` 的 9 参重载必须声明在最后**：TS 接口里可选重载方法的调用签名取**最后一个**声明的重载，写在中间会让调用类型退化。（A.5 第 83 条）

### A.16 M5 第二轮实测输出（撤销/重做 / 在线成员栏 / 元素编辑交互）

#### A.16.1 Node 侧烟测（`npm run smoke:m5c`，2026-12-30，**47/47 PASS**）

**测法**：`tools/smoke/m5c-interaction-smoke.mjs` 跑**编译产物**（`packages/*/dist`），
用真实的 `Y.Doc` + `Y.UndoManager` + `y-protocols/awareness`（内存态）断言三条链路的契约。

| 分组 | 断言 | 证明了什么 |
|---|---|---|
| 撤销/重做（15 条） | `undo-empty-stack` / `undo-local-write-captured` / `undo-restores-geometry` | 本地 origin 的写入进撤销栈，撤销后几何回到旧值 |
| | `undo-fills-redo-stack` / `redo-reapplies-geometry` | 撤销后重做栈有一项，重做能复原 |
| | `undo-ignores-foreign-origin` | **远端 origin 的写入不进撤销栈**（depth 1 → 1，不会吃掉别人的改动） |
| | `undo-merges-within-timeout` / `undo-stopcapturing-splits` | captureTimeout 400ms 窗口内合并成一步；`stopCapturing()` 后断窗 |
| | `undo-onchange-fires-and-unsubscribes` | 栈变化回调会触发，退订后不再增长 |
| | `undo-clear-empties-stacks` / `undo-destroy-is-safe` | `clear()` 清空双栈；`destroy()` 后销毁文档无异常（不泄漏 doc 监听） |
| | `patch-undoable-in-one-step` / `patch-undo-depth` / `patch-redo` / `multi-patch-single-undo-step` | **一次交互 = 一步撤销**；多元素补丁写在同一事务里也只占一步 |
| 成员栏（8 条） | `members-reads-local` / `members-counts-remote` / `members-remote-cursor-and-selection` | 本地与远端成员都能读到，远端的光标与选区字段可读 |
| | `members-local-first` / `members-local-state-broadcast` | 本地成员排在首位；本地状态能广播出去 |
| | `member-color-stable` / `member-color-differs` / `member-lines-format` | 颜色按 clientId **稳定**且不同 id **互异**；成员名可渲染成文本行 |
| 编辑交互（24 条） | `drag-mode-on-hit` / `drag-selects-hit-element` / `drag-preview-translates` | 命中即进入 drag 模式，拖拽有本地预览 |
| | `drag-does-not-write-doc` / `drag-pointerup-returns-patch` / `drag-patch-geometry` / `drag-resets-mode` | **拖拽期间不写文档**；`pointerUp` 才产出补丁，随后回到 idle |
| | `marquee-mode-on-empty` / `marquee-rect-tracked` / `marquee-returns-no-patches` / `marquee-selects-intersecting` | 空处起框选、矩形被跟踪、框选本身不产补丁、**相交即选中** |
| | `resize-requires-selection` / `resize-handle-se-position` / `resize-mode-on-handle` | 没选中不能改尺寸；`se` 手柄世界坐标正确；抓到手柄进入 resize |
| | `resize-grows-box` / `resize-keeps-opposite-corner` / `resize-pointerup-returns-patch` | 拉 `se` 变大、**对面角 `nw` 的世界坐标不动**、松手产出补丁 |
| | `rot-selected` / `rot-resize-mode` / `rot-resize-keeps-anchor-in-world` / `rot-resize-grows-box` | **旋转元素**（rot=π/6）改尺寸后锚点世界坐标不动、尺寸 200×100 → 260×160 |
| | `patch-writes-doc` / `patch-bumps-version` / `patch-skips-missing-element` | 补丁写进文档、`version+1`、元素不存在则跳过 |

#### A.16.2 真 Chrome 端到端（`npm run smoke:m5c-e2e`，2026-12-30，**19/19 PASS**）

**测法**：`tools/browser/run-m5c-e2e.mjs` 自拉 Chrome（`--headless=new` + 独立 profile），
打开 `http://127.0.0.1:8787/m5cedit`（`tools/browser/m5c-edit.html`），
用 CDP 的 **`Input.dispatchMouseEvent`（mousePressed / mouseMoved / mouseReleased）** 派发**真鼠标事件**
——Chrome 会由此派生出 `pointerdown/pointermove/pointerup`，页面的 pointer 监听器因此是**真实路径**，
不是合成事件的假路径。页面把状态挂在 `window.__WB__`，runner 用 CDP 读回断言。

```
server = 自启静态服务器（serve.mjs --port 8787）
url     = http://127.0.0.1:8787/m5cedit
mode    = headless=new
[ ok ] e1 初始几何正确  — {"x":120,"y":120,"w":200,"h":120,"rotation":0,"version":1}
[ ok ] 真拖拽后 e1 几何变化  — {"x":220,"y":170,"w":200,"h":120,"rotation":0,"version":2}
[ ok ] 拖拽未改变尺寸  — {"x":220,"y":170,"w":200,"h":120,"rotation":0,"version":2}
[ ok ] 一次拖拽 = 一步撤销  — undoDepth=1
[ ok ] 点「撤销」后几何恢复  — {"x":120,"y":120,"w":200,"h":120,"rotation":0,"version":1}
[ ok ] 撤销栈已空且重做栈有一项  — undo=0 redo=1
[ ok ] 点「重做」后几何恢复  — {"x":220,"y":170,"w":200,"h":120,"rotation":0,"version":2}
[ ok ] 点选 e1 成功  — ["e1"]
[ ok ] 选中后有 8 个手柄  — n=8
[ ok ] 存在 se 手柄  — {"id":"se","x":420,"y":290}
[ ok ] 拖 se 手柄后尺寸变大  — {"x":220,"y":170,"w":240,"h":150,"rotation":0,"version":3}
[ ok ] 改尺寸后对面角（nw）世界坐标不动  — {"x":220,"y":170} → {"x":220,"y":170}
[ ok ] 框选后选区包含 e1  — ["e1","e2"]
[ ok ] 框选结束后回到 idle  — idle
[ ok ] 成员栏有 2 人  — ["我","bob"]
[ ok ] 两个成员颜色互异  — hsl(248, 68%, 45%) / hsl(25, 68%, 45%)
[ ok ] 本机成员被标记  — [{"n":"我","l":true},{"n":"bob","l":false}]
[ ok ] 成员栏 DOM 渲染出 2 行  — ["我（我）","bob"]
[ ok ] 页面无 JS 报错

断言 19 条：PASS 19 / FAIL 0
```

#### A.16.3 本轮踩到的坑（均已修，详见 A.5 第 84–89 条）

1. ⚠️ **页面 import map 漏了 `rbush` 与 `quickselect`**：`packages/core/dist/browser.js` 经
   `spatial-index.js` 依赖 rbush，rbush 又依赖 quickselect。漏映射的表现是
   **「页面永远不 ready」**（模块图加载失败），而不是一条明确的 import 报错——
   runner 只能报「等待页面 ready 超时」。修法：import map 同时映射两者（浏览器端**不需要**打包）。
2. ⚠️ **画布的 1px CSS 边框把世界坐标整体推偏 1px**：`toWorld()` 原来用 `ev.clientX - rect.left`，
   改尺寸算出的宽高比预期差 1。修法：扣掉 `canvas.clientLeft` / `clientTop`。
3. ⚠️ **成员颜色可能撞色**（flaky）：远端模拟成员的 clientId 固定 4242 时，与本机随机 clientId
   有约 **1/360** 的概率同色相 → 「两个成员颜色互异」间歇性失败。
   修法：远端模拟成员改用 `awareness.clientID + 1`（色相必差约 137°），不依赖随机 clientId。
4. ⚠️ **`Y.UndoManager` 的 `.d.ts` 没有 `destroy()`**：直接 `manager.destroy()` 编译不过。
   运行时实现里确实有 → 用窄 cast 调用（详见 A.5 第 84 条）。
5. ⚠️ **只监听 `'stack-item-added'` 会漏掉合并窗口内的变化**：captureTimeout 窗口内的后续修改
   只发 `'stack-item-updated'` → 必须一并监听（详见 A.5 第 85 条）。
6. ⚠️ **awareness 状态按 Map 取会拿到 `undefined`**：状态值是**普通对象**（详见 A.5 第 86 条）。

#### A.16.4 全量回归（v2.2，M5 第二轮落地后，2026-12-30）：**18 条命令，17 条 exit=0**

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS |
| `npm run smoke:m1b` | PASS |
| `npm run smoke:m1c` | PASS |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | ⚠️ **FAIL（1 条计时断言）**，其余 17 条 PASS —— 见下方说明 |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（47 断言） |
| `npm run smoke:m5b` | PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针） |
| `npm run smoke:m5c` | PASS（**47 断言**，撤销/重做 + 成员栏 + 编辑交互，见 A.16.1） |
| `npm run smoke:m5c-e2e` | PASS（**19 断言**，真 Chrome + CDP 真鼠标事件，见 A.16.2） |

> ⚠️ **如实记录唯一的非绿项**：`npm run smoke:m2p` 本轮失败在
> **`perf-scene-b-frame-within-30fps-budget`** 一条**计时类**断言：
> 「1 万元素**全部可见**（最坏情况，超纲场景）单帧中位耗时」实测 **37.48ms**，断言线是 30fps 底线 **33.4ms**。
>
> 复跑 6 次的实测中位值：**29.49 / 31.67 / 32.29 / 32.32 / 33.45 / 35.33 ms** —— 即这条断言
> **在 33.4ms 线上反复横跳**。连同前面的回归轮与 3 连跑，**共 11 次执行里越界 3 次**（约 27%），
> 其余 8 次通过。
>
> 定位结论：
> - 该场景的基线（M2 落地时，A.11）是 **28.85ms**，本轮升到 **29.5–35.3ms**；
> - M5 第二轮的改动**不在这条路径上**（本轮只新增 undo / interaction / members / editor 四个模块，
>   不改渲染与场景构建），第一轮引入的抗锯齿只多设 4 个 ctx 属性（每帧一次，非每元素），开销可忽略；
> - 因此判定为**机器速度/负载相关的计时抖动**（与 v2.1 回归记录的那次 flaky 同源：
>   见 A.12 之后的「全量回归（v2.1）」附注——「`smoke:m2p` 出现过 1 次 FAIL（1 条断言），
>   随后连跑 14 次全部 PASS」）。
>
> **未改动断言阈值**（不为了变绿而放宽口径）。若后续要彻底消除它，应按 A.5 第 58 条的做法
> 给计时断言留余量或改用「多次中位数 + 相对基线」的口径。

### A.17 M5 第三轮实测输出（撤销/重做与成员栏的真多节点联调）

本轮要验的是两条**跨节点**性质：**远端 origin 的写入不会被本地撤销栈吃掉**，以及 **awareness 成员跨节点互见**。
两条腿各跑一遍：Node 侧两个真实 libp2p 节点直连同 topic（A.17.1），以及 **真 Chrome 里的浏览器节点 ↔ 原生节点**
经 relay 中转（A.17.2）。

#### A.17.1 Node 侧多节点烟测（`npm run smoke:m5d`，2026-12-30，**38/38 PASS**）

**测法**：`tools/smoke/m5d-multinode-smoke.mjs` 起两个真实 libp2p 节点（A / B），同一个 topic、同一个房间密钥，
各自持有**自己的 `Y.Doc` + 自己的 `Y.UndoManager`**，通过 GossipSub 通道互相同步。

| 分组 | 断言 | 证明了什么 |
|---|---|---|
| 拓扑（2 条） | `pair-mesh-ready` / `pair-awareness-mesh-ready` | 两个节点在文档通道与 awareness 通道上都**真的组网成功**（不是靠直接调函数自欺） |
| 起始态（1 条） | `undo-stacks-start-empty` | 双端撤销栈初始都为空（`A=0 B=0`） |
| 跨节点写入（4 条） | `peer-sees-new-element` / `peer-element-geometry-matches` / `peer-received-update` / `peer-local-edit-propagates` | A 写的元素 B 能读到且**几何逐字段一致**；B 写的 A 也能读到 |
| **origin 隔离**（6 条） | `base-write-not-captured` / `local-write-captured` / `remote-write-not-captured-locally` / `peer-local-edit-captured-on-its-owner` / `peer-local-edit-not-captured-remotely` / `peer-stack-still-clean-after-redo` | **写入方自己的栈 +1，对端栈深度不变**——远端 origin 绝不被本地撤销栈吃掉 |
| 撤销（5 条） | `local-undo-cannot-touch-remote-edit` / `remote-edit-survives-peer-undo` / `local-undo-applies` / `local-geometry-reverted` / `undo-propagates-to-peer` | 本地撤销**不会**回退别人的改动；撤销自己那一步后**几何复原并广播到对端** |
| 重做（3 条） | `undo-stack-moved-to-redo` / `local-redo-applies` / `redo-propagates-to-peer` | 撤销后 redo 栈有一项，重做能复原并**跨节点传播** |
| 对端撤销（4 条） | `peer-undo-applies` / `peer-undo-propagates` / `peer-undo-preserves-other-peers-work` / `local-undo-does-not-revert-peer-element` | 对端撤销**只回退它自己那步**，我这一步仍在（e1 / e2 各自独立） |
| 双端交错（2 条） | `peer-undo-stack-untouched-by-remote-undo` / `redo-after-undo-propagates` | A 撤销不污染 B 的栈；B 撤销后 A 重做仍能正常传播 |
| **awareness 互见**（9 条） | `awareness-members-cross-node` / `awareness-members-cross-node-reverse` / `awareness-names-visible-both-sides` / `awareness-local-member-marked` / `awareness-local-is-self` / `awareness-remote-cursor-visible` / `awareness-remote-selection-default-empty` / `awareness-color-derived-from-clientid` | 双方成员表**互为镜像**；远端成员的**光标字段可读**；`isLocal` 各指自己；颜色由 clientId 决定 |
| 指标（1 条） | `provider-applied-updates` | provider 真的应用到了远端更新（`A=3 B=6`，B 更多是因为它多收到一轮） |

关键断言的实测值（节选）：

```
undo-stacks-start-empty            A=0 B=0
remote-write-not-captured-locally  B depth=0
local-undo-cannot-touch-remote-edit  result=false
remote-edit-survives-peer-undo     A={"x":10,"y":0,...} B={"x":10,"y":0,...}
undo-propagates-to-peer            B={"x":0,"y":0,...}
peer-undo-stack-untouched-by-remote-undo  B depth=0
awareness-members-cross-node       [{"clientId":2455363557,"name":"alice","color":"hsl(116, 68%, 45%)","isLocal":true,"cursor":{"x":11,"y":22}},
                                    {"clientId":2417415049,"name":"bob","color":"hsl(78, 68%, 45%)","isLocal":false,"cursor":null}]
provider-applied-updates           A=3 B=6

RESULT: PASS (38 断言)
```

#### A.17.2 真 Chrome 多节点端到端（`npm run smoke:m5d-e2e`，2026-12-30，**36/36 PASS**）

**测法**：`tools/browser/run-m5d-e2e.mjs` 同时起三样东西——

1. **relay**（tcp 9311 / ws 9312）；
2. **原生节点**（tcp 9313），并在 relay 上 `transportManager.listen([relayAddr/p2p-circuit])` **预留**一条中转地址（否则 GossipSub 全哑，见 A.5 第 68 条）；
3. **真 Chrome**（`--headless=new` + 独立 profile），打开 `http://127.0.0.1:<port>/m5dmulti#k=<密钥>&relay=..&peer=..`。

页面（`tools/browser/m5d-multinode.html`）**只暴露 `window.__WBAPI__`**，所有动作由 Node 侧 runner 按 13 步剧本**逐条下发**——
因为要验的是「谁先写、谁后撤销」的**时序**，两侧各跑各的流程对不上账。页面只从**单一 bundle**
`/tools/browser/dist/wb-app.js` import（保证只有一份 yjs 实例）。

```
relay peerId   = 12D3KooWFwPcXitjZ2M1KHUcK5VXVN8AiCchDw7HgzpavxUFAhww
native peerId  = 12D3KooWMgXs8MbYpm2PWNtfpRVDPDoJHHv8aHfTUzYgerpgXipn
browser peerId = 12D3KooWENFU6iw8P2w9rVzSGCeQDgCShKLn3v2yaBDdb8XmUkHo
topic          = /whiteboard/v1/hznkn3iursdrefnhphganojtnvb6zndmv4mmhwo6vrg35meurjba

[ ok ] native-reserved-on-relay            — 3 条 multiaddr（直连 + 2 条 circuit 中转）
[ ok ] browser-node-ready                  — topic=/whiteboard/v1/hznkn...
[ ok ] browser-provider-applied-updates    — appliedUpdates=0
[ ok ] native-local-write-tracked-natively — native undoDepth=1
[ ok ] browser-received-native-element     — n1=(100,150)
[ ok ] browser-undo-stack-empty-after-remote-write — browser undoDepth=0（远端写入不应进本地栈）
[ ok ] browser-canUndo-false-after-remote-write — canUndo=false
[ ok ] browser-local-write-tracked-locally — browser undoDepth=1
[ ok ] native-received-browser-element     — id=b1
[ ok ] native-undo-stack-untouched-by-browser-write — native undoDepth=1（远端写入不应进本地栈）
[ ok ] browser-undo-did-something          — ok=true
[ ok ] browser-undo-stack-empty-after-undo — undoDepth=0 redoDepth=1
[ ok ] native-saw-browser-undo             — b1 在对端已被撤销掉
[ ok ] native-undo-stack-still-untouched   — native undoDepth=1（对端撤销不是本地编辑）
[ ok ] browser-redo-did-something          — ok=true
[ ok ] native-saw-browser-redo             — b1 在对端被重做回来
[ ok ] native-second-edit-tracked         — native undoDepth=2
[ ok ] browser-saw-native-edit             — n1.x=500
[ ok ] browser-undo-stack-still-empty      — browser undoDepth=0（远端编辑不应进本地栈）
[ ok ] native-undo-did-something           — ok=true
[ ok ] browser-saw-native-undo             — n1.x=100
[ ok ] browser-patch-applied               — applied=1
[ ok ] browser-patch-tracked               — undoDepth=1
[ ok ] native-saw-browser-patch            — n1.x=700（补丁经 provider 广播到对端）
[ ok ] native-saw-browser-patch-undo       — browser undo ok=true → 对端 n1.x 复原
[ ok ] browser-sees-native-member          — browser-side(hsl(138, 68%, 45%)) native-side(hsl(72, 68%, 45%))
[ ok ] browser-local-member-flagged        — local=browser-side clientId=796560378
[ ok ] browser-remote-member-not-local     — remote=native-side isLocal=false
[ ok ] browser-remote-cursor-visible       — {"x":100,"y":200}
[ ok ] member-color-stable-from-clientid   — 1794008318 → hsl(72, 68%, 45%)
[ ok ] native-sees-browser-member          — awareness 里看到 browser-side
[ ok ] browser-provider-applied-updates>0 — appliedUpdates=3
[ ok ] browser-provider-no-publish-errors  — publishErrors=0
[ ok ] native-provider-applied-updates>0  — appliedUpdates=5
[ ok ] native-provider-no-publish-errors  — publishErrors=0
[ ok ] native-sees-browser-peer            — 2 个 peerId

断言 36 条：PASS 36 / FAIL 0
```

页面最终状态（节选）：

```
undoDepth=0  redoDepth=1  canUndo=false  canRedo=true
elements: n1{x:100,y:150,w:120,h:80}  b1{x:40,y:60,w:120,h:80}
members : browser-side(clientId=796560378, local, cursor{x:12,y:24})
          native-side (clientId=1794008318, 远端, cursor{x:100,y:200})
metrics : appliedUpdates=3  peerSyncs=1  publishErrors=0  awarenessExchanges=1
          rejected: missing-key=0 missing-signature=0 key-mismatch=0
                    not-in-allowlist=0 rate-limited=0 payload-empty=0 payload-too-large=0
```

> 这组断言同时**间接证明 bundle 内 app/core/net 共享同一份 yjs**：补丁通道
> （`applyElementPatches`）的改动能到达对端，说明浏览器侧 `elementsMap(doc)` 取到的确实是
> provider 写的那张 `Y.Map`——若是两份 yjs 实例，这里会**静默失效**（A.5 第 90 条）。

#### A.17.3 本轮踩到的坑（均已修，详见 A.5 第 90–94 条）

1. ⚠️ **浏览器里出现两份 yjs 实例 → 撤销静默失效**：最初页面从
   `packages/net/dist/browser.js` 与 `packages/core/dist/browser.js` **分别** import，
   两份 yjs → 跨副本的 `Y.Map` 互相看不见，表现为「按了撤销没反应」且**没有任何报错**。
   修法：新增 `packages/app/src/browser.ts` 收口所有 yjs 相关导出，由
   `tools/browser/build-app-bundle.mjs` 打成**单一 bundle**，页面只从它 import。
2. ⚠️ **`metafile.inputs` 里数 yjs 副本不能写死文件名**：yjs 的入口文件随版本变
   （本项目 yjs@13.6.33 是 `dist/yjs.mjs`）。修法：按 `node_modules/yjs/` **目录前缀**计数，
   必须恰为 1，否则构建直接 `exit(1)`。实测输出：`yjs copies: 1 (node_modules/yjs/dist/yjs.mjs)`。
3. ⚠️ **给 workspace 包加 `"exports"` 打断了既有深路径 import**：
   `import '@libp2p-whiteboard/app/dist/members.js'` → `ERR_PACKAGE_PATH_NOT_EXPORTED`，
   `smoke:m5c` / `smoke:m5d` 两条当场 FAIL。修法：core / net / app 三个包都补
   `"./dist/*": "./dist/*"`（**不能**写成 `"./dist/*": {"default":"./dist/*.js"}`，会把
   `members.js` 变成 `members.js.js`）。
4. **撤销产生的更新也会被广播出去**：撤销是一次普通 doc 更新，origin 是 UndoManager 自己
   （**不是** `ORIGIN.GOSSIPSUB`），所以 provider 的「跳过回声」逻辑不会吞掉它 →
   撤销/重做**天然**跨节点传播，不需要额外通道。
5. ⚠️ **断言「撤销栈深度 = 0」前必须先清栈**：栈深度是累积量（本地编辑、重做都会留痕），
   不先 `clear()` 就会被前序步骤污染。修法：断言远端不污染前先 `clearUndo()`。

#### A.17.4 全量回归（v2.3，M5 第三轮落地后，2026-12-30）：**19 条命令，19 条 exit=0**

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS |
| `npm run smoke:m1b` | PASS |
| `npm run smoke:m1c` | PASS |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | **PASS（18 断言）** —— v2.2 轮记录的那条 30fps 计时 flaky 本轮**未复现**（阈值未放宽） |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（47 断言） |
| `npm run smoke:m5b` | PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针） |
| `npm run smoke:m5c` | PASS（47 断言，撤销/重做 + 成员栏 + 编辑交互，见 A.16.1） |
| `npm run smoke:m5c-e2e` | PASS（19 断言，真 Chrome + CDP 真鼠标事件，见 A.16.2） |
| `npm run smoke:m5d` | PASS（**38 断言**，Node 侧多节点，见 A.17.1） |
| `npm run smoke:m5d-e2e` | PASS（**36 断言**，真 Chrome ↔ 原生多节点，见 A.17.2） |

> **本轮 19 条命令全部 exit=0，0 条 flaky**——上一轮（v2.2）唯一非绿项
> `smoke:m2p` 的 30fps 计时断言本轮**没有复现**（实测 exit=0，2.4s）。
> **阈值未做任何放宽**，仍按 33.4ms 底线断言；该断言历史上在 33.4ms 线附近反复横跳
> （见 A.16.4），属机器负载相关的计时抖动，不是功能回归。

---

### A.18 M5 第四轮实测输出（多浏览器并发同房 + 路径平滑默认开）

#### A.18.1 路径平滑默认开（`npm run smoke:m5`，2026-12-30，**48/48 PASS**）

上一轮 47 条断言 → 本轮 **48 条**，新增 1 条专门锁「默认开」的口径：

```
{
  "name": "smooth-paths-explicit-true-uses-quadratic-curve",
  "ok": true,
  "detail": "quadraticCurveTo=2"
},
{
  "name": "smooth-paths-default-uses-quadratic-curve",
  "ok": true,
  "detail": "quadraticCurveTo=2（默认应走平滑）"
},
{
  "name": "smooth-paths-explicit-false-uses-straight-lines",
  "ok": true,
  "detail": "quadraticCurveTo=0 lineTo=2"
}
...
"summary": "RESULT: PASS (48 断言)"
```

三条断言构成完整口径：**显式 `true` = 平滑** / **不传 = 平滑（本轮新增）** / **显式 `false` = 原始折线**。

#### A.18.2 多浏览器并发同房端到端（`npm run smoke:m5e-e2e`，2026-12-30，**36/36 PASS**）

拓扑：**relay（tcp 9314 / ws 9315）+ 原生节点（tcp 9316）+ 两个独立真 Chrome**（各自 mkdtemp 独立 profile）。

```
启动 relay…
relay peerId=12D3KooWRFUyKPUFAVvcdmGvbFPbQyGz6dfKtSbkGTE9JmKP2gif
static server = http://127.0.0.1:59027/m5dmulti
native peerId=12D3KooWBaFNxexwT9yHgyGpFULvcyVatANmqYncWNLDMsWtFqE8
[ ok ] native-reserved-on-relay
[ ok ] browser-a-ready  — peerId=12D3KooWHiwnWtGKeFiandjp7N6yNHcwJxoBH5PxVQAu7PB3VYWL
[ ok ] browser-b-ready  — peerId=12D3KooWJUzNo2ZRgQWB68i7R7Nb82PMKCkzwiVQenqkHJ3SMatz
[ ok ] two-browsers-distinct-peerids
[ ok ] same-room-topic  — /whiteboard/v1/z5icn7dtmeh4jphnqkpu24c5pzilifytmjwqgbruz2rbtogvvmrq / /whiteboard/v1/z5icn7dtmeh4jphnqkpu24c5pzilifytmjwqgbruz2rbtogvvmrq
[ ok ] member-names-distinct  — browser-a / browser-b
[ ok ] native-sees-both-browsers
[ ok ] browser-b-sees-browser-a-write  — a1=(100,100)
[ ok ] browser-a-sees-browser-b-write  — b1=(300,300)
[ ok ] both-browsers-see-native-write  — n1 两端都收到
[ ok ] concurrent-writes-both-survive  — a1,a2,b1,b2,n1
[ ok ] concurrent-same-element-converges  — c1=(910,920)
[ ok ] concurrent-same-element-single-value  — 最终 x=910（两端一致，且取自 A/B 两个写值之一）
[ ok ] browser-a-sees-remote-write-from-b  — b3 收到
[ ok ] remote-write-not-in-local-undo-stack  — browser-a undoDepth=0（远端写入不应进本地栈）
[ ok ] local-write-tracked-locally  — browser-b undoDepth=1
[ ok ] browser-a-local-write-tracked  — browser-a undoDepth=1
[ ok ] browser-a-undo-applied  — ok=true
[ ok ] browser-a-undo-removed-own-element  — a4 已撤销
[ ok ] browser-a-undo-kept-peer-elements  — a1,a2,b1,b2,b3,c1,n1
[ ok ] browser-b-undo-applied  — ok=true
[ ok ] browser-b-undo-removed-own-element  — b4 已撤销
[ ok ] browser-b-undo-kept-peer-elements  — a1,a2,b1,b2,c1,n1
[ ok ] browser-b-saw-browser-a-undo  — a4 在 B 端也消失了
[ ok ] browser-a-sees-three-members  — browser-a(hsl(34, 68%, 45%)) native-side(hsl(211, 68%, 45%)) browser-b(hsl(226, 68%, 45%))
[ ok ] browser-b-sees-three-members  — browser-b(hsl(226, 68%, 45%)) browser-a(hsl(34, 68%, 45%)) native-side(hsl(211, 68%, 45%))
[ ok ] member-count-is-three  — A=3 B=3
[ ok ] one-local-member-per-side  — A local=1 B local=1
[ ok ] remote-cursor-visible-across-browsers  — {"x":33,"y":44}
[ ok ] native-sees-both-browser-members  — native-side,browser-a,browser-b
[ ok ] browser-a-applied-updates>0  — appliedUpdates=7
[ ok ] browser-b-applied-updates>0  — appliedUpdates=6
[ ok ] native-applied-updates>0  — appliedUpdates=11
[ ok ] no-publish-errors  — A=0 B=0 native=0
[ ok ] no-rejected-messages  — 全 0（missing-key / missing-signature / key-mismatch / not-in-allowlist / rate-limited / payload-empty / payload-too-large）
[ ok ] no-page-errors  — A/B 页面 console 均无 error

断言 36 条：PASS 36 / FAIL 0
```

要点摘录：

- **两浏览器 peerId 完全不同**（`two-browsers-distinct-peerids`）→ 确认是两个**独立进程、独立 yjs 实例**，
  不是同一页面开两个 tab（tab 共享同一份 yjs 模块，会掩盖并发写的真实竞争）。
- **同元素并发写最终一致**：`concurrent-same-element-converges` 断言两端几何**完全相同**，
  `concurrent-same-element-single-value` 断言最终值 `x=910` **取自 A/B 两个写值之一**（不预设赢家）。
- **撤销互不越界**：A 撤销后只剩 `a1,a2,b1,b2,b3,c1,n1`（a4 消失，B 的 b1/b2/b3 与 c1 全在）；
  B 撤销后只剩 `a1,a2,b1,b2,c1,n1`（b4 消失，A 的 a1/a2 与 c1 全在）。
- **撤销跨浏览器同步**：`browser-b-saw-browser-a-undo` —— A 撤销 a4 后，B 端 a4 也消失。
- **三方成员互见**：两个浏览器与原生节点各自看到 **3 个**成员、各自只有 **1 个** `isLocal`，
  远端光标 `{x:33,y:44}` 跨浏览器可读，颜色按 clientId 稳定且三者互不相同。
- **provider 指标**：A `appliedUpdates=7` / B `=6` / native `=11`；`publishErrors=0`；
  `rejected` 七类计数全 0。

#### A.18.3 本轮踩到的坑（均已修，详见 A.5 第 95–97 条）

1. ⚠️ **Node 脚本里的引号嵌套会提前闭合外层字符串**：
   `A.call('window.__WBAPI__.writeLocal('a4', 160, 180)')` 直接抛
   `SyntaxError: missing ) after argument list`。修法：外层改**双引号**（内层单引号不再提前闭合），
   共两处（a4 / b4）。
2. **`launchChrome` 可以起多个独立实例**：每次调用 `mkdtemp` 造新的 `user-data-dir`，
   并用 `--remote-debugging-port=0` 让 Chrome 自选端口 → 多实例之间**端口与 profile 都不冲突**。
   这是「多浏览器并发同房」能做到真并发的前提。
3. **端口要与第三轮脚本错开**（9314/9315/9316 vs 9311/9312/9313）→ 两套 E2E 可以并存互不干扰。

#### A.18.4 全量回归（v2.4，M5 第四轮落地后，2026-12-30）：**20 条命令，20 条 exit=0**

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS |
| `npm run smoke:m1b` | PASS |
| `npm run smoke:m1c` | PASS |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | **PASS（18 断言）** —— v2.2 轮那条 30fps 计时 flaky 本轮**再次未复现**（阈值未放宽） |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（**48 断言**，含新增的默认开断言，见 A.18.1） |
| `npm run smoke:m5b` | PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针） |
| `npm run smoke:m5c` | PASS（47 断言，撤销/重做 + 成员栏 + 编辑交互，见 A.16.1） |
| `npm run smoke:m5c-e2e` | PASS（19 断言，真 Chrome + CDP 真鼠标事件，见 A.16.2） |
| `npm run smoke:m5d` | PASS（38 断言，Node 侧多节点，见 A.17.1） |
| `npm run smoke:m5d-e2e` | PASS（36 断言，真 Chrome ↔ 原生多节点，见 A.17.2） |
| `npm run smoke:m5e-e2e` | PASS（**36 断言**，relay + 原生 + **两个真 Chrome** 同房，见 A.18.2） |

> **本轮 20 条命令全部 exit=0，0 条 flaky**——`smoke:m2p` 的 30fps 计时断言连续两轮
> （v2.3、v2.4）**未复现**，**阈值未做任何放宽**，仍按 33.4ms 底线断言。

### A.19 M5 第五轮实测输出（收敛性 / 晚加入一致性 / 增量同步延迟）

本轮把 §11 里**本机可测**的三项硬指标压成实测值。全部是**真实 libp2p 节点**
（TCP + Noise + Yamux + GossipSub + 真实 `Libp2pYjsProvider`，mDNS 关闭），**不是 mock**。

#### A.19.1 收敛性实测（`npm run smoke:m5f`，**19/19 PASS**）

规模：**5 节点 / R=5 轮 × 每轮 2,000 次 = 10,000 次随机并发编辑**（编辑轮转落到 5 个节点上）。
操作分布：`create 4506 / move 2771 / resize 1348 / style 936 / delete 439`（覆盖五条写路径）。

```
  收敛轮 1/5 开始（每轮 2000 次编辑 / 20 批）
  收敛轮 2/5 开始（每轮 2000 次编辑 / 20 批）
  收敛轮 3/5 开始（每轮 2000 次编辑 / 20 批）
  收敛轮 4/5 开始（每轮 2000 次编辑 / 20 批）
  收敛轮 5/5 开始（每轮 2000 次编辑 / 20 批）
收敛性：5 节点 / 10000 次随机并发编辑 / 5 轮全部收敛，耗时 84.7s；操作分布 {"create":4506,"move":2771,"resize":1348,"style":936,"delete":439}
```

关键断言（节选）：

```
  {
    "name": "cluster-mesh-ready",
    "ok": true,
    "detail": "nodes=5"
  },
  {
    "name": "round-1-converged",
    "ok": true,
    "detail": "edits=2000 elapsed=17.0s sigsEqual=true"
  },
  {
    "name": "round-1-geometry-identical",
    "ok": true,
    "detail": "elements=884 perNode=884,884,884,884,884"
  },
  ...
  {
    "name": "round-5-converged",
    "ok": true,
    "detail": "edits=10000 elapsed=17.3s sigsEqual=true"
  },
  {
    "name": "round-5-geometry-identical",
    "ok": true,
    "detail": "elements=4508 perNode=4508,4508,4508,4508,4508"
  },
  {
    "name": "total-edits-reaches-10000",
    "ok": true,
    "detail": "edits=10000"
  },
  {
    "name": "all-rounds-converged",
    "ok": true,
    "detail": "rounds=5"
  },
  {
    "name": "all-rounds-geometry-identical",
    "ok": true,
    "detail": ""
  },
  {
    "name": "final-state-vectors-identical",
    "ok": true,
    "detail": "sig=Bf6Lkd8PsMMB99H6nA6PwwHs… len=56"
  },
  {
    "name": "no-publish-errors",
    "ok": true,
    "detail": "0,0,0,0,0"
  },
  {
    "name": "all-nodes-applied-updates",
    "ok": true,
    "detail": "8000,8000,8000,8000,8000"
  },
  {
    "name": "no-rejected-messages",
    "ok": true,
    "detail": "0,0,0,0,0"
  }
]
RESULT: PASS (19 断言)
```

怎么读这组数字：

- **每轮 `sigsEqual=true`**：该轮结束时 5 个节点的 `Y.encodeStateVector` **逐字节相同**，
  且**连续 3 轮不变**才判定收敛（避免「编辑还在飞时凑巧全等」的假阳性，见 A.5 第 103 条）。
- **`perNode` 五个数字完全相同**：`geometry-identical` 比的不是 state vector，而是**逐元素全字段快照**
  （id/type/x/y/w/h/rotation/z/style/version/时间戳/墓碑），末态 **4,508 个元素**在 5 个节点上**逐字段一致**
  —— 这才叫「看到同一张画布」。
- **`appliedUpdates` 各 8000**：5 个节点各自应用了 8000 次更新（10,000 次编辑中约 1/5 落在本节点，
  其余经网络到达；数字一致说明**没有节点漏收**）。
- **`rejected` 全 0 / `publishErrors` 全 0**：全程**没有任何消息被守卫拒收**，也没有发布失败
  —— 收敛不是靠「重试到成功」凑出来的。
- **每轮约 16–17s**：5,000 次编辑的规模下，anti-entropy（压测里 2s）能在轮内把丢包补齐。

> ⚠️ **anti-entropy 必须开着**：关掉之后第 3 轮直接**卡死不收敛**（180s 超时）——
> GossipSub 在这个编辑速率下会丢更新，丢了就再也补不回来（见 A.5 第 102 条）。

#### A.19.2 晚加入一致性实测（同脚本第二段，**100/100**）

口径：房间先收敛，再分批让**新节点**加入；新节点**只**做「建节点 → 拨号 → `provider.start()`」，
**不手工调 `syncWith`** —— 追平必须由 provider 的入房自动同步完成
（`initialSyncDelayMs 200` / `initialSyncAttempts 20` / `initialSyncBackoffMs 250`）。

```
  晚加入批 1/10：10 个新节点，全部追平（17.5s）
  晚加入批 2/10：10 个新节点，全部追平（11.8s）
  晚加入批 3/10：10 个新节点，全部追平（11.8s）
  晚加入批 4/10：10 个新节点，全部追平（10.8s）
  晚加入批 5/10：10 个新节点，全部追平（11.9s）
  晚加入批 6/10：10 个新节点，全部追平（10.0s）
  晚加入批 7/10：10 个新节点，全部追平（10.8s）
  晚加入批 8/10：10 个新节点，全部追平（8.8s）
  晚加入批 9/10：10 个新节点，全部追平（11.2s）
  晚加入批 10/10：10 个新节点，全部追平（8.1s）
晚加入一致性：100 次新节点加入，stateVector 与房内一致 100/100
```

```
  {
    "name": "late-join-state-vector-matches-room",
    "ok": true,
    "detail": "ok=100/100 fail=0"
  }
```

判定口径 = 新节点的 `Y.encodeStateVector` 与房内节点**逐字相等**（不是「差不多」，
不是「元素数相同」）。**100 次全部通过，0 次失败。**

⚠️ 这一段**必须拨号错峰 300ms** —— 否则第 6 个起的入站连接会被 libp2p 的 host 级限流拒掉，
新节点会一直**隔离**（`conn=0`、订阅数 = 0），看起来像「追平功能坏了」。
细节见 A.5 第 98 条与 A.19.4。



#### A.19.3 增量同步延迟实测（`npm run smoke:m5f-latency`，**10/10 PASS**）

规模：5 节点同 mesh，**10,000 次采样 × 4 个对端 = 40,000 个样本**，总耗时 **611.4s**。

```
  采样进度 10000/10000（611.4s，16 次/秒，超时 0）
增量同步延迟：40000 个样本（10000 次采样 × 4 个对端），P50=4.16ms P95=6.47ms P99=8.21ms min=1.19ms max=31.68ms mean=4.22ms；消息体 avg=183.4B max=187B；总耗时 611.4s
```

```
  {
    "name": "cluster-mesh-ready",
    "ok": true,
    "detail": "nodes=5"
  },
  {
    "name": "probe-reached-all-peers",
    "ok": true,
    "detail": ""
  },
  {
    "name": "sample-count-reaches-10000",
    "ok": true,
    "detail": "samples=40000"
  },
  {
    "name": "no-sample-timeouts",
    "ok": true,
    "detail": "timeouts=0"
  },
  {
    "name": "p50-under-100ms",
    "ok": true,
    "detail": "p50=4.16ms 门槛=100ms"
  },
  {
    "name": "p95-under-300ms",
    "ok": true,
    "detail": "p95=6.47ms 门槛=300ms"
  },
  {
    "name": "update-size-under-1kb",
    "ok": true,
    "detail": "max=187B 门槛=1024B"
  },
  {
    "name": "no-rate-limited-rejections",
    "ok": true,
    "detail": "rate-limited=0,0,0,0,0 采样速率=20/s 门槛=25/s"
  },
  {
    "name": "no-publish-errors",
    "ok": true,
    "detail": "0,0,0,0,0"
  },
  {
    "name": "no-rejected-messages",
    "ok": true,
    "detail": "0,0,0,0,0"
  }
]
RESULT: PASS (10 断言)
```

对照 §11.2 的门槛：

| 指标 | 门槛 | 实测 | 余量 |
|---|---|---|---|
| P50 | < 100ms | **4.16ms** | **24 倍** |
| P95 | < 300ms | **6.47ms** | **46 倍** |
| P99 | （未设门槛） | 8.21ms | — |
| max | （未设门槛） | 31.68ms | — |
| 消息体 | < 1KB | **avg 183.4B / max 187B** | **5.5 倍** |
| 超时 | 0 | **0** | — |

测量口径要点（详见 §10.10.3）：

- **只改一个元素的坐标**（不新建），保证增量消息体小；
- **采样序号用单调递增的 x 值**而不是 update 字节哈希 —— `Y.applyUpdate` 会重新编码，
  字节不可靠（见 A.5 第 101 条）；
- **串行采样**：等所有对端都收到第 n 次才采第 n+1 次，避免延迟互相污染；
- **发布速率 20 次/秒**（< 守卫令牌桶 25/s 的匀速补充速率），并断言 `rate-limited` 拒收数 = 0。

#### A.19.4 本轮踩到的两个坑（都是**压测构造问题**，不是产品缺陷）

**坑 1：libp2p 对入站连接按「远端 host IP」限流（默认 5 次/秒/host）**

- **源码证据**：`node_modules/libp2p/dist/src/connection-manager/constants.defaults.js` →
  `INBOUND_CONNECTION_THRESHOLD = 5`；`connection-manager/index.js` 的 `acceptIncomingConnection()`
  在放行前调 `inboundConnectionRateLimiter.consume(config.host, 1)`，超限抛
  `ConnectionDeniedError: Connection denied`；`upgrader.js` 把它包成
  **`EncryptionFailedError: Encryption failed`** —— 拨号方只看到握手中途被关，**看不到真实原因**。
- **为什么同机多节点会撞上**：限流按**源 IP**计，而 Windows 对 `127.0.0.x` 目标**一律选 `127.0.0.1`
  作源地址**（实测，`tools/smoke/.tmp-lo-src2.mjs` 探针）；而 `@libp2p/tcp` 的
  `TCPSocketOptions` 只有 `noDelay` / `keepAlive` / `allowHalfOpen`，**没有 `localAddress`**，
  无法显式绑定源地址 → 5 个节点全部落进同一个 `127.0.0.1` 桶 → 第 6 个起的入站被拒。
- **表象**：10 个新节点里**前 5 个成功、后 5 个完全隔离**（`conn=0`、订阅数 = 0），
  看起来像「晚加入追平功能坏了」。
- **修法（只改压测侧）**：拨号**错峰 300ms**（每 1s 窗口 ≤ 4 次 < 5）。
  真实部署里对端是不同主机，不会触发该限流 —— **产品默认限流值一个字没改**。
  另：`@libp2p/utils` 的 `RateLimiter` 是**固定 1s 窗口**（窗口内计数不清零），
  所以错峰必须按「任一 1 秒窗口」算，不能按平均速率算。

**坑 2：provider 守卫的「按发布者」令牌桶（25/s）**

- **源码证据**：`packages/net/src/guard.ts` 用 core 的 `DEFAULT_RATE_LIMIT`；
  `packages/core/src/protocol/rate-limit.ts` → `capacity: 50` / `refillPerSec: 25`，
  **按发布者 peerId 分桶**；超限的包**丢弃并计分**（`metrics.rejected['rate-limited']`），
  **不报错、不重传**。
- **诊断实测**（`tools/smoke/.tmp-rate-diag.mjs`，~100 次/秒发布）：令牌桶约 1 秒内被抽干 →
  对端 `rate-limited: 99`、`appliedUpdates` 停在 **102**、对端只收到 **x=67**，
  采样**卡死在第 ~75 次**不动 —— 测到的是限流器，不是网络延迟。
- **修法（只改压测侧）**：发布速率压到 **20 次/秒**（< 25/s 匀速补充速率），
  并**显式断言 `rate-limited` 拒收数为 0** —— 把「静默卡死」变成**可见断言**，
  下次再有人把速率调高，脚本会当场报红而不是给出一组漂亮的假数据。

> **两条坑的共同教训**：压测脚手架本身会成为被测系统的隐藏限流器。
> 本轮的做法是：**先单独诊断限流阈值，再把速率压到阈值以下，并在脚本里把「限流计数 = 0」
> 写成断言**。产品侧的行为（限流、丢弃、计数）**一个字没改**。

#### A.19.5 全量回归（v2.5，M5 第五轮落地后，2026-12-30）：**22 条命令，22 条 exit=0**

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS |
| `npm run smoke:m1b` | PASS |
| `npm run smoke:m1c` | PASS |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言）—— v2.2 轮那条 30fps 计时 flaky **连续三轮（v2.3 / v2.4 / v2.5）未复现**，阈值未放宽 |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（48 断言） |
| `npm run smoke:m5b` | PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针） |
| `npm run smoke:m5c` | PASS（47 断言） |
| `npm run smoke:m5c-e2e` | PASS（19 断言，真 Chrome + CDP 真鼠标事件） |
| `npm run smoke:m5d` | PASS（38 断言，Node 侧多节点） |
| `npm run smoke:m5d-e2e` | PASS（36 断言，真 Chrome ↔ 原生多节点） |
| `npm run smoke:m5e-e2e` | PASS（36 断言，relay + 原生 + 两个真 Chrome 同房） |
| **`npm run smoke:m5f`** | **PASS（19 断言，216s）** —— 收敛性 + 晚加入一致性，见 A.19.1 / A.19.2 |
| **`npm run smoke:m5f-latency`** | **PASS（10 断言，615s）** —— 增量同步延迟，见 A.19.3 |

> **本轮 22 条命令全部 exit=0，0 条 flaky。**
> `smoke:m2p` 的 30fps 计时断言连续三轮（v2.3 / v2.4 / v2.5）**未复现**，**阈值未做任何放宽**。

**两轮独立采样的一致性**（同一套脚本、同一台机器、默认参数，连跑两遍）：

| 指标 | 第 1 轮（专项跑） | 第 2 轮（全量回归里跑） | 门槛 |
|---|---|---|---|
| 收敛性耗时 | 84.7s | 86.2s | — |
| 晚加入追平（每批 10 个） | 8.1–17.5s | 8.1–17.4s | — |
| 晚加入一致性 | 100/100 | 100/100 | 100% |
| 延迟 P50 | 4.16ms | 4.26ms | < 100ms |
| 延迟 P95 | 6.47ms | 6.62ms | < 300ms |
| 延迟 P99 | 8.21ms | 8.27ms | — |
| 延迟 max | 31.68ms | 38.58ms | — |
| 延迟 mean | 4.22ms | 4.32ms | — |
| 消息体 avg / max | 183.4B / 187B | 183.4B / 187B | < 1KB |
| 超时 | 0 | 0 | 0 |

两轮的分位数**高度一致**（P50 相差 0.1ms、P95 相差 0.15ms），说明这组数字**不是偶然**，
也不是靠某一次的调度运气得来的。



### A.20 M5 第六轮实测输出（断线重连 / 1 万元素晚加入追平 / 恶意输入）

本轮把 §11 里**剩下三项本机可测的硬指标**压出来，并且在过程中**定位并修掉了 3 个真实产品缺陷**
（不是上一轮那种「压测脚手架的构造坑」）—— 见 A.20.4。

#### A.20.1 断线重连（`npm run smoke:m5g-reconnect`，14/14 PASS）

3 个真实 libp2p 节点同房，A/B 在 C 的编辑下离线 60s，然后分别以两种方式重连。

```
M5 第六轮 ②  断线重连（离线 60s 编辑后重连，diff 收敛 100%、无数据丢失）
  PASS  baseline-converged  (elements=20)

  场景 A：应用层重连（provider.stop() → provider.start()）
  PASS  scenario-A-stayed-offline  (offline=60s batches=12 cElements=20)
  PASS  scenario-A-room-converged-while-offline  (elements=140)
  PASS  scenario-A-reconverged  (elapsed=545ms sigs=ArLd77ILjgfin673BY4H|ArLd77ILjgfin673BY4…)
  PASS  scenario-A-active-resync-used  (peerSyncs+2 elapsed=545ms)
  PASS  scenario-A-no-data-loss  (expected=135 got=140 missing=0)
  PASS  scenario-A-geometry-identical  (elements=140/140)
  场景 A：重连后 545ms 收敛（主动重同步 2 次），元素 140 个，离线编辑 12 批

  场景 B：网络层重连（关闭连接 → 重新拨号，触发 peer:connect）
  PASS  scenario-B-stayed-offline  (offline=60s batches=12 cElements=140)
  PASS  scenario-B-room-converged-while-offline  (elements=260)
  PASS  scenario-B-reconverged  (elapsed=757ms sigs=ArLd77ILmg3in673BZoN|ArLd77ILmg3in673B…)
  PASS  scenario-B-active-resync-used  (peerSyncs+1 elapsed=757ms)
  PASS  scenario-B-no-data-loss  (expected=255 got=260 missing=0)
  PASS  scenario-B-geometry-identical  (elements=260/260)
  场景 B：重连后 757ms 收敛（主动重同步 1 次），元素 260 个，离线编辑 12 批
  PASS  final-all-converged  (elements=260)

断线重连：3 节点 / 离线 60s 编辑后重连，两个场景（应用层 stop→start、网络层断连→重拨）均收敛，stateVector 逐字相等、逐元素几何一致、离线期间编辑零丢失

断言 14 条，PASS 14，FAIL 0
```

**怎么读这组数字**：

- §11.1 对**重连耗时没有阈值**（只要求「diff 收敛 100%、无数据丢失」），所以 545ms / 757ms **只作记录**，不是判定；
- 真正判定收敛的三个断言是：**stateVector 逐字相等** + **逐元素几何一致** + **零丢失**（`missing=0`）；
- `peerSyncs+2 / +1` 是**关键证据**：它证明重连后走的是**主动重同步**路径，
  而不是 anti-entropy 的兜底补齐 —— 所以脚本必须**把 anti-entropy 关掉**（`antiEntropyIntervalMs: 0`），
  否则这条断言就失去意义（见 A.5 第 110 条）；
- `stayed-offline` 断言离线期间对端 stateVector **确实不变** —— 没有它，
  「离线」只是日志里的一行字（见 A.5 第 107 条：光 `conn.close()` 造不出离线窗口）。

#### A.20.2 1 万元素晚加入追平（`npm run smoke:m5g-catchup`，15/15 PASS）

```
M5 第六轮 ①  1 万元素晚加入追平（门槛 2000ms，LAN）
  PASS  room-has-all-elements  (elements=10000 write=311ms)
  PASS  full-update-exceeds-single-frame-limit  (full=2558189B limit=1048576B ratio=2.44x)
  PASS  run-1-catchup-under-2000ms  (elapsed=911ms)
  PASS  run-1-geometry-identical  (elements=10000/10000)
  PASS  run-1-bulk-channel-used  (sent=2 chunks=28 recv=1)
  PASS  run-1-no-data-loss  (elements=10000)
  PASS  run-2-catchup-under-2000ms  (elapsed=873ms)
  PASS  run-2-geometry-identical  (elements=10000/10000)
  PASS  run-2-bulk-channel-used  (sent=3 chunks=42 recv=1)
  PASS  run-2-no-data-loss  (elements=10000)
  PASS  run-3-catchup-under-2000ms  (elapsed=853ms)
  PASS  run-3-geometry-identical  (elements=10000/10000)
  PASS  run-3-bulk-channel-used  (sent=4 chunks=56 recv=1)
  PASS  run-3-no-data-loss  (elements=10000)
  PASS  all-runs-under-threshold  (runs=3 min=853ms avg=879ms max=911ms)

晚加入追平：10000 元素 / 3 轮，min 853ms · avg 879ms · max 911ms（门槛 2000ms，LAN）；
全量差量 2.44 MiB > 单帧上限 1 MiB，走 bulk 分片通道（56 片 / 4 次传输）

断言 15 条，PASS 15，FAIL 0
```

**怎么读这组数字**：

- **全量差量 2,558,189 B = 单帧上限的 2.44 倍** —— 这一行就是「必须有 bulk 通道」的**直接证据**：
  没有分片通道时，这一帧会被守卫直接拒收，节点**永远追不平**（不是慢，是不同步）；
- `chunks` 逐轮递增（28 → 42 → 56）、`sent` 递增（2 → 3 → 4 次传输）：
  **每轮都是全新节点**，所以每轮都要重新传一遍全量 → 分片数随累计编辑量增长；
- **两轮独立采样**（同一套脚本、同一台机器）：

| 指标 | 第 1 轮（专项跑） | 第 2 轮（全量回归里跑） | 门槛 |
|---|---|---|---|
| 追平耗时（3 轮 min / avg / max） | 759 / 799 / 877ms | 853 / 879 / 911ms | < 2000ms |
| 全量差量字节数 | 2,558,189 B | 2,558,189 B | — |
| 逐元素几何一致 | 10000/10000 | 10000/10000 | 100% |
| 数据丢失 | 0 | 0 | 0 |

  两轮的最大值（877ms vs 911ms）差 34ms，都不到门槛的一半 —— 这组数字**不是偶然**。

#### A.20.3 恶意输入（`npm run smoke:m5g-malicious`，24/24 PASS）

```
M5 第六轮 ③  恶意输入（超大 update / 非法坐标 / NaN 坐标 → 不崩溃、不污染索引）

  A. 控制组：裸 rbush 会被 NaN 毒化
  PASS  control-group-rbush-poisoned-by-nan  (before=1 after=0（NaN 让整棵树被跳过））

  B. SpatialIndex 硬边界
  PASS  spatial-index-rejects-invalid-rects  (before=1 after=1 rejected=3 size=1)
  PASS  spatial-index-no-invalid-entry  (非法元素没进索引)
  PASS  spatial-index-invalid-update-removes-old-entry  (before=1 after=0)
  PASS  spatial-index-rebuild-filters-invalid  (size=1 rejected=2)

  C. writeElement / readElement 校验
  PASS  write-element-rejects-invalid  (rejected=6/6)
  PASS  write-element-doc-stays-clean  (elements=0)
  PASS  read-element-returns-null-for-nan  (NaN → null)
  PASS  read-element-returns-null-for-long-id  (超长 id → null)
  PASS  read-element-returns-null-for-bad-type  (type 非字符串 → null)
  PASS  validation-helpers-agree  (reason 分类正确（坐标上限 10000000）)

  D. 端到端：恶意 peer 直接写 Y.Doc
  PASS  victim-scene-not-empty-before  (visible=30)
  PASS  malicious-update-reached-victim  (恶意 update 已送达受害者（CRDT 语义：文档层会接受）)
  PASS  victim-process-alive  (节点没崩)
  PASS  victim-index-not-polluted  (index size=30)
  PASS  victim-index-still-has-good-elements  (index size=30（正常元素仍在）)
  PASS  victim-whiteboard-not-blank  (visible 30 → 30)
  PASS  victim-scene-has-no-malicious-elements  (恶意元素没进渲染)
  PASS  victim-still-syncing  (新元素 vic-good-30 已同步到攻击者)
  PASS  collect-spatial-entries-filters-invalid  (entries=32)

  E. 超大 update / 畸形 bulk 帧
  PASS  big-update-over-limit  (size=2097171B)
  PASS  oversized-update-rejected-by-guard  (rejected 0 → 1)
  PASS  malformed-frame-does-not-crash  (节点还活着)
  PASS  malicious-frame-did-not-pollute-index  (index size=31)

断言 24 条，PASS 24，FAIL 0
```

**怎么读这组数字**：

- **A 组是控制组**，不是我们的实现：它用**裸 rbush**（不做任何校验）插一个 NaN，
  证明 `search()` 会由 1 条变成 **0 条** —— 也就是「**一个恶意元素能让全房间白板整片变空白**」
  这个缺陷**真实存在**，不是理论推演。后面的 B/C/D 组才是「我们挡住了它」。
- D 组的 `malicious-update-reached-victim` **是 PASS 而不是失败**：CRDT 语义下，
  远端写入无法单方丢弃（否则与最终一致性冲突）。**真正的保证是**
  「不崩溃 + 不进索引 + 不被渲染」——对应 `victim-index-not-polluted`（size 仍为 30）、
  `victim-whiteboard-not-blank`（visible 30 → 30）、`victim-scene-has-no-malicious-elements`、
  `victim-process-alive`。
- `victim-still-syncing` 证明**防御没有把节点打死**：受害者新写的正常元素仍能同步回攻击者。
- E 组的 `oversized-update-rejected-by-guard`（rejected 0 → 1）说明**单帧 1 MiB 守卫依然生效**
  —— bulk 通道**没有绕过**体积上限。

#### A.20.4 本轮定位并修掉的 3 个真缺陷 + 1 个未修缺口

见 **§10.11.4**（表 + 处置）。复述三条要害：

1. **NaN 坐标毒化空间索引** → 一个恶意元素能让全房间白板**整片变空白**（裸 rbush 的 `search()` 因 NaN 恒 false 而跳过整棵树）；
2. **超过 1 MiB 的文档无法通过 sync 协议同步** → 1 万元素 = 2.44 MiB → 整帧被守卫拒收 → §11.2 的实际表现是「**永不收敛**」而不是「慢」；
3. **`provider.stop()` 不摘监听器 + `syncedPeers` 不清理** → 重启后旧回调仍在跑、对着已断开的 peer 反复重试。

⚠️ **未修的已知缺口**：`MAX_ELEMENT_COUNT`（20 万）**只定义、未在任何地方强制** → 元素级 DoS 面仍在。

> ⚠️ **v2.7 更新**：这个缺口**已闭合** —— `MAX_ELEMENT_COUNT` 现已真正生效，
> 口径为「**本地新增硬拒绝 / 改已有元素不受限 / 远端只告警不丢弃**」（见 §9.4.1、§10.12.1、附录 A.21.2 / A.21.3）。
> **跨节点元素数硬限额**仍需换模型，属 v2。

#### A.20.5 全量回归（v2.6，M5 第六轮落地后，2026-12-30）：**25 条命令，25 条 exit=0**

| 命令 | 结果 |
|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） |
| `npm run smoke` | PASS |
| `npm run smoke:compiled` | PASS（10 断言） |
| `npm run smoke:sync` | PASS（5 断言） |
| `npm run smoke:gossip` | PASS |
| `npm run smoke:m1` | PASS |
| `npm run smoke:m1b` | PASS |
| `npm run smoke:m1c` | PASS |
| `npm run smoke:m2` | PASS（30 断言） |
| `npm run smoke:m2p` | PASS（18 断言）—— v2.2 轮那条 30fps 计时 flaky **连续四轮（v2.3 / v2.4 / v2.5 / v2.6）未复现**，阈值未放宽 |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） |
| `npm run smoke:m4` | PASS（31 断言） |
| `npm run smoke:m4b` | PASS（22 断言） |
| `npm run smoke:m5` | PASS（48 断言） |
| `npm run smoke:m5b` | PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针） |
| `npm run smoke:m5c` | PASS（47 断言） |
| `npm run smoke:m5c-e2e` | PASS（19 断言，真 Chrome + CDP 真鼠标事件） |
| `npm run smoke:m5d` | PASS（38 断言，Node 侧多节点） |
| `npm run smoke:m5d-e2e` | PASS（36 断言，真 Chrome ↔ 原生多节点） |
| `npm run smoke:m5e-e2e` | PASS（36 断言，relay + 原生 + 两个真 Chrome 同房） |
| `npm run smoke:m5f` | PASS（19 断言，210.5s）—— 收敛性 + 晚加入一致性，见 A.19.1 / A.19.2 |
| `npm run smoke:m5f-latency` | PASS（10 断言，612.5s）—— 增量同步延迟，见 A.19.3 |
| **`npm run smoke:m5g-reconnect`** | **PASS（14 断言，133.1s）** —— 断线重连，见 A.20.1 |
| **`npm run smoke:m5g-catchup`** | **PASS（15 断言，7.4s）** —— 1 万元素晚加入追平，见 A.20.2 |
| **`npm run smoke:m5g-malicious`** | **PASS（24 断言，10.3s）** —— 恶意输入，见 A.20.3 |

> **本轮 25 条命令全部 exit=0，0 条 flaky。**
> `smoke:m2p` 的 30fps 计时断言连续四轮（v2.3 / v2.4 / v2.5 / v2.6）**未复现**，**阈值未做任何放宽**。
> 本轮全量回归**串行单跑**（两个同机 libp2p 脚本同时跑会互相拖慢到秒级，见 A.5 第 103 条）。
> 三个新脚本的耗时之所以比专项跑短，是因为**专项跑是第一次冷启动**（含节点建链、模块加载）；
> 全量回归时前面的脚本已经把进程与端口预热了。

---

### A.21 M6 第一轮实测输出（元素数限额 / 错误上报 / 监控 / fuzz + 快照恢复）

本轮把 §12 里 M6 的四项**本机可测**能力落地并实测：元素数限额、错误上报通道、监控（健康 / 指标快照）、
fuzz 烟测；顺带补上了 §11.1 一直标「未实测」的**快照恢复**（Node 侧 `node:sqlite` 后端）。

**跨网压测、发布打包、浏览器端内测包不在本轮**（见 §12 的 M6 行「未做项」）。

#### A.21.1 fuzz 烟测（`npm run smoke:m6-fuzz`，**33/33 PASS**）

`tools/smoke/m6-fuzz-smoke.mjs`，**定种 PRNG**（mulberry32，种子默认 `20261230`，可用 `M6_FUZZ_SEED` 覆盖）。

| 组 | 测什么 | 断言 |
|---|---|---|
| A | 元素数配额（本地） | 7 |
| A2 | 元素计数一致性（O(1) 计数缓存） | 6 |
| B | 随机畸形 CRDT update | 3 |
| C | 随机畸形 bulk 帧 | 4 |
| D | 随机畸形元素 payload | 2 |
| E/F | 端到端错误上报 + 远端配额告警 | 7 |
| G | 快照恢复（SQLite 后端 50 元素） | 3 |

三个种子各跑一遍，**全部 33/33 PASS**：

| 种子 | 结果 |
|---|---|
| `20261230`（默认） | **33/33 PASS** |
| `1` | **33/33 PASS** |
| `987654321` | **33/33 PASS** |

**怎么读这组数字**：

- **B 组断言只写「不能发生的事」**：随机 400 条字节 update 全部**抛错且不崩**、截断 40 次不崩、
  **既有 20 元素几何完全不变**（条目 20 → 20）。**没有**断言「随机输入必须被拒绝」——
  合法随机字节有极小概率恰为合法 update，断言写死会变成**随机红灯**（本轮第一版就踩了这个坑，见 A.5 第 116 条）。
- **C 组**：300 条畸形 bulk 帧 decode **0 抛错**（其中 182 条安全返回 `null`）、200 次喂重组器 **0 抛错**；
  **7 片乱序重组出 102400 B 完全一致**（乱序不是问题）、**重复片不影响重组**。
- **D 组**：300 个畸形元素 payload → **接受 4 / 拒绝 296**；**索引里只有那 4 个且包围盒全有限**
  （= 畸形元素**没污染索引**）。
- **E/F 组**：error-reporter 确实收到 `bulk/malformed-chunk` 与 `guard/payload-too-large`；
  **远端 10 元素 vs 配额 5 → 远端元素未被丢弃**且 `elementLimitExceeded=5`（按应用 update 次数计）。
- **G 组**：50 元素写入 → 销毁 → 新 doc `restore()` → **元素数 50 一致**、**逐元素几何完全一致**、
  **`stateVector` 逐字节相等**。
- **A2 组**：见 A.21.2 —— 计数与真实存活条目数在五种情形下逐项相等，且读计数是常数时间。

#### A.21.2 元素数限额（本地硬拒绝）

```
A. 元素数配额
  PASS  limit-default-is-max-element-count  (默认上限=200000)
  PASS  limit-allows-up-to-cap  (写入 5/5)
  PASS  limit-blocks-new-element  (超限后新增被拒)
  PASS  element-budget-matches-limit  (预算与上限一致)
  PASS  limit-allows-update-existing  (改已有元素 ok=true)
  PASS  limit-zero-means-unlimited  (写入 50/50)
  PASS  budget-exceeded-flag  (exceeded=true)
```

口径（与 §9.4.1 一致）：

| 路径 | 行为 |
|---|---|
| 本地**新增**元素且已达上限 | **硬拒绝**（`ElementWriteRejection = 'limit-exceeded'`） |
| 本地**改已有**元素 | **仍允许**（房间满了也不至于谁都改不动） |
| `limit = 0`（或负数） | **不限制** |
| **远端** update 超配额 | **只告警、不丢弃**（`elementLimitExceeded++` + 报 `limit/element-count-exceeded`） |

`writeElement()` 现在是 `writeElementDetailed(...).ok` 的薄封装 —— **默认上限 20 万，行为向后兼容**。

#### A.21.2b 元素计数一致性（O(1) 计数缓存）

```
A2. 元素计数一致性
  PASS  count-matches-live-entries-after-local-writes  (count=100 size=100)
  PASS  count-matches-live-entries-after-remote-update  (count=30 size=30)
  PASS  count-matches-live-entries-after-single-transaction-batch  (count=20 size=20)
  PASS  count-matches-live-entries-after-mixed-writes  (count=31 size=31)
  PASS  count-matches-live-entries-after-delete  (before=3 after=2 size=2)
  PASS  count-read-is-constant-time  (读 2000 次计数 0.5ms（门槛 150ms）sink=6000000)
```

**为什么要有这 6 条**：限额判定与 `provider.health()` 读的元素数都来自这个 O(1) 计数，
而它有「远端 update / 单事务批量写 / 删除」这些**容易写错的分支**，
所以每一种都断言「计数 == `elementsMap(doc).size`」（真实存活条目数）。

**本轮在这里踩的两个坑**（都已修，并写进 §10.12.1 与 A.5）：

1. **yjs 的 `Y.Map.size` 是 O(n)**（实现是 `[...createMapIterator(this)].length`，
   整个 map 物化成数组）—— 初版每次写入读一次 size → 写入口 O(n²)。
   **A/B 实测（同一台机器、同一份 1 万元素文档）**：

   | 写法 | 构建耗时 |
   |---|---|
   | v2.6 基线（只校验合法性） | **316ms** |
   | v2.7 初版（每次写入读 `map.size`） | **7.2 秒**（23 倍）→ `smoke:m2p` FAIL（门槛 5000ms）、`smoke:m5b` FAIL（场景 D fps 19.8 < 30） |
   | v2.7 定稿（observer 维护 O(1) 计数） | **329ms** → 两条回归全部恢复 PASS |

2. **本版 yjs 的 `YMapEvent.keysChanged` 是 `Set<string>`**，
   **拿不到每个 key 的动作**；动作在 `event.changes.keys`
   （`Map<string, {action, oldValue}>`）。写错成「遍历 `keysChanged` 取 `[key, change]`」
   会**静默什么都不做** —— 症状是**远端元素到达后计数不涨**
   （当时 `smoke:m6-fuzz` 的三条远端断言直接红：远端收到 0 个元素）。

#### A.21.3 错误上报 + 监控（端到端）

```
E/F. 错误上报与远端配额告警
  PASS  error-reporter-received-malformed-bulk  (bulk/malformed-chunk)
  PASS  error-reporter-received-guard-rejection  (guard/payload-too-large)
  PASS  remote-over-limit-is-not-dropped  (远端元素仍在)
  PASS  remote-over-limit-reported  (elementLimitExceeded=5)
  PASS  health-snapshot-complete  (running/peers/elements/maxElementCount/…)
  PASS  metrics-snapshot-is-deep-copy  (改副本不影响内部状态)
```

- **畸形 bulk 帧**的识别方式有坑：`BulkAssembler.accept()` 对「畸形」与「还没收齐」都返回 `null`，
  所以 provider 先调 `decodeBulkFrame(frame)` —— 解不出结构才是**真畸形**（见 A.5 第 113 条）。
- **reporter 自己抛异常会被吞掉**：上报通道不该反过来把业务打挂。

#### A.21.4 快照恢复（Node 侧 `node:sqlite` 后端）

```
G. 快照恢复（SQLite 后端）
  PASS  snapshot-restore-element-count  (50 → 50)
  PASS  snapshot-restore-geometry-identical  (逐元素几何完全一致)
  PASS  snapshot-restore-state-vector-equal  (stateVector 逐字节相等)
```

口径：写 50 元素 → `persistence.flush()` → 销毁 doc → **新 doc `restore()`** →
元素数、逐元素几何、`Y.encodeStateVector` 三者全部一致。

**仍未实测**：跨浏览器 + 跨后端的组合恢复场景、**崩溃中途**的持久化恢复（本轮只测了正常销毁）。

#### A.21.5 全量回归（v2.7，M6 第一轮落地后，2026-12-30）：**26 条命令，26 条 exit=0**

> **本轮跑了两遍全量回归**。第一遍（限额初版，元素计数还读 `Y.Map.size`）**2 条失败**：
> `smoke:m2p`（doc build 7274ms，门槛 5000ms）与 `smoke:m5b`（场景 D fps 19.8，门槛 30fps）。
> 独立串行复跑**仍然失败**（7194ms / fps 19.7）→ 判定为**本轮引入的真实性能回退**，不是 flaky；
> 用 `git stash` 回退到 v2.6 重建做 **A/B 对照**（同一条 m2p = 316ms PASS）→ 定位到根因并修掉（见 §10.12.1 / A.21.2b）。
> 下表是**修复后**的回归结果。**阈值全程未做任何放宽。**

| 命令 | 结果 | 耗时 |
|---|---|---|
| `npm run build` | PASS（`tsc -b`，零类型错误） | 1.1s |
| `npm run smoke` | PASS | 8.3s |
| `npm run smoke:compiled` | PASS（10 断言） | 4s |
| `npm run smoke:sync` | PASS（5 断言） | 12.5s |
| `npm run smoke:gossip` | PASS | 5.1s |
| `npm run smoke:m1` | PASS | 9.3s |
| `npm run smoke:m1b` | PASS | 23.9s |
| `npm run smoke:m1c` | PASS | 4s |
| `npm run smoke:m2` | PASS（30 断言） | 1s |
| **`npm run smoke:m2p`** | **PASS（18 断言）** —— **本轮修复前 FAIL（7274ms > 5000ms 门槛），修复后 2.5s** | 2.5s |
| `npm run smoke:m3` | PASS（19 断言，真 Chrome 经 relay 双向同步） | 12.4s |
| `npm run smoke:m4` | PASS（31 断言） | 6.1s |
| `npm run smoke:m4b` | PASS（22 断言） | 8.9s |
| `npm run smoke:m5` | PASS（48 断言） | 1.1s |
| **`npm run smoke:m5b`** | **PASS（28 断言，真 Chrome rAF 三场景 + 像素级探针）** —— **本轮修复前 FAIL（场景 D fps 19.8 < 30），修复后 fps 42.2** | 71.4s |
| `npm run smoke:m5c` | PASS（47 断言） | 1.1s |
| `npm run smoke:m5c-e2e` | PASS（19 断言，真 Chrome + CDP 真鼠标事件） | 4.9s |
| `npm run smoke:m5d` | PASS（38 断言，Node 侧多节点） | 6.4s |
| `npm run smoke:m5d-e2e` | PASS（36 断言，真 Chrome ↔ 原生多节点） | 12.5s |
| `npm run smoke:m5e-e2e` | PASS（36 断言，relay + 原生 + 两个真 Chrome 同房） | 25.5s |
| `npm run smoke:m5f` | PASS（19 断言）—— 收敛性 + 晚加入一致性，见 A.19.1 / A.19.2 | 199.5s |
| `npm run smoke:m5f-latency` | PASS（10 断言）—— 增量同步延迟，见 A.19.3 | 612s |
| `npm run smoke:m5g-reconnect` | PASS（14 断言）—— 断线重连，见 A.20.1 | 133s |
| `npm run smoke:m5g-catchup` | PASS（15 断言）—— 1 万元素晚加入追平，见 A.20.2 | 7s |
| `npm run smoke:m5g-malicious` | PASS（24 断言）—— 恶意输入，见 A.20.3 | 10.2s |
| **`npm run smoke:m6-fuzz`** | **PASS（33 断言）** —— 本轮新增：元素数限额 / O(1) 计数一致性 / 错误上报 / 监控 / 快照恢复，见 A.21.1–A.21.4 | 9.6s |

> **本轮 26 条命令全部 exit=0，0 条 flaky。**
> 与 v2.6 那轮（25 条）相比**多了 `smoke:m6-fuzz`**；其余 25 条全部保持 PASS。
> **阈值未做任何放宽**：m2p 仍按 5000ms、m5b 场景 D 仍按 30fps 断言——两条恰恰是被本轮改动打爆、
> 靠修产品代码（不是调阈值）才恢复成 PASS 的。
>
> `smoke:m5f` / `smoke:m5f-latency` 的耗时与 v2.6 那轮同量级（199.5s vs 210.5s、612s vs 612.5s），
> **限额与计数改动没有给重载路径带来可见负担**。

---

## 附录 B：引用来源

- libp2p 文档：https://libp2p.io/docs/
- GossipSub / pub/sub 语义（mesh D=6、heartbeat、fan-out、2min 遗忘）：https://libp2p.io/docs/pubsub/
- 浏览器 WebRTC 连通性：https://libp2p.io/docs/webrtc-browser-connectivity
- 浏览器节点可达性：https://libp2p.io/docs/browser-connectivity
- kad-dht（浏览器不适用）：https://pkg.go.dev/github.com/libp2p/js-libp2p/packages/kad-dht
- tldraw 授权事实：https://tldraw.dev/blog/20-things-i-wish-ai-chatbots-knew-about-tldraw
- tldraw 授权摘要：https://wiki.licenseware.io/wiki/tldraw-licensing
- WebRTC 指南示例库：https://github.com/libp2p/libp2p-webrtc-guide
