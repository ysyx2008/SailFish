<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CalendarClock, Check, Sparkles, Trash2 } from 'lucide-vue-next'
import type { TodoItem } from '@sailfish/shared-types'

export type TodoRowVariant = 'overdue' | 'due-soon' | 'normal' | 'done'

const props = defineProps<{
  item: TodoItem
  variant: TodoRowVariant
  selected: boolean
  busy: boolean
  attention: string
  dueProgressRatio?: number | null
  dueProgressVars?: Record<string, string>
  priorityLabel?: string
  dueShortLabel?: string
  statusLabel?: string
  timeLabel: string
  dispatching?: boolean
}>()

const emit = defineEmits<{
  select: [item: TodoItem]
  complete: [item: TodoItem, ev: Event]
  delete: [item: TodoItem, ev: Event]
  handle: [item: TodoItem, ev: Event]
  pointerMove: [item: TodoItem, ev: MouseEvent]
  pointerLeave: []
  contextMenu: [item: TodoItem, ev: MouseEvent]
}>()

const { t } = useI18n()

const isDone = computed(() => props.variant === 'done')

const hasScheduled = computed(
  () => !isDone.value && (props.item.journal ?? []).some(j => j.kind === 'scheduled' && j.start)
)

const visibleTags = computed(() => (isDone.value ? [] : (props.item.tags ?? []).slice(0, 2)))
const extraTagCount = computed(() =>
  isDone.value ? 0 : Math.max(0, (props.item.tags?.length ?? 0) - 2)
)

const dueChipClass = computed(() => {
  if (props.variant === 'overdue') return 'due-overdue'
  if (props.variant === 'due-soon') return 'due'
  return ''
})

function onKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault()
    emit('select', props.item)
  }
}
</script>

<template>
  <li
    class="todo-row"
    :class="{
      overdue: variant === 'overdue',
      'due-soon': variant === 'due-soon',
      done: isDone,
      selected,
      busy,
      'has-due-progress': !isDone && dueProgressRatio != null,
      'full-due-progress': !isDone && (dueProgressRatio ?? 0) >= 0.995,
    }"
    :style="!isDone ? dueProgressVars : undefined"
    role="button"
    tabindex="0"
    @click="emit('select', item)"
    @keydown="onKeydown"
    @mousemove="emit('pointerMove', item, $event)"
    @mouseleave="emit('pointerLeave')"
    @contextmenu.prevent="emit('contextMenu', item, $event)"
  >
    <button
      type="button"
      class="check-btn"
      :class="{ checked: isDone }"
      :disabled="busy"
      :title="isDone ? t('todoPanel.reopen') : t('todoPanel.complete')"
      @click="emit('complete', item, $event)"
    >
      <Check :size="12" :stroke-width="2.5" />
    </button>

    <div class="todo-row-main">
      <span
        class="todo-item-title"
        :data-attention="!isDone ? attention : undefined"
      >{{ item.title }}</span>

      <template v-if="!isDone">
        <span
          v-for="tag in visibleTags"
          :key="tag"
          class="meta-chip tag"
        >{{ tag }}</span>
        <span v-if="extraTagCount > 0" class="meta-chip tag">+{{ extraTagCount }}</span>
        <span
          v-if="hasScheduled"
          class="meta-icon"
          :title="t('todoPanel.journal.scheduled')"
          :aria-label="t('todoPanel.journal.scheduled')"
        >
          <CalendarClock :size="12" />
        </span>
        <span
          v-if="priorityLabel"
          class="meta-chip priority"
          :data-p="item.priority"
        >{{ priorityLabel }}</span>
        <span
          v-if="dueShortLabel"
          class="meta-chip"
          :class="dueChipClass"
        >{{ dueShortLabel }}</span>
      </template>

      <span v-else-if="statusLabel" class="meta-chip">{{ statusLabel }}</span>

      <span class="meta-time">{{ timeLabel }}</span>
    </div>

    <div class="todo-actions" @click.stop>
      <button
        v-if="!isDone"
        type="button"
        class="action-btn accent"
        :disabled="busy || dispatching"
        :title="t('todoPanel.menu.handle')"
        :aria-label="t('todoPanel.menu.handle')"
        @click="emit('handle', item, $event)"
      >
        <Sparkles :size="13" />
      </button>
      <button
        type="button"
        class="action-btn danger"
        :disabled="busy"
        :title="t('todoPanel.delete')"
        :aria-label="t('todoPanel.delete')"
        @click="emit('delete', item, $event)"
      >
        <Trash2 :size="13" />
      </button>
    </div>
  </li>
</template>

<style scoped>
.todo-row:first-child {
  border-top-left-radius: 8px;
  border-top-right-radius: 8px;
}
.todo-row:last-child {
  border-bottom-left-radius: 8px;
  border-bottom-right-radius: 8px;
}
.todo-row:only-child {
  border-radius: 8px;
}

.todo-row {
  position: relative;
  z-index: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 6px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--border-color) 70%, transparent);
  cursor: pointer;
  transition: background-color 0.12s ease;
  outline: none;
  isolation: isolate;
}
.todo-row:focus,
.todo-row:focus-visible {
  outline: none;
}
.todo-row:last-child {
  border-bottom: none;
}
.todo-row:hover {
  z-index: 5;
  background: color-mix(in srgb, var(--text-primary) 3.5%, transparent);
}
.todo-row.selected {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
}
.todo-row > * {
  position: relative;
  z-index: 1;
}
.todo-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.todo-row.selected::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 2px;
  background: var(--accent-primary);
  pointer-events: none;
  z-index: 2;
}
.todo-row.has-due-progress::before {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: auto;
  width: var(--due-progress, 0%);
  background: var(--due-progress-color);
  pointer-events: none;
  z-index: 0;
  border-radius: 0;
}
.todo-row:first-child.has-due-progress::before {
  border-top-right-radius: 8px;
}
.todo-row:first-child.has-due-progress.full-due-progress::before {
  border-top-left-radius: 8px;
}
.todo-row:last-child.has-due-progress::before {
  border-bottom-right-radius: 8px;
}
.todo-row:last-child.has-due-progress.full-due-progress::before {
  border-bottom-left-radius: 8px;
}
.todo-row:only-child.has-due-progress::before {
  border-top-right-radius: 8px;
  border-bottom-right-radius: 8px;
}
.todo-row:only-child.has-due-progress.full-due-progress::before {
  border-radius: 8px;
}
.todo-row.overdue.selected,
.todo-row.has-due-progress.selected {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
}
.todo-row.busy {
  opacity: 0.5;
  pointer-events: none;
}
.todo-row.done .todo-item-title {
  text-decoration: line-through;
  color: var(--text-muted);
}

.check-btn {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  border: 1.5px solid color-mix(in srgb, var(--border-color) 70%, var(--text-muted));
  background: transparent;
  color: transparent;
  cursor: pointer;
}
.check-btn:hover {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}
.check-btn.checked {
  border-color: color-mix(in srgb, var(--text-muted) 55%, transparent);
  background: color-mix(in srgb, var(--text-muted) 22%, transparent);
  color: var(--text-muted);
}

.todo-item-title {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-label, 13px);
  line-height: 1.3;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.todo-item-title[data-attention='critical'],
.todo-item-title[data-attention='strong'] {
  color: var(--brand-alert);
  font-weight: 600;
}
.todo-item-title[data-attention='medium'] {
  color: var(--accent-warning);
  font-weight: 600;
}
.todo-item-title[data-attention='mild'] {
  color: color-mix(in srgb, var(--text-primary) 45%, var(--accent-warning));
}
.todo-item-title[data-attention='faint'] {
  color: var(--text-muted);
}
.todo-item-title[data-attention='default'] {
  color: var(--text-primary);
}

.meta-chip {
  flex-shrink: 0;
  height: 18px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  line-height: 18px;
  color: var(--text-muted);
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}
.meta-chip.tag {
  max-width: 72px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.meta-chip.due,
.meta-chip.due-overdue {
  color: var(--brand-alert);
  background: color-mix(in srgb, var(--brand-alert) 14%, transparent);
}
.meta-chip.priority[data-p='urgent'] {
  color: var(--brand-alert);
  background: color-mix(in srgb, var(--brand-alert) 14%, transparent);
}
.meta-chip.priority[data-p='high'] {
  color: var(--accent-warning);
  background: color-mix(in srgb, var(--accent-warning) 14%, transparent);
}
.meta-chip.priority[data-p='low'] {
  color: var(--text-muted);
}

.meta-icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  color: var(--text-muted);
}

.meta-time {
  flex-shrink: 0;
  font-size: var(--fs-meta, 11px);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
  min-width: 3.2em;
  text-align: right;
}

.todo-actions {
  display: flex;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.12s ease;
}
.todo-row:hover .todo-actions,
.todo-row:focus-within .todo-actions,
.todo-row.selected .todo-actions {
  opacity: 1;
}

.action-btn {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.action-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-secondary);
}
.action-btn.accent:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
  color: var(--accent-primary);
}
.action-btn.danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--brand-alert) 12%, transparent);
  color: var(--brand-alert);
}
.action-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

@media (max-width: 900px) {
  .todo-actions {
    opacity: 1;
  }
}
</style>
