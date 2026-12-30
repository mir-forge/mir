/**
 * `.mirpack` 解包（容器判定 → 解密 → gunzip → tar → manifest 校验 → 逐条 sha256 校验）。
 *
 * 任何一条 sha256 不匹配都**整体拒绝**（不返回部分条目），避免半损坏的包写坏本地数据。
 * 纯 Node（fs / zlib / hotTar / shared/mirpack），不 import electron。
 */
import * as fs from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { parseTarBuffer } from '../hotTar'
import {
  MIRPACK_MANIFEST_ENTRY,
  blacklistReason,
  isEncryptedContainer,
  parseContainer,
  sha256Hex,
  validateManifest,
  type MirpackEntry,
  type MirpackManifest
} from '../../shared/mirpack'

export interface UnpackedEntry extends MirpackEntry {
  data: Buffer
}

export interface UnpackResult {
  manifest: MirpackManifest
  entries: UnpackedEntry[]
  /** 逻辑路径 → 条目数据 */
  byLogical: Map<string, Buffer>
  encrypted: boolean
}

export interface UnpackOptions {
  passphrase?: string
}

/** 包内是否加密容器（只看 magic，不解密） */
export function isEncryptedPackFile(buffer: Buffer): boolean {
  return isEncryptedContainer(buffer)
}

/**
 * 解包并校验。校验失败抛错（调用方据此整体拒绝导入）。
 */
export async function unpackBuffer(buffer: Buffer, options: UnpackOptions = {}): Promise<UnpackResult> {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const { payload, encrypted } = await parseContainer(buf, { passphrase: options.passphrase })

  let tarBuf: Buffer
  try {
    tarBuf = gunzipSync(payload)
  } catch (error) {
    throw new Error(`.mirpack 解压失败（不是有效的 tar.gz）：${String((error as Error)?.message ?? error)}`)
  }

  const tarEntries = parseTarBuffer(tarBuf)
  const rawByLogical = new Map<string, Buffer>()
  let manifestRaw: Buffer | undefined
  for (const entry of tarEntries) {
    if (entry.name === MIRPACK_MANIFEST_ENTRY) {
      manifestRaw = entry.data
      continue
    }
    rawByLogical.set(entry.name, entry.data)
  }
  if (!manifestRaw) throw new Error('包内缺少 manifest.json，拒绝导入')

  let manifestJson: unknown
  try {
    manifestJson = JSON.parse(manifestRaw.toString('utf8'))
  } catch (error) {
    throw new Error(`manifest.json 解析失败：${String((error as Error)?.message ?? error)}`)
  }

  const validation = validateManifest(manifestJson)
  if (!validation.ok || !validation.manifest) {
    throw new Error(validation.error ?? 'manifest 校验失败')
  }
  const manifest = validation.manifest

  const entries: UnpackedEntry[] = []
  const byLogical = new Map<string, Buffer>()

  for (const entry of manifest.entries) {
    // 凭据黑名单的放行只看「该条目自身的域」，不看整包是否声明了 credentials 域
    const entryAllowsCredentials = entry.domain === 'credentials'
    const blocked = blacklistReason(entry.logical, { allowCredentials: entryAllowsCredentials })
    if (blocked) throw new Error(`包内含黑名单条目（${blocked}）：${entry.logical}`)
    const data = rawByLogical.get(entry.logical)
    if (!data) throw new Error(`包内缺少 manifest 声明的条目：${entry.logical}`)
    if (data.length !== entry.size) {
      throw new Error(`条目大小不匹配：${entry.logical}（manifest ${entry.size}，实际 ${data.length}）`)
    }
    const actual = sha256Hex(data)
    if (actual !== entry.sha256) {
      throw new Error(`条目 sha256 校验失败：${entry.logical}`)
    }
    entries.push({ ...entry, data })
    byLogical.set(entry.logical, data)
  }

  return { manifest, entries, byLogical, encrypted }
}

export async function unpackFile(filePath: string, options: UnpackOptions = {}): Promise<UnpackResult> {
  let buffer: Buffer
  try {
    buffer = fs.readFileSync(filePath)
  } catch (error) {
    throw new Error(`读取 .mirpack 文件失败：${String((error as Error)?.message ?? error)}`)
  }
  return await unpackBuffer(buffer, options)
}

/**
 * 读取包的基本信息（是否需要口令），供 UI 在弹出「输入口令」前判断。
 */
export function peekPackFile(filePath: string): {
  exists: boolean
  bytes: number
  encrypted: boolean
} {
  try {
    const stat = fs.statSync(filePath)
    const fd = fs.openSync(filePath, 'r')
    try {
      const head = Buffer.alloc(Math.min(64, stat.size))
      fs.readSync(fd, head, 0, head.length, 0)
      return { exists: true, bytes: stat.size, encrypted: isEncryptedContainer(head) }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return { exists: false, bytes: 0, encrypted: false }
  }
}
