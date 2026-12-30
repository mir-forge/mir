/**
 * 自研多连接断点续传下载引擎（Node 侧，零外部二进制）。
 *
 * 设计要点：
 * - 所有请求走 Electron `net.request({ session: persist:browser, useSessionCookies: true })`，
 *   继承浏览器 session 的全局代理 / Cookie / UA（不绕过 proxy.ts 的 setProxy）。
 * - 分片下载：probe 判定支持 Range 后按 chunkSize 切块并合并成 N 段连续区间，
 *   连接池（connections，默认 8，钳制 1..16）并发拉取；每段独立写入 `.part` 文件的对应偏移。
 * - 分片级重试（最多 3 次，指数退避 500ms 起）；HTTP 429/503 降并发；429 连续多次 → failed。
 * - 暂停/退出保留 `.part` + meta（<userData>/browser-downloads/tasks.json），恢复/重启后
 *   先 probe 校验 etag/totalBytes/lastModified，再按 cursor 续传；校验失败从头重下。
 * - 不支持 Range / 引擎内异常时通过 onFallback 交回 Chromium `ses.downloadURL`。
 */
import { net, session as electronSession } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type { BrowserDownloadItem } from '../../shared/browserDownloads'
import {
  clampConnections,
  computeEta,
  normalizeDownloadAccelerationSettings,
  planSegments,
  validateResume,
  type DownloadAccelerationSettings,
  type EngineTaskMeta,
  type Segment
} from '../../shared/downloadEngine'
import { probe, type ProbeRequestLike, type ProbeResult } from './probe'
import * as metaStore from './metaStore'

const BROWSER_PARTITION = 'persist:browser'
const SPEED_SAMPLE_MS = 250
const META_SAVE_THROTTLE_MS = 2000
const PROBE_TIMEOUT_MS = 10000
const MAX_SEGMENT_RETRIES = 3
const MAX_RATE_LIMIT_HITS = 4
const RETRY_BASE_DELAY_MS = 500

export interface DownloadRequestOptions {
  url: string
  method: string
  headers: Record<string, string>
  session?: Electron.Session
}

export interface DownloadResponseLike {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  on: (event: string, listener: (...args: any[]) => void) => unknown
  destroy?: () => void
  pause?: () => void
  resume?: () => void
}

export interface DownloadRequestLike {
  on: (event: string, listener: (...args: any[]) => void) => unknown
  setHeader?: (name: string, value: string) => void
  abort: () => void
  end?: () => void
}

export type DownloadRequestFactory = (options: DownloadRequestOptions) => DownloadRequestLike

export interface EngineEnqueueInput {
  id: string
  url: string
  savePath: string
  filename: string
  headers?: Record<string, string>
  referrer?: string
  totalBytes?: number
  connections?: number
  chunkSize?: number
  mimeType?: string
  fromWebContentsId?: number
}

export interface DownloadEngineDeps {
  requestFactory?: DownloadRequestFactory
  emit?: (record: BrowserDownloadItem, type: 'created' | 'updated') => void
  onFallback?: (id: string, url: string, reason: string) => void
  getSession?: () => Electron.Session
  getSettings?: () => DownloadAccelerationSettings
}

interface SegmentRun {
  index: number
  req: DownloadRequestLike | null
  res: DownloadResponseLike | null
  stream: fs.WriteStream | null
  settled: boolean
}

interface RuntimeTask {
  meta: EngineTaskMeta
  record: BrowserDownloadItem
  baseHeaders: Record<string, string>
  referrer: string
  active: Map<number, SegmentRun>
  queue: number[]
  pendingRetry: Set<number>
  concurrency: number
  paused: boolean
  cancelled: boolean
  speedTimer: ReturnType<typeof setInterval> | null
  backoffTimers: Set<ReturnType<typeof setTimeout>>
  retryCount: Map<number, number>
  rateLimitHits: number
  lastSampleBytes: number
  lastSampleAt: number
  lastMetaSaveAt: number
  fallbackCalled: boolean
}

function sumCursor(meta: EngineTaskMeta): number {
  let total = 0
  for (const seg of meta.segments) total += seg.cursor
  return total
}

function segmentLength(seg: Segment): number {
  return seg.end - seg.start + 1
}

function resolveUniquePath(dir: string, rawFilename: string): string {
  const sanitizedBase = path.basename((rawFilename || '').trim()) || 'download'
  const ext = path.extname(sanitizedBase)
  const stem = ext ? sanitizedBase.slice(0, -ext.length) : sanitizedBase
  let candidate = path.join(dir, sanitizedBase)
  if (!fs.existsSync(candidate)) return candidate
  let idx = 1
  while (idx < 10000) {
    candidate = path.join(dir, `${stem} (${idx})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
    idx++
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`)
}

function moveFileSync(from: string, to: string): void {
  try {
    fs.renameSync(from, to)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EXDEV') {
      fs.copyFileSync(from, to)
      try {
        fs.unlinkSync(from)
      } catch {
        // ignore
      }
      return
    }
    throw err
  }
}

export class DownloadEngine {
  private deps: DownloadEngineDeps = {}
  private tasks = new Map<string, RuntimeTask>()
  private sessionRef: Electron.Session | null = null

  constructor(deps: Partial<DownloadEngineDeps> = {}) {
    this.deps = { ...deps }
  }

  configure(deps: Partial<DownloadEngineDeps>): void {
    this.deps = { ...this.deps, ...deps }
  }

  private session(): Electron.Session {
    if (this.deps.getSession) return this.deps.getSession()
    if (!this.sessionRef) {
      this.sessionRef = electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
    }
    return this.sessionRef
  }

  private settings(): DownloadAccelerationSettings {
    if (this.deps.getSettings) return this.deps.getSettings()
    return normalizeDownloadAccelerationSettings(undefined)
  }

  private request(options: DownloadRequestOptions): DownloadRequestLike {
    if (this.deps.requestFactory) return this.deps.requestFactory(options)
    const ses = options.session ?? this.session()
    const req = net.request({
      method: options.method,
      url: options.url,
      session: ses,
      useSessionCookies: true
    })
    for (const [key, value] of Object.entries(options.headers || {})) {
      try {
        req.setHeader(key, value)
      } catch {
        // Ignore invalid header names/values
      }
    }
    return req as unknown as DownloadRequestLike
  }

  private probeRequestFactory = (url: string, options: { method: string; headers: Record<string, string> }): ProbeRequestLike => {
    return this.request({ url, method: options.method, headers: options.headers }) as unknown as ProbeRequestLike
  }

  private emit(task: RuntimeTask, type: 'created' | 'updated'): void {
    try {
      this.deps.emit?.({ ...task.record }, type)
    } catch (err) {
      console.warn('[downloadEngine] emit failed:', err)
    }
  }

  private persistAllMetas(): void {
    const metas = [...this.tasks.values()]
      .map((t) => t.meta)
      .filter((m) => m.state !== 'completed' && m.state !== 'cancelled')
    metaStore.saveTasks(metas)
  }

  private maybeSaveMeta(task: RuntimeTask, force = false): void {
    const now = Date.now()
    if (!force && now - task.lastMetaSaveAt < META_SAVE_THROTTLE_MS) return
    task.lastMetaSaveAt = now
    this.persistAllMetas()
  }

  private async buildHeaders(task: RuntimeTask, url: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(task.baseHeaders || {})) {
      const lower = key.toLowerCase()
      if (['range', 'cookie', 'host', 'content-length', 'connection'].includes(lower)) continue
      if (typeof value !== 'string') continue
      headers[key] = value
    }
    const hasHeader = (name: string): boolean =>
      Object.keys(headers).some((k) => k.toLowerCase() === name)

    try {
      const ua = this.session().getUserAgent()
      if (ua && !hasHeader('user-agent')) headers['User-Agent'] = ua
    } catch {
      // ignore
    }
    if (task.referrer && !hasHeader('referer')) headers['Referer'] = task.referrer
    try {
      const cookies = await this.session().cookies.get({ url })
      if (Array.isArray(cookies) && cookies.length > 0) {
        const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
        if (cookieStr) {
          for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === 'cookie') delete headers[k]
          }
          headers['Cookie'] = cookieStr
        }
      }
    } catch {
      // ignore cookie lookup failures
    }
    return headers
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  get(id: string): EngineTaskMeta | undefined {
    const task = this.tasks.get(id)
    if (!task) return undefined
    return { ...task.meta, segments: task.meta.segments.map((s) => ({ ...s })) }
  }

  has(id: string): boolean {
    return this.tasks.has(id)
  }

  enqueue(input: EngineEnqueueInput): void {
    const now = Date.now()
    const settings = this.settings()
    const connections = clampConnections(input.connections ?? settings.connections)
    const chunkSize =
      typeof input.chunkSize === 'number' && input.chunkSize > 0
        ? Math.floor(input.chunkSize)
        : Math.floor(settings.chunkSizeMB * 1024 * 1024)

    const meta: EngineTaskMeta = {
      id: input.id,
      url: input.url,
      finalUrl: input.url,
      savePath: input.savePath,
      partPath: metaStore.partPathFor(input.id),
      totalBytes: typeof input.totalBytes === 'number' && input.totalBytes > 0 ? input.totalBytes : 0,
      etag: '',
      lastModified: '',
      chunkSize,
      segments: [],
      connections,
      state: 'probing',
      createdAt: now,
      updatedAt: now,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      ...(typeof input.fromWebContentsId === 'number' ? { fromWebContentsId: input.fromWebContentsId } : {})
    }

    const record: BrowserDownloadItem = {
      id: input.id,
      url: input.url,
      filename: input.filename || path.basename(input.savePath),
      savePath: input.savePath,
      mimeType: input.mimeType || '',
      totalBytes: meta.totalBytes,
      receivedBytes: 0,
      speedBytesPerSec: 0,
      state: 'progressing',
      canResume: true,
      startedAt: now,
      fromWebContentsId: input.fromWebContentsId,
      engine: 'native',
      connections,
      accelerated: true
    }

    const task: RuntimeTask = {
      meta,
      record,
      baseHeaders: { ...(input.headers || {}) },
      referrer: input.referrer || '',
      active: new Map(),
      queue: [],
      pendingRetry: new Set(),
      concurrency: connections,
      paused: false,
      cancelled: false,
      speedTimer: null,
      backoffTimers: new Set(),
      retryCount: new Map(),
      rateLimitHits: 0,
      lastSampleBytes: 0,
      lastSampleAt: now,
      lastMetaSaveAt: 0,
      fallbackCalled: false
    }

    this.tasks.set(meta.id, task)
    this.persistAllMetas()
    void this.runProbe(task, 'initial')
  }

  pause(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) return false
    if (task.meta.state === 'paused') return true
    if (
      task.meta.state === 'completed' ||
      task.meta.state === 'cancelled' ||
      task.meta.state === 'failed'
    ) {
      return false
    }
    task.paused = true
    this.enterPaused(task)
    return true
  }

  resume(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) return false
    if (task.cancelled) return false
    if (
      task.meta.state === 'downloading' ||
      task.meta.state === 'probing' ||
      task.meta.state === 'completed' ||
      task.meta.state === 'cancelled'
    ) {
      return false
    }
    task.paused = false
    task.meta.state = 'probing'
    task.record.state = 'progressing'
    task.record.speedBytesPerSec = 0
    task.record.canResume = true
    task.record.etaSeconds = undefined
    this.emit(task, 'updated')
    void this.runProbe(task, task.meta.segments.length > 0 ? 'resume' : 'initial')
    return true
  }

  cancel(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) return false
    task.cancelled = true
    task.paused = false
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    this.abortActive(task)
    try {
      fs.unlinkSync(task.meta.partPath)
    } catch {
      // ignore
    }
    task.meta.state = 'cancelled'
    task.meta.updatedAt = Date.now()
    task.record.state = 'cancelled'
    task.record.speedBytesPerSec = 0
    task.record.canResume = false
    task.record.etaSeconds = undefined
    this.tasks.delete(id)
    this.persistAllMetas()
    this.emit(task, 'updated')
    return true
  }

  retry(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) return false
    if (task.meta.state === 'completed' || task.meta.state === 'cancelled') return false
    if (task.meta.state === 'paused') return this.resume(id)
    if (task.meta.state === 'downloading' || task.meta.state === 'probing') return false
    task.paused = false
    task.record.error = undefined
    task.meta.state = 'probing'
    task.record.state = 'progressing'
    task.record.speedBytesPerSec = 0
    task.record.canResume = true
    task.record.etaSeconds = undefined
    this.emit(task, 'updated')
    void this.runProbe(task, task.meta.segments.length > 0 ? 'retry' : 'initial')
    return true
  }

  remove(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) return false
    task.cancelled = true
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    this.abortActive(task)
    try {
      fs.unlinkSync(task.meta.partPath)
    } catch {
      // ignore
    }
    this.tasks.delete(id)
    this.persistAllMetas()
    return true
  }

  /** before-quit：同步把在途任务标 paused 并写盘 */
  flushAndPauseAll(): void {
    for (const task of this.tasks.values()) {
      if (
        task.meta.state === 'downloading' ||
        task.meta.state === 'probing' ||
        task.meta.state === 'queued'
      ) {
        task.paused = true
        this.stopSpeedTimer(task)
        this.clearBackoff(task)
        this.abortActive(task)
        task.queue = []
        task.meta.state = 'paused'
        task.meta.updatedAt = Date.now()
        task.record.state = 'paused'
        task.record.speedBytesPerSec = 0
        task.record.canResume = true
        task.record.etaSeconds = undefined
      }
    }
    this.persistAllMetas()
  }

  /** 供 browserDownloads 在 normalize 持久化记录前判断哪些 id 有可续传 meta */
  getResumableIds(): Set<string> {
    const ids = new Set<string>()
    for (const meta of metaStore.loadTasks()) {
      if (!meta.etag || meta.segments.length === 0) continue
      try {
        if (fs.statSync(meta.partPath).size >= 0) ids.add(meta.id)
      } catch {
        // part missing
      }
    }
    return ids
  }

  /** 启动恢复：读 meta，校正 cursor，置 paused / failed，并通过 emit 回填历史记录 */
  restore(): void {
    const metas = metaStore.loadTasks()
    for (const meta of metas) {
      let partSize = -1
      try {
        partSize = fs.statSync(meta.partPath).size
      } catch {
        partSize = -1
      }
      if (partSize < 0) {
        // .part 丢失，无法续传：跳过（persistAllMetas 会把它从 tasks.json 清掉）
        continue
      }

      // 以文件实际大小为上限校正各段 cursor（防止崩溃时 cursor 领先于落盘数据）
      let clamped = false
      meta.segments = meta.segments.map((seg) => {
        const len = segmentLength(seg)
        let cursor = seg.cursor
        if (!Number.isFinite(cursor) || cursor < 0) cursor = 0
        const maxByFile = Math.max(0, Math.min(len, partSize - seg.start))
        if (cursor > maxByFile) cursor = maxByFile
        if (cursor > len) cursor = len
        if (cursor !== seg.cursor) clamped = true
        return { ...seg, cursor }
      })
      const totalCursor = sumCursor(meta)
      if (totalCursor > partSize) {
        let excess = totalCursor - partSize
        for (let i = meta.segments.length - 1; i >= 0 && excess > 0; i--) {
          const seg = meta.segments[i]
          const cut = Math.min(seg.cursor, excess)
          seg.cursor -= cut
          excess -= cut
          clamped = true
        }
      }

      const now = Date.now()
      const record: BrowserDownloadItem = {
        id: meta.id,
        url: meta.url,
        filename: path.basename(meta.savePath),
        savePath: meta.savePath,
        mimeType: meta.mimeType || '',
        totalBytes: meta.totalBytes,
        receivedBytes: sumCursor(meta),
        speedBytesPerSec: 0,
        state: 'paused',
        canResume: true,
        startedAt: meta.createdAt || now,
        ...(typeof meta.fromWebContentsId === 'number'
          ? { fromWebContentsId: meta.fromWebContentsId }
          : {}),
        engine: 'native',
        connections: meta.connections,
        accelerated: true
      }

      if (!meta.etag) {
        // 无 etag 无法校验续传：failed + resume-invalid，删 .part
        try {
          fs.unlinkSync(meta.partPath)
        } catch {
          // ignore
        }
        meta.state = 'failed'
        meta.updatedAt = now
        record.state = 'interrupted'
        record.error = 'resume-invalid'
        record.canResume = false
      } else {
        meta.state = 'paused'
        meta.updatedAt = now
      }

      const task: RuntimeTask = {
        meta,
        record,
        baseHeaders: {},
        referrer: '',
        active: new Map(),
        queue: [],
        pendingRetry: new Set(),
        concurrency: meta.connections,
        paused: meta.state === 'paused',
        cancelled: false,
        speedTimer: null,
        backoffTimers: new Set(),
        retryCount: new Map(),
        rateLimitHits: 0,
        lastSampleBytes: record.receivedBytes,
        lastSampleAt: now,
        lastMetaSaveAt: 0,
        fallbackCalled: false
      }
      this.tasks.set(meta.id, task)
      if (clamped) meta.updatedAt = now
      this.emit(task, 'updated')
    }
    this.persistAllMetas()
    metaStore.cleanupPartFiles([...this.tasks.values()].map((t) => t.meta))
  }

  // -------------------------------------------------------------------------
  // Probe / scheduling
  // -------------------------------------------------------------------------

  private async runProbe(task: RuntimeTask, mode: 'initial' | 'resume' | 'retry'): Promise<void> {
    if (task.cancelled) return
    task.meta.state = 'probing'
    task.record.state = 'progressing'
    task.record.speedBytesPerSec = 0
    task.record.etaSeconds = undefined
    this.emit(task, 'updated')

    let result: ProbeResult
    try {
      const headers = await this.buildHeaders(task, task.meta.url)
      if (task.cancelled) return
      if (task.paused) {
        this.enterPaused(task)
        return
      }
      result = await probe(task.meta.url, headers, this.probeRequestFactory, {
        timeoutMs: PROBE_TIMEOUT_MS
      })
    } catch {
      if (task.cancelled) return
      if (task.paused) {
        this.enterPaused(task)
        return
      }
      this.fail(task, 'probe-failed')
      return
    }
    if (task.cancelled) return
    if (task.paused) {
      this.enterPaused(task)
      return
    }

    if (!result.rangeSupported) {
      this.triggerFallback(task, 'range-unsupported')
      return
    }

    const hasPrevSegments = task.meta.segments.length > 0
    let restartReason: string | undefined
    if ((mode === 'resume' || mode === 'retry') && hasPrevSegments) {
      const check = validateResume(task.meta, result)
      if (!check.ok) restartReason = check.reason || 'etag-changed'
    }

    if (restartReason) {
      this.resetForFreshDownload(task, result)
      task.record.error = 'etag-changed'
      console.warn(`[downloadEngine] resume invalid (${restartReason}) for ${task.meta.id}, restarting`)
    } else if (!hasPrevSegments || mode === 'initial') {
      this.resetForFreshDownload(task, result)
    } else {
      // 续传：沿用已有 segments / cursor
      task.meta.totalBytes = result.totalBytes
      task.meta.etag = result.etag
      task.meta.lastModified = result.lastModified
      task.record.totalBytes = result.totalBytes
      task.record.receivedBytes = sumCursor(task.meta)
      task.record.error = undefined
    }

    task.paused = false
    task.retryCount.clear()
    task.rateLimitHits = 0
    task.concurrency = task.meta.connections
    task.meta.state = 'downloading'
    task.meta.updatedAt = Date.now()
    task.record.state = 'progressing'
    task.record.canResume = true
    task.record.speedBytesPerSec = 0
    task.lastSampleBytes = sumCursor(task.meta)
    task.lastSampleAt = Date.now()
    task.queue = []
    task.pendingRetry.clear()
    for (let i = 0; i < task.meta.segments.length; i++) {
      if (task.meta.segments[i].cursor < segmentLength(task.meta.segments[i])) {
        task.queue.push(i)
      }
    }
    this.persistAllMetas()
    this.emit(task, 'updated')
    this.startSpeedTimer(task)
    this.pump(task)
  }

  private resetForFreshDownload(task: RuntimeTask, result: ProbeResult): void {
    task.meta.totalBytes = result.totalBytes
    task.meta.etag = result.etag
    task.meta.lastModified = result.lastModified
    task.meta.segments = planSegments(result.totalBytes, task.meta.connections, task.meta.chunkSize)
    task.meta.updatedAt = Date.now()
    task.record.totalBytes = result.totalBytes
    task.record.receivedBytes = 0
    task.record.error = undefined
    try {
      fs.mkdirSync(path.dirname(task.meta.partPath), { recursive: true })
      fs.closeSync(fs.openSync(task.meta.partPath, 'w'))
    } catch (err) {
      console.warn('[downloadEngine] failed to create part file:', err)
    }
  }

  private pump(task: RuntimeTask): void {
    if (task.paused || task.cancelled || task.meta.state !== 'downloading') return
    // 兜底：把尚未完成、也不在队列/在途/退避中的分片重新排队
    if (task.pendingRetry.size === 0) {
      const queued = new Set(task.queue)
      for (let i = 0; i < task.meta.segments.length; i++) {
        const seg = task.meta.segments[i]
        if (seg.cursor >= segmentLength(seg)) continue
        if (task.active.has(i) || queued.has(i)) continue
        task.queue.push(i)
        queued.add(i)
      }
    }
    while (task.active.size < task.concurrency && task.queue.length > 0) {
      const idx = task.queue.shift()!
      if (task.active.has(idx)) continue
      const seg = task.meta.segments[idx]
      if (!seg) continue
      if (seg.cursor >= segmentLength(seg)) continue
      void this.startSegment(task, idx)
    }
    this.maybeComplete(task)
  }

  private async startSegment(task: RuntimeTask, idx: number): Promise<void> {
    const seg = task.meta.segments[idx]
    if (!seg) return
    const run: SegmentRun = { index: idx, req: null, res: null, stream: null, settled: false }
    task.active.set(idx, run)

    try {
      const headers = await this.buildHeaders(task, task.meta.url)
      if (task.paused || task.cancelled || task.meta.state !== 'downloading') {
        task.active.delete(idx)
        return
      }
      const startAbs = seg.start + seg.cursor
      if (startAbs > seg.end) {
        task.active.delete(idx)
        this.pump(task)
        return
      }
      const reqHeaders = { ...headers }
      for (const key of Object.keys(reqHeaders)) {
        if (key.toLowerCase() === 'range') delete reqHeaders[key]
      }
      reqHeaders['Range'] = `bytes=${startAbs}-${seg.end}`
      const req = this.request({ url: task.meta.url, method: 'GET', headers: reqHeaders })
      run.req = req
      req.on('response', (res: DownloadResponseLike) => this.onSegmentResponse(task, run, res))
      req.on('error', () => this.onSegmentFailure(task, run, 'network'))
      try {
        req.end?.()
      } catch {
        // ignore
      }
    } catch {
      this.onSegmentFailure(task, run, 'network')
    }
  }

  private onSegmentResponse(task: RuntimeTask, run: SegmentRun, res: DownloadResponseLike): void {
    if (run.settled || task.paused || task.cancelled) {
      try {
        res.destroy?.()
      } catch {
        // ignore
      }
      return
    }
    const status = typeof res.statusCode === 'number' ? res.statusCode : 0
    if (status === 206) {
      task.rateLimitHits = 0
      const seg = task.meta.segments[run.index]
      run.res = res
      let stream: fs.WriteStream
      try {
        stream = fs.createWriteStream(task.meta.partPath, {
          flags: 'r+',
          start: seg.start + seg.cursor
        })
      } catch {
        this.onSegmentFailure(task, run, 'write-failed')
        return
      }
      run.stream = stream
      stream.on('error', () => this.onSegmentFailure(task, run, 'write-failed'))
      stream.on('drain', () => {
        try {
          res.resume?.()
        } catch {
          // ignore
        }
      })
      res.on('data', (chunk: unknown) => {
        if (run.settled || task.paused || task.cancelled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any)
        if (buf.length === 0) return
        const remaining = segmentLength(seg) - seg.cursor
        if (remaining <= 0) return
        const data = buf.length > remaining ? buf.subarray(0, remaining) : buf
        seg.cursor += data.length
        task.record.receivedBytes = sumCursor(task.meta)
        let ok = true
        try {
          ok = stream.write(data)
        } catch {
          this.onSegmentFailure(task, run, 'write-failed')
          return
        }
        if (!ok) {
          try {
            res.pause?.()
          } catch {
            // ignore
          }
        }
      })
      res.on('end', () => {
        if (run.settled) return
        if (seg.cursor < segmentLength(seg)) {
          this.onSegmentFailure(task, run, 'incomplete')
          return
        }
        const finish = (): void => {
          if (run.settled) return
          run.settled = true
          task.active.delete(run.index)
          task.retryCount.delete(run.index)
          task.meta.updatedAt = Date.now()
          this.maybeSaveMeta(task, true)
          this.pump(task)
        }
        if (run.stream) {
          try {
            run.stream.end(() => finish())
          } catch {
            finish()
          }
        } else {
          finish()
        }
      })
      res.on('error', () => this.onSegmentFailure(task, run, 'network'))
      res.on('aborted', () => this.onSegmentFailure(task, run, 'aborted'))
      return
    }

    if (status === 200) {
      // probe 说支持 Range，但分片请求被回以 200（服务端不一致）→ 交回 Chromium
      this.abortActive(task)
      this.triggerFallback(task, 'range-unsupported')
      return
    }

    this.onSegmentFailure(task, run, `http-${status}`, status)
  }

  private onSegmentFailure(
    task: RuntimeTask,
    run: SegmentRun,
    reason: string,
    httpStatus?: number
  ): void {
    if (run.settled) return
    run.settled = true
    task.active.delete(run.index)
    try {
      run.res?.destroy?.()
    } catch {
      // ignore
    }
    try {
      run.req?.abort()
    } catch {
      // ignore
    }
    if (run.stream) {
      try {
        run.stream.end()
      } catch {
        // ignore
      }
    }
    if (
      task.paused ||
      task.cancelled ||
      task.meta.state === 'paused' ||
      task.meta.state === 'cancelled' ||
      task.meta.state === 'failed'
    ) {
      return
    }

    if (typeof httpStatus === 'number') {
      if (httpStatus === 429) {
        task.rateLimitHits++
        task.concurrency = Math.max(1, Math.floor(task.concurrency / 2))
        if (task.rateLimitHits >= MAX_RATE_LIMIT_HITS) {
          this.fail(task, 'http-429')
          return
        }
        const delay = Math.min(15000, 1000 * Math.pow(2, task.rateLimitHits - 1))
        this.scheduleSegmentRetry(task, run.index, delay)
        return
      }
      if (httpStatus === 503) {
        task.concurrency = Math.max(1, Math.floor(task.concurrency / 2))
        const attempts = (task.retryCount.get(run.index) ?? 0) + 1
        if (attempts > MAX_SEGMENT_RETRIES) {
          this.fail(task, 'http-503')
          return
        }
        task.retryCount.set(run.index, attempts)
        const delay = Math.min(15000, 1000 * Math.pow(2, attempts - 1))
        this.scheduleSegmentRetry(task, run.index, delay)
        return
      }
      if (httpStatus >= 400 && httpStatus < 500) {
        this.fail(task, `http-${httpStatus}`)
        return
      }
    }

    const attempts = (task.retryCount.get(run.index) ?? 0) + 1
    if (attempts > MAX_SEGMENT_RETRIES) {
      this.fail(task, typeof httpStatus === 'number' ? `http-${httpStatus}` : reason)
      return
    }
    task.retryCount.set(run.index, attempts)
    const delay = Math.min(8000, RETRY_BASE_DELAY_MS * Math.pow(2, attempts - 1))
    this.scheduleSegmentRetry(task, run.index, delay)
  }

  private scheduleSegmentRetry(task: RuntimeTask, idx: number, delay: number): void {
    if (task.paused || task.cancelled) return
    if (task.pendingRetry.has(idx)) return
    task.pendingRetry.add(idx)
    const timer = setTimeout(() => {
      task.backoffTimers.delete(timer)
      task.pendingRetry.delete(idx)
      if (task.paused || task.cancelled || task.meta.state !== 'downloading') return
      if (!task.queue.includes(idx)) task.queue.push(idx)
      this.pump(task)
    }, Math.max(50, delay))
    task.backoffTimers.add(timer)
  }

  private maybeComplete(task: RuntimeTask): void {
    if (task.paused || task.cancelled || task.meta.state !== 'downloading') return
    if (task.active.size > 0 || task.queue.length > 0 || task.backoffTimers.size > 0) return
    for (const seg of task.meta.segments) {
      if (seg.cursor < segmentLength(seg)) return
    }
    this.complete(task)
  }

  private complete(task: RuntimeTask): void {
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    const now = Date.now()
    let savePath = task.meta.savePath
    try {
      if (fs.existsSync(savePath)) {
        savePath = resolveUniquePath(path.dirname(savePath), path.basename(savePath))
      }
      fs.mkdirSync(path.dirname(savePath), { recursive: true })
      moveFileSync(task.meta.partPath, savePath)
    } catch (err) {
      console.warn('[downloadEngine] failed to move completed file:', err)
      this.fail(task, 'rename-failed')
      return
    }
    task.meta.savePath = savePath
    task.meta.state = 'completed'
    task.meta.updatedAt = now
    task.record.savePath = savePath
    task.record.filename = path.basename(savePath)
    task.record.receivedBytes = task.meta.totalBytes
    task.record.speedBytesPerSec = 0
    task.record.state = 'completed'
    task.record.canResume = false
    task.record.completedAt = now
    task.record.error = undefined
    task.record.etaSeconds = undefined
    this.tasks.delete(task.meta.id)
    this.persistAllMetas()
    this.emit(task, 'updated')
  }

  private fail(task: RuntimeTask, error: string): void {
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    this.abortActive(task)
    task.queue = []
    task.meta.state = 'failed'
    task.meta.updatedAt = Date.now()
    task.record.state = 'interrupted'
    task.record.error = error
    task.record.speedBytesPerSec = 0
    task.record.etaSeconds = undefined
    task.record.canResume = task.meta.segments.length > 0
    this.persistAllMetas()
    this.emit(task, 'updated')
  }

  private enterPaused(task: RuntimeTask): void {
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    this.abortActive(task)
    task.queue = []
    task.pendingRetry.clear()
    task.meta.state = 'paused'
    task.meta.updatedAt = Date.now()
    task.record.state = 'paused'
    task.record.receivedBytes = sumCursor(task.meta)
    task.record.speedBytesPerSec = 0
    task.record.canResume = true
    task.record.etaSeconds = undefined
    this.persistAllMetas()
    this.emit(task, 'updated')
  }

  private triggerFallback(task: RuntimeTask, reason: string): void {
    if (task.fallbackCalled) return
    task.fallbackCalled = true
    task.cancelled = true
    this.stopSpeedTimer(task)
    this.clearBackoff(task)
    this.abortActive(task)
    try {
      fs.unlinkSync(task.meta.partPath)
    } catch {
      // ignore
    }
    this.tasks.delete(task.meta.id)
    this.persistAllMetas()
    try {
      this.deps.onFallback?.(task.meta.id, task.meta.url, reason)
    } catch (err) {
      console.warn('[downloadEngine] onFallback failed:', err)
    }
  }

  private startSpeedTimer(task: RuntimeTask): void {
    this.stopSpeedTimer(task)
    task.lastSampleBytes = sumCursor(task.meta)
    task.lastSampleAt = Date.now()
    task.speedTimer = setInterval(() => {
      if (task.paused || task.cancelled || task.meta.state !== 'downloading') return
      const now = Date.now()
      const received = sumCursor(task.meta)
      const dtSec = Math.max(0.05, (now - task.lastSampleAt) / 1000)
      const dBytes = Math.max(0, received - task.lastSampleBytes)
      const instant = dBytes / dtSec
      const prev = task.record.speedBytesPerSec || 0
      const smoothed = prev <= 0 ? instant : prev * 0.6 + instant * 0.4
      task.record.speedBytesPerSec = Math.max(0, Math.round(smoothed))
      task.record.receivedBytes = received
      task.record.totalBytes = task.meta.totalBytes
      const eta = computeEta(received, task.meta.totalBytes, task.record.speedBytesPerSec)
      task.record.etaSeconds = eta === null ? undefined : eta
      if (task.record.error === 'etag-changed' && received > 0) task.record.error = undefined
      task.lastSampleBytes = received
      task.lastSampleAt = now
      task.meta.updatedAt = now
      this.emit(task, 'updated')
      this.maybeSaveMeta(task)
    }, SPEED_SAMPLE_MS)
  }

  private stopSpeedTimer(task: RuntimeTask): void {
    if (task.speedTimer) {
      clearInterval(task.speedTimer)
      task.speedTimer = null
    }
  }

  private clearBackoff(task: RuntimeTask): void {
    for (const timer of task.backoffTimers) clearTimeout(timer)
    task.backoffTimers.clear()
    task.pendingRetry.clear()
  }

  private abortActive(task: RuntimeTask): void {
    for (const run of task.active.values()) {
      if (run.settled) continue
      run.settled = true
      try {
        run.res?.destroy?.()
      } catch {
        // ignore
      }
      try {
        run.req?.abort()
      } catch {
        // ignore
      }
      if (run.stream) {
        try {
          run.stream.end()
        } catch {
          // ignore
        }
      }
    }
    task.active.clear()
  }
}

export const downloadEngine = new DownloadEngine()
