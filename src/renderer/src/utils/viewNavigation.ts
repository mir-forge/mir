import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useLayoutStore } from '../stores/layout'
import { useProjectStore } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useSettingsStore } from '../stores/settings'
import { useWebPageStore } from '../stores/webPages'
import {
  getActiveGlobalViewId,
  getGlobalView,
  onGlobalViewRegistered,
  setActiveGlobalViewId,
  setGlobalViewActivator
} from '../plugins/registries'

export type ActiveViewRef =
  | { kind: 'mir' }
  | { kind: 'plugin'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'browser'; id: string }
  | { kind: 'webpage'; id: string }
  | { kind: 'welcome' }
  | { kind: 'settings' }

const LAST_ACTIVE_VIEW_KEY = 'lastActiveView'
const PLUGIN_WAIT_TIMEOUT_MS = 1500

// Remember right-pane collapse state before leaving project mode, matching
// the original LeftPane UX.
let rightCollapsedSnapshot = false
let userInteracted = false

/**
 * 设置激活态的读写口（真实状态在 stores/ui，由 ui store 在创建时注入）。
 *
 * 用注入而不是直接 import useUIStore：stores/ui 要 import activateView，
 * 直接互相 import 会形成循环依赖（与 setGlobalViewActivator 同一套做法）。
 */
export interface SettingsViewState {
  isActive(): boolean
  enter(): void
  exit(): void
}

let settingsViewState: SettingsViewState | null = null

export function setSettingsViewState(state: SettingsViewState | null): void {
  settingsViewState = state
}

/**
 * 退出设置激活态（Esc / close_overlay / closeOverlay 的唯一退出口）。
 *
 * 只关掉「设置」这个伪项目，不动底层的 activeProjectId / activeBrowser / selectedWebPage，
 * 所以调用方会原地回到进入设置前的视图（不需要返回栈）。
 */
export function exitSettingsView(): boolean {
  if (!settingsViewState?.isActive()) return false
  settingsViewState.exit()
  return true
}

function parseActiveViewRef(raw: unknown): ActiveViewRef | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  switch (obj.kind) {
    case 'mir':
      return { kind: 'mir' }
    case 'welcome':
      return { kind: 'welcome' }
    case 'plugin':
    case 'project':
    case 'browser':
    case 'webpage':
      if (typeof obj.id === 'string' && obj.id.trim()) {
        return { kind: obj.kind, id: obj.id }
      }
      return null
    // 注意：没有 'settings' 分支 —— 设置是临时伪项目，重启后绝不能停在设置。
    default:
      return null
  }
}

export function deriveCurrentActiveView(): ActiveViewRef {
  // 设置激活态优先于一切底层视图（但底层状态仍保留，退出设置即回到它）。
  if (settingsViewState?.isActive()) {
    return { kind: 'settings' }
  }
  const activeGlobalId = getActiveGlobalViewId()
  if (activeGlobalId) {
    return { kind: 'plugin', id: activeGlobalId }
  }
  const remoteStore = useRemoteStore()
  if (remoteStore.active) {
    return { kind: 'mir' }
  }
  const browserStore = useBrowserStore()
  if (browserStore.active && browserStore.activeProjectId) {
    return { kind: 'browser', id: browserStore.activeProjectId }
  }
  const webPageStore = useWebPageStore()
  if (webPageStore.selectedWebPageId) {
    return { kind: 'webpage', id: webPageStore.selectedWebPageId }
  }
  const projectStore = useProjectStore()
  if (projectStore.activeProjectId) {
    return { kind: 'project', id: projectStore.activeProjectId }
  }
  return { kind: 'welcome' }
}

function writeLastActiveView(ref: ActiveViewRef): void {
  // 设置激活态永不持久化：重启后回到上次的项目 / 启动页，不能停在设置。
  if (ref.kind === 'settings') return
  void window.electronAPI.storeSet(LAST_ACTIVE_VIEW_KEY, ref).catch(() => {})
}

export function persistCurrentActiveView(): void {
  writeLastActiveView(deriveCurrentActiveView())
}

export function activateView(
  ref: ActiveViewRef,
  opts?: { persist?: boolean; userInitiated?: boolean }
): boolean {
  const projectStore = useProjectStore()
  const webPageStore = useWebPageStore()
  const browserStore = useBrowserStore()
  const remoteStore = useRemoteStore()
  const layout = useLayoutStore()

  if (opts?.userInitiated) {
    userInteracted = true
  }

  // 「设置」是独立激活态（伪项目）：只切换当前展示面，不清底层 activeProjectId /
  // activeBrowser / selectedWebPage —— 退出设置时原地回到原视图，不需要返回栈。
  if (ref.kind === 'settings') {
    if (!settingsViewState) {
      console.warn('[viewNavigation] settings state bridge not ready')
      return false
    }
    settingsViewState.enter()
    // 设置永不持久化（见 writeLastActiveView），这里直接返回，不走下面的持久化。
    return true
  }

  // Validate target existence before mutating any state.
  if (ref.kind === 'plugin') {
    if (!getGlobalView(ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'project') {
    if (!projectStore.projects.some((p) => p.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'browser') {
    if (!browserStore.projects.some((bp) => bp.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'webpage') {
    if (!webPageStore.webPages.some((wp) => wp.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  }

  // 目标不是 settings ⇒ 先退出设置激活态：设置态下点左栏项目 / 浏览器 / 网页 /
  // 插件面板 / 启动恢复都必须真的切过去，而不是被设置层盖住。
  // 放在校验之后：目标不存在（return false）时不该把设置关掉。
  exitSettingsView()

  if (ref.kind === 'project') {
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    layout.rightCollapsed = rightCollapsedSnapshot
    void browserStore.deactivate()
    void projectStore.setActiveProject(ref.id)
    void webPageStore.selectWebPage(null)
    layout.persist()
  } else if (ref.kind === 'mir') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    remoteStore.activate()
  } else if (ref.kind === 'plugin') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    setActiveGlobalViewId(ref.id)
  } else if (ref.kind === 'browser') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    void browserStore.activateProject(ref.id)
  } else if (ref.kind === 'webpage') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(ref.id)
    void projectStore.setActiveProject(null)
  } else {
    // welcome
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
  }

  if (opts?.persist !== false) {
    writeLastActiveView(ref)
  }
  return true
}

// 让 `openPluginPanel(pluginId)`（registries）复用统一的 activateView 逻辑（持久化 / 收起右栏等）。
// 用注入而不是直接 import，避开 registries ↔ viewNavigation 的循环依赖。
setGlobalViewActivator((viewId) => activateView({ kind: 'plugin', id: viewId }))

function applyFallbackView(): void {
  const projectStore = useProjectStore()
  const firstProject = projectStore.projects[0]
  if (firstProject && activateView({ kind: 'project', id: firstProject.id }, { persist: false })) {
    return
  }
  activateView({ kind: 'welcome' }, { persist: false })
}

export interface ResolveStartupViewOptions {
  /** Called right before waiting for plugins (only when target is a plugin view). */
  initPlugins?: () => Promise<void>
  /** Called when the initial startup view has been applied and main UI can be revealed. */
  onReady?: () => void
}

export async function resolveAndApplyStartupView(
  opts?: ResolveStartupViewOptions
): Promise<{ pluginsInitialized: boolean }> {
  const settingsStore = useSettingsStore()
  const projectStore = useProjectStore()
  const browserStore = useBrowserStore()
  const webPageStore = useWebPageStore()
  const layout = useLayoutStore()

  // Preserve the persisted right-pane state as the project-mode baseline so
  // switching from a non-project startup view into a project restores it.
  rightCollapsedSnapshot = layout.rightCollapsed

  // Backward-compatibility migration: if startupPage has not been explicitly
  // saved yet, check legacy remote config `launchIntoMir`.
  if (!settingsStore.hasStoredStartupPage) {
    try {
      const snap = await window.electronAPI.remoteGetState()
      if (snap?.config?.launchIntoMir) {
        await settingsStore.update({ startupPage: { mode: 'mir' } })
      }
    } catch {
      // ignore if remote service unavailable
    }
  }

  const cfg = settingsStore.settings.startupPage
  let targetRef: ActiveViewRef | null = null

  if (cfg.mode === 'restore') {
    const stored = await window.electronAPI.storeGet(LAST_ACTIVE_VIEW_KEY).catch(() => null)
    targetRef = parseActiveViewRef(stored)
    if (!targetRef) {
      // First-time upgrade: infer from legacy persisted store state.
      if (browserStore.active && browserStore.activeProjectId) {
        targetRef = { kind: 'browser', id: browserStore.activeProjectId }
      } else if (webPageStore.selectedWebPageId) {
        targetRef = { kind: 'webpage', id: webPageStore.selectedWebPageId }
      } else if (projectStore.activeProjectId) {
        targetRef = { kind: 'project', id: projectStore.activeProjectId }
      }
    }
  } else if (cfg.mode === 'mir') {
    targetRef = { kind: 'mir' }
  } else if (cfg.mode === 'welcome') {
    targetRef = { kind: 'welcome' }
  } else if (cfg.mode === 'project') {
    if (cfg.targetId && projectStore.projects.some((p) => p.id === cfg.targetId)) {
      targetRef = { kind: 'project', id: cfg.targetId }
    } else if (
      projectStore.activeProjectId &&
      projectStore.projects.some((p) => p.id === projectStore.activeProjectId)
    ) {
      targetRef = { kind: 'project', id: projectStore.activeProjectId }
    } else if (projectStore.projects[0]) {
      targetRef = { kind: 'project', id: projectStore.projects[0].id }
    }
  } else if (cfg.mode === 'browser') {
    if (cfg.targetId && browserStore.projects.some((bp) => bp.id === cfg.targetId)) {
      targetRef = { kind: 'browser', id: cfg.targetId }
    } else {
      targetRef = { kind: 'browser', id: PINNED_BROWSER_PROJECT_ID }
    }
  } else if (cfg.mode === 'webpage') {
    if (cfg.targetId && webPageStore.webPages.some((wp) => wp.id === cfg.targetId)) {
      targetRef = { kind: 'webpage', id: cfg.targetId }
    } else if (webPageStore.webPages[0]) {
      targetRef = { kind: 'webpage', id: webPageStore.webPages[0].id }
    }
  } else if (cfg.mode === 'plugin') {
    if (cfg.targetId) {
      targetRef = { kind: 'plugin', id: cfg.targetId }
    }
  }

  let pluginsInitialized = false

  if (targetRef && targetRef.kind === 'plugin') {
    const pluginViewId = targetRef.id
    if (opts?.initPlugins) {
      try {
        await opts.initPlugins()
      } catch (err) {
        console.error('[viewNavigation] initPlugins failed during startup:', err)
      }
      pluginsInitialized = true
    }

    if (activateView(targetRef, { persist: false })) {
      opts?.onReady?.()
      return { pluginsInitialized }
    }

    // Plugin view not yet registered: reveal fallback immediately so initial
    // paint is never blocked, and listen in the background for up to 1500ms.
    applyFallbackView()
    opts?.onReady?.()

    let cleanedUp = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unsub()
    }
    const unsub = onGlobalViewRegistered((registeredId) => {
      if (registeredId !== pluginViewId) return
      cleanup()
      if (!userInteracted) {
        activateView({ kind: 'plugin', id: pluginViewId }, { persist: false })
      }
    })
    // Re-check immediately in case it registered between check and subscribe.
    if (getGlobalView(pluginViewId)) {
      cleanup()
      if (!userInteracted) {
        activateView({ kind: 'plugin', id: pluginViewId }, { persist: false })
      }
    } else {
      timer = setTimeout(() => {
        cleanup()
      }, PLUGIN_WAIT_TIMEOUT_MS)
    }

    return { pluginsInitialized }
  }

  // Non-plugin target: apply immediately without waiting for initRendererPlugins().
  if (!targetRef || !activateView(targetRef, { persist: false })) {
    applyFallbackView()
  }
  opts?.onReady?.()
  return { pluginsInitialized }
}
