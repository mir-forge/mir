/**
 * Agent 子进程的启动与终止。
 *
 * 与参考实现一致：在 macOS / Linux 上经由登录 shell 启动，这样 `npx`、`uvx`
 * 等命令能拿到用户在 .zshrc / .bash_profile 里配置的 PATH；Windows 直接用
 * `shell: true`。参数逐个做单引号转义，避免空格与特殊字符被 shell 解释。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { MIR_BUNDLED_BASH_ENV, resolveAgentBashPath } from '../../shared/shellPaths'
import { normalizeAgentBashMode } from '../../shared/agentBash'
import { getStore } from '../store'
import { terminateChildProcess } from '../processTree'
import { accessSync, constants, existsSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { app } from 'electron'
import type { AcpAgentConfig } from '../../shared/acp'
import { buildAugmentedPathEnv, getShellPath } from '../../shared/commandPath'
import { buildProxyEnv } from '../../shared/proxy'
import { buildAugmentedNodePath, getActiveOutRoot } from '../hotRuntime'
import { getCurrentProxyConfig } from '../proxy'

/** 仓库内脚本（如内置 Agent bundle）不在会话 cwd 下，用该占位符展开成 app path */
export const APP_PATH_TOKEN = '{{APP_PATH}}'

/**
 * 内置 Agent 用 Electron 自己当 Node 运行（用户机器上不一定装了 node）。
 * 该占位符展开成当前可执行文件路径，配合 env ELECTRON_RUN_AS_NODE=1 使用。
 */
export const EXEC_PATH_TOKEN = '{{EXEC_PATH}}'

const STDERR_TAIL_LIMIT = 8000
const KILL_GRACE_MS = 5000

const LOGIN_SHELLS = new Set(['zsh', 'bash', 'ksh'])
const NON_LOGIN_SHELLS = new Set(['fish', 'sh', 'dash'])

export interface AgentExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface SpawnAgentOptions {
  /** Agent 进程的工作目录 */
  cwd: string
  onStderr?: (chunk: string, stderrTail: string) => void
  onExit?: (exit: AgentExit) => void
}

export interface AgentProcess {
  readonly agentId: string
  readonly child: ChildProcess
  readonly pid: number | undefined
  /** stderr 滚动尾部（最多 8000 字符），用于错误提示 */
  stderrTail(): string
  /** 子进程退出（或启动失败）时 resolve，永不 reject */
  readonly exited: Promise<AgentExit>
  /** SIGTERM，5s 后仍未退出则 SIGKILL */
  kill(): void
  /** 是否仍在运行 */
  running(): boolean
}

/** 单引号包裹；内部单引号替换为 '\'' */
export function shellEscape(arg: string): string {
  if (arg === '') return "''"
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export function expandAppPath(value: string): string {
  if (!value.includes(APP_PATH_TOKEN)) return value
  // 若引用的是 {{APP_PATH}}/out/...，热更新激活时优先指向活跃的 hot-updates/<ver> 根目录
  const activeOut = getActiveOutRoot()
  const replacedOut = value.split(`${APP_PATH_TOKEN}/out/`).join(`${activeOut}/`)
  return replacedOut.split(APP_PATH_TOKEN).join(app.getAppPath())
}

/** 展开内置 Agent 的可执行文件占位符（command / args / env 都可能用到） */
export function expandExecPath(value: string): string {
  if (!value.includes(EXEC_PATH_TOKEN)) return value
  return value.split(EXEC_PATH_TOKEN).join(process.execPath)
}

/** 一次展开所有占位符 */
export function expandPlaceholders(value: string): string {
  return expandExecPath(expandAppPath(value))
}

/**
 * 挑选启动用的 shell：
 * - $SHELL 是 zsh / bash / ksh → 用登录 shell（-l）
 * - $SHELL 是 fish / sh / dash → 不加 -l（fish 的 -l 语义不同、sh 不需要）
 * - 其它情况探测常见路径
 */
export function resolveUnixShell(): { shell: string, login: boolean } {
  const envShell = process.env.SHELL
  if (envShell) {
    const name = basename(envShell).replace(/\.exe$/i, '')
    if (LOGIN_SHELLS.has(name)) return { shell: envShell, login: true }
    if (NON_LOGIN_SHELLS.has(name)) return { shell: envShell, login: false }
  }

  for (const candidate of ['/bin/bash', '/usr/bin/bash', '/bin/sh']) {
    if (existsSync(candidate)) return { shell: candidate, login: true }
  }

  return { shell: '/bin/sh', login: false }
}

function buildEnv(agent: AcpAgentConfig): NodeJS.ProcessEnv {
  let env: NodeJS.ProcessEnv = { ...process.env }
  if (!env.MIR_USER_DATA_DIR) {
    try {
      env.MIR_USER_DATA_DIR = app.getPath('userData')
    } catch {
      // ignore if app path unavailable
    }
  }
  // 打包版 Electron 从 Finder / Dock 启动时未继承 .zshrc 中的 nvm / homebrew PATH；
  // 并且 `zsh -l -c` 不加载交互式 `.zshrc`。在主进程侧先注入完整用户 shell PATH + 常见 bin 目录，
  // 确保 Agent 及其派生的子进程（如 MCP Server）开箱即用找到 node / npx / uvx。
  const shellPath = getShellPath()
  const basePath = [env.PATH, shellPath].filter(Boolean).join(process.platform === 'win32' ? ';' : ':')
  const augmentedPath = buildAugmentedPathEnv({ ...env, PATH: basePath })
  if (augmentedPath) env.PATH = augmentedPath

  // 全局网络代理环境变量注入（放在 agent.env 合并之前，保留单 Agent 显式覆盖能力）
  env = buildProxyEnv(getCurrentProxyConfig(), env)

  for (const [key, value] of Object.entries(agent.env ?? {})) {
    env[key] = expandPlaceholders(value)
  }
  // 透传活跃 out 根目录与 app.asar/node_modules 到 ELECTRON_RUN_AS_NODE=1 子进程，
  // 确保热更新后的内置 agent/index.js 能够 require 外壳依赖（如 @earendil-works/pi-coding-agent）。
  env.MIR_ACTIVE_OUT_ROOT = getActiveOutRoot()
  if (env.ELECTRON_RUN_AS_NODE === '1') {
    env.NODE_PATH = buildAugmentedNodePath(env.NODE_PATH)
  }
  // Windows：把内置 Git Bash（内置 git 的 bin/bash.exe，接枝自 PortableGit）路径透传给 agent 子进程。
  // agent 进程是 ELECTRON_RUN_AS_NODE=1 的纯 Node，没有 electron app、拿不到 resourcesPath，
  // 只能由主进程解析好再传（pi 的 createBashToolDefinition({ shellPath }) 会用它）。
  if (process.platform === 'win32') {
    try {
      let mode = normalizeAgentBashMode(undefined)
      try {
        const rawSettings = getStore().get('settings') as Record<string, unknown> | undefined
        mode = normalizeAgentBashMode(rawSettings?.agentBash)
      } catch {
        // store 不可用（单测 / 非 Electron 环境）时按默认 bundled
      }
      const resolved = resolveAgentBashPath(mode, {
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath()
      })
      if (resolved.path) env[MIR_BUNDLED_BASH_ENV] = resolved.path
      if (resolved.fallback) {
        console.warn(
          '[agentProcess] 系统 Git Bash 未找到，已回退内置 MinGit bash (system Git Bash not found, falling back to bundled MinGit)'
        )
      }
    } catch {
      // app 不可用（单测 / 非 Electron 环境）时跳过：agent 侧会回退到 pi 自己的 Git Bash 探测
    }
  }
  return env
}

function isDirectExecutable(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed || !isAbsolute(trimmed)) return false
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(trimmed)) return false
  try {
    accessSync(trimmed, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function spawnAgentProcess(agent: AcpAgentConfig, options: SpawnAgentOptions): AgentProcess {
  const command = expandPlaceholders(agent.command)
  const args = (agent.args ?? []).map(expandPlaceholders)
  const env = buildEnv(agent)

  let child: ChildProcess
  if (isDirectExecutable(command)) {
    // command 本身是存在的绝对路径可执行文件（如内置 mir-harness 的 process.execPath + ELECTRON_RUN_AS_NODE=1）：
    // 直接 spawn，跳过多余的 `/bin/zsh -l -c` 或 Windows cmd shell 包装层，消除冷启动 shell 开销。
    child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      env,
      windowsHide: true
    })
  } else if (process.platform === 'win32') {
    child = spawn(command, args, { shell: true, stdio: 'pipe', cwd: options.cwd, env })
  } else {
    const { shell, login } = resolveUnixShell()
    const flags = login ? ['-l', '-c'] : ['-c']
    const commandLine = [command, ...args].map(shellEscape).join(' ')
    child = spawn(shell, [...flags, commandLine], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      env
    })
  }

  let tail = ''
  let settled = false
  let resolveExit: (exit: AgentExit) => void = () => undefined
  const exited = new Promise<AgentExit>((resolve) => {
    resolveExit = resolve
  })

  const appendTail = (chunk: string): void => {
    tail = (tail + chunk).slice(-STDERR_TAIL_LIMIT)
    options.onStderr?.(chunk, tail)
  }

  const settle = (exit: AgentExit): void => {
    if (settled) return
    settled = true
    resolveExit(exit)
    options.onExit?.(exit)
  }

  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => appendTail(chunk))

  child.on('error', (error: Error) => {
    appendTail(`\n[spawn error] ${error.message}\n`)
    settle({ code: null, signal: null })
  })
  child.once('exit', (code, signal) => settle({ code, signal }))

  return {
    agentId: agent.id,
    child,
    pid: child.pid,
    stderrTail: () => tail,
    exited,
    running: () => !settled && child.exitCode === null && child.signalCode === null,
    kill: () => {
      if (!child.pid) return
      if (settled || child.exitCode !== null || child.signalCode !== null) return

      // Windows 上 `shell: true` 起的是 cmd.exe，只 kill 直接子进程会把真正的 agent
      // 留成孤儿 → 交给 terminateChildProcess（win32 走 taskkill /T /F 收整棵树）。
      terminateChildProcess(child, KILL_GRACE_MS)
    }
  }
}
