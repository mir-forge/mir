#!/usr/bin/env node
/**
 * Windows selftest 白名单（`npm run selftest:win`）。
 *
 * 背景：`npm run selftest` 的长链里有若干条是 POSIX-only（符号链接 / chmod / cp / ln / 只对
 * spawn-helper 有意义的断言），在 windows-latest 上必红。这里显式列出**跳过的项与原因**，
 * 其余全部照跑 —— 不允许整体 `process.exit(0)` 敷衍，也不允许悄悄漏跑（链里每一项必须落在
 * 「跑」或「跳过并写明原因」两者之一，白名单里写了链上不存在的 key 也会直接报错）。
 *
 * 用法：
 *   node scripts/win-selftest.mjs            # 跑 Windows 白名单里的全部 selftest
 *   node scripts/win-selftest.mjs --list     # 只打印「跑 / 跳过」清单
 *   node scripts/win-selftest.mjs --only a,b # 只跑指定 key（调试用）
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

/** 从 `selftest` 长链里取出全部 key（保持顺序）——新增 selftest 自动纳入，不会漏跑。 */
function chainKeys() {
  const chain = String(pkg.scripts.selftest || '')
  return chain
    .split('&&')
    .map((part) => part.trim())
    .map((part) => part.replace(/^npm run --silent /, '').trim())
    .filter(Boolean)
}

/**
 * Windows 上**不跑**的项（白名单，必须写明原因）。
 * 键 = package.json scripts 里的 selftest key。
 */
export const WINDOWS_SKIP = {
  'pty-spawn:selftest':
    'POSIX spawn-helper 专属回归：Windows 走 ConPTY 根本没有 spawn-helper（脚本自身在 win32 上也会 skip，这里直接不跑）',
  'pty-spawn:selftest-mutation':
    '同上；且夹具用 symlinkSync(node_modules)（Windows 非管理员 / 未开开发者模式不能建符号链接）',
  'doc-preview:selftest':
    "夹具 symlinkSync('/etc/passwd') 与 symlinkSync('/etc')：Windows 没有 /etc，建符号链接也需要特权",
  'markdown-view-mode:selftest': '夹具 symlinkSync(node_modules)（Windows 需要管理员或开发者模式）',
  'system-resources:selftest':
    '夹具 symlinkSync + 大量 POSIX 路径断言（/tmp 等）；Windows 分支尚未在真机验证过',
  'browser-downloads:selftest':
    '用 chmodSync(dir, 0o000) 造「无权限目录」：Windows 上 chmod 只影响只读位，断言不成立',
  'remote-project:selftest-mutation': '夹具 symlinkSync(node_modules)',
  'remote-agent-exec:selftest-mutation': '夹具 symlinkSync(node_modules)',
  'usage-dashboard:selftest': '变异自证用 `cp -R` / `ln -s`（Windows 没有这些命令）'
}

/** 不在 selftest 长链里、但 Windows 上一定要跑的纯逻辑自测（显式补上）。 */
export const WINDOWS_EXTRA = ['pty-shell:selftest', 'win-launch:selftest']

const args = process.argv.slice(2)
const listOnly = args.includes('--list')
const onlyArg = args.find((a) => a.startsWith('--only='))
const only = onlyArg ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : null

const chain = chainKeys()
const allKeys = [...chain, ...WINDOWS_EXTRA.filter((k) => !chain.includes(k))]

// 白名单自检：写了链上不存在的 key = 拼错或脚本已删，直接报错而不是静默跳过
const unknownSkips = Object.keys(WINDOWS_SKIP).filter((k) => !allKeys.includes(k))
if (unknownSkips.length) {
  console.error(`::error::WINDOWS_SKIP 里有不存在的 selftest key：${unknownSkips.join(', ')}`)
  process.exit(1)
}
const missingScripts = allKeys.filter((k) => !pkg.scripts[k])
if (missingScripts.length) {
  console.error(`::error::package.json 缺少 selftest script：${missingScripts.join(', ')}`)
  process.exit(1)
}

const skipped = allKeys.filter((k) => k in WINDOWS_SKIP)
const runnable = allKeys.filter((k) => !(k in WINDOWS_SKIP))
const toRun = only ? runnable.filter((k) => only.includes(k)) : runnable

console.log(`[selftest:win] 总 ${allKeys.length} 项：跑 ${toRun.length} 项，跳过 ${skipped.length} 项（POSIX-only）`)
for (const key of skipped) console.log(`  SKIP  ${key} — ${WINDOWS_SKIP[key]}`)
if (listOnly) {
  for (const key of runnable) console.log(`  RUN   ${key}`)
  process.exit(0)
}

const failures = []
let index = 0
const startedAt = Date.now()
for (const key of toRun) {
  index += 1
  const label = `[${String(index).padStart(2)}/${toRun.length}] ${key}`
  const t0 = Date.now()
  console.log(`\n===== ${label} =====`)
  const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', '--silent', key], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
    // Windows 上 Node 22 不允许无 shell 直接 spawn .cmd（EINVAL）
    shell: process.platform === 'win32',
    timeout: 600_000
  })
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  if (res.status === 0) {
    console.log(`----- OK   ${key} (${secs}s)`)
  } else {
    const why = res.error ? `error=${res.error.message}` : `status=${res.status}${res.signal ? ` signal=${res.signal}` : ''}`
    console.log(`----- FAIL ${key} (${secs}s) ${why}`)
    failures.push(`${key} (${why})`)
  }
}

const total = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\n[selftest:win] 完成：${toRun.length - failures.length}/${toRun.length} 通过，跳过 ${skipped.length} 项，用时 ${total}s`)
if (failures.length) {
  console.error(`::error::selftest:win 失败 ${failures.length} 项：`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('[selftest:win] 全部通过')
