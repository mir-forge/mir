#!/usr/bin/env node
/**
 * Windows 相关纯逻辑自测（B / F / G 三块里在 macOS 上跑不到、但能用纯函数验证的部分）。
 *
 * 覆盖：
 *   - B：`parseLaunchTargets`（argv → URL / 路径 / mir://open 深链，含应用自身路径与开关的过滤）、
 *        `resolveAppUserModelId`（通道 → AppUserModelId）、`TITLE_BAR_OVERLAY_HEIGHT`
 *   - B：`buildDesktopAppMenuTemplate`（Windows 菜单有「帮助」子菜单 + updater id；macOS 模板结构不变）
 *   - F：`worktreeParentDirFor`（POSIX=/tmp，Windows=%LOCALAPPDATA%\\mir\\worktrees，不用 %TEMP%）
 *   - G：`modCombo` / `MOD_KEY` / `MOD_PREFIX`（macOS=⌘，Windows=Ctrl）
 *
 * 跑法：node scripts/win-launch-selftest.mjs（或 npm run win-launch:selftest）
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const esbuildBin = resolveEsbuildBin(repoRoot)
if (!fs.existsSync(esbuildBin)) {
  console.error(`找不到 esbuild（${esbuildBin}），无法编译 TS 模块`)
  process.exit(1)
}

let failures = 0
let checks = 0
function ok(msg) {
  checks += 1
  console.log(`PASS  ${msg}`)
}
function bad(msg) {
  checks += 1
  failures += 1
  console.error(`FAIL  ${msg}`)
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) ok(msg)
  else bad(`${msg}\n        期望 ${b}\n        实际 ${a}`)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-win-launch-'))
function bundle(relPath) {
  const out = path.join(tmpDir, `${path.basename(relPath, '.ts')}.cjs`)
  execFileSync(
    esbuildBin,
    [path.join(repoRoot, relPath), '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`],
    { cwd: repoRoot, stdio: 'pipe' }
  )
  return out
}

const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)
const launch = require(bundle('src/main/launchArgs.ts'))
const menuTemplate = require(bundle('src/main/appMenuTemplate.ts'))
const resources = require(bundle('src/shared/resources.ts'))
const modKey = require(bundle('src/renderer/src/utils/modKey.ts'))

console.log('— 1. B: parseLaunchTargets（argv → 打开目标） —')
const files = new Set(['C:\\proj\\a.txt', '/proj/a.txt'])
const dirs = new Set(['C:\\proj', '/proj'])
const probe = { isFile: (p) => files.has(p), isDirectory: (p) => dirs.has(p) }

eq(
  launch.parseLaunchTargets(['MIR.exe', 'https://example.com/x'], probe),
  [{ kind: 'url', url: 'https://example.com/x' }],
  'http(s) URL → url 目标'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', 'C:\\proj'], probe),
  [{ kind: 'path', path: 'C:\\proj', isDirectory: true, parentDir: 'C:\\' }],
  '目录参数 → 打开项目'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', '/proj/a.txt'], probe),
  [{ kind: 'path', path: '/proj/a.txt', isDirectory: false, parentDir: '/proj' }],
  '文件参数 → 项目 + 打开文件（带 parentDir）'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', '--inspect=9229', '-psn_0_123', 'C:\\nope\\missing'], probe),
  [],
  '开关（- 开头）与不存在的路径全部忽略'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', '/proj/a.txt', '/proj/a.txt'], probe).length,
  1,
  '同一目标重复出现只保留一次'
)
eq(
  launch.parseLaunchTargets(['electron', '/repo/out/main/index.js'], probe, { appDir: '/repo' }),
  [],
  '开发态入口脚本（落在 appDir 内）不当成要打开的文件'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', 'mir://open?path=C%3A%5Cproj'], probe),
  [{ kind: 'path', path: 'C:\\proj', isDirectory: true, parentDir: 'C:\\' }],
  'mir://open?path=… 深链 → 路径目标（含 URL 解码）'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', 'mir://open?url=https%3A%2F%2Fexample.com%2Fa'], probe),
  [{ kind: 'url', url: 'https://example.com/a' }],
  'mir://open?url=… 深链 → URL 目标'
)
eq(
  launch.parseLaunchTargets(['MIR.exe', 'mir://newtab', 'mir://unknown?x=1'], probe),
  [],
  '内部 scheme（mir://newtab）与未知深链一律忽略'
)
eq(launch.resolveAppUserModelId('0.3.181'), 'com.mir.ide', 'AppUserModelId：正式版 = com.mir.ide')
eq(launch.resolveAppUserModelId('0.3.182-dev.0'), 'com.mir.ide.dev', 'AppUserModelId：dev 通道 = com.mir.ide.dev')
eq(launch.TITLE_BAR_OVERLAY_HEIGHT, 38, 'titleBarOverlay 高度 = 38（与 TitleBar.vue 真实高度一致，不是 CSS 变量的 42）')

console.log('— 2. B: Windows 菜单模板（帮助子菜单） —')
const desktop = menuTemplate.buildDesktopAppMenuTemplate({
  appName: 'MIR',
  language: 'zh-CN',
  updaterLabel: '检查更新… (v0.3.181) ✓',
  updaterEnabled: true,
  onCheckForUpdates: () => {},
  onOpenHomepage: () => {},
  onRestart: () => {}
})
const desktopLabels = desktop.map((item) => item.label ?? item.role)
eq(desktopLabels, ['文件', 'editMenu', '视图', '帮助'], 'Windows 菜单：文件 / 编辑 / 视图 / 帮助')
const help = desktop.find((item) => item.label === '帮助')
const helpIds = (help?.submenu ?? []).map((i) => i.id ?? i.role).filter(Boolean)
eq(
  helpIds.includes('updater') && helpIds.includes('open-homepage') && helpIds.includes('restart-app') && helpIds.includes('about'),
  true,
  '帮助子菜单含 updater / open-homepage / restart-app / about（updateMenuForState 靠 id=updater 就地改文案）'
)
const desktopEn = menuTemplate.buildDesktopAppMenuTemplate({
  appName: 'MIR',
  language: 'en',
  updaterLabel: 'Check for Updates… (v0.3.181) ✓',
  updaterEnabled: false,
  onCheckForUpdates: () => {},
  onOpenHomepage: () => {},
  onRestart: () => {}
})
eq(desktopEn.map((i) => i.label ?? i.role), ['File', 'editMenu', 'View', 'Help'], '英文菜单标签')
const macTemplate = menuTemplate.buildMacAppMenuTemplate({
  appName: 'MIR',
  language: 'zh-CN',
  updaterLabel: '检查更新… (v0.3.181) ✓',
  updaterEnabled: true,
  onCheckForUpdates: () => {},
  onOpenHomepage: () => {},
  onRestart: () => {}
})
eq(macTemplate[0].label, 'MIR', 'macOS 菜单结构不变（第一项仍是 App 菜单）')
eq(
  macTemplate[0].submenu.some((i) => i.id === 'updater'),
  true,
  'macOS 菜单的 updater 项仍在 App 菜单里'
)

console.log('— 3. F: worktree 父目录按平台 —')
eq(resources.worktreeParentDirFor('darwin', {}), '/tmp', 'POSIX = /tmp（不是 os.tmpdir()）')
eq(resources.worktreeParentDirFor('linux', {}), '/tmp', 'Linux = /tmp')
eq(
  resources.worktreeParentDirFor('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }),
  'C:\\Users\\x\\AppData\\Local\\mir\\worktrees',
  'Windows = %LOCALAPPDATA%\\mir\\worktrees'
)
eq(
  resources.worktreeParentDirFor('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local\\', TEMP: 'C:\\Temp' }),
  'C:\\Users\\x\\AppData\\Local\\mir\\worktrees',
  '尾部反斜杠被规范化；优先 LOCALAPPDATA 而不是 TEMP（规避 MAX_PATH 260）'
)
eq(
  resources.worktreeParentDirFor('win32', { TEMP: 'C:\\Temp' }),
  'C:\\Temp\\mir\\worktrees',
  '缺 LOCALAPPDATA/APPDATA 时才回退 TEMP'
)
eq(
  resources.WORKTREE_PARENT_DIR,
  resources.worktreeParentDirFor(process.platform, process.env),
  '导出的 WORKTREE_PARENT_DIR 与 worktreeParentDirFor(当前平台) 一致'
)
eq(resources.WORKTREE_NAME_PREFIX, 'mir-wt', 'worktree 目录名前缀不变')

console.log('— 4. G: 修饰键标签 —')
eq(modKey.modCombo('T', true), '⌘T', 'macOS: ⌘T')
eq(modKey.modCombo('T', false), 'Ctrl+T', 'Windows: Ctrl+T')
eq(modKey.modCombo('⇧P', true), '⌘⇧P', 'macOS: ⌘⇧P')
eq(modKey.modCombo('⇧P', false), 'Ctrl+Shift+P', 'Windows: Ctrl+Shift+P')
eq(modKey.modCombo('\\', false), 'Ctrl+\\', 'Windows: Ctrl+\\（分屏）')
eq(modKey.modCombo('⌥←', false), 'Ctrl+Alt+←', 'Windows: ⌥ → Alt')
eq(modKey.MOD_PREFIX === '⌘' || modKey.MOD_PREFIX === 'Ctrl+', true, 'MOD_PREFIX 是 ⌘ 或 Ctrl+')
eq(
  `${modKey.MOD_PREFIX}S`.endsWith('S') && (modKey.MOD_PREFIX === '⌘' ? '⌘S' : 'Ctrl+S') === `${modKey.MOD_PREFIX}S`,
  true,
  'i18n 占位符 {mod}S 拼出 ⌘S / Ctrl+S'
)

fs.rmSync(tmpDir, { recursive: true, force: true })

console.log('')
if (failures) {
  console.error(`✗ win-launch selftest 失败：${failures}/${checks} 项`)
  process.exit(1)
}
console.log(`✓ win-launch selftest 全部通过（${checks} 项）`)
