/**
 * 最小 ZIP 读写实现（零依赖）。
 *
 * 为什么自己写：仓库里**没有 zip 库**（node_modules 里没有 archiver / adm-zip /
 * jszip），而内测包必须打成 .zip 才能分发。原计划引入依赖，但内测包是
 * 「拿到就能跑」的东西 —— 少一个依赖就少一处安装失败点，所以用
 * node:zlib 的 deflateRawSync + zlib.crc32 手写。
 *
 * 只支持 store(0) 与 deflate(8) 两种方法 —— 对我们自己的产物足够。
 *
 * 用法（写）：
 *   import { createZip } from './zip.mjs'
 *   const buf = createZip([{ name: 'web/index.html', data: Buffer.from('...') }])
 *
 * 用法（读）：
 *   import { readZip } from './zip.mjs'
 *   const entries = readZip(buf)   // [{ name, crc, method, compressedSize, size, offset }]
 *   const data = readZipFile(buf, entry)
 */
import { deflateRawSync, inflateRawSync, crc32 } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50

/** JS Date → DOS 日期/时间对 */
function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2))
  const d = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time: time & 0xffff, date: d & 0xffff }
}

/**
 * 生成 zip 字节流。
 * @param {Array<{name: string, data: Buffer|string, date?: Date}>} entries
 * @returns {Buffer}
 */
export function createZip(entries) {
  const localChunks = []
  const centralChunks = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    const deflated = deflateRawSync(raw, { level: 9 })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw) >>> 0
    const { time, date } = dosDateTime(entry.date ?? new Date())

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIG, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra len
    localChunks.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_SIG, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0, 8) // flags
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra len
    central.writeUInt16LE(0, 32) // comment len
    central.writeUInt16LE(0, 34) // disk number
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    centralChunks.push(central, nameBuf)

    offset += local.length + nameBuf.length + body.length
  }

  const centralBuf = Buffer.concat(centralChunks)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(EOCD_SIG, 0)
  end.writeUInt16LE(0, 4) // disk number
  end.writeUInt16LE(0, 6) // disk with central dir
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20) // comment len

  return Buffer.concat([...localChunks, centralBuf, end])
}

/**
 * 解析 zip 中央目录，返回条目列表。
 * @param {Buffer} buf
 * @returns {Array<{name: string, crc: number, method: number, compressedSize: number, size: number, offset: number}>}
 */
export function readZip(buf) {
  let eocd = -1
  // EOCD 最多 22 + 65535 字节，从尾部往前找
  const min = Math.max(0, buf.length - (22 + 0xffff))
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是合法的 zip：找不到 EOCD 记录')

  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = []

  let p = cdOffset
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== CENTRAL_SIG) throw new Error('中央目录项签名不正确')
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const compressedSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const offset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    entries.push({ name, crc, method, compressedSize, size, offset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/**
 * 读出某个条目解压缩后的原始内容。
 * @param {Buffer} buf
 * @param {{name: string, crc: number, method: number, compressedSize: number, size: number, offset: number}} entry
 * @returns {Buffer}
 */
export function readZipFile(buf, entry) {
  const nameLen = buf.readUInt16LE(entry.offset + 26)
  const extraLen = buf.readUInt16LE(entry.offset + 28)
  const start = entry.offset + 30 + nameLen + extraLen
  const body = buf.subarray(start, start + entry.compressedSize)
  const raw = entry.method === 0 ? Buffer.from(body) : inflateRawSync(body)
  const crc = crc32(raw) >>> 0
  if (crc !== entry.crc) {
    throw new Error(`zip 条目 CRC 不匹配：${entry.name}`)
  }
  return raw
}
