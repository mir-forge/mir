<template>
  <SettingsShell :mode="mode" @close="emit('close')" />
</template>

<script setup lang="ts">
import SettingsShell from './settings/SettingsShell.vue'

/**
 * Thin wrapper: the redesigned settings workspace lives in SettingsShell.
 *
 * The old `plugin-manager` overlay mode is gone — the plugin manager is now the
 * `extensions.plugins` / `extensions.userscripts` routes inside SettingsShell —
 * so this component only forwards `mode` + `close`.
 *
 * mode:
 *   - 'overlay'（默认）：全屏模态浮层（旧的弹窗形态）。
 *   - 'workspace'：占用中间主区（App.vue 把它挂在 .center-pane 里，absolute inset:0）。
 */
withDefaults(defineProps<{ mode?: 'overlay' | 'workspace' }>(), { mode: 'overlay' })

const emit = defineEmits<{ close: [] }>()
</script>
