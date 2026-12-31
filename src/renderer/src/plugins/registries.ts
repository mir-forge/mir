import { reactive, ref, markRaw, type Component } from 'vue'

export interface TabTypeRegistration {
  type: string
  component: Component | null
  icon?: string
  defaultTitle?: string | (() => string)
  showInToolbar?: boolean
}

export interface RightPanelRegistration {
  id: string
  label: string | (() => string)
  icon: string
  component: Component
}

export interface GlobalViewRegistration {
  id: string
  label: string | (() => string)
  subtitle?: string | (() => string)
  icon: string
  component: Component
  /** 可选徽标/状态文本（如已连接容器数） */
  badge?: string | (() => string)
  /** 可选徽标样式类型（默认 'default'） */
  badgeType?: 'default' | 'danger' | 'accent' | (() => 'default' | 'danger' | 'accent')
  /** 可选 Dock 未读数（显式声明时优先级高于 badge 自动解析） */
  dockBadge?: number | (() => number)
  /** 在左栏全局入口区中的排序权重（越小越靠前，默认 100） */
  order?: number
  /** 右侧快捷齿轮/设置按钮回调（可选） */
  onSettings?: () => void
  /** 是否允许在启动后于后台错峰预热挂载（默认 true） */
  prewarm?: boolean
  /** 注册该视图的插件 id（由 loader.registerGlobal 自动填充，供「打开插件面板 / 设置」入口反查） */
  ownerPluginId?: string
  /** 是否在左栏全局入口区隐藏（仍可被 openPluginPanel 打开） */
  hidden?: boolean
}

const _tabTypes = reactive(new Map<string, TabTypeRegistration>())
const _rightPanels = reactive(new Map<string, RightPanelRegistration>())
const _globalViews = reactive(new Map<string, GlobalViewRegistration>())
/**
 * 本会话内**曾经**注册过全局视图的插件 id（unregister 后仍保留）。
 *
 * 用途：插件被禁用后视图会随卸载而注销，但插件管理面板的「打开」按钮应**置灰**
 * 而不是直接消失（"请先启用插件"），所以需要历史记录作为判据。
 */
const _globalViewOwnerHistory = new Set<string>()
/**
 * 首次 `initRendererPlugins()` 是否已经跑完（插件注册表就绪信号）。
 *
 * 消费方：LeftPane 清理「已卸载 / 已禁用插件」残留的 pinnedPlugins 时必须等它变 true ——
 * 插件是**异步**加载的，注册表就绪前 `globalViews` 为空，若此时按「当前注册 id」清理，
 * 会把用户已固定但还没注册上来的插件 pin 全部误删。
 */
const _pluginsInitialized = ref(false)
const _activeGlobalViewId = ref<string | null>(null)
const _mountedGlobalViewIds = reactive(new Set<string>())
const _globalViewRegisteredListeners = new Set<(id: string) => void>()

export function registerTabType(reg: TabTypeRegistration): void {
  _tabTypes.set(reg.type, { ...reg, component: reg.component ? markRaw(reg.component) : null })
}

export function unregisterTabType(type: string): void {
  _tabTypes.delete(type)
}

export function getTabType(type: string): TabTypeRegistration | undefined {
  return _tabTypes.get(type)
}

export function getAllTabTypes(): TabTypeRegistration[] {
  return Array.from(_tabTypes.values())
}

export function resolveTabTitle(type: string): string {
  const reg = _tabTypes.get(type)
  if (!reg?.defaultTitle) return 'Tab'
  return typeof reg.defaultTitle === 'function' ? reg.defaultTitle() : reg.defaultTitle
}

export function resolveTabIcon(type: string): string {
  return _tabTypes.get(type)?.icon ?? ''
}

export function registerRightPanel(reg: RightPanelRegistration): void {
  _rightPanels.set(reg.id, { ...reg, component: markRaw(reg.component) })
}

export function unregisterRightPanel(id: string): void {
  _rightPanels.delete(id)
}

export function getRightPanel(id: string): RightPanelRegistration | undefined {
  return _rightPanels.get(id)
}

export function getAllRightPanels(): RightPanelRegistration[] {
  return Array.from(_rightPanels.values())
}

export function registerGlobalView(reg: GlobalViewRegistration): void {
  _globalViews.set(reg.id, { ...reg, component: markRaw(reg.component) })
  if (reg.ownerPluginId) _globalViewOwnerHistory.add(reg.ownerPluginId)
  for (const listener of Array.from(_globalViewRegisteredListeners)) {
    try {
      listener(reg.id)
    } catch {
      // ignore listener errors
    }
  }
}

export function onGlobalViewRegistered(listener: (id: string) => void): () => void {
  _globalViewRegisteredListeners.add(listener)
  return () => {
    _globalViewRegisteredListeners.delete(listener)
  }
}

export function unregisterGlobalView(id: string): void {
  _globalViews.delete(id)
  _mountedGlobalViewIds.delete(id)
  if (_activeGlobalViewId.value === id) {
    _activeGlobalViewId.value = null
  }
}

export function getGlobalView(id: string): GlobalViewRegistration | undefined {
  return _globalViews.get(id)
}

export function getAllGlobalViews(): GlobalViewRegistration[] {
  return Array.from(_globalViews.values()).sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
}

/**
 * 面向「列表展示 / 角标统计 / 预热」的可见全局视图：过滤掉 `hidden: true` 的视图。
 *
 * 注意：视图的**渲染**仍按 `getAllGlobalViews()` 走 —— hidden 视图仍可被 openPluginPanel 打开。
 */
export function getVisibleGlobalViews(): GlobalViewRegistration[] {
  return getAllGlobalViews().filter((v) => !v.hidden)
}

/**
 * 按插件 id 反查它注册的全局视图。
 *
 * `ownerPluginId` 由 `loader.registerGlobal` 自动写入；同时兼容老插件
 * 「viewId === pluginId」的约定（没有 owner 字段也能命中）。
 */
export function getGlobalViewsByOwner(pluginId: string): GlobalViewRegistration[] {
  if (!pluginId) return []
  return getAllGlobalViews().filter((v) => v.ownerPluginId === pluginId || v.id === pluginId)
}

/**
 * 本会话内是否曾有视图归属该插件（含已卸载/已禁用）。
 *
 * 用于插件管理面板：插件被禁用后视图已注销，但「打开」按钮应置灰而不是消失。
 */
export function hasGlobalViewOwnerHistory(pluginId: string): boolean {
  return Boolean(pluginId) && _globalViewOwnerHistory.has(pluginId)
}

/**
 * 解析插件主面板视图 id：显式 viewId（已注册）> owner 反查（优先 viewId === pluginId）> null。
 */
export function resolvePluginPanelViewId(pluginId: string, viewId?: string): string | null {
  if (viewId && _globalViews.has(viewId)) return viewId
  const views = getGlobalViewsByOwner(pluginId)
  if (views.length === 0) return null
  return (views.find((v) => v.id === pluginId) ?? views[0]).id
}

/** 真正的视图激活函数（由 viewNavigation 注入，避开 registries → viewNavigation 循环依赖） */
let _globalViewActivator: ((viewId: string) => boolean) | null = null

export function setGlobalViewActivator(fn: ((viewId: string) => boolean) | null): void {
  _globalViewActivator = fn
}

/**
 * 打开插件面板（找不到对应视图时返回 false，不抛错）。
 *
 * `viewId` 缺省时按 owner 反查，再回退「viewId === pluginId」约定。
 */
export function openPluginPanel(pluginId: string, viewId?: string): boolean {
  const target = resolvePluginPanelViewId(pluginId, viewId)
  if (!target) return false
  if (_globalViewActivator) {
    try {
      return _globalViewActivator(target)
    } catch {
      return false
    }
  }
  if (!_globalViews.has(target)) return false
  setActiveGlobalViewId(target)
  return true
}

/** 首次插件加载完成（loader.initRendererPlugins 结束时调用）。 */
export function markRendererPluginsInitialized(): void {
  _pluginsInitialized.value = true
}

/** 插件注册表是否已就绪（响应式：可在 watch / computed 里读）。 */
export function areRendererPluginsInitialized(): boolean {
  return _pluginsInitialized.value
}

export function getActiveGlobalViewId(): string | null {
  return _activeGlobalViewId.value
}

export function setActiveGlobalViewId(id: string | null): void {
  if (id && _globalViews.has(id)) {
    _mountedGlobalViewIds.add(id)
    _activeGlobalViewId.value = id
  } else {
    _activeGlobalViewId.value = null
  }
}

export function prewarmGlobalView(id: string): boolean {
  const reg = _globalViews.get(id)
  if (!reg || reg.prewarm === false) return false
  if (_mountedGlobalViewIds.has(id)) return false
  _mountedGlobalViewIds.add(id)
  return true
}

export function isGlobalViewMounted(id: string): boolean {
  return _mountedGlobalViewIds.has(id)
}

export function getMountedGlobalViews(): GlobalViewRegistration[] {
  return getAllGlobalViews().filter((v) => _mountedGlobalViewIds.has(v.id))
}
