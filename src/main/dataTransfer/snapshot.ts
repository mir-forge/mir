/**
 * 导入前快照与回滚：`<userData>/.import-snapshots/<ts>/`
 *
 * - `manifest.json`：这次快照覆盖了哪些文件 / 哪些 store 键（含「原本不存在」标记）
 * - `files/<logical>`：被覆盖文件的原始字节（原本不存在的文件不落盘，回滚时删除）
 * - `store.json`：被覆盖 store 键的原始值（原本不存在则记录 existed:false，回滚时 delete）
 *
 * 纯 Node（fs），store 通过 {@link StoreLike} 注入，不 import electron。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  isSafeLogicalPath,
  resolveLogicalPath,
  type MirpackRoots
} from '../../shared/mirpack'

/** electron-store 的最小接口（get 支持点号路径） */
export interface StoreLike {
  get(key: string): unknown
  set(key: string, value: unknown): void
  delete(key: string): void
}

export const SNAPSHOT_DIR_NAME = '.import-snapshots'
export const DEFAULT_KEEP_SNAPSHOTS = 5

export interface SnapshotFileRecord {
  logical: string
  existed: boolean
  size?: number
}

export interface SnapshotStoreRecord {
  key: string
  existed: boolean
}

export interface SnapshotManifest {
  id: string
  createdAt: string
  appVersion?: string
  files: SnapshotFileRecord[]
  storeKeys: SnapshotStoreRecord[]
  source?: {
    preset?: string
    appVersion?: string
    createdAt?: string
    domains?: string[]
  }
  rolledBack?: boolean
  rolledBackAt?: string
}

interface SnapshotStoreFile {
  keys: Record<string, { existed: boolean; value?: unknown }>
}

export function snapshotsDir(userData: string): string {
  return path.join(userData, SNAPSHOT_DIR_NAME)
}

function snapshotPath(userData: string, id: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`非法快照 ID：${id}`)
  return path.join(snapshotsDir(userData), id)
}

function timestampId(now: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
    '-',
    pad(now.getMilliseconds(), 3)
  ].join('')
}

function uniqueId(userData: string, base: string): string {
  let candidate = base
  let counter = 1
  while (fs.existsSync(path.join(snapshotsDir(userData), candidate))) {
    candidate = `${base}-${counter}`
    counter++
  }
  return candidate
}

export interface CreateSnapshotInput {
  roots: MirpackRoots
  store: StoreLike
  /** 会被覆盖（或新建）的逻辑文件路径 */
  files: string[]
  /** 会被写入的 store 键 */
  storeKeys: string[]
  appVersion?: string
  source?: SnapshotManifest['source']
  now?: Date
}

export interface CreateSnapshotResult {
  manifest: SnapshotManifest
  dir: string
}

/**
 * 写前快照：把将被覆盖的文件与 store 键原样保存下来。
 */
export function createSnapshot(userData: string, input: CreateSnapshotInput): CreateSnapshotResult {
  const id = uniqueId(userData, timestampId(input.now))
  const dir = path.join(snapshotsDir(userData), id)
  const filesDir = path.join(dir, 'files')
  fs.mkdirSync(filesDir, { recursive: true })

  const fileRecords: SnapshotFileRecord[] = []
  for (const logical of [...new Set(input.files)]) {
    if (!isSafeLogicalPath(logical)) continue
    const abs = resolveLogicalPath(logical, input.roots)
    if (!abs) continue
    let existed = false
    let size: number | undefined
    try {
      const stat = fs.lstatSync(abs)
      existed = stat.isFile()
      if (existed) size = stat.size
    } catch {
      existed = false
    }
    if (existed) {
      const dest = path.join(filesDir, ...logical.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(abs, dest)
    }
    fileRecords.push({ logical, existed, ...(size !== undefined ? { size } : {}) })
  }

  const storeFile: SnapshotStoreFile = { keys: {} }
  const storeRecords: SnapshotStoreRecord[] = []
  for (const key of [...new Set(input.storeKeys)]) {
    const value = input.store.get(key)
    const existed = value !== undefined
    storeRecords.push({ key, existed })
    if (existed) {
      try {
        storeFile.keys[key] = { existed: true, value: JSON.parse(JSON.stringify(value)) }
      } catch {
        // 不可序列化的值不进快照（回滚时该键保持原样）
      }
    } else {
      storeFile.keys[key] = { existed: false }
    }
  }
  fs.writeFileSync(path.join(dir, 'store.json'), `${JSON.stringify(storeFile, null, 2)}\n`, 'utf8')

  const manifest: SnapshotManifest = {
    id,
    createdAt: (input.now ?? new Date()).toISOString(),
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    files: fileRecords,
    storeKeys: storeRecords,
    ...(input.source ? { source: input.source } : {})
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { manifest, dir }
}

export interface RollbackResult {
  ok: boolean
  snapshotId: string
  restoredFiles: number
  removedFiles: number
  restoredKeys: number
  removedKeys: number
}

/**
 * 回滚到某份快照：存在的文件写回原字节，原本不存在的文件删除；
 * store 键按快照 set / delete。
 */
export function rollbackSnapshot(
  userData: string,
  snapshotId: string,
  options: { roots: MirpackRoots; store: StoreLike }
): RollbackResult {
  const dir = snapshotPath(userData, snapshotId)
  const manifestFile = path.join(dir, 'manifest.json')
  if (!fs.existsSync(manifestFile)) throw new Error(`快照不存在：${snapshotId}`)
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as SnapshotManifest

  let restoredFiles = 0
  let removedFiles = 0
  for (const record of manifest.files ?? []) {
    if (!isSafeLogicalPath(record.logical)) continue
    const abs = resolveLogicalPath(record.logical, options.roots)
    if (!abs) continue
    if (record.existed) {
      const src = path.join(dir, 'files', ...record.logical.split('/'))
      if (!fs.existsSync(src)) continue
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.copyFileSync(src, abs)
      restoredFiles++
    } else if (fs.existsSync(abs)) {
      try {
        fs.rmSync(abs, { force: true })
        removedFiles++
      } catch {
        // ignore
      }
    }
  }

  let restoredKeys = 0
  let removedKeys = 0
  const storeFile = path.join(dir, 'store.json')
  if (fs.existsSync(storeFile)) {
    let parsed: SnapshotStoreFile | null = null
    try {
      parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8')) as SnapshotStoreFile
    } catch {
      parsed = null
    }
    for (const [key, record] of Object.entries(parsed?.keys ?? {})) {
      if (record.existed) {
        options.store.set(key, record.value)
        restoredKeys++
      } else {
        options.store.delete(key)
        removedKeys++
      }
    }
  }

  manifest.rolledBack = true
  manifest.rolledBackAt = new Date().toISOString()
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  return { ok: true, snapshotId, restoredFiles, removedFiles, restoredKeys, removedKeys }
}

export function listSnapshots(userData: string): SnapshotManifest[] {
  const root = snapshotsDir(userData)
  let names: string[]
  try {
    names = fs.readdirSync(root)
  } catch {
    return []
  }
  const out: SnapshotManifest[] = []
  for (const name of names) {
    const manifestFile = path.join(root, name, 'manifest.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as SnapshotManifest
      if (parsed && typeof parsed.id === 'string') out.push(parsed)
    } catch {
      // 忽略不完整/损坏的快照目录
    }
  }
  // id 带时间戳，字典序即时间序
  out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  return out
}

export function deleteSnapshot(userData: string, snapshotId: string): boolean {
  const dir = snapshotPath(userData, snapshotId)
  if (!fs.existsSync(dir)) return false
  fs.rmSync(dir, { recursive: true, force: true })
  return true
}

/** 只保留最近 N 份快照，返回被清理的 id */
export function pruneSnapshots(userData: string, keep: number = DEFAULT_KEEP_SNAPSHOTS): string[] {
  const snapshots = listSnapshots(userData)
  const removed: string[] = []
  for (const snapshot of snapshots.slice(Math.max(0, keep))) {
    if (deleteSnapshot(userData, snapshot.id)) removed.push(snapshot.id)
  }
  return removed
}
