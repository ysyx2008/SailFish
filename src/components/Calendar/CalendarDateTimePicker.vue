<script lang="ts">
let closeCurrentPicker: (() => void) | null = null
</script>

<script setup lang="ts">
/**
 * 日程自绘日期 / 时间选择器
 *
 * 替代浏览器原生 <input type="datetime-local"> / <input type="date">：
 * - 统一跟随 SailFish 暗黑 / 浅色主题，无刺眼白底弹窗
 * - 日期与时间分槽触发，单点即改，减少操作步骤
 * - 时间菜单按 15 分钟步进并自动滚动定位到当前值，同时支持顶部直接输入精确分钟（如 10:05）
 * - 传入 durationFrom 时，结束时间列表右侧自动标出相对时长
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Calendar, ChevronLeft, ChevronRight, Clock } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  modelValue: string
  mode?: 'datetime' | 'date'
  disabled?: boolean
  clearable?: boolean
  placeholder?: string
  /** 仅 mode="datetime" 生效：传入开始时间 YYYY-MM-DDTHH:mm，用于展示相对时长提示 */
  durationFrom?: string
}>(), {
  mode: 'datetime',
  disabled: false,
  clearable: false,
  placeholder: '',
  durationFrom: '',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const { t, locale } = useI18n()

const openPanel = ref<'date' | 'time' | null>(null)
const rootRef = ref<HTMLElement | null>(null)
const dateTriggerRef = ref<HTMLButtonElement | null>(null)
const timeTriggerRef = ref<HTMLButtonElement | null>(null)
const popoverRef = ref<HTMLElement | null>(null)
const timeListRef = ref<HTMLElement | null>(null)
const customTimeInputRef = ref<HTMLInputElement | null>(null)
const popoverStyle = ref<Record<string, string>>({})
const customTimeText = ref('')

const viewYear = ref(new Date().getFullYear())
const viewMonth = ref(new Date().getMonth())

const TIME_SLOTS: ReadonlyArray<{ value: string; minutes: number }> = Array.from(
  { length: 96 },
  (_, idx) => {
    const minutes = idx * 15
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
    const mm = String(minutes % 60).padStart(2, '0')
    return { value: `${hh}:${mm}`, minutes }
  }
)

function toYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseYmd(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const day = Number(m[3])
  const d = new Date(y, mo, day)
  if (d.getFullYear() !== y || d.getMonth() !== mo || d.getDate() !== day) return null
  return d
}

function parseHm(raw: string): { hh: number; mm: number; normalized: string; minutes: number } | null {
  const trimmed = raw.trim().replace('：', ':')
  let hh = -1
  let mm = -1
  const colonMatch = /^(\d{1,2}):(\d{1,2})$/.exec(trimmed)
  if (colonMatch) {
    hh = Number(colonMatch[1])
    mm = Number(colonMatch[2])
  } else {
    const digitsMatch = /^(\d{3,4})$/.exec(trimmed)
    if (digitsMatch) {
      const padded = digitsMatch[1].padStart(4, '0')
      hh = Number(padded.slice(0, 2))
      mm = Number(padded.slice(2, 4))
    }
  }
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return {
    hh,
    mm,
    normalized: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minutes: hh * 60 + mm,
  }
}

function splitModelValue(raw: string): { ymd: string; hm: string } {
  const v = (raw || '').trim()
  if (!v) return { ymd: '', hm: '' }
  if (props.mode === 'date') {
    const ymd = v.slice(0, 10)
    return { ymd: parseYmd(ymd) ? ymd : '', hm: '' }
  }
  const [datePart, timePart] = v.split('T')
  const ymd = datePart && parseYmd(datePart) ? datePart : ''
  const parsedTime = timePart ? parseHm(timePart.slice(0, 5)) : null
  return { ymd, hm: parsedTime ? parsedTime.normalized : '' }
}

const parsed = computed(() => splitModelValue(props.modelValue))
const selectedYmd = computed(() => parsed.value.ymd)
const selectedHm = computed(() => parsed.value.hm)
const todayYmd = computed(() => toYmd(new Date()))

const durationBase = computed(() => {
  if (!props.durationFrom || props.mode !== 'datetime') return null
  const [datePart, timePart] = props.durationFrom.trim().split('T')
  if (!datePart || !timePart) return null
  const hm = parseHm(timePart.slice(0, 5))
  if (!hm) return null
  return { ymd: datePart, minutes: hm.minutes }
})

function formatRelativeDuration(diffMin: number): string {
  if (diffMin <= 0) return ''
  if (diffMin < 60) {
    return t('calendarPanel.picker.durationMinutes', { n: diffMin })
  }
  const hours = diffMin / 60
  if (Number.isInteger(hours)) {
    return t('calendarPanel.picker.durationHours', { n: hours })
  }
  if (diffMin % 30 === 0) {
    return t('calendarPanel.picker.durationHours', { n: hours.toFixed(1) })
  }
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  return t('calendarPanel.picker.durationHoursMinutes', { h, m })
}

function slotDurationHint(slotMin: number): string {
  const base = durationBase.value
  if (!base || !selectedYmd.value || base.ymd !== selectedYmd.value) return ''
  return formatRelativeDuration(slotMin - base.minutes)
}

function isSlotBeforeStart(slotMin: number): boolean {
  const base = durationBase.value
  if (!base || !selectedYmd.value || base.ymd !== selectedYmd.value) return false
  return slotMin <= base.minutes
}

const dateDisplayText = computed(() => {
  const d = parseYmd(selectedYmd.value)
  if (!d) return props.placeholder || t('calendarPanel.picker.selectDate')
  const dateStr = new Intl.DateTimeFormat(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
  const weekday = new Intl.DateTimeFormat(locale.value, { weekday: 'short' }).format(d)
  return `${dateStr} ${weekday}`
})

const timeDisplayText = computed(() => selectedHm.value || '--:--')

function weekStartsOn(tag: string): number {
  try {
    const loc = new Intl.Locale(tag) as Intl.Locale & { weekInfo?: { firstDay?: number } }
    const first = loc.weekInfo?.firstDay
    if (first == null) return tag.startsWith('zh') ? 1 : 0
    return first === 7 ? 0 : first
  } catch {
    return tag.startsWith('zh') ? 1 : 0
  }
}

const monthTitle = computed(() =>
  new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'long' }).format(
    new Date(viewYear.value, viewMonth.value, 1)
  )
)

const weekdayLabels = computed(() => {
  const start = weekStartsOn(String(locale.value))
  const fmt = new Intl.DateTimeFormat(locale.value, { weekday: 'narrow' })
  return Array.from({ length: 7 }, (_, i) => {
    const day = (start + i) % 7
    return fmt.format(new Date(2024, 0, 7 + day))
  })
})

type DayCell = { ymd: string; day: number; inMonth: boolean }
const cells = computed<DayCell[]>(() => {
  const start = weekStartsOn(String(locale.value))
  const first = new Date(viewYear.value, viewMonth.value, 1)
  const offset = (first.getDay() - start + 7) % 7
  const origin = new Date(viewYear.value, viewMonth.value, 1 - offset)
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(origin.getFullYear(), origin.getMonth(), origin.getDate() + i)
    return {
      ymd: toYmd(d),
      day: d.getDate(),
      inMonth: d.getMonth() === viewMonth.value,
    }
  })
})

function syncViewToValue() {
  const d = parseYmd(selectedYmd.value) ?? new Date()
  viewYear.value = d.getFullYear()
  viewMonth.value = d.getMonth()
}

function placePopover() {
  const anchor =
    openPanel.value === 'time'
      ? (timeTriggerRef.value ?? rootRef.value)
      : (dateTriggerRef.value ?? rootRef.value)
  const pop = popoverRef.value
  if (!anchor || !pop) return
  const rect = anchor.getBoundingClientRect()
  const pad = 8
  const gap = 6
  const w = pop.offsetWidth || (openPanel.value === 'time' ? 188 : 264)
  const h = pop.offsetHeight || (openPanel.value === 'time' ? 280 : 292)

  // 时间菜单优先右对齐触发按钮，月历优先左对齐触发按钮
  let left = openPanel.value === 'time' ? rect.right - w : rect.left
  if (left + w > window.innerWidth - pad) left = window.innerWidth - w - pad
  if (left < pad) left = pad

  let top = rect.bottom + gap
  if (top + h > window.innerHeight - pad) {
    const above = rect.top - h - gap
    top = above >= pad ? above : Math.max(pad, window.innerHeight - h - pad)
  }

  popoverStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
  }
}

function scrollSelectedTimeIntoView() {
  const list = timeListRef.value
  if (!list) return
  let target = list.querySelector<HTMLElement>('.cal-time-opt.selected')
  if (!target && selectedHm.value) {
    const parsedTime = parseHm(selectedHm.value)
    if (parsedTime) {
      const nearestIdx = Math.min(95, Math.max(0, Math.round(parsedTime.minutes / 15)))
      target = list.querySelector<HTMLElement>(`[data-slot-idx="${nearestIdx}"]`)
    }
  }
  if (!target) return
  const targetTop = target.offsetTop - (list.clientHeight - target.offsetHeight) / 2
  list.scrollTop = Math.max(0, targetTop)
}

function close() {
  openPanel.value = null
  if (closeCurrentPicker === close) closeCurrentPicker = null
}

function openWhich(panel: 'date' | 'time') {
  if (props.disabled) return
  if (openPanel.value === panel) {
    close()
    return
  }
  if (closeCurrentPicker && closeCurrentPicker !== close) closeCurrentPicker()
  closeCurrentPicker = close

  if (panel === 'date') {
    syncViewToValue()
  } else {
    customTimeText.value = selectedHm.value || '09:00'
  }
  openPanel.value = panel

  nextTick(() => {
    placePopover()
    requestAnimationFrame(() => {
      if (openPanel.value !== panel) return
      placePopover()
      if (panel === 'time') {
        scrollSelectedTimeIntoView()
      }
    })
  })
}

function emitDate(ymd: string) {
  if (props.mode === 'date') {
    emit('update:modelValue', ymd)
  } else {
    const hm = selectedHm.value || '09:00'
    emit('update:modelValue', `${ymd}T${hm}`)
  }
  close()
}

function emitTime(hm: string) {
  const ymd = selectedYmd.value || todayYmd.value
  emit('update:modelValue', `${ymd}T${hm}`)
  close()
}

function applyCustomTime() {
  const parsedTime = parseHm(customTimeText.value)
  if (!parsedTime) {
    customTimeText.value = selectedHm.value || '09:00'
    return
  }
  emitTime(parsedTime.normalized)
}

function pickToday() {
  emitDate(todayYmd.value)
}

function clearValue() {
  emit('update:modelValue', '')
  close()
}

function shiftMonth(delta: number) {
  const d = new Date(viewYear.value, viewMonth.value + delta, 1)
  viewYear.value = d.getFullYear()
  viewMonth.value = d.getMonth()
  nextTick(placePopover)
}

function onPointerDown(ev: PointerEvent) {
  if (!openPanel.value) return
  const target = ev.target
  if (!(target instanceof Node)) {
    close()
    return
  }
  if (popoverRef.value?.contains(target) || rootRef.value?.contains(target)) return
  close()
}

function onKeydown(ev: KeyboardEvent) {
  if (!openPanel.value) return
  if (ev.key !== 'Escape') return
  ev.preventDefault()
  ev.stopImmediatePropagation()
  close()
}

function onViewportChange() {
  if (openPanel.value) placePopover()
}

watch(openPanel, (panel) => {
  if (panel) {
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeydown, true)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
  } else {
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('keydown', onKeydown, true)
    window.removeEventListener('resize', onViewportChange)
    window.removeEventListener('scroll', onViewportChange, true)
  }
})

watch(() => props.disabled, (disabled) => {
  if (disabled) close()
})

onBeforeUnmount(() => {
  close()
  window.removeEventListener('pointerdown', onPointerDown, true)
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})
</script>

<template>
  <div
    ref="rootRef"
    class="cal-dt"
    :class="{
      'is-open': openPanel !== null,
      'is-disabled': disabled,
      'is-date-only': mode === 'date',
      'is-empty': !selectedYmd,
    }"
  >
    <button
      ref="dateTriggerRef"
      type="button"
      class="cal-dt-part cal-dt-date"
      :class="{ active: openPanel === 'date' }"
      :disabled="disabled"
      :aria-expanded="openPanel === 'date'"
      aria-haspopup="dialog"
      @click="openWhich('date')"
    >
      <Calendar :size="13" class="cal-dt-icon" />
      <span class="cal-dt-text">{{ dateDisplayText }}</span>
    </button>

    <template v-if="mode === 'datetime'">
      <span class="cal-dt-divider" aria-hidden="true" />
      <button
        ref="timeTriggerRef"
        type="button"
        class="cal-dt-part cal-dt-time"
        :class="{ active: openPanel === 'time' }"
        :disabled="disabled"
        :aria-expanded="openPanel === 'time'"
        aria-haspopup="listbox"
        @click="openWhich('time')"
      >
        <Clock :size="12.5" class="cal-dt-icon" />
        <span class="cal-dt-time-text">{{ timeDisplayText }}</span>
      </button>
    </template>

    <Teleport to="body">
      <!-- 自绘暗黑月历 -->
      <div
        v-if="openPanel === 'date'"
        ref="popoverRef"
        class="cal-dt-popover cal-dt-popover--date"
        role="dialog"
        :style="popoverStyle"
        @pointerdown.stop
      >
        <div class="cal-head">
          <button
            type="button"
            class="nav-btn"
            :title="t('calendarPanel.miniCalendar.prevMonth')"
            @click="shiftMonth(-1)"
          >
            <ChevronLeft :size="15" />
          </button>
          <span class="cal-title">{{ monthTitle }}</span>
          <button
            type="button"
            class="nav-btn"
            :title="t('calendarPanel.miniCalendar.nextMonth')"
            @click="shiftMonth(1)"
          >
            <ChevronRight :size="15" />
          </button>
        </div>

        <div class="cal-weekdays">
          <span v-for="(label, i) in weekdayLabels" :key="i" class="weekday">{{ label }}</span>
        </div>

        <div class="cal-grid">
          <button
            v-for="cell in cells"
            :key="cell.ymd"
            type="button"
            class="day"
            :class="{
              muted: !cell.inMonth,
              today: cell.ymd === todayYmd,
              selected: cell.ymd === selectedYmd,
            }"
            @click="emitDate(cell.ymd)"
          >
            {{ cell.day }}
          </button>
        </div>

        <div class="cal-foot">
          <button type="button" class="foot-btn" @click="pickToday">
            {{ t('calendarPanel.today') }}
          </button>
          <button
            v-if="clearable"
            type="button"
            class="foot-btn"
            :disabled="!selectedYmd"
            @click="clearValue"
          >
            {{ t('calendarPanel.picker.clear') }}
          </button>
        </div>
      </div>

      <!-- 自绘暗黑时间选择器 -->
      <div
        v-else-if="openPanel === 'time'"
        ref="popoverRef"
        class="cal-dt-popover cal-dt-popover--time"
        role="dialog"
        :style="popoverStyle"
        @pointerdown.stop
      >
        <form class="cal-time-custom" @submit.prevent="applyCustomTime">
          <input
            ref="customTimeInputRef"
            v-model="customTimeText"
            type="text"
            class="cal-time-input"
            inputmode="numeric"
            maxlength="5"
            :placeholder="t('calendarPanel.picker.customTimePlaceholder')"
            @keydown.enter.prevent="applyCustomTime"
          />
          <button type="submit" class="cal-time-apply">
            {{ t('calendarPanel.picker.apply') }}
          </button>
        </form>

        <div ref="timeListRef" class="cal-time-list" role="listbox">
          <button
            v-for="(slot, idx) in TIME_SLOTS"
            :key="slot.value"
            type="button"
            class="cal-time-opt"
            role="option"
            :data-slot-idx="idx"
            :aria-selected="slot.value === selectedHm"
            :class="{
              selected: slot.value === selectedHm,
              dimmed: isSlotBeforeStart(slot.minutes),
            }"
            @click="emitTime(slot.value)"
          >
            <span class="cal-time-opt-val">{{ slot.value }}</span>
            <span v-if="slotDurationHint(slot.minutes)" class="cal-time-opt-dur">
              {{ slotDurationHint(slot.minutes) }}
            </span>
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.cal-dt {
  display: flex;
  align-items: stretch;
  width: 100%;
  min-width: 0;
  height: 32px;
  box-sizing: border-box;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  transition: border-color 0.12s ease;
}

.cal-dt:hover:not(.is-disabled) {
  border-color: color-mix(in srgb, var(--accent-primary) 45%, var(--border-color));
}

.cal-dt.is-open {
  border-color: var(--accent-primary);
}

.cal-dt.is-disabled {
  opacity: 0.65;
}

.cal-dt-part {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  padding: 0 9px;
  cursor: pointer;
  outline: none;
  min-width: 0;
  transition: background 0.12s ease, color 0.12s ease;
}

.cal-dt-part:disabled {
  cursor: not-allowed;
}

.cal-dt-part:hover:not(:disabled) {
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}

.cal-dt-part.active {
  background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
  color: var(--accent-primary);
}

.cal-dt-date {
  flex: 1;
  border-radius: 5px 0 0 5px;
}

.cal-dt.is-date-only .cal-dt-date {
  border-radius: 5px;
}

.cal-dt.is-empty .cal-dt-text {
  color: var(--text-muted);
}

.cal-dt-time {
  flex-shrink: 0;
  width: 78px;
  justify-content: center;
  border-radius: 0 5px 5px 0;
  padding: 0 8px;
}

.cal-dt-divider {
  width: 1px;
  align-self: stretch;
  margin: 5px 0;
  background: var(--border-color);
  flex-shrink: 0;
}

.cal-dt-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.cal-dt-part.active .cal-dt-icon {
  color: var(--accent-primary);
}

.cal-dt-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.cal-dt-time-text {
  font-weight: 500;
}
</style>

<style>
.cal-dt-popover {
  position: fixed;
  z-index: 20050;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
  box-sizing: border-box;
  user-select: none;
}

.cal-dt-popover--date {
  width: 262px;
  padding: 10px;
}

.cal-dt-popover--date .cal-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}

.cal-dt-popover--date .cal-title {
  flex: 1;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
}

.cal-dt-popover--date .nav-btn {
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.cal-dt-popover--date .nav-btn:hover {
  background: color-mix(in srgb, var(--text-primary) 8%, transparent);
  color: var(--text-primary);
}

.cal-dt-popover--date .cal-weekdays,
.cal-dt-popover--date .cal-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
}

.cal-dt-popover--date .weekday {
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--text-muted);
}

.cal-dt-popover--date .day {
  height: 30px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.cal-dt-popover--date .day:hover {
  background: color-mix(in srgb, var(--text-primary) 8%, transparent);
}

.cal-dt-popover--date .day.muted {
  color: var(--text-muted);
}

.cal-dt-popover--date .day.today:not(.selected) {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-primary) 55%, transparent);
}

.cal-dt-popover--date .day.selected {
  background: var(--accent-primary);
  color: var(--accent-contrast, #fff);
  font-weight: 600;
}

.cal-dt-popover--date .cal-foot {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-color);
}

.cal-dt-popover--date .foot-btn {
  border: none;
  background: transparent;
  color: var(--accent-primary);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
}

.cal-dt-popover--date .foot-btn:disabled {
  color: var(--text-muted);
  cursor: default;
}

/* 时间选择器弹窗 */
.cal-dt-popover--time {
  width: 192px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cal-time-custom {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border-color);
}

.cal-time-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border-radius: 5px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  outline: none;
  box-sizing: border-box;
}

.cal-time-input:focus {
  border-color: var(--accent-primary);
}

.cal-time-apply {
  height: 26px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--border-color);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 11.5px;
  cursor: pointer;
  flex-shrink: 0;
}

.cal-time-apply:hover {
  background: var(--bg-hover);
}

.cal-time-list {
  max-height: 236px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.cal-time-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  text-align: left;
  cursor: pointer;
}

.cal-time-opt:hover {
  background: var(--bg-hover);
}

.cal-time-opt.dimmed:not(.selected) {
  color: var(--text-muted);
}

.cal-time-opt.selected {
  background: color-mix(in srgb, var(--accent-primary) 16%, transparent);
  color: var(--accent-primary);
  font-weight: 600;
}

.cal-time-opt-dur {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 400;
}

.cal-time-opt.selected .cal-time-opt-dur {
  color: color-mix(in srgb, var(--accent-primary) 80%, var(--text-secondary));
}
</style>
