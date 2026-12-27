import { computed, reactive } from 'vue'
import type * as Monaco from 'monaco-editor'
import type { LoadedPluginTheme, LoadedPluginThemeVariant } from '@shared/plugins'
import {
  BUILTIN_THEME_IDS,
  THEME_FAMILIES,
  defaultPresetForBase,
  defaultThemePalette,
  listBuiltinThemePresets,
  normalizeThemeBase,
  setDynamicThemeLookup,
  setDynamicThemeVariantLookup,
  type ThemeBase,
  type ThemeFamily,
  type ThemePreset
} from './presets'
import { syncMonacoTheme } from '../utils/monacoTheme'
import { useSettingsStore } from '../stores/settings'

const SAFE_CSS_VAR_NAME = /^--[a-z0-9-]+$/i
const UNSAFE_CSS_VAR_VALUE = /[;{}]|<\/style/i
const SAFE_THEME_ID = /^[a-z0-9][a-z0-9-_]*$/i

/**
 * Plugin themes keyed by theme family id. Each entry holds one preset per
 * shipped variant (dark and/or light); legacy single-variant themes hold one.
 */
export const pluginThemes = reactive(new Map<string, ThemePreset[]>())

function lookupPluginPreset(id: string, base?: ThemeBase): ThemePreset | undefined {
  const presets = pluginThemes.get(id)
  if (!presets || presets.length === 0) return undefined
  // Legacy single-variant theme: it owns the base, exactly as before.
  if (presets.length === 1) return presets[0]
  if (base) return presets.find((p) => p.base === base)
  return presets[0]
}

setDynamicThemeLookup(lookupPluginPreset)
setDynamicThemeVariantLookup((id) => (pluginThemes.get(id) ?? []).map((p) => p.base))

/** 10 builtin families — one settings card each, both variants included. */
export const builtinThemeFamilies = computed<ThemeFamily[]>(() => THEME_FAMILIES)

/**
 * Every builtin *variant* (10 families x 2) plus every plugin theme variant.
 * Used to pre-define Monaco themes, which need a distinct id per variant.
 */
export const allThemePresets = computed<ThemePreset[]>(() => [
  ...listBuiltinThemePresets().map((p) => ({ ...p, source: 'builtin' as const })),
  ...Array.from(pluginThemes.values()).flat()
])

function buildFallbackMonacoThemeData(
  variant: LoadedPluginThemeVariant
): Monaco.editor.IStandaloneThemeData {
  const base = normalizeThemeBase(variant.base)
  const isLight = base === 'light'
  const fallbackBuiltin = defaultThemePalette(base)
  const bg =
    variant.cssVars['--bg-sunken'] || variant.preview.bgSunken || (isLight ? '#ffffff' : '#111114')
  const fg =
    variant.cssVars['--text-primary'] || variant.preview.text || (isLight ? '#16181d' : '#f3f4f6')
  const lineBg = variant.cssVars['--bg-secondary'] || variant.preview.bgSecondary
  const cursor = variant.cssVars['--accent-strong'] || variant.preview.accent
  return {
    base: isLight ? 'vs' : 'vs-dark',
    inherit: true,
    rules: fallbackBuiltin.themeData.rules,
    colors: {
      ...fallbackBuiltin.themeData.colors,
      'editor.background': bg,
      'editor.foreground': fg,
      'editor.lineHighlightBackground': lineBg,
      'editorCursor.foreground': cursor,
      'editorGutter.background': bg
    }
  }
}

function collectThemeDeclarations(cssVars: Record<string, string> | undefined): string[] {
  const declarations: string[] = []
  if (!cssVars) return declarations
  for (const [key, val] of Object.entries(cssVars)) {
    if (!SAFE_CSS_VAR_NAME.test(key)) continue
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (!trimmed || UNSAFE_CSS_VAR_VALUE.test(trimmed)) continue
    declarations.push(`  ${key}: ${trimmed};`)
  }
  return declarations
}

/**
 * Builds the CSS block(s) for one plugin theme id.
 *
 * Builtin blocks are keyed on BOTH data-theme-preset and data-theme, so the
 * plugin block must carry the same specificity (and it is injected later, so
 * it wins). A dual-variant theme gets two separate blocks with different
 * declarations; a legacy single-variant theme duplicates its declaration list
 * for dark and light so switching the mode keeps the plugin palette instead of
 * half-falling back to a builtin variant.
 */
export function buildThemeCss(
  themeId: string,
  variants: { dark?: Record<string, string>; light?: Record<string, string> }
): string {
  const dark = variants.dark ? collectThemeDeclarations(variants.dark) : null
  const light = variants.light ? collectThemeDeclarations(variants.light) : null
  if (dark && light) {
    return (
      `[data-theme-preset='${themeId}'][data-theme='dark'] {\n${dark.join('\n')}\n}\n` +
      `[data-theme-preset='${themeId}'][data-theme='light'] {\n${light.join('\n')}\n}`
    )
  }
  const shared = dark ?? light ?? []
  return (
    `[data-theme-preset='${themeId}'][data-theme='dark'],\n` +
    `[data-theme-preset='${themeId}'][data-theme='light'] {\n${shared.join('\n')}\n}`
  )
}

function upsertThemeStyleElement(pluginId: string, themeId: string, cssText: string): void {
  const existing = document.querySelector<HTMLStyleElement>(`style[data-mir-theme-id="${themeId}"]`)
  if (existing) {
    existing.setAttribute('data-mir-theme-plugin', pluginId)
    existing.textContent = cssText
    return
  }
  const style = document.createElement('style')
  style.setAttribute('data-mir-theme-id', themeId)
  style.setAttribute('data-mir-theme-plugin', pluginId)
  style.textContent = cssText
  document.head.appendChild(style)
}

function resolveThemeVariants(theme: LoadedPluginTheme): LoadedPluginThemeVariant[] {
  const variants: LoadedPluginThemeVariant[] = []
  const rawVariants = theme.variants
  if (rawVariants && typeof rawVariants === 'object') {
    for (const base of ['dark', 'light'] as const) {
      const variant = rawVariants[base]
      if (!variant || typeof variant !== 'object') continue
      variants.push({ ...variant, base })
    }
  }
  if (variants.length === 0) {
    // Legacy payload without `variants`: treat the compat fields as one variant.
    const base = theme.base === 'light' ? 'light' : 'dark'
    variants.push({
      base,
      preview: theme.preview,
      cssVars: theme.cssVars ?? {},
      ...(theme.monaco ? { monaco: theme.monaco } : {})
    })
  }
  return variants
}

export function registerPluginThemes(pluginId: string, themes: LoadedPluginTheme[]): void {
  if (!Array.isArray(themes) || themes.length === 0) return

  for (const theme of themes) {
    if (!theme || typeof theme.id !== 'string' || !SAFE_THEME_ID.test(theme.id)) {
      console.warn(`[themes] Skipping invalid theme id from plugin "${pluginId}":`, theme?.id)
      continue
    }
    if (BUILTIN_THEME_IDS.has(theme.id)) {
      console.warn(`[themes] Plugin "${pluginId}" tried to override builtin theme "${theme.id}"; skipped.`)
      continue
    }

    const variants = resolveThemeVariants(theme)
    const cssVariants: { dark?: Record<string, string>; light?: Record<string, string> } = {}
    for (const variant of variants) cssVariants[variant.base] = variant.cssVars ?? {}
    const cssText = buildThemeCss(theme.id, cssVariants)
    upsertThemeStyleElement(pluginId, theme.id, cssText)

    const presets: ThemePreset[] = variants.map((variant) => {
      const base: ThemeBase = variant.base === 'light' ? 'light' : 'dark'
      const themeData: Monaco.editor.IStandaloneThemeData = variant.monaco
        ? {
            base: variant.monaco.base,
            inherit: variant.monaco.inherit,
            rules: variant.monaco.rules,
            colors: variant.monaco.colors
          }
        : buildFallbackMonacoThemeData({ ...variant, base })

      return {
        id: theme.id,
        base,
        name: theme.name,
        ...(theme.nameZh ? { nameZh: theme.nameZh } : {}),
        ...(theme.description ? { description: theme.description } : {}),
        ...(theme.descriptionZh ? { descriptionZh: theme.descriptionZh } : {}),
        source: 'plugin',
        pluginId,
        preview: {
          bgPrimary: variant.preview.bgPrimary,
          bgSecondary: variant.preview.bgSecondary,
          bgSunken: variant.preview.bgSunken,
          border: variant.preview.border,
          accent: variant.preview.accent,
          text: variant.preview.text,
          syntax: variant.preview.syntax
        },
        themeData
      }
    })

    pluginThemes.set(theme.id, presets)
    for (const preset of presets) syncMonacoTheme(preset)
  }
}

export function unregisterPluginThemes(pluginId: string): void {
  const removedPresets: ThemePreset[] = []
  for (const [id, presets] of Array.from(pluginThemes.entries())) {
    const owned = presets.filter((p) => p.pluginId === pluginId)
    if (owned.length > 0) {
      removedPresets.push(...owned)
      pluginThemes.delete(id)
    }
  }

  document
    .querySelectorAll(`style[data-mir-theme-plugin="${CSS.escape(pluginId)}"]`)
    .forEach((el) => el.remove())

  if (removedPresets.length === 0) return

  try {
    const settingsStore = useSettingsStore()
    const currentId = settingsStore.settings.themePreset
    if (removedPresets.some((p) => p.id === currentId)) {
      // Keep the user's dark/light mode; only swap the family for the default.
      const currentBase = normalizeThemeBase(settingsStore.settings.theme)
      void settingsStore.update({ themePreset: defaultPresetForBase(currentBase) })
    }
  } catch {
    // Store may not be active in unit contexts
  }
}

export function getPluginThemesByPluginId(pluginId: string): ThemePreset[] {
  return Array.from(pluginThemes.values())
    .flat()
    .filter((p) => p.pluginId === pluginId)
}
