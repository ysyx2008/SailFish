<script setup lang="ts">
import { computed } from 'vue'
import { I18nT, useI18n } from 'vue-i18n'
import type { TaskReceiptEvent } from '@shared/types'

/** 后台任务有了什么结果的一行：状态点加一句人话，任务名点了直接去那场对话。几件一起到时只写第一件的名字 */
const props = defineProps<{ events: TaskReceiptEvent[] }>()

const emit = defineEmits<{ 'open-task': [event: TaskReceiptEvent] }>()

const { t } = useI18n()

/** 几件一起到时，状态点取最需要留意的那件 */
const TONE_ORDER = ['failed', 'confirm', 'asking', 'aborted', 'completed'] as const
const first = computed(() => props.events[0])
const tone = computed(() => TONE_ORDER.find(status => props.events.some(e => e.status === status)) ?? 'completed')
const keypath = computed(() => {
  const key = props.events.length === 1
    ? (tone.value === 'aborted' && first.value.abortSource === 'user' ? 'abortedByUser' : tone.value)
    : tone.value === 'completed' ? 'manyCompleted' : 'many'
  return `ai.processFold.receiptEvent.${key}`
})
</script>

<template>
  <span class="task-receipt">
    <span class="task-receipt__status" :class="`is-${tone}`" aria-hidden="true"></span>
    <I18nT :keypath="keypath" tag="span" scope="global" class="task-receipt__label">
      <template #title>
        <!-- 可能落在一整行可点的折叠行里，不能再套 button -->
        <span
          class="task-receipt__task"
          role="link"
          tabindex="0"
          :title="t('ai.processFold.receiptEvent.openTask')"
          @click.stop="emit('open-task', first)"
          @keydown.enter.stop.prevent="emit('open-task', first)"
          @keydown.space.stop.prevent="emit('open-task', first)"
        >{{ first.title }}</span>
      </template>
      <template #n>{{ events.length }}</template>
    </I18nT>
  </span>
</template>

<style scoped>
.task-receipt {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

/* 名字长了只截名字，后面的「失败了」「等你确认」始终看得见；pre 保住英文里名字前后的空格 */
.task-receipt__label {
  display: flex;
  min-width: 0;
  white-space: pre;
}

/* 平时只比旁边的字略重，放上去才显出是链接 */
.task-receipt__task {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-primary);
  cursor: pointer;
}

.task-receipt__task:hover,
.task-receipt__task:focus-visible {
  color: var(--accent-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
  outline: none;
}

/* 完成 / 失败 / 要你拿主意 / 被停 */
.task-receipt__status {
  flex-shrink: 0;
  align-self: center;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-muted);
}

.task-receipt__status.is-completed { background: var(--brand-vital); }
.task-receipt__status.is-failed { background: var(--color-error); }
.task-receipt__status.is-confirm,
.task-receipt__status.is-asking { background: var(--color-warning); }
</style>
