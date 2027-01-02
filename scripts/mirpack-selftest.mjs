#!/usr/bin/env node
/**
 * `.mirpack` 数据导入导出格式核心 + 主进程打包/解包/快照/导入执行 自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖：
 *   1. 数据域注册表 / 预设 / 域选择 / 硬黑名单 / 逻辑路径安全校验
 *   2. manifest 序列化 + 校验（含 formatVersion 过高拒绝、非法条目拒绝）
 *   3. computeDiff（新增 / 覆盖 / 相同 / 冲突）
 *   4. mergeDomain 按 id 合并（agents / mcpServers / projects / schedules / tasks）与三种策略
 *   5. 凭据字段：未勾选 credentials 时整条不导出；导入时缺失的凭据字段保留本地值
 *   6. substituteRoots / restoreRoots 往返
 *   7. tar 长路径（>255 字节，GNU LongLink）往返
 *   8. 加密容器往返（含错误口令 / 缺口令 / 未加密裸包）
 *   9. sha256 校验失败整体拒绝
 *  10. 端到端：buildPack → unpackBuffer → inspectImport → applyImport → rollback
 *      + 写入失败自动回滚 + 快照保留最近 5 份 + 黑名单文件永不进包
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-mirpack-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    const result = await fn()
    if (result === false) throw new Error('断言为假')
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.error(`  FAIL  ${name} -> ${error?.message ?? error}`)
  }
}

/** Windows 上 restoreRoots / resolveLogicalPath 产出本机分隔符（\\），夹具与期望值写的是 POSIX 形态 —— 比较前统一归一化。 */
const posix = (v) => (typeof v === 'string' ? v.replace(/\\/g, '/') : v)
const posixDeep = (v) => JSON.parse(JSON.stringify(v), (_k, x) => posix(x))

function assert(cond, message) {
  if (!cond) throw new Error(message || 'assertion failed')
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${message || 'not equal'}: actual=${a} expected=${b}`)
}

function assertThrows(fn, pattern, message) {
  let threw = false
  try {
    fn()
  } catch (error) {
    threw = true
    if (pattern && !pattern.test(String(error?.message ?? error))) {
      throw new Error(`${message || 'error mismatch'}: ${error?.message ?? error}`)
    }
  }
  if (!threw) throw new Error(`${message || 'expected throw'}: 没有抛错`)
}

async function assertRejects(fn, pattern, message) {
  let threw = false
  try {
    await fn()
  } catch (error) {
    threw = true
    if (pattern && !pattern.test(String(error?.message ?? error))) {
      throw new Error(`${message || 'error mismatch'}: ${error?.message ?? error}`)
    }
  }
  if (!threw) throw new Error(`${message || 'expected reject'}: 没有抛错`)
}

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function fakeStore(initial) {
  const map = new Map(Object.entries(initial ?? {}))
  return {
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, value),
    delete: (key) => map.delete(key),
    dump: () => Object.fromEntries(map)
  }
}

try {
  writeFileSync(
    join(work, 'entry.ts'),
    [
      `export * from ${JSON.stringify(join(root, 'src/shared/mirpack.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/main/hotTar.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/main/dataTransfer/pack.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/main/dataTransfer/unpack.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/main/dataTransfer/snapshot.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/main/dataTransfer/apply.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src/renderer/src/components/settings/dataTransferUi.ts'))}`,
      ''
    ].join('\n')
  )
  const outFile = join(work, 'mirpack.cjs')
  execFileSync(
    resolveEsbuildBin(root),
    [join(work, 'entry.ts'), '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
    { cwd: root, stdio: 'pipe' }
  )

  const M = require(outFile)
  const {
    MIRPACK_DOMAINS,
    MIRPACK_PRESETS,
    MIRPACK_FORMAT_VERSION,
    DEFAULT_MIRPACK_PRESET,
    getDomainSpec,
    domainsForPreset,
    resolveSelectedDomains,
    requiresEncryption,
    blacklistReason,
    isSafeLogicalPath,
    toLogicalPath,
    resolveLogicalPath,
    buildManifest,
    validateManifest,
    computeDiff,
    mergeDomain,
    mergeDomainDetailed,
    stripCredentials,
    preserveCredentials,
    substituteRoots,
    restoreRoots,
    sha256Hex,
    createContainer,
    parseContainer,
    parseContainerHeader,
    isEncryptedContainer,
    createTarBuffer,
    parseTarBuffer,
    buildPack,
    checkPackEncryption,
    isLogicalAllowedForDomain,
    planImport,
    collectDomainEntries,
    defaultPackFileName,
    unpackBuffer,
    createSnapshot,
    rollbackSnapshot,
    listSnapshots,
    pruneSnapshots,
    inspectImport,
    applyImport,
    validateExportForm,
    buildExportRequest,
    initialCustomDomains,
    defaultStrategyMap,
    buildPerDomain,
    allDomainsSkipped,
    countAppliedEntries,
    pickRestartDomains,
    formatBytes,
    formatLocalTime,
    STRATEGY_OPTIONS,
    DEFAULT_MERGE_STRATEGY
  } = M

  // -------------------------------------------------------------------------
  console.log('\n[1] 数据域注册表 / 预设 / 黑名单 / 逻辑路径')
  // -------------------------------------------------------------------------

  await check('14 个数据域且 id 与方案一致', () => {
    const ids = MIRPACK_DOMAINS.map((spec) => spec.id)
    assertEqual(ids, [
      'settings',
      'models',
      'agents',
      'remote',
      'projects',
      'memory',
      'skills',
      'notes',
      'tasks',
      'userscripts',
      'browser',
      'workspace',
      'plugins',
      'credentials'
    ])
  })

  await check('credentials 默认不导出且强制加密；browser/workspace 默认不勾选', () => {
    const creds = getDomainSpec('credentials')
    assert(creds.defaultIncluded === false, 'credentials 不应默认勾选')
    assert(creds.forceEncryption === true, 'credentials 必须强制加密')
    assert(getDomainSpec('browser').defaultIncluded === false, 'browser 默认不勾选')
    assert(getDomainSpec('workspace').defaultIncluded === false, 'workspace 默认不勾选')
    assert(getDomainSpec('settings').defaultIncluded === true, 'settings 默认勾选')
  })

  await check('skills 域指向 ~/.agents/skills（不是 ~/.mir/skills）', () => {
    const skills = getDomainSpec('skills')
    assertEqual(skills.files.map((f) => `${f.root}/${f.path}`), ['home/.agents/skills'])
  })

  await check('凭据字段路径已声明（models apiKey / agents env / schedules webhookToken）', () => {
    assertEqual(getDomainSpec('models').credentialPaths, ['apiKey', 'models[].apiKey', 'providers[].apiKey'])
    assertEqual(getDomainSpec('agents').credentialPaths, ['agents[].env', 'mcpServers[].env'])
    assert(getDomainSpec('tasks').credentialPaths.includes('jobs[].webhookToken'), 'schedules webhookToken')
    assertEqual(getDomainSpec('credentials').storeKeys, [
      'remote.qqCreds',
      'remote.feishuCreds',
      'remote.wechatCreds',
      'remote.telegramCreds',
      'remote.webToken',
      'remote.hostKeys'
    ])
  })

  await check('预设：config ⊂ knowledge ⊂ full，且都不含 credentials', () => {
    const config = domainsForPreset('config')
    const knowledge = domainsForPreset('knowledge')
    const full = domainsForPreset('full')
    assertEqual(config, ['settings', 'models', 'agents', 'remote', 'projects'])
    assert(config.every((id) => knowledge.includes(id)), 'config 应被 knowledge 包含')
    assert(knowledge.every((id) => full.includes(id)), 'knowledge 应被 full 包含')
    assertEqual(knowledge.length - config.length, 5)
    assertEqual(full.length - knowledge.length, 3)
    for (const preset of MIRPACK_PRESETS) {
      assert(!preset.domains.includes('credentials'), `${preset.id} 不应包含 credentials`)
    }
    assertEqual(DEFAULT_MIRPACK_PRESET, 'knowledge')
  })

  await check('resolveSelectedDomains：显式 domains 优先、未知 id 忽略、顺序稳定', () => {
    assertEqual(resolveSelectedDomains({ preset: 'config' }), [
      'settings',
      'models',
      'agents',
      'remote',
      'projects'
    ])
    assertEqual(
      resolveSelectedDomains({ preset: 'full', domains: ['projects', 'settings', 'nope'] }),
      ['settings', 'projects']
    )
    assertEqual(resolveSelectedDomains({ preset: 'unknown-preset' }).length, 10)
  })

  await check('requiresEncryption：只有勾选 credentials 才强制加密', () => {
    assert(requiresEncryption(['settings', 'credentials']) === true)
    assert(requiresEncryption(['settings', 'models']) === false)
  })

  await check('硬黑名单：Chromium/热更/node_modules/vault/凭据文件', () => {
    assert(blacklistReason('userData/Partitions/browser/Cookies'), 'Partitions')
    assert(blacklistReason('userData/Local Storage/leveldb/000001.log'), 'Local Storage')
    assert(blacklistReason('userData/IndexedDB/file__0.indexeddb.leveldb/1'), 'IndexedDB')
    assert(blacklistReason('userData/hot-updates/abc/core.tar.gz'), 'hot-updates')
    assert(blacklistReason('userData/update-cache/x.bin'), 'update-cache')
    assert(blacklistReason('userData/Code Cache/js/1'), 'Code Cache')
    assert(blacklistReason('userData/GPUCache/1'), 'GPUCache')
    assert(blacklistReason('userData/plugins/mir-x/node_modules/a/index.js'), 'node_modules')
    assert(blacklistReason('userData/acp-chats-index/db.sqlite'), 'acp-chats-index')
    assert(blacklistReason('home/.mir/mir-vault/vault.enc'), 'mir-vault')
    assert(blacklistReason('home/.pi/agent/auth.json'), 'pi auth.json')
    assert(blacklistReason('userData/userscripts/cache/a.js'), 'userscripts cache')
    assert(blacklistReason('home/.mir/assistant-memory.md') === null, 'memory 不应被拦')
    assert(blacklistReason('userData/plugin-data/mir-note/notes/a.md') === null, 'notes 不应被拦')
  })

  await check('黑名单：ingress.json / ingress.token / mir-mail accounts 仅在 credentials 下放行', () => {
    for (const path of [
      'home/.mir/ingress.json',
      'userData/assistant-schedules/ingress.token',
      'userData/plugin-data/mir-mail/accounts.json'
    ]) {
      assert(blacklistReason(path) !== null, `${path} 默认应被拦`)
      assert(blacklistReason(path, { allowCredentials: true }) === null, `${path} 在凭据域应放行`)
    }
    // 云端 SSO 凭据永不导出
    assert(
      blacklistReason('userData/plugin-data/mir-cloud-dev/sso-abc.json', { allowCredentials: true }) !== null,
      'sso-*.json 永不放行'
    )
  })

  await check('逻辑路径安全校验 + root 还原', () => {
    assert(isSafeLogicalPath('home/.mir/assistant-memory.md'))
    assert(isSafeLogicalPath('userData/state/settings.json'))
    assert(!isSafeLogicalPath('home/../etc/passwd'))
    assert(!isSafeLogicalPath('/Users/me/x'))
    assert(!isSafeLogicalPath('C:/Users/me/x'))
    assert(!isSafeLogicalPath('other/x'))
    assert(!isSafeLogicalPath('home'))
    const roots = { home: '/Users/me', userData: '/Users/me/Library/Application Support/mir' }
    assertEqual(toLogicalPath('/Users/me/.mir/a.md', roots), 'home/.mir/a.md')
    assertEqual(
      toLogicalPath('/Users/me/Library/Application Support/mir/userscripts/a.js', roots),
      'userData/userscripts/a.js'
    )
    assertEqual(toLogicalPath('/tmp/elsewhere/a', roots), null)
    assertEqual(
      posix(resolveLogicalPath('userData/state/settings.json', roots)),
      '/Users/me/Library/Application Support/mir/state/settings.json'
    )
    assertEqual(resolveLogicalPath('../evil', roots), null)
  })

  // -------------------------------------------------------------------------
  console.log('\n[2] manifest 序列化 / 校验')
  // -------------------------------------------------------------------------

  const sampleEntry = {
    logical: 'userData/state/settings.json',
    domain: 'settings',
    size: 12,
    sha256: createHash('sha256').update('{"theme":1}\n').digest('hex')
  }

  function makeManifest(overrides = {}) {
    return buildManifest({
      appVersion: '0.3.173',
      channel: 'release',
      platform: 'darwin-arm64',
      createdAt: '2026-12-30T00:00:00.000Z',
      preset: 'knowledge',
      encrypted: false,
      domains: [{ id: 'settings', entries: 1, bytes: 12 }],
      entries: [sampleEntry],
      excluded: [{ domain: 'models', path: 'models.apiKey', reason: '凭据字段默认不导出' }],
      redacted: [{ path: 'home/.mir/a.md', reason: '含未改写本机绝对路径' }],
      ...overrides
    })
  }

  await check('buildManifest → JSON 往返 → validateManifest 通过', () => {
    const manifest = makeManifest()
    assertEqual(manifest.format, 'mirpack')
    assertEqual(manifest.formatVersion, MIRPACK_FORMAT_VERSION)
    assertEqual(manifest.domains[0].title, 'dataTransfer.domain.settings')
    const parsed = JSON.parse(JSON.stringify(manifest))
    const result = validateManifest(parsed)
    assert(result.ok === true, `校验应通过：${result.error}`)
    assertEqual(result.manifest.entries, manifest.entries)
    assertEqual(result.manifest.excluded.length, 1)
    assertEqual(result.manifest.redacted.length, 1)
    assert(result.migrated === false, 'v1 不应触发迁移')
  })

  await check('validateManifest：formatVersion 过高一律拒绝', () => {
    const raw = JSON.parse(JSON.stringify(makeManifest()))
    raw.formatVersion = MIRPACK_FORMAT_VERSION + 1
    const result = validateManifest(raw)
    assert(result.ok === false, '高版本必须拒绝')
    assert(/版本过高/.test(result.error), `错误信息应说明版本过高：${result.error}`)
    assert(!result.manifest, '拒绝时不应返回 manifest')
  })

  await check('validateManifest：非法 format / version / 条目 / 域 / sha256 全部拒绝', () => {
    assert(validateManifest(null).ok === false, 'null')
    assert(validateManifest({ ...makeManifest(), format: 'other' }).ok === false, 'format')
    assert(validateManifest({ ...makeManifest(), formatVersion: 0 }).ok === false, 'version 0')
    assert(validateManifest({ ...makeManifest(), formatVersion: '1' }).ok === false, 'version 字符串')
    const badDomain = JSON.parse(JSON.stringify(makeManifest()))
    badDomain.entries[0].domain = 'nope'
    assert(validateManifest(badDomain).ok === false, '未知域')
    const badSha = JSON.parse(JSON.stringify(makeManifest()))
    badSha.entries[0].sha256 = 'zz'
    assert(validateManifest(badSha).ok === false, 'sha256 非法')
    const badPath = JSON.parse(JSON.stringify(makeManifest()))
    badPath.entries[0].logical = '../evil'
    assert(validateManifest(badPath).ok === false, '逻辑路径非法')
    const dup = JSON.parse(JSON.stringify(makeManifest()))
    dup.entries.push({ ...dup.entries[0] })
    assert(validateManifest(dup).ok === false, '重复条目')
  })

  await check('validateManifest：条目 logical 必须属于所声明的数据域（防跨域伪装）', () => {
    const forged = JSON.parse(JSON.stringify(makeManifest()))
    forged.entries = [
      {
        logical: 'userData/assistant-schedules/schedules.json',
        domain: 'memory',
        size: 2,
        sha256: 'a'.repeat(64)
      }
    ]
    const result = validateManifest(forged)
    assert(result.ok === false, '把 schedules.json 标成 memory 域必须拒绝')
    assert(/不属于所声明的数据域/.test(result.error), `错误应说明跨域：${result.error}`)

    // 合法来源：该域 files 前缀下的条目 / 该域的 state entry
    assert(isLogicalAllowedForDomain('memory', 'home/.mir/assistant-memory.md'), '精确文件')
    assert(isLogicalAllowedForDomain('memory', 'home/.mir/assistant-memory-archive/x.md'), '目录前缀')
    assert(isLogicalAllowedForDomain('notes', 'userData/plugin-data/mir-note/notes/a.md'), 'notes 前缀')
    assert(isLogicalAllowedForDomain('tasks', 'userData/assistant-tasks/tasks.json'), 'tasks 文件')
    assert(isLogicalAllowedForDomain('settings', 'userData/state/settings.json'), 'state entry')
    // 非法来源
    assert(!isLogicalAllowedForDomain('memory', 'userData/state/settings.json'), '别的域的 state entry')
    assert(!isLogicalAllowedForDomain('memory', 'home/.mir/assistant-memory.md.bak'), '前缀边界不匹配')
    assert(
      !isLogicalAllowedForDomain('memory', 'home/.mir/assistant-memory.md/sub'),
      '非递归文件条目必须精确匹配（不接受子路径）'
    )
    assert(!isLogicalAllowedForDomain('memory', 'userData/assistant-schedules/schedules.json'), '别的域的文件')
  })

  // -------------------------------------------------------------------------
  console.log('\n[3] computeDiff（新增 / 覆盖 / 相同 / 冲突）')
  // -------------------------------------------------------------------------

  await check('对象标量：新增 / 相同 / 覆盖', () => {
    const diff = computeDiff(
      { a: 1, b: 2 },
      { a: 1, b: 3, c: 4 }
    )
    assertEqual(diff.counts.added, 1, 'added')
    assertEqual(diff.counts.same, 1, 'same')
    assertEqual(diff.counts.overwritten, 1, 'overwritten')
    assertEqual(diff.counts.conflict, 0, 'conflict')
    assertEqual(diff.overwritten[0].path, 'b')
    assertEqual(diff.added[0].path, 'c')
  })

  await check('数组按 id：新增 / 相同 / 冲突（同 id 内容不同）', () => {
    const diff = computeDiff(
      { agents: [{ id: 'a1', command: 'x' }, { id: 'a2', command: 'y' }] },
      { agents: [{ id: 'a1', command: 'x' }, { id: 'a2', command: 'CHANGED' }, { id: 'a3', command: 'z' }] },
      { domain: 'agents' }
    )
    assertEqual(diff.counts.same, 1, 'same')
    assertEqual(diff.counts.conflict, 1, 'conflict')
    assertEqual(diff.counts.added, 1, 'added')
    assertEqual(diff.conflicts[0].path, 'agents[id:a2]')
  })

  await check('本地独有的条目只计入 localOnly，不算新增/覆盖', () => {
    const diff = computeDiff({ projects: [{ path: '/a' }] }, { projects: [{ path: '/b' }] }, { domain: 'projects' })
    assertEqual(diff.counts.added, 1)
    assertEqual(diff.counts.localOnly, 1)
    assertEqual(diff.counts.conflict, 0)
  })

  // -------------------------------------------------------------------------
  console.log('\n[4] mergeDomain（按 id 合并 + 三种策略）')
  // -------------------------------------------------------------------------

  const agentsLocal = {
    agents: [
      { id: 'a1', command: 'cmd1', env: { KEY: 'local-secret' } },
      { id: 'a2', command: 'cmd2' }
    ],
    mcpServers: [{ id: 's1', name: 'fs', command: 'npx' }]
  }
  const agentsIncoming = {
    agents: [
      { id: 'a1', command: 'cmd1-new' },
      { id: 'a3', command: 'cmd3' }
    ],
    mcpServers: [
      { id: 's1', name: 'fs', command: 'npx-new' },
      { id: 's2', name: 'git', command: 'npx-git' }
    ]
  }

  await check('agents：merge-if-absent 只追加新 id，本地同 id 与字段原样保留', () => {
    const merged = mergeDomain('agents', agentsLocal, agentsIncoming, 'merge-if-absent')
    assertEqual(merged.agents.map((a) => a.id), ['a1', 'a2', 'a3'])
    assertEqual(merged.agents[0].command, 'cmd1', '同 id 保留本地')
    assertEqual(merged.agents[0].env, { KEY: 'local-secret' }, '本地 env 保留')
    assertEqual(merged.mcpServers.map((s) => s.id), ['s1', 's2'])
    assertEqual(merged.mcpServers[0].command, 'npx', '同 id 保留本地')
  })

  await check('agents：replace 覆盖标量但同 id 数组项仍保留本地', () => {
    const merged = mergeDomain('agents', agentsLocal, agentsIncoming, 'replace')
    assertEqual(merged.agents.map((a) => a.id), ['a1', 'a2', 'a3'])
    assertEqual(merged.agents[0].command, 'cmd1', '同 id 默认保留本地')
    assertEqual(merged.agents[0].env, { KEY: 'local-secret' }, '凭据字段缺失时保留本地')
  })

  await check('agents：sameId=incoming 取包内条目，但包里缺失的 env 仍从本地补回', () => {
    const merged = mergeDomain('agents', agentsLocal, agentsIncoming, 'replace', { sameId: 'incoming' })
    assertEqual(merged.agents[0].command, 'cmd1-new', '取包内条目')
    assertEqual(merged.agents[0].env, { KEY: 'local-secret' }, '凭据字段保留本地')
  })

  await check('skip 策略原样返回本地', () => {
    const merged = mergeDomain('agents', agentsLocal, agentsIncoming, 'skip')
    assertEqual(merged, agentsLocal)
  })

  await check('mcpServers 以 id 为 identity（同名不同 id 视为两条，不再按 name 去重）', () => {
    const merged = mergeDomain(
      'agents',
      { mcpServers: [{ id: 's1', name: 'fs', command: 'a' }] },
      { mcpServers: [{ id: 's2', name: 'fs', command: 'b' }] },
      'merge-if-absent'
    )
    assertEqual(merged.mcpServers.map((s) => s.id), ['s1', 's2'], '同名不同 id 不应被当成同一条')
    assertEqual(getDomainSpec('agents').arrayIdKeys.mcpServers, 'id')
  })

  await check('projects 按 path 合并', () => {
    const local = { projects: [{ path: '/a', name: 'A' }, { path: '/b', name: 'B' }] }
    const incoming = { projects: [{ path: '/b', name: 'B2' }, { path: '/c', name: 'C' }] }
    const merged = mergeDomain('projects', local, incoming, 'merge-if-absent')
    assertEqual(merged.projects.map((p) => p.path), ['/a', '/b', '/c'])
    assertEqual(merged.projects[1].name, 'B', '同 path 保留本地')
  })

  await check('schedules 按 id 合并 + webhookToken 保留本地', () => {
    const local = {
      jobs: [{ id: 'j1', name: 'local', webhookToken: 'local-token' }]
    }
    const incoming = {
      jobs: [
        { id: 'j1', name: 'incoming' },
        { id: 'j2', name: 'new', webhookToken: 'incoming-token' }
      ]
    }
    const merged = mergeDomain('tasks', local, incoming, 'merge-if-absent')
    assertEqual(merged.jobs.map((j) => j.id), ['j1', 'j2'])
    assertEqual(merged.jobs[0].name, 'local')
    assertEqual(merged.jobs[0].webhookToken, 'local-token', '本地 webhookToken 保留')
    assertEqual(merged.jobs[1].webhookToken, 'incoming-token', '新任务带过来的 token 保留')
  })

  await check('tasks 按 taskId 合并（新任务追加，同 taskId 保留本地）', () => {
    const local = { version: 1, tasks: [{ taskId: 't1', goal: 'local-goal', status: 'done' }] }
    const incoming = {
      version: 1,
      tasks: [
        { taskId: 't1', goal: 'incoming-goal', status: 'working' },
        { taskId: 't2', goal: 'new-goal', status: 'open' }
      ]
    }
    const merged = mergeDomain('tasks', local, incoming, 'merge-if-absent')
    assertEqual(merged.tasks.map((t) => t.taskId), ['t1', 't2'])
    assertEqual(merged.tasks[0].goal, 'local-goal')
    assertEqual(merged.version, 1)
  })

  await check('mergeDomainDetailed 报告被保留的凭据字段', () => {
    const detail = mergeDomainDetailed(
      'agents',
      agentsLocal,
      { agents: [{ id: 'a1', command: 'cmd1-new' }], mcpServers: [] },
      'replace',
      { sameId: 'incoming' }
    )
    assert(
      detail.preserved.includes('agents.agents[id:a1].env'),
      `应报告保留 agents[id:a1].env：${JSON.stringify(detail.preserved)}`
    )
  })

  // -------------------------------------------------------------------------
  console.log('\n[5] 凭据字段：导出剔除 + 导入保留本地')
  // -------------------------------------------------------------------------

  await check('stripCredentials 剔除 models.apiKey / models[].apiKey', () => {
    const data = {
      apiBase: 'https://api.deepseek.com/v1',
      apiKey: 'sk-top-secret',
      model: 'deepseek-chat',
      models: [
        { id: 'm1', apiKey: 'sk-m1' },
        { id: 'm2' }
      ]
    }
    const { value, removed } = stripCredentials('models', data)
    assert(!('apiKey' in value), '顶层 apiKey 应被剔除')
    assert(!('apiKey' in value.models[0]), 'models[0].apiKey 应被剔除')
    assertEqual(value.apiBase, 'https://api.deepseek.com/v1')
    assertEqual(value.models[1].id, 'm2')
    assertEqual(removed.length, 2)
    // 原对象不被修改
    assertEqual(data.apiKey, 'sk-top-secret')
  })

  await check('stripCredentials / preserveCredentials 支持 models 域 v2（providers[].apiKey）', () => {
    const v2 = {
      schemaVersion: 2,
      providers: [
        { id: 'p1', name: 'P1', type: 'openai-compat', apiBase: 'https://x/v1', apiKey: 'sk-p1', models: [{ id: 'm1' }] },
        { id: 'p2', name: 'P2', type: 'openai-compat', apiBase: 'https://y/v1', apiKey: 'sk-p2', models: [] }
      ],
      defaultModel: { providerId: 'p1', modelId: 'm1' }
    }
    const stripped = stripCredentials('models', v2)
    assert(!('apiKey' in stripped.value.providers[0]), 'v2 provider apiKey 应被剔除')
    assert(!('apiKey' in stripped.value.providers[1]), 'v2 provider apiKey 应被剔除')
    assertEqual(stripped.value.providers[0].apiBase, 'https://x/v1')
    assertEqual(stripped.removed.length, 2)
    const local = {
      schemaVersion: 2,
      providers: [{ id: 'p1', apiKey: 'local-p1', models: [{ id: 'm1' }] }]
    }
    const incoming = {
      schemaVersion: 2,
      providers: [{ id: 'p1', apiKey: '', models: [{ id: 'm1' }] }]
    }
    const kept = preserveCredentials('models', local, incoming)
    assertEqual(kept.value.providers[0].apiKey, 'local-p1', 'v2 包里缺失/空串的 provider apiKey 保留本地')
    assert(kept.preserved.some((label) => label.includes('providers')), `应报告保留 v2 provider apiKey：${JSON.stringify(kept.preserved)}`)
  })

  await check('stripCredentials 剔除 agents[].env / mcpServers[].env', () => {
    const { value, removed } = stripCredentials('agents', agentsLocal)
    assert(!('env' in value.agents[0]), 'agents[].env 应被剔除')
    assertEqual(removed.length, 1)
  })

  await check('preserveCredentials：包里缺失 / 空串的凭据字段一律保留本地值', () => {
    const local = {
      apiKey: 'local-key',
      models: [
        { id: 'm1', apiKey: 'local-m1' },
        { id: 'm2', apiKey: 'local-m2' }
      ]
    }
    const incoming = {
      apiKey: '',
      models: [{ id: 'm1', apiKey: 'incoming-m1' }, { id: 'm2' }]
    }
    const { value, preserved } = preserveCredentials('models', local, incoming)
    assertEqual(value.apiKey, 'local-key', '空串视为缺失 → 保留本地')
    assertEqual(value.models[0].apiKey, 'incoming-m1', '包里明确带了的凭据用包里的')
    assertEqual(value.models[1].apiKey, 'local-m2', '缺失 → 保留本地')
    assert(preserved.length >= 2, `应报告保留字段：${JSON.stringify(preserved)}`)
  })

  await check('导入不带凭据的 agents 包不会把本地 env 冲掉', () => {
    const merged = mergeDomain(
      'agents',
      agentsLocal,
      { agents: [{ id: 'a1', command: 'cmd1-new' }] },
      'replace',
      { sameId: 'incoming' }
    )
    assertEqual(merged.agents[0].env, { KEY: 'local-secret' })
  })

  // -------------------------------------------------------------------------
  console.log('\n[6] substituteRoots / restoreRoots')
  // -------------------------------------------------------------------------

  const roots = {
    home: '/Users/alice',
    userData: '/Users/alice/Library/Application Support/mir'
  }

  await check('userData 优先于 home 替换，非 root 开头/中途出现的路径不动', () => {
    const value = {
      tabPath: '/Users/alice/Library/Application Support/mir/userscripts/a.js',
      homeFile: '/Users/alice/.mir/assistant-memory.md',
      exact: '/Users/alice',
      other: '/tmp/elsewhere/x',
      sentence: 'see /Users/alice/foo for details',
      notRoot: '/Users/alice2/foo',
      nested: [{ deep: '/Users/alice/projects/app' }],
      number: 42,
      flag: true
    }
    const substituted = substituteRoots(value, roots)
    assertEqual(substituted.tabPath, '${userData}/userscripts/a.js')
    assertEqual(substituted.homeFile, '${home}/.mir/assistant-memory.md')
    assertEqual(substituted.exact, '${home}')
    assertEqual(substituted.other, '/tmp/elsewhere/x')
    assertEqual(substituted.sentence, 'see /Users/alice/foo for details', '句中出现的路径不改写')
    assertEqual(substituted.notRoot, '/Users/alice2/foo', '相似前缀不改写')
    assertEqual(substituted.nested[0].deep, '${home}/projects/app')
    assertEqual(substituted.number, 42)
    assertEqual(substituted.flag, true)
  })

  await check('substituteRoots → restoreRoots 往返一致', () => {
    const value = {
      a: '/Users/alice/Library/Application Support/mir/userscripts/a.js',
      b: '/Users/alice/.mir/x.md',
      c: ['/Users/alice/p', '/tmp/other'],
      d: { e: '/Users/alice/Library/Application Support/mir/assistant-tasks' }
    }
    const round = restoreRoots(substituteRoots(value, roots), roots)
    // restoreRoots 用本机 path.sep 还原（Windows 是反斜杠），比较前归一化
    assertEqual(posixDeep(round), value)
  })

  await check('restoreRoots 只替换开头占位符，不误伤正文里的 ${home}', () => {
    const value = { text: 'the token is ${home}', path: '${home}/x' }
    const restored = restoreRoots(value, roots)
    assertEqual(restored.text, 'the token is ${home}')
    assertEqual(posix(restored.path), '/Users/alice/x')
  })

  // -------------------------------------------------------------------------
  console.log('\n[7] tar 长路径（>255 字节）')
  // -------------------------------------------------------------------------

  await check('>255 字节路径经 GNU LongLink 往返不丢名字', () => {
    const longName = `userData/plugin-data/mir-note/${'deep-'.repeat(20)}${'x'.repeat(120)}/note.md`
    assert(Buffer.byteLength(longName, 'utf8') > 255, `构造的路径应超过 255 字节：${Buffer.byteLength(longName)}`)
    const tar = createTarBuffer([
      { name: 'home/short.txt', data: Buffer.from('short') },
      { name: longName, data: Buffer.from('long-content') }
    ])
    const parsed = parseTarBuffer(tar)
    assertEqual(parsed.length, 2)
    const byName = new Map(parsed.map((entry) => [entry.name, entry.data.toString('utf8')]))
    assertEqual(byName.get('home/short.txt'), 'short')
    assertEqual(byName.get(longName), 'long-content')
  })

  await check('普通路径（USTAR prefix）仍然可用', () => {
    const name = `userData/${'d'.repeat(60)}/${'f'.repeat(60)}/a.txt`
    assert(Buffer.byteLength(name, 'utf8') <= 255 && Buffer.byteLength(name, 'utf8') > 100)
    const tar = createTarBuffer([{ name, data: Buffer.from('ok') }])
    const parsed = parseTarBuffer(tar)
    assertEqual(parsed[0].name, name)
  })

  await check('非法 tar 条目名（含 ..）仍被拒绝', () => {
    assertThrows(() => createTarBuffer([{ name: 'home/../evil', data: Buffer.from('x') }]), /Invalid tar entry name/)
  })

  // -------------------------------------------------------------------------
  console.log('\n[8] 加密容器')
  // -------------------------------------------------------------------------

  await check('未传口令 → 裸 tar.gz（不写 magic 头）', async () => {
    const payload = Buffer.from('plain-payload')
    const out = await createContainer(payload)
    assert(out.equals(payload), '未加密应原样返回')
    assert(isEncryptedContainer(out) === false)
    const parsed = await parseContainer(out)
    assertEqual(parsed.encrypted, false)
    assert(parsed.payload.equals(payload))
  })

  await check('加密容器往返：MIRPACK1 头 + scrypt + AES-256-GCM', async () => {
    const payload = Buffer.from('secret-payload-'.repeat(100))
    const sealed = await createContainer(payload, { passphrase: 'p@ssw0rd' })
    assert(isEncryptedContainer(sealed), '应有 MIRPACK1 头')
    assert(sealed.subarray(0, 9).toString('ascii') === 'MIRPACK1\n')
    const header = parseContainerHeader(sealed)
    assertEqual(header.enc, true)
    assertEqual(header.kdf, 'scrypt')
    assertEqual(header.v, 1)
    assert(header.N >= 32768 && header.r === 8 && header.p === 1, `KDF 参数：${JSON.stringify(header)}`)
    assert(typeof header.salt === 'string' && typeof header.iv === 'string' && typeof header.tag === 'string')
    assert(!sealed.includes(payload), '密文不应包含明文')
    const parsed = await parseContainer(sealed, { passphrase: 'p@ssw0rd' })
    assertEqual(parsed.encrypted, true)
    assert(parsed.payload.equals(payload))
  })

  await check('错误口令 / 缺口令 / 密文被篡改 都拒绝', async () => {
    const payload = Buffer.from('payload')
    const sealed = await createContainer(payload, { passphrase: 'right' })
    await assertRejects(() => parseContainer(sealed, { passphrase: 'wrong' }), /口令错误|损坏/)
    await assertRejects(() => parseContainer(sealed), /需要提供口令/)
    const tampered = Buffer.from(sealed)
    tampered[tampered.length - 1] ^= 0xff
    await assertRejects(() => parseContainer(tampered, { passphrase: 'right' }), /口令错误|损坏/)
  })

  await check('容器版本过高拒绝', async () => {
    const bad = Buffer.concat([
      Buffer.from('MIRPACK1\n', 'ascii'),
      Buffer.from(`${JSON.stringify({ v: 2, enc: false })}\n`, 'utf8'),
      Buffer.from('x')
    ])
    await assertRejects(() => parseContainer(bad), /不支持的 mirpack 容器版本/)
  })

  // -------------------------------------------------------------------------
  console.log('\n[9] sha256 校验失败整体拒绝')
  // -------------------------------------------------------------------------

  await check('篡改任意条目字节 → unpackBuffer 整体拒绝', async () => {
    const manifest = makeManifest({
      domains: [
        { id: 'settings', entries: 1, bytes: 12 },
        { id: 'memory', entries: 1, bytes: 5 }
      ],
      entries: [
        sampleEntry,
        {
          logical: 'home/.mir/assistant-memory.md',
          domain: 'memory',
          size: 5,
          sha256: sha256Hex(Buffer.from('hello'))
        }
      ]
    })
    const tar = createTarBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { name: sampleEntry.logical, data: Buffer.from('{"theme":1}\n') },
      { name: 'home/.mir/assistant-memory.md', data: Buffer.from('helloTAMPERED') }
    ])
    const gz = gzipSync(tar)
    await assertRejects(() => unpackBuffer(gz), /sha256 校验失败|大小不匹配/)
  })

  await check('同长度篡改 → 必须由 sha256 校验拦下（不被大小校验掩盖）', async () => {
    const original = Buffer.from('{"theme":1}\n')
    const tampered = Buffer.from('{"theme":2}\n')
    assertEqual(tampered.length, original.length, '构造的同长度篡改字节数必须一致')
    const manifest = makeManifest({
      entries: [
        {
          logical: 'userData/state/settings.json',
          domain: 'settings',
          size: original.length,
          sha256: sha256Hex(original)
        }
      ]
    })
    const tar = createTarBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { name: 'userData/state/settings.json', data: tampered }
    ])
    await assertRejects(() => unpackBuffer(gzipSync(tar)), /sha256 校验失败/)
  })

  await check('包内缺少 manifest 声明的条目 → 拒绝', async () => {
    const manifest = makeManifest()
    const tar = createTarBuffer([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }])
    await assertRejects(() => unpackBuffer(gzipSync(tar)), /缺少 manifest 声明的条目/)
  })

  await check('包内缺少 manifest.json → 拒绝', async () => {
    const tar = createTarBuffer([{ name: 'home/a.txt', data: Buffer.from('x') }])
    await assertRejects(() => unpackBuffer(gzipSync(tar)), /缺少 manifest\.json/)
  })

  await check('非 tar.gz 垃圾数据 → 拒绝', async () => {
    await assertRejects(() => unpackBuffer(Buffer.from('not-a-pack')), /解压失败|tar/)
  })

  // -------------------------------------------------------------------------
  console.log('\n[10] 端到端：打包 → 解包 → 预检 → 导入 → 回滚')
  // -------------------------------------------------------------------------

  const sandbox = join(work, 'sandbox')
  const home = join(sandbox, 'home')
  const userData = join(sandbox, 'userData')
  const roots2 = { home, userData }

  // 源机数据
  writeFile(join(home, '.mir/assistant-memory.md'), '# 记忆\n- 源机条目\n')
  writeFile(join(home, '.mir/assistant-memory-archive/topic.md'), '# 归档\n')
  writeFile(join(home, '.mir/project-memory/proj-abc.md'), '# 项目记忆\n')
  writeFile(join(home, '.mir/mir-vault/vault.enc'), 'VAULT-SECRET')
  writeFile(join(home, '.mir/ingress.json'), '{"token":"ingress-secret"}')
  writeFile(join(home, '.agents/skills/my-skill/SKILL.md'), '# skill\n')
  writeFile(
    join(home, '.mir-harness/config.json'),
    JSON.stringify(
      {
        apiBase: 'https://api.deepseek.com/v1',
        apiKey: 'sk-source-secret',
        model: 'deepseek-chat',
        models: [{ id: 'm1', name: 'M1', apiKey: 'sk-m1-secret' }]
      },
      null,
      2
    )
  )
  writeFile(join(home, '.pi/agent/auth.json'), '{"key":"pi-secret"}')
  writeFile(join(userData, 'plugin-data/mir-note/notes/2026-12-30-a1b2.md'), '# note\n')
  writeFile(join(userData, 'plugin-data/mir-note/index.json'), '{"notes":[]}')
  writeFile(join(userData, 'plugin-data/mir-mail/accounts.json'), '{"pass":"mail-secret"}')
  writeFile(join(userData, 'plugin-data/mir-cloud-dev/sso-abc.json'), '{"token":"sso-secret"}')
  writeFile(join(userData, 'plugin-data/mir-unknown/whatever.json'), '{}')
  writeFile(
    join(userData, 'assistant-tasks/tasks.json'),
    JSON.stringify({ version: 1, tasks: [{ taskId: 't1', goal: '源机任务', status: 'done' }] })
  )
  writeFile(
    join(userData, 'assistant-schedules/schedules.json'),
    JSON.stringify({ jobs: [{ id: 'j1', name: '源机定时', webhookToken: 'wh-secret' }] })
  )
  writeFile(join(userData, 'assistant-schedules/ingress.token'), 'ingress-token-secret')
  writeFile(join(userData, 'userscripts/demo.user.js'), '// ==UserScript==\n')
  writeFile(join(userData, 'userscripts/values/demo.json'), '{"k":"v"}')
  writeFile(join(userData, 'userscripts/cache/demo.js'), '// cached')
  writeFile(join(userData, 'Partitions/browser/Cookies'), 'cookie-bytes')
  writeFile(join(userData, 'hot-updates/core.tar.gz'), 'hot')

  const sourceStore = fakeStore({
    settings: {
      theme: 'dark',
      fontSize: 14,
      lastProjectPath: `${userData}/projects`
    },
    acp: {
      agents: [{ id: 'a1', name: 'Agent 1', command: 'cmd1', env: { AGENT_KEY: 'agent-secret' } }],
      mcpServers: [{ id: 'm1', name: 'fs', command: 'npx', env: { MCP_TOKEN: 'mcp-secret' } }],
      autoApprovePermissions: 'safe'
    },
    'remote.config': { autoConnect: true, ownerOnly: true, defaultCwd: `${home}/proj` },
    projects: [{ path: `${home}/proj`, name: 'proj' }],
    activeProjectId: 'p1',
    itemOrder: ['p1'],
    pinnedOrder: [],
    pinnedPlugins: ['mir-note'],
    bookmarks: [{ url: 'https://example.com' }],
    plugins: { 'mir-note': { enabled: true } },
    'remote.qqCreds': { appId: 'qq', token: 'qq-secret' }
  })

  const packCtx = {
    roots: roots2,
    appVersion: '0.3.173',
    channel: 'release',
    platform: 'darwin-arm64',
    readStoreKey: (key) => sourceStore.get(key)
  }

  let packed
  await check('buildPack：未勾选凭据 → 凭据字段不写进包、黑名单文件不写进包', async () => {
    packed = await buildPack(packCtx, { preset: 'knowledge' })
    assertEqual(packed.encrypted, false, '未含凭据不应加密')
    const logicals = packed.entries.map((entry) => entry.logical)
    assert(logicals.includes('userData/state/settings.json'), 'settings 应在包内')
    assert(logicals.includes('home/.mir-harness/config.json'), 'models 应在包内')
    assert(logicals.includes('home/.mir/assistant-memory.md'), 'memory 应在包内')
    assert(logicals.includes('home/.agents/skills/my-skill/SKILL.md'), 'skills 应在包内')
    assert(logicals.includes('userData/plugin-data/mir-note/notes/2026-12-30-a1b2.md'), 'notes 应在包内')
    assert(logicals.includes('userData/assistant-tasks/tasks.json'), 'tasks 应在包内')
    assert(logicals.includes('userData/userscripts/values/demo.json'), 'userscripts values 应在包内')
    // 黑名单 / 非白名单
    assert(!logicals.some((l) => l.includes('mir-vault')), 'vault 不应进包')
    assert(!logicals.some((l) => l.includes('ingress')), 'ingress 不应进包')
    assert(!logicals.some((l) => l.includes('accounts.json')), 'mir-mail accounts 不应进包')
    assert(!logicals.some((l) => l.includes('sso-')), 'sso 不应进包')
    assert(!logicals.some((l) => l.includes('pi/agent/auth.json')), 'pi auth 不应进包')
    assert(!logicals.some((l) => l.includes('Partitions')), 'Partitions 不应进包')
    assert(!logicals.some((l) => l.includes('hot-updates')), 'hot-updates 不应进包')
    assert(!logicals.some((l) => l.includes('userscripts/cache')), 'userscripts cache 不应进包')
    assert(!logicals.some((l) => l.includes('mir-unknown')), '非白名单插件数据不应进包')
    assert(!logicals.includes('userData/state/credentials.json'), 'credentials 域不应进包')
  })

  await check('包内明文检查：apiKey / agent env / webhookToken 均被剔除', async () => {
    const tar = gunzipSync(packed.buffer)
    const entries = parseTarBuffer(tar)
    const byName = new Map(entries.map((entry) => [entry.name, entry.data.toString('utf8')]))
    const modelsJson = JSON.parse(byName.get('home/.mir-harness/config.json'))
    assert(!('apiKey' in modelsJson), 'models.apiKey 应被剔除')
    assert(!('apiKey' in modelsJson.models[0]), 'models[].apiKey 应被剔除')
    assertEqual(modelsJson.apiBase, 'https://api.deepseek.com/v1')
    const acpJson = JSON.parse(byName.get('userData/state/agents.json'))
    assert(!('env' in acpJson.acp.agents[0]), 'agents[].env 应被剔除')
    assert(!('env' in acpJson.acp.mcpServers[0]), 'mcpServers[].env 应被剔除')
    const schedulesJson = JSON.parse(byName.get('userData/assistant-schedules/schedules.json'))
    assert(!('webhookToken' in schedulesJson.jobs[0]), 'jobs[].webhookToken 应被剔除')
    // 本机绝对路径被占位符化
    const settingsJson = JSON.parse(byName.get('userData/state/settings.json'))
    assertEqual(settingsJson.settings.lastProjectPath, '${userData}/projects')
    const remoteJson = JSON.parse(byName.get('userData/state/remote.json'))
    assertEqual(remoteJson['remote.config'].defaultCwd, '${home}/proj')
    const projectsJson = JSON.parse(byName.get('userData/state/projects.json'))
    assertEqual(projectsJson.projects[0].path, '${home}/proj')
    // 凭据字段记进 manifest.excluded
    const manifest = JSON.parse(byName.get('manifest.json'))
    assert(
      manifest.excluded.some((item) => item.path === 'models.apiKey'),
      'excluded 应记录 models.apiKey'
    )
    assert(
      manifest.excluded.some((item) => item.path === 'agents.agents[].env'),
      'excluded 应记录 agents[].env'
    )
    assert(manifest.redacted.length === 0 || Array.isArray(manifest.redacted), 'redacted 数组存在')
  })

  await check('checkPackEncryption：含凭据缺口令在弹保存框前就拦住（D6）', () => {
    assert(
      /必须设置口令加密/.test(
        checkPackEncryption({ preset: 'knowledge', includeCredentials: true }) || ''
      ),
      '勾选包含凭据但没口令应报错'
    )
    assert(
      /必须设置口令加密/.test(checkPackEncryption({ domains: ['credentials'] }) || ''),
      '显式选 credentials 域也必须加密'
    )
    assertEqual(
      checkPackEncryption({ preset: 'knowledge', includeCredentials: true, passphrase: 'pw' }),
      null,
      '给了口令应通过'
    )
    assertEqual(checkPackEncryption({ preset: 'knowledge' }), null, '不含凭据不需要口令')
  })

  await check('勾选凭据但不给口令 → 直接拒绝（强制加密）', async () => {
    await assertRejects(
      () => buildPack(packCtx, { preset: 'knowledge', includeCredentials: true }),
      /必须设置口令加密/
    )
  })

  await check('勾选凭据 + 口令 → 加密包，内含 credentials 域与 apiKey', async () => {
    const sealed = await buildPack(packCtx, {
      preset: 'knowledge',
      includeCredentials: true,
      passphrase: 'test-pass'
    })
    assert(sealed.encrypted === true, '应加密')
    assert(isEncryptedContainer(sealed.buffer), '应是 MIRPACK1 容器')
    await assertRejects(() => unpackBuffer(sealed.buffer, { passphrase: 'bad' }), /口令错误|损坏/)
    const unpacked = await unpackBuffer(sealed.buffer, { passphrase: 'test-pass' })
    const logicals = unpacked.entries.map((entry) => entry.logical)
    assert(logicals.includes('userData/state/credentials.json'), 'credentials 域应在包内')
    assert(logicals.includes('home/.mir/ingress.json'), 'ingress.json 应随凭据域导出')
    const modelsEntry = unpacked.byLogical.get('home/.mir-harness/config.json')
    assert(modelsEntry, `包内应有 models 配置：${JSON.stringify(logicals)}`)
    const models = JSON.parse(modelsEntry.toString('utf8'))
    assertEqual(models.apiKey, 'sk-source-secret', '含凭据时 apiKey 保留')
  })

  await check('unpackBuffer 校验通过并返回完整条目表', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    assertEqual(unpacked.manifest.entries.length, packed.entries.length)
    assertEqual(unpacked.encrypted, false)
    for (const entry of unpacked.manifest.entries) {
      assert(unpacked.byLogical.has(entry.logical), `缺少 ${entry.logical}`)
      assertEqual(sha256Hex(unpacked.byLogical.get(entry.logical)), entry.sha256)
    }
  })

  // --- 目标机（本地）状态：与源机不同，且带有本地凭据与本地独有数据 ---------
  const targetHome = join(sandbox, 'target-home')
  const targetUserData = join(sandbox, 'target-userData')
  const targetRoots = { home: targetHome, userData: targetUserData }

  writeFile(join(targetHome, '.mir/assistant-memory.md'), '# 记忆\n- 本机旧条目\n')
  writeFile(join(targetHome, '.mir/assistant-memory-archive/old.md'), '# 本机旧归档\n')
  writeFile(
    join(targetHome, '.mir-harness/config.json'),
    JSON.stringify({ apiBase: 'https://local/v1', apiKey: 'local-api-key', model: 'local-model', models: [{ id: 'm1', apiKey: 'local-m1' }] }, null, 2)
  )
  writeFile(
    join(targetUserData, 'assistant-tasks/tasks.json'),
    JSON.stringify({ version: 1, tasks: [{ taskId: 't1', goal: '本机任务', status: 'working' }, { taskId: 't9', goal: '本机独有', status: 'open' }] })
  )
  writeFile(
    join(targetUserData, 'assistant-schedules/schedules.json'),
    JSON.stringify({ jobs: [{ id: 'j1', name: '本机定时', webhookToken: 'local-wh' }] })
  )

  const targetStore = fakeStore({
    settings: { theme: 'light', fontSize: 13 },
    acp: {
      agents: [{ id: 'a1', name: '本机 Agent 1', command: 'local-cmd', env: { AGENT_KEY: 'local-agent-secret' } }],
      mcpServers: [{ id: 'm1', name: 'fs', command: 'local-npx', env: { MCP_TOKEN: 'local-mcp-secret' } }]
    },
    'remote.config': { autoConnect: false, ownerOnly: true },
    projects: [{ path: `${targetHome}/local-proj`, name: 'local-proj' }],
    activeProjectId: 'local-p1',
    'remote.qqCreds': { appId: 'qq', token: 'local-qq-secret' },
    'remote.feishuCreds': { appId: 'feishu', appSecret: 'local-feishu-secret' }
  })
  const targetCtx = {
    roots: targetRoots,
    appVersion: '0.3.173',
    channel: 'release',
    platform: 'darwin-arm64',
    readStoreKey: (key) => targetStore.get(key)
  }
  // 让 targetCtx 真正被用到（避免未使用告警）
  assert(typeof targetCtx.readStoreKey === 'function')

  await check('inspectImport：给出每域 diff 计数与冲突列表（不写盘）', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const before = readFileSync(join(targetHome, '.mir/assistant-memory.md'), 'utf8')
    const inspected = inspectImport({
      roots: targetRoots,
      store: targetStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries
    })
    assert(inspected.ok === true, `预检应通过：${JSON.stringify(inspected.errors)}`)
    assert(inspected.totals.added > 0, `应有新增：${JSON.stringify(inspected.totals)}`)
    assert(inspected.totals.overwritten > 0, '应有覆盖')
    assert(inspected.totals.conflict > 0, `agents 同 id 不同内容应算冲突：${JSON.stringify(inspected.totals)}`)
    assert(inspected.conflicts.some((c) => c.domain === 'agents'), '冲突列表应包含 agents 域')
    const agentsDomain = inspected.domains.find((d) => d.domain === 'agents')
    assert(
      agentsDomain.preservedCredentials.includes('agents.agents[id:a1].env'),
      `应报告将被保留的本地凭据：${JSON.stringify(agentsDomain.preservedCredentials)}`
    )
    assert(
      agentsDomain.preservedCredentials.includes('agents.mcpServers[id:m1].env'),
      `mcpServers 凭据也应报告：${JSON.stringify(agentsDomain.preservedCredentials)}`
    )
    const modelsDomain = inspected.domains.find((d) => d.domain === 'models')
    assert(
      modelsDomain.preservedCredentials.includes('models.apiKey'),
      `models 域应报告保留 apiKey：${JSON.stringify(modelsDomain.preservedCredentials)}`
    )
    assertEqual(
      readFileSync(join(targetHome, '.mir/assistant-memory.md'), 'utf8'),
      before,
      '预检不得写盘'
    )
    assertEqual(listSnapshots(targetUserData).length, 0, '预检不得产生快照')
  })

  let firstSnapshotId
  await check('applyImport：按域策略合并写入，本地凭据与本地独有数据不被冲掉', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const result = applyImport({
      roots: targetRoots,
      store: targetStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain: {
        settings: 'replace',
        models: 'replace',
        agents: 'replace',
        remote: 'merge-if-absent',
        projects: 'merge-if-absent',
        memory: 'replace',
        skills: 'merge-if-absent',
        notes: 'merge-if-absent',
        tasks: 'merge-if-absent',
        userscripts: 'merge-if-absent',
        plugins: 'skip'
      },
      appVersion: '0.3.173'
    })
    assert(result.ok === true, `导入应成功：${result.error}`)
    firstSnapshotId = result.snapshotId
    assert(Boolean(firstSnapshotId), '应产生快照 ID')

    // settings：replace → 源机值覆盖
    assertEqual(targetStore.get('settings').theme, 'dark')
    assertEqual(targetStore.get('settings').fontSize, 14)
    assertEqual(targetStore.get('settings').lastProjectPath, join(targetUserData, 'projects'), '占位符已还原为本机 root')

    // remote.config：merge-if-absent → 本地已有的键保留，缺失的键补上
    assertEqual(targetStore.get('remote.config').autoConnect, false, '本地已有值保留')
    assertEqual(targetStore.get('remote.config').ownerOnly, true)
    assertEqual(targetStore.get('remote.config').defaultCwd, join(targetHome, 'proj'), '占位符还原')

    // 本地独有 store 键 / 本地凭据域完全不动
    assertEqual(targetStore.get('remote.qqCreds'), { appId: 'qq', token: 'local-qq-secret' })
    assertEqual(targetStore.get('remote.feishuCreds'), { appId: 'feishu', appSecret: 'local-feishu-secret' })
    assertEqual(targetStore.get('activeProjectId'), 'local-p1', '包内没有的键不动')
    assertEqual(targetStore.get('plugins'), undefined, 'plugins 域被 skip')

    // agents：同 id 保留本地（含 env 凭据）
    const acp = targetStore.get('acp')
    assertEqual(acp.agents.length, 1)
    assertEqual(acp.agents[0].command, 'local-cmd', '同 id 保留本地 agent')
    assertEqual(acp.agents[0].env, { AGENT_KEY: 'local-agent-secret' }, '本地 agent env 保留')
    assertEqual(acp.mcpServers[0].env, { MCP_TOKEN: 'local-mcp-secret' }, '本地 mcp env 保留')

    // projects：本地独有项目保留 + 包内项目追加（路径还原为本机 home 下的路径）
    const projects = targetStore.get('projects')
    assert(projects.some((p) => p.name === 'local-proj'), '本地项目保留')
    assert(projects.some((p) => p.path === join(targetHome, 'proj')), `包内项目应还原路径：${JSON.stringify(projects)}`)

    // models 文件：migrate v1→v2；本地 provider 级 / 模型级 apiKey 都必须保留（模型级拆独立 provider）
    const models = JSON.parse(readFileSync(join(targetHome, '.mir-harness/config.json'), 'utf8'))
    assertEqual(models.schemaVersion, 2, '导入后应归一化为 v2')
    const defaultProvider = models.providers.find((p) => p.id === 'default')
    assert(defaultProvider, `应有 default supplier：${JSON.stringify(models.providers)}`)
    assertEqual(defaultProvider.apiKey, 'local-api-key', '本地 provider apiKey 必须保留')
    assertEqual(defaultProvider.apiBase, 'https://api.deepseek.com/v1', '非凭据字段按 replace 覆盖')
    const modelWithM1 = models.providers.find((p) => p.models.some((m) => m.id === 'm1'))
    assert(modelWithM1, `归一化后 m1 仍应在 providers 列表里：${JSON.stringify(models.providers)}`)
    assertEqual(modelWithM1.apiKey, 'local-m1', '本地 models[].apiKey 拆为独立 provider 保留')
    const selectedProvider = models.providers.find((p) => p.id === models.defaultModel.providerId)
    assert(
      selectedProvider?.models.some((m) => m.id === models.defaultModel.modelId),
      '归一化后选中的 defaultModel 必须在 providers 列表里'
    )
    assertEqual(models.defaultModel.modelId, 'deepseek-chat')

    // memory 文件：replace
    assertEqual(readFileSync(join(targetHome, '.mir/assistant-memory.md'), 'utf8'), '# 记忆\n- 源机条目\n')
    assert(existsSync(join(targetHome, '.mir/assistant-memory-archive/topic.md')), '新归档文件应写入')
    assert(existsSync(join(targetHome, '.mir/assistant-memory-archive/old.md')), '本地旧文件不删')
    assert(existsSync(join(targetHome, '.agents/skills/my-skill/SKILL.md')), 'skills 应写入')

    // notes 文件写入
    assert(existsSync(join(targetUserData, 'plugin-data/mir-note/notes/2026-12-30-a1b2.md')))

    // tasks / schedules：按 id 合并，本地 webhookToken 保留
    const tasks = JSON.parse(readFileSync(join(targetUserData, 'assistant-tasks/tasks.json'), 'utf8'))
    assertEqual(tasks.tasks.map((t) => t.taskId), ['t1', 't9'], '同 taskId 保留本地，本地独有保留')
    assertEqual(tasks.tasks[0].goal, '本机任务')
    const schedules = JSON.parse(readFileSync(join(targetUserData, 'assistant-schedules/schedules.json'), 'utf8'))
    assertEqual(schedules.jobs.length, 1)
    assertEqual(schedules.jobs[0].name, '本机定时')
    assertEqual(schedules.jobs[0].webhookToken, 'local-wh', '本地 webhookToken 保留')

    // 快照存在
    const snapshots = listSnapshots(targetUserData)
    assertEqual(snapshots.length, 1)
    assertEqual(snapshots[0].id, firstSnapshotId)
  })

  await check('rollbackSnapshot：文件与 store 键都回到导入前', async () => {
    const result = rollbackSnapshot(targetUserData, firstSnapshotId, {
      roots: targetRoots,
      store: targetStore
    })
    assert(result.ok === true)
    assert(result.restoredFiles > 0, '应恢复文件')
    assert(result.removedFiles > 0, '应删除导入新建的文件')
    assertEqual(readFileSync(join(targetHome, '.mir/assistant-memory.md'), 'utf8'), '# 记忆\n- 本机旧条目\n')
    assert(!existsSync(join(targetHome, '.mir/assistant-memory-archive/topic.md')), '导入新建的文件应被删除')
    assert(existsSync(join(targetHome, '.mir/assistant-memory-archive/old.md')), '原有文件保留')
    assertEqual(targetStore.get('settings').theme, 'light', 'store 键回滚')
    assertEqual(targetStore.get('settings').fontSize, 13)
    assertEqual(targetStore.get('plugins'), undefined, '原本不存在的键被删除')
    assertEqual(targetStore.get('acp').agents[0].command, 'local-cmd')
    const models = JSON.parse(readFileSync(join(targetHome, '.mir-harness/config.json'), 'utf8'))
    assertEqual(models.apiBase, 'https://local/v1', 'JSON 文件回滚')
    assertEqual(models.apiKey, 'local-api-key')
    const tasks = JSON.parse(readFileSync(join(targetUserData, 'assistant-tasks/tasks.json'), 'utf8'))
    assertEqual(tasks.tasks.map((t) => t.taskId), ['t1', 't9'])
  })

  await check('applyImport 中途失败 → 自动回滚（store 与文件都复原）', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    // 制造写入失败：把目标文件路径占成目录，rename 到目录会抛错
    rmSync(join(targetHome, '.mir/assistant-memory.md'), { force: true })
    mkdirSync(join(targetHome, '.mir/assistant-memory.md'), { recursive: true })
    const snapshotsBeforeFailure = listSnapshots(targetUserData).length
    const result = applyImport({
      roots: targetRoots,
      store: targetStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain: { settings: 'replace', memory: 'replace', models: 'replace' },
      appVersion: '0.3.173'
    })
    assert(result.ok === false, '应失败')
    assert(result.rolledBack === true, `应自动回滚：${result.error}`)
    assertEqual(result.snapshotId, undefined, '已回滚的失败导入不保留快照')
    assertEqual(
      listSnapshots(targetUserData).length,
      snapshotsBeforeFailure,
      '失败并已回滚的导入不得占用快照配额'
    )
    assertEqual(targetStore.get('settings').theme, 'light', 'store 已回滚')
    const models = JSON.parse(readFileSync(join(targetHome, '.mir-harness/config.json'), 'utf8'))
    assertEqual(models.apiBase, 'https://local/v1', '已写文件也回滚')
    // 清理掉占位目录，恢复现场
    rmSync(join(targetHome, '.mir/assistant-memory.md'), { recursive: true, force: true })
  })

  await check('快照保留最近 5 份', async () => {
    const store = fakeStore({ settings: { theme: 't' } })
    for (let i = 0; i < 7; i++) {
      createSnapshot(targetUserData, {
        roots: targetRoots,
        store,
        files: [],
        storeKeys: ['settings'],
        now: new Date(2026, 0, 1, 0, 0, i)
      })
    }
    const before = listSnapshots(targetUserData).length
    assert(before >= 7, `应有 ≥7 份快照：${before}`)
    const removed = pruneSnapshots(targetUserData, 5)
    assert(removed.length >= 2, `应清理多余快照：${removed.length}`)
    assertEqual(listSnapshots(targetUserData).length, 5)
  })

  await check('defaultPackFileName 形如 mir-backup-<version>-<YYYYMMDD-HHmm>.mirpack', () => {
    const name = defaultPackFileName('0.3.173', new Date(2026, 11, 30, 9, 5))
    assertEqual(name, 'mir-backup-0.3.173-20261230-0905.mirpack')
  })

  await check('collectDomainEntries：未选域不采集，空域记进 excluded', () => {
    const result = collectDomainEntries(
      {
        roots: targetRoots,
        appVersion: '0.3.173',
        channel: 'release',
        platform: 'darwin-arm64',
        readStoreKey: () => undefined
      },
      ['browser'],
      {}
    )
    assertEqual(result.entries.length, 0)
    assert(result.excluded.some((item) => item.domain === 'browser'), '空域应记入 excluded')
  })

  await check('硬黑名单兜底：collectDomainEntries 永不采集黑名单路径', () => {
    writeFile(join(targetUserData, 'plugin-data/mir-note/node_modules/x/index.js'), 'x')
    writeFile(join(targetUserData, 'plugin-data/mir-note/secret-token.json'), '{}')
    const result = collectDomainEntries(
      {
        roots: targetRoots,
        appVersion: '0.3.173',
        channel: 'release',
        platform: 'darwin-arm64',
        readStoreKey: () => undefined
      },
      ['notes'],
      {}
    )
    assert(
      !result.entries.some((entry) => entry.logical.includes('node_modules')),
      'node_modules 不应被采集'
    )
    assert(
      !result.entries.some((entry) => entry.logical.includes('secret-token.json')),
      '含 secret 的文件不应被采集'
    )
    rmSync(join(targetUserData, 'plugin-data/mir-note/node_modules'), { recursive: true, force: true })
    rmSync(join(targetUserData, 'plugin-data/mir-note/secret-token.json'), { force: true })
  })

  // -------------------------------------------------------------------------
  console.log('\n[11] UI 纯函数（导出表单校验 / 请求拼装 / 策略与计数）')
  // -------------------------------------------------------------------------

  await check('validateExportForm：自定义空选 / 凭据缺口令 / 口令不一致', () => {
    const base = { preset: 'custom', selectedDomains: ['settings'], includeCredentials: false, passphrase: '', passphraseRepeat: '' }
    assertEqual(validateExportForm(base), null, '合法自定义表单')
    assertEqual(validateExportForm({ ...base, selectedDomains: [] }), 'no-domains')
    assertEqual(validateExportForm({ ...base, includeCredentials: true }), 'passphrase-required')
    assertEqual(
      validateExportForm({ ...base, includeCredentials: true, passphrase: 'a', passphraseRepeat: 'b' }),
      'passphrase-mismatch'
    )
    assertEqual(
      validateExportForm({ ...base, includeCredentials: true, passphrase: 'a', passphraseRepeat: 'a' }),
      null,
      '口令一致应通过'
    )
    // 非自定义预设不看 domains
    assertEqual(validateExportForm({ ...base, preset: 'knowledge', selectedDomains: [] }), null)
  })

  await check('buildExportRequest：自定义才带 domains，含凭据才带口令', () => {
    const custom = buildExportRequest({
      preset: 'custom',
      selectedDomains: ['settings', 'memory'],
      includeCredentials: true,
      passphrase: 'pw',
      passphraseRepeat: 'pw'
    })
    assertEqual(custom, {
      preset: 'custom',
      includeCredentials: true,
      domains: ['settings', 'memory'],
      passphrase: 'pw'
    })
    const presetOnly = buildExportRequest({
      preset: 'knowledge',
      selectedDomains: ['settings'],
      includeCredentials: false,
      passphrase: '',
      passphraseRepeat: ''
    })
    assertEqual(presetOnly, { preset: 'knowledge', includeCredentials: false })
    assert(!('domains' in presetOnly), '非自定义预设不应带 domains')
    assert(!('passphrase' in presetOnly), '未勾凭据不应带口令')
  })

  await check('initialCustomDomains：沿用上一个预设，拿不到回退 defaultIncluded', () => {
    const presets = [
      { id: 'config', domains: ['settings', 'models'] },
      { id: 'custom', domains: [] }
    ]
    assertEqual(initialCustomDomains(presets, 'config', ['plugins']), ['settings', 'models'])
    assertEqual(initialCustomDomains(presets, 'custom', ['plugins']), ['plugins'])
    assertEqual(initialCustomDomains(presets, 'unknown', ['plugins']), ['plugins'])
  })

  await check('defaultStrategyMap / buildPerDomain / allDomainsSkipped', () => {
    const map = defaultStrategyMap(['settings', 'memory'])
    assertEqual(map, { settings: DEFAULT_MERGE_STRATEGY, memory: DEFAULT_MERGE_STRATEGY })
    assertEqual(DEFAULT_MERGE_STRATEGY, 'merge-if-absent', '默认应为仅补缺失')
    assertEqual(STRATEGY_OPTIONS, ['replace', 'merge-if-absent', 'skip'], '策略顺序：覆盖 / 仅补缺失 / 跳过')
    // 只保留包内出现的域，非法值兜底成默认
    assertEqual(buildPerDomain(['settings', 'memory'], { settings: 'replace', other: 'skip', memory: 'bogus' }), {
      settings: 'replace',
      memory: 'merge-if-absent'
    })
    assertEqual(allDomainsSkipped(['settings', 'memory'], { settings: 'skip', memory: 'skip' }), true)
    assertEqual(allDomainsSkipped(['settings', 'memory'], { settings: 'skip', memory: 'replace' }), false)
    assertEqual(allDomainsSkipped([], {}), false, '空域列表不应算全部跳过')
  })

  await check('countAppliedEntries / pickRestartDomains', () => {
    const applied = countAppliedEntries([
      { status: 'applied', files: ['a', 'b'], storeKeys: ['settings'] },
      { status: 'skipped', files: ['c'], storeKeys: ['x'] },
      { status: 'applied', files: [], storeKeys: ['acp', 'remote.config'] }
    ])
    assertEqual(applied, 5, '只统计 applied 域的 files + storeKeys')
    assertEqual(countAppliedEntries([]), 0)
    assertEqual(pickRestartDomains(['settings', 'models', 'agents'], new Set(['models', 'agents', 'browser'])), [
      'models',
      'agents'
    ])
    assertEqual(pickRestartDomains([], new Set(['models'])), [])
  })

  await check('formatBytes / formatLocalTime', () => {
    assertEqual(formatBytes(0), '0 B')
    assertEqual(formatBytes(512), '512 B')
    assertEqual(formatBytes(1024), '1.0 KB')
    assertEqual(formatBytes(1024 * 1024 * 3.5), '3.5 MB')
    assertEqual(formatBytes(1024 * 1024 * 200), '200 MB')
    assertEqual(formatBytes(Number.NaN), '0 B')
    const stamp = formatLocalTime(new Date(2026, 11, 30, 9, 5, 0).toISOString())
    assertEqual(stamp, '2026-12-30 09:05')
    assertEqual(formatLocalTime(''), '—')
    assertEqual(formatLocalTime('not-a-date'), 'not-a-date')
  })
  // -------------------------------------------------------------------------
  console.log('\n[12] merge-if-absent 保留本地文件（D1）+ 跨域伪装 / 凭据放行收紧（D2 / D3）')
  // -------------------------------------------------------------------------

  const mtHome = join(work, 'mt-home')
  const mtUserData = join(work, 'mt-userData')
  const mtRoots = { home: mtHome, userData: mtUserData }

  // 本地已有同名文件（内容与包内不同）
  writeFile(join(mtHome, '.mir/assistant-memory.md'), '# 本机记忆-重要\n')
  writeFile(join(mtHome, '.agents/skills/my-skill/SKILL.md'), '# 本机技能\n')
  writeFile(join(mtUserData, 'plugin-data/mir-note/notes/2026-12-30-a1b2.md'), '# 本机笔记\n')
  writeFile(join(mtUserData, 'userscripts/demo.user.js'), '// 本机脚本\n')

  const mtStore = fakeStore({})
  const skipOthers = {
    settings: 'skip',
    models: 'skip',
    agents: 'skip',
    remote: 'skip',
    projects: 'skip',
    tasks: 'skip'
  }

  await check('inspectImport：merge-if-absent 下已存在的本地文件计入「相同 / 保留本地」明细', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const inspected = inspectImport({
      roots: mtRoots,
      store: mtStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries
    })
    assert(inspected.ok === true, `预检应通过：${JSON.stringify(inspected.errors)}`)
    const memoryDomain = inspected.domains.find((d) => d.domain === 'memory')
    assert(
      memoryDomain.diff.counts.keptLocal >= 1,
      `memory 域应计入保留本地：${JSON.stringify(memoryDomain.diff.counts)}`
    )
    assert(
      memoryDomain.diff.keptLocal.some((item) => item.path === 'home/.mir/assistant-memory.md'),
      `保留本地明细应含 assistant-memory.md：${JSON.stringify(memoryDomain.diff.keptLocal)}`
    )
    assertEqual(memoryDomain.diff.counts.overwritten, 0, 'merge-if-absent 下不应有覆盖')
    assert(
      memoryDomain.diff.added.some((item) => item.path === 'home/.mir/assistant-memory-archive/topic.md'),
      '本地不存在的文件应算新增'
    )
    assert(
      memoryDomain.diff.counts.same >= memoryDomain.diff.counts.keptLocal,
      '保留本地同时计入 same'
    )
    assertEqual(
      inspected.totals.keptLocal,
      inspected.domains.reduce((sum, d) => sum + d.diff.counts.keptLocal, 0),
      'totals.keptLocal 应为各域之和'
    )
    // 预检不得写盘
    assertEqual(readFileSync(join(mtHome, '.mir/assistant-memory.md'), 'utf8'), '# 本机记忆-重要\n')
  })

  await check('applyImport：merge-if-absent 不覆盖本地文件（memory / skills / notes / userscripts）', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const result = applyImport({
      roots: mtRoots,
      store: mtStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain: {
        ...skipOthers,
        memory: 'merge-if-absent',
        skills: 'merge-if-absent',
        notes: 'merge-if-absent',
        userscripts: 'merge-if-absent'
      },
      appVersion: '0.3.173'
    })
    assert(result.ok === true, `导入应成功：${result.error}`)
    assertEqual(
      readFileSync(join(mtHome, '.mir/assistant-memory.md'), 'utf8'),
      '# 本机记忆-重要\n',
      'merge-if-absent 下本地记忆不得被覆盖'
    )
    assertEqual(
      readFileSync(join(mtHome, '.agents/skills/my-skill/SKILL.md'), 'utf8'),
      '# 本机技能\n',
      'merge-if-absent 下本地技能不得被覆盖'
    )
    assertEqual(
      readFileSync(join(mtUserData, 'plugin-data/mir-note/notes/2026-12-30-a1b2.md'), 'utf8'),
      '# 本机笔记\n',
      'merge-if-absent 下本地笔记不得被覆盖'
    )
    assertEqual(
      readFileSync(join(mtUserData, 'userscripts/demo.user.js'), 'utf8'),
      '// 本机脚本\n',
      'merge-if-absent 下本地油猴脚本不得被覆盖'
    )
    // 本地没有的文件仍然补进来
    assert(existsSync(join(mtHome, '.mir/assistant-memory-archive/topic.md')), '本地不存在的归档应写入')
    assert(existsSync(join(mtUserData, 'userscripts/values/demo.json')), '本地不存在的 userscript values 应写入')
    const memoryReport = result.domains.find((d) => d.domain === 'memory')
    assert(
      memoryReport.keptFiles.includes('home/.mir/assistant-memory.md'),
      `报告应标明保留本地：${JSON.stringify(memoryReport)}`
    )
    assert(
      !memoryReport.files.includes('home/.mir/assistant-memory.md'),
      '保留本地的文件不应出现在写入列表里'
    )
  })

  await check('applyImport：replace 策略才覆盖本地文件', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const result = applyImport({
      roots: mtRoots,
      store: mtStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain: {
        ...skipOthers,
        memory: 'replace',
        skills: 'skip',
        notes: 'skip',
        userscripts: 'skip'
      },
      appVersion: '0.3.173'
    })
    assert(result.ok === true, `导入应成功：${result.error}`)
    assertEqual(
      readFileSync(join(mtHome, '.mir/assistant-memory.md'), 'utf8'),
      '# 记忆\n- 源机条目\n',
      'replace 才覆盖本地记忆'
    )
    const memoryReport = result.domains.find((d) => d.domain === 'memory')
    assert(memoryReport.files.includes('home/.mir/assistant-memory.md'), 'replace 时应出现在写入列表')
  })

  await check('本地 JSON 不可解析 + merge-if-absent：保留本地不覆盖（models）', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const configPath = join(mtHome, '.mir-harness/config.json')
    writeFile(configPath, '{ 这不是合法 JSON')
    const perDomain = { ...skipOthers, models: 'merge-if-absent' }
    const inspected = inspectImport({
      roots: mtRoots,
      store: mtStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain
    })
    assert(inspected.ok === true, `预检应通过：${JSON.stringify(inspected.errors)}`)
    const modelsDomain = inspected.domains.find((d) => d.domain === 'models')
    assertEqual(modelsDomain.diff.counts.overwritten, 0, '本地 JSON 不可解析时不应算覆盖')
    assert(
      modelsDomain.diff.keptLocal.some((item) => item.path === 'home/.mir-harness/config.json'),
      `应计入保留本地：${JSON.stringify(modelsDomain.diff.keptLocal)}`
    )
    const result = applyImport({
      roots: mtRoots,
      store: mtStore,
      manifest: unpacked.manifest,
      entries: unpacked.entries,
      perDomain,
      appVersion: '0.3.173'
    })
    assert(result.ok === true, `导入应成功：${result.error}`)
    assertEqual(
      readFileSync(configPath, 'utf8'),
      '{ 这不是合法 JSON',
      'merge-if-absent 下不可解析的本地 JSON 必须原样保留'
    )
    const report = result.domains.find((d) => d.domain === 'models')
    assert(
      report.keptFiles.includes('home/.mir-harness/config.json'),
      `报告应标明保留本地：${JSON.stringify(report)}`
    )
    assert(
      !report.files.includes('home/.mir-harness/config.json'),
      '保留本地的 JSON 不应出现在写入列表里'
    )
  })

  await check('planImport：跨域伪装条目被拒绝（即使绕过 validateManifest）', async () => {
    const unpacked = await unpackBuffer(packed.buffer)
    const forged = JSON.parse(JSON.stringify(unpacked.manifest))
    const schedulesEntry = forged.entries.find(
      (entry) => entry.logical === 'userData/assistant-schedules/schedules.json'
    )
    schedulesEntry.domain = 'memory'
    const { errors } = planImport({
      roots: mtRoots,
      store: mtStore,
      manifest: forged,
      entries: unpacked.entries
    })
    assert(errors.some((e) => /不属于该数据域/.test(e)), `应报跨域错误：${JSON.stringify(errors)}`)
  })

  await check('伪造包：manifest.domains 含 credentials 但条目域不是 credentials → 拒绝（D2+D3 联合）', async () => {
    const payload = Buffer.from('{}x')
    const forgedManifest = makeManifest({
      domains: [
        { id: 'credentials', entries: 0, bytes: 0 },
        { id: 'memory', entries: 1, bytes: payload.length }
      ],
      entries: [
        {
          logical: 'home/.mir/ingress.json',
          domain: 'memory',
          size: payload.length,
          sha256: sha256Hex(payload)
        }
      ]
    })
    const tar = createTarBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(forgedManifest)) },
      { name: 'home/.mir/ingress.json', data: payload }
    ])
    await assertRejects(() => unpackBuffer(gzipSync(tar)), /不属于所声明的数据域/)
    // 凭据放行只看条目自身域：非 credentials 域永不因「整包声明了 credentials」而放行
    assert(blacklistReason('home/.mir/ingress.json', { allowCredentials: false }), '非凭据域不得放行')
    assertEqual(
      blacklistReason('home/.mir/ingress.json', { allowCredentials: true }),
      null,
      'credentials 域自身可放行'
    )
  })

  await check('unpackBuffer：凭据黑名单放行只看条目自身域（D3 unpack 层直接断言）', async () => {
    // 1) 包声明了 credentials 域，但条目域是 notes（notes 的 plugin-data 前缀允许该路径）
    //    且路径命中「仅凭据域可放行」黑名单 → unpack 必须按条目域拒绝，而非整包判定放行
    const payload = Buffer.from('{"pass":"x"}')
    const forged = makeManifest({
      domains: [
        { id: 'credentials', entries: 0, bytes: 0 },
        { id: 'notes', entries: 1, bytes: payload.length }
      ],
      entries: [
        {
          logical: 'userData/plugin-data/mir-mail/accounts.json',
          domain: 'notes',
          size: payload.length,
          sha256: sha256Hex(payload)
        }
      ]
    })
    const tar = createTarBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(forged)) },
      { name: 'userData/plugin-data/mir-mail/accounts.json', data: payload }
    ])
    await assertRejects(
      () => unpackBuffer(gzipSync(tar)),
      /包内含黑名单条目（邮箱账号凭据）/
    )

    // 2) 条目自身域就是 credentials → 黑名单放行，解包成功
    const credPayload = Buffer.from('{"token":"x"}')
    const credManifest = makeManifest({
      domains: [{ id: 'credentials', entries: 1, bytes: credPayload.length }],
      entries: [
        {
          logical: 'home/.mir/ingress.json',
          domain: 'credentials',
          size: credPayload.length,
          sha256: sha256Hex(credPayload)
        }
      ]
    })
    const credTar = createTarBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(credManifest)) },
      { name: 'home/.mir/ingress.json', data: credPayload }
    ])
    const unpacked = await unpackBuffer(gzipSync(credTar))
    assert(unpacked.byLogical.has('home/.mir/ingress.json'), 'credentials 域条目应放行')
  })

  await check('state 条目只允许写该域声明的 store 键（防跨域写 store）', () => {
    const payload = Buffer.from(
      JSON.stringify({ settings: { theme: 'dark' }, 'remote.qqCreds': { token: 'forged' } })
    )
    const manifest = makeManifest({
      domains: [{ id: 'settings', entries: 1, bytes: payload.length }],
      entries: [
        {
          logical: 'userData/state/settings.json',
          domain: 'settings',
          size: payload.length,
          sha256: sha256Hex(payload)
        }
      ]
    })
    const result = applyImport({
      roots: mtRoots,
      store: mtStore,
      manifest,
      entries: [{ logical: 'userData/state/settings.json', data: payload }],
      perDomain: { settings: 'replace' }
    })
    assert(result.ok === false, '未声明的 store 键应被拒绝')
    assert(/未声明的 store 键/.test(result.error || ''), `错误应说明未声明的 store 键：${result.error}`)
    assertEqual(mtStore.get('remote.qqCreds'), undefined, '不得写入跨域 store 键')
  })

} finally {
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILED'} — passed=${passed} failed=${failed}`)
process.exit(failed === 0 ? 0 : 1)
