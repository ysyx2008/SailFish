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
import { setCalendarAccounts } from '../executor'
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
    expect(weekly.isExternalOrganizer).toBe(true)
    expect(new Date(weekly.start).getDate()).toBe(17) // 2026-12-17 是周四
  })
})
