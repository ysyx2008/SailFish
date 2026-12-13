<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTerminalStore } from '../stores/terminal'

const { t } = useI18n()
const terminalStore = useTerminalStore()
const branch = ref<string | null>(null)
const manualDock = ref<'top' | 'bottom' | null>(null)

// 日程等带居中顶栏控件的全屏工作台打开时，默认自动避让到底部居中
const effectiveDock = computed<'top' | 'bottom'>(() => {
  if (manualDock.value) return manualDock.value
  return terminalStore.calendarActive ? 'bottom' : 'top'
})

watch(() => terminalStore.calendarActive, () => {
  manualDock.value = null
})

function toggleDock() {
  manualDock.value = effectiveDock.value === 'top' ? 'bottom' : 'top'
}

onMounted(async () => {
  const lane = await window.electronAPI?.app?.getReviewLane?.()
  branch.value = lane?.branch ?? null
})
</script>

<template>
  <button
    v-if="branch"
    type="button"
    class="review-lane-badge"
    :class="{ 'is-bottom': effectiveDock === 'bottom' }"
    :title="t('app.reviewLaneTip')"
    @click="toggleDock"
  >
    {{ t('app.reviewLane', { branch }) }}
  </button>
</template>

<style scoped>
.review-lane-badge {
  position: fixed;
  top: 6px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10001;
  max-width: 50vw;
  padding: 3px 12px;
  border: none;
  border-radius: 999px;
  background: #f59e0b;
  color: #1f1300;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  cursor: pointer;
  -webkit-app-region: no-drag;
  user-select: none;
}

.review-lane-badge.is-bottom {
  top: auto;
  bottom: 10px;
}
</style>
