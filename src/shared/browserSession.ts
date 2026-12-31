/**
 * 浏览器承载面共用的 session partition 常量。
 *
 * 放在 shared（不依赖 electron）：主进程、渲染层与 selftest 脚本都能引用同一份字面量，
 * 避免各处散落 `'persist:browser'` / `'userscripts-anonymous'` 字符串导致漂移。
 */
export const BROWSER_PARTITION = 'persist:browser'
export const USERSCRIPTS_ANON_PARTITION = 'userscripts-anonymous'
