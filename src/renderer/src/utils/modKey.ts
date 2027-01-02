/**
 * 修饰键标签的平台化（macOS = `⌘`，Windows / Linux = `Ctrl`）。
 *
 * 为什么集中在这里：快捷键提示散落在欢迎页（CenterPane 的 `⌘T` / `⌘P` / `⌘\` / `⌘⇧P`）、
 * 聊天输入框的忙时提示、设置项文案里；各写一遍迟早漏掉某个平台，写错只会让 Windows 用户
 * 看到一串按不出来的 `⌘`。
 *
 * 用法：
 *   - 模板里直接组合：`modCombo('T')` → `⌘T` / `Ctrl+T`；`modCombo('⇧P')` → `⌘⇧P` / `Ctrl+Shift+P`
 *   - i18n 文案里写 `{mod}S` / `{mod}Enter`，调用处传 `{ mod: MOD_PREFIX }`
 *     （macOS：`⌘S` / `⌘Enter`；Windows：`Ctrl+S` / `Ctrl+Enter`）
 */

const IS_MAC =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

/** 当前平台是否为 macOS（渲染层视角）。 */
export const IS_MAC_PLATFORM = IS_MAC

/** 修饰键本身：`⌘` / `Ctrl`。 */
export const MOD_KEY = IS_MAC ? '⌘' : 'Ctrl'

/**
 * 组合键前缀（带分隔符）：macOS = `⌘`，其他 = `Ctrl+`。
 * 专门给 i18n 占位符用 —— `{mod}S` 在 macOS 渲染成 `⌘S`，在 Windows 渲染成 `Ctrl+S`。
 */
export const MOD_PREFIX = IS_MAC ? '⌘' : 'Ctrl+'

/**
 * 把 mac 记法的组合键转成当前平台的标签。
 *
 * @param keys mac 记法：`'T'`、`'⇧P'`、`'\\'`、`'⌥←'` …
 * @param isMac 仅测试注入用，默认取当前平台
 */
export function modCombo(keys: string, isMac: boolean = IS_MAC): string {
  const raw = keys.trim()
  if (isMac) return `⌘${raw}`
  const tokens: string[] = []
  for (const ch of raw) {
    if (ch === '⇧') tokens.push('Shift')
    else if (ch === '⌥') tokens.push('Alt')
    else if (ch === '⌃') tokens.push('Ctrl')
    else tokens.push(ch)
  }
  return ['Ctrl', ...tokens].join('+')
}
