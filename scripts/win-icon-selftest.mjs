#!/usr/bin/env node
/**
 * win-icon:selftest —— Windows 图标铺满画布门禁（纯 Node，不启动 Electron，不依赖第三方包）。
 *
 * 覆盖内容：
 *   1. build/icon-win.ico：ICONDIR 帧尺寸集合 ⊇ {16,20,24,32,40,48,64,128,256}；
 *      最大帧 256 且数据块以 PNG 魔数开头；每帧解码后 alpha>0 bbox 宽/高 ÷ 帧尺寸 ∈ [0.94, 1.0]；
 *   2. build/icon-win-dev.ico：同样断言帧集合、PNG 魔数与填充率；
 *   3. 运行期 Windows 图标：build/icons/win 下 16 个变体齐全、均 256×256、填充率 ≥ 0.94；
 *   4. 反向守卫：build/icon.png / build/icon-dev.png / build/icons/256/logo-*.png
 *      的 alpha bbox 填充率仍 ≤ 0.84（证明 macOS 母版未被误改）；
 *   5. 源码锚定：package.json build.win.icon 指向 build/icon-win.ico；appIcon.ts 含
 *      icons/win 且 win32 分支；sync-app-icons.mjs 含 win 同步；
 *   6. 变异自证：篡改帧宽字节 / PNG 魔数 / alpha 边界，断言必须报错。
 *
 * 运行：npm run win-icon:selftest
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rel = (p) => join(root, p)
const read = (p) => readFileSync(rel(p), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}
function section(title) {
  console.log(`\n${title}`)
}
const pct = (v) => (v * 100).toFixed(1) + '%'

/* ──────────────────────────── PNG 解码 ──────────────────────────── */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function isPng(buf) {
  return buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
}

/** 解码 8-bit 非交错 PNG 为 RGBA（支持 colorType 0/2/3/4/6）。 */
function decodePNG(fileOrBuf, label = '<buffer>') {
  const buf = Buffer.isBuffer(fileOrBuf) ? fileOrBuf : readFileSync(fileOrBuf)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error(`不是 PNG: ${label}`)
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette = null
  let trns = null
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
    } else if (type === 'PLTE') palette = data
    else if (type === 'tRNS') trns = data
    else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8) throw new Error(`仅支持 8-bit PNG，实际 ${bitDepth}: ${label}`)
  if (interlace !== 0) throw new Error(`不支持交错 PNG: ${label}`)
  if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`不支持的 colorType=${colorType}: ${label}`)
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1
  const stride = width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  if (raw.length < height * (stride + 1)) throw new Error(`IDAT 数据不足: ${label}`)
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
      } else if (filter !== 0) throw new Error(`未知 PNG filter ${filter}: ${label}`)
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
    } else if (colorType === 3) {
      if (!palette) throw new Error(`缺少 PLTE: ${label}`)
      const pi = pixels[i]
      r = palette[pi * 3]; g = palette[pi * 3 + 1]; b = palette[pi * 3 + 2]
      if (trns && pi < trns.length) al = trns[pi]
    } else {
      r = g = b = pixels[i]
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = al
  }
  return { width, height, data: rgba }
}

/* ──────────────────────────── ICO 解析 ──────────────────────────── */

const REQUIRED_ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const FILL_MIN = 0.94
const FILL_MAX = 1.0

function parseIco(buf) {
  if (buf.length < 6) throw new Error('ICO 过短')
  const reserved = buf.readUInt16LE(0)
  const type = buf.readUInt16LE(2)
  const count = buf.readUInt16LE(4)
  if (reserved !== 0) throw new Error(`ICONDIR reserved=${reserved}（应为 0）`)
  if (type !== 1) throw new Error(`ICONDIR type=${type}（应为 1）`)
  if (count < 1) throw new Error('ICONDIR 帧数为 0')
  if (buf.length < 6 + count * 16) throw new Error('ICONDIR 帧表截断')
  const entries = []
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16
    const wRaw = buf[o]
    const hRaw = buf[o + 1]
    const width = wRaw === 0 ? 256 : wRaw
    const height = hRaw === 0 ? 256 : hRaw
    const planes = buf.readUInt16LE(o + 4)
    const bitCount = buf.readUInt16LE(o + 6)
    const size = buf.readUInt32LE(o + 8)
    const offset = buf.readUInt32LE(o + 12)
    if (offset + size > buf.length) throw new Error(`帧 ${width}px 数据越界（offset=${offset} size=${size}）`)
    entries.push({ width, height, planes, bitCount, size, offset, data: buf.subarray(offset, offset + size) })
  }
  return { count, entries }
}

/** 解码 32 位 BGRA BMP DIB 帧（height 字段为 2*h）。 */
function decodeBmpFrame(buf) {
  if (buf.length < 40) throw new Error('BMP DIB 头过短')
  const biSize = buf.readUInt32LE(0)
  if (biSize < 40) throw new Error(`BMP DIB biSize=${biSize} < 40`)
  const width = buf.readInt32LE(4)
  const heightField = buf.readInt32LE(8)
  if (heightField <= 0 || heightField % 2 !== 0) {
    throw new Error(`BMP DIB height=${heightField}（应为 2*h）`)
  }
  const height = heightField / 2
  const bitCount = buf.readUInt16LE(14)
  if (bitCount !== 32) throw new Error(`BMP DIB bitCount=${bitCount}（应为 32）`)
  if (width <= 0 || height <= 0) throw new Error(`BMP DIB 尺寸非法 ${width}×${height}`)
  const pixelOffset = biSize
  if (pixelOffset + width * height * 4 > buf.length) throw new Error('BMP DIB 像素数据截断')
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y
    for (let x = 0; x < width; x++) {
      const s = pixelOffset + (srcY * width + x) * 4
      const d = (y * width + x) * 4
      rgba[d] = buf[s + 2]
      rgba[d + 1] = buf[s + 1]
      rgba[d + 2] = buf[s]
      rgba[d + 3] = buf[s + 3]
    }
  }
  return { width, height, data: rgba }
}

function decodeIcoFrame(entry) {
  return isPng(entry.data)
    ? decodePNG(entry.data, `ICO ${entry.width}px 帧`)
    : decodeBmpFrame(entry.data)
}

function alphaFill(width, height, data) {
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
  if (maxX < 0) return { w: 0, h: 0 }
  return { w: (maxX - minX + 1) / width, h: (maxY - minY + 1) / height }
}

function fillViolation(width, height, data) {
  const f = alphaFill(width, height, data)
  if (f.w < FILL_MIN - 1e-9 || f.h < FILL_MIN - 1e-9) {
    return `填充率 ${pct(f.w)}/${pct(f.h)} < ${pct(FILL_MIN)}`
  }
  if (f.w > FILL_MAX + 1e-9 || f.h > FILL_MAX + 1e-9) {
    return `填充率 ${pct(f.w)}/${pct(f.h)} > ${pct(FILL_MAX)}`
  }
  return null
}

function inspectIco(buf) {
  const out = {
    parseError: null,
    entries: [],
    widths: [],
    maxWidth: 0,
    maxFrameIsPng: false,
    frameResults: [],
    errors: []
  }
  let parsed
  try {
    parsed = parseIco(buf)
  } catch (error) {
    out.parseError = String(error?.message ?? error)
    out.errors.push(`解析失败: ${out.parseError}`)
    return out
  }
  out.entries = parsed.entries
  out.widths = parsed.entries.map((e) => e.width)
  out.maxWidth = Math.max(...out.widths)
  for (const req of REQUIRED_ICO_SIZES) {
    if (!out.widths.includes(req)) out.errors.push(`缺少 ${req} 帧`)
  }
  const maxEntry = parsed.entries.reduce((a, b) => (b.width > a.width ? b : a), parsed.entries[0])
  out.maxFrameIsPng = maxEntry.width === 256 && isPng(maxEntry.data)
  if (out.maxWidth < 256) out.errors.push(`最大帧 ${out.maxWidth} < 256`)
  else if (!out.maxFrameIsPng) out.errors.push(`最大帧 ${maxEntry.width} 不是 PNG 数据`)
  for (const entry of parsed.entries) {
    const kind = isPng(entry.data) ? 'png' : 'bmp'
    try {
      const img = decodeIcoFrame(entry)
      const sizeOk = img.width === entry.width && img.height === entry.height
      const fill = alphaFill(img.width, img.height, img.data)
      const violation = fillViolation(img.width, img.height, img.data)
      out.frameResults.push({ size: entry.width, kind, fill, sizeOk, violation })
      if (!sizeOk) {
        out.errors.push(`${entry.width} 帧解码尺寸 ${img.width}×${img.height} 与目录不符`)
      }
      if (violation) out.errors.push(`${entry.width} 帧${violation}`)
    } catch (error) {
      out.frameResults.push({ size: entry.width, kind, error: String(error?.message ?? error) })
      out.errors.push(`${entry.width} 帧解码失败: ${String(error?.message ?? error)}`)
    }
  }
  return out
}

/* ──────────────────────────── 自测主体 ──────────────────────────── */

try {
  /* ── 0. 色表名（与 gen-logo-colors PALETTE 对齐） ─────────────────── */
  const genSrc = read('scripts/gen-logo-colors.mjs')
  const palStart = genSrc.indexOf('const PALETTE = [')
  const palEnd = genSrc.indexOf(']', palStart)
  const paletteNames = [...genSrc.slice(palStart, palEnd).matchAll(/\bname:\s*'([a-z0-9-]+)'/g)].map((m) => m[1])

  /* ── 1. build/icon-win.ico ──────────────────────────────────────── */
  section('1. build/icon-win.ico（帧集合 / PNG 魔数 / 填充率）')
  const icoPath = 'build/icon-win.ico'
  check(`${icoPath} 存在且非空`, existsSync(rel(icoPath)) && statSync(rel(icoPath)).size > 0)
  const icoBuf = readFileSync(rel(icoPath))
  const ico = inspectIco(icoBuf)
  check(`${icoPath} ICONDIR 可解析`, ico.parseError === null, String(ico.parseError))
  check(
    `${icoPath} 帧尺寸集合 ⊇ {${REQUIRED_ICO_SIZES.join(', ')}}`,
    REQUIRED_ICO_SIZES.every((s) => ico.widths.includes(s)),
    `实际：${[...new Set(ico.widths)].sort((a, b) => a - b).join(', ')}`
  )
  check(`${icoPath} 最大帧为 256 且数据块以 PNG 魔数开头`, ico.maxWidth === 256 && ico.maxFrameIsPng, `maxWidth=${ico.maxWidth} isPng=${ico.maxFrameIsPng}`)
  for (const fr of ico.frameResults) {
    if (fr.error) {
      check(`${icoPath} ${fr.size}px 帧（${fr.kind}）可解码`, false, fr.error)
    } else {
      check(
        `${icoPath} ${fr.size}px 帧（${fr.kind}）alpha bbox 填充率 ${pct(fr.fill.w)}/${pct(fr.fill.h)} ∈ [94%, 100%]`,
        fr.sizeOk && fr.violation === null,
        fr.violation || (fr.sizeOk ? '' : '解码尺寸与目录不符')
      )
    }
  }

  /* ── 2. build/icon-win-dev.ico ──────────────────────────────────── */
  section('2. build/icon-win-dev.ico（dev 通道同样断言）')
  const devIcoPath = 'build/icon-win-dev.ico'
  check(`${devIcoPath} 存在且非空`, existsSync(rel(devIcoPath)) && statSync(rel(devIcoPath)).size > 0)
  const devIcoBuf = readFileSync(rel(devIcoPath))
  const devIco = inspectIco(devIcoBuf)
  check(`${devIcoPath} ICONDIR 可解析`, devIco.parseError === null, String(devIco.parseError))
  check(
    `${devIcoPath} 帧尺寸集合 ⊇ {${REQUIRED_ICO_SIZES.join(', ')}}`,
    REQUIRED_ICO_SIZES.every((s) => devIco.widths.includes(s)),
    `实际：${[...new Set(devIco.widths)].sort((a, b) => a - b).join(', ')}`
  )
  check(`${devIcoPath} 最大帧为 256 且数据块以 PNG 魔数开头`, devIco.maxWidth === 256 && devIco.maxFrameIsPng, `maxWidth=${devIco.maxWidth} isPng=${devIco.maxFrameIsPng}`)
  check(
    `${devIcoPath} 每帧填充率均在 [94%, 100%]`,
    devIco.frameResults.length === REQUIRED_ICO_SIZES.length && devIco.frameResults.every((fr) => !fr.error && fr.sizeOk && fr.violation === null),
    devIco.errors.join(' | ')
  )

  /* ── 3. 运行期 Windows 图标（build/icons/win） ───────────────────── */
  section('3. 运行期 Windows 图标（build/icons/win）')
  const winDir = rel('build/icons/win')
  check('build/icons/win 目录存在', existsSync(winDir))
  const winFiles = existsSync(winDir)
    ? readdirSync(winDir).filter((f) => /^logo-.+\.png$/.test(f) && statSync(join(winDir, f)).isFile()).sort()
    : []
  const expectedWinFiles = paletteNames.map((n) => `logo-${n}.png`).sort()
  check('PALETTE 解析出 16 个色名', paletteNames.length === 16, `实际 ${paletteNames.length}`)
  check(
    'build/icons/win 下 16 个变体齐全且无多余变体',
    winFiles.length === 16 && expectedWinFiles.every((f) => winFiles.includes(f)),
    `实际：${winFiles.join(', ')}`
  )
  let winMinW = 1
  let winMinH = 1
  let winMaxW = 0
  let winMaxH = 0
  for (const name of paletteNames) {
    const p = `build/icons/win/logo-${name}.png`
    if (!existsSync(rel(p))) {
      check(`${p} 存在`, false, '文件缺失')
      continue
    }
    let img
    try {
      img = decodePNG(rel(p), p)
    } catch (error) {
      check(`${p} 可解码`, false, String(error?.message ?? error))
      continue
    }
    const fill = alphaFill(img.width, img.height, img.data)
    const violation = fillViolation(img.width, img.height, img.data)
    winMinW = Math.min(winMinW, fill.w)
    winMinH = Math.min(winMinH, fill.h)
    winMaxW = Math.max(winMaxW, fill.w)
    winMaxH = Math.max(winMaxH, fill.h)
    check(
      `${p} 256×256 且填充率 ${pct(fill.w)}/${pct(fill.h)} ∈ [94%, 100%]`,
      img.width === 256 && img.height === 256 && violation === null,
      violation || `尺寸 ${img.width}×${img.height}`
    )
  }
  check(
    'build/icons/win 16 个变体填充率汇总在 [94%, 100%]',
    winMinW >= FILL_MIN - 1e-9 && winMinH >= FILL_MIN - 1e-9 && winMaxW <= FILL_MAX + 1e-9 && winMaxH <= FILL_MAX + 1e-9,
    `宽 ${pct(winMinW)}–${pct(winMaxW)} 高 ${pct(winMinH)}–${pct(winMaxH)}`
  )

  /* ── 4. 反向守卫：macOS 母版填充率仍 ≤ 0.84 ──────────────────────── */
  section('4. 反向守卫（macOS 母版未被误改：alpha bbox 填充率 ≤ 84%）')
  const MASTER_MAX_FILL = 0.84
  for (const master of ['build/icon.png', 'build/icon-dev.png']) {
    try {
      const img = decodePNG(rel(master), master)
      const fill = alphaFill(img.width, img.height, img.data)
      check(
        `${master}（${img.width}×${img.height}）填充率 ${pct(fill.w)}/${pct(fill.h)} ≤ ${pct(MASTER_MAX_FILL)}`,
        fill.w > 0 && fill.h > 0 && fill.w <= MASTER_MAX_FILL + 1e-9 && fill.h <= MASTER_MAX_FILL + 1e-9,
        `实际 ${pct(fill.w)}/${pct(fill.h)}`
      )
    } catch (error) {
      check(`${master} 可解码`, false, String(error?.message ?? error))
    }
  }
  for (const name of paletteNames) {
    const p = `build/icons/256/logo-${name}.png`
    try {
      const img = decodePNG(rel(p), p)
      const fill = alphaFill(img.width, img.height, img.data)
      check(
        `${p} 填充率 ${pct(fill.w)}/${pct(fill.h)} ≤ ${pct(MASTER_MAX_FILL)}`,
        fill.w > 0 && fill.h > 0 && fill.w <= MASTER_MAX_FILL + 1e-9 && fill.h <= MASTER_MAX_FILL + 1e-9,
        `实际 ${pct(fill.w)}/${pct(fill.h)}`
      )
    } catch (error) {
      check(`${p} 可解码`, false, String(error?.message ?? error))
    }
  }

  /* ── 5. 源码锚定 ──────────────────────────────────────────────── */
  section('5. 源码锚定（package.json / appIcon.ts / sync-app-icons.mjs）')
  const pkg = JSON.parse(read('package.json'))
  check('package.json build.win.icon === build/icon-win.ico', pkg?.build?.win?.icon === 'build/icon-win.ico', String(pkg?.build?.win?.icon))
  check('package.json 注册 icon:win 脚本', pkg?.scripts?.['icon:win'] === 'node scripts/build-win-icon.mjs', String(pkg?.scripts?.['icon:win']))
  check('package.json 注册 win-icon:selftest 脚本', pkg?.scripts?.['win-icon:selftest'] === 'node scripts/win-icon-selftest.mjs', String(pkg?.scripts?.['win-icon:selftest']))
  check(
    'package.json build 脚本前置 build-win-icon.mjs 且紧邻 sync-app-icons.mjs',
    String(pkg?.scripts?.build ?? '').startsWith('node scripts/build-win-icon.mjs && node scripts/sync-app-icons.mjs && '),
    String(pkg?.scripts?.build)
  )
  check('package.json selftest 链包含 win-icon:selftest', /npm run --silent win-icon:selftest/.test(String(pkg?.scripts?.selftest ?? '')))

  const appIconSrc = read('src/main/appIcon.ts')
  check('src/main/appIcon.ts 含 icons/win 路径', appIconSrc.includes("'icons', 'win'") || appIconSrc.includes('icons/win'))
  check("src/main/appIcon.ts 含 process.platform === 'win32' 分支", /process\.platform === 'win32'/.test(appIconSrc))
  check("src/main/appIcon.ts 非 win32 仍取 icons/<file>", /loadIcon\(join\(getActiveOutRoot\(\), 'icons', file\)\)/.test(appIconSrc))

  const syncSrc = read('scripts/sync-app-icons.mjs')
  check("scripts/sync-app-icons.mjs 同步 build/icons/win → out/icons/win", /SRC_ICON_DIR, 'win', file/.test(syncSrc) && /out\/icons\/win/.test(syncSrc))

  /* ── 6. 变异自证（篡改断言目标应报错） ─────────────────────────── */
  section('6. 变异自证（篡改断言目标应报错）')
  const mutatedWidth = Buffer.from(icoBuf)
  mutatedWidth[6] = 17 // 第 1 条 ICONDIRENTRY 的 width 字节（16 → 17）
  const widthRes = inspectIco(mutatedWidth)
  check(
    '变异 1：篡改 16px 帧宽字节 → 帧集合断言报错',
    widthRes.errors.some((e) => e.includes('缺少 16 帧')),
    widthRes.errors.join(' | ')
  )

  const maxEntry = ico.entries.find((e) => e.width === 256)
  const mutatedMagic = Buffer.from(icoBuf)
  if (maxEntry) mutatedMagic.fill(0, maxEntry.offset, maxEntry.offset + 4)
  const magicRes = inspectIco(mutatedMagic)
  check(
    '变异 2：清零 256px 帧 PNG 魔数 → PNG 魔数断言报错',
    magicRes.errors.some((e) => e.includes('不是 PNG')),
    magicRes.errors.join(' | ')
  )

  const frame256 = maxEntry ? decodeIcoFrame(maxEntry) : null
  const mutatedAlpha = frame256 ? Buffer.from(frame256.data) : null
  if (frame256 && mutatedAlpha) {
    const cut = Math.floor(frame256.width * 0.9)
    for (let y = 0; y < frame256.height; y++) {
      for (let x = cut; x < frame256.width; x++) {
        mutatedAlpha[(y * frame256.width + x) * 4 + 3] = 0
      }
    }
  }
  const fillMutErr = frame256 && mutatedAlpha ? fillViolation(frame256.width, frame256.height, mutatedAlpha) : '无 256 帧'
  check(
    '变异 3：裁掉右侧 10% alpha → 填充率断言报错',
    fillMutErr !== null,
    String(fillMutErr)
  )
} catch (error) {
  failed++
  console.error('\n[win-icon-selftest] 未捕获异常：', error?.stack || error)
}

console.log(`\n[win-icon-selftest] 通过 ${passed} / 失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
