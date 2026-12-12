<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown } from 'lucide-vue-next'
import type { CommandChannelMode } from '@shared/types'

const STATES: CommandChannelMode[] = ['auto', 'visibleOnly', 'backgroundOnly', 'askBackground']

const props = defineProps<{
  modelValue: CommandChannelMode
}>()

const emit = defineEmits<{
  'update:modelValue': [state: CommandChannelMode]
}>()

const { t } = useI18n()

const isOpen = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const menuStyle = ref<Record<string, string>>({})

const triggerLabel = computed(() => t(`ai.commandChannel.${props.modelValue}.label`))
const triggerTitle = computed(() => t(`ai.commandChannel.${props.modelValue}.desc`))

const placePanel = (
  trigger: HTMLElement,
  panel: HTMLElement,
  minWidth: number,
): Record<string, string> => {
  const rect = trigger.getBoundingClientRect()
  const panelHeight = panel.offsetHeight
  const spaceBelow = window.innerHeight - rect.bottom - 8
  const maxHeight = Math.max(160, Math.min(420, spaceBelow))
  const style: Record<string, string> = {
    top: `${rect.bottom + 4}px`,
    left: `${Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8))}px`,
    minWidth: `${Math.max(rect.width, minWidth)}px`,
    maxHeight: `${maxHeight}px`,
  }

  if (panelHeight > spaceBelow && rect.top > spaceBelow) {
    const above = Math.max(160, rect.top - 8)
    style.top = `${Math.max(8, rect.top - Math.min(panelHeight, above) - 4)}px`
    style.maxHeight = `${above}px`
  }
  return style
}

const updateMenuPosition = () => {
  const trigger = triggerRef.value
  const menu = menuRef.value
  if (!trigger || !menu) return
  menuStyle.value = placePanel(trigger, menu, 260)
}

const closeMenu = () => {
  isOpen.value = false
}

const openMenu = async () => {
  isOpen.value = true
  await nextTick()
  requestAnimationFrame(updateMenuPosition)
}

const toggleMenu = () => {
  if (isOpen.value) closeMenu()
  else void openMenu()
}

const selectState = (state: CommandChannelMode) => {
  if (state !== props.modelValue) {
    emit('update:modelValue', state)
  }
  closeMenu()
}

const handleDocumentClick = (event: MouseEvent) => {
  const target = event.target as Node
  if (isOpen.value) {
    if (!triggerRef.value?.contains(target) && !menuRef.value?.contains(target)) {
      closeMenu()
    }
  }
}

const handleDocumentKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return
  if (isOpen.value) {
    event.preventDefault()
    closeMenu()
  }
}

watch(isOpen, (open) => {
  if (open) {
    window.addEventListener('resize', updateMenuPosition)
    window.addEventListener('scroll', updateMenuPosition, true)
    return
  }
  window.removeEventListener('resize', updateMenuPosition)
  window.removeEventListener('scroll', updateMenuPosition, true)
})

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  document.addEventListener('keydown', handleDocumentKeydown)
})

onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick)
  document.removeEventListener('keydown', handleDocumentKeydown)
  window.removeEventListener('resize', updateMenuPosition)
  window.removeEventListener('scroll', updateMenuPosition, true)
})
</script>

<template>
  <div class="command-channel-select" :class="{ open: isOpen }">
    <button
      ref="triggerRef"
      type="button"
      class="command-channel-trigger"
      :class="`state-${modelValue}`"
      :title="triggerTitle"
      :aria-expanded="isOpen"
      aria-haspopup="listbox"
      :aria-label="t('ai.commandChannel.menuLabel')"
      @click.stop="toggleMenu"
    >
      <span class="command-channel-label">{{ triggerLabel }}</span>
      <ChevronDown :size="12" class="command-channel-chevron" />
    </button>

    <Teleport to="body">
      <div
        v-if="isOpen"
        ref="menuRef"
        class="command-channel-menu"
        :style="menuStyle"
        role="listbox"
        :aria-label="t('ai.commandChannel.menuLabel')"
        @click.stop
      >
        <p class="command-channel-intro">{{ t('ai.commandChannel.tipIntro') }}</p>
        <button
          v-for="state in STATES"
          :key="state"
          type="button"
          class="command-channel-item"
          :class="[`state-${state}`, { active: state === modelValue }]"
          role="option"
          :aria-selected="state === modelValue"
          @click="selectState(state)"
        >
          <Check v-if="state === modelValue" :size="14" class="command-channel-check" />
          <span v-else class="command-channel-check-placeholder" aria-hidden="true" />
          <span class="command-channel-item-text">
            <span class="command-channel-item-title">
              <span class="command-channel-item-label">{{ t(`ai.commandChannel.${state}.label`) }}</span>
              <span v-if="state === 'askBackground'" class="command-channel-recommended">{{ t('ai.askingRecommended') }}</span>
            </span>
            <span class="command-channel-item-desc">{{ t(`ai.commandChannel.${state}.desc`) }}</span>
          </span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.command-channel-select {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.command-channel-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  height: var(--workbench-header-select-height, 22px);
  padding: 2px 6px;
  font-size: var(--workbench-header-select-font-size, 12px);
  font-weight: 500;
  font-family: inherit;
  line-height: 1;
  color: var(--text-secondary);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  cursor: pointer;
  outline: none;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}

.command-channel-trigger:hover,
.command-channel-select.open .command-channel-trigger {
  color: var(--text-primary);
  background: var(--bg-surface);
}

.command-channel-trigger.state-backgroundOnly {
  color: var(--brand-alert);
}

.command-channel-label {
  min-width: 0;
}

.command-channel-chevron {
  flex-shrink: 0;
  opacity: 0.7;
  transition: transform 0.15s ease;
}

.command-channel-select.open .command-channel-chevron {
  transform: rotate(180deg);
}
</style>

<style>
.command-channel-menu {
  position: fixed;
  z-index: 10000;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 4px;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}

.command-channel-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  font-family: inherit;
  text-align: left;
  color: var(--text-primary);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
}

.command-channel-item:hover {
  background: var(--bg-surface);
}

.command-channel-item.active {
  background: color-mix(in srgb, var(--accent-primary) 14%, transparent);
}

.command-channel-item.active.state-visibleOnly {
  background: color-mix(in srgb, var(--brand-vital) 14%, transparent);
}

.command-channel-item.active.state-backgroundOnly {
  background: color-mix(in srgb, var(--brand-alert) 14%, transparent);
}

.command-channel-check,
.command-channel-check-placeholder {
  flex-shrink: 0;
  width: 14px;
  margin-top: 2px;
}

.command-channel-item.active .command-channel-check {
  color: var(--accent-primary);
}

.command-channel-item.active.state-visibleOnly .command-channel-check {
  color: var(--brand-vital);
}

.command-channel-item.active.state-backgroundOnly .command-channel-check {
  color: var(--brand-alert);
}

.command-channel-item-text {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.command-channel-item-title {
  display: flex;
  align-items: center;
  gap: 6px;
}

.command-channel-item-label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
}

.command-channel-recommended {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  color: var(--accent-primary);
}

.command-channel-item-desc {
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-secondary);
  white-space: normal;
}

.command-channel-intro {
  margin: 0;
  padding: 8px 10px 6px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-secondary);
}
</style>
