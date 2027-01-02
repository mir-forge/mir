/**
 * 内置终端的 shell 选择与环境构造（**纯函数，无 electron 依赖**）。
 *
 * 为什么单独成一个模块：Windows 分支（内置 Git Bash → PowerShell → cmd 的三级回退、
 * ConPTY 参数、env 里的 MSYSTEM / PATH / 不设 LC_*）在 macOS 上根本跑不到，
 * 抽成纯函数后 `scripts/pty-shell-selftest.mjs` 可以注入 `platform: 'win32'` 直接断言，
 * 不必启动 Electron 也不必有一台 Windows 机器。
 *
 * POSIX 侧行为与重构前**完全一致**：自定义 shell 优先，否则 `$SHELL || /bin/zsh`，
 * 参数 `['-l']`，并强制 LC_ALL / LANG / LC_CTYPE = en_US.UTF-8（zsh 靠它正确计算 CJK 宽度）。
 */
import * as fs from 'node:fs'
import { win32 } from 'node:path'
import type { AgentBashMode } from '../shared/agentBash'
import type { BundledMingitPaths, BundledMingitShell } from '../shared/shellPaths'

export type PtyShellKind = 'user' | 'bash' | 'powershell' | 'cmd' | 'posix'

export interface PtyShellChoice {
  shell: string
  args: string[]
  kind: PtyShellKind
}

export interface ResolvePtyShellInput {
  platform: NodeJS.Platform
  /** 用户在设置里配的自定义 shell 路径（settings.terminalShell） */
  userShell?: string
  /** 内置 git（MinGit + 接枝 bash）的 bash / sh（缺包时为 null） */
  bundledShell?: BundledMingitShell | null
  /** Windows Agent bash 偏好（settings.agentBash）：system 优先系统 Git Bash，找不到再回退内置 */
  bashPreference?: AgentBashMode
  /** 系统 Git Bash 路径（缺省 / 找不到时为 null） */
  systemShell?: BundledMingitShell | null
  /** POSIX 默认 shell：process.env.SHELL */
  envShell?: string
  /** Windows 系统根（process.env.SystemRoot），用于定位 powershell.exe */
  systemRoot?: string
  /** Windows 上解析裸命令名（powershell.exe / cmd / pwsh）用的环境（PATH / PATHEXT），缺省 process.env */
  env?: NodeJS.ProcessEnv
  /** 存在性探测（单测可注入） */
  fileExists?: (p: string) => boolean
}

function baseNameLower(p: string): string {
  const seg = p.split(/[\\/]/).pop() ?? p
  return seg.toLowerCase()
}

/** Windows 上按 shell 类型给参数（POSIX 的 `-l` 在 powershell / cmd 上是非法参数）。 */
export function windowsShellArgs(shellPath: string): string[] {
  const name = baseNameLower(shellPath)
  if (name === 'bash.exe' || name === 'bash' || name === 'sh.exe' || name === 'sh') {
    // Git Bash 的 `--login` 会读 /etc/profile 把 /usr/bin、/ucrt64/bin 放进 PATH；
    // `-i` 保证交互式（提示符 / 补全 / job control）。
    return ['--login', '-i']
  }
  if (name === 'powershell.exe' || name === 'powershell' || name === 'pwsh.exe' || name === 'pwsh') {
    return ['-NoLogo']
  }
  return []
}

function findPowerShell(systemRoot: string | undefined, exists: (p: string) => boolean): string | null {
  // 拿不到 SystemRoot 时无法判断，按「Windows 一定有 PowerShell」乐观回退（比直接掉到 cmd 好）。
  if (!systemRoot) return 'powershell.exe'
  const candidates = [
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    win32.join(systemRoot, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

/** Windows 上 PATHEXT 的兜底值（环境里没有 PATHEXT 时用）。 */
const WIN_DEFAULT_PATHEXT = ['.EXE', '.CMD', '.BAT', '.COM']

/**
 * Windows：把用户配的 shell 名字解析成**绝对路径**。
 *
 * 为什么需要它：设置页的 Windows 预设是裸命令名（`powershell.exe` / `cmd.exe`），
 * 用户也可能自己敲 `pwsh`；而 `fs.existsSync('powershell.exe')` 是相对当前目录判断的，
 * 恒为 false —— 结果选了 PowerShell 预设也被静默回退成内置 Git Bash（等于无效）。
 * 这里按 Windows 的规则解析：含分隔符/盘符的按路径判断存在性；裸名则用 PATH 逐目录 +
 * PATHEXT 补扩展名查找。解析不到返回 null（调用方回退到内置 Git Bash / PowerShell / cmd）。
 *
 * 纯函数（env / fileExists 可注入），与 `src/shared/commandPath.ts` 的 resolveExecutable
 * 类似，但那边把 process.platform 写死了、在 macOS 上没法用注入的 win32 断言。
 */
export function resolveWindowsExecutable(
  name: string,
  options: { env?: NodeJS.ProcessEnv; fileExists?: (p: string) => boolean } = {}
): string | null {
  const env = options.env ?? process.env
  const exists = options.fileExists ?? fs.existsSync
  const trimmed = name.trim()
  if (!trimmed) return null

  // 路径型（带分隔符或盘符）：不做 PATH 搜索，只判断存在性（与重构前 exists() 的语义一致）
  if (/[\\/]/.test(trimmed)) return exists(trimmed) ? trimmed : null

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path')
  const pathValue = pathKey ? (env[pathKey] ?? '') : ''
  const dirs = pathValue
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  if (!dirs.length) return null

  const hasExt = /\.[^\\/.\s]+$/.test(trimmed)
  const exts = hasExt
    ? ['']
    : (env.PATHEXT ? env.PATHEXT.split(';') : WIN_DEFAULT_PATHEXT)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = win32.join(dir, `${trimmed}${ext}`)
      if (exists(candidate)) return candidate
    }
  }
  return null
}

/**
 * 决定这个 PTY 用哪个 shell、带什么参数。
 *
 * 优先级：
 *   1. 用户自定义 shell —— POSIX 存在即用（传 `-l`）；Windows 先解析成绝对路径
 *      （裸命令名按 PATH + PATHEXT 解析），解析不到就当作没配，继续往下走；
 *   2. Windows：内置 Git Bash（`resources/mingit/bin/bash.exe`）→ PowerShell → cmd.exe；
 *   3. POSIX：`$SHELL || /bin/zsh`，参数 `-l`（行为与重构前一致）。
 */
export function resolvePtyShell(input: ResolvePtyShellInput): PtyShellChoice {
  const exists = input.fileExists ?? fs.existsSync
  const userShell = input.userShell?.trim()
  if (userShell) {
    if (input.platform === 'win32') {
      const resolved = resolveWindowsExecutable(userShell, { env: input.env, fileExists: exists })
      if (resolved) {
        return { shell: resolved, args: windowsShellArgs(resolved), kind: 'user' }
      }
    } else if (exists(userShell)) {
      return { shell: userShell, args: ['-l'], kind: 'user' }
    }
  }
  if (input.platform === 'win32') {
    if (input.bashPreference === 'system' && input.systemShell?.path) {
      return { shell: input.systemShell.path, args: ['--login', '-i'], kind: 'bash' }
    }
    if (input.bundledShell?.path) {
      return { shell: input.bundledShell.path, args: ['--login', '-i'], kind: 'bash' }
    }
    const ps = findPowerShell(input.systemRoot, exists)
    if (ps) return { shell: ps, args: windowsShellArgs(ps), kind: 'powershell' }
    return { shell: 'cmd.exe', args: [], kind: 'cmd' }
  }
  return { shell: input.envShell || '/bin/zsh', args: ['-l'], kind: 'posix' }
}

export interface BuildPtyEnvInput {
  platform: NodeJS.Platform
  baseEnv: NodeJS.ProcessEnv
  /** 内置 git（MinGit + 接枝 bash）路径（缺包时为 null） */
  bundled?: BundledMingitPaths | null
  /** 实际生效的 bash 是否为内置 MinGit；缺省 true（向后兼容）。选系统 bash 时传 false */
  usingBundled?: boolean
}

function pathKeyOf(env: Record<string, string>): string {
  // Windows 上进程环境里的键常常是 `Path` 而不是 `PATH`；新增一个 `PATH` 会出现
  // 两个同名不同大小写的键，子进程读哪个完全看运气。
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
}

function prependPathDirs(env: Record<string, string>, dirs: string[], delimiter: string): void {
  const key = pathKeyOf(env)
  const current = env[key] ?? ''
  const parts = current.split(delimiter).filter(Boolean)
  const additions = dirs.filter((d) => d && !parts.includes(d))
  if (!additions.length) return
  env[key] = [...additions, ...parts].join(delimiter)
}

/**
 * 构造 PTY 子进程的环境变量。
 *
 * - POSIX：强制 UTF-8（LC_ALL / LANG / LC_CTYPE）—— 与重构前逐字一致；
 * - Windows：**不设 LC_***（MSYS2 的 locale 不是 en_US.UTF-8，设了反而让 ls/git 报警告）；
 *   改为给内置 Git 补上 MSYSTEM / CHERE_INVOKING / PATH（cmd + usr/bin 前置），
 *   并保证 TERM 存在（ConPTY 下 node-pty 不会自动设 TERM）。
 */
export function buildPtyEnv(input: BuildPtyEnvInput): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (typeof value === 'string') env[key] = value
  }

  if (input.platform !== 'win32') {
    env.LC_ALL = 'en_US.UTF-8'
    env.LANG = 'en_US.UTF-8'
    env.LC_CTYPE = 'en_US.UTF-8'
    return env
  }

  if (!env.TERM) env.TERM = 'xterm-256color'

  const bundled = input.bundled
  if (bundled?.present && input.usingBundled !== false) {
    // 这一版 Git for Windows（MinGit/PortableGit 同源）的 MINGW 前缀是 ucrt64（/etc/msystem.d/UCRT64）。
    // 不指定 MSYSTEM 时 /etc/msystem 会默认成 MSYS，/etc/profile 就不会把 /ucrt64/bin 放进 PATH。
    if (!env.MSYSTEM) env.MSYSTEM = 'UCRT64'
    // 让（可能存在的）/etc/profile 不要 cd 到 $HOME，保留用户点的目录。
    if (!env.CHERE_INVOKING) env.CHERE_INVOKING = '1'
    // 把内置 git 与 coreutils 放到 PATH 最前面：`git` / `ls` 等开箱可用，
    // 同时不依赖 bin/bash.exe 启动器的内部 PATH 逻辑。
    prependPathDirs(env, [bundled.cmdDir, bundled.usrBin], ';')
  }

  return env
}
