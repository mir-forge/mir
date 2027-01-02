/**
 * Windows 内置 MinGit（Git for Windows）路径解析 —— A / E 块的共享契约，
 * 供 C（终端 shell，src/main/pty.ts）与 D（Agent shell，src/agent/piEngine.ts）消费。
 *
 * 布局：
 *   - 打包版：`<process.resourcesPath>/mingit`（package.json 的
 *     `build.win.extraResources: [{ from: "resources/mingit", to: "mingit" }]`）；
 *   - 开发态：仓库里的 `resources/mingit`（执行 `node scripts/fetch-mingit.mjs` 后才有）。
 *
 * 两者都可能不存在（没跑过 fetch-mingit），所以这里只做「存在就返回路径」，
 * 绝不抛错；拿不到时返回 null，由调用方回退到系统 Git Bash / PATH 查找。
 *
 * 注意：官方 MinGit zip 里**没有** `bin/bash.exe`，只有 `usr/bin/sh.exe`（dash）与
 * `usr/bin` 下的 coreutils。要真 bash 得用 PortableGit 布局（`bin/bash.exe`），
 * 所以 `resolveBundledMingitShell` 按 bash → sh 的顺序回退，并在返回值里带上用的是哪一个。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'

/** resources 下的目录名（与 electron-builder extraResources 的 to 一致）。 */
export const MINGIT_DIR_NAME = 'mingit'

/** MinGit 相对自身根目录的关键路径。 */
export const MINGIT_RELATIVE_PATHS = {
  git: path.join('cmd', 'git.exe'),
  bash: path.join('bin', 'bash.exe'),
  sh: path.join('usr', 'bin', 'sh.exe'),
  usrBin: path.join('usr', 'bin'),
  mingwBin: path.join('mingw64', 'bin')
} as const

export interface BundledMingitPaths {
  /** `<resources>/mingit` 绝对路径（目录可能不存在）。 */
  root: string
  /** 目录是否存在。 */
  present: boolean
  git: string | null
  bash: string | null
  sh: string | null
  usrBin: string
  mingwBin: string
}

export interface BundledMingitShell {
  /** 可直接作为 shell 启动的可执行文件绝对路径。 */
  path: string
  /** 用的是哪个 shell：PortableGit 布局的 bash，还是 MinGit 自带的 dash。 */
  kind: 'bash' | 'sh'
}

function firstExisting(...candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 解析内置 MinGit 的各个可执行文件路径。
 * @param resourcesDir 通常是 `process.resourcesPath`（打包版）或仓库根目录（开发态）。
 */
export function resolveBundledMingit(resourcesDir: string): BundledMingitPaths {
  const root = path.join(resourcesDir, MINGIT_DIR_NAME)
  const present = existsSync(root)
  return {
    root,
    present,
    git: present ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.git)) : null,
    bash: present ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.bash)) : null,
    sh: present ? firstExisting(path.join(root, MINGIT_RELATIVE_PATHS.sh)) : null,
    usrBin: path.join(root, MINGIT_RELATIVE_PATHS.usrBin),
    mingwBin: path.join(root, MINGIT_RELATIVE_PATHS.mingwBin)
  }
}

/**
 * 解析内置 MinGit 提供的 POSIX shell（bash 优先，其次 dash）。
 * 返回 null 表示包里没带可用 shell —— 调用方应回退到系统 Git Bash / PATH。
 */
export function resolveBundledMingitShell(resourcesDir: string): BundledMingitShell | null {
  const { bash, sh } = resolveBundledMingit(resourcesDir)
  if (bash) return { path: bash, kind: 'bash' }
  if (sh) return { path: sh, kind: 'sh' }
  return null
}
