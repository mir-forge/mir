#!/usr/bin/env node
/**
 * 插件主题「亮/暗双变体」自测（纯 Node + stub electron / DOM，不启动 Electron）。
 *
 * 覆盖：
 *   1. 主进程 loadPluginThemeDefinitions：
 *      - 双变体 theme.json → variants.dark/light 含 cssVars/preview/monaco，兼容字段 = dark
 *      - 旧单变体格式 → variants 只有 base 对应一项，兼容字段不变
 *      - 路径穿越 / 非法 id / 非法变体键 / 非法 CSS 变量（; } </style）被过滤
 *      - 只写 variants.light 的畸形包不崩，兼容字段 = light
 *   2. 渲染层 registry / presets / settings：
 *      - buildThemeCss 双变体生成两块不同内容的规则；单变体复制同一份
 *      - resolveThemePreset(id,'light'/'dark') 选对变体；单变体老主题保留自身 base；
 *        缺失变体回退内置默认家族（graphite）同变体
 *      - 插件 id 撞 BUILTIN_THEME_IDS 被跳过
 *      - unregisterPluginThemes 删掉该 id 全部变体 style，并保留用户当前 theme
 *      - settings.update() 双变体切暗/亮不丢主题；单变体老主题仍回退默认家族
 *      - reconcileThemeAfterPluginsLoaded() 双变体不强写 theme；单变体同步并持久化
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-theme-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = resolveEsbuildBin(root)

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

/* -------------------------------------------------------------------------- */
/* stub electron（主进程 bundle 用）                                           */
/* -------------------------------------------------------------------------- */

const ud = mkdtempSync(join(work, 'ud-'))
process.env.MIR_THEME_SELFTEST_UD = ud

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = process.env.MIR_THEME_SELFTEST_UD || mkdtempSync(join(tmpdir(), 'mir-theme-ud-'))
const noop = () => {}
const handlers = new Map()
const ipcMain = {
  handle(ch, fn) {
    if (handlers.has(ch)) throw new Error('Attempted to register a second handler for ' + ch)
    handlers.set(ch, fn)
  },
  removeHandler(ch) { handlers.delete(ch) },
  on: noop,
  removeAllListeners: noop
}
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  on: noop,
  whenReady: () => Promise.resolve(),
  isPackaged: false
}
module.exports = {
  app,
  BrowserWindow: class {
    static getFocusedWindow() { return null }
    static getAllWindows() { return [] }
  },
  ipcMain,
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
  },
  webContents: { getAllWebContents: () => [], fromId: () => undefined },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { static isSupported() { return false } show() {} on() {} },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  }
}
`
)

function bundleMain() {
  const entryPath = join(work, 'main-entry.ts')
  writeFileSync(entryPath, `export * from ${JSON.stringify(join(root, 'src/main/plugins.ts'))}\n`)
  const outFile = join(work, 'bundle-main.cjs')
  execFileSync(
    esbuild,
    [
      entryPath,
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${outFile}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  return outFile
}

function writeThemePlugin(id, themeJson, manifestThemes) {
  const dir = join(ud, 'plugins', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '1.0.0',
      kind: 'theme',
      themes: manifestThemes ?? [{ id: themeJson.id, name: themeJson.name ?? id, path: 'theme.json' }]
    })
  )
  writeFileSync(join(dir, 'theme.json'), JSON.stringify(themeJson))
  return dir
}

/* -------------------------------------------------------------------------- */
/* 1. 主进程加载                                                              */
/* -------------------------------------------------------------------------- */

function runMainLoader() {
  console.log('\n[1] 主进程 loadPluginThemeDefinitions')
  const mod = require(bundleMain())
  const load = (id) => {
    const rec = mod.discoverPlugins().find((r) => r.manifest.id === id)
    if (!rec) throw new Error(`fixture plugin not found: ${id}`)
    return mod.loadPluginThemeDefinitions(rec)
  }

  const darkVars = {
    '--bg-primary': '#101010',
    '--text-primary': '#fafafa',
    '--bad;var': '#123456',
    '--xss': 'red;</style><script>alert(1)</script>'
  }
  const lightVars = { '--bg-primary': '#fafafa', '--text-primary': '#101010' }

  writeThemePlugin('com.test.dual', {
    id: 'dual-theme',
    name: 'Dual Theme',
    variants: {
      dark: {
        cssVars: darkVars,
        preview: {
          bgPrimary: '#101010',
          bgSecondary: '#181818',
          bgSunken: '#0c0c0c',
          border: 'rgba(255,255,255,0.1)',
          accent: '#aa55ff',
          text: '#fafafa',
          syntax: ['#aa55ff', '#44dd88', '#ffaa44']
        },
        monaco: {
          base: 'vs-dark',
          inherit: true,
          rules: [{ token: 'comment', foreground: '888888' }],
          colors: { 'editor.background': '#0c0c0c' }
        }
      },
      light: {
        cssVars: lightVars,
        preview: {
          bgPrimary: '#fafafa',
          bgSecondary: '#f0f0f0',
          bgSunken: '#ffffff',
          border: 'rgba(0,0,0,0.1)',
          accent: '#5522cc',
          text: '#101010',
          syntax: ['#5522cc', '#118844', '#cc7711']
        },
        monaco: { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#ffffff' } }
      },
      // 非法变体键：应被忽略
      sepia: { cssVars: { '--bg-primary': '#123456' } }
    }
  })

  const dual = load('com.test.dual')[0]
  check('1a 双变体：variants.dark/light 均解析出', Boolean(dual?.variants?.dark && dual?.variants?.light), JSON.stringify(dual?.variants && Object.keys(dual.variants)))
  check(
    '1b 双变体：每个变体含 base/preview/cssVars/monaco',
    dual.variants.dark.base === 'dark' &&
      dual.variants.light.base === 'light' &&
      dual.variants.dark.cssVars['--bg-primary'] === '#101010' &&
      dual.variants.light.cssVars['--bg-primary'] === '#fafafa' &&
      dual.variants.dark.preview.bgPrimary === '#101010' &&
      dual.variants.light.preview.bgPrimary === '#fafafa' &&
      dual.variants.dark.monaco?.base === 'vs-dark' &&
      dual.variants.light.monaco?.base === 'vs'
  )
  check(
    '1c 双变体：兼容字段 = dark 优先主变体',
    dual.base === 'dark' &&
      dual.preview.bgPrimary === '#101010' &&
      dual.cssVars['--bg-primary'] === '#101010' &&
      dual.monaco?.base === 'vs-dark'
  )
  check(
    '1d 非法变体键（sepia）被忽略',
    !('sepia' in dual.variants) && Object.keys(dual.variants).sort().join(',') === 'dark,light',
    JSON.stringify(Object.keys(dual.variants))
  )
  check(
    '1e 非法 CSS 变量被过滤（非法名 / ; } </style）',
    !('--bad;var' in dual.variants.dark.cssVars) &&
      !('--xss' in dual.variants.dark.cssVars) &&
      Object.keys(dual.variants.dark.cssVars).sort().join(',') === '--bg-primary,--text-primary',
    JSON.stringify(Object.keys(dual.variants.dark.cssVars))
  )

  // 老单变体格式
  writeThemePlugin('com.test.legacy', {
    id: 'legacy-theme',
    name: 'Legacy Theme',
    base: 'light',
    cssVars: { '--bg-primary': '#fbfbfb' },
    preview: {
      bgPrimary: '#fbfbfb',
      bgSecondary: '#f4f4f4',
      bgSunken: '#ffffff',
      border: 'rgba(0,0,0,0.1)',
      accent: '#2255aa',
      text: '#111111',
      syntax: ['#2255aa', '#118844', '#cc7711']
    },
    monaco: { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#ffffff' } }
  })
  const legacy = load('com.test.legacy')[0]
  check(
    '1f 旧单变体：variants 只归一化出 base 一项，兼容字段不变',
    legacy.base === 'light' &&
      legacy.preview.bgPrimary === '#fbfbfb' &&
      legacy.cssVars['--bg-primary'] === '#fbfbfb' &&
      legacy.monaco?.base === 'vs' &&
      Object.keys(legacy.variants).join(',') === 'light' &&
      legacy.variants.light.base === 'light',
    JSON.stringify({ base: legacy.base, keys: Object.keys(legacy.variants) })
  )

  // 只写 variants.light 的畸形包
  writeThemePlugin('com.test.lightonepkg', {
    id: 'light-only',
    name: 'Light Only',
    variants: {
      light: { cssVars: { '--bg-primary': '#eeeeee' } }
    }
  })
  let lightOnly = null
  let lightOnlyThrew = false
  try {
    lightOnly = load('com.test.lightonepkg')[0]
  } catch (e) {
    lightOnlyThrew = true
    console.error(e)
  }
  check(
    '1g 只写 variants.light 的畸形包不崩，兼容字段 = light',
    !lightOnlyThrew &&
      Boolean(lightOnly) &&
      lightOnly.base === 'light' &&
      lightOnly.variants.dark === undefined &&
      lightOnly.variants.light?.base === 'light' &&
      lightOnly.cssVars['--bg-primary'] === '#eeeeee' &&
      lightOnly.preview.bgPrimary === '#eeeeee',
    JSON.stringify(lightOnly && { base: lightOnly.base, vars: lightOnly.cssVars })
  )

  // 路径穿越 + 非法 id
  const evilDir = join(ud, 'plugins', 'com.test.evil')
  mkdirSync(evilDir, { recursive: true })
  writeFileSync(join(ud, 'plugins', 'evil-theme.json'), JSON.stringify({ id: 'evil-theme', name: 'Evil', cssVars: {} }))
  writeFileSync(
    join(evilDir, 'plugin.json'),
    JSON.stringify({
      id: 'com.test.evil',
      name: 'evil',
      version: '1.0.0',
      kind: 'theme',
      themes: [{ id: 'evil-theme', name: 'Evil', path: '../evil-theme.json' }]
    })
  )
  writeFileSync(
    join(evilDir, 'bad-id.json'),
    JSON.stringify({ id: 'Bad Id!', name: 'Bad', cssVars: { '--bg-primary': '#000000' } })
  )
  writeFileSync(
    join(evilDir, 'plugin.json'),
    JSON.stringify({
      id: 'com.test.evil',
      name: 'evil',
      version: '1.0.0',
      kind: 'theme',
      themes: [
        { id: 'evil-theme', name: 'Evil', path: '../evil-theme.json' },
        { path: 'bad-id.json' }
      ]
    })
  )
  const evilLoaded = load('com.test.evil')
  check('1h 路径穿越与非法 id 均被过滤（loaded 为空）', Array.isArray(evilLoaded) && evilLoaded.length === 0, JSON.stringify(evilLoaded))

  return { mod, dual }
}

/* -------------------------------------------------------------------------- */
/* 2. 渲染层 registry / presets / settings                                     */
/* -------------------------------------------------------------------------- */

const styleEls = []
const removedStyleEls = []
function makeStyleEl() {
  return {
    tagName: 'STYLE',
    attrs: {},
    textContent: '',
    removed: false,
    setAttribute(k, v) {
      this.attrs[k] = String(v)
    },
    getAttribute(k) {
      return this.attrs[k]
    },
    remove() {
      if (!this.removed) {
        this.removed = true
        removedStyleEls.push(this)
      }
    }
  }
}
function matchesStyleSelector(el, sel) {
  const m = /^style\[([a-z-]+)="(.*)"\]$/.exec(sel)
  if (!m) return false
  return el.attrs[m[1]] === m[2]
}
globalThis.document = {
  head: {
    appendChild(el) {
      styleEls.push(el)
    }
  },
  createElement() {
    return makeStyleEl()
  },
  querySelector(sel) {
    return styleEls.find((el) => !el.removed && matchesStyleSelector(el, sel)) ?? null
  },
  querySelectorAll(sel) {
    return styleEls.filter((el) => !el.removed && matchesStyleSelector(el, sel))
  },
  documentElement: {
    attrs: {},
    setAttribute(k, v) {
      this.attrs[k] = String(v)
    },
    style: {
      props: {},
      setProperty(k, v) {
        this.props[k] = v
      },
      removeProperty(k) {
        delete this.props[k]
      }
    }
  }
}
globalThis.CSS = { escape: (s) => String(s) }
globalThis.window = {
  electronAPI: {
    storeSet: async () => {},
    storeGet: async () => undefined
  }
}

function bundleRenderer() {
  const entryPath = join(work, 'renderer-entry.ts')
  writeFileSync(
    entryPath,
    [
      `export * from ${JSON.stringify(join(root, 'src/renderer/src/themes/registry.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/renderer/src/themes/presets.ts'))}`,
      `export { useSettingsStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/settings.ts'))}`,
      `export { setActivePinia, createPinia } from 'pinia'`,
      ''
    ].join('\n')
  )
  const outFile = join(work, 'bundle-renderer.cjs')
  execFileSync(
    esbuild,
    [
      entryPath,
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${outFile}`,
      '--log-level=warning'
    ],
    {
      cwd: root,
      stdio: 'pipe',
      env: { ...process.env, NODE_PATH: join(root, 'node_modules') }
    }
  )
  return outFile
}

async function runRenderer() {
  console.log('\n[2] 渲染层 registry / presets / settings')
  const mod = require(bundleRenderer())
  mod.setActivePinia(mod.createPinia())
  const settingsStore = mod.useSettingsStore()

  const darkPreview = {
    base: 'dark',
    bgPrimary: '#101010',
    bgSecondary: '#181818',
    bgSunken: '#0c0c0c',
    border: 'rgba(255,255,255,0.1)',
    accent: '#aa55ff',
    text: '#fafafa',
    syntax: ['#aa55ff', '#44dd88', '#ffaa44']
  }
  const lightPreview = {
    base: 'light',
    bgPrimary: '#fafafa',
    bgSecondary: '#f0f0f0',
    bgSunken: '#ffffff',
    border: 'rgba(0,0,0,0.1)',
    accent: '#5522cc',
    text: '#101010',
    syntax: ['#5522cc', '#118844', '#cc7711']
  }
  const darkVariant = {
    base: 'dark',
    preview: darkPreview,
    cssVars: { '--bg-primary': '#101010', '--text-primary': '#fafafa' },
    monaco: { base: 'vs-dark', inherit: true, rules: [], colors: { 'editor.background': '#0c0c0c' } }
  }
  const lightVariant = {
    base: 'light',
    preview: lightPreview,
    cssVars: { '--bg-primary': '#fafafa', '--text-primary': '#101010' },
    monaco: { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#ffffff' } }
  }
  const dualTheme = {
    pluginId: 'com.test.dual',
    id: 'dual-theme',
    name: 'Dual Theme',
    base: 'dark',
    preview: darkPreview,
    cssVars: darkVariant.cssVars,
    monaco: darkVariant.monaco,
    variants: { dark: darkVariant, light: lightVariant }
  }
  const singleTheme = {
    pluginId: 'com.test.legacy',
    id: 'legacy-theme',
    name: 'Legacy Theme',
    base: 'dark',
    preview: darkPreview,
    cssVars: darkVariant.cssVars,
    monaco: darkVariant.monaco,
    variants: { dark: darkVariant }
  }

  // 2a buildThemeCss 双变体 / 单变体
  const dualCss = mod.buildThemeCss('dual-theme', {
    dark: darkVariant.cssVars,
    light: lightVariant.cssVars
  })
  const darkBlockMatch = /\[data-theme-preset='dual-theme'\]\[data-theme='dark'\] \{([\s\S]*?)\n\}/.exec(dualCss)
  const lightBlockMatch = /\[data-theme-preset='dual-theme'\]\[data-theme='light'\] \{([\s\S]*?)\n\}/.exec(dualCss)
  check(
    '2a-1 buildThemeCss 双变体生成两块不同内容的规则',
    Boolean(darkBlockMatch && lightBlockMatch) &&
      darkBlockMatch[1].includes('--bg-primary: #101010;') &&
      lightBlockMatch[1].includes('--bg-primary: #fafafa;') &&
      darkBlockMatch[1] !== lightBlockMatch[1],
    dualCss
  )
  const singleCss = mod.buildThemeCss('legacy-theme', { dark: darkVariant.cssVars })
  check(
    '2a-2 buildThemeCss 单变体沿用复制同一份策略',
    singleCss.includes(`[data-theme-preset='legacy-theme'][data-theme='dark'],`) &&
      singleCss.includes(`[data-theme-preset='legacy-theme'][data-theme='light'] {`) &&
      (singleCss.match(/--bg-primary: #101010;/g) || []).length === 1,
    singleCss
  )
  check(
    '2a-3 buildThemeCss 过滤非法 CSS 变量',
    !mod
      .buildThemeCss('x', { dark: { '--ok': '#fff', '--bad': 'red; }', 'bad-name': '#000' } })
      .includes('red; }')
  )

  // 2b registerPluginThemes
  mod.registerPluginThemes('com.test.dual', [dualTheme])
  mod.registerPluginThemes('com.test.legacy', [singleTheme])
  const dualStyle = styleEls.find((el) => !el.removed && el.attrs['data-mir-theme-id'] === 'dual-theme')
  check(
    '2b-1 双变体注册：style 同时含 dark/light 两块不同规则',
    Boolean(dualStyle) &&
      dualStyle.attrs['data-mir-theme-plugin'] === 'com.test.dual' &&
      dualStyle.textContent.includes(`[data-theme-preset='dual-theme'][data-theme='dark']`) &&
      dualStyle.textContent.includes(`[data-theme-preset='dual-theme'][data-theme='light']`) &&
      dualStyle.textContent.includes('--bg-primary: #101010;') &&
      dualStyle.textContent.includes('--bg-primary: #fafafa;'),
    dualStyle?.textContent
  )
  const dualPresets = mod.pluginThemes.get('dual-theme') || []
  check(
    '2b-2 pluginThemes 一个 id 两个变体 preset（dark/light）',
    dualPresets.length === 2 &&
      dualPresets.some((p) => p.base === 'dark' && p.preview.bgPrimary === '#101010') &&
      dualPresets.some((p) => p.base === 'light' && p.preview.bgPrimary === '#fafafa'),
    JSON.stringify(dualPresets.map((p) => p.base))
  )
  check(
    '2b-3 allThemePresets 展开每个插件变体',
    mod.allThemePresets.value.filter((p) => p.id === 'dual-theme').length === 2 &&
      mod.allThemePresets.value.filter((p) => p.id === 'legacy-theme').length === 1
  )
  check(
    '2b-4 getPluginThemesByPluginId 返回该插件全部变体',
    mod.getPluginThemesByPluginId('com.test.dual').length === 2 &&
      mod.getPluginThemesByPluginId('com.test.legacy').length === 1
  )

  // 2c resolveThemePreset 变体选择
  const resolvedLight = mod.resolveThemePreset('dual-theme', 'light')
  const resolvedDark = mod.resolveThemePreset('dual-theme', 'dark')
  check(
    '2c-1 resolveThemePreset(id, light/dark) 选对变体',
    resolvedLight.id === 'dual-theme' &&
      resolvedLight.base === 'light' &&
      resolvedLight.preview.bgPrimary === '#fafafa' &&
      resolvedDark.id === 'dual-theme' &&
      resolvedDark.base === 'dark' &&
      resolvedDark.preview.bgPrimary === '#101010'
  )
  const legacyResolved = mod.resolveThemePreset('legacy-theme', 'light')
  check(
    '2c-2 单变体老主题保留自身 base（行为不变）',
    legacyResolved.id === 'legacy-theme' && legacyResolved.base === 'dark'
  )
  // 缺失目标变体的双变体条目：回退内置默认家族 graphite 同变体
  const darkOnlyPreset = dualPresets.find((p) => p.base === 'dark')
  mod.pluginThemes.set('broken-dual', [{ ...darkOnlyPreset }, { ...darkOnlyPreset }])
  const brokenResolved = mod.resolveThemePreset('broken-dual', 'light')
  mod.pluginThemes.delete('broken-dual')
  check(
    '2c-3 缺失该变体时回退内置默认家族 graphite 同变体',
    brokenResolved.id === 'graphite' && brokenResolved.base === 'light' && brokenResolved.source !== 'plugin',
    JSON.stringify({ id: brokenResolved.id, base: brokenResolved.base })
  )

  // 2d BUILTIN_THEME_IDS 保护
  mod.registerPluginThemes('com.test.evil', [
    {
      pluginId: 'com.test.evil',
      id: 'graphite',
      name: 'Evil Graphite',
      base: 'dark',
      preview: darkPreview,
      cssVars: darkVariant.cssVars,
      variants: { dark: darkVariant, light: lightVariant }
    }
  ])
  const graphiteResolved = mod.resolveThemePreset('graphite', 'dark')
  check(
    '2d 插件 id 撞 BUILTIN_THEME_IDS 被跳过',
    !mod.pluginThemes.has('graphite') && graphiteResolved.source !== 'plugin' && graphiteResolved.id === 'graphite'
  )

  // 2e settings.update() / reconcile 行为
  settingsStore.settings = { ...settingsStore.settings, themePreset: 'dual-theme', theme: 'dark' }
  await settingsStore.update({ theme: 'light' })
  check(
    '2e-1 双变体切亮色不丢插件主题',
    settingsStore.settings.themePreset === 'dual-theme' && settingsStore.settings.theme === 'light',
    JSON.stringify({ preset: settingsStore.settings.themePreset, theme: settingsStore.settings.theme })
  )
  await settingsStore.update({ theme: 'dark' })
  check(
    '2e-2 双变体切暗色同样保留插件主题',
    settingsStore.settings.themePreset === 'dual-theme' && settingsStore.settings.theme === 'dark'
  )
  settingsStore.settings = { ...settingsStore.settings, themePreset: 'legacy-theme', theme: 'dark' }
  await settingsStore.update({ theme: 'light' })
  check(
    '2e-3 单变体老主题切到不支持的亮色仍回退默认家族',
    settingsStore.settings.themePreset === 'graphite' && settingsStore.settings.theme === 'light',
    JSON.stringify({ preset: settingsStore.settings.themePreset, theme: settingsStore.settings.theme })
  )
  settingsStore.settings = { ...settingsStore.settings, themePreset: 'dual-theme', theme: 'light' }
  await settingsStore.reconcileThemeAfterPluginsLoaded()
  check(
    '2e-4 reconcile 对双变体不强写 theme',
    settingsStore.settings.themePreset === 'dual-theme' && settingsStore.settings.theme === 'light'
  )
  settingsStore.settings = { ...settingsStore.settings, themePreset: 'legacy-theme', theme: 'light' }
  await settingsStore.reconcileThemeAfterPluginsLoaded()
  check(
    '2e-5 reconcile 对单变体老主题同步 theme 到插件 base',
    settingsStore.settings.themePreset === 'legacy-theme' && settingsStore.settings.theme === 'dark',
    JSON.stringify({ preset: settingsStore.settings.themePreset, theme: settingsStore.settings.theme })
  )

  // 2f unregister：删两变体 style 并保留用户当前 theme
  settingsStore.settings = { ...settingsStore.settings, themePreset: 'dual-theme', theme: 'light' }
  const removedBefore = removedStyleEls.length
  mod.unregisterPluginThemes('com.test.dual')
  await new Promise((r) => setTimeout(r, 0))
  check(
    '2f-1 unregister 移除该 id 全部变体（pluginThemes 无残留）',
    !mod.pluginThemes.has('dual-theme') &&
      mod.getPluginThemesByPluginId('com.test.dual').length === 0 &&
      !mod.allThemePresets.value.some((p) => p.id === 'dual-theme')
  )
  check(
    '2f-2 unregister 删掉该主题 style 元素',
    removedStyleEls.length > removedBefore &&
      !styleEls.some((el) => !el.removed && el.attrs['data-mir-theme-id'] === 'dual-theme')
  )
  check(
    '2f-3 unregister 回退默认家族但保留用户当前 theme（light）',
    settingsStore.settings.themePreset === 'graphite' && settingsStore.settings.theme === 'light',
    JSON.stringify({ preset: settingsStore.settings.themePreset, theme: settingsStore.settings.theme })
  )
}

async function main() {
  runMainLoader()
  await runRenderer()
  console.log(`\nplugin-theme:selftest ${failed === 0 ? '通过' : '失败'}：${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
