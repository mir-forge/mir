<template>
  <!-- ── 导出 ─────────────────────────────────────────────────────────── -->
  <SettingSection
    setting-id="system.backup"
    :title="t('settingsV2.system.dt.export.title')"
    :subtitle="t('settingsV2.system.dt.export.subtitle')"
  >
    <div class="dt-body">
      <p v-if="describeFailure" class="dt-hint dt-hint-error">
        <Icon name="alert-triangle" :size="12" />
        <span>{{ describeFailure }}</span>
      </p>

      <div
        class="dt-presets"
        role="radiogroup"
        :aria-label="t('settingsV2.system.dt.export.presetLabel')"
      >
        <label v-for="p in presets" :key="p.id" class="dt-option">
          <input
            type="radio"
            name="dt-export-preset"
            :value="p.id"
            :checked="preset === p.id"
            :disabled="exporting"
            @change="onPresetChange(p.id)"
          />
          <span class="dt-option-name">{{ presetLabel(p) }}</span>
          <span class="dt-option-hint">{{ presetHint(p) }}</span>
        </label>
      </div>

      <div v-if="preset === 'custom'" class="dt-domain-list">
        <label v-for="d in customDomains" :key="d.id" class="dt-domain-row">
          <input
            type="checkbox"
            :checked="selectedDomains.includes(d.id)"
            :disabled="exporting"
            @change="toggleDomainSelection(d.id)"
          />
          <span class="dt-domain-name">{{ domainLabelById(d.id, d.titleKey) }}</span>
          <span class="dt-domain-src">{{ d.source }}</span>
          <span v-if="d.sensitive" class="dt-mark dt-mark-warn">
            {{ t('settingsV2.system.dt.tagSensitive') }}
          </span>
          <span v-if="d.requiresRestart" class="dt-mark">
            {{ t('settingsV2.system.dt.tagRestart') }}
          </span>
        </label>
      </div>

      <label class="dt-option">
        <input
          type="checkbox"
          :checked="includeCredentials"
          :disabled="exporting"
          @change="onToggleCredentials"
        />
        <span class="dt-option-name">{{ t('settingsV2.system.dt.export.includeCredentials') }}</span>
        <span class="dt-option-hint">{{ t('settingsV2.system.dt.export.includeCredentialsHint') }}</span>
      </label>

      <div v-if="includeCredentials" class="dt-pass">
        <p class="dt-hint dt-hint-warn">{{ t('settingsV2.system.dt.export.passphraseRequired') }}</p>
        <input
          v-model="exportPassphrase"
          type="password"
          class="dt-input"
          autocomplete="new-password"
          spellcheck="false"
          :disabled="exporting"
          :placeholder="t('settingsV2.system.dt.passphrase')"
        />
        <input
          v-model="exportPassphraseRepeat"
          type="password"
          class="dt-input"
          autocomplete="new-password"
          spellcheck="false"
          :disabled="exporting"
          :placeholder="t('settingsV2.system.dt.passphraseRepeat')"
        />
      </div>

      <div class="dt-actions">
        <button
          type="button"
          class="dt-btn dt-btn-primary"
          :disabled="exporting || !describeReady"
          @click="runExport"
        >
          <Icon name="download" :size="13" />
          <span>
            {{ exporting ? t('settingsV2.system.dt.export.exporting') : t('settingsV2.system.dt.export.action') }}
          </span>
        </button>
        <span v-if="exportFormErrorText" class="dt-hint dt-hint-error">{{ exportFormErrorText }}</span>
      </div>

      <div v-if="exportMessage || exportFailure" class="dt-msg" :class="exportFailure ? 'is-error' : 'is-ok'">
        <Icon :name="exportFailure ? 'alert-triangle' : 'check-circle'" :size="12" />
        <span class="dt-msg-text" :title="exportFailure || exportMessage">
          {{ exportFailure || exportMessage }}
        </span>
        <button
          v-if="!exportFailure && exportResult?.filePath"
          type="button"
          class="dt-link"
          @click="openExportFolder"
        >
          {{ t('settingsV2.system.dt.export.openFolder') }}
        </button>
      </div>
      <p v-if="exportExcludedText" class="dt-hint">{{ exportExcludedText }}</p>
    </div>
  </SettingSection>

  <!-- ── 导入 ─────────────────────────────────────────────────────────── -->
  <SettingSection
    :title="t('settingsV2.system.dt.import.title')"
    :subtitle="t('settingsV2.system.dt.import.subtitle')"
  >
    <div class="dt-body">
      <div class="dt-actions">
        <button type="button" class="dt-btn" :disabled="importBusy" @click="pickImport">
          <Icon name="upload" :size="13" />
          <span>
            {{ importFilePath
              ? t('settingsV2.system.dt.import.changeFile')
              : t('settingsV2.system.dt.import.pickFile') }}
          </span>
        </button>
        <span v-if="importFilePath" class="dt-file" :title="importFilePath">{{ importFilePath }}</span>
      </div>

      <!-- 加密包：先要口令才能预检 -->
      <div v-if="importNeedsPassphrase && !inspectResult" class="dt-pass">
        <p class="dt-hint">{{ t('settingsV2.system.dt.import.encryptedHint') }}</p>
        <input
          v-model="importPassphrase"
          type="password"
          class="dt-input"
          autocomplete="off"
          spellcheck="false"
          :disabled="inspecting"
          :placeholder="t('settingsV2.system.dt.passphrase')"
          @keydown.enter="runInspect"
        />
        <div class="dt-actions">
          <button
            type="button"
            class="dt-btn dt-btn-primary"
            :disabled="inspecting || !importPassphrase"
            @click="runInspect"
          >
            <Icon name="refresh" :size="13" />
            <span>
              {{ inspecting ? t('settingsV2.system.dt.import.inspecting') : t('settingsV2.system.dt.import.decryptInspect') }}
            </span>
          </button>
        </div>
      </div>

      <p v-if="inspecting && !importNeedsPassphrase" class="dt-hint">
        {{ t('settingsV2.system.dt.import.inspecting') }}
      </p>
      <p v-if="inspectFailure" class="dt-hint dt-hint-error">
        <Icon name="alert-triangle" :size="12" />
        <span>{{ inspectFailure }}</span>
      </p>

      <!-- 预检面板（同页展开） -->
      <div v-if="inspectResult" class="dt-inspect">
        <dl class="dt-info">
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.formatVersion') }}</dt>
            <dd>v{{ inspectManifest?.formatVersion ?? '—' }}</dd>
          </div>
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.createdAt') }}</dt>
            <dd>{{ formatLocalTime(inspectManifest?.createdAt ?? '') }}</dd>
          </div>
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.channel') }}</dt>
            <dd>{{ channelText }}</dd>
          </div>
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.content') }}</dt>
            <dd>
              {{ t('settingsV2.system.dt.import.contentValue', {
                entries: inspectManifest?.entries.length ?? 0,
                size: formatBytes(inspectPackBytes)
              }) }}
            </dd>
          </div>
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.encrypted') }}</dt>
            <dd>
              {{ inspectEncrypted
                ? t('settingsV2.system.dt.import.encryptedYes')
                : t('settingsV2.system.dt.import.encryptedNo') }}
            </dd>
          </div>
          <div class="dt-kv-row">
            <dt>{{ t('settingsV2.system.dt.import.appVersion') }}</dt>
            <dd>v{{ inspectManifest?.appVersion || '—' }}</dd>
          </div>
        </dl>

        <div class="dt-domain-rows">
          <div v-for="d in inspectResult.domains" :key="d.domain" class="dt-domain-item">
            <div class="dt-domain-line">
              <button
                type="button"
                class="dt-domain-toggle"
                :aria-expanded="expandedDomain === d.domain"
                @click="toggleExpand(d.domain)"
              >
                <span class="dt-caret">{{ expandedDomain === d.domain ? '▾' : '▸' }}</span>
                <span class="dt-domain-name">{{ domainLabelById(d.domain, d.title) }}</span>
                <span v-if="domainRequiresRestart(d.domain)" class="dt-mark">
                  {{ t('settingsV2.system.dt.tagRestart') }}
                </span>
                <span class="dt-diff">
                  {{ t('settingsV2.system.dt.import.diffSummary', {
                    added: d.diff.counts.added,
                    overwritten: d.diff.counts.overwritten,
                    conflict: d.diff.counts.conflict,
                    kept: d.diff.counts.keptLocal
                  }) }}
                </span>
              </button>
              <span class="dt-strategy">
                <button
                  v-for="s in STRATEGY_OPTIONS"
                  :key="s"
                  type="button"
                  class="dt-strategy-btn"
                  :class="{ 'is-active': strategyFor(d.domain) === s }"
                  :disabled="applying"
                  @click="setStrategy(d.domain, s)"
                >
                  {{ strategyLabel(s) }}
                </button>
              </span>
            </div>

            <div v-if="expandedDomain === d.domain" class="dt-domain-detail">
              <template v-if="d.diff.conflicts.length > 0">
                <p class="dt-detail-title">{{ t('settingsV2.system.dt.import.conflictsTitle') }}</p>
                <p v-for="c in d.diff.conflicts" :key="c.path" class="dt-detail-line">{{ c.path }}</p>
              </template>
              <p v-else class="dt-hint">{{ t('settingsV2.system.dt.import.conflictsEmpty') }}</p>
              <template v-if="d.diff.keptLocal.length > 0">
                <p class="dt-detail-title">{{ t('settingsV2.system.dt.import.keptLocalTitle') }}</p>
                <p v-for="k in d.diff.keptLocal" :key="k.path" class="dt-detail-line">
                  {{ k.path }}
                  <span class="dt-mark">{{ t('settingsV2.system.dt.import.keptLocalTag') }}</span>
                </p>
              </template>
              <p v-if="d.preservedCredentials.length > 0" class="dt-hint">
                {{ t('settingsV2.system.dt.import.preservedCredentials', { count: d.preservedCredentials.length }) }}
              </p>
              <p v-if="strategyFor(d.domain) === 'skip'" class="dt-hint">
                {{ t('settingsV2.system.dt.import.skipped') }}
              </p>
            </div>
          </div>
        </div>

        <p v-if="restartNoticeText" class="dt-hint dt-hint-warn">
          <Icon name="info" :size="12" />
          <span>{{ restartNoticeText }}</span>
        </p>
        <p v-if="allSkipped" class="dt-hint dt-hint-warn">{{ t('settingsV2.system.dt.import.allSkipped') }}</p>

        <div class="dt-actions">
          <button
            type="button"
            class="dt-btn dt-btn-primary"
            :disabled="applying || !canApply"
            @click="runApply"
          >
            <Icon name="check" :size="13" />
            <span>
              {{ applying ? t('settingsV2.system.dt.import.applying') : t('settingsV2.system.dt.import.applyAction') }}
            </span>
          </button>
          <button
            v-if="applyResult?.ok && applySnapshotId && !applyRolledBack"
            type="button"
            class="dt-btn"
            :disabled="rollingBackId !== null"
            @click="runRollback(applySnapshotId)"
          >
            <Icon name="rotate" :size="13" />
            <span>
              {{ rollingBackId === applySnapshotId
                ? t('settingsV2.system.dt.import.rollingBack')
                : t('settingsV2.system.dt.import.rollbackAction') }}
            </span>
          </button>
        </div>

        <p v-if="applyFailure" class="dt-hint dt-hint-error">
          <Icon name="alert-triangle" :size="12" />
          <span>{{ applyFailure }}</span>
        </p>
        <p v-else-if="applyDoneText" class="dt-hint dt-hint-ok">
          <Icon name="check-circle" :size="12" />
          <span>{{ applyDoneText }}</span>
        </p>
        <p v-if="rollbackNotice" class="dt-hint dt-hint-ok">
          <Icon name="check-circle" :size="12" />
          <span>{{ rollbackNotice }}</span>
        </p>
        <p v-if="rollbackFailure" class="dt-hint dt-hint-error">
          <Icon name="alert-triangle" :size="12" />
          <span>{{ rollbackFailure }}</span>
        </p>
      </div>

      <!-- 最近快照（手动回滚入口） -->
      <div class="dt-snapshots">
        <p class="dt-detail-title">{{ t('settingsV2.system.dt.snapshots.title') }}</p>
        <p v-if="snapshots.length === 0" class="dt-hint">
          {{ t('settingsV2.system.dt.snapshots.empty') }}
        </p>
        <div v-for="s in snapshots" :key="s.id" class="dt-snapshot-row">
          <span class="dt-snapshot-time">{{ formatLocalTime(s.createdAt) }}</span>
          <span class="dt-snapshot-meta">
            {{ t('settingsV2.system.dt.snapshots.summary', {
              files: s.files.length,
              keys: s.storeKeys.length
            }) }}
          </span>
          <span v-if="s.rolledBack" class="dt-mark">
            {{ t('settingsV2.system.dt.snapshots.rolledBack') }}
          </span>
          <template v-if="confirmingSnapshotId === s.id">
            <button
              type="button"
              class="dt-link dt-link-danger"
              :disabled="rollingBackId !== null"
              @click="runRollback(s.id)"
            >
              {{ rollingBackId === s.id
                ? t('settingsV2.system.dt.snapshots.restoring')
                : t('settingsV2.system.dt.snapshots.confirm') }}
            </button>
            <button type="button" class="dt-link" @click="confirmingSnapshotId = null">
              {{ t('common.cancel') }}
            </button>
          </template>
          <button
            v-else
            type="button"
            class="dt-link"
            :disabled="rollingBackId !== null"
            @click="confirmingSnapshotId = s.id"
          >
            {{ t('settingsV2.system.dt.snapshots.restore') }}
          </button>
        </div>
        <p v-if="snapshotFailure" class="dt-hint dt-hint-error">{{ snapshotFailure }}</p>
      </div>
    </div>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { MergeStrategy } from '@shared/mirpack'
import { useSettingsStore } from '../../stores/settings'
import { useProjectStore } from '../../stores/projects'
import { useBrowserStore } from '../../stores/browser'
import { useBookmarkStore } from '../../stores/bookmarks'
import { useBrowserHistoryStore } from '../../stores/browserHistory'
import { useRemoteStore } from '../../stores/remote'
import SettingSection from './ui/SettingSection.vue'
import Icon from '../ui/Icon.vue'
import {
  DEFAULT_MERGE_STRATEGY,
  STRATEGY_OPTIONS,
  allDomainsSkipped,
  buildExportRequest,
  buildPerDomain,
  countAppliedEntries,
  defaultStrategyMap,
  formatBytes,
  formatLocalTime,
  initialCustomDomains,
  pickRestartDomains,
  validateExportForm,
  type ExportRequestPayload
} from './dataTransferUi'

/* ── 主进程 API 类型：统一取 env.d.ts 里的全局声明（IPC 契约受 typecheck 保护） ── */

type DescribeDomain = DataTransferDomainDescribe
type DescribePreset = DataTransferDescribeResult['presets'][number]
type DescribeResult = DataTransferDescribeResult
type ExportResponseView = DataTransferExportResponse
type InspectResponseView = DataTransferInspectResponse
type ApplyResultView = DataTransferApplyResult
type SnapshotManifestView = DataTransferSnapshot

const MAX_VISIBLE_SNAPSHOTS = 5

const { t, te, locale } = useI18n()
const settingsStore = useSettingsStore()
const projectStore = useProjectStore()
const browserStore = useBrowserStore()
const bookmarkStore = useBookmarkStore()
const browserHistoryStore = useBrowserHistoryStore()
const remoteStore = useRemoteStore()

function dataTransferApi(): DataTransferApi {
  const api = window.electronAPI.dataTransfer
  if (!api) throw new Error('dataTransfer API 不可用')
  return api
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error ?? '')
}

/* ── 导出 ─────────────────────────────────────────────────────────────── */

const describeResult = ref<DescribeResult | null>(null)
const describeFailure = ref('')
const describeReady = computed(() => describeResult.value !== null)

const domains = computed<DescribeDomain[]>(() => describeResult.value?.domains ?? [])
const presets = computed<DescribePreset[]>(() => describeResult.value?.presets ?? [])
const customDomains = computed(() => domains.value.filter((d) => d.id !== 'credentials'))

const preset = ref('knowledge')
const selectedDomains = ref<string[]>([])
const includeCredentials = ref(false)
const exportPassphrase = ref('')
const exportPassphraseRepeat = ref('')
const exporting = ref(false)
const exportResult = ref<ExportResponseView | null>(null)
const exportFailure = ref('')

const exportFormError = computed(() =>
  validateExportForm({
    preset: preset.value,
    selectedDomains: selectedDomains.value,
    includeCredentials: includeCredentials.value,
    passphrase: exportPassphrase.value,
    passphraseRepeat: exportPassphraseRepeat.value
  })
)

const exportFormErrorText = computed(() => {
  const code = exportFormError.value
  if (!code) return ''
  if (code === 'no-domains') return t('settingsV2.system.dt.export.noDomains')
  if (code === 'passphrase-required') return t('settingsV2.system.dt.export.passphraseRequired')
  return t('settingsV2.system.dt.passphraseMismatch')
})

const exportMessage = computed(() => {
  const res = exportResult.value
  if (!res?.ok) return ''
  return t('settingsV2.system.dt.export.done', {
    path: res.filePath ?? '',
    size: formatBytes(res.bytes ?? 0),
    entries: res.entries ?? 0
  })
})

const exportExcludedText = computed(() => {
  const count = exportResult.value?.excluded ?? 0
  if (count <= 0) return ''
  return t('settingsV2.system.dt.export.excluded', { count })
})

function presetLabel(p: DescribePreset): string {
  const key = `settingsV2.system.dt.preset.${p.id}`
  if (te(key)) return t(key)
  return te(p.titleKey) ? t(p.titleKey) : p.id
}

function presetHint(p: DescribePreset): string {
  const key = `settingsV2.system.dt.preset.${p.id}Hint`
  return te(key) ? t(key) : ''
}

function domainLabelById(id: string, fallbackTitle?: string): string {
  const key = `settingsV2.system.dt.domain.${id}`
  if (te(key)) return t(key)
  if (fallbackTitle && te(fallbackTitle)) return t(fallbackTitle)
  return fallbackTitle || id
}

function onPresetChange(id: string) {
  const previous = preset.value
  preset.value = id
  if (id !== 'custom') return
  if (selectedDomains.value.length > 0) return
  selectedDomains.value = initialCustomDomains(
    presets.value,
    previous === 'custom' ? 'knowledge' : previous,
    domains.value.filter((d) => d.defaultIncluded).map((d) => d.id)
  )
}

function toggleDomainSelection(id: string) {
  if (selectedDomains.value.includes(id)) {
    selectedDomains.value = selectedDomains.value.filter((item) => item !== id)
  } else {
    selectedDomains.value = [...selectedDomains.value, id]
  }
}

function onToggleCredentials(event: Event) {
  includeCredentials.value = (event.target as HTMLInputElement).checked
}

async function runExport() {
  if (exporting.value) return
  exportFailure.value = ''
  exportResult.value = null
  if (exportFormError.value) return
  exporting.value = true
  try {
    const request = buildExportRequest({
      preset: preset.value,
      selectedDomains: selectedDomains.value,
      includeCredentials: includeCredentials.value,
      passphrase: exportPassphrase.value,
      passphraseRepeat: exportPassphraseRepeat.value
    })
    const res = await dataTransferApi().exportPack(request)
    if (res.canceled) return
    if (!res.ok) {
      exportFailure.value = t('settingsV2.system.dt.export.failed', { error: res.error || '—' })
      return
    }
    exportResult.value = res
    // 口令不留在内存里
    exportPassphrase.value = ''
    exportPassphraseRepeat.value = ''
  } catch (error) {
    exportFailure.value = t('settingsV2.system.dt.export.failed', { error: errorMessage(error) })
  } finally {
    exporting.value = false
  }
}

async function openExportFolder() {
  const filePath = exportResult.value?.filePath
  if (!filePath) return
  try {
    await window.electronAPI.showItemInFolder(filePath)
  } catch {
    // 打开文件夹失败不影响导出结果
  }
}

/* ── 导入 ─────────────────────────────────────────────────────────────── */

const importFilePath = ref('')
const importNeedsPassphrase = ref(false)
const importPassphrase = ref('')
const inspecting = ref(false)
const inspectResult = ref<InspectResponseView | null>(null)
const inspectFailure = ref('')
const strategies = ref<Record<string, MergeStrategy>>({})
const expandedDomain = ref<string | null>(null)
const applying = ref(false)
const applyResult = ref<ApplyResultView | null>(null)
const applyFailure = ref('')
const applyRolledBack = ref(false)
const rollingBackId = ref<string | null>(null)
const rollbackNotice = ref('')
const rollbackFailure = ref('')
const snapshotsAll = ref<SnapshotManifestView[]>([])
const snapshotFailure = ref('')
const confirmingSnapshotId = ref<string | null>(null)

const importBusy = computed(() => inspecting.value || applying.value || rollingBackId.value !== null)
const snapshots = computed(() => snapshotsAll.value.slice(0, MAX_VISIBLE_SNAPSHOTS))
const inspectManifest = computed(() => inspectResult.value?.manifest)
// 预检「体积」优先显示 .mirpack 文件本身的大小（主进程 peek/inspect 返回 fileBytes）
const inspectPackBytes = computed(() => {
  const fileBytes = inspectResult.value?.fileBytes
  if (typeof fileBytes === 'number' && fileBytes > 0) return fileBytes
  return (inspectManifest.value?.entries ?? []).reduce((sum, entry) => sum + (entry.size || 0), 0)
})
const inspectEncrypted = computed(() => {
  if (inspectResult.value?.encrypted !== undefined) return inspectResult.value.encrypted
  return inspectManifest.value?.encrypted === true
})
const channelText = computed(() => {
  const manifest = inspectManifest.value
  if (!manifest) return '—'
  const channel =
    manifest.channel === 'dev'
      ? t('settingsV2.system.channelDev')
      : t('settingsV2.system.channelRelease')
  return manifest.platform ? `${channel} · ${manifest.platform}` : channel
})

const inspectDomainIds = computed(() => (inspectResult.value?.domains ?? []).map((d) => d.domain))

const restartDomainIds = computed(() => {
  const res = inspectResult.value
  if (!res) return []
  const restartSet = new Set(domains.value.filter((d) => d.requiresRestart).map((d) => d.id))
  const changed = res.domains
    .filter((d) => strategyFor(d.domain) !== 'skip')
    .filter((d) => {
      const counts = d.diff?.counts
      return !!counts && counts.added + counts.overwritten + counts.conflict > 0
    })
    .map((d) => d.domain)
  return pickRestartDomains(changed, restartSet)
})

const restartNoticeText = computed(() =>
  restartDomainIds.value.length > 0 ? t('settingsV2.system.dt.import.restartNotice') : ''
)

const allSkipped = computed(() => allDomainsSkipped(inspectDomainIds.value, strategies.value))
const canApply = computed(() => !!inspectResult.value?.ok && inspectDomainIds.value.length > 0 && !allSkipped.value)

const applySnapshotId = computed(() => applyResult.value?.snapshotId ?? '')

const applyDoneText = computed(() => {
  const res = applyResult.value
  if (!res?.ok || applyRolledBack.value) return ''
  return t('settingsV2.system.dt.import.applyDone', { count: countAppliedEntries(res.domains) })
})

function strategyFor(domainId: string): MergeStrategy {
  return strategies.value[domainId] ?? DEFAULT_MERGE_STRATEGY
}

function setStrategy(domainId: string, strategy: MergeStrategy) {
  if (applying.value) return
  strategies.value = { ...strategies.value, [domainId]: strategy }
}

function strategyLabel(strategy: MergeStrategy): string {
  const key = `settingsV2.system.dt.strategy.${strategy}`
  return te(key) ? t(key) : strategy
}

function domainRequiresRestart(domainId: string): boolean {
  return domains.value.some((d) => d.id === domainId && d.requiresRestart)
}

function toggleExpand(domainId: string) {
  expandedDomain.value = expandedDomain.value === domainId ? null : domainId
}

function resetImportState() {
  inspectResult.value = null
  inspectFailure.value = ''
  strategies.value = {}
  expandedDomain.value = null
  applyResult.value = null
  applyFailure.value = ''
  applyRolledBack.value = false
  rollbackNotice.value = ''
  rollbackFailure.value = ''
  importPassphrase.value = ''
  confirmingSnapshotId.value = null
}

async function pickImport() {
  if (importBusy.value) return
  let picked: string | null = null
  try {
    picked = await dataTransferApi().pickImportFile()
  } catch (error) {
    inspectFailure.value = t('settingsV2.system.dt.import.inspectFailed', { error: errorMessage(error) })
    return
  }
  if (!picked) return
  resetImportState()
  importFilePath.value = picked
  try {
    const info = await dataTransferApi().peek(picked)
    if (!info.exists) {
      inspectFailure.value = t('settingsV2.system.dt.import.fileMissing')
      return
    }
    importNeedsPassphrase.value = info.encrypted
    if (!info.encrypted) await runInspect()
  } catch (error) {
    inspectFailure.value = t('settingsV2.system.dt.import.inspectFailed', { error: errorMessage(error) })
  }
}

async function runInspect() {
  if (inspecting.value || !importFilePath.value) return
  if (importNeedsPassphrase.value && !importPassphrase.value) return
  inspecting.value = true
  inspectFailure.value = ''
  inspectResult.value = null
  applyResult.value = null
  applyFailure.value = ''
  applyRolledBack.value = false
  rollbackNotice.value = ''
  rollbackFailure.value = ''
  try {
    const res = await dataTransferApi().inspect({
      filePath: importFilePath.value,
      ...(importNeedsPassphrase.value && importPassphrase.value
        ? { passphrase: importPassphrase.value }
        : {})
    })
    if (!res.ok) {
      inspectFailure.value = t('settingsV2.system.dt.import.inspectFailed', {
        error: res.error || res.errors?.[0] || '—'
      })
      return
    }
    inspectResult.value = res
    strategies.value = defaultStrategyMap(res.domains.map((d) => d.domain))
    expandedDomain.value = null
  } catch (error) {
    inspectFailure.value = t('settingsV2.system.dt.import.inspectFailed', { error: errorMessage(error) })
  } finally {
    inspecting.value = false
  }
}

async function runApply() {
  const res = inspectResult.value
  if (applying.value || !res?.ok || !importFilePath.value) return
  if (allSkipped.value) return
  applying.value = true
  applyFailure.value = ''
  applyResult.value = null
  applyRolledBack.value = false
  rollbackNotice.value = ''
  rollbackFailure.value = ''
  try {
    const out = await dataTransferApi().apply({
      filePath: importFilePath.value,
      ...(importNeedsPassphrase.value && importPassphrase.value
        ? { passphrase: importPassphrase.value }
        : {}),
      perDomain: buildPerDomain(
        res.domains.map((d) => d.domain),
        strategies.value
      )
    })
    applyResult.value = out
    if (!out.ok) {
      const detail = out.error || '—'
      applyFailure.value = out.rolledBack
        ? `${t('settingsV2.system.dt.import.applyFailed', { error: detail })} ${t(
            'settingsV2.system.dt.import.autoRolledBack'
          )}`
        : t('settingsV2.system.dt.import.applyFailed', { error: detail })
      return
    }
    await refreshSnapshots()
    await reloadSettings(appliedDomainsOf(out))
  } catch (error) {
    applyFailure.value = t('settingsV2.system.dt.import.applyFailed', { error: errorMessage(error) })
  } finally {
    applying.value = false
  }
}

async function runRollback(snapshotId: string) {
  if (!snapshotId || rollingBackId.value !== null) return
  rollingBackId.value = snapshotId
  rollbackNotice.value = ''
  rollbackFailure.value = ''
  // 先取本次快照涉及的域（刷新列表 / 回滚标记后快照条目可能变化）
  const affectedDomains = snapshotAffectedDomains(snapshotId)
  try {
    const res = await dataTransferApi().rollback({ snapshotId })
    if (!res.ok) {
      rollbackFailure.value = t('settingsV2.system.dt.snapshots.failed', { error: res.error || '—' })
      return
    }
    rollbackNotice.value = t('settingsV2.system.dt.snapshots.restored', {
      files: (res.restoredFiles ?? 0) + (res.removedFiles ?? 0),
      keys: (res.restoredKeys ?? 0) + (res.removedKeys ?? 0)
    })
    if (applySnapshotId.value === snapshotId) applyRolledBack.value = true
    confirmingSnapshotId.value = null
    await refreshSnapshots()
    await reloadSettings(affectedDomains)
  } catch (error) {
    rollbackFailure.value = t('settingsV2.system.dt.snapshots.failed', {
      error: errorMessage(error)
    })
  } finally {
    rollingBackId.value = null
  }
}

async function refreshSnapshots() {
  try {
    const res = await dataTransferApi().listSnapshots()
    snapshotsAll.value = res.ok ? res.snapshots : []
    if (!res.ok) snapshotFailure.value = res.error || ''
  } catch (error) {
    snapshotFailure.value = errorMessage(error)
  }
}

/**
/** 本次导入实际生效（status=applied）的数据域 */
function appliedDomainsOf(out: ApplyResultView): string[] {
  return out.domains.filter((d) => d.status === 'applied').map((d) => d.domain)
}

/** 某份快照回滚会涉及的数据域：优先取 source.domains，缺省时从 storeKeys 反推 */
function snapshotAffectedDomains(snapshotId: string): string[] {
  const snap = snapshotsAll.value.find((s) => s.id === snapshotId)
  if (!snap) return []
  const domainSet = new Set<string>(Array.isArray(snap.source?.domains) ? snap.source!.domains! : [])
  const keys = new Set((snap.storeKeys ?? []).map((k) => k.key))
  // browser 域的持久化键（bookmarks / browserHistory / browserProjects）
  if (keys.has('bookmarks') || keys.has('browserHistory') || keys.has('browserProjects')) {
    domainSet.add('browser')
  }
  return Array.from(domainSet)
}

/**
 * 导入 / 回滚后同步刷新渲染层状态：
 * - settings（主题、语言、代理…）
 * - projects（无 loaded 守卫，直接 load 重读）
 * - browser / bookmarks / browserHistory：仅当本次导入/回滚**确实涉及 browser 域**时
 *   才走 reload()（三者同属 browser 域）；避免只导入 notes 等无关域时也重建浏览器项目、
 *   卸载用户正在使用的 <webview>。browser 的 reload 只读不 persist，避免补写 store 键
 * - remote.config（remoteStore 只在启动时取一次快照，这里直接补一次 remoteGetState）
 * 其余运行态域（workspace / plugins 等）在注册表里标了 requiresRestart，UI 会提示重启。
 */
async function reloadSettings(affectedDomains: string[] = []) {
  const affected = new Set(affectedDomains)
  const tasks: Array<Promise<unknown>> = [settingsStore.load(), projectStore.load()]
  if (affected.has('browser')) {
    tasks.push(browserStore.reload(), bookmarkStore.reload(), browserHistoryStore.reload())
  }
  await Promise.allSettled(tasks)
  try {
    const nextLocale = settingsStore.settings.language
    if (nextLocale && nextLocale !== locale.value) locale.value = nextLocale
  } catch {
    // 语言同步失败不影响导入结果本身
  }
  try {
    const snap = await window.electronAPI.remoteGetState()
    if (snap?.config) remoteStore.config = snap.config
  } catch {
    // 远程配置刷新失败不影响导入结果本身
  }
}

/* ── 初始化 ───────────────────────────────────────────────────────────── */

async function init() {
  try {
    const res = await dataTransferApi().describe()
    if (!res.ok) {
      describeFailure.value = t('settingsV2.system.dt.describeFailed', { error: '—' })
      return
    }
    describeResult.value = res
    preset.value = res.defaultPreset || 'knowledge'
    selectedDomains.value = res.domains.filter((d) => d.defaultIncluded).map((d) => d.id)
  } catch (error) {
    describeFailure.value = t('settingsV2.system.dt.describeFailed', { error: errorMessage(error) })
  }
  await refreshSnapshots()
}

onMounted(() => {
  void init()
})
</script>

<style scoped>
.dt-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 18px 16px;
}

.dt-presets {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dt-option {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 2px 0;
  cursor: pointer;
}

.dt-option input {
  margin: 0;
  accent-color: var(--accent);
  flex-shrink: 0;
}

.dt-option-name {
  font-size: var(--text-sm);
  color: var(--text-primary);
}

.dt-option-hint {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.dt-domain-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 2px;
}

.dt-domain-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 2px 0;
  cursor: pointer;
}

.dt-domain-row input {
  margin: 0;
  accent-color: var(--accent);
  flex-shrink: 0;
}

.dt-domain-name {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-primary);
}

.dt-domain-src {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  word-break: break-all;
}

.dt-mark {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.dt-mark-warn {
  color: var(--text-warning);
}

.dt-pass {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 360px;
}

.dt-input {
  width: 100%;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  outline: none;
  transition: border-color var(--duration-fast);
}

.dt-input:focus {
  border-color: var(--accent);
}

.dt-input::placeholder {
  color: var(--text-faint);
}

.dt-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.dt-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
}

.dt-btn:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.dt-btn:disabled {
  opacity: 0.5;
}

.dt-btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.dt-btn-primary:not(:disabled):hover {
  background: var(--accent);
  color: var(--text-on-accent);
  filter: brightness(1.08);
}

.dt-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin: 0;
  font-size: var(--text-2xs);
  line-height: 1.5;
  color: var(--text-faint);
}

.dt-hint-warn {
  color: var(--text-warning);
}

.dt-hint-error {
  color: var(--text-danger);
}

.dt-hint-ok {
  color: var(--text-success);
}

.dt-msg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.dt-msg.is-ok {
  color: var(--text-success);
}

.dt-msg.is-error {
  color: var(--text-danger);
}

.dt-msg-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 420px;
}

.dt-link {
  border: none;
  background: none;
  padding: 0;
  font-size: var(--text-2xs);
  color: var(--text-accent);
  cursor: pointer;
}

.dt-link:not(:disabled):hover {
  text-decoration: underline;
}

.dt-link:disabled {
  opacity: 0.5;
}

.dt-link-danger {
  color: var(--text-danger);
}

.dt-file {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.dt-inspect {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dt-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.dt-kv-row {
  display: flex;
  gap: 10px;
  font-size: var(--text-2xs);
  line-height: 1.6;
}

.dt-kv-row dt {
  flex: 0 0 88px;
  color: var(--text-faint);
}

.dt-kv-row dd {
  margin: 0;
  color: var(--text-secondary);
  word-break: break-all;
}

.dt-domain-rows {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border-subtle);
}

.dt-domain-item {
  border-bottom: 1px solid var(--border-subtle);
}

.dt-domain-item:last-child {
  border-bottom: none;
}

.dt-domain-line {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0;
}

.dt-domain-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  background: none;
  text-align: left;
  color: var(--text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
}

.dt-caret {
  width: 10px;
  flex-shrink: 0;
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.dt-diff {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.dt-strategy {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.dt-strategy-btn {
  padding: 0;
  border: none;
  background: none;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  cursor: pointer;
}

.dt-strategy-btn.is-active {
  color: var(--text-accent);
  font-weight: 600;
}

.dt-strategy-btn:disabled {
  cursor: default;
  opacity: 0.6;
}

.dt-domain-detail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 0 8px 16px;
}

.dt-detail-title {
  margin: 0;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.dt-detail-line {
  margin: 0;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  word-break: break-all;
}

.dt-snapshots {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.dt-snapshot-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: var(--text-2xs);
}

.dt-snapshot-time {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}

.dt-snapshot-meta {
  color: var(--text-faint);
}
</style>
