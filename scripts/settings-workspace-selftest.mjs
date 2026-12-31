#!/usr/bin/env node
/**
 * settings-workspace:selftest — 「设置从弹窗改为占用中间主区」结构门禁。
 *
 * 背景：设置（SettingsOverlay / SettingsShell）从 App.vue 的全局浮层区搬进了
 * `.center-pane`，成为「项目列表 → 设置目录 208px → 设置内容 flex:1 → 右栏」的中间区。
 * 这条链路全是 CSS/DOM 层面的约定，没有类型系统兜底，所以用源码断言钉住：
 *
 *   1. App.vue 的 `<SettingsOverlay` 在 `.center-pane` 内、全局浮层区不再有它；
 *   2. App.vue 的 `<CenterPane` 仍是 `v-if="startupReady"`（没被加上 overlayMode 之类条件）；
 *   3. 隐藏中间区只用 `visibility: hidden`，不存在对 `.center-pane` 的 `display: none` / `v-show`
 *      （display:none 会销毁 <webview> guest 的 compositor 状态，切回对话要整页重载）；
 *   4. SettingsOverlay.vue 透传 mode；SettingsShell.vue 有 mode prop / is-workspace 分支 /
 *      workspace 下 nav 宽 208px / 目录栏有返回按钮；两个 locale 都有 settingsV2.nav.back；
 *   5. **变异自证**：把 App.vue 源码里的 `visibility: hidden` 换成 `display: none`（仅内存字符串替换，
 *      不写盘）后，第 3 条断言必须失败 —— 证明断言不是恒真。
 *
 * 纯 Node，不启动 Electron，不碰任何用户数据。
 * 运行：node scripts/settings-workspace-selftest.mjs（或 npm run settings-workspace:selftest）
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const failures = []

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const appSrc = read('src/renderer/src/App.vue')
const overlaySrc = read('src/renderer/src/components/SettingsOverlay.vue')
const shellSrc = read('src/renderer/src/components/settings/SettingsShell.vue')
const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'))

/* ── 源码切片工具 ─────────────────────────────────────────────────────── */

/** 取 `.center-pane` 那一段模板（`<div class="center-pane"` → `<!-- Splitter R -->`）。 */
function centerPaneRegion(src) {
  const start = src.indexOf('<div class="center-pane"')
  if (start === -1) return ''
  const end = src.indexOf('<!-- Splitter R -->', start)
  return end === -1 ? src.slice(start) : src.slice(start, end)
}

/** 取全局浮层区（`<!-- Global modals -->` → `</template>`）。 */
function globalModalsRegion(src) {
  const start = src.indexOf('<!-- Global modals -->')
  if (start === -1) return ''
  const end = src.indexOf('</template>', start)
  return end === -1 ? src.slice(start) : src.slice(start, end)
}

/** 取 `.center-pane` 相关的 <style> 规则（只看选择器里带 `.center-pane` 的规则，注释先剥掉）。 */
function centerPaneStyleRules(src) {
  const styleStart = src.indexOf('<style')
  if (styleStart === -1) return ''
  // 注释里的「display: none」之类的描述文字不算规则，必须先剔掉
  const style = src.slice(styleStart).replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  const re = /([^{}]*\.center-pane[^{}]*)\{([^}]*)\}/g
  let m
  while ((m = re.exec(style))) out.push(`${m[1].trim()}{${m[2]}}`)
  return out.join('\n')
}

/* ── 1. App.vue：SettingsOverlay 挂载点 ───────────────────────────────── */

const centerRegion = centerPaneRegion(appSrc)
const modalsRegion = globalModalsRegion(appSrc)

check(
  'A1 App.vue 的 .center-pane 区域内存在 <SettingsOverlay',
  /<SettingsOverlay\b/.test(centerRegion),
  '中心区里没找到 <SettingsOverlay'
)

check(
  'A2 全局浮层区（Global modals）不再挂 <SettingsOverlay',
  modalsRegion.length > 0 && !/<SettingsOverlay\b/.test(modalsRegion),
  '全局浮层区里还留着 <SettingsOverlay'
)

const overlayOccurrences = (appSrc.match(/<SettingsOverlay\b/g) ?? []).length
check(
  'A3 整个 App.vue 模板里 <SettingsOverlay 只出现一次（且带 mode="workspace"）',
  overlayOccurrences === 1 && /<SettingsOverlay[^>]*\bmode="workspace"/.test(centerRegion),
  `出现 ${overlayOccurrences} 次 / mode="workspace" 缺失`
)

check(
  'A4 App.vue 的 <SettingsOverlay 排在 <CenterPane 之后（不抢 CenterPane 的 DOM 位置）',
  (() => {
    const iCenter = centerRegion.indexOf('<CenterPane')
    const iSettings = centerRegion.indexOf('<SettingsOverlay')
    return iCenter !== -1 && iSettings !== -1 && iSettings > iCenter
  })()
)

/* ── 2. App.vue：CenterPane 挂载条件不能被 overlay 状态污染 ───────────── */

const centerPaneTag = /<CenterPane\b[^>]*>/.exec(appSrc)?.[0] ?? ''
check(
  'A5 <CenterPane> 仍是 v-if="startupReady"',
  /v-if="startupReady"/.test(centerPaneTag),
  `实际标签：${centerPaneTag || '(未找到)'}`
)
check(
  'A6 <CenterPane> 没有被加上 overlayMode / settingsReplacesCenter 之类的条件',
  centerPaneTag.length > 0 && !/overlayMode|settingsReplacesCenter|settingsLivePreview/.test(centerPaneTag),
  `实际标签：${centerPaneTag}`
)

const centerPaneDivTag = /<div\b[^>]*class="center-pane"[^>]*>/.exec(appSrc)?.[0] ?? ''
check(
  'A7 .center-pane 容器本身没有 v-show / v-if（不整块卸载中间区）',
  centerPaneDivTag.length > 0 && !/\bv-show\b|\bv-if\b/.test(centerPaneDivTag),
  `实际标签：${centerPaneDivTag || '(未找到)'}`
)

/* ── 3. App.vue：隐藏中间区只用 visibility ────────────────────────────── */

const paneRules = centerPaneStyleRules(appSrc)

check(
  'A8 .center-pane 有 position: relative（给 absolute 设置层做定位父级）',
  /\.center-pane\s*\{[^}]*position:\s*relative/.test(paneRules),
  `实际规则：\n${paneRules}`
)

check(
  'A9 .center-pane.is-settings-open 用 visibility: hidden 隐藏 .center-pane-inner',
  /\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*visibility:\s*hidden/.test(paneRules),
  `实际规则：\n${paneRules}`
)

check(
  'A10 .center-pane 相关规则里不存在 display: none（会销毁 webview compositor 状态）',
  paneRules.length > 0 && !/display:\s*none/.test(paneRules),
  `实际规则：\n${paneRules}`
)

check(
  'A11 App.vue 里 settingsReplacesCenter 的判定含 !uiStore.settingsLivePreview（live preview 不替换中间区）',
  /const\s+settingsReplacesCenter\s*=\s*computed\(\s*\(\)\s*=>\s*uiStore\.overlayMode\s*===\s*'settings'\s*&&\s*!uiStore\.settingsLivePreview\s*\)/.test(
    appSrc
  ),
  '未找到期望的 computed 定义'
)

/* ── 4. SettingsOverlay / SettingsShell / i18n ───────────────────────── */

check(
  'B1 SettingsOverlay.vue 声明 mode prop（overlay | workspace，默认 overlay）并透传给 SettingsShell',
  /defineProps<\{\s*mode\?:\s*'overlay'\s*\|\s*'workspace'\s*\}>\(\)/.test(overlaySrc) &&
    /\{\s*mode:\s*'overlay'\s*\}/.test(overlaySrc) &&
    /<SettingsShell\s+:mode="mode"/.test(overlaySrc)
)

check(
  'B2 SettingsShell.vue 声明 mode prop 并派生 workspace / workspaceSurface',
  /defineProps<\{\s*mode\?:\s*'overlay'\s*\|\s*'workspace'\s*\}>\(\)/.test(shellSrc) &&
    /const\s+workspace\s*=\s*computed\(\(\)\s*=>\s*props\.mode\s*===\s*'workspace'\)/.test(shellSrc) &&
    /const\s+workspaceSurface\s*=\s*computed\(\(\)\s*=>\s*workspace\.value\s*&&\s*!livePreview\.value\)/.test(shellSrc)
)

check(
  "B3 SettingsShell.vue 根节点挂 is-workspace class（backdrop + panel + nav）",
  /'is-workspace':\s*workspaceSurface/.test(shellSrc) &&
    /class="shell-nav"\s+:class="\{\s*'is-workspace':\s*workspaceSurface\s*\}"/.test(shellSrc)
)

check(
  'B4 workspace 模式下 .shell-backdrop 是 absolute inset:0（不再 fixed 全屏遮罩）',
  /\.shell-backdrop\.is-workspace\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0/.test(shellSrc) &&
    /\.shell-backdrop\.is-workspace\s*\{[^}]*backdrop-filter:\s*none/.test(shellSrc)
)

check(
  'B5 workspace 模式下 .shell-nav 宽 208px',
  /\.shell-nav\.is-workspace\s*\{[^}]*width:\s*208px/.test(shellSrc)
)

check(
  'B6 workspace 模式下隐藏 topbar，目录栏顶部有「返回」按钮调用 close()',
  /<header\s+v-if="!workspaceSurface"\s+class="shell-topbar"/.test(shellSrc) &&
    /class="shell-back-btn"[\s\S]{0,200}@click="close"/.test(shellSrc) &&
    /t\('settingsV2\.nav\.back'\)/.test(shellSrc)
)

check(
  'B7 workspace 模式下实时预览 eye 切换仍可用（目录栏顶部）',
  /class="shell-nav-top"[\s\S]{0,900}@click="toggleLivePreview"/.test(shellSrc)
)

check(
  'B8 workspace 模式下 role="dialog" / aria-modal 去掉（不再是模态）',
  /:role="workspaceSurface \? undefined : 'dialog'"/.test(shellSrc) &&
    /:aria-modal="workspaceSurface \? undefined : 'true'"/.test(shellSrc)
)

check(
  'B9 workspace 模式下点空白不关设置（onBackdropClick 早退）',
  /function\s+onBackdropClick\(\)\s*\{[\s\S]{0,200}if\s*\(livePreview\.value\s*\|\|\s*workspaceSurface\.value\)\s*return/.test(
    shellSrc
  )
)

check(
  'B10 两个 locale 都有 settingsV2.nav.back（zh=返回 / en=Back）',
  zh?.settingsV2?.nav?.back === '返回' && en?.settingsV2?.nav?.back === 'Back',
  `zh=${JSON.stringify(zh?.settingsV2?.nav?.back)} en=${JSON.stringify(en?.settingsV2?.nav?.back)}`
)

check(
  "B11 SettingsShell navGroups 的 ai.memory 条目保持原样（memory-library 门禁依赖这一行）",
  /route: 'ai\.memory', labelKey: 'settingsV2\.nav\.memory'/.test(shellSrc)
)

/* ── 5. 变异自证：把 visibility 换成 display 后断言必须变红 ───────────── */

function visibilityHiddenOk(src) {
  const rules = centerPaneStyleRules(src)
  return (
    /\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*visibility:\s*hidden/.test(rules) &&
    !/display:\s*none/.test(rules)
  )
}

const mutated = appSrc.replace(
  /(\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*?)visibility:\s*hidden/,
  '$1display: none'
)
check(
  'C1 变异自证前提：源码里确实存在可被替换的 visibility: hidden',
  mutated !== appSrc,
  '内存替换没有命中任何文本'
)
check(
  'C2 变异自证：visibility → display 后 A9/A10 断言必须失败（不是恒真）',
  visibilityHiddenOk(appSrc) && !visibilityHiddenOk(mutated)
)
check(
  'C3 变异自证：display: none 变异被 A10 单独捕获',
  /display:\s*none/.test(centerPaneStyleRules(mutated))
)

/* ── 汇总 ─────────────────────────────────────────────────────────────── */

console.log('')
if (failures.length > 0) {
  console.log(`settings-workspace:selftest 失败 ${failures.length} 项：`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
console.log('settings-workspace:selftest 全部通过')
