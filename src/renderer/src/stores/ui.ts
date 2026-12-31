import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { activateView, exitSettingsView, setSettingsViewState } from '../utils/viewNavigation'

/** The settings workspace is the only global overlay left. */
export type OverlayMode = 'settings'
export type PluginManagerTab = 'installed' | 'market' | 'userscripts'
export type PluginMarketCategory = 'all' | 'plugin' | 'theme'

export type SettingsRoute =
  | 'overview'
  | 'general'
  | 'appearance'
  | 'shortcuts'
  | 'editor-git'
  | 'terminal'
  | 'browser'
  | 'ai.models'
  | 'ai.agents'
  | 'ai.mcp'
  | 'ai.usage'
  | 'ai.memory'
  | 'extensions.plugins'
  | 'extensions.userscripts'
  | 'connect.remote'
  | 'system'
  | 'system.resources'

const VALID_SETTINGS_ROUTES = new Set<SettingsRoute>([
  'overview',
  'general',
  'appearance',
  'shortcuts',
  'editor-git',
  'terminal',
  'browser',
  'ai.models',
  'ai.agents',
  'ai.mcp',
  'ai.usage',
  'ai.memory',
  'extensions.plugins',
  'extensions.userscripts',
  'connect.remote',
  'system',
  'system.resources'
])

/** Map legacy section identifiers (from `mir-settings-section` CustomEvent or MCP tools) to new SettingsRoute. */
export function resolveSettingsRoute(raw?: string | null): SettingsRoute {
  if (!raw || typeof raw !== 'string') return 'overview'
  const key = raw.trim()
  if (!key) return 'overview'
  if (VALID_SETTINGS_ROUTES.has(key as SettingsRoute)) {
    return key as SettingsRoute
  }
  const lower = key.toLowerCase()
  const legacyMap: Record<string, SettingsRoute> = {
    overview: 'overview',
    general: 'general',
    appearance: 'appearance',
    shortcuts: 'shortcuts',
    editor: 'editor-git',
    git: 'editor-git',
    'editor-git': 'editor-git',
    terminal: 'terminal',
    browser: 'browser',
    harness: 'ai.models',
    models: 'ai.models',
    acp: 'ai.agents',
    agents: 'ai.agents',
    mcp: 'ai.mcp',
    'token-stats': 'ai.usage',
    usage: 'ai.usage',
    memory: 'ai.memory',
    knowledge: 'ai.memory',
    'ai.memory': 'ai.memory',
    plugins: 'extensions.plugins',
    market: 'extensions.plugins',
    userscripts: 'extensions.userscripts',
    remote: 'connect.remote',
    system: 'system',
    updates: 'system',
    resources: 'system.resources',
    processes: 'system.resources',
    storage: 'system.resources',
    'system.resources': 'system.resources'
  }
  return legacyMap[lower] ?? 'overview'
}

// Global UI state that is not tied to any single project.
export const useUIStore = defineStore('ui', () => {
  /**
   * 「设置」是一个独立激活态（等价伪项目）：进入 / 退出只由 viewNavigation.activateView()
   * 统一驱动，这里只保存状态本身。底层 activeProjectId / activeBrowser / selectedWebPage
   * 一律不动，退出设置（Esc / 点别的项目 / close_overlay）就原地回到原视图。
   */
  const settingsActive = ref(false)
  /**
   * 派生值（兼容旧读取方）：不再是可以独立写入的布尔真相，只反映 settingsActive。
   */
  const overlayMode = computed<OverlayMode | null>(() => (settingsActive.value ? 'settings' : null))
  const settingsRoute = ref<SettingsRoute>('overview')
  const settingsHighlightId = ref<string | null>(null)
  /**
   * Bumped on every highlight request so consumers can restart the pulse
   * animation even when the same id is highlighted twice within the window.
   */
  const settingsHighlightSeq = ref(0)
  const settingsLivePreview = ref(false)
  const pluginManagerTab = ref<PluginManagerTab>('installed')
  const pluginMarketCategory = ref<PluginMarketCategory>('all')

  /**
   * Section requested through the legacy `mir-settings-section` event while the
   * shell was not mounted yet. Consumed by `openSettings()` / the shell on mount,
   * so no caller has to rely on a setTimeout race.
   */
  const pendingSettingsSection = ref<{ raw: string; route: SettingsRoute } | null>(null)

  let highlightTimer: ReturnType<typeof setTimeout> | null = null

  function setSettingsHighlight(id: string | null) {
    if (highlightTimer) {
      clearTimeout(highlightTimer)
      highlightTimer = null
    }
    settingsHighlightId.value = id
    settingsHighlightSeq.value += 1
    if (id) {
      highlightTimer = setTimeout(() => {
        settingsHighlightId.value = null
        highlightTimer = null
      }, 2200)
    }
  }

  function applyPendingSection() {
    const pending = pendingSettingsSection.value
    if (!pending) return
    pendingSettingsSection.value = null
    settingsRoute.value = pending.route
  }

  /**
   * Record (and, when the shell is already open, immediately apply) a section
   * requested through the legacy event / MCP bridge.
   */
  function requestSettingsSection(raw?: string | null) {
    if (typeof raw !== 'string' || !raw.trim()) return
    const route = resolveSettingsRoute(raw)
    if (settingsActive.value) {
      pendingSettingsSection.value = null
      settingsRoute.value = route
      return
    }
    pendingSettingsSection.value = { raw, route }
    // 统一入口：进入「设置」这个伪项目
    activateView({ kind: 'settings' })
  }

  function consumePendingSettingsSection() {
    applyPendingSection()
  }

  function onLegacySectionEvent(event: Event) {
    requestSettingsSection((event as CustomEvent<string>).detail)
  }

  // Registered once, at store creation (i.e. app boot) — never inside a
  // component's onMounted — so events fired before the shell mounts are kept.
  if (typeof window !== 'undefined') {
    window.addEventListener('mir-settings-section', onLegacySectionEvent)
  }

  function openSettings(route?: SettingsRoute | string, highlightId?: string) {
    if (route) {
      settingsRoute.value = resolveSettingsRoute(route)
      pendingSettingsSection.value = null
    } else {
      applyPendingSection()
    }
    if (highlightId !== undefined) {
      setSettingsHighlight(highlightId || null)
    }
    // 统一入口：进入「设置」这个伪项目（不清底层 activeProjectId / 浏览器 / 网页）
    activateView({ kind: 'settings' })
  }

  function setSettingsRoute(route: SettingsRoute | string, highlightId?: string) {
    settingsRoute.value = resolveSettingsRoute(route)
    pendingSettingsSection.value = null
    if (highlightId !== undefined) {
      setSettingsHighlight(highlightId || null)
    }
  }

  function setSettingsLivePreview(enabled: boolean) {
    settingsLivePreview.value = enabled
  }

  function setPluginManagerTab(tab: PluginManagerTab) {
    pluginManagerTab.value = tab
  }

  function setPluginMarketCategory(category: PluginMarketCategory) {
    pluginMarketCategory.value = category
  }

  /** 退出设置激活态时顺带复位的一次性 UI 状态（由 viewNavigation 的退出路径调用）。 */
  function exitSettingsState() {
    settingsActive.value = false
    settingsLivePreview.value = false
    pendingSettingsSection.value = null
    setSettingsHighlight(null)
  }

  // 把设置的读写口交给 viewNavigation：activateView() 是进入 / 退出设置的唯一入口。
  // 用注入而不是让 viewNavigation 反向 import 本 store，避开 stores/ui ↔ viewNavigation 循环依赖。
  setSettingsViewState({
    isActive: () => settingsActive.value,
    enter: () => {
      settingsActive.value = true
    },
    exit: exitSettingsState
  })

  function closeOverlay() {
    exitSettingsView()
  }

  return {
    settingsActive,
    overlayMode,
    settingsRoute,
    settingsHighlightId,
    settingsHighlightSeq,
    settingsLivePreview,
    pendingSettingsSection,
    pluginManagerTab,
    pluginMarketCategory,
    openSettings,
    setSettingsRoute,
    setSettingsHighlight,
    setSettingsLivePreview,
    requestSettingsSection,
    consumePendingSettingsSection,
    setPluginManagerTab,
    setPluginMarketCategory,
    closeOverlay
  }
})
