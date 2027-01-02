/**
 * Windows 内置 Git（MinGit + 从 PortableGit 接枝 bash）路径解析 —— E 块的共享契约，
 * 供 C（终端 shell，src/main/pty.ts）与 D（Agent shell，src/agent/piEngine.ts）消费。
 *
 * 布局：
 *   - 打包版：`<process.resourcesPath>/mingit`（package.json 的
 *     `build.win.extraResources: [{ from: "resources/mingit", to: "mingit" }]`）；
 *   - 开发态：仓库里的 `resources/mingit`（执行 `node scripts/fetch-mingit.mjs` 后才有）。
 *
 * 载荷是 **MinGit + 接枝 bash**（MinGit 本身没有 `bin/bash.exe`，`bin/bash.exe` 与
 * `usr/bin/bash.exe` 是从同版本 PortableGit 归档里接枝进来的，见 scripts/mingit.lock.json）。
 * 关键路径：
 *   - `bin/bash.exe`  —— Git Bash 启动器（compat-bash：自己设好 MSYSTEM / PATH 再 exec
 *                        `usr/bin/bash.exe`）；pi 的 bash 工具、MIR 内置终端都用它；
 *   - `cmd/git.exe`   —— git 启动器（转发到 `ucrt64/bin/git.exe`）；
 *   - `usr/bin/*`     —— MSYS2 coreutils（ls / sed / awk / perl …）。
 *
 * 两者都可能不存在（没跑过 fetch-mingit），所以这里只做「存在就返回路径」，绝不抛错；
 * 拿不到时返回 null，由调用方回退到系统 Git Bash / PowerShell / cmd。
 */
import { existsSync } from 'node:fs'
import path, { win32 } from 'node:path'
import type { AgentBashMode } from './agentBash'

/** resources 下的目录名（与 electron-builder extraResources 的 to 一致，沿用历史名 mingit）。 */
export const MINGIT_DIR_NAME = 'mingit'

/**
 * 环境变量名：主进程把解析好的 Agent bash 绝对路径（内置或系统）透传给 `ELECTRON_RUN_AS_NODE=1` 的 agent 子进程
 * （agent 子进程没有 electron `app`，拿不到 resourcesPath，只能由主进程传）。
 */
export const MIR_BUNDLED_BASH_ENV = 'MIR_BUNDLED_BASH'

/** 内置 git 相对自身根目录的关键路径（MinGit 布局 + 接枝的 bin/）。 */
export const MINGIT_RELATIVE_PATHS = {
  bash: path.join('bin', 'bash.exe'),
  binSh: path.join('bin', 'sh.exe'),
  sh: path.join('usr', 'bin', 'sh.exe'),
  git: path.join('cmd', 'git.exe'),
  cmdDir: 'cmd',
  usrBin: path.join('usr', 'bin'),
  // 这一版 Git for Windows（MinGit/PortableGit 同源）的 MINGW 前缀是 ucrt64；
  // 上一版写的 mingw64 是历史遗留（那棵树的 mingw64/ 只有一个 GCM shim，已被裁剪）。
  ucrtBin: path.join('ucrt64', 'bin')
} as const

export interface BundledMingitPaths {
  /** `<resources>/mingit` 绝对路径（目录可能不存在）。 */
  root: string
  /** 目录是否存在。 */
  present: boolean
  /** Git Bash 启动器（`bin/bash.exe`）—— 有它才说明 bash 接枝成功、内置 shell 可用。 */
  bash: string | null
  /** MSYS2 sh（`usr/bin/sh.exe`），bash 缺失时的次选 shell。 */
  sh: string | null
  /** git 启动器（`cmd/git.exe`）。 */
  git: string | null
  /** `<root>/cmd` —— 放进 PATH 后 `git` 在 shell 里可用。 */
  cmdDir: string
  /** `<root>/usr/bin` —— coreutils 目录（放进 PATH，否则裸 usr/bin/bash.exe 找不到 ls 等）。 */
  usrBin: string
  /** `<root>/ucrt64/bin` —— MINGW 前缀目录（git.exe 本体与它的 dll 都在这）。 */
  ucrtBin: string
}

export interface BundledMingitShell {
  /** 可直接作为 shell 启动的可执行文件绝对路径。 */
  path: string
  /** 用的是哪个 shell：Git Bash 启动器（bash），还是 MSYS2 的 sh。 */
  kind: 'bash' | 'sh'
}

export interface AppPathContext {
  /** `process.resourcesPath`（打包版：`<app>/resources`）。 */
  resourcesPath?: string
  /** `app.getAppPath()`（开发态：仓库根；打包版：`…/app.asar`）。 */
  appPath?: string
}

function firstExisting(...candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 解析内置 git（MinGit + 接枝 bash）的各个可执行文件路径。
 * @param resourcesDir 通常是 `process.resourcesPath`（打包版）或 `<仓库>/resources`（开发态）。
 */
export function resolveBundledMingit(resourcesDir: string): BundledMingitPaths {
  const root = path.join(resourcesDir, MINGIT_DIR_NAME)
  const present = existsSync(root)
  return {
    root,
    present,
    bash: present ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.bash)) : null,
    // sh 优先用 bin/sh.exe（compat 启动器，会自己设好 MSYSTEM/PATH），
    // 直接跑 usr/bin/sh.exe 拿不到 coreutils 的 PATH。
    sh: present
      ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.binSh), path.join(root, MINGIT_RELATIVE_PATHS.sh))
      : null,
    git: present ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.git)) : null,
    cmdDir: path.join(root, MINGIT_RELATIVE_PATHS.cmdDir),
    usrBin: path.join(root, MINGIT_RELATIVE_PATHS.usrBin),
    ucrtBin: path.join(root, MINGIT_RELATIVE_PATHS.ucrtBin)
  }
}

/** 从已解析的路径里挑出可用的 POSIX shell（bash 优先，其次 sh）。 */
export function bundledMingitShell(paths: BundledMingitPaths): BundledMingitShell | null {
  if (paths.bash) return { path: paths.bash, kind: 'bash' }
  if (paths.sh) return { path: paths.sh, kind: 'sh' }
  return null
}

/** 解析内置 git 提供的 POSIX shell；返回 null 表示包里没带可用 shell。 */
export function resolveBundledMingitShell(resourcesDir: string): BundledMingitShell | null {
  return bundledMingitShell(resolveBundledMingit(resourcesDir))
}

/** 按 `{ resourcesPath, appPath }` 列出候选的 resources 目录（打包版优先，其次开发态）。 */
export function bundledMingitResourcesDirs(ctx: AppPathContext): string[] {
  const dirs: string[] = []
  if (ctx.resourcesPath) dirs.push(ctx.resourcesPath)
  if (ctx.appPath) dirs.push(path.join(ctx.appPath, 'resources'))
  return dirs
}

/**
 * 在 Electron 主进程里解析内置 git（打包版看 `process.resourcesPath`，
 * 开发态看 `<appPath>/resources`）。两处都没有就返回 null。
 */
export function resolveBundledMingitInApp(ctx: AppPathContext): BundledMingitPaths | null {
  for (const dir of bundledMingitResourcesDirs(ctx)) {
    const paths = resolveBundledMingit(dir)
    if (paths.present) return paths
  }
  return null
}

/** 同 {@link resolveBundledMingitInApp}，但只取可用的 POSIX shell。 */
export function resolveBundledMingitShellInApp(ctx: AppPathContext): BundledMingitShell | null {
  const paths = resolveBundledMingitInApp(ctx)
  return paths ? bundledMingitShell(paths) : null
}

function readEnvCI(
  env: Record<string, string | undefined>,
  name: string
): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  if (!key) return undefined
  const value = env[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function envPathDirs(env: Record<string, string | undefined>): string[] {
  const value = readEnvCI(env, 'Path') ?? ''
  return value
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

/**
 * 探测系统 Git Bash（Windows）。纯函数：env / fileExists 可注入，方便跨平台自测。
 * 候选顺序：%ProgramFiles%\Git → %ProgramFiles(x86)%\Git → %LOCALAPPDATA%\Programs\Git
 * → PATH 上 git.exe 所属 Git 安装 → PATH 上 bash.exe（仅路径含 `\git\`，避免误选 WSL bash）。
 */
export function resolveSystemGitBash(
  env: Record<string, string | undefined> = process.env,
  fileExists: (p: string) => boolean = existsSync
): string | null {
  const roots: string[] = []
  const programFiles = readEnvCI(env, 'ProgramFiles') ?? readEnvCI(env, 'ProgramW6432')
  if (programFiles) roots.push(win32.join(programFiles, 'Git'))
  const programFilesX86 = readEnvCI(env, 'ProgramFiles(x86)')
  if (programFilesX86) roots.push(win32.join(programFilesX86, 'Git'))
  const localAppData = readEnvCI(env, 'LOCALAPPDATA')
  if (localAppData) roots.push(win32.join(localAppData, 'Programs', 'Git'))

  for (const root of roots) {
    const direct = win32.join(root, 'bin', 'bash.exe')
    if (fileExists(direct)) return direct
    const usr = win32.join(root, 'usr', 'bin', 'bash.exe')
    if (fileExists(usr)) return usr
  }

  const dirs = envPathDirs(env)
  // PATH 上的 git.exe：位于 <root>\cmd 或 <root>\bin → 推导 <root>\bin\bash.exe
  for (const dir of dirs) {
    if (!fileExists(win32.join(dir, 'git.exe'))) continue
    const base = win32.basename(dir).toLowerCase()
    if (base !== 'cmd' && base !== 'bin') continue
    const root = win32.dirname(dir)
    const bash = win32.join(root, 'bin', 'bash.exe')
    if (fileExists(bash)) return bash
  }
  // PATH 上的 bash.exe 兜底（只接受 Git 安装内的形态，避免误选 WSL bash）
  for (const dir of dirs) {
    const bash = win32.join(dir, 'bash.exe')
    if (!bash.toLowerCase().includes('\\git\\')) continue
    if (fileExists(bash)) return bash
  }
  return null
}

export type AgentBashSource = 'bundled' | 'system' | 'none'

export interface AgentBashResolution {
  path: string | null
  source: AgentBashSource
  fallback: boolean
}

/**
 * 解析 Agent bash 路径（Windows）：`bundled` 用内置 MinGit；`system` 优先系统 Git Bash，
 * 找不到时回退内置（fallback=true）；两者都没有则 `{ path: null, source: 'none' }`。
 */
export function resolveAgentBashPath(
  mode: AgentBashMode = 'bundled',
  ctx: AppPathContext = {},
  env: Record<string, string | undefined> = process.env,
  fileExists: (p: string) => boolean = existsSync
): AgentBashResolution {
  const bundled = resolveBundledMingitShellInApp(ctx)?.path ?? null
  if (mode === 'system') {
    const system = resolveSystemGitBash(env, fileExists)
    if (system) return { path: system, source: 'system', fallback: false }
    if (bundled) return { path: bundled, source: 'bundled', fallback: true }
    return { path: null, source: 'none', fallback: false }
  }
  if (bundled) return { path: bundled, source: 'bundled', fallback: false }
  return { path: null, source: 'none', fallback: false }
}

/**
 * 读取主进程透传的 bash 路径（agent 子进程侧用）。
 * 只接受真实存在的文件，避免把过期环境变量当成可用 shell。
 */
export function resolveBundledBashFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[MIR_BUNDLED_BASH_ENV]
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return existsSync(trimmed) ? trimmed : null
}
