import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type {
  BrowserDownloadEvent,
  BrowserDownloadItem,
  BrowserDownloadOpenResult
} from '@shared/browserDownloads'
import i18n from '../i18n'

export type WebviewCreatedDownloadHandler = (item: BrowserDownloadItem) => void

export const useBrowserDownloadsStore = defineStore('browserDownloads', () => {
  const items = ref<BrowserDownloadItem[]>([])
  const popoverOpen = ref(false)
  const recentlyStarted = ref(false)

  let initialized = false
  let unsub: (() => void) | null = null
  let pulseTimer: ReturnType<typeof setTimeout> | null = null
  // 失败提示去重：同一文案 800ms 内不重复弹（对齐 utils/openTarget.ts 的 notifyFileNotFound）。
  const FAILURE_TOAST_DEDUPE_MS = 800
  const lastFailureToastAt = new Map<string, number>()
  // 单实例浮层的根 DOM 引用：document 上的 mousedown 判定以它为准，
  // 避免多宿主 / 多个 .bd-popover 时互相误判成「点了外面」。
  let popoverRoot: HTMLElement | null = null
  const createdListeners = new Set<WebviewCreatedDownloadHandler>()

  const activeItems = computed(() =>
    items.value.filter((i) => i.state === 'progressing' || i.state === 'paused')
  )

  const activeCount = computed(() => activeItems.value.length)

  const hasCompleted = computed(() =>
    items.value.some(
      (i) => i.state === 'completed' || i.state === 'cancelled' || i.state === 'interrupted'
    )
  )

  const totalProgress = computed(() => {
    const progressing = items.value.filter((i) => i.state === 'progressing' && i.totalBytes > 0)
    if (progressing.length === 0) return null
    let received = 0
    let total = 0
    for (const i of progressing) {
      received += i.receivedBytes
      total += i.totalBytes
    }
    if (total <= 0) return null
    return Math.min(1, Math.max(0, received / total))
  })

  function triggerStartedPulse(): void {
    recentlyStarted.value = true
    if (pulseTimer) clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => {
      recentlyStarted.value = false
      pulseTimer = null
    }, 2400)
  }

  function applyEvent(event: BrowserDownloadEvent): void {
    if (event.type === 'created' && event.item) {
      const idx = items.value.findIndex((x) => x.id === event.item!.id)
      if (idx !== -1) {
        items.value[idx] = event.item
      } else {
        items.value.unshift(event.item)
      }
      triggerStartedPulse()
      for (const listener of createdListeners) {
        try {
          listener(event.item)
        } catch {
          // Ignore listener failures
        }
      }
      return
    }

    if (event.type === 'updated' && event.item) {
      const idx = items.value.findIndex((x) => x.id === event.item!.id)
      if (idx !== -1) {
        items.value[idx] = event.item
      } else {
        items.value.unshift(event.item)
      }
      return
    }

    if (event.type === 'removed' && event.id) {
      const idx = items.value.findIndex((x) => x.id === event.id)
      if (idx !== -1) items.value.splice(idx, 1)
      return
    }

    if (event.type === 'cleared') {
      items.value = items.value.filter(
        (i) => i.state === 'progressing' || i.state === 'paused'
      )
    }
  }

  async function init(): Promise<void> {
    if (initialized) return
    initialized = true
    try {
      items.value = await window.electronAPI.browserDownloadList()
    } catch {
      items.value = []
    }
    unsub = window.electronAPI.onBrowserDownloadEvent(applyEvent)
  }

  function dispose(): void {
    if (unsub) {
      unsub()
      unsub = null
    }
    if (pulseTimer) {
      clearTimeout(pulseTimer)
      pulseTimer = null
    }
    initialized = false
  }

  function onDownloadCreated(listener: WebviewCreatedDownloadHandler): () => void {
    createdListeners.add(listener)
    return () => {
      createdListeners.delete(listener)
    }
  }

  function togglePopover(): void {
    popoverOpen.value = !popoverOpen.value
  }

  function closePopover(): void {
    popoverOpen.value = false
  }

  function setPopoverRoot(el: HTMLElement | null): void {
    popoverRoot = el
  }

  /** 判断事件目标是否在下载浮层内部（root 引用 + class 双保险）。 */
  function isInsidePopover(node: Node | null): boolean {
    if (!node) return false
    if (popoverRoot && popoverRoot.contains(node)) return true
    const el = node instanceof Element ? node : node.parentElement
    return Boolean(el?.closest('.bd-popover'))
  }

  /**
   * 下载操作失败的用户可见提示。
   * 必须带 `force: true`：settings.showNotificationToasts 默认为 false，
   * 不带 force 的 mir-notification 在默认配置下是静默 no-op（参考 utils/openTarget.ts）。
   * 同一文案 800ms 内去重，避免连续点击同一失效条目叠加多条常驻 error toast
   * （NotificationToast 的 error 类型 duration=0 且不去重）。
   */
  function notifyActionFailure(result: BrowserDownloadOpenResult | null | undefined): void {
    if (!result || result.ok) return
    const t = i18n.global.t
    let text: string
    if (result.error === 'no-permission') {
      text = t('browser.downloadNoPermission')
    } else if (result.error === 'not-found-entry') {
      // 不暴露内部错误码，也不带 {path} 占位符。
      text = t('browser.downloadEntryNotFound')
    } else if (result.error === 'missing-path') {
      text = t('browser.downloadMissingPath')
    } else if (result.error === 'file-gone') {
      text = t('browser.downloadFileGone', { path: result.path || '?' })
    } else {
      text = t('browser.downloadOpenFailed', { message: result.message || '?' })
    }
    const now = Date.now()
    const last = lastFailureToastAt.get(text)
    if (last !== undefined && now - last < FAILURE_TOAST_DEDUPE_MS) return
    lastFailureToastAt.set(text, now)
    window.dispatchEvent(
      new CustomEvent('mir-notification', {
        detail: { type: 'error', text, force: true }
      })
    )
  }

  async function pause(id: string): Promise<void> {
    await window.electronAPI.browserDownloadPause(id)
  }

  async function resume(id: string): Promise<void> {
    await window.electronAPI.browserDownloadResume(id)
  }

  async function cancel(id: string): Promise<void> {
    await window.electronAPI.browserDownloadCancel(id)
  }

  async function retry(id: string): Promise<void> {
    await window.electronAPI.browserDownloadRetry(id)
  }

  async function open(id: string): Promise<void> {
    const result = await window.electronAPI.browserDownloadOpen(id)
    notifyActionFailure(result)
  }

  async function showInFolder(id: string): Promise<void> {
    const result = await window.electronAPI.browserDownloadShowInFolder(id)
    notifyActionFailure(result)
  }

  async function remove(id: string): Promise<void> {
    await window.electronAPI.browserDownloadRemove(id)
  }

  async function clearCompleted(): Promise<void> {
    await window.electronAPI.browserDownloadClearCompleted()
  }

  async function openFolder(): Promise<void> {
    const result = await window.electronAPI.browserDownloadOpenFolder()
    notifyActionFailure(result)
  }

  return {
    items,
    popoverOpen,
    recentlyStarted,
    activeItems,
    activeCount,
    hasCompleted,
    totalProgress,
    init,
    dispose,
    onDownloadCreated,
    togglePopover,
    closePopover,
    setPopoverRoot,
    isInsidePopover,
    notifyActionFailure,
    pause,
    resume,
    cancel,
    retry,
    open,
    showInFolder,
    remove,
    clearCompleted,
    openFolder
  }
})
