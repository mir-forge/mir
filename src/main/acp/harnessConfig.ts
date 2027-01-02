/**
 * MIR Harness 配置文件（~/.mir-harness/config.json）的读写。
 *
 * agent 进程启动时自己也会读同一个文件（见 src/agent/config.ts），
 * 主进程这边只负责让 MIR 的设置界面能查看 / 编辑它。
 *
 * 约定：
 * - 环境变量覆盖只有一份实现：`shared/harness.ts` 的 applyHarnessEnvOverrides；
 * - 首次读到旧版（v1 扁平结构）配置时自动 v1→v2 迁移，并把原文件保留为 `config.json.bak`
 *   （已存在则不再覆盖）；
 * - 保存支持整份（saveHarnessConfig）与按域 patch（saveHarnessConfigPatch），避免整份读改写互相覆盖。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_HARNESS_CONFIG,
  HARNESS_CONFIG_ENV,
  HARNESS_CONFIG_FILE_NAME,
  HARNESS_DIR_NAME,
  activeHarnessEnvOverrides,
  applyHarnessConfigPatch,
  applyHarnessEnvOverrides,
  harnessEnvOverrideProviderId,
  isLegacyHarnessConfig,
  normalizeHarnessConfig
} from '../../shared/harness'
import type { HarnessConfig, HarnessConfigPatch, HarnessConfigSnapshot } from '../../shared/harness'

export type { HarnessConfigSnapshot }

export function harnessConfigPath(): string {
  const override = process.env[HARNESS_CONFIG_ENV]?.trim()
  if (override) return override
  return join(homedir(), HARNESS_DIR_NAME, HARNESS_CONFIG_FILE_NAME)
}

/** 先写临时文件再 rename，避免写坏用户已有的配置 */
function writeConfigAtomic(path: string, config: HarnessConfig): void {
  const payload = `${JSON.stringify(config, null, 2)}\n`
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, payload, 'utf8')
  renameSync(temp, path)
}

function buildSnapshot(
  path: string,
  exists: boolean,
  config: HarnessConfig,
  error?: string
): HarnessConfigSnapshot {
  const env = process.env
  const snapshot: HarnessConfigSnapshot = {
    path,
    exists,
    config: applyHarnessEnvOverrides(config, env),
    defaults: DEFAULT_HARNESS_CONFIG,
    envOverrides: [...activeHarnessEnvOverrides(env)]
  }
  const providerId = harnessEnvOverrideProviderId(config, env)
  if (providerId) snapshot.envOverrideProviderId = providerId
  if (error) snapshot.error = error
  return snapshot
}

interface DiskConfigResult {
  config: HarnessConfig
  exists: boolean
  error?: string
}

/**
 * 读取磁盘配置：v1 自动迁移成 v2 并落盘，同时把原文件留为 `<path>.bak`
 * （已存在则不覆盖）。解析失败时回落到默认配置并带上 error。
 */
function readDiskConfig(path: string): DiskConfigResult {
  if (!existsSync(path)) return { config: DEFAULT_HARNESS_CONFIG, exists: false }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const legacy = isLegacyHarnessConfig(raw)
    const config = normalizeHarnessConfig(raw)
    if (legacy) {
      try {
        const backup = `${path}.bak`
        if (!existsSync(backup)) copyFileSync(path, backup)
        writeConfigAtomic(path, config)
      } catch {
        // 迁移落盘失败（只读目录等）：仍按迁移后的内存配置工作，不丢用户配置
      }
    }
    return { config, exists: true }
  } catch (error) {
    return {
      config: DEFAULT_HARNESS_CONFIG,
      exists: true,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/** 读取配置；文件不存在 / 解析失败都返回默认值，并把原因带回界面 */
export function readHarnessConfig(): HarnessConfigSnapshot {
  const path = harnessConfigPath()
  const loaded = readDiskConfig(path)
  return buildSnapshot(path, loaded.exists, loaded.config, loaded.error)
}

/**
 * 保存整份配置：先归一化，再原子写入。
 * 返回保存后的快照，界面可以直接用它刷新。
 */
export function saveHarnessConfig(raw: unknown): HarnessConfigSnapshot {
  const path = harnessConfigPath()
  const config = normalizeHarnessConfig(raw)
  writeConfigAtomic(path, config)
  return buildSnapshot(path, true, config)
}

/**
 * 按域 patch 保存：只覆盖 patch 里给出的域（providers / defaultModel / memory / ...），
 * 其余域沿用磁盘上的当前值，消除多页面整份读改写互相覆盖。
 */
export function saveHarnessConfigPatch(patch: HarnessConfigPatch): HarnessConfigSnapshot {
  const path = harnessConfigPath()
  const current = readDiskConfig(path).config
  const config = applyHarnessConfigPatch(current, patch)
  writeConfigAtomic(path, config)
  return buildSnapshot(path, true, config)
}
