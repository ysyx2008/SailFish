/**
 * 日历面板与结构化日程服务门面（OOP）
 *
 * 与 Agent `calendar_*` 工具、CalendarSensor 共用同一套 CalDAV 会话、
 * ETag/CTag 派生缓存、`ical.js` 精确展开器和写入回读核验逻辑。
 */

import type {
  CalendarAccountSummary,
  CalendarCreateEventInput,
  CalendarDeleteEventInput,
  CalendarEventOccurrence,
  CalendarInfo,
  CalendarListEventsParams,
  CalendarListEventsResult,
  CalendarUpdateEventInput,
  CalendarWriteResult,
} from '@sailfish/shared-types'
import { createLogger } from '../../../../utils/logger'
import { getCalendarCredential } from '../../../credential.service'
import {
  getAccountLastSyncedAt,
  getCachedCalendarEvents,
  getCachedCalendars,
  removeCachedCalendarEvent,
  upsertCachedCalendarEvent,
} from './cache'
import {
  addExdateToICalEvent,
  buildICalEvent,
  deleteFailureMessage,
  describeWriteFailure,
  emitCalendarDataChanged,
  ensureConnected,
  ensureSessionCalendars,
  expandICalEventsInRange,
  fetchEventByUid,
  generateUID,
  getCalendarAccounts,
  onCalendarDataChanged,
  parseICalEvent,
  patchICalEvent,
  patchICalSingleOccurrence,
  refreshCalendarCacheAfterWrite,
  shiftRRuleByDay,
  syncCalendarViaPropfindCache,
  verifyEventWritten,
  verifyOccurrenceDeleted,
  verifyOccurrenceWritten,
  verifyResourceDeleted,
} from './executor'
import {
  isSameLocalDay,
  organizerIsOther,
  parseUserDateTime,
  resolveEnd,
  shiftEnd,
} from './write-check'
import type { Calendar, CalendarAccountConfig } from './types'

const log = createLogger('CalendarService')

function toAccountSummary(a: CalendarAccountConfig): CalendarAccountSummary {
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    username: a.username,
    serverUrl: a.serverUrl,
  }
}

function toCalendarInfo(account: CalendarAccountConfig, cal: Calendar): CalendarInfo {
  const url = cal.url || cal.id
  return {
    id: url,
    accountId: account.id,
    accountName: account.name,
    name: cal.name,
    description: cal.description,
    color: cal.color,
    readonly: Boolean(cal.readonly),
    url,
  }
}

function collectOccurrencesFromCache(
  account: CalendarAccountConfig,
  calendars: Calendar[],
  startMs: number,
  endMs: number
): CalendarEventOccurrence[] {
  const occurrences: CalendarEventOccurrence[] = []
  const seenKeys = new Set<string>()

  for (const cal of calendars) {
    const calId = cal.url || cal.id
    const cachedMap = getCachedCalendarEvents(account.id, calId)
    for (const [url, entry] of Object.entries(cachedMap)) {
      if (!entry?.data) continue
      const expanded = expandICalEventsInRange(entry.data, startMs, endMs, url, entry.etag)
      for (const ev of expanded) {
        const startIso = ev.start.toISOString()
        const endIso = ev.end.toISOString()
        const key = `${account.id}::${calId}::${ev.uid}::${startIso}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)

        occurrences.push({
          uid: ev.uid,
          occurrenceKey: key,
          accountId: account.id,
          calendarId: calId,
          calendarName: cal.name,
          calendarColor: cal.color,
          title: ev.title,
          start: startIso,
          end: endIso,
          allDay: Boolean(ev.allDay),
          location: ev.location,
          description: ev.description,
          recurrence: ev.recurrence,
          status: ev.status,
          organizer: ev.organizer,
          attendees: ev.attendees,
          isRecurring: Boolean(ev.recurrence),
          recurrenceId: ev.recurrenceId?.toISOString(),
          isExternalOrganizer: organizerIsOther(ev.organizer, account.username),
          readonly: Boolean(cal.readonly),
          eventUrl: ev.url || url,
          etag: ev.etag || entry.etag,
          timeZoneUnknown: ev.timeZoneUnknown,
        })
      }
    }
  }

  return occurrences
}

function sortOccurrences(events: CalendarEventOccurrence[]): CalendarEventOccurrence[] {
  return [...events].sort((a, b) => {
    const cmp = a.start.localeCompare(b.start)
    if (cmp !== 0) return cmp
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
    return a.title.localeCompare(b.title)
  })
}

export class CalendarService {
  listAccounts(): CalendarAccountSummary[] {
    return getCalendarAccounts().map(toAccountSummary)
  }

  onChanged(cb: () => void): () => void {
    return onCalendarDataChanged(cb)
  }

  async listEvents(params: CalendarListEventsParams): Promise<CalendarListEventsResult> {
    const startDate = new Date(params.start)
    const endDate = new Date(params.end)
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw new Error('Invalid start or end time')
    }
    const startMs = startDate.getTime()
    const endMs = endDate.getTime()

    const allAccounts = getCalendarAccounts()
    const targetAccounts = params.accountIds && params.accountIds.length > 0
      ? allAccounts.filter(a => params.accountIds!.includes(a.id))
      : allAccounts

    const accountSummaries = allAccounts.map(toAccountSummary)
    const calendarsOut: CalendarInfo[] = []
    const eventsOut: CalendarEventOccurrence[] = []
    const errors: string[] = []
    let latestSyncedAt: number | null = null

    const recordSyncedAt = (ts: number | null) => {
      if (ts && (!latestSyncedAt || ts > latestSyncedAt)) {
        latestSyncedAt = ts
      }
    }

    if (params.cacheOnly) {
      for (const account of targetAccounts) {
        recordSyncedAt(getAccountLastSyncedAt(account.id))
        const cachedCalendars = getCachedCalendars(account.id) || []
        for (const cal of cachedCalendars) {
          calendarsOut.push(toCalendarInfo(account, cal))
        }
        eventsOut.push(...collectOccurrencesFromCache(account, cachedCalendars, startMs, endMs))
      }

      return {
        accounts: accountSummaries,
        calendars: calendarsOut,
        events: sortOccurrences(eventsOut),
        lastSyncedAt: latestSyncedAt,
        fromCache: true,
      }
    }

    // 增量同步模式：每个账户独立处理，单账户失败不影响其它账户
    for (const account of targetAccounts) {
      try {
        const connected = await ensureConnected(account.id, { requireClient: false })
        if (!connected.ok) {
          errors.push(`${account.name}: ${connected.result.error || '连接失败'}`)
          const fallbackCals = getCachedCalendars(account.id) || []
          for (const cal of fallbackCals) calendarsOut.push(toCalendarInfo(account, cal))
          eventsOut.push(...collectOccurrencesFromCache(account, fallbackCals, startMs, endMs))
          recordSyncedAt(getAccountLastSyncedAt(account.id))
          continue
        }

        const session = connected.session
        const calendars = await ensureSessionCalendars(session)
        const credential = await getCalendarCredential(account.id)
        const authHeader = credential
          ? `Basic ${Buffer.from(`${account.username}:${credential}`).toString('base64')}`
          : null

        for (const cal of calendars) {
          calendarsOut.push(toCalendarInfo(account, cal))
          const calUrl = cal.url || cal.id
          if (authHeader && calUrl) {
            try {
              await syncCalendarViaPropfindCache(account.id, calUrl, authHeader)
            } catch (err) {
              log.warn(`Calendar sync failed for ${account.name}/${cal.name}:`, err)
            }
          }
        }

        eventsOut.push(...collectOccurrencesFromCache(account, calendars, startMs, endMs))
        recordSyncedAt(getAccountLastSyncedAt(account.id))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log.warn(`Calendar listEvents failed for account ${account.name}:`, err)
        errors.push(`${account.name}: ${msg}`)
        const fallbackCals = getCachedCalendars(account.id) || []
        for (const cal of fallbackCals) calendarsOut.push(toCalendarInfo(account, cal))
        eventsOut.push(...collectOccurrencesFromCache(account, fallbackCals, startMs, endMs))
        recordSyncedAt(getAccountLastSyncedAt(account.id))
      }
    }

    return {
      accounts: accountSummaries,
      calendars: calendarsOut,
      events: sortOccurrences(eventsOut),
      lastSyncedAt: latestSyncedAt,
      fromCache: false,
      ...(errors.length > 0 ? { error: errors.join('；') } : {}),
    }
  }

  async createEvent(input: CalendarCreateEventInput): Promise<CalendarWriteResult> {
    const title = input.title?.trim()
    if (!input.accountId || !input.calendarId || !title || !input.start) {
      return { ok: false, message: '缺少必填参数（账户、日历、标题或开始时间）' }
    }

    const connected = await ensureConnected(input.accountId, { requireClient: true })
    if (!connected.ok || !connected.session.client) {
      return { ok: false, message: connected.ok ? '日历客户端未连接' : (connected.result.error || '日历连接失败') }
    }
    const session = connected.session

    const allDayFlag = Boolean(input.allDay)
    const startDate = parseUserDateTime(input.start, allDayFlag)
    if (!startDate) {
      return { ok: false, message: `无效的开始时间：${input.start}` }
    }
    const endInput = input.end ? parseUserDateTime(input.end, allDayFlag) : null
    if (input.end && !endInput) {
      return { ok: false, message: `无效的结束时间：${input.end}` }
    }
    const rawEnd = endInput ?? (allDayFlag ? startDate : new Date(startDate.getTime() + 60 * 60 * 1000))
    const endDate = resolveEnd(startDate, rawEnd, allDayFlag)
    if (!endDate) {
      return { ok: false, message: '结束时间必须晚于开始时间' }
    }

    try {
      const uid = generateUID()
      const icalData = buildICalEvent({
        uid,
        title,
        start: startDate,
        end: endDate,
        allDay: allDayFlag,
        location: input.location?.trim() || undefined,
        description: input.description?.trim() || undefined,
      })

      const response = await session.client!.createCalendarObject({
        calendar: { url: input.calendarId },
        filename: `${uid}.ics`,
        iCalString: icalData,
      })

      if (!response.ok) {
        const reason = await describeWriteFailure('create', response.status, undefined, input.calendarId, session)
        return { ok: false, message: reason }
      }

      const verified = await verifyEventWritten(
        input.calendarId,
        uid,
        {
          allDay: allDayFlag,
          title,
          start: startDate,
          end: endDate,
          location: input.location?.trim() || undefined,
          description: input.description?.trim() || undefined,
        },
        session,
        'create'
      )

      if (!verified.ok) {
        return { ok: false, message: verified.error, uncertain: true }
      }

      // 直接增量写入本地缓存，避免再发一次 fetchEventByUid 和阻塞等整本日历重拉
      if (verified.fresh) {
        upsertCachedCalendarEvent(session.accountId, input.calendarId, verified.fresh)
        emitCalendarDataChanged()
      } else {
        void refreshCalendarCacheAfterWrite(session, input.calendarId)
      }
      return {
        ok: true,
        eventId: uid,
        eventUrl: verified.fresh?.url,
        message: verified.note ? `已创建日程「${title}」（${verified.note}）` : `已创建日程「${title}」`,
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  async updateEvent(input: CalendarUpdateEventInput): Promise<CalendarWriteResult> {
    if (!input.accountId || !input.calendarId || !input.eventId) {
      return { ok: false, message: '缺少必填参数（账户、日历或事件 ID）' }
    }

    const connected = await ensureConnected(input.accountId, { requireClient: true })
    if (!connected.ok || !connected.session.client) {
      return { ok: false, message: connected.ok ? '日历客户端未连接' : (connected.result.error || '日历连接失败') }
    }
    const session = connected.session

    try {
      const eventObj = await fetchEventByUid(input.calendarId, input.eventId, session)
      if (!eventObj) {
        return { ok: false, message: '未找到要修改的日程（可能已在服务端被删除）' }
      }

      const originalEvent = parseICalEvent(eventObj.data, eventObj.url, eventObj.etag)
      if (!originalEvent) {
        return { ok: false, message: '解析日程内容失败' }
      }

      const allDayFlag = Boolean(originalEvent.allDay)
      const startInput = input.start ? parseUserDateTime(input.start, allDayFlag) : null
      if (input.start && !startInput) {
        return { ok: false, message: `无效的开始时间：${input.start}` }
      }
      const endInput = input.end ? parseUserDateTime(input.end, allDayFlag) : null
      if (input.end && !endInput) {
        return { ok: false, message: `无效的结束时间：${input.end}` }
      }

      // 重复日程「仅修改这一场」（写入/更新 RECURRENCE-ID 覆盖 VEVENT）
      if (input.scope === 'single' && originalEvent.recurrence) {
        const recurrenceId = input.recurrenceId ? parseUserDateTime(input.recurrenceId, allDayFlag) : null
        if (!recurrenceId) {
          return { ok: false, message: '缺少要修改场次的原始时间（recurrenceId）' }
        }

        // 查找该场次当前状态（可能已被之前修改过）
        const probeStart = recurrenceId.getTime() - 24 * 60 * 60 * 1000
        const probeEnd = recurrenceId.getTime() + 48 * 60 * 60 * 1000
        const expanded = expandICalEventsInRange(eventObj.data, probeStart, probeEnd, eventObj.url, eventObj.etag)
        const currentOcc = expanded.find(ev => {
          const rid = ev.recurrenceId ?? ev.start
          return allDayFlag
            ? isSameLocalDay(rid, recurrenceId)
            : Math.abs(rid.getTime() - recurrenceId.getTime()) <= 60 * 1000
        })

        const baseStart = currentOcc?.start ?? recurrenceId
        const masterDurationMs = Math.max(60 * 1000, originalEvent.end.getTime() - originalEvent.start.getTime())
        const baseEnd = currentOcc?.end ?? (
          allDayFlag
            ? shiftEnd(originalEvent.start, originalEvent.end, baseStart, true)
            : new Date(baseStart.getTime() + masterDurationMs)
        )
        const baseTitle = currentOcc?.title ?? originalEvent.title
        const baseLocation = currentOcc?.location ?? originalEvent.location ?? ''
        const baseDescription = currentOcc?.description ?? originalEvent.description ?? ''

        const nextStart = startInput ?? baseStart
        let nextEnd = endInput ?? baseEnd
        const startChanged = startInput != null && (allDayFlag ? !isSameLocalDay(startInput, baseStart) : startInput.getTime() !== baseStart.getTime())
        if (startChanged && !endInput) {
          nextEnd = shiftEnd(baseStart, baseEnd, nextStart, allDayFlag)
        }
        const resolved = resolveEnd(nextStart, nextEnd, allDayFlag)
        if (!resolved) {
          return { ok: false, message: '结束时间必须晚于开始时间' }
        }
        nextEnd = resolved

        const nextTitle = input.title !== undefined && input.title.trim() !== '' ? input.title.trim() : baseTitle
        const nextLocation = input.location !== undefined ? input.location : baseLocation
        const nextDescription = input.description !== undefined ? input.description : baseDescription

        const icalData = patchICalSingleOccurrence(eventObj.data, {
          recurrenceId,
          allDay: allDayFlag,
          title: nextTitle,
          start: nextStart,
          end: nextEnd,
          location: nextLocation,
          description: nextDescription,
        })

        const response = await session.client!.updateCalendarObject({
          calendarObject: {
            url: eventObj.url,
            etag: eventObj.etag,
            data: icalData,
          },
        })

        if (!response.ok) {
          const reason = await describeWriteFailure('update', response.status, originalEvent.organizer, eventObj.url, session)
          return { ok: false, message: reason }
        }

        const verified = await verifyOccurrenceWritten(
          input.calendarId,
          input.eventId,
          recurrenceId,
          {
            allDay: allDayFlag,
            title: nextTitle,
            start: nextStart,
            end: nextEnd,
            location: nextLocation,
            description: nextDescription,
          },
          session
        )

        if (!verified.ok) {
          return { ok: false, message: verified.error, uncertain: true }
        }

        if (verified.fresh) {
          upsertCachedCalendarEvent(session.accountId, input.calendarId, verified.fresh)
          emitCalendarDataChanged()
        } else {
          void refreshCalendarCacheAfterWrite(session, input.calendarId)
        }
        return {
          ok: true,
          eventId: input.eventId,
          eventUrl: verified.fresh?.url ?? eventObj.url,
          message: verified.note ? `已更新该场日程（${verified.note}）` : '已更新该场日程',
        }
      }

      const momentDiffers = (next: Date, prev: Date) =>
        allDayFlag ? !isSameLocalDay(next, prev) : next.getTime() !== prev.getTime()

      let nextStart = startInput ?? originalEvent.start
      let nextEnd = endInput ?? originalEvent.end
      let startChanged = startInput != null && momentDiffers(startInput, originalEvent.start)
      let nextRRule: string | undefined

      // 重复日程「修改整个系列」：若是从某一场次发起改时，按该场次的偏移量平移主日程
      if (originalEvent.recurrence && input.occurrenceStart && (startInput || endInput)) {
        const occStart = parseUserDateTime(input.occurrenceStart, allDayFlag)
        if (occStart) {
          const targetOccStart = startInput ?? occStart
          const occDurationMs = Math.max(60 * 1000, originalEvent.end.getTime() - originalEvent.start.getTime())
          const defaultOccEnd = allDayFlag
            ? shiftEnd(originalEvent.start, originalEvent.end, occStart, true)
            : new Date(occStart.getTime() + occDurationMs)
          let targetOccEnd = endInput ?? defaultOccEnd
          if (startInput && !endInput && momentDiffers(targetOccStart, occStart)) {
            targetOccEnd = shiftEnd(occStart, defaultOccEnd, targetOccStart, allDayFlag)
          }
          const resolvedOccEnd = resolveEnd(targetOccStart, targetOccEnd, allDayFlag)
          if (!resolvedOccEnd) {
            return { ok: false, message: '结束时间必须晚于开始时间' }
          }
          targetOccEnd = resolvedOccEnd

          if (allDayFlag) {
            const dayMs = 24 * 60 * 60 * 1000
            const deltaDays = Math.round((targetOccStart.getTime() - occStart.getTime()) / dayMs)
            const spanDays = Math.max(1, Math.round((targetOccEnd.getTime() - targetOccStart.getTime()) / dayMs))
            const shiftedStart = new Date(originalEvent.start.getTime())
            shiftedStart.setDate(shiftedStart.getDate() + deltaDays)
            const shiftedEnd = new Date(shiftedStart.getTime())
            shiftedEnd.setDate(shiftedEnd.getDate() + spanDays)
            nextStart = shiftedStart
            nextEnd = shiftedEnd
          } else {
            const deltaMs = targetOccStart.getTime() - occStart.getTime()
            const durationMs = targetOccEnd.getTime() - targetOccStart.getTime()
            nextStart = new Date(originalEvent.start.getTime() + deltaMs)
            nextEnd = new Date(nextStart.getTime() + durationMs)
          }

          startChanged = momentDiffers(nextStart, originalEvent.start)
          const shiftedRule = shiftRRuleByDay(originalEvent.recurrence, occStart, targetOccStart)
          if (shiftedRule !== originalEvent.recurrence) {
            nextRRule = shiftedRule
          }
        }
      } else {
        if (startChanged && !endInput) {
          nextEnd = shiftEnd(originalEvent.start, originalEvent.end, nextStart, allDayFlag)
        }
        if (startChanged || endInput) {
          const resolved = resolveEnd(nextStart, nextEnd, allDayFlag)
          if (!resolved) {
            return { ok: false, message: '结束时间必须晚于开始时间' }
          }
          nextEnd = resolved
        }
      }

      const endChanged = (startChanged || endInput != null) && momentDiffers(nextEnd, originalEvent.end)
      const titleChanged = input.title !== undefined && input.title.trim() !== '' && input.title.trim() !== originalEvent.title
      const locationChanged = input.location !== undefined && input.location !== (originalEvent.location || '')
      const descriptionChanged = input.description !== undefined && input.description !== (originalEvent.description || '')
      const rruleChanged = nextRRule !== undefined && nextRRule !== originalEvent.recurrence

      if (!titleChanged && !startChanged && !endChanged && !locationChanged && !descriptionChanged && !rruleChanged) {
        return { ok: true, eventId: input.eventId, eventUrl: eventObj.url, message: '日程未发生变化' }
      }

      const changed = {
        title: titleChanged ? input.title!.trim() : undefined,
        start: startChanged ? nextStart : undefined,
        end: endChanged ? nextEnd : undefined,
        location: locationChanged ? input.location! : undefined,
        description: descriptionChanged ? input.description! : undefined,
        rrule: rruleChanged ? nextRRule : undefined,
      }

      const icalData = patchICalEvent(eventObj.data, { ...changed, allDay: allDayFlag })
      const response = await session.client!.updateCalendarObject({
        calendarObject: {
          url: eventObj.url,
          etag: eventObj.etag,
          data: icalData,
        },
      })

      if (!response.ok) {
        const reason = await describeWriteFailure('update', response.status, originalEvent.organizer, eventObj.url, session)
        return { ok: false, message: reason }
      }

      const verified = await verifyEventWritten(
        input.calendarId,
        input.eventId,
        {
          allDay: allDayFlag,
          title: changed.title,
          start: changed.start,
          end: changed.end,
          location: changed.location,
          description: changed.description,
          recurrence: changed.rrule,
        },
        session,
        'update'
      )

      if (!verified.ok) {
        return { ok: false, message: verified.error, uncertain: true }
      }

      if (verified.fresh) {
        upsertCachedCalendarEvent(session.accountId, input.calendarId, verified.fresh)
        emitCalendarDataChanged()
      } else {
        void refreshCalendarCacheAfterWrite(session, input.calendarId)
      }
      return {
        ok: true,
        eventId: input.eventId,
        eventUrl: verified.fresh?.url ?? eventObj.url,
        message: verified.note ? `已更新日程（${verified.note}）` : '已更新日程',
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  async deleteEvent(input: CalendarDeleteEventInput): Promise<CalendarWriteResult> {
    if (!input.accountId || !input.calendarId || !input.eventId) {
      return { ok: false, message: '缺少必填参数（账户、日历或事件 ID）' }
    }

    const connected = await ensureConnected(input.accountId, { requireClient: true })
    if (!connected.ok || !connected.session.client) {
      return { ok: false, message: connected.ok ? '日历客户端未连接' : (connected.result.error || '日历连接失败') }
    }
    const session = connected.session

    try {
      const eventObj = await fetchEventByUid(input.calendarId, input.eventId, session)
      if (!eventObj) {
        return { ok: false, message: '未找到要删除的日程' }
      }
      const event = parseICalEvent(eventObj.data, eventObj.url, eventObj.etag)

      // 重复日程「仅删除这一场」（往主日程写 EXDATE 并移除同 RECURRENCE-ID 覆盖块）
      if (input.scope === 'single' && event?.recurrence) {
        const allDayFlag = Boolean(event.allDay)
        const recurrenceId = input.recurrenceId ? parseUserDateTime(input.recurrenceId, allDayFlag) : null
        if (!recurrenceId) {
          return { ok: false, message: '缺少要删除场次的原始时间（recurrenceId）' }
        }

        const icalData = addExdateToICalEvent(eventObj.data, recurrenceId, allDayFlag)
        const response = await session.client!.updateCalendarObject({
          calendarObject: {
            url: eventObj.url,
            etag: eventObj.etag,
            data: icalData,
          },
        })

        if (!response.ok) {
          const reason = await describeWriteFailure('update', response.status, event.organizer, eventObj.url, session)
          return { ok: false, message: reason }
        }

        const verified = await verifyOccurrenceDeleted(
          input.calendarId,
          input.eventId,
          recurrenceId,
          allDayFlag,
          session
        )

        if (!verified.ok) {
          return { ok: false, message: verified.error, uncertain: true }
        }

        if (verified.fresh) {
          upsertCachedCalendarEvent(session.accountId, input.calendarId, verified.fresh)
          emitCalendarDataChanged()
        } else {
          removeCachedCalendarEvent(session.accountId, input.calendarId, eventObj.url)
          emitCalendarDataChanged()
        }
        return { ok: true, eventId: input.eventId, message: '已删除该场日程' }
      }

      const response = await session.client!.deleteCalendarObject({
        calendarObject: {
          url: eventObj.url,
          etag: eventObj.etag,
        },
      })

      if (!response.ok) {
        const reason = await describeWriteFailure('delete', response.status, event?.organizer, eventObj.url, session)
        return { ok: false, message: reason }
      }

      const notDeleted = deleteFailureMessage(await verifyResourceDeleted(eventObj.url, session))
      if (notDeleted) {
        return { ok: false, message: notDeleted, uncertain: true }
      }

      removeCachedCalendarEvent(session.accountId, input.calendarId, eventObj.url)
      emitCalendarDataChanged()
      return { ok: true, eventId: input.eventId, message: '已删除日程' }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }
}

let serviceInstance: CalendarService | null = null

export function getCalendarService(): CalendarService {
  if (!serviceInstance) {
    serviceInstance = new CalendarService()
  }
  return serviceInstance
}
