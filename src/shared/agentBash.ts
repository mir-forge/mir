/**
 * Windows 上 Agent bash 工具（以及内置终端默认 shell）的来源开关。
 *
 * 只有 Windows 有意义，macOS / POSIX 完全不看它（保持原有行为不变）。
 * - `bundled`（默认）：内置 MinGit 的 bash；
 * - `system`：系统 Git Bash（探测 Program Files 等路径），找不到时回退内置 MinGit。
 *
 * 纯模块、零依赖：主进程 / 渲染进程 / 自测脚本共用（与 `iconStyle.ts` 同套路）。
 */

export type AgentBashMode = 'bundled' | 'system'

export const DEFAULT_AGENT_BASH_MODE: AgentBashMode = 'bundled'

/** 只有精确等于 `'system'` 才算 system，其余脏值 / 缺省一律归一到内置。 */
export function normalizeAgentBashMode(raw: unknown): AgentBashMode {
  return raw === 'system' ? 'system' : DEFAULT_AGENT_BASH_MODE
}
