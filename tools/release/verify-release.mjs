/**
 * 内测包校验 —— 验证 release/ 里的产物是否完整、可用。
 *
 * 校验项（任一不过 → exit 1）：
 *   ① MANIFEST.txt 里每个文件的 SHA256 与实际一致（防传输损坏/被改）；
 *   ② zip 能解析、每个条目 CRC 正确、条目集合与 web/ 目录一致；
 *   ③ bundle 内 **没有 node: 内建模块**（浏览器端一加载就炸的经典坑）；
 *   ④ bundle 内 **yjs 只有一份**（多份 → 撤销静默失效）；
 *   ⑤ 应用页只引用 ./wb-app.js，不依赖仓库路径（脱离仓库也能跑）。
 *
 * 用法：node tools/release/verify-release.mjs [--out release]
 */
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { readZip, readZipFile } from './zip.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const argv = process.argv.slice(2)
const outIdx = argv.indexOf('--out')
const outDir = path.resolve(repoRoot, outIdx >= 0 ? argv[outIdx + 1] : 'release')

let pass = 0
let fail = 0
function ok(msg) {
  pass++
  console.log(`  PASS  ${msg}`)
}
function bad(msg) {
  fail++
  console.log(`  FAIL  ${msg}`)
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

console.log(`verify release: ${outDir}`)

// ── ① MANIFEST.txt 的 SHA256 ────────────────────────────────────────
const manifestPath = path.join(outDir, 'MANIFEST.txt')
let manifestText = ''
try {
  manifestText = await fs.readFile(manifestPath, 'utf8')
} catch {
  console.error(`FATAL: 找不到 ${manifestPath}，请先运行 npm run build:release`)
  process.exit(1)
}

const entries = manifestText
  .split(/\r?\n/)
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => {
    const m = line.match(/^([0-9a-f]{64})\s+(.+)$/)
    return m ? { sha: m[1], rel: m[2].trim() } : null
  })
  .filter(Boolean)

if (entries.length === 0) {
  bad('MANIFEST.txt 里没有可解析的条目')
} else {
  for (const e of entries) {
    const p = path.join(outDir, e.rel)
    let buf = null
    try {
      buf = await fs.readFile(p)
    } catch {
      bad(`${e.rel}：文件缺失`)
      continue
    }
    const got = sha256(buf)
    if (got === e.sha) ok(`${e.rel}：SHA256 一致（${got.slice(0, 12)}…）`)
    else bad(`${e.rel}：SHA256 不一致（清单 ${e.sha.slice(0, 12)}… / 实际 ${got.slice(0, 12)}…）`)
  }
}

// ── ② zip 完整性与内容 ──────────────────────────────────────────────
const zipName = entries.map((e) => e.rel).find((r) => r.endsWith('.zip'))
if (!zipName) {
  bad('MANIFEST.txt 里没有 zip 条目')
} else {
  const zipBuf = await fs.readFile(path.join(outDir, zipName))
  let list = null
  try {
    list = readZip(zipBuf)
  } catch (err) {
    bad(`zip 解析失败：${err.message}`)
  }
  if (list) {
    const expected = new Set(['web/index.html', 'web/wb-app.js', 'web/wb-app.js.map', 'web/app-manifest.json'])
    const actual = new Set(list.map((e) => e.name))
    for (const want of expected) {
      if (actual.has(want)) ok(`zip 含 ${want}`)
      else bad(`zip 缺少 ${want}`)
    }
    for (const name of actual) {
      if (!expected.has(name)) bad(`zip 多出 ${name}`)
    }
    for (const entry of list) {
      try {
        const data = readZipFile(zipBuf, entry)
        ok(`zip 条目 ${entry.name}：CRC 正确（${data.length} bytes）`)
      } catch (err) {
        bad(`zip 条目 ${entry.name}：${err.message}`)
      }
    }
    // zip 里的 index.html 必须与 web/ 下的字节一致
    const zipHtml = list.find((e) => e.name === 'web/index.html')
    if (zipHtml) {
      const inZip = readZipFile(zipBuf, zipHtml)
      const onDisk = await fs.readFile(path.join(outDir, 'web/index.html'))
      if (inZip.equals(onDisk)) ok('zip 内 index.html 与 web/index.html 字节一致')
      else bad('zip 内 index.html 与 web/index.html 不一致')
    }
  }
}

// ── ③ ④ bundle：无 node: 内建 + yjs 单副本 ──────────────────────────
const bundlePath = path.join(outDir, 'web/wb-app.js')
let bundleText = ''
try {
  bundleText = await fs.readFile(bundlePath, 'utf8')
} catch {
  bad('缺少 web/wb-app.js')
}
if (bundleText) {
  // 文本层面的兜底扫描（metafile 之外的第二道）
  const nodeRefs = bundleText.match(/(?:require\(|from\s*)["']node:[^"']+["']/g) ?? []
  if (nodeRefs.length === 0) ok('bundle 文本里没有 node: 引用')
  else bad(`bundle 文本里有 node: 引用：${[...new Set(nodeRefs)].join('、')}`)
}

const entry = path.join(repoRoot, 'packages/app/dist/browser.js')
try {
  await fs.access(entry)
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: ['chrome120'],
    write: false,
    minify: true,
    treeShaking: true,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
    metafile: true,
  })
  const inputs = Object.keys(result.metafile.inputs)
  const nodeInputs = inputs.filter((p) => /(^|[\\/])node:/.test(p))
  if (nodeInputs.length === 0) ok('依赖图里没有 node: 内建模块')
  else bad(`依赖图里有 node: 内建模块：${nodeInputs.join('、')}`)

  const yjsInputs = inputs.filter((p) => /(^|[\\/])node_modules[\\/]yjs[\\/]/.test(p))
  if (yjsInputs.length === 1) ok(`yjs 副本数 = 1（${yjsInputs[0]}）`)
  else bad(`yjs 副本数 = ${yjsInputs.length}（应为 1）`)
} catch (err) {
  bad(`依赖图分析失败：${err.message}`)
}

// ── ⑤ 应用页只引用 ./wb-app.js ──────────────────────────────────────
const htmlPath = path.join(outDir, 'web/index.html')
try {
  const html = await fs.readFile(htmlPath, 'utf8')
  const importRe = /import\s+(?:\*\s+as\s+\w+|\{[^}]*\}|\w+)\s+from\s+['"]([^'"]+)['"]/g
  const specs = []
  let m
  while ((m = importRe.exec(html)) !== null) specs.push(m[1])
  const badSpecs = specs.filter((s) => !s.startsWith('./'))
  if (badSpecs.length === 0) ok(`应用页只引用相对入口（${specs.join('、') || '无静态导入'}）`)
  else bad(`应用页引用了非相对入口：${badSpecs.join('、')}`)
  // bundle 入口是动态 import：必须指向 wb-app.js，且要有 wb-base 基准声明
  const dynamicSpec = html.match(/import\(\s*new URL\(\s*'([^']+)'/)?.[1]
  if (dynamicSpec === 'wb-app.js') ok('bundle 动态入口指向 wb-app.js')
  else bad(`bundle 动态入口异常：${dynamicSpec ?? '未找到'}`)
  if (html.includes('wb-base')) ok('页面声明了 wb-base 基准路径')
  else bad('页面缺少 wb-base 基准路径声明')
  if (!/\/packages\//.test(html) && !/node_modules/.test(html)) ok('应用页不依赖仓库路径')
  else bad('应用页里有仓库内路径（/packages 或 node_modules）')
} catch (err) {
  bad(`应用页读取失败：${err.message}`)
}

console.log(`\nrelease verify: PASS ${pass} / FAIL ${fail}`)
if (fail > 0) process.exit(1)
