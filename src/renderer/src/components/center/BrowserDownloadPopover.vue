<template>
  <div v-if="store.popoverOpen" ref="popoverRef" class="bd-popover" role="dialog" :aria-label="$t('browser.downloads')">
    <div class="bd-header">
      <div class="bd-title-wrap">
        <span class="bd-title">{{ $t('browser.downloads') }}</span>
        <span v-if="store.activeCount > 0" class="bd-active-pill">
          {{ $t('browser.downloadsActiveCount', { count: store.activeCount }) }}
        </span>
      </div>
      <div class="bd-header-actions">
        <button
          class="icon-btn"
          :title="$t('browser.openDownloadsFolder')"
          :aria-label="$t('browser.openDownloadsFolder')"
          @click="store.openFolder()"
        >
          <Icon name="folder-open" :size="13" />
        </button>
        <button
          class="icon-btn"
          :disabled="!store.hasCompleted"
          :title="$t('browser.clearCompletedDownloads')"
          :aria-label="$t('browser.clearCompletedDownloads')"
          @click="store.clearCompleted()"
        >
          <Icon name="trash" :size="13" />
        </button>
      </div>
    </div>

    <div v-if="store.items.length === 0" class="bd-empty">
      <Icon name="download" :size="20" class="bd-empty-icon" />
      <span>{{ $t('browser.noDownloads') }}</span>
    </div>

    <div v-else class="bd-list">
      <div v-for="item in store.items" :key="item.id" class="bd-item">
        <div class="bd-item-top">
          <span class="bd-filename" :title="item.savePath || item.filename">{{ item.filename }}</span>
          <span v-if="item.accelerated === true" class="bd-accel-tag">{{ $t('browser.downloadAcceleratedTag') }}</span>
          <div class="bd-item-actions">
            <template v-if="item.state === 'progressing'">
              <button
                class="icon-btn"
                :title="$t('browser.downloadPause')"
                :aria-label="$t('browser.downloadPause')"
                @click="store.pause(item.id)"
              >
                <Icon name="minus" :size="12" />
              </button>
              <button
                class="icon-btn"
                :title="$t('browser.downloadCancel')"
                :aria-label="$t('browser.downloadCancel')"
                @click="store.cancel(item.id)"
              >
                <Icon name="x" :size="12" />
              </button>
            </template>
            <template v-else-if="item.state === 'paused'">
              <button
                v-if="item.canResume"
                class="icon-btn"
                :title="$t('browser.downloadResume')"
                :aria-label="$t('browser.downloadResume')"
                @click="store.resume(item.id)"
              >
                <Icon name="play" :size="12" />
              </button>
              <button
                class="icon-btn"
                :title="$t('browser.downloadCancel')"
                :aria-label="$t('browser.downloadCancel')"
                @click="store.cancel(item.id)"
              >
                <Icon name="x" :size="12" />
              </button>
            </template>
            <template v-else-if="item.state === 'completed'">
              <button
                class="icon-btn"
                :title="$t('browser.downloadOpen')"
                :aria-label="$t('browser.downloadOpen')"
                @click="store.open(item.id)"
              >
                <Icon name="external-link" :size="12" />
              </button>
              <button
                class="icon-btn"
                :title="$t('browser.downloadShowInFolder')"
                :aria-label="$t('browser.downloadShowInFolder')"
                @click="store.showInFolder(item.id)"
              >
                <Icon name="folder" :size="12" />
              </button>
            </template>
            <template v-else>
              <button
                class="icon-btn"
                :title="$t('browser.downloadRetry')"
                :aria-label="$t('browser.downloadRetry')"
                @click="store.retry(item.id)"
              >
                <Icon name="refresh" :size="12" />
              </button>
            </template>
            <button
              class="icon-btn"
              :title="$t('browser.downloadRemove')"
              :aria-label="$t('browser.downloadRemove')"
              @click="store.remove(item.id)"
            >
              <Icon name="x" :size="12" />
            </button>
          </div>
        </div>

        <div
          v-if="item.state === 'progressing' || item.state === 'paused'"
          class="bd-progress-track"
        >
          <div
            class="bd-progress-bar"
            :class="{
              paused: item.state === 'paused',
              indeterminate: item.state === 'progressing' && item.totalBytes <= 0
            }"
            :style="progressStyle(item)"
          />
        </div>

        <div class="bd-item-meta">
          <span class="bd-status" :class="`state-${item.state}`">{{ statusText(item) }}</span>
          <span class="bd-size">{{ sizeText(item) }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBrowserDownloadsStore } from '../../stores/browserDownloads'
import type { BrowserDownloadItem } from '@shared/browserDownloads'
import { formatEta } from '../../utils/eta'
import Icon from '../ui/Icon.vue'

const { t } = useI18n()
const store = useBrowserDownloadsStore()
const popoverRef = ref<HTMLElement | null>(null)

// 把浮层根 DOM 交给 store 统一持有，mousedown 判定不再只依赖本组件实例的 ref。
watch(
  popoverRef,
  (el) => {
    store.setPopoverRoot(el)
  },
  { flush: 'post' }
)

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  const fixed = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2
  return `${val.toFixed(fixed)} ${units[idx]}`
}

function progressStyle(item: BrowserDownloadItem): Record<string, string> {
  if (item.totalBytes <= 0) return {}
  const pct = Math.min(100, Math.max(0, (item.receivedBytes / item.totalBytes) * 100))
  return { width: `${pct.toFixed(1)}%` }
}

function statusText(item: BrowserDownloadItem): string {
  if (item.state === 'progressing') {
    const parts: string[] = []
    if (item.speedBytesPerSec > 0) {
      parts.push(`${formatBytes(item.speedBytesPerSec)}/s`)
    } else {
      parts.push(t('browser.downloadStateProgressing'))
    }
    // ETA / 并发连接数仅在有多连接加速信息时追加（0 / 未定义 → 不显示）
    const eta = item.etaSeconds
    if (typeof eta === 'number' && Number.isFinite(eta) && eta > 0) {
      const etaLabel = formatEta(eta)
      if (etaLabel) parts.push(t('browser.downloadEta', { time: etaLabel }))
    }
    const conn = item.connections
    if (typeof conn === 'number' && Number.isFinite(conn) && conn > 1) {
      parts.push(t('browser.downloadConnectionsUnit', { n: conn }))
    }
    return parts.join(' · ')
  }
  if (item.state === 'paused') return t('browser.downloadStatePaused')
  if (item.state === 'completed') return t('browser.downloadStateCompleted')
  if (item.state === 'cancelled') return t('browser.downloadStateCancelled')
  return t('browser.downloadStateInterrupted')
}

function sizeText(item: BrowserDownloadItem): string {
  if (item.state === 'progressing' || item.state === 'paused') {
    if (item.totalBytes > 0) {
      return `${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes)}`
    }
    return formatBytes(item.receivedBytes)
  }
  if (item.totalBytes > 0) return formatBytes(item.totalBytes)
  if (item.receivedBytes > 0) return formatBytes(item.receivedBytes)
  return ''
}

function onDocMouseDown(e: MouseEvent) {
  if (!store.popoverOpen) return
  const target = e.target as Node | null
  if (!target) return
  // store 持有 root 引用 + `.bd-popover` class 双保险：任何情况下点击浮层内按钮都不会误关。
  if (popoverRef.value?.contains(target) || store.isInsidePopover(target)) return
  const el = target instanceof Element ? target : target.parentElement
  if (el?.closest('[data-download-trigger]')) return
  store.closePopover()
}

function onDocKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape' && store.popoverOpen) {
    e.preventDefault()
    store.closePopover()
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMouseDown)
  document.addEventListener('keydown', onDocKeyDown)
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocMouseDown)
  document.removeEventListener('keydown', onDocKeyDown)
  store.setPopoverRoot(null)
})
</script>

<style scoped>
.bd-popover {
  position: absolute;
  top: calc(var(--titlebar-height) + 6px);
  right: 12px;
  z-index: 40;
  width: 340px;
  max-height: 420px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.bd-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-hairline);
}

.bd-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bd-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.bd-active-pill {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft, rgba(59, 130, 246, 0.14));
  color: var(--accent-strong, var(--accent-color));
}

.bd-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.bd-empty {
  padding: 28px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.bd-empty-icon {
  opacity: 0.6;
}

.bd-list {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bd-item {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bd-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bd-filename {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bd-accel-tag {
  flex-shrink: 0;
  font-size: 10px;
  line-height: 1.4;
  color: var(--text-muted);
  white-space: nowrap;
}

.bd-item-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.bd-progress-track {
  height: 4px;
  border-radius: 999px;
  background: var(--bg-sunken, rgba(128, 128, 128, 0.18));
  overflow: hidden;
}

.bd-progress-bar {
  height: 100%;
  border-radius: 999px;
  background: var(--accent-strong, var(--accent-color));
  transition: width 0.18s ease;
}

.bd-progress-bar.paused {
  opacity: 0.55;
}

.bd-progress-bar.indeterminate {
  width: 40%;
  animation: bd-indeterminate 1.2s infinite ease-in-out;
}

@keyframes bd-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}

.bd-item-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-secondary);
}

.bd-status.state-completed {
  color: var(--text-secondary);
}

.bd-status.state-interrupted,
.bd-status.state-cancelled {
  color: var(--text-muted);
}

.bd-size {
  font-variant-numeric: tabular-nums;
}
</style>
