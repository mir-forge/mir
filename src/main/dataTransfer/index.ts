/**
 * 数据导入导出（`.mirpack`）主进程 IPC 注册。
 *
 * 通道：
 * - `dataTransfer:describe`      域清单 / 预设（UI 渲染用，单一真相源来自 shared/mirpack）
 * - `dataTransfer:export`        选路径 → 打包 → 写盘
 * - `dataTransfer:pickImportFile` 选文件
 * - `dataTransfer:inspect`       包信息 + 每域 diff 明细（dry-run，不写盘）
 * - `dataTransfer:apply`         执行导入（快照 + 合并写入 + 失败回滚）
 * - `dataTransfer:rollback`      回滚到某份快照
 * - `dataTransfer:listSnapshots` 列出可用快照
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { getMirVersion } from '../hotRuntime'
import { getStore } from '../store'
import { setAcpConfig } from '../acp/config'
import { setRemoteConfig } from '../remote/gateway'
import { refreshAppMenu } from '../appMenu'
import { applyGlobalProxy } from '../proxy'
import { applyAppIconSetting } from '../appIcon'
import {
  DEFAULT_MIRPACK_PRESET,
  MIRPACK_DOMAINS,
  MIRPACK_EXT,
  MIRPACK_PRESETS,
  type MergeStrategy,
  type MirpackRoots
} from '../../shared/mirpack'
import { buildPack, checkPackEncryption, defaultPackFileName, domainSummaries, type PackContext } from './pack'
import { peekPackFile, unpackFile } from './unpack'
import {
  applyImport,
  inspectImport,
  type ApplyHooks,
  type ApplyResult,
  type InspectResult
} from './apply'

export type { ApplyResult, InspectResult }
import { listSnapshots, rollbackSnapshot, type StoreLike } from './snapshot'

export interface ExportRequest {
  preset?: string
  domains?: string[]
  includeCredentials?: boolean
  passphrase?: string
}

export interface ExportResponse {
  ok: boolean
  canceled?: boolean
  filePath?: string
  bytes?: number
  entries?: number
  domains?: string[]
  encrypted?: boolean
  excluded?: number
  redacted?: number
  error?: string
}

export interface InspectRequest {
  filePath: string
  passphrase?: string
  /** 可选：每域策略（传入后 skipped 域会在预检结果里如实标记） */
  perDomain?: Record<string, MergeStrategy>
}

export interface InspectResponse extends InspectResult {
  filePath?: string
  fileBytes?: number
  encrypted?: boolean
  manifest?: unknown
  error?: string
}

export interface ApplyRequest {
  filePath: string
  passphrase?: string
  perDomain?: Record<string, MergeStrategy>
}

export interface RollbackRequest {
  snapshotId: string
}

function roots(): MirpackRoots {
  return { home: app.getPath('home'), userData: app.getPath('userData') }
}

function channelOf(version: string): 'dev' | 'release' {
  return version.includes('-dev') || process.env.ELECTRON_RENDERER_URL ? 'dev' : 'release'
}

function storeAdapter(): StoreLike {
  const store = getStore()
  return {
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => store.set(key, value),
    delete: (key: string) => store.delete(key)
  }
}

function packContext(): PackContext {
  const store = getStore()
  const version = getMirVersion()
  return {
    roots: roots(),
    appVersion: version,
    channel: channelOf(version),
    platform: `${process.platform}-${process.arch}`,
    readStoreKey: (key: string) => store.get(key)
  }
}

function applyHooks(): ApplyHooks {
  return {
    setAcpConfig: (patch) => {
      setAcpConfig(patch as Parameters<typeof setAcpConfig>[0])
    },
    setRemoteConfig: (patch) => {
      setRemoteConfig(patch as Parameters<typeof setRemoteConfig>[0])
    },
    afterStoreWrite: (key, value) => {
      // 与 store:set 的副作用保持一致：settings 变了要刷新菜单 / 代理 / 应用图标
      if (key === 'settings') {
        refreshAppMenu()
        void applyGlobalProxy()
        applyAppIconSetting((value as { appIcon?: unknown } | undefined)?.appIcon)
      }
    }
  }
}

function focusedWindow(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
}

export function registerDataTransferIpc(): void {
  ipcMain.handle('dataTransfer:describe', () => ({
    ok: true,
    ext: MIRPACK_EXT,
    defaultPreset: DEFAULT_MIRPACK_PRESET,
    domains: domainSummaries(),
    presets: MIRPACK_PRESETS.map((preset) => ({
      id: preset.id,
      titleKey: preset.titleKey,
      domains: preset.domains,
      defaultIncluded: preset.defaultIncluded
    })),
    allDomains: MIRPACK_DOMAINS.map((spec) => spec.id)
  }))

  ipcMain.handle('dataTransfer:export', async (_e, request: ExportRequest = {}): Promise<ExportResponse> => {
    try {
      // 弹保存框之前先做强制加密预校验，避免用户选完路径才报错
      const encryptionError = checkPackEncryption({
        preset: request.preset,
        domains: request.domains,
        includeCredentials: request.includeCredentials === true,
        passphrase: request.passphrase
      })
      if (encryptionError) return { ok: false, error: encryptionError }

      const version = getMirVersion()
      const win = focusedWindow()
      const options: Electron.SaveDialogOptions = {
        title: '导出 MIR 数据',
        defaultPath: path.join(app.getPath('downloads'), defaultPackFileName(version)),
        filters: [{ name: 'MIR 数据包', extensions: ['mirpack'] }]
      }
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }

      const filePath = result.filePath.endsWith(MIRPACK_EXT)
        ? result.filePath
        : `${result.filePath}${MIRPACK_EXT}`
      const ctx = packContext()
      const built = await buildPack(ctx, {
        preset: request.preset,
        domains: request.domains,
        includeCredentials: request.includeCredentials === true,
        passphrase: request.passphrase
      })
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, built.buffer)
      return {
        ok: true,
        filePath,
        bytes: built.buffer.length,
        entries: built.entries.length,
        domains: built.manifest.domains.map((domain) => domain.id),
        encrypted: built.encrypted,
        excluded: built.excluded.length,
        redacted: built.redacted.length
      }
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error) }
    }
  })

  ipcMain.handle('dataTransfer:pickImportFile', async () => {
    const win = focusedWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择 MIR 数据包',
      properties: ['openFile'],
      filters: [{ name: 'MIR 数据包', extensions: ['mirpack'] }]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('dataTransfer:peek', async (_e, filePath: string) => {
    return peekPackFile(filePath)
  })

  ipcMain.handle('dataTransfer:inspect', async (_e, request: InspectRequest): Promise<InspectResponse> => {
    try {
      const unpacked = await unpackFile(request.filePath, { passphrase: request.passphrase })
      const inspected = inspectImport({
        roots: roots(),
        store: storeAdapter(),
        manifest: unpacked.manifest,
        entries: unpacked.entries,
        perDomain: request.perDomain
      })
      let fileBytes = 0
      try {
        fileBytes = fs.statSync(request.filePath).size
      } catch {
        fileBytes = 0
      }
      return {
        ...inspected,
        filePath: request.filePath,
        fileBytes,
        encrypted: unpacked.encrypted,
        manifest: unpacked.manifest
      }
    } catch (error) {
      return {
        ok: false,
        errors: [String((error as Error)?.message ?? error)],
        domains: [],
        totals: { added: 0, overwritten: 0, same: 0, conflict: 0, localOnly: 0, keptLocal: 0 },
        conflicts: [],
        error: String((error as Error)?.message ?? error)
      }
    }
  })

  ipcMain.handle('dataTransfer:apply', async (_e, request: ApplyRequest): Promise<ApplyResult> => {
    try {
      const unpacked = await unpackFile(request.filePath, { passphrase: request.passphrase })
      return applyImport({
        roots: roots(),
        store: storeAdapter(),
        manifest: unpacked.manifest,
        entries: unpacked.entries,
        perDomain: request.perDomain,
        hooks: applyHooks(),
        appVersion: getMirVersion()
      })
    } catch (error) {
      return {
        ok: false,
        domains: [],
        error: String((error as Error)?.message ?? error)
      }
    }
  })

  ipcMain.handle('dataTransfer:rollback', async (_e, request: RollbackRequest) => {
    try {
      const result = rollbackSnapshot(app.getPath('userData'), request.snapshotId, {
        roots: roots(),
        store: storeAdapter()
      })
      // 回滚可能改到 settings（主题 / 代理 / 图标），同步一次副作用
      const settings = getStore().get('settings')
      refreshAppMenu()
      void applyGlobalProxy()
      applyAppIconSetting((settings as { appIcon?: unknown } | undefined)?.appIcon)
      return result
    } catch (error) {
      return {
        ok: false,
        snapshotId: request.snapshotId,
        error: String((error as Error)?.message ?? error)
      }
    }
  })

  ipcMain.handle('dataTransfer:listSnapshots', async () => {
    try {
      return { ok: true, snapshots: listSnapshots(app.getPath('userData')) }
    } catch (error) {
      return { ok: false, snapshots: [], error: String((error as Error)?.message ?? error) }
    }
  })
}
