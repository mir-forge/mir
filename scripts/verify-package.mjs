#!/usr/bin/env node
/**
 * 跨平台打包产物校验（Node 版，取代原来的 scripts/verify-package.sh）。
 *
 * 为什么重写：原脚本是 POSIX shell（unzip / shasum / plutil / grep -q 管道），
 * windows-latest 上既没有 unzip 也没有 plutil，Windows 产物根本没法在 CI 里过闸。
 * 这里改成纯 Node（自带 zip 读取器 scripts/lib/zip.mjs），macOS / Windows 都能跑。
 *
 * 保留的 macOS 语义（每一条都是曾经真的漏出去过的坑）：
 *   1. 通道串台 —— package.json 的 build 配置带通道专属字段（appId / productName /
 *      artifactName / icon）。dev 与 stable 分支之间合并漏改，就会把 dev 包打成
 *      `MIR.app` + `com.mir.ide`，一更新就把用户的正式版覆盖掉。两个方向都查，含图标。
 *   2. spawn-helper 可执行位 —— node-pty 在 npm 上发布的 spawn-helper 是 0644，
 *      没有 +x 每一次 pty:create 都会 "posix_spawnp failed"，即完全没终端。
 *
 * 新增的 Windows 语义：
 *   3. 产物名 —— 没显式 artifactName 时 electron-builder 默认名带空格（`MIR 0.3.181.exe`），
 *      既不符合发布资产命名也不符合通道前缀约定；这里直接用 build 配置里的 artifactName
 *      展开出期望文件名，缺一个就红。
 *   4. 内置 MinGit + 接枝 bash（GPLv2，目录名沿用 resources/mingit）—— 必须真的被
 *      extraResources 打进 resources/mingit，且随包带 LICENSE.txt；漏打 = 终端 / Agent
 *      没 git 与 bash，漏许可证 = 法律风险。
 *   5. node-pty conpty —— Windows 的终端走 conpty，conpty.dll / OpenConsole.exe 必须
 *      被 asarUnpack 解到磁盘（在 app.asar 里是起不来的）。
 *
 * 用法：
 *   node scripts/verify-package.mjs [releaseDir] [--dry-run] [--platform=mac|win|all]
 *
 *   --dry-run   不碰产物目录，只做 build 配置自检并打印期望的产物名
 *               （没有真实包时用来验证脚本本身）。
 *   --platform  只校验指定平台（默认按产物目录里实际存在的产物自动判断）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openZip } from './lib/zip.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// --- 参数 --------------------------------------------------------------------
let dryRun = false
let platformArg = null
let relDirArg = 'release'
for (const arg of process.argv.slice(2)) {
  if (arg === '--dry-run') dryRun = true
  else if (arg.startsWith('--platform=')) platformArg = arg.slice('--platform='.length)
  else if (arg.startsWith('-')) fail(`unknown option: ${arg}`)
  else relDirArg = arg
}
if (platformArg && !['mac', 'win', 'all'].includes(platformArg)) {
  fail(`invalid --platform=${platformArg} (expected mac | win | all)`)
}

// --- 版本 / 通道 --------------------------------------------------------------
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const version = String(pkg.version)
const channel = /-dev(\.|$)/.test(version) ? 'dev' : 'stable'
const channelPrefix = channel === 'dev' ? 'MIR-Dev-' : 'MIR-'

const MAC = {
  appName: channel === 'dev' ? 'MIR Dev.app' : 'MIR.app',
  bundleId: channel === 'dev' ? 'com.mir.ide.dev' : 'com.mir.ide',
  icon: channel === 'dev' ? 'build/icon-dev.icns' : 'build/icon.icns',
  otherIcon: channel === 'dev' ? 'build/icon.icns' : 'build/icon-dev.icns'
}

const build = pkg.build || {}
const WIN = build.win || {}
const NSIS = build.nsis || {}
const PORTABLE = build.portable || {}

/** 展开 electron-builder artifactName 里的宏（我们只用得到这几个）。 */
function expandArtifactName(template, { arch = 'x64', ext = 'exe' } = {}) {
  return String(template)
    .replace(/\$\{productName\}/g, String(build.productName ?? ''))
    .replace(/\$\{name\}/g, String(pkg.name ?? ''))
    .replace(/\$\{version\}/g, version)
    .replace(/\$\{arch\}/g, arch)
    .replace(/\$\{ext\}/g, ext)
    .replace(/\$\{os\}/g, 'win')
}

const winInstallerName = NSIS.artifactName ? expandArtifactName(NSIS.artifactName) : null
const winPortableName = PORTABLE.artifactName ? expandArtifactName(PORTABLE.artifactName) : null

const failures = []
const warnings = []
const err = (msg) => {
  failures.push(msg)
  console.error(`::error::${msg}`)
}
const warn = (msg) => {
  warnings.push(msg)
  console.warn(`::warning::${msg}`)
}
function fail(msg) {
  console.error(`::error::${msg}`)
  process.exit(1)
}

console.log(`version : ${version}`)
console.log(`channel : ${channel}`)
console.log(`expect  : ${MAC.appName} (${MAC.bundleId})`)

// --- build 配置自检（--dry-run 与真实校验都会跑） ------------------------------
function checkBuildConfig() {
  // Windows 目标：nsis（安装版，MVP 主推）+ portable（免安装）
  const winTargets = Array.isArray(WIN.target) ? WIN.target : []
  const targets = new Set()
  for (const t of winTargets) {
    if (typeof t === 'string') targets.add(t)
    else if (t && t.target) {
      const archs = t.arch ?? []
      for (const arch of Array.isArray(archs) ? archs : [archs]) {
        targets.add(`${t.target}:${arch}`)
      }
    }
  }
  for (const want of ['nsis:x64', 'portable:x64']) {
    if (!targets.has(want)) err(`build.win.target 缺少 ${want}（当前：${[...targets].join(', ') || 'none'}）`)
  }

  // 显式 artifactName：缺了就会退化成带空格的默认名（MIR 0.3.181.exe）
  if (!winInstallerName) err('build.nsis.artifactName 未设置 —— 默认产物名带空格，发布资产无法稳定匹配')
  if (!winPortableName) err('build.portable.artifactName 未设置 —— 默认产物名带空格，发布资产无法稳定匹配')
  for (const [label, name] of [['nsis', winInstallerName], ['portable', winPortableName]]) {
    if (!name) continue
    if (/\s/.test(name)) err(`${label} artifactName 展开后仍含空白字符：${JSON.stringify(name)}`)
    if (!name.startsWith(channelPrefix)) {
      err(`${label} artifactName 展开为 ${name}，与 ${channel} 通道前缀 ${channelPrefix} 不符 —— build 配置没有按通道切换`)
    }
  }
  if (winInstallerName && winPortableName && winInstallerName === winPortableName) {
    err(`nsis 与 portable 的 artifactName 撞名（${winInstallerName}）—— 两个目标会互相覆盖`)
  }

  // NSIS 安装行为：非一键安装、可选目录、卸载不清用户数据
  if (NSIS.oneClick !== false) err('build.nsis.oneClick 必须显式 false（一键安装不给选目录）')
  if (NSIS.allowToChangeInstallationDirectory !== true) err('build.nsis.allowToChangeInstallationDirectory 必须为 true')
  if (NSIS.deleteAppDataOnUninstall !== false) err('build.nsis.deleteAppDataOnUninstall 必须显式 false（卸载不能删用户数据）')

  // 内置 MinGit + 接枝 bash 必须通过 extraResources 进 resources/mingit
  const extra = Array.isArray(WIN.extraResources) ? WIN.extraResources : []
  const hasMingit = extra.some((e) => e && e.from === 'resources/mingit' && e.to === 'mingit')
  if (!hasMingit) err('build.win.extraResources 缺少 {from: "resources/mingit", to: "mingit"} —— Windows 包不会带内置 git / bash')

  // Windows 图标：必须是 .ico（build/icon.png 是 macOS 瓦片母版，图案只占 ~81.7%）且帧尺寸齐全
  const winIcon = typeof WIN.icon === 'string' ? WIN.icon : ''
  if (!winIcon) {
    err('build.win.icon 未设置')
  } else if (!winIcon.endsWith('.ico')) {
    err(`build.win.icon 必须是 .ico 文件（当前：${winIcon}）—— 需要 Windows 铺满画布的派生图标`)
  } else {
    const iconPath = path.join(ROOT, winIcon)
    if (!existsSync(iconPath)) {
      err(`build.win.icon 指向的文件不存在：${winIcon}（先运行 node scripts/build-win-icon.mjs）`)
    } else {
      try {
        const buf = readFileSync(iconPath)
        if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
          err(`${winIcon} 不是合法 ICO（ICONDIR reserved/type 不符）`)
        } else {
          const count = buf.readUInt16LE(4)
          if (count < 1 || buf.length < 6 + count * 16) {
            err(`${winIcon} 的 ICONDIR 帧表不完整（count=${count}）`)
          } else {
            const widths = []
            for (let i = 0; i < count; i++) {
              const w = buf[6 + i * 16]
              widths.push(w === 0 ? 256 : w)
            }
            const required = [16, 20, 24, 32, 40, 48, 64, 128, 256]
            const missing = required.filter((s) => !widths.includes(s))
            if (missing.length) {
              err(`${winIcon} 缺少帧尺寸 ${missing.join(', ')}（当前：${[...new Set(widths)].sort((a, b) => a - b).join(', ')}）`)
            }
            if (Math.max(...widths) < 256) {
              err(`${winIcon} 最大帧只有 ${Math.max(...widths)}px（要求 ≥256）`)
            }
          }
        }
      } catch (error) {
        err(`解析 ${winIcon} 失败：${String(error?.message ?? error)}`)
      }
    }
  }
}

checkBuildConfig()

if (dryRun) {
  console.log(`[dry-run] win installer : ${winInstallerName ?? '(未配置)'}`)
  console.log(`[dry-run] win portable  : ${winPortableName ?? '(未配置)'}`)
  console.log(`[dry-run] win unpacked  : <releaseDir>/win-unpacked/resources/{app.asar,mingit,app.asar.unpacked}`)
  console.log(`[dry-run] mac artifact  : <releaseDir>/*-mac.zip（含 ${MAC.appName}）`)
  if (failures.length) {
    console.error(`[dry-run] build 配置自检失败：${failures.length} 项`)
    process.exit(1)
  }
  console.log('[dry-run] build 配置自检通过（未校验任何真实产物）')
  process.exit(0)
}

// --- 产物目录 -----------------------------------------------------------------
const REL_DIR = path.resolve(process.cwd(), relDirArg)
if (!existsSync(REL_DIR)) fail(`release directory not found: ${REL_DIR}`)
const artifacts = readdirSync(REL_DIR).filter((f) => {
  try {
    return statSync(path.join(REL_DIR, f)).isFile()
  } catch {
    return false
  }
})

const macZips = artifacts.filter((f) => f.endsWith('-mac.zip'))
const winExes = artifacts.filter((f) => /-win-x64[^/]*\.exe$/.test(f) || f.endsWith('-win-x64.exe'))
const hasMac = macZips.length > 0
const hasWin = winExes.length > 0

const verifyMac = platformArg === 'mac' || platformArg === 'all' || (platformArg == null && hasMac)
const verifyWin = platformArg === 'win' || platformArg === 'all' || (platformArg == null && hasWin)

if (!verifyMac && !verifyWin) {
  fail(`no recognized artifacts in ${REL_DIR}（找的是 *-mac.zip 与 *-win-x64*.exe，实际有：${artifacts.join(', ') || '空'}）`)
}

// --- macOS --------------------------------------------------------------------
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function readBundleIdFromPlist(xml) {
  const m = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)
  return m ? m[1].trim() : null
}

function verifyMacPackage() {
  if (macZips.length !== 1) {
    err(`expected exactly one *-mac.zip in ${REL_DIR}, found ${macZips.length}: ${macZips.join(', ') || 'none'}`)
    return
  }
  const base = macZips[0]
  const zipPath = path.join(REL_DIR, base)
  console.log(`artifact: ${zipPath}`)

  // 产物名与通道一致
  if (channel === 'dev') {
    if (!base.startsWith('MIR-Dev-')) err(`dev version ${version} must produce a MIR-Dev-* artifact, got ${base}`)
  } else if (base.startsWith('MIR-Dev-')) {
    err(`stable version ${version} produced a dev-named artifact (${base}) — build config was not switched from the dev branch`)
  } else if (!base.startsWith('MIR-')) {
    err(`unexpected artifact name ${base}`)
  }

  const zip = openZip(zipPath)

  // zip 里的 .app 决定会替换哪个安装
  if (!zip.has(`${MAC.appName}/Contents/Info.plist`)) {
    err(`${base} does not contain ${MAC.appName} at its root — applying this update would replace the wrong app`)
    return
  }

  const plistBuf = zip.read(`${MAC.appName}/Contents/Info.plist`)
  const actualId = readBundleIdFromPlist(plistBuf ? plistBuf.toString('utf8') : '')
  if (actualId == null) {
    warn(`无法从 ${MAC.appName}/Contents/Info.plist 解析 CFBundleIdentifier（跳过 bundle id 比对）`)
  } else if (actualId !== MAC.bundleId) {
    err(`${MAC.appName} has CFBundleIdentifier '${actualId}', expected '${MAC.bundleId}'`)
  } else {
    console.log(`bundle  : ${MAC.appName} (${actualId})`)
  }

  // .app 里的图标必须是本通道的
  const iconBuf = zip.read(`${MAC.appName}/Contents/Resources/icon.icns`)
  if (!iconBuf || !iconBuf.length) {
    err(`${MAC.appName} has no Contents/Resources/icon.icns`)
  } else {
    const actualIcon = sha256(iconBuf)
    const expectedIconPath = path.join(ROOT, MAC.icon)
    const otherIconPath = path.join(ROOT, MAC.otherIcon)
    if (existsSync(otherIconPath) && actualIcon === sha256(readFileSync(otherIconPath))) {
      err(`${MAC.appName} was packed with the other channel's icon (${MAC.otherIcon}) — the build config was not switched for this branch`)
    } else if (!existsSync(expectedIconPath)) {
      warn(`cannot compare the bundle icon — ${MAC.icon} is missing from the checkout`)
    } else if (actualIcon === sha256(readFileSync(expectedIconPath))) {
      console.log(`icon    : ${MAC.icon} (matches bundle)`)
    } else {
      warn(`${MAC.appName}'s icon differs from ${MAC.icon} — expected only for a not-yet-committed asset`)
    }
  }

  // node-pty spawn-helper 必须带可执行位
  const helpers = zip.entries.filter((e) => /node-pty.*spawn-helper/.test(e.name))
  if (!helpers.length) {
    err(`no node-pty spawn-helper found in ${base}`)
  } else {
    for (const h of helpers) {
      const ownerExec = (h.unixMode & 0o700) === 0o700
      console.log(`  ${h.name} mode=${h.unixMode ? h.unixMode.toString(8) : '?'}`)
      if (!h.madeByUnix) {
        warn(`${h.name} 的 zip 条目没有 unix 权限位（versionMadeBy 非 Unix），无法判断可执行位`)
      } else if (!ownerExec) {
        err(`spawn-helper is not executable inside the zip (${h.name}, mode=${h.unixMode.toString(8)}) — every pty:create would fail with 'posix_spawnp failed'`)
      }
    }
  }
}

// --- Windows ------------------------------------------------------------------
function verifyWinPackage() {
  if (!winInstallerName || !winPortableName) {
    err('build.nsis.artifactName / build.portable.artifactName 缺失，无法定位 Windows 产物')
    return
  }
  const expected = [
    { label: 'NSIS 安装包', name: winInstallerName, minBytes: 10 * 1024 * 1024 },
    { label: 'portable 免安装包', name: winPortableName, minBytes: 10 * 1024 * 1024 }
  ]
  for (const item of expected) {
    const p = path.join(REL_DIR, item.name)
    if (!existsSync(p)) {
      err(`缺少 Windows 产物 ${item.name}（${item.label}）；实际目录内容：${artifacts.join(', ') || '空'}`)
      continue
    }
    const size = statSync(p).size
    console.log(`${item.label}: ${item.name} (${(size / 1024 / 1024).toFixed(1)} MB)`)
    if (size < item.minBytes) err(`${item.name} 只有 ${size} 字节 —— 明显不是完整安装包`)
  }

  // 通道串台：stable 目录里不能出现 MIR-Dev-* 的 Windows 产物
  if (channel === 'stable') {
    const stray = artifacts.filter((f) => f.startsWith('MIR-Dev-'))
    if (stray.length) err(`stable version ${version} produced dev-named artifacts: ${stray.join(', ')}`)
  }

  const unpacked = path.join(REL_DIR, 'win-unpacked')
  if (!existsSync(unpacked)) {
    err(`缺少 ${path.relative(process.cwd(), unpacked)} —— 无法校验打进包里的资源`)
    return
  }
  const res = path.join(unpacked, 'resources')
  if (!existsSync(path.join(res, 'app.asar'))) err('win-unpacked/resources/app.asar 不存在')

  // 内置 MinGit + 接枝 bash（GPLv2）：git / bash / coreutils / HTTPS 都必须在，LICENSE.txt 必须随包
  const mingit = path.join(res, 'mingit')
  const mingitRequired = [
    ['bin/bash.exe', 'Git Bash 启动器（内置终端与 Agent bash 工具都靠它；接枝自 PortableGit）'],
    ['cmd/git.exe', 'git 启动器（git --version / 子命令分发）'],
    ['ucrt64/bin/git.exe', 'git 本体'],
    ['ucrt64/bin/libcurl-4.dll', 'HTTPS 传输（git 动态加载 libcurl）'],
    ['usr/bin/ls.exe', 'coreutils（终端 / Agent bash 的基本命令）'],
    ['usr/bin/locale.exe', 'MSYS2 locale（/etc/profile.d/lang.sh 调它）'],
    ['usr/bin/sh.exe', 'MSYS2 sh（bash 的 sh 别名）'],
    ['etc/gitconfig', 'Git for Windows 系统级配置（已删 [credential]/[include]）'],
    ['LICENSE.txt', 'GPLv2 许可证全文（合规要求）']
  ]
  if (!existsSync(mingit)) {
    err('win-unpacked/resources/mingit 不存在 —— 打包前没有执行 node scripts/fetch-mingit.mjs（build.win.extraResources 配了 resources/mingit）')
  } else {
    for (const [rel, label] of mingitRequired) {
      if (!existsSync(path.join(mingit, rel))) err(`win-unpacked/resources/mingit/${rel} 缺失（${label}）`)
    }
  }

  // node-pty conpty：Windows 终端走 conpty，这些文件必须被 asarUnpack 解到磁盘
  const ptyDir = path.join(res, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64')
  const ptyRequired = [
    'pty.node',
    'conpty.node',
    'conpty_console_list.node',
    'conpty/conpty.dll',
    'conpty/OpenConsole.exe'
  ]
  if (!existsSync(ptyDir)) {
    err('win-unpacked/resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64 不存在 —— asarUnpack 没生效，Windows 终端会直接起不来')
  } else {
    for (const rel of ptyRequired) {
      if (!existsSync(path.join(ptyDir, rel))) err(`node-pty prebuilds/win32-x64/${rel} 缺失（Windows 终端依赖）`)
    }
  }
}

if (verifyMac) verifyMacPackage()
if (verifyWin) verifyWinPackage()

if (failures.length) {
  console.error(`✗ package verification failed: ${failures.length} error(s), ${warnings.length} warning(s)`)
  process.exit(1)
}
if (warnings.length) console.log(`(${warnings.length} warning(s))`)
console.log('✓ package verified')
