/**
 * `.mirpack` 打包（收集 → tar → gzip → 可选加密）。
 *
 * 纯 Node（fs / zlib / hotTar），**不 import electron**：store 读取通过 `ctx.readStoreKey` 注入，
 * 因此整个打包流程可以在 node 里直接自测。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'
import { createTarBuffer } from '../hotTar'
import {
  DEFAULT_MIRPACK_PRESET,
  MIRPACK_DOMAINS,
  MIRPACK_MANIFEST_ENTRY,
  blacklistReason,
  buildManifest,
  createContainer,
  domainTitle,
  domainsForPreset,
  isSafeLogicalPath,
  requiresEncryption,
  resolveSelectedDomains,
  scanAbsolutePaths,
  sha256Hex,
  stateEntryLogical,
  stripCredentials,
  substituteRoots,
  type MirpackDomain,
  type MirpackDomainSpec,
  type MirpackEntry,
  type MirpackExcluded,
  type MirpackFileSource,
  type MirpackManifest,
  type MirpackRedacted,
  type MirpackRoots
} from '../../shared/mirpack'

/** 单文件上限：超过就跳过（防止把超大日志/二进制塞进包） */
const MAX_FILE_BYTES = 64 * 1024 * 1024
/** 单域最多记录的 redacted 条数（避免 manifest 被大量路径撑爆） */
const MAX_REDACTED_PER_DOMAIN = 20

export interface PackContext {
  roots: MirpackRoots
  appVersion: string
  channel: 'dev' | 'release'
  platform: string
  /** 读 mir-state.json 的 store 键（支持点号路径）；未配置的键返回 undefined */
  readStoreKey: (key: string) => unknown
}

export interface CollectedEntry {
  logical: string
  domain: MirpackDomain
  data: Buffer
}

export interface CollectResult {
  entries: CollectedEntry[]
  excluded: MirpackExcluded[]
  redacted: MirpackRedacted[]
  domains: Array<{ id: MirpackDomain; title: string; entries: number; bytes: number }>
}

export interface CollectOptions {
  /** 是否包含凭据（勾选 credentials 域） */
  includeCredentials?: boolean
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/')
}

function compileExcludes(patterns: string[] | undefined): RegExp[] {
  return (patterns ?? []).map((source) => new RegExp(source, 'i'))
}

function looksLikeText(buf: Buffer): boolean {
  if (buf.length === 0) return true
  if (buf.length > 2 * 1024 * 1024) return false
  const sample = buf.subarray(0, Math.min(buf.length, 1024))
  for (const byte of sample) {
    if (byte === 0) return false
  }
  return true
}

/** 在纯文本里找形如 `/Users/xxx/...`、`/home/xxx/...`、`C:\Users\...` 的本机绝对路径（只报告不改写） */
function scanTextPaths(text: string, roots: MirpackRoots): string[] {
  const bases = [roots.home, roots.userData]
    .filter(Boolean)
    .map((item) => toPosix(String(item)).replace(/\/+$/, ''))
  const found: string[] = []
  const re = /(?:^|[\s"'`(:=])((?:\/(?:Users|home|root|var|opt|private|tmp)|[A-Za-z]:\\[A-Za-z0-9._-]+)[^\s"'`)\]]*)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const candidate = match[1]
    if (bases.some((base) => toPosix(candidate) === base || toPosix(candidate).startsWith(`${base}/`))) continue
    found.push(candidate)
    if (found.length >= 5) break
  }
  return found
}

/** 解析 JSON 并做 root 占位符替换；内容没变化时返回 null（保持原字节） */
function substituteJsonBuffer(
  buf: Buffer,
  roots: MirpackRoots
): { value: unknown; changed: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'))
    const substituted = substituteRoots(parsed, roots)
    const changed = JSON.stringify(substituted) !== JSON.stringify(parsed)
    return { value: substituted, changed }
  } catch {
    return null
  }
}

function collectStoreDomain(
  ctx: PackContext,
  spec: MirpackDomainSpec,
  includeCredentials: boolean,
  out: CollectResult
): void {
  const data: Record<string, unknown> = {}
  for (const key of spec.storeKeys) {
    const value = ctx.readStoreKey(key)
    if (value !== undefined) data[key] = value
  }
  if (Object.keys(data).length === 0) return

  // 先做 root 占位符替换，再按「域的凭据字段路径」逐个 store 键剔除凭据
  // （凭据路径是相对该域的数据根声明的，例如 agents 域 = acp 配置对象本身）
  const substituted = substituteRoots(data, ctx.roots)
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(substituted)) {
    if (includeCredentials) {
      payload[key] = value
      continue
    }
    const stripped = stripCredentials(spec.id, value)
    payload[key] = stripped.value
    for (const label of stripped.removed) {
      out.excluded.push({
        domain: spec.id,
        path: label,
        reason: '凭据字段默认不导出（未勾选「包含凭据」）'
      })
    }
  }
  for (const abs of scanAbsolutePaths(payload, ctx.roots)) {
    if (out.redacted.length >= MAX_REDACTED_PER_DOMAIN) break
    out.redacted.push({ path: `${spec.id}`, reason: `含未改写本机绝对路径：${abs}` })
  }

  const buffer = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  out.entries.push({
    logical: stateEntryLogical(spec.id),
    domain: spec.id,
    data: buffer
  })
}

function collectFile(
  ctx: PackContext,
  spec: MirpackDomainSpec,
  source: MirpackFileSource,
  absPath: string,
  relFromRoot: string,
  includeCredentials: boolean,
  out: CollectResult
): void {
  const logical = `${source.root}/${relFromRoot}`
  if (!isSafeLogicalPath(logical)) {
    out.excluded.push({ domain: spec.id, path: logical, reason: '非法逻辑路径' })
    return
  }
  // 凭据黑名单放行只看「该域是不是 credentials」，不看整包是否选了凭据
  const allowCredentials = spec.id === 'credentials' && includeCredentials
  const blocked = blacklistReason(logical, { allowCredentials })
  if (blocked) {
    out.excluded.push({ domain: spec.id, path: logical, reason: blocked })
    return
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(absPath)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    out.excluded.push({ domain: spec.id, path: logical, reason: '符号链接不导出' })
    return
  }
  if (!stat.isFile()) return
  if (stat.size > MAX_FILE_BYTES) {
    out.excluded.push({ domain: spec.id, path: logical, reason: `文件过大（${stat.size} 字节）` })
    return
  }

  let raw: Buffer
  try {
    raw = fs.readFileSync(absPath)
  } catch (error) {
    out.excluded.push({
      domain: spec.id,
      path: logical,
      reason: `读取失败：${String((error as Error)?.message ?? error)}`
    })
    return
  }

  let data = raw
  if (source.json) {
    const parsed = substituteJsonBuffer(raw, ctx.roots)
    if (parsed) {
      let value: unknown = parsed.value
      if (!includeCredentials) {
        const stripped = stripCredentials(spec.id, value)
        value = stripped.value
        for (const label of stripped.removed) {
          out.excluded.push({
            domain: spec.id,
            path: label,
            reason: '凭据字段默认不导出（未勾选「包含凭据」）'
          })
        }
      }
      for (const abs of scanAbsolutePaths(value, ctx.roots)) {
        if (out.redacted.length >= MAX_REDACTED_PER_DOMAIN) break
        out.redacted.push({ path: logical, reason: `含未改写本机绝对路径：${abs}` })
      }
      data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    } else {
      // 声明为 JSON 配置但解析不了：不纳入包（否则导入端无法做合并/校验）
      out.excluded.push({ domain: spec.id, path: logical, reason: 'JSON 解析失败，未纳入包' })
      return
    }
  } else if (source.substitute) {
    const parsed = substituteJsonBuffer(raw, ctx.roots)
    if (parsed) {
      if (parsed.changed) data = Buffer.from(`${JSON.stringify(parsed.value, null, 2)}\n`, 'utf8')
      for (const abs of scanAbsolutePaths(parsed.value, ctx.roots)) {
        if (out.redacted.length >= MAX_REDACTED_PER_DOMAIN) break
        out.redacted.push({ path: logical, reason: `含未改写本机绝对路径：${abs}` })
      }
    }
  } else if (looksLikeText(raw)) {
    for (const abs of scanTextPaths(raw.toString('utf8'), ctx.roots)) {
      if (out.redacted.length >= MAX_REDACTED_PER_DOMAIN) break
      out.redacted.push({ path: logical, reason: `含未改写本机绝对路径：${abs}` })
    }
  }

  out.entries.push({ logical, domain: spec.id, data })
}

function walkSource(
  ctx: PackContext,
  spec: MirpackDomainSpec,
  source: MirpackFileSource,
  includeCredentials: boolean,
  out: CollectResult
): void {
  const base = source.root === 'home' ? ctx.roots.home : ctx.roots.userData
  if (!base) return
  const absSource = path.join(base, ...source.path.split('/'))
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(absSource)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) return

  if (stat.isFile()) {
    collectFile(ctx, spec, source, absSource, source.path, includeCredentials, out)
    return
  }
  if (!stat.isDirectory()) return

  const excludes = compileExcludes(source.exclude)
  const onlyDirs = source.onlyDirs ? new Set(source.onlyDirs) : null
  const maxDepth = source.recursive ? Number.POSITIVE_INFINITY : 1

  const walk = (dir: string, relDir: string, depth: number): void => {
    if (depth > maxDepth) return
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const dirent of names) {
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name
      if (excludes.some((re) => re.test(rel))) continue
      const abs = path.join(dir, dirent.name)
      if (dirent.isSymbolicLink()) {
        out.excluded.push({
          domain: spec.id,
          path: `${source.root}/${source.path}/${rel}`,
          reason: '符号链接不导出'
        })
        continue
      }
      if (dirent.isDirectory()) {
        // onlyDirs 只作用于 source.path 的直接子目录
        if (depth === 0 && onlyDirs && !onlyDirs.has(dirent.name)) continue
        walk(abs, rel, depth + 1)
        continue
      }
      if (!dirent.isFile()) continue
      const relFromRoot = `${source.path}/${rel}`
      collectFile(ctx, spec, source, abs, relFromRoot, includeCredentials, out)
    }
  }

  walk(absSource, '', 0)
}

/**
 * 收集选中域的全部条目（内存 buffer 列表 + manifest 元信息）。
 */
export function collectDomainEntries(
  ctx: PackContext,
  domains: MirpackDomain[],
  options: CollectOptions = {}
): CollectResult {
  const selected = new Set<MirpackDomain>(domains)
  const includeCredentials = options.includeCredentials === true || selected.has('credentials')
  const out: CollectResult = { entries: [], excluded: [], redacted: [], domains: [] }

  for (const spec of MIRPACK_DOMAINS) {
    if (!selected.has(spec.id)) continue
    const before = out.entries.length

    if (spec.storeKeys.length > 0) collectStoreDomain(ctx, spec, includeCredentials, out)
    for (const source of spec.files) walkSource(ctx, spec, source, includeCredentials, out)

    const mine = out.entries.slice(before)
    if (mine.length === 0) {
      out.excluded.push({ domain: spec.id, path: spec.source, reason: '本机无数据，未打包' })
      continue
    }
    out.domains.push({
      id: spec.id,
      title: domainTitle(spec.id),
      entries: mine.length,
      bytes: mine.reduce((sum, entry) => sum + entry.data.length, 0)
    })
  }

  // 确定性排序，保证同一选择产出稳定字节序
  out.entries.sort((a, b) => (a.logical < b.logical ? -1 : a.logical > b.logical ? 1 : 0))
  return out
}

export interface BuildPackOptions {
  preset?: string
  domains?: string[]
  includeCredentials?: boolean
  passphrase?: string
}

export interface BuildPackResult {
  buffer: Buffer
  manifest: MirpackManifest
  entries: MirpackEntry[]
  encrypted: boolean
  excluded: MirpackExcluded[]
  redacted: MirpackRedacted[]
}

/**
 * 导出前的加密预校验（弹保存框前就能拦住）：
 * 选了强制加密域（credentials）却没给口令 → 返回错误文案，否则返回 null。
 */
export function checkPackEncryption(options: BuildPackOptions): string | null {
  const requested =
    Array.isArray(options.domains) && options.domains.length > 0
      ? [...options.domains]
      : domainsForPreset(options.preset ?? DEFAULT_MIRPACK_PRESET)
  if (options.includeCredentials && !requested.includes('credentials')) requested.push('credentials')
  const selected = resolveSelectedDomains({ preset: options.preset, domains: requested })
  const passphrase = typeof options.passphrase === 'string' ? options.passphrase : ''
  if (requiresEncryption(selected) && !passphrase) {
    return '导出凭据必须设置口令加密（未勾选「包含凭据」时才允许不加密）'
  }
  return null
}

/**
 * 打出一个完整的 `.mirpack`（tar.gz，传了口令则包一层加密容器）。
 */
export async function buildPack(ctx: PackContext, options: BuildPackOptions = {}): Promise<BuildPackResult> {
  const encryptionError = checkPackEncryption(options)
  if (encryptionError) throw new Error(encryptionError)
  const requested =
    Array.isArray(options.domains) && options.domains.length > 0
      ? [...options.domains]
      : domainsForPreset(options.preset ?? DEFAULT_MIRPACK_PRESET)
  if (options.includeCredentials && !requested.includes('credentials')) requested.push('credentials')
  const selected = resolveSelectedDomains({ preset: options.preset, domains: requested })

  const passphrase = typeof options.passphrase === 'string' ? options.passphrase : ''

  const collected = collectDomainEntries(ctx, selected, {
    includeCredentials: selected.includes('credentials')
  })

  const entries: MirpackEntry[] = collected.entries.map((entry) => ({
    logical: entry.logical,
    domain: entry.domain,
    size: entry.data.length,
    sha256: sha256Hex(entry.data)
  }))

  const encrypted = passphrase.length > 0
  const manifest = buildManifest({
    appVersion: ctx.appVersion,
    channel: ctx.channel,
    platform: ctx.platform,
    preset: options.preset ?? 'custom',
    encrypted,
    domains: collected.domains,
    entries,
    excluded: collected.excluded,
    redacted: collected.redacted
  })

  const tarEntries = [
    { name: MIRPACK_MANIFEST_ENTRY, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
    ...collected.entries.map((entry) => ({ name: entry.logical, data: entry.data }))
  ]
  const tar = createTarBuffer(tarEntries)
  const gz = gzipSync(tar, { level: 9 })
  const buffer = await createContainer(gz, { passphrase: encrypted ? passphrase : undefined })

  return {
    buffer,
    manifest,
    entries,
    encrypted,
    excluded: collected.excluded,
    redacted: collected.redacted
  }
}

/** 导出默认文件名：mir-backup-<version>-<YYYYMMDD-HHmm>.mirpack */
export function defaultPackFileName(version: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `mir-backup-${version}-${stamp}.mirpack`
}

/** 供 UI 展示的域清单（从注册表派生，单一真相源） */
export function domainSummaries(): Array<{
  id: MirpackDomain
  titleKey: string
  defaultIncluded: boolean
  sensitive: boolean
  requiresRestart: boolean
  source: string
  forceEncryption: boolean
}> {
  return MIRPACK_DOMAINS.map((spec) => ({
    id: spec.id,
    titleKey: spec.titleKey,
    defaultIncluded: spec.defaultIncluded,
    sensitive: spec.sensitive,
    requiresRestart: spec.requiresRestart,
    source: spec.source,
    forceEncryption: spec.forceEncryption === true
  }))
}
