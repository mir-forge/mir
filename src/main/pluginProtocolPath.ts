/**
 * `mir-plugin://` 协议请求的路径解析与越界防护（纯函数，零 Electron 依赖，可单测）。
 *
 * 背景：`new URL('mir-plugin://../x').hostname === '..'`，若直接把 hostname 当目录名传给
 * `resolve(getPluginsDir(), pluginId)`，插件根目录会被解析成 `<userData>` 根，
 * 之后的「前缀比较」guard 就形同虚设（`mir-plugin://../mir-state.json` 可读任意文件）。
 * 所以必须：
 *   1. 先做 pluginId 白名单校验（显式拒绝 `.` / `..` / 含 `/` `\`）；
 *   2. 再断言 `dirname(pluginRoot) === resolve(pluginsDir)`（纵深防御）；
 *   3. 最后才归一化文件路径，越界一律拒绝；畸形百分号编码不得抛错（返回 400）。
 */
import { dirname, resolve, sep } from 'path'

/** 合法插件 id：字母数字开头，只允许字母数字与 `._-`（`.` / `..` 天然不合法，另行显式拒绝）。 */
export const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type PluginProtocolPathResult =
  | { ok: true; pluginRoot: string; filePath: string; fullPath: string }
  | { ok: false; status: 403 | 400; reason: string }

export function isSafePluginId(pluginId: string): boolean {
  if (typeof pluginId !== 'string' || !pluginId) return false
  if (pluginId === '.' || pluginId === '..') return false
  if (pluginId.includes('/') || pluginId.includes('\\')) return false
  return PLUGIN_ID_RE.test(pluginId)
}

/**
 * 把 `mir-plugin://<pluginId>/<pathname>` 解析成插件目录内的绝对路径。
 * 任何越界 / 非法 id 返回 `{ ok: false, status }`，绝不抛错。
 */
export function resolvePluginProtocolPath(
  pluginsDir: string,
  pluginId: string,
  rawPathname: string
): PluginProtocolPathResult {
  if (!isSafePluginId(pluginId)) {
    return { ok: false, status: 403, reason: 'invalid plugin id' }
  }
  const pluginsRoot = resolve(pluginsDir)
  const pluginRoot = resolve(pluginsRoot, pluginId)
  // 纵深防御：插件根目录必须严格是 plugins 目录的直接子目录
  if (pluginRoot === pluginsRoot || dirname(pluginRoot) !== pluginsRoot) {
    return { ok: false, status: 403, reason: 'plugin root escapes plugins dir' }
  }

  let filePath: string
  try {
    filePath = decodeURIComponent(rawPathname)
  } catch {
    return { ok: false, status: 400, reason: 'malformed percent-encoding' }
  }

  const fullPath = resolve(pluginRoot, `.${filePath.startsWith('/') ? '' : '/'}${filePath}`)
  // 路径越界防护：`..` 等归一化后必须仍在插件目录内
  if (fullPath !== pluginRoot && !fullPath.startsWith(pluginRoot + sep)) {
    return { ok: false, status: 403, reason: 'path escapes plugin dir' }
  }
  return { ok: true, pluginRoot, filePath, fullPath }
}
