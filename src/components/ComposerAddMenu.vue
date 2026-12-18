<script setup lang="ts">
/**
 * 输入框加号的小菜单：往这场对话里放东西的入口都收在这里（添加文件、添加技能、截图）。
 * 设计目标见 AIPANEL_SPEC「输入框底部只留一个加号」。
 *
 * 「截图」行参考微信桌面端交互：
 * - 直接点击「截图」（右侧显示全局快捷键）立刻截取当前屏幕状态；
 * - 悬停或点击右侧小箭头展开微信式二项子菜单：「隐藏窗口截图」与「设置」（直达快捷键设置）。
 *
 * 菜单项按下时不抢输入框的焦点（mousedown.prevent）：「添加文件」的胶囊要落在光标处，
 * 焦点一旦离开输入框，光标位置就不可靠了。
 */
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, Paperclip, Scissors, Sparkles } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  open: boolean
  /** 加号按钮：菜单贴着它弹出（左边对齐，开在它正上方，上方放不下才开下方）；点它自己由父级处理，不算「点了外面」 */
  anchor: HTMLElement | null
  /** 用键盘打开时，焦点落到第一项，方便上下键选 */
  focusFirst?: boolean
  /** 是否显示「截图」项：由外层是否传入抓屏回调决定（会话面板与欢迎页均已接入） */
  showScreenshot?: boolean
  /** 是否显示「添加技能」项，默认展示 */
  showSkill?: boolean
}>(), {
  showSkill: true,
})

const emit = defineEmits<{
  close: []
  attach: []
  screenshot: []
  screenshotHideWindow: []
  screenshotSettings: []
  skill: []
}>()

const { t } = useI18n()

const GAP = 6
const EDGE = 8
const SUBMENU_MIN_WIDTH = 152

const menuEl = ref<HTMLElement | null>(null)
const menuStyle = ref<Record<string, string>>({ visibility: 'hidden' })
const screenshotSubOpen = ref(false)
const screenshotSubSide = ref<'right' | 'left'>('right')
let subCloseTimer: ReturnType<typeof setTimeout> | null = null

function clearSubCloseTimer() {
  if (subCloseTimer) {
    clearTimeout(subCloseTimer)
    subCloseTimer = null
  }
}

function updateSubSide() {
  const menu = menuEl.value
  if (!menu) return
  const rect = menu.getBoundingClientRect()
  const rightSpace = window.innerWidth - rect.right - EDGE
  screenshotSubSide.value = rightSpace >= SUBMENU_MIN_WIDTH ? 'right' : 'left'
}

function openScreenshotSub() {
  clearSubCloseTimer()
  updateSubSide()
  screenshotSubOpen.value = true
}

function scheduleCloseScreenshotSub() {
  clearSubCloseTimer()
  subCloseTimer = setTimeout(() => {
    screenshotSubOpen.value = false
  }, 120)
}

function placeMenu() {
  const anchor = props.anchor
  const menu = menuEl.value
  if (!anchor || !menu) return
  const rect = anchor.getBoundingClientRect()
  const width = menu.offsetWidth
  const height = menu.offsetHeight
  const spaceAbove = rect.top - GAP - EDGE
  const spaceBelow = window.innerHeight - rect.bottom - GAP - EDGE
  const placeBelow = height > spaceAbove && spaceBelow > spaceAbove
  const wantTop = placeBelow ? rect.bottom + GAP : rect.top - GAP - height
  // 窗口太矮、两边都放不下时，宁可压住加号，也不能让菜单跑出窗口、点不到
  const top = Math.max(EDGE, Math.min(wantTop, window.innerHeight - EDGE - height))
  const left = Math.min(Math.max(EDGE, rect.left), Math.max(EDGE, window.innerWidth - width - EDGE))
  menuStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
  }
  updateSubSide()
}

function menuItems(): HTMLElement[] {
  return Array.from(menuEl.value?.querySelectorAll<HTMLElement>('.composer-add-item[role="menuitem"]') ?? [])
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowRight' && props.showScreenshot) {
    const active = document.activeElement as HTMLElement | null
    if (active?.closest('.composer-add-screenshot-row')) {
      event.preventDefault()
      openScreenshotSub()
      void nextTick(() => {
        menuEl.value?.querySelector<HTMLElement>('.composer-add-submenu [role="menuitem"]')?.focus()
      })
      return
    }
  }
  if (event.key === 'ArrowLeft' && screenshotSubOpen.value) {
    event.preventDefault()
    screenshotSubOpen.value = false
    menuEl.value?.querySelector<HTMLElement>('.composer-add-screenshot-row .composer-add-item')?.focus()
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const inSub = (document.activeElement as HTMLElement | null)?.closest('.composer-add-submenu')
  const items = inSub
    ? Array.from(menuEl.value?.querySelectorAll<HTMLElement>('.composer-add-submenu [role="menuitem"]') ?? [])
    : menuItems()
  if (items.length === 0) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLElement)
  const next = event.key === 'ArrowDown'
    ? (current + 1) % items.length
    : (current <= 0 ? items.length - 1 : current - 1)
  items[next].focus()
}

function isModifierKey(event: KeyboardEvent): boolean {
  return event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta'
}

function onDocumentMouseDown(event: MouseEvent) {
  const target = event.target as Node | null
  if (target && (menuEl.value?.contains(target) || props.anchor?.contains(target))) return
  emit('close')
}

/** 焦点从菜单里走到了菜单和加号之外（比如按 Tab）：菜单让开 */
function onMenuFocusOut(event: FocusEvent) {
  const next = event.relatedTarget as Node | null
  if (next && (menuEl.value?.contains(next) || props.anchor?.contains(next))) return
  emit('close')
}

function onDocumentKeydown(event: KeyboardEvent) {
  const focusInMenu = menuEl.value?.contains(document.activeElement) ?? false
  if (event.key === 'Escape') {
    // 只关菜单，不让这一下 Esc 再被输入框当成别的意思
    event.preventDefault()
    event.stopPropagation()
    emit('close')
    return
  }
  // 键盘打开时，回车/空格落在加号上：那一下是在「打开」，不是在「关」
  const target = event.target as Node | null
  if (target && props.anchor?.contains(target)) return
  // 焦点还在输入框里、用户接着打字：菜单让开
  if (!focusInMenu && !isModifierKey(event)) emit('close')
}

function bindListeners() {
  document.addEventListener('mousedown', onDocumentMouseDown, true)
  document.addEventListener('keydown', onDocumentKeydown, true)
  window.addEventListener('resize', placeMenu)
  window.addEventListener('scroll', placeMenu, true)
}

function unbindListeners() {
  document.removeEventListener('mousedown', onDocumentMouseDown, true)
  document.removeEventListener('keydown', onDocumentKeydown, true)
  window.removeEventListener('resize', placeMenu)
  window.removeEventListener('scroll', placeMenu, true)
}

watch(
  () => props.open,
  async (isOpen) => {
    clearSubCloseTimer()
    screenshotSubOpen.value = false
    if (!isOpen) {
      unbindListeners()
      // 收起时焦点还在菜单里（键盘打开的）：菜单项马上卸载，把焦点还给加号，免得掉到页面上
      if (menuEl.value?.contains(document.activeElement)) props.anchor?.focus()
      return
    }
    // 先隐藏着渲染出来量尺寸，再摆到位，免得闪一下
    menuStyle.value = { visibility: 'hidden' }
    bindListeners()
    await nextTick()
    placeMenu()
    if (props.focusFirst) {
      // 位置摆好、菜单显示出来之后才聚焦：还隐藏着的元素聚焦不上
      await nextTick()
      menuItems()[0]?.focus()
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  clearSubCloseTimer()
  unbindListeners()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      ref="menuEl"
      class="composer-add-menu"
      role="menu"
      :aria-label="t('ai.addMenu')"
      :style="menuStyle"
      @keydown="onMenuKeydown"
      @focusout="onMenuFocusOut"
    >
      <button
        type="button"
        role="menuitem"
        class="composer-add-item"
        @mousedown.prevent
        @mouseenter="scheduleCloseScreenshotSub"
        @click="emit('attach')"
      >
        <Paperclip :size="14" :stroke-width="1.75" />
        <span>{{ t('ai.attach') }}</span>
      </button>
      <button
        v-if="showSkill !== false"
        type="button"
        role="menuitem"
        class="composer-add-item"
        @mousedown.prevent
        @mouseenter="scheduleCloseScreenshotSub"
        @click="emit('skill')"
      >
        <Sparkles :size="14" :stroke-width="1.75" />
        <span>{{ t('ai.conversationSkillAdd') }}</span>
      </button>
      <div
        v-if="showScreenshot"
        class="composer-add-screenshot-row"
        @mouseenter="openScreenshotSub"
        @mouseleave="scheduleCloseScreenshotSub"
      >
        <button
          type="button"
          role="menuitem"
          class="composer-add-item composer-add-screenshot-main"
          @mousedown.prevent
          @click="emit('screenshot')"
        >
          <Scissors :size="14" :stroke-width="1.75" />
          <span class="composer-add-label">{{ t('ai.screenshotCapture') }}</span>
        </button>
        <button
          type="button"
          class="composer-add-sub-trigger"
          :class="{ 'is-open': screenshotSubOpen }"
          :aria-expanded="screenshotSubOpen"
          aria-haspopup="menu"
          :aria-label="t('ai.screenshotHideWindow')"
          @mousedown.prevent
          @click.stop="openScreenshotSub"
        >
          <ChevronRight :size="13" :stroke-width="1.8" />
        </button>

        <div
          v-if="screenshotSubOpen"
          class="composer-add-submenu"
          :class="`side-${screenshotSubSide}`"
          role="menu"
          @mouseenter="openScreenshotSub"
          @mouseleave="scheduleCloseScreenshotSub"
        >
          <button
            type="button"
            role="menuitem"
            class="composer-add-sub-item"
            @mousedown.prevent
            @click="emit('screenshotHideWindow')"
          >
            {{ t('ai.screenshotHideWindow') }}
          </button>
          <div class="composer-add-sub-sep" role="separator"></div>
          <button
            type="button"
            role="menuitem"
            class="composer-add-sub-item"
            @mousedown.prevent
            @click="emit('screenshotSettings')"
          >
            {{ t('ai.screenshotSettings') }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.composer-add-menu {
  position: fixed;
  min-width: 176px;
  padding: 6px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  z-index: 10000;
}

.composer-add-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}

.composer-add-item svg {
  flex-shrink: 0;
  color: var(--text-muted);
}

.composer-add-item:hover,
.composer-add-item:focus-visible {
  background: var(--bg-hover);
  outline: none;
}

.composer-add-item:hover svg,
.composer-add-item:focus-visible svg {
  color: var(--text-primary);
}

.composer-add-label {
  flex: 1;
}

.composer-add-screenshot-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
}

.composer-add-screenshot-main {
  flex: 1;
  min-width: 0;
  padding-right: 6px;
}

.composer-add-sub-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 34px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.composer-add-sub-trigger:hover,
.composer-add-sub-trigger.is-open,
.composer-add-sub-trigger:focus-visible {
  background: var(--bg-hover);
  color: var(--text-primary);
  outline: none;
}

.composer-add-submenu {
  position: absolute;
  bottom: -6px;
  min-width: 148px;
  padding: 6px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.38);
  z-index: 10001;
}

.composer-add-submenu.side-right {
  left: calc(100% + 10px);
}

.composer-add-submenu.side-left {
  right: calc(100% + 10px);
}

/* 桥接主菜单与子菜单之间的缝隙，防止鼠标平移滑过时触发 mouseleave */
.composer-add-submenu::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 14px;
}

.composer-add-submenu.side-right::before {
  left: -14px;
}

.composer-add-submenu.side-left::before {
  right: -14px;
}

.composer-add-sub-item {
  display: flex;
  align-items: center;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s ease;
}

.composer-add-sub-item:hover,
.composer-add-sub-item:focus-visible {
  background: var(--bg-hover);
  outline: none;
}

.composer-add-sub-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border-color);
  opacity: 0.7;
}
</style>
