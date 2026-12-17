<script setup lang="ts">
import { onMounted, onUnmounted, provide, ref } from 'vue'
import CalendarPanel from '../components/Calendar/CalendarPanel.vue'
import Toast from '../components/common/Toast.vue'

const isMac = /Mac/i.test(navigator.platform)
const isFullscreen = ref(false)
const windowViewCommand = ref<{ view: 'schedule' | 'todos'; seq: number } | null>(null)
let commandSeq = 0

provide('calendarStandalone', true)
provide('openAppSettings', (tab?: string, section?: string) => {
  void window.electronAPI?.calendar?.openSettingsInMain({ tab, section })
})

let unsubFullscreen: (() => void) | null = null
let unsubViewChange: (() => void) | null = null

onMounted(async () => {
  if (isMac) {
    try {
      isFullscreen.value = await window.electronAPI.window.isFullScreen()
    } catch {
      // ignore
    }
    unsubFullscreen = window.electronAPI.window.onFullScreenChange((fs) => {
      isFullscreen.value = fs
    })
  }

  unsubViewChange = window.electronAPI.calendar.onWindowViewChange((view) => {
    windowViewCommand.value = { view, seq: ++commandSeq }
  })

  try {
    const initView = await window.electronAPI.calendar.getWindowInitView()
    if (initView) {
      windowViewCommand.value = { view: initView, seq: ++commandSeq }
    }
  } catch {
    // ignore
  }
})

onUnmounted(() => {
  unsubFullscreen?.()
  unsubViewChange?.()
})
</script>

<template>
  <div class="app-container calendar-standalone-root" :class="{ 'is-mac': isMac, 'is-fullscreen': isFullscreen }">
    <CalendarPanel :standalone="true" :window-view-command="windowViewCommand" />
    <Toast />
  </div>
</template>

<style scoped>
.calendar-standalone-root {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
  background: var(--bg-primary);
}
</style>
