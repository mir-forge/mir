#!/usr/bin/env node
/**
 * Download Engine selftest（纯逻辑断言，不依赖真实网络 / Electron 运行时）：
 * 1. parseContentRange
 * 2. planSegments（覆盖无空洞无重叠 / 小文件 1 段 / total=0 / connections > 块数）
 * 3. shouldTakeOver 逐条规则
 * 4. mapEngineState
 * 5. validateResume
 * 6. computeEta
 * 7. serializeMeta / deserializeMeta 往返与容错
 * 8. normalizeDownloadAccelerationSettings 钳制（connections 1..16 / chunkSizeMB 1..32）
 * 9. formatEta 展示格式（renderer/utils/eta.ts）
 * 10. 源码守卫：分流在建 record 之前、onBeforeSendHeaders 只注册一次、引擎用 net.request、
 *    shared/downloadEngine.ts 不 import electron、before-quit 调 flushAndPauseAll、
 *    设置项/浮层/i18n 接线（下载加速）
 */
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-download-engine-selftest-'))
const require = createRequire(import.meta.url)

try {
  const bundlePath = join(work, 'downloadEngine.cjs')
  await build({
    entryPoints: [join(root, 'src', 'shared', 'downloadEngine.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath
  })
  const mod = require(bundlePath)

  // 1. parseContentRange
  assert.deepEqual(mod.parseContentRange('bytes 0-0/12345'), { start: 0, end: 0, total: 12345 })
  assert.deepEqual(mod.parseContentRange('bytes 100-199/200'), { start: 100, end: 199, total: 200 })
  assert.equal(mod.parseContentRange('bytes 0-0/*'), null)
  assert.equal(mod.parseContentRange(''), null)
  assert.equal(mod.parseContentRange('garbage'), null)
  assert.equal(mod.parseContentRange('bytes */12345'), null)
  assert.equal(mod.parseContentRange('bytes 10-5/100'), null)
  assert.equal(mod.parseContentRange('bytes 0-100/100'), null)

  // 2. planSegments
  const MB = 1024 * 1024
  const segs = mod.planSegments(10 * MB, 8, MB)
  assert.equal(segs.length, 8)
  assert.equal(segs[0].start, 0)
  assert.equal(segs[segs.length - 1].end, 10 * MB - 1)
  for (let i = 0; i < segs.length; i++) {
    assert.equal(segs[i].cursor, 0)
    assert.ok(segs[i].end >= segs[i].start)
    if (i > 0) assert.equal(segs[i].start, segs[i - 1].end + 1, '分片之间不能有空洞/重叠')
  }
  const small = mod.planSegments(1000, 8, MB)
  assert.equal(small.length, 1)
  assert.deepEqual(small[0], { start: 0, end: 999, cursor: 0 })
  assert.deepEqual(mod.planSegments(0, 8, MB), [])
  assert.deepEqual(mod.planSegments(-1, 8, MB), [])
  // connections 大于块数：2 块、16 连接 → 2 段，无空段
  const wide = mod.planSegments(2 * MB, 16, MB)
  assert.equal(wide.length, 2)
  for (const s of wide) assert.ok(s.end >= s.start)
  assert.equal(wide[0].start, 0)
  assert.equal(wide[1].end, 2 * MB - 1)
  // 非整除总量也覆盖完整
  const odd = mod.planSegments(10 * MB + 123, 8, MB)
  assert.equal(odd[0].start, 0)
  assert.equal(odd[odd.length - 1].end, 10 * MB + 122)
  for (let i = 1; i < odd.length; i++) assert.equal(odd[i].start, odd[i - 1].end + 1)

  // 3. shouldTakeOver
  const baseCtx = {
    url: 'https://example.com/file.zip',
    urlChain: ['https://example.com/file.zip'],
    method: 'GET',
    totalBytes: 10 * MB,
    mimeType: 'application/zip',
    headers: { 'accept-language': 'zh-CN' },
    settings: { enabled: true, connections: 8, chunkSizeMB: 8 }
  }
  const take = (patch) => mod.shouldTakeOver({ ...baseCtx, ...patch })
  assert.deepEqual(take({}), { takeOver: true })
  assert.deepEqual(take({ url: 'blob:https://example.com/abc' }), { takeOver: false, reason: 'protocol' })
  assert.deepEqual(take({ url: 'data:text/plain,hi' }), { takeOver: false, reason: 'protocol' })
  assert.deepEqual(take({ url: 'file:///tmp/a.zip' }), { takeOver: false, reason: 'protocol' })
  assert.deepEqual(
    take({ urlChain: ['data:text/plain,hi', 'https://example.com/file.zip'] }),
    { takeOver: false, reason: 'protocol' }
  )
  assert.deepEqual(take({ method: 'POST' }), { takeOver: false, reason: 'method' })
  assert.deepEqual(take({ method: undefined }), { takeOver: false, reason: 'method' })
  assert.deepEqual(take({ totalBytes: 0 }), { takeOver: false, reason: 'unknown-size' })
  assert.deepEqual(take({ totalBytes: -1 }), { takeOver: false, reason: 'unknown-size' })
  assert.deepEqual(take({ totalBytes: MB - 1 }), { takeOver: false, reason: 'too-small' })
  assert.deepEqual(take({ headers: { Authorization: 'Bearer x' } }), { takeOver: false, reason: 'auth-header' })
  assert.deepEqual(
    take({ headers: { 'Content-Type': 'multipart/form-data; boundary=x' } }),
    { takeOver: false, reason: 'auth-header' }
  )
  assert.deepEqual(take({ settings: { enabled: false, connections: 8, chunkSizeMB: 8 } }), {
    takeOver: false,
    reason: 'disabled'
  })
  assert.deepEqual(take({ settings: null }), { takeOver: true })
  assert.deepEqual(take({ totalBytes: MB }), { takeOver: true })

  // 4. mapEngineState
  for (const s of ['queued', 'probing', 'downloading']) assert.equal(mod.mapEngineState(s), 'progressing')
  assert.equal(mod.mapEngineState('paused'), 'paused')
  assert.equal(mod.mapEngineState('completed'), 'completed')
  assert.equal(mod.mapEngineState('cancelled'), 'cancelled')
  assert.equal(mod.mapEngineState('failed'), 'interrupted')

  // 5. validateResume
  const prev = { etag: '"abc"', totalBytes: 12345, lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' }
  const same = { etag: '"abc"', totalBytes: 12345, lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' }
  assert.equal(mod.validateResume(prev, same).ok, true)
  assert.equal(mod.validateResume(prev, { ...same, etag: '"def"' }).ok, false)
  assert.equal(mod.validateResume(prev, { ...same, totalBytes: 12346 }).ok, false)
  assert.equal(mod.validateResume(prev, { ...same, lastModified: 'Thu, 02 Jan 2026 00:00:00 GMT' }).ok, false)
  assert.equal(mod.validateResume({ ...prev, etag: '' }, { ...same, etag: '' }).ok, false)
  assert.equal(mod.validateResume({ ...prev, etag: '' }, same).ok, false)

  // 6. computeEta
  assert.equal(mod.computeEta(0, 1000, 100), 10)
  assert.equal(mod.computeEta(500, 1000, 100), 5)
  assert.equal(mod.computeEta(0, 1000, 0), null)
  assert.equal(mod.computeEta(0, 0, 100), null)
  assert.equal(mod.computeEta(1000, 1000, 100), 0)
  assert.equal(mod.computeEta(1500, 1000, 100), 0)

  // 7. serializeMeta / deserializeMeta
  const meta = {
    id: 'task-1',
    url: 'https://example.com/a.zip',
    finalUrl: 'https://cdn.example.com/a.zip',
    savePath: '/tmp/a.zip',
    partPath: '/tmp/userData/browser-downloads/task-1.part',
    totalBytes: 10 * MB,
    etag: '"abc"',
    lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT',
    chunkSize: MB,
    segments: mod.planSegments(10 * MB, 8, MB),
    connections: 8,
    state: 'paused',
    createdAt: 1000,
    updatedAt: 2000,
    mimeType: 'application/zip',
    fromWebContentsId: 7
  }
  const serialized = mod.serializeMeta(meta)
  assert.equal(typeof serialized, 'string')
  assert.deepEqual(mod.deserializeMeta(serialized), meta)
  assert.equal(mod.deserializeMeta('{bad json'), null)
  assert.equal(mod.deserializeMeta('null'), null)
  assert.equal(mod.deserializeMeta(JSON.stringify({ id: 'x' })), null)
  assert.equal(
    mod.deserializeMeta(JSON.stringify({ ...meta, segments: [{ start: 0, end: 10, cursor: 99 }] })),
    null,
    'cursor 越过 end 的分片应判非法'
  )
  assert.equal(mod.deserializeMeta(JSON.stringify({ ...meta, version: 999 })), null)
  const minimal = mod.deserializeMeta(JSON.stringify(meta))
  assert.ok(minimal && minimal.id === 'task-1' && minimal.segments.length === 8)

  // 8. normalizeDownloadAccelerationSettings 钳制
  assert.deepEqual(mod.normalizeDownloadAccelerationSettings(undefined), {
    enabled: true,
    connections: 8,
    chunkSizeMB: 8
  })
  assert.deepEqual(
    mod.normalizeDownloadAccelerationSettings({ enabled: false, connections: 99, chunkSizeMB: 999 }),
    { enabled: false, connections: 16, chunkSizeMB: 32 }
  )
  assert.deepEqual(
    mod.normalizeDownloadAccelerationSettings({ enabled: 'yes', connections: 0, chunkSizeMB: 0 }),
    { enabled: true, connections: 1, chunkSizeMB: 1 }
  )
  assert.equal(mod.normalizeDownloadAccelerationSettings({ connections: -5 }).connections, 1)
  assert.equal(mod.normalizeDownloadAccelerationSettings({ chunkSizeMB: 0.2 }).chunkSizeMB, 1)

  // 9. formatEta（renderer 纯函数）
  const etaBundlePath = join(work, 'eta.cjs')
  await build({
    entryPoints: [join(root, 'src', 'renderer', 'src', 'utils', 'eta.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: etaBundlePath
  })
  const etaMod = require(etaBundlePath)
  assert.equal(etaMod.formatEta(0), '0:00')
  assert.equal(etaMod.formatEta(80), '1:20')
  assert.equal(etaMod.formatEta(59), '0:59')
  assert.equal(etaMod.formatEta(3661), '1:01:01')
  assert.equal(etaMod.formatEta(undefined), '')
  assert.equal(etaMod.formatEta(null), '')
  assert.equal(etaMod.formatEta(NaN), '')
  assert.equal(etaMod.formatEta(-3), '0:00')

  // 10. Source guards
  const readSrc = (rel) => readFileSync(join(root, rel), 'utf8')
  const browserDownloadsSrc = readSrc('src/main/browserDownloads.ts')
  const engineSrc = readSrc('src/main/downloads/engine.ts')
  const sharedEngineSrc = readSrc('src/shared/downloadEngine.ts')
  const indexSrc = readSrc('src/main/index.ts')

  const takeoverIdx = browserDownloadsSrc.indexOf('shouldTakeOver({')
  const engineRecordIdx = browserDownloadsSrc.indexOf('const engineRecord: BrowserDownloadItem = {')
  const chromiumRecordIdx = browserDownloadsSrc.indexOf('const record: BrowserDownloadItem = {')
  assert.ok(takeoverIdx !== -1, 'browserDownloads.ts 必须调用 shouldTakeOver')
  assert.ok(engineRecordIdx > takeoverIdx, 'shouldTakeOver 分流必须在建引擎 record 之前')
  assert.ok(chromiumRecordIdx > takeoverIdx, 'shouldTakeOver 分流必须在建 Chromium record 之前')

  const beforeSendCount = (browserDownloadsSrc.match(/onBeforeSendHeaders\(/g) || []).length
  assert.equal(beforeSendCount, 1, 'onBeforeSendHeaders 只能注册一次')
  assert.ok(
    browserDownloadsSrc.includes('bypassRegisteredSessions'),
    'onBeforeSendHeaders 注册需要 WeakSet 防重复'
  )

  assert.ok(engineSrc.includes('net.request('), '引擎必须用 Electron net.request（继承 session 代理）')
  assert.equal(/from\s+['"]node:https['"]|from\s+['"]https['"]|require\(['"]https['"]\)/.test(engineSrc), false)
  assert.equal(/from\s+['"]electron['"]/.test(sharedEngineSrc), false, 'shared/downloadEngine.ts 不得 import electron')

  // 10b. P2/P3 加固项源码守卫
  const enqueueIdx = engineSrc.indexOf('enqueue(input: EngineEnqueueInput): void {')
  const enqueueSetIdx = engineSrc.indexOf('this.tasks.set(meta.id, task)', enqueueIdx)
  assert.ok(enqueueIdx !== -1 && enqueueSetIdx > enqueueIdx, 'enqueue 必须存在且写入 tasks 映射')
  const enqueueBody = engineSrc.slice(enqueueIdx, enqueueSetIdx)
  assert.ok(
    enqueueBody.includes('this.tasks.has(input.id)'),
    'enqueue 入口必须做同 id 覆盖检查（this.tasks.has(input.id)）'
  )
  for (const anchor of ['abortActive(existing)', 'unlinkSync(existing.meta.partPath)', 'clearBackoff(existing)']) {
    assert.ok(enqueueBody.includes(anchor), `enqueue 覆盖旧任务前必须先安全终止旧任务：${anchor}`)
  }
  assert.ok(
    engineSrc.includes('parseContentRange(headerValue(res.headers, \'content-range\'))'),
    '206 响应必须解析 Content-Range 头'
  )
  assert.ok(
    engineSrc.includes('contentRange.start !== expectedStart'),
    '206 响应必须校验 Content-Range 起点 === 本次请求的 startAbs'
  )
  assert.ok(engineSrc.includes('stream.write(data, (err) =>'), 'cursor 只能在 write 回调确认后推进')
  assert.ok(
    !/seg\.cursor \+= data\.length\n\s+task\.record\.receivedBytes = sumCursor\(task\.meta\)\n\s+let ok = true/.test(engineSrc),
    '不得保留「先 cursor += 再 write」的超前写法'
  )
  for (const hdr of ['accept-encoding', 'if-none-match', 'if-modified-since', 'if-range']) {
    assert.ok(
      new RegExp(`['"]${hdr}['"]`).test(engineSrc),
      `buildHeaders 必须剔除旁路头 ${hdr}`
    )
  }
  assert.ok(
    engineSrc.includes("headers['Accept-Encoding'] = 'identity'"),
    '分片请求必须显式设置 Accept-Encoding: identity'
  )
  assert.ok(
    /status === 200\)\s*\{[\s\S]{0,400}res\.destroy\?\.\(\)[\s\S]{0,400}triggerFallback\(task, 'range-unsupported'\)/.test(
      engineSrc
    ),
    '分片收到 200 时必须显式 res.destroy() 后再回退 Chromium'
  )
  const chromiumRecordBody = browserDownloadsSrc.slice(
    chromiumRecordIdx,
    chromiumRecordIdx + 500
  )
  assert.ok(
    chromiumRecordBody.includes("engine: 'chromium'"),
    'Chromium 分支建 record 时必须显式写 engine: chromium'
  )

  assert.ok(
    indexSrc.includes('downloadEngine.flushAndPauseAll()'),
    'index.ts before-quit 必须调用 downloadEngine.flushAndPauseAll()'
  )
  assert.ok(
    browserDownloadsSrc.includes('downloadEngine.restore()'),
    'initBrowserDownloads 必须调用 downloadEngine.restore()'
  )
  for (const fn of ['pause', 'resume', 'cancel', 'retry']) {
    assert.ok(
      browserDownloadsSrc.includes(`downloadEngine.${fn}(id)`),
      `IPC 路由必须把 ${fn} 交给下载引擎`
    )
  }
  assert.ok(browserDownloadsSrc.includes('downloadEngine.remove(id)'), 'IPC remove 必须通知下载引擎')

  // 10a. 设置项 → 主进程字段对齐 + 浮层/i18n 接线
  const settingsStoreSrc = readSrc('src/renderer/src/stores/settings.ts')
  assert.equal(
    (settingsStoreSrc.match(/normalizeDownloadAccelerationSettings\(/g) || []).length,
    2,
    'downloadAcceleration 必须在 load 与 update 两处都归一化'
  )
  assert.ok(
    settingsStoreSrc.includes('downloadAcceleration: normalizeDownloadAccelerationSettings('),
    'load 处需归一化 downloadAcceleration（缺失字段补默认）'
  )
  assert.ok(
    settingsStoreSrc.includes('cleanPatch.downloadAcceleration = normalizeDownloadAccelerationSettings('),
    'update 处需归一化 downloadAcceleration（钳制后落盘）'
  )
  assert.ok(
    settingsStoreSrc.includes('downloadAcceleration: DownloadAccelerationSettings'),
    'Settings 接口必须包含 downloadAcceleration'
  )
  const browserPageSrc = readSrc('src/renderer/src/components/settings/pages/BrowserPage.vue')
  for (const anchor of [
    'browser.downloadAcceleration.enabled',
    'browser.downloadAcceleration.connections',
    'browser.downloadAcceleration.chunkSizeMB'
  ]) {
    assert.ok(browserPageSrc.includes(`setting-id="${anchor}"`), `BrowserPage 缺少设置项锚点 ${anchor}`)
  }
  assert.ok(
    browserPageSrc.includes('settingsStore.update') && browserPageSrc.includes('downloadAcceleration:'),
    'BrowserPage 必须走现有 settingsStore.update 持久化链路'
  )
  const popoverSrc2 = readSrc('src/renderer/src/components/center/BrowserDownloadPopover.vue')
  assert.ok(popoverSrc2.includes("from '../../utils/eta'"), '浮层必须复用 utils/eta 的 formatEta')
  assert.ok(popoverSrc2.includes('browser.downloadEta'), '浮层必须展示 ETA')
  assert.ok(popoverSrc2.includes('browser.downloadConnectionsUnit'), '浮层必须展示并发连接数')
  assert.ok(popoverSrc2.includes('browser.downloadAcceleratedTag'), '浮层必须展示加速标记')
  assert.ok(popoverSrc2.includes('const conn = item.connections'), '并发标识取 item.connections')
  assert.ok(popoverSrc2.includes('conn > 1'), '并发标识仅在 connections > 1 时显示')
  assert.ok(popoverSrc2.includes('eta > 0'), 'ETA 仅在 etaSeconds > 0 时显示')
  const zh2 = JSON.parse(readSrc('src/renderer/src/i18n/locales/zh-CN.json'))
  const en2 = JSON.parse(readSrc('src/renderer/src/i18n/locales/en.json'))
  for (const key of ['downloadEta', 'downloadConnectionsUnit', 'downloadAcceleratedTag']) {
    assert.equal(typeof zh2.browser[key], 'string', `zh-CN 缺少 browser.${key}`)
    assert.equal(typeof en2.browser[key], 'string', `en 缺少 browser.${key}`)
    const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join(',')
    assert.equal(
      placeholders(zh2.browser[key]),
      placeholders(en2.browser[key]),
      `browser.${key} 占位符必须一致`
    )
  }
  for (const key of [
    'downloadSection',
    'downloadSectionSubtitle',
    'downloadAccelerate',
    'downloadAccelerateDesc',
    'downloadConnections',
    'downloadConnectionsDesc',
    'downloadConnectionsUnit',
    'downloadChunkSize',
    'downloadChunkSizeDesc',
    'downloadChunkSizeUnit'
  ]) {
    assert.equal(typeof zh2.settingsV2.browser[key], 'string', `zh-CN 缺少 settingsV2.browser.${key}`)
    assert.equal(typeof en2.settingsV2.browser[key], 'string', `en 缺少 settingsV2.browser.${key}`)
  }

  const pkg = JSON.parse(readSrc('package.json'))
  assert.equal(
    pkg.scripts['browser-downloads-engine:selftest'],
    'node scripts/browser-downloads-engine-selftest.mjs'
  )
  assert.ok(
    pkg.scripts.selftest.includes('browser-downloads-engine:selftest'),
    'selftest 链必须包含 browser-downloads-engine:selftest'
  )

  console.log('browser-downloads-engine selftest passed')
} finally {
  rmSync(work, { recursive: true, force: true })
}
