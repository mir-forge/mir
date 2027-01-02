#!/usr/bin/env node
/**
 * 开机自动启动开关自测（纯 Node，不启动 Electron，不碰任何用户数据）。
 *
 * 覆盖：
 *   1. `normalizeAutoLaunch`：仅严格 true 为 true，其余脏值一律 false；
 *   2. `resolveAutoLaunchSpec`：darwin packaged（无 path/args、无 openAsHidden）、
 *      win32 packaged（path=execPath、args=[]）、win32 portable（path=portableExePath，
 *      绝不为 %TEMP% 下的 execPath）、isPackaged:false、linux；
 *   3. 源码锚定：index.ts whenReady 内调 applyAutoLaunchSetting；ipc.ts store:set 的
 *      settings 分支含之；GeneralPage.vue 挂 setting-id="general.autoLaunch"；
 *      registry.ts 有 general.autoLaunch；两 locale 都有两个 key；
 *      SystemPage.vue general 域含 'autoLaunch'；
 *   4. 变异自证：在内存里改掉锚定字符后对应断言必须变红。
 *
 * 跑法：node scripts/auto-launch-selftest.mjs（或 npm run auto-launch:selftest）
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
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
function check(cond, msg) {
  if (cond) ok(msg)
  else bad(msg)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-auto-launch-'))
const outFile = path.join(tmpDir, 'autoLaunch.cjs')
execFileSync(
  esbuildBin,
  [
    path.join(repoRoot, 'src/shared/autoLaunch.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${outFile}`
  ],
  { cwd: repoRoot, stdio: 'pipe' }
)
const require = createRequire(import.meta.url)
const shared = require(outFile)
const { DEFAULT_AUTO_LAUNCH, normalizeAutoLaunch, resolveAutoLaunchSpec } = shared

console.log('— 1. normalizeAutoLaunch —')
eq(DEFAULT_AUTO_LAUNCH, false, 'DEFAULT_AUTO_LAUNCH = false')
eq(normalizeAutoLaunch(true), true, "normalizeAutoLaunch(true) → true")
eq(normalizeAutoLaunch(false), false, "normalizeAutoLaunch(false) → false")
eq(normalizeAutoLaunch(undefined), false, "normalizeAutoLaunch(undefined) → false")
eq(normalizeAutoLaunch('true'), false, "normalizeAutoLaunch('true') → false（字符串不算）")
eq(normalizeAutoLaunch(1), false, 'normalizeAutoLaunch(1) → false')
eq(normalizeAutoLaunch(null), false, 'normalizeAutoLaunch(null) → false')

console.log('— 2. resolveAutoLaunchSpec —')
const macSpec = resolveAutoLaunchSpec({
  platform: 'darwin',
  isPackaged: true,
  execPath: '/Applications/MIR.app/Contents/MacOS/MIR'
})
eq(macSpec, { shouldWrite: true, openAtLogin: true }, 'darwin packaged：shouldWrite=true / openAtLogin=true，无 path/args')
check(!Object.prototype.hasOwnProperty.call(macSpec, 'path'), 'darwin：不产生 path')
check(!Object.prototype.hasOwnProperty.call(macSpec, 'args'), 'darwin：不产生 args')
check(!Object.prototype.hasOwnProperty.call(macSpec, 'openAsHidden'), 'darwin：绝不包含 openAsHidden（Electron 45 已移除）')

const winSpec = resolveAutoLaunchSpec({
  platform: 'win32',
  isPackaged: true,
  execPath: 'C:\\Program Files\\MIR\\MIR.exe',
  portableExePath: null
})
eq(
  winSpec,
  { shouldWrite: true, openAtLogin: true, path: 'C:\\Program Files\\MIR\\MIR.exe', args: [] },
  'win32 packaged：path=execPath，args=[]'
)

const portableSpec = resolveAutoLaunchSpec({
  platform: 'win32',
  isPackaged: true,
  execPath: 'C:\\Users\\u\\AppData\\Local\\Temp\\2f3a4b\\MIR.exe',
  portableExePath: 'D:\\Apps\\MIR\\MIR-portable.exe'
})
eq(
  portableSpec,
  { shouldWrite: true, openAtLogin: true, path: 'D:\\Apps\\MIR\\MIR-portable.exe', args: [] },
  'win32 portable：path=portableExePath（绝不为 %TEMP% 下的 execPath）'
)
check(
  !portableSpec.path.includes('Temp'),
  'win32 portable：path 不落在 %TEMP% 临时目录'
)

eq(
  resolveAutoLaunchSpec({ platform: 'darwin', isPackaged: false, execPath: '/x' }),
  { shouldWrite: false, openAtLogin: false },
  'isPackaged:false（darwin）→ shouldWrite=false'
)
eq(
  resolveAutoLaunchSpec({ platform: 'win32', isPackaged: false, execPath: 'C:\\x\\MIR.exe' }),
  { shouldWrite: false, openAtLogin: false },
  'isPackaged:false（win32）→ shouldWrite=false'
)
eq(
  resolveAutoLaunchSpec({ platform: 'linux', isPackaged: true, execPath: '/usr/bin/mir' }),
  { shouldWrite: false, openAtLogin: false },
  'linux packaged → shouldWrite=false（平台不受支持）'
)

console.log('— 3. 源码锚定 —')
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
const indexSrc = read('src/main/index.ts')
const ipcSrc = read('src/main/ipc.ts')
const generalPageSrc = read('src/renderer/src/components/settings/pages/GeneralPage.vue')
const registrySrc = read('src/renderer/src/settings/registry.ts')
const systemPageSrc = read('src/renderer/src/components/settings/pages/SystemPage.vue')
const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'))
const mainAutoLaunchSrc = read('src/main/autoLaunch.ts')

const checkIndexAnchor = (src) =>
  /app\.whenReady\(\)\.then\(async \(\) => \{[\s\S]*?applyAutoLaunchSetting\(/.test(src) &&
  /applyAppIconSetting\(startupAppIcon\)[\s\S]{0,400}applyAutoLaunchSetting\(/.test(src)

const checkIpcAnchor = (src) => {
  const m = /ipcMain\.handle\('store:set'[\s\S]*?\n  \}\)/.exec(src)
  const body = m ? m[0] : ''
  return body.length > 0 && /applyAutoLaunchSetting\(/.test(body) && /autoLaunch\?:\s*unknown/.test(body)
}

check(checkIndexAnchor(indexSrc), 'index.ts：whenReady 回调内 applyAppIconSetting 之后调用 applyAutoLaunchSetting')
check(checkIpcAnchor(ipcSrc), "ipc.ts：store:set 的 settings 分支内调用 applyAutoLaunchSetting（读 autoLaunch）")
check(
  generalPageSrc.includes('setting-id="general.autoLaunch"'),
  'GeneralPage.vue：含 setting-id="general.autoLaunch"'
)
check(
  generalPageSrc.includes("settingsStore.update({ autoLaunch: val })"),
  'GeneralPage.vue：SettingSwitch 变更调用 settingsStore.update({ autoLaunch })'
)
check(
  /id:\s*'general\.autoLaunch'/.test(registrySrc) && /settingKey:\s*'autoLaunch'/.test(registrySrc),
  "registry.ts：含 general.autoLaunch 条目且 settingKey='autoLaunch'"
)
check(
  typeof zh.settings?.autoLaunch === 'string' &&
    typeof zh.settings?.autoLaunchDesc === 'string' &&
    typeof en.settings?.autoLaunch === 'string' &&
    typeof en.settings?.autoLaunchDesc === 'string',
  'i18n：zh-CN / en 均有 settings.autoLaunch 与 settings.autoLaunchDesc'
)
check(
  (() => {
    const m = /id:\s*'general'[\s\S]*?keys:\s*\[([^\]]*)\]/.exec(systemPageSrc)
    return !!m && /'autoLaunch'/.test(m[1])
  })(),
  "SystemPage.vue：resetDomains.general.keys 含 'autoLaunch'"
)
check(
  mainAutoLaunchSrc.includes('app.setLoginItemSettings') &&
    mainAutoLaunchSrc.includes('isWindowsPortable') &&
    mainAutoLaunchSrc.includes('getWindowsPortableExecutablePath') &&
    mainAutoLaunchSrc.includes('resolveAutoLaunchSpec'),
  'main/autoLaunch.ts：调用 app.setLoginItemSettings 并复用 updaterDecision 的 portable 推导'
)

console.log('— 4. 变异自证（内存里改掉锚定字符，断言应变红） —')
check(
  !checkIndexAnchor(indexSrc.replace('applyAutoLaunchSetting(startupAutoLaunch)', 'applyAutoLaunchSettingX(startupAutoLaunch)')),
  '变异 index.ts：改掉调用名 → index 锚定断言变红'
)
check(
  !checkIpcAnchor(ipcSrc.replace('applyAutoLaunchSetting((value as { autoLaunch?: unknown }', 'applyAutoLaunchSettingX((value as { autoLaunch?: unknown }')),
  '变异 ipc.ts：改掉调用名 → ipc 锚定断言变红'
)
check(
  !generalPageSrc.replace('setting-id="general.autoLaunch"', 'setting-id="general.autoLaunchX"').includes('setting-id="general.autoLaunch"'),
  '变异 GeneralPage.vue：改掉 setting-id → 锚定断言变红'
)
check(
  !/id:\s*'general\.autoLaunch'/.test(registrySrc.replace("id: 'general.autoLaunch'", "id: 'general.autoLaunchX'")),
  '变异 registry.ts：改掉条目 id → 锚定断言变红'
)

fs.rmSync(tmpDir, { recursive: true, force: true })

console.log('')
if (failures) {
  console.error(`✗ auto-launch selftest 失败：${failures}/${checks} 项`)
  process.exit(1)
}
console.log(`✓ auto-launch selftest 全部通过（${checks} 项）`)
