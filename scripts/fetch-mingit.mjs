#!/usr/bin/env node
/**
 * 下载 Git for Windows 的 **PortableGit**、校验 sha256、解压、裁剪，落到 `resources/mingit`。
 *
 * 为什么是 PortableGit 而不是 MinGit：官方 MinGit zip 里**没有 bash.exe**（只有
 * `usr/bin/sh.exe` = dash），而 Agent 的 bash 工具（pi 的 createBashToolDefinition）
 * 需要真 bash；PortableGit 带 `bin/bash.exe`（Git Bash 启动器）+ coreutils。
 * 目录名保留 `resources/mingit`（package.json extraResources / verify / shellPaths 的契约）。
 *
 * 设计取舍：
 *   - **二进制不入库**：解压裁剪后 ~350MB / 6700 文件，仓库只保留脚本 + lock
 *     （`scripts/mingit.lock.json`：版本 / URL / sha256 / 期望布局）；
 *   - **下载即校验**：先按 lock 的 sha256 + size 校验归档，再解压；
 *   - **裁剪**：解压后按 `scripts/lib/mingit-prune.mjs` 删文档 / Tcl-Tk / git-gui / vim 帮助
 *     等无用项（规则保守，见该文件），裁剪完再核对 requiredPaths，防止把 git / bash 剪坏；
 *   - **原子替换**：先解到 `resources/mingit.tmp-<pid>`，校验通过后再替换目标目录；
 *   - **GPLv2 合规**：官方归档自带 `LICENSE.txt`（强制校验存在），脚本另写
 *     `MIR-MINGIT-NOTICE.md`（版本 / 来源 / 源码获取链接 / 校验值 / 裁剪说明）。
 *
 * 解压器：
 *   - Windows：直接跑 PortableGit 自解压包（`-y -o<dir>`），不需要装 7-Zip；
 *   - macOS / Linux：需要本机有 `7zz` / `7z` / `7za`（CI 只在 windows-latest 打包，
 *     所以这不是运行时依赖）；本机验证时可以用 `MIR_MINGIT_7Z="npx -y 7z-wasm"`
 *     之类的覆盖指定解压命令。
 *
 * 用法：
 *   node scripts/fetch-mingit.mjs                  # 需要时下载 + 解压 + 裁剪（已就位则跳过）
 *   node scripts/fetch-mingit.mjs --force          # 强制重新解压
 *   node scripts/fetch-mingit.mjs --no-prune       # 解压但不裁剪（调试裁剪规则用）
 *   node scripts/fetch-mingit.mjs --verify-only    # 只校验已安装目录的 requiredPaths
 *   node scripts/fetch-mingit.mjs --prune-only     # 只对已解压目录（--dest 或默认目标）应用裁剪
 *   node scripts/fetch-mingit.mjs --print-paths    # 打印关键可执行文件路径后退出
 *   node scripts/fetch-mingit.mjs --archive <file> # 用本地归档（不下载，仍校验 sha256）
 *   node scripts/fetch-mingit.mjs --dest <dir>     # 换目标目录（默认 lock.dest）
 *   node scripts/fetch-mingit.mjs --asset <key>    # 换 lock.assets 里的资产（默认 win32-x64）
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { formatPruneReport, measureTree, pruneTree } from './lib/mingit-prune.mjs'
import { openZip } from './lib/zip.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK_PATH = path.join(ROOT, 'scripts', 'mingit.lock.json')

const opts = {
  force: false,
  verifyOnly: false,
  printPaths: false,
  pruneOnly: false,
  noPrune: false,
  archive: null,
  dest: null,
  asset: 'win32-x64'
}
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  if (arg === '--force') opts.force = true
  else if (arg === '--verify-only') opts.verifyOnly = true
  else if (arg === '--print-paths') opts.printPaths = true
  else if (arg === '--prune-only') opts.pruneOnly = true
  else if (arg === '--no-prune') opts.noPrune = true
  else if (arg === '--archive') opts.archive = process.argv[++i]
  else if (arg === '--dest') opts.dest = process.argv[++i]
  else if (arg === '--asset') opts.asset = process.argv[++i]
  else {
    console.error(`unknown option: ${arg}`)
    process.exit(1)
  }
}

function log(msg) {
  console.log(`[mingit] ${msg}`)
}

/** 打印相对仓库的路径；仓库外的路径直接给绝对路径，避免 `../../..` 噪声。 */
function displayPath(p) {
  const rel = path.relative(ROOT, p)
  return !rel ? '.' : rel.startsWith('..') ? p : rel
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
const asset = lock.assets?.[opts.asset]
if (!asset) {
  console.error(`[mingit] lock 里没有资产 ${opts.asset}（可选：${Object.keys(lock.assets || {}).join(', ')}）`)
  process.exit(1)
}
const destDir = path.resolve(ROOT, opts.dest ?? lock.dest)
const cacheDir = path.join(ROOT, lock.cacheDir ?? '.mingit-cache')
const stampPath = path.join(destDir, '.mir-mingit-stamp.json')

const KEY_PATHS = {
  bash: 'bin/bash.exe',
  git: 'cmd/git.exe',
  sh: 'usr/bin/sh.exe',
  usrBin: 'usr/bin'
}

function checkLayout(dir, { quiet = false } = {}) {
  const missingRequired = asset.requiredPaths.filter((rel) => !existsSync(path.join(dir, rel)))
  const missingOptional = (asset.optionalPaths || []).filter((rel) => !existsSync(path.join(dir, rel)))
  if (!quiet) {
    for (const rel of missingOptional) console.warn(`::warning::可选路径缺失：${rel}`)
  }
  return { missingRequired, missingOptional }
}

function printPaths() {
  const out = { root: destDir }
  for (const [key, rel] of Object.entries(KEY_PATHS)) {
    const p = path.join(destDir, rel)
    out[key] = existsSync(p) ? p : null
  }
  console.log(JSON.stringify(out, null, 2))
}

function readStamp() {
  try {
    return JSON.parse(readFileSync(stampPath, 'utf8'))
  } catch {
    return null
  }
}

function shouldPrune() {
  return asset.prune !== false && !opts.noPrune
}

if (opts.printPaths) {
  printPaths()
  process.exit(0)
}

// --- 只裁剪（调试 / 本机验证用） --------------------------------------------------
if (opts.pruneOnly) {
  if (!existsSync(destDir)) {
    console.error(`::error::prune-only 目标不存在：${destDir}`)
    process.exit(1)
  }
  const result = pruneTree(destDir)
  console.log(formatPruneReport(result))
  const { missingRequired } = checkLayout(destDir)
  if (missingRequired.length) {
    console.error(`::error::裁剪后缺少必要文件：${missingRequired.join(', ')}（裁剪规则把运行时文件剪掉了）`)
    process.exit(1)
  }
  log('prune ok')
  process.exit(0)
}

if (opts.verifyOnly) {
  const { missingRequired } = checkLayout(destDir)
  if (missingRequired.length) {
    console.error(`::error::${destDir} 缺少必要文件：${missingRequired.join(', ')}`)
    process.exit(1)
  }
  log(`layout ok: ${destDir}`)
  printPaths()
  process.exit(0)
}

// --- 是否已就位 -----------------------------------------------------------------
const stamp = readStamp()
const alreadyInstalled = stamp?.sha256 === asset.sha256
  && asset.requiredPaths.every((rel) => existsSync(path.join(destDir, rel)))
if (alreadyInstalled && !opts.force) {
  log(`already installed: ${displayPath(destDir)} (${lock.version}, sha256 ${asset.sha256.slice(0, 12)}…)`)
  checkLayout(destDir)
  printPaths()
  process.exit(0)
}

// --- 归档：本地 / 缓存 / 下载 -----------------------------------------------------
function verifyArchive(filePath) {
  if (!existsSync(filePath)) throw new Error(`archive not found: ${filePath}`)
  const size = statSync(filePath).size
  if (asset.size && size !== asset.size) {
    throw new Error(`archive size mismatch for ${path.basename(filePath)}: got ${size}, expected ${asset.size}`)
  }
  const actual = sha256File(filePath)
  if (actual !== asset.sha256) {
    throw new Error(`archive sha256 mismatch for ${path.basename(filePath)}:\n  got      ${actual}\n  expected ${asset.sha256}`)
  }
}

async function downloadArchive(targetPath) {
  mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.part`
  rmSync(tmpPath, { force: true })
  log(`downloading ${asset.url}`)
  let lastLogged = 0
  try {
    const res = await fetch(asset.url, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    const total = Number(res.headers.get('content-length') || asset.size || 0)
    let received = 0
    const body = Readable.fromWeb(res.body)
    body.on('data', (chunk) => {
      received += chunk.length
      const now = Date.now()
      if (total && now - lastLogged > 3000) {
        lastLogged = now
        log(`  ${(received / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`)
      }
    })
    await pipeline(body, createWriteStream(tmpPath))
    renameSync(tmpPath, targetPath)
    log(`downloaded ${(statSync(targetPath).size / 1024 / 1024).toFixed(1)} MB`)
  } catch (e) {
    rmSync(tmpPath, { force: true })
    throw e
  }
}

let archivePath
if (opts.archive) {
  archivePath = path.resolve(process.cwd(), opts.archive)
  log(`using local archive ${archivePath}`)
} else {
  archivePath = path.join(cacheDir, asset.file)
  if (existsSync(archivePath)) {
    log(`using cached archive ${displayPath(archivePath)}`)
  } else {
    try {
      await downloadArchive(archivePath)
    } catch (e) {
      console.error(`::error::download failed: ${e.message}`)
      process.exit(1)
    }
  }
}
try {
  verifyArchive(archivePath)
} catch (e) {
  console.error(`::error::${e.message}`)
  process.exit(1)
}
log(`sha256 ok: ${asset.sha256.slice(0, 16)}…`)

// --- 解压 ----------------------------------------------------------------------
/** 找到可用的 7z 命令行（`MIR_MINGIT_7Z` 可覆盖，供本机非 Windows 验证用）。 */
function resolve7zCommand() {
  const override = process.env.MIR_MINGIT_7Z?.trim()
  if (override) return override.split(/\s+/).filter(Boolean)
  for (const bin of ['7zz', '7z', '7za']) {
    const probe = spawnSync(bin, ['i'], { stdio: 'ignore' })
    if (!probe.error) return [bin]
  }
  return null
}

function extractArchive(file, targetDir) {
  if (asset.archive === 'zip') {
    const zip = openZip(file)
    const { files } = zip.extractTo(targetDir, { strip: asset.strip ?? 0 })
    log(`extracted ${files} files (zip)`)
    return
  }
  if (asset.archive !== '7z-sfx') throw new Error(`unsupported archive kind: ${asset.archive}`)

  // Windows：PortableGit 的 *.7z.exe 是 7z 自解压包，可直接 `-y -o<dir>` 静默解压。
  // 没有覆盖指定时优先走这条（CI 的 windows-latest 不需要装 7-Zip）。
  if (process.platform === 'win32' && !process.env.MIR_MINGIT_7Z) {
    const r = spawnSync(file, ['-y', `-o${targetDir}`], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`${path.basename(file)} self-extract failed with status ${r.status}`)
    log('extracted (7z-sfx self-extractor)')
    return
  }
  const cmd = resolve7zCommand()
  if (!cmd) {
    throw new Error(
      '解压 7z-sfx 需要 7z/7za/7zz（Windows 上可直接跑自解压 exe，无需 7z）。' +
        '非 Windows 本机可设置 MIR_MINGIT_7Z（如 "npx -y 7z-wasm"）来指定解压命令。'
    )
  }
  const r = spawnSync(cmd[0], [...cmd.slice(1), 'x', '-y', `-o${targetDir}`, file], { stdio: 'inherit' })
  if (r.error) throw new Error(`cannot run ${cmd.join(' ')}: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${cmd.join(' ')} failed with status ${r.status}`)
  log(`extracted (${cmd.join(' ')})`)
}

const tmpDir = `${destDir}.tmp-${process.pid}`
rmSync(tmpDir, { recursive: true, force: true })
mkdirSync(tmpDir, { recursive: true })
let pruneSummary = null
try {
  extractArchive(archivePath, tmpDir)

  if (shouldPrune()) {
    const result = pruneTree(tmpDir)
    pruneSummary = {
      removedFiles: result.removedFiles,
      removedBytes: result.removedBytes,
      keptBytes: result.after.bytes,
      keptFiles: result.after.files
    }
    console.log(formatPruneReport(result))
  } else {
    log('prune skipped (--no-prune)')
  }

  const { missingRequired } = checkLayout(tmpDir, { quiet: true })
  if (missingRequired.length) {
    throw new Error(
      `解压后缺少必要文件：${missingRequired.join(', ')}（归档布局变了，或裁剪规则剪过头了 —— 核对 scripts/mingit.lock.json / scripts/lib/mingit-prune.mjs）`
    )
  }

  // 写入 GPLv2 说明文件（LICENSE.txt 由官方归档自带，已在 requiredPaths 里强制校验）
  const licensePath = path.join(tmpDir, 'LICENSE.txt')
  const kept = measureTree(tmpDir)
  const notice = [
    '# Bundled component: Git for Windows PortableGit',
    '',
    `- Component : ${lock.component} (${asset.file})`,
    `- Version   : ${lock.version} (Git for Windows release ${lock.releaseTag})`,
    `- Upstream  : ${lock.source}`,
    `- License   : ${lock.license} — full text in LICENSE.txt (${existsSync(licensePath) ? `${statSync(licensePath).size} bytes, sha256 ${sha256File(licensePath).slice(0, 16)}…` : 'MISSING'})`,
    `- Archive   : ${asset.url}`,
    `- Archive sha256 : ${asset.sha256}`,
    `- Bundled size : ${(kept.bytes / 1024 / 1024).toFixed(1)} MB / ${kept.files} files` +
      (pruneSummary
        ? ` (trimmed from ${((kept.bytes + pruneSummary.removedBytes) / 1024 / 1024).toFixed(1)} MB by removing docs, git-gui/gitk + Tcl/Tk, vim help/translations, file(1) magic)`
        : ''),
    '',
    '## Source offer',
    '',
    'MIR ships this PortableGit build **unmodified** (only unused documentation, git-gui/gitk + Tcl/Tk,',
    'vim help/translations and the file(1) magic database are removed). Corresponding source code is',
    'available from upstream:',
    '',
    `- Git for Windows source at this release: ${lock.sourceTag}`,
    `- Git for Windows build scripts: ${lock.buildScripts}`,
    '',
    'The binaries here are extracted verbatim from the official Git for Windows release archive',
    'by `scripts/fetch-mingit.mjs` (lock file: `scripts/mingit.lock.json`).',
    ''
  ].join('\n')
  writeFileSync(path.join(tmpDir, 'MIR-MINGIT-NOTICE.md'), notice, 'utf8')
  writeFileSync(
    path.join(tmpDir, '.mir-mingit-stamp.json'),
    `${JSON.stringify(
      {
        component: lock.component,
        version: lock.version,
        file: asset.file,
        url: asset.url,
        sha256: asset.sha256,
        pruned: Boolean(pruneSummary),
        pruneRemovedBytes: pruneSummary?.removedBytes ?? 0,
        fetchedAt: new Date().toISOString()
      },
      null,
      2
    )}\n`,
    'utf8'
  )

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(path.dirname(destDir), { recursive: true })
  renameSync(tmpDir, destDir)
} catch (e) {
  rmSync(tmpDir, { recursive: true, force: true })
  console.error(`::error::fetch-mingit failed: ${e.message}`)
  process.exit(1)
}

log(`installed ${lock.component} ${lock.version} → ${displayPath(destDir)}`)
checkLayout(destDir)
printPaths()
