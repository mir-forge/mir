#!/usr/bin/env node
/**
 * Browser Downloads selftest:
 * 1. resolveUniqueDownloadPath appends (1), (2) while preserving extension.
 * 2. normalizePersistedDownloads converts leftover progressing/paused to interrupted and caps at 100.
 * 3. isBlankDownloadPopup detects blank download-only popups and spares real navigated popups.
 * 4. 主进程 IPC handler 契约：browser-download:open / show-in-folder / open-folder 返回结构化结果
 *    （file-gone / open-failed + message / ok:true / 文件与目录分流）。
 * 5. 下载浮层全局单实例：CenterPane 恰好渲染一份，BrowserPanel / BrowserTab 不再渲染，
 *    mousedown 判定走 store 持有的 root 引用 + `.bd-popover` class 双保险。
 */
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-browser-downloads-selftest-'))
const require = createRequire(import.meta.url)

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const state = () => globalThis.__mirTest
const path = require('path')
const makeSession = () => ({
  on: () => {},
  downloadURL: () => {},
  getUserAgent: () => 'mir-selftest-ua',
  cookies: { get: async () => [] },
  webRequest: { onBeforeSendHeaders: () => {} }
})
module.exports = {
  app: {
    getPath: (name) =>
      name === 'userData'
        ? state().userDataDir || path.join(state().downloadsDir, '..', 'mir-user-data')
        : state().downloadsDir
  },
  ipcMain: { handle: (ch, fn) => { state().ipcHandlers[ch] = fn } },
  session: { fromPartition: () => makeSession() },
  net: {
    request: () => ({
      on: () => {},
      setHeader: () => {},
      abort: () => {},
      end: () => {}
    })
  },
  shell: {
    openPath: async (p) => { state().openPathCalls.push(p); return state().openPathResult },
    showItemInFolder: (p) => { state().showItemInFolderCalls.push(p) }
  }
}
`
)

const storeStubPath = join(work, 'stub-store.cjs')
writeFileSync(
  storeStubPath,
  `class Store {
  get() { return globalThis.__mirTest.stored }
  set() {}
}
module.exports = Store
`
)

const bundlePath = join(work, 'browserDownloads.cjs')
const downloadsDir = join(work, 'Downloads')
const presentFile = join(downloadsDir, 'present.txt')
const subDir = join(downloadsDir, 'folder')
const missingFile = join(downloadsDir, 'gone.txt')
const noPermDir = join(work, 'no-perm')
const noPermTarget = join(noPermDir, 'secret.txt')
let noPermLocked = false

try {
  mkdirSync(downloadsDir, { recursive: true })
  writeFileSync(presentFile, 'hello')
  mkdirSync(subDir, { recursive: true })
  mkdirSync(noPermDir, { recursive: true })

  let canSimulateNoPerm = false
  try {
    chmodSync(noPermDir, 0o000)
    noPermLocked = true
    statSync(noPermTarget)
  } catch (err) {
    canSimulateNoPerm = Boolean(err && err.code === 'EACCES')
  }

  globalThis.__mirTest = {
    downloadsDir,
    userDataDir: join(work, 'userData'),
    ipcHandlers: {},
    openPathResult: '',
    openPathCalls: [],
    showItemInFolderCalls: [],
    stored: [
      {
        id: 'file-ok',
        url: 'https://a.test/present.txt',
        filename: 'present.txt',
        savePath: presentFile,
        state: 'completed',
        totalBytes: 5,
        receivedBytes: 5
      },
      {
        id: 'dir-ok',
        url: 'https://a.test/folder',
        filename: 'folder',
        savePath: subDir,
        state: 'completed'
      },
      {
        id: 'gone',
        url: 'https://a.test/gone.txt',
        filename: 'gone.txt',
        savePath: missingFile,
        state: 'completed'
      },
      {
        id: 'no-path',
        url: 'https://a.test/no-path.txt',
        filename: 'no-path.txt',
        savePath: '',
        state: 'completed'
      },
      {
        id: 'no-perm',
        url: 'https://a.test/secret.txt',
        filename: 'secret.txt',
        savePath: noPermTarget,
        state: 'completed'
      }
    ]
  }
  const state = globalThis.__mirTest

  await build({
    entryPoints: [join(root, 'src', 'main', 'browserDownloads.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    alias: {
      electron: stubPath,
      'electron-store': storeStubPath
    }
  })

  const mod = require(bundlePath)

  // 1. Unique path resolution
  const existing = new Set(['/dl/report.pdf', '/dl/report (1).pdf', '/dl/archive'])
  const existsFn = (p) => existing.has(p)

  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'fresh.zip', existsFn), '/dl/fresh.zip')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'report.pdf', existsFn), '/dl/report (2).pdf')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'archive', existsFn), '/dl/archive (1)')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', '   ', existsFn), '/dl/download')

  // 2. Persisted normalization (leftover progressing/paused -> interrupted, cap at 100)
  const rawList = [
    { id: '1', url: 'https://a.test/1.zip', filename: '1.zip', state: 'progressing', canResume: true, speedBytesPerSec: 1024 },
    { id: '2', url: 'https://a.test/2.zip', filename: '2.zip', state: 'paused', canResume: true },
    { id: '3', url: 'https://a.test/3.zip', filename: '3.zip', state: 'completed', totalBytes: 500, receivedBytes: 500 }
  ]
  for (let i = 4; i <= 110; i++) {
    rawList.push({ id: String(i), url: `https://a.test/${i}.bin`, filename: `${i}.bin`, state: 'completed' })
  }
  const normalized = mod.normalizePersistedDownloads(rawList)
  assert.equal(normalized.length, 100)
  assert.equal(normalized[0].state, 'interrupted')
  assert.equal(normalized[0].canResume, false)
  assert.equal(normalized[0].speedBytesPerSec, 0)
  assert.equal(normalized[1].state, 'interrupted')
  assert.equal(normalized[2].state, 'completed')

  // 3. Blank download popup detection
  assert.equal(mod.isBlankDownloadPopup(undefined, 'about:blank'), false)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: false }, ''), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: false }, 'about:blank'), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: true }, 'about:blank'), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: true }, 'https://accounts.google.com/oauth'), false)

  // 4. Main-process IPC handler contracts (structured results)
  mod.initBrowserDownloads(() => null)
  mod.registerBrowserDownloadIpc()
  const call = (channel, ...args) => state.ipcHandlers[channel]({}, ...args)
  assert.equal(typeof state.ipcHandlers['browser-download:open'], 'function')
  assert.equal(typeof state.ipcHandlers['browser-download:show-in-folder'], 'function')
  assert.equal(typeof state.ipcHandlers['browser-download:open-folder'], 'function')

  // 4a. 文件不存在 -> file-gone（且不会调用 shell.openPath）
  let res = await call('browser-download:open', 'gone')
  assert.deepEqual(res, { ok: false, error: 'file-gone', path: missingFile })
  assert.equal(state.openPathCalls.length, 0)

  // 4b. 条目缺失 / savePath 为空
  assert.deepEqual(await call('browser-download:open', 'nope'), { ok: false, error: 'not-found-entry' })
  assert.deepEqual(await call('browser-download:open', 'no-path'), { ok: false, error: 'missing-path' })

  // 4c. 成功打开文件 -> ok:true + path
  state.openPathResult = ''
  res = await call('browser-download:open', 'file-ok')
  assert.deepEqual(res, { ok: true, path: presentFile })
  assert.deepEqual(state.openPathCalls, [presentFile])

  // 4d. shell.openPath 返回错误串 -> open-failed + message
  state.openPathResult = 'No application knows how to open'
  state.openPathCalls.length = 0
  res = await call('browser-download:open', 'file-ok')
  assert.deepEqual(res, {
    ok: false,
    error: 'open-failed',
    message: 'No application knows how to open',
    path: presentFile
  })
  assert.deepEqual(state.openPathCalls, [presentFile])

  // 4e. 无权限（EPERM/EACCES）-> no-permission（root 环境下无法模拟时跳过）
  if (canSimulateNoPerm) {
    res = await call('browser-download:open', 'no-perm')
    assert.equal(res.ok, false)
    assert.equal(res.error, 'no-permission')
    assert.equal(res.path, noPermTarget)
  }

  // 4f. show-in-folder：文件走 showItemInFolder，目录走 openPath
  state.openPathResult = ''
  state.openPathCalls.length = 0
  state.showItemInFolderCalls.length = 0
  res = await call('browser-download:show-in-folder', 'file-ok')
  assert.deepEqual(res, { ok: true, path: presentFile })
  assert.deepEqual(state.showItemInFolderCalls, [presentFile])
  assert.equal(state.openPathCalls.length, 0)

  res = await call('browser-download:show-in-folder', 'dir-ok')
  assert.deepEqual(res, { ok: true, path: subDir })
  assert.deepEqual(state.openPathCalls, [subDir])
  assert.equal(state.showItemInFolderCalls.length, 1)

  res = await call('browser-download:show-in-folder', 'gone')
  assert.equal(res.ok, false)
  assert.equal(res.error, 'file-gone')

  // 4g. open-folder：成功 / openPath 报错
  state.openPathCalls.length = 0
  res = await call('browser-download:open-folder')
  assert.deepEqual(res, { ok: true, path: downloadsDir })
  assert.deepEqual(state.openPathCalls, [downloadsDir])

  state.openPathResult = 'permission denied'
  res = await call('browser-download:open-folder')
  assert.deepEqual(res, {
    ok: false,
    error: 'open-failed',
    message: 'permission denied',
    path: downloadsDir
  })

  // 5. Popover single instance + robust close check (static assertions)
  const readSrc = (rel) => readFileSync(join(root, rel), 'utf8')
  const popoverHosts = [
    'src/renderer/src/components/center/BrowserPanel.vue',
    'src/renderer/src/components/center/BrowserTab.vue'
  ]
  for (const file of popoverHosts) {
    const src = readSrc(file)
    assert.equal(src.includes('<BrowserDownloadPopover'), false, `${file} 不应再渲染 BrowserDownloadPopover`)
    assert.equal(src.includes('BrowserDownloadPopover.vue'), false, `${file} 不应再 import BrowserDownloadPopover`)
  }

  const centerSrc = readSrc('src/renderer/src/components/center/CenterPane.vue')
  const centerRenderCount = (centerSrc.match(/<BrowserDownloadPopover\b/g) || []).length
  assert.equal(centerRenderCount, 1, 'CenterPane 必须恰好渲染一份 BrowserDownloadPopover')
  assert.ok(
    centerSrc.includes("import BrowserDownloadPopover from './BrowserDownloadPopover.vue'"),
    'CenterPane 必须 import BrowserDownloadPopover'
  )

  const popoverSrc = readSrc('src/renderer/src/components/center/BrowserDownloadPopover.vue')
  assert.ok(
    popoverSrc.includes('store.isInsidePopover('),
    'onDocMouseDown 必须走 store 持有的 root 引用判定'
  )
  const storeSrc = readSrc('src/renderer/src/stores/browserDownloads.ts')
  assert.ok(storeSrc.includes("closest('.bd-popover')"), 'store.isInsidePopover 需带 .bd-popover 双保险')
  assert.ok(storeSrc.includes('force: true'), '失败提示必须带 force: true（否则默认配置下静默 no-op）')
  for (const fn of ['open', 'showInFolder', 'openFolder']) {
    const re = new RegExp(`async function ${fn}\\([^)]*\\)[^{]*\\{[\\s\\S]*?notifyActionFailure\\(result\\)`)
    assert.ok(re.test(storeSrc), `${fn}() 必须消费结构化结果并提示失败`)
  }

  // 5a. 失败提示去重（同一文案 800ms 内不重复弹）
  assert.ok(
    /FAILURE_TOAST_DEDUPE_MS\s*=\s*800/.test(storeSrc),
    '失败提示需定义 800ms 去重窗口'
  )
  assert.ok(
    storeSrc.includes('lastFailureToastAt.get(text)') && storeSrc.includes('lastFailureToastAt.set(text, now)'),
    'notifyActionFailure 需按文案做短时间去重'
  )

  // 5b. 内部错误码不外露：not-found-entry / missing-path 单独映射友好文案
  assert.ok(
    /result\.error === 'not-found-entry'[\s\S]{0,200}browser\.downloadEntryNotFound/.test(storeSrc),
    'not-found-entry 需映射到 downloadEntryNotFound（不暴露错误码）'
  )
  assert.ok(
    /result\.error === 'missing-path'[\s\S]{0,200}browser\.downloadMissingPath/.test(storeSrc),
    'missing-path 需映射到 downloadMissingPath（不带 {path}）'
  )
  const entryNotFoundIdx = storeSrc.indexOf("result.error === 'not-found-entry'")
  const entryNotFoundBranch = storeSrc.slice(entryNotFoundIdx, storeSrc.indexOf('}', entryNotFoundIdx) + 1)
  assert.equal(
    entryNotFoundBranch.includes('downloadOpenFailed'),
    false,
    'not-found-entry 不能落到 downloadOpenFailed（会露出内部错误码）'
  )
  const missingPathIdx = storeSrc.indexOf("result.error === 'missing-path'")
  const missingPathBranch = storeSrc.slice(missingPathIdx, storeSrc.indexOf('}', missingPathIdx) + 1)
  assert.equal(
    missingPathBranch.includes('{ path:'),
    false,
    'missing-path 文案不应带 {path} 参数'
  )

  // 5c. i18n key 中英齐平、占位符一致，且英文无权限文案不限定 Downloads folder
  const zh = JSON.parse(readSrc('src/renderer/src/i18n/locales/zh-CN.json'))
  const en = JSON.parse(readSrc('src/renderer/src/i18n/locales/en.json'))
  for (const key of [
    'downloadFileGone',
    'downloadOpenFailed',
    'downloadNoPermission',
    'downloadEntryNotFound',
    'downloadMissingPath'
  ]) {
    assert.equal(typeof zh.browser[key], 'string', `zh-CN 缺少 browser.${key}`)
    assert.equal(typeof en.browser[key], 'string', `en 缺少 browser.${key}`)
    assert.ok(zh.browser[key].trim().length > 0, `zh-CN browser.${key} 不能为空`)
    assert.ok(en.browser[key].trim().length > 0, `en browser.${key} 不能为空`)
    const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join(',')
    assert.equal(
      placeholders(zh.browser[key]),
      placeholders(en.browser[key]),
      `browser.${key} 中英占位符必须一致`
    )
  }
  assert.equal(
    /Downloads folder/.test(en.browser.downloadNoPermission),
    false,
    '英文无权限文案不应写死 Downloads folder'
  )
  assert.ok(
    /file or folder/.test(en.browser.downloadNoPermission),
    '英文无权限文案应为通用表述（file or folder）'
  )

  console.log('browser-downloads selftest passed')
} finally {
  if (noPermLocked) {
    try {
      chmodSync(noPermDir, 0o700)
    } catch {
      // Ignore cleanup failures
    }
  }
  rmSync(work, { recursive: true, force: true })
}
