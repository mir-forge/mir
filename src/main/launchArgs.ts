/**
 * 启动参数 / 应用身份（Windows 打包相关，纯函数、无 electron 依赖）。
 *
 * 两件事：
 * 1. **argv → 打开目标**：Windows 上双击文件（关联）、把文件夹拖到 exe 上、点链接（默认浏览器）、
 *    或第二个实例把参数转交给已运行实例时，目标都是 `process.argv` 里的一个 URL 或路径。
 *    这里把它归一成 `LaunchTarget`，由 index.ts 决定怎么开（URL → 浏览器标签，目录 → 项目，
 *    文件 → 所在目录的项目 + 打开该文件）。
 * 2. **AppUserModelId**：Windows 不调 `app.setAppUserModelId` 时，`new Notification().show()`
 *    不弹、任务栏图标分组也会乱；值必须与 package.json 的 `build.appId` 一致，并按通道区分。
 */

export type LaunchTarget =
  | { kind: 'url'; url: string }
  | { kind: 'path'; path: string; isDirectory: boolean; parentDir: string }

export interface LaunchArgProbe {
  isFile: (p: string) => boolean
  isDirectory: (p: string) => boolean
}

export interface ParseLaunchTargetsOptions {
  /** 应用自身目录（打包版 = exe 所在目录 / app.asar 所在 resources；开发态 = 仓库根）。
   *  落在它里面的参数（如开发态的 `out/main/index.js`、`.`）一律跳过，不当成「要打开的文件」。 */
  appDir?: string
  /** 显式忽略的前缀（例如 Electron 在开发态注入的入口脚本路径）。 */
  ignorePaths?: readonly string[]
}

function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://')
}

/**
 * 平台无关的「绝对路径」判定：POSIX `/…`、Windows 盘符 `C:\…` / `C:/…`、UNC `\\server\…`。
 * 不用 `path.isAbsolute` —— 它按运行平台判定，Windows 路径在 macOS 上跑单测时会被判成相对路径。
 */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/** 平台无关的父目录（POSIX `/a/b` → `/a`；Windows `C:\a` → `C:\`；`C:\a\b` → `C:\a`）。 */
function parentDirOf(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (idx < 0) return trimmed
  if (idx === 0) return trimmed[0]
  const parent = trimmed.slice(0, idx)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 解析 `mir://` 深链。目前只支持两种：
 *   - `mir://open?path=<绝对路径>`（目录 → 打开项目；文件 → 打开所在项目并打开该文件）
 *   - `mir://open?url=<http(s) URL>`（在 MIR 内置浏览器标签里打开）
 * 其余（例如内部浏览器起始页 `mir://newtab`）一律忽略 —— 它只存在于网页上下文，不是 OS 级深链。
 */
function parseMirDeepLink(raw: string): { url: string } | { path: string } | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'mir:') return null
  // `mir://open?path=…` → host 是 'open'
  if (parsed.hostname.toLowerCase() !== 'open') return null
  const url = parsed.searchParams.get('url')
  if (url && isHttpUrl(url)) return { url }
  const path = parsed.searchParams.get('path')
  if (path && path.trim()) return { path: path.trim() }
  return null
}

function underDir(target: string, dir: string): boolean {
  if (!dir) return false
  const normalizedDir = dir.replace(/[\\/]+$/, '')
  if (!normalizedDir) return false
  const withSep = target === normalizedDir || target.startsWith(`${normalizedDir}/`) || target.startsWith(`${normalizedDir}\\`)
  return withSep
}

/**
 * 从 argv 里抽出所有「要打开的东西」。
 *
 * 跳过：argv[0]（可执行文件本身）、所有 `-` 开头的开关、应用自身目录下的路径、不存在的路径。
 * 同一个目标重复出现只保留一次（Electron 在部分场景会把同一参数放两遍）。
 */
export function parseLaunchTargets(
  argv: readonly string[],
  probe: LaunchArgProbe,
  options: ParseLaunchTargetsOptions = {}
): LaunchTarget[] {
  const out: LaunchTarget[] = []
  const seen = new Set<string>()
  const ignorePaths = options.ignorePaths ?? []
  const appDir = options.appDir ?? ''

  const push = (target: LaunchTarget) => {
    const key = target.kind === 'url' ? `url:${target.url}` : `path:${target.path}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(target)
  }

  for (const raw of argv.slice(1)) {
    const value = raw.trim()
    if (!value) continue
    if (value.startsWith('-')) continue

    if (isHttpUrl(value)) {
      push({ kind: 'url', url: value })
      continue
    }

    if (value.startsWith('mir://')) {
      const deep = parseMirDeepLink(value)
      if (!deep) continue
      if ('url' in deep) push({ kind: 'url', url: deep.url })
      else {
        const p = deep.path
        if (!isAbsolutePath(p) || ignorePaths.includes(p) || underDir(p, appDir)) continue
        if (probe.isDirectory(p)) push({ kind: 'path', path: p, isDirectory: true, parentDir: parentDirOf(p) })
        else if (probe.isFile(p)) push({ kind: 'path', path: p, isDirectory: false, parentDir: parentDirOf(p) })
      }
      continue
    }

    // 普通路径参数（Windows 的「打开方式」/ 拖拽到图标 / 第二个实例转发）
    if (!isAbsolutePath(value)) continue
    if (ignorePaths.includes(value) || underDir(value, appDir)) continue
    if (probe.isDirectory(value)) {
      push({ kind: 'path', path: value, isDirectory: true, parentDir: parentDirOf(value) })
    } else if (probe.isFile(value)) {
      push({ kind: 'path', path: value, isDirectory: false, parentDir: parentDirOf(value) })
    }
  }

  return out
}

/** AppUserModelId：与 package.json `build.appId` 保持一致，dev 通道用 `.dev` 后缀（见 verify-package 的通道检查）。 */
export const APP_USER_MODEL_ID = 'com.mir.ide'
export const APP_USER_MODEL_ID_DEV = 'com.mir.ide.dev'

export function resolveAppUserModelId(version: string): string {
  return /-dev(\.|$)/.test(version) ? APP_USER_MODEL_ID_DEV : APP_USER_MODEL_ID
}

/** Windows 标题栏原生三键（titleBarOverlay）的高度：与 TitleBar.vue 的真实高度 38px 对齐
 *  （main.css 的 `--titlebar-height: 42px` 是历史偏差，别照抄）。 */
export const TITLE_BAR_OVERLAY_HEIGHT = 38
