/**
 * MIR Harness 配置「草稿层」（schemaVersion 2：多供应商 + 复合键默认模型）。
 *
 * 为什么单独成文件：
 * 1. 设置页是「侧栏供应商列表 + 中间详情」，同一个草稿要同时驱动左侧列表、右侧详情、
 *    顶部默认模型下拉与保存载荷，逻辑必须集中，不能散在模板里；
 * 2. 这些转换语义（数值钳制 / 去重 / 协议自动检测 / 获取模型只补空缺 / 手写字段保护）
 *    是**用户配置不被静默改写**的唯一保障，抽成纯函数后可以逐条断言。
 *
 * 纯数据 + 纯函数，不碰 Vue / IPC，读写仍走 `acpGetHarnessConfig` / `acpPatchHarnessConfig`。
 */
import {
  DEFAULT_HARNESS_MEMORY_CONFIG,
  DEFAULT_HARNESS_REASONING_EFFORT,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_MODEL_SUPPORTS_IMAGES,
  HARNESS_REASONING_EFFORTS,
  detectHarnessProviderType,
  harnessModelKey,
  harnessModelLabel,
  normalizeHarnessMemoryConfig,
  normalizeHarnessProviderType,
  normalizeHarnessReasoningEffort,
  parseHarnessModelKey
} from '@shared/harness'
import type {
  HarnessApprovalMode,
  HarnessConfig,
  HarnessDefaultModelRef,
  HarnessMemoryConfig,
  HarnessModelConfig,
  HarnessModelSource,
  HarnessProviderConfig,
  HarnessProviderType,
  HarnessReasoningEffort
} from '@shared/harness'
import { mergeHarnessModels, type DiscoveredHarnessModel } from '@shared/harnessModels'

/* -------------------------------------------------------------------------- */
/* 草稿类型                                                                    */
/* -------------------------------------------------------------------------- */

/** 逐字段「用户已填」标记：决定保存时写哪些字段、以及「获取模型」时哪些字段不可覆盖 */
export interface ModelManualFlags {
  name: boolean
  effort: boolean
  contextWindow: boolean
  maxTokens: boolean
  supportsImages: boolean
}

/** 单条模型草稿行：数值类字段保持 string，空输入就保持空（不要偷偷变成 0 / NaN）。 */
export interface ModelRowDraft {
  /** 仅前端使用的稳定 key（列表渲染 / 选中态），不写进配置。 */
  uid: string
  /** 上一次提交的 id：改名时用它判断「默认模型是不是这一条」。 */
  previousId: string
  id: string
  name: string
  reasoningEffort: HarnessReasoningEffort
  supportsImages: boolean
  contextWindow: string
  maxTokens: string
  source: HarnessModelSource
  manual: ModelManualFlags
}

/** 单个供应商草稿 */
export interface ProviderDraft {
  uid: string
  id: string
  name: string
  type: HarnessProviderType
  /** 用户手动改过类型：自动检测不再覆盖（点「检测协议」恢复自动） */
  typeManual: boolean
  apiBase: string
  apiKey: string
  enabled: boolean
  showNamePrefix: boolean
  models: ModelRowDraft[]
}

export interface HarnessDraft {
  providers: ProviderDraft[]
  /** 默认模型复合键 providerId::modelId */
  defaultModelKey: string
  maxTurns: number | null
  systemPrompt: string
  approvalMode: HarnessApprovalMode
  /**
   * 记忆分层额度（`~/.mir-harness/config.json` 的 `memory` 字段）。
   * 本页没有对应输入框，保存走按域 patch 时不会带上它（不会覆盖「设置 → 记忆」里改过的值）。
   */
  memory: HarnessMemoryConfig
}

/* -------------------------------------------------------------------------- */
/* 数值钳制                                                                    */
/* -------------------------------------------------------------------------- */

export type NumericKey = 'maxTurns'
export type ModelNumericKey = 'contextWindow' | 'maxTokens'

export const NUMERIC_LIMITS: Record<NumericKey, { min: number; max: number; integer: boolean }> = {
  maxTurns: { min: 1, max: 100, integer: true }
}

export const MODEL_NUMERIC_LIMITS: Record<
  ModelNumericKey,
  { min: number; max: number; fallback: number }
> = {
  contextWindow: { min: 1_000, max: 10_000_000, fallback: DEFAULT_MODEL_CONTEXT_WINDOW },
  maxTokens: { min: 1, max: 1_000_000, fallback: DEFAULT_MODEL_MAX_TOKENS }
}

/** `maxTurns` 钳制到 1–100；空 / 非法值回落 `fallback`（默认取快照里的 defaults）。 */
export function clampMaxTurns(raw: unknown, fallback: number): number {
  const limits = NUMERIC_LIMITS.maxTurns
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN
  if (!Number.isFinite(value)) return fallback
  const clamped = Math.min(limits.max, Math.max(limits.min, value))
  return limits.integer ? Math.round(clamped) : Math.round(clamped * 10) / 10
}

/** 模型数字项钳制：contextWindow 1e3–1e7、maxTokens 1–1e6；空 / 非法值回落默认值。 */
export function clampModelNumber(key: ModelNumericKey, raw: unknown): number {
  const limits = MODEL_NUMERIC_LIMITS[key]
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN
  if (!Number.isFinite(value)) return limits.fallback
  return Math.round(Math.min(limits.max, Math.max(limits.min, value)))
}

/** 把数字格式化成 1M / 384k 之类的短标签（界面辅助显示） */
export function formatTokenShort(n: number | string | null | undefined): string {
  if (n === null || n === undefined || n === '') return ''
  const value = Number(n)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
  if (value >= 1_000) {
    if (value % 1024 === 0) return `${value / 1024}k`
    return `${Math.round(value / 1000)}k`
  }
  return String(value)
}

/* -------------------------------------------------------------------------- */
/* 行 / 草稿构造                                                               */
/* -------------------------------------------------------------------------- */

let uidSeq = 0

/** 生成列表渲染用的稳定 key（不参与序列化）。 */
export function nextDraftUid(prefix: string): string {
  uidSeq += 1
  return `${prefix}-${uidSeq}`
}

function emptyManual(): ModelManualFlags {
  return { name: false, effort: false, contextWindow: false, maxTokens: false, supportsImages: false }
}

/** 新建一条空白模型草稿行 */
export function newModelRow(model: { id?: string; name?: string } = {}): ModelRowDraft {
  const id = model.id ?? ''
  return {
    uid: nextDraftUid('mrow'),
    previousId: id,
    id,
    name: model.name ?? '',
    reasoningEffort: DEFAULT_HARNESS_REASONING_EFFORT,
    supportsImages: DEFAULT_MODEL_SUPPORTS_IMAGES,
    contextWindow: '',
    maxTokens: '',
    source: 'manual',
    manual: emptyManual()
  }
}

/** 新建一个供应商草稿（id 保证不与已有重复） */
export function newProviderDraft(existingIds: string[]): ProviderDraft {
  const used = new Set(existingIds)
  let index = existingIds.length + 1
  let id = `provider-${index}`
  while (used.has(id)) {
    index += 1
    id = `provider-${index}`
  }
  return {
    uid: nextDraftUid('prov'),
    id,
    name: '',
    type: 'openai-compat',
    typeManual: false,
    apiBase: '',
    apiKey: '',
    enabled: true,
    showNamePrefix: false,
    models: [newModelRow()]
  }
}

function toModelRow(model: HarnessModelConfig): ModelRowDraft {
  const hasCtx = typeof model.contextWindow === 'number'
  const hasOut = typeof model.maxTokens === 'number'
  return {
    uid: nextDraftUid('mrow'),
    previousId: model.id,
    id: model.id,
    name: model.name ?? '',
    reasoningEffort: normalizeHarnessReasoningEffort(model.reasoningEffort),
    supportsImages:
      typeof model.supportsImages === 'boolean' ? model.supportsImages : DEFAULT_MODEL_SUPPORTS_IMAGES,
    contextWindow: hasCtx ? String(model.contextWindow) : '',
    maxTokens: hasOut ? String(model.maxTokens) : '',
    source: model.source ?? 'manual',
    manual: {
      name: Boolean(model.name && model.name.trim()),
      effort: model.reasoningEffort !== undefined,
      contextWindow: hasCtx,
      maxTokens: hasOut,
      supportsImages: typeof model.supportsImages === 'boolean'
    }
  }
}

/** `HarnessConfig` → 草稿 */
export function toHarnessDraft(config: HarnessConfig): HarnessDraft {
  const providers: ProviderDraft[] = config.providers.map((provider) => ({
    uid: nextDraftUid('prov'),
    id: provider.id,
    name: provider.name,
    type: provider.type,
    typeManual: provider.typeManual === true,
    apiBase: provider.apiBase,
    apiKey: provider.apiKey,
    enabled: provider.enabled,
    showNamePrefix: provider.showNamePrefix,
    models: provider.models.map(toModelRow)
  }))
  return {
    providers,
    defaultModelKey: harnessModelKey(config.defaultModel.providerId, config.defaultModel.modelId),
    maxTurns: config.maxTurns,
    systemPrompt: config.systemPrompt,
    approvalMode: config.approvalMode,
    memory: normalizeHarnessMemoryConfig(config.memory, DEFAULT_HARNESS_MEMORY_CONFIG)
  }
}

/* -------------------------------------------------------------------------- */
/* 草稿 → 配置                                                                 */
/* -------------------------------------------------------------------------- */

function modelRowToConfig(row: ModelRowDraft): HarnessModelConfig | null {
  const id = row.id.trim()
  if (!id) return null
  const model: HarnessModelConfig = { id }
  const name = row.name.trim()
  if (name) model.name = name
  if (row.manual.effort) {
    model.reasoningEffort = HARNESS_REASONING_EFFORTS.includes(row.reasoningEffort)
      ? row.reasoningEffort
      : DEFAULT_HARNESS_REASONING_EFFORT
  }
  if (row.contextWindow.trim()) model.contextWindow = clampModelNumber('contextWindow', row.contextWindow)
  if (row.maxTokens.trim()) model.maxTokens = clampModelNumber('maxTokens', row.maxTokens)
  if (row.manual.supportsImages) model.supportsImages = row.supportsImages
  model.source = row.source === 'fetched' ? 'fetched' : 'manual'
  return model
}

function providerDraftToConfig(provider: ProviderDraft, index: number): HarnessProviderConfig {
  const models: HarnessModelConfig[] = []
  const seen = new Set<string>()
  for (const row of provider.models) {
    const model = modelRowToConfig(row)
    if (!model || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  const id = provider.id.trim() || `provider-${index + 1}`
  const config: HarnessProviderConfig = {
    id,
    name: provider.name.trim() || id,
    type: provider.type,
    apiBase: provider.apiBase.trim(),
    apiKey: provider.apiKey.trim(),
    enabled: provider.enabled,
    showNamePrefix: provider.showNamePrefix,
    models
  }
  if (provider.typeManual) config.typeManual = true
  return config
}

function firstAvailableModelRef(providers: HarnessProviderConfig[]): HarnessDefaultModelRef {
  const ordered = [...providers.filter((p) => p.enabled), ...providers.filter((p) => !p.enabled)]
  for (const provider of ordered) {
    for (const model of provider.models) {
      if (model.id.trim()) return { providerId: provider.id, modelId: model.id }
    }
  }
  return { providerId: '', modelId: '' }
}

/**
 * 草稿 → 保存载荷（按域 patch）：
 * - providers：去重 / 去空 id / 手写字段保留；
 * - defaultModel：复合键解析到 provider + model，失效时回落到第一个可用模型；
 * - 不包含 memory（本页不编辑记忆额度，patch 不携带它就不会覆盖）。
 */
export function toHarnessPatch(source: HarnessDraft, defaults: HarnessConfig): {
  providers: HarnessProviderConfig[]
  defaultModel: HarnessDefaultModelRef
  maxTurns: number
  systemPrompt: string
  approvalMode: HarnessApprovalMode
} {
  let providers = source.providers.map((provider, index) => providerDraftToConfig(provider, index))
  if (providers.length === 0) {
    providers = defaults.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model }))
    }))
  }
  // 供应商 id 去重（重复时补后缀，避免复合键撞车）
  const seen = new Set<string>()
  for (const provider of providers) {
    let id = provider.id
    let suffix = 2
    while (seen.has(id)) {
      id = `${provider.id}-${suffix}`
      suffix += 1
    }
    provider.id = id
    seen.add(id)
  }

  const parsed = parseHarnessModelKey(source.defaultModelKey)
  let defaultModel: HarnessDefaultModelRef | null = null
  if (parsed) {
    const provider = providers.find((p) => p.id === parsed.providerId)
    if (provider && provider.models.some((model) => model.id === parsed.modelId)) {
      defaultModel = { providerId: provider.id, modelId: parsed.modelId }
    }
  }
  if (!defaultModel) defaultModel = firstAvailableModelRef(providers)

  return {
    providers,
    defaultModel,
    maxTurns: clampMaxTurns(source.maxTurns, defaults.maxTurns),
    systemPrompt: source.systemPrompt,
    approvalMode: source.approvalMode
  }
}

/** 保存前把草稿里的数字项就地归一 */
export function normalizeDraftNumbers(draft: HarnessDraft, defaults: HarnessConfig): void {
  draft.maxTurns = clampMaxTurns(draft.maxTurns, defaults.maxTurns)
  for (const provider of draft.providers) {
    for (const row of provider.models) {
      if (row.contextWindow.trim()) row.contextWindow = String(clampModelNumber('contextWindow', row.contextWindow))
      if (row.maxTokens.trim()) row.maxTokens = String(clampModelNumber('maxTokens', row.maxTokens))
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 默认模型下拉（按供应商分组，值为复合键）                                     */
/* -------------------------------------------------------------------------- */

export interface DefaultModelGroup {
  providerId: string
  label: string
  options: Array<{ value: string; label: string }>
}

/** 模型在下拉 / 会话头里的展示名（受供应商「模型显示名带前缀」开关控制） */
export function draftModelLabel(model: ModelRowDraft, provider: ProviderDraft): string {
  const base = model.name.trim() || model.id.trim() || '—'
  if (provider.showNamePrefix && provider.name.trim()) {
    return `${provider.name.trim()} · ${base}`
  }
  if (model.id.trim() && model.name.trim() && model.name.trim() !== model.id.trim()) {
    return `${base} · ${model.id.trim()}`
  }
  return base
}

/** 默认模型分组下拉选项：optgroup 按供应商，value = providerId::modelId */
export function defaultModelGroups(draft: HarnessDraft): DefaultModelGroup[] {
  const groups: DefaultModelGroup[] = []
  for (const provider of draft.providers) {
    const options: Array<{ value: string; label: string }> = []
    const seen = new Set<string>()
    for (const model of provider.models) {
      const id = model.id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({ value: harnessModelKey(provider.id, id), label: draftModelLabel(model, provider) })
    }
    groups.push({
      providerId: provider.id,
      label: provider.name.trim() || provider.id || '未命名供应商',
      options
    })
  }
  return groups
}

/** 当前默认模型在草稿里是否有效（找不到时界面仍显示原值，保存时回落） */
export function hasDefaultModel(draft: HarnessDraft, key: string): boolean {
  const parsed = parseHarnessModelKey(key)
  if (!parsed) return false
  const provider = draft.providers.find((p) => p.id === parsed.providerId)
  return Boolean(provider && provider.models.some((m) => m.id.trim() === parsed.modelId))
}

/* -------------------------------------------------------------------------- */
/* 协议自动检测                                                                */
/* -------------------------------------------------------------------------- */

export interface ProtocolDetectFeedback {
  text: string
  tone: 'ok' | 'warn' | ''
}

/**
 * baseURL 自适应协议检测：
 * - 用户手动改过类型（typeManual）时**不覆盖**，只提示检测结果；
 * - force=true（点「检测协议」）会恢复自动并覆盖。
 */
export function detectProviderProtocol(
  provider: ProviderDraft,
  force = false
): ProtocolDetectFeedback {
  const res = detectHarnessProviderType(provider.apiBase)
  const basis = `依据：${res.reason}${res.guessed ? '，猜测' : ''}`
  if (provider.typeManual && !force) {
    return {
      text: `检测为 ${res.type}（${basis}）；已手动指定 ${provider.type}，未覆盖`,
      tone: 'warn'
    }
  }
  if (force && provider.typeManual) provider.typeManual = false
  provider.type = res.type
  return { text: `检测为 ${res.type}（${basis}）`, tone: res.guessed ? '' : 'ok' }
}

/** 手动改类型：记为手动指定，自动检测不再覆盖 */
export function markProviderTypeManual(provider: ProviderDraft, type: HarnessProviderType): void {
  provider.type = normalizeHarnessProviderType(type, provider.apiBase)
  provider.typeManual = true
}

/* -------------------------------------------------------------------------- */
/* 获取模型：只补空缺、不覆盖手写                                               */
/* -------------------------------------------------------------------------- */

export interface MergeFetchedStats {
  added: number
  preserved: number
  overwritten: number
}

function rowToMergeable(row: ModelRowDraft): HarnessModelConfig {
  const model: HarnessModelConfig = { id: row.id.trim() }
  if (row.name.trim()) model.name = row.name.trim()
  if (row.manual.effort) model.reasoningEffort = row.reasoningEffort
  if (row.contextWindow.trim()) model.contextWindow = clampModelNumber('contextWindow', row.contextWindow)
  if (row.maxTokens.trim()) model.maxTokens = clampModelNumber('maxTokens', row.maxTokens)
  if (row.manual.supportsImages) model.supportsImages = row.supportsImages
  model.source = row.source
  return model
}

/**
 * 把「获取模型」结果合并进某个供应商的模型列表：
 * - 同 id：保留用户已填的展示名 / 推理强度 / 上下文 / 输出 / 图片开关，只补空缺字段；
 * - 新 id：按已知模型表补全（表里没有则留空走兜底 1M / 384k），追加并标来源 fetched；
 * - 返回 `{ added, preserved, overwritten }` 统计（overwritten 恒为 0）。
 */
export function mergeFetchedIntoProvider(
  provider: ProviderDraft,
  fetched: DiscoveredHarnessModel[]
): MergeFetchedStats {
  // 归一比较（去 `models/` 前缀）：手写 `models/xxx` 与上游 `xxx` 视为同一个模型，不重复出行
  const modelRowKey = (raw: string): string => raw.trim().replace(/^models\//, '')
  const existingRows = provider.models.filter((row) => row.id.trim())
  const existingModels = existingRows.map(rowToMergeable)
  const merged = mergeHarnessModels(existingModels, fetched)
  const rowById = new Map(existingRows.map((row) => [modelRowKey(row.id), row]))
  const nextRows: ModelRowDraft[] = []
  const seen = new Set<string>()

  for (const model of merged.models) {
    const id = model.id.trim()
    const key = modelRowKey(id)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const row = rowById.get(key)
    if (row) {
      // 只补空缺字段：用户已填（manual 或已有值）的一律保留
      if (!row.name.trim() && model.name) row.name = model.name
      if (!row.manual.effort && model.reasoningEffort) {
        row.reasoningEffort = normalizeHarnessReasoningEffort(model.reasoningEffort)
      }
      if (!row.contextWindow.trim() && typeof model.contextWindow === 'number') {
        row.contextWindow = String(model.contextWindow)
      }
      if (!row.maxTokens.trim() && typeof model.maxTokens === 'number') {
        row.maxTokens = String(model.maxTokens)
      }
      if (!row.manual.supportsImages && typeof model.supportsImages === 'boolean') {
        row.supportsImages = model.supportsImages
      }
      row.source = 'fetched'
      nextRows.push(row)
      continue
    }
    nextRows.push({
      uid: nextDraftUid('mrow'),
      previousId: id,
      id,
      name: model.name ?? '',
      reasoningEffort: normalizeHarnessReasoningEffort(model.reasoningEffort),
      supportsImages:
        typeof model.supportsImages === 'boolean' ? model.supportsImages : DEFAULT_MODEL_SUPPORTS_IMAGES,
      contextWindow: typeof model.contextWindow === 'number' ? String(model.contextWindow) : '',
      maxTokens: typeof model.maxTokens === 'number' ? String(model.maxTokens) : '',
      source: 'fetched',
      manual: {
        name: Boolean(model.name),
        effort: Boolean(model.reasoningEffort),
        contextWindow: typeof model.contextWindow === 'number',
        maxTokens: typeof model.maxTokens === 'number',
        supportsImages: typeof model.supportsImages === 'boolean'
      }
    })
  }

  // 保留未被上游覆盖的其余手写行（例如空 id 行之外的手写模型）
  for (const row of provider.models) {
    if (!row.id.trim() || seen.has(modelRowKey(row.id))) continue
    nextRows.push(row)
  }

  provider.models = nextRows
  return merged.stats
}

/** 从供应商草稿里移除一条模型行（按 uid 定位） */
export function removeModelFromProvider(provider: ProviderDraft, uid: string): void {
  const index = provider.models.findIndex((row) => row.uid === uid)
  if (index < 0) return
  provider.models.splice(index, 1)
}

/** 脏检测签名：用「即将写盘的 patch」做签名 */
export function draftSignature(draft: HarnessDraft, defaults: HarnessConfig): string {
  return JSON.stringify(toHarnessPatch(draft, defaults))
}

/** 从 draft 里按复合键找模型行（找不到返回 null） */
export function findDraftModel(
  draft: HarnessDraft,
  key: string
): { provider: ProviderDraft; model: ModelRowDraft } | null {
  const parsed = parseHarnessModelKey(key)
  if (!parsed) return null
  const provider = draft.providers.find((p) => p.id === parsed.providerId)
  const model = provider?.models.find((m) => m.id.trim() === parsed.modelId)
  if (provider && model) return { provider, model }
  return null
}

/** 展示名（草稿侧，用于概览 / 列表摘要） */
export function draftModelDisplayName(draft: HarnessDraft): string {
  const found = findDraftModel(draft, draft.defaultModelKey)
  if (!found) return ''
  return draftModelLabel(found.model, found.provider)
}

/** 统一导出：配置侧 label（与 agent / 会话头一致） */
export function configModelLabel(config: HarnessConfig): string {
  const provider = config.providers.find((p) => p.id === config.defaultModel.providerId)
  const model = provider?.models.find((m) => m.id === config.defaultModel.modelId)
  if (!provider || !model) return ''
  return harnessModelLabel(model, provider)
}
