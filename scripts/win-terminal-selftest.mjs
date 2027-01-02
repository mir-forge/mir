#!/usr/bin/env node
/**
 * Windows 终端两项真机修复的静态自测：
 *   1. MinGit 接枝 usr/bin/locale.exe（消除 `bash: /usr/bin/locale: No such file or directory`）：
 *      lock 里的 graft 清单 / sha256 / requiredPaths、裁剪规则没有误删它、打包校验列了它；
 *   2. 终端内容区内边距：TerminalTab.vue 必须在 .xterm 上加 padding（不能在 .terminal-container 上加，
 *      FitAddon 不扣父容器 padding）。
 *
 * 末尾自带变异自证：把断言目标篡改后，对应审计函数必须报错（证明检查不是空跑）。
 * 跑法：node scripts/win-terminal-selftest.mjs（或 npm run win-terminal:selftest）
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
function check(cond, msg) {
  if (cond) ok(msg)
  else bad(msg)
}
const HEX64 = /^[0-9a-f]{64}$/

// --- 审计函数（接受内容，方便变异自证） --------------------------------------------------
function auditLock(lock) {
  const errs = []
  const asset = lock?.assets?.['win32-x64']
  if (!asset) return ['lock 缺少 assets["win32-x64"]']
  const files = asset.graft?.files ?? []
  const locale = files.find((f) => f.path === 'usr/bin/locale.exe')
  if (!locale) errs.push('graft.files 缺 usr/bin/locale.exe')
  else {
    if (!HEX64.test(String(locale.sha256 ?? ''))) errs.push(`usr/bin/locale.exe 的 sha256 不是 64 位十六进制：${locale.sha256}`)
    if (!String(locale.why ?? '').trim()) errs.push('usr/bin/locale.exe 缺 why 说明')
  }
  const required = asset.requiredPaths ?? []
  if (!required.includes('usr/bin/locale.exe')) errs.push('requiredPaths 缺 usr/bin/locale.exe')
  if (!required.includes('etc/profile.d/lang.sh')) errs.push('requiredPaths 缺 etc/profile.d/lang.sh（布局漂移哨兵）')
  return errs
}

function auditPruneModule({ PRUNE_FILES = [], PRUNE_DIRS = [] } = {}) {
  const errs = []
  const all = [...PRUNE_FILES, ...PRUNE_DIRS].map(([rel]) => String(rel))
  const localeHits = all.filter((rel) => /locale/i.test(rel))
  if (localeHits.length) errs.push(`裁剪清单出现 locale：${localeHits.join(', ')}`)
  const touched = all.filter((rel) => rel === 'usr/bin' || rel.startsWith('usr/bin/') || rel === 'etc' || rel.startsWith('etc/'))
  if (touched.length) errs.push(`裁剪清单碰了 usr/bin 或 etc/：${touched.join(', ')}`)
  // 反向守卫：既有裁剪项必须还在（防止误删整张清单造成空跑通过）
  for (const must of ['ucrt64/bin/git-credential-manager.exe', 'ucrt64/bin/docx2txt.exe']) {
    if (!PRUNE_FILES.some(([rel]) => rel === must)) errs.push(`既有裁剪项丢失：${must}`)
  }
  return errs
}

function auditVerifyPackage(src) {
  return src.includes("'usr/bin/locale.exe'") ? [] : ["verify-package.mjs 未把 usr/bin/locale.exe 列进 mingitRequired"]
}

function auditTerminalTab(src) {
  const errs = []
  const xterm = /\.terminal-wrap\s*:deep\(\.xterm\)\s*\{([^}]*)\}/.exec(src)
  if (!xterm) errs.push('TerminalTab.vue 缺 .terminal-wrap :deep(.xterm) 规则')
  else {
    if (!/padding\s*:\s*8px\s+12px\s*;/.test(xterm[1])) errs.push('.xterm 规则缺 padding: 8px 12px')
    if (!/box-sizing\s*:\s*border-box\s*;/.test(xterm[1])) errs.push('.xterm 规则缺 box-sizing: border-box')
  }
  const container = /\.terminal-container\s*\{([^}]*)\}/.exec(src)
  if (!container) errs.push('TerminalTab.vue 缺 .terminal-container 规则')
  else if (/\bpadding\b/.test(container[1])) errs.push('.terminal-container 规则块内不应出现 padding（FitAddon 不扣父容器 padding）')
  return errs
}

// --- 真实文件断言 --------------------------------------------------------------------
const lockPath = path.join(repoRoot, 'scripts', 'mingit.lock.json')
const lockRaw = fs.readFileSync(lockPath, 'utf8')
const lock = JSON.parse(lockRaw)
const prunePath = path.join(repoRoot, 'scripts', 'lib', 'mingit-prune.mjs')
const pruneMod = await import(pathToFileURL(prunePath).href)
const verifyPkgSrc = fs.readFileSync(path.join(repoRoot, 'scripts', 'verify-package.mjs'), 'utf8')
const terminalTabPath = path.join(repoRoot, 'src', 'renderer', 'src', 'components', 'center', 'TerminalTab.vue')
const terminalTabSrc = fs.readFileSync(terminalTabPath, 'utf8')

console.log('— 1. scripts/mingit.lock.json：接枝 usr/bin/locale.exe —')
{
  const errs = auditLock(lock)
  for (const e of errs) bad(e)
  if (!errs.length) ok('lock 的 graft.files 含 usr/bin/locale.exe（sha256 为 64 位十六进制 + why），requiredPaths 含 usr/bin/locale.exe 与 etc/profile.d/lang.sh')
  const locale = lock.assets['win32-x64'].graft.files.find((f) => f.path === 'usr/bin/locale.exe')
  check(locale?.sha256 === '0a97b541fcf3e7d1d7d811b8ddd706f5700a7ae0b80f9b144ebe94dddf9beea2', 'locale.exe 的 sha256 锁定为 PortableGit-2.56.1.2-64-bit.7z.exe 内实测值')
  check(
    lock.assets['win32-x64'].graft.files.length === 3,
    '接枝清单共 3 项（bin/bash.exe、usr/bin/bash.exe、usr/bin/locale.exe）'
  )
}

console.log('— 2. scripts/lib/mingit-prune.mjs：不碰 usr/bin 与 etc/（locale.exe 必须保留） —')
{
  const errs = auditPruneModule(pruneMod)
  for (const e of errs) bad(e)
  if (!errs.length) ok('裁剪清单未 prune locale / 未碰 usr/bin 与 etc/，且既有 GCM / docx 裁剪项仍在')
}

console.log('— 3. scripts/verify-package.mjs：打包校验列了 usr/bin/locale.exe —')
{
  const errs = auditVerifyPackage(verifyPkgSrc)
  for (const e of errs) bad(e)
  if (!errs.length) ok("verifyWinPackage 的 mingitRequired 含 'usr/bin/locale.exe'")
}

console.log('— 4. TerminalTab.vue：.xterm 上补内边距（不碰 .terminal-container） —')
{
  const errs = auditTerminalTab(terminalTabSrc)
  for (const e of errs) bad(e)
  if (!errs.length) ok('.terminal-wrap :deep(.xterm) 含 padding: 8px 12px + box-sizing: border-box，且 .terminal-container 块内无 padding')
}

console.log('— 5. 变异自证（篡改断言目标应报错） —')
{
  // 5a. lock 去掉 locale 接枝项 → 必须报错
  const mutatedLockA = JSON.parse(lockRaw)
  mutatedLockA.assets['win32-x64'].graft.files = mutatedLockA.assets['win32-x64'].graft.files.filter(
    (f) => f.path !== 'usr/bin/locale.exe'
  )
  check(auditLock(mutatedLockA).length > 0, '变异 5a：删掉 graft.files 里的 usr/bin/locale.exe → auditLock 报错')

  // 5b. lock 把 locale sha256 改成非 64 位十六进制 → 必须报错
  const mutatedLockB = JSON.parse(lockRaw)
  mutatedLockB.assets['win32-x64'].graft.files.find((f) => f.path === 'usr/bin/locale.exe').sha256 = 'deadbeef'
  check(auditLock(mutatedLockB).length > 0, '变异 5b：篡改 usr/bin/locale.exe 的 sha256 → auditLock 报错')

  // 5c. 裁剪清单加上 usr/bin/locale.exe → 必须报错
  const mutatedPrune = {
    PRUNE_FILES: [...pruneMod.PRUNE_FILES, ['usr/bin/locale.exe', 'mutation']],
    PRUNE_DIRS: pruneMod.PRUNE_DIRS
  }
  check(auditPruneModule(mutatedPrune).length > 0, '变异 5c：PRUNE_FILES 加入 usr/bin/locale.exe → auditPruneModule 报错')

  // 5d. 给 .terminal-container 加 padding（错误位置）→ 必须报错
  const mutatedCss = terminalTabSrc.replace('.terminal-container {\n  flex: 1;', '.terminal-container {\n  padding: 8px 12px;\n  flex: 1;')
  check(
    mutatedCss !== terminalTabSrc && auditTerminalTab(mutatedCss).length > 0,
    '变异 5d：给 .terminal-container 加 padding（错误位置）→ auditTerminalTab 报错'
  )
}

if (failures) {
  console.error(`\n✗ win-terminal selftest failed: ${failures} failure(s) / ${checks} checks`)
  process.exit(1)
}
console.log(`\n✓ win-terminal selftest passed: ${checks} checks`)
