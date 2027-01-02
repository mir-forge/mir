/**
 * 设置面板重型模块注册表。
 *
 * SettingsShell 按 route 查注册表渲染 `<component :is="moduleFor(route).component" />`。
 * 所有模块均为「唯一实现」：已退役 Phase 2 回退开关（旧 AcpSettingsSection / HarnessSettingsSection
 * 已删除），不再按 localStorage flag 切换。
 *
 * 布局契约：
 * - `layout: 'page'`：模块组件自包含 SettingPage（标题 / 副标题 / 面包屑 / width / compact / setting-id），
 *   SettingsShell 只做 `<component :is>` 直接渲染；
 * - `layout: 'flush'`：模块组件只渲染内容区，外壳（面包屑 / ref / data-setting-id / 高亮）由 SettingsShell 提供。
 */
import type { Component } from 'vue'
import type { SettingsRoute } from '../../../stores/ui'
import AiAgentsPage from '../pages/AiAgentsPage.vue'
import AiMcpPage from '../pages/AiMcpPage.vue'
import AiModelsPage from '../pages/AiModelsPage.vue'
import MemoryLibraryPage from '../pages/MemoryLibraryPage.vue'
import UserscriptsPage from '../pages/UserscriptsPage.vue'
import RemoteSettingsPage from '../remote/RemoteSettingsPage.vue'
import {
  LegacyAiUsageModule,
  LegacyPluginsModule,
  LegacySystemResourcesModule
} from './legacy'

export interface SettingsModuleEntry {
  route: SettingsRoute
  component: Component
  layout: 'page' | 'flush'
  groupKey: string
  routeTitleKey: string
  settingId?: string
}

export const SETTINGS_MODULES: SettingsModuleEntry[] = [
  {
    route: 'ai.models',
    component: AiModelsPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    settingId: 'ai.models'
  },
  {
    route: 'ai.agents',
    component: AiAgentsPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    settingId: 'ai.agents'
  },
  {
    route: 'ai.mcp',
    component: AiMcpPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    settingId: 'ai.mcp'
  },
  {
    route: 'ai.usage',
    component: LegacyAiUsageModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.aiUsage',
    settingId: 'ai.usage'
  },
  {
    route: 'ai.memory',
    component: MemoryLibraryPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.memory',
    settingId: 'ai.memory'
  },
  {
    route: 'extensions.plugins',
    component: LegacyPluginsModule,
    layout: 'flush',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.plugins',
    settingId: 'extensions.plugins'
  },
  {
    route: 'extensions.userscripts',
    component: UserscriptsPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    settingId: 'extensions.userscripts'
  },
  {
    route: 'connect.remote',
    component: RemoteSettingsPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    settingId: 'connect.remote'
  },
  {
    route: 'system.resources',
    component: LegacySystemResourcesModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.resources',
    settingId: 'system.resources'
  }
]

/** 按 route 取模块条目；正式页面（overview/general/... 等 8 个）不在注册表内，返回 undefined。 */
export function moduleForRoute(route: SettingsRoute): SettingsModuleEntry | undefined {
  return SETTINGS_MODULES.find((m) => m.route === route)
}
