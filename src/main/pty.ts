import * as fs from 'fs'
import { dirname, join } from 'node:path'
import type { IPty } from 'node-pty'
import type { WebContents } from 'electron'
import { app } from 'electron'
import type { BundledMingitPaths, BundledMingitShell } from '../shared/shellPaths'
import { bundledMingitShell, resolveBundledMingitInApp, resolveSystemGitBash } from '../shared/shellPaths'
import { normalizeAgentBashMode, type AgentBashMode } from '../shared/agentBash'
import { getStore } from './store'
import { buildPtyEnv, resolvePtyShell } from './ptyShell'
import { describePath, probePath, resolveNodePtyHelperPath } from './ptyHelperPath'

interface PtySession {
  proc: IPty
  owner: WebContents | null
  onOwnerDestroyed: (() => void) | null
}

const sessions: Map<string, PtySession> = new Map()

type NodePtyModule = typeof import('node-pty')

let ptyModule: NodePtyModule | null = null
// Absolute path node-pty was actually loaded from — surfaced in spawn error
// messages so "posix_spawnp failed." never again hides a resolution problem.
let ptyLoadedFrom = '<not loaded>'
let ptyModuleDir = '<not loaded>'

function safeResolve(id: string): string {
  try {
    return require.resolve(id)
  } catch {
    return ''
  }
}

/**
 * Load node-pty explicitly from `<appPath>/node_modules/node-pty`.
 *
 * Why not a bare `require('node-pty')`: node-pty's lib/unixTerminal.js derives its
 * spawn-helper path as
 *   path.resolve(__dirname, native.dir + '/spawn-helper').replace('app.asar', 'app.asar.unpacked')
 * That replace() only produces a valid path when `__dirname` sits *inside* app.asar —
 * the asar layer then redirects the unpacked native files under app.asar.unpacked.
 * If NODE_PATH resolution lands on the real `app.asar.unpacked/node_modules/node-pty`
 * copy instead, the replace() rewrites it to `app.asar.unpacked.unpacked/...`, which
 * does not exist → posix_spawnp ENOENT reported as a bare "posix_spawnp failed.".
 * Resolving through app.getAppPath() keeps `__dirname` inside app.asar for both the
 * packaged shell and the hot-updated bundle (app.getAppPath() is still the .asar).
 */
function loadNodePty(): NodePtyModule {
  const tried: string[] = []

  // Try the asar copy directly (Fix A/F-b): no `existsSync(package.json)` gate —
  // that looks for the package.json *entry in the asar index*, so a miss there
  // would silently push us onto the poisoned on-disk copy. Instead we require it
  // and then validate where the module graph actually landed.
  let candidate = ''
  try {
    const appPath = app.getAppPath()
    if (appPath) candidate = join(appPath, 'node_modules', 'node-pty')
  } catch {
    // app unavailable (e.g. plain-node unit test) — fall through to the implicit path.
  }

  if (candidate) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(candidate) as NodePtyModule
      const resolved = safeResolve(candidate)
      if (resolved.includes('app.asar.unpacked')) {
        // Never accept the on-disk unpacked copy: its __dirname is already inside
        // app.asar.unpacked, so node-pty's own replace() rewrites spawn-helper to
        // app.asar.unpacked.unpacked/… — a path that cannot exist.
        throw new Error(`resolution landed in the unpacked tree: ${resolved}`)
      }
      ptyLoadedFrom = resolved || candidate
      ptyModuleDir = candidate
      return mod
    } catch (e) {
      tried.push(`${candidate} → ${(e as Error).message}`)
      console.error('[pty] cannot load node-pty from', candidate, e)
    }
  }

  // Last resort for unusual launch layouts (dev server, plain-node harness).
  // Fix F-a: if the implicit resolution points into app.asar.unpacked we refuse to
  // load it instead of silently "succeeding" into a state where every single
  // pty:create is guaranteed to fail with the misleading "posix_spawnp failed.".
  const implicit = safeResolve('node-pty')
  if (implicit.includes('app.asar.unpacked')) {
    throw new Error(
      '[pty] refusing to load node-pty from the unpacked tree: ' + implicit + '. ' +
        'Expected <app>/node_modules/node-pty inside app.asar — node-pty derives spawn-helper as ' +
        "path.resolve(__dirname,'prebuilds/<plat>-<arch>/spawn-helper').replace('app.asar','app.asar.unpacked'); " +
        'with __dirname already inside app.asar.unpacked that replace yields app.asar.unpacked.unpacked/… ' +
        '(physically impossible → posix_spawn ENOENT), so loading this copy can only ever fail. ' +
        'Check NODE_PATH ordering (app.asar/node_modules must come before app.asar.unpacked/node_modules). ' +
        `Tried: ${tried.join(' | ') || '<no explicit candidate>'}`
    )
  }
  console.warn('[pty] falling back to implicit require("node-pty"); tried:', tried.join(' | ') || '<no candidate>')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('node-pty') as NodePtyModule
  ptyLoadedFrom = implicit || 'node-pty'
  ptyModuleDir = implicit ? dirname(dirname(implicit)) : 'node-pty'
  return mod
}

// Loaded lazily: the first PTY is created long after app ready, so app.getAppPath()
// is reliable by then (and device tests / typecheck never pay for the require).
function getPty(): NodePtyModule {
  if (!ptyModule) ptyModule = loadNodePty()
  return ptyModule
}

/**
 * node-pty's public IPty typings expose neither destroy() nor dispose(), but the
 * UnixTerminal runtime object owns a tty.ReadStream + write queue that must be
 * released explicitly (destroy() closes the read fd and drops the queued writes;
 * kill() alone only signals the shell). Called on both places where a session
 * goes away, so an exited/failed PTY never keeps its master fd open.
 */
function teardownPty(proc: IPty): void {
  const p = proc as IPty & { destroy?: () => void; dispose?: () => void }
  try {
    if (typeof p.destroy === 'function') p.destroy()
    else if (typeof p.dispose === 'function') p.dispose()
  } catch {
    // already torn down / already destroyed
  }
}

/**
 * 内置 git + bash（MinGit + 接枝 bash，Windows 打包版才带）。拿不到就是 null —— 终端回退到 PowerShell / cmd，
 * POSIX 侧完全不看它。
 */
function resolveBundledGit(): BundledMingitPaths | null {
  if (process.platform !== 'win32') return null
  try {
    return resolveBundledMingitInApp({
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath()
    })
  } catch {
    return null
  }
}

/** 读取 Agent bash 偏好（settings.agentBash）；store 不可用时按默认 bundled。 */
function readAgentBashMode(): AgentBashMode {
  try {
    const rawSettings = getStore().get('settings') as Record<string, unknown> | undefined
    return normalizeAgentBashMode(rawSettings?.agentBash)
  } catch {
    return normalizeAgentBashMode(undefined)
  }
}

/** 系统 Git Bash（仅 Windows 且偏好为 system 时探测）；找不到返回 null。 */
function resolveSystemShell(mode: AgentBashMode): BundledMingitShell | null {
  if (process.platform !== 'win32' || mode !== 'system') return null
  const bash = resolveSystemGitBash(process.env, userShellFileExists)
  return bash ? { path: bash, kind: 'bash' } : null
}

/** 用户自定义 shell 是否是个真实存在的文件（原实现的语义，保持逐字一致）。 */
function userShellFileExists(target: string): boolean {
  try {
    return fs.existsSync(target) && fs.statSync(target).isFile()
  } catch {
    return false
  }
}

// Broadcast to the owning webContents only (guarded), so a destroyed window
// neither throws "Object has been destroyed" nor keeps the closure meaningful.
function safeSend(wc: WebContents | null, channel: string, payload: unknown): void {
  if (wc && !wc.isDestroyed()) {
    wc.send(channel, payload)
  }
}

export function createPtyProcess(id: string, cwd: string, shellPath?: string, sender?: WebContents): void {
  // Same tab id re-created (e.g. restart) — make sure the old process dies.
  closePtyProcess(id)

  // Windows：用户自定义 shell →（偏好 system 时）系统 Git Bash → 内置 Git Bash → PowerShell → cmd
  // （见 ptyShell.resolvePtyShell）；POSIX：用户自定义 shell → $SHELL → /bin/zsh，参数恒为 ['-l']。
  const bundledGit = resolveBundledGit()
  const bundledShell = bundledGit ? bundledMingitShell(bundledGit) : null
  const bashPreference = readAgentBashMode()
  const systemShell = resolveSystemShell(bashPreference)
  if (process.platform === 'win32' && bashPreference === 'system' && !systemShell && bundledShell) {
    console.warn(
      '[pty] 系统 Git Bash 未找到，已回退内置 MinGit bash (system Git Bash not found, falling back to bundled MinGit)'
    )
  }
  const choice = resolvePtyShell({
    platform: process.platform,
    userShell: shellPath,
    bundledShell,
    bashPreference,
    systemShell,
    envShell: process.env.SHELL,
    systemRoot: process.env.SystemRoot,
    fileExists: userShellFileExists
  })
  const shell = choice.shell
  const usingBundled = !(process.platform === 'win32' && bashPreference === 'system' && systemShell)
  const env = buildPtyEnv({
    platform: process.platform,
    baseEnv: process.env,
    bundled: bundledGit,
    usingBundled
  })

  let pty: NodePtyModule
  let proc: IPty
  try {
    pty = getPty()
    proc = pty.spawn(shell, choice.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd,
      env
    })
  } catch (err) {
    // node-pty collapses every posix_spawn failure into "posix_spawnp failed.";
    // the errno, the shell and the actual node-pty/spawn-helper paths are the only
    // things that make it debuggable — so they go into both the log and the error
    // that propagates to the renderer (which shows it to the user).
    //
    // `message=` goes FIRST and the errno is taken from statSync of the helper path
    // node-pty really uses (it throws a bare Error, so `err.errno` is always
    // undefined): the renderer clamps this string, and the old tail-first layout
    // put the root cause exactly where it got cut off.
    const e = err as NodeJS.ErrnoException
    // node-pty 整体加载失败时（getPty() 自己抛错）根本不存在「它会去 spawn 的 helper」
    // 可言：ptyModuleDir 还是 '<not loaded>'，再跑一遍 helperPath 算术只会拼出
    // /…/<not loaded>/prebuilds/… 这种假路径噪声，把真正的加载错误挤到后面。
    // Windows 走 ConPTY，没有 spawn-helper（node-pty 用 conpty.dll / OpenConsole.exe），
    // 跑一遍 POSIX helper 算术只会把 /…/<not loaded>/prebuilds/… 这种假路径塞进错误文案。
    const ptyLoaded = ptyModuleDir !== '<not loaded>'
    const helper = ptyLoaded && process.platform !== 'win32' ? resolveNodePtyHelperPath(ptyModuleDir) : null
    const detail =
      `message=${e?.message ?? String(err)} ` +
      `errno=${helper ? probePath(helper.helperPath).errno : '-'} ` +
      `shell=${shell} cwd=${cwd} ` +
      `node-pty=${ptyLoadedFrom} ` +
      (helper
        ? `helperPath=${describePath(helper.helperPath)} ` +
          `node-native-dir=${helper.nativeDir}` +
          (helper.poisoned ? ' POISONED=1' : '')
        : 'node-pty-load=FAILED') +
      ` node-error(errno=${e?.errno ?? '-'},code=${e?.code ?? '-'})`
    console.error('[pty] spawn failed:', detail, err)
    throw new Error(`Failed to start terminal: ${detail}`)
  }

  // The renderer that asked for this PTY owns it. If that renderer dies
  // (crash / window closed) it can no longer send pty:close — kill the shell
  // ourselves so neither the child process nor the session leaks.
  const owner = sender && !sender.isDestroyed() ? sender : null
  let onOwnerDestroyed: (() => void) | null = null
  if (owner) {
    onOwnerDestroyed = () => closePtyProcess(id)
    owner.once('destroyed', onOwnerDestroyed)
  }

  sessions.set(id, { proc, owner, onOwnerDestroyed })

  proc.onData((data: string) => {
    safeSend(owner, `pty:data:${id}`, data)
  })

  proc.onExit(({ exitCode }) => {
    const s = sessions.get(id)
    if (s) {
      if (s.onOwnerDestroyed && s.owner) {
        s.owner.removeListener('destroyed', s.onOwnerDestroyed)
      }
      sessions.delete(id)
    }
    // Release the pty's tty.ReadStream + queued writes as soon as the child is
    // gone; without this every exited shell keeps its master fd open until the
    // main process quits.
    teardownPty(proc)
    // A destroyed owner may still be ref-counted by Electron briefly; send to
    // it only if alive, otherwise nothing (no other window expects this channel).
    const wc = s?.owner ?? owner
    if (wc && !wc.isDestroyed()) {
      wc.send(`pty:exit:${id}`, exitCode)
    }
  })
}

export function writePtyProcess(id: string, data: string): void {
  const s = sessions.get(id)
  if (!s) {
    // Data for a PTY that never started (spawn failure) or already exited:
    // visible instead of a silent drop, so "terminal echoes nothing" is traceable.
    console.warn(`[pty] write to unknown session id=${id} bytes=${data.length}`)
    return
  }
  s.proc.write(data)
}

export function resizePtyProcess(id: string, cols: number, rows: number): void {
  sessions.get(id)?.proc.resize(cols, rows)
}

export function closePtyProcess(id: string): void {
  const s = sessions.get(id)
  if (!s) return
  if (s.onOwnerDestroyed && s.owner) {
    try { s.owner.removeListener('destroyed', s.onOwnerDestroyed) } catch {}
  }
  try { s.proc.kill() } catch {}
  teardownPty(s.proc)
  sessions.delete(id)
}

// Last-resort sweep: kill every shell on app quit so no zsh orphans survive
// the main process.
export function killAllPtyProcesses(): void {
  for (const id of Array.from(sessions.keys())) {
    closePtyProcess(id)
  }
}

/**
 * 只读快照：内置终端的 `tab.id → OS pid` 登记表（供「进程与存储管理器」归属展示）。
 *
 * - `id` 就是渲染进程传进来的 tab.id（见 center/TerminalTab.vue 的 ptyCreate(props.tab.id, ...)）；
 * - `proc.process` 是当前前台程序名（zsh / node / …），拿不到就返回空串；
 * - 绝不创建/销毁任何会话：本函数只读取 `sessions` Map。
 */
export function listPtySessions(): Array<{ id: string; pid: number; process: string }> {
  const out: Array<{ id: string; pid: number; process: string }> = []
  for (const [id, session] of sessions.entries()) {
    const pid = session?.proc?.pid
    if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) continue
    let proc = ''
    try {
      proc = session.proc.process || ''
    } catch {
      // 进程已退出时 node-pty 读取属性可能抛错，忽略即可
    }
    out.push({ id, pid, process: proc })
  }
  return out
}
