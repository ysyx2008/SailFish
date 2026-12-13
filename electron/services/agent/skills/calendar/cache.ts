/**
 * 日历本地派生缓存（日历列表 + 基于 ETag 的 .ics 事件缓存）
 *
 * 纯派生缓存，随时可删、不影响用户真实数据。
 * 目的：
 * 1. 缓存日历列表，跳过每次冷启动/会话过期的 login + fetchCalendars（省 8s+）
 * 2. 按 (calendarUrl, eventUrl) 缓存 { etag, data }，后续 PROPFIND 对比 ETag，
 *    未变更的日程 0 次 GET 直接命中本地缓存，将查询耗时压到 ~1s。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { createLogger } from '../../../../utils/logger'
import type { Calendar } from './types'

const log = createLogger('CalendarCache')

export interface CachedCalendarEvent {
  etag: string
  data: string
}

export interface CalendarAccountCache {
  version: 1
  accountId: string
  updatedAt: number
  calendars?: Calendar[]
  /** calendarUrl -> (eventUrl -> { etag, data }) */
  events: Record<string, Record<string, CachedCalendarEvent>>
  /**
   * 历史旧条目的 ETag 索引（calendarUrl -> (eventUrl -> etag)）。
   * 当日历有数千条历史日程、首次仅拉取最新 200 条时，其余历史条目的 ETag 记在这里：
   * 后续前台查询若其 ETag 未变化，直接跳过（0 次 GET），避免每次反复拉 200 条旧历史；
   * 一旦某条历史日程被修改导致 ETag 变化，会立刻被增量拉取。
   */
  deferredEtags?: Record<string, Record<string, string>>
  /** 日历级同步元数据：getctag / sync-token 与最近同步时间戳（calendarUrl -> meta） */
  syncMeta?: Record<string, { ctag?: string; ctagSupported?: boolean; syncedAt: number }>
}

const memoryCache = new Map<string, CalendarAccountCache>()
let customCacheDir: string | null = null

/** 仅用于测试注入隔离目录 */
export function setCalendarCacheDir(dir: string | null): void {
  customCacheDir = dir
  memoryCache.clear()
}

function resolveCacheDir(): string {
  if (customCacheDir) return customCacheDir
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron')
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'calendar-cache')
    }
  } catch {
    // 非 Electron 环境（如 CLI / Vitest）回退到临时/用户目录
  }
  return path.join(os.homedir(), '.sailfish', 'calendar-cache')
}

function cacheFilePath(accountId: string): string {
  const safeId = accountId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.join(resolveCacheDir(), `${safeId}.json`)
}

function loadAccountCache(accountId: string): CalendarAccountCache {
  const existing = memoryCache.get(accountId)
  if (existing) return existing

  const file = cacheFilePath(accountId)
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw) as Partial<CalendarAccountCache>
      if (parsed && parsed.version === 1 && parsed.events && typeof parsed.events === 'object') {
        const normalized: CalendarAccountCache = {
          version: 1,
          accountId,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
          calendars: Array.isArray(parsed.calendars) ? parsed.calendars : undefined,
          events: parsed.events as Record<string, Record<string, CachedCalendarEvent>>,
          deferredEtags: parsed.deferredEtags && typeof parsed.deferredEtags === 'object'
            ? (parsed.deferredEtags as Record<string, Record<string, string>>)
            : {},
          syncMeta: parsed.syncMeta && typeof parsed.syncMeta === 'object'
            ? (parsed.syncMeta as Record<string, { ctag?: string; ctagSupported?: boolean; syncedAt: number }>)
            : {},
        }
        memoryCache.set(accountId, normalized)
        return normalized
      }
    }
  } catch (err) {
    log.warn(`Failed to read calendar cache for ${accountId}, starting fresh:`, err)
  }

  const fresh: CalendarAccountCache = {
    version: 1,
    accountId,
    updatedAt: Date.now(),
    events: {},
  }
  memoryCache.set(accountId, fresh)
  return fresh
}

function saveAccountCache(cache: CalendarAccountCache): void {
  cache.updatedAt = Date.now()
  memoryCache.set(cache.accountId, cache)
  try {
    const dir = resolveCacheDir()
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const target = cacheFilePath(cache.accountId)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8')
    fs.renameSync(tmp, target)
  } catch (err) {
    log.warn(`Failed to persist calendar cache for ${cache.accountId}:`, err)
  }
}

export function getCachedCalendars(accountId: string): Calendar[] | null {
  const cache = loadAccountCache(accountId)
  return cache.calendars && cache.calendars.length > 0 ? cache.calendars : null
}

export function setCachedCalendars(accountId: string, calendars: Calendar[]): void {
  const cache = loadAccountCache(accountId)
  cache.calendars = calendars
  saveAccountCache(cache)
}

export function getCachedCalendarEvents(
  accountId: string,
  calendarUrl: string
): Record<string, CachedCalendarEvent> {
  const cache = loadAccountCache(accountId)
  return cache.events[calendarUrl] || {}
}

export function getDeferredCalendarEtags(
  accountId: string,
  calendarUrl: string
): Record<string, string> {
  const cache = loadAccountCache(accountId)
  return cache.deferredEtags?.[calendarUrl] || {}
}

export function getCalendarSyncMeta(
  accountId: string,
  calendarUrl: string
): { ctag?: string; ctagSupported?: boolean; syncedAt: number } | null {
  const cache = loadAccountCache(accountId)
  return cache.syncMeta?.[calendarUrl] || null
}

export function setCalendarSyncMeta(
  accountId: string,
  calendarUrl: string,
  meta: { ctag?: string; ctagSupported?: boolean; syncedAt: number }
): void {
  const cache = loadAccountCache(accountId)
  if (!cache.syncMeta) cache.syncMeta = {}
  cache.syncMeta[calendarUrl] = meta
  saveAccountCache(cache)
}

/** 获取账户最近一次同步时间戳（毫秒）；从未同步过返回 null */
export function getAccountLastSyncedAt(accountId: string): number | null {
  const cache = loadAccountCache(accountId)
  if (!cache.syncMeta) return null
  let latest = 0
  for (const meta of Object.values(cache.syncMeta)) {
    if (meta && typeof meta.syncedAt === 'number' && meta.syncedAt > latest) {
      latest = meta.syncedAt
    }
  }
  return latest > 0 ? latest : null
}

/**
 * 同步某日历下的事件缓存：
 * - 移除本次 PROPFIND 已不存在的 URL（服务端已删除）
 * - 写入新拉取的 { url, etag, data }（并从 deferredEtags 移除）
 * - 将本次因超出单次上限而暂缓拉取的历史条目 ETag 记入 deferredEtags
 * - 仅在有实际变化时落盘
 */
export function syncCachedCalendarEvents(
  accountId: string,
  calendarUrl: string,
  liveUrls: Set<string>,
  fetched: Array<{ url: string; etag?: string; data: string }>,
  deferred: Array<{ url: string; etag: string }> = []
): void {
  const cache = loadAccountCache(accountId)
  const prev = cache.events[calendarUrl] || {}
  const next: Record<string, CachedCalendarEvent> = {}
  let changed = false

  for (const [url, entry] of Object.entries(prev)) {
    if (liveUrls.has(url)) {
      next[url] = entry
    } else {
      changed = true
    }
  }

  for (const item of fetched) {
    if (!item.url || !item.data) continue
    const etag = item.etag || ''
    const old = next[item.url]
    if (!old || old.etag !== etag || old.data !== item.data) {
      next[item.url] = { etag, data: item.data }
      changed = true
    }
  }

  if (!cache.deferredEtags) cache.deferredEtags = {}
  const prevDeferred = cache.deferredEtags[calendarUrl] || {}
  const nextDeferred: Record<string, string> = {}

  for (const [url, etag] of Object.entries(prevDeferred)) {
    if (liveUrls.has(url) && !next[url]) {
      nextDeferred[url] = etag
    } else {
      changed = true
    }
  }

  for (const item of deferred) {
    if (!item.url || next[item.url]) continue
    if (nextDeferred[item.url] !== item.etag) {
      nextDeferred[item.url] = item.etag
      changed = true
    }
  }

  if (changed || !cache.events[calendarUrl]) {
    cache.events[calendarUrl] = next
    cache.deferredEtags[calendarUrl] = nextDeferred
    saveAccountCache(cache)
  }
}

/** 单条日程写后增量写入本地缓存（避免每次创建/修改都阻塞等整本日历重拉） */
export function upsertCachedCalendarEvent(
  accountId: string,
  calendarUrl: string,
  item: { url: string; etag?: string; data: string }
): void {
  if (!item.url || !item.data) return
  const cache = loadAccountCache(accountId)
  if (!cache.events[calendarUrl]) cache.events[calendarUrl] = {}
  cache.events[calendarUrl][item.url] = { etag: item.etag || '', data: item.data }
  if (cache.deferredEtags?.[calendarUrl]?.[item.url]) {
    delete cache.deferredEtags[calendarUrl][item.url]
  }
  saveAccountCache(cache)
}

/** 单条日程删除后立刻从本地缓存移除 */
export function removeCachedCalendarEvent(
  accountId: string,
  calendarUrl: string,
  eventUrl: string
): void {
  if (!eventUrl) return
  const cache = loadAccountCache(accountId)
  let changed = false
  if (cache.events[calendarUrl]?.[eventUrl]) {
    delete cache.events[calendarUrl][eventUrl]
    changed = true
  }
  if (cache.deferredEtags?.[calendarUrl]?.[eventUrl]) {
    delete cache.deferredEtags[calendarUrl][eventUrl]
    changed = true
  }
  if (changed) saveAccountCache(cache)
}

/** 写入/删除日程后，直接失效对应日历的事件缓存，确保立即查到最新状态 */
export function invalidateCalendarEventsCache(accountId: string, calendarUrl?: string): void {
  const cache = loadAccountCache(accountId)
  if (calendarUrl) {
    if (cache.events[calendarUrl]) {
      delete cache.events[calendarUrl]
      saveAccountCache(cache)
    }
  } else {
    cache.events = {}
    saveAccountCache(cache)
  }
}

export function clearCalendarCache(accountId?: string): void {
  if (accountId) {
    memoryCache.delete(accountId)
    try {
      const file = cacheFilePath(accountId)
      if (fs.existsSync(file)) fs.unlinkSync(file)
    } catch {
      // ignore
    }
    return
  }
  memoryCache.clear()
}
