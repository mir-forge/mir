#!/usr/bin/env node
/**
 * 生成 Windows 专属图标派生资产（纯 Node，零依赖，跨平台、确定性输出）。
 *
 * 背景：build/icon.png / build/icon-dev.png / build/icons/logo-*.png 都是 macOS
 * 瓦片母版，图案只占画布约 81.7%，被 exe 图标（electron-builder 现场转 ICO）与
 * Windows 任务栏窗口图标（out/icons/logo-<color>.png）两条链路继承，视觉偏小。
 *
 * 本脚本只读母版，绝不改写它们（mac 零变化），只输出 Windows 专属派生资产：
 *   build/icon-win.ico        由 build/icon.png 裁剪缩放生成（多尺寸 ICO）
 *   build/icon-win-dev.ico    由 build/icon-dev.png 裁剪缩放生成
 *   build/icons/win/logo-<c>.png  16 色 256×256 运行时变体（源 build/icons/logo-<c>.png）
 *
 * 裁剪 + 缩放策略：取 alpha>0 的 bbox，以中心对齐的正方形（边长 = max(bw, bh)，
 * 夹到图内）为裁剪区域，用面积平均（盒式）重采样到目标尺寸，四周留安全边距：
 *   ≤32px → 0px；40–64px → 1px；≥128px → 2px。
 *
 * 用法：
 *   node scripts/build-win-icon.mjs            # 生成并打印摘要
 *   node scripts/build-win-icon.mjs --check    # 不写盘，仅校验现有产物与重新计算结果逐字节一致
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CHECK_ONLY = process.argv.includes('--check')
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const WIN_VARIANT_SIZE = 256

/* ──────────────────────────── PNG 编解码 ──────────────────────────── */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** 解码 8-bit 非交错 PNG（RGBA / RGB / 灰度 / 灰度+alpha）为 RGBA。 */
function decodePNG(file) {
  const buf = readFileSync(file)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error(`不是 PNG: ${file}`)
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8) throw new Error(`仅支持 8-bit PNG，实际 ${bitDepth}: ${file}`)
  if (interlace !== 0) throw new Error(`不支持交错 PNG: ${file}`)
  if (![0, 2, 4, 6].includes(colorType)) throw new Error(`不支持的 PNG colorType=${colorType}: ${file}`)
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1
  const stride = width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const pixels = Buffer.alloc(height * stride)
  let prev = Buffer.alloc(stride)
  let offset = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[offset++]
    const line = Buffer.from(raw.subarray(offset, offset + stride))
    offset += stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      let v = line[x]
      if (filter === 1) v = (v + a) & 255
      else if (filter === 2) v = (v + b) & 255
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      } else if (filter !== 0) {
        throw new Error(`未知 PNG filter ${filter}: ${file}`)
      }
      line[x] = v
    }
    line.copy(pixels, y * stride)
    prev = line
  }
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    let r
    let g
    let b
    let al = 255
    if (colorType === 6) {
      r = pixels[i * 4]; g = pixels[i * 4 + 1]; b = pixels[i * 4 + 2]; al = pixels[i * 4 + 3]
    } else if (colorType === 2) {
      r = pixels[i * 3]; g = pixels[i * 3 + 1]; b = pixels[i * 3 + 2]
    } else if (colorType === 4) {
      r = g = b = pixels[i * 2]; al = pixels[i * 2 + 1]
    } else {
      r = g = b = pixels[i]
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = al
  }
  return { width, height, data: rgba }
}

/** 把 RGBA 编码为 8-bit RGBA PNG（filter 0，zlib level 9，无时间戳）。 */
function encodePNG(width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/* ──────────────────────────── 裁剪与缩放 ──────────────────────────── */

/** 求 alpha>0 的 bbox，并返回包含它的居中正方形裁剪区域（夹到图内）。 */
function computeCrop(img) {
  const { width, height, data } = img
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] === 0) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) throw new Error('图像中找不到 alpha>0 的像素')
  const bw = maxX - minX + 1
  const bh = maxY - minY + 1
  let side = Math.max(bw, bh)
  const maxSide = Math.min(width, height)
  if (side > maxSide) side = maxSide
  const cx = (minX + maxX + 1) / 2
  const cy = (minY + maxY + 1) / 2
  let x0 = cx - side / 2
  let y0 = cy - side / 2
  if (x0 < 0) x0 = 0
  if (y0 < 0) y0 = 0
  if (x0 + side > width) x0 = width - side
  if (y0 + side > height) y0 = height - side
  return { x: x0, y: y0, side }
}

function marginFor(size) {
  if (size <= 32) return 0
  if (size <= 64) return 1
  return 2
}

/** 面积平均（盒式）重采样到目标尺寸，四周按尺寸留安全边距（透明）。 */
function resample(src, crop, size) {
  const margin = marginFor(size)
  const inner = size - margin * 2
  const out = Buffer.alloc(size * size * 4)
  const { width: sw, height: sh, data: sd } = src
  for (let ty = margin; ty < size - margin; ty++) {
    const sy0 = crop.y + ((ty - margin) * crop.side) / inner
    const sy1 = crop.y + ((ty + 1 - margin) * crop.side) / inner
    const iy0 = Math.max(0, Math.floor(sy0))
    const iy1 = Math.min(sh, Math.ceil(sy1))
    for (let tx = margin; tx < size - margin; tx++) {
      const sx0 = crop.x + ((tx - margin) * crop.side) / inner
      const sx1 = crop.x + ((tx + 1 - margin) * crop.side) / inner
      const ix0 = Math.max(0, Math.floor(sx0))
      const ix1 = Math.min(sw, Math.ceil(sx1))
      let wSum = 0
      let aSum = 0
      let rSum = 0
      let gSum = 0
      let bSum = 0
      for (let iy = iy0; iy < iy1; iy++) {
        const oy = Math.min(sy1, iy + 1) - Math.max(sy0, iy)
        if (oy <= 0) continue
        for (let ix = ix0; ix < ix1; ix++) {
          const ox = Math.min(sx1, ix + 1) - Math.max(sx0, ix)
          if (ox <= 0) continue
          const w = ox * oy
          const p = (iy * sw + ix) * 4
          const a = sd[p + 3] / 255
          wSum += w
          aSum += w * a
          rSum += w * a * sd[p]
          gSum += w * a * sd[p + 1]
          bSum += w * a * sd[p + 2]
        }
      }
      if (wSum <= 0 || aSum <= 0) continue
      const o = (ty * size + tx) * 4
      out[o + 3] = Math.round(Math.min(1, Math.max(0, aSum / wSum)) * 255)
      out[o] = Math.round(Math.min(255, Math.max(0, rSum / aSum)))
      out[o + 1] = Math.round(Math.min(255, Math.max(0, gSum / aSum)))
      out[o + 2] = Math.round(Math.min(255, Math.max(0, bSum / aSum)))
    }
  }
  return out
}

/** alpha>0 的 bbox 占画布比例（宽 / 高）。 */
function fillInfo(size, rgba) {
  let minX = size
  let minY = size
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (rgba[(y * size + x) * 4 + 3] === 0) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return { w: 0, h: 0 }
  return { w: (maxX - minX + 1) / size, h: (maxY - minY + 1) / size }
}

/* ──────────────────────────── ICO 编码 ──────────────────────────── */

/** 32 位 BGRA BMP DIB 帧（height 为 2*h，附带 AND mask）。 */
function encodeBmpFrame(size, rgba) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)
  header.writeUInt32LE(size * size * 4, 20)
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4
      const d = (y * size + x) * 4
      pixels[d] = rgba[s + 2]
      pixels[d + 1] = rgba[s + 1]
      pixels[d + 2] = rgba[s]
      pixels[d + 3] = rgba[s + 3]
    }
  }
  const maskStride = ((size + 31) >> 5) * 4
  const mask = Buffer.alloc(maskStride * size)
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y
    for (let x = 0; x < size; x++) {
      if (rgba[(srcY * size + x) * 4 + 3] !== 0) continue
      mask[y * maskStride + (x >> 3)] |= 1 << (7 - (x & 7))
    }
  }
  return Buffer.concat([header, pixels, mask])
}

function buildIco(entries) {
  const count = entries.length
  const dir = Buffer.alloc(6)
  dir.writeUInt16LE(0, 0)
  dir.writeUInt16LE(1, 2)
  dir.writeUInt16LE(count, 4)
  const table = Buffer.alloc(count * 16)
  let offset = 6 + count * 16
  entries.forEach((entry, i) => {
    const o = i * 16
    table[o] = entry.size >= 256 ? 0 : entry.size
    table[o + 1] = entry.size >= 256 ? 0 : entry.size
    table[o + 2] = 0
    table[o + 3] = 0
    table.writeUInt16LE(1, o + 4)
    table.writeUInt16LE(32, o + 6)
    table.writeUInt32LE(entry.data.length, o + 8)
    table.writeUInt32LE(offset, o + 12)
    offset += entry.data.length
  })
  return Buffer.concat([dir, table, ...entries.map((e) => e.data)])
}

function renderIco(relSrc) {
  const img = decodePNG(join(ROOT, relSrc))
  const crop = computeCrop(img)
  const frames = ICO_SIZES.map((size) => {
    const rgba = resample(img, crop, size)
    const data = size <= 48 ? encodeBmpFrame(size, rgba) : encodePNG(size, size, rgba)
    return { size, data, fill: fillInfo(size, rgba) }
  })
  return { ico: buildIco(frames), frames }
}

/* ──────────────────────────── 生成 ──────────────────────────── */

const outputs = []
for (const [src, dest] of [
  ['build/icon.png', 'build/icon-win.ico'],
  ['build/icon-dev.png', 'build/icon-win-dev.ico']
]) {
  const { ico, frames } = renderIco(src)
  outputs.push({ rel: dest, buf: ico, kind: 'ico', frames })
}

const iconDir = join(ROOT, 'build/icons')
const colorFiles = readdirSync(iconDir)
  .filter((f) => /^logo-.+\.png$/.test(f) && statSync(join(iconDir, f)).isFile())
  .sort()
if (!colorFiles.length) throw new Error('build/icons 下找不到 logo-*.png')
for (const file of colorFiles) {
  const img = decodePNG(join(iconDir, file))
  const crop = computeCrop(img)
  const rgba = resample(img, crop, WIN_VARIANT_SIZE)
  outputs.push({
    rel: `build/icons/win/${file}`,
    buf: encodePNG(WIN_VARIANT_SIZE, WIN_VARIANT_SIZE, rgba),
    kind: 'png',
    fill: fillInfo(WIN_VARIANT_SIZE, rgba)
  })
}

const pct = (v) => (v * 100).toFixed(1) + '%'

if (CHECK_ONLY) {
  const problems = []
  for (const out of outputs) {
    const p = join(ROOT, out.rel)
    if (!existsSync(p)) {
      problems.push(`缺失 ${out.rel}`)
      continue
    }
    if (!readFileSync(p).equals(out.buf)) problems.push(`与重新计算结果不一致 ${out.rel}`)
  }
  if (problems.length) {
    for (const msg of problems) console.error(`[win-icon] --check ${msg}`)
    process.exit(1)
  }
  console.log(`[win-icon] --check 通过：${outputs.length} 个产物与重新计算结果逐字节一致`)
  process.exit(0)
}

let changed = 0
let same = 0
for (const out of outputs) {
  const p = join(ROOT, out.rel)
  mkdirSync(dirname(p), { recursive: true })
  if (existsSync(p) && readFileSync(p).equals(out.buf)) {
    same++
  } else {
    writeFileSync(p, out.buf)
    changed++
  }
}

for (const out of outputs) {
  if (out.kind === 'ico') {
    const detail = out.frames.map((f) => `${f.size}:${pct(f.fill.w)}/${pct(f.fill.h)}`).join(' ')
    console.log(`[win-icon] ${out.rel} 帧尺寸 ${out.frames.map((f) => f.size).join('/')} 填充率 ${detail}`)
  }
}
const pngOutputs = outputs.filter((o) => o.kind === 'png')
if (pngOutputs.length) {
  const minW = Math.min(...pngOutputs.map((o) => o.fill.w))
  const maxW = Math.max(...pngOutputs.map((o) => o.fill.w))
  const minH = Math.min(...pngOutputs.map((o) => o.fill.h))
  const maxH = Math.max(...pngOutputs.map((o) => o.fill.h))
  console.log(
    `[win-icon] build/icons/win/logo-*.png ${pngOutputs.length} 个 ${WIN_VARIANT_SIZE}×${WIN_VARIANT_SIZE} 填充率 宽 ${pct(minW)}–${pct(maxW)} 高 ${pct(minH)}–${pct(maxH)}`
  )
}
console.log(`[win-icon] 写入 ${changed}，跳过 ${same}（共 ${outputs.length}）`)
