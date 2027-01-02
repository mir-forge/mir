/**
 * 原生窗口外观同步（Windows 的 titleBarOverlay 原生三键配色）。
 *
 * 为什么需要它：Windows 上主窗口用 `titleBarStyle: 'hidden'` + `titleBarOverlay` 让 Electron
 * 画原生最小化/最大化/关闭三键（不自绘），那块区域的背景色由主进程设定、不会自己跟随 CSS
 * 主题 —— 换主题 / 换主题预设后必须把真实解析出来的颜色推给主进程，否则标题栏右侧会一直是
 * 旧主题的色块。macOS 的 hiddenInset 红绿灯不需要这个（函数在非 Windows 上是 no-op）。
 */

/** 把 CSS 变量解析成浏览器算好的 `rgb(...)`（`var()` / `color-mix()` 都会被解析）。 */
export function resolveCssColor(varName: string, fallback: string): string {
  if (typeof document === 'undefined' || !document.body) return fallback
  const probe = document.createElement('span')
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  probe.style.color = `var(${varName})`
  document.body.appendChild(probe)
  let resolved = ''
  try {
    resolved = getComputedStyle(probe).color
  } catch {
    resolved = ''
  }
  probe.remove()
  return resolved || fallback
}

function isWindows(): boolean {
  return typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || navigator.userAgent)
}

/**
 * 把当前主题下标题栏的背景色 / 文字色同步给主进程（`app:setTitleBarOverlay`）。
 * 非 Windows 或 preload 没暴露该 API 时直接跳过。
 */
export function syncNativeTitleBarOverlay(): void {
  if (!isWindows()) return
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!api?.setTitleBarOverlay) return
  try {
    api.setTitleBarOverlay({
      // 标题栏透明露出 `.app` 的 --bg-sunken；取同一个底色，原生三键区域才不会出现色块分界。
      color: resolveCssColor('--bg-sunken', '#1b1c1f'),
      symbolColor: resolveCssColor('--text-primary', '#d8d9db')
    })
  } catch {
    // 主进程还没建窗口 / 已销毁：忽略
  }
}
