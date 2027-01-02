/**
 * 零依赖 ZIP 读取 / 解压工具（`scripts/verify-package.mjs` 与 `scripts/fetch-mingit.mjs` 共用）。
 *
 * 为什么自己写而不用现成方案：
 *   - 打包校验要同时能在 macOS 与 windows-latest 上跑，Windows runner 没有 `unzip`；
 *   - 系统 `tar`（bsdtar）在 Linux 上并不认 zip；
 *   - `unzipper` 只是 electron-builder 的传递依赖，不属于本仓库的直接依赖，不能作为硬依赖。
 *
 * 只实现我们实际用到的子集：中央目录列举、单条目读取、整包解压（stored / deflate）。
 * 不支持 ZIP64（>4GB 或 >65535 条目）与加密条目 —— 打包产物远低于该上限，遇到时明确报错而不是静默出错。
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
/** 注释最长 65535 字节 + 22 字节固定尾 → 从尾部最多回扫 64KB + 一点余量。 */
const MAX_EOCD_SCAN = 66 * 1024

function findEocd(buf) {
  const lower = Math.max(0, buf.length - MAX_EOCD_SCAN)
  for (let i = buf.length - 22; i >= lower; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  throw new Error('not a zip archive (end-of-central-directory record not found)')
}

function parseCentralDirectory(buf) {
  const eocd = findEocd(buf)
  const count = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('zip64 archives are not supported by scripts/lib/zip.mjs')
  }
  const entries = []
  let p = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) {
      throw new Error(`corrupt zip central directory at offset ${p}`)
    }
    const versionMadeBy = buf.readUInt16LE(p + 4)
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const compressedSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const externalAttrs = buf.readUInt32LE(p + 38)
    const localHeaderOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    const madeByUnix = versionMadeBy >>> 8 === 3
    const unixMode = madeByUnix ? (externalAttrs >>> 16) & 0o7777 : 0
    const isDirectory = name.endsWith('/')
      || (madeByUnix ? (unixMode & 0o170000) === 0o040000 : (externalAttrs & 0x10) !== 0)
    entries.push({
      name,
      isDirectory,
      method,
      encrypted: (flags & 0x1) !== 0,
      compressedSize,
      size,
      madeByUnix,
      unixMode,
      localHeaderOffset
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export class ZipArchive {
  constructor(zipPath) {
    this.zipPath = zipPath
    // 打包产物在百 MB 级，整包读进内存最简单也最快（Buffer 走堆外，不占 V8 老生代）。
    this.buf = readFileSync(zipPath)
    this.entries = parseCentralDirectory(this.buf)
  }

  names() {
    return this.entries.map((e) => e.name)
  }

  has(name) {
    return this.entries.some((e) => e.name === name)
  }

  entry(name) {
    return this.entries.find((e) => e.name === name) || null
  }

  readEntry(entry) {
    if (entry.encrypted) throw new Error(`encrypted zip entry is not supported: ${entry.name}`)
    const p = entry.localHeaderOffset
    if (p + 30 > this.buf.length || this.buf.readUInt32LE(p) !== LOCAL_SIG) {
      throw new Error(`corrupt zip local header for ${entry.name}`)
    }
    const nameLen = this.buf.readUInt16LE(p + 26)
    const extraLen = this.buf.readUInt16LE(p + 28)
    const start = p + 30 + nameLen + extraLen
    const raw = this.buf.subarray(start, start + entry.compressedSize)
    if (entry.method === 0) return Buffer.from(raw)
    if (entry.method === 8) return inflateRawSync(raw)
    throw new Error(`unsupported zip compression method ${entry.method} for ${entry.name}`)
  }

  /** 读取单个条目，不存在时返回 null。 */
  read(name) {
    const entry = this.entry(name)
    return entry ? this.readEntry(entry) : null
  }

  /**
   * 解压到 destDir。`strip` 为要剥掉的前导目录层数（MinGit zip 没有外层目录，用 0）。
   * 拒绝任何越出 destDir 的路径（zip-slip）。
   */
  extractTo(destDir, { strip = 0 } = {}) {
    const root = path.resolve(destDir)
    mkdirSync(root, { recursive: true })
    let files = 0
    for (const entry of this.entries) {
      const parts = entry.name.split('/').filter(Boolean)
      if (strip > 0) parts.splice(0, strip)
      if (!parts.length) continue
      const outPath = path.resolve(root, parts.join(path.sep))
      if (outPath !== root && !outPath.startsWith(root + path.sep)) {
        throw new Error(`refusing to extract outside target directory: ${entry.name}`)
      }
      if (entry.isDirectory) {
        mkdirSync(outPath, { recursive: true })
        continue
      }
      mkdirSync(path.dirname(outPath), { recursive: true })
      writeFileSync(outPath, this.readEntry(entry))
      if (entry.madeByUnix && entry.unixMode) {
        try {
          chmodSync(outPath, entry.unixMode & 0o777)
        } catch {
          // Windows 上 chmod 只影响只读位，忽略失败
        }
      }
      files += 1
    }
    return { files }
  }
}

export function openZip(zipPath) {
  return new ZipArchive(zipPath)
}
