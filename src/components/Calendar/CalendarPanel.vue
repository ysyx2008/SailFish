<script setup lang="ts">
/**
 * 日程面板（秘书菜单 → 日程）
 * 周视图 / 列表视图 + 多日历聚合（缓存秒开 + 后台增量同步） + 待办时间块拖拽 + 秘书联动
 */
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowLeft,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  ExternalLink,
  Filter,
  ListTodo,
  Loader2,
  Lock,
  MapPin,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Repeat,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-vue-next'
import type {
  CalendarAccountSummary,
  CalendarEventOccurrence,
  CalendarInfo,
  CalendarRecurrenceScope,
  TodoItem,
  TodoJournalEntry,
  TodoPriority,
  TodoStatus,
} from '@sailfish/shared-types'
import { useTerminalStore } from '../../stores/terminal'
import { useConfigStore } from '../../stores/config'
import { toast } from '../../composables/useToast'
import { showConfirm } from '../../composables/useConfirm'
import TodoPanel from '../Todo/TodoPanel.vue'
import AppSelect, { type AppSelectOption } from '../common/AppSelect.vue'
import CalendarDateTimePicker from './CalendarDateTimePicker.vue'
import {
  DEFAULT_TODO_BLOCK_COLOR,
  addDays,
  buildDayLayout,
  buildMiniMonthGrid,
  buildMonthLayout,
  buildWeekLayout,
  collectMarkedYmdsInRange,
  computeAdaptiveHourHeight,
  computeDraftAllDayYmds,
  computeDraftTimedBlocks,
  computeEffectiveVisibleHours,
  computePopoverPosition,
  extractDueYmd,
  floorSnapMinutes,
  formatHm,
  formatMinutesHm,
  fromDateTimeLocalValue,
  getWeekStartMonday,
  localYmd,
  resolveCalendarColor,
  snapMinutes,
  startOfDay,
  toDateTimeLocalValue,
  type AllDayItem,
  type DraftTimedBlock,
  type MiniCalendarCell,
  type MonthDayItem,
  type PopoverPosition,
  type PositionedTimelineBlock,
} from './calendar-layout'

const props = withDefaults(defineProps<{
  standalone?: boolean
  windowViewCommand?: { view: 'schedule' | 'todos'; seq: number } | null
}>(), {
  standalone: false,
  windowViewCommand: null,
})

const { t, locale } = useI18n()
const terminalStore = useTerminalStore()
const configStore = useConfigStore()
const openAppSettings = inject<(tab?: string, section?: string) => void>('openAppSettings')
const emit = defineEmits<{ close: [] }>()

const MIN_BLOCK_MINUTES = 15
const DEFAULT_DROP_DURATION_MIN = 60
const MAX_MONTH_VISIBLE_ITEMS = 3

type ViewMode = 'day' | 'week' | 'month' | 'list' | 'todos'
type ScheduleViewMode = 'day' | 'week' | 'month' | 'list'
const VIEW_MODE_STORAGE_KEY = 'sailfish.calendarPanel.viewMode'

function loadSavedScheduleView(): ScheduleViewMode {
  try {
    const saved = localStorage.getItem(VIEW_MODE_STORAGE_KEY)
    if (saved === 'day' || saved === 'week' || saved === 'month' || saved === 'list') return saved
  } catch {
    // ignore
  }
  return 'week'
}

function loadInitialViewMode(): ViewMode {
  const preferred = terminalStore.consumeCalendarPreferredView()
  if (preferred) return preferred
  return loadSavedScheduleView()
}

const lastScheduleView = ref<ScheduleViewMode>(loadSavedScheduleView())
const viewMode = ref<ViewMode>(loadInitialViewMode())
/** 只有从日程视图切进「全部待办」时，左下角返回才退回日程；直接从菜单「待办」进入时，返回直接退出工作台 */
const enteredTodosFromSchedule = ref(false)
const pendingTodoFocusId = ref<string | null>(null)
const initialToday = startOfDay(new Date())
const activeDate = ref<Date>(initialToday)
const weekStart = computed<Date>(() => getWeekStartMonday(activeDate.value))
const activeYmd = computed(() => localYmd(activeDate.value))
const showTodoPool = ref(true)

// 左侧常驻迷你月历（企微风格：年月 + 上下翻月 + 6×7 网格 + 日程细下划线）
const miniMonth = ref<{ year: number; month: number }>({
  year: initialToday.getFullYear(),
  month: initialToday.getMonth(),
})
const selectedMiniYmd = ref<string | null>(null)
const miniMonthEvents = ref<CalendarEventOccurrence[]>([])

function switchViewMode(next: ViewMode, focusTodoId?: string | null) {
  if (viewMode.value !== 'todos') {
    lastScheduleView.value = viewMode.value
  }
  if (next === 'todos') {
    enteredTodosFromSchedule.value = viewMode.value !== 'todos'
    selected.value = null
    quickCreate.value = null
    pendingTodoFocusId.value = focusTodoId ?? null
  } else {
    enteredTodosFromSchedule.value = false
    lastScheduleView.value = next
    pendingTodoFocusId.value = null
    if (viewMode.value === 'todos') {
      void loadTodos()
    }
    if (next === 'day' && !selectedMiniYmd.value) {
      selectedMiniYmd.value = localYmd(activeDate.value)
    }
    if (next === 'month') {
      miniMonth.value = { year: activeDate.value.getFullYear(), month: activeDate.value.getMonth() }
    }
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, next)
    } catch {
      // ignore
    }
  }
  viewMode.value = next
}

function handleBackAction() {
  if (viewMode.value === 'todos' && enteredTodosFromSchedule.value) {
    switchViewMode(lastScheduleView.value)
    return
  }
  if (!props.standalone) {
    emit('close')
  }
}

watch(
  () => props.windowViewCommand,
  (cmd) => {
    if (!cmd) return
    if (cmd.view === 'todos') {
      switchViewMode('todos')
      enteredTodosFromSchedule.value = false
    } else if (viewMode.value === 'todos') {
      switchViewMode(lastScheduleView.value)
    }
  }
)

function toggleTodoPoolOrReturn() {
  if (viewMode.value === 'todos') {
    showTodoPool.value = true
    switchViewMode(lastScheduleView.value)
    return
  }
  showTodoPool.value = !showTodoPool.value
}

watch(
  () => terminalStore.calendarPreferredView,
  (next) => {
    if (!next) return
    const target = terminalStore.consumeCalendarPreferredView()
    if (target) switchViewMode(target)
  }
)
const showCalendarFilter = ref(false)
const filterDropdownRef = ref<HTMLElement | null>(null)
const gridScrollRef = ref<HTMLElement | null>(null)
const columnsAreaRef = ref<HTMLElement | null>(null)

// 数据状态
const loading = ref(true)
const syncing = ref(false)
const accounts = ref<CalendarAccountSummary[]>([])
const calendars = ref<CalendarInfo[]>([])
const events = ref<CalendarEventOccurrence[]>([])
const todos = ref<TodoItem[]>([])
const lastSyncedAt = ref<number | null>(null)
const syncError = ref<string | null>(null)
const hiddenCalendarIds = ref<Set<string>>(new Set())
const optimisticEventTimes = ref<Record<string, { start: string; end: string }>>({})

// 待办池快速新建
const newTodoTitle = ref('')
const creatingTodo = ref(false)

// 当前时间红线
const nowDate = ref(new Date())
let nowTimer: ReturnType<typeof setInterval> | null = null

// 详情选中态
type SelectedTarget =
  | { kind: 'event'; event: CalendarEventOccurrence }
  | { kind: 'todo'; todoId: string }
  | { kind: 'todo-block'; todoId: string; entryId: string; event?: CalendarEventOccurrence }

const selected = ref<SelectedTarget | null>(null)

// 外部日程详情草稿
const eventDraft = ref<{
  title: string
  start: string
  end: string
  location: string
  description: string
} | null>(null)
const savingEvent = ref(false)
const deletingEvent = ref(false)

// 待办详情草稿（左侧待办池 / 顶部截止待办就地编辑）
const todoDraft = ref<{
  title: string
  description: string
  status: TodoStatus
  priority: TodoPriority | ''
  dueDate: string
  tagsText: string
} | null>(null)
const savingTodo = ref(false)
const deletingTodo = ref(false)

const TODO_STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled']
const TODO_PRIORITIES: TodoPriority[] = ['urgent', 'high', 'normal', 'low']

// 待办块详情草稿
const slotDraft = ref<{
  start: string
  end: string
  targetCalendarKey: string // `${accountId}::${calendarId}`
} | null>(null)
const savingSlot = ref(false)
const syncingSlotToCal = ref(false)
const dispatching = ref(false)

// HTML5 拖入待办的落点预览（时间轴 / 月视图日格）
const externalDragTodoId = ref<string | null>(null)
const dropPreview = ref<{ dayYmd: string; startMin: number; endMin: number; title: string } | null>(null)
const monthDropTargetYmd = ref<string | null>(null)

// 日/周时间轴空白处鼠标悬停的时间段预瞄
const hoverSlot = ref<{ dayYmd: string; startMin: number; endMin: number } | null>(null)

// 画布内 Pointer 交互（拖动已有块 / 拉底边改时长 / 空白处框选新建）
type PointerInteraction =
  | {
      mode: 'move' | 'resize'
      block: PositionedTimelineBlock
      originClientX: number
      originClientY: number
      originStartMin: number
      originEndMin: number
      originDayIndex: number
      currentDayIndex: number
      currentStartMin: number
      currentEndMin: number
      moved: boolean
    }
  | {
      mode: 'create'
      dayIndex: number
      dayYmd: string
      anchorMin: number
      currentMin: number
      moved: boolean
    }

const activePointer = ref<PointerInteraction | null>(null)

// 乐观新建的临时日程（点击创建后 0ms 先落时间轴，后台 CalDAV 写完后无缝替换为真实事件，失败自动回滚）
const optimisticCreatedEvents = ref<CalendarEventOccurrence[]>([])

// 新建日程弹窗中「本地待办（仅本机，可勾选完成）」的目标键
const LOCAL_TODO_CALENDAR_KEY = '__local_todo__'

// 新建日程表单浮层（单击空白 / 框选空白 / 点击月格 / 顶栏「+ 新建」触发）
const quickCreate = ref<{
  title: string
  allDay: boolean
  start: string       // datetime-local: YYYY-MM-DDTHH:mm
  end: string         // datetime-local: YYYY-MM-DDTHH:mm
  startDate: string   // date: YYYY-MM-DD
  endDate: string     // date: YYYY-MM-DD
  location: string
  description: string
  targetCalendarKey: string
  submitting: boolean
} | null>(null)
const quickCreateInputRef = ref<HTMLInputElement | null>(null)
const quickCreateCardRef = ref<HTMLElement | null>(null)
const quickCreateAnchorPos = ref<PopoverPosition | null>(null)

const isQuickCreateLocalTodo = computed(
  () => quickCreate.value?.targetCalendarKey === LOCAL_TODO_CALENDAR_KEY
)
const defaultEventDurationMinutes = computed(() => configStore.calendarDefaultDurationMinutes || 30)

const HOURS = Array.from({ length: 24 }, (_, i) => i)
const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

function weekdayKeyForDate(d: Date): (typeof WEEKDAY_KEYS)[number] {
  return WEEKDAY_KEYS[(d.getDay() + 6) % 7]
}

const todayYmd = computed(() => localYmd(nowDate.value))
const nowMinutes = computed(() => nowDate.value.getHours() * 60 + nowDate.value.getMinutes())

const writableCalendars = computed(() => calendars.value.filter(c => !c.readonly))

const defaultWritableCalendarKey = computed(() => {
  const first = writableCalendars.value[0]
  return first ? `${first.accountId}::${first.id}` : ''
})

const QUICK_DURATION_PRESETS = [30, 60, 90, 120] as const

function diffDateTimeLocalMinutes(startVal: string, endVal: string): number | null {
  const sIso = fromDateTimeLocalValue(startVal)
  const eIso = fromDateTimeLocalValue(endVal)
  if (!sIso || !eIso) return null
  return Math.round((new Date(eIso).getTime() - new Date(sIso).getTime()) / 60000)
}

function shiftDateTimeLocal(startVal: string, deltaMin: number): string {
  const sIso = fromDateTimeLocalValue(startVal)
  if (!sIso) return startVal
  const next = new Date(new Date(sIso).getTime() + deltaMin * 60000)
  return toDateTimeLocalValue(next.toISOString())
}

function formatDurationPresetLabel(min: number): string {
  if (min < 60) return t('calendarPanel.picker.durationMinutes', { n: min })
  const h = min / 60
  return t('calendarPanel.picker.durationHours', { n: Number.isInteger(h) ? h : h.toFixed(1) })
}

function updateEventDraftStart(nextStart: string) {
  if (!eventDraft.value) return
  const prevDur = diffDateTimeLocalMinutes(eventDraft.value.start, eventDraft.value.end)
  eventDraft.value.start = nextStart
  if (prevDur && prevDur > 0) {
    eventDraft.value.end = shiftDateTimeLocal(nextStart, prevDur)
  }
}

function applyEventDraftDuration(minutes: number) {
  if (!eventDraft.value?.start) return
  eventDraft.value.end = shiftDateTimeLocal(eventDraft.value.start, minutes)
}

function updateSlotDraftStart(nextStart: string) {
  if (!slotDraft.value) return
  const prevDur = diffDateTimeLocalMinutes(slotDraft.value.start, slotDraft.value.end)
  slotDraft.value.start = nextStart
  if (prevDur && prevDur > 0) {
    slotDraft.value.end = shiftDateTimeLocal(nextStart, prevDur)
  }
}

function applySlotDraftDuration(minutes: number) {
  if (!slotDraft.value?.start) return
  slotDraft.value.end = shiftDateTimeLocal(slotDraft.value.start, minutes)
}

function updateQuickCreateStart(nextStart: string) {
  if (!quickCreate.value) return
  const prevDur = diffDateTimeLocalMinutes(quickCreate.value.start, quickCreate.value.end)
  quickCreate.value.start = nextStart
  if (prevDur && prevDur > 0) {
    quickCreate.value.end = shiftDateTimeLocal(nextStart, prevDur)
  }
}

function applyQuickCreateDuration(minutes: number) {
  if (!quickCreate.value?.start) return
  quickCreate.value.end = shiftDateTimeLocal(quickCreate.value.start, minutes)
}

const eventDraftDurationMin = computed(() => {
  if (!eventDraft.value) return null
  return diffDateTimeLocalMinutes(eventDraft.value.start, eventDraft.value.end)
})

const eventDraftTimeInvalid = computed(() => {
  if (!selected.value || selected.value.kind !== 'event' || selected.value.event.allDay) return false
  const d = eventDraftDurationMin.value
  return d !== null && d <= 0
})

const slotDraftDurationMin = computed(() => {
  if (!slotDraft.value) return null
  return diffDateTimeLocalMinutes(slotDraft.value.start, slotDraft.value.end)
})

const slotDraftTimeInvalid = computed(() => {
  const d = slotDraftDurationMin.value
  return d !== null && d <= 0
})

const quickCreateDurationMin = computed(() => {
  if (!quickCreate.value) return null
  return diffDateTimeLocalMinutes(quickCreate.value.start, quickCreate.value.end)
})

const quickCreateTimeInvalid = computed(() => {
  if (!quickCreate.value) return false
  if (!isQuickCreateLocalTodo.value && quickCreate.value.allDay) {
    return Boolean(
      quickCreate.value.startDate &&
      quickCreate.value.endDate &&
      quickCreate.value.endDate < quickCreate.value.startDate
    )
  }
  const d = quickCreateDurationMin.value
  return d !== null && d <= 0
})

const writableCalendarOptions = computed<AppSelectOption[]>(() =>
  writableCalendars.value.map(cal => ({
    value: `${cal.accountId}::${cal.id}`,
    label: `${cal.name} (${cal.accountName})`,
  }))
)

const quickCreateCalendarOptions = computed<AppSelectOption[]>(() => [
  ...writableCalendarOptions.value,
  {
    value: LOCAL_TODO_CALENDAR_KEY,
    label: t('calendarPanel.quickCreate.localTodoOption'),
  },
])

const todoStatusOptions = computed<AppSelectOption[]>(() =>
  TODO_STATUSES.map(st => ({
    value: st,
    label: t(`todoPanel.status.${st}`),
  }))
)

const todoPriorityOptions = computed<AppSelectOption[]>(() => [
  { value: '', label: '—' },
  ...TODO_PRIORITIES.map(p => ({
    value: p,
    label: t(`todoPanel.priority.${p}`),
  })),
])

const allEventsWithOptimistic = computed(() =>
  optimisticCreatedEvents.value.length > 0
    ? [...events.value, ...optimisticCreatedEvents.value]
    : events.value
)

const weekLayout = computed(() =>
  buildWeekLayout({
    weekStart: weekStart.value,
    events: allEventsWithOptimistic.value,
    todos: todos.value,
    hiddenCalendarIds: hiddenCalendarIds.value,
    optimisticEventTimes: optimisticEventTimes.value,
  })
)

const dayLayout = computed(() =>
  buildDayLayout({
    day: activeDate.value,
    events: allEventsWithOptimistic.value,
    todos: todos.value,
    hiddenCalendarIds: hiddenCalendarIds.value,
    optimisticEventTimes: optimisticEventTimes.value,
  })
)

const timelineLayout = computed(() =>
  viewMode.value === 'day' ? dayLayout.value : weekLayout.value
)

const gridViewportHeight = ref<number>(0)
const configuredVisibleHours = computed(() => ({
  startHour: configStore.calendarDayStartHour ?? 8,
  endHour: configStore.calendarDayEndHour ?? 22,
}))
const effectiveVisibleHours = computed(() =>
  computeEffectiveVisibleHours({
    startHour: configuredVisibleHours.value.startHour,
    endHour: configuredVisibleHours.value.endHour,
    timedByDay: timelineLayout.value.timedByDay,
  })
)
const hourHeight = computed(() =>
  computeAdaptiveHourHeight({
    viewportHeight: gridViewportHeight.value > 12 ? gridViewportHeight.value - 12 : gridViewportHeight.value,
    visibleHours: effectiveVisibleHours.value.endHour - effectiveVisibleHours.value.startHour,
  })
)
const totalGridHeight = computed(() => 24 * hourHeight.value)

function isOffHour(hour: number): boolean {
  return hour < configuredVisibleHours.value.startHour || hour >= configuredVisibleHours.value.endHour
}

const monthLayout = computed(() =>
  buildMonthLayout({
    year: activeDate.value.getFullYear(),
    monthIndex: activeDate.value.getMonth(),
    events: allEventsWithOptimistic.value,
    todos: todos.value,
    hiddenCalendarIds: hiddenCalendarIds.value,
    optimisticEventTimes: optimisticEventTimes.value,
  })
)

const quickCreateColor = computed(() => {
  const qc = quickCreate.value
  if (!qc) return 'var(--accent-primary)'
  if (qc.targetCalendarKey === LOCAL_TODO_CALENDAR_KEY) return DEFAULT_TODO_BLOCK_COLOR
  const [accountId, ...calParts] = qc.targetCalendarKey.split('::')
  const calId = calParts.join('::')
  const cal = calendars.value.find(c => c.accountId === accountId && c.id === calId)
  return cal ? resolveCalendarColor(cal.color, cal.id) : 'var(--accent-primary)'
})

const quickCreateDraftTitle = computed(() => {
  const title = quickCreate.value?.title.trim()
  return title || t('calendarPanel.quickCreate.untitledDraft')
})

const quickCreateDraftTimedByDay = computed<Record<string, DraftTimedBlock[]>>(() => {
  const qc = quickCreate.value
  if (!qc) return {}
  if (viewMode.value !== 'week' && viewMode.value !== 'day') return {}
  if (!isQuickCreateLocalTodo.value && qc.allDay) return {}
  const segments = computeDraftTimedBlocks({
    startIso: fromDateTimeLocalValue(qc.start),
    endIso: fromDateTimeLocalValue(qc.end),
    dayYmds: timelineLayout.value.dayYmds,
  })
  const map: Record<string, DraftTimedBlock[]> = {}
  for (const seg of segments) {
    if (!map[seg.dayYmd]) map[seg.dayYmd] = []
    map[seg.dayYmd].push(seg)
  }
  return map
})

const quickCreateDraftAllDayYmds = computed<Set<string>>(() => {
  const qc = quickCreate.value
  if (!qc || isQuickCreateLocalTodo.value || !qc.allDay) return new Set()
  const dayYmds =
    viewMode.value === 'month'
      ? monthLayout.value.cells.map(c => c.ymd)
      : timelineLayout.value.dayYmds
  return computeDraftAllDayYmds({
    startDate: qc.startDate,
    endDate: qc.endDate,
    dayYmds,
  })
})

const quickCreateDraftMonthYmds = computed<Set<string>>(() => {
  const qc = quickCreate.value
  if (!qc || viewMode.value !== 'month') return new Set()
  if (!isQuickCreateLocalTodo.value && qc.allDay) {
    return quickCreateDraftAllDayYmds.value
  }
  const segments = computeDraftTimedBlocks({
    startIso: fromDateTimeLocalValue(qc.start),
    endIso: fromDateTimeLocalValue(qc.end),
    dayYmds: monthLayout.value.cells.map(c => c.ymd),
  })
  return new Set(segments.map(s => s.dayYmd))
})

const quickCreateDraftMonthTimeLabel = computed(() => {
  const qc = quickCreate.value
  if (!qc) return ''
  if (!isQuickCreateLocalTodo.value && qc.allDay) return t('calendarPanel.list.allDay')
  const startIso = fromDateTimeLocalValue(qc.start)
  if (!startIso) return ''
  return formatHm(new Date(startIso))
})

const effectiveScheduleMode = computed<ScheduleViewMode>(() =>
  viewMode.value === 'todos' ? lastScheduleView.value : viewMode.value
)

const monthLabel = computed(() => {
  if (effectiveScheduleMode.value === 'day') {
    const d = activeDate.value
    const wk = t(`calendarPanel.weekdays.${weekdayKeyForDate(d)}`)
    if (locale.value.startsWith('zh')) {
      return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${wk}`
    }
    return `${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(d)} · ${wk}`
  }
  if (effectiveScheduleMode.value === 'month') {
    const d = activeDate.value
    if (locale.value.startsWith('zh')) {
      return `${d.getFullYear()}年${d.getMonth() + 1}月`
    }
    return new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' }).format(d)
  }
  // 周视图 / 列表视图：以本周周四所在年月作为本周归属主月份，参照企微顶栏只显示年月
  const anchor = weekLayout.value.days[3] ?? weekLayout.value.days[0]
  if (locale.value.startsWith('zh')) {
    return `${anchor.getFullYear()}年${anchor.getMonth() + 1}月`
  }
  return new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' }).format(anchor)
})

const prevNavTitle = computed(() => {
  if (effectiveScheduleMode.value === 'day') return t('calendarPanel.prevDay')
  if (effectiveScheduleMode.value === 'month') return t('calendarPanel.prevMonth')
  return t('calendarPanel.prevWeek')
})

const nextNavTitle = computed(() => {
  if (effectiveScheduleMode.value === 'day') return t('calendarPanel.nextDay')
  if (effectiveScheduleMode.value === 'month') return t('calendarPanel.nextMonth')
  return t('calendarPanel.nextWeek')
})

const miniMonthLabel = computed(() => {
  const { year, month } = miniMonth.value
  if (locale.value.startsWith('zh')) {
    return `${year}年${month + 1}月`
  }
  return new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' }).format(new Date(year, month, 1))
})

const miniCalendarCells = computed<MiniCalendarCell[]>(() =>
  buildMiniMonthGrid(miniMonth.value.year, miniMonth.value.month)
)

const miniCalendarWeeks = computed<MiniCalendarCell[][]>(() => {
  const cells = miniCalendarCells.value
  const weeks: MiniCalendarCell[][] = []
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7))
  }
  return weeks
})

const activeWeekStartYmd = computed(() => localYmd(weekStart.value))

const miniMarkedYmds = computed(() =>
  collectMarkedYmdsInRange({
    days: miniCalendarCells.value.map(c => c.date),
    events: optimisticCreatedEvents.value.length > 0
      ? [...miniMonthEvents.value, ...optimisticCreatedEvents.value]
      : miniMonthEvents.value,
    todos: todos.value,
    hiddenCalendarIds: hiddenCalendarIds.value,
    optimisticEventTimes: optimisticEventTimes.value,
  })
)

const syncStatusText = computed(() => {
  if (syncing.value) return t('calendarPanel.syncing')
  if (!lastSyncedAt.value) return t('calendarPanel.neverSynced')
  const diffMin = Math.floor((nowDate.value.getTime() - lastSyncedAt.value) / 60000)
  if (diffMin < 1) return t('calendarPanel.syncedJustNow')
  if (diffMin < 60) return t('calendarPanel.syncedMinutesAgo', { n: diffMin })
  return t('calendarPanel.syncedHoursAgo', { n: Math.floor(diffMin / 60) })
})

/** 左侧待办池：只列未完成待办，按紧急度排序（已逾期 → 即将到期 → 优先级 → 创建时间） */
const activePoolTodos = computed(() => {
  const now = nowDate.value
  const today = todayYmd.value
  const priorityOrder: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 }
  const active = todos.value.filter(item => item.status === 'pending' || item.status === 'in_progress')

  return [...active].sort((a, b) => {
    const aDue = extractDueYmd(a.dueDate)
    const bDue = extractDueYmd(b.dueDate)
    const aOverdue = aDue ? aDue < today : false
    const bOverdue = bDue ? bDue < today : false
    if (aOverdue !== bOverdue) return aOverdue ? -1 : 1

    const aSoon = aDue ? (aDue <= localYmd(addDays(now, 2))) : false
    const bSoon = bDue ? (bDue <= localYmd(addDays(now, 2))) : false
    if (aSoon !== bSoon) return aSoon ? -1 : 1

    const ap = a.priority ? (priorityOrder[a.priority] ?? 2) : 2
    const bp = b.priority ? (priorityOrder[b.priority] ?? 2) : 2
    if (ap !== bp) return ap - bp

    if (aDue && bDue && aDue !== bDue) return aDue.localeCompare(bDue)
    if (aDue && !bDue) return -1
    if (!aDue && bDue) return 1
    return a.createdAt.localeCompare(b.createdAt)
  })
})

function todoUrgencyClass(item: TodoItem): string {
  const due = extractDueYmd(item.dueDate)
  if (!due) {
    if (item.priority === 'urgent') return 'urgency-alert'
    if (item.priority === 'high') return 'urgency-watch'
    return 'urgency-none'
  }
  if (due < todayYmd.value) return 'urgency-alert'
  const diffDays = Math.ceil((new Date(`${due}T23:59:59`).getTime() - nowDate.value.getTime()) / (24 * 60 * 60 * 1000))
  if (diffDays <= 2) return 'urgency-alert'
  if (diffDays <= 7) return 'urgency-watch'
  return 'urgency-relaxed'
}

function scheduledBlockCount(item: TodoItem): number {
  return (item.journal ?? []).filter(j => j.kind === 'scheduled' && !!j.start).length
}

/** 选中的待办对象（响应式跟踪刷新） */
const selectedTodo = computed<TodoItem | null>(() => {
  if (!selected.value || (selected.value.kind !== 'todo-block' && selected.value.kind !== 'todo')) return null
  const todoId = selected.value.todoId
  return todos.value.find(item => item.id === todoId) ?? null
})

const selectedJournalEntry = computed<TodoJournalEntry | null>(() => {
  if (!selected.value || selected.value.kind !== 'todo-block' || !selectedTodo.value) return null
  const entryId = selected.value.entryId
  return (selectedTodo.value.journal ?? []).find(j => j.id === entryId && j.kind === 'scheduled') ?? null
})

// 拖动当前已选中的待办块后，保持右侧抽屉起止时间输入框同步
watch(selectedJournalEntry, entry => {
  if (!entry || !slotDraft.value) return
  if (entry.start) slotDraft.value.start = toDateTimeLocalValue(entry.start)
  if (entry.end) slotDraft.value.end = toDateTimeLocalValue(entry.end)
})

const selectedEventLockedReason = computed(() => {
  if (!selected.value || selected.value.kind !== 'event') return null
  const ev = selected.value.event
  if (ev.readonly) return 'readonly'
  if (ev.isExternalOrganizer) return 'external'
  return null
})

// 重复日程作用范围确认弹窗（仅这一场 / 整个系列）
const recurringScopePrompt = ref<{
  mode: 'move' | 'edit' | 'delete'
  title: string
  resolve: (scope: CalendarRecurrenceScope | null) => void
} | null>(null)

function askRecurrenceScope(
  mode: 'move' | 'edit' | 'delete',
  title: string
): Promise<CalendarRecurrenceScope | null> {
  if (recurringScopePrompt.value) {
    recurringScopePrompt.value.resolve(null)
    recurringScopePrompt.value = null
  }
  return new Promise(resolve => {
    recurringScopePrompt.value = { mode, title, resolve }
  })
}

function resolveRecurringScope(scope: CalendarRecurrenceScope | null) {
  const prompt = recurringScopePrompt.value
  recurringScopePrompt.value = null
  prompt?.resolve(scope)
}

const hasAllDayRowContent = computed(() =>
  timelineLayout.value.dayYmds.some(
    ymd => (timelineLayout.value.allDayByDay[ymd]?.length ?? 0) > 0 || quickCreateDraftAllDayYmds.value.has(ymd)
  )
)

// ==================== 数据加载（缓存秒开 + 后台增量同步） ====================

let loadSeq = 0
let manualSyncSeq = 0
let miniLoadSeq = 0

const currentViewBounds = computed<{ start: string; end: string }>(() => {
  if (viewMode.value === 'month') {
    const cells = monthLayout.value.cells
    const start = cells[0].date
    const end = addDays(cells[cells.length - 1].date, 1)
    return { start: start.toISOString(), end: new Date(end.getTime() - 1).toISOString() }
  }
  const start = weekStart.value
  const end = addDays(start, 7)
  return { start: start.toISOString(), end: new Date(end.getTime() - 1).toISOString() }
})

const dataRangeKey = computed(() => `${currentViewBounds.value.start}::${currentViewBounds.value.end}`)

async function loadMiniMonthEvents() {
  const cells = miniCalendarCells.value
  if (cells.length === 0) return
  const seq = ++miniLoadSeq
  const start = cells[0].date
  const end = addDays(cells[cells.length - 1].date, 1)
  try {
    const cached = await window.electronAPI.calendar.listEvents({
      start: start.toISOString(),
      end: new Date(end.getTime() - 1).toISOString(),
      cacheOnly: true,
    })
    if (seq !== miniLoadSeq) return
    miniMonthEvents.value = cached.events
  } catch (err) {
    console.error('Mini calendar cache read failed:', err)
  }
}

async function loadTodos() {
  try {
    todos.value = await window.electronAPI.todo.list({ status: 'all', includeDone: true })
  } catch (err) {
    console.error('Failed to load todos in calendar panel:', err)
  }
}

async function loadWeekEvents(options: { sync?: boolean; silent?: boolean } = {}) {
  const seq = ++loadSeq
  const bounds = currentViewBounds.value

  // 1. 秒开：立刻读本地缓存
  try {
    const cached = await window.electronAPI.calendar.listEvents({
      start: bounds.start,
      end: bounds.end,
      cacheOnly: true,
    })
    if (seq !== loadSeq) return
    accounts.value = cached.accounts
    calendars.value = cached.calendars
    events.value = cached.events
    lastSyncedAt.value = cached.lastSyncedAt
    void loadMiniMonthEvents()
  } catch (err) {
    console.error('Calendar cache read failed:', err)
  } finally {
    if (seq === loadSeq) loading.value = false
  }

  // 2. 如果配置了外部账户且需要同步，后台静默增量同步；仅显式手动刷新时展示前景同步态
  if (options.sync && accounts.value.length > 0) {
    const showSyncIndicator = !options.silent
    const myManualSyncSeq = showSyncIndicator ? ++manualSyncSeq : 0
    if (showSyncIndicator) {
      syncing.value = true
    }
    syncError.value = null
    try {
      const fresh = await window.electronAPI.calendar.listEvents({
        start: bounds.start,
        end: bounds.end,
        cacheOnly: false,
      })
      if (seq !== loadSeq) return
      accounts.value = fresh.accounts
      calendars.value = fresh.calendars
      events.value = fresh.events
      lastSyncedAt.value = fresh.lastSyncedAt
      void loadMiniMonthEvents()
      if (fresh.error) {
        syncError.value = fresh.error
        if (!options.silent) {
          toast.error(t('calendarPanel.toast.syncFailed', { reason: fresh.error }))
        }
      }
    } catch (err) {
      if (seq === loadSeq) {
        const reason = err instanceof Error ? err.message : String(err)
        syncError.value = reason
        if (!options.silent) {
          toast.error(t('calendarPanel.toast.syncFailed', { reason }))
        }
      }
    } finally {
      if (showSyncIndicator && myManualSyncSeq === manualSyncSeq) {
        syncing.value = false
      }
    }
  }
}

async function refreshAll(sync = true, silent = false) {
  await Promise.all([loadTodos(), loadWeekEvents({ sync, silent })])
}

// 可见区间变化（翻日跨周 / 翻周 / 切入月视图 / 翻月）时立即重拉（缓存秒开 + 后台静默增量同步）
watch(dataRangeKey, () => {
  void loadWeekEvents({ sync: true, silent: true })
})

// 迷你月历翻月时仅查本地缓存刷新日程标记，无网络请求
watch(miniMonth, () => {
  void loadMiniMonthEvents()
})

function syncMiniMonthToWeek(monday: Date) {
  const anchor = addDays(monday, 3)
  miniMonth.value = { year: anchor.getFullYear(), month: anchor.getMonth() }
}

function goPrevRange() {
  const mode = effectiveScheduleMode.value
  if (mode === 'day') {
    const next = addDays(activeDate.value, -1)
    activeDate.value = next
    miniMonth.value = { year: next.getFullYear(), month: next.getMonth() }
    selectedMiniYmd.value = localYmd(next)
  } else if (mode === 'month') {
    const next = new Date(activeDate.value.getFullYear(), activeDate.value.getMonth() - 1, 1)
    activeDate.value = next
    miniMonth.value = { year: next.getFullYear(), month: next.getMonth() }
    selectedMiniYmd.value = null
  } else {
    const nextMonday = addDays(weekStart.value, -7)
    activeDate.value = nextMonday
    syncMiniMonthToWeek(nextMonday)
    selectedMiniYmd.value = null
  }
  if (viewMode.value === 'todos') switchViewMode(lastScheduleView.value)
}

function goNextRange() {
  const mode = effectiveScheduleMode.value
  if (mode === 'day') {
    const next = addDays(activeDate.value, 1)
    activeDate.value = next
    miniMonth.value = { year: next.getFullYear(), month: next.getMonth() }
    selectedMiniYmd.value = localYmd(next)
  } else if (mode === 'month') {
    const next = new Date(activeDate.value.getFullYear(), activeDate.value.getMonth() + 1, 1)
    activeDate.value = next
    miniMonth.value = { year: next.getFullYear(), month: next.getMonth() }
    selectedMiniYmd.value = null
  } else {
    const nextMonday = addDays(weekStart.value, 7)
    activeDate.value = nextMonday
    syncMiniMonthToWeek(nextMonday)
    selectedMiniYmd.value = null
  }
  if (viewMode.value === 'todos') switchViewMode(lastScheduleView.value)
}

function goToday() {
  const now = startOfDay(new Date())
  activeDate.value = now
  miniMonth.value = { year: now.getFullYear(), month: now.getMonth() }
  selectedMiniYmd.value = localYmd(now)
  if (viewMode.value === 'todos') switchViewMode(lastScheduleView.value)
  nextTick(() => scrollToWorkHours())
}

function shiftMiniMonth(delta: number) {
  const next = new Date(miniMonth.value.year, miniMonth.value.month + delta, 1)
  miniMonth.value = { year: next.getFullYear(), month: next.getMonth() }
}

function openDayViewForDate(d: Date) {
  const target = startOfDay(d)
  activeDate.value = target
  selectedMiniYmd.value = localYmd(target)
  miniMonth.value = { year: target.getFullYear(), month: target.getMonth() }
  switchViewMode('day')
}

function selectMiniDate(cell: MiniCalendarCell) {
  selectedMiniYmd.value = cell.ymd
  activeDate.value = startOfDay(cell.date)
  if (!cell.isCurrentMonth) {
    miniMonth.value = { year: cell.date.getFullYear(), month: cell.date.getMonth() }
  }
  if (viewMode.value === 'todos') {
    switchViewMode(lastScheduleView.value)
  }
  if (viewMode.value === 'list') {
    nextTick(() => {
      const target = document.querySelector<HTMLElement>(`.agenda-day[data-ymd="${cell.ymd}"]`)
      target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }
}

const savedGridScrollTop = ref<number | null>(null)
const userHasManuallyScrolled = ref(false)
let ignoreProgrammaticScroll = false
let gridResizeObserver: ResizeObserver | null = null

function syncGridViewportHeight(el: HTMLElement | null) {
  const h = el ? el.clientHeight : 0
  if (h > 0 && h !== gridViewportHeight.value) {
    gridViewportHeight.value = h
  }
}

watch(
  gridScrollRef,
  (el, prev) => {
    if (gridResizeObserver && prev) {
      gridResizeObserver.unobserve(prev)
    }
    if (!el) return
    syncGridViewportHeight(el)
    if (typeof ResizeObserver !== 'undefined') {
      if (!gridResizeObserver) {
        gridResizeObserver = new ResizeObserver(() => {
          syncGridViewportHeight(gridScrollRef.value)
        })
      }
      gridResizeObserver.observe(el)
    }
    if (!userHasManuallyScrolled.value) {
      nextTick(() => scrollToWorkHours())
    }
  },
  { flush: 'post' }
)

watch(
  () => [loading.value, viewMode.value] as const,
  ([isLoading, mode]) => {
    if (!isLoading && (mode === 'week' || mode === 'day')) {
      nextTick(() => {
        if (!gridScrollRef.value) return
        syncGridViewportHeight(gridScrollRef.value)
        if (userHasManuallyScrolled.value && savedGridScrollTop.value != null) {
          applyProgrammaticScroll(savedGridScrollTop.value)
        } else {
          scrollToWorkHours()
        }
      })
    }
  }
)

watch(
  () => [activeYmd.value, configuredVisibleHours.value.startHour, configuredVisibleHours.value.endHour] as const,
  () => {
    userHasManuallyScrolled.value = false
    nextTick(() => scrollToWorkHours())
  }
)

watch(
  () => [effectiveVisibleHours.value.startHour, effectiveVisibleHours.value.endHour, hourHeight.value] as const,
  () => {
    if (!userHasManuallyScrolled.value) {
      nextTick(() => scrollToWorkHours())
    }
  }
)

function applyProgrammaticScroll(target: number) {
  const el = gridScrollRef.value
  if (!el) return
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(target)))
  if (Math.abs(el.scrollTop - clamped) < 1) {
    savedGridScrollTop.value = clamped
    return
  }
  ignoreProgrammaticScroll = true
  el.scrollTop = clamped
  savedGridScrollTop.value = clamped
  requestAnimationFrame(() => {
    ignoreProgrammaticScroll = false
  })
}

function onGridScroll(ev: Event) {
  const el = ev.target as HTMLElement | null
  if (el) {
    savedGridScrollTop.value = el.scrollTop
    if (!ignoreProgrammaticScroll) {
      userHasManuallyScrolled.value = true
    }
  }
  if (quickCreate.value) {
    updateQuickCreatePopoverPosition()
  }
}

function scrollToWorkHours() {
  if (!gridScrollRef.value) return
  const startHour = effectiveVisibleHours.value.startHour
  const target = startHour > 0 ? Math.max(0, startHour * hourHeight.value - 8) : 0
  applyProgrammaticScroll(target)
}

function toggleCalendarVisibility(calId: string) {
  const next = new Set(hiddenCalendarIds.value)
  if (next.has(calId)) next.delete(calId)
  else next.add(calId)
  hiddenCalendarIds.value = next
}

// ==================== 待办快捷操作 ====================

async function handleCreatePoolTodo() {
  const title = newTodoTitle.value.trim()
  if (!title || creatingTodo.value) return
  creatingTodo.value = true
  try {
    await window.electronAPI.todo.create({ title })
    newTodoTitle.value = ''
    await loadTodos()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    creatingTodo.value = false
  }
}

async function toggleTodoDone(todo: TodoItem, ev?: Event) {
  ev?.stopPropagation()
  const isDone = todo.status === 'completed'
  try {
    if (isDone) {
      await window.electronAPI.todo.update(todo.id, { status: 'pending' })
    } else {
      await window.electronAPI.todo.complete(todo.id)
    }
    await loadTodos()
    if (selected.value?.kind === 'todo' && selected.value.todoId === todo.id && todoDraft.value) {
      const fresh = todos.value.find(item => item.id === todo.id)
      if (fresh) todoDraft.value.status = fresh.status
    }
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  }
}

// ==================== HTML5 拖拽：待办池 / 顶部截止区 → 周视图时间轴 ====================

function onTodoDragStart(todo: TodoItem, ev: DragEvent) {
  externalDragTodoId.value = todo.id
  if (ev.dataTransfer) {
    ev.dataTransfer.effectAllowed = 'copy'
    ev.dataTransfer.setData('text/sailfish-todo-id', todo.id)
    ev.dataTransfer.setData('text/plain', todo.title)
  }
}

function onTodoDragEnd() {
  externalDragTodoId.value = null
  dropPreview.value = null
  monthDropTargetYmd.value = null
}

function computeMinutesFromClientY(clientY: number, colEl: HTMLElement): number {
  const rect = colEl.getBoundingClientRect()
  const offsetY = Math.max(0, Math.min(totalGridHeight.value, clientY - rect.top))
  return snapMinutes((offsetY / hourHeight.value) * 60, 15)
}

function computeSlotStartFromClientY(clientY: number, colEl: HTMLElement): number {
  const rect = colEl.getBoundingClientRect()
  const offsetY = Math.max(0, Math.min(totalGridHeight.value - 1, clientY - rect.top))
  return Math.max(0, Math.min(24 * 60 - MIN_BLOCK_MINUTES, floorSnapMinutes((offsetY / hourHeight.value) * 60, 15)))
}

function onDayColumnPointerMove(dayYmd: string, ev: PointerEvent) {
  if (activePointer.value || quickCreate.value || externalDragTodoId.value) {
    hoverSlot.value = null
    return
  }
  const target = ev.target as HTMLElement | null
  if (target?.closest('.time-block')) {
    hoverSlot.value = null
    return
  }
  const colEl = ev.currentTarget as HTMLElement
  const duration = defaultEventDurationMinutes.value
  const rawStart = computeSlotStartFromClientY(ev.clientY, colEl)
  const startMin = Math.max(0, Math.min(24 * 60 - duration, rawStart))
  const endMin = Math.min(24 * 60, startMin + duration)
  const cur = hoverSlot.value
  if (cur && cur.dayYmd === dayYmd && cur.startMin === startMin && cur.endMin === endMin) return
  hoverSlot.value = { dayYmd, startMin, endMin }
}

function onDayColumnPointerLeave(dayYmd: string) {
  if (hoverSlot.value?.dayYmd === dayYmd) {
    hoverSlot.value = null
  }
}

function onMonthCellDragOver(dayYmd: string, ev: DragEvent) {
  if (!externalDragTodoId.value && !ev.dataTransfer?.types.includes('text/sailfish-todo-id')) return
  ev.preventDefault()
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'
  monthDropTargetYmd.value = dayYmd
}

function onMonthCellDragLeave(dayYmd: string, ev: DragEvent) {
  const current = ev.currentTarget as HTMLElement
  if (ev.relatedTarget && current.contains(ev.relatedTarget as Node)) return
  if (monthDropTargetYmd.value === dayYmd) {
    monthDropTargetYmd.value = null
  }
}

async function onMonthCellDrop(dayYmd: string, ev: DragEvent) {
  ev.preventDefault()
  const todoId = externalDragTodoId.value || ev.dataTransfer?.getData('text/sailfish-todo-id')
  externalDragTodoId.value = null
  monthDropTargetYmd.value = null
  if (!todoId) return
  const todo = todos.value.find(item => item.id === todoId)
  if (!todo) return
  const startDate = buildDateFromYmdMinutes(dayYmd, 9 * 60)
  const endDate = buildDateFromYmdMinutes(dayYmd, 10 * 60)
  try {
    await window.electronAPI.todo.appendJournal(todo.id, {
      kind: 'scheduled',
      start: startDate.toISOString(),
      end: endDate.toISOString(),
    })
    await loadTodos()
    toast.success(t('calendarPanel.toast.todoScheduled', { title: todo.title }))
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  }
}

function onMonthCellClick(cell: MiniCalendarCell) {
  if (selected.value) {
    closeDetail()
    return
  }
  const duration = defaultEventDurationMinutes.value
  const now = new Date()
  const rawStart = cell.ymd === todayYmd.value
    ? Math.min(23, now.getHours() + 1) * 60
    : 9 * 60
  const startMin = Math.max(0, Math.min(24 * 60 - duration, rawStart))
  openQuickCreate(cell.ymd, startMin, Math.min(24 * 60, startMin + duration))
}

function openMonthItemDetail(item: MonthDayItem) {
  if (item.allDayItem) {
    openAllDayDetail(item.allDayItem)
  } else if (item.block) {
    openBlockDetail(item.block)
  } else if (item.event) {
    openEventDetail(item.event)
  } else if (item.todo) {
    openTodoDetail(item.todo)
  }
}

function onDayColumnDragOver(dayYmd: string, ev: DragEvent) {
  if (!externalDragTodoId.value && !ev.dataTransfer?.types.includes('text/sailfish-todo-id')) return
  ev.preventDefault()
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'
  const colEl = ev.currentTarget as HTMLElement
  const rawStart = computeMinutesFromClientY(ev.clientY, colEl)
  const startMin = Math.max(0, Math.min(24 * 60 - DEFAULT_DROP_DURATION_MIN, rawStart))
  const todo = todos.value.find(item => item.id === externalDragTodoId.value)
  dropPreview.value = {
    dayYmd,
    startMin,
    endMin: startMin + DEFAULT_DROP_DURATION_MIN,
    title: todo?.title ?? '',
  }
}

function onDayColumnDragLeave(dayYmd: string, ev: DragEvent) {
  const current = ev.currentTarget as HTMLElement
  if (ev.relatedTarget && current.contains(ev.relatedTarget as Node)) return
  if (dropPreview.value?.dayYmd === dayYmd) {
    dropPreview.value = null
  }
}

function buildDateFromYmdMinutes(ymd: string, minutes: number): Date {
  const [y, m, d] = ymd.split('-').map(Number)
  const h = Math.floor(minutes / 60)
  const min = minutes % 60
  return new Date(y, m - 1, d, h, min, 0, 0)
}

async function onDayColumnDrop(dayYmd: string, ev: DragEvent) {
  ev.preventDefault()
  const todoId = externalDragTodoId.value || ev.dataTransfer?.getData('text/sailfish-todo-id')
  const colEl = ev.currentTarget as HTMLElement
  const rawStart = computeMinutesFromClientY(ev.clientY, colEl)
  const startMin = Math.max(0, Math.min(24 * 60 - DEFAULT_DROP_DURATION_MIN, rawStart))
  const endMin = startMin + DEFAULT_DROP_DURATION_MIN

  externalDragTodoId.value = null
  dropPreview.value = null
  if (!todoId) return

  const todo = todos.value.find(item => item.id === todoId)
  if (!todo) return

  const startDate = buildDateFromYmdMinutes(dayYmd, startMin)
  const endDate = buildDateFromYmdMinutes(dayYmd, endMin)

  try {
    await window.electronAPI.todo.appendJournal(todo.id, {
      kind: 'scheduled',
      start: startDate.toISOString(),
      end: endDate.toISOString(),
    })
    await loadTodos()
    toast.success(t('calendarPanel.toast.todoScheduled', { title: todo.title }))
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  }
}

// ==================== 画布 Pointer 交互（挪动 / 拉边改时长 / 框选新建） ====================

function onBlockPointerDown(
  block: PositionedTimelineBlock,
  dayIndex: number,
  mode: 'move' | 'resize',
  ev: PointerEvent
) {
  if (ev.button !== 0) return
  ev.stopPropagation()

  // 乐观同步中的临时日程暂不触发拖拽或打开详情，等数秒后落盘完毕即可正常交互
  if (isOptimisticBlock(block)) return

  // 锁定块不可拖动，直接走点击看详情
  if (block.lockReason) {
    openBlockDetail(block)
    return
  }

  activePointer.value = {
    mode,
    block,
    originClientX: ev.clientX,
    originClientY: ev.clientY,
    originStartMin: block.startMin,
    originEndMin: block.endMin,
    originDayIndex: dayIndex,
    currentDayIndex: dayIndex,
    currentStartMin: block.startMin,
    currentEndMin: block.endMin,
    moved: false,
  }
  window.addEventListener('pointermove', onWindowPointerMove)
  window.addEventListener('pointerup', onWindowPointerUp)
}

function onEmptyGridPointerDown(dayIndex: number, dayYmd: string, ev: PointerEvent) {
  if (ev.button !== 0) return
  hoverSlot.value = null
  // 若有弹窗或抽屉点空白先关闭
  if (quickCreate.value) {
    closeQuickCreate()
    return
  }
  const colEl = ev.currentTarget as HTMLElement
  const duration = defaultEventDurationMinutes.value
  const anchorMin = Math.max(0, Math.min(24 * 60 - duration, computeSlotStartFromClientY(ev.clientY, colEl)))
  activePointer.value = {
    mode: 'create',
    dayIndex,
    dayYmd,
    anchorMin,
    currentMin: Math.min(24 * 60, anchorMin + duration),
    moved: false,
  }
  window.addEventListener('pointermove', onWindowPointerMove)
  window.addEventListener('pointerup', onWindowPointerUp)
}

function onWindowPointerMove(ev: PointerEvent) {
  const ptr = activePointer.value
  if (!ptr) return

  if (ptr.mode === 'create') {
    const area = columnsAreaRef.value
    if (!area) return
    const rect = area.getBoundingClientRect()
    const offsetY = Math.max(0, Math.min(totalGridHeight.value, ev.clientY - rect.top))
    const targetMin = snapMinutes((offsetY / hourHeight.value) * 60, 15)
    if (Math.abs(targetMin - ptr.anchorMin) >= 15) {
      ptr.moved = true
    }
    ptr.currentMin = Math.max(0, Math.min(24 * 60, targetMin))
    return
  }

  const dx = ev.clientX - ptr.originClientX
  const dy = ev.clientY - ptr.originClientY
  if (!ptr.moved && Math.hypot(dx, dy) > 4) {
    ptr.moved = true
  }
  if (!ptr.moved) return

  const deltaMin = snapMinutes((dy / hourHeight.value) * 60, 15)

  if (ptr.mode === 'resize') {
    const nextEnd = Math.max(
      ptr.originStartMin + MIN_BLOCK_MINUTES,
      Math.min(24 * 60, ptr.originEndMin + deltaMin)
    )
    ptr.currentEndMin = nextEnd
  } else {
    const duration = Math.max(MIN_BLOCK_MINUTES, ptr.originEndMin - ptr.originStartMin)
    const nextStart = Math.max(0, Math.min(24 * 60 - duration, ptr.originStartMin + deltaMin))
    ptr.currentStartMin = nextStart
    ptr.currentEndMin = nextStart + duration

    // 支持横向跨天拖拽（日视图下只有 1 列，自动保持在当天）
    const area = columnsAreaRef.value
    const colCount = timelineLayout.value.dayYmds.length
    if (area && colCount > 1) {
      const rect = area.getBoundingClientRect()
      const colWidth = rect.width / colCount
      if (colWidth > 0) {
        const idx = Math.floor((ev.clientX - rect.left) / colWidth)
        ptr.currentDayIndex = Math.max(0, Math.min(colCount - 1, idx))
      }
    }
  }
}

async function onWindowPointerUp() {
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  const ptr = activePointer.value
  activePointer.value = null
  if (!ptr) return

  if (ptr.mode === 'create') {
    if (!ptr.moved) {
      // 若右侧详情抽屉正开着，先单击关闭抽屉，避免误弹新建框
      if (selected.value) {
        selected.value = null
        return
      }
      const duration = defaultEventDurationMinutes.value
      const startMin = Math.min(ptr.anchorMin, 24 * 60 - MIN_BLOCK_MINUTES)
      const endMin = Math.min(24 * 60, startMin + duration)
      openQuickCreate(ptr.dayYmd, startMin, Math.max(startMin + MIN_BLOCK_MINUTES, endMin))
      return
    }
    const startMin = Math.min(ptr.anchorMin, ptr.currentMin)
    const endMin = Math.max(startMin + MIN_BLOCK_MINUTES, Math.max(ptr.anchorMin, ptr.currentMin))
    openQuickCreate(ptr.dayYmd, startMin, Math.min(24 * 60, endMin))
    return
  }

  if (!ptr.moved) {
    openBlockDetail(ptr.block)
    return
  }

  const unchanged =
    ptr.currentDayIndex === ptr.originDayIndex &&
    ptr.currentStartMin === ptr.originStartMin &&
    ptr.currentEndMin === ptr.originEndMin
  if (unchanged) return

  const targetYmd = timelineLayout.value.dayYmds[ptr.currentDayIndex]
  const nextStartIso = buildDateFromYmdMinutes(targetYmd, ptr.currentStartMin).toISOString()
  const nextEndIso = buildDateFromYmdMinutes(targetYmd, ptr.currentEndMin).toISOString()

  await commitBlockTimeChange(ptr.block, nextStartIso, nextEndIso)
}

async function commitBlockTimeChange(block: PositionedTimelineBlock, nextStartIso: string, nextEndIso: string) {
  // 纯本地待办时间块：直接落盘 TODO.json，零网络延迟
  if (block.kind === 'todo-block' && block.todo && block.journalEntry) {
    try {
      await window.electronAPI.todo.updateJournal(block.todo.id, block.journalEntry.id, {
        start: nextStartIso,
        end: nextEndIso,
      })
      await loadTodos()
      toast.success(t('calendarPanel.toast.slotUpdated'))
    } catch (err) {
      toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
    }
    return
  }

  // 外部日程 / 已同步到外部日历的待办块：乐观更新 + 回读核对 + 失败自动弹回
  const ev = block.event
  if (!ev) return
  optimisticEventTimes.value = {
    ...optimisticEventTimes.value,
    [ev.occurrenceKey]: { start: nextStartIso, end: nextEndIso },
  }

  let scope: CalendarRecurrenceScope | undefined
  if (ev.isRecurring) {
    const picked = await askRecurrenceScope('move', ev.title)
    if (!picked) {
      const copy = { ...optimisticEventTimes.value }
      delete copy[ev.occurrenceKey]
      optimisticEventTimes.value = copy
      return
    }
    scope = picked
  }

  try {
    const res = await window.electronAPI.calendar.updateEvent({
      accountId: ev.accountId,
      calendarId: ev.calendarId,
      eventId: ev.uid,
      eventUrl: ev.eventUrl,
      start: nextStartIso,
      end: nextEndIso,
      ...(scope ? { scope } : {}),
      ...(scope === 'single' ? { recurrenceId: ev.recurrenceId || ev.start } : {}),
      ...(scope === 'series' ? { occurrenceStart: ev.start } : {}),
    })

    if (!res.ok) {
      // 弹回原位
      const copy = { ...optimisticEventTimes.value }
      delete copy[ev.occurrenceKey]
      optimisticEventTimes.value = copy
      toast.error(t('calendarPanel.toast.eventMoveFailed', { reason: res.message }))
      return
    }

    if (block.kind === 'linked-todo-event' && block.todo && block.journalEntry) {
      await window.electronAPI.todo.updateJournal(block.todo.id, block.journalEntry.id, {
        start: nextStartIso,
        end: nextEndIso,
      })
      await loadTodos()
    }

    await loadWeekEvents({ sync: false })
    const copy = { ...optimisticEventTimes.value }
    delete copy[ev.occurrenceKey]
    optimisticEventTimes.value = copy
    toast.success(t('calendarPanel.toast.eventMoved'))
  } catch (err) {
    const copy = { ...optimisticEventTimes.value }
    delete copy[ev.occurrenceKey]
    optimisticEventTimes.value = copy
    toast.error(
      t('calendarPanel.toast.eventMoveFailed', { reason: err instanceof Error ? err.message : String(err) })
    )
  }
}

// ==================== 新建安排弹窗（支持框选 & 顶栏按钮 & 乐观秒建） ====================

function updateQuickCreatePopoverPosition() {
  if (!quickCreate.value) {
    quickCreateAnchorPos.value = null
    return
  }
  let anchorEl: HTMLElement | null = null
  if (viewMode.value === 'week' || viewMode.value === 'day') {
    anchorEl = document.querySelector<HTMLElement>(
      !isQuickCreateLocalTodo.value && quickCreate.value.allDay
        ? '.allday-chip.is-draft'
        : '.draft-preview'
    )
  } else if (viewMode.value === 'month') {
    anchorEl = document.querySelector<HTMLElement>('.month-cell.is-draft-day')
  }

  if (!anchorEl) {
    quickCreateAnchorPos.value = null
    return
  }

  const rawRect = anchorEl.getBoundingClientRect()
  if (rawRect.width === 0 && rawRect.height === 0) {
    quickCreateAnchorPos.value = null
    return
  }

  let top = rawRect.top
  let bottom = rawRect.bottom
  if (anchorEl.classList.contains('draft-preview') && gridScrollRef.value) {
    const scrollRect = gridScrollRef.value.getBoundingClientRect()
    top = Math.max(scrollRect.top, Math.min(scrollRect.bottom - 24, top))
    bottom = Math.max(top + 20, Math.min(scrollRect.bottom, bottom))
  }

  const cardRect = quickCreateCardRef.value?.getBoundingClientRect()
  const cardWidth = cardRect && cardRect.width > 0 ? cardRect.width : 396
  const cardHeight = cardRect && cardRect.height > 0 ? cardRect.height : 390

  quickCreateAnchorPos.value = computePopoverPosition({
    anchor: { left: rawRect.left, top, right: rawRect.right, bottom },
    cardWidth,
    cardHeight,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    margin: 16,
  })
}

function ensureDraftStartVisible(startMin: number) {
  if ((viewMode.value !== 'week' && viewMode.value !== 'day') || !gridScrollRef.value) return
  const scrollEl = gridScrollRef.value
  const blockTop = (startMin / 60) * hourHeight.value
  const viewTop = scrollEl.scrollTop
  const viewBottom = viewTop + scrollEl.clientHeight
  if (blockTop < viewTop + 24 || blockTop > viewBottom - 80) {
    const nextScroll = Math.max(0, blockTop - 120)
    applyProgrammaticScroll(nextScroll)
  }
}

function openQuickCreate(dayYmd: string, startMin: number, endMin: number, options: { ensureVisible?: boolean } = {}) {
  hoverSlot.value = null
  if (selected.value) closeDetail()
  const startDt = buildDateFromYmdMinutes(dayYmd, startMin)
  const endDt = buildDateFromYmdMinutes(dayYmd, endMin)
  quickCreate.value = {
    title: '',
    allDay: false,
    start: toDateTimeLocalValue(startDt.toISOString()),
    end: toDateTimeLocalValue(endDt.toISOString()),
    startDate: dayYmd,
    endDate: dayYmd,
    location: '',
    description: '',
    targetCalendarKey: defaultWritableCalendarKey.value || LOCAL_TODO_CALENDAR_KEY,
    submitting: false,
  }
  if (options.ensureVisible) {
    ensureDraftStartVisible(startMin)
  }
  nextTick(() => {
    updateQuickCreatePopoverPosition()
    quickCreateInputRef.value?.focus()
  })
}

function closeQuickCreate() {
  quickCreate.value = null
  quickCreateAnchorPos.value = null
}

watch(
  () => quickCreate.value ? [quickCreate.value.start, quickCreate.value.end] as const : null,
  (pair) => {
    const qc = quickCreate.value
    if (!qc || !pair || qc.allDay) return
    const [startVal, endVal] = pair
    if (startVal.length >= 10) qc.startDate = startVal.slice(0, 10)
    if (endVal.length >= 10) qc.endDate = endVal.slice(0, 10)
  }
)

watch(
  () => quickCreate.value
    ? [
        quickCreate.value.start,
        quickCreate.value.end,
        quickCreate.value.allDay,
        quickCreate.value.startDate,
        quickCreate.value.endDate,
        quickCreate.value.targetCalendarKey,
        viewMode.value,
      ]
    : null,
  (val) => {
    if (!val) {
      quickCreateAnchorPos.value = null
      return
    }
    nextTick(() => updateQuickCreatePopoverPosition())
  }
)

function isOptimisticBlock(block: PositionedTimelineBlock): boolean {
  return Boolean(block.event?.occurrenceKey.startsWith('optimistic-'))
}

async function submitQuickCreate() {
  const qc = quickCreate.value
  if (!qc || qc.submitting) return
  const title = qc.title.trim()
  if (!title) return

  const isLocalTodo = qc.targetCalendarKey === LOCAL_TODO_CALENDAR_KEY
  const isAllDayEvent = !isLocalTodo && qc.allDay
  const startIso = isAllDayEvent
    ? qc.startDate.trim()
    : fromDateTimeLocalValue(qc.start)
  const endIso = isAllDayEvent
    ? (qc.endDate.trim() || qc.startDate.trim())
    : fromDateTimeLocalValue(qc.end)

  if (!startIso || !endIso) return
  if (isAllDayEvent) {
    if (endIso < startIso) {
      toast.error(t('calendarPanel.toast.endBeforeStart'))
      return
    }
  } else if (new Date(endIso).getTime() <= new Date(startIso).getTime()) {
    toast.error(t('calendarPanel.toast.endBeforeStart'))
    return
  }

  if (isLocalTodo) {
    qc.submitting = true
    try {
      const created = await window.electronAPI.todo.create({
        title,
        description: qc.description.trim() || undefined,
      })
      await window.electronAPI.todo.appendJournal(created.id, {
        kind: 'scheduled',
        start: startIso,
        end: endIso,
      })
      await loadTodos()
      quickCreate.value = null
      toast.success(t('calendarPanel.toast.todoCreated'))
    } catch (err) {
      toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
    } finally {
      if (quickCreate.value) quickCreate.value.submitting = false
    }
    return
  }

  // 外部日程：乐观秒建（0ms 关窗 + 立即在时间轴/全天行渲染 + 后台 CalDAV 异步同步 & 失败自动回滚）
  const [accountId, ...calParts] = qc.targetCalendarKey.split('::')
  const calendarId = calParts.join('::')
  if (!accountId || !calendarId) {
    toast.error(t('calendarPanel.quickCreate.noWritableCalendar'))
    return
  }

  const targetCal = calendars.value.find(c => c.accountId === accountId && c.id === calendarId)
  const tempKey = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const location = qc.location.trim() || undefined
  const description = qc.description.trim() || undefined

  const optimisticStartIso = isAllDayEvent ? new Date(`${startIso}T00:00:00`).toISOString() : startIso
  const optimisticEndIso = isAllDayEvent
    ? new Date(new Date(`${endIso}T00:00:00`).getTime() + 24 * 60 * 60 * 1000).toISOString()
    : endIso

  const tempEvent: CalendarEventOccurrence = {
    occurrenceKey: tempKey,
    uid: tempKey,
    accountId,
    calendarId,
    calendarName: targetCal?.name ?? '',
    calendarColor: targetCal?.color,
    title,
    start: optimisticStartIso,
    end: optimisticEndIso,
    allDay: isAllDayEvent,
    location,
    description,
    readonly: false,
    isRecurring: false,
    isExternalOrganizer: false,
  }

  optimisticCreatedEvents.value = [...optimisticCreatedEvents.value, tempEvent]
  quickCreate.value = null

  try {
    const res = await window.electronAPI.calendar.createEvent({
      accountId,
      calendarId,
      title,
      start: startIso,
      end: endIso,
      allDay: isAllDayEvent,
      location,
      description,
    })
    if (!res.ok) {
      optimisticCreatedEvents.value = optimisticCreatedEvents.value.filter(e => e.occurrenceKey !== tempKey)
      toast.error(t('calendarPanel.toast.writeFailed', { reason: res.message }))
      return
    }
    await loadWeekEvents({ sync: false })
    optimisticCreatedEvents.value = optimisticCreatedEvents.value.filter(e => e.occurrenceKey !== tempKey)
    toast.success(t('calendarPanel.toast.eventCreated', { title }))
  } catch (err) {
    optimisticCreatedEvents.value = optimisticCreatedEvents.value.filter(e => e.occurrenceKey !== tempKey)
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  }
}

// ==================== 详情抽屉 ====================

function openBlockDetail(block: PositionedTimelineBlock) {
  if (block.kind === 'todo-block' || block.kind === 'linked-todo-event') {
    if (!block.todo || !block.journalEntry) return
    selected.value = {
      kind: 'todo-block',
      todoId: block.todo.id,
      entryId: block.journalEntry.id,
      event: block.event,
    }
    eventDraft.value = null
    slotDraft.value = {
      start: toDateTimeLocalValue(block.startIso),
      end: toDateTimeLocalValue(block.endIso),
      targetCalendarKey: defaultWritableCalendarKey.value,
    }
    return
  }
  if (!block.event) return
  openEventDetail(block.event)
}

function syncTodoDraft(todo: TodoItem) {
  todoDraft.value = {
    title: todo.title,
    description: todo.description ?? '',
    status: todo.status,
    priority: todo.priority ?? '',
    dueDate: todo.dueDate ? todo.dueDate.slice(0, 10) : '',
    tagsText: todo.tags?.join(', ') ?? '',
  }
}

function openTodoDetail(todo: TodoItem) {
  selected.value = { kind: 'todo', todoId: todo.id }
  eventDraft.value = null
  slotDraft.value = null
  syncTodoDraft(todo)
}

function openAllDayDetail(item: AllDayItem) {
  if (item.kind === 'event' && item.event) {
    openEventDetail(item.event)
  } else if (item.kind === 'due-todo' && item.todo) {
    openTodoDetail(item.todo)
  }
}

function openEventDetail(ev: CalendarEventOccurrence) {
  selected.value = { kind: 'event', event: ev }
  slotDraft.value = null
  todoDraft.value = null
  eventDraft.value = {
    title: ev.title,
    start: toDateTimeLocalValue(ev.start),
    end: toDateTimeLocalValue(ev.end),
    location: ev.location ?? '',
    description: ev.description ?? '',
  }
}

function closeDetail() {
  selected.value = null
  eventDraft.value = null
  slotDraft.value = null
  todoDraft.value = null
}

async function saveTodoDetail() {
  if (!selected.value || selected.value.kind !== 'todo' || !todoDraft.value || savingTodo.value) return
  const todoId = selected.value.todoId
  const title = todoDraft.value.title.trim()
  if (!title) {
    toast.error(t('todoPanel.titleRequired'))
    return
  }
  const tags = todoDraft.value.tagsText
    .split(/[,，]/)
    .map(s => s.trim())
    .filter(Boolean)

  savingTodo.value = true
  try {
    await window.electronAPI.todo.update(todoId, {
      title,
      description: todoDraft.value.description.trim() || null,
      status: todoDraft.value.status,
      priority: todoDraft.value.priority || null,
      dueDate: todoDraft.value.dueDate.trim() || null,
      tags,
    })
    await loadTodos()
    const fresh = todos.value.find(item => item.id === todoId)
    if (fresh) syncTodoDraft(fresh)
    toast.success(t('calendarPanel.toast.todoSaved'))
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    savingTodo.value = false
  }
}

async function deleteSelectedTodo() {
  if (!selected.value || selected.value.kind !== 'todo' || !selectedTodo.value || deletingTodo.value) return
  const ok = await showConfirm({
    title: t('calendarPanel.detail.deleteTodo'),
    message: t('calendarPanel.detail.deleteTodoConfirmMessage', { title: selectedTodo.value.title }),
    type: 'danger',
    confirmText: t('calendarPanel.detail.deleteTodo'),
    cancelText: t('calendarPanel.detail.cancel'),
  })
  if (!ok) return

  deletingTodo.value = true
  try {
    await window.electronAPI.todo.delete(selected.value.todoId)
    await loadTodos()
    toast.success(t('calendarPanel.toast.todoDeleted'))
    closeDetail()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    deletingTodo.value = false
  }
}

async function saveEventDetail() {
  if (!selected.value || selected.value.kind !== 'event' || !eventDraft.value || savingEvent.value) return
  const ev = selected.value.event
  const startIso = fromDateTimeLocalValue(eventDraft.value.start)
  const endIso = fromDateTimeLocalValue(eventDraft.value.end)
  if (!startIso || !endIso) return
  if (!ev.allDay && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
    toast.error(t('calendarPanel.toast.endBeforeStart'))
    return
  }

  let scope: CalendarRecurrenceScope | undefined
  if (ev.isRecurring) {
    const picked = await askRecurrenceScope('edit', ev.title)
    if (!picked) return
    scope = picked
  }

  savingEvent.value = true
  try {
    const res = await window.electronAPI.calendar.updateEvent({
      accountId: ev.accountId,
      calendarId: ev.calendarId,
      eventId: ev.uid,
      eventUrl: ev.eventUrl,
      title: eventDraft.value.title.trim(),
      start: startIso,
      end: endIso,
      location: eventDraft.value.location,
      description: eventDraft.value.description,
      ...(scope ? { scope } : {}),
      ...(scope === 'single' ? { recurrenceId: ev.recurrenceId || ev.start } : {}),
      ...(scope === 'series' ? { occurrenceStart: ev.start } : {}),
    })
    if (!res.ok) {
      toast.error(t('calendarPanel.toast.writeFailed', { reason: res.message }))
      return
    }
    await loadWeekEvents({ sync: false })
    toast.success(t('calendarPanel.toast.eventUpdated'))
    closeDetail()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    savingEvent.value = false
  }
}

async function deleteSelectedEvent() {
  if (!selected.value || selected.value.kind !== 'event' || deletingEvent.value) return
  const ev = selected.value.event

  let scope: CalendarRecurrenceScope | undefined
  if (ev.isRecurring) {
    const picked = await askRecurrenceScope('delete', ev.title)
    if (!picked) return
    scope = picked
  } else {
    const ok = await showConfirm({
      title: t('calendarPanel.detail.deleteConfirmTitle'),
      message: t('calendarPanel.detail.deleteConfirmMessage', { title: ev.title }),
      type: 'danger',
      confirmText: t('calendarPanel.detail.delete'),
      cancelText: t('calendarPanel.detail.cancel'),
    })
    if (!ok) return
  }

  deletingEvent.value = true
  try {
    const res = await window.electronAPI.calendar.deleteEvent({
      accountId: ev.accountId,
      calendarId: ev.calendarId,
      eventId: ev.uid,
      eventUrl: ev.eventUrl,
      ...(scope ? { scope } : {}),
      ...(scope === 'single' ? { recurrenceId: ev.recurrenceId || ev.start } : {}),
    })
    if (!res.ok) {
      toast.error(t('calendarPanel.toast.writeFailed', { reason: res.message }))
      return
    }
    await loadWeekEvents({ sync: false })
    toast.success(t('calendarPanel.toast.eventDeleted'))
    closeDetail()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    deletingEvent.value = false
  }
}

async function saveSlotDetail() {
  if (!selected.value || selected.value.kind !== 'todo-block' || !slotDraft.value || savingSlot.value) return
  const startIso = fromDateTimeLocalValue(slotDraft.value.start)
  const endIso = fromDateTimeLocalValue(slotDraft.value.end)
  if (!startIso || !endIso) return
  if (new Date(endIso).getTime() <= new Date(startIso).getTime()) {
    toast.error(t('calendarPanel.toast.endBeforeStart'))
    return
  }

  savingSlot.value = true
  try {
    if (selected.value.event) {
      const ev = selected.value.event
      const res = await window.electronAPI.calendar.updateEvent({
        accountId: ev.accountId,
        calendarId: ev.calendarId,
        eventId: ev.uid,
        eventUrl: ev.eventUrl,
        start: startIso,
        end: endIso,
      })
      if (!res.ok) {
        toast.error(t('calendarPanel.toast.writeFailed', { reason: res.message }))
        return
      }
      await loadWeekEvents({ sync: false })
    }

    await window.electronAPI.todo.updateJournal(selected.value.todoId, selected.value.entryId, {
      start: startIso,
      end: endIso,
    })
    await loadTodos()
    toast.success(t('calendarPanel.toast.slotUpdated'))
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    savingSlot.value = false
  }
}

async function removeSelectedSlot() {
  if (!selected.value || selected.value.kind !== 'todo-block') return
  try {
    await window.electronAPI.todo.removeJournal(selected.value.todoId, selected.value.entryId)
    await loadTodos()
    toast.success(t('calendarPanel.toast.slotRemoved'))
    closeDetail()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  }
}

async function syncSelectedSlotToCalendar() {
  if (
    !selected.value ||
    selected.value.kind !== 'todo-block' ||
    !selectedTodo.value ||
    !selectedJournalEntry.value ||
    !slotDraft.value ||
    syncingSlotToCal.value
  ) {
    return
  }

  const [accountId, ...calParts] = slotDraft.value.targetCalendarKey.split('::')
  const calendarId = calParts.join('::')
  if (!accountId || !calendarId) {
    toast.error(t('calendarPanel.quickCreate.noWritableCalendar'))
    return
  }

  const startIso = fromDateTimeLocalValue(slotDraft.value.start) || selectedJournalEntry.value.start
  const endIso = fromDateTimeLocalValue(slotDraft.value.end) || selectedJournalEntry.value.end
  if (!startIso) return

  syncingSlotToCal.value = true
  try {
    const res = await window.electronAPI.calendar.createEvent({
      accountId,
      calendarId,
      title: selectedTodo.value.title,
      start: startIso,
      end: endIso,
      description: selectedTodo.value.description,
    })
    if (!res.ok || !res.eventId) {
      toast.error(t('calendarPanel.toast.writeFailed', { reason: res.message }))
      return
    }

    await window.electronAPI.todo.updateJournal(selected.value.todoId, selected.value.entryId, {
      start: startIso,
      end: endIso,
      calendarId,
      eventId: res.eventId,
    })
    await Promise.all([loadTodos(), loadWeekEvents({ sync: false })])
    toast.success(t('calendarPanel.toast.syncedToCalendar'))
    closeDetail()
  } catch (err) {
    toast.error(t('calendarPanel.toast.writeFailed', { reason: err instanceof Error ? err.message : String(err) }))
  } finally {
    syncingSlotToCal.value = false
  }
}

// ==================== 找秘书处理 ====================

async function askSecretaryForEvent(ev: CalendarEventOccurrence) {
  if (dispatching.value) return
  dispatching.value = true
  try {
    const extras: string[] = []
    if (ev.location) extras.push(t('calendarPanel.handoff.eventLocation', { location: ev.location }))
    if (ev.recurrence) extras.push(t('calendarPanel.handoff.eventRecurrence', { recurrence: ev.recurrence }))
    if (ev.organizer) extras.push(t('calendarPanel.handoff.eventOrganizer', { organizer: ev.organizer }))
    if (ev.attendees?.length) {
      extras.push(t('calendarPanel.handoff.eventAttendees', { attendees: ev.attendees.join(', ') }))
    }
    if (ev.description) extras.push(t('calendarPanel.handoff.eventDescription', { description: ev.description }))

    const timeStr = `${formatDateTimeHuman(ev.start)} – ${formatDateTimeHuman(ev.end)}`
    const prompt = t('calendarPanel.handoff.eventPrompt', {
      title: ev.title,
      time: timeStr,
      calendar: ev.calendarName,
      extras: extras.join('\n'),
    })

    if (props.standalone) {
      await window.electronAPI.calendar.handoffToMain({
        kind: 'assistant',
        title: ev.title,
        initialMessage: prompt,
      })
    } else {
      const tabId = terminalStore.createAssistantTab({
        activate: false,
        title: ev.title,
        initialMessage: prompt,
      })
      terminalStore.markAssistantSkipOnboarding(tabId)
      terminalStore.focusHubConversation(tabId)
    }
  } catch (err) {
    console.error('Failed to dispatch event to secretary:', err)
    toast.error(t('calendarPanel.toast.dispatchFailed'))
  } finally {
    dispatching.value = false
  }
}

async function askSecretaryForTodo(todo: TodoItem) {
  if (dispatching.value) return
  dispatching.value = true
  try {
    const prompt = await window.electronAPI.todo.buildHandoffPrompt(todo.id, 'handle')
    if (!prompt) {
      toast.error(t('calendarPanel.toast.dispatchFailed'))
      return
    }
    if (props.standalone) {
      await window.electronAPI.calendar.handoffToMain({
        kind: 'assistant',
        title: todo.title,
        initialMessage: prompt,
      })
    } else {
      const tabId = terminalStore.createAssistantTab({
        activate: false,
        title: todo.title,
        initialMessage: prompt,
      })
      terminalStore.markAssistantSkipOnboarding(tabId)
      terminalStore.focusHubConversation(tabId)
    }
  } catch (err) {
    console.error('Failed to dispatch todo to secretary:', err)
    toast.error(t('calendarPanel.toast.dispatchFailed'))
  } finally {
    dispatching.value = false
  }
}

// ==================== 格式化与样式辅助 ====================

function formatDateTimeHuman(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${formatHm(d)}`
}

function blockTitleLines(block: PositionedTimelineBlock): number {
  const duration = block.endMin - block.startMin
  const height = Math.max(20, (duration / 60) * hourHeight.value - 2)
  const hasTime = duration >= 45
  const hasLoc = duration >= 75 && block.kind === 'event' && Boolean(block.event?.location)
  const hasTag = duration >= 75 && (block.kind === 'linked-todo-event' || block.kind === 'todo-block')
  const reserved = 8 + (hasTime ? 15 : 0) + (hasLoc ? 15 : 0) + (hasTag ? 19 : 0)
  const lineHeight = 14.5 // 11.5px * 1.25
  return Math.max(1, Math.floor((height - reserved) / lineHeight))
}

function blockStyle(block: PositionedTimelineBlock) {
  const top = (block.startMin / 60) * hourHeight.value
  const height = Math.max(20, ((block.endMin - block.startMin) / 60) * hourHeight.value - 2)
  const widthPct = 100 / block.colCount
  const leftPct = block.colIndex * widthPct
  const isBeingMoved =
    activePointer.value &&
    activePointer.value.mode !== 'create' &&
    activePointer.value.moved &&
    activePointer.value.block.key === block.key

  return {
    top: `${top}px`,
    height: `${height}px`,
    left: `calc(${leftPct}% + 2px)`,
    width: `calc(${widthPct}% - 4px)`,
    '--block-color': block.color,
    '--title-lines': String(blockTitleLines(block)),
    opacity: isBeingMoved ? 0.35 : undefined,
  }
}

function pointerPreviewStyle(dayIndex: number) {
  const ptr = activePointer.value
  if (!ptr || !ptr.moved) return null
  if (ptr.mode === 'create') {
    if (ptr.dayIndex !== dayIndex) return null
    const startMin = Math.min(ptr.anchorMin, ptr.currentMin)
    const endMin = Math.max(startMin + 15, Math.max(ptr.anchorMin, ptr.currentMin))
    return {
      top: `${(startMin / 60) * hourHeight.value}px`,
      height: `${Math.max(20, ((endMin - startMin) / 60) * hourHeight.value)}px`,
      label: `${formatMinutesHm(startMin)}–${formatMinutesHm(endMin)}`,
      title: t('calendarPanel.quickCreate.title'),
      color: 'var(--accent-primary)',
    }
  }
  if (ptr.currentDayIndex !== dayIndex) return null
  return {
    top: `${(ptr.currentStartMin / 60) * hourHeight.value}px`,
    height: `${Math.max(20, ((ptr.currentEndMin - ptr.currentStartMin) / 60) * hourHeight.value - 2)}px`,
    label: `${formatMinutesHm(ptr.currentStartMin)}–${formatMinutesHm(ptr.currentEndMin)}`,
    title: ptr.block.title,
    color: ptr.block.color,
  }
}

function lockTooltip(reason: PositionedTimelineBlock['lockReason']): string {
  if (reason === 'external') return t('calendarPanel.block.lockedExternal')
  if (reason === 'readonly') return t('calendarPanel.block.lockedReadonly')
  return ''
}

function isPoolTodoSelected(todoId: string): boolean {
  if (!selected.value) return false
  return (selected.value.kind === 'todo' || selected.value.kind === 'todo-block') && selected.value.todoId === todoId
}

function isBlockSelected(block: PositionedTimelineBlock): boolean {
  if (!selected.value) return false
  if (selected.value.kind === 'event' && block.event) {
    return selected.value.event.occurrenceKey === block.event.occurrenceKey
  }
  if (selected.value.kind === 'todo-block' && block.todo && block.journalEntry) {
    return selected.value.todoId === block.todo.id && selected.value.entryId === block.journalEntry.id
  }
  return false
}

// ==================== 全局事件与生命周期 ====================

function onDocClick(ev: MouseEvent) {
  if (
    showCalendarFilter.value &&
    filterDropdownRef.value &&
    !filterDropdownRef.value.contains(ev.target as Node)
  ) {
    showCalendarFilter.value = false
  }
}

function onPanelKeydown(ev: KeyboardEvent) {
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
    if (recurringScopePrompt.value || quickCreate.value || !selected.value) return
    if (document.querySelector('.modal-overlay, .credential-overlay, .setup-wizard, .confirm-overlay, .app-select-menu, .cal-dt-popover')) return
    ev.preventDefault()
    if (selected.value.kind === 'event' && !selectedEventLockedReason.value && !eventDraftTimeInvalid.value) {
      void saveEventDetail()
    } else if (selected.value.kind === 'todo-block' && !slotDraftTimeInvalid.value) {
      void saveSlotDetail()
    } else if (selected.value.kind === 'todo') {
      void saveTodoDetail()
    }
    return
  }
  if (ev.key !== 'Escape') return
  if (recurringScopePrompt.value) {
    ev.preventDefault()
    ev.stopImmediatePropagation()
    resolveRecurringScope(null)
    return
  }
  if (document.querySelector('.modal-overlay, .credential-overlay, .setup-wizard, .confirm-overlay, .app-select-menu, .cal-dt-popover')) return
  // 在「全部待办」视图下，除弹窗外把 Esc 交给内嵌的 TodoPanel（先关右键菜单 / 详情抽屉，再关整个工作台）
  if (viewMode.value === 'todos' && !quickCreate.value && !showCalendarFilter.value) return
  ev.preventDefault()
  ev.stopImmediatePropagation()
  if (quickCreate.value) {
    closeQuickCreate()
    return
  }
  if (showCalendarFilter.value) {
    showCalendarFilter.value = false
    return
  }
  if (selected.value) {
    closeDetail()
    return
  }
  if (!props.standalone) {
    emit('close')
  }
}

let unsubCalChanged: (() => void) | null = null
let unsubTodoChanged: (() => void) | null = null

function onWindowResize() {
  if (quickCreate.value) {
    updateQuickCreatePopoverPosition()
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onPanelKeydown, true)
  window.addEventListener('resize', onWindowResize)
  unsubCalChanged = window.electronAPI.calendar.onChanged(() => {
    void loadWeekEvents({ sync: false })
  })
  unsubTodoChanged = window.electronAPI.todo.onChanged(() => {
    void loadTodos()
  })
  nowTimer = setInterval(() => {
    nowDate.value = new Date()
  }, 60 * 1000)

  void refreshAll(true, true)
  nextTick(() => scrollToWorkHours())
})

onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onPanelKeydown, true)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  gridResizeObserver?.disconnect()
  gridResizeObserver = null
  unsubCalChanged?.()
  unsubTodoChanged?.()
  if (nowTimer) clearInterval(nowTimer)
})
</script>

<template>
  <div class="calendar-overlay">
  <div class="calendar-panel">
    <!-- 顶部栏（独立全屏 38px 顶栏，切换视图时菜单栏结构保持不变） -->
    <header class="cal-header">
      <div class="cal-header-left">
        <button
          type="button"
          class="top-icon-btn"
          :title="t('calendarPanel.toggleTodoPool')"
          @click="toggleTodoPoolOrReturn"
        >
          <PanelLeftClose v-if="showTodoPool && viewMode !== 'todos'" :size="16" />
          <PanelLeftOpen v-else :size="16" />
        </button>

        <div class="cal-title-group">
          <CalendarDays :size="15" class="cal-title-icon" />
          <h1>{{ t('calendarPanel.title') }}</h1>
        </div>

        <span class="cal-header-sep" aria-hidden="true" />

        <button
          type="button"
          class="top-icon-btn"
          :disabled="syncing"
          :title="t('calendarPanel.refresh')"
          @click="refreshAll(true, false)"
        >
          <RefreshCw :size="14" :class="{ spin: syncing }" />
        </button>

        <span v-if="accounts.length > 0" class="sync-status" :title="syncError || undefined">{{ syncStatusText }}</span>
      </div>

      <div class="cal-header-center">
        <span class="month-label">{{ monthLabel }}</span>
        <div class="cal-nav-arrows">
          <button type="button" class="top-icon-btn" :title="prevNavTitle" @click="goPrevRange">
            <ChevronLeft :size="16" />
          </button>
          <button type="button" class="top-icon-btn" :title="nextNavTitle" @click="goNextRange">
            <ChevronRight :size="16" />
          </button>
        </div>
      </div>

      <div class="cal-header-right">
        <button type="button" class="nav-pill" @click="goToday">
          {{ t('calendarPanel.today') }}
        </button>

        <div class="view-switch" role="tablist">
          <button
            type="button"
            class="view-switch-btn"
            data-view="day"
            :class="{ active: viewMode === 'day' }"
            @click="switchViewMode('day')"
          >
            <span>{{ t('calendarPanel.dayView') }}</span>
          </button>
          <button
            type="button"
            class="view-switch-btn"
            data-view="week"
            :class="{ active: viewMode === 'week' }"
            @click="switchViewMode('week')"
          >
            <span>{{ t('calendarPanel.weekView') }}</span>
          </button>
          <button
            type="button"
            class="view-switch-btn"
            data-view="month"
            :class="{ active: viewMode === 'month' }"
            @click="switchViewMode('month')"
          >
            <span>{{ t('calendarPanel.monthView') }}</span>
          </button>
          <button
            type="button"
            class="view-switch-btn"
            data-view="list"
            :class="{ active: viewMode === 'list' }"
            @click="switchViewMode('list')"
          >
            <span>{{ t('calendarPanel.listView') }}</span>
          </button>
          <button
            type="button"
            class="view-switch-btn"
            data-view="todos"
            :class="{ active: viewMode === 'todos' }"
            @click="switchViewMode('todos')"
          >
            <span>{{ t('calendarPanel.todosView') }}</span>
          </button>
        </div>

        <!-- 日历源筛选 -->
        <div v-if="calendars.length > 0" ref="filterDropdownRef" class="filter-wrap">
          <button
            type="button"
            class="nav-pill"
            :class="{ active: hiddenCalendarIds.size > 0 }"
            @click.stop="showCalendarFilter = !showCalendarFilter"
          >
            <Filter :size="13" />
            <span>{{ t('calendarPanel.calendarsFilter') }}</span>
          </button>
          <div v-if="showCalendarFilter" class="filter-popover">
            <label
              v-for="cal in calendars"
              :key="`${cal.accountId}::${cal.id}`"
              class="filter-row"
            >
              <input
                type="checkbox"
                :checked="!hiddenCalendarIds.has(`${cal.accountId}::${cal.id}`)"
                @change="toggleCalendarVisibility(`${cal.accountId}::${cal.id}`)"
              />
              <span
                class="cal-dot"
                :style="{ background: resolveCalendarColor(cal.color, cal.id) }"
              />
              <span class="filter-name">{{ cal.name }}</span>
              <span class="filter-acc">{{ cal.accountName }}</span>
            </label>
          </div>
        </div>

        <template v-if="!props.standalone">
          <span class="cal-header-sep" aria-hidden="true" />

          <button
            type="button"
            class="top-icon-btn cal-close-btn"
            :title="t('calendarPanel.closePanel')"
            @click="emit('close')"
          >
            <X :size="16" />
          </button>
        </template>
      </div>
    </header>

    <!-- 未接入外部日历时的轻提示条 -->
    <div v-if="!loading && accounts.length === 0 && viewMode !== 'todos'" class="no-account-banner">
      <span>{{ t('calendarPanel.noAccountsHint') }}</span>
      <button
        type="button"
        class="banner-link"
        @click="openAppSettings?.('calendar')"
      >
        {{ t('calendarPanel.connectCalendar') }}
      </button>
    </div>

    <!-- 主体三栏：左待办池 / 中日程与待办画布 / 右详情抽屉 -->
    <div class="cal-workspace">
      <!-- 左侧边栏：常驻迷你月历 + 待办池（切到「全部待办」主视图时自动隐藏，避免重复） -->
      <aside v-if="showTodoPool && viewMode !== 'todos'" class="todo-pool">
        <div class="mini-calendar">
          <div class="mini-cal-header">
            <span class="mini-cal-title">{{ miniMonthLabel }}</span>
            <div class="mini-cal-nav">
              <button
                type="button"
                class="mini-cal-nav-btn"
                :title="t('calendarPanel.miniCalendar.prevMonth')"
                @click="shiftMiniMonth(-1)"
              >
                <ChevronUp :size="14" />
              </button>
              <button
                type="button"
                class="mini-cal-nav-btn"
                :title="t('calendarPanel.miniCalendar.nextMonth')"
                @click="shiftMiniMonth(1)"
              >
                <ChevronDown :size="14" />
              </button>
            </div>
          </div>

          <div class="mini-cal-weekdays">
            <span
              v-for="wk in WEEKDAY_KEYS"
              :key="wk"
              class="mini-cal-weekday"
            >
              {{ t(`calendarPanel.miniCalendar.weekdaysShort.${wk}`) }}
            </span>
          </div>

          <div class="mini-cal-weeks">
            <div
              v-for="week in miniCalendarWeeks"
              :key="week[0].ymd"
              class="mini-cal-week"
              :class="{ 'is-active-week': viewMode !== 'month' && week[0].ymd === activeWeekStartYmd }"
            >
              <button
                v-for="cell in week"
                :key="cell.ymd"
                type="button"
                class="mini-cal-day"
                :data-ymd="cell.ymd"
                :aria-label="cell.ymd"
                :class="{
                  'is-outside': !cell.isCurrentMonth,
                  'is-today': cell.ymd === todayYmd,
                  'is-selected': cell.ymd === selectedMiniYmd || (viewMode === 'day' && cell.ymd === activeYmd),
                  'has-items': miniMarkedYmds.has(cell.ymd),
                }"
                @click="selectMiniDate(cell)"
              >
                <span class="mini-cal-day-num">{{ cell.day }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="pool-header">
          <div class="pool-title">
            <ListTodo :size="14" />
            <span>{{ t('calendarPanel.todoPool.title') }}</span>
            <span class="pool-count">{{ t('calendarPanel.todoPool.count', { n: activePoolTodos.length }) }}</span>
          </div>
          <button
            type="button"
            class="pool-link"
            @click="switchViewMode('todos')"
          >
            {{ t('calendarPanel.todoPool.openTodosPanel') }}
          </button>
        </div>

        <form class="pool-add" @submit.prevent="handleCreatePoolTodo">
          <Plus :size="14" class="pool-add-icon" />
          <input
            v-model="newTodoTitle"
            type="text"
            class="pool-add-input"
            :disabled="creatingTodo"
            :placeholder="t('calendarPanel.todoPool.addPlaceholder')"
          />
        </form>

        <div class="pool-list">
          <div v-if="activePoolTodos.length === 0" class="pool-empty">
            <div>{{ t('calendarPanel.todoPool.empty') }}</div>
            <div class="pool-empty-hint">{{ t('calendarPanel.todoPool.emptyHint') }}</div>
          </div>
          <div
            v-for="item in activePoolTodos"
            :key="item.id"
            class="pool-card"
            :class="[todoUrgencyClass(item), { 'is-selected': isPoolTodoSelected(item.id) }]"
            draggable="true"
            @click="openTodoDetail(item)"
            @dragstart="onTodoDragStart(item, $event)"
            @dragend="onTodoDragEnd"
          >
            <button
              type="button"
              class="pool-check"
              :title="t('calendarPanel.block.markDone')"
              @click="toggleTodoDone(item, $event)"
            >
              <Check v-if="item.status === 'completed'" :size="11" />
            </button>
            <div class="pool-card-body">
              <div class="pool-card-title">{{ item.title }}</div>
              <div class="pool-card-meta">
                <span v-if="extractDueYmd(item.dueDate)" class="meta-chip meta-due">
                  {{ t('calendarPanel.todoPool.duePrefix') }} {{ extractDueYmd(item.dueDate)?.slice(5) }}
                </span>
                <span v-if="scheduledBlockCount(item) > 0" class="meta-chip meta-scheduled">
                  {{ t('calendarPanel.todoPool.scheduledCount', { n: scheduledBlockCount(item) }) }}
                </span>
                <span v-else class="meta-chip meta-unscheduled">
                  {{ t('calendarPanel.todoPool.unscheduled') }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!props.standalone" class="pool-footer">
          <button
            type="button"
            class="pool-back-btn"
            :title="t('calendarPanel.closePanel')"
            @click="handleBackAction"
          >
            <ArrowLeft :size="15" />
            <span>{{ t('calendarPanel.back') }}</span>
          </button>
        </div>
      </aside>

      <!-- 中间画布：全部待办 / 周视图 / 列表视图 -->
      <section class="cal-canvas">
        <TodoPanel
          v-if="viewMode === 'todos'"
          embedded
          :initial-selected-id="pendingTodoFocusId"
          @close="handleBackAction"
        />

        <div v-else-if="loading" class="cal-loading">
          <Loader2 :size="22" class="spin" />
        </div>

        <!-- 日视图 / 周视图（共用 24 小时时间轴与图形化草稿块交互） -->
        <div
          v-else-if="viewMode === 'week' || viewMode === 'day'"
          class="week-view"
          :class="{ 'is-day-view': viewMode === 'day' }"
        >
          <!-- 表头：星期与日期 -->
          <div class="week-head-row">
            <div class="time-gutter-head" />
            <div
              v-for="(day, idx) in timelineLayout.days"
              :key="timelineLayout.dayYmds[idx]"
              class="day-head-cell"
              :class="{ 'is-today': timelineLayout.dayYmds[idx] === todayYmd }"
            >
              <span class="day-weekday">{{ t(`calendarPanel.weekdays.${weekdayKeyForDate(day)}`) }}</span>
              <button
                v-if="viewMode === 'week'"
                type="button"
                class="day-number day-number-btn"
                @click="openDayViewForDate(day)"
              >
                {{ day.getDate() }}
              </button>
              <span v-else class="day-number">{{ day.getDate() }}</span>
            </div>
          </div>

          <!-- 顶部全天 / 截止待办区 -->
          <div v-if="hasAllDayRowContent" class="allday-row">
            <div class="allday-gutter">{{ t('calendarPanel.allDayLabel') }}</div>
            <div
              v-for="ymd in timelineLayout.dayYmds"
              :key="`allday-${ymd}`"
              class="allday-cell"
              :class="{ 'is-today': ymd === todayYmd }"
            >
              <div
                v-for="item in timelineLayout.allDayByDay[ymd]"
                :key="item.key"
                class="allday-chip"
                :class="{
                  'is-due-todo': item.kind === 'due-todo',
                  'is-completed': item.completed,
                }"
                :style="{ '--chip-color': item.color }"
                :draggable="item.kind === 'due-todo'"
                @dragstart="item.todo ? onTodoDragStart(item.todo, $event) : undefined"
                @dragend="onTodoDragEnd"
                @click="openAllDayDetail(item)"
              >
                <button
                  v-if="item.todo"
                  type="button"
                  class="mini-check"
                  :class="{ checked: item.completed }"
                  @click.stop="toggleTodoDone(item.todo!, $event)"
                >
                  <Check v-if="item.completed" :size="9" />
                </button>
                <span class="allday-chip-title">{{ item.title }}</span>
              </div>

              <!-- 新建全天日程草稿条 -->
              <div
                v-if="quickCreateDraftAllDayYmds.has(ymd)"
                class="allday-chip is-draft"
                :style="{ '--chip-color': quickCreateColor }"
              >
                <span class="allday-chip-title">{{ quickCreateDraftTitle }}</span>
              </div>
            </div>
          </div>

          <!-- 24 小时滚动网格（可见时段自适应一屏，上下可滚动查看全天） -->
          <div ref="gridScrollRef" class="week-grid-scroll" @scroll="onGridScroll">
            <div class="week-grid-body" :style="{ height: `${totalGridHeight}px` }">
              <!-- 左侧时间轴 -->
              <div class="time-gutter">
                <div
                  v-for="hour in HOURS"
                  :key="hour"
                  class="time-label"
                  :class="{ 'is-off-hours': isOffHour(hour) }"
                  :style="{ top: `${hour * hourHeight}px` }"
                >
                  <span v-if="hour > 0">{{ String(hour).padStart(2, '0') }}:00</span>
                </div>
              </div>

              <!-- 日期列（周视图 7 列 / 日视图 1 列） -->
              <div ref="columnsAreaRef" class="day-columns">
                <div
                  v-for="(ymd, dayIdx) in timelineLayout.dayYmds"
                  :key="ymd"
                  class="day-column"
                  :data-ymd="ymd"
                  :class="{ 'is-today': ymd === todayYmd }"
                  @dragover="onDayColumnDragOver(ymd, $event)"
                  @dragleave="onDayColumnDragLeave(ymd, $event)"
                  @drop="onDayColumnDrop(ymd, $event)"
                  @pointermove="onDayColumnPointerMove(ymd, $event)"
                  @pointerleave="onDayColumnPointerLeave(ymd)"
                  @pointerdown="onEmptyGridPointerDown(dayIdx, ymd, $event)"
                >
                  <!-- 背景小时线 -->
                  <div
                    v-for="hour in HOURS"
                    :key="hour"
                    class="hour-slot"
                    :class="{ 'is-off-hours': isOffHour(hour) }"
                    :style="{ height: `${hourHeight}px` }"
                  />

                  <!-- 当前时间红线 -->
                  <div
                    v-if="ymd === todayYmd"
                    class="now-line"
                    :style="{ top: `${(nowMinutes / 60) * hourHeight}px` }"
                  >
                    <span class="now-dot" />
                  </div>

                  <!-- 空白处鼠标悬停时间段预瞄 -->
                  <div
                    v-if="hoverSlot && hoverSlot.dayYmd === ymd && !quickCreate && !activePointer && !dropPreview"
                    class="hover-slot-preview"
                    :style="{
                      top: `${(hoverSlot.startMin / 60) * hourHeight}px`,
                      height: `${Math.max(20, ((hoverSlot.endMin - hoverSlot.startMin) / 60) * hourHeight - 2)}px`,
                    }"
                  >
                    <span class="hover-slot-time">
                      {{ formatMinutesHm(hoverSlot.startMin) }}–{{ formatMinutesHm(hoverSlot.endMin) }}
                    </span>
                  </div>

                  <!-- 待办拖入预览幽灵框 -->
                  <div
                    v-if="dropPreview && dropPreview.dayYmd === ymd"
                    class="ghost-preview ghost-preview--todo"
                    :style="{
                      top: `${(dropPreview.startMin / 60) * hourHeight}px`,
                      height: `${((dropPreview.endMin - dropPreview.startMin) / 60) * hourHeight}px`,
                    }"
                  >
                    <div class="ghost-time">
                      {{ formatMinutesHm(dropPreview.startMin) }}–{{ formatMinutesHm(dropPreview.endMin) }}
                    </div>
                    <div class="ghost-title">{{ dropPreview.title }}</div>
                  </div>

                  <!-- Pointer 拖动 / 框选新建预览 -->
                  <div
                    v-if="pointerPreviewStyle(dayIdx)"
                    class="ghost-preview"
                    :style="{
                      top: pointerPreviewStyle(dayIdx)!.top,
                      height: pointerPreviewStyle(dayIdx)!.height,
                      '--ghost-color': pointerPreviewStyle(dayIdx)!.color,
                    }"
                  >
                    <div class="ghost-time">{{ pointerPreviewStyle(dayIdx)!.label }}</div>
                    <div class="ghost-title">{{ pointerPreviewStyle(dayIdx)!.title }}</div>
                  </div>

                  <!-- 新建日程草稿块（点击/框选后常驻在时间轴上，并与表单起止时间、标题和日历颜色实时联动） -->
                  <div
                    v-for="seg in quickCreateDraftTimedByDay[ymd] ?? []"
                    :key="`draft-${seg.dayYmd}-${seg.startMin}`"
                    class="draft-preview"
                    :class="{ 'is-compact': seg.endMin - seg.startMin <= 35 }"
                    :style="{
                      top: `${(seg.startMin / 60) * hourHeight}px`,
                      height: `${Math.max(22, ((seg.endMin - seg.startMin) / 60) * hourHeight - 2)}px`,
                      '--draft-color': quickCreateColor,
                    }"
                  >
                    <div class="draft-time">
                      {{ formatMinutesHm(seg.startMin) }}–{{ formatMinutesHm(seg.endMin) }}
                    </div>
                    <div class="draft-title">{{ quickCreateDraftTitle }}</div>
                  </div>

                  <!-- 日程与待办时间块 -->
                  <div
                    v-for="block in timelineLayout.timedByDay[ymd]"
                    :key="block.key"
                    class="time-block"
                    :class="{
                      'is-todo-block': block.kind === 'todo-block',
                      'is-linked-block': block.kind === 'linked-todo-event',
                      'is-completed': block.completed,
                      'is-locked': !!block.lockReason,
                      'is-selected': isBlockSelected(block),
                      'is-multiline': blockTitleLines(block) >= 2,
                      'is-narrow': block.colCount >= 2,
                      'is-pending-sync': isOptimisticBlock(block),
                    }"
                    :style="blockStyle(block)"
                    :title="isOptimisticBlock(block) ? t('calendarPanel.quickCreate.pendingSync') : (block.lockReason ? lockTooltip(block.lockReason) : block.title)"
                    @pointerdown="onBlockPointerDown(block, dayIdx, 'move', $event)"
                  >
                    <div class="time-block-body">
                      <!-- 锁定/重复/同步中角标：浮在右上角不挤占正文宽度 -->
                      <Loader2
                        v-if="isOptimisticBlock(block)"
                        :size="10"
                        class="block-corner-icon block-corner-icon--sync spin"
                      />
                      <Lock
                        v-else-if="block.lockReason"
                        :size="10"
                        class="block-corner-icon"
                      />
                      <Repeat
                        v-else-if="block.event?.isRecurring"
                        :size="10"
                        class="block-corner-icon"
                      />

                      <div class="block-head">
                        <button
                          v-if="block.todo"
                          type="button"
                          class="mini-check"
                          :class="{ checked: block.completed }"
                          :title="block.completed ? t('calendarPanel.block.reopen') : t('calendarPanel.block.markDone')"
                          @pointerdown.stop
                          @click.stop="toggleTodoDone(block.todo!, $event)"
                        >
                          <Check v-if="block.completed" :size="9" />
                        </button>
                        <span class="block-title">{{ block.title }}</span>
                      </div>
                      <div v-if="block.endMin - block.startMin >= 45" class="block-time">
                        {{ formatMinutesHm(block.startMin) }}–{{ formatMinutesHm(block.endMin) }}
                      </div>
                      <div
                        v-if="block.endMin - block.startMin >= 60 && block.kind === 'event' && block.event?.location"
                        class="block-location"
                      >
                        {{ block.event.location }}
                      </div>
                      <div
                        v-if="block.endMin - block.startMin >= 75 && (block.kind === 'linked-todo-event' || block.kind === 'todo-block')"
                        class="block-tag-row"
                      >
                        <span class="block-tag">
                          {{ block.kind === 'linked-todo-event' ? t('calendarPanel.block.syncedToCalendar') : t('calendarPanel.block.localOnly') }}
                        </span>
                      </div>
                    </div>

                    <!-- 底边改时长手柄（未锁定块可见，骑在底边框线上） -->
                    <div
                      v-if="!block.lockReason"
                      class="resize-handle"
                      @pointerdown.stop="onBlockPointerDown(block, dayIdx, 'resize', $event)"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 月视图（6×7 全月日程概览） -->
        <div v-else-if="viewMode === 'month'" class="month-view">
          <div class="month-head-row">
            <div
              v-for="wk in WEEKDAY_KEYS"
              :key="wk"
              class="month-head-cell"
            >
              {{ t(`calendarPanel.weekdays.${wk}`) }}
            </div>
          </div>

          <div class="month-grid">
            <div
              v-for="cell in monthLayout.cells"
              :key="cell.ymd"
              class="month-cell"
              :data-ymd="cell.ymd"
              :class="{
                'is-outside': !cell.isCurrentMonth,
                'is-today': cell.ymd === todayYmd,
                'is-selected': cell.ymd === selectedMiniYmd,
                'is-draft-day': quickCreateDraftMonthYmds.has(cell.ymd),
                'is-drop-target': monthDropTargetYmd === cell.ymd,
              }"
              @click="onMonthCellClick(cell)"
              @dragover="onMonthCellDragOver(cell.ymd, $event)"
              @dragleave="onMonthCellDragLeave(cell.ymd, $event)"
              @drop="onMonthCellDrop(cell.ymd, $event)"
            >
              <div class="month-cell-head">
                <button
                  type="button"
                  class="month-day-num"
                  :class="{ 'is-today': cell.ymd === todayYmd }"
                  @click.stop="openDayViewForDate(cell.date)"
                >
                  {{ cell.day }}
                </button>
              </div>

              <div class="month-cell-items">
                <div
                  v-for="item in (monthLayout.itemsByDay[cell.ymd] ?? []).slice(0, MAX_MONTH_VISIBLE_ITEMS)"
                  :key="item.key"
                  class="month-item"
                  :class="{
                    'is-allday': item.kind === 'allday-event' || item.kind === 'due-todo',
                    'is-completed': item.completed,
                  }"
                  :style="{ '--item-color': item.color }"
                  :title="item.timeLabel ? `${item.timeLabel} ${item.title}` : item.title"
                  @click.stop="openMonthItemDetail(item)"
                >
                  <button
                    v-if="item.todo"
                    type="button"
                    class="mini-check"
                    :class="{ checked: item.completed }"
                    @click.stop="toggleTodoDone(item.todo!, $event)"
                  >
                    <Check v-if="item.completed" :size="9" />
                  </button>
                  <span v-else class="month-item-dot" />
                  <span v-if="item.timeLabel" class="month-item-time">{{ item.timeLabel }}</span>
                  <span class="month-item-title">{{ item.title }}</span>
                </div>

                <!-- 新建日程草稿条（月视图实时同步） -->
                <div
                  v-if="quickCreateDraftMonthYmds.has(cell.ymd)"
                  class="month-item is-draft"
                  :style="{ '--item-color': quickCreateColor }"
                  @click.stop
                >
                  <span class="month-item-dot" />
                  <span v-if="quickCreateDraftMonthTimeLabel" class="month-item-time">{{ quickCreateDraftMonthTimeLabel }}</span>
                  <span class="month-item-title">{{ quickCreateDraftTitle }}</span>
                </div>

                <button
                  v-if="(monthLayout.itemsByDay[cell.ymd]?.length ?? 0) > MAX_MONTH_VISIBLE_ITEMS"
                  type="button"
                  class="month-more-btn"
                  @click.stop="openDayViewForDate(cell.date)"
                >
                  {{ t('calendarPanel.monthMore', { n: (monthLayout.itemsByDay[cell.ymd]?.length ?? 0) - MAX_MONTH_VISIBLE_ITEMS }) }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 列表视图（Agenda） -->
        <div v-else class="agenda-view">
          <div
            v-for="(_day, idx) in weekLayout.days"
            :key="weekLayout.dayYmds[idx]"
            class="agenda-day"
            :data-ymd="weekLayout.dayYmds[idx]"
            :class="{ 'is-today': weekLayout.dayYmds[idx] === todayYmd }"
          >
            <div class="agenda-day-header">
              <span class="agenda-weekday">{{ t(`calendarPanel.weekdays.${WEEKDAY_KEYS[idx]}`) }}</span>
              <span class="agenda-date">{{ weekLayout.dayYmds[idx] }}</span>
            </div>

            <div
              v-if="
                (weekLayout.allDayByDay[weekLayout.dayYmds[idx]]?.length ?? 0) === 0 &&
                (weekLayout.timedByDay[weekLayout.dayYmds[idx]]?.length ?? 0) === 0
              "
              class="agenda-empty-day"
            >
              —
            </div>

            <div v-else class="agenda-items">
              <div
                v-for="item in weekLayout.allDayByDay[weekLayout.dayYmds[idx]]"
                :key="item.key"
                class="agenda-row"
                @click="openAllDayDetail(item)"
              >
                <span class="agenda-bar" :style="{ background: item.color }" />
                <span class="agenda-time">
                  {{ item.kind === 'due-todo' ? t('calendarPanel.list.dueTodo') : t('calendarPanel.list.allDay') }}
                </span>
                <button
                  v-if="item.todo"
                  type="button"
                  class="mini-check"
                  :class="{ checked: item.completed }"
                  @click.stop="toggleTodoDone(item.todo!, $event)"
                >
                  <Check v-if="item.completed" :size="9" />
                </button>
                <span class="agenda-title" :class="{ completed: item.completed }">{{ item.title }}</span>
              </div>

              <div
                v-for="block in weekLayout.timedByDay[weekLayout.dayYmds[idx]]"
                :key="block.key"
                class="agenda-row"
                @click="openBlockDetail(block)"
              >
                <span
                  class="agenda-bar"
                  :class="{ dashed: block.kind === 'todo-block' }"
                  :style="{ background: block.color }"
                />
                <span class="agenda-time">
                  {{ formatMinutesHm(block.startMin) }}–{{ formatMinutesHm(block.endMin) }}
                </span>
                <button
                  v-if="block.todo"
                  type="button"
                  class="mini-check"
                  :class="{ checked: block.completed }"
                  @click.stop="toggleTodoDone(block.todo!, $event)"
                >
                  <Check v-if="block.completed" :size="9" />
                </button>
                <span class="agenda-title" :class="{ completed: block.completed }">{{ block.title }}</span>
                <span v-if="block.kind === 'todo-block'" class="agenda-badge">
                  {{ t('calendarPanel.list.todoBlock') }}
                </span>
                <span v-else-if="block.event?.calendarName" class="agenda-badge">
                  {{ block.event.calendarName }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 右侧轻量详情抽屉 -->
      <aside v-if="selected" class="detail-drawer">
        <!-- 外部日程详情 -->
        <template v-if="selected.kind === 'event' && eventDraft">
          <div class="drawer-head">
            <h2>{{ t('calendarPanel.detail.eventTitle') }}</h2>
            <button type="button" class="top-icon-btn" :title="t('calendarPanel.detail.close')" @click="closeDetail">
              <X :size="16" />
            </button>
          </div>

          <div class="drawer-body">
            <div class="drawer-meta-pill">
              <span
                class="cal-dot"
                :style="{ background: resolveCalendarColor(selected.event.calendarColor, selected.event.calendarId) }"
              />
              <span>{{ selected.event.calendarName }}</span>
            </div>

            <div v-if="selectedEventLockedReason" class="locked-notice">
              <Lock :size="14" />
              <span>{{ t('calendarPanel.detail.lockedHint') }}</span>
            </div>

            <label class="field">
              <span class="field-label">{{ t('calendarPanel.detail.titleLabel') }}</span>
              <input
                v-model="eventDraft.title"
                class="field-input"
                type="text"
                :disabled="!!selectedEventLockedReason"
              />
            </label>

            <div class="time-section">
              <div class="time-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.startLabel') }}</span>
                <CalendarDateTimePicker
                  v-if="selected.event.allDay"
                  :model-value="eventDraft.start.slice(0, 10)"
                  mode="date"
                  disabled
                />
                <CalendarDateTimePicker
                  v-else
                  :model-value="eventDraft.start"
                  mode="datetime"
                  :disabled="!!selectedEventLockedReason"
                  @update:model-value="updateEventDraftStart"
                />
              </div>

              <div class="time-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.endLabel') }}</span>
                <CalendarDateTimePicker
                  v-if="selected.event.allDay"
                  :model-value="eventDraft.end.slice(0, 10)"
                  mode="date"
                  disabled
                />
                <CalendarDateTimePicker
                  v-else
                  v-model="eventDraft.end"
                  mode="datetime"
                  :duration-from="eventDraft.start"
                  :disabled="!!selectedEventLockedReason"
                />
              </div>

              <div v-if="!selected.event.allDay && !selectedEventLockedReason" class="duration-pills-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.quickDuration') }}</span>
                <div class="duration-pills">
                  <button
                    v-for="preset in QUICK_DURATION_PRESETS"
                    :key="preset"
                    type="button"
                    class="duration-pill"
                    :class="{ active: eventDraftDurationMin === preset }"
                    @click="applyEventDraftDuration(preset)"
                  >
                    {{ formatDurationPresetLabel(preset) }}
                  </button>
                </div>
              </div>

              <div v-if="eventDraftTimeInvalid" class="field-error-hint">
                {{ t('calendarPanel.toast.endBeforeStart') }}
              </div>
            </div>

            <label class="field">
              <span class="field-label"><MapPin :size="12" /> {{ t('calendarPanel.detail.location') }}</span>
              <input
                v-model="eventDraft.location"
                class="field-input"
                type="text"
                :disabled="!!selectedEventLockedReason"
                :placeholder="t('calendarPanel.detail.locationPlaceholder')"
              />
            </label>

            <label class="field field-grow">
              <span class="field-label">{{ t('calendarPanel.detail.description') }}</span>
              <textarea
                v-model="eventDraft.description"
                class="field-textarea field-textarea--grow"
                rows="6"
                :disabled="!!selectedEventLockedReason"
                :placeholder="t('calendarPanel.detail.descriptionPlaceholder')"
              />
            </label>

            <div v-if="selected.event.recurrence" class="readonly-meta">
              <Repeat :size="13" />
              <span><strong>{{ t('calendarPanel.detail.recurrence') }}:</strong> {{ selected.event.recurrence }}</span>
            </div>
            <div v-if="selected.event.organizer" class="readonly-meta">
              <Users :size="13" />
              <span><strong>{{ t('calendarPanel.detail.organizer') }}:</strong> {{ selected.event.organizer }}</span>
            </div>
            <div v-if="selected.event.attendees?.length" class="readonly-meta">
              <Users :size="13" />
              <span><strong>{{ t('calendarPanel.detail.attendees') }}:</strong> {{ selected.event.attendees.join(', ') }}</span>
            </div>
          </div>

          <div class="drawer-footer">
            <button
              type="button"
              class="btn-secretary"
              :disabled="dispatching"
              @click="askSecretaryForEvent(selected.event)"
            >
              <MessagesSquare :size="14" />
              <span>{{ t('calendarPanel.detail.askSecretary') }}</span>
            </button>

            <div v-if="!selectedEventLockedReason" class="drawer-footer-actions">
              <button
                type="button"
                class="btn-danger-ghost"
                :disabled="deletingEvent"
                @click="deleteSelectedEvent"
              >
                <Trash2 :size="14" />
                <span>{{ t('calendarPanel.detail.delete') }}</span>
              </button>
              <button
                type="button"
                class="btn-primary-sm"
                :disabled="savingEvent || eventDraftTimeInvalid"
                @click="saveEventDetail"
              >
                {{ savingEvent ? t('calendarPanel.detail.saving') : t('calendarPanel.detail.save') }}
              </button>
            </div>
          </div>
        </template>

        <!-- 待办时间块详情 -->
        <template v-else-if="selected.kind === 'todo-block' && selectedTodo && selectedJournalEntry && slotDraft">
          <div class="drawer-head">
            <h2>{{ t('calendarPanel.detail.todoBlockTitle') }}</h2>
            <button type="button" class="top-icon-btn" :title="t('calendarPanel.detail.close')" @click="closeDetail">
              <X :size="16" />
            </button>
          </div>

          <div class="drawer-body">
            <div class="todo-detail-title-row">
              <button
                type="button"
                class="pool-check"
                :class="{ checked: selectedTodo.status === 'completed' }"
                @click="toggleTodoDone(selectedTodo)"
              >
                <Check v-if="selectedTodo.status === 'completed'" :size="11" />
              </button>
              <div class="todo-detail-title" :class="{ completed: selectedTodo.status === 'completed' }">
                {{ selectedTodo.title }}
              </div>
            </div>

            <div class="time-section">
              <div class="time-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.startLabel') }}</span>
                <CalendarDateTimePicker
                  :model-value="slotDraft.start"
                  mode="datetime"
                  @update:model-value="updateSlotDraftStart"
                />
              </div>
              <div class="time-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.endLabel') }}</span>
                <CalendarDateTimePicker
                  v-model="slotDraft.end"
                  mode="datetime"
                  :duration-from="slotDraft.start"
                />
              </div>
              <div class="duration-pills-row">
                <span class="time-row-label">{{ t('calendarPanel.detail.quickDuration') }}</span>
                <div class="duration-pills">
                  <button
                    v-for="preset in QUICK_DURATION_PRESETS"
                    :key="preset"
                    type="button"
                    class="duration-pill"
                    :class="{ active: slotDraftDurationMin === preset }"
                    @click="applySlotDraftDuration(preset)"
                  >
                    {{ formatDurationPresetLabel(preset) }}
                  </button>
                </div>
              </div>
              <div v-if="slotDraftTimeInvalid" class="field-error-hint">
                {{ t('calendarPanel.toast.endBeforeStart') }}
              </div>
            </div>

            <div class="slot-actions-row">
              <button
                type="button"
                class="btn-secondary-sm"
                :disabled="savingSlot || slotDraftTimeInvalid"
                @click="saveSlotDetail"
              >
                {{ t('calendarPanel.detail.updateSlot') }}
              </button>
              <button type="button" class="btn-danger-ghost" @click="removeSelectedSlot">
                <Trash2 :size="13" />
                <span>{{ t('calendarPanel.detail.removeSlot') }}</span>
              </button>
            </div>

            <!-- 同步占住外部日历 -->
            <div v-if="selectedJournalEntry.eventId || writableCalendars.length > 0" class="sync-cal-box">
              <template v-if="selectedJournalEntry.eventId">
                <div class="synced-pill">
                  <Check :size="13" />
                  <span>{{ t('calendarPanel.detail.alreadySynced') }}</span>
                </div>
              </template>
              <template v-else-if="writableCalendars.length > 0">
                <div class="field">
                  <span class="field-label">{{ t('calendarPanel.detail.selectTargetCalendar') }}</span>
                  <AppSelect
                    v-model="slotDraft.targetCalendarKey"
                    :options="writableCalendarOptions"
                    block
                    class="cal-form-select"
                  />
                </div>
                <button
                  type="button"
                  class="btn-secondary-sm full"
                  :disabled="syncingSlotToCal"
                  @click="syncSelectedSlotToCalendar"
                >
                  <Upload :size="13" />
                  <span>
                    {{ syncingSlotToCal ? t('calendarPanel.detail.syncingToCalendar') : t('calendarPanel.detail.syncToCalendar') }}
                  </span>
                </button>
              </template>
            </div>

            <div v-if="selectedTodo.description" class="todo-desc-box">
              <span class="field-label">{{ t('calendarPanel.detail.description') }}</span>
              <p>{{ selectedTodo.description }}</p>
            </div>

            <div v-if="selectedTodo.sources?.length" class="todo-sources-box">
              <span class="field-label">{{ t('calendarPanel.detail.sources') }}</span>
              <ul>
                <li v-for="src in selectedTodo.sources" :key="src.id">
                  {{ src.label || src.subject || src.path || src.url || src.kind }}
                </li>
              </ul>
            </div>
          </div>

          <div class="drawer-footer">
            <button
              type="button"
              class="btn-secretary"
              :disabled="dispatching"
              @click="askSecretaryForTodo(selectedTodo)"
            >
              <MessagesSquare :size="14" />
              <span>{{ t('calendarPanel.detail.askSecretaryTodo') }}</span>
            </button>
            <button
              type="button"
              class="btn-secondary-sm full"
              @click="switchViewMode('todos', selectedTodo.id)"
            >
              <ExternalLink :size="13" />
              <span>{{ t('calendarPanel.detail.openInTodoPanel') }}</span>
            </button>
          </div>
        </template>

        <!-- 普通待办详情（点击顶部截止待办或左侧待办池打开，支持就地编辑） -->
        <template v-else-if="selected.kind === 'todo' && selectedTodo && todoDraft">
          <div class="drawer-head">
            <h2>{{ t('calendarPanel.detail.todoTitle') }}</h2>
            <button type="button" class="top-icon-btn" :title="t('calendarPanel.detail.close')" @click="closeDetail">
              <X :size="16" />
            </button>
          </div>

          <div class="drawer-body">
            <div class="todo-detail-title-row">
              <button
                type="button"
                class="pool-check todo-detail-check"
                :class="{ checked: selectedTodo.status === 'completed' }"
                @click="toggleTodoDone(selectedTodo)"
              >
                <Check v-if="selectedTodo.status === 'completed'" :size="11" />
              </button>
              <input
                v-model="todoDraft.title"
                class="field-input todo-detail-title-input"
                type="text"
                :placeholder="t('todoPanel.fieldTitle')"
              />
            </div>

            <div class="field-row-inline">
              <div class="field">
                <span class="field-label">{{ t('todoPanel.fieldStatus') }}</span>
                <AppSelect
                  v-model="todoDraft.status"
                  :options="todoStatusOptions"
                  block
                  class="cal-form-select"
                />
              </div>

              <div class="field">
                <span class="field-label">{{ t('todoPanel.fieldPriority') }}</span>
                <AppSelect
                  v-model="todoDraft.priority"
                  :options="todoPriorityOptions"
                  block
                  class="cal-form-select"
                />
              </div>
            </div>

            <div class="field-row-inline">
              <div class="field">
                <span class="field-label"><Clock :size="12" /> {{ t('calendarPanel.detail.dueDateLabel') }}</span>
                <CalendarDateTimePicker
                  v-model="todoDraft.dueDate"
                  mode="date"
                  clearable
                />
              </div>

              <label class="field">
                <span class="field-label">{{ t('todoPanel.fieldTags') }}</span>
                <input
                  v-model="todoDraft.tagsText"
                  class="field-input"
                  type="text"
                  :placeholder="t('todoPanel.tagsPlaceholder')"
                />
              </label>
            </div>

            <label class="field field-grow">
              <span class="field-label">{{ t('calendarPanel.detail.description') }}</span>
              <textarea
                v-model="todoDraft.description"
                class="field-textarea field-textarea--grow"
                rows="5"
                :placeholder="t('todoPanel.descriptionPlaceholder')"
              />
            </label>

            <div v-if="selectedTodo.sources?.length" class="todo-sources-box">
              <span class="field-label">{{ t('calendarPanel.detail.sources') }}</span>
              <ul>
                <li v-for="src in selectedTodo.sources" :key="src.id">
                  {{ src.label || src.subject || src.path || src.url || src.kind }}
                </li>
              </ul>
            </div>
          </div>

          <div class="drawer-footer">
            <button
              type="button"
              class="btn-secretary"
              :disabled="dispatching"
              @click="askSecretaryForTodo(selectedTodo)"
            >
              <MessagesSquare :size="14" />
              <span>{{ t('calendarPanel.detail.askSecretaryTodo') }}</span>
            </button>

            <div class="drawer-footer-actions">
              <button
                type="button"
                class="btn-danger-ghost"
                :disabled="deletingTodo"
                @click="deleteSelectedTodo"
              >
                <Trash2 :size="14" />
                <span>{{ t('calendarPanel.detail.deleteTodo') }}</span>
              </button>
              <button
                type="button"
                class="btn-primary-sm"
                :disabled="savingTodo"
                @click="saveTodoDetail"
              >
                {{ savingTodo ? t('calendarPanel.detail.saving') : t('calendarPanel.detail.save') }}
              </button>
            </div>

            <button
              type="button"
              class="btn-secondary-sm full"
              @click="switchViewMode('todos', selectedTodo.id)"
            >
              <ExternalLink :size="13" />
              <span>{{ t('calendarPanel.detail.openInTodoPanel') }}</span>
            </button>
          </div>
        </template>
      </aside>

      <!-- 左侧待办池隐藏（全部待办视图或手动收起）时，返回按钮仍保持在左下角同一位置；独立窗口仅在从日程切入「全部待办」时展示返回日程 -->
      <button
        v-if="(!props.standalone && (!showTodoPool || viewMode === 'todos')) || (props.standalone && viewMode === 'todos' && enteredTodosFromSchedule)"
        type="button"
        class="corner-back-btn"
        :title="viewMode === 'todos' && enteredTodosFromSchedule ? t('calendarPanel.backToSchedule') : t('calendarPanel.closePanel')"
        @click="handleBackAction"
      >
        <ArrowLeft :size="15" />
        <span>{{ t('calendarPanel.back') }}</span>
      </button>
    </div>

    <!-- 重复日程作用范围选择弹窗（仅这一场 / 整个系列） -->
    <div
      v-if="recurringScopePrompt"
      class="recurring-scope-overlay"
      @click.self="resolveRecurringScope(null)"
    >
      <div class="recurring-scope-card" role="dialog" aria-modal="true">
        <div class="recurring-scope-head">
          <h3>
            {{
              recurringScopePrompt.mode === 'delete'
                ? t('calendarPanel.recurringScope.deleteTitle')
                : recurringScopePrompt.mode === 'edit'
                  ? t('calendarPanel.recurringScope.editTitle')
                  : t('calendarPanel.recurringScope.moveTitle')
            }}
          </h3>
          <button
            type="button"
            class="top-icon-btn"
            :title="t('calendarPanel.detail.cancel')"
            @click="resolveRecurringScope(null)"
          >
            <X :size="15" />
          </button>
        </div>
        <p class="recurring-scope-msg">
          {{
            recurringScopePrompt.mode === 'delete'
              ? t('calendarPanel.recurringScope.deleteMessage', { title: recurringScopePrompt.title })
              : recurringScopePrompt.mode === 'edit'
                ? t('calendarPanel.recurringScope.editMessage', { title: recurringScopePrompt.title })
                : t('calendarPanel.recurringScope.moveMessage', { title: recurringScopePrompt.title })
          }}
        </p>
        <div class="recurring-scope-actions">
          <button
            type="button"
            class="btn-secondary-sm"
            @click="resolveRecurringScope(null)"
          >
            {{ t('calendarPanel.detail.cancel') }}
          </button>
          <button
            type="button"
            :class="recurringScopePrompt.mode === 'delete' ? 'btn-danger-ghost' : 'btn-secondary-sm'"
            data-scope="series"
            @click="resolveRecurringScope('series')"
          >
            {{
              recurringScopePrompt.mode === 'delete'
                ? t('calendarPanel.recurringScope.seriesDelete')
                : t('calendarPanel.recurringScope.seriesEdit')
            }}
          </button>
          <button
            type="button"
            :class="recurringScopePrompt.mode === 'delete' ? 'btn-danger-solid' : 'btn-primary-sm'"
            data-scope="single"
            @click="resolveRecurringScope('single')"
          >
            {{
              recurringScopePrompt.mode === 'delete'
                ? t('calendarPanel.recurringScope.singleDelete')
                : t('calendarPanel.recurringScope.singleEdit')
            }}
          </button>
        </div>
      </div>
    </div>

    <!-- 新建日程浮层（单击/框选空白或点月格时紧贴草稿块展开且不压暗画布；列表/待办视图下居中弹出） -->
    <div
      v-if="quickCreate"
      class="quick-create-overlay"
      :class="quickCreateAnchorPos ? 'is-anchored' : 'is-centered'"
      @click.self="closeQuickCreate"
    >
      <form
        ref="quickCreateCardRef"
        class="quick-create-card"
        :class="{ 'is-anchored': !!quickCreateAnchorPos }"
        :style="quickCreateAnchorPos ? { left: `${quickCreateAnchorPos.left}px`, top: `${quickCreateAnchorPos.top}px` } : undefined"
        @submit.prevent="submitQuickCreate"
      >
        <div class="qc-head">
          <h3>{{ t('calendarPanel.quickCreate.title') }}</h3>
          <button type="button" class="top-icon-btn" :title="t('calendarPanel.quickCreate.cancel')" @click="closeQuickCreate">
            <X :size="15" />
          </button>
        </div>

        <input
          ref="quickCreateInputRef"
          v-model="quickCreate.title"
          type="text"
          class="field-input"
          :placeholder="t('calendarPanel.quickCreate.titlePlaceholder')"
          required
        />

        <label v-if="!isQuickCreateLocalTodo" class="qc-allday-row">
          <input v-model="quickCreate.allDay" type="checkbox" />
          <span>{{ t('calendarPanel.quickCreate.allDay') }}</span>
        </label>

        <div v-if="!isQuickCreateLocalTodo && quickCreate.allDay" class="time-section">
          <div class="time-row">
            <span class="time-row-label">{{ t('calendarPanel.detail.startLabel') }}</span>
            <CalendarDateTimePicker v-model="quickCreate.startDate" mode="date" />
          </div>
          <div class="time-row">
            <span class="time-row-label">{{ t('calendarPanel.detail.endLabel') }}</span>
            <CalendarDateTimePicker v-model="quickCreate.endDate" mode="date" />
          </div>
          <div v-if="quickCreateTimeInvalid" class="field-error-hint">
            {{ t('calendarPanel.toast.endBeforeStart') }}
          </div>
        </div>

        <div v-else class="time-section">
          <div class="time-row">
            <span class="time-row-label">{{ t('calendarPanel.detail.startLabel') }}</span>
            <CalendarDateTimePicker
              :model-value="quickCreate.start"
              mode="datetime"
              @update:model-value="updateQuickCreateStart"
            />
          </div>
          <div class="time-row">
            <span class="time-row-label">{{ t('calendarPanel.detail.endLabel') }}</span>
            <CalendarDateTimePicker
              v-model="quickCreate.end"
              mode="datetime"
              :duration-from="quickCreate.start"
            />
          </div>
          <div class="duration-pills-row">
            <span class="time-row-label">{{ t('calendarPanel.detail.quickDuration') }}</span>
            <div class="duration-pills">
              <button
                v-for="preset in QUICK_DURATION_PRESETS"
                :key="preset"
                type="button"
                class="duration-pill"
                :class="{ active: quickCreateDurationMin === preset }"
                @click="applyQuickCreateDuration(preset)"
              >
                {{ formatDurationPresetLabel(preset) }}
              </button>
            </div>
          </div>
          <div v-if="quickCreateTimeInvalid" class="field-error-hint">
            {{ t('calendarPanel.toast.endBeforeStart') }}
          </div>
        </div>

        <label v-if="!isQuickCreateLocalTodo" class="field">
          <span class="field-label"><MapPin :size="12" /> {{ t('calendarPanel.detail.location') }}</span>
          <input
            v-model="quickCreate.location"
            type="text"
            class="field-input"
            :placeholder="t('calendarPanel.detail.locationPlaceholder')"
          />
        </label>

        <label class="field">
          <span class="field-label">{{ t('calendarPanel.detail.description') }}</span>
          <textarea
            v-model="quickCreate.description"
            class="field-textarea"
            rows="2"
            :placeholder="t('calendarPanel.detail.descriptionPlaceholder')"
          />
        </label>

        <div class="field">
          <span class="field-label">{{ t('calendarPanel.quickCreate.calendarLabel') }}</span>
          <AppSelect
            v-model="quickCreate.targetCalendarKey"
            :options="quickCreateCalendarOptions"
            block
            class="cal-form-select"
          />
        </div>

        <div class="qc-actions">
          <button type="button" class="btn-secondary-sm" @click="closeQuickCreate">
            {{ t('calendarPanel.quickCreate.cancel') }}
          </button>
          <button
            type="submit"
            class="btn-primary-sm"
            :disabled="quickCreate.submitting || !quickCreate.title.trim() || quickCreateTimeInvalid"
          >
            {{ quickCreate.submitting ? t('calendarPanel.quickCreate.creating') : t('calendarPanel.quickCreate.create') }}
          </button>
        </div>
      </form>
    </div>
  </div>
  </div>
</template>

<style scoped>
.calendar-overlay {
  position: fixed;
  inset: 0;
  z-index: 900;
  display: flex;
  background: transparent;
  animation: cal-fade-in 0.15s ease;
}

@keyframes cal-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.calendar-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--bg-primary);
  color: var(--text-primary);
  user-select: none;
  position: relative;
  overflow: hidden;
}

.cal-header {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: var(--workbench-panel-header-height, 38px);
  box-sizing: border-box;
  padding: 0 12px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  white-space: nowrap;
  -webkit-app-region: drag;
}

/* macOS 非全屏下红绿灯浮层贴在左上角，顶栏与关切/控制面板同源让位；全屏时恢复默认 */
.app-container.is-mac .cal-header {
  padding-left: var(--mac-traffic-light-inset);
}

.app-container.is-mac.is-fullscreen .cal-header {
  padding-left: 12px;
}

.cal-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.cal-header-center {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
}

.cal-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.cal-header button,
.cal-header .view-switch,
.cal-header .filter-wrap {
  -webkit-app-region: no-drag;
}

.cal-header-sep {
  width: 1px;
  height: 14px;
  background: var(--border-color);
  margin: 0 2px;
  flex-shrink: 0;
}

.cal-title-group {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cal-title-icon {
  color: var(--accent-primary);
}

.cal-title-group h1 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
}

.month-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: 0.01em;
}

.cal-nav-arrows {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.top-icon-btn {
  width: 24px;
  height: 24px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}

.top-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.top-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.nav-pill {
  height: 24px;
  padding: 0 9px;
  border-radius: 5px;
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.nav-pill:hover,
.nav-pill.active {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-color: var(--accent-primary);
}

.view-switch {
  display: inline-flex;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 1px;
}

.view-switch-btn {
  height: 22px;
  padding: 0 8px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.view-switch-btn.active {
  background: var(--bg-surface);
  color: var(--text-primary);
  font-weight: 500;
}

.filter-wrap {
  position: relative;
}

.filter-popover {
  position: absolute;
  right: 0;
  top: 28px;
  min-width: 220px;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 6px;
  z-index: 40;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.filter-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 6px;
  border-radius: 5px;
  font-size: 12px;
  cursor: pointer;
}

.filter-row:hover {
  background: var(--bg-hover);
}

.filter-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filter-acc {
  font-size: 11px;
  color: var(--text-muted);
}

.cal-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.sync-status {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.no-account-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 16px;
  font-size: 12px;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--accent-primary) 8%, var(--bg-secondary));
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.banner-link {
  border: none;
  background: transparent;
  color: var(--accent-primary);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}

.banner-link:hover {
  text-decoration: underline;
}

.cal-workspace {
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: hidden;
  position: relative;
}

/* ==================== 左侧栏（迷你月历 + 待办池） ==================== */

.todo-pool {
  width: 248px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-color);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.mini-calendar {
  flex-shrink: 0;
  padding: 10px 10px 8px;
  border-bottom: 1px solid var(--border-color);
  user-select: none;
}

.mini-cal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 4px 6px;
}

.mini-cal-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: 0.01em;
}

.mini-cal-nav {
  display: flex;
  align-items: center;
  gap: 2px;
}

.mini-cal-nav-btn {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  transition: background 0.12s ease, color 0.12s ease;
}

.mini-cal-nav-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mini-cal-weekdays {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  margin-bottom: 2px;
}

.mini-cal-weekday {
  text-align: center;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 20px;
}

.mini-cal-weeks {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.mini-cal-week {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  border-radius: 6px;
  transition: background 0.12s ease;
}

.mini-cal-week.is-active-week {
  background: color-mix(in srgb, var(--accent-primary) 9%, transparent);
}

.mini-cal-day {
  position: relative;
  height: 26px;
  border: none;
  background: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.mini-cal-day-num {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
  transition: background 0.12s ease, color 0.12s ease;
}

.mini-cal-day:hover .mini-cal-day-num {
  background: var(--bg-hover);
}

.mini-cal-day.is-outside .mini-cal-day-num {
  color: var(--text-muted);
  opacity: 0.45;
}

.mini-cal-day.is-selected:not(.is-today) .mini-cal-day-num {
  background: color-mix(in srgb, var(--accent-primary) 20%, transparent);
  color: var(--accent-primary);
  font-weight: 600;
}

.mini-cal-day.is-today .mini-cal-day-num {
  background: var(--accent-primary);
  color: var(--accent-contrast);
  font-weight: 600;
}

.mini-cal-day.has-items:not(.is-today)::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 2px;
  transform: translateX(-50%);
  width: 10px;
  height: 1.5px;
  border-radius: 1px;
  background: color-mix(in srgb, var(--text-secondary) 60%, transparent);
  pointer-events: none;
}

.mini-cal-day.is-outside.has-items:not(.is-today)::after {
  opacity: 0.45;
}

.mini-cal-day.is-selected.has-items:not(.is-today)::after {
  background: var(--accent-primary);
}

.pool-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px 6px;
}

.pool-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.pool-count {
  font-weight: 400;
  color: var(--text-muted);
}

.pool-link {
  border: none;
  background: transparent;
  color: var(--accent-primary);
  font-size: 11px;
  cursor: pointer;
}

.pool-add {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 10px 6px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
}

.pool-add-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.pool-add-input {
  flex: 1;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
  min-width: 0;
}

.pool-list {
  flex: 1;
  overflow-y: auto;
  padding: 4px 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.pool-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
  padding: 24px 10px;
}

.pool-empty-hint {
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  opacity: 0.78;
}

.pool-card {
  flex-shrink: 0;
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 8px;
  border-radius: 6px;
  background: transparent;
  cursor: grab;
  transition: background 0.1s ease;
}

/* 行与行之间只用发丝线分隔（与待办页一致），不再给每行套框 */
.pool-card + .pool-card::before {
  content: '';
  position: absolute;
  top: 0;
  left: 8px;
  right: 8px;
  height: 1px;
  background: color-mix(in srgb, var(--border-color) 70%, transparent);
  pointer-events: none;
}

.pool-card:hover {
  background: color-mix(in srgb, var(--text-primary) 3.5%, transparent);
}

.pool-card.is-selected {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
}

.pool-card:active {
  cursor: grabbing;
}

/* 紧急度：只改标题字色 + 截止标签，其余保持中性（与待办页 attention 语义一致） */
.pool-card.urgency-alert .pool-card-title {
  color: var(--brand-alert);
  font-weight: 550;
}

.pool-card.urgency-watch .pool-card-title {
  color: color-mix(in srgb, var(--text-primary) 55%, var(--accent-warning));
}

.pool-card.urgency-alert .meta-due {
  color: var(--brand-alert);
  background: color-mix(in srgb, var(--brand-alert) 14%, transparent);
}

.pool-card.urgency-watch .meta-due {
  color: var(--accent-warning);
  background: color-mix(in srgb, var(--accent-warning) 14%, transparent);
}

.pool-check {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  border: 1.5px solid color-mix(in srgb, var(--text-muted) 70%, transparent);
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  margin-top: 1px;
  flex-shrink: 0;
  transition: border-color 0.1s ease, background 0.1s ease;
}

.pool-check:hover {
  border-color: var(--text-secondary);
}

.pool-check.checked {
  background: color-mix(in srgb, var(--text-muted) 22%, transparent);
  border-color: color-mix(in srgb, var(--text-muted) 55%, transparent);
}

.pool-card-body {
  flex: 1;
  min-width: 0;
}

.pool-card-title {
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--text-primary);
  word-break: break-word;
}

.pool-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.meta-chip {
  height: 18px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 550;
  line-height: 18px;
  color: var(--text-muted);
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
}

.meta-scheduled {
  color: var(--text-secondary);
}

.meta-unscheduled {
  color: var(--text-muted);
}

.pool-footer {
  flex-shrink: 0;
  padding: 6px 10px;
  border-top: 1px solid var(--border-color);
  background: var(--bg-secondary);
}

.pool-back-btn {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.pool-back-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.corner-back-btn {
  position: absolute;
  left: 10px;
  bottom: 6px;
  z-index: 15;
  height: 30px;
  padding: 0 12px 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: color-mix(in srgb, var(--bg-secondary) 92%, transparent);
  backdrop-filter: blur(8px);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.corner-back-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-color: color-mix(in srgb, var(--text-muted) 40%, var(--border-color));
}

/* ==================== 中间周视图 ==================== */

.cal-canvas {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.cal-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}

.week-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.week-head-row {
  display: grid;
  grid-template-columns: 56px repeat(7, minmax(0, 1fr));
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  background: var(--bg-secondary);
}

.time-gutter-head {
  border-right: 1px solid var(--border-color);
}

.day-head-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 6px 4px 7px;
  border-right: 1px solid var(--border-color);
  font-size: 11px;
}

.day-head-cell:last-child {
  border-right: none;
}

.day-weekday {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.2;
}

.day-number {
  font-size: 15px;
  font-weight: 600;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}

.day-number-btn {
  border: none;
  background: transparent;
  color: inherit;
  padding: 0;
  cursor: pointer;
  transition: background 0.12s ease;
}

.day-number-btn:hover {
  background: var(--bg-hover);
}

.week-view.is-day-view .week-head-row,
.week-view.is-day-view .allday-row {
  grid-template-columns: 56px minmax(0, 1fr);
}

.week-view.is-day-view .day-head-cell {
  flex-direction: row;
  justify-content: flex-start;
  gap: 8px;
  padding: 8px 14px;
}

.week-view.is-day-view .day-columns {
  grid-template-columns: minmax(0, 1fr);
}

.day-head-cell.is-today .day-weekday {
  color: var(--accent-primary);
  font-weight: 600;
}

.day-head-cell.is-today .day-number {
  background: var(--accent-primary);
  color: var(--accent-contrast);
}

.allday-row {
  display: grid;
  grid-template-columns: 56px repeat(7, minmax(0, 1fr));
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-primary);
  flex-shrink: 0;
  max-height: 84px;
  overflow-y: auto;
  scrollbar-width: none;
}

.allday-row::-webkit-scrollbar {
  display: none;
}

.allday-gutter {
  font-size: 10px;
  line-height: 1.25;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4px 3px;
  border-right: 1px solid var(--border-color);
  text-align: center;
  word-break: keep-all;
}

.allday-cell {
  padding: 3px;
  border-right: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.allday-cell:last-child {
  border-right: none;
}

.allday-chip {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11px;
  background: color-mix(in srgb, var(--chip-color) 16%, var(--bg-surface));
  cursor: pointer;
  min-width: 0;
}

.allday-chip.is-due-todo {
  cursor: grab;
}

.allday-chip.is-completed {
  opacity: 0.55;
  text-decoration: line-through;
}

.allday-chip.is-draft {
  background: color-mix(in srgb, var(--chip-color) 26%, var(--bg-surface));
  outline: 1.5px solid var(--accent-primary);
  font-weight: 500;
}

.allday-chip-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.week-grid-scroll {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  position: relative;
  scrollbar-width: none;
}

.week-grid-scroll::-webkit-scrollbar {
  display: none;
}

.week-grid-body {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  position: relative;
}

.time-gutter {
  position: relative;
  border-right: 1px solid var(--border-color);
  background: var(--bg-primary);
}

.time-label {
  position: absolute;
  right: 6px;
  transform: translateY(-50%);
  font-size: 10px;
  color: var(--text-muted);
  pointer-events: none;
}

.time-label.is-off-hours {
  opacity: 0.55;
}

.day-columns {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  position: relative;
}

.day-column {
  position: relative;
  border-right: 1px solid var(--border-color);
}

.day-column:last-child {
  border-right: none;
}

.day-column.is-today {
  background: color-mix(in srgb, var(--accent-primary) 3%, transparent);
}

.hour-slot {
  border-bottom: 1px solid color-mix(in srgb, var(--border-color) 52%, transparent);
  box-sizing: border-box;
  position: relative;
}

.hour-slot.is-off-hours {
  background: color-mix(in srgb, var(--text-primary) 2.6%, transparent);
}

.now-line {
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--brand-alert);
  z-index: 15;
  pointer-events: none;
}

.now-dot {
  position: absolute;
  left: -4px;
  top: -3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--brand-alert);
}

.ghost-preview {
  position: absolute;
  left: 3px;
  right: 3px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--ghost-color, var(--accent-primary)) 24%, var(--bg-surface));
  padding: 2px 5px;
  z-index: 25;
  pointer-events: none;
  overflow: hidden;
  box-sizing: border-box;
}

.hover-slot-preview {
  position: absolute;
  left: 3px;
  right: 3px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
  padding: 2px 6px;
  z-index: 4;
  pointer-events: none;
  overflow: hidden;
  box-sizing: border-box;
  display: flex;
  align-items: center;
}

.hover-slot-time {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--accent-primary);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.draft-preview {
  position: absolute;
  left: 3px;
  right: 3px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--draft-color, var(--accent-primary)) 24%, var(--bg-surface));
  outline: 1.5px solid var(--accent-primary);
  padding: 3px 7px;
  z-index: 28;
  pointer-events: none;
  overflow: hidden;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.draft-preview.is-compact {
  flex-direction: row;
  align-items: center;
  gap: 6px;
  padding: 2px 6px;
}

.draft-time {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.draft-title {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.ghost-preview--todo {
  --ghost-color: var(--brand-vital);
}

.ghost-time {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-primary);
}

.ghost-title {
  font-size: 11px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.time-block {
  position: absolute;
  border-radius: 6px;
  background: color-mix(in srgb, var(--block-color) 16%, var(--bg-surface));
  overflow: visible;
  cursor: grab;
  z-index: 5;
  box-sizing: border-box;
  transition: background 0.12s ease;
}

.time-block-body {
  position: relative;
  width: 100%;
  height: 100%;
  padding: 4px 7px;
  border-radius: inherit;
  overflow: hidden;
  box-sizing: border-box;
}

.time-block:hover {
  z-index: 10;
  background: color-mix(in srgb, var(--block-color) 24%, var(--bg-surface));
}

.time-block.is-locked {
  cursor: pointer;
}

.time-block.is-selected {
  outline: 1.5px solid var(--accent-primary);
  z-index: 12;
}

.time-block.is-completed {
  opacity: 0.55;
}

.time-block.is-completed .block-title {
  text-decoration: line-through;
}

.time-block.is-pending-sync {
  opacity: 0.78;
  cursor: progress;
}

.block-corner-icon--sync {
  opacity: 0.85 !important;
  color: var(--accent-primary);
}

.block-corner-icon {
  position: absolute;
  top: 4px;
  right: 4px;
  color: var(--text-muted);
  opacity: 0.45;
  pointer-events: none;
  transition: opacity 0.12s ease;
}

.time-block:hover .block-corner-icon {
  opacity: 0.9;
}

.time-block.is-narrow .block-corner-icon {
  opacity: 0;
}

.time-block.is-narrow:hover .block-corner-icon {
  opacity: 0.85;
}

.block-head {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
}

.block-head .mini-check {
  margin-top: 1px;
}

.block-title {
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.time-block.is-narrow .time-block-body {
  padding: 3px 5px;
}

.time-block.is-narrow .block-head {
  gap: 2px;
}

.time-block.is-narrow .block-time,
.time-block.is-narrow .block-location {
  font-size: 10px;
}

.time-block.is-multiline .block-title {
  line-height: 1.25;
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: var(--title-lines, 2);
  -webkit-box-orient: vertical;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.block-time {
  font-size: 10.5px;
  line-height: 1.3;
  color: color-mix(in srgb, var(--text-primary) 72%, transparent);
  margin-top: 2px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.block-location {
  font-size: 10.5px;
  line-height: 1.3;
  color: color-mix(in srgb, var(--text-primary) 62%, transparent);
  margin-top: 1px;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.block-tag-row {
  margin-top: 3px;
}

.block-tag {
  display: inline-block;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--block-color) 20%, transparent);
  color: var(--text-secondary);
  font-size: 9.5px;
  line-height: 1.4;
}

.mini-check {
  width: 13px;
  height: 13px;
  border-radius: 3.5px;
  border: 1.5px solid color-mix(in srgb, var(--text-muted) 75%, transparent);
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
}

.mini-check.checked {
  background: color-mix(in srgb, var(--text-muted) 22%, transparent);
  border-color: color-mix(in srgb, var(--text-muted) 55%, transparent);
}

.resize-handle {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -3px;
  height: 6px;
  cursor: ns-resize;
  z-index: 2;
}

/* ==================== 月视图 ==================== */

.month-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
}

.month-head-row {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-secondary);
  flex-shrink: 0;
}

.month-head-cell {
  padding: 7px 8px;
  text-align: center;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-muted);
  border-right: 1px solid var(--border-color);
}

.month-head-cell:last-child {
  border-right: none;
}

.month-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  grid-template-rows: repeat(6, minmax(0, 1fr));
}

.month-cell {
  border-right: 1px solid var(--border-color);
  border-bottom: 1px solid var(--border-color);
  padding: 4px 5px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  cursor: pointer;
  transition: background 0.1s ease;
}

.month-cell:nth-child(7n) {
  border-right: none;
}

.month-cell:nth-last-child(-n + 7) {
  border-bottom: none;
}

.month-cell:hover {
  background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
}

.month-cell.is-outside {
  background: color-mix(in srgb, var(--bg-secondary) 45%, transparent);
}

.month-cell.is-outside .month-day-num {
  color: var(--text-muted);
  opacity: 0.55;
}

.month-cell.is-today {
  background: color-mix(in srgb, var(--accent-primary) 5%, transparent);
}

.month-cell.is-draft-day {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
}

.month-cell.is-drop-target {
  background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
}

.month-cell-head {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-shrink: 0;
}

.month-day-num {
  min-width: 22px;
  height: 22px;
  padding: 0 5px;
  border-radius: 11px;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 11.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}

.month-day-num:hover {
  background: var(--bg-hover);
}

.month-day-num.is-today {
  background: var(--accent-primary);
  color: var(--accent-contrast);
  font-weight: 600;
}

.month-cell-items {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
}

.month-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 1.5px 5px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1.35;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--item-color) 14%, var(--bg-surface));
  cursor: pointer;
  min-width: 0;
  flex-shrink: 0;
}

.month-item:hover {
  background: color-mix(in srgb, var(--item-color) 22%, var(--bg-surface));
}

.month-item.is-allday {
  background: color-mix(in srgb, var(--item-color) 20%, var(--bg-surface));
}

.month-item.is-completed {
  opacity: 0.55;
  text-decoration: line-through;
}

.month-item.is-draft {
  background: color-mix(in srgb, var(--item-color) 26%, var(--bg-surface));
  outline: 1.5px solid var(--accent-primary);
  font-weight: 500;
}

.month-item-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--item-color);
  flex-shrink: 0;
}

.month-item-time {
  font-size: 10px;
  color: var(--text-secondary);
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.month-item-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}

.month-more-btn {
  align-self: flex-start;
  padding: 0 5px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  flex-shrink: 0;
}

.month-more-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* ==================== 列表视图 ==================== */

.agenda-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 20px 52px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.agenda-day {
  flex-shrink: 0;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-secondary);
  overflow: hidden;
}

.agenda-day.is-today {
  border-color: var(--accent-primary);
}

.agenda-day-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-color);
  font-size: 12.5px;
  font-weight: 600;
}

.agenda-date {
  color: var(--text-muted);
  font-weight: 400;
}

.agenda-empty-day {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--text-muted);
}

.agenda-items {
  display: flex;
  flex-direction: column;
}

.agenda-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border-color) 50%, transparent);
  cursor: pointer;
  font-size: 12.5px;
}

.agenda-row:last-child {
  border-bottom: none;
}

.agenda-row:hover {
  background: var(--bg-hover);
}

.agenda-bar {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.agenda-bar.dashed {
  opacity: 0.75;
}

.agenda-time {
  width: 92px;
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.agenda-title {
  flex: 1;
  min-width: 0;
  line-height: 1.4;
  word-break: break-word;
}

.agenda-title.completed {
  text-decoration: line-through;
  opacity: 0.55;
}

.agenda-badge {
  flex-shrink: 0;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

/* ==================== 右侧详情抽屉（浮层贴右，不挤压周视图列宽） ==================== */

.detail-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 352px;
  max-width: calc(100% - 24px);
  z-index: 30;
  border-left: 1px solid var(--border-color);
  background: var(--bg-secondary);
  box-shadow: -10px 0 28px rgba(0, 0, 0, 0.28);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-color);
}

.drawer-head h2 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
}

.drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  user-select: text;
}

.drawer-meta-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.locked-notice {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--brand-caution) 12%, var(--bg-surface));
  border: 1px solid color-mix(in srgb, var(--brand-caution) 35%, transparent);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-grow {
  flex: 1;
  min-height: 160px;
}

.field-textarea--grow {
  flex: 1;
  min-height: 140px;
  line-height: 1.5;
  resize: vertical;
}

.field-label {
  font-size: 11px;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.field-input,
.field-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  transition: border-color 0.12s ease;
}

.field-input {
  height: 32px;
}

.field-input:hover:not(:disabled),
.field-textarea:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent-primary) 45%, var(--border-color));
}

.field-input:focus,
.field-textarea:focus {
  border-color: var(--accent-primary);
}

.field-input:disabled,
.field-textarea:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.cal-form-select :deep(.app-select-trigger) {
  height: 32px;
  padding: 0 9px;
  border-radius: 6px;
  background: var(--bg-primary);
  border-color: var(--border-color);
  font-size: 12.5px;
  box-sizing: border-box;
}

.time-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: color-mix(in srgb, var(--bg-primary) 55%, var(--bg-secondary));
}

.time-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.time-row-label {
  flex-shrink: 0;
  width: 30px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.duration-pills-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
}

.duration-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  flex: 1;
  min-width: 0;
}

.duration-pill {
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.duration-pill:hover {
  border-color: color-mix(in srgb, var(--accent-primary) 45%, var(--border-color));
  color: var(--text-primary);
}

.duration-pill.active {
  border-color: color-mix(in srgb, var(--accent-primary) 60%, transparent);
  background: color-mix(in srgb, var(--accent-primary) 14%, var(--bg-primary));
  color: var(--accent-primary);
  font-weight: 500;
}

.field-error-hint {
  font-size: 11.5px;
  color: var(--brand-alert, #ef4444);
  padding-left: 38px;
}

.field-row-2 {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
}

.field-row-inline {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.todo-detail-check {
  margin-top: 8px;
}

.todo-detail-title-input {
  flex: 1;
  font-weight: 600;
  font-size: 13px;
}

.readonly-meta {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-secondary);
  word-break: break-all;
}

.todo-detail-title-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.todo-detail-title {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
}

.todo-detail-title.completed {
  text-decoration: line-through;
  opacity: 0.6;
}

.slot-actions-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.sync-cal-box {
  padding: 10px;
  border-radius: 7px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.synced-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--brand-vital);
}

.todo-schedule-hint {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-primary);
  border: 1px dashed var(--border-color);
}

.todo-desc-box p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
}

.todo-sources-box ul {
  margin: 4px 0 0;
  padding-left: 16px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.drawer-footer {
  padding: 12px 14px;
  border-top: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.drawer-footer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.btn-secretary {
  height: 32px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--accent-primary) 45%, transparent);
  background: color-mix(in srgb, var(--accent-primary) 14%, var(--bg-surface));
  color: var(--accent-primary);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
}

.btn-secretary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent-primary) 22%, var(--bg-surface));
}

.btn-primary-sm {
  height: 28px;
  padding: 0 12px;
  border-radius: 6px;
  border: none;
  background: var(--accent-primary);
  color: var(--accent-contrast);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.btn-primary-sm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-secondary-sm {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
}

.btn-secondary-sm:hover:not(:disabled) {
  background: var(--bg-hover);
}

.btn-secondary-sm.full {
  width: 100%;
}

.btn-danger-ghost {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--brand-alert);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.btn-danger-ghost:hover:not(:disabled) {
  background: color-mix(in srgb, var(--brand-alert) 12%, transparent);
}

/* ==================== 新建日程浮层（锚定草稿块贴边弹出 / 列表与待办视图居中弹出） ==================== */

.quick-create-overlay {
  position: fixed;
  inset: 0;
  z-index: 950;
}

.quick-create-overlay.is-centered {
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}

.quick-create-overlay.is-anchored {
  background: transparent;
}

.quick-create-card {
  width: 396px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 64px);
  overflow-y: auto;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: 10px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.34);
  box-sizing: border-box;
}

.quick-create-card.is-anchored {
  position: fixed;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
}

.qc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.qc-allday-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  width: fit-content;
}

.qc-head h3 {
  margin: 0;
  font-size: 14px;
}

.qc-time {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.qc-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.recurring-scope-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  background: rgba(0, 0, 0, 0.36);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.recurring-scope-card {
  width: min(400px, calc(100vw - 32px));
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.28);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.recurring-scope-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.recurring-scope-head h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.recurring-scope-msg {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.recurring-scope-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}

.btn-danger-solid {
  height: 30px;
  padding: 0 12px;
  border-radius: 7px;
  border: 1px solid var(--error-color, #ef4444);
  background: var(--error-color, #ef4444);
  color: #fff;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.btn-danger-solid:hover {
  filter: brightness(1.06);
}

.spin {
  animation: cal-spin 0.9s linear infinite;
}

@keyframes cal-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@media (max-width: 960px) {
  .todo-pool {
    width: 216px;
  }
}

@media (max-width: 1080px) {
  .sync-status {
    display: none;
  }
}
</style>
