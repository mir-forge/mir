/**
 * MIR Harness（内置 Agent）的配置模型（schemaVersion 2）。
 *
 * 这里只放「纯数据 + 纯函数」，主进程（读写 ~/.mir-harness/config.json、设置界面）、
 * 渲染器（设置界面表单）和 agent 进程（启动时加载）三边共用，避免各写一份默认值。
 *
 * 配置文件路径：~/.mir-harness/config.json（可用环境变量 MIR_HARNESS_CONFIG 覆盖）
 * 字段级覆盖：MIR_HARNESS_API_BASE / MIR_HARNESS_API_KEY / MIR_HARNESS_MODEL
 */

/** 推理强度：统一枚举（与 Pi 内核的 low / medium / high / xhigh / max 逐档对齐） */
export type HarnessReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const HARNESS_REASONING_EFFORTS: readonly HarnessReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

export const DEFAULT_HARNESS_REASONING_EFFORT: HarnessReasoningEffort = 'high'

/** 单个模型的默认上下文窗口（tokens）：1M */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 1_000_000

/** 单个模型的默认最大输出（tokens）：384K（393216） */
export const DEFAULT_MODEL_MAX_TOKENS = 393_216

/** 默认认为模型能接收图片 */
export const DEFAULT_MODEL_SUPPORTS_IMAGES = true

/** 供应商协议类型 */
export type HarnessProviderType = 'openai-compat' | 'anthropic' | 'google' | 'ollama'

export const HARNESS_PROVIDER_TYPES: readonly HarnessProviderType[] = [
  'openai-compat',
  'anthropic',
  'google',
  'ollama'
]

/** 模型来源：手写 / 接口拉取（用于界面标记与「获取模型不覆盖手写」统计） */
export type HarnessModelSource = 'manual' | 'fetched'

/**
 * 一个可选的模型及其能力 / 采样参数。
 *
 * 密钥与接口地址只在 provider 级；模型字段都有默认值，解析时由
 * {@link resolveHarnessModel} 补齐，界面上可以逐模型覆盖。
 */
export interface HarnessModelConfig {
  /** 传给接口的 model 字段 */
  id: string
  /** 展示名，默认用 id */
  name?: string
  /** 推理强度（low / medium / high / xhigh / max），默认 high */
  reasoningEffort?: HarnessReasoningEffort
  /** 能否接收图片输入，默认 true */
  supportsImages?: boolean
  /** 上下文窗口（tokens），默认 1M；用于 usage / 状态展示 */
  contextWindow?: number
  /** 单次回复最大输出 tokens，默认 384K */
  maxTokens?: number
  /** 来源：manual（手写/旧配置）或 fetched（接口拉取） */
  source?: HarnessModelSource
}

/** 一个模型供应商（provider） */
export interface HarnessProviderConfig {
  /** 供应商标识（唯一，用于复合键 providerId::modelId） */
  id: string
  /** 展示名（默认模型下拉分组名 / 前缀） */
  name: string
  /** 协议类型 */
  type: HarnessProviderType
  /** 接口根地址 */
  apiBase: string
  /** API Key（只在 provider 级） */
  apiKey: string
  /** 是否启用 */
  enabled: boolean
  /** 模型显示名是否带供应商前缀（OpenAI · GPT-5） */
  showNamePrefix: boolean
  /** 用户手动指定过协议类型：自动检测不再覆盖（点「检测协议」可恢复自动） */
  typeManual?: boolean
  models: HarnessModelConfig[]
}

/** 默认模型：providerId + modelId 复合引用 */
export interface HarnessDefaultModelRef {
  providerId: string
  modelId: string
}

export type HarnessApprovalMode = 'ask' | 'auto'

/**
 * 单个记忆存储的额度配置（`0` = 该项不限，负数 / 非数字 / null 回退默认值）。
 *
 * 与 `src/main/assistant/memory.ts` 的 `MemoryBudget` 同形，放在 shared 里是为了
 * 让主进程、agent 进程与渲染进程的设置界面共用同一套默认值与校验规则。
 */
export interface HarnessMemoryBudgetConfig {
  maxChars: number
  maxEntries: number
  maxEntryChars: number
}

/** 归档目录注入段（温层）的额度：`maxChars` 按渲染后整段算 */
export interface HarnessArchiveIndexConfig {
  maxChars: number
  maxEntries: number
}

/** 记忆分层额度总配置（存 `~/.mir-harness/config.json` 的 `memory` 字段） */
export interface HarnessMemoryConfig {
  global: HarnessMemoryBudgetConfig
  project: HarnessMemoryBudgetConfig
  archiveIndex: HarnessArchiveIndexConfig
}

/** 额度数值硬上限（安全钳制：防止手写 1e12 把告警 / 注入段撑爆），不是默认值 */
export const MEMORY_LIMIT_MAX = 1_000_000

export const DEFAULT_HARNESS_MEMORY_CONFIG: HarnessMemoryConfig = {
  global: { maxChars: 6_000, maxEntries: 40, maxEntryChars: 400 },
  project: { maxChars: 3_000, maxEntries: 25, maxEntryChars: 350 },
  archiveIndex: { maxChars: 1_200, maxEntries: 25 }
}

/**
 * 归一化单个额度数值：
 * - `0` **保留**（语义：该项不限，绝不能变成「什么都写不进」）；
 * - 负数 / 非数字 / null / NaN / Infinity 一律回退默认值；
 * - **正小数不得被抹成 0**（0 在这里是「不限」，`0.4 → 0` 会把用户写的「很紧的额度」变成无上限）：
 *   `value > 0` 时至少为 1（`0.4 → 1`）；
 * - 超过 `MEMORY_LIMIT_MAX` 的按硬上限截断。
 */
export function normalizeMemoryLimit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  if (value === 0) return 0
  return Math.min(MEMORY_LIMIT_MAX, Math.max(1, Math.round(value)))
}

function normalizeMemoryBudgetConfig(
  raw: unknown,
  fallback: HarnessMemoryBudgetConfig
): HarnessMemoryBudgetConfig {
  const source = isRecord(raw) ? raw : {}
  return {
    maxChars: normalizeMemoryLimit(source.maxChars, fallback.maxChars),
    maxEntries: normalizeMemoryLimit(source.maxEntries, fallback.maxEntries),
    maxEntryChars: normalizeMemoryLimit(source.maxEntryChars, fallback.maxEntryChars)
  }
}

/** 归一化记忆额度配置：非法字段回退默认值，`0` 保留为「不限」。 */
export function normalizeHarnessMemoryConfig(
  raw: unknown,
  fallback: HarnessMemoryConfig = DEFAULT_HARNESS_MEMORY_CONFIG
): HarnessMemoryConfig {
  const source = isRecord(raw) ? raw : {}
  const archive = isRecord(source.archiveIndex) ? source.archiveIndex : {}
  return {
    global: normalizeMemoryBudgetConfig(source.global, fallback.global),
    project: normalizeMemoryBudgetConfig(source.project, fallback.project),
    archiveIndex: {
      maxChars: normalizeMemoryLimit(archive.maxChars, fallback.archiveIndex.maxChars),
      maxEntries: normalizeMemoryLimit(archive.maxEntries, fallback.archiveIndex.maxEntries)
    }
  }
}

/** 当前配置 schema 版本 */
export const HARNESS_CONFIG_SCHEMA_VERSION = 2 as const

export interface HarnessConfig {
  schemaVersion: 2
  /** 模型供应商列表（可多个） */
  providers: HarnessProviderConfig[]
  /** 默认模型（providerId + modelId 复合键；唯一真相） */
  defaultModel: HarnessDefaultModelRef
  /** 单轮对话中最多允许的「模型 → 工具」循环次数 */
  maxTurns: number
  systemPrompt: string
  /** ask：写文件/执行命令前询问；auto：工作区内自动批准 */
  approvalMode: HarnessApprovalMode
  /** 记忆分层额度（核心记忆 / 项目记忆 / 归档目录注入），逐次使用时热读 */
  memory: HarnessMemoryConfig
}

/** 按域 patch 的配置写入口（不提供的字段保持磁盘原值） */
export interface HarnessConfigPatch {
  providers?: HarnessProviderConfig[]
  defaultModel?: HarnessDefaultModelRef
  maxTurns?: number
  systemPrompt?: string
  approvalMode?: HarnessApprovalMode
  memory?: HarnessMemoryConfig
}

/** 设置界面 / 主进程之间传递的配置快照 */
export interface HarnessConfigSnapshot {
  /** 实际读取 / 写入的配置文件路径 */
  path: string
  /** 文件是否已存在（首次打开设置时为 false，配置值来自默认值 + 环境变量） */
  exists: boolean
  config: HarnessConfig
  defaults: HarnessConfig
  /** 当前进程里生效的环境变量覆盖项，仅用于在界面上提示 */
  envOverrides: string[]
  /** 环境变量覆盖实际作用在哪个 provider 上（界面纯文字提示用） */
  envOverrideProviderId?: string
  /** 配置文件解析失败时的错误信息（此时 config 为默认值 + 环境变量） */
  error?: string
}

/** 某个模型实际生效的配置（会话 / 请求侧使用） */
export interface ResolvedHarnessModel {
  /** 复合键 providerId::modelId */
  key: string
  /** 模型 id */
  id: string
  /** 展示名（含供应商前缀开关） */
  label: string
  /** 供应商 id */
  providerId: string
  /** 供应商展示名 */
  providerName: string
  /** 供应商协议类型 */
  providerType: HarnessProviderType
  /** 兼容旧字段：供应商展示名 */
  provider: string
  showNamePrefix: boolean
  apiBase: string
  apiKey: string
  reasoningEffort: HarnessReasoningEffort
  supportsImages: boolean
  contextWindow: number
  maxTokens: number
}

export const HARNESS_DIR_NAME = '.mir-harness'
export const HARNESS_CONFIG_FILE_NAME = 'config.json'
/** 环境变量：覆盖配置文件路径 */
export const HARNESS_CONFIG_ENV = 'MIR_HARNESS_CONFIG'
export const HARNESS_API_BASE_ENV = 'MIR_HARNESS_API_BASE'
export const HARNESS_API_KEY_ENV = 'MIR_HARNESS_API_KEY'
export const HARNESS_MODEL_ENV = 'MIR_HARNESS_MODEL'
export const HARNESS_ENV_OVERRIDE_KEYS = [
  HARNESS_API_BASE_ENV,
  HARNESS_API_KEY_ENV,
  HARNESS_MODEL_ENV
] as const

export const DEFAULT_HARNESS_SYSTEM_PROMPT = [
  'You are MIR Harness, the built-in coding agent of the MIR editor.',
  'You work inside the user project directory and use the provided tools to read, search, write files and run commands.',
  'Read before you edit; prefer small, verifiable changes; never invent file contents.',
  'Keep replies concise and use Markdown. Reply in the same language as the user.'
].join(' ')

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  schemaVersion: 2,
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'openai-compat',
      apiBase: 'https://api.deepseek.com/v1',
      apiKey: '',
      enabled: true,
      showNamePrefix: false,
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          reasoningEffort: DEFAULT_HARNESS_REASONING_EFFORT,
          supportsImages: DEFAULT_MODEL_SUPPORTS_IMAGES,
          contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
          maxTokens: DEFAULT_MODEL_MAX_TOKENS
        },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          reasoningEffort: DEFAULT_HARNESS_REASONING_EFFORT,
          supportsImages: DEFAULT_MODEL_SUPPORTS_IMAGES,
          contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
          maxTokens: DEFAULT_MODEL_MAX_TOKENS
        }
      ]
    }
  ],
  defaultModel: { providerId: 'deepseek', modelId: 'deepseek-chat' },
  maxTurns: 24,
  systemPrompt: DEFAULT_HARNESS_SYSTEM_PROMPT,
  approvalMode: 'ask',
  memory: DEFAULT_HARNESS_MEMORY_CONFIG
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function cloneModel(model: HarnessModelConfig): HarnessModelConfig {
  return { ...model }
}

function cloneProvider(provider: HarnessProviderConfig): HarnessProviderConfig {
  return { ...provider, models: provider.models.map(cloneModel) }
}

function cloneConfig(config: HarnessConfig): HarnessConfig {
  return {
    ...config,
    providers: config.providers.map(cloneProvider),
    defaultModel: { ...config.defaultModel },
    memory: normalizeHarnessMemoryConfig(config.memory, config.memory)
  }
}

export function isHarnessReasoningEffort(value: unknown): value is HarnessReasoningEffort {
  return (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  )
}

export function isHarnessProviderType(value: unknown): value is HarnessProviderType {
  return (
    value === 'openai-compat' ||
    value === 'anthropic' ||
    value === 'google' ||
    value === 'ollama'
  )
}

export function normalizeHarnessReasoningEffort(value: unknown): HarnessReasoningEffort {
  return isHarnessReasoningEffort(value) ? value : DEFAULT_HARNESS_REASONING_EFFORT
}

export function normalizeHarnessProviderType(value: unknown, apiBase = ''): HarnessProviderType {
  if (isHarnessProviderType(value)) return value
  return detectHarnessProviderType(apiBase).type
}

/** 协议自动检测结果 */
export interface HarnessProtocolDetection {
  type: HarnessProviderType
  /** 判定依据（用于界面纯文字提示） */
  reason: string
  /** 是不是没命中规则时的猜测 */
  guessed: boolean
}

/**
 * baseURL 自适应协议检测：
 * - `/v1/messages` 或地址含 `anthropic` → anthropic
 * - `/v1beta` 或地址含 `googleapis.com` → google
 * - `:11434`、`/api/generate` 或地址含 `ollama` → ollama
 * - 含 `/v1` → openai-compat
 * - 都不中先猜 openai-compat（guessed: true）
 */
export function detectHarnessProviderType(apiBase: string): HarnessProtocolDetection {
  const lower = (apiBase ?? '').trim().toLowerCase()
  if (!lower) {
    return { type: 'openai-compat', reason: '未填写地址，先猜 openai-compat', guessed: true }
  }
  if (lower.includes('/v1/messages')) {
    return { type: 'anthropic', reason: '/v1/messages', guessed: false }
  }
  if (lower.includes('anthropic')) {
    return { type: 'anthropic', reason: '地址含 anthropic', guessed: false }
  }
  if (lower.includes('/v1beta')) {
    return { type: 'google', reason: '/v1beta', guessed: false }
  }
  if (lower.includes('googleapis.com')) {
    return { type: 'google', reason: '地址含 googleapis.com', guessed: false }
  }
  if (lower.includes(':11434')) {
    return { type: 'ollama', reason: ':11434', guessed: false }
  }
  if (lower.includes('/api/generate')) {
    return { type: 'ollama', reason: '/api/generate', guessed: false }
  }
  if (lower.includes('ollama')) {
    return { type: 'ollama', reason: '地址含 ollama', guessed: false }
  }
  if (lower.includes('/v1')) {
    return { type: 'openai-compat', reason: '包含 /v1', guessed: false }
  }
  return { type: 'openai-compat', reason: '未命中规则，默认 openai-compat', guessed: true }
}

function trimTrailingSlashes(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/** 地址是否已带版本段（`/v1`、`/v1beta`、`/v4` 等） */
export function hasHarnessVersionSuffix(base: string): boolean {
  return /\/v\d+(?:[a-z0-9.]*)$/i.test(base)
}

/**
 * 归一化供应商 baseURL（运行时注册 / 获取模型 / 连通性探测共用的唯一实现）。
 *
 * 三种协议对 baseURL 的契约不同，不能混用一个规则：
 * - anthropic：pi-ai 的 anthropic 实现把 baseUrl 直接交给 `@anthropic-ai/sdk`，SDK 固定追加
 *   `/v1/messages`。用户粘贴端到端地址（`.../v1/messages`）、`.../v1` 或裸域名时，必须归一成
 *   「不带协议后缀的前缀」；只剥已知的尾部 `/v1/messages`、`/messages`、`/v1`，**保留反代前缀**
 *   （`https://proxy.example.com/anthropic/v1/messages` → `https://proxy.example.com/anthropic`，
 *   绝不剥成 origin）。
 * - google：pi-ai 的 google 实现强制 `httpOptions.apiVersion = ""`，要求 baseUrl 自带版本路径；
 *   缺版本段时补 `/v1beta`，已带 `/v1beta` / `/v1` 等版本段则不重复补。
 * - openai-compat / ollama：OpenAI 兼容实现直接拼 `/chat/completions`，需要带版本段的根地址；
 *   没有版本段时补 `/v1`（Ollama 也走它的 OpenAI 兼容端点 `/v1`）。
 */
export function normalizeProviderBaseUrl(type: HarnessProviderType, apiBase: string): string {
  const trimmed = trimTrailingSlashes(apiBase)
  if (!trimmed) return ''
  if (type === 'anthropic') {
    return trimmed
      .replace(/\/v1\/messages$/i, '')
      .replace(/\/messages$/i, '')
      .replace(/\/v1$/i, '')
  }
  if (hasHarnessVersionSuffix(trimmed)) return trimmed
  if (type === 'google') return `${trimmed}/v1beta`
  return `${trimmed}/v1`
}

/** 复合键：providerId::modelId（用 :: 避免模型 id 里的 / 冲突） */
export function harnessModelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`
}

export function parseHarnessModelKey(
  key: string
): { providerId: string; modelId: string } | null {
  const raw = (key ?? '').trim()
  const index = raw.indexOf('::')
  if (index <= 0) return null
  const providerId = raw.slice(0, index).trim()
  const modelId = raw.slice(index + 2).trim()
  if (!providerId || !modelId) return null
  return { providerId, modelId }
}

export function defaultHarnessModelKey(config: HarnessConfig): string {
  return harnessModelKey(config.defaultModel.providerId, config.defaultModel.modelId)
}

export function normalizeModelConfig(item: Record<string, unknown>, id: string): HarnessModelConfig {
  // 只保留显式给出的字段：缺省表示「未填」，由 resolveHarnessModel 用默认值兜底，
  // 也让「获取模型只补空缺、不覆盖手写」可以按字段是否存在精确判定。
  const model: HarnessModelConfig = { id }
  const name = asString(item.name)
  if (name) model.name = name
  if (isHarnessReasoningEffort(item.reasoningEffort)) {
    model.reasoningEffort = item.reasoningEffort
  }
  if (typeof item.supportsImages === 'boolean') model.supportsImages = item.supportsImages
  if (typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow)) {
    model.contextWindow = Math.round(
      clampNumber(item.contextWindow, 1_000, 10_000_000, DEFAULT_MODEL_CONTEXT_WINDOW)
    )
  }
  if (typeof item.maxTokens === 'number' && Number.isFinite(item.maxTokens)) {
    model.maxTokens = Math.round(
      clampNumber(item.maxTokens, 1, 1_000_000, DEFAULT_MODEL_MAX_TOKENS)
    )
  }
  if (item.source === 'manual' || item.source === 'fetched') model.source = item.source
  return model
}

function normalizeModels(raw: unknown, fallback: HarnessModelConfig[] = []): HarnessModelConfig[] {
  const models: HarnessModelConfig[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue
      const id = asString(item.id)
      if (!id || seen.has(id)) continue
      models.push(normalizeModelConfig(item, id))
      seen.add(id)
    }
    return models
  }
  return fallback.map((model) => normalizeModelConfig(model as unknown as Record<string, unknown>, model.id))
}

function hostOf(apiBase: string): string {
  try {
    return new URL(apiBase).host
  } catch {
    return ''
  }
}

function deriveProviderName(apiBase: string, fallback = '默认供应商'): string {
  const host = hostOf(apiBase).toLowerCase()
  if (!host) return fallback
  if (host.includes('api.deepseek.com')) return 'DeepSeek'
  if (host.includes('api.openai.com') || host === 'openai.com') return 'OpenAI'
  if (host.includes('anthropic.com')) return 'Anthropic'
  if (host.includes('generativelanguage.googleapis.com') || host.includes('googleapis.com')) {
    return 'Google'
  }
  if (host.includes('openrouter.ai')) return 'OpenRouter'
  if (host.includes('moonshot.cn') || host.includes('moonshot.ai')) return 'Moonshot'
  if (host.includes('bigmodel.cn')) return 'Zhipu'
  if (host.includes('dashscope.aliyuncs.com')) return 'DashScope'
  if (host.includes('siliconflow.cn')) return 'SiliconFlow'
  if (host.includes(':11434') || host.includes('localhost') || host.includes('127.0.0.1')) {
    return 'Ollama'
  }
  return host
}

function firstAvailableRef(
  providers: HarnessProviderConfig[],
  enabledOnly = true
): HarnessDefaultModelRef | null {
  const list = enabledOnly ? providers.filter((p) => p.enabled) : providers
  const ordered = list.length > 0 ? list : providers
  for (const provider of ordered) {
    for (const model of provider.models) {
      if (model.id.trim()) return { providerId: provider.id, modelId: model.id }
    }
  }
  const first = ordered[0] ?? providers[0]
  return first ? { providerId: first.id, modelId: first.models[0]?.id ?? '' } : null
}

/** provider id 只允许字母数字与 ._-（复合键用 :: 分隔，绝不能出现在 id 里） */
export function sanitizeProviderId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'provider'
}

/** 该类型的供应商是否必须配置 API Key（本地 Ollama 不需要） */
export function harnessProviderNeedsApiKey(type: HarnessProviderType): boolean {
  return type !== 'ollama'
}

function normalizeProviders(raw: unknown, fallback: HarnessProviderConfig[]): HarnessProviderConfig[] {
  const source = Array.isArray(raw) ? raw : []
  const normalized: HarnessProviderConfig[] = []
  const seen = new Set<string>()
  let index = 0
  for (const item of source) {
    if (!isRecord(item)) continue
    index += 1
    let id = sanitizeProviderId(asString(item.id) ?? `provider-${index}`)
    if (seen.has(id)) {
      let suffix = 2
      while (seen.has(`${id}-${suffix}`)) suffix += 1
      id = `${id}-${suffix}`
    }
    seen.add(id)
    const apiBase = asString(item.apiBase) ?? ''
    const type = isHarnessProviderType(item.type)
      ? item.type
      : detectHarnessProviderType(apiBase).type
    const provider: HarnessProviderConfig = {
      id,
      name: asString(item.name) ?? id,
      type,
      apiBase,
      apiKey: typeof item.apiKey === 'string' ? item.apiKey : '',
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      showNamePrefix: typeof item.showNamePrefix === 'boolean' ? item.showNamePrefix : false,
      models: normalizeModels(item.models, [])
    }
    if (item.typeManual === true) provider.typeManual = true
    normalized.push(provider)
  }
  if (normalized.length === 0) {
    return fallback.map(cloneProvider)
  }
  return normalized
}

function normalizeDefaultModel(
  raw: unknown,
  providers: HarnessProviderConfig[],
  fallbackRef?: HarnessDefaultModelRef
): HarnessDefaultModelRef {
  // 只要 provider + model 仍然存在就保留用户选定的默认模型（哪怕 provider 暂时被禁用——
  // 运行时 resolveHarnessModel 会回落到可用模型，不静默改写用户的默认选择）
  const exists = (providerId: string, modelId: string): boolean => {
    const provider = providers.find((p) => p.id === providerId)
    if (!provider) return false
    return provider.models.some((model) => model.id === modelId)
  }
  if (isRecord(raw)) {
    const providerId = asString(raw.providerId) ?? ''
    const modelId = asString(raw.modelId) ?? ''
    if (providerId && modelId && exists(providerId, modelId)) {
      return { providerId, modelId }
    }
  }
  if (fallbackRef && exists(fallbackRef.providerId, fallbackRef.modelId)) {
    return { providerId: fallbackRef.providerId, modelId: fallbackRef.modelId }
  }
  return firstAvailableRef(providers, true) ?? firstAvailableRef(providers, false) ?? { providerId: '', modelId: '' }
}

function normalizeV2(raw: Record<string, unknown>, fallback: HarnessConfig): HarnessConfig {
  const providers = Array.isArray(raw.providers) && raw.providers.length > 0
    ? normalizeProviders(raw.providers, fallback.providers)
    : fallback.providers.map(cloneProvider)
  const defaultModel = normalizeDefaultModel(
    raw.defaultModel,
    providers,
    fallback.defaultModel
  )
  return {
    schemaVersion: HARNESS_CONFIG_SCHEMA_VERSION,
    providers,
    defaultModel,
    maxTurns: Math.round(clampNumber(raw.maxTurns, 1, 100, fallback.maxTurns)),
    systemPrompt:
      typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim()
        ? raw.systemPrompt
        : fallback.systemPrompt,
    approvalMode:
      raw.approvalMode === 'auto'
        ? 'auto'
        : raw.approvalMode === 'ask'
          ? 'ask'
          : fallback.approvalMode,
    memory: normalizeHarnessMemoryConfig(raw.memory, fallback.memory)
  }
}

/** 是否是旧版（v1：没有 providers 数组）配置 */
export function isLegacyHarnessConfig(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  return !Array.isArray(raw.providers)
}

/**
 * v1 → v2 迁移：
 * - 旧顶层 apiBase / apiKey / models[] → 一个默认 provider（id: `default`）；
 * - 旧模型级 apiBase / apiKey 若与顶层不同 → 拆成独立 provider（不静默丢数据）；
 * - 旧 `model` → `defaultModel`。
 */
function migrateLegacyHarnessConfig(raw: Record<string, unknown>, fallback: HarnessConfig): HarnessConfig {
  const fallbackProvider = fallback.providers[0]
  const topBase = asString(raw.apiBase) ?? fallbackProvider?.apiBase ?? ''
  // 与模型级 apiKey 同样 trim：否则带首尾空格的顶层 key 会让每个模型都被判定为「不同 key」而各拆一个 provider
  const topKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''

  const defaultProvider: HarnessProviderConfig = {
    id: 'default',
    name: deriveProviderName(topBase, fallbackProvider?.name ?? '默认供应商'),
    type: detectHarnessProviderType(topBase).type,
    apiBase: topBase,
    apiKey: topKey,
    enabled: true,
    showNamePrefix: false,
    models: []
  }

  const extraProviders = new Map<string, HarnessProviderConfig>()
  const legacyModels = Array.isArray(raw.models) ? raw.models : []
  let parsedAny = false
  for (const item of legacyModels) {
    if (!isRecord(item)) continue
    const id = asString(item.id)
    if (!id) continue
    parsedAny = true
    const modelBase = asString(item.apiBase) ?? topBase
    const modelKey = typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : topKey
    const model = normalizeModelConfig(item, id)
    // 旧配置缺省字段的生效值：保持迁移前后行为一致（不静默改档）
    if (!model.reasoningEffort) model.reasoningEffort = 'max'
    if (typeof model.supportsImages !== 'boolean') model.supportsImages = true
    if (typeof model.contextWindow !== 'number') model.contextWindow = DEFAULT_MODEL_CONTEXT_WINDOW
    if (typeof model.maxTokens !== 'number') model.maxTokens = 128_000
    // 旧配置里手写模型默认视为 manual 来源
    if (!model.source) model.source = 'manual'
    if (modelBase === topBase && modelKey === topKey) {
      if (!defaultProvider.models.some((m) => m.id === id)) defaultProvider.models.push(model)
      continue
    }
    const groupKey = `${modelBase}\u0000${modelKey}`
    let provider = extraProviders.get(groupKey)
    if (!provider) {
      const index = extraProviders.size + 1
      provider = {
        id: `legacy-provider-${index}`,
        name: deriveProviderName(modelBase, `旧供应商 ${index}`),
        type: detectHarnessProviderType(modelBase).type,
        apiBase: modelBase,
        apiKey: modelKey,
        enabled: true,
        showNamePrefix: false,
        models: []
      }
      extraProviders.set(groupKey, provider)
    }
    if (!provider.models.some((m) => m.id === id)) provider.models.push(model)
  }

  if (!parsedAny) {
    defaultProvider.models = (fallbackProvider?.models ?? []).map(cloneModel)
  }

  const providers: HarnessProviderConfig[] = [defaultProvider, ...extraProviders.values()]
  const legacyModelName = asString(raw.model)
  let defaultModel: HarnessDefaultModelRef | undefined
  if (legacyModelName) {
    const found = providers.find((p) => p.models.some((m) => m.id === legacyModelName))
    if (found) {
      defaultModel = { providerId: found.id, modelId: legacyModelName }
    } else {
      // 旧 normalizeHarnessConfig 会把不存在的默认模型补进列表，这里保持同样语义
      const added = normalizeModelConfig({}, legacyModelName)
      if (!added.reasoningEffort) added.reasoningEffort = 'max'
      if (typeof added.supportsImages !== 'boolean') added.supportsImages = true
      if (typeof added.maxTokens !== 'number') added.maxTokens = 128_000
      if (!added.source) added.source = 'manual'
      defaultProvider.models.unshift(added)
      defaultModel = { providerId: defaultProvider.id, modelId: legacyModelName }
    }
  } else if (defaultProvider.models.length === 0) {
    const first = extraProviders.values().next().value as HarnessProviderConfig | undefined
    if (first?.models[0]) defaultModel = { providerId: first.id, modelId: first.models[0].id }
  }

  const maxTurnsRaw = typeof raw.maxTurns === 'number' ? raw.maxTurns : undefined
  const systemPromptRaw = typeof raw.systemPrompt === 'string' ? raw.systemPrompt : undefined
  const approvalRaw = typeof raw.approvalMode === 'string' ? raw.approvalMode : undefined

  const migratedRaw: Record<string, unknown> = {
    schemaVersion: HARNESS_CONFIG_SCHEMA_VERSION,
    providers,
    defaultModel: defaultModel ?? fallback.defaultModel,
    maxTurns: maxTurnsRaw ?? fallback.maxTurns,
    systemPrompt: systemPromptRaw ?? fallback.systemPrompt,
    approvalMode: approvalRaw ?? fallback.approvalMode,
    memory: raw.memory
  }
  return normalizeV2(migratedRaw, fallback)
}

/**
 * 归一化配置文件内容：兼容 v1（自动迁移）与 v2；非法字段回落到默认值，数值做范围限制，
 * provider / 模型列表去重，默认模型保证指向可用模型。
 */
export function normalizeHarnessConfig(
  raw: unknown,
  fallback: HarnessConfig = DEFAULT_HARNESS_CONFIG
): HarnessConfig {
  if (isRecord(raw)) {
    if (Array.isArray(raw.providers)) return normalizeV2(raw, fallback)
    return migrateLegacyHarnessConfig(raw, fallback)
  }
  return normalizeV2({}, fallback)
}

/**
 * 按域 patch：未提供的域保持 current 原值。
 *
 * `patch` 来自 IPC（渲染层，运行时不可信）：非法类型（非数组的 providers、非对象的
 * defaultModel / memory 等）一律忽略该字段，绝不能让非法值落进 source 后被 normalize
 * 当成缺省值、把 current 里的同域覆盖回默认配置。
 */
export function applyHarnessConfigPatch(current: HarnessConfig, patch: unknown): HarnessConfig {
  const source: Record<string, unknown> = { ...current }
  if (isRecord(patch)) {
    if (Array.isArray(patch.providers) && patch.providers.some(isRecord)) {
      source.providers = patch.providers
    }
    if (isRecord(patch.defaultModel)) source.defaultModel = patch.defaultModel
    if (typeof patch.maxTurns === 'number' && Number.isFinite(patch.maxTurns)) {
      source.maxTurns = patch.maxTurns
    }
    if (typeof patch.systemPrompt === 'string') source.systemPrompt = patch.systemPrompt
    if (patch.approvalMode === 'ask' || patch.approvalMode === 'auto') {
      source.approvalMode = patch.approvalMode
    }
    if (isRecord(patch.memory)) source.memory = patch.memory
  }
  return normalizeHarnessConfig(source)
}

/** 找到复合键（也兼容旧的纯 model id）对应的 provider / 模型 */
export function findHarnessModel(
  config: HarnessConfig,
  modelKey: string
): { provider: HarnessProviderConfig; model: HarnessModelConfig } | null {
  const raw = (modelKey ?? '').trim()
  if (!raw) return null
  const parsed = parseHarnessModelKey(raw)
  if (parsed) {
    const provider = config.providers.find((p) => p.id === parsed.providerId)
    const model = provider?.models.find((m) => m.id === parsed.modelId)
    if (provider && model) return { provider, model }
    return null
  }
  const preferred = config.providers.find((p) => p.id === config.defaultModel.providerId)
  if (preferred) {
    const model = preferred.models.find((m) => m.id === raw)
    if (model) return { provider: preferred, model }
  }
  for (const provider of config.providers) {
    const model = provider.models.find((m) => m.id === raw)
    if (model) return { provider, model }
  }
  return null
}

/** 默认模型下拉 / 会话头展示名（受供应商前缀开关控制） */
export function harnessModelLabel(
  model: HarnessModelConfig,
  provider?: Pick<HarnessProviderConfig, 'name' | 'showNamePrefix'>
): string {
  const name = model.name?.trim()
  const base = name && name !== model.id ? name : model.id
  if (provider?.showNamePrefix && provider.name?.trim()) {
    return `${provider.name.trim()} · ${base}`
  }
  return base
}

/** 模型提供商：优先取 id 的 `provider/model` 前缀，其次取 apiBase 的 host（兼容旧调用） */
export function harnessModelProvider(model: HarnessModelConfig): string {
  const slash = model.id.indexOf('/')
  if (slash > 0) return model.id.slice(0, slash)
  return ''
}

function toResolved(
  provider: HarnessProviderConfig,
  model: HarnessModelConfig
): ResolvedHarnessModel {
  return {
    key: harnessModelKey(provider.id, model.id),
    id: model.id,
    label: harnessModelLabel(model, provider),
    providerId: provider.id,
    providerName: provider.name,
    providerType: provider.type,
    provider: provider.name,
    showNamePrefix: provider.showNamePrefix,
    apiBase: provider.apiBase,
    apiKey: provider.apiKey,
    reasoningEffort: normalizeHarnessReasoningEffort(model.reasoningEffort),
    supportsImages:
      typeof model.supportsImages === 'boolean'
        ? model.supportsImages
        : DEFAULT_MODEL_SUPPORTS_IMAGES,
    contextWindow: Math.round(
      clampNumber(model.contextWindow, 1_000, 10_000_000, DEFAULT_MODEL_CONTEXT_WINDOW)
    ),
    maxTokens: Math.round(clampNumber(model.maxTokens, 1, 1_000_000, DEFAULT_MODEL_MAX_TOKENS))
  }
}

/**
 * 解析某个模型实际要用的供应商 / 地址 / 密钥与采样参数。
 *
 * modelKey 接受复合键 `providerId::modelId`（也兼容旧的纯 model id）。
 * 显式模型不可用（被删 / 所在供应商禁用）时回落到默认模型，再回落第一个可用模型。
 */
export function resolveHarnessModel(
  config: HarnessConfig,
  modelKey: string
): ResolvedHarnessModel {
  const requested = findHarnessModel(config, modelKey)
  let target = requested && requested.provider.enabled ? requested : null
  if (!target) {
    const fallback = findHarnessModel(config, defaultHarnessModelKey(config))
    if (fallback && fallback.provider.enabled) target = fallback
  }
  if (!target) {
    for (const provider of config.providers) {
      if (!provider.enabled) continue
      if (provider.models[0]) {
        target = { provider, model: provider.models[0] }
        break
      }
    }
  }
  if (!target) target = requested
  if (!target) {
    const provider = config.providers[0]
    const model = provider?.models[0]
    if (provider && model) target = { provider, model }
  }
  if (target) return toResolved(target.provider, target.model)

  // 没有任何 provider / 模型时的空壳（避免调用方崩溃）
  return {
    key: '',
    id: (modelKey ?? '').trim(),
    label: (modelKey ?? '').trim(),
    providerId: '',
    providerName: '',
    providerType: 'openai-compat',
    provider: '',
    showNamePrefix: false,
    apiBase: '',
    apiKey: '',
    reasoningEffort: DEFAULT_HARNESS_REASONING_EFFORT,
    supportsImages: DEFAULT_MODEL_SUPPORTS_IMAGES,
    contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MODEL_MAX_TOKENS
  }
}

export function activeHarnessEnvOverrides(env: Record<string, string | undefined> = {}): string[] {
  return HARNESS_ENV_OVERRIDE_KEYS.filter((key) => Boolean(env[key]?.trim()))
}

function envTargetProviderId(
  config: HarnessConfig,
  env: Record<string, string | undefined>
): string {
  const model = env[HARNESS_MODEL_ENV]?.trim()
  if (model) {
    const parsed = parseHarnessModelKey(model)
    if (parsed && config.providers.some((p) => p.id === parsed.providerId)) {
      return parsed.providerId
    }
    const found = findHarnessModel(config, model)
    if (found) return found.provider.id
  }
  const defProvider = config.providers.find((p) => p.id === config.defaultModel.providerId)
  if (defProvider) return defProvider.id
  return config.providers.find((p) => p.enabled)?.id ?? config.providers[0]?.id ?? ''
}

/**
 * 应用字段级环境变量覆盖（主进程与 agent 进程唯一一份实现）。
 *
 * 覆盖作用在默认模型所在的 provider 上（MIR_HARNESS_MODEL 显式指定 provider 时取该 provider）。
 */
export function applyHarnessEnvOverrides(
  config: HarnessConfig,
  env: Record<string, string | undefined> = {}
): HarnessConfig {
  const next = cloneConfig(config)
  const targetId = envTargetProviderId(next, env)
  let target = next.providers.find((p) => p.id === targetId)

  const model = env[HARNESS_MODEL_ENV]?.trim()
  if (model) {
    const parsed = parseHarnessModelKey(model)
    const existing = parsed
      ? next.providers.find(
          (p) => p.id === parsed.providerId && p.models.some((m) => m.id === parsed.modelId)
        )
      : next.providers.find((p) => p.models.some((m) => m.id === model))
    if (existing) {
      const normalized = parsed?.modelId ?? model
      next.defaultModel = { providerId: existing.id, modelId: normalized }
      target = existing
    } else {
      if (!target) {
        target = {
          id: 'default',
          name: '默认供应商',
          type: 'openai-compat',
          apiBase: '',
          apiKey: '',
          enabled: true,
          showNamePrefix: false,
          models: []
        }
        next.providers.unshift(target)
      }
      const newModelId = parsed?.modelId ?? model
      const newProviderId = parsed?.providerId ?? target.id
      let provider = next.providers.find((p) => p.id === newProviderId)
      if (!provider) {
        provider = target
      }
      if (!provider.models.some((m) => m.id === newModelId)) {
        provider.models.unshift(normalizeModelConfig({}, newModelId))
      }
      next.defaultModel = { providerId: provider.id, modelId: newModelId }
      target = provider
    }
  }

  if (!target) return next
  const apiBase = env[HARNESS_API_BASE_ENV]?.trim()
  if (apiBase) target.apiBase = apiBase
  const apiKey = env[HARNESS_API_KEY_ENV]?.trim()
  if (apiKey) target.apiKey = apiKey
  return next
}

/** 环境变量覆盖实际作用的 provider id（没有覆盖时返回 undefined） */
export function harnessEnvOverrideProviderId(
  config: HarnessConfig,
  env: Record<string, string | undefined> = {}
): string | undefined {
  if (activeHarnessEnvOverrides(env).length === 0) return undefined
  const id = envTargetProviderId(config, env)
  return id || undefined
}
