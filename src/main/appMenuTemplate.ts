import type { MenuItemConstructorOptions } from 'electron'
import type { UpdaterEvent } from './updater'

export type AppMenuLanguage = 'en' | 'zh-CN'

export interface MacAppMenuTemplateOptions {
  appName: string
  language: AppMenuLanguage
  updaterLabel: string
  updaterEnabled: boolean
  onCheckForUpdates: () => void
  onOpenHomepage: () => void
  onRestart: () => void
}

export function resolveMenuLanguage(settings: unknown): AppMenuLanguage {
  if (settings && typeof settings === 'object' && (settings as { language?: unknown }).language === 'en') {
    return 'en'
  }
  return 'zh-CN'
}

export function formatUpdaterMenuState(
  e: UpdaterEvent | null,
  version: string,
  language: AppMenuLanguage
): { label: string; enabled: boolean } {
  const isEn = language === 'en'
  if (e?.status === 'checking') {
    return {
      label: isEn ? 'Checking for Updates…' : '正在检查更新…',
      enabled: false
    }
  }
  if (e?.status === 'available' || e?.status === 'downloading') {
    // progress 为空 = 已发起下载、还没收到首字节（连接中）：不渲染「0%」
    if (typeof e.progress !== 'number') {
      return {
        label: isEn
          ? `Connecting to update server… v${e.version ?? ''}`
          : `正在连接更新服务器… v${e.version ?? ''}`,
        enabled: false
      }
    }
    const pct = Math.round(e.progress)
    return {
      label: isEn
        ? `Downloading v${e.version ?? ''}… ${pct}%`
        : `正在下载 v${e.version ?? ''}… ${pct}%`,
      enabled: false
    }
  }
  if (e?.status === 'extracting') {
    return {
      label: isEn
        ? `Extracting v${e.version ?? ''}…`
        : `正在解压 v${e.version ?? ''}…`,
      enabled: false
    }
  }
  if (e?.status === 'ready') {
    return {
      label: isEn
        ? `Update Ready (v${e.version ?? ''}) — Click to Restart`
        : `更新已就绪 (v${e.version ?? ''}) — 点击重启`,
      enabled: true
    }
  }
  return {
    label: isEn ? `Check for Updates… (v${version}) ✓` : `检查更新… (v${version}) ✓`,
    enabled: true
  }
}

/**
 * macOS「编辑」菜单：⌘Z / ⇧⌘Z / ⌘X / ⌘C / ⌘V / ⌘A 全部由原生 role 提供的
 * key equivalent 走 responder chain 分发（webview / 弹窗 / 插件窗口都生效）。
 * 不要给这些项写自定义 accelerator —— role 自带平台默认键位。
 */
function buildMacEditMenuTemplate(language: AppMenuLanguage): MenuItemConstructorOptions {
  const isEn = language === 'en'
  return {
    id: 'edit',
    label: isEn ? 'Edit' : '编辑',
    submenu: [
      { role: 'undo', label: isEn ? 'Undo' : '撤销' },
      { role: 'redo', label: isEn ? 'Redo' : '重做' },
      { type: 'separator' },
      { role: 'cut', label: isEn ? 'Cut' : '剪切' },
      { role: 'copy', label: isEn ? 'Copy' : '复制' },
      { role: 'paste', label: isEn ? 'Paste' : '粘贴' },
      { role: 'selectAll', label: isEn ? 'Select All' : '全选' }
    ]
  }
}

/**
 * Windows / Linux 菜单模板：文件 / 编辑 / 视图 / 帮助。
 *
 * 与 macOS 的差异（macOS 结构见 buildMacAppMenuTemplate，一字不动）：
 *   - 「关于 / 检查更新 / 打开主页 / 重启」在 Windows 上不属于应用菜单（没有 App 菜单），
 *     统一收进「帮助」子菜单；
 *   - updater 项仍用同一个 id（`updater`），这样 updateMenuForState 在两个平台都能就地改文案。
 */
export function buildDesktopAppMenuTemplate(options: MacAppMenuTemplateOptions): MenuItemConstructorOptions[] {
  const isEn = options.language === 'en'
  return [
    {
      label: isEn ? 'File' : '文件',
      submenu: [{ role: 'quit', label: isEn ? 'Exit' : '退出' }]
    },
    { role: 'editMenu' },
    {
      label: isEn ? 'View' : '视图',
      submenu: [
        { role: 'toggleDevTools', label: isEn ? 'Developer Tools' : '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: isEn ? 'Actual Size' : '实际大小' },
        { role: 'zoomIn', label: isEn ? 'Zoom In' : '放大' },
        { role: 'zoomOut', label: isEn ? 'Zoom Out' : '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: isEn ? 'Toggle Full Screen' : '全屏' }
      ]
    },
    {
      label: isEn ? 'Help' : '帮助',
      submenu: [
        {
          id: 'updater',
          label: options.updaterLabel,
          enabled: options.updaterEnabled,
          click: options.onCheckForUpdates
        },
        {
          id: 'open-homepage',
          label: isEn ? 'Open Homepage…' : '打开主页…',
          click: options.onOpenHomepage
        },
        { type: 'separator' },
        {
          id: 'restart-app',
          label: isEn ? 'Restart' : '重启',
          click: options.onRestart
        },
        { type: 'separator' },
        {
          role: 'about',
          label: isEn ? `About ${options.appName}` : `关于 ${options.appName}`
        }
      ]
    }
  ]
}

export function buildMacAppMenuTemplate(options: MacAppMenuTemplateOptions): MenuItemConstructorOptions[] {
  const isEn = options.language === 'en'
  return [
    {
      label: options.appName,
      submenu: [
        {
          role: 'about',
          label: isEn ? `About ${options.appName}` : `关于 ${options.appName}`
        },
        { type: 'separator' },
        {
          id: 'updater',
          label: options.updaterLabel,
          enabled: options.updaterEnabled,
          click: options.onCheckForUpdates
        },
        {
          id: 'open-homepage',
          label: isEn ? 'Open Homepage…' : '打开主页…',
          click: options.onOpenHomepage
        },
        { type: 'separator' },
        {
          id: 'restart-app',
          label: isEn ? 'Restart' : '重启',
          click: options.onRestart
        },
        {
          role: 'quit',
          label: isEn ? `Quit ${options.appName}` : `退出 ${options.appName}`
        }
      ]
    },
    buildMacEditMenuTemplate(options.language)
  ]
}
