export type DownloadState =
  | 'progressing'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'interrupted'

export interface BrowserDownloadItem {
  id: string
  url: string
  filename: string
  savePath: string
  mimeType: string
  totalBytes: number
  receivedBytes: number
  speedBytesPerSec: number
  state: DownloadState
  canResume: boolean
  startedAt: number
  completedAt?: number
  error?: string
  fromWebContentsId?: number
}

export interface BrowserDownloadEvent {
  type: 'created' | 'updated' | 'removed' | 'cleared'
  item?: BrowserDownloadItem
  id?: string
}

/**
 * 下载条目操作（打开 / 在文件夹中显示 / 打开下载目录）的结构化结果。
 * 沿用 `RevealResult`（src/main/ipc.ts）的风格：失败时明确给出错误分类，
 * 让 renderer 能弹出用户可见提示，而不是静默无反应。
 */
export type BrowserDownloadOpenError =
  | 'not-found-entry'
  | 'missing-path'
  | 'file-gone'
  | 'open-failed'
  | 'no-permission'

export interface BrowserDownloadOpenResult {
  ok: boolean
  error?: BrowserDownloadOpenError
  message?: string
  path?: string
}
