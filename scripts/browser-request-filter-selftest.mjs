#!/usr/bin/env node
/**
 * webview session 请求钩子（src/main/browserRequestFilter.ts）自动化自测。
 *
 * 仿 plugin-browser-bridge-selftest.mjs 的 stub-electron 模式（esbuild 打包 + 假 electron）。
 * 覆盖：
 *   T1 注册 → 命中 → block 时 cb({cancel:true})；未命中放行；urls 过滤；details 透传；统计
 *   T2 非 webview 的 webContentsId / 无 webContentsId / 未知 webContentsId 一律放行，不调用插件 handler
 *   T3 handler 抛错 → 放行且不崩
 *   T4 多插件并存：任一 block 即 block；blocked 分别计入；evaluated 计数
 *   T5 dispose 后不再被调用；重复 dispose 幂等；removeRequestFilter 生效
 *   T6 表为空时 dispatcher 直接放行（不遍历、不计 evaluated）
 *   T7 只对 persist:browser 注册 onBeforeRequest（不碰 defaultSession，且只注册一次）
 *   T8 变异自证（3 条：去掉「只拦 webview」判定 / 异常放行改成异常时 block / 去掉 urls 过滤）
 *
 * 运行：node scripts/browser-request-filter-selftest.mjs（无需先 build）
 */
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-browser-request-filter-selftest-'))
const require = createRequire(import.meta.url)
const ESBUILD = join(root, 'node_modules/.bin/esbuild')

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-request-filter-ud-'))

const G = (globalThis.__MIR_REQUEST_FILTER_STUB = globalThis.__MIR_REQUEST_FILTER_STUB || {
  contents: new Map(),
  partitionRegistrations: [],
  defaultRegistrations: [],
  fromPartitionCalls: []
})

function makeSession(partition) {
  return {
    partition,
    webRequest: {
      onBeforeRequest(filter, handler) {
        const rec = { partition, filter, handler }
        if (partition === 'default') G.defaultRegistrations.push(rec)
        else G.partitionRegistrations.push(rec)
      }
    },
    setProxy: async () => {}
  }
}

const noop = () => {}
const defaultSession = makeSession('default')

module.exports = {
  __stub: G,
  __makeWc: (id, type) => {
    const wc = {
      id,
      __type: type,
      getType: () => wc.__type,
      isDestroyed: () => false
    }
    G.contents.set(id, wc)
    return wc
  },
  app: {
    getName: () => 'mir-selftest',
    getVersion: () => '0.0.0-selftest',
    getAppPath: () => process.cwd(),
    getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
    on: noop,
    whenReady: () => Promise.resolve()
  },
  BrowserWindow: class {
    static getFocusedWindow() { return null }
    static getAllWindows() { return [] }
  },
  ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
  },
  webContents: {
    fromId: (id) => G.contents.get(id),
    getAllWebContents: () => Array.from(G.contents.values())
  },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { static isSupported() { return false } show() {} on() {} },
  session: {
    defaultSession,
    fromPartition: (p) => {
      G.fromPartitionCalls.push(p)
      return makeSession(p)
    }
  }
}
`
)

const entryPath = join(work, 'entry.ts')
writeFileSync(entryPath, `export * from ${JSON.stringify(join(root, 'src/main/browserRequestFilter.ts'))}\n`)

const realBundle = join(work, 'real.cjs')
execFileSync(
  ESBUILD,
  [
    entryPath,
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    `--alias:electron=${stubPath}`,
    `--alias:@shared=${join(root, 'src/shared')}`,
    `--outfile=${realBundle}`,
    '--log-level=warning'
  ],
  { cwd: root, stdio: 'inherit' }
)

const pluginsEntry = join(work, 'plugins-entry.ts')
writeFileSync(
  pluginsEntry,
  `export { createMainContext } from ${JSON.stringify(join(root, 'src/main/plugins.ts'))}\n`
)
const pluginsBundle = join(work, 'plugins.cjs')
execFileSync(
  ESBUILD,
  [
    pluginsEntry,
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    `--alias:electron=${stubPath}`,
    `--alias:@shared=${join(root, 'src/shared')}`,
    `--outfile=${pluginsBundle}`,
    '--log-level=warning'
  ],
  { cwd: root, stdio: 'inherit' }
)

const electronStub = require(stubPath)
const G = electronStub.__stub

function resetStub() {
  G.contents.clear()
  G.partitionRegistrations.length = 0
  G.defaultRegistrations.length = 0
  G.fromPartitionCalls.length = 0
}

function invoke(reg, details) {
  let result
  reg.handler(details, (res) => {
    result = res
  })
  return result
}

function runTests(mod, label = 'real') {
  const failures = []
  let passed = 0
  const check = (id, cond, detail = '') => {
    if (cond) {
      passed++
      console.log(`  PASS  ${id}`)
    } else {
      failures.push({ id, detail })
      console.error(`  FAIL  ${id}${detail ? ` -> ${detail}` : ''}`)
    }
  }

  G.contents.clear()
  electronStub.__makeWc(101, 'webview')
  electronStub.__makeWc(1, 'window')
  mod.resetRequestFiltersForTest()

  /* T1 注册 → 命中 → block；未命中放行；urls 过滤；details 透传；统计 */
  const t1Calls = []
  mod.addRequestFilter('plugin.a', {
    id: 'block-ads',
    urls: ['*://ads.example.com/*'],
    handler: (d) => {
      t1Calls.push(d)
      if (d.url.includes('/ad/')) return 'block'
    }
  })
  const reg = G.partitionRegistrations[0]
  check('T1-0 dispatcher 已注册', Boolean(reg && typeof reg.handler === 'function'))
  let res = invoke(reg, {
    url: 'https://ads.example.com/ad/banner.js',
    method: 'GET',
    resourceType: 'script',
    webContentsId: 101
  })
  check('T1-1 命中规则返回 cancel:true', res && res.cancel === true, JSON.stringify(res))
  res = invoke(reg, {
    url: 'https://ads.example.com/ok/page',
    method: 'GET',
    resourceType: 'mainFrame',
    webContentsId: 101
  })
  check('T1-2 未命中放行', res && res.cancel !== true, JSON.stringify(res))
  const beforeOther = t1Calls.length
  res = invoke(reg, { url: 'https://other.example.com/ad/x', method: 'GET', webContentsId: 101 })
  check('T1-3 urls 过滤未命中不调用 handler', res && res.cancel !== true && t1Calls.length === beforeOther)
  const first = t1Calls[0]
  check(
    'T1-4 details 透传 url/method/resourceType/webContentsId',
    first &&
      first.url === 'https://ads.example.com/ad/banner.js' &&
      first.method === 'GET' &&
      first.resourceType === 'script' &&
      first.webContentsId === 101
  )
  const stats1 = mod.getRequestFilterStats()
  check(
    'T1-5 统计：blocked[plugin.a]=1，evaluated=3',
    stats1.blocked['plugin.a'] === 1 && stats1.evaluated === 3,
    JSON.stringify(stats1)
  )

  /* T2 非 webview / 无 webContentsId / 未知 webContentsId 一律放行且不调用 handler */
  mod.resetRequestFiltersForTest()
  let t2Calls = 0
  mod.addRequestFilter('plugin.t2', {
    id: 'all',
    handler: () => {
      t2Calls++
      return 'block'
    }
  })
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 1 })
  check('T2-1 非 webview webContents（window）放行', res && res.cancel !== true && t2Calls === 0)
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET' })
  check('T2-2 无 webContentsId（net.request 等）放行', res && res.cancel !== true && t2Calls === 0)
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 9999 })
  check('T2-3 未知 webContentsId 放行', res && res.cancel !== true && t2Calls === 0)
  check('T2-4 非 webview 流量不计 evaluated', mod.getRequestFilterStats().evaluated === 0)

  /* T3 handler 抛错 → 放行且不崩 */
  mod.resetRequestFiltersForTest()
  let t3Calls = 0
  mod.addRequestFilter('plugin.t3', {
    id: 'boom',
    handler: () => {
      t3Calls++
      throw new Error('boom from plugin handler')
    }
  })
  let threw = false
  let res3
  try {
    res3 = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  } catch {
    threw = true
  }
  check('T3-1 handler 抛错不崩溃且放行', !threw && res3 && res3.cancel !== true, String(res3))
  check('T3-2 抛错的 handler 确实被调用', t3Calls === 1)
  check('T3-3 抛错请求未计入 blocked', !mod.getRequestFilterStats().blocked['plugin.t3'])

  /* T4 多插件：任一 block 即 block；统计分别计入 */
  mod.resetRequestFiltersForTest()
  let aCalls = 0
  let bCalls = 0
  mod.addRequestFilter('plugin.a', {
    id: 'allow',
    handler: () => {
      aCalls++
    }
  })
  mod.addRequestFilter('plugin.b', {
    id: 'block',
    handler: () => {
      bCalls++
      return 'block'
    }
  })
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T4-1 任一插件 block 即 block', res && res.cancel === true)
  check('T4-2 两个插件都被评估', aCalls === 1 && bCalls === 1)
  const stats4 = mod.getRequestFilterStats()
  check(
    'T4-3 blocked 分别计入（仅 plugin.b）',
    stats4.blocked['plugin.b'] === 1 && !stats4.blocked['plugin.a'],
    JSON.stringify(stats4)
  )
  check('T4-4 evaluated 计数为 1', stats4.evaluated === 1)

  /* T5 dispose 幂等 + 摘除；removeRequestFilter */
  mod.resetRequestFiltersForTest()
  let t5Calls = 0
  const dispose = mod.addRequestFilter('plugin.d', {
    id: 'x',
    handler: () => {
      t5Calls++
      return 'block'
    }
  })
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T5-1 注册后生效', res && res.cancel === true && t5Calls === 1)
  dispose()
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T5-2 dispose 后不再调用且放行', res && res.cancel !== true && t5Calls === 1)
  let doubleDisposeThrew = false
  try {
    dispose()
    dispose()
  } catch {
    doubleDisposeThrew = true
  }
  check('T5-3 重复 dispose 幂等不抛错', !doubleDisposeThrew)
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T5-4 重复 dispose 后仍放行', res && res.cancel !== true && t5Calls === 1)

  const dispose2 = mod.addRequestFilter('plugin.d', { id: 'y', handler: () => 'block' })
  mod.removeRequestFilter('plugin.d', 'y')
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T5-5 removeRequestFilter 摘除生效', res && res.cancel !== true)
  dispose2()
  // 同 id 重新注册后，旧 dispose 不得摘掉新规则
  const oldDispose = mod.addRequestFilter('plugin.e', { id: 'same', handler: () => 'block' })
  mod.addRequestFilter('plugin.e', { id: 'same', handler: () => undefined })
  oldDispose()
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T5-6 同 id 重注册后旧 dispose 不误删新规则', res && res.cancel !== true)

  /* T6 表为空直接放行（不遍历、不计 evaluated） */
  mod.resetRequestFiltersForTest()
  res = invoke(reg, { url: 'https://x.example.com/', method: 'GET', webContentsId: 101 })
  check('T6-1 表为空时 dispatcher 直接放行', res && res.cancel !== true, JSON.stringify(res))
  check('T6-2 表为空时不遍历（evaluated 保持 0）', mod.getRequestFilterStats().evaluated === 0)
  check(
    'T6-3 表为空时 blocked 为空',
    Object.keys(mod.getRequestFilterStats().blocked).length === 0
  )

  /* T7 只对 persist:browser 注册一次 onBeforeRequest */
  check(
    'T7-1 只注册了一次 onBeforeRequest',
    G.partitionRegistrations.length === 1,
    `count=${G.partitionRegistrations.length}`
  )
  check(
    'T7-2 注册目标是 persist:browser',
    G.partitionRegistrations.length === 1 && G.partitionRegistrations[0].partition === 'persist:browser'
  )
  check('T7-3 未对 defaultSession 注册 onBeforeRequest', G.defaultRegistrations.length === 0)
  check(
    'T7-4 filter.urls 覆盖 *://*/*',
    G.partitionRegistrations.length === 1 &&
      G.partitionRegistrations[0].filter &&
      Array.isArray(G.partitionRegistrations[0].filter.urls) &&
      G.partitionRegistrations[0].filter.urls.includes('*://*/*')
  )

  if (label !== 'real') console.log(`  [${label}] passed=${passed} failed=${failures.length}`)
  return { passed, failures }
}

function prepareMutatedBundle(name, transform) {
  const dir = join(work, `mut-${name}`)
  mkdirSync(join(dir, 'src/shared'), { recursive: true })
  mkdirSync(join(dir, 'src/main/assistant'), { recursive: true })
  copyFileSync(join(root, 'src/shared/browserSession.ts'), join(dir, 'src/shared/browserSession.ts'))
  copyFileSync(
    join(root, 'src/main/assistant/tabTargets.ts'),
    join(dir, 'src/main/assistant/tabTargets.ts')
  )
  const src = readFileSync(join(root, 'src/main/browserRequestFilter.ts'), 'utf8')
  const mutated = transform(src)
  assert.notEqual(mutated, src, `mutation ${name} must actually change source`)
  writeFileSync(join(dir, 'src/main/browserRequestFilter.ts'), mutated)
  const out = join(work, `mut-${name}.cjs`)
  execFileSync(
    ESBUILD,
    [
      join(dir, 'src/main/browserRequestFilter.ts'),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--outfile=${out}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'inherit' }
  )
  return out
}

const MUTATIONS = [
  {
    name: 'M1 去掉「只拦 webview」判定',
    expect: 'T2-1',
    transform: (src) => {
      const target = "if (!wc || typeof wc.getType !== 'function' || wc.getType() !== 'webview') return {}"
      assert.ok(src.includes(target), 'M1 anchor not found')
      return src.replace(target, 'if (!wc) return {}')
    }
  },
  {
    name: 'M2 异常放行改成异常时 block',
    expect: 'T3-1',
    transform: (src) => {
      const target = 'logHandlerErrorThrottled(`${pluginId}:${entry.spec.id}`, err)\n        return {}'
      assert.ok(src.includes(target), 'M2 anchor not found')
      return src.replace(
        target,
        'logHandlerErrorThrottled(`${pluginId}:${entry.spec.id}`, err)\n        return { cancel: true }'
      )
    }
  },
  {
    name: 'M3 去掉 urls 通配过滤',
    expect: 'T1-3',
    transform: (src) => {
      const target = 'if (entry.matchers && !entry.matchers.some((re) => re.test(info.url))) continue'
      assert.ok(src.includes(target), 'M3 anchor not found')
      return src.replace(target, '/* mutation: urls filter removed */')
    }
  }
]

let totalPassed = 0
let totalFailed = 0
let mutationCaught = 0

try {
  // 正式闸
  resetStub()
  const mod = require(realBundle)
  console.log('[browser-request-filter-selftest] 正式断言：')
  const main = runTests(mod, 'real')
  totalPassed += main.passed
  totalFailed += main.failures.length

  // 变异自证：每个变异都必须让闸变红并命中预期断言
  console.log('[browser-request-filter-selftest] 变异自证：')
  for (const m of MUTATIONS) {
    const bundle = prepareMutatedBundle(m.name.split(' ')[0], m.transform)
    resetStub()
    delete require.cache[require.resolve(bundle)]
    const mutatedMod = require(bundle)
    const res = runTests(mutatedMod, m.name)
    const hit = res.failures.some((f) => f.id === m.expect || f.id.startsWith(m.expect + ' '))
    if (hit) {
      mutationCaught++
      totalPassed++
      console.log(`  PASS  ${m.name} -> 命中预期失败断言 ${m.expect}（共 ${res.failures.length} 条失败）`)
    } else {
      totalFailed++
      console.error(`  FAIL  ${m.name} -> 未命中预期失败断言 ${m.expect}（闸没变红 = 断言是摆设）`)
    }
  }

  // T8 插件主进程 ctx 集成：ctx.browser.addRequestFilter / getRequestFilterStats / getProxyConfig
  console.log('[browser-request-filter-selftest] ctx.browser 集成：')
  resetStub()
  const { createMainContext } = require(pluginsBundle)
  const pluginDir = join(work, 'sample-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'sample-plugin', version: '0.1.0' }))
  electronStub.__makeWc(101, 'webview')
  const parts = createMainContext('com.example.filter', pluginDir)
  const ctx = parts.ctx
  const integrationChecks = []
  const icheck = (id, cond, detail = '') => {
    integrationChecks.push({ id, cond, detail })
  }
  icheck('T8-1 ctx.browser 暴露 addRequestFilter/getRequestFilterStats/getProxyConfig', typeof ctx.browser.addRequestFilter === 'function' && typeof ctx.browser.getRequestFilterStats === 'function' && typeof ctx.browser.getProxyConfig === 'function')
  icheck('T8-2 ctx.browser 不暴露 setProxy（写权限归 settings/applyGlobalProxy）', !('setProxy' in ctx.browser))
  const disposeFilter = ctx.browser.addRequestFilter({ id: 'ads', handler: () => 'block' })
  const pluginReg = G.partitionRegistrations[0]
  icheck('T8-3 注册后 dispatcher 已就绪且只注册 persist:browser', Boolean(pluginReg) && pluginReg.partition === 'persist:browser' && G.defaultRegistrations.length === 0)
  let intRes = invoke(pluginReg, { url: 'https://ads.example.com/a.js', method: 'GET', webContentsId: 101 })
  icheck('T8-4 ctx 注册的规则生效（block）', intRes && intRes.cancel === true)
  const intStats = ctx.browser.getRequestFilterStats()
  icheck('T8-5 统计按 pluginId 计入', intStats.blocked['com.example.filter'] === 1 && intStats.evaluated === 1, JSON.stringify(intStats))
  const proxyCfg = ctx.browser.getProxyConfig()
  icheck('T8-6 getProxyConfig 返回配置对象（mode 字段存在）', Boolean(proxyCfg) && typeof proxyCfg.mode === 'string', JSON.stringify(proxyCfg))
  // 模拟插件 teardown（LIFO disposables + markDisposed）
  for (let i = parts.disposables.length - 1; i >= 0; i--) parts.disposables[i]()
  parts.markDisposed()
  intRes = invoke(pluginReg, { url: 'https://ads.example.com/a.js', method: 'GET', webContentsId: 101 })
  icheck('T8-7 插件 dispose 后规则自动摘除（放行）', intRes && intRes.cancel !== true, JSON.stringify(intRes))
  let disposedThrew = false
  try {
    ctx.browser.addRequestFilter({ id: 'after', handler: () => 'block' })
  } catch {
    disposedThrew = true
  }
  icheck('T8-8 dispose 后 addRequestFilter 被拒（assertNotDisposed）', disposedThrew)
  let statsThrew = false
  try {
    ctx.browser.getRequestFilterStats()
  } catch {
    statsThrew = true
  }
  icheck('T8-9 dispose 后 getRequestFilterStats 被拒', statsThrew)
  disposeFilter()
  for (const c of integrationChecks) {
    if (c.cond) {
      totalPassed++
      console.log(`  PASS  ${c.id}`)
    } else {
      totalFailed++
      console.error(`  FAIL  ${c.id}${c.detail ? ` -> ${c.detail}` : ''}`)
    }
  }

  console.log(
    `[browser-request-filter-selftest] 断言总数 ${totalPassed + totalFailed}，通过 ${totalPassed}，失败 ${totalFailed}，变异自证 ${mutationCaught}/${MUTATIONS.length}`
  )
  if (totalFailed > 0) {
    console.error('FAILED (browser-request-filter-selftest)')
    process.exitCode = 1
  } else {
    console.log('ALL PASSED (browser-request-filter-selftest)')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
