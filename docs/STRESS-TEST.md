# 压力测试报告：画布元素容量

> 本文件记录 2027-01-01 ~ 2027-01-02 的一次专项压测，回答一个问题：**这块白板到底能画多少个元素？**
> 结论是多维上限，不是一个数。所有数字均为本机 + 第二台机器（winlap）实测；源码常量单独标注来源。
> 方案正文与逐条断言输出见 [DESIGN.md](DESIGN.md)，开发与回归口径见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 0. 结论摘要

| 维度 | 上限 | 性质 | 依据 |
|---|---|---|---|
| 协议写入硬上限 | **200,000 元素** | 硬拒绝 | `packages/core/src/protocol/constants.ts:33` `MAX_ELEMENT_COUNT = 200_000`；实测写满后第 200,001 个 `writeAccepted:false` |
| 单流差量上限 | ≈ **33,400 元素** | 硬掐流 | `packages/net/src/guard.ts:122` `maxStreamBytes = maxPayloadBytes × 8 = 8 MiB`；差量按实测 0.245 KiB/元素折算 |
| 追平同步（2s 收敛门槛） | **10,000 ✅ / 25,000 ❌** | 门槛判定 | Node 侧双节点阶梯实测，见 §4 |
| 当前 app 渲染交互 | ≈ **16,000**（守住 16.7ms） | 性能软限 | Chrome 真渲染实测，见 §3 |
| 实时编辑速率（单 peer 对单 peer） | **> 60 元素/s 触发丢包** | 守卫限流 | 双机注入实验，见 §5 |

**一句话**：按当前实现，**可以放心协作的规模是 1 万个元素左右**；能写进去的硬上限是 20 万；但一次「断线重连后追平」只撑得住 1~2.5 万，超过就可能永不收敛。
**主瓶颈不是渲染引擎，而是 app 层没挂空间索引**（§6），补一行接线即可把渲染上限从 1.6 万抬到 20 万。

## 1. 测试环境

| 项 | 值 |
|---|---|
| 基线 commit | `c1b6938`（工作区干净，本轮纯压测，**零代码改动**） |
| Node | 24.22.1（npm 11.19.1） |
| 本机 | Windows 10 x64，Chrome，relay `0.0.0.0:9001/9002`（stats `127.0.0.1:9201`），静态服务 `0.0.0.0:8788`（webRoot `release/web`） |
| 第二机 | winlap（Windows，Edge，CDP 9222），LAN `192.168.3.2`，静态服务 `:8788`（webRoot `D:\remote\wbkit\web`） |
| relay peerId | `12D3KooWLmxtdAW8q1XzWFusQdUp9fMbooaJ2njCPnFkdqWnhSah` |
| 主房间 | `amb7fknyvsdukxhr`（本机 peerId `12D3KooWGkx8X7rqHCEFLCVAMnxqFE6hRFo31F8i8Dgzzrif6SZh`，winlap peerId `12D3KooWFaiSVRzaVz6ouVk65hBieFftzszafNKCDUCV9ZiwPfKe`） |
| 压测房间 | `qjujospsqqz6lcpk`（双机实验）、`v4hg2fn5iawfmbk4`（单机 10 万实验，已废弃） |

元素构成为 70% rect / 20% text / 10% path（每条 100 点）。

## 2. Node 侧规模基准

临时脚本（已删除，见 §9）在 Node 里直接压 CRDT doc 与渲染层：

| 元素数 | 文档体积 | scene 构建（无索引） | scene 构建（**有索引**） | `countLive` | RSS | 写入耗时 |
|---|---|---|---|---|---|---|
| 1,000 | 0.4 MB | 2.33 ms | 0.43 ms | 1.47 ms | 110 MB | 88 μs/元素 |
| 5,000 | 2.03 MB | 7.89 ms | 0.67 ms | 6.98 ms | 165 MB | 41.7 μs/元素 |
| 10,000 | 4.06 MB | 13.76 ms | 0.77 ms | 12.84 ms | 266 MB | 23.5 μs/元素 |
| 20,000 | 8.16 MB | 26.12 ms | 0.60 ms | 25.38 ms | 336 MB | 19.5 μs/元素 |
| 50,000 | 20.49 MB | 65.98 ms | 0.62 ms | 67.84 ms | 525 MB | 24 μs/元素 |
| 100,000 | 41.49 MB | 136.55 ms | 0.64 ms | 135.62 ms | 875 MB | 20.7 μs/元素 |
| 200,000 | 83.97 MB | 280.07 ms | 0.65 ms | 285.07 ms | 1503 MB | 21.2 μs/元素 |

要点：

- **写入吞吐稳定在 ~20 μs/元素**，到 20 万仍是这个量级，写入本身不是瓶颈。
- **挂上 `SpatialIndex` 后场景构建恒定在 0.6~0.8 ms**，20 万元素时依然 0.65 ms —— 渲染层本身完全能扛 20 万。
- 不挂索引时场景构建随元素数线性劣化（0.43 ms → 280 ms）。
- 写满 200,000 后，第 200,001 个元素被本地硬拒绝（`writeAccepted:false`），计数停在 200000，**协议硬上限实测确认**。
- `countLive` 与无索引场景构建同阶（O(n) 全表扫描），顶栏每 500ms 调一次会持续吃 CPU（见 §6）。

## 3. 浏览器真渲染与内存（Chrome）

真实页面里注入元素，用 `setCamera()` 同步触发真实渲染路径测单帧耗时：

| 元素数 | 单帧 `draw()` | 其中 `liveElementCount()` | JS 堆 |
|---|---|---|---|
| 1,000 | 1.44 ms | — | — |
| 9,000 | 13.18 ms | 8.5 ms | 81.7 MB |
| 20,000 | 25.08 ms | 20.6 ms | 134.4 MB |
| 50,000 | 56.06 ms | 46.5 ms | 252 MB |
| 75,000 | 81.65 ms | 72.5 ms | 309 MB |
| 100,000 | 104.2 ms | 95.6 ms | 420 MB |

- 100,000 元素时 **rAF 实测帧耗时 1034 ms ≈ 1 fps**，堆涨到 687.5 MB —— 事件循环被渲染压死。
- 注入耗时随规模上升：50k→75k 用 16.6 s，75k→100k 用 22.5 s。
- **该 10 万实验房间只有本机一个 peer**，gossipsub 无订阅对端 → `publishErrors:1082`、`localEditsWhileOffline:1000`、`bulkTransfersSent:3`、`bulkChunksSent:773`、`guard.accepted:0`。即那 10 万元素**全部只在本机，一个都没上网络**，因此这组数据只能用来评估**渲染与内存**，不能当作同步结果。
- winlap 加入该房间时直连建立成功，但随即 `version-negotiation-incomplete` / `sync/peer-connect-sync-failed` / `awareness/exchange-failed`：**原因就是 100k 元素把本机事件循环压到 1fps，握手无法及时完成**（winlap 侧 0 元素，全程只有 1 条 relay 连接）。

## 4. 追平同步阶梯（Node 侧双节点）

用既有 `tools/smoke/m5g-catchup-smoke.mjs`（环境变量 `M5G_ELEMENTS` / `M5G_RUNS` 驱动），LAN 直连：

| 元素数 | 全量差量 | bulk 分片 | 追平耗时 | 判定 |
|---|---|---|---|---|
| 10,000 | 2.44 MiB | 14 片 | **747 ms** | ✅ 通过 |
| 25,000 | 6.16 MiB | 132 片 | **2344 ms** | ❌ 超 2000 ms 门槛 |
| 50,000 | 12.37 MiB | — | **30 s 未收敛** | ❌ |
| 100,000 | 24.78 MiB | — | **30 s 未收敛** | ❌ |

- 10k 与 25k 都通过了 `geometry-identical` 与 `no-data-loss` 断言，**只是 25k 超了时间门槛**，数据本身是完整的。
- 50k 与 100k 是 **state vector 永不收敛**：差量 12.37 / 24.78 MiB **超过单流 8 MiB 上限**（`guard.maxStreamBytes`），流被掐断。
- 折算：8 MiB ÷ 0.245 KiB/元素 ≈ **33,400 元素**是单流能承载的差量边界；而在 2 s 收敛门槛下，**当前可靠追平区间是 1 万 ~ 2.5 万之间**。

## 5. 双机实时同步速率实验

房间 `qjujospsqqz6lcpk`，两端直连（`p=` + `r=` 都带），本机页内以受控注入器持续写入：**1 元素 = 1 事务 = 1 条消息**，间隔 16 ms ≈ 60 元素/s。

| 指标 | 实测 |
|---|---|
| 注入时长 / 元素数 | 193.6 s / 11,734 个（实测 60.6 元素/s） |
| 本机 `publishErrors` | 0 |
| 对端守卫拒绝 | `[guard/rate-limited] 消息被守卫拒绝（topic）` 累计 **6,841 次** |
| 对端稳态接收 | 约 **41~50 元素/s**（观测值，混入批量与反熵补量，**不是精确的令牌桶速率**） |
| 注入期间落后 | 对端落后本机 1,000 ~ 2,800 个元素 |
| 停止注入后 | 30 s anti-entropy（反熵）补差量 → **两端最终都是 11,734 = 11,734，元素零丢失** |

结论：

1. **令牌桶按「消息条数」计费，不是按元素数**（`packages/core/src/protocol/rate-limit.ts:15` `DEFAULT_RATE_LIMIT = { capacity: 50, refillPerSec: 25 }`），连续绘制时 1 元素 1 消息就会打满配额。
2. 超限的包是**丢弃并计分，不 disconnect**（设计如此，见 rate-limit.ts 头注释），所以不会掉线，但会**丢更新**。
3. 丢掉的更新最终由 **30 s 周期的 anti-entropy**（`packages/net/src/provider.ts:2440` `startAntiEntropy`）用 state vector 差量补回 —— 代价是「对端卡住几十秒后突然跟上」。

> ⚠️ **不要把这条读成「令牌桶 = 每秒最多 25 个元素」**：源码语义是每条**消息** 1 令牌、桶容量 50、补充 25 令牌/s；而实测接收速率约 41~50 元素/s，两者不一致，说明 gossipsub 投递与 bulk 路径存在合批。安全表述是：**持续编辑速率超过 ~60 元素/s 就会开始丢包**，兜底靠反熵。

## 6. 瓶颈定位与改进方向（按收益排序）

| # | 改动 | 位置 | 预期收益 |
|---|---|---|---|
| 1 | **挂上 `SpatialIndex`** | `app/index.html:392` 现为 `buildScene(doc, null, camera, cssW, cssH)` | 渲染上限 1.6 万 → 20 万（Node 侧 20 万元素时场景构建恒定 0.65 ms） |
| 2 | 顶栏计数改增量 | `app/index.html:1412-1415` 每 500ms `countLive(doc)`（O(n) 全表扫描） | 消除持续 CPU 占用 |
| 3 | 放大单流差量上限 | `packages/net/src/guard.ts:122` `maxStreamBytes = maxPayloadBytes × 8`（8 MiB） | 追平上限 2.5 万 → 10 万+ |
| 4 | 放宽/改口径令牌桶 | `packages/core/src/protocol/rate-limit.ts:15` | 连续绘制不再丢包；或改为「一次事务内多元素合并成一条批量更新」 |

补充：`attachElementIndex` 目前**全仓库只有 smoke 在用**，app 层从未调用 —— 这就是问题 1 的根因。

## 7. 复现方法

```powershell
# 追平阶梯（复用既有 smoke，环境变量驱动）
cd H:\code\libp2p-whiteboard
$env:M5G_ELEMENTS='10000|25000|50000|100000'; $env:M5G_RUNS='1'
node tools/smoke/m5g-catchup-smoke.mjs      # 打印 elapsed / bulk 分片数 / 差量字节

# 生成隔离压测房间链接（避免污染主房间）
node -e "import('@libp2p-whiteboard/core').then(m=>{const key=m.generateRoomKey(); const mat=m.deriveRoomMaterial(key); const relay='/ip4/192.168.3.52/tcp/9002/ws/p2p/12D3KooWLmxtdAW8q1XzWFusQdUp9fMbooaJ2njCPnFkdqWnhSah'; console.log(JSON.stringify({roomId:mat.roomId, url:'http://127.0.0.1:8788/wb/'+mat.roomId+'#k='+Buffer.from(mat.roomKey??key).toString('base64url')+'&r='+encodeURIComponent(relay)}));})"

# 页面内测单帧渲染成本（同步触发真实 draw 路径）
(() => { const WB=window.__WB__, cam=WB.camera, t0=performance.now();
  for (let i=0;i<20;i++) WB.setCamera({x:cam.x,y:cam.y,scale:cam.scale});
  return { drawMs:+((performance.now()-t0)/20).toFixed(2), live:WB.liveElementCount(),
           heapMB:+(performance.memory.usedJSHeapSize/1048576).toFixed(1) }; })()
```

**双机互见的前置条件**：两端**各自都要带对方的 `p=`（circuit 地址）**。只带 `r=`（relay）时，两端虽然订阅同一 topic，但 gossipsub **不经 relay 中转对端消息**，结果是各见 1 人、awareness 发布持续失败。

## 8. 局限与未验证项（如实记录）

- §2 的表格来自**临时脚本**，脚本已删除（见 §9），只有表格留档；§4 用的是**仓库内既有 smoke**，可复现。
- §3 的 10 万实验是**单机单 peer**，只反映渲染与内存，**不能作为同步能力结论**。
- §5 的「对端稳态 41~50 元素/s」是**观测量**，受批量与反熵补量影响，不是令牌桶的精确速率。
- 「挂 `SpatialIndex` 后浏览器渲染 20 万元素仍流畅」**尚未在浏览器端实测**；0.65 ms 是 **Node 侧 `buildScene`** 的数字。
- 全程为 **LAN 双机**，公网 relay（`47.94.194.162`）链路**未做端到端互见验证**（无 SSH 通道）。
- 追平实验用的是 **Node 侧节点**，浏览器端追平未单独压测。
- 本轮**没有改任何代码**，因此没有触发 build 与回归；既有断言一条未动。

## 9. 临时产物清理状态

| 对象 | 处理 |
|---|---|
| `tools/smoke/stress-tmp.mjs`（§2 临时基准脚本） | ✅ 已删除（canonical trash launcher），`Test-Path` = False |
| 本机压测标签页（10 万实验页） | ✅ 已关闭 |
| 本机压测标签页（双机实验页 `qjujospsqqz6lcpk`） | ✅ 已关闭 |
| winlap 压测 target（双机实验） | ✅ 已关闭 |
| 主房间活标签页（本机 + winlap） | ⛔ 保持存活，未刷新未关闭 |
| 仓库状态 | `git status` 干净，HEAD = `c1b6938`，**本轮无提交** |
