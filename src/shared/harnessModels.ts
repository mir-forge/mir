/**
 * 从模型接口「发现」模型列表。
 *
 * MIR Harness 的模型列表原本要手填，用户还得知道接口支持哪些模型 id。
 * 这里按几种常见的模型接口格式依次探测（OpenAI 兼容 / Anthropic / Google Gemini /
 * Ollama / 通用 JSON），拿到 id 与展示名后交给设置界面合并。
 *
 * 只在主进程调用（走 Node 的 fetch），但实现放在 shared：不依赖 electron / node:fs，
 * 方便用独立脚本单测。
 */

import { detectHarnessProviderType, hasHarnessVersionSuffix, normalizeProviderBaseUrl } from './harness'
import type { HarnessProviderType, HarnessReasoningEffort } from './harness'

/** 接口格式：决定下拉里怎么提示用户「拉取到了什么」。 */
export type HarnessModelFormat = 'openai' | 'anthropic' | 'google' | 'ollama' | 'generic'

export interface DiscoveredHarnessModel {
  /** 真正要写进配置的模型 id。 */
  id: string
  /** 接口给的展示名；与 id 相同、或接口没给时为空。 */
  name?: string
  /** OpenAI 兼容接口的 `owned_by`。 */
  ownedBy?: string
}

export interface HarnessModelDiscoveryAttempt {
  /** 已脱敏的 URL（query 里的 key 会打码）。 */
  url: string
  status?: number
  ok: boolean
  format?: HarnessModelFormat
  count?: number
  /** 机器可读的失败原因：unauthorized / not-found / non-json / empty-list / timeout / 其它错误文本。 */
  error?: string
}

export interface HarnessModelDiscoveryResult {
  ok: boolean
  models: DiscoveredHarnessModel[]
  attempts: HarnessModelDiscoveryAttempt[]
  format?: HarnessModelFormat
  endpoint?: string
  error?: string
}

export interface HarnessModelDiscoveryInput {
  apiBase: string
  apiKey?: string
  /** 供应商协议类型（可选）：指定后优先按该协议的端点探测 */
  providerType?: 'openai-compat' | 'anthropic' | 'google' | 'ollama'
  /** 单次请求超时，默认 8s。 */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 8_000
const MAX_ATTEMPTS = 4
const MAX_BODY_BYTES = 2_000_000

/* --------------------------------- 工具 --------------------------------- */

function trimSlashes(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/** `https://x/openai/v1`、`.../v1beta` 之类已带版本段，不再追加 `/v1`。 */
function hasVersionSuffix(base: string): boolean {
  return hasHarnessVersionSuffix(base)
}

/** OpenAI 兼容接口的根地址：没版本段就补 `/v1`。 */
function openAiBase(base: string): string {
  const trimmed = trimSlashes(base)
  if (!trimmed) return ''
  return hasVersionSuffix(trimmed) ? trimmed : `${trimmed}/v1`
}

function originOf(base: string): string {
  try {
    return new URL(trimSlashes(base)).origin
  } catch {
    return ''
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/**
 * 把 `/models/xxx` 之类的名字归一成配置里用的 id。
 * 只做 trim + 去 `models/` 前缀，**不改大小写**（归一化不丢用户写的大小写）；
 * 需要大小写无关比较时（已知模型表查找）由调用方单独 `.toLowerCase()`。
 */
function normalizeModelId(raw: string): string {
  return raw.replace(/^models\//, '').trim()
}

function toDiscoveredModel(item: unknown): DiscoveredHarnessModel | null {
  if (!isRecord(item)) return null
  const rawId = firstString(
    item.id,
    item.model,
    item.model_name,
    item.name,
    item.slug,
    item.key,
    item.modelId
  )
  if (!rawId) return null
  const id = normalizeModelId(rawId)
  if (!id) return null

  const model: DiscoveredHarnessModel = { id }
  const name = firstString(item.display_name, item.displayName, item.title, item.label, item.name, item.model)
  if (name && normalizeModelId(name) !== id) model.name = name
  const ownedBy = firstString(item.owned_by, item.ownedBy, item.organization, item.provider)
  if (ownedBy) model.ownedBy = ownedBy
  return model
}

function dedupeModels(models: DiscoveredHarnessModel[]): DiscoveredHarnessModel[] {
  const seen = new Set<string>()
  const result: DiscoveredHarnessModel[] = []
  for (const model of models) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    result.push(model)
  }
  return result
}

function detectFormatFromItems(items: unknown[], hint?: HarnessModelFormat): HarnessModelFormat {
  if (hint) return hint
  for (const item of items) {
    if (!isRecord(item)) continue
    const name = firstString(item.name)
    if (name?.startsWith('models/')) return 'google'
  }
  return 'generic'
}

/**
 * 解析一个模型列表响应。支持：
 * - OpenAI / Anthropic / OpenRouter / LiteLLM 等 `{ data: [...] }`
 * - Google Gemini `{ models: [{ name: "models/xxx", displayName }] }`
 * - Ollama `/api/tags` `{ models: [{ name: "qwen2.5:7b" }] }`
 * - 裸数组 `[{ id }]` 或 `{ result: [...] }`
 */
export function parseModelListPayload(
  payload: unknown,
  hint?: HarnessModelFormat
): { models: DiscoveredHarnessModel[]; format: HarnessModelFormat } | null {
  let items: unknown[] | null = null
  let format = hint

  if (Array.isArray(payload)) {
    items = payload
    format = format ?? 'generic'
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.data)) {
      items = payload.data
      format = format ?? 'openai'
    } else if (Array.isArray(payload.models)) {
      items = payload.models
      format = detectFormatFromItems(payload.models, format)
      // Google 用 models 字段，Ollama 也是；靠是否 `models/` 前缀 / 显式 hint 区分。
      if (!format) format = 'ollama'
    } else if (Array.isArray(payload.result)) {
      items = payload.result
      format = format ?? 'generic'
    } else if (Array.isArray(payload.model_list)) {
      items = payload.model_list
      format = format ?? 'generic'
    }
  }

  if (!items || items.length === 0) return null
  const models = dedupeModels(items.map(toDiscoveredModel).filter((model): model is DiscoveredHarnessModel => model !== null))
  if (models.length === 0) return null
  return { models, format: format ?? 'generic' }
}

/** 日志、错误提示里不暴露 API Key。 */
export function redactModelEndpoint(url: string): string {
  return url.replace(/([?&](?:key|api_key|apiKey)=)[^&]*/g, '$1***')
}

/* ------------------------------- 端点候选 -------------------------------- */

export interface ModelEndpointCandidate {
  url: string
  format: HarnessModelFormat
  headers: Record<string, string>
}

/**
 * 按接口地址推断候选端点，按「最可能成功」排序。
 * 调用方最多只会请求前 MAX_ATTEMPTS 个。
 *
 * 各协议端点都基于 `normalizeProviderBaseUrl` 归一后的 base 再拼（与运行时注册 / 连通性探测同一规则）：
 * - anthropic：`{base}/v1/models`（`.../v1`、`.../v1/messages` 先被纠平，不会拼出
 *   `.../v1/messages/v1/models`）；
 * - google：`{base}/models`（裸域名先补 `/v1beta`）；
 * - openai-compat / ollama：`{base}/models`（无版本段时补 `/v1`）。
 */
export function modelEndpointCandidates(
  apiBase: string,
  apiKey?: string,
  providerType?: HarnessProviderType
): ModelEndpointCandidate[] {
  const base = trimSlashes(apiBase)
  const candidates: ModelEndpointCandidate[] = []
  const key = apiKey?.trim() ?? ''
  const origin = originOf(base)

  const push = (url: string, format: HarnessModelFormat, headers: Record<string, string> = {}): void => {
    if (!url) return
    if (candidates.some((candidate) => candidate.url === url)) return
    candidates.push({ url, format, headers })
  }

  const bearer: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
  const anthropicHeaders: Record<string, string> = { 'anthropic-version': '2023-06-01' }
  if (key) anthropicHeaders['x-api-key'] = key

  const explicit = providerType
  const resolvedType: HarnessProviderType =
    explicit ?? detectHarnessProviderType(base).type
  const normalized = normalizeProviderBaseUrl(resolvedType, base)
  const googleQuery = key ? `?key=${encodeURIComponent(key)}` : ''

  if (resolvedType === 'google') {
    push(`${normalized}/models${googleQuery}`, 'google')
    if (origin) push(`${origin}/v1beta/models${googleQuery}`, 'google')
    push(`${openAiBase(base)}/models`, 'openai', bearer)
  } else if (resolvedType === 'anthropic') {
    push(`${normalized}/v1/models`, 'anthropic', anthropicHeaders)
    push(`${normalized}/v1/models`, 'openai', bearer)
  } else if (resolvedType === 'ollama') {
    if (origin) push(`${origin}/api/tags`, 'ollama')
    push(`${normalized}/models`, 'openai', bearer)
  } else {
    push(`${normalized}/models`, 'openai', bearer)
    if (base !== openAiBase(base)) push(`${base}/models`, 'openai', bearer)
    if (origin) push(`${origin}/api/tags`, 'ollama')
  }

  return candidates
}

/* -------------------------------- 主流程 -------------------------------- */

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' || error.name === 'AbortError' || /timeout/i.test(error.message)
  }
  return false
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : String(error)
}

async function fetchModelsOnce(
  candidate: ModelEndpointCandidate,
  timeoutMs: number
): Promise<{ attempt: HarnessModelDiscoveryAttempt; parsed?: { models: DiscoveredHarnessModel[]; format: HarnessModelFormat } }> {
  const attempt: HarnessModelDiscoveryAttempt = {
    url: redactModelEndpoint(candidate.url),
    ok: false,
    format: candidate.format
  }
  let response: Response
  try {
    response = await fetch(candidate.url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...candidate.headers },
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (error) {
    attempt.error = isTimeoutError(error) ? 'timeout' : errorText(error)
    return { attempt }
  }

  attempt.status = response.status
  if (!response.ok) {
    attempt.error = response.status === 401 || response.status === 403 ? 'unauthorized' : `http-${response.status}`
    // 401/403 往往说明这是「另一种认证格式」的接口，别把响应体当 JSON 继续解析。
    void response.body?.cancel?.()
    return { attempt }
  }

  let text: string
  try {
    text = await response.text()
  } catch (error) {
    attempt.error = isTimeoutError(error) ? 'timeout' : errorText(error)
    return { attempt }
  }
  text = text.slice(0, MAX_BODY_BYTES)

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    attempt.error = 'non-json'
    return { attempt }
  }

  const parsed = parseModelListPayload(payload, candidate.format)
  if (!parsed) {
    attempt.error = 'empty-list'
    return { attempt }
  }
  attempt.ok = true
  attempt.count = parsed.models.length
  attempt.format = parsed.format
  return { attempt, parsed }
}

/**
 * 依次探测候选端点，返回第一个能解析出模型列表的结果。
 * 全部失败时 `error` 给出对用户友好的原因（401、非 JSON、超时……）。
 */
export async function discoverHarnessModels(input: HarnessModelDiscoveryInput): Promise<HarnessModelDiscoveryResult> {
  const apiBase = typeof input.apiBase === 'string' ? input.apiBase.trim() : ''
  const attempts: HarnessModelDiscoveryAttempt[] = []

  if (!apiBase) {
    return { ok: false, models: [], attempts, error: '请先填写接口地址' }
  }
  if (!/^https?:\/\//i.test(apiBase)) {
    return { ok: false, models: [], attempts, error: '接口地址需要以 http:// 或 https:// 开头' }
  }

  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.min(input.timeoutMs, 60_000)
      : DEFAULT_TIMEOUT_MS

  const candidates = modelEndpointCandidates(apiBase, input.apiKey, input.providerType).slice(0, MAX_ATTEMPTS)
  let unauthorized = false
  let nonJson = false
  let timedOut = false

  for (const candidate of candidates) {
    const { attempt, parsed } = await fetchModelsOnce(candidate, timeoutMs)
    attempts.push(attempt)
    if (parsed) {
      return {
        ok: true,
        models: parsed.models,
        attempts,
        format: parsed.format,
        endpoint: attempt.url
      }
    }
    if (attempt.error === 'unauthorized') unauthorized = true
    if (attempt.error === 'non-json') nonJson = true
    if (attempt.error === 'timeout') timedOut = true
  }

  let error: string
  if (unauthorized) error = '模型接口返回 401/403，请检查 API Key 是否正确、是否有权限'
  else if (nonJson) error = '接口返回的不是 JSON，请确认地址指向的是模型接口'
  else if (timedOut) error = '连接接口超时，请检查地址与网络'
  else if (attempts.length === 0) error = '没有可用的模型接口地址'
  else error = '接口没有返回可识别的模型列表'

  return { ok: false, models: [], attempts, error }
}

/* ----------------------------- 已知模型表 ------------------------------ */

/**
 * 内置的已知模型能力表（不联网兜底）。
 *
 * 模型来自公开模型库 / 接口拉取时，用这里的上游真实值补全 contextWindow / maxTokens /
 * supportsImages / reasoningEffort；表里没有的模型用内置兜底（1M / 384k）。
 * 匹配规则：id 先去 `models/` 前缀并转小写，再优先精确命中，其次前缀命中。
 */
export interface KnownHarnessModelInfo {
  name?: string
  reasoningEffort?: HarnessReasoningEffort
  contextWindow?: number
  maxTokens?: number
  supportsImages?: boolean
}

export const KNOWN_HARNESS_MODELS: Record<string, KnownHarnessModelInfo> = {
  'gpt-5': { name: 'GPT-5', reasoningEffort: 'high', contextWindow: 400_000, maxTokens: 128_000, supportsImages: true },
  'gpt-5-mini': { name: 'GPT-5 mini', reasoningEffort: 'medium', contextWindow: 400_000, maxTokens: 128_000, supportsImages: true },
  'gpt-5-nano': { name: 'GPT-5 nano', reasoningEffort: 'low', contextWindow: 400_000, maxTokens: 128_000, supportsImages: true },
  'gpt-4.1': { name: 'GPT-4.1', reasoningEffort: 'medium', contextWindow: 1_047_576, maxTokens: 32_768, supportsImages: true },
  'gpt-4.1-mini': { name: 'GPT-4.1 mini', reasoningEffort: 'low', contextWindow: 1_047_576, maxTokens: 32_768, supportsImages: true },
  'gpt-4o': { name: 'GPT-4o', reasoningEffort: 'medium', contextWindow: 128_000, maxTokens: 16_384, supportsImages: true },
  o3: { name: 'o3', reasoningEffort: 'high', contextWindow: 200_000, maxTokens: 100_000, supportsImages: true },
  'o4-mini': { name: 'o4-mini', reasoningEffort: 'medium', contextWindow: 200_000, maxTokens: 100_000, supportsImages: true },
  'claude-sonnet-4-5': { name: 'Claude Sonnet 4.5', reasoningEffort: 'high', contextWindow: 200_000, maxTokens: 64_000, supportsImages: true },
  'claude-opus-4-1': { name: 'Claude Opus 4.1', reasoningEffort: 'xhigh', contextWindow: 200_000, maxTokens: 32_000, supportsImages: true },
  'claude-haiku-4-5': { name: 'Claude Haiku 4.5', reasoningEffort: 'low', contextWindow: 200_000, maxTokens: 64_000, supportsImages: true },
  'claude-sonnet-4-20250514': { name: 'Claude Sonnet 4', reasoningEffort: 'high', contextWindow: 200_000, maxTokens: 64_000, supportsImages: true },
  'gemini-2.5-pro': { name: 'Gemini 2.5 Pro', reasoningEffort: 'high', contextWindow: 1_048_576, maxTokens: 65_536, supportsImages: true },
  'gemini-2.5-flash': { name: 'Gemini 2.5 Flash', reasoningEffort: 'low', contextWindow: 1_048_576, maxTokens: 65_536, supportsImages: true },
  'deepseek-chat': { name: 'DeepSeek Chat', reasoningEffort: 'medium', contextWindow: 128_000, maxTokens: 8_192, supportsImages: false },
  'deepseek-reasoner': { name: 'DeepSeek Reasoner', reasoningEffort: 'high', contextWindow: 128_000, maxTokens: 64_000, supportsImages: false },
  'qwen3:32b': { name: 'Qwen3 32B', reasoningEffort: 'high', contextWindow: 131_072, maxTokens: 32_768, supportsImages: false },
  'llama3.3:70b': { name: 'Llama 3.3 70B', reasoningEffort: 'medium', contextWindow: 131_072, maxTokens: 8_192, supportsImages: false }
}

/** 按模型 id 查已知模型表：精确命中优先，其次最长前缀命中 */
export function lookupKnownHarnessModel(
  id: string
): { key: string; info: KnownHarnessModelInfo } | null {
  const normalized = normalizeModelId(String(id ?? '')).toLowerCase()
  if (!normalized) return null
  if (KNOWN_HARNESS_MODELS[normalized]) {
    return { key: normalized, info: KNOWN_HARNESS_MODELS[normalized] }
  }
  let best: { key: string; info: KnownHarnessModelInfo } | null = null
  for (const key of Object.keys(KNOWN_HARNESS_MODELS)) {
    if (!normalized.startsWith(key)) continue
    const next = normalized.charAt(key.length)
    if (next && next !== '-' && next !== '.' && next !== ':' && next !== '@') continue
    if (!best || key.length > best.key.length) {
      best = { key, info: KNOWN_HARNESS_MODELS[key] }
    }
  }
  return best
}

/* -------------------- 获取模型：只补空缺、不覆盖手写 -------------------- */

/** 合并时的模型形状（与 shared/harness 的 HarnessModelConfig 兼容的最小子集） */
export interface MergeableHarnessModel {
  id: string
  name?: string
  reasoningEffort?: HarnessReasoningEffort
  contextWindow?: number
  maxTokens?: number
  supportsImages?: boolean
  source?: 'manual' | 'fetched'
}

export interface MergeHarnessModelsResult<T extends MergeableHarnessModel> {
  models: T[]
  stats: {
    /** 新增（上游有、本地没有） */
    added: number
    /** 保留手写（上游有、本地也有，用户已填字段保留） */
    preserved: number
    /** 未覆盖（恒为 0：本实现从不覆盖用户已有字段） */
    overwritten: number
  }
}

function hasNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * 把「获取模型」结果合并进现有模型列表：
 * - 同 id：保留用户已填的展示名 / 推理强度 / 上下文 / 输出 / 图片开关，**只补空缺**；
 *   来源标记为 fetched；
 * - 新 id：按已知模型表补全（表里没有则留空走兜底 1M / 384k），追加并标来源 fetched；
 * - 返回 `{ added, preserved, overwritten: 0 }` 统计。
 */
export function mergeHarnessModels<T extends MergeableHarnessModel>(
  existing: T[],
  fetched: DiscoveredHarnessModel[]
): MergeHarnessModelsResult<T> {
  const models: T[] = []
  const byId = new Map<string, T>()
  // 归一比较（去 `models/` 前缀）：手写 `models/xxx` 与上游 `xxx` 视为同一个模型，不重复出行
  for (const model of existing) {
    const id = normalizeModelId(model.id)
    if (!id) {
      models.push({ ...model })
      continue
    }
    if (byId.has(id)) continue
    const copy = { ...model }
    models.push(copy)
    byId.set(id, copy)
  }
  let added = 0
  let preserved = 0

  for (const item of fetched) {
    const id = normalizeModelId(item.id)
    if (!id) continue
    const known = lookupKnownHarnessModel(id)?.info
    const current = byId.get(id)
    if (!current) {
      const model = {
        id,
        ...(item.name ? { name: item.name } : known?.name ? { name: known.name } : {}),
        ...(known?.reasoningEffort ? { reasoningEffort: known.reasoningEffort } : {}),
        ...(hasNumber(known?.contextWindow) ? { contextWindow: known.contextWindow } : {}),
        ...(hasNumber(known?.maxTokens) ? { maxTokens: known.maxTokens } : {}),
        ...(typeof known?.supportsImages === 'boolean' ? { supportsImages: known.supportsImages } : {}),
        source: 'fetched' as const
      } as T
      models.push(model)
      byId.set(id, model)
      added += 1
      continue
    }

    // 同 id：只补空缺字段，用户已填的一律保留
    if (!current.name || current.name === current.id) {
      if (item.name) current.name = item.name
      else if (known?.name && !current.name) current.name = known.name
    }
    if (!current.reasoningEffort && known?.reasoningEffort) {
      current.reasoningEffort = known.reasoningEffort
    }
    if (!hasNumber(current.contextWindow) && hasNumber(known?.contextWindow)) {
      current.contextWindow = known!.contextWindow
    }
    if (!hasNumber(current.maxTokens) && hasNumber(known?.maxTokens)) {
      current.maxTokens = known!.maxTokens
    }
    if (typeof current.supportsImages !== 'boolean' && typeof known?.supportsImages === 'boolean') {
      current.supportsImages = known!.supportsImages
    }
    current.source = 'fetched'
    preserved += 1
  }

  return { models, stats: { added, preserved, overwritten: 0 } }
}
