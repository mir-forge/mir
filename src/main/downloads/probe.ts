/**
 * Range 探测：发一个 `Range: bytes=0-0` 请求判断目标是否支持分片与断点续传。
 *
 * 本文件不 import electron：请求工厂由调用方注入（主进程传 Electron `net.request` 包装，
 * selftest 可传 Node http / 假对象），便于在纯 Node 环境下测试。
 */
import { parseContentRange, type DownloadProbe } from '../../shared/downloadEngine'

export interface ProbeResponseLike {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  destroy?: () => void
  pause?: () => void
  resume?: () => void
  on?: (event: string, listener: (...args: any[]) => void) => unknown
}

export interface ProbeRequestLike {
  setHeader?: (name: string, value: string) => void
  on: (event: string, listener: (...args: any[]) => void) => unknown
  abort: () => void
  end?: () => void
}

export interface ProbeRequestOptions {
  method: string
  headers: Record<string, string>
}

export type ProbeRequestFactory = (url: string, options: ProbeRequestOptions) => ProbeRequestLike

export interface ProbeResult extends DownloadProbe {
  finalUrl?: string
}

export interface ProbeOptions {
  timeoutMs?: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 10000

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string {
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== target) continue
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : ''
    return typeof v === 'string' ? v : ''
  }
  return ''
}

function stripRangeHeader(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === 'range') continue
    out[k] = v
  }
  return out
}

export function probe(
  url: string,
  headers: Record<string, string>,
  requestFactory: ProbeRequestFactory,
  options: ProbeOptions = {}
): Promise<ProbeResult> {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS

  return new Promise<ProbeResult>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let req: ProbeRequestLike | null = null

    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }

    /** 先置 settled 再销毁响应/中止请求，避免 abort 触发的 error 事件把已定结果改写成 reject */
    const settleAndDestroy = (value: ProbeResult): void => {
      if (settled) return
      settled = true
      clearTimer()
      try {
        resRef?.destroy?.()
      } catch {
        // ignore
      }
      try {
        req?.abort()
      } catch {
        // ignore
      }
      resolve(value)
    }
    let resRef: ProbeResponseLike | null = null

    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimer()
      try {
        req?.abort()
      } catch {
        // Ignore abort errors
      }
      reject(err)
    }

    timer = setTimeout(() => {
      finishReject(new Error('probe-timeout'))
    }, timeoutMs)

    try {
      const reqHeaders = stripRangeHeader(headers)
      reqHeaders['Range'] = 'bytes=0-0'
      req = requestFactory(url, { method: 'GET', headers: reqHeaders })
    } catch (err) {
      finishReject(err instanceof Error ? err : new Error(String(err)))
      return
    }

    req.on('response', (res: ProbeResponseLike) => {
      resRef = res
      if (settled) {
        try {
          res.destroy?.()
        } catch {
          // ignore
        }
        return
      }
      const status = typeof res.statusCode === 'number' ? res.statusCode : 0
      const respHeaders = res.headers || {}
      const acceptRangesRaw = headerValue(respHeaders, 'accept-ranges').toLowerCase()
      const acceptRanges = acceptRangesRaw.includes('bytes')
      const etag = headerValue(respHeaders, 'etag')
      const lastModified = headerValue(respHeaders, 'last-modified')
      const contentRange = parseContentRange(headerValue(respHeaders, 'content-range'))

      // 立刻销毁响应，绝不读 body（bytes=0-0 或 200 全量响应都不需要）
      if (status === 206 && contentRange) {
        settleAndDestroy({
          rangeSupported: true,
          totalBytes: contentRange.total,
          etag,
          lastModified,
          acceptRanges: true,
          status
        })
        return
      }

      if (status === 200) {
        const contentLength = Number(headerValue(respHeaders, 'content-length'))
        settleAndDestroy({
          rangeSupported: false,
          totalBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0,
          etag,
          lastModified,
          acceptRanges,
          status
        })
        return
      }

      settleAndDestroy({
        rangeSupported: false,
        totalBytes: 0,
        etag,
        lastModified,
        acceptRanges,
        status
      })
    })

    req.on('error', (err: unknown) => {
      finishReject(err instanceof Error ? err : new Error(String(err)))
    })

    try {
      req.end?.()
    } catch {
      // ignore (some stubs auto-start)
    }
  })
}
