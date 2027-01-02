#!/usr/bin/env node
/**
 * 下载 Git for Windows 的 MinGit 并解压到 `resources/mingit`（Windows 打包用）。
 *
 * 设计取舍：
 *   - **二进制不入库**：解压后 ~123MB / 300+ 文件，进 git 只会把仓库撑爆；仓库里只保留
 *     脚本 + `scripts/mingit.lock.json`（版本 / URL / sha256 / 期望布局），按需下载。
 *   - **下载即校验**：先按 lock 里的 sha256 校验归档，再解压；解压后再核对期望布局
 *     （cmd/git.exe、usr/bin/sh.exe、LICENSE.txt 必须存在）。
 *   - **缓存**：归档落在 `.mingit-cache/`（已 gitignore），重复执行不会重复下载。
 *   - **原子替换**：先解到 `resources/mingit.tmp-<pid>` 校验通过后再替换目标目录，
 *     半途失败不会留下一个「看起来装好了」的半成品。
 *   - **GPLv2 合规**：MinGit 是 GPLv2，官方 zip 自带 LICENSE.txt；脚本额外生成
 *     `MIR-MINGIT-NOTICE.md`（版本 / 来源 / 源码获取链接 / 校验值），随 extraResources 进包。
 *
 * 用法：
 *   node scripts/fetch-mingit.mjs                 # 需要时下载 + 解压（已装且校验值一致则跳过）
 *   node scripts/fetch-mingit.mjs --force         # 强制重新解压
 *   node scripts/fetch-mingit.mjs --verify-only   # 只校验已安装目录
 *   node scripts/fetch-mingit.mjs --print-paths   # 打印关键可执行文件路径后退出
 *   node scripts/fetch-mingit.mjs --archive <zip> # 用本地归档（不下载，仍校验 sha256）
 *   node scripts/fetch-mingit.mjs --dest <dir>    # 换解压目标（默认 lock.dest）
 *   node scripts/fetch-mingit.mjs --asset <key>   # 换 lock.assets 里的资产（默认 win32-x64）
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { openZip } from './lib/zip.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK_PATH = path.join(ROOT, 'scripts', 'mingit.lock.json')

const opts = { force: false, verifyOnly: false, printPaths: false, archive: null, dest: null, asset: 'win32-x64' }
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  if (arg === '--force') opts.force = true
  else if (arg === '--verify-only') opts.verifyOnly = true
  else if (arg === '--print-paths') opts.printPaths = true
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
  git: 'cmd/git.exe',
  sh: 'usr/bin/sh.exe',
  bash: 'bin/bash.exe',
  usrBin: 'usr/bin'
}

function checkLayout(dir, { quiet = false } = {}) {
  const missingRequired = asset.requiredPaths.filter((rel) => !existsSync(path.join(dir, rel)))
  const missingOptional = (asset.optionalPaths || []).filter((rel) => !existsSync(path.join(dir, rel)))
  if (!quiet) {
    for (const rel of missingOptional) {
      if (rel === 'bin/bash.exe') {
        // GitHub Actions 认 ::warning:: 注解；本地就是一条普通警告。
        console.warn(
          '::warning::resources/mingit/bin/bash.exe 不存在 —— 官方 MinGit zip 本身不含 bash（只有 usr/bin/sh.exe = dash）。' +
            'Agent 的 bash 工具若需要真 bash，请改用 PortableGit-*-64-bit.7z.exe 或依赖系统安装的 Git Bash。'
        )
      } else {
        console.warn(`::warning::可选路径缺失：${rel}`)
      }
    }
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

if (opts.printPaths) {
  printPaths()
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
    throw new Error(`sha256 mismatch for ${path.basename(filePath)}:\n  got      ${actual}\n  expected ${asset.sha256}`)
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
      if (total && now - lastLogged > 2000) {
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

// --- 解压（先到临时目录，校验通过再替换） ------------------------------------------
function extract7zSfx(file, targetDir) {
  // PortableGit 的 *.7z.exe 是 7z 自解压包：Windows 上可直接 `-y -o<dir>` 静默解压，
  // 其他平台需要本机有 7z/7za/7zz。
  if (process.platform === 'win32') {
    const r = spawnSync(file, ['-y', `-o${targetDir}`], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`${path.basename(file)} self-extract failed with status ${r.status}`)
    return
  }
  for (const bin of ['7zz', '7z', '7za']) {
    const probe = spawnSync(bin, ['--help'], { stdio: 'ignore' })
    if (probe.error) continue
    const r = spawnSync(bin, ['x', '-y', `-o${targetDir}`, file], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`${bin} failed with status ${r.status}`)
    return
  }
  throw new Error('解压 7z-sfx 需要 7z/7za/7zz（Windows 上可直接跑自解压 exe，无需 7z）')
}

const tmpDir = `${destDir}.tmp-${process.pid}`
rmSync(tmpDir, { recursive: true, force: true })
mkdirSync(tmpDir, { recursive: true })
try {
  if (asset.archive === 'zip') {
    const zip = openZip(archivePath)
    const { files } = zip.extractTo(tmpDir, { strip: asset.strip ?? 0 })
    log(`extracted ${files} files`)
  } else if (asset.archive === '7z-sfx') {
    extract7zSfx(archivePath, tmpDir)
    log('extracted (7z-sfx)')
  } else {
    throw new Error(`unsupported archive kind: ${asset.archive}`)
  }

  const { missingRequired } = checkLayout(tmpDir, { quiet: true })
  if (missingRequired.length) {
    throw new Error(
      `解压后缺少必要文件：${missingRequired.join(', ')}（归档布局可能变了，请核对 scripts/mingit.lock.json）`
    )
  }

  // 写入 GPLv2 说明文件（LICENSE.txt 由官方 zip 自带，已在 requiredPaths 里强制校验）
  const licensePath = path.join(tmpDir, 'LICENSE.txt')
  const notice = [
    '# Bundled component: Git for Windows MinGit',
    '',
    `- Component : ${lock.component} (${asset.file})`,
    `- Version   : ${lock.version} (Git for Windows release ${lock.releaseTag})`,
    `- Upstream  : ${lock.source}`,
    `- License   : ${lock.license} — full text in LICENSE.txt (${existsSync(licensePath) ? `${statSync(licensePath).size} bytes, sha256 ${sha256File(licensePath).slice(0, 16)}…` : 'MISSING'})`,
    `- Archive   : ${asset.url}`,
    `- Archive sha256 : ${asset.sha256}`,
    '',
    '## Source offer',
    '',
    'MIR ships this MinGit build **unmodified**. Corresponding source code is available from upstream:',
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
