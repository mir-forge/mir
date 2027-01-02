#!/usr/bin/env node
/**
 * 更新器检查决策自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. stable 通道远程 tag <= 本地版本时不请求 expanded_assets，直接判定无新版；
 *   2. fetchZipAssetName 抛网络/超时错误（或返回 failed）时正确回退到 tag 推导版本（死代码修复回归）；
 *   3. fetchZipAssetName 返回 missing（CI 仍在上传资产）时不抛错变「检查失败」，判定 not-available；
 *   4. dev 通道同 base 不同 -dev.N 仍通过资产名准确比较新版；
 *   5. 通道隔离（stable 不跨通道升到 dev，dev 不跨通道升到 stable）；
 *   6. 多架构资产精确匹配与未就绪架构保护；
 *   7. RELEASES_URL / macOS 应用菜单与编辑菜单回归；
 *   8. mir_updater list_releases 改走 releases.atom（无 GitHub REST API）+ owner 收口到 mir-forge/mir；
 *   9. 旧 mir-market raw URL 命中 LEGACY 后被改写为新默认市场源；
 *  10. delta 下载链路的 3xx 跟随（resolveDownloadUrl 多跳 / downloadRangeViaHttps 递归 / 跳数上限 / 非 https 拒绝）。
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-updater-selftest-'))
const require = createRequire(import.meta.url)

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

/** 递归罗列目录下的全部源码文件（跳过 node_modules / out 等构建产物）。 */
function walkSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'out' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walkSourceFiles(full, acc)
    else if (/\.(ts|tsx|vue|js|mjs|cjs|css|html|json)$/.test(entry)) acc.push(full)
  }
  return acc
}

/** 按函数名截取函数体（含花括号），用于静态断言重建路径。 */
function extractFunctionBody(src, name) {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const braceStart = src.indexOf('{', start)
  if (braceStart < 0) return ''
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(braceStart, i + 1)
    }
  }
  return ''
}

/** 按函数名截取「含签名」的完整函数源码（extractFunctionBody 从花括号开始，不能直接编译）。 */
function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const braceStart = src.indexOf('{', start)
  if (braceStart < 0) return ''
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

try {
  const outFile = join(work, 'updaterDecision.cjs')
  execFileSync(
    resolveEsbuildBin(root),
    [
      join(root, 'src/main/updaterDecision.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`
    ],
    { cwd: root, stdio: 'pipe' }
  )

  const {
    resolveLatestRelease,
    decideUpdateAvailability,
    parseLatestTagFromAtomXml,
    parseReleasesFromAtomXml,
    pickNewestZipAssetFromHtml,
    isNewer,
    getChannel,
    ZIP_ASSET_RE,
    WIN_NSIS_ASSET_RE,
    WIN_PORTABLE_ASSET_RE,
    getAssetRegex,
    isUpdaterPlatformSupported,
    isWindowsPortable,
    getWindowsPortableExecutablePath,
    resolveAssetKind,
    resolveWindowsFullUpdateTarget,
    isValidWindowsExecutable,
    buildWindowsNsisApplyScript,
    buildWindowsPortableSwapScript,
    buildNsisDirArg,
    isSafeNsisInstallDirArg,
    deriveFallbackRelease
  } = require(outFile)

  // --- 1. stable 通道远程 tag <= 本地版本时不请求 expanded_assets ---
  {
    let assetCalls = 0
    const latestEqual = await resolveLatestRelease({
      localVersion: '0.3.87',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        throw new Error('should not be called when stable tag == local')
      }
    })
    const decisionEqual = decideUpdateAvailability(latestEqual, '0.3.87')
    check(
      '1a stable tag == 本地版本时不发 expanded_assets 且判定 not-available',
      assetCalls === 0 &&
        latestEqual.version === '0.3.87' &&
        decisionEqual.kind === 'not-available' &&
        decisionEqual.reason === 'up-to-date',
      JSON.stringify({ assetCalls, latestEqual, decisionEqual })
    )

    const latestOlder = await resolveLatestRelease({
      localVersion: '0.3.88',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        return { status: 'failed', error: 'timeout' }
      }
    })
    const decisionOlder = decideUpdateAvailability(latestOlder, '0.3.88')
    check(
      '1b stable tag < 本地版本时不发 expanded_assets 且判定 not-available',
      assetCalls === 0 &&
        latestOlder.version === '0.3.87' &&
        decisionOlder.kind === 'not-available' &&
        decisionOlder.reason === 'up-to-date',
      JSON.stringify({ assetCalls, latestOlder, decisionOlder })
    )
  }

  // --- 2. fetchZipAssetName 抛错或返回 failed 时正确回退 tag 推导版本 ---
  {
    const logs = []
    const latestFromThrow = await resolveLatestRelease({
      localVersion: '0.3.86',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        throw new Error('release assets request timeout')
      },
      log: (m) => logs.push(m)
    })
    const decisionThrow = decideUpdateAvailability(latestFromThrow, '0.3.86')
    check(
      '2a stable 有新版且 expanded_assets 抛超时错时回退 tag 版本而不崩',
      latestFromThrow.version === '0.3.87' &&
        latestFromThrow.assetName === 'MIR-0.3.87-arm64-mac.zip' &&
        !latestFromThrow.pendingUpload &&
        decisionThrow.kind === 'update-available',
      JSON.stringify({ latestFromThrow, decisionThrow })
    )

    const latestDevFailed = await resolveLatestRelease({
      localVersion: '0.3.87-dev.0',
      arch: 'arm64',
      fetchLatestTag: async () => 'dev-0.3.87',
      fetchZipAsset: async () => ({ status: 'failed', error: 'ECONNRESET' })
    })
    const decisionDevFailed = decideUpdateAvailability(latestDevFailed, '0.3.87-dev.0')
    check(
      '2b dev 通道 expanded_assets 返回 failed 且本地已最新时回退 dev.0 并判定 not-available',
      latestDevFailed.version === '0.3.87-dev.0' &&
        latestDevFailed.assetName === 'MIR-Dev-0.3.87-dev.0-arm64-mac.zip' &&
        !latestDevFailed.pendingUpload &&
        decisionDevFailed.kind === 'not-available' &&
        decisionDevFailed.reason === 'up-to-date',
      JSON.stringify({ latestDevFailed, decisionDevFailed })
    )
  }

  // --- 3. fetchZipAssetName 返回 missing（CI 仍在上传资产）时不抛错 ---
  {
    const logs = []
    const latestMissing = await resolveLatestRelease({
      localVersion: '0.3.86',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => ({ status: 'missing' }),
      log: (m) => logs.push(m)
    })
    const decisionMissing = decideUpdateAvailability(latestMissing, '0.3.86')
    check(
      '3a stable 新 release 尚无 zip（CI 上传中）时返回 pendingUpload 且判定 not-available',
      latestMissing.pendingUpload === true &&
        decisionMissing.kind === 'not-available' &&
        decisionMissing.reason === 'pending-upload',
      JSON.stringify({ latestMissing, decisionMissing })
    )

    const pickedEmpty = pickNewestZipAssetFromHtml('<div>No zip uploaded yet</div>')
    check('3b expanded_assets HTML 无 zip 链接时 pickNewestZipAssetFromHtml 返回 null', pickedEmpty === null)
  }

  // --- 4. dev 通道同 base 不同 -dev.N 准确比较新版 ---
  {
    const html = `
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.0-arm64-mac.zip">old</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.2-arm64-mac.zip">new</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.1-arm64-mac.zip">mid</a>
    `
    const picked = pickNewestZipAssetFromHtml(html)
    check(
      '4a pickNewestZipAssetFromHtml 在多 dev zip 中选中最高 -dev.N',
      picked === 'MIR-Dev-0.3.87-dev.2-arm64-mac.zip',
      String(picked)
    )

    let assetCalls = 0
    const latestDevNewer = await resolveLatestRelease({
      localVersion: '0.3.87-dev.1',
      arch: 'arm64',
      fetchLatestTag: async () => 'dev-0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        return { status: 'found', assetName: picked }
      }
    })
    const decisionDevNewer = decideUpdateAvailability(latestDevNewer, '0.3.87-dev.1')
    check(
      '4b dev 通道同 base 版本会请求 expanded_assets 并准确识别 -dev.2 > -dev.1',
      assetCalls === 1 &&
        latestDevNewer.version === '0.3.87-dev.2' &&
        decisionDevNewer.kind === 'update-available',
      JSON.stringify({ assetCalls, latestDevNewer, decisionDevNewer })
    )

    const decisionDevSame = decideUpdateAvailability(latestDevNewer, '0.3.87-dev.2')
    check(
      '4c dev 通道同 -dev.2 判定 not-available',
      decisionDevSame.kind === 'not-available' && decisionDevSame.reason === 'up-to-date',
      JSON.stringify(decisionDevSame)
    )
  }

  // --- 5. 通道隔离 ---
  {
    const atomXml = `
      <feed>
        <entry>
          <id>tag:github.com,2008:Repository/123/dev-0.4.0</id>
          <link href="https://github.com/mir-forge/mir/releases/tag/dev-0.4.0" />
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/123/v0.3.87</id>
          <link href="https://github.com/mir-forge/mir/releases/tag/v0.3.87" />
        </entry>
      </feed>
    `
    const stableTag = parseLatestTagFromAtomXml(atomXml, 'stable')
    const devTag = parseLatestTagFromAtomXml(atomXml, 'dev')
    check(
      '5a Atom feed 按通道过滤 tag：stable 忽略更新的 dev-0.4.0，仅取 v0.3.87',
      stableTag === 'v0.3.87' && devTag === 'dev-0.4.0',
      JSON.stringify({ stableTag, devTag })
    )

    const crossStableToDev = decideUpdateAvailability(
      { tag: 'dev-0.4.0', version: '0.4.0-dev.0', assetName: 'MIR-Dev-0.4.0-dev.0-arm64-mac.zip' },
      '0.3.87'
    )
    const crossDevToStable = decideUpdateAvailability(
      { tag: 'v0.4.0', version: '0.4.0', assetName: 'MIR-0.4.0-arm64-mac.zip' },
      '0.3.87-dev.1'
    )
    check(
      '5b decideUpdateAvailability 强制隔离 stable <-> dev 不跨通道升级',
      crossStableToDev.kind === 'not-available' &&
        crossStableToDev.reason === 'channel-mismatch' &&
        crossDevToStable.kind === 'not-available' &&
        crossDevToStable.reason === 'channel-mismatch' &&
        getChannel('0.3.87') === 'stable' &&
        getChannel('0.3.87-dev.1') === 'dev' &&
        isNewer('0.4.0', '0.3.87'),
      JSON.stringify({ crossStableToDev, crossDevToStable })
    )
  }

  // --- 6. 多架构资产精确匹配与未就绪架构保护 ---
  {
    const multiArchHtml = `
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64</a>
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-arm64-mac.zip">arm64</a>
    `
    const pickedArm64 = pickNewestZipAssetFromHtml(multiArchHtml, 'arm64')
    const pickedX64 = pickNewestZipAssetFromHtml(multiArchHtml, 'x64')
    check(
      '6a 多架构 release 同时存在 x64 与 arm64 zip 时准确选中当前架构',
      pickedArm64 === 'MIR-0.3.88-arm64-mac.zip' && pickedX64 === 'MIR-0.3.88-x64-mac.zip',
      JSON.stringify({ pickedArm64, pickedX64 })
    )

    const x64OnlyHtml = `
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64 only</a>
    `
    const pickedMissingArm64 = pickNewestZipAssetFromHtml(x64OnlyHtml, 'arm64')
    check(
      '6b 目标架构 zip 尚未上传（仅有 x64）时 arm64 返回 null',
      pickedMissingArm64 === null,
      String(pickedMissingArm64)
    )

    let receivedArch = ''
    const latestPendingArm64 = await resolveLatestRelease({
      localVersion: '0.3.87',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.88',
      fetchZipAsset: async (_tag, arch) => {
        receivedArch = arch
        const best = pickNewestZipAssetFromHtml(x64OnlyHtml, arch)
        return best ? { status: 'found', assetName: best } : { status: 'missing' }
      }
    })
    const decisionPendingArm64 = decideUpdateAvailability(latestPendingArm64, '0.3.87')
    check(
      '6c resolveLatestRelease 透传 arch 且目标架构尚未上传时返回 pendingUpload -> not-available',
      receivedArch === 'arm64' &&
        latestPendingArm64.pendingUpload === true &&
        decisionPendingArm64.kind === 'not-available' &&
        decisionPendingArm64.reason === 'pending-upload',
      JSON.stringify({ receivedArch, latestPendingArm64, decisionPendingArm64 })
    )
  }

  // --- 7. RELEASES_URL 指向 Releases 列表页，且 macOS 应用菜单含「编辑」子菜单（原生 ⌘C/⌘V）与中英文化 ---
  {
    const updaterSrc = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    check(
      '7a RELEASES_URL 指向 /releases 列表页而非 /releases/latest',
      updaterSrc.includes('const RELEASES_URL = `https://github.com/${REPO}/releases`') &&
        !updaterSrc.includes('const RELEASES_URL = `https://github.com/${REPO}/releases/latest`')
    )

    const menuOutFile = join(work, 'appMenuTemplate.cjs')
    execFileSync(
      resolveEsbuildBin(root),
      [
        join(root, 'src/main/appMenuTemplate.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--outfile=${menuOutFile}`
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const {
      resolveMenuLanguage,
      formatUpdaterMenuState,
      buildMacAppMenuTemplate
    } = require(menuOutFile)

    check(
      '7b resolveMenuLanguage 默认 zh-CN，en 返回 en',
      resolveMenuLanguage(undefined) === 'zh-CN' &&
        resolveMenuLanguage({}) === 'zh-CN' &&
        resolveMenuLanguage({ language: 'zh-CN' }) === 'zh-CN' &&
        resolveMenuLanguage({ language: 'en' }) === 'en'
    )

    const zhUpdater = formatUpdaterMenuState(null, '0.3.90', 'zh-CN')
    const enUpdater = formatUpdaterMenuState(null, '0.3.90', 'en')
    const zhTemplate = buildMacAppMenuTemplate({
      appName: 'MIR',
      language: 'zh-CN',
      updaterLabel: zhUpdater.label,
      updaterEnabled: zhUpdater.enabled,
      onCheckForUpdates: () => {},
      onOpenHomepage: () => {},
      onRestart: () => {}
    })
    const enTemplate = buildMacAppMenuTemplate({
      appName: 'MIR',
      language: 'en',
      updaterLabel: enUpdater.label,
      updaterEnabled: enUpdater.enabled,
      onCheckForUpdates: () => {},
      onOpenHomepage: () => {},
      onRestart: () => {}
    })

    const zhSub = zhTemplate[0].submenu
    const enSub = enTemplate[0].submenu
    const forbiddenRoles = new Set(['services', 'hide', 'hideOthers', 'unhide'])
    check(
      '7c macOS 顶栏为「MIR 应用菜单 + 编辑菜单」两个顶层菜单，且无 services/hide 项',
      zhTemplate.length === 2 &&
        enTemplate.length === 2 &&
        zhTemplate.map((t) => t.label).join('|') === 'MIR|编辑' &&
        enTemplate.map((t) => t.label).join('|') === 'MIR|Edit' &&
        zhSub.every((item) => !forbiddenRoles.has(item.role)) &&
        enSub.every((item) => !forbiddenRoles.has(item.role)),
      JSON.stringify({
        zhTop: zhTemplate.map((t) => t.label),
        enTop: enTemplate.map((t) => t.label)
      })
    )

    check(
      '7d 中文模式全部为汉字标签，英文模式对应英文标签',
      zhSub.map((i) => i.type || i.label).join('|') ===
        '关于 MIR|separator|检查更新… (v0.3.90) ✓|打开主页…|separator|重启|退出 MIR' &&
        enSub.map((i) => i.type || i.label).join('|') ===
          'About MIR|separator|Check for Updates… (v0.3.90) ✓|Open Homepage…|separator|Restart|Quit MIR',
      JSON.stringify({
        zh: zhSub.map((i) => i.type || i.label),
        en: enSub.map((i) => i.type || i.label)
      })
    )

    const zhEdit = zhTemplate[1]
    const enEdit = enTemplate[1]
    const zhEditSub = zhEdit.submenu ?? []
    const enEditSub = enEdit.submenu ?? []
    const editRoleSeq = 'undo|redo|separator|cut|copy|paste|selectAll'
    check(
      '7e 编辑菜单含 undo/redo/cut/copy/paste/selectAll 六个原生 role（⌘C/⌘V 由 role key equivalent 提供），label 随语言切换且不写死 accelerator',
      zhEdit.id === 'edit' &&
        enEdit.id === 'edit' &&
        zhEditSub.map((i) => i.type || i.role).join('|') === editRoleSeq &&
        enEditSub.map((i) => i.type || i.role).join('|') === editRoleSeq &&
        zhEditSub.map((i) => i.type || i.label).join('|') ===
          '撤销|重做|separator|剪切|复制|粘贴|全选' &&
        enEditSub.map((i) => i.type || i.label).join('|') ===
          'Undo|Redo|separator|Cut|Copy|Paste|Select All' &&
        [...zhEditSub, ...enEditSub].every((i) => i.accelerator === undefined) &&
        !JSON.stringify([zhEditSub, enEditSub]).includes('accelerator'),
      JSON.stringify({
        zh: zhEditSub.map((i) => i.role || i.type),
        en: enEditSub.map((i) => i.role || i.type)
      })
    )

    const mainIndexSrc = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    check(
      '7f src/main/index.ts 已移除 before-input-event 中的 handleMacEditShortcut 强制拦截',
      !mainIndexSrc.includes('handleMacEditShortcut')
    )

    const appMenuSrc = readFileSync(join(root, 'src/main/appMenu.ts'), 'utf8')
    // B 块（Windows 菜单）：非 darwin 菜单从 appMenu.ts 里的内联模板搬到了
    // appMenuTemplate.ts 的 buildDesktopAppMenuTemplate（多了「帮助」子菜单），
    // 但 role: editMenu 必须仍在（Windows/Linux 的复制粘贴靠它）。
    const appMenuTemplateSrc = readFileSync(join(root, 'src/main/appMenuTemplate.ts'), 'utf8')
    const desktopTemplateBody = extractFunctionBody(appMenuTemplateSrc, 'buildDesktopAppMenuTemplate')
    check(
      '7g 非 darwin 菜单仍含 role: editMenu（Windows/Linux 复制粘贴不回归）',
      desktopTemplateBody.includes("{ role: 'editMenu' }") &&
        extractFunctionBody(appMenuSrc, 'buildAppMenu').includes('buildDesktopAppMenuTemplate(')
    )

    const buildAppMenuBody = extractFunctionBody(appMenuSrc, 'buildAppMenu')
    check(
      '7h 初始构建与重建（setupMenu / refreshAppMenu / updateMenuForState → buildAppMenu）按平台走对应模板（mac: buildMacAppMenuTemplate / 其他: buildDesktopAppMenuTemplate），语言或更新状态变化后编辑菜单不丢失',
      buildAppMenuBody.includes('buildMacAppMenuTemplate(') &&
        buildAppMenuBody.includes('buildDesktopAppMenuTemplate(') &&
        extractFunctionBody(appMenuSrc, 'setupMenu').includes('buildAppMenu()') &&
        extractFunctionBody(appMenuSrc, 'refreshAppMenu').includes('buildAppMenu()') &&
        extractFunctionBody(appMenuSrc, 'updateMenuForState').includes('buildAppMenu()'),
      JSON.stringify({
        templateCall: buildAppMenuBody.includes('buildMacAppMenuTemplate('),
        desktopTemplateCall: buildAppMenuBody.includes('buildDesktopAppMenuTemplate('),
        setup: extractFunctionBody(appMenuSrc, 'setupMenu').includes('buildAppMenu()'),
        refresh: extractFunctionBody(appMenuSrc, 'refreshAppMenu').includes('buildAppMenu()'),
        update: extractFunctionBody(appMenuSrc, 'updateMenuForState').includes('buildAppMenu()')
      })
    )

    const webviewPreloadSrc = readFileSync(join(root, 'src/preload/webview.ts'), 'utf8')
    const leftoverNeedles = [
      'mac-edit-action',
      'resolveMacEditFallbackAction',
      'MacEditAction',
      'macEditShortcut',
      'editAction'
    ]
    const leftovers = []
    for (const file of walkSourceFiles(join(root, 'src'))) {
      const text = readFileSync(file, 'utf8')
      for (const needle of leftoverNeedles) {
        if (text.includes(needle)) leftovers.push(`${file.slice(root.length + 1)}:${needle}`)
      }
    }
    check(
      '7i 失效的 macOS JS 编辑兜底整链已彻底移除（macEditShortcut 模块 / IPC / preload 桥 / keydown 监听）',
      !existsSync(join(root, 'src/shared/macEditShortcut.ts')) &&
        !webviewPreloadSrc.includes("'keydown'") &&
        leftovers.length === 0,
      leftovers.join(', ') || 'found macEditShortcut.ts or keydown listener'
    )

    check(
      '7j webview 右键菜单仍保留可编辑区的 cut/copy/paste/selectAll 原生 role 项（原生 role 路径不回归）',
      [
        "{ role: 'cut', label: '剪切', enabled: params.editFlags.canCut }",
        "{ role: 'copy', label: '复制', enabled: params.editFlags.canCopy }",
        "{ role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste }",
        "{ role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll }"
      ].every((s) => mainIndexSrc.includes(s))
    )

    const zhHomeItem = zhSub.find((i) => i.id === 'open-homepage')
    const enHomeItem = enSub.find((i) => i.id === 'open-homepage')
    check(
      '7k 应用菜单「打开主页…」项带 id=open-homepage，点击走 openHomepage() 打开 https://mir-forge.github.io（RELEASES_URL 仍保留给更新器 / mir_updater open_releases）',
      zhHomeItem?.label === '打开主页…' &&
        enHomeItem?.label === 'Open Homepage…' &&
        typeof zhHomeItem?.click === 'function' &&
        !zhSub.some((i) => i.label === '打开下载页面…') &&
        updaterSrc.includes("const HOMEPAGE_URL = 'https://mir-forge.github.io'") &&
        updaterSrc.includes('export function openHomepage(): void {\n  void shell.openExternal(HOMEPAGE_URL)\n}') &&
        updaterSrc.includes('export function openReleasesPage(): void {\n  void shell.openExternal(RELEASES_URL)\n}') &&
        /onOpenHomepage:\s*\(\)\s*=>\s*\{\s*openHomepage\(\)/.test(appMenuSrc) &&
        !appMenuSrc.includes('openReleasesPage'),
      JSON.stringify({
        zhLabel: zhHomeItem?.label,
        enLabel: enHomeItem?.label,
        hasHomepageConst: updaterSrc.includes("const HOMEPAGE_URL = 'https://mir-forge.github.io'"),
        appMenuWired: /onOpenHomepage:\s*\(\)\s*=>\s*\{\s*openHomepage\(\)/.test(appMenuSrc)
      })
    )
  }

  // --- 8. mir_updater list_releases 改走 releases.atom（不再打 GitHub REST API） + owner 收口 ---
  {
    const atomFeed = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:github.com,2008:Repository/600000001/v0.3.164</id>
          <updated>2026-12-21T10:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/v0.3.164"/>
          <title>v0.3.164</title>
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/600000001/dev-0.3.164</id>
          <updated>2026-12-20T09:30:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/dev-0.3.164"/>
          <title>MIR Dev 0.3.164</title>
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/600000001/v0.3.163</id>
          <updated>2026-12-19T08:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/v0.3.163"/>
          <title>v0.3.163</title>
        </entry>
      </feed>`
    const parsedReleases = parseReleasesFromAtomXml(atomFeed)
    check(
      '8a parseReleasesFromAtomXml 按 feed 原序解析出 tag/name/channel/publishedAt/url',
      parsedReleases.length === 3 &&
        parsedReleases[0].tag === 'v0.3.164' &&
        parsedReleases[0].channel === 'release' &&
        parsedReleases[0].name === 'v0.3.164' &&
        parsedReleases[0].publishedAt === '2026-12-21T10:00:00Z' &&
        parsedReleases[0].url === 'https://github.com/mir-forge/mir/releases/tag/v0.3.164' &&
        parsedReleases[1].tag === 'dev-0.3.164' &&
        parsedReleases[1].channel === 'dev' &&
        parsedReleases[1].name === 'MIR Dev 0.3.164' &&
        parsedReleases[2].tag === 'v0.3.163',
      JSON.stringify(parsedReleases)
    )
    const limitedReleases = parseReleasesFromAtomXml(atomFeed, 2)
    check(
      '8b parseReleasesFromAtomXml 支持 limit 截断（list_releases 取 10 条）',
      limitedReleases.length === 2 && limitedReleases[1].tag === 'dev-0.3.164',
      JSON.stringify(limitedReleases.map((r) => r.tag))
    )

    const bridgeSrc = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
    const updaterSrcForList = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    const listBody = extractFunctionBody(updaterSrcForList, 'listReleasesFromAtom')
    check(
      '8c list_releases 改走 releases.atom（bridge 已无 api.github.com）+ 5 分钟内存缓存',
      !bridgeSrc.includes('api.github.com') &&
        bridgeSrc.includes('listReleasesFromAtom(10)') &&
        listBody.includes("fetchRepoText('releases.atom'") &&
        listBody.includes('RELEASES_LIST_CACHE_TTL_MS') &&
        /RELEASES_LIST_CACHE_TTL_MS = 5 \* 60 \* 1000/.test(updaterSrcForList),
      JSON.stringify({
        bridgeHasApi: bridgeSrc.includes('api.github.com'),
        bridgeCallsList: bridgeSrc.includes('listReleasesFromAtom(10)'),
        listBody: listBody.slice(0, 120)
      })
    )
    check(
      '8d updater REPO 已收口到 mir-forge/mir，元数据请求主源失败时用 lihaiyang/mir 兜底一次（下载类 URL 仍用主 REPO）',
      updaterSrcForList.includes("const REPO = 'mir-forge/mir'") &&
        updaterSrcForList.includes("const FALLBACK_REPO = 'lihaiyang/mir'") &&
        extractFunctionBody(updaterSrcForList, 'fetchRepoText').includes(
          'https://github.com/${FALLBACK_REPO}/${repoPath}'
        ) &&
        extractFunctionBody(updaterSrcForList, 'fetchLatestTagFromAtom').includes(
          "fetchRepoText('releases.atom'"
        ) &&
        extractFunctionBody(updaterSrcForList, 'fetchZipAssetName').includes('fetchRepoText(') &&
        !updaterSrcForList.includes('${FALLBACK_REPO}/releases/download'),
      JSON.stringify({
        repo: updaterSrcForList.includes("const REPO = 'mir-forge/mir'"),
        fallback: updaterSrcForList.includes("const FALLBACK_REPO = 'lihaiyang/mir'")
      })
    )
  }

  // --- 9. 市场源 owner 收口：旧 mir-market raw URL 命中 LEGACY 后被改写为新默认源 ---
  {
    const marketDir = join(work, 'market-stub')
    mkdirSync(join(marketDir, 'node_modules/electron'), { recursive: true })
    mkdirSync(join(marketDir, 'node_modules/electron-store'), { recursive: true })
    // electron 用万能 Proxy 充数（pluginMarket 顶层不会真调它）；electron-store 内存实现并预置旧 URL。
    writeFileSync(
      join(marketDir, 'node_modules/electron/index.js'),
      [
        'const handler = {',
        '  get(_t, prop) {',
        "    if (prop === '__esModule') return true",
        "    if (prop === 'default') return proxy",
        '    return proxy',
        '  },',
        '  apply() { return proxy }',
        '}',
        "const proxy = new Proxy(function () {}, handler)",
        'module.exports = proxy'
      ].join('\n')
    )
    writeFileSync(
      join(marketDir, 'node_modules/electron-store/index.js'),
      [
        'const data = {',
        '  pluginMarketSources: [',
        '    {',
        "      id: 'official-default',",
        "      name: 'MIR Official Market',",
        "      url: 'https://raw.githubusercontent.com/lihaiyang/mir-market/main/market.json'",
        '    }',
        '  ]',
        '}',
        'class Store {',
        '  get(k) { return data[k] }',
        '  set(k, v) { data[k] = v }',
        '}',
        'module.exports = Store',
        'module.exports.__data = data'
      ].join('\n')
    )
    const marketOut = join(marketDir, 'pluginMarket.cjs')
    execFileSync(
      resolveEsbuildBin(root),
      [
        join(root, 'src/main/pluginMarket.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--alias:@shared=${join(root, 'src/shared')}`,
        '--external:electron',
        '--external:electron-store',
        `--outfile=${marketOut}`
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const market = require(marketOut)
    const legacyMarketUrl = 'https://raw.githubusercontent.com/lihaiyang/mir-market/main/market.json'
    const newMarketUrl = 'https://raw.githubusercontent.com/mir-forge/mir-market/main/market.json'
    const migratedSources = market.getMarketSources()
    const storeStub = require(join(marketDir, 'node_modules/electron-store/index.js'))
    check(
      '9a 旧 mir-market raw URL 命中 LEGACY_DEFAULT_MARKET_URLS 后被改写为新的 DEFAULT_MARKET_URL',
      market.DEFAULT_MARKET_URL === newMarketUrl &&
        market.LEGACY_DEFAULT_MARKET_URLS.has(legacyMarketUrl) &&
        migratedSources.length === 1 &&
        migratedSources[0].url === newMarketUrl,
      JSON.stringify({ def: market.DEFAULT_MARKET_URL, migratedSources })
    )
    check(
      '9b 改写后的市场源已落盘回 store（无需用户手动改设置）',
      storeStub.__data.pluginMarketSources[0].url === newMarketUrl,
      JSON.stringify(storeStub.__data.pluginMarketSources)
    )
  }

  // --- 10. delta 下载链路 3xx 跟随（resolveDownloadUrl 多跳 / downloadRangeViaHttps 递归） ---
  {
    const redirectSrc = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    const bodies = {
      resolveHttpsRedirectUrl: extractFunctionSource(redirectSrc, 'resolveHttpsRedirectUrl'),
      isRedirectStatus: extractFunctionSource(redirectSrc, 'isRedirectStatus'),
      resolveDownloadUrl: extractFunctionSource(redirectSrc, 'resolveDownloadUrl'),
      downloadRangeViaHttps: extractFunctionSource(redirectSrc, 'downloadRangeViaHttps')
    }
    const missingBodies = Object.keys(bodies).filter((k) => !bodies[k])
    check(
      '10a updater.ts 四个跳转相关函数均可抽取（便于行为级回归）',
      missingBodies.length === 0,
      missingBodies.join(',')
    )
    if (missingBodies.length === 0) {
      const stubPath = join(work, 'httpsStub.js')
      writeFileSync(
        stubPath,
        [
          "// Fake https module: replays a scripted response list for https.get.",
          "const { EventEmitter } = require('node:events')",
          'function setScript(list) {',
          '  globalThis.__httpsStubState = { script: list.slice(), calls: [] }',
          '}',
          'function get(url, optsOrCb, maybeCb) {',
          '  const s = globalThis.__httpsStubState || { script: [], calls: [] }',
          "  const opts = typeof optsOrCb === 'function' ? {} : (optsOrCb || {})",
          "  const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb",
          '  const idx = s.calls.length',
          '  s.calls.push({ url, headers: opts.headers || {} })',
          '  const spec = s.script[idx] || { status: 500 }',
          '  const req = new EventEmitter()',
          '  req.setTimeout = () => req',
          "  req.destroy = (err) => { if (err) req.emit('error', err) }",
          '  process.nextTick(() => {',
          '    const res = new EventEmitter()',
          '    res.statusCode = spec.status',
          '    res.headers = spec.headers || {}',
          '    res.resume = () => {}',
          '    if (spec.body) {',
          '      process.nextTick(() => {',
          "        res.emit('data', Buffer.from(spec.body))",
          "        res.emit('end')",
          '      })',
          '    }',
          '    cb(res)',
          '  })',
          '  return req',
          '}',
          'module.exports = { get, setScript }'
        ].join('\n')
      )
      const genPath = join(work, 'redirectGen.ts')
      writeFileSync(
        genPath,
        [
          "import * as https from 'https'",
          "const UA = 'updater-selftest'",
          'const rangeAgent = undefined as unknown as https.Agent',
          bodies.resolveHttpsRedirectUrl,
          bodies.isRedirectStatus,
          bodies.resolveDownloadUrl,
          bodies.downloadRangeViaHttps,
          'module.exports = { resolveDownloadUrl, downloadRangeViaHttps }',
          ''
        ].join('\n')
      )
      const genOut = join(work, 'redirectGen.cjs')
      execFileSync(
        resolveEsbuildBin(root),
        [
          genPath,
          '--bundle',
          '--platform=node',
          '--format=cjs',
          `--alias:https=${stubPath}`,
          `--outfile=${genOut}`
        ],
        { cwd: root, stdio: 'pipe' }
      )
      const { resolveDownloadUrl, downloadRangeViaHttps } = require(genOut)
      const httpsStub = require(stubPath)

      httpsStub.setScript([
        { status: 301, headers: { location: 'https://github.com/mir-forge/mir/releases/download/v1/a.zip' } },
        { status: 302, headers: { location: '/cdn/final.zip' } },
        { status: 200 }
      ])
      const finalUrl = await resolveDownloadUrl('https://github.com/mir-forge/mir/releases/download/v1/a.zip')
      const resolveCalls = globalThis.__httpsStubState.calls.map((c) => c.url)
      check(
        '10b resolveDownloadUrl 循环跟随 3xx（含相对 Location 解析）直到 200',
        finalUrl === 'https://github.com/cdn/final.zip' && resolveCalls.length === 3,
        JSON.stringify({ finalUrl, resolveCalls })
      )

      httpsStub.setScript([
        { status: 302, headers: { location: 'https://cdn.example.com/x.zip' } },
        { status: 206, body: 'abcd' }
      ])
      const rangeBuf = await downloadRangeViaHttps(
        'https://github.com/mir-forge/mir/releases/download/v1/a.zip',
        0,
        4
      )
      const rangeCalls = globalThis.__httpsStubState.calls
      check(
        '10c downloadRangeViaHttps 遇到 302 递归跟随，Range 头与 body 保持不变',
        rangeBuf.toString() === 'abcd' &&
          rangeCalls.length === 2 &&
          rangeCalls[1].url === 'https://cdn.example.com/x.zip' &&
          rangeCalls[1].headers.Range === 'bytes=0-3',
        JSON.stringify({ body: rangeBuf.toString(), rangeCalls })
      )

      httpsStub.setScript([
        { status: 301, headers: { location: 'https://a.example/1' } },
        { status: 301, headers: { location: 'https://a.example/2' } },
        { status: 301, headers: { location: 'https://a.example/3' } },
        { status: 301, headers: { location: 'https://a.example/4' } },
        { status: 301, headers: { location: 'https://a.example/5' } },
        { status: 301, headers: { location: 'https://a.example/6' } }
      ])
      let loopErr = ''
      try {
        await downloadRangeViaHttps('https://github.com/mir-forge/mir/releases/download/v1/a.zip', 0, 4)
      } catch (err) {
        loopErr = err instanceof Error ? err.message : String(err)
      }
      check('10d 重定向超过 5 跳时拒绝（too many redirects）', loopErr === 'too many redirects', loopErr)

      httpsStub.setScript([{ status: 302, headers: { location: 'http://evil.example/x.zip' } }])
      let protoErr = ''
      try {
        await downloadRangeViaHttps('https://github.com/mir-forge/mir/releases/download/v1/a.zip', 0, 4)
      } catch (err) {
        protoErr = err instanceof Error ? err.message : String(err)
      }
      check(
        '10e 非 https 重定向被拒绝（refusing non-https redirect）',
        protoErr.includes('refusing non-https redirect'),
        protoErr
      )
    }
  }

  // --- 11. Windows 自动更新（资产识别 / portable 判定 / 平台分支 / 全量替换脚本） ---
  {
    // 11a 三种资产正则（stable 与 dev 前缀、dev.N 版本号都认）
    check(
      '11a-1 ZIP_ASSET_RE / WIN_NSIS_ASSET_RE / WIN_PORTABLE_ASSET_RE 覆盖 stable + dev 命名',
      ZIP_ASSET_RE.test('MIR-0.3.183-arm64-mac.zip') &&
        ZIP_ASSET_RE.test('MIR-Dev-0.3.183-dev.0-arm64-mac.zip') &&
        WIN_NSIS_ASSET_RE.test('MIR-Setup-0.3.183-win-x64.exe') &&
        WIN_NSIS_ASSET_RE.test('MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe') &&
        WIN_PORTABLE_ASSET_RE.test('MIR-0.3.183-win-x64-portable.exe') &&
        WIN_PORTABLE_ASSET_RE.test('MIR-Dev-0.3.183-dev.0-win-x64-portable.exe') &&
        !WIN_NSIS_ASSET_RE.test('MIR-Dev-0.3.183-dev.0-win-x64-portable.exe') &&
        !WIN_PORTABLE_ASSET_RE.test('MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe') &&
        !WIN_NSIS_ASSET_RE.test('MIR-0.3.183-arm64-mac.zip'),
      'source regex mismatch'
    )
    const nsisName = WIN_NSIS_ASSET_RE.exec('MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe')
    const portableName = WIN_PORTABLE_ASSET_RE.exec('MIR-Dev-0.3.183-dev.0-win-x64-portable.exe')
    check(
      '11a-2 Windows 正则捕获组为 [版本, 架构]',
      nsisName?.[1] === '0.3.183-dev.0' &&
        nsisName?.[2] === 'x64' &&
        portableName?.[1] === '0.3.183-dev.0' &&
        portableName?.[2] === 'x64',
      JSON.stringify({ nsisName: nsisName?.slice(1), portableName: portableName?.slice(1) })
    )
    const pkgForAsset = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const expectNsis = String(pkgForAsset.build?.nsis?.artifactName || '')
      .replace(/\$\{version\}/g, '0.3.183-dev.0')
      .replace(/\$\{arch\}/g, 'x64')
      .replace(/\$\{ext\}/g, 'exe')
    const expectPortable = String(pkgForAsset.build?.portable?.artifactName || '')
      .replace(/\$\{version\}/g, '0.3.183-dev.0')
      .replace(/\$\{arch\}/g, 'x64')
      .replace(/\$\{ext\}/g, 'exe')
    check(
      '11a-3 正则与 package.json 的 nsis/portable artifactName 实际展开结果一致',
      !!expectNsis &&
        WIN_NSIS_ASSET_RE.test(expectNsis) &&
        !!expectPortable &&
        WIN_PORTABLE_ASSET_RE.test(expectPortable),
      JSON.stringify({ expectNsis, expectPortable })
    )

    // 11b 同一 Release 同时含 mac zip / NSIS / portable 时按平台+形态选择正确资产
    const mixedHtml = `
      <a href="/mir-forge/mir/releases/download/dev-0.3.183/MIR-Dev-0.3.183-dev.0-arm64-mac.zip">mac</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.183/MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe">nsis</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.183/MIR-Dev-0.3.183-dev.0-win-x64-portable.exe">portable</a>
    `
    check(
      '11b-1 混合资产页面按 assetKind 精确选出 mac-zip / win-nsis / win-portable',
      pickNewestZipAssetFromHtml(mixedHtml, 'arm64', 'mac-zip') === 'MIR-Dev-0.3.183-dev.0-arm64-mac.zip' &&
        pickNewestZipAssetFromHtml(mixedHtml, 'x64', 'win-nsis') === 'MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe' &&
        pickNewestZipAssetFromHtml(mixedHtml, 'x64', 'win-portable') ===
          'MIR-Dev-0.3.183-dev.0-win-x64-portable.exe',
      JSON.stringify({
        mac: pickNewestZipAssetFromHtml(mixedHtml, 'arm64', 'mac-zip'),
        nsis: pickNewestZipAssetFromHtml(mixedHtml, 'x64', 'win-nsis'),
        portable: pickNewestZipAssetFromHtml(mixedHtml, 'x64', 'win-portable')
      })
    )
    check(
      '11b-2 只有 mac zip 时 Windows 两种形态都返回 null（不误拿 mac 包）',
      pickNewestZipAssetFromHtml(mixedHtml, 'x64', 'win-nsis') !== null &&
        pickNewestZipAssetFromHtml(
          '<a href="/mir-forge/mir/releases/download/v0.3.183/MIR-0.3.183-arm64-mac.zip">mac</a>',
          'x64',
          'win-nsis'
        ) === null &&
        pickNewestZipAssetFromHtml(
          '<a href="/mir-forge/mir/releases/download/v0.3.183/MIR-0.3.183-arm64-mac.zip">mac</a>',
          'x64',
          'win-portable'
        ) === null
    )
    check(
      '11b-3 getAssetRegex / resolveAssetKind 平台选择（darwin→mac-zip，win32→nsis/portable）',
      getAssetRegex('mac-zip') === ZIP_ASSET_RE &&
        getAssetRegex('win-nsis') === WIN_NSIS_ASSET_RE &&
        getAssetRegex('win-portable') === WIN_PORTABLE_ASSET_RE &&
        resolveAssetKind('darwin', false) === 'mac-zip' &&
        resolveAssetKind('darwin', true) === 'mac-zip' &&
        resolveAssetKind('win32', false) === 'win-nsis' &&
        resolveAssetKind('win32', true) === 'win-portable' &&
        resolveAssetKind('linux', false) === 'mac-zip'
    )
    check(
      '11b-4 deriveFallbackRelease 按 assetKind 生成 NSIS / portable / mac 资产名（stable + dev）',
      deriveFallbackRelease('v0.3.184', 'stable', 'x64', 'win-nsis').assetName ===
        'MIR-Setup-0.3.184-win-x64.exe' &&
        deriveFallbackRelease('v0.3.184', 'stable', 'x64', 'win-portable').assetName ===
          'MIR-0.3.184-win-x64-portable.exe' &&
        deriveFallbackRelease('dev-0.3.184', 'dev', 'x64', 'win-nsis').assetName ===
          'MIR-Dev-Setup-0.3.184-dev.0-win-x64.exe' &&
        deriveFallbackRelease('dev-0.3.184', 'dev', 'x64', 'win-portable').assetName ===
          'MIR-Dev-0.3.184-dev.0-win-x64-portable.exe' &&
        deriveFallbackRelease('v0.3.184', 'stable', 'arm64').assetName === 'MIR-0.3.184-arm64-mac.zip',
      JSON.stringify([
        deriveFallbackRelease('v0.3.184', 'stable', 'x64', 'win-nsis').assetName,
        deriveFallbackRelease('dev-0.3.184', 'dev', 'x64', 'win-portable').assetName
      ])
    )

    // 11c resolveLatestRelease 透传 platform/portable，Windows 可拿到 exe 版本
    {
      let receivedKind = ''
      const latestWin = await resolveLatestRelease({
        localVersion: '0.3.182-dev.0',
        arch: 'x64',
        platform: 'win32',
        portable: false,
        fetchLatestTag: async () => 'dev-0.3.183',
        fetchZipAsset: async (_tag, _arch, assetKind) => {
          receivedKind = assetKind
          const best = pickNewestZipAssetFromHtml(mixedHtml, 'x64', assetKind)
          return best ? { status: 'found', assetName: best } : { status: 'missing' }
        }
      })
      const decisionWin = decideUpdateAvailability(latestWin, '0.3.182-dev.0')
      check(
        '11c-1 Windows NSIS 形态：resolveLatestRelease 传 assetKind=win-nsis 并解析出 exe 版本',
        receivedKind === 'win-nsis' &&
          latestWin.version === '0.3.183-dev.0' &&
          latestWin.assetName === 'MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe' &&
          decisionWin.kind === 'update-available',
        JSON.stringify({ receivedKind, latestWin, decisionWin })
      )

      let portableKind = ''
      const latestPortable = await resolveLatestRelease({
        localVersion: '0.3.182-dev.0',
        arch: 'x64',
        platform: 'win32',
        portable: true,
        fetchLatestTag: async () => 'dev-0.3.183',
        fetchZipAsset: async (_tag, _arch, assetKind) => {
          portableKind = assetKind
          const best = pickNewestZipAssetFromHtml(mixedHtml, 'x64', assetKind)
          return best ? { status: 'found', assetName: best } : { status: 'missing' }
        }
      })
      check(
        '11c-2 Windows portable 形态：assetKind=win-portable 拿到 portable exe',
        portableKind === 'win-portable' &&
          latestPortable.assetName === 'MIR-Dev-0.3.183-dev.0-win-x64-portable.exe',
        JSON.stringify({ portableKind, latestPortable })
      )

      let macKind = ''
      const latestMac = await resolveLatestRelease({
        localVersion: '0.3.182',
        arch: 'arm64',
        fetchLatestTag: async () => 'v0.3.183',
        fetchZipAsset: async (_tag, _arch, assetKind) => {
          macKind = assetKind
          const best = pickNewestZipAssetFromHtml(mixedHtml, 'arm64', assetKind)
          return best ? { status: 'found', assetName: best } : { status: 'missing' }
        }
      })
      check(
        '11c-3 macOS（缺省 platform）仍走 mac-zip，零回归',
        macKind === 'mac-zip' && latestMac.assetName === 'MIR-Dev-0.3.183-dev.0-arm64-mac.zip',
        JSON.stringify({ macKind, latestMac })
      )
    }

    // 11d portable 形态判定（真实路径在 PORTABLE_EXECUTABLE_FILE，NSIS 安装版没有该变量）
    check(
      '11d-1 isWindowsPortable / getWindowsPortableExecutablePath 读 PORTABLE_EXECUTABLE_FILE',
      isWindowsPortable({ PORTABLE_EXECUTABLE_FILE: 'C:\\Tools\\MIR-Dev-0.3.183-win-x64-portable.exe' }) === true &&
        isWindowsPortable({}) === false &&
        isWindowsPortable({ PORTABLE_EXECUTABLE_FILE: '   ' }) === false &&
        getWindowsPortableExecutablePath({
          PORTABLE_EXECUTABLE_FILE: 'C:\\Tools\\MIR-Dev.exe'
        }) === 'C:\\Tools\\MIR-Dev.exe' &&
        getWindowsPortableExecutablePath({}) === null
    )
    check(
      '11d-2 resolveWindowsFullUpdateTarget：portable 用 PORTABLE_EXECUTABLE_FILE，NSIS 用 app.getPath(exe)',
      JSON.stringify(
        resolveWindowsFullUpdateTarget({
          portable: true,
          portableExePath: 'D:\\portable\\MIR-Dev.exe',
          installedExePath: 'C:\\Users\\x\\AppData\\Local\\Temp\\mir-tmp\\MIR Dev.exe'
        })
      ) === JSON.stringify({ mode: 'win-portable', exePath: 'D:\\portable\\MIR-Dev.exe' }) &&
        JSON.stringify(
          resolveWindowsFullUpdateTarget({
            portable: false,
            portableExePath: null,
            installedExePath: 'C:\\Users\\x\\AppData\\Local\\Programs\\mir-dev\\MIR Dev.exe'
          })
        ) ===
          JSON.stringify({
            mode: 'win-nsis',
            exePath: 'C:\\Users\\x\\AppData\\Local\\Programs\\mir-dev\\MIR Dev.exe'
          }) &&
        resolveWindowsFullUpdateTarget({ portable: true, portableExePath: null, installedExePath: 'x' }) === null &&
        resolveWindowsFullUpdateTarget({ portable: false, portableExePath: null, installedExePath: '' }) === null
    )
    check(
      '11d-3 isValidWindowsExecutable 要求 ≥1KB 且 PE 头 MZ',
      isValidWindowsExecutable(Uint8Array.from([0x4d, 0x5a]), 4096) === true &&
        isValidWindowsExecutable(Uint8Array.from([0x3c, 0x68]), 4096) === false &&
        isValidWindowsExecutable(Uint8Array.from([0x4d, 0x5a]), 100) === false &&
        isValidWindowsExecutable(Uint8Array.from([0x4d]), 4096) === false
    )

    // 11e 平台分支：早退只对非 darwin/win32 生效（linux 保持早退），win32 放开
    check(
      '11e-1 isUpdaterPlatformSupported：darwin/win32 为 true，linux 为 false',
      isUpdaterPlatformSupported('darwin') === true &&
        isUpdaterPlatformSupported('win32') === true &&
        isUpdaterPlatformSupported('linux') === false
    )
    const updaterSrcWin = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    check(
      '11e-2 updater.ts 五处入口早退已改为 isUpdaterPlatformSupported()，无残留 process.platform !== darwin',
      !updaterSrcWin.includes("process.platform !== 'darwin'") &&
        (updaterSrcWin.match(/if \(!isUpdaterPlatformSupported\(\)\) return/g) || []).length === 5,
      JSON.stringify({
        leftover: updaterSrcWin.includes("process.platform !== 'darwin'"),
        guards: (updaterSrcWin.match(/if \(!isUpdaterPlatformSupported\(\)\) return/g) || []).length
      })
    )
    check(
      '11e-3 checkForUpdate 在 win32 走 prepareWindowsFullUpdate（热更分支之后、.app 校验之前）',
      (() => {
        const idxHot = updaterSrcWin.indexOf('const hotOk = await tryHotUpdate(')
        const idxWin = updaterSrcWin.indexOf("if (process.platform === 'win32') {")
        const idxTrans = updaterSrcWin.indexOf('if (isTranslocated()) {')
        return idxHot > 0 && idxWin > idxHot && idxTrans > idxWin &&
          updaterSrcWin.includes('await prepareWindowsFullUpdate(latest, remoteVersion)')
      })()
    )
    const indexSrcWin = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    check(
      '11e-4 before-quit 在 darwin/win32 都自动应用待安装更新（其它平台仍早退）',
      indexSrcWin.includes("if (process.platform !== 'darwin' && process.platform !== 'win32') return")
    )

    // 11f NSIS / portable 外部替换脚本内容（静默参数依据 electron-builder 模板）
    const nsisScript = buildWindowsNsisApplyScript()
    const portableScript = buildWindowsPortableSwapScript()
    check(
      '11f-1 NSIS 脚本：等旧 PID → 静默安装 /S --updated，安装目录经白名单校验后以 %MIR_UPDATE_NSIS_DIRARG% 作为最后一参',
      nsisScript.includes('tasklist /FI "PID eq %MIR_UPDATE_OLD_PID%"') &&
        nsisScript.includes('"%MIR_UPDATE_SETUP%" /S --updated %FORCE% %MIR_UPDATE_NSIS_DIRARG% >>"%MIR_UPDATE_LOG%" 2>&1') &&
        nsisScript.includes('set "FORCE=--force-run"') &&
        /%MIR_UPDATE_NSIS_DIRARG%\s*>>/.test(nsisScript) &&
        !nsisScript.includes('/D=%MIR_UPDATE_INSTALL_DIR%'),
      nsisScript.split('\r\n').slice(-4).join(' | ')
    )
    check(
      '11f-2 portable 脚本：等旧 PID → move /Y 覆盖（失败重试）→ 可选 start 重启',
      portableScript.includes('tasklist /FI "PID eq %MIR_UPDATE_OLD_PID%"') &&
        portableScript.includes('move /Y "%MIR_UPDATE_NEW%" "%MIR_UPDATE_TARGET%"') &&
        portableScript.includes('if %TRY% GEQ 60 goto failed') &&
        portableScript.includes('start "" "%MIR_UPDATE_TARGET%"'),
      portableScript.split('\r\n').slice(-6).join(' | ')
    )
    check(
      '11f-3 两个脚本都带日志开关（缺 MIR_UPDATE_LOG 直接退出）与旧 PID 等待上限',
      nsisScript.includes('if "%MIR_UPDATE_LOG%"=="" exit /b 1') &&
        portableScript.includes('if "%MIR_UPDATE_LOG%"=="" exit /b 1') &&
        nsisScript.includes('if %WAIT% GEQ 120 goto oldgone') &&
        portableScript.includes('if %WAIT% GEQ 120 goto oldgone')
    )
    check(
      '11f-4 updater.ts 用 cmd.exe /d /c 启动 detached 脚本，参数全走环境变量（避免引号转义）',
      updaterSrcWin.includes("spawn('cmd.exe', ['/d', '/c', scriptPath]") &&
        updaterSrcWin.includes('MIR_UPDATE_OLD_PID: String(process.pid)') &&
        updaterSrcWin.includes('MIR_UPDATE_RELAUNCH: relaunch ?') &&
        updaterSrcWin.includes('windowsHide: true')
    )
    check(
      '11g build-hot-bundle.mjs 的 CLI 入口判据已改为 pathToFileURL（Windows 不再恒 false）',
      readFileSync(join(root, 'scripts/build-hot-bundle.mjs'), 'utf8').includes(
        'import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href'
      ) &&
        !readFileSync(join(root, 'scripts/build-hot-bundle.mjs'), 'utf8').includes('`file://${process.argv[1]}`')
    )
    check(
      '11h UpdaterMode 增加 full-nsis / full-portable（UI 仍可识别）',
      readFileSync(join(root, 'src/shared/hotUpdate.ts'), 'utf8').includes("'full-nsis'") &&
        readFileSync(join(root, 'src/shared/hotUpdate.ts'), 'utf8').includes("'full-portable'")
    )
  }

  // --- 12. 验收修复：未打包早退（P2-1）+ .cmd 元字符安全（P3-1）+ 注释文案（P3-5） ---
  {
    const updaterSrcP2 = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    check(
      '12a-1 checkForUpdate 入口有 !app.isPackaged 早退（npm run dev 不查更新、不把 electron dist 当安装目录）',
      /async function checkForUpdate\(manual: boolean\): Promise<void> \{\s*\n\s*\/\/[^\n]*\n\s*if \(!app\.isPackaged\) \{/.test(updaterSrcP2) &&
        updaterSrcP2.includes("logToFile(`checkForUpdate skipped: app is not packaged (manual=${manual})`)")
    )
    check(
      '12a-2 checkForUpdateNow / prepareWindowsFullUpdate / performPendingUpdate 三处都有 !app.isPackaged 拦截',
      /export async function checkForUpdateNow[\s\S]{0,200}if \(!app\.isPackaged\) return\n\s+await checkForUpdate\(manual\)/.test(
        updaterSrcP2
      ) &&
        /async function prepareWindowsFullUpdate[\s\S]{0,400}if \(!app\.isPackaged\) \{[\s\S]{0,200}return\n\s+\}/.test(updaterSrcP2) &&
        /export function performPendingUpdate[\s\S]{0,400}if \(!app\.isPackaged\) return false/.test(updaterSrcP2),
      JSON.stringify({
        now: /export async function checkForUpdateNow[\s\S]{0,200}if \(!app\.isPackaged\) return/.test(
          updaterSrcP2
        ),
        prep: /async function prepareWindowsFullUpdate[\s\S]{0,400}if \(!app\.isPackaged\)/.test(updaterSrcP2),
        apply: /export function performPendingUpdate[\s\S]{0,400}if \(!app\.isPackaged\) return false/.test(
          updaterSrcP2
        )
      })
    )

    // 12b NSIS /D= 白名单：安全路径保留 /D=，含 cmd 元字符（& 与 % 等）时整条置空
    check(
      '12b-1 buildNsisDirArg 安全目录返回 /D=<目录>，含 & | < > ^ % 时返回空字符串',
      buildNsisDirArg('C:\\Users\\x\\AppData\\Local\\Programs\\mir-dev') ===
        '/D=C:\\Users\\x\\AppData\\Local\\Programs\\mir-dev' &&
        buildNsisDirArg('D:\\Tools\\MIR Dev') === '/D=D:\\Tools\\MIR Dev' &&
        buildNsisDirArg('C:\\A&B\\MIR') === '' &&
        buildNsisDirArg('C:\\100%\\MIR') === '' &&
        buildNsisDirArg('C:\\A^B\\MIR') === '' &&
        buildNsisDirArg('C:\\A|B\\MIR') === '' &&
        buildNsisDirArg('C:\\A<B\\MIR') === '' &&
        buildNsisDirArg('C:\\A\"B\\MIR') === '' &&
        buildNsisDirArg('C:\\MIR\\') === '' &&
        buildNsisDirArg('') === '' &&
        isSafeNsisInstallDirArg('C:\\Program Files\\MIR') === true &&
        isSafeNsisInstallDirArg('C:\\A&B') === false &&
        isSafeNsisInstallDirArg('C:\\100%') === false,
      JSON.stringify({
        ok: buildNsisDirArg('C:\\Program Files\\MIR'),
        amp: buildNsisDirArg('C:\\A&B\\MIR'),
        pct: buildNsisDirArg('C:\\100%\\MIR')
      })
    )
    const nsisSc = buildWindowsNsisApplyScript()
    const portSc = buildWindowsPortableSwapScript()
    check(
      '12b-2 .cmd 脚本里 echo 的路径均用双引号包裹（含 & 与 % 的路径不会被 cmd 截断/当命令执行）',
      nsisSc.includes('setup="%MIR_UPDATE_SETUP%" dir="%MIR_UPDATE_INSTALL_DIR%"') &&
        portSc.includes('new="%MIR_UPDATE_NEW%" target="%MIR_UPDATE_TARGET%"') &&
        !nsisSc.includes('setup=%MIR_UPDATE_SETUP%') &&
        !nsisSc.includes('dir=%MIR_UPDATE_INSTALL_DIR%') &&
        !portSc.includes('new=%MIR_UPDATE_NEW%') &&
        !portSc.includes('target=%MIR_UPDATE_TARGET%') &&
        !nsisSc.includes(`echo [win-swap] nsis start old_pid=%MIR_UPDATE_OLD_PID% setup="%MIR_UPDATE_SETUP%" dir="%MIR_UPDATE_INSTALL_DIR%" &`)
    )
    check(
      '12b-3 .cmd 脚本所有路径变量引用都在双引号内，裸写的 % 路径仅剩 NSIS 白名单参数 %MIR_UPDATE_NSIS_DIRARG%',
      (() => {
        const lines = [...nsisSc.split(/\r?\n/), ...portSc.split(/\r?\n/)]
        const barePathRefs = lines.filter((ln) => {
          const refs = ln.match(/%MIR_UPDATE_[A-Z_]+%/g) || []
          return refs.some((r) => {
            if (r === '%MIR_UPDATE_NSIS_DIRARG%') return false
            // 变量引用必须紧跟双引号内：检查该引用所在处是否在引号包裹中
            const idx = ln.indexOf(r)
            const before = ln.slice(0, idx)
            const quoteCount = (before.match(/"/g) || []).length
            return quoteCount % 2 === 0
          })
        })
        return barePathRefs.length === 0
      })(),
      [...nsisSc.split(/\r?\n/), ...portSc.split(/\r?\n/)]
        .filter((ln) => (ln.match(/%MIR_UPDATE_[A-Z_]+%/g) || []).some((r) => r !== '%MIR_UPDATE_NSIS_DIRARG%'))
        .slice(0, 4)
        .join(' | ')
    )
    check(
      '12b-4 updater.ts 把白名单校验结果经 MIR_UPDATE_NSIS_DIRARG 传入（仅 win-nsis 模式）',
      updaterSrcP2.includes('MIR_UPDATE_NSIS_DIRARG:') &&
        updaterSrcP2.includes("mode === 'win-nsis' ? buildNsisDirArg(path.dirname(targetExe)) : ''") &&
        updaterSrcP2.includes('buildNsisDirArg,')
    )

    // 12c 注释 / 自述文案与实际行为一致（不改变 i18n key）
    check(
      '12c-1 index.ts / ipc.ts / preload 注释已覆盖 macOS + Windows（不再写死 On macOS / open dmg）',
      readFileSync(join(root, 'src/main/index.ts'), 'utf8').includes(
        '// On macOS and Windows, silently apply a pending update when the user quits the app.'
      ) &&
        readFileSync(join(root, 'src/main/ipc.ts'), 'utf8').includes('Windows: NSIS silent install or portable exe swap') &&
        readFileSync(join(root, 'src/preload/index.ts'), 'utf8').includes('Windows: NSIS silent install / portable exe swap') &&
        !readFileSync(join(root, 'src/preload/index.ts'), 'utf8').includes('open dmg to drag-install')
    )
    check(
      '12c-2 selfDocs 中 --force-run 不再写成固定参数（说明仅重启时附加），并提及未打包态不更新',
      (() => {
        const docsSrc = readFileSync(join(root, 'src/main/assistant/selfDocs.ts'), 'utf8')
        return (
          docsSrc.includes('静默 /S --updated，重启时附加 --force-run') &&
          !docsSrc.includes('静默 /S --updated --force-run') &&
          docsSrc.includes('未打包态（npm run dev）不检查也不执行更新替换')
        )
      })()
    )
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)

} finally {
  rmSync(work, { recursive: true, force: true })
}
