<script setup lang="ts">
import { computed } from 'vue'
import { I18nT, useI18n } from 'vue-i18n'
import { ChevronRight } from 'lucide-vue-next'
import { ASSIGNED_BY_PRESENTATION } from '../utils/assigned-by-presentation'
import { resolveAssistantName } from '../utils/assistant-name'

/** 当天联络派出的任务收成的一行；点开后各条列在下面 */
const props = defineProps<{
  count: number
  running: number
  expanded: boolean
  /** 用户正在看的那条收在里面：由这一行替它标出「你在这儿」 */
  isActive?: boolean
}>()

const emit = defineEmits<{ toggle: [] }>()

const { t } = useI18n()

const name = computed(() => resolveAssistantName())

const hint = computed(() => props.running > 0
  ? t('welcome.conversations.dispatchedGroupHintRunning', { name: name.value, n: props.count, running: props.running })
  : t('welcome.conversations.dispatchedGroupHint', { name: name.value, n: props.count }))
</script>

<template>
  <button
    type="button"
    class="dispatched-row"
    :class="{ 'is-active': isActive }"
    :aria-current="isActive || undefined"
    :aria-expanded="expanded"
    :aria-label="hint"
    :title="hint"
    @click="emit('toggle')"
  >
    <span class="dispatched-chevron" :class="{ 'is-open': expanded }">
      <ChevronRight :size="12" />
    </span>
    <component :is="ASSIGNED_BY_PRESENTATION.companion.icon" class="dispatched-icon" :size="11" :stroke-width="2" />
    <I18nT keypath="welcome.conversations.dispatchedGroup" tag="span" scope="global" class="dispatched-label">
      <template #name><span class="dispatched-name">{{ name }}</span></template>
    </I18nT>
    <span class="dispatched-count">{{ count }}</span>
    <span v-if="running > 0" class="dispatched-running">{{ t('welcome.conversations.dispatchedGroupRunning', { n: running }) }}</span>
  </button>
</template>

<style scoped>
/* 尺寸与对话行对齐：左侧 20px 槽位放箭头，右侧状态落在时间那一列 */
.dispatched-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  height: 28px;
  padding: 0 6px 0 0;
  box-sizing: border-box;
  font-family: inherit;
  text-align: left;
  color: var(--text-muted);
  background: transparent;
  border: none;
  border-radius: 5px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.dispatched-row:hover {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--bg-surface) 75%, transparent);
}

/* 与对话行同一条竖条：正在看的那条收在里面 */
.dispatched-row.is-active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  width: 2px;
  height: 14px;
  transform: translateY(-50%);
  border-radius: 1px;
  background: var(--accent-primary);
}

.dispatched-row.is-active .dispatched-label {
  color: var(--text-primary);
}

.dispatched-row:focus-visible {
  outline: 1px solid var(--accent-primary);
  outline-offset: -1px;
}

.dispatched-chevron {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  margin-right: -4px;
  opacity: 0.7;
  transition: transform 0.15s ease;
}

.dispatched-chevron.is-open {
  transform: rotate(90deg);
}

.dispatched-icon {
  flex-shrink: 0;
  opacity: 0.75;
}

/* 名字是用户起的，长了只截名字，「派出的任务」始终看得全；pre 保住英文里名字前的空格 */
.dispatched-label {
  display: flex;
  min-width: 0;
  font-size: 12.5px;
  line-height: 1.2;
  white-space: pre;
}

.dispatched-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dispatched-count,
.dispatched-running {
  flex-shrink: 0;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.dispatched-running {
  margin-left: auto;
  color: var(--accent-primary);
}

@media (prefers-reduced-motion: reduce) {
  .dispatched-chevron { transition: none; }
}
</style>
