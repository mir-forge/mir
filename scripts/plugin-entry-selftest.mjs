#!/usr/bin/env node
/**
 * 插件入口（设置 / 面板 / 主页）自测（纯 Node，不启动 Electron）。
 *
 * 覆盖：
 *   1. normalizePluginManifestMeta（src/shared/plugins.ts 纯函数）：
 *      合法 http/https 保留、非法协议（javascript:/file:/ftp:/无协议）丢弃、
 *      settings.entry 非法值降级为 'view'、command 缺 commandId / url 非法时整个 settings 丢弃、
 *      缺字段返回空对象、null/undefined 不抛错。
 *   2. 源码锚定（防回归删改）：
 *      - PluginManager.vue 调用 openPluginPanel / openExternal / getGlobalViewsByOwner；
 *      - registries.ts 导出 getGlobalViewsByOwner / openPluginPanel，且兼容 viewId === pluginId 老约定；
 *      - loader.ts registerGlobal 回填 ownerPluginId；
 *      - 主进程 discoverPlugins 调 normalizePluginManifestMeta，mir-plugin 协议有越界校验；
 *      - pluginMarket.ts normalizeMarketEntry 保留 icon 与 license；
 *      - i18n 新 key 中英齐平；env.d.ts 清单副本同步了新字段。
 *   3. 变异自证：去掉协议校验 / 去掉 entry 降级 / 删掉 openPluginPanel 调用，对应断言必须变红。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-entry-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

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

function pick(obj, path) {
  return path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
}

function main() {
  // ---------- 1. normalizePluginManifestMeta ----------
  const mod = bundleTs(PLUGINS_TS, join(work, 'plugins.cjs'))
  const { normalizePluginManifestMeta } = mod
  check('1a 导出了 normalizePluginManifestMeta', typeof normalizePluginManifestMeta === 'function')

  const base = { id: 'demo', name: 'Demo', version: '1.0.0' }

  // 缺字段 → 空对象；空入参不抛错
  check(
    '1b 无任何入口字段时返回空对象（不抛错）',
    JSON.stringify(normalizePluginManifestMeta(base)) === '{}' &&
      JSON.stringify(normalizePluginManifestMeta(null)) === '{}' &&
      JSON.stringify(normalizePluginManifestMeta(undefined)) === '{}'
  )

  // 合法 http/https 保留（含 trim）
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

  // 非法协议一律丢弃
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

  // panel
  check(
    '1f panel 合法时保留 viewId / label，空 panel 丢弃',
    JSON.stringify(normalizePluginManifestMeta({ ...base, panel: { viewId: 'v', label: 'L' } })) ===
      JSON.stringify({ panel: { viewId: 'v', label: 'L' } }) &&
      JSON.stringify(normalizePluginManifestMeta({ ...base, panel: {} })) === '{}'
  )

  // settings.entry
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
    normalizePluginManifestMeta({ ...base, settings: { entry: 'command', commandId: 'demo.settings' } }).settings?.commandId ===
      'demo.settings' &&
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
    (() => {
      const meta = normalizePluginManifestMeta({ ...base, name: 'X', main: 'index.js' })
      return Object.keys(meta).length === 0
    })()
  )

  // ---------- 2. 源码锚定 ----------
  const vueSrc = readFileSync(join(root, 'src/renderer/src/components/PluginManager.vue'), 'utf8')
  const registriesSrc = readFileSync(join(root, 'src/renderer/src/plugins/registries.ts'), 'utf8')
  const loaderSrc = readFileSync(join(root, 'src/renderer/src/plugins/loader.ts'), 'utf8')
  const mainPluginsSrc = readFileSync(join(root, 'src/main/plugins.ts'), 'utf8')
  const marketSrc = readFileSync(join(root, 'src/main/pluginMarket.ts'), 'utf8')
  const envSrc = readFileSync(join(root, 'src/renderer/env.d.ts'), 'utf8')

  check(
    '2a PluginManager.vue 从 registries 引入 getGlobalViewsByOwner / openPluginPanel / getGlobalView',
    /import \{[^}]*getGlobalViewsByOwner[^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc) &&
      /import \{[^}]*openPluginPanel[^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc) &&
      /import \{[^}]*getGlobalView[^,}][^}]*\} from '\.\.\/plugins\/registries'/.test(vueSrc)
  )
  check(
    '2b PluginManager.vue 实际调用了 openPluginPanel / getGlobalViewsByOwner',
    /openPluginPanel\(/.test(vueSrc) && /getGlobalViewsByOwner\(/.test(vueSrc)
  )
  check(
    '2c PluginManager.vue 通过 window.electronAPI.openExternal 打开外部链接',
    /window\.electronAPI\.openExternal\(/.test(vueSrc)
  )
  check(
    '2d 已安装卡片有「打开 / 设置 / 主页」按钮（按可用性 v-if，不显示死按钮）',
    /v-if="canOpenPluginPanel\(p\.manifest\.id\)"/.test(vueSrc) &&
      /v-if="pluginSettingsPlan\(p\.manifest\)"/.test(vueSrc) &&
      /v-if="pluginHomepageUrl\(p\.manifest\)"/.test(vueSrc) &&
      /@click="openPluginEntry\(p\)"/.test(vueSrc) &&
      /@click="openPluginSettings\(p\.manifest\)"/.test(vueSrc) &&
      /@click="openPluginHomepage\(p\.manifest\)"/.test(vueSrc)
  )
  check(
    '2e 插件被禁用时按钮置灰 + 「请先启用插件」提示（不是隐藏）',
    vueSrc.includes(':disabled="!p.enabled"') && vueSrc.includes("t('plugins.entry.enableFirst')")
  )
  check(
    '2f 设置入口：onSettings 回调优先，其次 settings.entry 分派（view/command/url），都没有则不显示',
    /function pluginSettingsPlan\(manifest: PluginManifest\)/.test(vueSrc) &&
      /withSettings\?\.onSettings/.test(vueSrc) &&
      /if \(entry === 'url'\)/.test(vueSrc) &&
      /if \(entry === 'command'\)/.test(vueSrc) &&
      /getCommandRegistry\(\)\.some\(/.test(vueSrc) &&
      vueSrc.includes("new CustomEvent('mir-plugin-open-settings'")
  )
  check(
    '2g 主页兜底：manifest.homepage || manifest.repository，再反查市场条目 homepage',
    /manifest\.homepage \|\| manifest\.repository/.test(vueSrc) && /marketEntries\.value\.find\(/.test(vueSrc)
  )
  check(
    '2h 市场卡片复用同一套 helper（去管理旁边有打开 / 设置）',
    /@click="openMarketEntryPanel\(entry\)"/.test(vueSrc) &&
      /@click="openMarketEntrySettings\(entry\)"/.test(vueSrc) &&
      /v-if="canOpenPluginPanel\(entry\.id\)"/.test(vueSrc) &&
      /v-if="marketEntrySettingsPlan\(entry\)"/.test(vueSrc)
  )
  check(
    '2i 已安装卡片渲染 manifest.icon（图标名/emoji 走 Icon，相对路径走 img）',
    /p\.manifest\.icon/.test(vueSrc) && /isPluginIconPath\(p\.manifest\.icon\)/.test(vueSrc)
  )

  check(
    '2j registries.ts 导出 getGlobalViewsByOwner / openPluginPanel',
    /export function getGlobalViewsByOwner\(pluginId: string\): GlobalViewRegistration\[\]/.test(registriesSrc) &&
      /export function openPluginPanel\(pluginId: string, viewId\?: string\): boolean/.test(registriesSrc)
  )
  check(
    '2k getGlobalViewsByOwner 兼容老插件 viewId === pluginId 约定',
    /v\.ownerPluginId === pluginId \|\| v\.id === pluginId/.test(registriesSrc)
  )
  check(
    '2k2 插件被禁用（视图已注销）时仍能识别曾有面板（按钮置灰而不是消失）',
    /export function hasGlobalViewOwnerHistory\(pluginId: string\): boolean/.test(registriesSrc) &&
      /_globalViewOwnerHistory\.add\(reg\.ownerPluginId\)/.test(registriesSrc) &&
      /hasGlobalViewOwnerHistory\(pluginId\)/.test(vueSrc)
  )
  check(
    '2l GlobalViewRegistration 有 ownerPluginId / hidden 字段',
    /ownerPluginId\?: string/.test(registriesSrc) && /hidden\?: boolean/.test(registriesSrc)
  )
  check(
    '2m loader.ts registerGlobal 回填 ownerPluginId: pluginId',
    /registerGlobalView\(\{ \.\.\.reg, icon: reg\.icon \|\| pluginIcon \|\| 'plugin', ownerPluginId: pluginId \}\)/.test(
      loaderSrc
    )
  )

  check(
    '2n 主进程 discoverPlugins 调用 normalizePluginManifestMeta 清洗元信息',
    /import \{ normalizePluginManifestMeta \} from '\.\.\/shared\/plugins'/.test(mainPluginsSrc) &&
      /\.\.\.normalizePluginManifestMeta\(parsed\)/.test(mainPluginsSrc)
  )
  check(
    '2o mir-plugin 协议服务有 `..` 越界校验（403）',
    /const pluginRoot = resolve\(getPluginsDir\(\), pluginId\)/.test(mainPluginsSrc) &&
      /!fullPath\.startsWith\(pluginRoot \+ sep\)/.test(mainPluginsSrc) &&
      /new Response\('Forbidden', \{ status: 403 \}\)/.test(mainPluginsSrc)
  )
  check(
    '2p normalizeMarketEntry 保留 icon 与 license',
    /\.\.\.\(str\(raw\.icon\) \? \{ icon: str\(raw\.icon\) \} : \{\}\)/.test(marketSrc) &&
      /\.\.\.\(str\(raw\.license\) \? \{ license: str\(raw\.license\) \} : \{\}\)/.test(marketSrc)
  )
  check(
    '2q env.d.ts 的 PluginManifest 副本已同步 icon / homepage / repository / panel / settings',
    /icon\?: string/.test(envSrc) &&
      /homepage\?: string/.test(envSrc) &&
      /repository\?: string/.test(envSrc) &&
      /panel\?: import\('@shared\/plugins'\)\.PluginPanelDeclaration/.test(envSrc) &&
      /settings\?: import\('@shared\/plugins'\)\.PluginSettingsDeclaration/.test(envSrc)
  )

  // i18n 齐平
  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const entryKeys = ['plugins.entry.open', 'plugins.entry.settings', 'plugins.entry.homepage', 'plugins.entry.enableFirst', 'plugins.entry.openFailed']
  check(
    '2r i18n 插件入口文案中英齐平',
    entryKeys.every((k) => typeof pick(zh, k) === 'string' && typeof pick(en, k) === 'string'),
    JSON.stringify(entryKeys.map((k) => [pick(zh, k), pick(en, k)]))
  )
  check(
    '2s 模板里用到的 t(\'plugins.entry.*\') key 全部存在于两种语言',
    (() => {
      const used = new Set()
      for (const m of vueSrc.matchAll(/t\('(plugins\.entry\.[A-Za-z]+)'/g)) used.add(m[1])
      return used.size >= 4 && Array.from(used).every((k) => typeof pick(zh, k) === 'string' && typeof pick(en, k) === 'string')
    })()
  )

  // ---------- 3. 变异自证 ----------
  const pluginsTsSrc = readFileSync(PLUGINS_TS, 'utf8')
  {
    // 3a 去掉协议校验：javascript: 会被误当成合法地址
    const mutA = pluginsTsSrc.replace("if (!url || !HTTP_URL_RE.test(url)) return undefined", 'if (!url) return undefined')
    check('3a-0 变异 1 生效（去掉 http(s) 协议校验）', mutA !== pluginsTsSrc)
    const mutAFile = join(work, 'plugins-mut-url.ts')
    writeFileSync(mutAFile, mutA)
    const mutModA = bundleTs(mutAFile, join(work, 'plugins-mut-url.cjs'))
    check(
      '3a 变异后 javascript: 被保留（证明 1d 断言有效）',
      mutModA.normalizePluginManifestMeta({ ...base, homepage: 'javascript:alert(1)' }).homepage === 'javascript:alert(1)'
    )

    // 3b 去掉 settings.entry 降级：非法 entry 原样透出
    const mutB = pluginsTsSrc.replace(
      "const entry: PluginSettingsEntry =\n      rawEntry === 'view' || rawEntry === 'command' || rawEntry === 'url' ? rawEntry : 'view'",
      'const entry = rawEntry as PluginSettingsEntry'
    )
    check('3b-0 变异 2 生效（去掉 settings.entry 降级）', mutB !== pluginsTsSrc)
    const mutBFile = join(work, 'plugins-mut-entry.ts')
    writeFileSync(mutBFile, mutB)
    const mutModB = bundleTs(mutBFile, join(work, 'plugins-mut-entry.cjs'))
    const mutEntry = mutModB.normalizePluginManifestMeta({ ...base, settings: { entry: 'bogus', viewId: 'v1' } }).settings
    check(
      '3b 变异后非法 entry 不再降级为 view（证明 1h 断言有效）',
      mutEntry !== undefined && mutEntry.entry !== 'view',
      JSON.stringify(mutEntry)
    )

    // 3c 去掉 PluginManager 里的 openPluginPanel 调用：2b 锚定必须变红
    const mutVue = vueSrc.replace(/openPluginPanel\(/g, 'openPanelRemoved(')
    check('3c-0 变异 3 生效（删掉 openPluginPanel 调用）', mutVue !== vueSrc)
    check(
      '3c 变异后 openPluginPanel 锚定断言失效（证明 2b 断言有效）',
      !/openPluginPanel\(/.test(mutVue)
    )

    // 3d 去掉 registries 的老约定兼容：viewId === pluginId 的插件将无法反查
    const mutReg = registriesSrc.replace('v.ownerPluginId === pluginId || v.id === pluginId', 'v.ownerPluginId === pluginId')
    check('3d-0 变异 4 生效（去掉 viewId === pluginId 兼容）', mutReg !== registriesSrc)
    check(
      '3d 变异后 2k 锚定断言失效（证明 2k 断言有效）',
      !/v\.ownerPluginId === pluginId \|\| v\.id === pluginId/.test(mutReg)
    )
  }

  rmSync(work, { recursive: true, force: true })
  console.log(`\nplugin-entry selftest: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
