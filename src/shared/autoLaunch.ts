/**
 * 开机自动启动开关（macOS + Windows）。
 *
 * 纯模块、零依赖：主进程 / 渲染进程 / 自测脚本共用（与 `agentBash.ts` 同套路）。
 * - 仅安装版（isPackaged）且平台为 darwin / win32 才写系统登录项，其余一律跳过；
 * - macOS：只写 openAtLogin（Electron 45 已移除 openAsHidden，绝不产出该字段）；
 * - Windows：path 指向真实 exe（portable 取 PORTABLE_EXECUTABLE_FILE 推导值，避免 %TEMP% 临时目录），
 *   args 为空数组。
 */

export const DEFAULT_AUTO_LAUNCH = false

/** 只有严格 `true` 才算开启，其余脏值 / 缺省一律归到默认（false）。 */
export function normalizeAutoLaunch(raw: unknown): boolean {
  return raw === true
}

export interface AutoLaunchSpec {
  /** 是否需要写系统登录项（安装版且平台受支持） */
  shouldWrite: boolean
  /** 登录时启动的模板状态（实际写入以用户设置为准） */
  openAtLogin: boolean
  /** Windows 登录项指向的真实 exe（macOS 不产出） */
  path?: string
  /** Windows 启动参数（macOS 不产出） */
  args?: string[]
}

/**
 * 由运行平台 + 打包形态推导 Electron `app.setLoginItemSettings` 的入参。
 * 不产出 `openAsHidden`（Electron 45 已移除该字段）。
 */
export function resolveAutoLaunchSpec(input: {
  platform: string
  isPackaged: boolean
  execPath: string
  portableExePath?: string | null
}): AutoLaunchSpec {
  if (!input.isPackaged) return { shouldWrite: false, openAtLogin: false }
  if (input.platform === 'darwin') {
    return { shouldWrite: true, openAtLogin: true }
  }
  if (input.platform === 'win32') {
    const portable = typeof input.portableExePath === 'string' ? input.portableExePath.trim() : ''
    const path = portable.length > 0 ? portable : input.execPath
    return { shouldWrite: true, openAtLogin: true, path, args: [] }
  }
  return { shouldWrite: false, openAtLogin: false }
}
