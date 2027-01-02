/**
 * 运行期应用「开机自动启动」设置（macOS / Windows）。
 *
 * 设计约束（见 `scripts/auto-launch-selftest.mjs`）：
 * 1. 仅安装版生效：开发态 / 非 darwin·win32 一律跳过（shouldWrite=false），不改系统任何状态；
 * 2. 幂等短路 + try/catch 静默忽略（照 `appIcon.ts` 的 applyAppIconSetting 写法），
 *    开机项写失败绝不影响启动；
 * 3. Windows portable 的 process.execPath 指向 %TEMP% 解压目录，真实 exe 路径复用
 *    `updaterDecision.ts` 的 `getWindowsPortableExecutablePath()`（PORTABLE_EXECUTABLE_FILE）；
 * 4. 启动时与设置变更时各调一次（启动自愈：手改登录项 / portable 换目录后下次启动重写）。
 */
import { app } from 'electron'
import { normalizeAutoLaunch, resolveAutoLaunchSpec } from '../shared/autoLaunch'
import { getWindowsPortableExecutablePath, isWindowsPortable } from './updaterDecision'

/** 幂等短路：同一取值 + 同一目标路径重复应用（每次保存设置都会走一次）时直接返回。 */
let lastAppliedKey: string | null = null

/** 应用（并记住）开机自动启动设置。返回归一化后的取值（= 实际生效的设置键）。 */
export function applyAutoLaunchSetting(raw: unknown): boolean {
  const enabled = normalizeAutoLaunch(raw)
  const spec = resolveAutoLaunchSpec({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    portableExePath: isWindowsPortable() ? getWindowsPortableExecutablePath() : null
  })
  if (!spec.shouldWrite) return enabled
  const options: Electron.Settings = { openAtLogin: enabled }
  if (spec.path !== undefined) options.path = spec.path
  if (spec.args !== undefined) options.args = spec.args
  const key = `${process.platform}|${enabled ? '1' : '0'}|${options.path ?? ''}|${(options.args ?? []).join(',')}`
  if (key === lastAppliedKey) return enabled
  try {
    app.setLoginItemSettings(options)
    lastAppliedKey = key
    console.log(
      `[auto-launch] setLoginItemSettings openAtLogin=${enabled}${options.path ? ` path=${options.path}` : ''}`
    )
  } catch (error) {
    console.warn('[auto-launch] setLoginItemSettings failed:', String((error as Error)?.message ?? error))
  }
  return enabled
}
