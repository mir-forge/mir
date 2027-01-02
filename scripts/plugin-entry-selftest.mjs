#!/usr/bin/env node
/**
 * 插件入口（设置 / 面板 / 主页）自测（纯 Node，不启动 Electron）。
 *
 * 覆盖：
 *   1. normalizePluginManifestMeta（src/shared/plugins.ts 纯函数）：
 *      合法 http/https 保留、非法协议（javascript:/file:/ftp:/无协议）丢弃、
 *      settings.entry 非法值降级为 'view'、command 缺 commandId / url 非法时整个 settings 丢弃、
 *      缺字段返回空对象、null/undefined 不抛错。
 *   2. resolvePluginProtocolPath（src/main/pluginProtocolPath.ts 纯函数，mir-plugin:// 越界防护）：
 *      pluginId 白名单（`..` / `.` / 含 `/` `\` / 空格 / 空 一律 403）、
 *      dirname 断言（插件根必须是 plugins 目录的直接子目录）、
 *      文件路径 `..` 越界 403、畸形百分号编码返回 400 而不是抛错。
 *   3. 源码锚定（防回归删改）：PluginManager.vue / registries.ts / loader.ts / 主进程 / 市场解析 / i18n / env.d.ts。
 *   4. 变异自证：断言函数抽出来对变异源码执行，必须变红（协议校验、entry 降级、
 *      openPluginPanel 调用、老约定兼容、pluginId 白名单）。
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-entry-selftest-'))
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

function bundleTs(entry, outFile) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=warning'],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

const PLUGINS_TS = join(root, 'src/shared/plugins.ts')
const PROTOCOL_TS = join(root, 'src/main/pluginProtocolPath.ts')

function pick(obj, path) {
  return path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
}

/** 取出某个 `function <name>(...) { ... }` 的函数体（花括号配对），找不到返回空串。 */
function fnBody(src, name) {
  const idx = src.indexOf(`function ${name}(`)
  if (idx === -1) return ''
  const start = src.indexOf('{', idx)
  if (start === -1) return ''
  let depth = 0
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

function main() {
  // ---------- 1. normalizePluginManifestMeta ----------
  const mod = bundleTs(PLUGINS_TS, join(work, 'plugins.cjs'))
  const { normalizePluginManifestMeta } = mod
  check('1a 导出了 normalizePluginManifestMeta', typeof normalizePluginManifestMeta === 'function')

  const base = { id: 'demo', name: 'Demo', version: '1.0.0' }

  check(
    '1b 无任何入口字段时返回空对象（不抛错）',
    JSON.stringify(normalizePluginManifestMeta(base)) === '{}' &&
      JSON.stringify(normalizePluginManifestMeta(null)) === '{}' &&
      JSON.stringify(normalizePluginManifestMeta(undefined)) === '{}'
  )

  const ok = normalizePluginManifestMeta({
    ...base,
    homepage: '  https://example.com/demo  ',
    repository: 'http://example.com/repo.git'
  })
  check(
    '1c 合法 https/http 的 homepage / repository 保留并 trim',
    ok.homepage === 'https://example.com/demo' && ok.repository === 'http://example.com/repo.git',
    JSON.stringify(ok)
  )

  const badUrls = [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'data:text/html,<script>1</script>',
    'example.com/demo',
    '//example.com/demo',
    '  ',
    ''
  ]
  check(
    '1d 非法协议 / 无协议的 homepage / repository 被丢弃',
    badUrls.every((u) => {
      const meta = normalizePluginManifestMeta({ ...base, homepage: u, repository: u })
      return meta.homepage === undefined && meta.repository === undefined && Object.keys(meta).length === 0
    }),
    JSON.stringify(badUrls.map((u) => normalizePluginManifestMeta({ ...base, homepage: u })))
  )
  check(
    '1e 非字符串的 homepage 被丢弃（数字 / 对象 / 数组）',
    [123, {}, ['https://a.com'], true, null].every(
      (v) => JSON.stringify(normalizePluginManifestMeta({ ...base, homepage: v })) === '{}'
    )
  )

  check(
    '1f panel 合法时保留 viewId / label，空 panel 丢弃',
    JSON.stringify(normalizePluginManifestMeta({ ...base, panel: { viewId: 'v', label: 'L' } })) ===
      JSON.stringify({ panel: { viewId: 'v', label: 'L' } }) &&
      JSON.stringify(normalizePluginManifestMeta({ ...base, panel: {} })) === '{}'
  )

  const settingsView = normalizePluginManifestMeta({
    ...base,
    settings: { entry: 'view', viewId: 'demo-settings', label: '设置' }
  })
  check(
    '1g settings.entry=view 保留 viewId / label',
    settingsView.settings?.entry === 'view' &&
      settingsView.settings?.viewId === 'demo-settings' &&
      settingsView.settings?.label === '设置',
    JSON.stringify(settingsView)
  )
  check(
    '1h settings.entry 非法值降级为 view（bogus / 空 / 非字符串）',
    ['bogus', '', 123, null, undefined].every((entry) => {
      const meta = normalizePluginManifestMeta({ ...base, settings: { entry, viewId: 'v1' } })
      return meta.settings?.entry === 'view' && meta.settings?.viewId === 'v1'
    })
  )
  check(
    '1i settings.entry=command 需 commandId；缺失时整个 settings 丢弃',
    normalizePluginManifestMeta({ ...base, settings: { entry: 'command', commandId: 'demo.settings' } }).settings
      ?.commandId === 'demo.settings' &&
      normalizePluginManifestMeta({ ...base, settings: { entry: 'command' } }).settings === undefined &&
      normalizePluginManifestMeta({ ...base, settings: { entry: 'command', commandId: '   ' } }).settings === undefined
  )
  check(
    '1j settings.entry=url 需 http(s) url；javascript: 等非法值使整个 settings 丢弃',
    normalizePluginManifestMeta({ ...base, settings: { entry: 'url', url: 'https://example.com/s' } }).settings?.url ===
      'https://example.com/s' &&
      normalizePluginManifestMeta({ ...base, settings: { entry: 'url', url: 'javascript:alert(1)' } }).settings ===
        undefined &&
      normalizePluginManifestMeta({ ...base, settings: { entry: 'url' } }).settings === undefined
  )
  check(
    '1k settings 里与 entry 无关的字段不保留（view 不带 commandId/url）',
    (() => {
      const meta = normalizePluginManifestMeta({
        ...base,
        settings: { entry: 'view', viewId: 'v', commandId: 'c', url: 'https://example.com' }
      })
      const s = meta.settings ?? {}
      return s.entry === 'view' && s.viewId === 'v' && s.commandId === undefined && s.url === undefined
    })()
  )
  check(
    '1l 其它清单字段不受影响（清洗只作用于入口元信息）',
    Object.keys(normalizePluginManifestMeta({ ...base, name: 'X', main: 'index.js' })).length === 0
  )

  // ---------- 2. mir-plugin:// 越界防护（D1） ----------
  const proto = bundleTs(PROTOCOL_TS, join(work, 'pluginProtocolPath.cjs'))
  const { resolvePluginProtocolPath, isSafePluginId } = proto
  check(
    '2a 导出了 resolvePluginProtocolPath / isSafePluginId',
    typeof resolvePluginProtocolPath === 'function' && typeof isSafePluginId === 'function'
  )

  // 产品侧 resolvePluginProtocolPath 走 node:path.resolve —— Windows 上 '/tmp/...' 会带盘符，
  // 夹具目录也要先 resolve，join 出来的期望值才和产品一致
  const pluginsDir = resolve('/tmp/mir-entry-selftest/userData/plugins')

  // pluginId = '..'（new URL('mir-plugin://../x').hostname === '..'）必须被明确拒绝
  const dotdot = resolvePluginProtocolPath(pluginsDir, '..', '/mir-state.json')
  check(
    "2b pluginId='..' 被拒绝（403），不会解析到 <userData> 根目录",
    dotdot.ok === false && dotdot.status === 403,
    JSON.stringify(dotdot)
  )
  check(
    "2c pluginId='.' / 含 '/' / 含 '\\\\' / 含空格 / 空串 全部被拒绝",
    ['.', 'a/b', 'a\\b', 'a b', '', '..', '../..', 'a/../b'].every((id) => {
      const r = resolvePluginProtocolPath(pluginsDir, id, '/plugin.json')
      return r.ok === false && r.status === 403 && isSafePluginId(id) === false
    })
  )
  check(
    '2d 合法 pluginId 放行（字母数字开头 + . _ -）',
    ['mir-mail', 'mir-games', 'a.b_c-1'].every((id) => isSafePluginId(id) === true) &&
      resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/dist/index.js').ok === true
  )

  // dirname 断言：插件根必须是 plugins 目录的直接子目录
  const protoSrc = readFileSync(PROTOCOL_TS, 'utf8')
  check(
    '2e dirname 断言存在（纵深防御，防白名单被绕过）',
    /dirname\(pluginRoot\) !== pluginsRoot/.test(protoSrc) &&
      /pluginRoot === pluginsRoot/.test(protoSrc)
  )

  const inside = resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/dist/index.js')
  check(
    '2f 合法路径解析到插件目录内',
    inside.ok === true &&
      inside.fullPath === join(pluginsDir, 'mir-mail', 'dist', 'index.js') &&
      inside.pluginRoot === join(pluginsDir, 'mir-mail'),
    JSON.stringify(inside)
  )
  check(
    '2g 文件路径 `..` 越界（/../../mir-state.json）被拒绝 403',
    (() => {
      const r = resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/../../mir-state.json')
      return r.ok === false && r.status === 403
    })(),
    JSON.stringify(resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/../../mir-state.json'))
  )
  check(
    '2h 百分号编码的越界（/%2e%2e/%2e%2e/x）同样被拒绝 403',
    (() => {
      const r = resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/%2e%2e/%2e%2e/x')
      return r.ok === false && r.status === 403
    })()
  )
  check(
    '2i 畸形百分号编码不抛错（%E0%A4%A → 400）',
    (() => {
      try {
        const r = resolvePluginProtocolPath(pluginsDir, 'mir-mail', '/%E0%A4%A')
        return r.ok === false && r.status === 400
      } catch {
        return false
      }
    })()
  )

  // ---------- 3. 源码锚定 ----------
  const vueSrc = readFileSync(join(root, 'src/renderer/src/components/PluginManager.vue'), 'utf8')
  const registriesSrc = readFileSync(join(root, 'src/renderer/src/plugins/registries.ts'), 'utf8')
  const loaderSrc = readFileSync(join(root, 'src/renderer/src/plugins/loader.ts'), 'utf8')
  const mainPluginsSrc = readFileSync(join(root, 'src/main/plugins.ts'), 'utf8')
  const marketSrc = readFileSync(join(root, 'src/main/pluginMarket.ts'), 'utf8')
  const envSrc = readFileSync(join(root, 'src/renderer/env.d.ts'), 'utf8')

  // 抽成断言函数：变异自证时对「变异后的源码」跑同一个函数，必须变红（不是自证式文本比较）
  const anchors = {
    vueUsesPanelEntry: (src) => /openPluginPanel\(/.test(src) && /getGlobalViewsByOwner\(/.test(src),
    legacyOwnerCompat: (src) => /v\.ownerPluginId === pluginId \|\| v\.id === pluginId/.test(src),
    protoUsesIdWhitelist: (src) => /PLUGIN_ID_RE\.test\(pluginId\)/.test(src) && /pluginId === '\.\.'/.test(src),
    mainUsesProtocolGuard: (src) =>
      /resolvePluginProtocolPath\(getPluginsDir\(\), pluginId, url\.pathname\)/.test(src) &&
      !/decodeURIComponent\(url\.pathname\)/.test(src),
    // 锚点收紧到函数体内：pluginSettingsPlan 里也有 `const decl = manifest.settings`，全文匹配会被误满足
    settingsVisibilityUsesManifest: (src) => {
      const body = fnBody(src, 'hasPluginSettingsEntry')
      return (
        /function hasPluginSettingsEntry\(manifest: PluginManifest\)/.test(src) &&
        /const decl = manifest\.settings/.test(body) &&
        /if \(entry === 'url'\)/.test(body) &&
        /if \(entry === 'command'\)/.test(body) &&
        /return true/.test(body) &&
        /v-if="hasPluginSettingsEntry\(p\.manifest\)"/.test(src)
      )
    },
    // 启用态只看注册表/历史；禁用态才用清单声明兜底（避免「点了必失败」的死按钮）
    openVisibilityRules: (src) => {
      const body = fnBody(src, 'canOpenPluginPanel')
      return (
        /function canOpenPluginPanel\(manifest: PluginManifest, enabled: boolean\)/.test(src) &&
        /getGlobalViewsByOwner\(pluginId\)\.length > 0 \|\| hasGlobalViewOwnerHistory\(pluginId\)/.test(body) &&
        /if \(enabled\) return false/.test(body) &&
        /manifest\.panel != null \|\| Boolean\(manifest\.main\) \|\| manifest\.settings != null/.test(body) &&
        /v-if="canOpenPluginPanel\(p\.manifest, p\.enabled\)"/.test(src)
      )
    },
    // 启用态不含 manifest.main 兜底（mir-pet / com.mir.agent-manager 不该出现死按钮）
    enabledStateHasNoManifestFallback: (src) => {
      const body = fnBody(src, 'canOpenPluginPanel')
      const gateAt = body.indexOf('if (enabled) return false')
      if (gateAt === -1) return false
      const beforeGate = body.slice(0, gateAt)
      return !/manifest\.main|manifest\.panel|manifest\.settings/.test(beforeGate)
    }
  }

  check(
    '3a PluginManager.vue 从 registries 引入 getGlobalViewsByOwner / openPluginPanel / getGlobalView',
    /import \{[^}]*getGlobalViewsByOwner[^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc) &&
      /import \{[^}]*openPluginPanel[^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc) &&
      /import \{[^}]*getGlobalView[^,}][^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc)
  )
  check('3b PluginManager.vue 实际调用了 openPluginPanel / getGlobalViewsByOwner', anchors.vueUsesPanelEntry(vueSrc))
  check(
    '3c PluginManager.vue 通过 window.electronAPI.openExternal 打开外部链接',
    /window\.electronAPI\.openExternal\(/.test(vueSrc)
  )
  check(
    '3d 已安装卡片有「打开 / 设置 / 主页」按钮（按可用性 v-if，不显示死按钮）',
    /v-if="canOpenPluginPanel\(p\.manifest, p\.enabled\)"/.test(vueSrc) &&
      /v-if="hasPluginSettingsEntry\(p\.manifest\)"/.test(vueSrc) &&
      /v-if="pluginHomepageUrl\(p\.manifest\)"/.test(vueSrc) &&
      /@click="openPluginEntry\(p\)"/.test(vueSrc) &&
      /@click="openPluginSettings\(p\.manifest\)"/.test(vueSrc) &&
      /@click="openPluginHomepage\(p\.manifest\)"/.test(vueSrc)
  )
  check(
    '3e 插件被禁用时按钮置灰 + 「请先启用插件」提示（不是隐藏）',
    vueSrc.includes(':disabled="!p.enabled"') && vueSrc.includes("t('plugins.entry.enableFirst')")
  )
  check(
    '3f D2「打开」判据：启用态只看注册表/历史，禁用态才用清单声明兜底（panel/main/settings）',
    anchors.openVisibilityRules(vueSrc)
  )
  check(
    '3f2 启用态判据不含清单兜底（有渲染入口但无全局视图的插件不出现死按钮）',
    anchors.enabledStateHasNoManifestFallback(vueSrc)
  )
  check(
    '3f3 市场卡片「打开」判据同样传 enabled（与已安装卡片同一套规则）',
    /function marketEntryCanOpenPanel\(entry: PluginMarketEntry\): boolean/.test(vueSrc) &&
      /const enabled = isPluginEnabled\(entry\.id\)/.test(vueSrc) &&
      /if \(manifest\) return canOpenPluginPanel\(manifest, enabled\)/.test(vueSrc)
  )
  check(
    '3g D2「设置」判据含清单声明（settings 存在即显示，含 entry=view），锚点限定在 hasPluginSettingsEntry 函数体内',
    anchors.settingsVisibilityUsesManifest(vueSrc)
  )
  check(
    '3h 设置入口：onSettings 回调优先，其次 settings.entry 分派（view/command/url）',
    /function pluginSettingsPlan\(manifest: PluginManifest\)/.test(vueSrc) &&
      /withSettings\?\.onSettings/.test(vueSrc) &&
      /if \(entry === 'url'\)/.test(vueSrc) &&
      /if \(entry === 'command'\)/.test(vueSrc) &&
      /getCommandRegistry\(\)\.some\(/.test(vueSrc) &&
      vueSrc.includes("new CustomEvent('mir-plugin-open-settings'")
  )
  check(
    '3i 主页兜底：manifest.homepage || manifest.repository，再反查市场条目 homepage',
    /manifest\.homepage \|\| manifest\.repository/.test(vueSrc) && /marketEntries\.value\.find\(/.test(vueSrc)
  )
  check(
    '3j 市场卡片复用同一套 helper（去管理旁 + D5 升级分支都有打开 / 设置）',
    /@click="openMarketEntryPanel\(entry\)"/.test(vueSrc) &&
      /@click="openMarketEntrySettings\(entry\)"/.test(vueSrc) &&
      (vueSrc.match(/v-if="marketEntryCanOpenPanel\(entry\)"/g) || []).length === 2 &&
      (vueSrc.match(/v-if="marketEntryHasSettings\(entry\)"/g) || []).length === 2
  )
  check(
    '3k 已安装卡片渲染 manifest.icon（图标名/emoji 走 Icon，相对路径走 img）',
    /p\.manifest\.icon/.test(vueSrc) && /isPluginIconPath\(p\.manifest\.icon\)/.test(vueSrc)
  )
  check(
    '3l D8 pluginIconUrl 对 id 与相对路径分段 encodeURIComponent',
    /encodeURIComponent\(p\.manifest\.id\)/.test(vueSrc) &&
      /\.map\(\(seg\) => encodeURIComponent\(seg\)\)/.test(vueSrc)
  )

  check(
    '3m registries.ts 导出 getGlobalViewsByOwner / openPluginPanel / getVisibleGlobalViews',
    /export function getGlobalViewsByOwner\(pluginId: string\): GlobalViewRegistration\[\]/.test(registriesSrc) &&
      /export function openPluginPanel\(pluginId: string, viewId\?: string\): boolean/.test(registriesSrc) &&
      /export function getVisibleGlobalViews\(\): GlobalViewRegistration\[\]/.test(registriesSrc)
  )
  check('3n getGlobalViewsByOwner 兼容老插件 viewId === pluginId 约定', anchors.legacyOwnerCompat(registriesSrc))
  check(
    '3o 插件被禁用（视图已注销）时仍能识别曾有面板（按钮置灰而不是消失）',
    /export function hasGlobalViewOwnerHistory\(pluginId: string\): boolean/.test(registriesSrc) &&
      /_globalViewOwnerHistory\.add\(reg\.ownerPluginId\)/.test(registriesSrc) &&
      /hasGlobalViewOwnerHistory\(pluginId\)/.test(vueSrc)
  )
  check(
    '3p GlobalViewRegistration 有 ownerPluginId / hidden 字段',
    /ownerPluginId\?: string/.test(registriesSrc) && /hidden\?: boolean/.test(registriesSrc)
  )
  check(
    '3q loader.ts registerGlobal 回填 ownerPluginId: pluginId',
    /registerGlobalView\(\{ \.\.\.reg, icon: reg\.icon \|\| pluginIcon \|\| 'plugin', ownerPluginId: pluginId \}\)/.test(
      loaderSrc
    )
  )
  check(
    '3r D3 hidden 视图在左栏 / dock 角标 / 启动页下拉 / 预热挂载四处统一过滤',
    ['src/renderer/src/components/left/LeftPane.vue', 'src/renderer/src/App.vue', 'src/renderer/src/components/settings/pages/GeneralPage.vue', 'src/renderer/src/components/center/CenterPane.vue'].every(
      (rel) => {
        const src = readFileSync(join(root, rel), 'utf8')
        return /getVisibleGlobalViews\(/.test(src) && !/getAllGlobalViews\(\)\.map|getAllGlobalViews\(\)\.filter|calcGlobalViewsDockBadge\(getAllGlobalViews\(\)\)/.test(src)
      }
    )
  )

  check(
    '3s 主进程 discoverPlugins 调用 normalizePluginManifestMeta 清洗元信息',
    /import \{ normalizePluginManifestMeta \} from '\.\.\/shared\/plugins'/.test(mainPluginsSrc) &&
      /\.\.\.normalizePluginManifestMeta\(parsed\)/.test(mainPluginsSrc)
  )
  check(
    '3t D1 mir-plugin 协议服务改走 resolvePluginProtocolPath（不再内联 decodeURIComponent）',
    anchors.mainUsesProtocolGuard(mainPluginsSrc) &&
      /import \{ resolvePluginProtocolPath \} from '\.\/pluginProtocolPath'/.test(mainPluginsSrc)
  )
  check(
    '3u D1 pluginProtocolPath 有 pluginId 白名单 + 显式拒绝 .. / 分隔符',
    anchors.protoUsesIdWhitelist(protoSrc) &&
      /pluginId === '\.' \|\| pluginId === '\.\.'/.test(protoSrc) &&
      /pluginId\.includes\('\/'\) \|\| pluginId\.includes\('\\\\'\)/.test(protoSrc)
  )
  check(
    '3v normalizeMarketEntry 保留 icon 与 license',
    /\.\.\.\(str\(raw\.icon\) \? \{ icon: str\(raw\.icon\) \} : \{\}\)/.test(marketSrc) &&
      /\.\.\.\(str\(raw\.license\) \? \{ license: str\(raw\.license\) \} : \{\}\)/.test(marketSrc)
  )
  check(
    '3w env.d.ts 的 PluginManifest 副本已同步 icon / homepage / repository / panel / settings',
    /icon\?: string/.test(envSrc) &&
      /homepage\?: string/.test(envSrc) &&
      /repository\?: string/.test(envSrc) &&
      /panel\?: import\('@shared\/plugins'\)\.PluginPanelDeclaration/.test(envSrc) &&
      /settings\?: import\('@shared\/plugins'\)\.PluginSettingsDeclaration/.test(envSrc)
  )

  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const entryKeys = [
    'plugins.entry.open',
    'plugins.entry.settings',
    'plugins.entry.homepage',
    'plugins.entry.enableFirst',
    'plugins.entry.openFailed'
  ]
  check(
    '3x i18n 插件入口文案中英齐平',
    entryKeys.every((k) => typeof pick(zh, k) === 'string' && typeof pick(en, k) === 'string'),
    JSON.stringify(entryKeys.map((k) => [pick(zh, k), pick(en, k)]))
  )
  check(
    "3y 模板里用到的 t('plugins.entry.*') key 全部存在于两种语言",
    (() => {
      const used = new Set()
      for (const m of vueSrc.matchAll(/t\('(plugins\.entry\.[A-Za-z]+)'/g)) used.add(m[1])
      return (
        used.size >= 4 && Array.from(used).every((k) => typeof pick(zh, k) === 'string' && typeof pick(en, k) === 'string')
      )
    })()
  )

  // ---------- 4. 变异自证（行为验证：对变异源码跑同一个断言 / 同一个模块） ----------
  const pluginsTsSrc = readFileSync(PLUGINS_TS, 'utf8')
  {
    // 4a 去掉协议校验：javascript: 会被误当成合法地址
    const mutA = pluginsTsSrc.replace("if (!url || !HTTP_URL_RE.test(url)) return undefined", 'if (!url) return undefined')
    check('4a-0 变异 1 生效（去掉 http(s) 协议校验）', mutA !== pluginsTsSrc)
    const mutAFile = join(work, 'plugins-mut-url.ts')
    writeFileSync(mutAFile, mutA)
    const mutModA = bundleTs(mutAFile, join(work, 'plugins-mut-url.cjs'))
    check(
      '4a 变异后 javascript: 被保留（证明 1d 断言有效）',
      mutModA.normalizePluginManifestMeta({ ...base, homepage: 'javascript:alert(1)' }).homepage === 'javascript:alert(1)'
    )

    // 4b 去掉 settings.entry 降级：非法 entry 原样透出
    const mutB = pluginsTsSrc.replace(
      "const entry: PluginSettingsEntry =\n      rawEntry === 'view' || rawEntry === 'command' || rawEntry === 'url' ? rawEntry : 'view'",
      'const entry = rawEntry as PluginSettingsEntry'
    )
    check('4b-0 变异 2 生效（去掉 settings.entry 降级）', mutB !== pluginsTsSrc)
    const mutBFile = join(work, 'plugins-mut-entry.ts')
    writeFileSync(mutBFile, mutB)
    const mutModB = bundleTs(mutBFile, join(work, 'plugins-mut-entry.cjs'))
    const mutEntry = mutModB.normalizePluginManifestMeta({ ...base, settings: { entry: 'bogus', viewId: 'v1' } }).settings
    check(
      '4b 变异后非法 entry 不再降级为 view（证明 1h 断言有效）',
      mutEntry !== undefined && mutEntry.entry !== 'view',
      JSON.stringify(mutEntry)
    )

    // 4c 去掉 pluginId 白名单（改回「只要非空就放行」）：pluginId='..' 会被放行到 <userData>
    const mutC = protoSrc
      .replace("if (pluginId === '.' || pluginId === '..') return false", '// [mutated] dot-dot reject removed')
      .replace("if (pluginId.includes('/') || pluginId.includes('\\\\')) return false", '// [mutated] separator reject removed')
      .replace('return PLUGIN_ID_RE.test(pluginId)', 'return Boolean(pluginId)')
    check('4c-0 变异 3 生效（去掉 pluginId 白名单与 .. 拒绝）', mutC !== protoSrc)
    const mutCFile = join(work, 'pluginProtocolPath-mut.ts')
    writeFileSync(mutCFile, mutC)
    const mutModC = bundleTs(mutCFile, join(work, 'pluginProtocolPath-mut.cjs'))
    const mutDotDot = mutModC.resolvePluginProtocolPath(pluginsDir, '..', '/mir-state.json')
    // 变异后 isSafePluginId 放行 '..' → dirname 断言仍然拦住（这正是纵深防御），但白名单断言已变红
    check(
      "4c 变异后 pluginId='..' 通过白名单（证明 2b/2c 白名单断言有效）",
      mutModC.isSafePluginId('..') === true && mutDotDot.ok === false && mutDotDot.status === 403,
      JSON.stringify({ safe: mutModC.isSafePluginId('..'), res: mutDotDot })
    )
    // 再去掉 dirname 断言：'..' 就真的能读到 <userData> 根目录了
    const mutD = mutC.replace("if (pluginRoot === pluginsRoot || dirname(pluginRoot) !== pluginsRoot) {", 'if (false) {')
    check('4d-0 变异 4 生效（去掉 dirname 断言）', mutD !== mutC)
    const mutDFile = join(work, 'pluginProtocolPath-mut2.ts')
    writeFileSync(mutDFile, mutD)
    const mutModD = bundleTs(mutDFile, join(work, 'pluginProtocolPath-mut2.cjs'))
    const escaped = mutModD.resolvePluginProtocolPath(pluginsDir, '..', '/mir-state.json')
    check(
      "4d 两层防线都拆掉后 pluginId='..' 逃到 <userData> 根（证明 dirname 断言是必要纵深）",
      escaped.ok === true && escaped.fullPath === join(pluginsDir, '..', 'mir-state.json'),
      JSON.stringify(escaped)
    )

    // 4e 去掉 PluginManager 里的 openPluginPanel 调用：3b 断言函数必须变红
    const mutVue = vueSrc.replace(/openPluginPanel\(/g, 'openPanelRemoved(')
    check('4e-0 变异 5 生效（删掉 openPluginPanel 调用）', mutVue !== vueSrc)
    check('4e 变异后 3b 断言变红（证明 3b 断言有效）', anchors.vueUsesPanelEntry(mutVue) === false)

    // 4f 去掉 registries 的老约定兼容：3n 断言函数必须变红
    const mutReg = registriesSrc.replace('v.ownerPluginId === pluginId || v.id === pluginId', 'v.ownerPluginId === pluginId')
    check('4f-0 变异 6 生效（去掉 viewId === pluginId 兼容）', mutReg !== registriesSrc)
    check('4f 变异后 3n 断言变红（证明 3n 断言有效）', anchors.legacyOwnerCompat(mutReg) === false)

    // 4g 去掉禁用态的清单兜底：3f 断言函数必须变红
    const mutVis = vueSrc.replace(
      'return manifest.panel != null || Boolean(manifest.main) || manifest.settings != null',
      'return false'
    )
    check('4g-0 变异 7 生效（去掉禁用态清单兜底）', mutVis !== vueSrc)
    check('4g 变异后 3f 断言变红（证明 3f 断言有效）', anchors.openVisibilityRules(mutVis) === false)

    // 4i 去掉 enabled 门闸（把清单兜底又搬回启用态）：3f2 断言必须变红
    const mutGate = vueSrc.replace('  if (enabled) return false\n', '')
    check('4i-0 变异 9 生效（去掉 if (enabled) return false 门闸）', mutGate !== vueSrc)
    check(
      '4i 变异后 3f2 断言变红（证明「启用态不含清单兜底」断言有效）',
      anchors.enabledStateHasNoManifestFallback(mutGate) === false
    )

    // 4j 删掉 hasPluginSettingsEntry 的声明分支（改回只看 pluginSettingsPlan）：3g 断言必须变红
    const mutSettings = vueSrc.replace(
      /function hasPluginSettingsEntry\(manifest: PluginManifest\): boolean \{[\s\S]*?\n\}/,
      'function hasPluginSettingsEntry(manifest: PluginManifest): boolean {\n  return Boolean(pluginSettingsPlan(manifest))\n}'
    )
    check('4j-0 变异 10 生效（删掉 hasPluginSettingsEntry 的声明分支）', mutSettings !== vueSrc)
    check(
      '4j 变异后 3g 断言变红（证明 3g 锚点已收紧到函数体内，不再被 pluginSettingsPlan 误满足）',
      anchors.settingsVisibilityUsesManifest(mutSettings) === false
    )
    check(
      '4j2 对照：pluginSettingsPlan 里的同名行仍在（说明 3g 变红确实来自函数体内分支被删）',
      /const decl = manifest\.settings/.test(mutSettings)
    )

    // 4k 市场卡片不再传 enabled：3f3 断言必须变红
    const mutMarket = vueSrc.replace('if (manifest) return canOpenPluginPanel(manifest, enabled)', 'if (manifest) return canOpenPluginPanel(manifest, true)')
    check('4k-0 变异 11 生效（市场卡片不再传 enabled）', mutMarket !== vueSrc)
    check(
      '4k 变异后 3f3 断言变红（证明市场卡片判据断言有效）',
      /if \(manifest\) return canOpenPluginPanel\(manifest, enabled\)/.test(mutMarket) === false
    )

    // 4h 把主进程改回内联 decodeURIComponent：3t 断言函数必须变红
    const mutMain = mainPluginsSrc.replace(
      /const resolved = resolvePluginProtocolPath\(getPluginsDir\(\), pluginId, url\.pathname\)/,
      'const resolved = { ok: true, filePath: decodeURIComponent(url.pathname), fullPath: url.pathname }'
    )
    check('4h-0 变异 8 生效（主进程改回内联 decodeURIComponent）', mutMain !== mainPluginsSrc)
    check('4h 变异后 3t 断言变红（证明 3t 断言有效）', anchors.mainUsesProtocolGuard(mutMain) === false)
  }

  rmSync(work, { recursive: true, force: true })
  console.log(`\nplugin-entry selftest: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
