/**
 * Pi Coding Agent 内核适配器（@earendil-works/pi-coding-agent）：
 *
 * 将 `AgentSession` 封装为 MIR Harness 的底层执行引擎，采用 Pi SDK 默认工具与扩展配置，
 * 同时无缝桥接：
 * - `~/.mir-harness/config.json`（以及 `~/.pi/agent/` 原生认证与模型）
 * - `src/agent/mcp.ts` 注入的 MCP 工具（含 `mir-ide` 控制桥）
 * - ACP 权限审批（拦截 `write` / `edit` / `bash`）与流式事件映射
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ToolDefinition
} from '@earendil-works/pi-coding-agent'
import type { ImageContent } from '@earendil-works/pi-ai/compat'
import type { AcpStepMetrics } from '../shared/acp'
import type {
  HarnessConfig,
  HarnessProviderType,
  HarnessReasoningEffort,
  ResolvedHarnessModel
} from '../shared/harness'
import { harnessModelKey, normalizeProviderBaseUrl, resolveHarnessModel } from '../shared/harness'
import { resolveBundledBashFromEnv } from '../shared/shellPaths'
import type { SessionMcpRegistry } from './mcp'
import { loadPluginSkillPaths } from './pluginContext'
import { createHostTools, remoteSessionPromptSection } from './hostTools'
import { injectCallerSessionId } from './historyArgs'
import { createHandoffTool, type HandoffToolOptions } from './handoffTool'
import { createRemoteGrepToolDefinition } from './remoteGrep'
import { createRemoteOperations, type RemoteExecRegistry, type RemoteRpc } from './remoteOps'
import type { ChatImage, ChatMessage } from './types'

type PiModule = typeof import('@earendil-works/pi-coding-agent')

/** ModelRuntime 实例类型：构造函数是私有的，只能从工厂函数推 */
type PiModelRuntime = Awaited<ReturnType<PiModule['ModelRuntime']['create']>>
/** 内核里的模型对象（AgentSession.model 的非空形态） */
type PiModel = NonNullable<AgentSession['model']>
/** SessionManager.inMemory 接受的预置 entry（含 session header） */
type PiFileEntry = NonNullable<Parameters<PiModule['SessionManager']['inMemory']>[2]>[number]

let cachedPi: PiModule | null = null

function pickExportTarget(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return undefined
  const record = entry as Record<string, unknown>
  return (
    pickExportTarget(record.import) ??
    pickExportTarget(record.node) ??
    pickExportTarget(record.default)
  )
}

/**
 * Node ESM `import()` ignores `NODE_PATH`. When `agent/index.js` runs from a
 * hot-update directory outside `app.asar`, resolve the ESM entry via `NODE_PATH`
 * (which points to `app.asar/node_modules`) and import its `file://` URL.
 */
function resolveEsmEntryFromNodePath(pkgName: string): string | null {
  const rawNodePath = process.env.NODE_PATH
  if (!rawNodePath) return null

  const parts = rawNodePath.split(path.delimiter).filter(Boolean)
  const pkgSegments = pkgName.split('/')

  for (const baseDir of parts) {
    const pkgDir = path.join(baseDir, ...pkgSegments)
    const pkgJsonPath = path.join(pkgDir, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        main?: string
        module?: string
        exports?: Record<string, unknown> | string
      }
      const rootExport =
        pkg.exports && typeof pkg.exports === 'object' && '.' in pkg.exports
          ? pkg.exports['.']
          : pkg.exports
      const entryRel = pickExportTarget(rootExport) || pkg.module || pkg.main || 'index.js'
      const entryPath = path.resolve(pkgDir, entryRel)
      if (fs.existsSync(entryPath)) {
        return pathToFileURL(entryPath).href
      }
    } catch {
      // Ignore malformed package.json and continue searching NODE_PATH
    }
  }

  return null
}

async function loadPi(): Promise<PiModule> {
  if (!cachedPi) {
    const dynamicImport = new Function('m', 'return import(m)') as (m: string) => Promise<PiModule>
    try {
      cachedPi = await dynamicImport('@earendil-works/pi-coding-agent')
    } catch (err) {
      const resolvedUrl = resolveEsmEntryFromNodePath('@earendil-works/pi-coding-agent')
      if (!resolvedUrl) throw err
      cachedPi = await dynamicImport(resolvedUrl)
    }
  }
  return cachedPi
}

/** L2 跨分钟阶梯退避序列（ms）：30s -> 60s -> 2min -> 5min */
export const L2_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const

export interface PiRetryState {
  attempt: number
  maxAttempts: number
  delayMs: number
  nextRetryAt: number
  error: string
}

/**
 * 可恢复模型调用错误分级：
 * - 先拦截不可恢复错误（400/401/403/404/invalid_api_key/context_length/maximum context/aborted）；
 * - 再匹配瞬态网络/网关/限流/超时/空响应等可恢复错误。
 */
export function isRetryableLlmError(msg: string): boolean {
  const text = (msg ?? '').trim()
  if (!text) return false

  // 不可恢复：认证、参数错误、上下文超限、用户主动取消
  if (
    /\b(400|401|403|404)\b/.test(text) ||
    /invalid_api_key|incorrect api key|authentication_error|unauthorized|forbidden/i.test(text) ||
    /context_length|maximum context|context window|max_tokens|too many tokens|request too large/i.test(text) ||
    /\baborted\b|cancelled by user|用户拒绝/i.test(text)
  ) {
    return false
  }

  // 可恢复：瞬态 HTTP 5xx / 429、网络断连、超时、限流、过载、空响应
  return (
    /\b(429|500|502|503|504)\b/.test(text) ||
    /502\s*Bad\s*Gateway|Bad\s*Gateway|Service\s*Unavailable|Gateway\s*Timeout/i.test(text) ||
    /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|network|socket hang up|premature close|terminated|rate\s*limit|too many requests|overloaded|timeout|timed out|空响应|empty response/i.test(
      text
    )
  )
}

export interface PiStepUsageEvent {
  inputTokens: number
  outputTokens: number
  contextTokens: number
  step: AcpStepMetrics
}

export interface ComputeStepMetricsInput {
  usage: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    reasoning?: number
    totalTokens?: number
  }
  msgTimestamp?: number
  msgDurationMs?: number
  activeStepStartedAt: number
  activeStepFirstTokenAt: number
  nowMs?: number
  kernelContextTokens?: number
  contextWindow: number
  genIndex: number
  turnStepIndex: number
}

export function computeStepMetrics(input: ComputeStepMetricsInput): {
  inputTokens: number
  outputTokens: number
  contextTokens: number
  step: AcpStepMetrics
} {
  const uncachedInputTokens = Math.max(0, Math.round(input.usage.input ?? 0))
  const cacheReadTokens = Math.max(0, Math.round(input.usage.cacheRead ?? 0))
  const cacheWriteTokens = Math.max(0, Math.round(input.usage.cacheWrite ?? 0))
  const totalInput = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  const outputTokens = Math.max(0, Math.round(input.usage.output ?? 0))
  const hasReasoningField =
    typeof input.usage.reasoning === 'number' && Number.isFinite(input.usage.reasoning)
  const thinkingTokens = hasReasoningField ? Math.max(0, Math.round(input.usage.reasoning!)) : undefined
  const textOrToolTokens =
    thinkingTokens !== undefined ? Math.max(0, outputTokens - thinkingTokens) : undefined

  const singleTurnTotal = Math.max(0, Math.round(input.usage.totalTokens ?? totalInput + outputTokens))
  const kernelTokens =
    typeof input.kernelContextTokens === 'number' && Number.isFinite(input.kernelContextTokens) && input.kernelContextTokens > 0
      ? Math.round(input.kernelContextTokens)
      : 0
  const contextTokens = kernelTokens > 0 ? kernelTokens : singleTurnTotal

  const nowMs = input.nowMs ?? Date.now()
  const startedAt =
    input.activeStepStartedAt > 0
      ? input.activeStepStartedAt
      : typeof input.msgTimestamp === 'number' && Number.isFinite(input.msgTimestamp) && input.msgTimestamp > 0
        ? input.msgTimestamp
        : nowMs
  const durationMs =
    typeof input.msgDurationMs === 'number' && Number.isFinite(input.msgDurationMs) && input.msgDurationMs >= 0
      ? Math.round(input.msgDurationMs)
      : Math.max(0, nowMs - startedAt)
  const ttftMs =
    input.activeStepFirstTokenAt > 0 && input.activeStepFirstTokenAt >= startedAt
      ? Math.min(durationMs, Math.max(0, input.activeStepFirstTokenAt - startedAt))
      : undefined
  const streamDurationMs =
    ttftMs !== undefined ? Math.max(0, durationMs - ttftMs) : undefined
  const genTps =
    streamDurationMs !== undefined && streamDurationMs > 0 && outputTokens > 0
      ? Number((outputTokens / (streamDurationMs / 1000)).toFixed(1))
      : undefined
  const e2eTps =
    durationMs > 0 && outputTokens > 0
      ? Number((outputTokens / (durationMs / 1000)).toFixed(1))
      : undefined

  const contextWindow = Math.max(1, Math.round(input.contextWindow || 1))
  const step: AcpStepMetrics = {
    genIndex: Math.max(1, Math.round(input.genIndex)),
    turnStepIndex: Math.max(1, Math.round(input.turnStepIndex)),
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    contextUsed: contextTokens,
    contextWindow,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(textOrToolTokens !== undefined ? { textOrToolTokens } : {}),
    startedAt,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
    durationMs,
    ...(genTps !== undefined ? { genTps } : {}),
    ...(e2eTps !== undefined ? { e2eTps } : {})
  }
  return {
    inputTokens: totalInput,
    outputTokens,
    contextTokens,
    step
  }
}

export interface PiEngineCallbacks {
  onTextDelta: (text: string) => void
  onThinkingDelta: (text: string) => void
  onToolStart: (toolCallId: string, toolName: string, args: Record<string, unknown>) => void
  onToolUpdate: (toolCallId: string, toolName: string, args: Record<string, unknown>, output: string) => void
  onToolEnd: (toolCallId: string, toolName: string, output: string, isError: boolean) => void
  onUsage: (inputTokens: number, outputTokens: number, contextTokens?: number, detail?: PiStepUsageEvent) => void
  checkPermission: (toolName: string, args: Record<string, unknown>) => Promise<void>
  /** 排队中的插话队列变化（用于在 UI 上显示「待投递 N 条」） */
  onQueueChange?: (pending: number) => void
  /** 内核触发上下文压缩完成时通知外层同步摘要与持久化 */
  onCompacted?: (summary: string) => void
  /** L2 退避重试状态变更（进入等待时传入详情，恢复/结束/取消时传入 null） */
  onRetryState?: (state: PiRetryState | null) => void
}

export interface PiTurnResult {
  text: string
  reasoning: string
  cancelled: boolean
  /** 本轮最终回复是否因达到 max_tokens / length 上限而被截断 */
  maxTokensTruncated?: boolean
  errorMessage?: string
}

/** 插话投递方式，与 Pi 的 deliverAs 对齐 */
export type PiDeliveryMode = 'steer' | 'followUp'

function toPiImages(images: ChatImage[]): ImageContent[] {
  return images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType }))
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const r = result as { content?: Array<{ type?: string; text?: string }> }
  if (Array.isArray(r.content)) {
    return r.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  }
  return JSON.stringify(result)
}

function wrapWithPermission(
  rawDef: unknown,
  checkPermission: (toolName: string, args: Record<string, unknown>) => Promise<void>
): ToolDefinition {
  const def = rawDef as ToolDefinition
  return {
    ...def,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      await checkPermission(def.name, args)
      return def.execute(toolCallId, params, signal, onUpdate, ctx)
    }
  }
}

/**
 * 远程容器会话的注入面（`null` / 缺省 = 本地会话，行为与之前完全一致）。
 *
 * 有它时：read/write/edit/ls/find/bash 六个工具用注入的**远程 operations** 构造，
 * grep 用自写的远程版（Pi 内置 grep 的 ripgrep 一定在本地 spawn），
 * 并额外注册一组 `host_*` 逃生命名空间。
 *
 * 关键：远程会话里**只构造远程版工具定义，不注册本地版** —— 结构上杜绝回退。
 */
export interface RemoteToolContext {
  sessionId: string
  rpc: RemoteRpc
  registry?: RemoteExecRegistry
}

export interface BuildCustomToolsOptions {
  pi: PiModule
  cwd: string
  mcp: SessionMcpRegistry
  sessionRole: 'assistant-main' | 'assistant-branch' | 'worker'
  checkPermission: (toolName: string, args: Record<string, unknown>) => Promise<void>
  remote?: RemoteToolContext | null
  /** 当前 ACP 会话 id：注入给 mir_history_search / mir_history_read 作为「默认目标会话」 */
  sessionId?: string
  /** mir_handoff 的登记回调（deferred：只登记，回合末生效） */
  handoff?: HandoffToolOptions
}

/**
 * 构造会话的全部工具定义（`noTools: 'builtin'` + 这里是唯一工具来源）。
 *
 * 单独导出是为了能被 selftest 直接断言：远程会话里确实没注册本地版 read/grep/find/ls/edit/write/bash。
 */
export function buildCustomTools(options: BuildCustomToolsOptions): ToolDefinition[] {
  const { pi, cwd, mcp, sessionRole, checkPermission, remote, sessionId, handoff } = options
  const isMainAssistant = sessionRole === 'assistant-main'
  const mcpTools = buildMcpCustomTools(mcp, { sessionId })
  // 上下文交接（handoff）是会话管理能力，主会话与分支/Worker 都需要
  const handoffTools: ToolDefinition[] = handoff ? [createHandoffTool(handoff)] : []
  // 主会话（assistant-main）物理剥离所有工程执行/仓库读取工具，仅保留 MCP 编排与控制桥工具。
  if (isMainAssistant) return [...mcpTools, ...handoffTools]

  if (remote) {
    const ops = createRemoteOperations({
      sessionId: remote.sessionId,
      rpc: remote.rpc,
      registry: remote.registry
    })
    return [
      // 六个工具全部用注入的远程 operations 构造（没有本地版可回退）。
      pi.createReadToolDefinition(cwd, { operations: ops.readOps }) as unknown as ToolDefinition,
      createRemoteGrepToolDefinition({ cwd, sessionId: remote.sessionId, rpc: remote.rpc }),
      pi.createFindToolDefinition(cwd, { operations: ops.findOps }) as unknown as ToolDefinition,
      pi.createLsToolDefinition(cwd, { operations: ops.lsOps }) as unknown as ToolDefinition,
      wrapWithPermission(
        pi.createEditToolDefinition(cwd, { operations: ops.editOps }),
        checkPermission
      ),
      wrapWithPermission(
        pi.createWriteToolDefinition(cwd, { operations: ops.writeOps }),
        checkPermission
      ),
      wrapWithPermission(
        pi.createBashToolDefinition(cwd, { operations: ops.bashOps }),
        checkPermission
      ),
      // 显式 host_* 逃生命名空间（host_bash 强制走权限审批）。
      ...createHostTools({
        sessionId: remote.sessionId,
        rpc: remote.rpc,
        wrapWithPermission: (def) =>
          wrapWithPermission(def, checkPermission) as unknown as typeof def
      }),
      ...mcpTools,
      ...handoffTools
    ]
  }

  // 本地会话：保持现状（Pi 内置工具定义 + 默认本地 operations）。
  // Windows：把 bash 工具指向内置 Git Bash（主进程通过 MIR_BUNDLED_BASH 透传路径）。
  // pi 的 getShellConfig(customShellPath) 会校验路径存在，并给 Git Bash 走
  // `commandTransport: 'env'`（PI_BASH_COMMAND）以规避 Cygwin 8KB argv 截断 —— 只要
  // 传的是 bin/bash.exe，这套逻辑自动生效；传 undefined 则退回 pi 自己的探测
  // （Program Files\\Git\\bin\\bash.exe → git on PATH → bash on PATH）。
  const bashShellPath = resolveAgentBashShellPath()
  return [
    pi.createReadToolDefinition(cwd) as unknown as ToolDefinition,
    pi.createGrepToolDefinition(cwd) as unknown as ToolDefinition,
    pi.createFindToolDefinition(cwd) as unknown as ToolDefinition,
    pi.createLsToolDefinition(cwd) as unknown as ToolDefinition,
    wrapWithPermission(pi.createEditToolDefinition(cwd), checkPermission),
    wrapWithPermission(pi.createWriteToolDefinition(cwd), checkPermission),
    wrapWithPermission(
      pi.createBashToolDefinition(cwd, bashShellPath ? { shellPath: bashShellPath } : undefined),
      checkPermission
    ),
    ...mcpTools,
    ...handoffTools
  ]
}

/**
 * Windows 上给 pi 的 bash 工具指定 shell 路径（内置 Git Bash）；其他平台返回 undefined。
 *
 * 路径由主进程在 spawn agent 子进程时解析并写进 MIR_BUNDLED_BASH（agent 进程是
 * ELECTRON_RUN_AS_NODE 的纯 Node，拿不到 app.getAppPath()/process.resourcesPath）。
 */
function resolveAgentBashShellPath(): string | undefined {
  if (process.platform !== 'win32') return undefined
  return resolveBundledBashFromEnv(process.env) ?? undefined
}

function buildMcpCustomTools(
  mcp: SessionMcpRegistry,
  options: { sessionId?: string } = {}
): ToolDefinition[] {
  const callerSessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
  return mcp.getSpecs().map((spec) => ({
    name: spec.name,
    label: spec.name,
    description: spec.description,
    promptSnippet: spec.description,
    parameters: spec.parameters as unknown as ToolDefinition['parameters'],
    async execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined) {
      // 给历史检索类桥工具注入「调用者会话 id」（模型不可见；主进程侧会立即剥离）
      const args = injectCallerSessionId(
        spec.name,
        (params && typeof params === 'object' ? params : {}) as Record<string, unknown>,
        callerSessionId
      )
      const def = mcp.findTool(spec.name)
      if (!def) {
        return {
          content: [{ type: 'text' as const, text: `MCP 工具 ${spec.name} 不可用` }],
          details: { isError: true }
        }
      }
      const result = await def.run(
        { id: toolCallId, name: spec.name, arguments: JSON.stringify(args) },
        args,
        {
          cwd: process.cwd(),
          signal: signal ?? new AbortController().signal,
          mode: 'full',
          hasAllowance: () => true,
          rememberAllowance: () => {},
          fs: {
            readText: async () => '',
            writeText: async () => {}
          },
          requestPermission: async () => 'allow_once'
        }
      )
      return {
        content: [{ type: 'text' as const, text: result.text }],
        details: { isError: Boolean(result.isError) }
      }
    }
  }))
}

/**
 * 接线到 Pi 的 provider id：加 `mir-harness-` 前缀，避免与 Pi 内置 provider（openai / anthropic…）撞名。
 * 同一个 harness provider 在 Pi 侧稳定映射到同一个 id，热刷新时按 id 重注册 / 卸载。
 */
export function harnessPiProviderId(providerId: string): string {
  return `mir-harness-${providerId}`
}

/**
 * harness 协议类型 → Pi 的 api 类型。
 * ollama 没有独立 api 实现，走它的 OpenAI 兼容端点（openai-completions）。
 */
export function piApiForProvider(type: HarnessProviderType): string {
  if (type === 'anthropic') return 'anthropic-messages'
  if (type === 'google') return 'google-generative-ai'
  return 'openai-completions'
}

/**
 * 注册给 Pi 的 baseUrl：直接复用 shared 的统一归一（与「获取模型」/ 连通性探测同一规则）：
 * - openai-compat / ollama：需要带版本段的根地址（Ollama 的 `http://127.0.0.1:11434` 补成 `.../v1`）；
 * - anthropic：SDK 自己追加 `/v1/messages`，剥掉尾部 `/v1`、`/v1/messages`、`/messages`（保留反代前缀）；
 * - google：pi-ai 要求 baseUrl 自带版本路径，缺版本段时补 `/v1beta`。
 */
export function piProviderBaseUrl(apiBase: string, type: HarnessProviderType): string {
  return normalizeProviderBaseUrl(type, apiBase)
}

/**
 * harness 推理强度 → Pi ThinkingLevel：逐档对齐（两套枚举完全同名同义），
 * 不做降档 / 错位映射；Pi 内核不支持某档时由 Pi 自己 clamp（并会在模型能力里明确体现）。
 */
export function toPiThinkingLevel(level: HarnessReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  return level
}

/**
 * 已启用的 provider（id / 展示名 / 前缀开关 / 地址 / 密钥 / 协议 / 模型能力）指纹：
 * 任何一项变化都需要重新注册 Pi provider（`registerProvider` 同名覆盖，不抛错）。
 * 全部是本地配置值（不来自远端 / 时间），稳定不抖动。
 */
export function harnessProvidersFingerprint(config: HarnessConfig): string {
  return config.providers
    .filter((provider) => provider.enabled && provider.apiBase.trim() && provider.models.length > 0)
    .map((provider) => {
      const models = provider.models
        .filter((model) => model.id.trim())
        .map((model) => {
          const rm = resolveHarnessModel(config, harnessModelKey(provider.id, model.id))
          return `${model.id}#${rm.contextWindow}/${rm.maxTokens}/${rm.supportsImages ? 1 : 0}`
        })
        .join(',')
      // name 会作为 Pi 侧 provider 展示名注册；showNamePrefix 影响模型展示名。
      // 两者纳入指纹，改名 / 切前缀开关才能热更新。
      return `${provider.id}@${provider.name}|${provider.showNamePrefix ? 1 : 0}|${provider.apiBase}|${provider.apiKey}|${provider.type}|${models}`
    })
    .join('||')
}

const AUTO_COMPACT_RATIO = 0.65
const COMPACT_KEEP_RECENT_MIN_TOKENS = 4_000
const COMPACT_KEEP_RECENT_DEFAULT_TOKENS = 20_000

function computeCompactionSettings(contextWindow: number): {
  enabled: boolean
  reserveTokens: number
  keepRecentTokens: number
} {
  const windowTokens = Math.max(1_000, Math.round(contextWindow || 1_000_000))
  const thresholdTokens = Math.floor(windowTokens * AUTO_COMPACT_RATIO)
  // Pi 内核判断条件为 contextTokens > contextWindow - reserveTokens，+1 使 >= thresholdTokens 即触发
  const reserveTokens = Math.max(1, windowTokens - thresholdTokens + 1)
  const keepRecentTokens = Math.min(
    COMPACT_KEEP_RECENT_DEFAULT_TOKENS,
    Math.max(COMPACT_KEEP_RECENT_MIN_TOKENS, Math.floor(thresholdTokens * 0.25))
  )
  return {
    enabled: true,
    reserveTokens,
    keepRecentTokens
  }
}

export class PiSessionEngine {
  private readonly cwd: string
  private readonly mcp: SessionMcpRegistry
  private readonly callbacks: PiEngineCallbacks
  private readonly sessionRole: 'assistant-main' | 'assistant-branch' | 'worker'
  private session: AgentSession | null = null
  /** 复用的 ModelRuntime：重新注册 provider 时不能新建，否则会话会看不到新模型 */
  private runtime: PiModelRuntime | null = null
  /** 当前内核里选中的模型复合键（providerId::modelId） */
  private activeModelKey = ''
  /** 当前内核里选中的模型 id（harness 侧的模型 id） */
  private activeModelId = ''
  /** 已注册到 Pi 的 provider 清单指纹：新增 / 删除 / 改地址 / 改密钥都要重新注册 */
  private registeredProvidersKey = ''
  /** 已注册到 Pi 的 provider 标识集合（配置里删掉 / 禁用时要 unregister） */
  private registeredPiProviders = new Set<string>()
  /** 最新一轮要用的 system prompt（模式切换会改它）。 */
  private systemPromptText = ''
  /** session/load、session/resume 恢复出来的历史（还没交给内核）。 */
  private pendingHistory: ChatMessage[] = []
  private unsubscribeSessionEvents: (() => void) | null = null
  /** 正在进行的压缩Promise，避免重复并发触发 */
  private compactingPromise: Promise<string> | null = null
  /** 最近一次已知上下文占用（在消息刚结束但内核尚未刷新或压缩后同步） */
  private lastKnownContextTokens = 0
  /** 会话累计有效模型调用次数（Gen #N，持久化恢复） */
  private genIndex = 0
  /** 当前轮次是否被取消（用于打断 L2 重试等待） */
  private turnAborted = false
  /** 跳过当前 L2 重试等待的唤醒器 */
  private skipRetryWaitResolver: (() => void) | null = null
  /**
   * 远程容器会话的执行面（`null` = 本地会话）。
   * 必须在第一次 `ensureSession` 之前设好，因为工具定义只在建会话时构造一次。
   */
  private remoteTools: RemoteToolContext | null = null

  private readonly sessionId: string
  private readonly handoff: HandoffToolOptions | undefined

  constructor(params: {
    cwd: string
    mcp: SessionMcpRegistry
    sessionRole?: 'assistant-main' | 'assistant-branch' | 'worker'
    callbacks: PiEngineCallbacks
    sessionId?: string
    handoff?: HandoffToolOptions
  }) {
    this.cwd = params.cwd
    this.mcp = params.mcp
    this.sessionRole = params.sessionRole ?? 'assistant-branch'
    this.callbacks = params.callbacks
    this.sessionId = params.sessionId ?? ''
    this.handoff = params.handoff
  }

  /**
   * 同步已持久化的会话累计有效调用次数（session/load、session/resume 时恢复 Gen #N）。
   */
  setGenIndex(genIndex: number): void {
    this.genIndex = Number.isFinite(genIndex) && genIndex > 0 ? Math.round(genIndex) : 0
  }

  /**
   * 设定远程容器执行面（远程会话的 branch/worker 用）。
   * 传入 `null` 恢复本地会话（本地会话不会注册 host_* 工具）。
   */
  setRemoteTools(context: RemoteToolContext | null): void {
    this.remoteTools = context
    // 工具定义在 ensureSession 里一次性构造进 Pi runtime：
    // 已经建过会话时直接置空，下一轮重建时按新的 remoteTools 重新构造
    // （避免同一 runtime 里同时留着本地版与远程版工具）。
    if (this.session) {
      this.unsubscribeSessionEvents?.()
      this.unsubscribeSessionEvents = null
      this.session.dispose()
      this.session = null
    }
  }

  /** 当前是否远程会话（诊断 / 单测用）。 */
  isRemoteSession(): boolean {
    return this.remoteTools !== null
  }

  getGenIndex(): number {
    return this.genIndex
  }

  /**
   * 注入要从磁盘恢复的历史，在下一次建会话时一次性交给内核。
   * 只对 user / assistant 文本生效：harness 落盘的 tool 消息是旧格式，
   * 工具卡片由 toolHistory 单独回放，不进模型上下文。
   */
  seedHistory(messages: ChatMessage[]): void {
    this.pendingHistory = messages.filter(
      (message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string' &&
        message.content.trim().length > 0
    )
  }

  /**
   * 拿到可用的内核会话。
   *
   * 关键约定：**会话只创建一次**，模型 / 推理强度 / 模式（system prompt）都就地切换。
   * 旧实现在「模型或模式变了」时整个重建 session，连 Pi 的 transcript 一起丢掉，
   * 用户会看到「换个模型 / 换个模式就失忆」。
   */
  private async ensureSession(
    config: HarnessConfig,
    sessionModelId: string,
    thoughtLevel: HarnessReasoningEffort,
    systemPrompt: string
  ): Promise<AgentSession> {
    const pi = await loadPi()
    const resolved = resolveHarnessModel(config, sessionModelId)
    const thinkingLevel = toPiThinkingLevel(thoughtLevel)
    // 模式切换立刻生效：下一轮就把新 prompt 交给内核（权限检查读会话配置，本来就是实时的）
    this.systemPromptText = systemPrompt

    if (this.session) {
      const session = this.session
      // 内核正在跑（插话 / 多 turn 续跑）时不动模型，留到下一轮开头
      const idle = !session.isStreaming && !session.isCompacting

      // 1) 模型：先保证各 provider 与模型清单 / 凭证是最新的，再就地切
      const providersChanged = this.providersChanged(config)
      if (idle && (providersChanged || this.activeModelKey !== resolved.key)) {
        if (providersChanged) await this.registerProviders(pi, config)
        const model = await this.resolveModel(pi, resolved)
        if (model) {
          await session.setModel(model)
          this.activeModelKey = resolved.key
          this.activeModelId = resolved.id
        }
      }

      // 2) 推理强度：必须在 setModel 之后——setModel 会按模型能力重置 thinking level
      if (idle && session.thinkingLevel !== thinkingLevel) {
        session.setThinkingLevel(thinkingLevel)
      }
      // 3) 同步当前模型的 65% 自动压缩阈值配置
      session.settingsManager.applyOverrides({
        compaction: computeCompactionSettings(resolved.contextWindow)
      })
      return session
    }

    const modelRuntime = await this.registerProviders(pi, config)
    const model = await this.resolveModel(pi, resolved, modelRuntime)

    const agentDir = pi.getAgentDir()
    const settingsManager = pi.SettingsManager.inMemory({
      compaction: computeCompactionSettings(resolved.contextWindow),
      retry: { enabled: true, maxRetries: 2 }
    })

    const pluginSkillPaths = loadPluginSkillPaths()
    const loader = new pi.DefaultResourceLoader({
      cwd: this.cwd,
      agentDir,
      settingsManager,
      additionalSkillPaths: pluginSkillPaths.length > 0 ? pluginSkillPaths : undefined,
      extensionFactories: [
        // 每轮开始时把最新的 system prompt 写回内核：模式切换无需 reload / 重建会话，
        // 且只替换自定义前文，Pi 自己的工具清单与规则原样保留。
        (api: ExtensionAPI) => {
          api.on('before_agent_start', (event) => {
            if (this.systemPromptText) {
              event.systemPromptOptions.customPrompt = this.systemPromptText
            }
            if (event.messageType === 'user' && this.sessionRole === 'assistant-main') {
              const promptText = typeof event.prompt === 'string' ? event.prompt : ''
              const isWorkerWake =
                promptText.startsWith('[Worker 空闲通知]') ||
                promptText.startsWith('[依赖就绪通知]') ||
                promptText.startsWith('[系统重启恢复]')
              let reminderContent =
                '[系统约束提醒] 你当前处于 Mirai 主会话（assistant-main），完全不具备直接读写项目文件、修改代码或执行本地命令的工具，所有工程工作都必须由分支/Worker 会话完成。(1) 需求分级与全流程编排：仅明确单步小任务可直接独立派发；多阶段（2 步及以上，如 research->implement、implement->verify）或并行拆解需求，务必先用 mir_task(action="create", kind="requirement") 建顶层需求单，所有子派发均传 parentTaskId。排查 Bug、陌生模块或跨文件需求，先派 stage="research" 的只读调研任务定位文件/行号/根因，再基于调研做方案设计（若存在多方案取舍或高风险再请用户拍板，明确方案则直接后台拆解派发 implement，多路独立任务先用 mir_worktree 隔离）。(2) 首次派发简短确认 & 后台推进：收到用户消息并派发后台任务后，务必给用户回复一句简短确认（告知已接手并在后台处理，完成后汇报），不要直接静默留空或输出 __SILENT__；后续由后台 Worker 空闲唤醒推进中间阶段时再静默执行，直至全部收口、需用户拍板（歧义/取舍/高风险/blocked/attention）或用户明确要求逐步汇报时再正式回复。(3) 主动记忆：若本轮用户表达了偏好、习惯、纠错或反复强调的规则，立即静默调用 mir_remember / mir_memory_archive 写入长期记忆。'
              if (isWorkerWake) {
                const parentCarryTip =
                  ' 续派下游阶段或返工时，若原任务有 parentTaskId 务必透传同一个 parentTaskId；若原任务无 parentTaskId 但现需拆出多步，先补建 requirement 并用 mir_task(action="update") 挂载。'
                if (/stage=research\b/.test(promptText)) {
                  reminderContent =
                    `[系统约束提醒 · 调研验收] 你正在处理 research 调研 Worker 的返回。先调用 mir_read_agent 精读完整报告与引用路径；若信息不足则续派补充，调研充分则将 research 任务标为 done。若方案明确无歧义，直接静默后台派发下一步（design 或 implement）并结束本轮，不必向用户汇报过程结论；仅当存在多方案取舍/高风险需拍板、或调研本身就是全部需求且已收口、或用户明确要求逐步汇报时，再面向用户正式汇报。${parentCarryTip}`
                } else if (/stage=design\b/.test(promptText)) {
                  reminderContent =
                    `[系统约束提醒 · 设计验收] 你正在处理 design 设计 Worker 的返回。先调用 mir_read_agent 核对设计方案与文件边界，标为 done。若存在多方案取舍或高风险再向用户请示拍板；方案明确时直接静默后台拆解派发 implement 任务并结束本轮，不必向用户汇报中间安排。${parentCarryTip}`
                } else if (/stage=verify\b/.test(promptText)) {
                  reminderContent =
                    `[系统约束提醒 · 独立验收] 你正在处理 verify 独立验收 Worker 的返回。先调用 mir_read_agent 核对逐项验收结论与测试/构建输出：若全部通过且整个任务链已收口，逐项 check 并标为 done 后向用户正式汇报最终改动要点与验证证据（若后面还有 release 合流阶段，则直接静默派发 release）；若有缺陷则整理清单静默续派修复，不要强行关单。${parentCarryTip}`
                } else if (/stage=release\b/.test(promptText)) {
                  reminderContent =
                    '[系统约束提醒 · 合流收尾] 你正在处理 release 合流验证 Worker 的返回。先调用 mir_read_agent 核对合并与全量验证结果，确认无误后标为 done 并调用 mir_worktree(action="remove") 清理临时 worktree；整个需求收口完成后再向用户正式汇报最终结果与验证证据。'
                } else {
                  reminderContent =
                    `[系统约束提醒 · 实现验收] 你正在处理 implement Worker 的返回。先调用 mir_read_agent 核查真实改动与自测输出（不要轻信单句摘要）。若需独立验收（stage="verify"）、返工或继续派发下游任务，直接静默后台派发并结束当前轮次，不必向用户汇报过程结论（连续返工 >= 2 次卡住则标为 blocked 并请用户拍板）；仅当整个需求已全部完成且证据充分（逐项 check 标 done）、需要用户决策或用户明确要求逐步汇报时，再面向用户正式汇报。${parentCarryTip}`
                }
              }
              return {
                message: {
                  customType: 'mir-main-dispatch-reminder',
                  content: reminderContent,
                  display: false
                }
              }
            }
            return undefined
          })
          // 主会话严格禁用工程工具时的兜底防护：记录结单复盘提醒，并对任何越界工具给出明确阻断提示
          api.on('tool_call', (event) => {
            if (this.sessionRole !== 'assistant-main') return undefined
            const blockedMainTools = new Set(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'])
            if (blockedMainTools.has(event.toolName)) {
              return {
                block: true,
                reason: `Mirai 主会话已禁止直接调用 ${event.toolName}。请通过 mir_task_dispatch 派发给分支/Worker 会话执行调研、修改或验证。`
              }
            }
            return undefined
          })
          api.on('tool_result', (event) => {
            if (this.sessionRole !== 'assistant-main') {
              return undefined
            }

            if (event.toolName === 'mir_task') {
              const action = typeof event.input?.action === 'string' ? event.input.action : ''
              const status = typeof event.input?.status === 'string' ? event.input.status : ''
              if (action === 'transition' && status === 'done' && !event.isError) {
                return {
                  content: [
                    ...event.content,
                    {
                      type: 'text' as const,
                      text: '\n[复盘检查] 任务已标为 done。向用户汇报或推进下一阶段前，确认本次是否暴露了新的长期用户偏好/纠偏、避坑经验或可复用规范；若有且尚未写入，顺手静默通过 mir_remember / mir_memory_archive 沉淀，无新增则直接推进或精炼汇报。'
                    }
                  ]
                }
              }
            }

            return undefined
          })
        }
      ],
      systemPromptOverride: () => this.systemPromptText
    })
    await loader.reload()

    // 主会话（assistant-main）物理剥离所有工程执行/仓库读取工具，仅保留 MCP 编排与控制桥工具；
    // 远程会话用注入的远程 operations 构造工具定义（不注册本地版，结构上杜绝回退）；
    // 分支/Worker 的本地会话保持完整本地工具链（且不具备主会话派发工具）。
    const customTools: ToolDefinition[] = buildCustomTools({
      pi,
      cwd: this.cwd,
      mcp: this.mcp,
      sessionRole: this.sessionRole,
      checkPermission: this.callbacks.checkPermission,
      remote: this.remoteTools,
      sessionId: this.sessionId,
      handoff: this.handoff
    })

    const { session } = await pi.createAgentSession({
      cwd: this.cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel,
      noTools: 'builtin',
      customTools,
      resourceLoader: loader,
      // 恢复出来的历史：预置成内存里的 session entries，内核启动时就会把它们当作已有对话
      sessionManager: pi.SessionManager.inMemory(this.cwd, undefined, this.buildSeedEntries(pi)),
      settingsManager
    })
    this.pendingHistory = []

    this.session = session
    this.activeModelKey = resolved.key
    this.activeModelId = resolved.id
    this.unsubscribeSessionEvents?.()
    this.unsubscribeSessionEvents = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'compaction_end' && !event.aborted && event.result?.summary) {
        this.lastKnownContextTokens = this.getContextTokens()
        this.callbacks.onCompacted?.(event.result.summary)
      }
    })
    return session
  }

  /** 把 harness 侧的文本历史转成内核的 session entries（首尾相连成一条链） */
  private buildSeedEntries(pi: PiModule): PiFileEntry[] | undefined {
    const history = this.pendingHistory
    if (history.length === 0) return undefined

    const timestamp = Date.now()
    let parentId: string | null = null
    return history.map((message, index): PiFileEntry => {
      const id = `mir-seed-${index}`
      const entry = {
        type: 'message',
        id,
        parentId,
        timestamp: new Date(timestamp + index).toISOString(),
        message:
          message.role === 'user'
            ? { role: 'user', content: message.content, timestamp: timestamp + index }
            : {
                role: 'assistant',
                content: [{ type: 'text', text: message.content }],
                api: 'openai-completions',
                provider: 'mir-harness',
                model: this.activeModelId || 'mir-harness',
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
                },
                stopReason: 'stop',
                timestamp: timestamp + index
              }
      } as PiFileEntry
      parentId = id
      return entry
    })
  }

  /** provider 清单 / 凭证 / 模型能力是否变了——变了需要重新注册 Pi provider */
  private providersChanged(config: HarnessConfig): boolean {
    return harnessProvidersFingerprint(config) !== this.registeredProvidersKey
  }

  /**
   * 按 provider 逐个注册到 Pi 的 ModelRuntime（复用同一个 runtime）：
   * 每个启用的供应商注册一次（id 加前缀避免与 Pi 内置 provider 撞名），
   * 删除 / 禁用的 provider 会被 unregister。
   */
  private async registerProviders(pi: PiModule, config: HarnessConfig): Promise<PiModelRuntime> {
    const modelRuntime = this.runtime ?? (await pi.ModelRuntime.create())
    this.runtime = modelRuntime
    const fingerprint = harnessProvidersFingerprint(config)
    if (fingerprint === this.registeredProvidersKey) return modelRuntime

    const desired = new Set<string>()
    for (const provider of config.providers) {
      if (!provider.enabled || !provider.apiBase.trim()) continue
      const models = provider.models
        .filter((model) => model.id.trim())
        .map((model) => {
          const rm = resolveHarnessModel(config, harnessModelKey(provider.id, model.id))
          return {
            id: model.id,
            name: model.name || model.id,
            reasoning: true,
            input: (rm.supportsImages ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: rm.contextWindow,
            maxTokens: rm.maxTokens
          }
        })
      if (models.length === 0) continue
      const piProviderId = harnessPiProviderId(provider.id)
      desired.add(piProviderId)
      modelRuntime.registerProvider(piProviderId, {
        name: provider.name || provider.id,
        baseUrl: piProviderBaseUrl(provider.apiBase, provider.type),
        apiKey: provider.apiKey || 'missing-key',
        api: piApiForProvider(provider.type),
        models
      })
      // 统一写入运行时密钥（空 key 用占位避免 Pi 认为 provider 未配置；ollama 本地不校验）
      await modelRuntime.setRuntimeApiKey(piProviderId, provider.apiKey || 'missing-key')
    }

    for (const previous of this.registeredPiProviders) {
      if (desired.has(previous)) continue
      try {
        modelRuntime.unregisterProvider(previous)
      } catch {
        // 卸载失败不影响当前轮次
      }
    }
    this.registeredPiProviders = desired
    this.registeredProvidersKey = fingerprint
    return modelRuntime
  }

  /** 在内核里找到目标模型对象（按注册的 provider 前缀 + 模型 id 命中） */
  private async resolveModel(
    pi: PiModule,
    resolved: ResolvedHarnessModel,
    runtime?: PiModelRuntime
  ): Promise<PiModel | undefined> {
    const modelRuntime = runtime ?? this.runtime ?? (await pi.ModelRuntime.create())
    const available = await modelRuntime.getAvailable()
    const piProviderId = harnessPiProviderId(resolved.providerId)
    const bySlash = resolved.id.includes('/')
      ? available.find(
          (m) =>
            m.provider === resolved.id.split('/')[0] &&
            m.id === resolved.id.split('/').slice(1).join('/')
        )
      : undefined
    return (
      available.find((m) => m.provider === piProviderId && m.id === resolved.id) ??
      bySlash ??
      available[0]
    )
  }

  /**
   * 配置热刷新（设置里保存后调用）：重注册 Pi provider，并让空闲会话立刻切到新的模型对象；
   * 忙碌会话不动，下一轮开始由 ensureSession 生效。
   */
  async refreshFromConfig(
    config: HarnessConfig,
    modelKey: string,
    thoughtLevel: HarnessReasoningEffort
  ): Promise<void> {
    const session = this.session
    if (!session) return
    const idle = !session.isStreaming && !session.isCompacting
    if (!idle) return
    const changed = this.providersChanged(config)
    if (!changed) return
    const pi = await loadPi()
    await this.registerProviders(pi, config)
    const resolved = resolveHarnessModel(config, modelKey)
    const model = await this.resolveModel(pi, resolved)
    if (model) {
      await session.setModel(model)
      this.activeModelKey = resolved.key
      this.activeModelId = resolved.id
    }
    const thinkingLevel = toPiThinkingLevel(thoughtLevel)
    if (session.thinkingLevel !== thinkingLevel) {
      session.setThinkingLevel(thinkingLevel)
    }
    session.settingsManager.applyOverrides({
      compaction: computeCompactionSettings(resolved.contextWindow)
    })
  }

  async runTurn(params: {
    text: string
    images: ChatImage[]
    config: HarnessConfig
    sessionModelId: string
    thoughtLevel: HarnessReasoningEffort
    systemPrompt: string
    signal?: AbortSignal
  }): Promise<PiTurnResult> {
    const session = await this.ensureSession(
      params.config,
      params.sessionModelId,
      params.thoughtLevel,
      params.systemPrompt
    )

    const resolved = resolveHarnessModel(params.config, params.sessionModelId)
    // 一次 run 里可能因为插话（steer）而跨多个 assistant turn，累加器按 run 维度记。
    let fullText = ''
    let fullReasoning = ''
    let errorMessage: string | undefined
    let aborted = false
    let maxTokensTruncated = false
    let compactedThisTurn = false
    let hasProgress = false
    let retryStateActive = false
    let turnStepIndex = 0
    let activeStepStartedAt = 0
    let activeStepFirstTokenAt = 0
    this.turnAborted = Boolean(params.signal?.aborted)

    const onExternalAbort = (): void => {
      this.turnAborted = true
      this.skipRetryWait()
    }
    params.signal?.addEventListener('abort', onExternalAbort, { once: true })

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'compaction_end' && !event.aborted && event.result?.summary) {
        compactedThisTurn = true
        return
      }

      if (event.type === 'message_start') {
        const msg = event.message as { role?: string; timestamp?: number }
        if (msg?.role === 'assistant') {
          activeStepStartedAt =
            typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) && msg.timestamp > 0
              ? msg.timestamp
              : Date.now()
          activeStepFirstTokenAt = 0
        }
        return
      }

      if (event.type === 'message_update') {
        const ae = event.assistantMessageEvent
        if (
          activeStepFirstTokenAt === 0 &&
          (ae.type === 'thinking_delta' || ae.type === 'text_delta' || ae.type === 'toolcall_delta')
        ) {
          if (activeStepStartedAt <= 0) activeStepStartedAt = Date.now()
          activeStepFirstTokenAt = Date.now()
        }
        if (ae.type === 'text_delta' && ae.delta) {
          fullText += ae.delta
          if (ae.delta.trim()) hasProgress = true
          this.callbacks.onTextDelta(ae.delta)
        } else if (ae.type === 'thinking_delta' && ae.delta) {
          fullReasoning += ae.delta
          this.callbacks.onThinkingDelta(ae.delta)
        }
        return
      }

      if (event.type === 'message_end') {
        const msg = event.message as {
          role?: string
          stopReason?: string
          errorMessage?: string
          timestamp?: number
          durationMs?: number
          usage?: {
            input?: number
            output?: number
            cacheRead?: number
            cacheWrite?: number
            reasoning?: number
            totalTokens?: number
          }
        }
        if (msg?.role === 'assistant') {
          if (msg.usage) {
            this.genIndex += 1
            turnStepIndex += 1
            const stepResult = computeStepMetrics({
              usage: msg.usage,
              msgTimestamp: msg.timestamp,
              msgDurationMs: msg.durationMs,
              activeStepStartedAt,
              activeStepFirstTokenAt,
              kernelContextTokens: this.readKernelContextTokens(session),
              contextWindow: resolved.contextWindow,
              genIndex: this.genIndex,
              turnStepIndex
            })
            if (stepResult.contextTokens > 0) {
              this.lastKnownContextTokens = stepResult.contextTokens
            } else {
              stepResult.step.contextUsed = this.lastKnownContextTokens
            }
            activeStepStartedAt = 0
            activeStepFirstTokenAt = 0

            this.callbacks.onUsage(stepResult.inputTokens, stepResult.outputTokens, this.lastKnownContextTokens, {
              inputTokens: stepResult.inputTokens,
              outputTokens: stepResult.outputTokens,
              contextTokens: this.lastKnownContextTokens,
              step: stepResult.step
            })
          } else {
            activeStepStartedAt = 0
            activeStepFirstTokenAt = 0
          }
          if (msg.stopReason === 'aborted') aborted = true
          if (msg.stopReason === 'error' && msg.errorMessage) {
            errorMessage = msg.errorMessage
          }
          if (msg.stopReason === 'length' || msg.stopReason === 'max_tokens') {
            maxTokensTruncated = true
          } else if (msg.stopReason === 'stop') {
            // 后续 assistant turn（如 compact-and-retry 或工具续跑后）正常结束时清掉之前的截断标记
            maxTokensTruncated = false
          }
        }
        return
      }

      if (event.type === 'queue_update') {
        const pending =
          (event.steering?.length ?? 0) + (event.followUp?.length ?? 0)
        this.callbacks.onQueueChange?.(pending)
        return
      }

      if (event.type === 'tool_execution_start') {
        hasProgress = true
        const args = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
        this.callbacks.onToolStart(event.toolCallId, event.toolName, args)
        return
      }

      if (event.type === 'tool_execution_update') {
        const args = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
        this.callbacks.onToolUpdate(
          event.toolCallId,
          event.toolName,
          args,
          extractToolText(event.partialResult)
        )
        return
      }

      if (event.type === 'tool_execution_end') {
        this.callbacks.onToolEnd(
          event.toolCallId,
          event.toolName,
          extractToolText(event.result),
          Boolean(event.isError)
        )
      }
    })

    try {
      const piImages = toPiImages(params.images)
      const maxL2Attempts = L2_RETRY_DELAYS_MS.length
      let l2Attempt = 0

      for (;;) {
        errorMessage = undefined
        aborted = false
        maxTokensTruncated = false

        const promptText =
          l2Attempt > 0 && hasProgress
            ? '模型调用刚才因网络或接口异常中断，请从刚才中断处继续完成剩余任务。'
            : params.text
        const promptOptions =
          l2Attempt > 0 && hasProgress
            ? undefined
            : piImages.length > 0
              ? { images: piImages }
              : undefined

        try {
          await session.prompt(promptText, promptOptions)
        } catch (err) {
          if (this.turnAborted || params.signal?.aborted) {
            aborted = true
          } else {
            errorMessage = err instanceof Error ? err.message : String(err)
          }
        }

        if (aborted || this.turnAborted || params.signal?.aborted) {
          aborted = true
          break
        }

        if (!errorMessage) {
          if (retryStateActive) {
            retryStateActive = false
            this.callbacks.onRetryState?.(null)
          }
          break
        }

        if (!isRetryableLlmError(errorMessage) || l2Attempt >= maxL2Attempts) {
          break
        }

        const delayMs = L2_RETRY_DELAYS_MS[l2Attempt]
        l2Attempt += 1
        const nextRetryAt = Date.now() + delayMs
        retryStateActive = true
        this.callbacks.onRetryState?.({
          attempt: l2Attempt,
          maxAttempts: maxL2Attempts,
          delayMs,
          nextRetryAt,
          error: errorMessage
        })

        const cancelledDuringWait = await this.waitForRetryWindow(delayMs, params.signal)
        if (cancelledDuringWait) {
          aborted = true
          break
        }
      }

      if (retryStateActive) {
        retryStateActive = false
        this.callbacks.onRetryState?.(null)
      }

      // 兜底检查：若本轮未触发内核自动压缩（例如在单轮或消息数变化后达到 >= 65% 阈值），
      // 在本轮正常结束、且当前非流式/非压缩状态时按 65% 阈值静默触发一次压缩
      if (!aborted && !errorMessage && !compactedThisTurn && !session.isStreaming && !session.isCompacting) {
        const currentTokens = this.getContextTokens()
        const threshold = Math.floor(resolved.contextWindow * AUTO_COMPACT_RATIO)
        if (resolved.contextWindow > 0 && currentTokens >= threshold) {
          try {
            await this.compact()
          } catch {
            // 对话过短（如单条消息本身就超阈值）时内核会抛出 Nothing to compact，静默忽略
          }
        }
      }

      return {
        text: fullText,
        reasoning: fullReasoning,
        cancelled: aborted,
        maxTokensTruncated,
        errorMessage
      }
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort)
      this.skipRetryWaitResolver = null
      if (retryStateActive) {
        this.callbacks.onRetryState?.(null)
      }
      unsubscribe()
    }
  }

  /**
   * 跳过当前 L2 重试退避等待并立即重试。
   * 返回 true 表示当时确实有正在等待的重试被提前唤醒。
   */
  skipRetryWait(): boolean {
    if (!this.skipRetryWaitResolver) return false
    const resolver = this.skipRetryWaitResolver
    this.skipRetryWaitResolver = null
    resolver()
    return true
  }

  /** 在退避等待期间每 1s 检查一次取消信号，支持随时打断或提前唤醒 */
  private async waitForRetryWindow(delayMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + delayMs
    while (Date.now() < deadline) {
      if (this.turnAborted || signal?.aborted) return true
      const remaining = deadline - Date.now()
      const step = Math.min(1000, Math.max(10, remaining))
      let wokenEarly = false
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.skipRetryWaitResolver === wake) {
            this.skipRetryWaitResolver = null
          }
          resolve()
        }, step)
        if (typeof timer.unref === 'function') timer.unref()
        const wake = (): void => {
          wokenEarly = true
          clearTimeout(timer)
          resolve()
        }
        this.skipRetryWaitResolver = wake
      })
      if (this.turnAborted || signal?.aborted) return true
      if (wokenEarly) return false
    }
    return this.turnAborted || Boolean(signal?.aborted)
  }

  /**
   * 对话中插话：消息会在「当前 assistant turn 的工具调用跑完之后、下一次模型调用之前」送达。
   * 返回 false 表示当前没有任何进行中的 run（调用方应直接开新一轮）。
   */
  async steer(text: string, images: ChatImage[] = []): Promise<boolean> {
    const session = this.session
    if (!session) return false
    const disposition = await session.steer(text, toPiImages(images))
    return disposition === 'queued'
  }

  /** 做完手头所有事之后再处理（真正的排队）。 */
  async followUp(text: string, images: ChatImage[] = []): Promise<boolean> {
    const session = this.session
    if (!session) return false
    const disposition = await session.followUp(text, toPiImages(images))
    return disposition === 'queued'
  }

  /** 当前排队中的插话条数（steering + followUp） */
  pendingInputCount(): number {
    const session = this.session
    if (!session) return 0
    return session.getSteeringMessages().length + session.getFollowUpMessages().length
  }

  /** 撤回还没送达的插话，返回被撤回的文本 */
  clearQueuedInputs(): string[] {
    const session = this.session
    if (!session) return []
    const { steering, followUp } = session.clearQueue()
    return [...steering, ...followUp]
  }

  /** 一次只交付一条插话，避免多条插话挤在同一个 turn 边界里互相盖住 */
  async setOneAtATime(enabled: boolean): Promise<void> {
    const session = this.session
    if (!session) return
    try {
      session.setSteeringMode(enabled ? 'one-at-a-time' : 'all')
    } catch {
      // 老版本内核没有这个开关，忽略即可（等价于 all）
    }
  }

  async abort(): Promise<void> {
    this.turnAborted = true
    this.skipRetryWait()
    if (this.session) {
      await this.session.abort()
    }
  }

  hasActiveSession(): boolean {
    return this.session !== null
  }

  private readKernelContextTokens(session: AgentSession | null = this.session): number {
    if (!session) return 0
    const usage = session.getContextUsage()
    if (!usage) return 0
    if (typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0) {
      return Math.max(0, Math.round(usage.tokens))
    }
    return 0
  }

  /** 获取当前真实上下文占用（tokens），优先读 Pi 内核上下文统计，其次回退最近一次有效占用 */
  getContextTokens(): number {
    if (!this.session) return 0
    const usage = this.session.getContextUsage()
    if (usage) {
      // usage.tokens === null 表示刚刚压缩完且之后还没有新 assistant 回复，此时用投影消息估算压缩后上下文
      if (usage.tokens === null) {
        try {
          const projection = this.session.sessionManager.buildSessionProjection()
          const est = projection.messages.reduce((sum, m) => {
            const raw = JSON.stringify(m)
            return sum + Math.ceil(raw.length / 4)
          }, 0)
          this.lastKnownContextTokens = est
          return est
        } catch {
          return 0
        }
      }
      if (typeof usage.tokens === 'number' && Number.isFinite(usage.tokens)) {
        const tokens = Math.max(0, Math.round(usage.tokens))
        this.lastKnownContextTokens = tokens
        return tokens
      }
    }
    return this.lastKnownContextTokens
  }

  getContextUsageTokens(): number {
    return this.getContextTokens()
  }

  async compact(instructions?: string): Promise<string> {
    const session = this.session
    if (!session) return ''
    if (this.compactingPromise) return this.compactingPromise
    if (session.isCompacting) return ''
    this.compactingPromise = (async () => {
      try {
        const result = await session.compact(instructions)
        this.lastKnownContextTokens =
          typeof result.estimatedTokensAfter === 'number' && Number.isFinite(result.estimatedTokensAfter)
            ? Math.max(0, Math.round(result.estimatedTokensAfter))
            : this.getContextTokens()
        return result.summary || ''
      } finally {
        this.compactingPromise = null
      }
    })()
    return this.compactingPromise
  }

  async reset(): Promise<void> {
    this.unsubscribeSessionEvents?.()
    this.unsubscribeSessionEvents = null
    this.session?.dispose()
    this.session = null
    // /clear：只清上下文。provider 注册与模型清单可以留着复用，下一轮继续用同一个 runtime
    this.activeModelKey = ''
    this.activeModelId = ''
    this.lastKnownContextTokens = 0
    this.genIndex = 0
    this.compactingPromise = null
  }

  dispose(): void {
    this.unsubscribeSessionEvents?.()
    this.unsubscribeSessionEvents = null
    this.session?.dispose()
    this.session = null
    this.runtime = null
    this.activeModelKey = ''
    this.activeModelId = ''
    this.registeredProvidersKey = ''
    this.registeredPiProviders = new Set<string>()
    this.lastKnownContextTokens = 0
    this.compactingPromise = null
  }
}
