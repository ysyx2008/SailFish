/**
 * 日程面板纯布局与时间块映射逻辑
 *
 * 独立于 Vue 组件，便于单测验证：
 * - 周区间计算（周一为每周第一天）
 * - 外部日程与待办 scheduled 时间块的去重合并
 * - 并发重叠事件的列排布（interval graph column packing）
 * - 拖拽分级锁定判定（readonly / external）
 */

import type {
  CalendarEventOccurrence,
  TodoItem,
  TodoJournalEntry,
} from '@sailfish/shared-types'

export type TimelineBlockKind = 'event' | 'todo-block' | 'linked-todo-event'
export type BlockLockReason = 'readonly' | 'external' | null

export interface TimelineBlock {
  /** 唯一渲染键 */
  key: string
  kind: TimelineBlockKind
  title: string
  /** 所在本地日历日 YYYY-MM-DD */
  dayYmd: string
  /** 本日开始分钟（0..1440） */
  startMin: number
  /** 本日结束分钟（0..1440，至少 startMin + 15 用于渲染可见） */
  endMin: number
  /** 原始完整起止 ISO */
  startIso: string
  endIso: string
  color: string
  completed: boolean
  lockReason: BlockLockReason
  /** 外部日程原文（event / linked-todo-event 有） */
  event?: CalendarEventOccurrence
  /** 关联待办（todo-block / linked-todo-event 有） */
  todo?: TodoItem
  /** 关联 scheduled journal（todo-block / linked-todo-event 有） */
  journalEntry?: TodoJournalEntry
}

export interface PositionedTimelineBlock extends TimelineBlock {
  colIndex: number
  colCount: number
}

export interface AllDayItem {
  key: string
  kind: 'event' | 'due-todo'
  dayYmd: string
  title: string
  color: string
  completed: boolean
  event?: CalendarEventOccurrence
  todo?: TodoItem
}

export interface WeekLayoutResult {
  days: Date[]
  dayYmds: string[]
  timedByDay: Record<string, PositionedTimelineBlock[]>
  allDayByDay: Record<string, AllDayItem[]>
}

const FALLBACK_CALENDAR_COLORS = [
  '#3b82f6',
  '#10b981',
  '#8b5cf6',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#6366f1',
  '#14b8a6',
]

export const DEFAULT_TODO_BLOCK_COLOR = '#10b981'

export function resolveCalendarColor(rawColor: string | undefined, seed: string): string {
  const trimmed = rawColor?.trim()
  if (trimmed && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) {
    return trimmed
  }
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  return FALLBACK_CALENDAR_COLORS[Math.abs(hash) % FALLBACK_CALENDAR_COLORS.length]
}

export function localYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function addDays(d: Date, delta: number): Date {
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta, 0, 0, 0, 0)
  return next
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

/** 获取所在周的周一 00:00:00（本地时区） */
export function getWeekStartMonday(d: Date): Date {
  const day = d.getDay() // 0=Sun, 1=Mon, ..., 6=Sat
  const diff = day === 0 ? -6 : 1 - day
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff, 0, 0, 0, 0)
}

export function getWeekDays(weekStart: Date): Date[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))
}

export function formatHm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatMinutesHm(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMinutes)))
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export function snapMinutes(minutes: number, step = 15): number {
  return Math.round(minutes / step) * step
}

/** 向下吸附到刻度起点（用于悬停与空白单击，保证高亮时段始终包含指针位置） */
export function floorSnapMinutes(minutes: number, step = 15): number {
  return Math.floor(minutes / step) * step
}

export function toDateTimeLocalValue(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day}T${hh}:${mm}`
}

export function fromDateTimeLocalValue(value: string): string | null {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

export function getEventLockReason(ev: CalendarEventOccurrence): BlockLockReason {
  if (ev.readonly) return 'readonly'
  if (ev.isExternalOrganizer) return 'external'
  return null
}

/** 提取截止日期 YYYY-MM-DD（支持 YYYY-MM-DD 或 ISO 字符串） */
export function extractDueYmd(dueDate?: string): string | null {
  if (!dueDate) return null
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(dueDate.trim())
  if (m && dueDate.trim().length === 10) return m[1]
  const parsed = new Date(dueDate)
  if (!Number.isNaN(parsed.getTime())) return localYmd(parsed)
  return m ? m[1] : null
}

/** 同一天内重叠块的列分布算法 */
export function layoutDayBlocks(blocks: TimelineBlock[]): PositionedTimelineBlock[] {
  if (blocks.length === 0) return []
  const sorted = [...blocks].sort((a, b) => {
    if (a.startMin !== b.startMin) return a.startMin - b.startMin
    return (b.endMin - b.startMin) - (a.endMin - a.startMin)
  })

  const positioned: PositionedTimelineBlock[] = []
  let cluster: Array<{ block: TimelineBlock; colIndex: number }> = []
  let clusterMaxEnd = -1
  let colEnds: number[] = []

  const flushCluster = () => {
    if (cluster.length === 0) return
    const colCount = Math.max(1, colEnds.length)
    for (const item of cluster) {
      positioned.push({
        ...item.block,
        colIndex: item.colIndex,
        colCount,
      })
    }
    cluster = []
    colEnds = []
    clusterMaxEnd = -1
  }

  for (const block of sorted) {
    const visualEnd = Math.max(block.endMin, block.startMin + 15)
    if (cluster.length > 0 && block.startMin >= clusterMaxEnd) {
      flushCluster()
    }

    let assignedCol = -1
    for (let c = 0; c < colEnds.length; c++) {
      if (colEnds[c] <= block.startMin) {
        assignedCol = c
        colEnds[c] = visualEnd
        break
      }
    }
    if (assignedCol < 0) {
      assignedCol = colEnds.length
      colEnds.push(visualEnd)
    }

    cluster.push({ block, colIndex: assignedCol })
    if (visualEnd > clusterMaxEnd) {
      clusterMaxEnd = visualEnd
    }
  }
  flushCluster()

  return positioned
}

/**
 * 构建任意日期列表（日视图 1 天 / 周视图 7 天 / 月视图 42 天）的日程 + 待办布局数据：
 * - 过滤被用户隐藏的日历
 * - 外部日程若匹配某条待办 journal.scheduled 的 eventId，去重合并渲染
 * - 全天日程 + 当天截止且当天尚未排期的活跃待办落入 allDayByDay
 */
export function buildRangeLayout(params: {
  days: Date[]
  events: CalendarEventOccurrence[]
  todos: TodoItem[]
  hiddenCalendarIds: Set<string>
  optimisticEventTimes?: Record<string, { start: string; end: string }>
}): WeekLayoutResult {
  const days = params.days.map(startOfDay)
  const dayYmds = days.map(localYmd)
  const dayBounds = days.map(d => {
    const startMs = d.getTime()
    const endMs = addDays(d, 1).getTime()
    return { ymd: localYmd(d), startMs, endMs }
  })

  const rawTimedByDay: Record<string, TimelineBlock[]> = {}
  const allDayByDay: Record<string, AllDayItem[]> = {}
  for (const ymd of dayYmds) {
    rawTimedByDay[ymd] = []
    allDayByDay[ymd] = []
  }

  // 1. 收集所有 todo 的 scheduled 记录，按 eventId 建立索引以便去重合并
  const linkedByEventId = new Map<string, { todo: TodoItem; entry: TodoJournalEntry }>()
  const scheduledEntries: Array<{ todo: TodoItem; entry: TodoJournalEntry }> = []
  const scheduledTodoDaySet = new Set<string>() // `${todo.id}::${ymd}`

  for (const todo of params.todos) {
    const journal = todo.journal ?? []
    for (const entry of journal) {
      if (entry.kind !== 'scheduled' || !entry.start) continue
      scheduledEntries.push({ todo, entry })
      if (entry.eventId) {
        linkedByEventId.set(entry.eventId, { todo, entry })
      }
    }
  }

  const matchedJournalEntryIds = new Set<string>()

  // 2. 处理外部日程（排除被隐藏日历，同时兼容 accountId::calendarId 组合键与旧版 calendarId 键）
  for (const ev of params.events) {
    if (
      params.hiddenCalendarIds.has(`${ev.accountId}::${ev.calendarId}`) ||
      params.hiddenCalendarIds.has(ev.calendarId)
    ) continue
    const override = params.optimisticEventTimes?.[ev.occurrenceKey]
    const startIso = override?.start ?? ev.start
    const endIso = override?.end ?? ev.end
    const evStartMs = new Date(startIso).getTime()
    const evEndMs = new Date(endIso).getTime()
    if (Number.isNaN(evStartMs) || Number.isNaN(evEndMs)) continue

    const linked = linkedByEventId.get(ev.uid)
    if (linked) {
      matchedJournalEntryIds.add(linked.entry.id)
    }

    const color = resolveCalendarColor(ev.calendarColor, ev.calendarId)
    const lockReason = getEventLockReason(ev)

    if (ev.allDay) {
      for (const bound of dayBounds) {
        if (evEndMs > bound.startMs && evStartMs < bound.endMs) {
          allDayByDay[bound.ymd].push({
            key: `allday-ev::${ev.occurrenceKey}::${bound.ymd}`,
            kind: 'event',
            dayYmd: bound.ymd,
            title: ev.title,
            color,
            completed: linked ? linked.todo.status === 'completed' : false,
            event: ev,
            todo: linked?.todo,
          })
          if (linked) scheduledTodoDaySet.add(`${linked.todo.id}::${bound.ymd}`)
        }
      }
      continue
    }

    for (const bound of dayBounds) {
      if (evEndMs <= bound.startMs || evStartMs >= bound.endMs) continue
      const clippedStart = Math.max(evStartMs, bound.startMs)
      const clippedEnd = Math.min(evEndMs, bound.endMs)
      const startMin = Math.floor((clippedStart - bound.startMs) / 60000)
      const endMin = Math.max(startMin + 15, Math.ceil((clippedEnd - bound.startMs) / 60000))

      rawTimedByDay[bound.ymd].push({
        key: `${linked ? 'linked' : 'ev'}::${ev.occurrenceKey}::${bound.ymd}`,
        kind: linked ? 'linked-todo-event' : 'event',
        title: ev.title,
        dayYmd: bound.ymd,
        startMin,
        endMin: Math.min(24 * 60, endMin),
        startIso,
        endIso,
        color,
        completed: linked ? linked.todo.status === 'completed' : false,
        lockReason,
        event: ev,
        todo: linked?.todo,
        journalEntry: linked?.entry,
      })

      if (linked) {
        scheduledTodoDaySet.add(`${linked.todo.id}::${bound.ymd}`)
      }
    }
  }

  // 3. 处理未被外部日程覆盖的本地待办时间块
  for (const { todo, entry } of scheduledEntries) {
    if (matchedJournalEntryIds.has(entry.id)) continue
    if (!entry.start) continue
    const startMs = new Date(entry.start).getTime()
    if (Number.isNaN(startMs)) continue
    const endMsRaw = entry.end ? new Date(entry.end).getTime() : startMs + 60 * 60 * 1000
    const endMs = Number.isNaN(endMsRaw) || endMsRaw <= startMs ? startMs + 60 * 60 * 1000 : endMsRaw

    const startIso = new Date(startMs).toISOString()
    const endIso = new Date(endMs).toISOString()

    for (const bound of dayBounds) {
      if (endMs <= bound.startMs || startMs >= bound.endMs) continue
      const clippedStart = Math.max(startMs, bound.startMs)
      const clippedEnd = Math.min(endMs, bound.endMs)
      const startMin = Math.floor((clippedStart - bound.startMs) / 60000)
      const endMin = Math.max(startMin + 15, Math.ceil((clippedEnd - bound.startMs) / 60000))

      rawTimedByDay[bound.ymd].push({
        key: `todo-block::${todo.id}::${entry.id}::${bound.ymd}`,
        kind: 'todo-block',
        title: todo.title,
        dayYmd: bound.ymd,
        startMin,
        endMin: Math.min(24 * 60, endMin),
        startIso,
        endIso,
        color: DEFAULT_TODO_BLOCK_COLOR,
        completed: todo.status === 'completed',
        lockReason: null,
        todo,
        journalEntry: entry,
      })
      scheduledTodoDaySet.add(`${todo.id}::${bound.ymd}`)
    }
  }

  // 4. 活跃待办如果有 dueDate 落在当前区间内，且当天未排具体时间块，放到当天顶部全天/截止区
  for (const todo of params.todos) {
    if (todo.status === 'completed' || todo.status === 'cancelled') continue
    const dueYmd = extractDueYmd(todo.dueDate)
    if (!dueYmd || !allDayByDay[dueYmd]) continue
    if (scheduledTodoDaySet.has(`${todo.id}::${dueYmd}`)) continue

    allDayByDay[dueYmd].push({
      key: `due-todo::${todo.id}::${dueYmd}`,
      kind: 'due-todo',
      dayYmd: dueYmd,
      title: todo.title,
      color: DEFAULT_TODO_BLOCK_COLOR,
      completed: false,
      todo,
    })
  }

  const timedByDay: Record<string, PositionedTimelineBlock[]> = {}
  for (const ymd of dayYmds) {
    timedByDay[ymd] = layoutDayBlocks(rawTimedByDay[ymd])
  }

  return {
    days,
    dayYmds,
    timedByDay,
    allDayByDay,
  }
}

/** 构建单日（日视图）的日程 + 待办时间块布局数据 */
export function buildDayLayout(params: {
  day: Date
  events: CalendarEventOccurrence[]
  todos: TodoItem[]
  hiddenCalendarIds: Set<string>
  optimisticEventTimes?: Record<string, { start: string; end: string }>
}): WeekLayoutResult {
  return buildRangeLayout({
    days: [startOfDay(params.day)],
    events: params.events,
    todos: params.todos,
    hiddenCalendarIds: params.hiddenCalendarIds,
    optimisticEventTimes: params.optimisticEventTimes,
  })
}

/** 构建整周（7 天）的日程 + 待办时间块布局数据 */
export function buildWeekLayout(params: {
  weekStart: Date
  events: CalendarEventOccurrence[]
  todos: TodoItem[]
  hiddenCalendarIds: Set<string>
  optimisticEventTimes?: Record<string, { start: string; end: string }>
}): WeekLayoutResult {
  return buildRangeLayout({
    days: getWeekDays(params.weekStart),
    events: params.events,
    todos: params.todos,
    hiddenCalendarIds: params.hiddenCalendarIds,
    optimisticEventTimes: params.optimisticEventTimes,
  })
}

export interface MonthDayItem {
  key: string
  kind: 'allday-event' | 'due-todo' | 'event' | 'todo-block' | 'linked-todo-event'
  dayYmd: string
  title: string
  timeLabel?: string
  startMin: number
  color: string
  completed: boolean
  isLocked: boolean
  event?: CalendarEventOccurrence
  todo?: TodoItem
  journalEntry?: TodoJournalEntry
  block?: PositionedTimelineBlock
  allDayItem?: AllDayItem
}

export interface MonthLayoutResult {
  cells: MiniCalendarCell[]
  weeks: MiniCalendarCell[][]
  itemsByDay: Record<string, MonthDayItem[]>
}

/** 构建月视图 6×7（42 天）网格与每日按时间排序的条目列表 */
export function buildMonthLayout(params: {
  year: number
  monthIndex: number
  events: CalendarEventOccurrence[]
  todos: TodoItem[]
  hiddenCalendarIds: Set<string>
  optimisticEventTimes?: Record<string, { start: string; end: string }>
}): MonthLayoutResult {
  const cells = buildMiniMonthGrid(params.year, params.monthIndex)
  const range = buildRangeLayout({
    days: cells.map(c => c.date),
    events: params.events,
    todos: params.todos,
    hiddenCalendarIds: params.hiddenCalendarIds,
    optimisticEventTimes: params.optimisticEventTimes,
  })

  const itemsByDay: Record<string, MonthDayItem[]> = {}
  for (const cell of cells) {
    const items: MonthDayItem[] = []
    for (const ad of range.allDayByDay[cell.ymd] ?? []) {
      items.push({
        key: ad.key,
        kind: ad.kind === 'due-todo' ? 'due-todo' : 'allday-event',
        dayYmd: cell.ymd,
        title: ad.title,
        startMin: -1,
        color: ad.color,
        completed: ad.completed,
        isLocked: Boolean(ad.event && getEventLockReason(ad.event)),
        event: ad.event,
        todo: ad.todo,
        allDayItem: ad,
      })
    }
    const timed = [...(range.timedByDay[cell.ymd] ?? [])].sort((a, b) => a.startMin - b.startMin)
    for (const block of timed) {
      items.push({
        key: block.key,
        kind: block.kind,
        dayYmd: cell.ymd,
        title: block.title,
        timeLabel: formatMinutesHm(block.startMin),
        startMin: block.startMin,
        color: block.color,
        completed: block.completed,
        isLocked: Boolean(block.lockReason),
        event: block.event,
        todo: block.todo,
        journalEntry: block.journalEntry,
        block,
      })
    }
    itemsByDay[cell.ymd] = items
  }

  const weeks: MiniCalendarCell[][] = []
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7))
  }

  return { cells, weeks, itemsByDay }
}

export interface DraftTimedBlock {
  dayYmd: string
  startMin: number
  endMin: number
}

/** 计算新建日程草稿在当前可见日期列上的时间块切片（支持跨天与最短 15 分钟可见高度） */
export function computeDraftTimedBlocks(params: {
  startIso: string | null
  endIso: string | null
  dayYmds: string[]
}): DraftTimedBlock[] {
  if (!params.startIso || !params.endIso || params.dayYmds.length === 0) return []
  const startMs = new Date(params.startIso).getTime()
  const rawEndMs = new Date(params.endIso).getTime()
  if (Number.isNaN(startMs) || Number.isNaN(rawEndMs)) return []
  const endMs = rawEndMs > startMs ? rawEndMs : startMs + 15 * 60 * 1000

  const segments: DraftTimedBlock[] = []
  for (const ymd of params.dayYmds) {
    const [y, m, d] = ymd.split('-').map(Number)
    const dayStartMs = new Date(y, m - 1, d, 0, 0, 0, 0).getTime()
    const dayEndMs = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime()
    if (endMs <= dayStartMs || startMs >= dayEndMs) continue
    const clippedStart = Math.max(startMs, dayStartMs)
    const clippedEnd = Math.min(endMs, dayEndMs)
    const startMin = Math.floor((clippedStart - dayStartMs) / 60000)
    const endMin = Math.min(24 * 60, Math.max(startMin + 15, Math.ceil((clippedEnd - dayStartMs) / 60000)))
    segments.push({ dayYmd: ymd, startMin, endMin })
  }
  return segments
}

/** 计算新建全天/月视图草稿在当前可见日期内覆盖的 YYYY-MM-DD 集合 */
export function computeDraftAllDayYmds(params: {
  startDate: string
  endDate: string
  dayYmds: string[]
}): Set<string> {
  const result = new Set<string>()
  const start = params.startDate.trim()
  const end = (params.endDate.trim() || start)
  if (!start || end < start) return result
  for (const ymd of params.dayYmds) {
    if (ymd >= start && ymd <= end) result.add(ymd)
  }
  return result
}

export interface PopoverAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PopoverPosition {
  left: number
  top: number
  placement: 'right' | 'left' | 'fallback'
}

/** 计算贴近时间块草稿的浮层坐标：优先右侧、空间不足自动翻到左侧，绝不遮挡草稿块本身 */
export function computePopoverPosition(params: {
  anchor: PopoverAnchorRect
  cardWidth: number
  cardHeight: number
  viewportWidth: number
  viewportHeight: number
  topInset?: number
  gap?: number
  margin?: number
}): PopoverPosition {
  const gap = params.gap ?? 12
  const margin = params.margin ?? 12
  const topInset = params.topInset ?? 46 // 避开 38px 顶栏 + 8px 呼吸间距

  const spaceRight = params.viewportWidth - margin - (params.anchor.right + gap)
  const spaceLeft = params.anchor.left - gap - margin

  let left: number
  let placement: PopoverPosition['placement']
  if (spaceRight >= params.cardWidth) {
    left = params.anchor.right + gap
    placement = 'right'
  } else if (spaceLeft >= params.cardWidth) {
    left = params.anchor.left - gap - params.cardWidth
    placement = 'left'
  } else {
    // 宽单列（如日视图）优先靠右摆放，保证左侧时间轴刻度与草稿块的标题/时间完全露出来
    const anchorWidth = params.anchor.right - params.anchor.left
    const maxLeft = Math.max(margin, params.viewportWidth - params.cardWidth - margin)
    if (anchorWidth > params.cardWidth * 1.2) {
      left = maxLeft
    } else {
      const preferredLeft =
        spaceRight >= spaceLeft
          ? params.anchor.right + gap
          : params.anchor.left - gap - params.cardWidth
      left = Math.max(margin, Math.min(maxLeft, preferredLeft))
    }
    placement = 'fallback'
  }

  const maxTop = Math.max(topInset, params.viewportHeight - params.cardHeight - margin)
  const idealTop = params.anchor.top - Math.round(params.cardHeight * 0.3)
  const top = Math.max(topInset, Math.min(maxTop, idealTop))

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  }
}

export interface MiniCalendarCell {
  date: Date
  ymd: string
  day: number
  isCurrentMonth: boolean
}

/** 构建左侧迷你月历的 6×7（42 天）网格，周一为每周第一天 */
export function buildMiniMonthGrid(year: number, monthIndex: number): MiniCalendarCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1, 0, 0, 0, 0)
  const targetYear = firstOfMonth.getFullYear()
  const targetMonth = firstOfMonth.getMonth()
  const gridStart = getWeekStartMonday(firstOfMonth)
  const cells: MiniCalendarCell[] = []
  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i)
    cells.push({
      date: d,
      ymd: localYmd(d),
      day: d.getDate(),
      isCurrentMonth: d.getFullYear() === targetYear && d.getMonth() === targetMonth,
    })
  }
  return cells
}

/** 计算给定日期区间内有日程或待办排期/截止的日期集合（用于迷你月历日期下划线标记） */
export function collectMarkedYmdsInRange(params: {
  days: Date[]
  events: CalendarEventOccurrence[]
  todos: TodoItem[]
  hiddenCalendarIds: Set<string>
  optimisticEventTimes?: Record<string, { start: string; end: string }>
}): Set<string> {
  const marked = new Set<string>()
  if (params.days.length === 0) return marked

  const dayBounds = params.days.map(d => ({
    ymd: localYmd(d),
    startMs: d.getTime(),
    endMs: addDays(d, 1).getTime(),
  }))
  const ymdSet = new Set(dayBounds.map(b => b.ymd))

  for (const ev of params.events) {
    if (
      params.hiddenCalendarIds.has(`${ev.accountId}::${ev.calendarId}`) ||
      params.hiddenCalendarIds.has(ev.calendarId)
    ) continue
    const override = params.optimisticEventTimes?.[ev.occurrenceKey]
    const startMs = new Date(override?.start ?? ev.start).getTime()
    const rawEndMs = new Date(override?.end ?? ev.end).getTime()
    if (Number.isNaN(startMs) || Number.isNaN(rawEndMs)) continue
    const endMs = Math.max(rawEndMs, startMs + 1)

    for (const bound of dayBounds) {
      if (endMs > bound.startMs && startMs < bound.endMs) {
        marked.add(bound.ymd)
      }
    }
  }

  for (const todo of params.todos) {
    if (todo.status === 'cancelled') continue
    const journal = todo.journal ?? []
    for (const entry of journal) {
      if (entry.kind !== 'scheduled' || !entry.start) continue
      const startMs = new Date(entry.start).getTime()
      if (Number.isNaN(startMs)) continue
      const parsedEndMs = entry.end ? new Date(entry.end).getTime() : NaN
      const endMs = !Number.isNaN(parsedEndMs) && parsedEndMs > startMs
        ? parsedEndMs
        : startMs + 60 * 60 * 1000
      for (const bound of dayBounds) {
        if (endMs > bound.startMs && startMs < bound.endMs) {
          marked.add(bound.ymd)
        }
      }
    }

    if (todo.status !== 'completed') {
      const dueYmd = extractDueYmd(todo.dueDate)
      if (dueYmd && ymdSet.has(dueYmd)) {
        marked.add(dueYmd)
      }
    }
  }

  return marked
}

export interface EffectiveVisibleHours {
  startHour: number
  endHour: number
  expandedEarly: boolean
  expandedLate: boolean
}

/**
 * 计算当前日/周视图的有效展示时段：
 * - 以用户配置的起止小时为基准（默认 08:00–22:00）
 * - 若当前可见日期内存在早于起始小时或晚于结束小时的定时日程/待办块，自动向外扩展至完整包含它们
 */
export function computeEffectiveVisibleHours(params: {
  startHour: number
  endHour: number
  timedByDay: Record<string, PositionedTimelineBlock[]>
}): EffectiveVisibleHours {
  const baseStart = Math.max(0, Math.min(23, Math.round(Number.isFinite(params.startHour) ? params.startHour : 8)))
  const rawEnd = Math.round(Number.isFinite(params.endHour) ? params.endHour : 22)
  const baseEnd = Math.max(baseStart + 1, Math.min(24, rawEnd))

  let effStart = baseStart
  let effEnd = baseEnd

  for (const blocks of Object.values(params.timedByDay)) {
    for (const block of blocks) {
      const bStartHour = Math.max(0, Math.floor(block.startMin / 60))
      const bEndHour = Math.min(24, Math.ceil(block.endMin / 60))
      if (bStartHour < effStart) effStart = bStartHour
      if (bEndHour > effEnd) effEnd = bEndHour
    }
  }

  return {
    startHour: effStart,
    endHour: effEnd,
    expandedEarly: effStart < baseStart,
    expandedLate: effEnd > baseEnd,
  }
}

/**
 * 根据时间轴可视区域高度与有效展示小时数，自适应计算每小时行高（px）：
 * - 让有效时段尽量一屏完整呈现，无需频繁滚动
 * - 限制在 [minHourHeight, maxHourHeight] 之间，防止过扁或过疏
 */
export function computeAdaptiveHourHeight(params: {
  viewportHeight: number
  visibleHours: number
  minHourHeight?: number
  maxHourHeight?: number
  fallbackHourHeight?: number
}): number {
  const minH = params.minHourHeight ?? 38
  const maxH = params.maxHourHeight ?? 84
  const fallbackH = params.fallbackHourHeight ?? 56
  if (!Number.isFinite(params.viewportHeight) || params.viewportHeight <= 0) return fallbackH
  if (!Number.isFinite(params.visibleHours) || params.visibleHours <= 0) return fallbackH
  const raw = Math.floor(params.viewportHeight / params.visibleHours)
  return Math.max(minH, Math.min(maxH, raw))
}

