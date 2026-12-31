import { app, ipcMain, session, shell, type BrowserWindow, type DownloadItem } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import { getStore } from './store'
import { downloadEngine } from './downloads/engine'
import {
  normalizeDownloadAccelerationSettings,
  shouldTakeOver,
  type DownloadAccelerationSettings
} from '../shared/downloadEngine'
import type {
  BrowserDownloadEvent,
  BrowserDownloadItem,
  BrowserDownloadOpenError,
  BrowserDownloadOpenResult,
  DownloadState
} from '../shared/browserDownloads'

import { BROWSER_PARTITION } from '../shared/browserSession'
export { BROWSER_PARTITION }
export const MAX_PERSISTED_DOWNLOADS = 100
const BROADCAST_THROTTLE_MS = 200
const STORE_KEY = 'browserDownloads'

const BYPASS_MAX_ENTRIES = 32
const BYPASS_TTL_MS = 15000
const FALLBACK_TTL_MS = 60000

interface BypassRequestEntry {
  method: string
  headers: Record<string, string>
  referrer: string
  at: number
}

const bypassRequests = new Map<string, BypassRequestEntry>()
const bypassRegisteredSessions = new WeakSet<object>()
const fallbackMemory = new Map<string, number>()

function recordBypassRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  referrer: string
): void {
  if (!url) return
  bypassRequests.delete(url)
  bypassRequests.set(url, { method, headers: { ...headers }, referrer, at: Date.now() })
  while (bypassRequests.size > BYPASS_MAX_ENTRIES) {
    const oldest = bypassRequests.keys().next().value
    if (typeof oldest !== 'string') break
    bypassRequests.delete(oldest)
  }
}

function lookupBypassRequest(url: string, urlChain: string[]): BypassRequestEntry | undefined {
  const now = Date.now()
  const candidates: string[] = []
  if (url) candidates.push(url)
  if (Array.isArray(urlChain)) {
    for (let i = urlChain.length - 1; i >= 0; i--) {
      if (urlChain[i] && !candidates.includes(urlChain[i])) candidates.push(urlChain[i])
    }
  }
  for (const candidate of candidates) {
    const entry = bypassRequests.get(candidate)
    if (!entry) continue
    if (now - entry.at > BYPASS_TTL_MS) {
      bypassRequests.delete(candidate)
      continue
    }
    return entry
  }
  return undefined
}

function rememberFallback(url: string): void {
  if (!url) return
  fallbackMemory.set(url, Date.now() + FALLBACK_TTL_MS)
}

function isFallbackRemembered(url: string): boolean {
  if (!url) return false
  const until = fallbackMemory.get(url)
  if (!until) return false
  if (Date.now() > until) {
    fallbackMemory.delete(url)
    return false
  }
  return true
}

function readDownloadAccelerationSettings(): DownloadAccelerationSettings {
  try {
    const raw = getStore().get('settings') as { downloadAcceleration?: unknown } | undefined
    return normalizeDownloadAccelerationSettings(raw?.downloadAcceleration)
  } catch {
    return normalizeDownloadAccelerationSettings(undefined)
  }
}

export interface PopupWindowMeta {
  window: BrowserWindow
  createdAt: number
  hasCommittedNavigation: boolean
}

export type PopupTracker = Map<number, PopupWindowMeta>

interface ActiveDownloadEntry {
  item: DownloadItem
  record: BrowserDownloadItem
  lastBytes: number
  lastSampleAt: number
  lastBroadcastAt: number
  broadcastTimer: ReturnType<typeof setTimeout> | null
}

let initialized = false
let ipcRegistered = false
let getMainWin: () => BrowserWindow | null = () => null
let popupTrackerRef: PopupTracker | undefined

const historyItems: BrowserDownloadItem[] = []
const activeDownloads = new Map<string, ActiveDownloadEntry>()

/**
 * Pure helper: resolve a non-conflicting save path in `dir` for `rawFilename`.
 * If `rawFilename` already exists in `dir`, appends ` (1)`, ` (2)`, ... before the extension.
 */
export function resolveUniqueDownloadPath(
  dir: string,
  rawFilename: string,
  existsFn: (p: string) => boolean = fs.existsSync
): string {
  const sanitizedBase = path.basename((rawFilename || '').trim()) || 'download'
  const ext = path.extname(sanitizedBase)
  const stem = ext ? sanitizedBase.slice(0, -ext.length) : sanitizedBase

  let candidate = path.join(dir, sanitizedBase)
  if (!existsFn(candidate)) return candidate

  let idx = 1
  while (idx < 10000) {
    candidate = path.join(dir, `${stem} (${idx})${ext}`)
    if (!existsFn(candidate)) return candidate
    idx++
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`)
}

/**
 * Pure helper: normalize persisted download records loaded from store on startup.
 * Any leftover `progressing` / `paused` records are corrected to `interrupted`
 * and capped at `MAX_PERSISTED_DOWNLOADS`.
 */
export function normalizePersistedDownloads(
  raw: unknown,
  resumableIds?: Set<string>
): BrowserDownloadItem[] {
  if (!Array.isArray(raw)) return []
  const result: BrowserDownloadItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Partial<BrowserDownloadItem>
    if (typeof rec.id !== 'string' || typeof rec.url !== 'string') continue
    const engine = rec.engine === 'native' || rec.engine === 'chromium' ? rec.engine : undefined
    const resumableNative = engine === 'native' && Boolean(resumableIds?.has(rec.id))
    let state: DownloadState = rec.state ?? 'interrupted'
    let canResume = false
    if (state === 'progressing' || state === 'paused') {
      state = resumableNative ? 'paused' : 'interrupted'
      canResume = resumableNative
    } else if (state === 'interrupted' && resumableNative) {
      state = 'paused'
      canResume = true
    }
    const item: BrowserDownloadItem = {
      id: rec.id,
      url: rec.url,
      filename: typeof rec.filename === 'string' && rec.filename ? rec.filename : 'download',
      savePath: typeof rec.savePath === 'string' ? rec.savePath : '',
      mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : '',
      totalBytes: typeof rec.totalBytes === 'number' && Number.isFinite(rec.totalBytes) ? rec.totalBytes : 0,
      receivedBytes: typeof rec.receivedBytes === 'number' && Number.isFinite(rec.receivedBytes) ? rec.receivedBytes : 0,
      speedBytesPerSec: 0,
      state,
      canResume,
      startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : Date.now(),
      completedAt: typeof rec.completedAt === 'number' ? rec.completedAt : undefined,
      error: typeof rec.error === 'string' ? rec.error : undefined
    }
    if (engine) item.engine = engine
    if (typeof rec.connections === 'number' && Number.isFinite(rec.connections)) {
      item.connections = rec.connections
    }
    if (typeof rec.etaSeconds === 'number' && Number.isFinite(rec.etaSeconds)) {
      item.etaSeconds = rec.etaSeconds
    }
    if (typeof rec.accelerated === 'boolean') item.accelerated = rec.accelerated
    if (typeof rec.fromWebContentsId === 'number' && Number.isFinite(rec.fromWebContentsId)) {
      item.fromWebContentsId = rec.fromWebContentsId
    }
    result.push(item)
    if (result.length >= MAX_PERSISTED_DOWNLOADS) break
  }
  return result
}

/**
 * Pure helper: determine whether a popup window is a blank download popup
 * (never committed a non-blank navigation, or current URL is empty / about:blank)
 * and should be auto-closed when `will-download` fires from it.
 */
export function isBlankDownloadPopup(
  meta: Pick<PopupWindowMeta, 'hasCommittedNavigation'> | undefined,
  currentUrl: string
): boolean {
  if (!meta) return false
  const trimmed = (currentUrl || '').trim()
  if (!meta.hasCommittedNavigation) return true
  if (!trimmed || trimmed === 'about:blank') return true
  return false
}

function loadFromStore(resumableIds?: Set<string>): void {
  historyItems.length = 0
  try {
    const raw = getStore().get(STORE_KEY)
    const normalized = normalizePersistedDownloads(raw, resumableIds)
    historyItems.push(...normalized)
    // Persist back if any in-flight status was corrected
    if (
      Array.isArray(raw) &&
      raw.some(
        (r: any) =>
          r?.state === 'progressing' ||
          r?.state === 'paused' ||
          (r?.engine === 'native' && resumableIds?.has(r?.id))
      )
    ) {
      persistToStore()
    }
  } catch (err) {
    console.warn('[browserDownloads] failed to load from store:', err)
  }
}

function persistToStore(): void {
  try {
    const snapshot = historyItems
      .slice(0, MAX_PERSISTED_DOWNLOADS)
      .map((item) => ({
        ...item,
        speedBytesPerSec: 0
      }))
    getStore().set(STORE_KEY, snapshot)
  } catch (err) {
    console.warn('[browserDownloads] failed to persist to store:', err)
  }
}

function emitEvent(event: BrowserDownloadEvent): void {
  const win = getMainWin()
  if (!win || win.isDestroyed()) return
  win.webContents.send('browser-download:event', event)
}

function upsertHistory(record: BrowserDownloadItem): void {
  const idx = historyItems.findIndex((x) => x.id === record.id)
  if (idx !== -1) {
    historyItems[idx] = { ...record }
  } else {
    historyItems.unshift({ ...record })
    if (historyItems.length > MAX_PERSISTED_DOWNLOADS) {
      historyItems.length = MAX_PERSISTED_DOWNLOADS
    }
  }
}

function clearEntryTimer(entry: ActiveDownloadEntry): void {
  if (entry.broadcastTimer) {
    clearTimeout(entry.broadcastTimer)
    entry.broadcastTimer = null
  }
}

function scheduleUpdatedBroadcast(entry: ActiveDownloadEntry): void {
  const now = Date.now()
  const elapsed = now - entry.lastBroadcastAt
  if (elapsed >= BROADCAST_THROTTLE_MS) {
    clearEntryTimer(entry)
    entry.lastBroadcastAt = now
    emitEvent({ type: 'updated', item: { ...entry.record } })
    return
  }
  if (!entry.broadcastTimer) {
    entry.broadcastTimer = setTimeout(() => {
      entry.broadcastTimer = null
      entry.lastBroadcastAt = Date.now()
      emitEvent({ type: 'updated', item: { ...entry.record } })
    }, Math.max(20, BROADCAST_THROTTLE_MS - elapsed))
  }
}

function maybeCloseBlankPopup(webContents: Electron.WebContents | undefined): void {
  if (!webContents || !popupTrackerRef) return
  const wcId = webContents.id
  const meta = popupTrackerRef.get(wcId)
  if (!meta) return
  let currentUrl = ''
  try {
    if (!webContents.isDestroyed()) {
      currentUrl = webContents.getURL() || ''
    }
  } catch {
    currentUrl = ''
  }
  if (!isBlankDownloadPopup(meta, currentUrl)) return

  setTimeout(() => {
    try {
      if (!meta.window.isDestroyed()) {
        meta.window.close()
      }
    } catch {
      // Ignore close failures on already-disposed windows
    }
  }, 80)
}

export function listBrowserDownloads(): BrowserDownloadItem[] {
  return historyItems.map((item) => ({ ...item }))
}

function errnoCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as NodeJS.ErrnoException).code
    return typeof code === 'string' ? code : ''
  }
  return ''
}

function failResult(
  error: BrowserDownloadOpenError,
  extra?: { message?: string; path?: string }
): BrowserDownloadOpenResult {
  return { ok: false, error, ...(extra ?? {}) }
}

/**
 * 把 errno 分类成结构化错误：EPERM/EACCES -> no-permission，ENOENT/ENOTDIR -> file-gone，
 * 其余归为 open-failed 并带上原始 message。
 */
function statResultFailure(err: unknown, targetPath: string): BrowserDownloadOpenResult {
  const code = errnoCode(err)
  if (code === 'EPERM' || code === 'EACCES') {
    return failResult('no-permission', { path: targetPath })
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return failResult('file-gone', { path: targetPath })
  }
  const message = code || (err instanceof Error ? err.message : String(err))
  return failResult('open-failed', { path: targetPath, message })
}

/**
 * 解析下载条目对应的磁盘目标：条目缺失 / savePath 为空 / 路径不存在都返回结构化错误，
 * 成功时返回 stat（供调用方区分文件与目录）。
 */
function resolveDownloadTarget(id: string): {
  targetPath?: string
  stat?: fs.Stats
  failure?: BrowserDownloadOpenResult
} {
  const existing = historyItems.find((x) => x.id === id)
  if (!existing) return { failure: failResult('not-found-entry') }
  if (!existing.savePath) return { failure: failResult('missing-path') }
  const targetPath = existing.savePath
  try {
    return { targetPath, stat: fs.statSync(targetPath) }
  } catch (err) {
    return { failure: statResultFailure(err, targetPath) }
  }
}

/** 目录走 shell.openPath；返回非空错误串时回 open-failed 并带 message。 */
async function openPathResult(targetPath: string): Promise<BrowserDownloadOpenResult> {
  try {
    const errMsg = await shell.openPath(targetPath)
    if (errMsg) return failResult('open-failed', { path: targetPath, message: errMsg })
    return { ok: true, path: targetPath }
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'EPERM' || code === 'EACCES') {
      return failResult('no-permission', { path: targetPath })
    }
    const message = err instanceof Error ? err.message : String(err)
    return failResult('open-failed', { path: targetPath, message })
  }
}

function handleEngineFallback(id: string, url: string): void {
  rememberFallback(url)
  const idx = historyItems.findIndex((x) => x.id === id)
  if (idx !== -1) {
    historyItems.splice(idx, 1)
    persistToStore()
    emitEvent({ type: 'removed', id })
  }
  try {
    const ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
    ses.downloadURL(url)
  } catch (err) {
    console.warn('[browserDownloads] fallback downloadURL failed:', err)
  }
}

function registerBypassRequestListener(ses: Electron.Session): void {
  if (bypassRegisteredSessions.has(ses)) return
  bypassRegisteredSessions.add(ses)
  try {
    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
      try {
        recordBypassRequest(
          details.url,
          details.method || '',
          details.requestHeaders || {},
          details.referrer || ''
        )
      } catch {
        // ignore recording failures
      }
      callback({ requestHeaders: details.requestHeaders })
    })
  } catch (err) {
    console.warn('[browserDownloads] failed to register onBeforeSendHeaders:', err)
  }
}

export function initBrowserDownloads(
  getMainWindow: () => BrowserWindow | null,
  popupTracker?: PopupTracker
): void {
  getMainWin = getMainWindow
  popupTrackerRef = popupTracker

  if (initialized) return
  initialized = true

  downloadEngine.configure({
    emit: (record, type) => {
      upsertHistory(record)
      if (record.state !== 'progressing') persistToStore()
      emitEvent({ type, item: { ...record } })
    },
    onFallback: (id, url) => handleEngineFallback(id, url),
    getSettings: readDownloadAccelerationSettings
  })

  const resumableIds = downloadEngine.getResumableIds()
  loadFromStore(resumableIds)
  downloadEngine.restore()

  const ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
  registerBypassRequestListener(ses)

  ses.on('will-download', (_event, item, webContents) => {
    const downloadsDir = app.getPath('downloads')
    try {
      fs.mkdirSync(downloadsDir, { recursive: true })
    } catch {
      // Ignore if already exists or cannot create
    }

    const rawFilename = item.getFilename() || 'download'
    const savePath = resolveUniqueDownloadPath(downloadsDir, rawFilename)
    const now = Date.now()
    const id = uuidv4()
    const fromWebContentsId = webContents && !webContents.isDestroyed() ? webContents.id : undefined
    const url = item.getURL() || ''
    let urlChain: string[] = [url]
    try {
      if (typeof item.getURLChain === 'function') {
        const chain = item.getURLChain()
        if (Array.isArray(chain) && chain.length > 0) urlChain = chain
      }
    } catch {
      urlChain = [url]
    }
    const bypass = lookupBypassRequest(url, urlChain)
    const settings = readDownloadAccelerationSettings()
    const decision = isFallbackRemembered(url)
      ? { takeOver: false, reason: 'fallback' as const }
      : shouldTakeOver({
          url,
          urlChain,
          method: bypass?.method,
          totalBytes: item.getTotalBytes() || 0,
          mimeType: item.getMimeType() || '',
          headers: bypass?.headers,
          settings
        })

    if (decision.takeOver) {
      item.setSavePath(savePath)
      try {
        item.cancel()
      } catch {
        // ignore
      }
      const engineRecord: BrowserDownloadItem = {
        id,
        url,
        filename: path.basename(savePath),
        savePath,
        mimeType: item.getMimeType() || '',
        totalBytes: item.getTotalBytes() || 0,
        receivedBytes: 0,
        speedBytesPerSec: 0,
        state: 'progressing',
        canResume: true,
        startedAt: now,
        fromWebContentsId,
        engine: 'native',
        connections: settings.connections,
        accelerated: true
      }
      upsertHistory(engineRecord)
      emitEvent({ type: 'created', item: { ...engineRecord } })
      maybeCloseBlankPopup(webContents)
      downloadEngine.enqueue({
        id,
        url,
        savePath,
        filename: path.basename(savePath),
        headers: bypass?.headers,
        referrer: bypass?.referrer,
        totalBytes: engineRecord.totalBytes,
        connections: settings.connections,
        chunkSize: Math.floor(settings.chunkSizeMB * 1024 * 1024),
        mimeType: engineRecord.mimeType,
        fromWebContentsId
      })
      return
    }

    item.setSavePath(savePath)

    const record: BrowserDownloadItem = {
      id,
      url,
      filename: path.basename(savePath),
      savePath,
      mimeType: item.getMimeType() || '',
      totalBytes: item.getTotalBytes() || 0,
      receivedBytes: item.getReceivedBytes() || 0,
      speedBytesPerSec: 0,
      state: 'progressing',
      canResume: item.canResume(),
      startedAt: now,
      fromWebContentsId,
      engine: 'chromium'
    }

    const entry: ActiveDownloadEntry = {
      item,
      record,
      lastBytes: record.receivedBytes,
      lastSampleAt: now,
      lastBroadcastAt: now,
      broadcastTimer: null
    }
    activeDownloads.set(id, entry)
    upsertHistory(record)
    emitEvent({ type: 'created', item: { ...record } })

    maybeCloseBlankPopup(webContents)

    item.on('updated', (_e, state) => {
      const t = Date.now()
      const received = item.getReceivedBytes() || 0
      const total = item.getTotalBytes() || record.totalBytes
      const dtSec = Math.max(0.05, (t - entry.lastSampleAt) / 1000)
      const dBytes = Math.max(0, received - entry.lastBytes)

      record.receivedBytes = received
      record.totalBytes = total
      record.canResume = item.canResume()

      if (state === 'interrupted') {
        record.state = 'interrupted'
        record.speedBytesPerSec = 0
      } else if (item.isPaused()) {
        record.state = 'paused'
        record.speedBytesPerSec = 0
      } else {
        record.state = 'progressing'
        record.speedBytesPerSec = Math.round(dBytes / dtSec)
      }

      if (t - entry.lastSampleAt >= 250) {
        entry.lastBytes = received
        entry.lastSampleAt = t
      }

      upsertHistory(record)
      scheduleUpdatedBroadcast(entry)
    })

    item.once('done', (_e, state) => {
      clearEntryTimer(entry)
      activeDownloads.delete(id)

      record.receivedBytes = item.getReceivedBytes() || record.receivedBytes
      record.totalBytes = item.getTotalBytes() || record.totalBytes
      record.speedBytesPerSec = 0
      record.canResume = false

      if (state === 'completed') {
        record.state = 'completed'
        record.completedAt = Date.now()
      } else if (state === 'cancelled') {
        record.state = 'cancelled'
      } else {
        record.state = 'interrupted'
        record.error = state
      }

      upsertHistory(record)
      persistToStore()
      emitEvent({ type: 'updated', item: { ...record } })
    })
  })
}

export function registerBrowserDownloadIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle('browser-download:list', () => listBrowserDownloads())

  ipcMain.handle('browser-download:pause', (_e, id: string) => {
    if (downloadEngine.has(id)) return downloadEngine.pause(id)
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      if (!entry.item.isPaused()) {
        entry.item.pause()
      }
      entry.record.state = 'paused'
      entry.record.speedBytesPerSec = 0
      entry.record.canResume = entry.item.canResume()
      upsertHistory(entry.record)
      emitEvent({ type: 'updated', item: { ...entry.record } })
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:resume', (_e, id: string) => {
    if (downloadEngine.has(id)) return downloadEngine.resume(id)
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      if (entry.item.canResume()) {
        entry.item.resume()
        entry.record.state = 'progressing'
        upsertHistory(entry.record)
        emitEvent({ type: 'updated', item: { ...entry.record } })
        return true
      }
      return false
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:cancel', (_e, id: string) => {
    if (downloadEngine.has(id)) return downloadEngine.cancel(id)
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      entry.item.cancel()
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:retry', (_e, id: string) => {
    if (downloadEngine.has(id)) return downloadEngine.retry(id)
    const entry = activeDownloads.get(id)
    if (entry && entry.item.canResume()) {
      try {
        entry.item.resume()
        entry.record.state = 'progressing'
        upsertHistory(entry.record)
        emitEvent({ type: 'updated', item: { ...entry.record } })
        return true
      } catch {
        // Fall through to fresh downloadURL
      }
    }
    const existing = historyItems.find((x) => x.id === id)
    if (!existing?.url) return false
    try {
      const ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
      ses.downloadURL(existing.url)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle(
    'browser-download:open',
    async (_e, id: string): Promise<BrowserDownloadOpenResult> => {
      const resolved = resolveDownloadTarget(id)
      if (resolved.failure) return resolved.failure
      // 文件 / 目录都用 openPath：文件交给系统默认应用打开，目录在文件管理器中打开。
      return openPathResult(resolved.targetPath!)
    }
  )

  ipcMain.handle(
    'browser-download:show-in-folder',
    async (_e, id: string): Promise<BrowserDownloadOpenResult> => {
      const resolved = resolveDownloadTarget(id)
      if (resolved.failure) return resolved.failure
      const targetPath = resolved.targetPath!
      // 目录用 openPath（showItemInFolder 传目录会打开父目录并选中该目录）；文件才 showItemInFolder。
      if (resolved.stat!.isDirectory()) {
        return openPathResult(targetPath)
      }
      shell.showItemInFolder(targetPath)
      return { ok: true, path: targetPath }
    }
  )

  ipcMain.handle('browser-download:remove', (_e, id: string) => {
    if (downloadEngine.has(id)) downloadEngine.remove(id)
    const entry = activeDownloads.get(id)
    if (entry) {
      clearEntryTimer(entry)
      try {
        entry.item.cancel()
      } catch {
        // Ignore cancel errors
      }
      activeDownloads.delete(id)
    }
    const idx = historyItems.findIndex((x) => x.id === id)
    if (idx === -1) return false
    historyItems.splice(idx, 1)
    persistToStore()
    emitEvent({ type: 'removed', id })
    return true
  })

  ipcMain.handle('browser-download:clear-completed', () => {
    let removedAny = false
    for (let i = historyItems.length - 1; i >= 0; i--) {
      const st = historyItems[i].state
      if (st === 'completed' || st === 'cancelled' || st === 'interrupted') {
        historyItems.splice(i, 1)
        removedAny = true
      }
    }
    if (removedAny) {
      persistToStore()
      emitEvent({ type: 'cleared' })
    }
    return removedAny
  })

  ipcMain.handle('browser-download:open-folder', async (): Promise<BrowserDownloadOpenResult> => {
    const dir = app.getPath('downloads')
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (err) {
      const code = errnoCode(err)
      if (code === 'EPERM' || code === 'EACCES') {
        return failResult('no-permission', { path: dir })
      }
      // 其它 mkdir 失败（如已存在）忽略，继续尝试打开
    }
    return openPathResult(dir)
  })
}
