import { describe, expect, it } from 'vitest'
import type { CalendarEventOccurrence, TodoItem } from '@sailfish/shared-types'
import {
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
  floorSnapMinutes,
  getEventLockReason,
  getWeekStartMonday,
  layoutDayBlocks,
  localYmd,
  type TimelineBlock,
} from '../calendar-layout'

function makeEvent(partial: Partial<CalendarEventOccurrence>): CalendarEventOccurrence {
  return {
    uid: 'ev-1',
    occurrenceKey: 'acc::cal::ev-1::start',
    accountId: 'acc',
    calendarId: 'cal-work',
    calendarName: '工作',
    calendarColor: '#3b82f6',
    title: '默认会议',
    start: new Date(2026, 11, 14, 10, 0, 0).toISOString(),
    end: new Date(2026, 11, 14, 11, 0, 0).toISOString(),
    allDay: false,
    isRecurring: false,
    isExternalOrganizer: false,
    readonly: false,
    ...partial,
  }
}

function makeTodo(partial: Partial<TodoItem>): TodoItem {
  return {
    id: 'todo-1',
    title: '写周报',
    status: 'pending',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...partial,
  }
}

describe('calendar-layout', () => {
  it('computes Monday week start across Monday, Wednesday, and Sunday', () => {
    expect(localYmd(getWeekStartMonday(new Date(2026, 11, 14)))).toBe('2026-12-14') // Mon
    expect(localYmd(getWeekStartMonday(new Date(2026, 11, 16)))).toBe('2026-12-14') // Wed
    expect(localYmd(getWeekStartMonday(new Date(2026, 11, 20)))).toBe('2026-12-14') // Sun
  })

  it('packs overlapping timeline blocks into non-overlapping columns per cluster', () => {
    const base: Omit<TimelineBlock, 'key' | 'startMin' | 'endMin'> = {
      kind: 'event',
      title: 'x',
      dayYmd: '2026-12-14',
      startIso: '',
      endIso: '',
      color: '#3b82f6',
      completed: false,
      lockReason: null,
    }
    const blocks: TimelineBlock[] = [
      { ...base, key: 'a', startMin: 540, endMin: 600 }, // 09:00-10:00
      { ...base, key: 'b', startMin: 570, endMin: 630 }, // 09:30-10:30
      { ...base, key: 'c', startMin: 600, endMin: 660 }, // 10:00-11:00 (reuses col 0)
      { ...base, key: 'd', startMin: 840, endMin: 900 }, // 14:00-15:00 (new cluster, colCount=1)
    ]

    const laid = layoutDayBlocks(blocks)
    const byKey = Object.fromEntries(laid.map(b => [b.key, b]))

    expect(byKey.a.colCount).toBe(2)
    expect(byKey.a.colIndex).toBe(0)
    expect(byKey.b.colCount).toBe(2)
    expect(byKey.b.colIndex).toBe(1)
    expect(byKey.c.colCount).toBe(2)
    expect(byKey.c.colIndex).toBe(0)
    expect(byKey.d.colCount).toBe(1)
    expect(byKey.d.colIndex).toBe(0)
  })

  it('deduplicates external calendar events linked to todo scheduled journal entries', () => {
    const weekStart = new Date(2026, 11, 14, 0, 0, 0)
    const linkedEvent = makeEvent({
      uid: 'ev-linked',
      occurrenceKey: 'acc::cal::ev-linked',
      title: '准备方案评审',
      start: new Date(2026, 11, 15, 14, 0, 0).toISOString(),
      end: new Date(2026, 11, 15, 15, 0, 0).toISOString(),
    })
    const localTodo = makeTodo({
      id: 't-linked',
      title: '准备方案评审',
      dueDate: '2026-12-15',
      journal: [
        {
          id: 'j-1',
          kind: 'scheduled',
          at: '2026-12-13T00:00:00.000Z',
          start: new Date(2026, 11, 15, 14, 0, 0).toISOString(),
          end: new Date(2026, 11, 15, 15, 0, 0).toISOString(),
          calendarId: 'cal-work',
          eventId: 'ev-linked',
        },
      ],
    })
    const unscheduledDueTodo = makeTodo({
      id: 't-due-only',
      title: '提交报销单',
      dueDate: '2026-12-16',
    })
    const pureLocalTodo = makeTodo({
      id: 't-local',
      title: '整理架构文档',
      journal: [
        {
          id: 'j-2',
          kind: 'scheduled',
          at: '2026-12-13T00:00:00.000Z',
          start: new Date(2026, 11, 16, 10, 0, 0).toISOString(),
          end: new Date(2026, 11, 16, 11, 30, 0).toISOString(),
        },
      ],
    })

    const layout = buildWeekLayout({
      weekStart,
      events: [linkedEvent],
      todos: [localTodo, unscheduledDueTodo, pureLocalTodo],
      hiddenCalendarIds: new Set(),
    })

    // 12-15 合并渲染为 1 块 linked-todo-event，不重复画 2 块，也不再塞进顶部截止区
    expect(layout.timedByDay['2026-12-15']).toHaveLength(1)
    expect(layout.timedByDay['2026-12-15'][0].kind).toBe('linked-todo-event')
    expect(layout.allDayByDay['2026-12-15']).toHaveLength(0)

    // 12-16 有 1 块纯本地待办时间块 + 1 条未排期的截止待办在顶部
    expect(layout.timedByDay['2026-12-16']).toHaveLength(1)
    expect(layout.timedByDay['2026-12-16'][0].kind).toBe('todo-block')
    expect(layout.allDayByDay['2026-12-16']).toHaveLength(1)
    expect(layout.allDayByDay['2026-12-16'][0].kind).toBe('due-todo')
  })

  it('applies optimistic event move across days and respects hidden calendars', () => {
    const weekStart = new Date(2026, 11, 14, 0, 0, 0)
    const ev = makeEvent({
      uid: 'ev-move',
      occurrenceKey: 'acc::cal::ev-move',
      calendarId: 'cal-a',
      start: new Date(2026, 11, 14, 9, 0, 0).toISOString(),
      end: new Date(2026, 11, 14, 10, 0, 0).toISOString(),
    })

    const movedLayout = buildWeekLayout({
      weekStart,
      events: [ev],
      todos: [],
      hiddenCalendarIds: new Set(),
      optimisticEventTimes: {
        'acc::cal::ev-move': {
          start: new Date(2026, 11, 17, 15, 0, 0).toISOString(),
          end: new Date(2026, 11, 17, 16, 30, 0).toISOString(),
        },
      },
    })
    expect(movedLayout.timedByDay['2026-12-14']).toHaveLength(0)
    expect(movedLayout.timedByDay['2026-12-17']).toHaveLength(1)
    expect(movedLayout.timedByDay['2026-12-17'][0].startMin).toBe(15 * 60)
    expect(movedLayout.timedByDay['2026-12-17'][0].endMin).toBe(16 * 60 + 30)

    const hiddenLayout = buildWeekLayout({
      weekStart,
      events: [ev],
      todos: [],
      hiddenCalendarIds: new Set(['cal-a']),
    })
    expect(hiddenLayout.timedByDay['2026-12-14']).toHaveLength(0)
  })

  it('computes lock reasons in priority order', () => {
    expect(getEventLockReason(makeEvent({ readonly: true, isRecurring: true }))).toBe('readonly')
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: true, isExternalOrganizer: true }))).toBe('external')
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: true, isExternalOrganizer: false }))).toBeNull()
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: false, isExternalOrganizer: true }))).toBe('external')
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: false, isExternalOrganizer: false }))).toBeNull()
  })

  it('builds a 42-cell Monday-first mini month grid with adjacent month padding', () => {
    // 2026 年 12 月 1 日是周二 → 网格从 2026-11-30（周一）开始，到 2027-01-10（周日）结束
    const cells = buildMiniMonthGrid(2026, 11)
    expect(cells).toHaveLength(42)
    expect(cells[0].ymd).toBe('2026-11-30')
    expect(cells[0].isCurrentMonth).toBe(false)
    expect(cells[1].ymd).toBe('2026-12-01')
    expect(cells[1].isCurrentMonth).toBe(true)
    expect(cells[31].ymd).toBe('2026-12-31')
    expect(cells[31].isCurrentMonth).toBe(true)
    expect(cells[32].ymd).toBe('2027-01-01')
    expect(cells[32].isCurrentMonth).toBe(false)
    expect(cells[41].ymd).toBe('2027-01-10')
  })

  it('collects marked dates from visible events, scheduled todos, and active due dates', () => {
    const cells = buildMiniMonthGrid(2026, 11)
    const days = cells.map(c => c.date)
    const visibleEv = makeEvent({
      occurrenceKey: 'acc::cal-work::ev-vis',
      calendarId: 'cal-work',
      start: new Date(2026, 11, 8, 9, 0, 0).toISOString(),
      end: new Date(2026, 11, 8, 10, 0, 0).toISOString(),
    })
    const allDayEv = makeEvent({
      occurrenceKey: 'acc::cal-work::ev-allday',
      calendarId: 'cal-work',
      allDay: true,
      start: new Date(2026, 11, 10, 0, 0, 0).toISOString(),
      end: new Date(2026, 11, 11, 0, 0, 0).toISOString(),
    })
    const hiddenEv = makeEvent({
      occurrenceKey: 'acc::cal-hidden::ev-hid',
      calendarId: 'cal-hidden',
      start: new Date(2026, 11, 12, 9, 0, 0).toISOString(),
      end: new Date(2026, 11, 12, 10, 0, 0).toISOString(),
    })
    const scheduledTodo = makeTodo({
      id: 'todo-sched',
      journal: [
        {
          id: 'j1',
          at: '2026-12-01T00:00:00.000Z',
          kind: 'scheduled',
          start: new Date(2026, 11, 15, 14, 0, 0).toISOString(),
          end: new Date(2026, 11, 15, 15, 0, 0).toISOString(),
        },
      ],
    })
    const dueTodo = makeTodo({
      id: 'todo-due',
      dueDate: '2026-12-18',
      status: 'pending',
    })
    const doneDueTodo = makeTodo({
      id: 'todo-done-due',
      dueDate: '2026-12-19',
      status: 'completed',
    })

    const marked = collectMarkedYmdsInRange({
      days,
      events: [visibleEv, allDayEv, hiddenEv],
      todos: [scheduledTodo, dueTodo, doneDueTodo],
      hiddenCalendarIds: new Set(['cal-hidden']),
    })

    expect(marked.has('2026-12-08')).toBe(true)
    expect(marked.has('2026-12-10')).toBe(true)
    expect(marked.has('2026-12-11')).toBe(false) // 全天日程不含次日 00:00
    expect(marked.has('2026-12-12')).toBe(false) // 被筛选隐藏的日历
    expect(marked.has('2026-12-15')).toBe(true)
    expect(marked.has('2026-12-18')).toBe(true)
    expect(marked.has('2026-12-19')).toBe(false) // 已完成待办的截止日不再标点
  })

  it('floor-snaps minutes to 15-minute slot starts for WYSIWYG hover and click', () => {
    expect(floorSnapMinutes(0, 15)).toBe(0)
    expect(floorSnapMinutes(14.9, 15)).toBe(0)
    expect(floorSnapMinutes(15, 15)).toBe(15)
    expect(floorSnapMinutes(610, 15)).toBe(600) // 10:10 -> 10:00
    expect(floorSnapMinutes(629, 15)).toBe(615) // 10:29 -> 10:15
  })

  it('builds single-day layout and 42-day month layout ordered by all-day then start time', () => {
    const targetDay = new Date(2026, 11, 15, 0, 0, 0)
    const allDayEv = makeEvent({
      uid: 'ev-ad',
      occurrenceKey: 'acc::cal-work::ev-ad',
      title: '版本封板',
      allDay: true,
      start: new Date(2026, 11, 15, 0, 0, 0).toISOString(),
      end: new Date(2026, 11, 16, 0, 0, 0).toISOString(),
    })
    const afternoonEv = makeEvent({
      uid: 'ev-pm',
      occurrenceKey: 'acc::cal-work::ev-pm',
      title: '下午评审',
      start: new Date(2026, 11, 15, 15, 0, 0).toISOString(),
      end: new Date(2026, 11, 15, 16, 0, 0).toISOString(),
    })
    const morningEv = makeEvent({
      uid: 'ev-am',
      occurrenceKey: 'acc::cal-work::ev-am',
      title: '早会',
      start: new Date(2026, 11, 15, 9, 30, 0).toISOString(),
      end: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
    })
    const dueTodo = makeTodo({ id: 'todo-due-15', title: '提交报销', dueDate: '2026-12-15' })

    const dayLayout = buildDayLayout({
      day: targetDay,
      events: [allDayEv, afternoonEv, morningEv],
      todos: [dueTodo],
      hiddenCalendarIds: new Set(),
    })
    expect(dayLayout.dayYmds).toEqual(['2026-12-15'])
    expect(dayLayout.allDayByDay['2026-12-15']).toHaveLength(2)
    expect(dayLayout.timedByDay['2026-12-15']).toHaveLength(2)

    const monthLayout = buildMonthLayout({
      year: 2026,
      monthIndex: 11,
      events: [allDayEv, afternoonEv, morningEv],
      todos: [dueTodo],
      hiddenCalendarIds: new Set(),
    })
    expect(monthLayout.cells).toHaveLength(42)
    expect(monthLayout.weeks).toHaveLength(6)
    const items = monthLayout.itemsByDay['2026-12-15']
    expect(items.map(i => i.title)).toEqual(['版本封板', '提交报销', '早会', '下午评审'])
    expect(items[2].timeLabel).toBe('09:30')
    expect(items[3].timeLabel).toBe('15:00')
  })

  it('computes draft timed blocks and all-day draft ranges across visible days', () => {
    const timed = computeDraftTimedBlocks({
      startIso: new Date(2026, 11, 14, 14, 15, 0).toISOString(),
      endIso: new Date(2026, 11, 14, 14, 45, 0).toISOString(),
      dayYmds: ['2026-12-14', '2026-12-15'],
    })
    expect(timed).toEqual([{ dayYmd: '2026-12-14', startMin: 14 * 60 + 15, endMin: 14 * 60 + 45 }])

    const multiDay = computeDraftTimedBlocks({
      startIso: new Date(2026, 11, 14, 23, 0, 0).toISOString(),
      endIso: new Date(2026, 11, 15, 1, 30, 0).toISOString(),
      dayYmds: ['2026-12-14', '2026-12-15'],
    })
    expect(multiDay).toEqual([
      { dayYmd: '2026-12-14', startMin: 23 * 60, endMin: 24 * 60 },
      { dayYmd: '2026-12-15', startMin: 0, endMin: 90 },
    ])

    const allDays = computeDraftAllDayYmds({
      startDate: '2026-12-14',
      endDate: '2026-12-16',
      dayYmds: ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'],
    })
    expect([...allDays]).toEqual(['2026-12-14', '2026-12-15', '2026-12-16'])
  })

  it('positions anchored popover beside draft block without overlapping it', () => {
    // 左侧列：优先放在草稿块右侧
    const rightPos = computePopoverPosition({
      anchor: { left: 320, top: 240, right: 460, bottom: 296 },
      cardWidth: 396,
      cardHeight: 380,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(rightPos.placement).toBe('right')
    expect(rightPos.left).toBe(472)

    // 右侧列（如周日）：右侧放不下，自动翻到草稿块左侧
    const leftPos = computePopoverPosition({
      anchor: { left: 1120, top: 240, right: 1260, bottom: 296 },
      cardWidth: 396,
      cardHeight: 380,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(leftPos.placement).toBe('left')
    expect(leftPos.left + 396).toBeLessThanOrEqual(1120 - 12)

    // 宽单列（日视图）：靠右摆放，保证左侧草稿标题与时间清晰露出
    const dayPos = computePopoverPosition({
      anchor: { left: 296, top: 240, right: 1274, bottom: 296 },
      cardWidth: 396,
      cardHeight: 380,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(dayPos.placement).toBe('fallback')
    expect(dayPos.left).toBe(1280 - 396 - 12)
  })

  it('computes effective visible hours with automatic expansion for out-of-range events', () => {
    const mon = new Date(2026, 11, 14)
    // 无超界日程：严格遵循配置的 08:00 - 22:00
    const normalLayout = buildWeekLayout({
      weekStart: mon,
      events: [
        makeEvent({
          uid: 'normal',
          occurrenceKey: 'acc::cal::normal',
          start: new Date(2026, 11, 14, 9, 30, 0).toISOString(),
          end: new Date(2026, 11, 14, 11, 0, 0).toISOString(),
        }),
      ],
      todos: [],
      hiddenCalendarIds: new Set(),
    })
    expect(
      computeEffectiveVisibleHours({
        startHour: 8,
        endHour: 22,
        timedByDay: normalLayout.timedByDay,
      })
    ).toEqual({
      startHour: 8,
      endHour: 22,
      expandedEarly: false,
      expandedLate: false,
    })

    // 存在 06:30 早班和 22:30 深夜会议：自动外扩为 06:00 - 23:00
    const expandedLayout = buildWeekLayout({
      weekStart: mon,
      events: [
        makeEvent({
          uid: 'early',
          occurrenceKey: 'acc::cal::early',
          start: new Date(2026, 11, 14, 6, 30, 0).toISOString(),
          end: new Date(2026, 11, 14, 7, 30, 0).toISOString(),
        }),
        makeEvent({
          uid: 'late',
          occurrenceKey: 'acc::cal::late',
          start: new Date(2026, 11, 15, 21, 30, 0).toISOString(),
          end: new Date(2026, 11, 15, 22, 30, 0).toISOString(),
        }),
      ],
      todos: [],
      hiddenCalendarIds: new Set(),
    })
    expect(
      computeEffectiveVisibleHours({
        startHour: 8,
        endHour: 22,
        timedByDay: expandedLayout.timedByDay,
      })
    ).toEqual({
      startHour: 6,
      endHour: 23,
      expandedEarly: true,
      expandedLate: true,
    })

    // 非法区间兜底（end <= start）
    expect(
      computeEffectiveVisibleHours({
        startHour: 22,
        endHour: 18,
        timedByDay: {},
      })
    ).toEqual({
      startHour: 22,
      endHour: 23,
      expandedEarly: false,
      expandedLate: false,
    })
  })

  it('computes adaptive hour height clamped to readable bounds', () => {
    // 680px / 14h = 48.57 -> floor 48px，保证 14*48=672 <= 680 一屏不溢出
    expect(computeAdaptiveHourHeight({ viewportHeight: 680, visibleHours: 14 })).toBe(48)
    // 24h 在 680px 下 28px -> 保底 38px
    expect(computeAdaptiveHourHeight({ viewportHeight: 680, visibleHours: 24 })).toBe(38)
    // 仅 4h 在 680px 下 170px -> 封顶 84px
    expect(computeAdaptiveHourHeight({ viewportHeight: 680, visibleHours: 4 })).toBe(84)
    // 未挂载时 viewportHeight = 0 -> 回退 56px
    expect(computeAdaptiveHourHeight({ viewportHeight: 0, visibleHours: 14 })).toBe(56)
  })

  it('hides calendars per accountId::calendarId without colliding shared calendar URLs across accounts', () => {
    const mon = new Date(2026, 11, 14)
    const sharedCalId = 'https://caldav.example.com/shared/team/'
    const evAcc1 = makeEvent({
      uid: 'evt-a1',
      accountId: 'acc-1',
      calendarId: sharedCalId,
      occurrenceKey: `acc-1::${sharedCalId}::evt-a1`,
      title: '账户1日程',
      start: new Date(2026, 11, 14, 10, 0, 0).toISOString(),
      end: new Date(2026, 11, 14, 11, 0, 0).toISOString(),
    })
    const evAcc2 = makeEvent({
      uid: 'evt-a2',
      accountId: 'acc-2',
      calendarId: sharedCalId,
      occurrenceKey: `acc-2::${sharedCalId}::evt-a2`,
      title: '账户2日程',
      start: new Date(2026, 11, 14, 14, 0, 0).toISOString(),
      end: new Date(2026, 11, 14, 15, 0, 0).toISOString(),
    })

    const layout = buildWeekLayout({
      weekStart: mon,
      events: [evAcc1, evAcc2],
      todos: [],
      hiddenCalendarIds: new Set([`acc-1::${sharedCalId}`]),
    })

    const mondayBlocks = layout.timedByDay['2026-12-14']
    expect(mondayBlocks.map(b => b.title)).toEqual(['账户2日程'])
  })
})
