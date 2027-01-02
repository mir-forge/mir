#!/usr/bin/env node
/**
 * 更新器网络层「首包超时 + 双路径回退」自动化自测（纯 Node，不启动 Electron）。
 *
 * 背景：net.fetch 走 Electron defaultSession（proxy.ts 给它设了 networkProxy），
 * 在本机代理环境下会「连上但不返回响应头」，以前只有 AbortSignal.timeout(60s/180s)
 * 一个总超时，用户点更新后卡在「更新 0%」整整一分钟才回退 https.get。
 *
 * 本脚本从 src/main/updater.ts 里抽出真实源码（redactUrlForLog / createFetchSignalGuard /
 * withNetFetchFallback / createPctReporter）编译到临时目录，注入 net / 日志桩后逐条断言：
 *   1. 首包超时 → 立即 abort 并回退 https.get，且在首包超时窗口内完成；
 *   2. 首包成功 → 不发起第二条路径（不做双路并发）；
 *   3. 首包成功但读体挂住 → 总超时才 abort 并回退；
 *   4. HTTP 状态码错误（HttpStatusError）确定性失败，不回退也不重试；
 *   5. https.get 失败且上次 net.fetch 非超时 → 反向再试一次 net.fetch；
 *   6. 真实 socket 挂死（本地 http server 只 accept 不回响应头）→ abort 真的销毁连接并回退；
 *   7. dispose() 清掉定时器，不会遗留悬挂 timer；
 *   8. createPctReporter 首字节即 ≥1%（不再出现 0%），并做去重；
 *   9. 静态断言：updater.ts 不再使用 AbortSignal.timeout，四条路径统一走 withNetFetchFallback，
 *      发起下载前的首个事件不再带 progress: 0，delta 组装走字节级进度。
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-updater-net-selftest-'))

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

/** 按函数名截取「含签名」的完整函数源码（花括号配平，兼容 async / 泛型）。 */
function extractFunctionSource(src, name) {
  const sigRe = new RegExp(`(?:async\\s+)?function\\s+${name}\\b`)
  const m = sigRe.exec(src)
  if (!m) return ''
  const start = m.index
  const braceStart = src.indexOf('{', start)
  if (braceStart < 0) return ''
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // 被测代码里的超时定时器都是 unref 的（真实 Electron 进程有事件循环养着）；
  // 纯 Node 脚本里需要一个 ref 的定时器把事件循环顶住，否则进程会提前退出。
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await runAll()
  } finally {
    clearInterval(keepAlive)
  }
}

async function runAll() {
  const updaterPath = path.join(root, 'src/main/updater.ts')
  const updaterSrc = fs.readFileSync(updaterPath, 'utf8')

  // --- 从真实源码抽出网络层 helper ---
  const firstByteConstMatch = updaterSrc.match(/const FIRST_BYTE_TIMEOUT_MS = [^\n]+/)
  const fnNames = [
    'redactUrlForLog',
    'createFetchSignalGuard',
    'withNetFetchFallback',
    'createPctReporter',
    'createRangeProgressTracker'
  ]
  const extracted = fnNames.map((n) => extractFunctionSource(updaterSrc, n))
  for (let i = 0; i < fnNames.length; i++) {
    assert.ok(extracted[i].length > 0, `failed to extract ${fnNames[i]} from src/main/updater.ts`)
  }
  assert.ok(firstByteConstMatch, 'FIRST_BYTE_TIMEOUT_MS not found in src/main/updater.ts')

  const harness = `
const logs: string[] = []
function logToFile(msg: string): void { logs.push(msg) }
class HttpStatusError extends Error {
  status: number
  constructor(status: number, label = 'HTTP') {
    super(\`\${label} \${status}\`)
    this.status = status
  }
}
function canUseElectronNetFetch(): boolean {
  return typeof (globalThis as any).__testNetFetch === 'function'
}
${firstByteConstMatch[0]}
${extracted[0]}
${extracted[1]}
${extracted[2]}
${extracted[3]}
${extracted[4]}
export {
  logs,
  HttpStatusError,
  withNetFetchFallback,
  createFetchSignalGuard,
  createPctReporter,
  createRangeProgressTracker,
  redactUrlForLog,
  FIRST_BYTE_TIMEOUT_MS
}
`
  const harnessTs = path.join(work, 'updaterNetHarness.ts')
  const harnessJs = path.join(work, 'updaterNetHarness.cjs')
  fs.writeFileSync(harnessTs, harness, 'utf8')
  execFileSync(
    resolveEsbuildBin(root),
    [harnessTs, '--bundle', '--platform=node', '--format=cjs', `--outfile=${harnessJs}`],
    { cwd: root, stdio: 'pipe' }
  )
  const mod = require(harnessJs)
  const {
    logs,
    HttpStatusError,
    withNetFetchFallback,
    createFetchSignalGuard,
    createPctReporter,
    createRangeProgressTracker,
    redactUrlForLog,
    FIRST_BYTE_TIMEOUT_MS
  } = mod
  const resetLogs = () => {
    logs.length = 0
  }

  const URL_WITH_TOKEN =
    'https://objects.githubusercontent.com/github-production-release-asset/123/MIR-0.3.173-arm64-mac.zip?X-Amz-Signature=fakesig123&X-Amz-Credential=abc'

  // --- 0. 首包超时默认值在 8~10s ---
  check(
    '0  FIRST_BYTE_TIMEOUT_MS 默认值在 8~10 秒之间',
    FIRST_BYTE_TIMEOUT_MS >= 8000 && FIRST_BYTE_TIMEOUT_MS <= 10000,
    String(FIRST_BYTE_TIMEOUT_MS)
  )

  // --- 1. 首包超时 → 立即回退 https.get ---
  {
    resetLogs()
    let httpsCalls = 0
    let netCalls = 0
    globalThis.__testNetFetch = (_url, { signal }) => {
      netCalls++
      return new Promise((_resolve, reject) => {
        // 模拟「连上但不返回响应头」：只有 abort 时才失败
        signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
          { once: true }
        )
      })
    }
    const t0 = Date.now()
    const result = await withNetFetchFallback(
      { label: 'downloadBuffer', url: URL_WITH_TOKEN, totalTimeoutMs: 5000, firstByteMs: 150 },
      async (guard) => {
        const res = await globalThis.__testNetFetch(URL_WITH_TOKEN, { signal: guard.signal })
        guard.onFirstByte()
        return res
      },
      async () => {
        httpsCalls++
        return 'HTTPS-OK'
      }
    )
    const elapsed = Date.now() - t0
    const logText = logs.join('\n')
    check(
      '1a 首包超时后回退 https.get 并拿到数据（不回退前不返回）',
      result === 'HTTPS-OK' && httpsCalls === 1 && netCalls === 1,
      JSON.stringify({ result, httpsCalls, netCalls })
    )
    check(
      '1b 首包超时在 150ms 窗口附近触发（远小于总超时 5000ms）',
      elapsed >= 120 && elapsed < 1500,
      `elapsed=${elapsed}ms`
    )
    check(
      '1c 日志带阶段 + 超时原因 + 脱敏 URL（不泄漏签名查询串）',
      logText.includes('downloadBuffer net.fetch first-byte timeout after 150ms') &&
        logText.includes('url=https://objects.githubusercontent.com/github-production-release-asset/123/MIR-0.3.173-arm64-mac.zip?<redacted>') &&
        logText.includes('fallback https.get') &&
        !logText.includes('fakesig123'),
      logText
    )
  }

  // --- 2. 首包成功 → 不发起第二条路径 ---
  {
    resetLogs()
    let httpsCalls = 0
    globalThis.__testNetFetch = async () => {
      await sleep(10)
      return { ok: true, text: async () => 'NET-OK' }
    }
    const result = await withNetFetchFallback(
      { label: 'atom feed HTTP', url: 'https://github.com/mir-forge/mir/releases.atom', totalTimeoutMs: 5000, firstByteMs: 500 },
      async (guard) => {
        const res = await globalThis.__testNetFetch()
        guard.onFirstByte()
        return await res.text()
      },
      async () => {
        httpsCalls++
        return 'HTTPS-OK'
      }
    )
    check(
      '2a net.fetch 首包成功时直接返回，不再走 https.get（无并发下载）',
      result === 'NET-OK' && httpsCalls === 0 && logs.length === 0,
      JSON.stringify({ result, httpsCalls, logs })
    )
  }

  // --- 3. 首包成功但读体挂住 → 总超时才回退 ---
  {
    resetLogs()
    let httpsCalls = 0
    let abortedBy = ''
    globalThis.__testNetFetch = (_url, { signal }) =>
      new Promise((resolve) => {
        // 立刻返回响应头
        resolve({
          ok: true,
          text: () =>
            new Promise((_res, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  abortedBy = 'total'
                  reject(new Error('The operation was aborted'))
                },
                { once: true }
              )
            })
        })
      })
    const t0 = Date.now()
    const result = await withNetFetchFallback(
      { label: 'downloadBuffer', url: 'https://github.com/mir-forge/mir/releases/download/v0.3.173/hot-core.tar.gz', totalTimeoutMs: 200, firstByteMs: 2000 },
      async (guard) => {
        const res = await globalThis.__testNetFetch(URL_WITH_TOKEN, { signal: guard.signal })
        guard.onFirstByte()
        return await res.text()
      },
      async () => {
        httpsCalls++
        return 'HTTPS-OK'
      }
    )
    const elapsed = Date.now() - t0
    check(
      '3a 收到响应头后改为总超时计时：读体挂住时按总超时 abort 并回退',
      result === 'HTTPS-OK' &&
        httpsCalls === 1 &&
        abortedBy === 'total' &&
        elapsed >= 180 &&
        elapsed < 1500 &&
        logs.join('\n').includes('total timeout after 200ms'),
      JSON.stringify({ result, httpsCalls, abortedBy, elapsed, logs })
    )
  }

  // --- 4. HTTP 状态码错误不回退也不重试 ---
  {
    resetLogs()
    let httpsCalls = 0
    let netCalls = 0
    globalThis.__testNetFetch = async () => {
      netCalls++
      return { ok: false, status: 404 }
    }
    let thrown = null
    try {
      await withNetFetchFallback(
        { label: 'downloadBuffer', url: 'https://github.com/mir-forge/mir/releases/download/v0.3.173/hot-manifest.json', totalTimeoutMs: 1000, firstByteMs: 500 },
        async (guard) => {
          const res = await globalThis.__testNetFetch()
          guard.onFirstByte()
          if (!res.ok) throw new HttpStatusError(res.status)
          return 'never'
        },
        async () => {
          httpsCalls++
          return 'HTTPS-OK'
        }
      )
    } catch (err) {
      thrown = err
    }
    check(
      '4a net.fetch 返回 HTTP 404 时直接抛 HttpStatusError，不回退 https.get',
      thrown instanceof HttpStatusError && thrown.status === 404 && httpsCalls === 0 && netCalls === 1,
      JSON.stringify({ thrown: String(thrown), httpsCalls, netCalls })
    )
  }

  // --- 5. https.get 失败 + 上次 net.fetch 非超时 → 反向再试一次 net.fetch ---
  {
    resetLogs()
    let netCalls = 0
    let httpsCalls = 0
    globalThis.__testNetFetch = async () => {
      netCalls++
      if (netCalls === 1) throw new Error('net::ERR_CONNECTION_CLOSED')
      await sleep(5)
      return { ok: true, text: async () => 'NET-RETRY-OK' }
    }
    const result = await withNetFetchFallback(
      { label: 'atom feed HTTP', url: 'https://github.com/mir-forge/mir/releases.atom', totalTimeoutMs: 2000, firstByteMs: 500 },
      async (guard) => {
        const res = await globalThis.__testNetFetch()
        guard.onFirstByte()
        return await res.text()
      },
      async () => {
        httpsCalls++
        throw new Error('getaddrinfo ENOTFOUND github.com')
      }
    )
    check(
      '5a 直连 https.get 失败时反向重试 net.fetch 一次并成功（必须走代理的用户仍可更新）',
      result === 'NET-RETRY-OK' &&
        netCalls === 2 &&
        httpsCalls === 1 &&
        logs.join('\n').includes('net.fetch retry succeeded'),
      JSON.stringify({ result, netCalls, httpsCalls, logs })
    )
  }

  // --- 5b. 首包已经超时过 → 不再反向重试 net.fetch（避免再等一轮首包超时） ---
  {
    resetLogs()
    let netCalls = 0
    let httpsCalls = 0
    globalThis.__testNetFetch = (_url, { signal }) => {
      netCalls++
      return new Promise((_res, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    let thrown = null
    try {
      await withNetFetchFallback(
        { label: 'downloadBuffer', url: 'https://github.com/mir-forge/mir/releases/download/v0.3.173/hot-core.tar.gz', totalTimeoutMs: 2000, firstByteMs: 120 },
        async (guard) => {
          const res = await globalThis.__testNetFetch(URL_WITH_TOKEN, { signal: guard.signal })
          guard.onFirstByte()
          return res
        },
        async () => {
          httpsCalls++
          throw new Error('socket hang up')
        }
      )
    } catch (err) {
      thrown = err
    }
    check(
      '5b net.fetch 已因超时被掐断时，https.get 再失败不重复等待首包超时（直接报错）',
      thrown instanceof Error &&
        netCalls === 1 &&
        httpsCalls === 1 &&
        /downloadBuffer failed url=.*https\.get: socket hang up/.test(thrown.message) &&
        !logs.join('\n').includes('net.fetch retry'),
      JSON.stringify({ thrown: String(thrown), netCalls, httpsCalls, logs })
    )
  }

  // --- 6. 真实 socket 挂死（本地 http server 只 accept 不回响应头）---
  {
    resetLogs()
    let serverSawClose = false
    const server = http.createServer(() => {
      /* 故意不响应：模拟「连上但不返回响应头」 */
    })
    server.on('connection', (sock) => {
      sock.on('close', () => {
        serverSawClose = true
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const url = `http://127.0.0.1:${port}/hang?token=fakesig456`

    globalThis.__testNetFetch = (u, { signal }) =>
      new Promise((resolve, reject) => {
        const req = http.request(u, { method: 'GET' }, (res) => resolve({ ok: true, status: res.statusCode }))
        req.on('error', reject)
        const onAbort = () => {
          req.destroy(new Error('The operation was aborted due to timeout'))
          reject(new Error('The operation was aborted due to timeout'))
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        req.end()
      })

    let httpsCalls = 0
    const t0 = Date.now()
    const result = await withNetFetchFallback(
      { label: 'downloadRange', url, totalTimeoutMs: 5000, firstByteMs: 300 },
      async (guard) => {
        const res = await globalThis.__testNetFetch(url, { signal: guard.signal })
        guard.onFirstByte()
        return res
      },
      async () => {
        httpsCalls++
        return 'HTTPS-FALLBACK-OK'
      }
    )
    const elapsed = Date.now() - t0
    await sleep(80)
    check(
      '6a 真实 socket 挂死时在首包超时窗口内 abort 连接并回退成功',
      result === 'HTTPS-FALLBACK-OK' && httpsCalls === 1 && elapsed >= 250 && elapsed < 2000,
      JSON.stringify({ result, httpsCalls, elapsed })
    )
    check(
      '6b abort 真的销毁了底层 socket（无悬挂连接），日志脱敏查询串',
      serverSawClose && !logs.join('\n').includes('fakesig456') && logs.join('\n').includes('/hang?<redacted>'),
      JSON.stringify({ serverSawClose, logs })
    )
    await new Promise((resolve) => server.close(resolve))
  }

  // --- 7. dispose() 清掉定时器，不遗留悬挂 timer ---
  {
    const guard = createFetchSignalGuard(60, 60)
    guard.onFirstByte()
    guard.dispose()
    await sleep(140)
    check(
      '7  dispose() 后首包 / 总超时定时器都不会再触发（无悬挂 timer / socket）',
      guard.signal.aborted === false && guard.timeoutKind() === null,
      JSON.stringify({ aborted: guard.signal.aborted, kind: guard.timeoutKind() })
    )
    guard.dispose()
  }

  // --- 8. createPctReporter：首字节即 ≥1%，且去重 ---
  {
    const seen = []
    const report = createPctReporter((p) => seen.push(p))
    report(0, 1000)
    report(1, 1000) // 0.1% -> 1%（不出现 0%）
    report(2, 1000) // 仍 1% -> 去重
    report(500, 1000)
    report(1000, 1000)
    report(1000, 0) // 无 total 时不上报
    check(
      '8  createPctReporter 首字节即 ≥1%（不再出现「更新 0%」），并做百分比去重',
      JSON.stringify(seen) === JSON.stringify([1, 50, 100]),
      JSON.stringify(seen)
    )
  }

  // --- 9. redactUrlForLog ---
  {
    const redacted = redactUrlForLog(URL_WITH_TOKEN)
    check(
      '9  redactUrlForLog 只保留 origin + path，查询串整体剔除',
      redacted ===
        'https://objects.githubusercontent.com/github-production-release-asset/123/MIR-0.3.173-arm64-mac.zip?<redacted>' &&
        !redacted.includes('fakesig123'),
      redacted
    )
  }

  // --- 10. 静态断言 ---
  {
    const codeOnly = updaterSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/[^\n]*/g, '')
    check(
      '10a updater.ts 不再使用单段 AbortSignal.timeout（改由首包 + 总超时两段控制）',
      !codeOnly.includes('AbortSignal.timeout(')
    )

    const pathFns = ['fetchTextWithProxy', 'downloadBuffer', 'downloadFile', 'downloadRange']
    const bodies = pathFns.map((n) => extractFunctionSource(updaterSrc, n))
    check(
      '10b 四条网络路径统一走 withNetFetchFallback',
      bodies.every((b, i) => b.includes('withNetFetchFallback(') && b.includes('guard.onFirstByte()')),
      JSON.stringify(pathFns.map((n, i) => [n, bodies[i].includes('withNetFetchFallback(')]))
    )

    check(
      '10c 发起下载前的首个事件不再带 progress: 0（避免「更新 0%」僵死观感）',
      !/status: 'downloading',\s*\n?\s*version: (targetVersion|remoteVersion),\s*\n?\s*progress: 0/.test(updaterSrc) &&
        !updaterSrc.includes("progress: 0,") &&
        !updaterSrc.includes("progress: 0 }") &&
        !updaterSrc.includes('progress: 50'),
      'found progress: 0 / 50 in updater.ts'
    )

    const assembleBody = extractFunctionSource(updaterSrc, 'assembleDeltaZip')
    check(
      '10d assembleDeltaZip 走字节级进度（累计已收字节 / totalDownload）',
      assembleBody.includes('receivedBytes') &&
        assembleBody.includes('reportDownloadProgress') &&
        !assembleBody.includes('completedDownloads'),
      'assembleDeltaZip still uses range-count progress'
    )

    const downloadRangeBody = extractFunctionSource(updaterSrc, 'downloadRange')
    check(
      '10e downloadRange 支持按 chunk 的字节回调（onBytes）',
      downloadRangeBody.includes('onBytes?: (received: number) => void') && downloadRangeBody.includes('onBytes?.(received)'),
      downloadRangeBody.slice(0, 200)
    )

    check(
      '10f assembleDeltaZip 用 createRangeProgressTracker 累进度，兑底按实际 buf.length（不再用 rangeSize - reported）',
      assembleBody.includes('createRangeProgressTracker(') &&
        assembleBody.includes('track(buf.length)') &&
        !assembleBody.includes('rangeSize - reported') &&
        !assembleBody.includes('let reported'),
      assembleBody.slice(assembleBody.indexOf('downloadPromises'), assembleBody.indexOf('await Promise.all'))
    )
  }

  // --- 11. delta 字节进度：回退后不回退 + 兑底按实际长度 ---
  {
    // 11a：net.fetch 已回调 3000 字节后因总超时 abort，https.get 从 0 重新回调
    const deltas = []
    let total = 0
    const track = createRangeProgressTracker(4000, (d) => {
      deltas.push(d)
      total += d
    })
    const timeline = [3000, 1000, 2000, 3500, 4000, 4000, 5000]
    const totalsAfterEach = []
    for (const received of timeline) {
      track(received)
      totalsAfterEach.push(total)
    }
    const monotonic = totalsAfterEach.every((v, i) => i === 0 || v >= totalsAfterEach[i - 1])
    check(
      '11a 回退到 https.get 后从 0 重新回调时进度不回退（无负增量、单调不降）',
      monotonic &&
        deltas.every((d) => d > 0) &&
        JSON.stringify(deltas) === JSON.stringify([3000, 500, 500]) &&
        total === 4000 &&
        JSON.stringify(totalsAfterEach) === JSON.stringify([3000, 3000, 3000, 3500, 4000, 4000, 4000]),
      JSON.stringify({ deltas, totalsAfterEach })
    )

    // 11b：服务器返回短于 range 的响应（200 短包）→ 兑底只计实际 buf.length，不提前抬到 99%
    const shortDeltas = []
    const shortTrack = createRangeProgressTracker(4000, (d) => shortDeltas.push(d))
    shortTrack(1000) // 只收到 1000 字节，之后再无回调
    shortTrack(1000) // 兑底 track(buf.length) —— buf 就是 1000 字节
    check(
      '11b 短响应兑底按实际 buf.length 计进度（不把进度提前抬到 99%）',
      shortDeltas.length === 1 && shortDeltas[0] === 1000,
      JSON.stringify(shortDeltas)
    )

    // 11c：并发多个 range 各自独立，只累加增量，不串味
    let shared = 0
    const perRange = []
    const t1 = createRangeProgressTracker(2000, (d) => {
      shared += d
      perRange.push(['r1', d])
    })
    const t2 = createRangeProgressTracker(1000, (d) => {
      shared += d
      perRange.push(['r2', d])
    })
    t1(1500)
    t2(600)
    t1(1000) // r1 回退重启（https 从 0 回调）—— 不应扣减共享总量
    t2(1000)
    t1(2000)
    check(
      '11c 并发多 range 各自独立累加，回退不扣减共享总量（不串味）',
      shared === 3000 &&
        JSON.stringify(perRange) === JSON.stringify([['r1', 1500], ['r2', 600], ['r2', 400], ['r1', 500]]),
      JSON.stringify({ shared, perRange })
    )
  }

  // --- 12. 顶栏应用菜单文案：progress 为空不渲染 0% ---
  {
    const menuOut = path.join(work, 'appMenuTemplate.cjs')
    execFileSync(
      resolveEsbuildBin(root),
      [
        path.join(root, 'src/main/appMenuTemplate.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--outfile=${menuOut}`
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const { formatUpdaterMenuState } = require(menuOut)
    const zhConnecting = formatUpdaterMenuState({ status: 'downloading', version: '0.3.173' }, '0.3.172', 'zh-CN')
    const enConnecting = formatUpdaterMenuState({ status: 'downloading', version: '0.3.173' }, '0.3.172', 'en')
    const zhAvailable = formatUpdaterMenuState({ status: 'available', version: '0.3.173' }, '0.3.172', 'zh-CN')
    const zhPct = formatUpdaterMenuState({ status: 'downloading', version: '0.3.173', progress: 42 }, '0.3.172', 'zh-CN')
    const enPct = formatUpdaterMenuState({ status: 'downloading', version: '0.3.173', progress: 42.6 }, '0.3.172', 'en')
    const zhExtracting = formatUpdaterMenuState({ status: 'extracting', version: '0.3.173' }, '0.3.172', 'zh-CN')
    const zhIdle = formatUpdaterMenuState(null, '0.3.90', 'zh-CN')
    const enIdle = formatUpdaterMenuState(null, '0.3.90', 'en')
    check(
      '12a progress 为空时顶栏菜单显示连接中文案（中英对齐），不出现 0%',
      zhConnecting.label === '正在连接更新服务器… v0.3.173' &&
        enConnecting.label === 'Connecting to update server… v0.3.173' &&
        zhAvailable.label === '正在连接更新服务器… v0.3.173' &&
        zhConnecting.enabled === false &&
        !zhConnecting.label.includes('0%') &&
        !enConnecting.label.includes('0%'),
      JSON.stringify({ zhConnecting, enConnecting, zhAvailable })
    )
    check(
      '12b 有 progress 时保持原文案（四舍五入百分比）；extracting / idle 不回归',
      zhPct.label === '正在下载 v0.3.173… 42%' &&
        enPct.label === 'Downloading v0.3.173… 43%' &&
        zhExtracting.label === '正在解压 v0.3.173…' &&
        zhIdle.label === '检查更新… (v0.3.90) ✓' &&
        enIdle.label === 'Check for Updates… (v0.3.90) ✓',
      JSON.stringify({ zhPct, enPct, zhExtracting, zhIdle, enIdle })
    )
  }

  // --- 13. 自测脚本已注册进 package.json（含 selftest 链）---
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    check(
      '13  scripts 里注册了 updater-net-fallback:selftest，且已插入 selftest 链（紧邻 updater:selftest）',
      pkg.scripts?.['updater-net-fallback:selftest'] === 'node scripts/updater-net-fallback-selftest.mjs' &&
        pkg.scripts?.selftest?.includes(
          'npm run --silent updater:selftest && npm run --silent updater-net-fallback:selftest'
        ),
      JSON.stringify({
        script: pkg.scripts?.['updater-net-fallback:selftest'],
        inChain: pkg.scripts?.selftest?.includes('updater-net-fallback:selftest')
      })
    )
  }

  console.log('')
  if (failed > 0) {
    console.error(`updater-net-fallback selftest FAILED: ${failed} failed, ${passed} passed`)
    process.exitCode = 1
  } else {
    console.log(`updater-net-fallback selftest OK: ${passed} passed, 0 failed`)
  }
}

try {
  await main()
} catch (err) {
  console.error('selftest crashed:', err)
  process.exitCode = 1
} finally {
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
