/**
 * 导入执行：plan（本地值 vs 包内值）→ 预检 diff → 写前快照 → 按 perDomain 策略合并写入 → 失败自动回滚。
 *
 * 关键约束：
 * - 合并逻辑全部在我们这边做完（现有 setter 是整数组替换，直接调用会把本地凭据冲掉）
 * - 凭据字段：包里缺失的一律保留本地值（`mergeDomainDetailed` 内置 preserveCredentials）
 * - store 键写入尽量走现有 setter（`setAcpConfig` / `setRemoteConfig`）以保留归一化，通过 hooks 注入
 *
 * 纯 Node，不 import electron（store / setter 都由调用方注入）。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  blacklistReason,
  computeDiff,
  deepEqual,
  getDomainSpec,
  isLogicalAllowedForDomain,
  mergeDomainDetailed,
  restoreRoots,
  resolveLogicalPath,
  sha256Hex,
  stateEntryLogical,
  validateManifest,
  type MergeStrategy,
  type MirpackDiff,
  type MirpackDomain,
  type MirpackDomainSpec,
  type MirpackEntry,
  type MirpackFileSource,
  type MirpackManifest,
  type MirpackRoots
} from '../../shared/mirpack'
import { normalizeHarnessConfig } from '../../shared/harness'
import {
  createSnapshot,
  DEFAULT_KEEP_SNAPSHOTS,
  deleteSnapshot,
  pruneSnapshots,
  rollbackSnapshot,
  type StoreLike
} from './snapshot'

export interface ApplyHooks {
  /** 写入 ACP 配置（走现有 setter 保留归一化 / 剔除内置引擎） */
  setAcpConfig?: (patch: Record<string, unknown>) => void
  /** 写入远程控制配置（走现有 setter 保留归一化） */
  setRemoteConfig?: (patch: Record<string, unknown>) => void
  /** 其它 store 键写完后回调（settings 需要刷新菜单 / 代理 / 图标） */
  afterStoreWrite?: (key: string, value: unknown) => void
}

export interface ImportEntry {
  logical: string
  data: Buffer
}

export interface PlanInput {
  roots: MirpackRoots
  store: StoreLike
  manifest: MirpackManifest
  entries: ImportEntry[]
  /** 每域策略：replace / merge-if-absent / skip（缺省用域声明的 defaultStrategy） */
  perDomain?: Record<string, MergeStrategy>
}

type FileMode = 'json' | 'substitute' | 'raw'

interface StorePlanItem {
  key: string
  local: unknown
  incoming: unknown
  merged: unknown
  preserved: string[]
}

interface FilePlanItem {
  logical: string
  mode: FileMode
  targetPath: string
  incomingData: Buffer
  incomingJson?: unknown
  localJson?: unknown
  mergedJson?: unknown
  preserved: string[]
  /** 本地是否已存在同名文件 */
  localExists: boolean
  /** merge-if-absent 且本地已有同名文件 → 保留本地（写入时跳过该文件） */
  keepLocal: boolean
}

export interface DomainPlan {
  domain: MirpackDomain
  spec: MirpackDomainSpec
  strategy: MergeStrategy
  store: StorePlanItem[]
  files: FilePlanItem[]
  skippedReason?: string
}

function findFileSource(spec: MirpackDomainSpec, logical: string): MirpackFileSource | null {
  for (const source of spec.files) {
    const prefix = `${source.root}/${source.path}`
    if (logical === prefix) return source
    // 与 mirpack.ts 的 isLogicalAllowedForDomain 对齐：非 recursive 条目是精确文件，
    // 不允许把 `assistant-memory.md/sub` 之类的子路径归到它名下。
    if (source.recursive === true && logical.startsWith(`${prefix}/`)) return source
  }
  return null
}

function fileMode(source: MirpackFileSource | null): FileMode {
  if (!source) return 'raw'
  if (source.json) return 'json'
  if (source.substitute) return 'substitute'
  return 'raw'
}

function readLocalJson(absPath: string): unknown {
  try {
    const raw = fs.readFileSync(absPath, 'utf8')
    if (!raw.trim()) return undefined
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** 目标路径是否已存在一个普通文件（目录不算） */
function localFileExists(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile()
  } catch {
    return false
  }
}

function parseJsonBuffer(buf: Buffer): unknown {
  try {
    const text = buf.toString('utf8')
    if (!text.trim()) return undefined
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * 生成导入计划（不做任何写盘）。inspect 与 apply 共用同一份计划，保证「看到的」就是「会做的」。
 */
export function planImport(input: PlanInput): { plans: DomainPlan[]; errors: string[] } {
  const errors: string[] = []
  const plans: DomainPlan[] = []
  const byLogical = new Map<string, Buffer>()
  for (const entry of input.entries) byLogical.set(entry.logical, entry.data)

  for (const domainInfo of input.manifest.domains) {
    const spec = getDomainSpec(domainInfo.id)
    if (!spec) {
      errors.push(`未知数据域：${String(domainInfo.id)}`)
      continue
    }
    const strategy = input.perDomain?.[spec.id] ?? spec.defaultStrategy
    const plan: DomainPlan = { domain: spec.id, spec, strategy, store: [], files: [] }

    if (strategy === 'skip') {
      plan.skippedReason = '用户选择跳过'
      plans.push(plan)
      continue
    }

    const stateLogical = stateEntryLogical(spec.id)
    const stateBuf = byLogical.get(stateLogical)
    if (stateBuf) {
      const parsed = parseJsonBuffer(stateBuf)
      const restored = restoreRoots(parsed, input.roots)
      if (!restored || typeof restored !== 'object' || Array.isArray(restored)) {
        errors.push(`${spec.id}：状态条目不是合法的 JSON 对象`)
      } else {
        const allowedKeys = new Set(spec.storeKeys)
        for (const [key, incoming] of Object.entries(restored as Record<string, unknown>)) {
          // 只允许写该域声明的 store 键，防止伪造 state 条目跨域写其它域的键
          if (!allowedKeys.has(key)) {
            errors.push(`${spec.id}：状态条目含未声明的 store 键 ${key}`)
            continue
          }
          const local = input.store.get(key)
          const { value: merged, preserved } = mergeDomainDetailed(spec.id, local, incoming, strategy)
          plan.store.push({ key, local, incoming, merged, preserved })
        }
      }
    }

    for (const entry of input.manifest.entries) {
      if (entry.domain !== spec.id) continue
      if (entry.logical === stateLogical) continue
      // 防御性校验：条目逻辑路径必须属于该域声明的来源（与 validateManifest 一致）
      if (!isLogicalAllowedForDomain(spec.id, entry.logical)) {
        errors.push(`${spec.id}：条目不属于该数据域 ${entry.logical}`)
        continue
      }
      const data = byLogical.get(entry.logical)
      if (!data) {
        errors.push(`${spec.id}：包内缺少条目 ${entry.logical}`)
        continue
      }
      const targetPath = resolveLogicalPath(entry.logical, input.roots)
      if (!targetPath) {
        errors.push(`${spec.id}：非法逻辑路径 ${entry.logical}`)
        continue
      }
      const source = findFileSource(spec, entry.logical)
      const mode = fileMode(source)
      const exists = localFileExists(targetPath)
      const item: FilePlanItem = {
        logical: entry.logical,
        mode,
        targetPath,
        incomingData: data,
        preserved: [],
        localExists: exists,
        keepLocal: false
      }
      if (mode === 'json') {
        const incomingJson = restoreRoots(parseJsonBuffer(data), input.roots)
        const localJson = readLocalJson(targetPath)
        // 本地 JSON 解析不了时无法合并：merge-if-absent 下宁可保留本地不覆盖
        if (strategy === 'merge-if-absent' && exists && localJson === undefined) {
          item.keepLocal = true
          item.incomingJson = incomingJson
          plan.files.push(item)
          continue
        }
        const { value: mergedJson, preserved } = mergeDomainDetailed(
          spec.id,
          localJson,
          incomingJson,
          strategy
        )
        item.incomingJson = incomingJson
        item.localJson = localJson
        item.mergedJson = mergedJson
        item.preserved = preserved
      } else if (mode === 'substitute') {
        item.incomingJson = restoreRoots(parseJsonBuffer(data), input.roots)
        item.localJson = readLocalJson(targetPath)
        // 文件型条目（memory / skills / notes / userscripts …）：merge-if-absent 下本地已存在则不覆盖
        item.keepLocal = strategy === 'merge-if-absent' && exists
      } else {
        item.keepLocal = strategy === 'merge-if-absent' && exists
      }
      plan.files.push(item)
    }

    plans.push(plan)
  }

  return { plans, errors }
}

// ---------------------------------------------------------------------------
// 预检（dry-run）
// ---------------------------------------------------------------------------

export interface DomainInspect {
  domain: MirpackDomain
  title: string
  strategy: MergeStrategy
  entries: number
  bytes: number
  skippedReason?: string
  diff: MirpackDiff
  preservedCredentials: string[]
}

export interface InspectResult {
  ok: boolean
  errors: string[]
  domains: DomainInspect[]
  totals: {
    added: number
    overwritten: number
    same: number
    conflict: number
    localOnly: number
    keptLocal: number
  }
  conflicts: Array<{ domain: string; path: string; local?: unknown; incoming?: unknown }>
}

function emptyDiff(): MirpackDiff {
  return {
    counts: { added: 0, overwritten: 0, same: 0, conflict: 0, localOnly: 0, keptLocal: 0 },
    conflicts: [],
    added: [],
    overwritten: [],
    keptLocal: []
  }
}

function accumulateDiff(target: MirpackDiff, delta: MirpackDiff): void {
  target.counts.added += delta.counts.added
  target.counts.overwritten += delta.counts.overwritten
  target.counts.same += delta.counts.same
  target.counts.conflict += delta.counts.conflict
  target.counts.localOnly += delta.counts.localOnly
  target.counts.keptLocal += delta.counts.keptLocal
  target.conflicts.push(...delta.conflicts)
  target.added.push(...delta.added)
  target.overwritten.push(...delta.overwritten)
  target.keptLocal.push(...delta.keptLocal)
}

/**
 * 导入前 dry-run：算出每域的新增 / 覆盖 / 相同 / 冲突，以及会被保留的本地凭据字段。
 */
export function inspectImport(input: PlanInput): InspectResult {
  const { plans, errors } = planImport(input)
  const domains: DomainInspect[] = []
  const totals = { added: 0, overwritten: 0, same: 0, conflict: 0, localOnly: 0, keptLocal: 0 }
  const conflicts: InspectResult['conflicts'] = []

  for (const plan of plans) {
    const diff = emptyDiff()
    const info = input.manifest.domains.find((item) => item.id === plan.domain)
    const preserved: string[] = []

    for (const item of plan.store) {
      accumulateDiff(diff, computeDiff(item.local, item.incoming, { domain: plan.domain }))
      preserved.push(...item.preserved)
    }
    for (const item of plan.files) {
      if (item.mode === 'json' && !item.keepLocal) {
        accumulateDiff(diff, computeDiff(item.localJson, item.incomingJson, { domain: plan.domain }))
      } else {
        // 文件型条目：不存在 → 新增；字节相同 → 相同；
        // merge-if-absent 且本地已有同名文件 → 保留本地（计入 same + keptLocal，不写盘）
        let localBytes: Buffer | null = null
        try {
          localBytes = fs.readFileSync(item.targetPath)
        } catch {
          localBytes = null
        }
        if (item.keepLocal) {
          diff.counts.same++
          diff.counts.keptLocal++
          diff.keptLocal.push({
            path: item.logical,
            kind: 'same',
            local: localBytes?.length,
            incoming: item.incomingData.length
          })
        } else if (localBytes === null) {
          diff.counts.added++
          diff.added.push({ path: item.logical, kind: 'added', incoming: item.incomingData.length })
        } else if (localBytes.equals(item.incomingData)) {
          diff.counts.same++
        } else {
          diff.counts.overwritten++
          diff.overwritten.push({
            path: item.logical,
            kind: 'overwritten',
            local: localBytes.length,
            incoming: item.incomingData.length
          })
        }
      }
      preserved.push(...item.preserved)
    }

    totals.added += diff.counts.added
    totals.overwritten += diff.counts.overwritten
    totals.same += diff.counts.same
    totals.conflict += diff.counts.conflict
    totals.localOnly += diff.counts.localOnly
    totals.keptLocal += diff.counts.keptLocal
    for (const conflict of diff.conflicts) {
      conflicts.push({ domain: plan.domain, path: conflict.path, local: conflict.local, incoming: conflict.incoming })
    }

    domains.push({
      domain: plan.domain,
      title: info?.title ?? plan.domain,
      strategy: plan.strategy,
      entries: info?.entries ?? plan.files.length + plan.store.length,
      bytes: info?.bytes ?? 0,
      ...(plan.skippedReason ? { skippedReason: plan.skippedReason } : {}),
      diff,
      preservedCredentials: [...new Set(preserved)]
    })
  }

  return { ok: errors.length === 0, errors, domains, totals, conflicts }
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

export interface ApplyInput extends PlanInput {
  hooks?: ApplyHooks
  appVersion?: string
  /** 是否写前快照（默认 true） */
  snapshot?: boolean
  /** 快照保留份数（默认 5） */
  keepSnapshots?: number
}

export interface DomainApplyReport {
  domain: MirpackDomain
  strategy: MergeStrategy
  status: 'applied' | 'skipped'
  files: string[]
  /** merge-if-absent 下因本地已有同名文件而保留本地、未写入的条目 */
  keptFiles: string[]
  storeKeys: string[]
  preservedCredentials: string[]
  reason?: string
}

export interface ApplyResult {
  ok: boolean
  snapshotId?: string
  domains: DomainApplyReport[]
  error?: string
  rolledBack?: boolean
  prunedSnapshots?: string[]
}

function writeFileAtomic(absPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  const tmp = `${absPath}.mirpack-tmp-${process.pid}`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, absPath)
}

function serializeJson(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/**
 * 执行导入：校验 → 计划 → 快照 → 写入 → 失败自动回滚 → 清理旧快照。
 */
export function applyImport(input: ApplyInput): ApplyResult {
  const validation = validateManifest(input.manifest)
  if (!validation.ok || !validation.manifest) {
    return { ok: false, domains: [], error: validation.error ?? 'manifest 校验失败' }
  }
  const manifest = validation.manifest

  const byLogical = new Map<string, Buffer>()
  for (const entry of input.entries) byLogical.set(entry.logical, entry.data)

  // 二次校验：确保调用方没绕过 unpack 的 sha256 检查
  for (const entry of manifest.entries as MirpackEntry[]) {
    const data = byLogical.get(entry.logical)
    if (!data) return { ok: false, domains: [], error: `包内缺少条目：${entry.logical}` }
    if (sha256Hex(data) !== entry.sha256) {
      return { ok: false, domains: [], error: `条目 sha256 校验失败：${entry.logical}` }
    }
  }

  const { plans, errors } = planImport({
    roots: input.roots,
    store: input.store,
    manifest,
    entries: input.entries,
    perDomain: input.perDomain
  })
  if (errors.length > 0) {
    return { ok: false, domains: [], error: errors.join('；') }
  }

  const activePlans = plans.filter((plan) => !plan.skippedReason)

  // 写前快照
  let snapshotId: string | undefined
  if (input.snapshot !== false && activePlans.length > 0) {
    const fileLogical = activePlans.flatMap((plan) => plan.files.map((item) => item.logical))
    const storeKeys = activePlans.flatMap((plan) => plan.store.map((item) => item.key))
    const created = createSnapshot(input.roots.userData, {
      roots: input.roots,
      store: input.store,
      files: fileLogical,
      storeKeys,
      appVersion: input.appVersion,
      source: {
        preset: manifest.preset,
        appVersion: manifest.appVersion,
        createdAt: manifest.createdAt,
        domains: activePlans.map((plan) => plan.domain)
      }
    })
    snapshotId = created.manifest.id
  }

  const reports: DomainApplyReport[] = []
  let failure: ApplyResult | null = null
  try {
    for (const plan of plans) {
      const preserved = [
        ...new Set([
          ...plan.store.flatMap((item) => item.preserved),
          ...plan.files.flatMap((item) => item.preserved)
        ])
      ]
      if (plan.skippedReason) {
        reports.push({
          domain: plan.domain,
          strategy: plan.strategy,
          status: 'skipped',
          files: [],
          keptFiles: [],
          storeKeys: [],
          preservedCredentials: [],
          reason: plan.skippedReason
        })
        continue
      }

      const writtenFiles: string[] = []
      const keptFiles: string[] = []
      const writtenKeys: string[] = []
      // 凭据放行按「该条目自身所属域」判定，不看整包是否声明了 credentials 域
      const allowCredentials = plan.domain === 'credentials'

      // 1) store 键（尽量走现有 setter）
      for (const item of plan.store) {
        if (item.key === 'acp' && input.hooks?.setAcpConfig) {
          input.hooks.setAcpConfig(item.merged as Record<string, unknown>)
        } else if (item.key === 'remote.config' && input.hooks?.setRemoteConfig) {
          input.hooks.setRemoteConfig(item.merged as Record<string, unknown>)
        } else {
          input.store.set(item.key, item.merged)
        }
        input.hooks?.afterStoreWrite?.(item.key, item.merged)
        writtenKeys.push(item.key)
      }

      // 2) 文件条目
      for (const item of plan.files) {
        const blocked = blacklistReason(item.logical, { allowCredentials })
        if (blocked) {
          throw new Error(`拒绝写入黑名单路径（${blocked}）：${item.logical}`)
        }
        // merge-if-absent 且本地已有同名文件 → 保留本地，不覆盖
        if (item.keepLocal) {
          keptFiles.push(item.logical)
          continue
        }
        let data: Buffer
        if (item.mode === 'json') {
          if (item.mergedJson === undefined) throw new Error(`条目无法合并：${item.logical}`)
          // Harness 配置走与设置界面一致的归一化，避免把不完整/脏字段写回去
          const payload =
            item.logical === 'home/.mir-harness/config.json'
              ? normalizeHarnessConfig(item.mergedJson)
              : item.mergedJson
          data = serializeJson(payload)
        } else if (item.mode === 'substitute') {
          if (item.incomingJson !== undefined && !deepEqual(item.incomingJson, parseJsonBuffer(item.incomingData))) {
            data = serializeJson(item.incomingJson)
          } else {
            data = item.incomingData
          }
        } else {
          data = item.incomingData
        }
        writeFileAtomic(item.targetPath, data)
        writtenFiles.push(item.logical)
      }

      reports.push({
        domain: plan.domain,
        strategy: plan.strategy,
        status: 'applied',
        files: writtenFiles,
        keptFiles,
        storeKeys: writtenKeys,
        preservedCredentials: preserved
      })
    }
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    let rolledBack = false
    if (snapshotId) {
      try {
        rollbackSnapshot(input.roots.userData, snapshotId, {
          roots: input.roots,
          store: input.store
        })
        rolledBack = true
      } catch (rollbackError) {
        failure = {
          ok: false,
          snapshotId,
          domains: reports,
          error: `${message}；且自动回滚失败：${String((rollbackError as Error)?.message ?? rollbackError)}`,
          rolledBack: false
        }
      }
    }
    if (!failure) {
      // 已回滚的失败导入不保留快照（否则白占配额）
      if (rolledBack && snapshotId) {
        try {
          deleteSnapshot(input.roots.userData, snapshotId)
        } catch {
          // 删除快照失败不影响导入结果
        }
        snapshotId = undefined
      }
      failure = {
        ok: false,
        ...(snapshotId ? { snapshotId } : {}),
        domains: reports,
        error: message,
        rolledBack
      }
    }
  }

  // 无论成功还是失败，都按保留份数清理旧快照
  let prunedSnapshots: string[] | undefined
  try {
    prunedSnapshots = pruneSnapshots(
      input.roots.userData,
      input.keepSnapshots ?? DEFAULT_KEEP_SNAPSHOTS
    )
  } catch {
    prunedSnapshots = undefined
  }
  const prunedPatch =
    prunedSnapshots && prunedSnapshots.length > 0 ? { prunedSnapshots } : {}

  if (failure) return { ...failure, ...prunedPatch }

  return {
    ok: true,
    ...(snapshotId ? { snapshotId } : {}),
    domains: reports,
    ...prunedPatch
  }
}
