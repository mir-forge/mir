/**
 * MIR Harness 配置文件（~/.mir-harness/config.json）的加载。
 *
 * agent 每个会话 / 每轮开始时都重新读一次磁盘，用户在 MIR 设置里改完配置后
 * 新建会话即可生效，不需要重启 agent 进程。
 *
 * 与主进程侧（src/main/acp/harnessConfig.ts）读同一个文件、走同一套
 * normalizeHarnessConfig() 与 applyHarnessEnvOverrides()，保证设置界面里看到的就是
 * agent 实际使用的配置。环境变量覆盖只有 shared/harness.ts 一份实现。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_HARNESS_CONFIG,
  HARNESS_CONFIG_ENV,
  HARNESS_CONFIG_FILE_NAME,
  HARNESS_DIR_NAME,
  applyHarnessEnvOverrides,
  findHarnessModel,
  harnessModelKey,
  harnessModelLabel,
  isLegacyHarnessConfig,
  normalizeHarnessConfig,
  resolveHarnessModel
} from '../shared/harness'
import type { HarnessConfig, ResolvedHarnessModel } from '../shared/harness'

/** 加载结果：读取失败时也一定带一份可用的配置（默认值 + 环境变量覆盖） */
export interface LoadedHarnessConfig {
  config: HarnessConfig
  path: string
  exists: boolean
  /** 读取 / 解析失败的原因；文件不存在不算错误（首次运行就是默认值） */
  error?: string
}

/**
 * 配置文件路径：默认 ~/.mir-harness/config.json。
 * 环境变量 MIR_HARNESS_CONFIG 可以整体替换路径（测试 / 多实例时用）。
 */
export function harnessConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[HARNESS_CONFIG_ENV]?.trim()
  if (override) return override
  return join(homedir(), HARNESS_DIR_NAME, HARNESS_CONFIG_FILE_NAME)
}

/**
 * 读取配置。
 *
 * 任何失败（文件缺失、JSON 损坏、权限不足……）都回落到 DEFAULT_HARNESS_CONFIG
 * 再叠加环境变量，并把原因放进 error，让 agent 可以提示用户而不是直接崩掉。
 */
export function loadHarnessConfig(env: NodeJS.ProcessEnv = process.env): LoadedHarnessConfig {
  const path = harnessConfigPath(env)
  const exists = existsSync(path)
  const fallback = applyHarnessEnvOverrides(normalizeHarnessConfig(undefined), env)

  if (!exists) return { config: fallback, path, exists }

  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const config = normalizeHarnessConfig(raw)
    if (isLegacyHarnessConfig(raw)) {
      try {
        // 首次读到旧版（v1 扁平结构）配置：自动迁移落盘并保留原文件为 .bak（已存在则不覆盖）
        const backup = `${path}.bak`
        if (!existsSync(backup)) copyFileSync(path, backup)
        writeConfigAtomic(path, config)
      } catch {
        // 迁移落盘失败（只读目录等）：仍按迁移后的内存配置工作
      }
    }
    return { config: applyHarnessEnvOverrides(config, env), path, exists }
  } catch (error) {
    return {
      config: fallback,
      path,
      exists,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/** 原子写入配置（先写临时文件再 rename），避免写坏用户已有配置 */
function writeConfigAtomic(path: string, config: HarnessConfig): void {
  const payload = `${JSON.stringify(config, null, 2)}\n`
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, payload, 'utf8')
  renameSync(temp, path)
}

/** 会话模型下拉里的分组选项（按供应商分组，value 为复合键 providerId::modelId） */
export interface ModelChoiceGroup {
  group: string
  options: { value: string; name: string }[]
}

/**
 * ACP 会话配置项里的模型下拉选项（分组形态，optgroup 按供应商）。
 * 只列出启用中且有模型的供应商；展示名受供应商「模型显示名带前缀」开关控制。
 */
export function modelChoiceGroups(config: HarnessConfig): ModelChoiceGroup[] {
  const groups: ModelChoiceGroup[] = []
  for (const provider of config.providers) {
    if (!provider.enabled) continue
    const options = provider.models
      .filter((model) => model.id.trim())
      .map((model) => ({
        value: harnessModelKey(provider.id, model.id),
        name: harnessModelLabel(model, provider)
      }))
    if (options.length === 0) continue
    groups.push({ group: provider.name || provider.id, options })
  }
  return groups
}

/** 展平后的模型选项（value = 复合键） */
export function modelChoices(config: HarnessConfig): { value: string; name: string; group?: string }[] {
  const out: { value: string; name: string; group?: string }[] = []
  for (const entry of modelChoiceGroups(config)) {
    for (const option of entry.options) out.push({ ...option, group: entry.group })
  }
  return out
}

/** 默认模型在会话 / 下拉里使用的键 */
export function defaultModelChoiceValue(config: HarnessConfig): string {
  return harnessModelKey(config.defaultModel.providerId, config.defaultModel.modelId)
}

/**
 * 归一化会话里保存的模型引用：能解析到启用中的 provider+model 就转成复合键，
 * 否则（模型被删 / provider 被禁用 / 旧会话纯 id 已不存在）回落到默认模型复合键。
 */
export function normalizeSessionModelKey(config: HarnessConfig, raw: unknown): string {
  const requested = typeof raw === 'string' ? raw.trim() : ''
  if (requested) {
    const found = findHarnessModel(config, requested)
    if (found && found.provider.enabled) {
      return harnessModelKey(found.provider.id, found.model.id)
    }
  }
  return defaultModelChoiceValue(config)
}

/**
 * 解析某个会话当前模型实际要用的供应商 / 接口地址与密钥。
 *
 * modelKey 接受复合键 `providerId::modelId`（也兼容旧的纯 model id）；
 * 为空、不在启用列表里或指向已删除 / 禁用的供应商时回落到默认模型，再回落第一个可用模型，
 * 避免会话带着一个死 id 去发请求。
 */
export function resolveModelForSession(
  config: HarnessConfig,
  modelKey: string
): ResolvedHarnessModel {
  return resolveHarnessModel(config, modelKey)
}

export { DEFAULT_HARNESS_CONFIG }
