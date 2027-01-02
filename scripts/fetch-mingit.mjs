#!/usr/bin/env node
/**
 * 拉取 Git for Windows 的 **MinGit** + 从同版本 PortableGit 接枝 bash 与 locale，校验 sha256、解压、裁剪，
 * 落到 `resources/mingit`（Windows 打包内置 git + bash + coreutils）。
 *
 * 为什么是「MinGit + 接枝」而不是 PortableGit（上一版）或纯 MinGit：
 *   - 纯 MinGit（122MB）**没有 `bin/bash.exe`**（整个 `bin/` 目录都不存在），而 pi 的 bash 工具
 *     需要真 bash（`shellPath` 认 `bash.exe` 这个名字，且需要启动器设好 MSYSTEM/PATH）；
 *   - PortableGit 齐全但太大（裁剪后仍有 333.5MB，用户已否决）；
 *   - 所以：MinGit 作底（git + coreutils + MSYS2 运行时）+ 从同版本 PortableGit 归档里只取
 *     3 个小文件（`bin/bash.exe` 44KB 启动器、`usr/bin/bash.exe` 2.4MB 本体、
 *     `usr/bin/locale.exe` 44KB 的 MSYS2 locale），再裁掉 credential manager 整套、文档与
 *     .docx 工具 → 约 71MB；
 *   - **为什么还要接枝 `usr/bin/locale.exe`**：MinGit 自带 `etc/profile.d/lang.sh`（登录 bash 会 source），
 *     它在没设 LC_ALL/LC_CTYPE/LANG 时 `exec /usr/bin/locale -uU` 定 LANG；MIR 在 win32 上刻意
 *     不设任何 LC_* / LANG（MSYS2 没有 en_US.UTF-8 locale），而 MinGit 没带 locale.exe →
 *     每次登录终端与 Agent 的 `bash -lc` 都报 `bash: /usr/bin/locale: No such file or directory`。
 *
 * 设计取舍：
 *   - **二进制不入库**：仓库只保留脚本 + `scripts/mingit.lock.json`（两个归档的来源 / sha256 /
 *     大小 / 接枝文件清单 + 各自 sha256 / 期望布局）；
 *   - **下载即校验**：base 与 graft 两个归档都先按 lock 的 sha256 + size 校验，再解压；
 *   - **接枝后逐个校验 sha256**：从 PortableGit 里拷出来的每个文件都按 lock 里记录的 sha256 核对；
 *   - **裁剪**：按 `scripts/lib/mingit-prune.mjs`（删 GCM 整套 + 文档 + 编辑 etc/gitconfig），
 *     裁剪后再核对 requiredPaths，防止把 git / bash 剪坏；
 *   - **原子替换**：先解到 `resources/mingit.tmp-<pid>`，校验通过后再替换目标目录；
 *   - **GPLv2 合规**：官方归档自带 `LICENSE.txt`（强制校验存在），脚本另写
 *     `MIR-MINGIT-NOTICE.md`（版本 / 两个来源 / 源码获取链接 / 校验值 / 接枝与裁剪说明）。
 *
 * 解压器：
 *   - base（zip）：`scripts/lib/zip.mjs`（零依赖，跨平台）；
 *   - graft（PortableGit `*.7z.exe` 自解压包）：Windows 上直接跑 `-y -o<dir>`（不需要装 7-Zip）；
 *     macOS / Linux 上需要本机有 `7zz` / `7z` / `7za`，本机验证可用 `MIR_MINGIT_7Z="npx -y 7z-wasm"`
 *     覆盖解压命令（CI 只在 windows-latest 打包，所以这不是运行时依赖）。
 *
 * 用法：
 *   node scripts/fetch-mingit.mjs                    # 需要时下载 + 解压 + 接枝 + 裁剪（已就位则跳过）
 *   node scripts/fetch-mingit.mjs --force            # 强制重来
 *   node scripts/fetch-mingit.mjs --no-prune         # 解压 + 接枝但不裁剪（调试裁剪规则用）
 *   node scripts/fetch-mingit.mjs --verify-only      # 只校验已安装目录的 requiredPaths
 *   node scripts/fetch-mingit.mjs --prune-only       # 只对已解压目录（--dest 或默认目标）应用裁剪
 *   node scripts/fetch-mingit.mjs --print-paths      # 打印关键可执行文件路径后退出
 *   node scripts/fetch-mingit.mjs --archive <zip> --graft-archive <7z.exe>   # 用本地归档（不下载，仍校验）
 *   node scripts/fetch-mingit.mjs --dest <dir>       # 换目标目录（默认 lock.dest）
 *   node scripts/fetch-mingit.mjs --asset <key>      # 换 lock.assets 里的资产（默认 win32-x64）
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
  graftArchive: null,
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
  else if (arg === '--graft-archive') opts.graftArchive = process.argv[++i]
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
const base = asset.base
const graft = asset.graft
if (!base || !graft) {
  console.error('[mingit] lock v2 需要 asset.base 与 asset.graft（MinGit + PortableGit 接枝）')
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
const alreadyInstalled = stamp?.baseSha256 === base.sha256
  && stamp?.graftSha256 === graft.sha256
  && asset.requiredPaths.every((rel) => existsSync(path.join(destDir, rel)))
if (alreadyInstalled && !opts.force) {
  log(
    `already installed: ${displayPath(destDir)} (${lock.version}, base ${base.sha256.slice(0, 12)}…, graft ${graft.sha256.slice(0, 12)}…)`
  )
  checkLayout(destDir)
  printPaths()
  process.exit(0)
}

// --- 归档：本地 / 缓存 / 下载 -----------------------------------------------------
function verifyArchive(filePath, source, label) {
  if (!existsSync(filePath)) throw new Error(`${label} archive not found: ${filePath}`)
  const size = statSync(filePath).size
  if (source.size && size !== source.size) {
    throw new Error(`${label} archive size mismatch for ${path.basename(filePath)}: got ${size}, expected ${source.size}`)
  }
  const actual = sha256File(filePath)
  if (actual !== source.sha256) {
    throw new Error(
      `${label} archive sha256 mismatch for ${path.basename(filePath)}:\n  got      ${actual}\n  expected ${source.sha256}`
    )
  }
}

async function downloadArchive(source, targetPath, label) {
  mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.part`
  rmSync(tmpPath, { force: true })
  log(`downloading ${label}: ${source.url}`)
  let lastLogged = 0
  try {
    const res = await fetch(source.url, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    const total = Number(res.headers.get('content-length') || source.size || 0)
    let received = 0
    const body = Readable.fromWeb(res.body)
    body.on('data', (chunk) => {
      received += chunk.length
      const now = Date.now()
      if (total && now - lastLogged > 3000) {
        lastLogged = now
        log(`  ${label} ${(received / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`)
      }
    })
    await pipeline(body, createWriteStream(tmpPath))
    renameSync(tmpPath, targetPath)
    log(`downloaded ${label}: ${(statSync(targetPath).size / 1024 / 1024).toFixed(1)} MB`)
  } catch (e) {
    rmSync(tmpPath, { force: true })
    throw e
  }
}

/** 定位某个归档：显式本地路径 → 缓存 → 下载（下载后统一走 verifyArchive 校验）。 */
async function resolveArchive(source, overridePath, label) {
  let archivePath
  if (overridePath) {
    archivePath = path.resolve(process.cwd(), overridePath)
    log(`using local ${label} archive ${archivePath}`)
  } else {
    archivePath = path.join(cacheDir, source.file)
    if (existsSync(archivePath)) {
      log(`using cached ${label} archive ${displayPath(archivePath)}`)
    } else {
      await downloadArchive(source, archivePath, label)
    }
  }
  verifyArchive(archivePath, source, label)
  log(`${label} sha256 ok: ${source.sha256.slice(0, 16)}…`)
  return archivePath
}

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

function extractBaseZip(file, targetDir) {
  const zip = openZip(file)
  const { files } = zip.extractTo(targetDir, { strip: base.strip ?? 0 })
  log(`extracted base: ${files} files (zip)`)
}

/**
 * 解压 PortableGit 的 7z 自解压包到 targetDir（只为取 graft 文件）。
 * Windows：直接跑自解压 exe（`-y -o<dir>`），不需要 7-Zip；其他平台用 7z 命令行。
 */
function extractGraftArchive(file, targetDir) {
  if (graft.archive !== '7z-sfx') throw new Error(`unsupported graft archive kind: ${graft.archive}`)
  if (process.platform === 'win32' && !process.env.MIR_MINGIT_7Z) {
    const r = spawnSync(file, ['-y', `-o${targetDir}`], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`${path.basename(file)} self-extract failed with status ${r.status}`)
    // 有些 7z SFX 桩会先返回再在后台解压：等第一个 graft 文件落盘（最多 30s），
    // 避免紧接着的 applyGraft 因为竞态报「graft file missing in archive」。
    const probe = path.join(targetDir, graft.files[0].path)
    const deadline = Date.now() + 30_000
    while (!existsSync(probe) && Date.now() < deadline) {
      spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 250)'])
    }
    log('extracted graft archive (7z-sfx self-extractor)')
    return
  }
  const cmd = resolve7zCommand()
  if (!cmd) {
    throw new Error(
      '解压 graft 的 7z-sfx 需要 7z/7za/7zz（Windows 上可直接跑自解压 exe，无需 7z）。' +
        '非 Windows 本机可设置 MIR_MINGIT_7Z（如 "npx -y 7z-wasm"）来指定解压命令。'
    )
  }
  const r = spawnSync(cmd[0], [...cmd.slice(1), 'x', '-y', `-o${targetDir}`, file], { stdio: 'inherit' })
  if (r.error) throw new Error(`cannot run ${cmd.join(' ')}: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${cmd.join(' ')} failed with status ${r.status}`)
  log(`extracted graft archive (${cmd.join(' ')})`)
}

/** 从解压出来的 PortableGit 里按 lock 清单拷 graft 文件进 MinGit 树，并逐个校验 sha256。 */
function applyGraft(graftRootDir, targetDir) {
  for (const item of graft.files) {
    const src = path.join(graftRootDir, item.path)
    if (!existsSync(src)) throw new Error(`graft file missing in archive: ${item.path}`)
    const actual = sha256File(src)
    if (item.sha256 && actual !== item.sha256) {
      throw new Error(`graft file sha256 mismatch for ${item.path}:\n  got      ${actual}\n  expected ${item.sha256}`)
    }
    const dst = path.join(targetDir, item.path)
    mkdirSync(path.dirname(dst), { recursive: true })
    writeFileSync(dst, readFileSync(src))
    log(`grafted ${item.path} (${(statSync(dst).size / 1024).toFixed(1)} KB)`)
  }
}

// --- 主流程 --------------------------------------------------------------------
let basePath
let graftPath
try {
  basePath = await resolveArchive(base, opts.archive, 'base')
  graftPath = await resolveArchive(graft, opts.graftArchive, 'graft')
} catch (e) {
  console.error(`::error::${e.message}`)
  process.exit(1)
}

const tmpDir = `${destDir}.tmp-${process.pid}`
const graftTmpDir = `${destDir}.graft-${process.pid}`
rmSync(tmpDir, { recursive: true, force: true })
rmSync(graftTmpDir, { recursive: true, force: true })
mkdirSync(tmpDir, { recursive: true })
mkdirSync(graftTmpDir, { recursive: true })
let pruneSummary = null
try {
  extractBaseZip(basePath, tmpDir)

  extractGraftArchive(graftPath, graftTmpDir)
  applyGraft(graftTmpDir, tmpDir)
  rmSync(graftTmpDir, { recursive: true, force: true })

  if (shouldPrune()) {
    const result = pruneTree(tmpDir)
    pruneSummary = {
      removedFiles: result.removedFiles,
      removedBytes: result.removedBytes,
      keptBytes: result.after.bytes,
      keptFiles: result.after.files,
      droppedSections: result.configEdits?.droppedSections ?? []
    }
    console.log(formatPruneReport(result))
  } else {
    log('prune skipped (--no-prune)')
  }

  const { missingRequired } = checkLayout(tmpDir, { quiet: true })
  if (missingRequired.length) {
    throw new Error(
      `解压/接枝后缺少必要文件：${missingRequired.join(', ')}（归档布局变了，或裁剪规则剪过头了 —— 核对 scripts/mingit.lock.json / scripts/lib/mingit-prune.mjs）`
    )
  }

  // 写入 GPLv2 说明文件（LICENSE.txt 由官方归档自带，已在 requiredPaths 里强制校验）
  const licensePath = path.join(tmpDir, 'LICENSE.txt')
  const kept = measureTree(tmpDir)
  const graftLines = graft.files.map(
    (f) => `  - \`${f.path}\` — ${f.why} (sha256 ${f.sha256.slice(0, 16)}…)`
  )
  const notice = [
    '# Bundled component: Git for Windows MinGit (+ bash grafted from PortableGit)',
    '',
    `- Component : ${lock.component} (${base.file} + ${graft.file})`,
    `- Version   : ${lock.version} (Git for Windows release ${lock.releaseTag})`,
    `- Upstream  : ${lock.source}`,
    `- License   : ${lock.license} — full text in LICENSE.txt (${existsSync(licensePath) ? `${statSync(licensePath).size} bytes, sha256 ${sha256File(licensePath).slice(0, 16)}…` : 'MISSING'})`,
    `- Base archive  : ${base.url}`,
    `- Base sha256   : ${base.sha256}`,
    `- Graft archive : ${graft.url}`,
    `- Graft sha256  : ${graft.sha256}`,
    `- Bundled size  : ${(kept.bytes / 1024 / 1024).toFixed(1)} MB / ${kept.files} files` +
      (pruneSummary
        ? ` (trimmed from ${((kept.bytes + pruneSummary.removedBytes) / 1024 / 1024).toFixed(1)} MB by removing the Git Credential Manager stack, docs and the mingw64 shim)`
        : ''),
    '',
    '## Grafted files (from the same Git for Windows release, unmodified)',
    '',
    ...graftLines,
    '',
    '## Local modifications',
    '',
    '- Removed the Git Credential Manager stack (git-credential-manager.exe, libSkiaSharp.dll,',
    '  av_libglesv2.dll, libHarfBuzzSharp.dll, msalruntime.dll, git-credential-helper-selector.exe)',
    '  the docs under ucrt64/doc + ucrt64/share/doc, the mingw64/ shim and the .docx helpers',
    '  (docx2txt / docx-strip-pii, whose astextplain wrapper needs the 10MB file(1) magic db).',
    '- Edited etc/gitconfig: dropped the [credential], [include] and [diff "astextplain"] sections',
    '  (they referenced the removed credential manager / an external Git install / a missing script).',
    '- No binary was modified.',
    '',
    '## Source offer',
    '',
    'Corresponding source code is available from upstream:',
    '',
    `- Git for Windows source at this release: ${lock.sourceTag}`,
    `- Git for Windows build scripts: ${lock.buildScripts}`,
    '',
    'The binaries here are extracted verbatim from the official Git for Windows release archives',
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
        baseFile: base.file,
        baseSha256: base.sha256,
        graftFile: graft.file,
        graftSha256: graft.sha256,
        graftedFiles: graft.files.map((f) => f.path),
        pruned: Boolean(pruneSummary),
        pruneRemovedBytes: pruneSummary?.removedBytes ?? 0,
        droppedConfigSections: pruneSummary?.droppedSections ?? [],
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
  rmSync(graftTmpDir, { recursive: true, force: true })
  console.error(`::error::fetch-mingit failed: ${e.message}`)
  process.exit(1)
}

log(`installed ${lock.component} ${lock.version} → ${displayPath(destDir)}`)
checkLayout(destDir)
printPaths()
