/**
 * 子进程终止（Windows 上要收掉整棵进程树）。
 *
 * 背景：`acp/agentProcess.ts` 与 `acp/handlers/terminal.ts` 都用 `shell: true` 起进程，
 * Windows 上那层 shell 是 `cmd.exe` —— `child.kill('SIGTERM')` 只杀掉 cmd，真正干活的
 * 进程（node / npx / agent 本体）会变成孤儿继续跑，还会占着 stdout 管道让等待方永远收不到 exit。
 * 所以 win32 上改用 `taskkill /PID <pid> /T /F`（/T = 整棵树，/F = 强制）。
 *
 * POSIX 侧保持原语义：先 SIGTERM，宽限 `graceMs` 后 SIGKILL。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/** 进程是否还活着（exitCode / signalCode 任一非空即已退出）。 */
function isAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/**
 * 终止 `child`。可重复调用（已退出时直接返回）。
 *
 * @param child   要终止的子进程
 * @param graceMs POSIX 下 SIGTERM → SIGKILL 的宽限毫秒数（Windows 上忽略：taskkill /F 直接强杀）
 * @param platform 仅测试注入用，默认 process.platform
 */
export function terminateChildProcess(
  child: ChildProcess,
  graceMs: number,
  platform: NodeJS.Platform = process.platform
): void {
  if (!child.pid) return
  if (!isAlive(child)) return

  if (platform === 'win32') {
    // taskkill 本身是异步子进程：起失败（极少数被裁剪的 Windows）时退回 child.kill()。
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      killer.on('error', () => {
        try {
          child.kill()
        } catch {
          // 进程可能已消失
        }
      })
      killer.unref?.()
    } catch {
      try {
        child.kill()
      } catch {
        // 同上
      }
    }
    return
  }

  try {
    child.kill('SIGTERM')
  } catch {
    return
  }

  const timer = setTimeout(() => {
    if (!isAlive(child)) return
    try {
      child.kill('SIGKILL')
    } catch {
      // 进程已消失
    }
  }, graceMs)
  timer.unref?.()
}
