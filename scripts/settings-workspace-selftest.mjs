#!/usr/bin/env node
/**
 * settings-workspace:selftest — 「设置从弹窗改为占用中间主区」结构门禁。
 *
 * 背景：设置（SettingsOverlay / SettingsShell）从 App.vue 的全局浮层区搬进了
 * `.center-pane`，成为「项目列表 → 设置目录 208px → 设置内容 flex:1 → 右栏」的中间区。
 * 这条链路全是 CSS/DOM 层面的约定，没有类型系统兜底，所以用源码断言钉住：
 *
 *   A. App.vue 的 `<SettingsOverlay` 在 `.center-pane` 内、全局浮层区不再有它；
 *   B. `<CenterPane>` 仍只受 `v-if="startupReady"` 控制，不被 v-show / overlay 状态污染，
 *      且设置打开时整棵子树带 inert（退出 tab 序 / 点击 / 辅助技术焦点）；
 *   C. 隐藏中间区只用 `visibility`（严禁 `display: none` / `v-show`，会销毁 webview compositor 状态），
 *      并对 CenterPane 里自带 `visibility: visible` 的三个活动层做 :deep 强制隐藏；
 *   D. **z-index**：`.shell-backdrop.is-workspace` 的 z-index 必须高于 CenterPane 内出现过的
 *      最大 z-index（活动层 3 / .splitter 10）—— P1 回归：写成 1 会被对话区/浏览器层完全盖住；
 *   E. SettingsOverlay.vue 透传 mode；SettingsShell.vue 有 mode prop / is-workspace 分支 /
 *      workspace 下 nav 宽 208px；两个 locale 都有 settingsV2.nav.memory（memory-library 门禁依赖）；
 *   G. 门禁盲区：`.center-pane` 模板上真的绑了 is-settings-open（值来自 settingsReplacesCenter）、
 *      `<CenterPane>` 上没有裸 inert（静态 inert 恒生效会让主界面永远不可交互）、
 *      CenterPane 的 webviewVisibilityEpoch 把「宿主被设置覆盖」信号（hostHidden）纳入派生；
 *   H. **设置 = 独立激活态（伪项目）**（v0.3.178 之后）：activateView 是进入 / 退出设置的唯一入口、
 *      App.vue 的 SettingsOverlay 条件由设置激活态派生、不再有「← 返回」按钮、
 *      isItemActive 在设置态下早退、左栏设置按钮带 active、parse/write lastActiveView 永不碰 settings、
 *      openPluginPanel 路径会退出设置态（含 H1 / H5 / H7 的变异自证）；
 *   F. **变异自证**（全部只在内存里替换源码字符串，不写盘）：
 *        visibility → display、backdrop z-index → 0、去掉 :inert、给 CenterPane 加 v-show、
 *        删掉 is-settings-open class 绑定、注入裸 inert、摘掉 epoch 里的 hostHidden
 *      之后对应断言必须变红，证明它们不是恒真。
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
const centerSrc = read('src/renderer/src/components/center/CenterPane.vue')
const overlaySrc = read('src/renderer/src/components/SettingsOverlay.vue')
const shellSrc = read('src/renderer/src/components/settings/SettingsShell.vue')
const leftSrc = read('src/renderer/src/components/left/LeftPane.vue')
const uiStoreSrc = read('src/renderer/src/stores/ui.ts')
const viewNavSrc = read('src/renderer/src/utils/viewNavigation.ts')
const registriesSrc = read('src/renderer/src/plugins/registries.ts')
const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'))

/* ── 源码切片 / 解析工具 ──────────────────────────────────────────────── */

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

/** 取 `<CenterPane ... />` 整个标签（含跨行属性）。 */
function centerPaneTagOf(src) {
  return /<CenterPane\b[^>]*>/.exec(src)?.[0] ?? ''
}

/** `<CenterPane>` 的属性串（去掉标签名与结尾的 `/`、`>`）。 */
function centerPaneAttrsOf(src) {
  return centerPaneTagOf(src)
    .replace(/^<CenterPane\b/, '')
    .replace(/\/?>$/, '')
    .trim()
}

/** 取 <style> 片段并剥掉 CSS 注释（注释里的「display: none」「z-index」描述不算规则）。 */
function styleOf(src) {
  const i = src.indexOf('<style')
  if (i === -1) return ''
  return src.slice(i).replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 取指定选择器的规则体（选择器用正则片段给出）。 */
function ruleBodyOf(src, selectorRe) {
  const m = new RegExp(`${selectorRe}\\s*\\{([^}]*)\\}`).exec(styleOf(src))
  return m ? m[1] : ''
}

/** 取 `.center-pane` 相关的全部规则（选择器里带 `.center-pane` 的）。 */
function centerPaneStyleRules(src) {
  const style = styleOf(src)
  const out = []
  const re = /([^{}]*\.center-pane[^{}]*)\{([^}]*)\}/g
  let m
  while ((m = re.exec(style))) out.push(`${m[1].trim()}{${m[2]}}`)
  return out.join('\n')
}

function zIndexOfRuleBody(body) {
  const m = /z-index:\s*(-?\d+)/.exec(body)
  return m ? Number(m[1]) : null
}

/** `.shell-backdrop.is-workspace` 的 z-index（未声明 → null）。 */
function backdropZIndexOf(shellSource) {
  return zIndexOfRuleBody(ruleBodyOf(shellSource, '\\.shell-backdrop\\.is-workspace'))
}

/** CenterPane.vue 里出现过的最大 z-index（没有则 0）。 */
function centerPaneMaxZIndexOf(centerSource) {
  let max = 0
  const re = /z-index:\s*(-?\d+)/g
  let m
  while ((m = re.exec(styleOf(centerSource)))) max = Math.max(max, Number(m[1]))
  return max
}

/** CenterPane 的 inert 绑定是否到位（且 false 时会真的移除属性）。 */
function centerPaneInertOk(src) {
  const attrs = centerPaneAttrsOf(src)
  return /:inert="settingsReplacesCenter\s*\?\s*''\s*:\s*undefined"/.test(attrs)
}

/** `<CenterPane>` 是否没有 v-show。 */
function centerPaneNoVShowOk(src) {
  const attrs = centerPaneAttrsOf(src)
  return attrs.length > 0 && !/\bv-show\b/.test(attrs)
}

/** 中间区隐藏是否只用 visibility（且没有 display: none）。 */
function visibilityHiddenOk(src) {
  const rules = centerPaneStyleRules(src)
  return (
    /\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*visibility:\s*hidden/.test(rules) &&
    !/display:\s*none/.test(rules)
  )
}

/** `<CenterPane>` 的属性串（剥掉两个显式允许的绑定 inert / host-hidden，其余全部参与匹配）。 */
function stripAllowedBindings(attrs) {
  return attrs.replace(/:inert="[^"]*"/, '').replace(/:host-hidden="[^"]*"/, '')
}

/** `<CenterPane>` 上不得出现裸 inert（静态 inert 恒生效 → 主界面永远不可交互）。 */
function centerPaneNoBareInertOk(src) {
  const attrs = centerPaneAttrsOf(src)
  // `:inert` / `v-bind:inert` 的 inert 前面是 `:`，不会被这个「前置空白或行首」的模式命中
  return attrs.length > 0 && !/(?:^|\s)inert(?=[\s=/>]|$)/.test(attrs)
}

/** `.center-pane` 容器的开始标签。 */
function centerPaneDivTagOf(src) {
  return /<div\b[^>]*class="center-pane"[^>]*>/.exec(src)?.[0] ?? ''
}

/** `.center-pane` 模板上真的绑了 is-settings-open，且值来自 settingsReplacesCenter。 */
function centerPaneClassBindingOk(src) {
  const tag = centerPaneDivTagOf(src)
  return /:class="\{[^}]*'is-settings-open':\s*settingsReplacesCenter[^}]*\}"/.test(tag)
}

/** CenterPane 里 webviewVisibilityEpoch 这个 computed 的 body。 */
function epochBodyOf(centerSource) {
  const m = /const\s+webviewVisibilityEpoch\s*=\s*computed\(\(\)\s*=>\s*\{([\s\S]*?)\n\}\)/.exec(
    centerSource
  )
  return m ? m[1] : ''
}

/** epoch 派生里是否含「宿主被设置覆盖」信号。 */
function epochHasHostHiddenOk(centerSource) {
  return /props\.hostHidden/.test(epochBodyOf(centerSource))
}

/* ── H 组的源码切片工具（设置 = 独立激活态） ──────────────────────────── */

/** `activateView()` 整个函数体（到下一个顶格 `}` 为止）。 */
function activateViewBodyOf(src) {
  return /export function activateView\([\s\S]*?\n\}\n/.exec(src)?.[0] ?? ''
}

/** `activateView()` 里 `ref.kind === 'settings'` 那个分支的函数体。 */
function settingsBranchBodyOf(src) {
  const body = activateViewBodyOf(src)
  return /if\s*\(\s*ref\.kind\s*===\s*'settings'\s*\)\s*\{([\s\S]*?)\n  \}/.exec(body)?.[1] ?? ''
}

/** activateView 里「目标是 settings ⇒ 进入设置激活态」。 */
function activateViewEntersSettingsOk(src) {
  return /settingsViewState\.enter\(\)/.test(settingsBranchBodyOf(src))
}

/** activateView 里「非 settings 目标 ⇒ 退出设置激活态」。 */
function activateViewExitsSettingsOk(src) {
  const body = activateViewBodyOf(src)
  return /^\s*exitSettingsView\(\)\s*$/m.test(body)
}

/** 进入设置态不得清掉底层 activeProjectId / activeBrowser / selectedWebPage。 */
function settingsBranchKeepsUnderlyingOk(src) {
  const branch = settingsBranchBodyOf(src)
  return (
    branch.length > 0 &&
    !/setActiveProject\(|deactivate\(|selectWebPage\(|setActiveGlobalViewId\(|activateProject\(/.test(branch)
  )
}

/** `parseActiveViewRef` 函数体。 */
function parseActiveViewRefBodyOf(src) {
  return /function\s+parseActiveViewRef\([\s\S]*?\n\}\n/.exec(src)?.[0] ?? ''
}

/** `writeLastActiveView` 函数体。 */
function writeLastActiveViewBodyOf(src) {
  return /function\s+writeLastActiveView\([\s\S]*?\n\}\n/.exec(src)?.[0] ?? ''
}

/** parseActiveViewRef 永不恢复 `kind: 'settings'`。 */
function parseNeverRestoresSettingsOk(src) {
  const body = parseActiveViewRefBodyOf(src)
  return body.length > 0 && !/case\s+'settings'/.test(body) && !/kind:\s*'settings'/.test(body)
}

/** writeLastActiveView 永不持久化 `kind: 'settings'`（守卫在 storeSet 之前）。 */
function writeNeverPersistsSettingsOk(src) {
  const body = writeLastActiveViewBodyOf(src)
  const guard = body.search(/if\s*\(\s*ref\.kind\s*===\s*'settings'\s*\)\s*return/)
  const write = body.indexOf('storeSet(')
  return guard !== -1 && write !== -1 && guard < write
}

/** `isItemActive()` 函数体。 */
function isItemActiveBodyOf(src) {
  return /function\s+isItemActive\(item: OrderedItem\): boolean\s*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? ''
}

/** isItemActive 在设置激活态下早退返回 false。 */
function isItemActiveGuardsSettingsOk(src) {
  const body = isItemActiveBodyOf(src)
  return /if\s*\(\s*uiStore\.settingsActive\s*\)\s*return\s+false/.test(body)
}

/** 左栏底部「设置」按钮的整个开始标签。 */
function leftSettingsButtonTagOf(src) {
  return /<button\b[^>]*class="left-settings-btn"[^>]*>/.exec(src)?.[0] ?? ''
}

/** `openPluginPanel` 函数体。 */
function openPluginPanelBodyOf(src) {
  return /export function openPluginPanel\([\s\S]*?\n\}\n/.exec(src)?.[0] ?? ''
}

/* ── A. App.vue：SettingsOverlay 挂载点 ───────────────────────────────── */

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

/* ── B. CenterPane：不卸载、不被条件污染、打开设置时 inert ─────────────── */

const centerPaneTag = centerPaneTagOf(appSrc)
const centerPaneAttrs = centerPaneAttrsOf(appSrc)

check(
  'B1 <CenterPane> 仍是 v-if="startupReady"，且只有一个 v-if',
  /v-if="startupReady"/.test(centerPaneAttrs) && (centerPaneAttrs.match(/\bv-if=/g) ?? []).length === 1,
  `实际属性串：${centerPaneAttrs || '(未找到 <CenterPane>)'}`
)

check(
  'B2 <CenterPane> 的属性串里不出现 v-show（任何隐藏开关都不行，直接查整个标签）',
  centerPaneNoVShowOk(appSrc),
  `实际属性串：${centerPaneAttrs}`
)

check(
  'B3 <CenterPane> 除 :inert / :host-hidden 两个显式绑定外不含任何 overlay / settings 条件（按标签整体扫，不列举变量名）',
  (() => {
    if (!centerPaneTag) return false
    // 只剥掉两个显式允许的绑定，其余属性（含新增的 v-show / v-if / :class 条件）全部参与匹配
    return !/overlay|settings/i.test(stripAllowedBindings(centerPaneAttrs))
  })(),
  `剥离 :inert / :host-hidden 后的属性串：${stripAllowedBindings(centerPaneAttrs)}`
)

check(
  'B4 .center-pane 容器本身没有 v-show / v-if（不整块卸载中间区）',
  (() => {
    const tag = /<div\b[^>]*class="center-pane"[^>]*>/.exec(appSrc)?.[0] ?? ''
    return tag.length > 0 && !/\bv-show\b|\bv-if\b/.test(tag)
  })(),
  `实际标签：${/<div\b[^>]*class="center-pane"[^>]*>/.exec(appSrc)?.[0] ?? '(未找到)'}`
)

check(
  "B5 设置打开时 <CenterPane> 整棵子树带 inert（:inert=\"settingsReplacesCenter ? '' : undefined\"）",
  centerPaneInertOk(appSrc),
  `实际属性串：${centerPaneAttrs}`
)

check(
  'B6 inert 绑定用 `? \'\' : undefined`（Vue 不把 inert 当特殊布尔属性，传 false 会渲染成 inert="false" 恒生效）',
  /:inert="settingsReplacesCenter\s*\?\s*''\s*:\s*undefined"/.test(centerPaneAttrs) &&
    /const\s+settingsReplacesCenter\s*=\s*computed\(\s*\(\)\s*=>\s*uiStore\.settingsActive\s*&&\s*!uiStore\.settingsLivePreview\s*\)/.test(
      appSrc
    ),
  'inert 表达式或 settingsReplacesCenter 定义（含 !settingsLivePreview）不符'
)

/* ── C. 隐藏只走 visibility ───────────────────────────────────────────── */

const paneRules = centerPaneStyleRules(appSrc)

check(
  'C1 .center-pane 有 position: relative（给 absolute 设置层做定位父级）',
  /\.center-pane\s*\{[^}]*position:\s*relative/.test(paneRules),
  `实际规则：\n${paneRules}`
)

check(
  'C2 .center-pane.is-settings-open 用 visibility: hidden 隐藏 .center-pane-inner',
  /\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*visibility:\s*hidden/.test(paneRules),
  `实际规则：\n${paneRules}`
)

check(
  'C3 .center-pane 相关规则里不存在 display: none（会销毁 webview compositor 状态）',
  paneRules.length > 0 && !/display:\s*none/.test(paneRules),
  `实际规则：\n${paneRules}`
)

const activeLayerSelectors = [
  '.project-pane-layer.project-pane-active',
  '.browser-panel-host',
  '.standalone-browser-slot'
]

check(
  'C4 App.vue 用 :deep 强制隐藏 CenterPane 的三个活动层（它们自带 visibility: visible，继承的 hidden 无效）',
  activeLayerSelectors.every((sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(
      '\\.center-pane\\.is-settings-open\\s*:deep\\([^)]*' +
        esc +
        '\\)[^{]*\\{[^}]*visibility:\\s*hidden'
    )
    return re.test(paneRules)
  }),
  `实际规则：\n${paneRules}`
)

check(
  'C5 这三个类名仍存在于 CenterPane.vue（:deep 耦合的前提；被改名就会在这里变红）',
  /\.project-pane-layer\.project-pane-active\s*\{/.test(centerSrc) &&
    /\.browser-panel-host\s*\{/.test(centerSrc) &&
    /\.standalone-browser-slot\s*\{/.test(centerSrc),
  'CenterPane.vue 里找不到对应的活动层类名'
)

/* ── D. z-index：设置层必须盖住 CenterPane（P1 回归） ─────────────────── */

const backdropZ = backdropZIndexOf(shellSrc)
const centerMaxZ = centerPaneMaxZIndexOf(centerSrc)

check(
  'D1 .shell-backdrop.is-workspace 规则存在且声明了 z-index',
  backdropZ !== null,
  `解析到的 z-index：${JSON.stringify(backdropZ)}`
)

check(
  'D2 .shell-backdrop.is-workspace 的 z-index > 10（CenterPane 内 .splitter 的 10，低于它就被盖住）',
  backdropZ !== null && backdropZ > 10,
  `实际 z-index=${backdropZ}`
)

check(
  `D3 .shell-backdrop.is-workspace 的 z-index > CenterPane.vue 里最大 z-index（当前解析到 ${centerMaxZ}）`,
  backdropZ !== null && backdropZ > centerMaxZ,
  `backdrop=${backdropZ}，CenterPane max=${centerMaxZ}`
)

check(
  'D4 workspace 设置表面是不透明的（有 background，且 backdrop-filter: none）',
  (() => {
    const body = ruleBodyOf(shellSrc, '\\.shell-backdrop\\.is-workspace')
    return /background:\s*var\(--bg-/.test(body) && /backdrop-filter:\s*none/.test(body)
  })(),
  `实际规则体：${ruleBodyOf(shellSrc, '\\.shell-backdrop\\.is-workspace')}`
)

/* ── E. SettingsOverlay / SettingsShell / i18n ───────────────────────── */

check(
  'E1 SettingsOverlay.vue 声明 mode prop（overlay | workspace，默认 overlay）并透传给 SettingsShell',
  /defineProps<\{\s*mode\?:\s*'overlay'\s*\|\s*'workspace'\s*\}>\(\)/.test(overlaySrc) &&
    /\{\s*mode:\s*'overlay'\s*\}/.test(overlaySrc) &&
    /<SettingsShell\s+:mode="mode"/.test(overlaySrc)
)

check(
  'E2 SettingsShell.vue 声明 mode prop 并派生 workspace / workspaceSurface',
  /defineProps<\{\s*mode\?:\s*'overlay'\s*\|\s*'workspace'\s*\}>\(\)/.test(shellSrc) &&
    /const\s+workspace\s*=\s*computed\(\(\)\s*=>\s*props\.mode\s*===\s*'workspace'\)/.test(shellSrc) &&
    /const\s+workspaceSurface\s*=\s*computed\(\(\)\s*=>\s*workspace\.value\s*&&\s*!livePreview\.value\)/.test(shellSrc)
)

check(
  "E3 SettingsShell.vue 根节点挂 is-workspace class（backdrop + panel + nav）",
  /'is-workspace':\s*workspaceSurface/.test(shellSrc) &&
    /class="shell-nav"\s+:class="\{\s*'is-workspace':\s*workspaceSurface\s*\}"/.test(shellSrc)
)

check(
  'E4 workspace 模式下 .shell-backdrop 是 absolute inset:0（不再 fixed 全屏遮罩）',
  /\.shell-backdrop\.is-workspace\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0/.test(shellSrc)
)

check(
  'E5 workspace 模式下 .shell-nav 宽 208px',
  /\.shell-nav\.is-workspace\s*\{[^}]*width:\s*208px/.test(shellSrc)
)

check(
  'E6 workspace 模式下隐藏 topbar（「← 返回」按钮已删除，见 H4）',
  /<header\s+v-if="!workspaceSurface"\s+class="shell-topbar"/.test(shellSrc)
)

check(
  'E7 workspace 模式下实时预览 eye 切换仍可用（目录栏顶部）',
  /class="shell-nav-top"[\s\S]{0,900}@click="toggleLivePreview"/.test(shellSrc)
)

check(
  'E8 workspace 模式下 role="dialog" / aria-modal 去掉（不再是模态）',
  /:role="workspaceSurface \? undefined : 'dialog'"/.test(shellSrc) &&
    /:aria-modal="workspaceSurface \? undefined : 'true'"/.test(shellSrc)
)

check(
  'E9 workspace 模式下点空白不关设置（onBackdropClick 早退）',
  /function\s+onBackdropClick\(\)\s*\{[\s\S]{0,200}if\s*\(livePreview\.value\s*\|\|\s*workspaceSurface\.value\)\s*return/.test(
    shellSrc
  )
)

check(
  'E10 两个 locale 的 settingsV2.nav.back 已删除（返回按钮不再存在，见 H4）',
  zh?.settingsV2?.nav?.back === undefined && en?.settingsV2?.nav?.back === undefined,
  `zh=${JSON.stringify(zh?.settingsV2?.nav?.back)} en=${JSON.stringify(en?.settingsV2?.nav?.back)}`
)

check(
  "E11 SettingsShell navGroups 的 ai.memory 条目保持原样（memory-library 门禁依赖这一行）",
  /route: 'ai\.memory', labelKey: 'settingsV2\.nav\.memory'/.test(shellSrc)
)

/* ── G. 门禁盲区补齐（验收复验留下的 3 条） ───────────────────────────── */

check(
  "G1 App.vue 模板的 .center-pane 标签上真的绑了 is-settings-open（值来自 settingsReplacesCenter）",
  centerPaneClassBindingOk(appSrc),
  `实际标签：${centerPaneDivTagOf(appSrc) || '(未找到)'}`
)

check(
  'G2 <CenterPane> 上不得出现裸 inert（静态 inert 恒生效 → 主界面永远不可交互）',
  centerPaneNoBareInertOk(appSrc),
  `实际属性串：${centerPaneAttrs}`
)

check(
  'G3 CenterPane 声明 hostHidden prop（默认 false）',
  /withDefaults\(defineProps<\{\s*hostHidden\?:\s*boolean\s*\}>\(\),\s*\{\s*hostHidden:\s*false\s*\}\)/.test(centerSrc),
  'CenterPane.vue 里找不到 hostHidden prop 声明'
)

check(
  'G4 App.vue 把 settingsReplacesCenter 传给 :host-hidden',
  /:host-hidden="settingsReplacesCenter"/.test(centerPaneAttrs),
  `实际属性串：${centerPaneAttrs}`
)

check(
  'G5 CenterPane 的 webviewVisibilityEpoch 派生里含 hostHidden 信号（设置开关会各重测一次 webview 可见性）',
  epochHasHostHiddenOk(centerSrc),
  `epoch body：${epochBodyOf(centerSrc) || '(未找到 webviewVisibilityEpoch)'}`
)

check(
  'G6 CenterPane 的 provide(WEBVIEW_VISIBILITY_EPOCH, webviewVisibilityEpoch) 未被改动',
  centerSrc.includes('provide(WEBVIEW_VISIBILITY_EPOCH, webviewVisibilityEpoch)')
)

check(
  'G7 死规则 .shell-content.is-workspace 已删除（与基线 .shell-content { min-width: 0 } 重复）',
  !/\.shell-content\.is-workspace\s*\{/.test(styleOf(shellSrc)) &&
    !/'is-workspace':\s*workspaceSurface[^}]*\}\"/.test(
      /<main\s+class="shell-content"[^>]*>/.exec(shellSrc)?.[0] ?? ''
    )
)

/* ── H. 设置 = 独立激活态（伪项目） ───────────────────────────────────── */

check(
  'H1 activateView 函数体：ref.kind === settings 时进入设置态，非 settings 目标时调用 exitSettingsView() 退出设置态',
  activateViewEntersSettingsOk(viewNavSrc) && activateViewExitsSettingsOk(viewNavSrc),
  `enter=${activateViewEntersSettingsOk(viewNavSrc)} exit=${activateViewExitsSettingsOk(viewNavSrc)}`
)

check(
  'H1b 进入设置态的分支不碰底层 activeProjectId / activeBrowser / selectedWebPage / activeGlobalViewId',
  settingsBranchKeepsUnderlyingOk(viewNavSrc),
  `settings 分支：${settingsBranchBodyOf(viewNavSrc).trim() || '(未找到)'}`
)

/* H2：变异自证 —— 删掉 exitSettingsView() 这一行（以及整个 settings 进入分支）后 H1 必须变红 */
const mutatedNoExit = viewNavSrc.replace(/^\s*exitSettingsView\(\)\s*$\n/m, '')
check('H2 变异自证前提：activateView 里的 exitSettingsView() 行可被删除', mutatedNoExit !== viewNavSrc)
const mutatedNoEnter = viewNavSrc.replace(
  /if\s*\(\s*ref\.kind\s*===\s*'settings'\s*\)\s*\{[\s\S]*?\n  \}\n/,
  ''
)
check(
  'H2 变异自证前提：activateView 的 settings 进入分支可被删除',
  mutatedNoEnter !== viewNavSrc && !activateViewEntersSettingsOk(mutatedNoEnter)
)
check(
  'H2 变异自证：删掉 exitSettingsView() / settings 进入分支后 H1 断言必须失败（不是恒真）',
  !activateViewExitsSettingsOk(mutatedNoExit) &&
    !activateViewEntersSettingsOk(mutatedNoEnter) &&
    (activateViewEntersSettingsOk(viewNavSrc) && activateViewExitsSettingsOk(viewNavSrc))
)

const settingsOverlayTag = /<SettingsOverlay\b[^>]*>/.exec(centerRegion)?.[0] ?? ''

check(
  'H3 App.vue 的 <SettingsOverlay v-if> 由设置激活态（uiStore.settingsActive）派生，不再是裸 uiStore.overlayMode',
  /v-if="uiStore\.settingsActive"/.test(settingsOverlayTag) &&
    !/v-if="uiStore\.overlayMode"/.test(settingsOverlayTag),
  `实际标签：${settingsOverlayTag || '(未找到)'}`
)

check(
  'H3b ui store 里 overlayMode 已降级为派生 computed（不再可写），settingsActive 是唯一真相',
  /const\s+settingsActive\s*=\s*ref\(false\)/.test(uiStoreSrc) &&
    /const\s+overlayMode\s*=\s*computed<OverlayMode\s*\|\s*null>\(\s*\(\)\s*=>\s*\(settingsActive\.value\s*\?\s*'settings'\s*:\s*null\)\s*\)/.test(
      uiStoreSrc
    ) &&
    !/overlayMode\.value\s*=/.test(uiStoreSrc),
  'overlayMode 不是派生 computed，或仍存在 overlayMode.value = 的写入'
)

check(
  'H3c openSettings / requestSettingsSection 统一走 activateView({ kind: \'settings\' })，不各自写状态',
  (uiStoreSrc.match(/activateView\(\{\s*kind:\s*'settings'\s*\}\)/g) ?? []).length >= 2 &&
    !/overlayMode\.value\s*=/.test(uiStoreSrc),
  `activateView({kind:'settings'}) 出现 ${(uiStoreSrc.match(/activateView\(\{\s*kind:\s*'settings'\s*\}\)/g) ?? []).length} 次`
)

check(
  'H4 SettingsShell.vue 不再渲染 shell-back-btn / settingsV2.nav.back（「← 返回」按钮已删除）',
  !/shell-back-btn/.test(shellSrc) && !/settingsV2\.nav\.back/.test(shellSrc),
  '仍能找到 shell-back-btn 或 settingsV2.nav.back'
)

check(
  'H5 isItemActive() 在设置激活态下早退返回 false（左栏不再高亮上一个项目）',
  isItemActiveGuardsSettingsOk(leftSrc),
  `isItemActive body：${isItemActiveBodyOf(leftSrc).trim().slice(0, 200) || '(未找到)'}`
)

const mutatedItemActive = leftSrc.replace(/^\s*if\s*\(\s*uiStore\.settingsActive\s*\)\s*return\s+false\s*$\n/m, '')
check(
  'H5 变异自证前提：isItemActive 的 settingsActive 早退行可被删除',
  mutatedItemActive !== leftSrc
)
check(
  'H5 变异自证：删掉早退行后 H5 断言必须失败（不是恒真）',
  isItemActiveGuardsSettingsOk(leftSrc) && !isItemActiveGuardsSettingsOk(mutatedItemActive)
)

check(
  'H6 左栏底部「设置」按钮绑定了 active class（uiStore.settingsActive），且样式复用选中项目的 active 风格',
  /:class="\{\s*active:\s*uiStore\.settingsActive\s*\}"/.test(leftSettingsButtonTagOf(leftSrc)) &&
    /\.left-settings-btn\.active\s*\{[^}]*background:\s*var\(--bg-active\)/.test(styleOf(leftSrc)),
  `按钮标签：${leftSettingsButtonTagOf(leftSrc) || '(未找到)'}`
)

check(
  'H7 parseActiveViewRef 不恢复 kind: settings（重启不会停在设置）',
  parseNeverRestoresSettingsOk(viewNavSrc),
  `parseActiveViewRef body：${parseActiveViewRefBodyOf(viewNavSrc).trim().slice(0, 300) || '(未找到)'}`
)

check(
  'H7b writeLastActiveView 不持久化 kind: settings（守卫在 storeSet 之前）',
  writeNeverPersistsSettingsOk(viewNavSrc),
  `writeLastActiveView body：${writeLastActiveViewBodyOf(viewNavSrc).trim() || '(未找到)'}`
)

const mutatedParse = viewNavSrc.replace(
  /(case\s+'welcome':\s*\n\s*return\s*\{\s*kind:\s*'welcome'\s*\})/,
  "$1\n    case 'settings':\n      return { kind: 'settings' }"
)
check('H7 变异自证前提：可向 parseActiveViewRef 注入 settings 分支', mutatedParse !== viewNavSrc)
check(
  'H7 变异自证：注入 settings 分支后 H7 断言必须失败',
  parseNeverRestoresSettingsOk(viewNavSrc) && !parseNeverRestoresSettingsOk(mutatedParse)
)

const mutatedWrite = viewNavSrc.replace(
  /^\s*if\s*\(\s*ref\.kind\s*===\s*'settings'\s*\)\s*return\s*$\n/m,
  ''
)
check('H7 变异自证前提：writeLastActiveView 的 settings 守卫可被删除', mutatedWrite !== viewNavSrc)
check(
  'H7 变异自证：删掉守卫后 H7b 断言必须失败',
  writeNeverPersistsSettingsOk(viewNavSrc) && !writeNeverPersistsSettingsOk(mutatedWrite)
)

check(
  'H8 openPluginPanel 走注入的 activateView（而 activateView 会先退出设置态）——设置里点插件「打开」不会没反应',
  /_globalViewActivator\(target\)/.test(openPluginPanelBodyOf(registriesSrc)) &&
    /setGlobalViewActivator\(\(viewId\)\s*=>\s*activateView\(\{\s*kind:\s*'plugin',\s*id:\s*viewId\s*\}\)\)/.test(
      viewNavSrc
    ) &&
    activateViewExitsSettingsOk(viewNavSrc),
  'openPluginPanel 没走 activateView，或 activateView 里不再退出设置态'
)

check(
  'H9 现有 C 组断言（只准 visibility 隐藏 / 严禁 display:none / 三个活动层 :deep 强制隐藏）仍全部通过',
  visibilityHiddenOk(appSrc) &&
    !/display:\s*none/.test(paneRules) &&
    activeLayerSelectors.every((sel) => {
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(
        '\\.center-pane\\.is-settings-open\\s*:deep\\([^)]*' + esc + '\\)[^{]*\\{[^}]*visibility:\\s*hidden'
      ).test(paneRules)
    })
)

/* ── F. 变异自证：每条关键断言都必须能被「已知回归」打红 ───────────────── */

/* F1：visibility → display（会销毁 webview compositor 状态） */
const mutatedVis = appSrc.replace(
  /(\.center-pane\.is-settings-open[^{]*\.center-pane-inner[^{]*\{[^}]*?)visibility:\s*hidden/,
  '$1display: none'
)
check('F1 变异自证前提：源码里确实存在可被替换的 visibility: hidden', mutatedVis !== appSrc)
check(
  'F2 变异自证：visibility → display 后 C2/C3 断言必须失败（不是恒真）',
  visibilityHiddenOk(appSrc) && !visibilityHiddenOk(mutatedVis)
)
check(
  'F3 变异自证：display: none 变异被 C3 单独捕获',
  /display:\s*none/.test(centerPaneStyleRules(mutatedVis))
)

/* F4：backdrop z-index 改 0（P1 原样复现） */
const mutatedZ = shellSrc.replace(
  /(\.shell-backdrop\.is-workspace\s*\{[^}]*?)z-index:\s*\d+/,
  '$1z-index: 0'
)
check('F4 变异自证前提：backdrop 的 z-index 可被替换', mutatedZ !== shellSrc)
check(
  'F5 变异自证：backdrop z-index → 0 后 D2/D3 断言必须失败（P1 不会再漏）',
  backdropZIndexOf(mutatedZ) === 0 &&
    !(backdropZIndexOf(mutatedZ) > 10) &&
    !(backdropZIndexOf(mutatedZ) > centerPaneMaxZIndexOf(centerSrc))
)

/* F6：去掉 CenterPane 的 :inert 绑定 */
const mutatedInert = appSrc.replace(/(<CenterPane\b[^>]*?)\s*:inert="[^"]*"/, '$1')
check('F6 变异自证前提：<CenterPane> 上确实有 :inert 绑定可被摘掉', mutatedInert !== appSrc)
check(
  'F7 变异自证：摘掉 :inert 后 B5 断言必须失败',
  centerPaneInertOk(appSrc) && !centerPaneInertOk(mutatedInert)
)

/* F8：给 CenterPane 塞一个 v-show（旧门禁的变量名白名单漏法） */
const mutatedVShow = appSrc.replace(
  /(<CenterPane\b[^>]*?)(\s*\/?>)/,
  '$1 v-show="!settingsOpen"$2'
)
check('F8 变异自证前提：可向 <CenterPane> 注入 v-show', mutatedVShow !== appSrc)
check(
  'F9 变异自证：注入 v-show="!settingsOpen" 后 B2 断言必须失败（不再按变量名白名单漏判）',
  centerPaneNoVShowOk(appSrc) && !centerPaneNoVShowOk(mutatedVShow)
)

/* F10：删掉 .center-pane 上的 is-settings-open class 绑定（G1 的盲区） */
const mutatedClass = appSrc.replace(
  /\s*:class="\{\s*'is-settings-open':\s*settingsReplacesCenter\s*\}"/,
  ''
)
check('F10 变异自证前提：.center-pane 上的 is-settings-open 绑定可被删除', mutatedClass !== appSrc)
check(
  'F11 变异自证：删掉 is-settings-open class 绑定后 G1 断言必须失败',
  centerPaneClassBindingOk(appSrc) && !centerPaneClassBindingOk(mutatedClass)
)

/* F12：给 <CenterPane> 写一个静态 inert=""（G2 的盲区） */
const mutatedBareInert = appSrc.replace(
  /(<CenterPane\b[^>]*?)(\s*\/?>)/,
  '$1 inert=""$2'
)
check('F12 变异自证前提：可向 <CenterPane> 注入静态 inert', mutatedBareInert !== appSrc)
check(
  'F13 变异自证：注入静态 inert="" 后 G2 断言必须失败',
  centerPaneNoBareInertOk(appSrc) && !centerPaneNoBareInertOk(mutatedBareInert)
)

/* F14：摘掉 epoch 里的 hostHidden 信号（G5 的盲区） */
const mutatedEpoch = centerSrc.replace(/^\s*parts\.push\(`h:\$\{props\.hostHidden[^\n]*\n/m, '')
check('F14 变异自证前提：epoch 里的 hostHidden push 行可被删除', mutatedEpoch !== centerSrc)
check(
  'F15 变异自证：摘掉 hostHidden 后 G5 断言必须失败',
  epochHasHostHiddenOk(centerSrc) && !epochHasHostHiddenOk(mutatedEpoch)
)

/* ── 汇总 ─────────────────────────────────────────────────────────────── */

console.log('')
if (failures.length > 0) {
  console.log(`settings-workspace:selftest 失败 ${failures.length} 项：`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
console.log('settings-workspace:selftest 全部通过')
