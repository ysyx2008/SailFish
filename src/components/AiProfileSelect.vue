<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown, ChevronRight, RotateCcw } from 'lucide-vue-next'
import { type AiProfile, type ThinkingMode } from '@shared/types'

const THINKING_TOGGLE_MODES: readonly ThinkingMode[] = ['default', 'off', 'on']
const THINKING_EFFORT_MODES: readonly ThinkingMode[] = ['low', 'medium', 'high', 'xhigh']

const props = withDefaults(
  defineProps<{
    profiles: AiProfile[]
    modelValue: string
    /** 当前会话对当前模型的临时思考模式覆盖；undefined 表示跟随模型配置 */
    thinkingMode?: ThinkingMode
    /** 是否在模型下拉里开启思考模式二级子菜单 */
    enableThinkingMenu?: boolean
    disabled?: boolean
    /** 嵌入 composer 底栏的紧凑样式 */
    compact?: boolean
    /** 欢迎页 composer 样式 */
    embedded?: boolean
  }>(),
  {
    thinkingMode: undefined,
    enableThinkingMenu: false,
    disabled: false,
    compact: false,
    embedded: false,
  }
)

const emit = defineEmits<{
  'update:modelValue': [profileId: string]
  'update:thinkingMode': [mode: ThinkingMode | undefined]
  'select-with-thinking': [payload: { profileId: string; thinkingMode: ThinkingMode | undefined }]
}>()

const { t } = useI18n()

const isOpen = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const submenuRef = ref<HTMLDivElement | null>(null)
const activeItemRef = ref<HTMLDivElement | null>(null)
const itemRefs = new Map<string, HTMLDivElement>()
const menuStyle = ref<Record<string, string>>({})
const submenuStyle = ref<Record<string, string>>({})
const openUpward = ref(true)
const submenuProfileId = ref<string | null>(null)
const visionTooltipStyle = ref<Record<string, string> | null>(null)
let submenuCloseTimer: ReturnType<typeof setTimeout> | null = null

const showVisionTooltip = (event: MouseEvent) => {
  const target = event.currentTarget as HTMLElement | null
  if (!target) return
  const rect = target.getBoundingClientRect()
  const showBelow = rect.top < 40
  visionTooltipStyle.value = {
    left: `${Math.round(rect.left + rect.width / 2)}px`,
    top: `${Math.round(showBelow ? rect.bottom + 6 : rect.top - 6)}px`,
    transform: showBelow ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
  }
}

const hideVisionTooltip = () => {
  visionTooltipStyle.value = null
}

const activeProfile = computed(
  () => props.profiles.find(p => p.id === props.modelValue) ?? props.profiles[0] ?? null
)

const submenuProfile = computed(
  () => (submenuProfileId.value ? props.profiles.find(p => p.id === submenuProfileId.value) ?? null : null)
)

const getEffectiveThinkingMode = (profile: AiProfile): ThinkingMode => {
  if (profile.id === props.modelValue && props.thinkingMode !== undefined) {
    return props.thinkingMode
  }
  return profile.thinkingMode ?? 'default'
}

const isThinkingOverridden = (profile: AiProfile): boolean =>
  profile.id === props.modelValue && props.thinkingMode !== undefined

const activeEffectiveThinkingMode = computed<ThinkingMode>(() => {
  if (!activeProfile.value) return 'default'
  return getEffectiveThinkingMode(activeProfile.value)
})

const thinkingShortLabel = (mode: ThinkingMode): string => {
  if (mode === 'default') return t('ai.thinkingMode.defaultShort')
  return t(`ai.thinkingMode.${mode}`)
}

const thinkingOptionLabel = (mode: ThinkingMode): string => t(`ai.thinkingMode.${mode}`)

const formatProfileLabel = (profile: AiProfile): string => `${profile.name} (${profile.model})`
const visionHint = computed(() => t('aiSettings.supportsVision'))

const triggerLabel = computed(() => {
  if (!activeProfile.value) return t('ai.switchModel')
  if (props.embedded) return activeProfile.value.name
  return formatProfileLabel(activeProfile.value)
})

const triggerEffortBadge = computed(() => {
  if (!props.enableThinkingMenu || !activeProfile.value) return ''
  const mode = activeEffectiveThinkingMode.value
  return mode === 'default' ? '' : thinkingShortLabel(mode)
})

const triggerTitle = computed(() => {
  const profile = activeProfile.value
  if (!profile) return t('ai.switchModel')
  const parts = [formatProfileLabel(profile)]
  if (profile.modelType === 'vision') parts.push(visionHint.value)
  if (triggerEffortBadge.value) {
    parts.push(`${t('ai.thinkingMode.sectionLabel')}: ${triggerEffortBadge.value}`)
  }
  return parts.join(' · ')
})

const clearSubmenuTimer = () => {
  if (submenuCloseTimer !== null) {
    clearTimeout(submenuCloseTimer)
    submenuCloseTimer = null
  }
}

const updateSubmenuPosition = () => {
  if (!submenuProfileId.value) return
  const menu = menuRef.value
  const submenu = submenuRef.value
  const row = itemRefs.get(submenuProfileId.value)
  if (!menu || !submenu || !row) return

  const menuRect = menu.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()
  const subWidth = Math.max(submenu.offsetWidth, 180)
  const subHeight = submenu.offsetHeight

  const spaceRight = window.innerWidth - menuRect.right - 8
  const spaceLeft = menuRect.left - 8
  const left =
    spaceRight >= subWidth + 6 || spaceRight >= spaceLeft
      ? Math.min(window.innerWidth - subWidth - 8, menuRect.right + 6)
      : Math.max(8, menuRect.left - subWidth - 6)

  const maxHeight = Math.min(340, window.innerHeight - 16)
  const effectiveHeight = Math.min(subHeight, maxHeight)
  const top = Math.max(8, Math.min(rowRect.top - 4, window.innerHeight - effectiveHeight - 8))

  submenuStyle.value = {
    top: `${top}px`,
    left: `${left}px`,
    minWidth: '180px',
    maxHeight: `${maxHeight}px`,
  }
}

const updateMenuPosition = () => {
  hideVisionTooltip()
  const trigger = triggerRef.value
  const menu = menuRef.value
  if (!trigger || !menu) return

  const rect = trigger.getBoundingClientRect()
  const menuHeight = menu.offsetHeight
  const spaceBelow = window.innerHeight - rect.bottom - 8
  const spaceAbove = rect.top - 8
  const shouldOpenUp = spaceBelow < menuHeight && spaceAbove > spaceBelow
  openUpward.value = shouldOpenUp

  const maxHeight = Math.max(120, Math.min(320, shouldOpenUp ? spaceAbove : spaceBelow))
  const top = shouldOpenUp
    ? Math.max(8, rect.top - Math.min(menuHeight, maxHeight) - 4)
    : rect.bottom + 4

  menuStyle.value = {
    top: `${top}px`,
    left: `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`,
    minWidth: `${Math.max(rect.width, props.enableThinkingMenu ? 260 : 220)}px`,
    maxHeight: `${maxHeight}px`,
  }
  if (submenuProfileId.value) {
    updateSubmenuPosition()
  }
}

const scrollActiveIntoView = () => {
  activeItemRef.value?.scrollIntoView({ block: 'nearest' })
}

const bindItemRef = (el: unknown, profileId: string) => {
  if (el instanceof HTMLDivElement) {
    itemRefs.set(profileId, el)
    if (profileId === props.modelValue) {
      activeItemRef.value = el
    }
  } else {
    itemRefs.delete(profileId)
  }
}

const openSubmenuFor = async (profileId: string) => {
  if (!props.enableThinkingMenu) return
  clearSubmenuTimer()
  submenuProfileId.value = profileId
  await nextTick()
  requestAnimationFrame(updateSubmenuPosition)
}

const scheduleCloseSubmenu = () => {
  clearSubmenuTimer()
  submenuCloseTimer = setTimeout(() => {
    submenuProfileId.value = null
  }, 150)
}

const openMenu = async () => {
  if (props.disabled || props.profiles.length === 0) return
  isOpen.value = true
  submenuProfileId.value = null
  await nextTick()
  requestAnimationFrame(() => {
    updateMenuPosition()
    scrollActiveIntoView()
  })
}

const closeMenu = () => {
  clearSubmenuTimer()
  hideVisionTooltip()
  submenuProfileId.value = null
  isOpen.value = false
}

const toggleMenu = () => {
  if (isOpen.value) closeMenu()
  else void openMenu()
}

const selectProfile = (profileId: string) => {
  if (props.disabled) return
  if (profileId !== props.modelValue) {
    emit('update:modelValue', profileId)
  }
  closeMenu()
}

const selectThinkingMode = (profile: AiProfile, mode: ThinkingMode) => {
  if (props.disabled) return
  const profileDefault: ThinkingMode = profile.thinkingMode ?? 'default'
  const nextOverride: ThinkingMode | undefined = mode === profileDefault ? undefined : mode
  if (profile.id !== props.modelValue) {
    emit('update:modelValue', profile.id)
  }
  emit('update:thinkingMode', nextOverride)
  emit('select-with-thinking', { profileId: profile.id, thinkingMode: nextOverride })
  closeMenu()
}

const resetThinkingMode = (profile: AiProfile) => {
  if (props.disabled) return
  emit('select-with-thinking', { profileId: profile.id, thinkingMode: undefined })
  emit('update:thinkingMode', undefined)
}

watch(() => props.disabled, (disabled) => {
  if (disabled) closeMenu()
})

const handleDocumentOutside = (event: MouseEvent) => {
  if (!isOpen.value) return
  const target = event.target as Node | null
  if (
    target &&
    (triggerRef.value?.contains(target) ||
      menuRef.value?.contains(target) ||
      submenuRef.value?.contains(target))
  ) {
    return
  }
  closeMenu()
}

const handleDocumentKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && isOpen.value) {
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
  document.addEventListener('mousedown', handleDocumentOutside, true)
  document.addEventListener('click', handleDocumentOutside, true)
  document.addEventListener('keydown', handleDocumentKeydown)
})

onUnmounted(() => {
  clearSubmenuTimer()
  hideVisionTooltip()
  document.removeEventListener('mousedown', handleDocumentOutside, true)
  document.removeEventListener('click', handleDocumentOutside, true)
  document.removeEventListener('keydown', handleDocumentKeydown)
  window.removeEventListener('resize', updateMenuPosition)
  window.removeEventListener('scroll', updateMenuPosition, true)
})
</script>

<template>
  <div
    class="ai-profile-select"
    :class="{ compact, embedded, open: isOpen, disabled }"
  >
    <button
      ref="triggerRef"
      type="button"
      class="ai-profile-select-trigger"
      :disabled="disabled || profiles.length === 0"
      :title="triggerTitle"
      :aria-expanded="isOpen"
      aria-haspopup="listbox"
      @click.stop="toggleMenu"
    >
      <span class="ai-profile-select-label">{{ triggerLabel }}</span>
      <span
        v-if="!embedded && activeProfile?.modelType === 'vision'"
        class="ai-profile-select-vision"
        aria-hidden="true"
      >
        <svg
          class="ai-profile-select-vision-svg"
          width="15"
          height="13"
          viewBox="0 0 18 15"
          fill="none"
        >
          <rect class="vision-pic-sky" x="0.75" y="0.75" width="16.5" height="13.5" rx="3" />
          <circle class="vision-pic-sun" cx="13.1" cy="4.5" r="1.7" />
          <path class="vision-pic-hill-back" d="M1.4 13.7L6.5 7.2C6.9 6.7 7.65 6.7 8.05 7.2L12.7 13.7H1.4Z" />
          <path class="vision-pic-hill-front" d="M8.8 13.7L12.05 9.4C12.4 8.95 13.05 8.95 13.4 9.4L16.6 13.7H8.8Z" />
          <rect class="vision-pic-frame" x="0.75" y="0.75" width="16.5" height="13.5" rx="3" />
        </svg>
      </span>
      <span v-if="triggerEffortBadge" class="ai-profile-select-effort">{{ triggerEffortBadge }}</span>
      <ChevronDown :size="compact || embedded ? 12 : 14" class="ai-profile-select-chevron" />
    </button>

    <Teleport to="body">
      <div
        v-if="isOpen"
        ref="menuRef"
        class="ai-profile-select-menu"
        :class="{ upward: openUpward }"
        :style="menuStyle"
        role="listbox"
        :aria-label="t('ai.switchModel')"
        @click.stop
        @mouseleave="scheduleCloseSubmenu"
      >
        <div
          v-for="profile in profiles"
          :key="profile.id"
          :ref="(el) => bindItemRef(el, profile.id)"
          class="ai-profile-select-item"
          :class="{
            active: profile.id === modelValue,
            'submenu-open': submenuProfileId === profile.id,
          }"
          role="option"
          :aria-selected="profile.id === modelValue"
          :aria-description="profile.modelType === 'vision' ? visionHint : undefined"
          @click="selectProfile(profile.id)"
          @mouseenter="enableThinkingMenu ? openSubmenuFor(profile.id) : undefined"
        >
          <Check v-if="profile.id === modelValue" :size="14" class="ai-profile-select-check" />
          <span v-else class="ai-profile-select-check-placeholder" aria-hidden="true" />
          <span class="ai-profile-select-item-main">
            <span class="ai-profile-select-item-label">{{ formatProfileLabel(profile) }}</span>
            <span
              v-if="profile.modelType === 'vision'"
              class="ai-profile-select-vision"
              aria-hidden="true"
              @mouseenter="showVisionTooltip"
              @mouseleave="hideVisionTooltip"
            >
              <svg
                class="ai-profile-select-vision-svg"
                width="17"
                height="14"
                viewBox="0 0 18 15"
                fill="none"
              >
                <rect class="vision-pic-sky" x="0.75" y="0.75" width="16.5" height="13.5" rx="3" />
                <circle class="vision-pic-sun" cx="13.1" cy="4.5" r="1.7" />
                <path class="vision-pic-hill-back" d="M1.4 13.7L6.5 7.2C6.9 6.7 7.65 6.7 8.05 7.2L12.7 13.7H1.4Z" />
                <path class="vision-pic-hill-front" d="M8.8 13.7L12.05 9.4C12.4 8.95 13.05 8.95 13.4 9.4L16.6 13.7H8.8Z" />
                <rect class="vision-pic-frame" x="0.75" y="0.75" width="16.5" height="13.5" rx="3" />
              </svg>
            </span>
            <span
              v-if="enableThinkingMenu && getEffectiveThinkingMode(profile) !== 'default'"
              class="ai-profile-select-item-effort"
            >
              {{ thinkingShortLabel(getEffectiveThinkingMode(profile)) }}
            </span>
          </span>
          <span v-if="enableThinkingMenu" class="ai-profile-select-item-actions" @click.stop>
            <button
              v-if="isThinkingOverridden(profile)"
              type="button"
              class="ai-profile-select-reset-btn"
              :title="t('ai.thinkingMode.resetToDefault')"
              @click.stop="resetThinkingMode(profile)"
            >
              <RotateCcw :size="12" />
            </button>
            <button
              type="button"
              class="ai-profile-select-edit-btn"
              :aria-expanded="submenuProfileId === profile.id"
              @click.stop="openSubmenuFor(profile.id)"
            >
              <span>{{ t('ai.thinkingMode.edit') }}</span>
              <ChevronRight :size="12" />
            </button>
          </span>
        </div>
      </div>

      <div
        v-if="isOpen && enableThinkingMenu && submenuProfile"
        ref="submenuRef"
        class="ai-profile-select-submenu"
        :style="submenuStyle"
        role="menu"
        :aria-label="t('ai.thinkingMode.sectionLabel')"
        @click.stop
        @mouseenter="clearSubmenuTimer"
        @mouseleave="scheduleCloseSubmenu"
      >
        <div class="ai-profile-select-submenu-header">
          {{ t('ai.thinkingMode.groupToggle') }}
        </div>
        <button
          v-for="mode in THINKING_TOGGLE_MODES"
          :key="mode"
          type="button"
          class="ai-profile-select-submenu-item"
          :class="{ active: getEffectiveThinkingMode(submenuProfile) === mode }"
          role="menuitemradio"
          :aria-checked="getEffectiveThinkingMode(submenuProfile) === mode"
          @click="selectThinkingMode(submenuProfile, mode)"
        >
          <span class="ai-profile-select-submenu-label">{{ thinkingOptionLabel(mode) }}</span>
          <Check
            v-if="getEffectiveThinkingMode(submenuProfile) === mode"
            :size="14"
            class="ai-profile-select-submenu-check"
          />
        </button>
        <div class="ai-profile-select-submenu-divider" role="separator" />
        <div class="ai-profile-select-submenu-header">
          {{ t('ai.thinkingMode.groupEffort') }}
        </div>
        <button
          v-for="mode in THINKING_EFFORT_MODES"
          :key="mode"
          type="button"
          class="ai-profile-select-submenu-item"
          :class="{ active: getEffectiveThinkingMode(submenuProfile) === mode }"
          role="menuitemradio"
          :aria-checked="getEffectiveThinkingMode(submenuProfile) === mode"
          @click="selectThinkingMode(submenuProfile, mode)"
        >
          <span class="ai-profile-select-submenu-label">{{ thinkingOptionLabel(mode) }}</span>
          <Check
            v-if="getEffectiveThinkingMode(submenuProfile) === mode"
            :size="14"
            class="ai-profile-select-submenu-check"
          />
        </button>
      </div>

      <div
        v-if="isOpen && visionTooltipStyle"
        class="ai-profile-select-vision-tooltip"
        :style="visionTooltipStyle"
        role="tooltip"
      >
        {{ visionHint }}
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.ai-profile-select {
  position: relative;
  min-width: 0;
}

.ai-profile-select-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 4px 6px;
  font-size: 11px;
  font-family: inherit;
  color: var(--text-secondary);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  cursor: pointer;
  outline: none;
  transition: background 0.15s ease, color 0.15s ease;
}

.ai-profile-select.compact .ai-profile-select-trigger,
.ai-profile-select.embedded .ai-profile-select-trigger {
  padding: 2px 6px;
  font-size: 12px;
}

.ai-profile-select-trigger:hover:not(:disabled) {
  background: var(--bg-surface);
  color: var(--text-primary);
}

.ai-profile-select.open .ai-profile-select-trigger {
  background: var(--bg-surface);
  color: var(--text-primary);
}

.ai-profile-select-trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ai-profile-select-label {
  min-width: 0;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-profile-select.embedded .ai-profile-select-label {
  max-width: 112px;
}

.ai-profile-select-vision {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.ai-profile-select-vision-svg {
  display: block;
}

.vision-pic-sky {
  fill: color-mix(in srgb, var(--accent-primary) 15%, transparent);
}

.vision-pic-sun {
  fill: #f5c156;
}

.vision-pic-hill-back {
  fill: color-mix(in srgb, var(--accent-primary) 62%, var(--accent-secondary, #93c5fd));
}

.vision-pic-hill-front {
  fill: var(--accent-primary);
}

.vision-pic-frame {
  stroke: color-mix(in srgb, var(--accent-primary) 62%, transparent);
  stroke-width: 1.15;
}

.ai-profile-select-vision-tooltip {
  position: fixed;
  z-index: 10002;
  padding: 4px 8px;
  font-size: 11px;
  line-height: 1.35;
  white-space: nowrap;
  color: var(--text-primary);
  background: var(--bg-elevated, var(--bg-primary));
  border: 1px solid var(--border-color);
  border-radius: 6px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
  pointer-events: none;
}

.ai-profile-select-effort {
  flex-shrink: 0;
  color: var(--text-muted, var(--text-secondary));
  opacity: 0.78;
  font-weight: 400;
}

.ai-profile-select-chevron {
  flex-shrink: 0;
  opacity: 0.7;
  transition: transform 0.15s ease;
}

.ai-profile-select.open .ai-profile-select-chevron {
  transform: rotate(180deg);
}

.ai-profile-select-menu,
.ai-profile-select-submenu {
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

.ai-profile-select-submenu {
  z-index: 10001;
}

.ai-profile-select-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  color: var(--text-primary);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s ease;
  box-sizing: border-box;
}

.ai-profile-select-item:hover,
.ai-profile-select-item.submenu-open {
  background: var(--bg-surface);
}

.ai-profile-select-item.active {
  background: color-mix(in srgb, var(--accent-primary) 14%, transparent);
  color: var(--accent-primary);
}

.ai-profile-select-check,
.ai-profile-select-check-placeholder {
  flex-shrink: 0;
  width: 14px;
}

.ai-profile-select-item-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.ai-profile-select-item-label {
  min-width: 0;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-profile-select-item-effort {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted, var(--text-secondary));
  opacity: 0.78;
}

.ai-profile-select-item-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  margin-left: 4px;
}

.ai-profile-select-reset-btn,
.ai-profile-select-edit-btn {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px 5px;
  font-size: 11px;
  font-family: inherit;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease, opacity 0.12s ease;
}

.ai-profile-select-edit-btn {
  opacity: 0;
}

.ai-profile-select-item:hover .ai-profile-select-edit-btn,
.ai-profile-select-item.submenu-open .ai-profile-select-edit-btn,
.ai-profile-select-item.active .ai-profile-select-edit-btn {
  opacity: 0.85;
}

.ai-profile-select-reset-btn:hover,
.ai-profile-select-edit-btn:hover {
  background: color-mix(in srgb, var(--text-primary) 10%, transparent);
  color: var(--text-primary);
  opacity: 1;
}

.ai-profile-select-submenu-header {
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted, var(--text-secondary));
  user-select: none;
}

.ai-profile-select-submenu-divider {
  height: 1px;
  margin: 4px 8px;
  background: var(--border-color);
  opacity: 0.7;
}

.ai-profile-select-submenu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 7px 10px;
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  color: var(--text-primary);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s ease;
}

.ai-profile-select-submenu-item:hover {
  background: var(--bg-surface);
}

.ai-profile-select-submenu-item.active {
  color: var(--accent-primary);
}

.ai-profile-select-submenu-label {
  line-height: 1.35;
}

.ai-profile-select-submenu-check {
  flex-shrink: 0;
}
</style>
