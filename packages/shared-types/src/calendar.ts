/**
 * 日历面板与日历服务共享类型（前后端单一来源）
 */

export type CalendarProvider = 'google' | 'icloud' | 'outlook' | 'wecom' | 'caldav'

export interface CalendarAccountSummary {
  id: string
  name: string
  provider: CalendarProvider | string
  username: string
  serverUrl?: string
}

export interface CalendarInfo {
  id: string
  accountId: string
  accountName: string
  name: string
  description?: string
  color?: string
  readonly?: boolean
  url?: string
}

/**
 * 展开后的单个日程场次（已按 RRULE / EXDATE / RECURRENCE-ID 展开）
 */
export interface CalendarEventOccurrence {
  /** 事件 UID（重复系列共用同一个 uid） */
  uid: string
  /** 本场次唯一渲染键（accountId + calendarId + uid + start） */
  occurrenceKey: string
  accountId: string
  calendarId: string
  calendarName: string
  calendarColor?: string
  title: string
  /** ISO 8601 字符串 */
  start: string
  /** ISO 8601 字符串 */
  end: string
  allDay: boolean
  location?: string
  description?: string
  /** 原始 RRULE 文本 */
  recurrence?: string
  status?: 'confirmed' | 'tentative' | 'cancelled'
  organizer?: string
  attendees?: string[]
  /** 是否属于重复日程系列 */
  isRecurring: boolean
  /** 重复日程该场次在原系列中的原始开始时刻（ISO 8601，用于 RECURRENCE-ID / EXDATE 精准定位） */
  recurrenceId?: string
  /** 发起人是否为他人（与当前账户邮箱不一致） */
  isExternalOrganizer: boolean
  /** 所属日历是否只读 */
  readonly: boolean
  /** CalDAV 事件地址 */
  eventUrl?: string
  etag?: string
  timeZoneUnknown?: boolean
}

export interface CalendarListEventsParams {
  /** 查询范围开始（ISO 8601） */
  start: string
  /** 查询范围结束（ISO 8601） */
  end: string
  /** 可选：仅查询指定账户 */
  accountIds?: string[]
  /** true = 仅读本地派生缓存秒开，不发网络请求；false = 增量同步后返回 */
  cacheOnly?: boolean
}

export interface CalendarListEventsResult {
  accounts: CalendarAccountSummary[]
  calendars: CalendarInfo[]
  events: CalendarEventOccurrence[]
  lastSyncedAt: number | null
  fromCache: boolean
  error?: string
}

export interface CalendarCreateEventInput {
  accountId: string
  calendarId: string
  title: string
  start: string
  end?: string
  allDay?: boolean
  location?: string
  description?: string
}

export type CalendarRecurrenceScope = 'single' | 'series'

export interface CalendarUpdateEventInput {
  accountId: string
  calendarId: string
  eventId: string
  eventUrl?: string
  title?: string
  start?: string
  end?: string
  location?: string
  description?: string
  /** 重复日程修改范围：single = 仅这一场（RECURRENCE-ID），series = 整个系列（默认） */
  scope?: CalendarRecurrenceScope
  /** 重复日程该场次的原始开始时刻（ISO 8601），scope=single 时用于定位覆盖块 */
  recurrenceId?: string
  /** 被操作场次的当前开始时刻（ISO 8601），scope=series 时用于按时间差平移整个系列 */
  occurrenceStart?: string
}

export interface CalendarDeleteEventInput {
  accountId: string
  calendarId: string
  eventId: string
  eventUrl?: string
  /** 重复日程删除范围：single = 仅删除这一场（EXDATE），series = 删除整个系列（默认） */
  scope?: CalendarRecurrenceScope
  /** 重复日程该场次的原始开始时刻（ISO 8601），scope=single 时必填 */
  recurrenceId?: string
}

export interface CalendarWriteResult {
  ok: boolean
  eventId?: string
  eventUrl?: string
  message: string
  /** 写入后回读校验未完全确认（如网络读取异常），需提醒用户注意 */
  uncertain?: boolean
}

export interface TodoScheduledJournalPatch {
  start?: string
  end?: string
  calendarId?: string
  eventId?: string
}
