/**
 * 「数据导入导出」UI 的纯函数（无 Vue / DOM / Electron 依赖）。
 *
 * 组件 `DataTransferSection.vue` 只负责渲染与调用这些函数，保证表单校验、
 * 请求拼装、策略映射、计数与格式化都能在 node 里直接断言（见 scripts/mirpack-selftest.mjs）。
 */
import type { MergeStrategy } from '@shared/mirpack'

export interface ExportFormState {
  preset: string
  selectedDomains: readonly string[]
  includeCredentials: boolean
  passphrase: string
  passphraseRepeat: string
}

export interface ExportRequestPayload {
  preset?: string
  domains?: string[]
  includeCredentials?: boolean
  passphrase?: string
}

export type ExportFormErrorCode = 'no-domains' | 'passphrase-required' | 'passphrase-mismatch'

/** 导入时每域可选的合并策略（顺序即 UI 展示顺序：覆盖 / 仅补缺失 / 跳过） */
export const STRATEGY_OPTIONS: readonly MergeStrategy[] = ['replace', 'merge-if-absent', 'skip']
export const DEFAULT_MERGE_STRATEGY: MergeStrategy = 'merge-if-absent'

/**
 * 校验导出表单：自定义预设必须至少勾一个域；勾了「包含凭据」必须设置口令且两次一致。
 */
export function validateExportForm(state: ExportFormState): ExportFormErrorCode | null {
  if (state.preset === 'custom' && state.selectedDomains.length === 0) return 'no-domains'
  if (state.includeCredentials) {
    if (!state.passphrase) return 'passphrase-required'
    if (state.passphrase !== state.passphraseRepeat) return 'passphrase-mismatch'
  }
  return null
}

/** 表单 → `dataTransfer.exportPack` 请求体（自定义预设才显式带 domains；凭据才带口令） */
export function buildExportRequest(state: ExportFormState): ExportRequestPayload {
  const payload: ExportRequestPayload = {
    preset: state.preset,
    includeCredentials: state.includeCredentials
  }
  if (state.preset === 'custom') payload.domains = [...state.selectedDomains]
  if (state.includeCredentials && state.passphrase) payload.passphrase = state.passphrase
  return payload
}

/** 切到「自定义」时默认勾选的域：沿用上一个预设的域，拿不到就退回 defaultIncluded */
export function initialCustomDomains(
  presets: ReadonlyArray<{ id: string; domains: readonly string[] }>,
  previousPreset: string,
  fallback: readonly string[]
): string[] {
  const found = presets.find((item) => item.id === previousPreset)
  if (found && found.domains.length > 0) return [...found.domains]
  return [...fallback]
}

/** 预检结果里的域 → 默认策略表（全部「仅补缺失」） */
export function defaultStrategyMap(domainIds: readonly string[]): Record<string, MergeStrategy> {
  const out: Record<string, MergeStrategy> = {}
  for (const id of domainIds) out[id] = DEFAULT_MERGE_STRATEGY
  return out
}

/** 只保留包内出现的域，并兜底非法 / 缺省策略为「仅补缺失」 */
export function buildPerDomain(
  domainIds: readonly string[],
  strategies: Readonly<Record<string, MergeStrategy>>
): Record<string, MergeStrategy> {
  const out: Record<string, MergeStrategy> = {}
  for (const id of domainIds) {
    const picked = strategies[id]
    out[id] =
      picked === 'replace' || picked === 'skip' || picked === 'merge-if-absent'
        ? picked
        : DEFAULT_MERGE_STRATEGY
  }
  return out
}

/** 所有域都被跳过（此时「应用导入」无意义，UI 应禁用） */
export function allDomainsSkipped(
  domainIds: readonly string[],
  strategies: Readonly<Record<string, MergeStrategy>>
): boolean {
  return domainIds.length > 0 && domainIds.every((id) => strategies[id] === 'skip')
}

/** 应用结果 → 实际写入条目数（files + storeKeys，只算 status=applied 的域） */
export function countAppliedEntries(
  domains: ReadonlyArray<{ status: string; files: readonly string[]; storeKeys: readonly string[] }>
): number {
  let total = 0
  for (const domain of domains) {
    if (domain.status !== 'applied') continue
    total += domain.files.length + domain.storeKeys.length
  }
  return total
}

/** 会真正写入且需要重启才生效的域（用于「部分数据需要重启 MIR 后生效」提示） */
export function pickRestartDomains(
  domainIds: readonly string[],
  requiresRestart: ReadonlySet<string>
): string[] {
  return domainIds.filter((id) => requiresRestart.has(id))
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  const text =
    index === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${text} ${units[index]}`
}

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`（解析不了就原样返回） */
export function formatLocalTime(iso: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}
