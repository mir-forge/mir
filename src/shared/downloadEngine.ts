/**
 * 自研多连接断点续传下载引擎 —— 共享纯函数与类型。
 *
 * 纪律：本文件不得 import electron（也不做任何 IO），便于 selftest 直接编译断言，
 * 也方便渲染层/主进程共用同一套状态与规则。
 */

export type EngineState =
  | 'queued'
  | 'probing'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface DownloadProbe {
  rangeSupported: boolean
  totalBytes: number
  etag: string
  lastModified: string
  acceptRanges: boolean
  status: number
}

export interface Segment {
  start: number
  end: number
  cursor: number
}

export interface EngineTaskMeta {
  id: string
  url: string
  finalUrl: string
  savePath: string
  partPath: string
  totalBytes: number
  etag: string
  lastModified: string
  chunkSize: number
  segments: Segment[]
  connections: number
  state: EngineState
  createdAt: number
  updatedAt: number
  /** 可选：用于重启恢复时保留历史记录里的元信息 */
  mimeType?: string
  fromWebContentsId?: number
}

export interface DownloadAccelerationSettings {
  enabled: boolean
  connections: number
  chunkSizeMB: number
}

export const MIN_CONNECTIONS = 1
export const MAX_CONNECTIONS = 16
export const DEFAULT_CONNECTIONS = 8
export const DEFAULT_CHUNK_SIZE_MB = 8
export const MIN_CHUNK_SIZE_MB = 1
export const MAX_CHUNK_SIZE_MB = 32
export const MIN_TAKEOVER_BYTES = 1024 * 1024

export const DEFAULT_DOWNLOAD_ACCELERATION_SETTINGS: DownloadAccelerationSettings = {
  enabled: true,
  connections: DEFAULT_CONNECTIONS,
  chunkSizeMB: DEFAULT_CHUNK_SIZE_MB
}

export function clampConnections(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_CONNECTIONS
  if (n < MIN_CONNECTIONS) return MIN_CONNECTIONS
  if (n > MAX_CONNECTIONS) return MAX_CONNECTIONS
  return n
}

export function clampChunkSizeMB(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : DEFAULT_CHUNK_SIZE_MB
  if (n < MIN_CHUNK_SIZE_MB) return MIN_CHUNK_SIZE_MB
  if (n > MAX_CHUNK_SIZE_MB) return MAX_CHUNK_SIZE_MB
  return n
}

export function normalizeDownloadAccelerationSettings(raw: unknown): DownloadAccelerationSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DOWNLOAD_ACCELERATION_SETTINGS }
  const rec = raw as Record<string, unknown>
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_DOWNLOAD_ACCELERATION_SETTINGS.enabled
  const connections = clampConnections(rec.connections)
  const chunkSizeMB = clampChunkSizeMB(rec.chunkSizeMB)
  return { enabled, connections, chunkSizeMB }
}

/**
 * 解析 Content-Range 响应头（仅支持 `bytes start-end/total` 形式）。
 * 非法输入（含 `bytes 0-0/*`）返回 null。
 */
export function parseContentRange(header: string): { start: number; end: number; total: number } | null {
  if (typeof header !== 'string') return null
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(header)
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  const total = Number(m[3])
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) return null
  if (start < 0 || end < start || total <= 0 || end >= total) return null
  return { start, end, total }
}

/**
 * 规划分片：按 chunkSize 切成块，再把块合并成最多 connections 段连续区间。
 * - totalBytes 未知 / <= 0 → 空数组
 * - 小文件（< chunkSize）→ 1 段
 * - connections 大于块数时不会产生空段
 * 保证覆盖 [0, totalBytes - 1] 无空洞、无重叠。
 */
export function planSegments(totalBytes: number, connections: number, chunkSize: number): Segment[] {
  if (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes <= 0) return []
  const total = Math.floor(totalBytes)
  const cs =
    typeof chunkSize === 'number' && Number.isFinite(chunkSize) && chunkSize >= 1
      ? Math.floor(chunkSize)
      : DEFAULT_CHUNK_SIZE_MB * 1024 * 1024
  const conn = clampConnections(connections)
  const blocks = Math.ceil(total / cs)
  const n = Math.max(1, Math.min(conn, blocks))
  const base = Math.floor(blocks / n)
  const rem = blocks % n

  const segments: Segment[] = []
  let blockIdx = 0
  for (let i = 0; i < n; i++) {
    const count = base + (i < rem ? 1 : 0)
    if (count <= 0) continue
    const start = blockIdx * cs
    const lastBlock = blockIdx + count - 1
    const end = Math.min(total - 1, (lastBlock + 1) * cs - 1)
    segments.push({ start, end, cursor: 0 })
    blockIdx += count
  }
  return segments
}

export type TakeoverReason =
  | 'protocol'
  | 'method'
  | 'unknown-size'
  | 'too-small'
  | 'auth-header'
  | 'disabled'

export interface TakeoverContext {
  url: string
  urlChain?: string[]
  method?: string
  totalBytes: number
  mimeType?: string
  headers?: Record<string, string>
  settings?: Partial<DownloadAccelerationSettings> | null
}

export interface TakeoverDecision {
  takeOver: boolean
  reason?: TakeoverReason
}

function isHttpProtocol(url: unknown): boolean {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim())
}

/**
 * 判定是否由自研引擎接管下载。按顺序短路，任一不满足 → 回退 Chromium 原生下载。
 */
export function shouldTakeOver(ctx: TakeoverContext): TakeoverDecision {
  if (!isHttpProtocol(ctx?.url)) return { takeOver: false, reason: 'protocol' }
  const chain = Array.isArray(ctx.urlChain) ? ctx.urlChain : []
  if (chain.length > 0 && !isHttpProtocol(chain[0])) {
    return { takeOver: false, reason: 'protocol' }
  }
  const method = typeof ctx.method === 'string' ? ctx.method.trim().toUpperCase() : ''
  if (method !== 'GET') return { takeOver: false, reason: 'method' }

  const totalBytes = typeof ctx.totalBytes === 'number' && Number.isFinite(ctx.totalBytes) ? ctx.totalBytes : 0
  if (totalBytes <= 0) return { takeOver: false, reason: 'unknown-size' }
  if (totalBytes < MIN_TAKEOVER_BYTES) return { takeOver: false, reason: 'too-small' }

  const headers = ctx.headers && typeof ctx.headers === 'object' ? ctx.headers : {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'authorization') return { takeOver: false, reason: 'auth-header' }
    if (lower === 'content-type' && String(value ?? '').toLowerCase().startsWith('multipart/')) {
      return { takeOver: false, reason: 'auth-header' }
    }
  }

  if (ctx.settings && ctx.settings.enabled === false) {
    return { takeOver: false, reason: 'disabled' }
  }

  return { takeOver: true }
}

export function mapEngineState(state: EngineState): 'progressing' | 'paused' | 'completed' | 'cancelled' | 'interrupted' {
  switch (state) {
    case 'queued':
    case 'probing':
    case 'downloading':
      return 'progressing'
    case 'paused':
      return 'paused'
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'interrupted'
    default:
      return 'interrupted'
  }
}

export const ENGINE_META_VERSION = 1

export function serializeMeta(meta: EngineTaskMeta): string {
  return JSON.stringify({ version: ENGINE_META_VERSION, ...meta })
}

const ENGINE_STATES: EngineState[] = [
  'queued',
  'probing',
  'downloading',
  'paused',
  'completed',
  'failed',
  'cancelled'
]

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 反序列化 + 容错：坏 JSON / 缺关键字段 / 分片非法 → 返回 null，调用方跳过该条即可。
 */
export function deserializeMeta(raw: string | unknown): EngineTaskMeta | null {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object') return null
  const rec = obj as Record<string, unknown>
  if (rec.version !== undefined && rec.version !== ENGINE_META_VERSION) return null

  const id = asString(rec.id)
  const url = asString(rec.url)
  const savePath = asString(rec.savePath)
  const partPath = asString(rec.partPath)
  if (!id || !url || !savePath || !partPath) return null
  if (!Array.isArray(rec.segments)) return null

  const segments: Segment[] = []
  for (const entry of rec.segments) {
    if (!entry || typeof entry !== 'object') return null
    const seg = entry as Record<string, unknown>
    const start = asNumber(seg.start, NaN)
    const end = asNumber(seg.end, NaN)
    const cursor = asNumber(seg.cursor, NaN)
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(cursor)) return null
    if (start < 0 || end < start || cursor < 0 || cursor > end - start + 1) return null
    segments.push({ start, end, cursor })
  }

  const stateRaw = asString(rec.state) as EngineState
  const state: EngineState = ENGINE_STATES.includes(stateRaw) ? stateRaw : 'paused'

  const meta: EngineTaskMeta = {
    id,
    url,
    finalUrl: asString(rec.finalUrl, url),
    savePath,
    partPath,
    totalBytes: Math.max(0, asNumber(rec.totalBytes, 0)),
    etag: asString(rec.etag),
    lastModified: asString(rec.lastModified),
    chunkSize: Math.max(1, asNumber(rec.chunkSize, DEFAULT_CHUNK_SIZE_MB * 1024 * 1024)),
    segments,
    connections: clampConnections(rec.connections),
    state,
    createdAt: asNumber(rec.createdAt, 0),
    updatedAt: asNumber(rec.updatedAt, 0)
  }
  if (typeof rec.mimeType === 'string') meta.mimeType = rec.mimeType
  if (typeof rec.fromWebContentsId === 'number' && Number.isFinite(rec.fromWebContentsId)) {
    meta.fromWebContentsId = rec.fromWebContentsId
  }
  return meta
}

/**
 * 续传校验：远端文件的 etag / totalBytes / lastModified 任一变化即不可续传。
 * etag 为空（服务端未提供）时保守判定不可续传。
 */
export function validateResume(
  prev: Pick<EngineTaskMeta, 'etag' | 'totalBytes' | 'lastModified'>,
  probe: Pick<DownloadProbe, 'etag' | 'totalBytes' | 'lastModified'>
): { ok: boolean; reason?: string } {
  if (!prev?.etag || !probe?.etag) return { ok: false, reason: 'no-etag' }
  if (prev.etag !== probe.etag) return { ok: false, reason: 'etag-changed' }
  if (prev.totalBytes !== probe.totalBytes) return { ok: false, reason: 'size-changed' }
  if ((prev.lastModified || '') !== (probe.lastModified || '')) {
    return { ok: false, reason: 'last-modified-changed' }
  }
  return { ok: true }
}

export function computeEta(receivedBytes: number, totalBytes: number, speedBytesPerSec: number): number | null {
  if (typeof speedBytesPerSec !== 'number' || !Number.isFinite(speedBytesPerSec) || speedBytesPerSec <= 0) {
    return null
  }
  if (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes <= 0) return null
  if (!Number.isFinite(receivedBytes) || receivedBytes >= totalBytes) return 0
  return Math.max(0, Math.ceil((totalBytes - receivedBytes) / speedBytesPerSec))
}
