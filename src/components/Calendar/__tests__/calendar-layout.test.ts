import { describe, expect, it } from 'vitest'
import type { CalendarEventOccurrence, TodoItem } from '@sailfish/shared-types'
import {
  buildWeekLayout,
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
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: true, isExternalOrganizer: true }))).toBe('recurring')
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: false, isExternalOrganizer: true }))).toBe('external')
    expect(getEventLockReason(makeEvent({ readonly: false, isRecurring: false, isExternalOrganizer: false }))).toBeNull()
  })
})
