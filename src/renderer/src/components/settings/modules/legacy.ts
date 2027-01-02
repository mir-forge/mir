/**
 * 旧组件（v0.3.64 过渡挂载）的注册表 fallback 包装。
 *
 * P0 只做「挂载方式重构」：把 SettingsShell 里原先内联的 SettingPage / flush 容器
 * 包装成一个个自包含的模块组件，行为（标题、副标题、面包屑、宽度、compact、
 * 旧组件 props）与重构前逐字一致。
 *
 * 仍走 legacy 包装的仅有 ai.usage、extensions.plugins、system.resources；
 * 其余页面在 modules/index.ts 直接注册为唯一实现。
 */
import { defineComponent, h, type Component, type VNode } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUIStore, type SettingsRoute } from '../../../stores/ui'
import SettingPage from '../ui/SettingPage.vue'
import TokenStatsSection from '../../TokenStatsSection.vue'
import PluginManager from '../../PluginManager.vue'
import SystemResourcesPage from '../pages/SystemResourcesPage.vue'

interface LegacyPageModuleOptions {
  /** 同时作为 SettingPage 的 setting-id（搜索跳转高亮锚点） */
  route: SettingsRoute
  titleKey: string
  subtitleKey: string
  groupKey: string
  routeTitleKey: string
  /** 页面主体（旧组件） */
  render: () => VNode
}

/** 包装一个「page 布局」的旧模块：SettingPage 外壳 + 旧组件主体。 */
function legacyPageModule(opts: LegacyPageModuleOptions): Component {
  return defineComponent({
    name: `LegacySettingsModule_${opts.route}`,
    setup() {
      const { t } = useI18n()
      const uiStore = useUIStore()
      return () =>
        h(
          SettingPage,
          {
            settingId: opts.route,
            title: t(opts.titleKey),
            subtitle: t(opts.subtitleKey),
            breadcrumbs: [{ label: t(opts.groupKey) }, { label: t(opts.routeTitleKey) }],
            width: 'wide',
            compact: uiStore.settingsLivePreview
          },
          { default: () => opts.render() }
        )
    }
  })
}

/* ── AI & Engine ─────────────────────────────────────────────────────────── */

export const LegacyAiUsageModule = legacyPageModule({
  route: 'ai.usage',
  titleKey: 'settingsV2.nav.aiUsage',
  subtitleKey: 'settingsV2.registry.aiUsageDesc',
  groupKey: 'settingsV2.groups.system',
  routeTitleKey: 'settingsV2.nav.aiUsage',
  render: () => h(TokenStatsSection)
})

/* ── Extensions ──────────────────────────────────────────────────────────── */

/**
 * flush 布局模块的主体：外壳（ref / data-setting-id / shell-flush 容器 / 面包屑）
 * 由 SettingsShell 统一提供，这里只负责内容区，保持与重构前一致。
 */
export const LegacyPluginsModule = defineComponent({
  name: 'LegacySettingsModule_extensions.plugins',
  setup() {
    const uiStore = useUIStore()
    return () =>
      h(PluginManager, {
        initialTab: uiStore.pluginManagerTab,
        initialMarketCategory: uiStore.pluginMarketCategory
      })
  }
})

/* ── Connect & Automation ────────────────────────────────────────────────── */

/* ── System & Data ─────────────────────────────────────────────────────── */

/**
 * 进程与存储管理器。
 *
 * 与其它 legacy 模块不同：这个页面**本身就带 SettingPage 外壳**（标题/副标题/面包屑/
 * width="wide"/setting-id），所以这里直接渲染它，**不能**再套 legacyPageModule，
 * 否则会出现双标题 + 双面包屑（见 modules/index.ts 文件头的 layout 契约）。
 */
export const LegacySystemResourcesModule = defineComponent({
  name: 'LegacySettingsModule_system.resources',
  setup() {
    const uiStore = useUIStore()
    return () => h(SystemResourcesPage, { compact: uiStore.settingsLivePreview })
  }
})
