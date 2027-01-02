<template>
  <SettingPage
    :title="t('settingsV2.nav.aiModels')"
    :subtitle="t('settingsV2.ai.models.subtitle')"
    :breadcrumbs="breadcrumbs"
    width="wide"
    :compact="compact"
    setting-id="ai.models"
  >
    <template #actions>
      <SettingStatusPill
        v-if="saved"
        status="online"
        :label="t('settingsV2.ai.common.saved')"
        size="sm"
      />
      <button class="am-btn" type="button" :disabled="loading || saving" @click="reload">
        {{ t('settingsV2.ai.common.reload') }}
      </button>
      <button
        class="am-btn am-btn-primary"
        type="button"
        :disabled="loading || saving || !snapshot"
        @click="save"
      >
        {{ saving ? t('settingsV2.ai.common.saving') : t('settingsV2.ai.common.save') }}
      </button>
    </template>

    <p v-if="loading && !snapshot" class="am-hint">{{ t('settingsV2.ai.models.loading') }}</p>
    <div v-if="loadError" class="am-error">{{ loadError }}</div>
    <div v-if="saveError" class="am-error">{{ saveError }}</div>
    <div v-if="saved" class="am-success">{{ t('settingsV2.ai.models.savedHint') }}</div>

    <template v-if="snapshot">
      <!-- 配置文件位置 / 解析错误 ---------------------------------------------- -->
      <SettingSection :title="t('settingsV2.ai.models.metaSection')">
        <SettingRow
          setting-id="ai.models.configPath"
          :label="t('settingsV2.ai.models.configPath')"
          :description="t('settingsV2.ai.models.configPathHint')"
          vertical
        >
          <div class="am-inline">
            <code class="am-path" :title="configPath">
              {{ configPath || t('settingsV2.ai.models.configPathUnknown') }}
            </code>
            <span class="am-tag" :class="{ 'is-warning': !snapshot.exists }">
              {{ snapshot.exists ? t('settingsV2.ai.models.configExists') : t('settingsV2.ai.models.configMissing') }}
            </span>
          </div>
        </SettingRow>

        <SettingRow
          v-if="configError"
          :label="t('settingsV2.ai.models.parseError')"
          vertical
        >
          <div class="am-error">{{ configError }}</div>
        </SettingRow>
      </SettingSection>

      <!-- 顶部：默认模型（分组下拉，值为复合键 providerId::modelId） ------------ -->
      <SettingSection>
        <SettingRow
          setting-id="ai.models.defaultModel"
          :label="t('settingsV2.ai.models.defaultModel')"
          :description="t('settingsV2.ai.models.defaultModelHint')"
          vertical
        >
          <select v-model="draft.defaultModelKey" class="am-select" :aria-label="t('settingsV2.ai.models.defaultModel')">
            <optgroup
              v-for="group in defaultGroups"
              :key="group.providerId"
              :label="group.label"
            >
              <option v-if="group.options.length === 0" value="" disabled>
                {{ t('settingsV2.ai.models.noModelsOption') }}
              </option>
              <option v-for="option in group.options" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </optgroup>
          </select>
        </SettingRow>
      </SettingSection>

      <div class="am-layout">
        <!-- 左：供应商列表 ------------------------------------------------------ -->
        <aside class="am-side">
          <div class="am-side-head">
            <span>{{ t('settingsV2.ai.models.providersSection') }}</span>
            <span class="am-schema">schemaVersion {{ snapshot.config.schemaVersion }}</span>
          </div>
          <div class="am-plist">
            <div
              v-for="provider in draft.providers"
              :key="provider.uid"
              class="am-pitem"
              :class="{ active: provider.uid === selectedUid }"
              role="button"
              tabindex="0"
              @click="selectProvider(provider.uid)"
              @keydown.enter="selectProvider(provider.uid)"
            >
              <div class="am-pitem-top">
                <span class="am-dot" :class="{ on: provider.enabled }" />
                <span class="am-pname">{{ provider.name.trim() || t('settingsV2.ai.models.untitledProvider') }}</span>
                <span @click.stop>
                  <SettingSwitch
                    :model-value="provider.enabled"
                    :aria-label="t('settingsV2.ai.models.enabledProvider')"
                    @update:model-value="(v) => (provider.enabled = v)"
                  />
                </span>
              </div>
              <div class="am-pitem-sub">
                {{ provider.type }} · {{ t('settingsV2.ai.models.providerModelCount', { count: provider.models.filter((m) => m.id.trim()).length }) }}{{ provider.typeManual ? ' · ' + t('settingsV2.ai.models.typeManualShort') : '' }}
              </div>
              <div v-if="providerFlags(provider).length" class="am-pitem-flag">
                {{ providerFlags(provider).join(' · ') }}
              </div>
            </div>
          </div>
          <div class="am-side-foot">
            <button class="am-btn" type="button" @click="addProvider">
              {{ t('settingsV2.ai.models.addProvider') }}
            </button>
          </div>
        </aside>

        <!-- 右：当前供应商详情 -------------------------------------------------- -->
        <main class="am-detail">
          <template v-if="currentProvider">
            <SettingSection
              :title="t('settingsV2.ai.models.providerSection')"
              :subtitle="t('settingsV2.ai.models.providerHint')"
            >
              <SettingRow
                setting-id="ai.models.providerName"
                :label="t('settingsV2.ai.models.name')"
                :description="t('settingsV2.ai.models.nameHint')"
                vertical
              >
                <input
                  v-model="currentProvider.name"
                  class="am-input"
                  type="text"
                  :placeholder="t('settingsV2.ai.models.namePlaceholder')"
                />
              </SettingRow>

              <SettingRow
                setting-id="ai.models.providerType"
                :label="t('settingsV2.ai.models.type')"
                :description="typeDescription"
                hug
              >
                <select
                  class="am-select am-select--type"
                  :value="currentProvider.type"
                  :aria-label="t('settingsV2.ai.models.type')"
                  @change="onTypeChange"
                >
                  <option v-for="type in HARNESS_PROVIDER_TYPES" :key="type" :value="type">{{ type }}</option>
                </select>
              </SettingRow>

              <SettingRow
                setting-id="ai.models.apiBase"
                :label="t('settingsV2.ai.models.apiBase')"
                :description="t('settingsV2.ai.models.apiBaseHint')"
                vertical
              >
                <div class="am-url-line">
                  <input
                    v-model="currentProvider.apiBase"
                    class="am-input am-mono"
                    type="text"
                    spellcheck="false"
                    :placeholder="t('settingsV2.ai.models.apiBasePlaceholder')"
                    @blur="onEndpointBlur(currentProvider)"
                  />
                  <button class="am-btn am-btn-sm" type="button" @click="runDetect(currentProvider)">
                    {{ t('settingsV2.ai.models.detect') }}
                  </button>
                </div>
                <div v-if="detectMessage(currentProvider.uid)" class="am-detect-line" :class="detectTone(currentProvider.uid)">
                  {{ detectMessage(currentProvider.uid) }}
                </div>
              </SettingRow>

              <SettingRow
                setting-id="ai.models.apiKey"
                :label="t('settingsV2.ai.models.apiKey')"
                :description="t('settingsV2.ai.models.apiKeyHint')"
                vertical
              >
                <SettingSecretInput
                  v-model="currentProvider.apiKey"
                  placeholder="sk-..."
                />
              </SettingRow>

              <SettingRow
                setting-id="ai.models.showPrefix"
                :label="t('settingsV2.ai.models.showPrefix')"
                :description="t('settingsV2.ai.models.showPrefixHint')"
                hug
              >
                <SettingSwitch
                  v-model="currentProvider.showNamePrefix"
                  :aria-label="t('settingsV2.ai.models.showPrefix')"
                />
              </SettingRow>

              <SettingRow
                v-if="envOverrides.length > 0 && envAppliesToCurrent"
                setting-id="ai.models.envOverrides"
                :label="t('settingsV2.ai.models.envOverrides')"
                :description="t('settingsV2.ai.models.envOverrideNote')"
                vertical
              >
                <div class="am-inline">
                  <code v-for="name in envOverrides" :key="name" class="am-tag is-warning">{{ name }}</code>
                </div>
              </SettingRow>

              <SettingRow
                setting-id="ai.models.test"
                :label="t('settingsV2.ai.models.testConnection')"
                :description="t('settingsV2.ai.models.testDesc')"
                hug
              >
                <div class="am-test">
                  <button
                    class="am-btn am-btn-sm"
                    type="button"
                    :disabled="isBusy(currentProvider.uid, 'test') || !currentProvider.apiBase.trim()"
                    @click="testConnection(currentProvider)"
                  >
                    {{ isBusy(currentProvider.uid, 'test') ? t('settingsV2.ai.models.testing') : t('settingsV2.ai.models.test') }}
                  </button>
                  <span class="am-status-line" :class="statusOf(currentProvider.uid, 'test').tone">
                    {{ statusOf(currentProvider.uid, 'test').text || t('settingsV2.ai.models.testNotRun') }}
                  </span>
                </div>
              </SettingRow>

              <SettingRow
                :label="t('settingsV2.ai.models.removeProvider')"
                :description="t('settingsV2.ai.models.removeProviderHint')"
                hug
              >
                <button
                  class="am-btn am-btn-sm am-btn-danger"
                  type="button"
                  :disabled="draft.providers.length <= 1"
                  @click="removeProvider(currentProvider)"
                >
                  {{ t('common.remove') }}
                </button>
              </SettingRow>
            </SettingSection>

            <!-- 模型列表：两行式紧凑表格 ----------------------------------------- -->
            <SettingSection
              setting-id="ai.models.list"
              :title="t('settingsV2.ai.models.listSection')"
              :subtitle="t('settingsV2.ai.models.listHint')"
            >
              <template #actions>
                <button class="am-btn am-btn-sm" type="button" @click="addModel">
                  {{ t('settingsV2.ai.models.add') }}
                </button>
                <button
                  class="am-btn am-btn-sm"
                  type="button"
                  :disabled="isBusy(currentProvider.uid, 'fetch') || !currentProvider.apiBase.trim()"
                  @click="fetchModels(currentProvider)"
                >
                  {{ isBusy(currentProvider.uid, 'fetch') ? t('settingsV2.ai.models.fetching') : t('settingsV2.ai.models.fetch') }}
                </button>
              </template>

              <div class="am-mlist">
                <div class="am-mhead">
                  <span>{{ t('settingsV2.ai.models.id') }}</span>
                  <span>{{ t('settingsV2.ai.models.name') }}</span>
                  <span>{{ t('settingsV2.ai.models.reasoningEffort') }}</span>
                  <span />
                </div>
                <div v-if="currentProvider.models.length === 0" class="am-mfoot">
                  <span class="am-status-line">{{ t('settingsV2.ai.models.empty') }}</span>
                </div>
                <div v-for="row in currentProvider.models" :key="row.uid" class="am-mrow">
                  <div class="am-mrow-top">
                    <input
                      v-model="row.id"
                      class="am-input am-mono"
                      type="text"
                      spellcheck="false"
                      :placeholder="t('settingsV2.ai.models.idPlaceholder')"
                      @change="onModelIdChange(currentProvider, row)"
                    />
                    <input
                      v-model="row.name"
                      class="am-input"
                      type="text"
                      :placeholder="t('settingsV2.ai.models.namePlaceholder')"
                      @input="row.manual.name = true"
                    />
                    <select
                      class="am-select am-select--sm"
                      :value="row.reasoningEffort"
                      :aria-label="t('settingsV2.ai.models.reasoningEffort')"
                      @change="onEffortChange(row, $event)"
                    >
                      <option v-for="effort in HARNESS_REASONING_EFFORTS" :key="effort" :value="effort">
                        {{ effort }}
                      </option>
                    </select>
                    <button
                      class="am-rm"
                      type="button"
                      :title="t('settingsV2.ai.models.removeModel')"
                      :aria-label="t('settingsV2.ai.models.removeModel')"
                      :disabled="currentProvider.models.length <= 1"
                      @click="removeModel(currentProvider, row)"
                    >
                      <Icon name="x" :size="13" />
                    </button>
                  </div>
                  <div class="am-mrow-bot">
                    <span class="am-mfield">
                      <span>{{ t('settingsV2.ai.models.contextWindowShort') }}</span>
                      <input
                        v-model="row.contextWindow"
                        class="am-input am-mono am-mini"
                        type="text"
                        inputmode="numeric"
                        placeholder="1000000"
                        @input="row.manual.contextWindow = true"
                      />
                      <span class="am-human">{{ formatTokenShort(row.contextWindow) || t('settingsV2.ai.models.fallbackCtx') }}</span>
                    </span>
                    <span class="am-mfield">
                      <span>{{ t('settingsV2.ai.models.maxTokensShort') }}</span>
                      <input
                        v-model="row.maxTokens"
                        class="am-input am-mono am-mini"
                        type="text"
                        inputmode="numeric"
                        placeholder="393216"
                        @input="row.manual.maxTokens = true"
                      />
                      <span class="am-human">{{ formatTokenShort(row.maxTokens) || t('settingsV2.ai.models.fallbackOut') }}</span>
                    </span>
                    <span class="am-mimg">
                      <span>{{ t('settingsV2.ai.models.supportsImages') }}</span>
                      <SettingSwitch
                        v-model="row.supportsImages"
                        :aria-label="t('settingsV2.ai.models.supportsImages')"
                        @update:model-value="row.manual.supportsImages = true"
                      />
                    </span>
                    <span class="am-mflag" :class="{ dim: row.source !== 'fetched' }">
                      {{ row.source === 'fetched' ? t('settingsV2.ai.models.sourceFetched') : t('settingsV2.ai.models.sourceManual') }}
                    </span>
                  </div>
                </div>
              </div>
              <div class="am-mfoot">
                <span class="am-status-line" :class="statusOf(currentProvider.uid, 'fetch').tone">
                  {{ statusOf(currentProvider.uid, 'fetch').text }}
                </span>
              </div>
            </SettingSection>
          </template>
        </main>
      </div>

      <!-- 运行行为 -------------------------------------------------------------- -->
      <SettingSection :title="t('settingsV2.ai.models.behaviourSection')">
        <SettingRow
          setting-id="ai.models.maxTurns"
          :label="t('settingsV2.ai.models.maxTurns')"
          :description="t('settingsV2.ai.models.maxTurnsHint')"
          :modified="draft.maxTurns !== defaults.maxTurns"
          resettable
          hug
          @reset="draft.maxTurns = defaults.maxTurns"
        >
          <input
            v-model.number="draft.maxTurns"
            class="am-input am-num"
            type="number"
            min="1"
            max="100"
            step="1"
            @blur="draft.maxTurns = clampMaxTurns(draft.maxTurns, defaults.maxTurns)"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.approvalMode"
          :label="t('settingsV2.ai.models.approvalMode')"
          :description="t('settingsV2.ai.models.approvalModeHint')"
          :modified="draft.approvalMode !== defaults.approvalMode"
          resettable
          hug
          @reset="draft.approvalMode = defaults.approvalMode"
        >
          <SettingSegmented
            v-model="draft.approvalMode"
            :options="approvalOptions"
            :aria-label="t('settingsV2.ai.models.approvalMode')"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.systemPrompt"
          :label="t('settingsV2.ai.models.systemPrompt')"
          :description="t('settingsV2.ai.models.systemPromptHint')"
          :modified="draft.systemPrompt !== defaults.systemPrompt"
          resettable
          vertical
          @reset="draft.systemPrompt = defaults.systemPrompt"
        >
          <textarea
            v-model="draft.systemPrompt"
            class="am-input am-textarea"
            rows="8"
            spellcheck="false"
          />
        </SettingRow>
      </SettingSection>

      <SettingDirtyBar
        :visible="dirty"
        :saving="saving"
        :message="t('settingsV2.ai.models.unsaved')"
        @save="save"
        @discard="discard"
      />
    </template>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  DEFAULT_HARNESS_CONFIG,
  HARNESS_PROVIDER_TYPES,
  HARNESS_REASONING_EFFORTS,
  normalizeHarnessProviderType,
  normalizeHarnessReasoningEffort
} from '@shared/harness'
import type {
  HarnessConfig,
  HarnessConfigSnapshot,
  HarnessProviderType
} from '@shared/harness'
import type { HarnessEndpointTestResult } from '@shared/mcpProbe'
import { useUIStore } from '../../../stores/ui'
import {
  clampMaxTurns,
  defaultModelGroups,
  detectProviderProtocol,
  draftSignature,
  formatTokenShort,
  markProviderTypeManual,
  mergeFetchedIntoProvider,
  newModelRow,
  newProviderDraft,
  normalizeDraftNumbers,
  removeModelFromProvider,
  toHarnessDraft,
  toHarnessPatch,
  type HarnessDraft,
  type ModelRowDraft,
  type ProviderDraft
} from '../../../settings/harnessDraft'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingSecretInput from '../ui/SettingSecretInput.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import Icon from '../../ui/Icon.vue'

const { t } = useI18n()
const uiStore = useUIStore()

const compact = computed(() => uiStore.settingsLivePreview)
const breadcrumbs = computed(() => [
  { label: t('settingsV2.groups.aiEngine') },
  { label: t('settingsV2.nav.aiModels') }
])

const snapshot = ref<HarnessConfigSnapshot | null>(null)
const draft = ref<HarnessDraft>(toHarnessDraft(DEFAULT_HARNESS_CONFIG))
const selectedUid = ref('')
const loading = ref(false)
const saving = ref(false)
const saved = ref(false)
const loadError = ref('')
const saveError = ref('')

interface ProviderMessages {
  test?: { text: string; tone: '' | 'ok' | 'err' | 'busy' }
  fetch?: { text: string; tone: '' | 'ok' | 'err' | 'busy' }
  detect?: { text: string; tone: '' | 'ok' | 'warn' }
}
const messages = reactive<Record<string, ProviderMessages>>({})
const busy = reactive<Record<string, boolean>>({})

const savedSignature = ref(draftSignature(toHarnessDraft(DEFAULT_HARNESS_CONFIG), DEFAULT_HARNESS_CONFIG))
let savedTimer: ReturnType<typeof setTimeout> | null = null

const defaults = computed<HarnessConfig>(() => snapshot.value?.defaults ?? DEFAULT_HARNESS_CONFIG)
const configPath = computed(() => snapshot.value?.path ?? '')
const envOverrides = computed(() => snapshot.value?.envOverrides ?? [])
const configError = computed(() => snapshot.value?.error ?? '')

const dirty = computed(
  () => Boolean(snapshot.value) && draftSignature(draft.value, defaults.value) !== savedSignature.value
)

const defaultGroups = computed(() => defaultModelGroups(draft.value))

const currentProvider = computed<ProviderDraft | undefined>(() => {
  const providers = draft.value.providers
  return providers.find((p) => p.uid === selectedUid.value) ?? providers[0]
})

const envAppliesToCurrent = computed(() => {
  const target = snapshot.value?.envOverrideProviderId
  if (!target) return true
  return currentProvider.value?.id === target
})

const typeDescription = computed(() => {
  const provider = currentProvider.value
  if (!provider) return ''
  return provider.typeManual
    ? t('settingsV2.ai.models.typeHintManual')
    : t('settingsV2.ai.models.typeHint')
})

const approvalOptions = computed(() => [
  { value: 'ask' as const, label: t('settingsV2.ai.models.approvalAsk') },
  { value: 'auto' as const, label: t('settingsV2.ai.models.approvalAuto') }
])

/* ------------------------------- helpers -------------------------------- */

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  return typeof e === 'string' ? e : String(e)
}

function signatureOf(config: HarnessConfig): string {
  return draftSignature(toHarnessDraft(config), defaults.value)
}

function msg(uid: string): ProviderMessages {
  if (!messages[uid]) messages[uid] = {}
  return messages[uid]
}

function isBusy(uid: string, kind: 'test' | 'fetch'): boolean {
  return Boolean(busy[`${uid}:${kind}`])
}

function setBusy(uid: string, kind: 'test' | 'fetch', value: boolean): void {
  busy[`${uid}:${kind}`] = value
}

function statusOf(uid: string, kind: 'test' | 'fetch'): { text: string; tone: string } {
  const entry = msg(uid)[kind]
  return { text: entry?.text ?? '', tone: entry?.tone ?? '' }
}

function detectMessage(uid: string): string {
  return msg(uid).detect?.text ?? ''
}

function detectTone(uid: string): string {
  return msg(uid).detect?.tone ?? ''
}

function providerFlags(provider: ProviderDraft): string[] {
  const flags: string[] = []
  const parsed = draft.value.defaultModelKey.split('::')
  if (parsed[0] && parsed[0] === provider.id) flags.push(t('settingsV2.ai.models.badgeDefault'))
  if (provider.showNamePrefix) flags.push(t('settingsV2.ai.models.badgePrefix'))
  return flags
}

function flashSaved(): void {
  saved.value = true
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    saved.value = false
    savedTimer = null
  }, 4000)
}

/* ------------------------------- persistence ---------------------------- */

function applySnapshot(result: HarnessConfigSnapshot, keepProviderId?: string): void {
  snapshot.value = result
  draft.value = toHarnessDraft(result.config)
  const keep = keepProviderId
    ? draft.value.providers.find((p) => p.id === keepProviderId)
    : undefined
  selectedUid.value = keep?.uid ?? draft.value.providers[0]?.uid ?? ''
  savedSignature.value = signatureOf(result.config)
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  saveError.value = ''
  saved.value = false
  if (savedTimer) {
    clearTimeout(savedTimer)
    savedTimer = null
  }
  try {
    const result = await window.electronAPI.acpGetHarnessConfig()
    applySnapshot(result)
    repulseIfHighlighted()
  } catch (e) {
    loadError.value = errorText(e)
  } finally {
    loading.value = false
  }
}

async function save(): Promise<void> {
  if (saving.value || !snapshot.value) return
  const currentId = currentProvider.value?.id
  normalizeDraftNumbers(draft.value, defaults.value)
  const patch = toHarnessPatch(draft.value, defaults.value)
  draft.value.defaultModelKey = `${patch.defaultModel.providerId}::${patch.defaultModel.modelId}`
  saving.value = true
  saveError.value = ''
  saved.value = false
  try {
    const result = await window.electronAPI.acpPatchHarnessConfig(patch)
    applySnapshot(result, currentId)
    flashSaved()
  } catch (e) {
    saveError.value = errorText(e)
  } finally {
    saving.value = false
  }
}

async function reload(): Promise<void> {
  await load()
}

function discard(): void {
  if (!snapshot.value) return
  const currentId = currentProvider.value?.id
  applySnapshot(snapshot.value, currentId)
}

/* ------------------------------- providers ------------------------------ */

function selectProvider(uid: string): void {
  selectedUid.value = uid
}

function addProvider(): void {
  const provider = newProviderDraft(draft.value.providers.map((p) => p.id))
  draft.value.providers.push(provider)
  selectedUid.value = provider.uid
}

function removeProvider(provider: ProviderDraft): void {
  if (draft.value.providers.length <= 1) return
  const index = draft.value.providers.findIndex((p) => p.uid === provider.uid)
  if (index < 0) return
  draft.value.providers.splice(index, 1)
  const parsed = draft.value.defaultModelKey.split('::')
  if (parsed[0] === provider.id) {
    const next = draft.value.providers[Math.min(index, draft.value.providers.length - 1)]
    const modelId = next?.models.find((m) => m.id.trim())?.id.trim() ?? ''
    draft.value.defaultModelKey = next && modelId ? `${next.id}::${modelId}` : ''
  }
  selectedUid.value = draft.value.providers[Math.min(index, draft.value.providers.length - 1)]?.uid ?? ''
}

function onTypeChange(event: Event): void {
  const provider = currentProvider.value
  if (!provider) return
  const value = (event.target as HTMLSelectElement).value as HarnessProviderType
  markProviderTypeManual(provider, normalizeHarnessProviderType(value, provider.apiBase))
  msg(provider.uid).detect = {
    text: t('settingsV2.ai.models.typeManualNotice', { type: provider.type }),
    tone: 'warn'
  }
}

function onEndpointBlur(provider: ProviderDraft): void {
  if (provider.typeManual) return
  const feedback = detectProviderProtocol(provider, false)
  msg(provider.uid).detect = { text: feedback.text, tone: feedback.tone }
}

function runDetect(provider: ProviderDraft): void {
  const feedback = detectProviderProtocol(provider, true)
  msg(provider.uid).detect = { text: feedback.text, tone: feedback.tone }
}

/* ------------------------------- models --------------------------------- */

function addModel(): void {
  const provider = currentProvider.value
  if (!provider) return
  provider.models.push(newModelRow())
}

function removeModel(provider: ProviderDraft, row: ModelRowDraft): void {
  if (provider.models.length <= 1) return
  removeModelFromProvider(provider, row.uid)
  const parsed = draft.value.defaultModelKey.split('::')
  if (parsed[0] === provider.id && parsed[1] === row.id.trim()) {
    const next = provider.models.find((m) => m.id.trim())?.id.trim() ?? ''
    draft.value.defaultModelKey = next ? `${provider.id}::${next}` : ''
  }
}

function onModelIdChange(provider: ProviderDraft, row: ModelRowDraft): void {
  const next = row.id.trim()
  if (next && next !== row.previousId) {
    const oldKey = `${provider.id}::${row.previousId}`
    if (draft.value.defaultModelKey === oldKey) draft.value.defaultModelKey = `${provider.id}::${next}`
  }
  row.previousId = next
}

function onEffortChange(row: ModelRowDraft, event: Event): void {
  row.reasoningEffort = normalizeHarnessReasoningEffort((event.target as HTMLSelectElement).value)
  row.manual.effort = true
}

async function fetchModels(provider: ProviderDraft): Promise<void> {
  if (isBusy(provider.uid, 'fetch')) return
  const apiBase = provider.apiBase.trim()
  if (!apiBase) {
    msg(provider.uid).fetch = { text: t('settingsV2.ai.models.fetchNoBase'), tone: 'err' }
    return
  }
  setBusy(provider.uid, 'fetch', true)
  msg(provider.uid).fetch = { text: t('settingsV2.ai.models.fetching'), tone: 'busy' }
  try {
    const result = await window.electronAPI.acpDiscoverHarnessModels({
      apiBase,
      apiKey: provider.apiKey.trim() || undefined,
      type: provider.type
    })
    if (!result.ok || result.models.length === 0) {
      msg(provider.uid).fetch = {
        text: t('settingsV2.ai.models.fetchFailed', {
          error: result.error || t('settingsV2.ai.models.fetchEmpty')
        }),
        tone: 'err'
      }
      return
    }
    const stats = mergeFetchedIntoProvider(provider, result.models)
    msg(provider.uid).fetch = {
      text: t('settingsV2.ai.models.fetchSuccess', {
        added: stats.added,
        preserved: stats.preserved,
        overwritten: stats.overwritten
      }),
      tone: 'ok'
    }
  } catch (e) {
    msg(provider.uid).fetch = {
      text: t('settingsV2.ai.models.fetchFailed', { error: errorText(e) }),
      tone: 'err'
    }
  } finally {
    setBusy(provider.uid, 'fetch', false)
  }
}

async function testConnection(provider: ProviderDraft): Promise<void> {
  if (isBusy(provider.uid, 'test')) return
  const baseUrl = provider.apiBase.trim()
  if (!baseUrl) {
    msg(provider.uid).test = { text: t('settingsV2.ai.models.fetchNoBase'), tone: 'err' }
    return
  }
  setBusy(provider.uid, 'test', true)
  msg(provider.uid).test = { text: t('settingsV2.ai.models.testing'), tone: 'busy' }
  try {
    const result: HarnessEndpointTestResult = await window.electronAPI.acpTestHarnessEndpoint({
      baseUrl,
      apiKey: provider.apiKey.trim() || undefined,
      providerType: provider.type
    })
    if (result.ok) {
      const latency = typeof result.latencyMs === 'number' ? ` · ${result.latencyMs}ms` : ''
      const status = typeof result.status === 'number' ? ` · HTTP ${result.status}` : ''
      msg(provider.uid).test = {
        text: `${t('settingsV2.ai.models.testOk')}${status}${latency}（${provider.type}）`,
        tone: 'ok'
      }
    } else {
      msg(provider.uid).test = {
        text: `${t('settingsV2.ai.models.testFail')}：${result.error || t('settingsV2.ai.models.testFail')}`,
        tone: 'err'
      }
    }
  } catch (e) {
    msg(provider.uid).test = { text: `${t('settingsV2.ai.models.testFail')}：${errorText(e)}`, tone: 'err' }
  } finally {
    setBusy(provider.uid, 'test', false)
  }
}

/* ------------------------- 深链高亮（搜索面板跳转） ---------------------- */

function repulseIfHighlighted(): void {
  const id = uiStore.settingsHighlightId
  if (!id || !id.startsWith('ai.models.')) return
  uiStore.setSettingsHighlight(id)
}

onMounted(() => {
  void load()
})

onBeforeUnmount(() => {
  if (savedTimer) {
    clearTimeout(savedTimer)
    savedTimer = null
  }
})
</script>

<style scoped>
.am-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.am-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.am-input,
.am-select {
  width: 100%;
  min-width: 0;
  padding: 5px 9px;
  font-size: var(--text-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
  outline: none;
}

.am-input:focus,
.am-select:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.am-select {
  min-width: min(260px, 100%);
  max-width: 100%;
}

.am-select--type {
  width: 220px;
}

.am-select--sm {
  width: 100%;
  min-width: 0;
  padding: 4px 8px;
  font-size: var(--text-xs);
}

.am-mono {
  font-family: var(--font-mono);
}

.am-num {
  width: 120px;
  min-width: 120px;
  max-width: 180px;
  text-align: right;
}

.am-textarea {
  resize: vertical;
  min-height: 120px;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.am-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 4px 11px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.am-btn:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.am-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.am-btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: var(--text-on-accent);
}

.am-btn-primary:not(:disabled):hover {
  background: var(--accent);
  filter: brightness(1.08);
}

.am-btn-sm {
  padding: 2px 8px;
  font-size: var(--text-2xs);
}

.am-btn-danger {
  color: var(--text-danger);
}

.am-btn-danger:not(:disabled):hover {
  background: var(--danger-soft);
}

.am-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-3xs);
  font-family: var(--font-mono);
}

.am-tag.is-warning {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.am-layout {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

@media (max-width: 820px) {
  .am-layout {
    grid-template-columns: 1fr;
  }
}

.am-side {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-1);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.am-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 8px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.am-schema {
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  color: var(--text-faint);
}

.am-plist {
  display: flex;
  flex-direction: column;
}

.am-pitem {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 8px 12px;
  border-top: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: background var(--transition-fast) ease;
}

.am-pitem:hover {
  background: var(--bg-hover);
}

.am-pitem.active {
  background: var(--bg-selected);
}

.am-pitem.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--accent);
}

.am-pitem-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.am-pname {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-pitem-sub {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-pitem-flag {
  font-size: var(--text-3xs);
  color: var(--text-accent);
  font-weight: 600;
}

.am-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}

.am-dot.on {
  background: var(--text-success);
}

.am-side-foot {
  padding: 8px 12px 12px;
  border-top: 1px solid var(--border-subtle);
}

.am-side-foot .am-btn {
  width: 100%;
  justify-content: center;
  padding: 6px 11px;
}

.am-detail {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.am-url-line {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.am-url-line .am-input {
  flex: 1;
}

.am-detect-line {
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
}

.am-detect-line.ok {
  color: var(--text-success);
}

.am-detect-line.warn {
  color: var(--text-warning);
}

.am-test {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.am-mlist {
  display: flex;
  flex-direction: column;
}

.am-mhead,
.am-mrow-top {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr) 116px 26px;
  gap: 8px;
  align-items: center;
}

.am-mhead {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  padding: 10px 18px 6px;
  border-bottom: 1px solid var(--border-subtle);
}

.am-mrow {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 18px;
  border-bottom: 1px solid var(--border-subtle);
}

.am-mrow:last-child {
  border-bottom: none;
}

.am-mrow .am-input,
.am-mrow .am-select {
  padding: 4px 8px;
  font-size: var(--text-xs);
}

.am-rm {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
}

.am-rm:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.am-rm:disabled {
  opacity: 0.35;
  cursor: default;
}

.am-mrow-bot {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  line-height: 1.2;
}

.am-mfield {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.am-mfield .am-mini {
  width: 92px;
  padding: 2px 6px;
  font-size: var(--text-2xs);
  text-align: right;
}

.am-human {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  min-width: 42px;
}

.am-mimg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.am-mflag {
  font-size: var(--text-3xs);
  font-weight: 600;
  color: var(--text-accent);
}

.am-mflag.dim {
  font-weight: 500;
  color: var(--text-faint);
}

.am-mfoot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 18px;
  border-top: 1px solid var(--border-subtle);
}

.am-status-line {
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.am-status-line.ok {
  color: var(--text-success);
}

.am-status-line.err {
  color: var(--text-danger);
}

.am-status-line.busy {
  color: var(--text-secondary);
}

.am-hint {
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
}

.am-error {
  padding: 5px 8px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--danger-soft);
  border-radius: var(--radius-sm);
  word-break: break-word;
  white-space: pre-wrap;
}

.am-success {
  font-size: var(--text-xs);
  color: var(--text-success);
}
</style>
