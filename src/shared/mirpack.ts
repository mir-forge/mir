/**
 * MIR 数据导入导出（`.mirpack`）格式核心 —— 纯数据 + 纯函数，**不 import electron**。
 *
 * 单一真相源：数据域注册表（{@link MIRPACK_DOMAINS}）、预设、硬黑名单、manifest 校验、
 * 差异计算、按 id 合并、凭据字段保留、root 占位符替换、加密容器 —— 主进程与渲染层都从这里取。
 *
 * 包结构（`.mirpack`）：
 *   - 未加密：裸 `tar.gz`（`manifest.json` + 各域条目，逻辑路径前缀只有 `home/` 与 `userData/`）
 *   - 加密：`MIRPACK1\n` + 单行 JSON 头 + AES-256-GCM 密文（明文是 tar.gz）
 *
 * 绝不写本机绝对路径：`${home}` / `${userData}` 占位符由 {@link substituteRoots} /
 * {@link restoreRoots} 做往返；其余无法改写的绝对路径只记进 `manifest.redacted`。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import * as path from 'node:path'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export const MIRPACK_FORMAT = 'mirpack'
/** 当前 manifest schema 版本。高版本包一律拒绝，低版本走迁移表。 */
export const MIRPACK_FORMAT_VERSION = 1
export const MIRPACK_EXT = '.mirpack'
export const MIRPACK_MANIFEST_ENTRY = 'manifest.json'
export const MIRPACK_MAGIC = 'MIRPACK1\n'
export const MIRPACK_CONTAINER_VERSION = 1
export const MIRPACK_KDF_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1 })
export const MIRPACK_PLACEHOLDER_HOME = '${home}'
export const MIRPACK_PLACEHOLDER_USER_DATA = '${userData}'

const SCRYPT_MAXMEM = 128 * 1024 * 1024
const KEY_LEN = 32
const IV_LEN = 12
const SALT_LEN = 32
const TAG_LEN = 16

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type MirpackDomain =
  | 'settings'
  | 'models'
  | 'agents'
  | 'remote'
  | 'projects'
  | 'memory'
  | 'skills'
  | 'notes'
  | 'tasks'
  | 'userscripts'
  | 'browser'
  | 'workspace'
  | 'plugins'
  | 'credentials'

export type MirpackPresetId = 'config' | 'knowledge' | 'full' | 'custom'

/** 合并策略：覆盖 / 仅补缺失 / 跳过 */
export type MergeStrategy = 'replace' | 'merge-if-absent' | 'skip'

export interface MirpackRoots {
  home: string
  userData: string
}

export interface MirpackEntry {
  /** 逻辑路径：`home/...` 或 `userData/...`（绝不含本机绝对路径） */
  logical: string
  domain: MirpackDomain
  size: number
  sha256: string
}

export interface MirpackDomainInfo {
  id: MirpackDomain
  title: string
  entries: number
  bytes: number
}

export interface MirpackExcluded {
  domain: string
  path: string
  reason: string
}

export interface MirpackRedacted {
  path: string
  reason: string
}

export interface MirpackManifest {
  format: typeof MIRPACK_FORMAT
  formatVersion: number
  appVersion: string
  channel: 'dev' | 'release'
  platform: string
  createdAt: string
  preset: string
  encrypted: boolean
  domains: MirpackDomainInfo[]
  entries: MirpackEntry[]
  excluded: MirpackExcluded[]
  redacted: MirpackRedacted[]
}

/** 文件来源声明（相对 home / userData 的逻辑路径） */
export interface MirpackFileSource {
  root: 'home' | 'userData'
  /** 相对 root 的路径（文件或目录） */
  path: string
  /** 目录时是否递归 */
  recursive?: boolean
  /** 目录时只收录这些一级子目录（白名单，相对 `path`） */
  onlyDirs?: string[]
  /** 相对 `path` 的路径排除规则（正则源字符串，大小写不敏感） */
  exclude?: string[]
  /** JSON 配置对象：走 mergeDomain + 凭据保留 + root 占位符替换 */
  json?: boolean
  /** 仅做 root 占位符替换（内容无变化时保持原字节，不做合并） */
  substitute?: boolean
}

export interface MirpackDomainSpec {
  id: MirpackDomain
  /** i18n key（渲染层用 t(titleKey)；manifest 里落英文 id 便于跨版本比对） */
  titleKey: string
  defaultIncluded: boolean
  /** 含敏感信息（导出/导入时 UI 需提示） */
  sensitive: boolean
  /** 导入后需要重启应用才完全生效 */
  requiresRestart: boolean
  /** 数据来源说明（英文，落进 manifest 供排查） */
  source: string
  /** mir-state.json 里的 store 键（支持点号路径，如 `remote.config`） */
  storeKeys: string[]
  /** 文件来源 */
  files: MirpackFileSource[]
  /**
   * 凭据字段路径（相对该域的数据根，支持 `a.b[].c` 语法）：
   * - 导出时未勾选 credentials → 这些字段整条不写进包，只记进 manifest.excluded
   * - 导入时包里缺失的凭据字段一律保留本地值
   */
  credentialPaths: string[]
  /** 数组字段 → id 键（按 id 合并；未声明的数组用通用 identity 推断） */
  arrayIdKeys: Record<string, string>
  /** 该域的默认合并策略 */
  defaultStrategy: MergeStrategy
  /** 勾选后强制加密（credentials 域） */
  forceEncryption?: boolean
}

// ---------------------------------------------------------------------------
// 数据域注册表（单一真相源）
// ---------------------------------------------------------------------------

/** plugin-data 下参与「notes」域的插件白名单（凭据/SSO 目录永不在此列） */
export const NOTES_PLUGIN_WHITELIST: string[] = [
  'mir-note',
  'mir-todo',
  'mir-flashcard',
  'mir-rss',
  'mir-calendar',
  'mir-weather',
  'mir-monitor',
  'mir-stock',
  'mir-journal',
  'mir-games',
  'mir-usage',
  'mir-pet'
]

/** notes 域内永远排除的文件（兜底：即使白名单目录里混进凭据也不导出） */
export const NOTES_FILE_EXCLUDES: string[] = [
  '(^|/)accounts\\.json$',
  '(^|/)sso-[^/]*\\.json$',
  '(^|/)secret[^/]*$',
  '(^|/)credential[^/]*$',
  '(^|/)[^/]*\\.key$',
  '(^|/)[^/]*\\.token$',
  '(^|/)node_modules(/|$)'
]

export const MIRPACK_DOMAINS: MirpackDomainSpec[] = [
  {
    id: 'settings',
    titleKey: 'dataTransfer.domain.settings',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    source: 'mir-state.json#settings',
    storeKeys: ['settings'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'models',
    titleKey: 'dataTransfer.domain.models',
    defaultIncluded: true,
    sensitive: true,
    requiresRestart: true,
    source: '~/.mir-harness/config.json',
    storeKeys: [],
    files: [{ root: 'home', path: '.mir-harness/config.json', json: true }],
    // apiKey 属于凭据：未勾选 credentials 时整条不导出，导入缺失时保留本地
    // v2 结构为 providers[].apiKey；保留 v1 的 apiKey / models[].apiKey 以兼容旧包
    credentialPaths: ['apiKey', 'models[].apiKey', 'providers[].apiKey'],
    arrayIdKeys: { models: 'id', providers: 'id' },
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'agents',
    titleKey: 'dataTransfer.domain.agents',
    defaultIncluded: true,
    sensitive: true,
    requiresRestart: true,
    source: 'mir-state.json#acp',
    storeKeys: ['acp'],
    files: [],
    credentialPaths: ['agents[].env', 'mcpServers[].env'],
    // mcpServers 的真实 identity 是 id（normalizeMcpServer 按 id 去重且要求 id 必填）
    arrayIdKeys: { agents: 'id', mcpServers: 'id' },
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'remote',
    titleKey: 'dataTransfer.domain.remote',
    defaultIncluded: true,
    sensitive: false,
    // 渲染层 remoteStore 只在启动时读一次快照（无 store.load 可重读），需要重启才完全生效
    requiresRestart: true,
    source: 'mir-state.json#remote.config',
    storeKeys: ['remote.config'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'projects',
    titleKey: 'dataTransfer.domain.projects',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    source: 'mir-state.json#projects,activeProjectId,itemOrder,pinnedOrder,pinnedPlugins',
    storeKeys: ['projects', 'activeProjectId', 'itemOrder', 'pinnedOrder', 'pinnedPlugins'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: { projects: 'path' },
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'memory',
    titleKey: 'dataTransfer.domain.memory',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    source: '~/.mir/assistant-memory.md + assistant-memory-archive/** + project-memory/**',
    storeKeys: [],
    files: [
      { root: 'home', path: '.mir/assistant-memory.md' },
      { root: 'home', path: '.mir/assistant-memory-archive', recursive: true },
      { root: 'home', path: '.mir/project-memory', recursive: true }
    ],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'skills',
    titleKey: 'dataTransfer.domain.skills',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    // 注意：是 ~/.agents/skills（复数，在加载链上），不是 ~/.mir/skills
    source: '~/.agents/skills/**',
    storeKeys: [],
    files: [{ root: 'home', path: '.agents/skills', recursive: true }],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'notes',
    titleKey: 'dataTransfer.domain.notes',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    source: '<userData>/plugin-data/<白名单插件>/**',
    storeKeys: [],
    files: [
      {
        root: 'userData',
        path: 'plugin-data',
        recursive: true,
        onlyDirs: NOTES_PLUGIN_WHITELIST,
        exclude: NOTES_FILE_EXCLUDES,
        substitute: true
      }
    ],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'tasks',
    titleKey: 'dataTransfer.domain.tasks',
    defaultIncluded: true,
    sensitive: false,
    requiresRestart: false,
    source: '<userData>/assistant-tasks/tasks.json + assistant-schedules/schedules.json',
    storeKeys: [],
    files: [
      { root: 'userData', path: 'assistant-tasks/tasks.json', json: true },
      { root: 'userData', path: 'assistant-schedules/schedules.json', json: true }
    ],
    // 定时任务的 webhookToken 是凭据
    credentialPaths: ['jobs[].webhookToken'],
    arrayIdKeys: { tasks: 'taskId', jobs: 'id', schedules: 'id' },
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'userscripts',
    titleKey: 'dataTransfer.domain.userscripts',
    defaultIncluded: true,
    sensitive: true,
    requiresRestart: false,
    source: '<userData>/userscripts/**（含 values，不含 cache）',
    storeKeys: [],
    files: [{ root: 'userData', path: 'userscripts', recursive: true, exclude: ['(^|/)cache(/|$)'] }],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'browser',
    titleKey: 'dataTransfer.domain.browser',
    defaultIncluded: false,
    sensitive: true,
    requiresRestart: false,
    source: 'mir-state.json#bookmarks,browserHistory,browserProjects',
    storeKeys: ['bookmarks', 'browserHistory', 'browserProjects'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'workspace',
    titleKey: 'dataTransfer.domain.workspace',
    defaultIncluded: false,
    sensitive: false,
    // 标签页 / 分屏树 / 终端会话是运行态数据，不支持导入后热重载
    requiresRestart: true,
    source: 'mir-state.json#tabs,paneTrees,tabGroups,layout,recentProjects,recentFiles,terminalSessions',
    storeKeys: ['tabs', 'paneTrees', 'tabGroups', 'layout', 'recentProjects', 'recentFiles', 'terminalSessions'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'plugins',
    titleKey: 'dataTransfer.domain.plugins',
    defaultIncluded: true,
    sensitive: false,
    // 插件启用状态变化后渲染层插件注册表不会热重载，需要重启
    requiresRestart: true,
    source: 'mir-state.json#plugins（仅启用状态，不含 node_modules）',
    storeKeys: ['plugins'],
    files: [],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent'
  },
  {
    id: 'credentials',
    titleKey: 'dataTransfer.domain.credentials',
    defaultIncluded: false,
    sensitive: true,
    requiresRestart: true,
    source: 'remote.*Creds / remote.webToken / remote.hostKeys + ~/.mir/ingress.json + ingress.token + mir-mail/accounts.json',
    storeKeys: [
      'remote.qqCreds',
      'remote.feishuCreds',
      'remote.wechatCreds',
      'remote.telegramCreds',
      'remote.webToken',
      'remote.hostKeys'
    ],
    files: [
      { root: 'home', path: '.mir/ingress.json' },
      { root: 'userData', path: 'assistant-schedules/ingress.token' },
      { root: 'userData', path: 'plugin-data/mir-mail/accounts.json' }
    ],
    credentialPaths: [],
    arrayIdKeys: {},
    defaultStrategy: 'merge-if-absent',
    forceEncryption: true
  }
]

const DOMAIN_INDEX: Map<MirpackDomain, MirpackDomainSpec> = new Map(
  MIRPACK_DOMAINS.map((spec) => [spec.id, spec])
)

export function getDomainSpec(id: string): MirpackDomainSpec | undefined {
  return DOMAIN_INDEX.get(id as MirpackDomain)
}

export function domainTitle(id: string): string {
  return getDomainSpec(id)?.titleKey ?? id
}

// ---------------------------------------------------------------------------
// 预设
// ---------------------------------------------------------------------------

export interface MirpackPreset {
  id: MirpackPresetId
  titleKey: string
  domains: MirpackDomain[]
  /** 预设是否强制包含 credentials（恒为 false：凭据永远要用户显式勾选） */
  defaultIncluded: boolean
}

const CONFIG_DOMAINS: MirpackDomain[] = ['settings', 'models', 'agents', 'remote', 'projects']
const KNOWLEDGE_DOMAINS: MirpackDomain[] = [
  ...CONFIG_DOMAINS,
  'memory',
  'skills',
  'notes',
  'tasks',
  'userscripts'
]
const FULL_DOMAINS: MirpackDomain[] = [...KNOWLEDGE_DOMAINS, 'browser', 'workspace', 'plugins']

export const MIRPACK_PRESETS: MirpackPreset[] = [
  { id: 'config', titleKey: 'dataTransfer.preset.config', domains: CONFIG_DOMAINS, defaultIncluded: false },
  { id: 'knowledge', titleKey: 'dataTransfer.preset.knowledge', domains: KNOWLEDGE_DOMAINS, defaultIncluded: true },
  { id: 'full', titleKey: 'dataTransfer.preset.full', domains: FULL_DOMAINS, defaultIncluded: false },
  { id: 'custom', titleKey: 'dataTransfer.preset.custom', domains: [], defaultIncluded: false }
]

/** 默认预设：配置 + 知识（<35MB） */
export const DEFAULT_MIRPACK_PRESET: MirpackPresetId = 'knowledge'

export function getPreset(id: string): MirpackPreset | undefined {
  return MIRPACK_PRESETS.find((p) => p.id === id)
}

/** 预设 → 域列表；credentials 永远不在预设里（必须显式勾选） */
export function domainsForPreset(preset: string): MirpackDomain[] {
  const found = getPreset(preset)
  if (!found) return [...getPreset(DEFAULT_MIRPACK_PRESET)!.domains]
  return [...found.domains]
}

/** 解析本次导出实际要收的域：显式 domains 优先，其次按 preset 展开 */
export function resolveSelectedDomains(input: {
  preset?: string
  domains?: string[]
}): MirpackDomain[] {
  const raw = Array.isArray(input.domains) && input.domains.length > 0
    ? input.domains
    : domainsForPreset(input.preset ?? DEFAULT_MIRPACK_PRESET)
  const seen = new Set<MirpackDomain>()
  for (const id of raw) {
    const spec = getDomainSpec(id)
    if (spec) seen.add(spec.id)
  }
  // 保持注册表顺序，保证同一选择产出一致的 manifest/字节顺序
  return MIRPACK_DOMAINS.map((spec) => spec.id).filter((id) => seen.has(id))
}

/** 是否必须加密（勾选了 credentials 域） */
export function requiresEncryption(domains: string[]): boolean {
  return domains.some((id) => getDomainSpec(id)?.forceEncryption === true)
}

// ---------------------------------------------------------------------------
// 硬黑名单（永不导出、永不导入覆盖）
// ---------------------------------------------------------------------------

export interface MirpackBlacklistRule {
  pattern: RegExp
  reason: string
  /** 仅当 credentials 域被显式导出时放行 */
  allowWithCredentials?: boolean
}

export const MIRPACK_BLACKLIST: MirpackBlacklistRule[] = [
  { pattern: /(^|\/)Partitions(\/|$)/i, reason: 'Chromium 分区存储（webview 运行时数据）' },
  { pattern: /(^|\/)Cookies(\/|$)/i, reason: 'Chromium Cookies' },
  { pattern: /(^|\/)Local Storage(\/|$)/i, reason: 'Chromium Local Storage' },
  { pattern: /(^|\/)IndexedDB(\/|$)/i, reason: 'Chromium IndexedDB' },
  { pattern: /(^|\/)Session Storage(\/|$)/i, reason: 'Chromium Session Storage' },
  { pattern: /(^|\/)WebStorage(\/|$)/i, reason: 'Chromium WebStorage' },
  { pattern: /(^|\/)hot-updates(\/|$)/i, reason: '热更新产物' },
  { pattern: /(^|\/)update-cache(\/|$)/i, reason: '更新缓存' },
  { pattern: /(^|\/)Code Cache(\/|$)/i, reason: 'Chromium 代码缓存' },
  { pattern: /(^|\/)GPUCache(\/|$)/i, reason: 'Chromium GPU 缓存' },
  { pattern: /(^|\/)Cache(\/|$)/i, reason: '缓存目录' },
  { pattern: /(^|\/)node_modules(\/|$)/i, reason: 'node_modules（插件依赖，可重装）' },
  { pattern: /(^|\/)acp-chats-index(\/|$)/i, reason: '会话全文索引（派生数据）' },
  { pattern: /(^|\/)\.mir\/mir-vault(\/|$)/i, reason: 'Vault 密钥库' },
  { pattern: /(^|\/)\.pi\/agent\/auth\.json$/i, reason: 'Pi Agent 凭据' },
  { pattern: /(^|\/)mir-state\.json$/i, reason: 'mir-state.json 按域拆分导出，不整文件搬运' },
  { pattern: /(^|\/)assistant-tasks\/outbox\.json$/i, reason: 'outbox 运行时队列' },
  { pattern: /(^|\/)assistant-tasks\/tasks\.log\.jsonl$/i, reason: '任务日志流水' },
  { pattern: /(^|\/)\.mir\/ingress\.json$/i, reason: '入站通道 token', allowWithCredentials: true },
  {
    pattern: /(^|\/)assistant-schedules\/ingress\.token$/i,
    reason: '入站通道 token',
    allowWithCredentials: true
  },
  {
    pattern: /(^|\/)plugin-data\/mir-mail\/accounts\.json$/i,
    reason: '邮箱账号凭据',
    allowWithCredentials: true
  },
  { pattern: /(^|\/)plugin-data\/mir-cloud-dev\/sso-[^/]*\.json$/i, reason: 'Cloud Dev SSO 凭据' }
]

/** 逻辑路径是否命中硬黑名单；命中返回原因，未命中返回 null */
export function blacklistReason(
  logicalPath: string,
  options: { allowCredentials?: boolean } = {}
): string | null {
  const rel = String(logicalPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(home|userData)\//, '')
  for (const rule of MIRPACK_BLACKLIST) {
    if (!rule.pattern.test(rel)) continue
    if (rule.allowWithCredentials && options.allowCredentials) continue
    return rule.reason
  }
  return null
}

// ---------------------------------------------------------------------------
// 逻辑路径工具
// ---------------------------------------------------------------------------

/** 逻辑路径是否合法（`home/...` 或 `userData/...`，无穿越、无绝对路径） */
export function isSafeLogicalPath(logical: string): boolean {
  if (typeof logical !== 'string' || !logical) return false
  if (logical.includes('\\') || logical.startsWith('/') || /^[a-zA-Z]:/.test(logical)) return false
  const parts = logical.split('/')
  if (parts[0] !== 'home' && parts[0] !== 'userData') return false
  if (parts.length < 2) return false
  return !parts.some((p) => p === '..' || p === '.' || p === '')
}

/** store 域在包内的逻辑路径（`userData/state/<domain>.json`） */
export function stateEntryLogical(domain: MirpackDomain | string): string {
  return `userData/state/${domain}.json`
}

/**
 * 逻辑路径是否属于该数据域的合法来源：
 * 要么等于该域的 state entry（`userData/state/<domain>.json`），
 * 要么落在该域 `spec.files` 声明的某个 root/path 前缀下。
 *
 * 用于拦截「把 schedules.json 标成 memory 域」这类跨域伪装（会绕过该域的合并与凭据保留）。
 */
export function isLogicalAllowedForDomain(domain: MirpackDomain | string, logical: string): boolean {
  const spec = getDomainSpec(domain)
  if (!spec) return false
  if (logical === stateEntryLogical(spec.id)) return true
  for (const source of spec.files) {
    const prefix = `${source.root}/${source.path}`
    if (logical === prefix) return true
    // 非递归条目是精确文件，不允许把 `assistant-memory.md/sub` 判成合法
    if (source.recursive === true && logical.startsWith(`${prefix}/`)) return true
  }
  return false
}

/** 逻辑路径 → 本机绝对路径；非法路径返回 null */
export function resolveLogicalPath(logical: string, roots: MirpackRoots): string | null {
  if (!isSafeLogicalPath(logical)) return null
  const [rootKey, ...rest] = logical.split('/')
  const base = rootKey === 'home' ? roots.home : roots.userData
  if (!base) return null
  return path.join(base, ...rest)
}

/** 本机绝对路径 → 逻辑路径（不在任何 root 下返回 null） */
export function toLogicalPath(absPath: string, roots: MirpackRoots): string | null {
  const normalized = absPath.replace(/\\/g, '/')
  const pairs: Array<[string, string]> = [
    ['userData', roots.userData],
    ['home', roots.home]
  ]
  for (const [key, root] of pairs) {
    const base = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!base) continue
    if (normalized === base) return key
    if (normalized.startsWith(`${base}/`)) return `${key}/${normalized.slice(base.length + 1)}`
  }
  return null
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function deepClone<T>(value: T): T {
  if (value === undefined) return value
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => deepEqual(item, b[i]))
  }
  if (typeof a === 'object') {
    const ra = a as Record<string, unknown>
    const rb = b as Record<string, unknown>
    const ka = Object.keys(ra)
    const kb = Object.keys(rb)
    if (ka.length !== kb.length) return false
    return ka.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && deepEqual(ra[k], rb[k]))
  }
  return false
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/** 数组条目的 identity：`id:<v>` / `taskId:<v>` / `path:<v>` / `name:<v>` */
export function identifyItem(item: unknown, idKey?: string): string | null {
  if (!isRecord(item)) return null
  const keys = idKey ? [idKey] : ['id', 'taskId', 'path', 'name']
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.trim()) return `${key}:${value}`
    if (typeof value === 'number' && Number.isFinite(value)) return `${key}:${value}`
  }
  return null
}

export function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

// ---------------------------------------------------------------------------
// root 占位符替换（只处理「值等于或以 root 开头」的字符串）
// ---------------------------------------------------------------------------

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

function rootEntries(roots: MirpackRoots): Array<{ placeholder: string; base: string }> {
  // userData 通常位于 home 之下，必须先匹配更长的 userData
  return [
    { placeholder: MIRPACK_PLACEHOLDER_USER_DATA, base: normalizeSlashes(String(roots.userData ?? '')) },
    { placeholder: MIRPACK_PLACEHOLDER_HOME, base: normalizeSlashes(String(roots.home ?? '')) }
  ].filter((item) => item.base.length > 1)
}

function mapStringsDeep<T>(value: T, fn: (input: string) => string): T {
  if (typeof value === 'string') return fn(value) as unknown as T
  if (Array.isArray(value)) return value.map((item) => mapStringsDeep(item, fn)) as unknown as T
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = mapStringsDeep(item, fn)
    return out as T
  }
  return value
}

/** 把本机 userData/home 绝对路径替换成 `${userData}` / `${home}` 占位符 */
export function substituteRoots<T>(value: T, roots: MirpackRoots): T {
  const entries = rootEntries(roots)
  if (entries.length === 0) return value
  return mapStringsDeep(value, (input) => {
    const normalized = normalizeSlashes(input)
    for (const { placeholder, base } of entries) {
      if (normalized === base) return placeholder
      if (normalized.startsWith(`${base}/`)) return `${placeholder}${normalized.slice(base.length)}`
    }
    return input
  })
}

/** 把 `${userData}` / `${home}` 占位符还原成本机绝对路径 */
export function restoreRoots<T>(value: T, roots: MirpackRoots): T {
  const entries = rootEntries(roots)
  if (entries.length === 0) return value
  const sep = path.sep
  return mapStringsDeep(value, (input) => {
    for (const { placeholder, base } of entries) {
      if (input === placeholder) return base
      if (input.startsWith(placeholder)) {
        const rest = input.slice(placeholder.length)
        if (!rest.startsWith('/') && !rest.startsWith('\\')) continue
        const nativeBase = base.split('/').join(sep)
        return nativeBase + rest.replace(/[\\/]+/g, sep)
      }
    }
    return input
  })
}

/** 扫描值里未被占位符化的本机绝对路径（只报告，不改写） */
export function scanAbsolutePaths(value: unknown, roots: MirpackRoots): string[] {
  const found: string[] = []
  const bases = rootEntries(roots).map((item) => item.base)
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      const normalized = normalizeSlashes(node)
      if (/^\/[A-Za-z0-9._-]+\//.test(normalized) || /^[A-Za-z]:\//.test(normalized)) {
        if (!bases.some((base) => normalized === base || normalized.startsWith(`${base}/`))) {
          found.push(node)
        }
      }
      return
    }
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (isRecord(node)) {
      for (const [key, item] of Object.entries(node)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        walk(item)
      }
    }
  }
  walk(value)
  return found
}

// ---------------------------------------------------------------------------
// 凭据字段路径（`a.b[].c` 语法）
// ---------------------------------------------------------------------------

export interface CredentialPathToken {
  key: string
  /** 该段是否为数组（`[]` 后缀） */
  each: boolean
}

export function parseCredentialPath(raw: string): CredentialPathToken[] {
  return String(raw ?? '')
    .split('.')
    .filter(Boolean)
    .map((segment) => {
      const each = segment.endsWith('[]')
      return { key: each ? segment.slice(0, -2) : segment, each }
    })
}

export interface CredentialSlot {
  get: () => unknown
  set: (value: unknown) => void
  del: () => void
  label: string
}

/** 解析路径到叶子槽位（`[]` 段展开为每个数组元素一个槽位） */
export function resolveCredentialSlots(
  root: unknown,
  tokens: CredentialPathToken[],
  prefix = ''
): CredentialSlot[] {
  let slots: CredentialSlot[] = [
    { get: () => root, set: () => {}, del: () => {}, label: prefix }
  ]
  for (const token of tokens) {
    const next: CredentialSlot[] = []
    for (const slot of slots) {
      const node = slot.get()
      if (!isRecord(node)) continue
      const rec = node as Record<string, unknown>
      if (token.each) {
        const arr = rec[token.key]
        if (!Array.isArray(arr)) continue
        arr.forEach((_, index) => {
          next.push({
            get: () => (rec[token.key] as unknown[])[index],
            set: (value: unknown) => {
              ;(rec[token.key] as unknown[])[index] = value
            },
            // 路径不会以 `[]` 结尾（删除整条数组项不在支持范围）
            del: () => {},
            label: `${slot.label}.${token.key}[${index}]`
          })
        })
      } else {
        next.push({
          get: () => rec[token.key],
          set: (value: unknown) => {
            rec[token.key] = value
          },
          del: () => {
            delete rec[token.key]
          },
          label: `${slot.label}.${token.key}`
        })
      }
    }
    slots = next
  }
  return slots
}

/**
 * 从数据里剔除凭据字段（导出且未勾选 credentials 时调用）。
 * 返回新对象 + 被剔除的字段标签列表（写进 manifest.excluded）。
 */
export function stripCredentials(
  domain: MirpackDomain | string,
  data: unknown
): { value: unknown; removed: string[] } {
  const spec = getDomainSpec(domain)
  const paths = spec?.credentialPaths ?? []
  if (paths.length === 0) return { value: data, removed: [] }
  const clone = deepClone(data)
  const removed: string[] = []
  for (const raw of paths) {
    const tokens = parseCredentialPath(raw)
    if (tokens.length === 0) continue
    for (const slot of resolveCredentialSlots(clone, tokens)) {
      const current = slot.get()
      if (isEmptyValue(current)) continue
      slot.del()
      removed.push(`${domain}.${raw}`)
    }
  }
  return { value: clone, removed }
}

/**
 * 凭据保留：incoming 里缺失（undefined / null / ''）的凭据字段，一律从 local 补回。
 * 这是「导入时包里没有的凭据一律保留本地值」的核心实现。
 */
export function preserveCredentials(
  domain: MirpackDomain | string,
  local: unknown,
  incoming: unknown
): { value: unknown; preserved: string[] } {
  const spec = getDomainSpec(domain)
  const paths = spec?.credentialPaths ?? []
  const value = deepClone(incoming)
  const preserved: string[] = []
  if (paths.length === 0) return { value, preserved }

  const walk = (
    localNode: unknown,
    tokens: CredentialPathToken[],
    getIncoming: () => unknown,
    setIncoming: (v: unknown) => void,
    label: string
  ): void => {
    if (tokens.length === 0) {
      const inc = getIncoming()
      if (isEmptyValue(inc) && !isEmptyValue(localNode)) {
        setIncoming(deepClone(localNode))
        preserved.push(label)
      }
      return
    }
    const [token, ...rest] = tokens
    const incomingNode = getIncoming()
    if (!isRecord(incomingNode)) return
    const incRec = incomingNode as Record<string, unknown>
    const locRec = isRecord(localNode) ? (localNode as Record<string, unknown>) : undefined

    if (token.each) {
      const incArr = incRec[token.key]
      if (!Array.isArray(incArr)) return
      const locArr = locRec?.[token.key]
      const idKey = spec?.arrayIdKeys?.[token.key]
      const localById = new Map<string, unknown>()
      if (Array.isArray(locArr)) {
        for (const item of locArr) {
          const id = identifyItem(item, idKey)
          if (id) localById.set(id, item)
        }
      }
      incArr.forEach((_, index) => {
        const item = incArr[index]
        const id = identifyItem(item, idKey)
        const localItem = id ? localById.get(id) : undefined
        walk(
          localItem,
          rest,
          () => incArr[index],
          (v) => {
            incArr[index] = v
          },
          `${label}.${token.key}[${id ?? index}]`
        )
      })
      return
    }

    if (rest.length === 0) {
      const inc = incRec[token.key]
      const loc = locRec?.[token.key]
      if (isEmptyValue(inc) && !isEmptyValue(loc)) {
        incRec[token.key] = deepClone(loc)
        preserved.push(`${label}.${token.key}`)
      }
      return
    }

    walk(
      locRec?.[token.key],
      rest,
      () => incRec[token.key],
      (v) => {
        incRec[token.key] = v
      },
      `${label}.${token.key}`
    )
  }

  for (const raw of paths) {
    const tokens = parseCredentialPath(raw)
    if (tokens.length === 0) continue
    walk(local, tokens, () => value, (v) => {
      if (isRecord(v) || Array.isArray(v)) return
    }, domain)
  }

  return { value, preserved }
}

// ---------------------------------------------------------------------------
// 合并（replace / merge-if-absent / skip；数组按 id 合并，同 id 默认保留本地）
// ---------------------------------------------------------------------------

export interface MergeOptions {
  /** 同 id 冲突时的处理：keep-local（默认）保留本地；incoming 取包内条目 */
  sameId?: 'keep-local' | 'incoming'
  /** 覆盖数组 identity 键（不传则用域声明 + 通用推断） */
  idKeys?: Record<string, string>
}

function mergeArray(
  field: string,
  local: unknown,
  incoming: unknown,
  strategy: MergeStrategy,
  options: MergeOptions,
  domainSpec?: MirpackDomainSpec
): unknown[] {
  const incArr = incoming as unknown[]
  const locArr = Array.isArray(local) ? (local as unknown[]) : []
  const idKey = options.idKeys?.[field] ?? domainSpec?.arrayIdKeys?.[field]
  const sameId = options.sameId ?? 'keep-local'

  const hasIdentity = incArr.some((item) => identifyItem(item, idKey) !== null)
  if (!hasIdentity) {
    if (strategy === 'replace') return deepClone(incArr)
    const result = [...locArr]
    for (const item of incArr) {
      if (!result.some((existing) => deepEqual(existing, item))) result.push(deepClone(item))
    }
    return result
  }

  const result = locArr.map((item) => deepClone(item))
  const indexById = new Map<string, number>()
  result.forEach((item, index) => {
    const id = identifyItem(item, idKey)
    if (id) indexById.set(id, index)
  })

  for (const item of incArr) {
    const id = identifyItem(item, idKey)
    if (!id) {
      if (strategy === 'replace') result.push(deepClone(item))
      else if (!result.some((existing) => deepEqual(existing, item))) result.push(deepClone(item))
      continue
    }
    const existingIndex = indexById.get(id)
    if (existingIndex === undefined) {
      indexById.set(id, result.length)
      result.push(deepClone(item))
      continue
    }
    if (sameId === 'incoming') {
      result[existingIndex] = deepClone(item)
    }
    // keep-local：同 id 保留本地（默认）
  }
  return result
}

function mergeValue(
  field: string,
  local: unknown,
  incoming: unknown,
  strategy: MergeStrategy,
  options: MergeOptions,
  domainSpec?: MirpackDomainSpec
): unknown {
  if (incoming === undefined) return local === undefined ? undefined : deepClone(local)
  if (Array.isArray(incoming)) {
    return mergeArray(field, local, incoming, strategy, options, domainSpec)
  }
  if (isRecord(incoming)) {
    const locRec = isRecord(local) ? (local as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    const keys = new Set<string>([...Object.keys(locRec), ...Object.keys(incoming)])
    for (const key of keys) {
      const inLocal = Object.prototype.hasOwnProperty.call(locRec, key)
      const inIncoming = Object.prototype.hasOwnProperty.call(incoming, key)
      if (!inIncoming) {
        out[key] = deepClone(locRec[key])
        continue
      }
      if (!inLocal) {
        out[key] = deepClone(incoming[key])
        continue
      }
      out[key] = mergeValue(key, locRec[key], incoming[key], strategy, options, domainSpec)
    }
    return out
  }
  // 标量
  if (local === undefined) return incoming
  if (strategy === 'replace') return incoming
  // merge-if-absent：本地有值（非空）就保留本地
  return isEmptyValue(local) ? incoming : local
}

/**
 * 按域合并本地值与包内值。
 * - `replace`：包内值覆盖本地（同 id 的数组项默认仍保留本地；凭据字段缺失时保留本地）
 * - `merge-if-absent`：本地有值就保留本地，只补缺失（数组只追加新 id）
 * - `skip`：原样返回本地
 */
export function mergeDomainDetailed(
  domain: MirpackDomain | string,
  localValue: unknown,
  incomingValue: unknown,
  strategy: MergeStrategy = 'merge-if-absent',
  options: MergeOptions = {}
): { value: unknown; preserved: string[] } {
  if (strategy === 'skip') return { value: localValue, preserved: [] }
  const spec = getDomainSpec(domain)
  const prepared = preserveCredentials(domain, localValue, incomingValue)
  const merged = mergeValue('', localValue, prepared.value, strategy, options, spec)
  return { value: merged, preserved: prepared.preserved }
}

export function mergeDomain(
  domain: MirpackDomain | string,
  localValue: unknown,
  incomingValue: unknown,
  strategy: MergeStrategy = 'merge-if-absent',
  options: MergeOptions = {}
): unknown {
  return mergeDomainDetailed(domain, localValue, incomingValue, strategy, options).value
}

// ---------------------------------------------------------------------------
// 差异计算（新增 / 覆盖 / 相同 / 冲突）
// ---------------------------------------------------------------------------

export type MirpackDiffKind = 'added' | 'overwritten' | 'same' | 'conflict' | 'local-only'

export interface MirpackDiffItem {
  path: string
  kind: MirpackDiffKind
  local?: unknown
  incoming?: unknown
}

export interface MirpackDiff {
  counts: {
    added: number
    overwritten: number
    same: number
    conflict: number
    localOnly: number
    /** 其中「merge-if-absent 且本地已有同名文件 → 保留本地不覆盖」的条目数（同时计入 same） */
    keptLocal: number
  }
  conflicts: MirpackDiffItem[]
  added: MirpackDiffItem[]
  overwritten: MirpackDiffItem[]
  /**
   * 保留本地的条目明细（kind 恒为 same）。
   * 注意：只有 `inspectImport` 会在文件型条目上填充它；`computeDiff` 只做值级差异，
   * 恒返回空数组（`counts.keptLocal` 恒为 0）。
   */
  keptLocal: MirpackDiffItem[]
}

export interface DiffOptions {
  idKeys?: Record<string, string>
  /** 限制列表长度（默认 200 条/类） */
  limit?: number
}

function diffValues(
  field: string,
  local: unknown,
  incoming: unknown,
  pathLabel: string,
  out: { added: MirpackDiffItem[]; overwritten: MirpackDiffItem[]; conflicts: MirpackDiffItem[] },
  counts: MirpackDiff['counts'],
  options: DiffOptions,
  domainSpec?: MirpackDomainSpec
): void {
  if (Array.isArray(incoming)) {
    const incArr = incoming
    const locArr = Array.isArray(local) ? (local as unknown[]) : []
    const idKey = options.idKeys?.[field] ?? domainSpec?.arrayIdKeys?.[field]
    const hasIdentity = incArr.some((item) => identifyItem(item, idKey) !== null)
    if (hasIdentity) {
      const localById = new Map<string, unknown>()
      for (const item of locArr) {
        const id = identifyItem(item, idKey)
        if (id) localById.set(id, item)
      }
      const incomingIds = new Set<string>()
      for (const item of incArr) {
        const id = identifyItem(item, idKey)
        const label = `${pathLabel}[${id ?? '?'}]`
        if (!id) {
          counts.added++
          out.added.push({ path: label, kind: 'added', incoming: item })
          continue
        }
        incomingIds.add(id)
        if (!localById.has(id)) {
          counts.added++
          out.added.push({ path: label, kind: 'added', incoming: item })
          continue
        }
        const localItem = localById.get(id)
        if (deepEqual(localItem, item)) {
          counts.same++
          continue
        }
        // 同 id 但内容不同 → 冲突（合并时默认保留本地）
        counts.conflict++
        out.conflicts.push({ path: label, kind: 'conflict', local: localItem, incoming: item })
      }
      for (const id of localById.keys()) {
        if (!incomingIds.has(id)) counts.localOnly++
      }
      return
    }
    // 无 identity：按叶子计数
    for (const item of incArr) {
      if (locArr.some((existing) => deepEqual(existing, item))) counts.same++
      else {
        counts.added++
        out.added.push({ path: `${pathLabel}[]`, kind: 'added', incoming: item })
      }
    }
    for (const item of locArr) {
      if (!incArr.some((existing) => deepEqual(existing, item))) counts.localOnly++
    }
    return
  }

  if (isRecord(incoming)) {
    const locRec = isRecord(local) ? (local as Record<string, unknown>) : {}
    for (const [key, value] of Object.entries(incoming)) {
      diffValues(
        key,
        locRec[key],
        value,
        pathLabel ? `${pathLabel}.${key}` : key,
        out,
        counts,
        options,
        domainSpec
      )
    }
    for (const key of Object.keys(locRec)) {
      if (!Object.prototype.hasOwnProperty.call(incoming, key)) counts.localOnly++
    }
    return
  }

  // 标量
  if (local === undefined || local === null) {
    counts.added++
    out.added.push({ path: pathLabel, kind: 'added', incoming })
    return
  }
  if (deepEqual(local, incoming)) {
    counts.same++
    return
  }
  if (isEmptyValue(local)) {
    counts.overwritten++
    out.overwritten.push({ path: pathLabel, kind: 'overwritten', local, incoming })
    return
  }
  counts.overwritten++
  out.overwritten.push({ path: pathLabel, kind: 'overwritten', local, incoming })
}

/**
 * 计算本地值与包内值的差异。
 *
 * 口径：
 * - 新增：包内有、本地没有
 * - 覆盖：本地有值且与包内不同（标量/对象键），合并时按策略会被覆盖
 * - 相同：值完全一致
 * - 冲突：数组同 id 条目内容不同（默认保留本地，不会丢本地数据）
 * - localOnly（附加计数）：只有本地有的条目（保持不动）
 * - keptLocal：computeDiff 不产生（恒 0 / 空数组），由 inspectImport 在
 *   merge-if-absent 且本地已有同名文件时填充
 */
export function computeDiff(
  localValue: unknown,
  incomingValue: unknown,
  options: DiffOptions & { domain?: string } = {}
): MirpackDiff {
  const counts = { added: 0, overwritten: 0, same: 0, conflict: 0, localOnly: 0, keptLocal: 0 }
  const out = {
    added: [] as MirpackDiffItem[],
    overwritten: [] as MirpackDiffItem[],
    conflicts: [] as MirpackDiffItem[]
  }
  const spec = options.domain ? getDomainSpec(options.domain) : undefined
  diffValues('', localValue, incomingValue, '', out, counts, options, spec)
  const limit = options.limit ?? 200
  return {
    counts,
    conflicts: out.conflicts.slice(0, limit),
    added: out.added.slice(0, limit),
    overwritten: out.overwritten.slice(0, limit),
    keptLocal: []
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface BuildManifestInput {
  appVersion: string
  channel: 'dev' | 'release'
  platform: string
  createdAt?: string
  preset?: string
  encrypted?: boolean
  domains: Array<{ id: MirpackDomain; entries: number; bytes: number; title?: string }>
  entries: MirpackEntry[]
  excluded?: MirpackExcluded[]
  redacted?: MirpackRedacted[]
}

export function buildManifest(input: BuildManifestInput): MirpackManifest {
  const domains: MirpackDomainInfo[] = input.domains.map((item) => ({
    id: item.id,
    title: item.title ?? domainTitle(item.id),
    entries: item.entries,
    bytes: item.bytes
  }))
  const entries: MirpackEntry[] = input.entries.map((entry) => ({
    logical: entry.logical,
    domain: entry.domain,
    size: entry.size,
    sha256: entry.sha256
  }))
  return {
    format: MIRPACK_FORMAT,
    formatVersion: MIRPACK_FORMAT_VERSION,
    appVersion: input.appVersion,
    channel: input.channel,
    platform: input.platform,
    createdAt: input.createdAt ?? new Date().toISOString(),
    preset: input.preset ?? DEFAULT_MIRPACK_PRESET,
    encrypted: input.encrypted === true,
    domains,
    entries,
    excluded: input.excluded ?? [],
    redacted: input.redacted ?? []
  }
}

/** 低版本 manifest 迁移表（当前只有 v1，表为空；新增版本时在这里登记） */
export const MIRPACK_MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {}

export interface ManifestValidationResult {
  ok: boolean
  error?: string
  manifest?: MirpackManifest
  migrated?: boolean
  fromVersion?: number
}

/**
 * 校验 manifest：formatVersion 高于当前一律拒绝；低于当前走迁移表。
 */
export function validateManifest(raw: unknown): ManifestValidationResult {
  if (!isRecord(raw)) return { ok: false, error: 'manifest 不是对象' }
  let data: Record<string, unknown> = raw
  const format = data.format
  if (format !== MIRPACK_FORMAT) {
    return { ok: false, error: `不是 .mirpack 包（format=${String(format)}）` }
  }
  const version = data.formatVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, error: `manifest.formatVersion 非法：${String(version)}` }
  }
  if (version > MIRPACK_FORMAT_VERSION) {
    return {
      ok: false,
      error: `包版本过高（formatVersion=${version}，当前仅支持 ${MIRPACK_FORMAT_VERSION}），请升级 MIR 后再导入`
    }
  }
  let migrated = false
  for (let v = version; v < MIRPACK_FORMAT_VERSION; v++) {
    const migrate = MIRPACK_MIGRATIONS[v]
    if (!migrate) {
      return { ok: false, error: `缺少 formatVersion ${v} → ${v + 1} 的迁移实现，拒绝导入` }
    }
    data = migrate(data)
    migrated = true
  }
  data = { ...data, formatVersion: MIRPACK_FORMAT_VERSION }

  const entriesRaw = data.entries
  if (!Array.isArray(entriesRaw)) return { ok: false, error: 'manifest.entries 不是数组' }
  const entries: MirpackEntry[] = []
  const seen = new Set<string>()
  for (const item of entriesRaw) {
    if (!isRecord(item)) return { ok: false, error: 'manifest.entries 含非法条目' }
    const logical = String(item.logical ?? '')
    if (!isSafeLogicalPath(logical)) {
      return { ok: false, error: `manifest.entries 含非法逻辑路径：${logical}` }
    }
    if (seen.has(logical)) return { ok: false, error: `manifest.entries 重复条目：${logical}` }
    seen.add(logical)
    const domain = String(item.domain ?? '')
    if (!getDomainSpec(domain)) return { ok: false, error: `manifest.entries 含未知数据域：${domain}` }
    if (!isLogicalAllowedForDomain(domain, logical)) {
      return {
        ok: false,
        error: `manifest.entries 的条目不属于所声明的数据域（${domain}）：${logical}`
      }
    }
    const sha256 = String(item.sha256 ?? '')
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      return { ok: false, error: `manifest.entries 的 sha256 非法：${logical}` }
    }
    const size = Number(item.size)
    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, error: `manifest.entries 的 size 非法：${logical}` }
    }
    entries.push({ logical, domain: domain as MirpackDomain, size, sha256 })
  }

  const domainsRaw = Array.isArray(data.domains) ? data.domains : []
  const domains: MirpackDomainInfo[] = []
  for (const item of domainsRaw) {
    if (!isRecord(item)) continue
    const id = String(item.id ?? '')
    if (!getDomainSpec(id)) continue
    domains.push({
      id: id as MirpackDomain,
      title: String(item.title ?? domainTitle(id)),
      entries: Number(item.entries) || 0,
      bytes: Number(item.bytes) || 0
    })
  }

  const manifest: MirpackManifest = {
    format: MIRPACK_FORMAT,
    formatVersion: MIRPACK_FORMAT_VERSION,
    appVersion: String(data.appVersion ?? ''),
    channel: data.channel === 'dev' ? 'dev' : 'release',
    platform: String(data.platform ?? ''),
    createdAt: String(data.createdAt ?? ''),
    preset: String(data.preset ?? DEFAULT_MIRPACK_PRESET),
    encrypted: data.encrypted === true,
    domains,
    entries,
    excluded: Array.isArray(data.excluded)
      ? (data.excluded as unknown[])
          .filter(isRecord)
          .map((item) => ({
            domain: String(item.domain ?? ''),
            path: String(item.path ?? ''),
            reason: String(item.reason ?? '')
          }))
      : [],
    redacted: Array.isArray(data.redacted)
      ? (data.redacted as unknown[])
          .filter(isRecord)
          .map((item) => ({ path: String(item.path ?? ''), reason: String(item.reason ?? '') }))
      : []
  }

  return {
    ok: true,
    manifest,
    migrated,
    fromVersion: version
  }
}

// ---------------------------------------------------------------------------
// 加密容器（`MIRPACK1\n` + 单行 JSON 头 + AES-256-GCM 密文）
// ---------------------------------------------------------------------------

export interface MirpackContainerHeader {
  v: number
  enc: boolean
  kdf?: 'scrypt'
  N?: number
  r?: number
  p?: number
  salt?: string
  iv?: string
  tag?: string
}

const MAGIC_BUF = Buffer.from(MIRPACK_MAGIC, 'ascii')

export function isEncryptedContainer(buffer: Buffer): boolean {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  return buf.length >= MAGIC_BUF.length && buf.subarray(0, MAGIC_BUF.length).equals(MAGIC_BUF)
}

/** 读取容器头（不解密，供 UI 判断是否需要口令） */
export function parseContainerHeader(buffer: Buffer): MirpackContainerHeader | null {
  if (!isEncryptedContainer(buffer)) return null
  const lineEnd = buffer.indexOf(0x0a, MAGIC_BUF.length)
  if (lineEnd === -1) throw new Error('mirpack 文件头损坏')
  const text = buffer.subarray(MAGIC_BUF.length, lineEnd).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('mirpack 文件头无法解析')
  }
  if (!isRecord(parsed)) throw new Error('mirpack 文件头无法解析')
  const header: MirpackContainerHeader = {
    v: Number(parsed.v) || 0,
    enc: parsed.enc === true
  }
  if (header.v !== MIRPACK_CONTAINER_VERSION) {
    throw new Error(`不支持的 mirpack 容器版本：${String(parsed.v)}`)
  }
  if (header.enc) {
    header.kdf = parsed.kdf === 'scrypt' ? 'scrypt' : undefined
    header.N = Number(parsed.N) || undefined
    header.r = Number(parsed.r) || undefined
    header.p = Number(parsed.p) || undefined
    header.salt = typeof parsed.salt === 'string' ? parsed.salt : undefined
    header.iv = typeof parsed.iv === 'string' ? parsed.iv : undefined
    header.tag = typeof parsed.tag === 'string' ? parsed.tag : undefined
  }
  return header
}

async function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number }
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    scryptCb(
      passphrase,
      salt,
      KEY_LEN,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, derived) => {
        if (error) reject(error)
        else resolve(derived as Buffer)
      }
    )
  })
}

/**
 * 打包容器。**未传口令时返回裸 tar.gz（不写任何 magic 头）**；
 * 传了口令则产出 `MIRPACK1\n` + JSON 头 + AES-256-GCM 密文。
 */
export async function createContainer(
  payload: Buffer,
  options: { passphrase?: string; kdf?: { N?: number; r?: number; p?: number } } = {}
): Promise<Buffer> {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const secret = typeof options.passphrase === 'string' ? options.passphrase : ''
  if (!secret) return data
  const params = {
    N: options.kdf?.N || MIRPACK_KDF_DEFAULTS.N,
    r: options.kdf?.r || MIRPACK_KDF_DEFAULTS.r,
    p: options.kdf?.p || MIRPACK_KDF_DEFAULTS.p
  }
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = await deriveKey(secret, salt, params)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN })
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  const tag = cipher.getAuthTag()
  const header: MirpackContainerHeader = {
    v: MIRPACK_CONTAINER_VERSION,
    enc: true,
    kdf: 'scrypt',
    N: params.N,
    r: params.r,
    p: params.p,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64')
  }
  return Buffer.concat([
    MAGIC_BUF,
    Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'),
    ciphertext
  ])
}

/**
 * 解析容器：裸 tar.gz 原样返回；`MIRPACK1\n` 容器则按需解密。
 * 口令错误 / 密文被篡改都会抛错（AES-GCM 认证标签校验）。
 */
export async function parseContainer(
  buffer: Buffer,
  options: { passphrase?: string } = {}
): Promise<{ payload: Buffer; encrypted: boolean; header: MirpackContainerHeader | null }> {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!isEncryptedContainer(buf)) {
    return { payload: buf, encrypted: false, header: null }
  }
  const header = parseContainerHeader(buf)
  const lineEnd = buf.indexOf(0x0a, MAGIC_BUF.length)
  const payload = buf.subarray(lineEnd + 1)
  if (!header || !header.enc) {
    return { payload, encrypted: false, header }
  }
  const secret = typeof options.passphrase === 'string' ? options.passphrase : ''
  if (!secret) throw new Error('该 .mirpack 已加密，需要提供口令')
  if (header.kdf !== 'scrypt') throw new Error(`不支持的密钥派生算法：${String(header.kdf)}`)
  const salt = Buffer.from(String(header.salt ?? ''), 'base64')
  const iv = Buffer.from(String(header.iv ?? ''), 'base64')
  const tag = Buffer.from(String(header.tag ?? ''), 'base64')
  if (salt.length !== SALT_LEN || iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('mirpack 文件头损坏')
  }
  const key = await deriveKey(secret, salt, {
    N: header.N || MIRPACK_KDF_DEFAULTS.N,
    r: header.r || MIRPACK_KDF_DEFAULTS.r,
    p: header.p || MIRPACK_KDF_DEFAULTS.p
  })
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN })
    decipher.setAuthTag(tag)
    return {
      payload: Buffer.concat([decipher.update(payload), decipher.final()]),
      encrypted: true,
      header
    }
  } catch {
    throw new Error('口令错误或 .mirpack 文件已损坏')
  }
}

/** 常量时间比较（自测/校验用） */
export function buffersEqual(a: Buffer, b: Buffer): boolean {
  const ba = Buffer.isBuffer(a) ? a : Buffer.from(a)
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}
