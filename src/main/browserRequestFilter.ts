/**
 * webview 会话请求过滤钩子（主进程，供插件使用）。
 *
 * 设计要点：
 * - **唯一 dispatcher**：对 `persist:browser` 只注册一次 `webRequest.onBeforeRequest`
 *   （Electron 的 session 级 webRequest 监听是单 listener，反复注册/移除会互相覆盖），
 *   过滤表为空时直接放行，不遍历。
 * - **只拦 webview 流量**：仅当 `details.webContentsId` 对应 webContents 的 `getType() === 'webview'`
 *   时才交给插件 handler；下载引擎（net.request）、defaultSession、主窗口自身请求一律放行。
 * - **异常即放行**：任一 handler 抛错都直接放行本次请求并限频打日志，避免规则异常导致全站白屏。
 * - **多插件仲裁**：按插件 id 分组，任一 handler 返回 `'block'` 即 block，并计入该插件的
 *   blocked 统计；每个进入插件判定阶段的 webview 请求计入 `evaluated`。
 * - **可卸载**：`addRequestFilter` 返回幂等的 dispose 函数；插件 reload / 卸载时由 ctx 自动调用。
 */
import { session, webContents } from 'electron'
import { BROWSER_PARTITION } from '../shared/browserSession'
import { tabNoOfWebContents } from './assistant/tabTargets'

export interface RequestFilterDetails {
  url: string
  method: string
  resourceType?: string
  webContentsId?: number
  tabId?: number
  frameUrl?: string
}

export interface RequestFilterSpec {
  /** 插件内唯一 id */
  id: string
  /** URL 通配（glob，如 `通配符` 写法）；缺省匹配全部 http/https 请求 */
  urls?: string[]
  /** 必须同步：返回 'block' 拦截，其余（undefined / void）放行 */
  handler: (d: RequestFilterDetails) => 'block' | undefined | void
}

interface RegisteredFilter {
  spec: RequestFilterSpec
  /** null 表示匹配全部 URL */
  matchers: RegExp[] | null
}

const filtersByPlugin = new Map<string, Map<string, RegisteredFilter>>()
const blockedCounts: Record<string, number> = {}
let evaluatedCount = 0
let dispatcherRegistered = false

const ERROR_LOG_THROTTLE_MS = 10_000
const lastErrorLogAt = new Map<string, number>()

function logHandlerErrorThrottled(key: string, err: unknown): void {
  const now = Date.now()
  const last = lastErrorLogAt.get(key) ?? 0
  if (now - last < ERROR_LOG_THROTTLE_MS) return
  lastErrorLogAt.set(key, now)
  console.warn(`[browserRequestFilter] handler threw (${key}), request allowed:`, err)
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

function compileMatchers(urls: string[] | undefined): RegExp[] | null {
  if (!Array.isArray(urls) || urls.length === 0) return null
  const matchers: RegExp[] = []
  for (const pattern of urls) {
    if (typeof pattern !== 'string' || !pattern) continue
    try {
      matchers.push(globToRegExp(pattern))
    } catch {
      // 无效 pattern 忽略（不匹配），不影响其它规则
    }
  }
  return matchers.length > 0 ? matchers : null
}

function ensureDispatcher(): void {
  if (dispatcherRegistered) return
  let ses: Electron.Session
  try {
    ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
  } catch (err) {
    console.warn('[browserRequestFilter] failed to get browser session:', err)
    return
  }
  try {
    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
      callback(dispatchRequest(details))
    })
    dispatcherRegistered = true
  } catch (err) {
    console.warn('[browserRequestFilter] failed to register onBeforeRequest:', err)
  }
}

function dispatchRequest(details: Electron.OnBeforeRequestListenerDetails): Electron.CallbackResponse {
  if (filtersByPlugin.size === 0) return {}
  const wcId = typeof details.webContentsId === 'number' ? details.webContentsId : undefined
  if (wcId === undefined) return {}
  let wc: Electron.WebContents | undefined
  try {
    wc = webContents.fromId(wcId)
  } catch {
    wc = undefined
  }
  if (!wc || typeof wc.getType !== 'function' || wc.getType() !== 'webview') return {}

  evaluatedCount += 1
  const tabNo = tabNoOfWebContents(wcId)
  // Electron 的 OnBeforeRequestListenerDetails 没有 frameUrl 字段（只有 referrer 与 frame）：
  // 优先取 referrer，缺失时回退到请求所在 frame 的 URL；两者都取不到则省略该字段。
  const frame = details.frame as { url?: unknown } | null | undefined
  const frameUrl =
    (typeof details.referrer === 'string' && details.referrer) ||
    (frame && typeof frame.url === 'string' && frame.url) ||
    undefined
  const info: RequestFilterDetails = {
    url: details.url,
    method: details.method || 'GET',
    ...(details.resourceType ? { resourceType: details.resourceType } : {}),
    webContentsId: wcId,
    ...(tabNo !== null ? { tabId: tabNo } : {}),
    ...(frameUrl ? { frameUrl } : {})
  }

  for (const [pluginId, filters] of filtersByPlugin) {
    for (const entry of filters.values()) {
      if (entry.matchers && !entry.matchers.some((re) => re.test(info.url))) continue
      let verdict: 'block' | undefined | void
      try {
        verdict = entry.spec.handler(info)
      } catch (err) {
        // 异常即放行：规则异常绝不能导致全站白屏（只跳过出错的那个 handler，后续插件照常评估）
        logHandlerErrorThrottled(`${pluginId}:${entry.spec.id}`, err)
        continue
      }
      if (verdict === 'block') {
        blockedCounts[pluginId] = (blockedCounts[pluginId] ?? 0) + 1
        return { cancel: true }
      }
    }
  }
  return {}
}

export function addRequestFilter(pluginId: string, spec: RequestFilterSpec): () => void {
  if (typeof pluginId !== 'string' || !pluginId) {
    throw new Error('addRequestFilter: pluginId 必须为非空字符串')
  }
  if (!spec || typeof spec !== 'object') {
    throw new Error('addRequestFilter: spec 不能为空')
  }
  if (typeof spec.id !== 'string' || !spec.id) {
    throw new Error('addRequestFilter: spec.id 必须为非空字符串')
  }
  if (typeof spec.handler !== 'function') {
    throw new Error('addRequestFilter: spec.handler 必须为函数')
  }

  let map = filtersByPlugin.get(pluginId)
  if (!map) {
    map = new Map()
    filtersByPlugin.set(pluginId, map)
  }
  const entry: RegisteredFilter = { spec, matchers: compileMatchers(spec.urls) }
  map.set(spec.id, entry)
  ensureDispatcher()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const current = filtersByPlugin.get(pluginId)
    if (!current) return
    // 同 id 已被重新注册（新 entry）时，旧的 dispose 不得摘掉新规则
    if (current.get(spec.id) === entry) {
      current.delete(spec.id)
      if (current.size === 0) filtersByPlugin.delete(pluginId)
    }
  }
}

export function removeRequestFilter(pluginId: string, id: string): void {
  const current = filtersByPlugin.get(pluginId)
  if (!current) return
  current.delete(id)
  if (current.size === 0) filtersByPlugin.delete(pluginId)
}

export function getRequestFilterStats(): { blocked: Record<string, number>; evaluated: number } {
  return { blocked: { ...blockedCounts }, evaluated: evaluatedCount }
}

/** 仅供 selftest 使用：清空所有已注册规则与统计（dispatcher 无法从 Electron 移除，保留已注册状态） */
export function resetRequestFiltersForTest(): void {
  filtersByPlugin.clear()
  for (const key of Object.keys(blockedCounts)) delete blockedCounts[key]
  evaluatedCount = 0
  lastErrorLogAt.clear()
}
