import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  clearCalendarCache,
  setCalendarCacheDir,
  setCachedCalendars,
  syncCachedCalendarEvents,
} from '../cache'
import {
  addExdateToICalEvent,
  expandICalEventsInRange,
  patchICalSingleOccurrence,
  setCalendarAccounts,
  shiftRRuleByDay,
} from '../executor'
import { CalendarService } from '../service'

describe('CalendarService cacheOnly listEvents', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cal-svc-'))
    setCalendarCacheDir(tmpDir)
    setCalendarAccounts([])
  })

  afterEach(() => {
    clearCalendarCache()
    setCalendarCacheDir(null)
    setCalendarAccounts([])
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns empty safely when no accounts are configured', async () => {
    const svc = new CalendarService()
    const res = await svc.listEvents({
      start: '2026-12-14T00:00:00.000Z',
      end: '2026-12-20T23:59:59.000Z',
      cacheOnly: true,
    })
    expect(res.fromCache).toBe(true)
    expect(res.accounts).toEqual([])
    expect(res.calendars).toEqual([])
    expect(res.events).toEqual([])
  })

  it('expands cached recurring and single events with accurate lock flags', async () => {
    const accountId = 'acc-work'
    const calUrl = 'https://caldav.example.com/work/'
    setCalendarAccounts([
      {
        id: accountId,
        name: '工作邮箱',
        provider: 'wecom',
        username: 'me@example.com',
        serverUrl: 'https://caldav.example.com',
      },
    ])
    setCachedCalendars(accountId, [
      { id: calUrl, url: calUrl, name: '工作日历', color: '#3b82f6', readonly: false },
    ])

    const singleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:single-mine',
      'SUMMARY:代码评审',
      'DTSTART:20261215T100000',
      'DTEND:20261215T110000',
      'ORGANIZER:mailto:me@example.com',
      'LOCATION:3号会议室',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const recurringExternalIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:weekly-sync',
      'SUMMARY:每周例会',
      'DTSTART:20261203T140000',
      'DTEND:20261203T150000',
      'RRULE:FREQ=WEEKLY;BYDAY=TH',
      'ORGANIZER:mailto:boss@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    syncCachedCalendarEvents(
      accountId,
      calUrl,
      new Set([`${calUrl}single.ics`, `${calUrl}weekly.ics`]),
      [
        { url: `${calUrl}single.ics`, etag: 'e1', data: singleIcs },
        { url: `${calUrl}weekly.ics`, etag: 'e2', data: recurringExternalIcs },
      ]
    )

    const svc = new CalendarService()
    const res = await svc.listEvents({
      start: new Date(2026, 11, 14, 0, 0, 0).toISOString(),
      end: new Date(2026, 11, 20, 23, 59, 59).toISOString(),
      cacheOnly: true,
    })

    expect(res.fromCache).toBe(true)
    expect(res.calendars).toHaveLength(1)
    expect(res.events).toHaveLength(2)

    const mine = res.events.find(e => e.uid === 'single-mine')!
    expect(mine.title).toBe('代码评审')
    expect(mine.isRecurring).toBe(false)
    expect(mine.isExternalOrganizer).toBe(false)
    expect(mine.readonly).toBe(false)
    expect(mine.location).toBe('3号会议室')

    const weekly = res.events.find(e => e.uid === 'weekly-sync')!
    expect(weekly.title).toBe('每周例会')
    expect(weekly.isRecurring).toBe(true)
    expect(weekly.recurrenceId).toBe(weekly.start)
    expect(weekly.isExternalOrganizer).toBe(true)
    expect(new Date(weekly.start).getDate()).toBe(17) // 2026-12-17 是周四
  })
})

describe('recurring single-occurrence iCal patching & EXDATE', () => {
  const baseWeeklyIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:weekly-standup',
    'SUMMARY:周例会',
    'DTSTART:20261203T060000Z',
    'DTEND:20261203T070000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=TH',
    'ORGANIZER:mailto:me@example.com',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  it('creates and updates a RECURRENCE-ID override without mutating other occurrences', () => {
    // 2026-12-17T06:00:00Z 这一场改到 2026-12-18T08:00:00Z - 09:30:00Z，标题改为「周五补开例会」
    const occRecId = new Date('2026-12-17T06:00:00.000Z')
    const movedStart = new Date('2026-12-18T08:00:00.000Z')
    const movedEnd = new Date('2026-12-18T09:30:00.000Z')

    const patchedOnce = patchICalSingleOccurrence(baseWeeklyIcs, {
      recurrenceId: occRecId,
      allDay: false,
      title: '周五补开例会',
      start: movedStart,
      end: movedEnd,
      location: '2号会议室',
    })

    const weekStart = new Date('2026-12-14T00:00:00.000Z').getTime()
    const nextWeekEnd = new Date('2026-12-27T23:59:59.000Z').getTime()
    const expanded = expandICalEventsInRange(patchedOnce, weekStart, nextWeekEnd)

    expect(expanded).toHaveLength(2)
    const moved = expanded.find(e => e.title === '周五补开例会')!
    expect(moved).toBeDefined()
    expect(moved.start.toISOString()).toBe(movedStart.toISOString())
    expect(moved.end.toISOString()).toBe(movedEnd.toISOString())
    expect(moved.location).toBe('2号会议室')
    expect(moved.recurrenceId?.toISOString()).toBe(occRecId.toISOString())

    // 下周四（2026-12-24）不受影响
    const nextWeek = expanded.find(e => e.title === '周例会')!
    expect(nextWeek).toBeDefined()
    expect(nextWeek.start.toISOString()).toBe('2026-12-24T06:00:00.000Z')

    // 再次修改同一场（用原 recurrenceId），就地更新而不是产生第三个 VEVENT
    const movedAgainStart = new Date('2026-12-19T02:00:00.000Z')
    const movedAgainEnd = new Date('2026-12-19T03:00:00.000Z')
    const patchedTwice = patchICalSingleOccurrence(patchedOnce, {
      recurrenceId: occRecId,
      allDay: false,
      title: '周六补开例会',
      start: movedAgainStart,
      end: movedAgainEnd,
    })
    expect((patchedTwice.match(/BEGIN:VEVENT/g) || []).length).toBe(2)
    const expandedAgain = expandICalEventsInRange(patchedTwice, weekStart, nextWeekEnd)
    expect(expandedAgain).toHaveLength(2)
    const movedAgain = expandedAgain.find(e => e.title === '周六补开例会')!
    expect(movedAgain.start.toISOString()).toBe(movedAgainStart.toISOString())
  })

  it('adds EXDATE and strips matching override when deleting a single occurrence', () => {
    const occRecId = new Date('2026-12-17T06:00:00.000Z')
    const withOverride = patchICalSingleOccurrence(baseWeeklyIcs, {
      recurrenceId: occRecId,
      allDay: false,
      title: '改期场次',
      start: new Date('2026-12-18T08:00:00.000Z'),
      end: new Date('2026-12-18T09:00:00.000Z'),
    })

    const afterDelete = addExdateToICalEvent(withOverride, occRecId, false)
    expect((afterDelete.match(/BEGIN:VEVENT/g) || []).length).toBe(1)

    const weekStart = new Date('2026-12-14T00:00:00.000Z').getTime()
    const nextWeekEnd = new Date('2026-12-27T23:59:59.000Z').getTime()
    const expanded = expandICalEventsInRange(afterDelete, weekStart, nextWeekEnd)
    expect(expanded).toHaveLength(1)
    expect(expanded[0].start.toISOString()).toBe('2026-12-24T06:00:00.000Z')
  })

  it('shifts single BYDAY in RRULE when series moves across weekdays', () => {
    const thu = new Date(2026, 11, 17, 10, 0)
    const fri = new Date(2026, 11, 18, 10, 0)
    expect(shiftRRuleByDay('FREQ=WEEKLY;BYDAY=TH', thu, fri)).toBe('FREQ=WEEKLY;BYDAY=FR')
    expect(shiftRRuleByDay('FREQ=WEEKLY;BYDAY=MO,WE,FR', thu, fri)).toBe('FREQ=WEEKLY;BYDAY=MO,WE,FR')
    expect(shiftRRuleByDay('FREQ=WEEKLY;BYDAY=TH', thu, thu)).toBe('FREQ=WEEKLY;BYDAY=TH')
  })
})
