/**
 * 大差量的分片通道（DESIGN.md §11.2「1 万元素晚加入追平 < 2s」的实现基础）。
 *
 * ## 为什么需要这一层
 *
 * y-protocols 的 sync 协议把「一步的差量」编码成**一帧**：
 *   - step2 = `varUint(1)` + `writeVarUint8Array(update)`；
 *   - 整帧再套上长度前缀（`encodeFrame`）送进流里。
 *
 * 而我们的守卫有一个**单帧 1 MiB 上限**（`MAX_UPDATE_BYTES`，DESIGN.md §9.4）：
 * `RoomGuard.checkStreamPayload()` 会把超过 1 MiB 的帧直接拒收。
 *
 * 实测（`npm run smoke:m5g-catchup`，见 DESIGN.md 附录 A.20.2）：
 *   - 1 万元素文档的**全量差量** = 2,558,189 字节（2.44 MiB），平均约 255.8 字节/元素；
 *   - 2.44 MiB > 1 MiB → **整帧被守卫拒收** → 晚加入的节点永远追不平。
 *
 * 也就是说：不是「慢」，而是**根本同步不过去**。
 * §11.2 的门槛是 2s，而当前实现的实际表现是「永不收敛」。
 *
 * ## 设计
 *
 * 在 sync 帧的**第一个 varUint** 上加一个新标签：
 *
 *   - `0 / 1 / 2` → y-protocols 的 step1 / step2 / update（**原样不动**）；
 *   - `3` → bulk 分片帧。
 *
 * 这样做的理由：
 *   1. **小差量零改动**：绝大多数同步的差量只有几十到几百字节，
 *      继续走旧格式 → 既有的 smoke 脚本、浏览器端、已部署节点**全都不受影响**；
 *   2. **标签不冲突**：`0/1/2` 是 y-protocols 写死的消息类型，不会被占用；
 *   3. **不新增协议**：不需要 `/whiteboard/sync/2.0.0`，老节点收到 bulk 帧
 *      只会当成「未知消息类型」而忽略——**优雅降级**（不会追平，但不会崩）。
 *
 * bulk 帧的 payload 布局：
 *
 *   ```
 *   varUint(BULK_TAG)      // 3
 *   varUint(transferId)    // 本次传输的编号（同一流内唯一）
 *   varUint(chunkIndex)    // 本片序号，从 0 开始
 *   varUint(chunkCount)    // 总片数
 *   varUint(totalBytes)    // 重组后的总字节数
 *   <本片原始字节>          // 帧的剩余部分
 *   ```
 *
 * 重组后的整体载荷**仍是一条完整的 sync 消息**（例如 step2），
 * 接收端重组完毕后再交给 `readSyncFrame()` —— 解析路径与旧格式完全一致。
 *
 * ## 边界
 *
 * - 单片 ≤ `BULK_CHUNK_BYTES`（192 KiB）→ **远低于** 1 MiB 的单帧守卫上限；
 * - 单流累计上限仍是 `maxStreamBytes`（默认 1 MiB × 8 = 8 MiB）
 *   → **1 万元素（2.44 MiB）可过**，这是 v1 的容量边界，文档里如实写明；
 * - `MAX_BULK_BYTES` 是协议层的绝对上限，防止恶意 peer 声明一个天文数字的
 *   totalBytes 骗我们预分配内存。
 */
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

/** bulk 帧标签（sync 帧 payload 的第一个 varUint） */
export const BULK_TAG = 3

/**
 * 超过这个字节数的 sync 载荷走分片通道。
 *
 * 取 64 KiB：远低于 1 MiB 的单帧上限（安全余量 16 倍），
 * 又足够小 —— 常见的元素级增量（几百字节）永远走旧格式。
 */
export const BULK_THRESHOLD_BYTES = 64 * 1024

/**
 * 单片字节数（192 KiB）。
 *
 * 必须**显著小于**单帧上限 `MAX_UPDATE_BYTES`（1 MiB），
 * 否则分片本身就会被守卫拒收，等于白分。
 */
export const BULK_CHUNK_BYTES = 192 * 1024

/**
 * 单次 bulk 传输的绝对字节上限（协议层硬顶）。
 *
 * 实际约束来自 `maxStreamBytes`（默认 8 MiB），这里只是再兜一层，
 * 防止对端声明一个巨大的 totalBytes 诱导我们预分配。
 */
export const MAX_BULK_BYTES = 64 * 1024 * 1024

/** 一片 bulk 帧的头部 */
export interface BulkHeader {
  /** 传输编号（同一流内唯一） */
  transferId: number
  /** 本片序号，从 0 开始 */
  chunkIndex: number
  /** 总片数 */
  chunkCount: number
  /** 重组后的总字节数 */
  totalBytes: number
}

/**
 * 这一帧是不是 bulk 分片帧？
 *
 * 用第一个 varUint 判断。y-protocols 的消息类型（0/1/2）编码后都只有 1 字节，
 * 所以读第一个 varUint 不会误判；读失败（空帧 / 截断）返回 false。
 */
export function isBulkFrame(frame: Uint8Array): boolean {
  if (frame.length === 0) return false
  try {
    const dec = decoding.createDecoder(frame)
    return decoding.readVarUint(dec) === BULK_TAG
  } catch {
    return false
  }
}

/** 编码一片 bulk 帧 */
export function encodeBulkChunk(header: BulkHeader, chunk: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, BULK_TAG)
  encoding.writeVarUint(enc, header.transferId)
  encoding.writeVarUint(enc, header.chunkIndex)
  encoding.writeVarUint(enc, header.chunkCount)
  encoding.writeVarUint(enc, header.totalBytes)
  encoding.writeUint8Array(enc, chunk)
  return encoding.toUint8Array(enc)
}

/**
 * 解析一片 bulk 帧。
 * @returns 头部 + 本片字节；不是 bulk 帧或格式非法时返回 null
 */
export function decodeBulkFrame(
  frame: Uint8Array,
): { header: BulkHeader; chunk: Uint8Array } | null {
  try {
    const dec = decoding.createDecoder(frame)
    if (decoding.readVarUint(dec) !== BULK_TAG) return null
    const transferId = decoding.readVarUint(dec)
    const chunkIndex = decoding.readVarUint(dec)
    const chunkCount = decoding.readVarUint(dec)
    const totalBytes = decoding.readVarUint(dec)
    // 头部自洽性检查：片数不能为 0、序号不能越界、总量不能超上限
    if (chunkCount === 0 || chunkIndex >= chunkCount) return null
    if (totalBytes > MAX_BULK_BYTES) return null
    const chunk = frame.subarray(dec.pos)
    return {
      header: { transferId, chunkIndex, chunkCount, totalBytes },
      chunk,
    }
  } catch {
    return null
  }
}

/**
 * 把一条载荷切成若干片（不含头部，头部由 `encodeBulkChunk` 负责）。
 */
export function splitIntoChunks(
  payload: Uint8Array,
  chunkBytes = BULK_CHUNK_BYTES,
): Uint8Array[] {
  const out: Uint8Array[] = []
  if (payload.length === 0) return out
  const count = Math.ceil(payload.length / chunkBytes)
  for (let i = 0; i < count; i++) {
    const start = i * chunkBytes
    out.push(payload.subarray(start, Math.min(start + chunkBytes, payload.length)))
  }
  return out
}

/**
 * bulk 帧重组器（**每条流一个实例**）。
 *
 * 职责：按 transferId 把陆续到达的分片拼回完整载荷。
 * 拼好一整条就返回它；没拼完返回 null。
 */
export class BulkAssembler {
  private readonly transfers = new Map<
    number,
    { chunkCount: number; totalBytes: number; chunks: Map<number, Uint8Array>; received: number }
  >()

  /** 因超过字节上限被丢弃的传输次数（可观测） */
  private rejected = 0

  constructor(private readonly maxTotalBytes: number = MAX_BULK_BYTES) {}

  /**
   * 收下一片。
   *
   * @returns 重组完成的完整载荷；还没收齐（或这不是 bulk 帧）时返回 null
   */
  accept(frame: Uint8Array): Uint8Array | null {
    const parsed = decodeBulkFrame(frame)
    if (parsed === null) return null
    const { header, chunk } = parsed

    let transfer = this.transfers.get(header.transferId)
    if (!transfer) {
      transfer = {
        chunkCount: header.chunkCount,
        totalBytes: header.totalBytes,
        chunks: new Map(),
        received: 0,
      }
      this.transfers.set(header.transferId, transfer)
    }

    // 重复片（重传 / 对端 bug）：忽略，但不要重复计数
    if (transfer.chunks.has(header.chunkIndex)) return null

    transfer.chunks.set(header.chunkIndex, chunk)
    transfer.received += chunk.length

    // 超上限：整条传输丢弃（防止被诱导无限占用内存）
    if (transfer.received > this.maxTotalBytes) {
      this.transfers.delete(header.transferId)
      this.rejected++
      return null
    }

    if (transfer.chunks.size < transfer.chunkCount) return null

    // 收齐了 → 按序号拼接
    const out = new Uint8Array(transfer.totalBytes)
    let offset = 0
    for (let i = 0; i < transfer.chunkCount; i++) {
      const piece = transfer.chunks.get(i)
      if (!piece) {
        // 理论上到不了这里（size 已经等于 chunkCount），保险起见丢弃
        this.transfers.delete(header.transferId)
        this.rejected++
        return null
      }
      out.set(piece, offset)
      offset += piece.length
    }
    this.transfers.delete(header.transferId)
    return out
  }

  /** 当前还在等待后续分片的传输数 */
  get pendingTransfers(): number {
    return this.transfers.size
  }

  /** 被丢弃的传输次数 */
  get rejectedCount(): number {
    return this.rejected
  }
}
