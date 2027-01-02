import { app, Menu } from 'electron'
import { buildAboutPanelOptions } from './aboutPanel'
import {
  buildDesktopAppMenuTemplate,
  buildMacAppMenuTemplate,
  formatUpdaterMenuState,
  resolveMenuLanguage,
  type AppMenuLanguage
} from './appMenuTemplate'
import { getHotRuntimeInfo, getMirVersion } from './hotRuntime'
import { getStore } from './store'
import {
  checkForUpdateNow,
  openHomepage,
  restartApplication,
  type UpdaterEvent
} from './updater'

let lastUpdaterEvent: UpdaterEvent | null = null
let updaterLabel = ''
let updaterEnabled = true
let appMenu: Electron.Menu | null = null

function getAppLanguage(): AppMenuLanguage {
  try {
    return resolveMenuLanguage(getStore().get('settings'))
  } catch {
    return 'zh-CN'
  }
}

function buildAppMenu(): void {
  const language = getAppLanguage()
  const state = formatUpdaterMenuState(lastUpdaterEvent, getMirVersion(), language)
  updaterLabel = state.label
  updaterEnabled = state.enabled

  const options = {
    appName: app.name,
    language,
    updaterLabel,
    updaterEnabled,
    onCheckForUpdates: () => {
      checkForUpdateNow(true).catch(() => {})
    },
    onOpenHomepage: () => {
      openHomepage()
    },
    onRestart: () => {
      restartApplication()
    }
  }
  // macOS 用 App 菜单（关于 / 检查更新 / 主页 / 重启都在第一列）；
  // Windows / Linux 没有 App 菜单，这些项收进「帮助」子菜单（见 buildDesktopAppMenuTemplate）。
  const template =
    process.platform === 'darwin'
      ? buildMacAppMenuTemplate(options)
      : buildDesktopAppMenuTemplate(options)
  appMenu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(appMenu)
}

function configureAboutPanel(): void {
  const hotInfo = getHotRuntimeInfo()
  app.setAboutPanelOptions(
    buildAboutPanelOptions({
      applicationName: app.name,
      version: hotInfo.version,
      shellVersion: hotInfo.shellVersion,
      isHotUpdated: hotInfo.isHotUpdated
    })
  )
}

export function setupMenu(): void {
  configureAboutPanel()
  buildAppMenu()
}

export function refreshAppMenu(): void {
  buildAppMenu()
}

export function updateMenuForState(e: UpdaterEvent): void {
  lastUpdaterEvent = e
  const next = formatUpdaterMenuState(e, getMirVersion(), getAppLanguage())
  if (next.label === updaterLabel && next.enabled === updaterEnabled) return
  updaterLabel = next.label
  updaterEnabled = next.enabled
  // Rebuild the whole menu — reliably updates when menu is closed.
  buildAppMenu()
  // Also try to mutate in place for when the menu is currently open.
  const item = appMenu?.getMenuItemById('updater')
  if (item) {
    item.label = next.label
    item.enabled = next.enabled
  }
}
