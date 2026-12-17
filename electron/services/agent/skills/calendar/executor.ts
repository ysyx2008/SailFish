/**
 * 日历技能执行器
 */

import { createLogger } from '../../../../utils/logger'
import type { ToolResult, AgentConfig } from '../../types'
import type { ToolExecutorConfig } from '../../tool-executor'
import { t, type TranslationKey } from '../../i18n'
import {
  expandRecurrenceInRange,
  mergeRRule,
  readRRuleValue,
  readRecurrencePatch,
  recurrenceEndedBefore,
  untilOnOrAfterStart,
  viewRecurrence,
  type RecurrenceReadError,
} from './recurrence'
import {
  findMismatch,
  isSameLocalDay,
  normalizeText,
  organizerIsOther,
  parseUserDateTime,
  readWritePrivilege,
  resolveEnd,
  shiftEnd,
  unverifiedMoments,
  type CheckedField,
  type ExpectedWrite,
  type WriteOperation
} from './write-check'
import {
  addICalDuration,
  findMasterEventRange,
  parseICalDuration,
  readCalAddress,
  readReportResource,
  zonedToUtc
} from './ical-util'
import { riskNeedsConfirm } from '../../command-audit/confirm-policy'

const log = createLogger('CalendarExecutor')
import { getCalendarCredential } from '../../../credential.service'
import {
  isSessionOpen,
  getSession,
  createSession,
  closeSession,
  getAllSessions,
  getServerConfig,
  getFirstOpenSession,
  setActiveAccountId,
  updateSessionCalendars,
  getDAVCalendar,
  type CalendarSession
} from './session'
import {
  clearCalendarCache,
  getCachedCalendars,
  setCachedCalendars,
  getCachedCalendarEvents,
  getDeferredCalendarEtags,
  getCalendarSyncMeta,
  setCalendarSyncMeta,
  getAccountLastSyncedAt,
  syncCachedCalendarEvents
} from './cache'
import type { 
  Calendar, 
  CalendarEvent, 
  CalendarTodo,
  CalendarAccountConfig
} from './types'

type EnsureConnectedResult =
  | { ok: true; session: CalendarSession; justConnected: boolean }
  | { ok: false; result: ToolResult }

// 动态导入的模块
let tsdav: typeof import('tsdav')

/**
 * 初始化依赖模块
 */
async function initDependencies(): Promise<void> {
  if (!tsdav) {
    tsdav = await import('tsdav')
  }
}

/**
 * 缓存的账户配置（通过 IPC 从渲染进程获取）
 */
let cachedAccounts: CalendarAccountConfig[] = []

const dataChangeListeners = new Set<() => void>()

export function onCalendarDataChanged(cb: () => void): () => void {
  dataChangeListeners.add(cb)
  return () => dataChangeListeners.delete(cb)
}

export function emitCalendarDataChanged(): void {
  for (const cb of dataChangeListeners) {
    try {
      cb()
    } catch (e) {
      log.warn('calendar change listener failed:', e)
    }
  }
}

function calendarAccountConfigChanged(prev: CalendarAccountConfig, next: CalendarAccountConfig): boolean {
  return (
    prev.provider !== next.provider ||
    prev.username !== next.username ||
    (prev.serverUrl || '') !== (next.serverUrl || '')
  )
}

/**
 * 设置日历账户配置（由主进程调用）
 * 被移除的账户主动关闭会话并清理本地缓存；连接配置变更的账户主动关闭旧会话
 */
export function setCalendarAccounts(accounts: CalendarAccountConfig[]): void {
  const prevMap = new Map(cachedAccounts.map(a => [a.id, a]))
  const nextMap = new Map(accounts.map(a => [a.id, a]))

  for (const [id, prev] of prevMap) {
    const next = nextMap.get(id)
    if (!next) {
      if (isSessionOpen(id)) {
        log.info(`Closing removed calendar session for ${prev.name} (${id})`)
        void closeSession(id)
      }
      clearCalendarCache(id)
    } else if (calendarAccountConfigChanged(prev, next)) {
      if (isSessionOpen(id)) {
        log.info(`Closing stale calendar session for ${prev.name} (${id})`)
        void closeSession(id)
      }
      // 服务器地址、用户名或服务商变更时清理旧派生缓存，避免传感器/技能读到旧服务器日历
      clearCalendarCache(id)
    } else if (prev.name !== next.name) {
      const existing = getSession(id)
      if (existing) {
        existing.accountName = next.name
      }
    }
  }

  cachedAccounts = accounts
  emitCalendarDataChanged()
}

/**
 * 按 calendar_id（URL）反查所属账户 ID（优先查已打开会话，再查本地缓存日历列表）
 */
function resolveAccountIdForCalendarId(calendarId: string): string | undefined {
  for (const s of getAllSessions()) {
    if (s.calendars.some(c => c.id === calendarId || c.url === calendarId)) {
      return s.accountId
    }
  }
  for (const acc of cachedAccounts) {
    const cals = getCachedCalendars(acc.id)
    if (cals?.some(c => c.id === calendarId || c.url === calendarId)) {
      return acc.id
    }
  }
  return undefined
}

/**
 * 获取已配置的全部日历账户
 */
export function getCalendarAccounts(): CalendarAccountConfig[] {
  return [...cachedAccounts]
}

/**
 * 获取日历账户配置
 */
function getCalendarAccount(accountId?: string): CalendarAccountConfig | undefined {
  if (accountId) {
    return cachedAccounts.find(a => a.id === accountId)
  }
  return cachedAccounts[0]
}

/**
 * 确保已连接到日历账户（懒连接）。
 * 已有有效会话则复用；否则用已配置账户自动建立 CalDAV 连接。
 *
 * 当 requireClient === false（只读查询如 calendar_list）且本地已有日历列表缓存时，
 * 直接创建轻量会话跳过 login + fetchCalendars（省去 ~8s 冷连接等待）。
 */
export async function ensureConnected(
  accountId?: string,
  options?: { requireClient?: boolean; forceRefresh?: boolean }
): Promise<EnsureConnectedResult> {
  const requireClient = options?.requireClient ?? true
  const forceRefresh = options?.forceRefresh ?? false
  let targetAccountId = accountId

  if (targetAccountId) {
    if (isSessionOpen(targetAccountId)) {
      const existing = getSession(targetAccountId)
      if (!forceRefresh && existing?.connected && (!requireClient || existing.client)) {
        existing.lastAccess = Date.now()
        return { ok: true, session: existing, justConnected: false }
      }
      log.info(`Upgrading/reconnecting calendar session for account ${targetAccountId} (requireClient=${requireClient})...`)
      await closeSession(targetAccountId)
    }
  } else {
    // 懒连接路径：优先复用当前活动会话（保留 calendar_connect 切换的活动账户）
    const existing = getFirstOpenSession()
    if (!forceRefresh && existing?.connected && (!requireClient || existing.client)) {
      existing.lastAccess = Date.now()
      return { ok: true, session: existing, justConnected: false }
    }
    if (existing) {
      // 升级或重连时保持原活动账户，不退回 cachedAccounts[0]
      targetAccountId = existing.accountId
      log.info(`Upgrading/reconnecting calendar session for ${existing.accountId} (requireClient=${requireClient})...`)
      await closeSession(existing.accountId)
    }
  }

  const account = getCalendarAccount(targetAccountId)
  if (!account) {
    return {
      ok: false,
      result: {
        success: false,
        output: '',
        error: cachedAccounts.length === 0
          ? t('calendar.no_accounts_configured')
          : t('calendar.account_not_found', { id: accountId || 'unknown' })
      }
    }
  }

  const credential = await getCalendarCredential(account.id)
  if (!credential) {
    return {
      ok: false,
      result: {
        success: false,
        output: '',
        error: t('calendar.credential_not_found', { name: account.name })
      }
    }
  }

  // 轻量会话快速路径：只读查日程且本地已缓存日历列表时，跳过 login + fetchCalendars
  if (!requireClient && !forceRefresh) {
    const cachedCals = getCachedCalendars(account.id)
    if (cachedCals && cachedCals.length > 0) {
      const session = createSession(account.id, account.name, account.username, null, cachedCals, [])
      session.provider = account.provider
      log.info(`Using cached calendar list for ${account.name} (provider=${account.provider}, ${cachedCals.length} calendars)`)
      return { ok: true, session, justConnected: true }
    }
  }

  await initDependencies()
  const serverConfig = getServerConfig(account.provider, account.serverUrl)

  try {
    const client = new tsdav.DAVClient({
      serverUrl: serverConfig.serverUrl,
      credentials: {
        username: account.username,
        password: credential
      },
      authMethod: 'Basic',
      defaultAccountType: 'caldav'
    })

    const t0 = Date.now()
    await client.login()
    const tLogin = Date.now()

    const davCalendars = await client.fetchCalendars()
    const tCals = Date.now()

    const calendars: Calendar[] = davCalendars.map(cal => ({
      id: cal.url || '',
      name: typeof cal.displayName === 'string' ? cal.displayName : extractCalendarName(cal.url || ''),
      description: typeof cal.description === 'string' ? cal.description : undefined,
      color: typeof cal.calendarColor === 'string' ? cal.calendarColor : undefined,
      readonly: false,
      url: cal.url
    }))

    setCachedCalendars(account.id, calendars)

    const session = createSession(account.id, account.name, account.username, client, calendars, davCalendars)
    session.provider = account.provider

    log.info(`Auto-connected calendar account: ${account.name} (provider=${account.provider}, ${calendars.length} calendars, login=${tLogin - t0}ms, fetchCalendars=${tCals - tLogin}ms)`)
    return { ok: true, session, justConnected: true }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.connect_failed')
    return { ok: false, result: { success: false, output: '', error: errorMsg } }
  }
}

/**
 * 执行日历技能工具
 */
export async function executeCalendarTool(
  toolName: string,
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (toolName === 'calendar_connect') {
    return await calendarConnect(args, executor)
  }

  const rawAccountId = typeof args.account_id === 'string' ? args.account_id.trim() : undefined
  const explicitAccountId = rawAccountId || undefined
  const rawCalendarId = typeof args.calendar_id === 'string' ? args.calendar_id.trim() : undefined

  // 多账户场景下，未指定 account_id 且查全部日历（列表或按日期范围聚合）时，覆盖所有已配置账户
  if (
    toolName === 'calendar_list' &&
    !explicitAccountId &&
    cachedAccounts.length > 1 &&
    (!rawCalendarId || rawCalendarId === 'all')
  ) {
    return await calendarListAllAccounts(args, executor)
  }

  const targetAccountId =
    explicitAccountId ||
    (rawCalendarId && rawCalendarId !== 'all' ? resolveAccountIdForCalendarId(rawCalendarId) : undefined)

  // 读写工具：无会话时自动连接目标/活动账户；calendar_list 允许走本地缓存日历列表免 login
  const ensured = await ensureConnected(targetAccountId, { requireClient: toolName !== 'calendar_list' })
  if (!ensured.ok) return ensured.result

  if (explicitAccountId) {
    setActiveAccountId(ensured.session.accountId)
  }

  if (toolName.startsWith('calendar_todo_')) {
    if (ensured.session.supportsTodo === undefined && ensured.session.provider) {
      const credential = await getCalendarCredential(ensured.session.accountId)
      if (credential) {
        ensured.session.supportsTodo = await detectTodoSupport(
          ensured.session.provider,
          ensured.session.calendars,
          credential,
          ensured.session.username
        )
      }
    }
    if (ensured.session.supportsTodo === false) {
      return {
        success: false,
        output: '',
        error: t('calendar.todo_not_supported_error', { provider: ensured.session.accountName })
      }
    }
  }

  switch (toolName) {
    case 'calendar_list':
      return await calendarList(args, executor, ensured.session)
    case 'calendar_create':
      return await calendarCreate(args, toolCallId, config, executor, ensured.session)
    case 'calendar_update':
      return await calendarUpdate(args, toolCallId, config, executor, ensured.session)
    case 'calendar_delete':
      return await calendarDelete(args, toolCallId, config, executor, ensured.session)
    case 'calendar_todo_list':
      return await todoList(args, executor, ensured.session)
    case 'calendar_todo_create':
      return await todoCreate(args, toolCallId, config, executor, ensured.session)
    case 'calendar_todo_update':
      return await todoUpdate(args, toolCallId, config, executor, ensured.session)
    case 'calendar_todo_delete':
      return await todoDelete(args, toolCallId, config, executor, ensured.session)
    default:
      return { success: false, output: '', error: t('error.unknown_tool', { name: toolName }) }
  }
}

/**
 * 连接日历（显式；多账户切换时使用）。读写工具会懒连接，通常不必先调此工具。
 */
async function calendarConnect(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  // 显式连接总是按目标账户判定（无 account_id 时落到默认账户），避免误复用其它已开会话
  const rawAccountId = typeof args.account_id === 'string' ? args.account_id.trim() : undefined
  const account = getCalendarAccount(rawAccountId || undefined)
  if (!account) {
    return {
      success: false,
      output: '',
      error: cachedAccounts.length === 0
        ? t('calendar.no_accounts_configured')
        : t('calendar.account_not_found', { id: rawAccountId || 'unknown' })
    }
  }

  const ensured = await ensureConnected(account.id)
  if (!ensured.ok) return ensured.result

  const { session, justConnected } = ensured
  setActiveAccountId(session.accountId)

  let output = justConnected
    ? t('calendar.connected', { name: session.accountName, count: session.calendars.length })
    : t('calendar.already_connected', { name: session.accountName })

  if (cachedAccounts.length > 1) {
    const accountsList = cachedAccounts
      .map(a => `- ${a.name} (${a.username}) ID: \`${a.id}\`${a.id === session.accountId ? ' [当前]' : ''}`)
      .join('\n')
    output += `\n\n已配置日历账户：\n${accountsList}`
  }

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'calendar_connect',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 确保会话中的日历列表已加载
 */
export async function ensureSessionCalendars(session: CalendarSession): Promise<Calendar[]> {
  if (session.calendars.length > 0 || !session.client) {
    return session.calendars
  }
  const davCalendars = await session.client.fetchCalendars()
  const newCalendars: Calendar[] = davCalendars.map(cal => ({
    id: cal.url || '',
    name: typeof cal.displayName === 'string' ? cal.displayName : extractCalendarName(cal.url || ''),
    description: typeof cal.description === 'string' ? cal.description : undefined,
    color: typeof cal.calendarColor === 'string' ? cal.calendarColor : undefined,
    readonly: false,
    url: cal.url
  }))
  updateSessionCalendars(session.accountId, newCalendars, davCalendars)
  session.calendars = newCalendars
  session.davCalendars = davCalendars
  return newCalendars
}

/**
 * 从 PROPFIND Depth:1 XML 响应中提取每个事件的 (url, etag)。
 * 按 <response> 块解析，保留每个资源自己的 ETag 以支持增量缓存对比。
 */
function parsePropfindEntries(
  responseText: string,
  calendarId: string
): Array<{ url: string; etag: string }> {
  const entries: Array<{ url: string; etag: string }> = []
  const normalizedCal = calendarId.replace(/\/$/, '')
  const responseRegex = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi

  for (const block of responseText.matchAll(responseRegex)) {
    const body = block[1] || ''
    const hrefMatch = /<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?href>/i.exec(body)
    if (!hrefMatch) continue
    const hrefContent = hrefMatch[1].trim()
    if (!hrefContent) continue
    const fullUrl = hrefContent.startsWith('http') ? hrefContent : new URL(hrefContent, calendarId).href
    if (
      fullUrl === calendarId ||
      fullUrl.replace(/\/$/, '') === normalizedCal ||
      hrefContent.endsWith('/calendar/')
    ) {
      continue
    }
    if (!hrefContent.includes('.ics') && !hrefContent.match(/\/[A-Za-z0-9_-]{10,}\/?$/)) {
      continue
    }
    const etagMatch = /<(?:[\w.-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getetag>/i.exec(body)
    const etag = etagMatch
      ? etagMatch[1].trim().replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      : ''
    entries.push({ url: fullUrl, etag })
  }

  return entries
}

const inFlightPropfindSyncs = new Map<
  string,
  Promise<{ ok: boolean; objects: Array<{ url: string; etag?: string; data: string }> }>
>()

/**
 * 通过 PROPFIND Depth:0 轻量探测日历版本号（getctag / sync-token）。
 * 响应仅几百字节（~200ms），只要版本号未变即可跳过 2500+ 条的 Depth:1 全量扫描。
 */
async function probeCalendarCtag(
  calendarId: string,
  authHeader: string
): Promise<{ ok: boolean; token: string; costMs: number }> {
  const t0 = Date.now()
  try {
    const body = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
  <D:prop>
    <CS:getctag/>
    <D:sync-token/>
  </D:prop>
</D:propfind>`

    const res = await fetch(calendarId, {
      method: 'PROPFIND',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        'Depth': '0'
      },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })

    const text = await res.text()
    if (res.status !== 207) {
      return { ok: false, token: '', costMs: Date.now() - t0 }
    }

    const ctagMatch = /<(?:[\w.-]+:)?getctag\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?getctag>/i.exec(text)
    const syncMatch = /<(?:[\w.-]+:)?sync-token\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?sync-token>/i.exec(text)
    const token = (ctagMatch?.[1] || syncMatch?.[1] || '').trim()
    return { ok: true, token, costMs: Date.now() - t0 }
  } catch {
    return { ok: false, token: '', costMs: Date.now() - t0 }
  }
}

export interface PropfindSyncOptions {
  /** 仅读本地缓存（苹果系统日历模式）：已有缓存时 0 网络请求直接秒出；无缓存时自动回退网络拉取 */
  cacheOnly?: boolean
  /** 强制跳过 ctag 与缓存，直接发 Depth:1 与服务端核对 */
  forceRefresh?: boolean
  /** 服务端不支持 getctag 时的 SWR 新鲜窗口（毫秒）；<=0 表示禁用 SWR */
  swrMs?: number
  /** SWR 命中时，超过该时长则在后台静默触发增量刷新（毫秒） */
  bgRevalidateAfterMs?: number
}

/**
 * 通过 PROPFIND + getctag + ETag 本地增量缓存同步单个日历。
 *
 * 供 CalendarExecutor（前台纯缓存秒出 / 强制刷新）与 CalendarSensor（后台定时同步）共享：
 * 1. cacheOnly=true 且本地已有缓存时：0 网络请求 ~1ms 直接返回本地缓存
 * 2. 需要网络同步且服务端支持 getctag / sync-token 时：发 Depth:0 校验版本号，未变直接命中缓存（0 次 Depth:1、0 次 GET）
 * 3. 需要拉取 Depth:1 时：ETag 未变条目 0 次 GET，超出 200 条历史记入 deferredEtags，同飞并发自动去重
 */
export async function syncCalendarViaPropfindCache(
  accountId: string,
  calendarId: string,
  authHeader: string,
  options?: PropfindSyncOptions
): Promise<{ ok: boolean; objects: Array<{ url: string; etag?: string; data: string }> }> {
  const cacheOnly = options?.cacheOnly ?? false
  const forceRefresh = options?.forceRefresh ?? false
  const swrMs = options?.swrMs ?? 0
  const bgRevalidateAfterMs = options?.bgRevalidateAfterMs ?? 60 * 1000
  const inflightKey = `${accountId}::${calendarId}`
  const existing = inFlightPropfindSyncs.get(inflightKey)
  if (existing) return existing

  const syncMeta = getCalendarSyncMeta(accountId, calendarId)
  const cachedMap = getCachedCalendarEvents(accountId, calendarId)
  const hasWarmCache = syncMeta !== null
  const ageMs = syncMeta ? Date.now() - syncMeta.syncedAt : Infinity

  const toCachedObjects = () =>
    Object.entries(cachedMap).map(([url, entry]) => ({ url, etag: entry.etag, data: entry.data }))

  // 纯缓存秒出路径（前台默认）：本地已有缓存且未要求强制刷新 → 0 网络请求直接返回
  if (cacheOnly && hasWarmCache && !forceRefresh) {
    log.info(
      `[calendar_list] cache-only hit ${extractCalendarName(calendarId)}: age=${Math.round(ageMs / 1000)}s, ` +
      `cached=${Object.keys(cachedMap).length}`
    )
    return { ok: true, objects: toCachedObjects() }
  }

  // 快速路径 B：已知该服务端不支持 getctag，且处于 SWR 新鲜窗口内 → 直接 ~1ms 返回本地缓存
  if (hasWarmCache && syncMeta.ctagSupported === false && !forceRefresh && swrMs > 0 && ageMs < swrMs) {
    const triggerBg = ageMs >= bgRevalidateAfterMs
    log.info(
      `[calendar_list] SWR hit ${extractCalendarName(calendarId)}: age=${Math.round(ageMs / 1000)}s, ` +
      `cached=${Object.keys(cachedMap).length}, bgRefresh=${triggerBg}`
    )
    if (triggerBg) {
      void syncCalendarViaPropfindCache(accountId, calendarId, authHeader, { forceRefresh: true })
        .catch(() => { /* 后台保鲜失败不影响前台 */ })
    }
    return { ok: true, objects: toCachedObjects() }
  }

  const task = (async () => {
    // 快速路径 A：探测 Depth:0 getctag / sync-token（首次或已知支持时执行）
    let probedCtag: string | undefined
    let ctagSupported: boolean | undefined = syncMeta?.ctagSupported
    if (ctagSupported !== false) {
      const probe = await probeCalendarCtag(calendarId, authHeader)
      if (probe.ok && probe.token) {
        ctagSupported = true
        probedCtag = probe.token
        if (hasWarmCache && !forceRefresh && syncMeta.ctag === probe.token) {
          setCalendarSyncMeta(accountId, calendarId, {
            ctag: probe.token,
            ctagSupported: true,
            syncedAt: Date.now()
          })
          log.info(
            `[calendar_list] ctag hit ${extractCalendarName(calendarId)}: ctag=${probe.token}, ` +
            `cached=${Object.keys(cachedMap).length}, cost=${probe.costMs}ms`
          )
          return { ok: true, objects: toCachedObjects() }
        }
        log.info(
          `[calendar_list] ctag miss ${extractCalendarName(calendarId)}: prev=${syncMeta?.ctag || '(none)'}, ` +
          `curr=${probe.token}, cost=${probe.costMs}ms`
        )
      } else if (probe.ok) {
        ctagSupported = false
        log.info(
          `[calendar_list] ctag unsupported ${extractCalendarName(calendarId)} (Depth:0 returned no getctag/sync-token, cost=${probe.costMs}ms)`
        )
      }
    }

    const tPropfindStart = Date.now()
    const objects: Array<{ url: string; etag?: string; data: string }> = []
    let entries: Array<{ url: string; etag: string }> = []
    let propfindOk = false

    try {
      const propfindBody = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <D:getcontenttype/>
    <D:getlastmodified/>
  </D:prop>
</D:propfind>`

      const propfindResponse = await fetch(calendarId, {
        method: 'PROPFIND',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/xml; charset=utf-8',
          'Depth': '1'
        },
        body: propfindBody,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })

      const responseText = await propfindResponse.text()
      if (propfindResponse.status === 207) {
        propfindOk = true
        entries = parsePropfindEntries(responseText, calendarId)
      }
    } catch {
      // PROPFIND 失败
    }

    let cacheHits = 0
    let deferredSkipped = 0
    const newlyFetched: Array<{ url: string; etag?: string; data: string }> = []
    let overflowDeferred: Array<{ url: string; etag: string }> = []

    if (entries.length > 0) {
      const latestCached = getCachedCalendarEvents(accountId, calendarId)
      const deferredMap = getDeferredCalendarEtags(accountId, calendarId)
      const toFetch: Array<{ url: string; etag: string }> = []

      for (const entry of entries) {
        const cached = latestCached[entry.url]
        if (cached && entry.etag && cached.etag === entry.etag) {
          objects.push({ url: entry.url, etag: cached.etag, data: cached.data })
          cacheHits++
          continue
        }
        const deferredEtag = deferredMap[entry.url]
        if (deferredEtag !== undefined && entry.etag && deferredEtag === entry.etag) {
          deferredSkipped++
          continue
        }
        toFetch.push(entry)
      }

      // 仅拉取缓存未命中或 ETag 变更的事件（反转优先拉最新，单次上限 200 条）
      if (toFetch.length > 0) {
        toFetch.reverse()
        const urlsToFetch = toFetch.slice(0, 200)
        overflowDeferred = toFetch.slice(200)
        const BATCH_SIZE = 20

        for (let i = 0; i < urlsToFetch.length; i += BATCH_SIZE) {
          const batch = urlsToFetch.slice(i, i + BATCH_SIZE)
          const batchPromises = batch.map(async (item) => {
            try {
              const response = await fetch(item.url, {
                method: 'GET',
                headers: { 'Authorization': authHeader },
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
              })

              if (response.ok) {
                const data = await response.text()
                if (data.includes('VEVENT')) {
                  return {
                    url: item.url,
                    etag: item.etag || response.headers.get('etag') || undefined,
                    data
                  }
                }
              }
              return null
            } catch {
              return null
            }
          })

          const batchResults = await Promise.all(batchPromises)
          for (const result of batchResults) {
            if (result) {
              newlyFetched.push(result)
              objects.push(result)
            }
          }
        }
      }

      // 同步本地缓存（清理服务端已删日程 + 落盘新拉取的日程 + 记录超出上限的历史 ETag）
      const liveUrls = new Set(entries.map(e => e.url))
      syncCachedCalendarEvents(accountId, calendarId, liveUrls, newlyFetched, overflowDeferred)
    } else if (propfindOk) {
      // 日历确实为空，同步清空该日历的本地缓存
      syncCachedCalendarEvents(accountId, calendarId, new Set(), [], [])
    }

    if (propfindOk) {
      setCalendarSyncMeta(accountId, calendarId, {
        ctag: probedCtag,
        ctagSupported,
        syncedAt: Date.now()
      })
    }

    log.info(
      `[calendar_list] PROPFIND+cache ${extractCalendarName(calendarId)}: total=${entries.length}, ` +
      `cacheHit=${cacheHits}, deferredSkip=${deferredSkipped}, fetched=${newlyFetched.length}, cost=${Date.now() - tPropfindStart}ms`
    )

    return { ok: propfindOk, objects }
  })().finally(() => {
    inFlightPropfindSyncs.delete(inflightKey)
  })

  inFlightPropfindSyncs.set(inflightKey, task)
  return task
}

/**
 * 查询单个日历在指定时间范围内的事件。
 *
 * - wecom（企业微信）：服务端 REPORT calendar-query 始终返回空 207、fetchCalendarObjects 404，
 *   直接跳过无效探测，走 PROPFIND + ETag 本地增量缓存（未变更的日程 0 次 GET）。
 * - 标准 CalDAV 服务：优先走带 time-range 的 REPORT calendar-query；
 *   返回 207 且为合法 multistatus 时直接采信（含仅返 href 时的精准 GET）；
 *   仅在 REPORT 不可用时降级到 PROPFIND + ETag 增量缓存 / fetchCalendarObjects。
 */
async function fetchEventsForCalendar(
  session: CalendarSession,
  calendarId: string,
  startDate: Date,
  endDate: Date,
  authHeader: string,
  limit: number,
  forceRefresh = false
): Promise<CalendarEvent[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const calendarObjects: any[] = []
  const davCalendar = getDAVCalendar(session.accountId, calendarId)
  const calendarObj = davCalendar || { url: calendarId }
  const isWecom = session.provider === 'wecom'

  // 格式化为 CalDAV time-range 格式 (YYYYMMDDTHHMMSSZ)
  const formatTimeRange = (date: Date) => {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  }

  // 前台默认走纯本地缓存秒出（苹果系统日历模式）：只要本地已有该日历的同步缓存且未要求强制刷新，0 网络请求直接返回
  if (!forceRefresh && getCalendarSyncMeta(session.accountId, calendarId) !== null) {
    const cacheRes = await syncCalendarViaPropfindCache(session.accountId, calendarId, authHeader, {
      cacheOnly: true
    })
    calendarObjects.push(...cacheRes.objects)
    const cachedEvents: CalendarEvent[] = []
    const sTime = startDate.getTime()
    const eTime = endDate.getTime()
    for (const obj of calendarObjects) {
      if (!obj.data) continue
      const expanded = expandICalEventsInRange(obj.data, sTime, eTime, obj.url, obj.etag, limit)
      cachedEvents.push(...expanded)
    }
    cachedEvents.sort((a, b) => a.start.getTime() - b.start.getTime())
    return cachedEvents.length > limit ? cachedEvents.slice(0, limit) : cachedEvents
  }

  // 方法1（标准 CalDAV 首选）：使用带时间过滤的 REPORT calendar-query
  let reportSucceeded = false
  const reportHrefOnlyUrls: string[] = []
  if (!isWecom) {
    const tReportStart = Date.now()
    let reportStatus = 0
    try {
      const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${formatTimeRange(startDate)}" end="${formatTimeRange(endDate)}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

      const reportResponse = await fetch(calendarId, {
        method: 'REPORT',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/xml; charset=utf-8',
          'Depth': '1'
        },
        body: reportBody,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })

      reportStatus = reportResponse.status
      const reportText = await reportResponse.text()
      const hasMultistatus = /multistatus/i.test(reportText)

      if (reportResponse.status === 207 && hasMultistatus) {
        reportSucceeded = true
        const calDataRegex = /<[^>]*calendar-data[^>]*>([\s\S]*?)<\/[^>]*calendar-data>/gi

        for (const match of reportText.matchAll(calDataRegex)) {
          let data = (match[1] || '').trim()
          // 处理 CDATA
          if (data.startsWith('<![CDATA[')) {
            data = data.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim()
          }
          // 解码 XML 实体
          data = data
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")

          if (data.includes('VEVENT')) {
            calendarObjects.push({
              url: calendarId,
              data: data
            })
          }
        }

        // 部分服务端 REPORT 只返 href 不内联 calendar-data：只按返回的 href 精准 GET
        if (calendarObjects.length === 0) {
          const normalizedCal = calendarId.replace(/\/$/, '')
          const hrefMatches = reportText.match(/<[^>]*href[^>]*>([^<]+)<\/[^>]*href>/gi) || []
          for (const m of hrefMatches) {
            const href = m.replace(/<[^>]+>/g, '').trim()
            if (!href || href.endsWith('/calendar/')) continue
            const fullUrl = href.startsWith('http') ? href : new URL(href, calendarId).href
            if (fullUrl === calendarId || fullUrl.replace(/\/$/, '') === normalizedCal) continue
            if (href.includes('.ics') || href.match(/\/[A-Za-z0-9_-]{10,}\/?$/)) {
              reportHrefOnlyUrls.push(fullUrl)
            }
          }
        }
      }

      log.info(
        `[calendar_list] REPORT ${extractCalendarName(calendarId)}: status=${reportStatus}, multistatus=${hasMultistatus}, ` +
        `calData=${calendarObjects.length}, hrefOnly=${reportHrefOnlyUrls.length}, cost=${Date.now() - tReportStart}ms`
      )
    } catch (err) {
      log.info(
        `[calendar_list] REPORT ${extractCalendarName(calendarId)} failed (${Date.now() - tReportStart}ms): ${err instanceof Error ? err.message : String(err)}`
      )
    }

    // 如果 REPORT 返回了匹配的 href 但没内联 calendar-data，仅拉取这几个精准 URL
    if (reportHrefOnlyUrls.length > 0) {
      const tGetStart = Date.now()
      const fetched = await Promise.all(
        reportHrefOnlyUrls.slice(0, 200).map(async (eventUrl) => {
          try {
            const response = await fetch(eventUrl, {
              method: 'GET',
              headers: { 'Authorization': authHeader },
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
            })
            if (response.ok) {
              const data = await response.text()
              if (data.includes('VEVENT')) {
                return { url: eventUrl, etag: response.headers.get('etag') || undefined, data }
              }
            }
            return null
          } catch {
            return null
          }
        })
      )
      for (const item of fetched) {
        if (item) calendarObjects.push(item)
      }
      log.info(`[calendar_list] REPORT-href GET ${extractCalendarName(calendarId)}: urls=${reportHrefOnlyUrls.length}, got=${calendarObjects.length}, cost=${Date.now() - tGetStart}ms`)
    }
  }

  // 方法2（wecom 直通 / 标准 CalDAV REPORT 不可用降级）：网络同步（getctag + PROPFIND/ETag）
  if (!reportSucceeded) {
    const syncRes = await syncCalendarViaPropfindCache(session.accountId, calendarId, authHeader, {
      forceRefresh
    })
    calendarObjects.push(...syncRes.objects)

    // 方法3：仅针对非 wecom 且 PROPFIND 失败时兜底尝试 tsdav.fetchCalendarObjects
    if (!isWecom && !syncRes.ok && calendarObjects.length === 0 && session.client) {
      try {
        const fetchedObjects = await session.client.fetchCalendarObjects({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          calendar: calendarObj as any
        })

        for (const obj of fetchedObjects) {
          if (obj.data && typeof obj.data === 'string') {
            calendarObjects.push(obj)
          }
        }
      } catch {
        // fetchCalendarObjects 失败
      }
    }
  }

  const events: CalendarEvent[] = []
  const startTime = startDate.getTime()
  const endTime = endDate.getTime()

  for (const obj of calendarObjects) {
    if (!obj.data) continue
    const expanded = expandICalEventsInRange(obj.data, startTime, endTime, obj.url, obj.etag, limit)
    events.push(...expanded)
  }

  events.sort((a, b) => a.start.getTime() - b.start.getTime())
  return events.length > limit ? events.slice(0, limit) : events
}

function formatCacheSyncedHint(accountId: string): string {
  const syncedAt = getAccountLastSyncedAt(accountId)
  if (!syncedAt) return ''
  const diffMin = Math.floor((Date.now() - syncedAt) / 60000)
  if (diffMin < 1) return `\n\n> ${t('calendar.cache_synced_just_now')}`
  if (diffMin < 60) return `\n\n> ${t('calendar.cache_synced_minutes_ago', { n: diffMin })}`
  return `\n\n> ${t('calendar.cache_synced_hours_ago', { n: Math.floor(diffMin / 60) })}`
}

/** 写操作（创建/修改/删除）成功后异步刷新该日历缓存，确保后续秒查立刻看到最新变更 */
export async function refreshCalendarCacheAfterWrite(session: CalendarSession, calendarId: string): Promise<void> {
  try {
    const credential = await getCalendarCredential(session.accountId)
    if (!credential) return
    const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`
    await syncCalendarViaPropfindCache(session.accountId, calendarId, authHeader, { forceRefresh: true })
    emitCalendarDataChanged()
  } catch {
    // 后台刷新失败不影响写操作结果
  }
}

/**
 * 多账户聚合列出日历或日程（未指定 account_id 且查全部日历时使用）
 */
async function calendarListAllAccounts(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const startDateStr = typeof args.start_date === 'string' ? args.start_date.trim() : undefined
  const endDateStr = typeof args.end_date === 'string' ? args.end_date.trim() : undefined
  const forceRefresh = args.force_refresh === true
  const limit = Math.min(Math.max((args.limit as number) || 50, 1), 200)
  const rawCalendarId = typeof args.calendar_id === 'string' ? args.calendar_id.trim() : undefined
  const hasDateFilter = Boolean(startDateStr || endDateStr)

  const accounts = getCalendarAccounts()
  if (accounts.length === 0) {
    return { success: false, output: '', error: t('calendar.no_accounts_configured') }
  }

  // 模式 1：列出所有账户下的全部日历
  if (!rawCalendarId && !hasDateFilter) {
    const uiSections: string[] = []
    const aiSections: string[] = []
    const errors: string[] = []

    for (const account of accounts) {
      const ensured = await ensureConnected(account.id, { requireClient: false })
      if (!ensured.ok) {
        errors.push(`${account.name}: ${ensured.result.error || t('calendar.connect_failed')}`)
        continue
      }
      try {
        const calendars = await ensureSessionCalendars(ensured.session)
        const uiLines = calendars.map((cal, idx) => {
          const readonly = cal.readonly ? ' (只读)' : ''
          const color = cal.color ? ` ${cal.color}` : ''
          return `${idx + 1}. **${cal.name}**${readonly}${color}`
        })
        uiSections.push(`### ${account.name} (${account.username})\n${uiLines.join('\n') || '- (无日历)'}`)

        const aiLines = calendars.map((cal, idx) =>
          `${idx + 1}. ${cal.name} → ID: ${cal.id} (account_id: ${account.id})`
        )
        aiSections.push(`### ${account.name} (account_id: ${account.id}, ${account.username})\n${aiLines.join('\n') || '(无日历)'}`)
      } catch (err) {
        errors.push(`${account.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (aiSections.length === 0 && errors.length > 0) {
      return { success: false, output: '', error: errors.join('；') }
    }

    const errBlock = errors.length > 0 ? `\n\n⚠️ 部分账户获取失败：\n${errors.map(e => `- ${e}`).join('\n')}` : ''
    const output = `## ${t('calendar.calendar_list')}\n\n${uiSections.join('\n\n')}${errBlock}`
    const aiOutput = `${aiSections.join('\n\n')}${errBlock}`

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_list',
      toolResult: aiOutput
    })
    return { success: true, output: aiOutput }
  }

  // 模式 2：并行聚合所有账户下全部日历在日期范围内的日程
  const startDate = startDateStr ? new Date(startDateStr) : new Date()
  const endDate = endDateStr
    ? new Date(endDateStr)
    : new Date(startDate.getTime() + 7 * 24 * 60 * 60 * 1000)
  startDate.setHours(0, 0, 0, 0)
  endDate.setHours(23, 59, 59, 999)

  type MultiAccountEvent = {
    event: CalendarEvent
    calendarName: string
    calendarId: string
    accountName: string
    accountId: string
  }

  const errors: string[] = []
  const perAccountResults = await Promise.all(
    accounts.map(async (account) => {
      const ensured = await ensureConnected(account.id, { requireClient: false })
      if (!ensured.ok) {
        errors.push(`${account.name}: ${ensured.result.error || t('calendar.connect_failed')}`)
        return [] as MultiAccountEvent[]
      }
      const session = ensured.session
      try {
        const calendars = await ensureSessionCalendars(session)
        const credential = await getCalendarCredential(session.accountId)
        if (!credential) {
          errors.push(`${account.name}: ${t('calendar.credential_not_found', { name: account.name })}`)
          return [] as MultiAccountEvent[]
        }
        const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`

        const perCal = await Promise.all(
          calendars.map(async (cal) => {
            try {
              const calEvents = await fetchEventsForCalendar(
                session,
                cal.id,
                startDate,
                endDate,
                authHeader,
                limit,
                forceRefresh
              )
              return calEvents.map(event => ({
                event,
                calendarName: cal.name,
                calendarId: cal.id,
                accountName: account.name,
                accountId: account.id
              }))
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              log.warn(`Failed to fetch events for ${account.name}/${cal.name} (${cal.id}):`, err)
              errors.push(`${account.name}/${cal.name}: ${msg}`)
              return [] as MultiAccountEvent[]
            }
          })
        )
        return perCal.flat()
      } catch (err) {
        errors.push(`${account.name}: ${err instanceof Error ? err.message : String(err)}`)
        return [] as MultiAccountEvent[]
      }
    })
  )

  let collected = perAccountResults.flat()
  collected.sort((a, b) => a.event.start.getTime() - b.event.start.getTime())
  if (collected.length > limit) {
    collected = collected.slice(0, limit)
  }

  const errBlock = errors.length > 0 ? `\n\n⚠️ 部分账户同步失败：${errors.join('；')}` : ''

  if (collected.length === 0) {
    if (errors.length === accounts.length) {
      return { success: false, output: '', error: errors.join('；') }
    }
    const output = t('calendar.no_events', {
      start: formatDate(startDate),
      end: formatDate(endDate)
    }) + errBlock

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_list',
      toolResult: output
    })
    return { success: true, output }
  }

  const startTime = startDate.getTime()
  const eventList = collected.map(({ event, calendarName, calendarId: evCalId, accountName, accountId }) => {
    const timeStr = event.allDay
      ? `📅 ${formatDate(event.start)}（全天）`
      : `🕐 ${formatDateTime(event.start)} - ${formatTime(event.end)}`
    const location = event.location ? `\n  📍 ${event.location}` : ''
    const recur = event.recurrence ? `\n  🔁 ${formatRecurrenceLabel(event.recurrence)}` : ''
    const first = event.recurrence && event.start.getTime() < startTime
      ? `\n  ${t('calendar.recurrence_first')}`
      : ''
    const calLine = `\n  📆 ${t('calendar.calendar_label')}: ${accountName} / ${calendarName} (\`${evCalId}\`, account_id: \`${accountId}\`)`
    return `- **${event.title}**\n  ${timeStr}${location}${recur}${first}${calLine}\n  ID: \`${event.uid}\``
  })

  const output = `## ${t('calendar.event_list')} (${formatDate(startDate)} ~ ${formatDate(endDate)})\n\n${t('calendar.total_events', { count: collected.length })}\n\n${eventList.join('\n\n')}${errBlock}`
  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'calendar_list',
    toolResult: truncateOutput(output, 800)
  })
  return { success: true, output }
}

/**
 * 列出日历或日程
 */
async function calendarList(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const rawCalendarId = typeof args.calendar_id === 'string' ? args.calendar_id.trim() : undefined
  const calendarId = rawCalendarId || undefined
  const startDateStr = typeof args.start_date === 'string' ? args.start_date.trim() : undefined
  const endDateStr = typeof args.end_date === 'string' ? args.end_date.trim() : undefined
  const forceRefresh = args.force_refresh === true
  const limit = Math.min(Math.max((args.limit as number) || 50, 1), 200)

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.connected) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    const hasDateFilter = Boolean(startDateStr || endDateStr)
    const isAllCalendars = calendarId === 'all' || (!calendarId && hasDateFilter)

    if (!calendarId && !hasDateFilter) {
      // 列出所有日历
      const calendars = await ensureSessionCalendars(session)

      const calendarList = calendars.map((cal, index) => {
        const readonly = cal.readonly ? ' (只读)' : ''
        const color = cal.color ? ` ${cal.color}` : ''
        return `${index + 1}. **${cal.name}**${readonly}${color}`
      })

      // 简洁输出给用户看，完整 ID 映射在 toolResult 中给 AI 用
      const output = `## ${t('calendar.calendar_list')}\n\n${calendarList.join('\n')}`

      // 给 AI 的完整信息（包含 ID 映射）
      const aiOutput = calendars.map((cal, index) =>
        `${index + 1}. ${cal.name} → ID: ${cal.id}`
      ).join('\n')
      executor.addStep({
        type: 'tool_result',
        content: output,
        toolName: 'calendar_list',
        toolResult: aiOutput  // AI 需要完整 ID 来后续调用
      })

      return { success: true, output: aiOutput }
    }

    // 列出指定日历或全部日历的日程
    const startDate = startDateStr
      ? new Date(startDateStr)
      : new Date()
    const endDate = endDateStr
      ? new Date(endDateStr)
      : new Date(startDate.getTime() + 7 * 24 * 60 * 60 * 1000)

    // 设置时间边界
    startDate.setHours(0, 0, 0, 0)
    endDate.setHours(23, 59, 59, 999)

    // 获取认证凭据
    const credential = await getCalendarCredential(session.accountId)
    const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`

    type EventWithCalendar = { event: CalendarEvent; calendarName?: string; calendarId: string }
    let collected: EventWithCalendar[] = []
    let multiCalendarMode = false

    if (isAllCalendars) {
      const calendars = await ensureSessionCalendars(session)
      multiCalendarMode = calendars.length > 1
      const perCalendarResults = await Promise.all(
        calendars.map(async (cal) => {
          try {
            const calEvents = await fetchEventsForCalendar(
              session,
              cal.id,
              startDate,
              endDate,
              authHeader,
              limit,
              forceRefresh
            )
            return calEvents.map(event => ({
              event,
              calendarName: cal.name,
              calendarId: cal.id
            }))
          } catch (err) {
            log.warn(`Failed to fetch events for calendar "${cal.name}" (${cal.id}):`, err)
            return [] as EventWithCalendar[]
          }
        })
      )
      collected = perCalendarResults.flat()
    } else {
      const singleEvents = await fetchEventsForCalendar(
        session,
        calendarId!,
        startDate,
        endDate,
        authHeader,
        limit,
        forceRefresh
      )
      collected = singleEvents.map(event => ({ event, calendarId: calendarId! }))
    }

    // 按开始时间排序并按 limit 截断
    collected.sort((a, b) => a.event.start.getTime() - b.event.start.getTime())
    if (collected.length > limit) {
      collected = collected.slice(0, limit)
    }

    const startTime = startDate.getTime()

    const syncHint = formatCacheSyncedHint(session.accountId)

    if (collected.length === 0) {
      const output = t('calendar.no_events', {
        start: formatDate(startDate),
        end: formatDate(endDate)
      }) + syncHint

      executor.addStep({
        type: 'tool_result',
        content: output,
        toolName: 'calendar_list',
        toolResult: output
      })
      return { success: true, output }
    }

    const eventList = collected.map(({ event, calendarName, calendarId: evCalId }) => {
      const timeStr = event.allDay
        ? `📅 ${formatDate(event.start)}（全天）`
        : `🕐 ${formatDateTime(event.start)} - ${formatTime(event.end)}`
      const location = event.location ? `\n  📍 ${event.location}` : ''
      const recur = event.recurrence ? `\n  🔁 ${formatRecurrenceLabel(event.recurrence)}` : ''
      const first = event.recurrence && event.start.getTime() < startTime
        ? `\n  ${t('calendar.recurrence_first')}`
        : ''
      const calLine = multiCalendarMode && calendarName
        ? `\n  📆 ${t('calendar.calendar_label')}: ${calendarName} (\`${evCalId}\`)`
        : ''
      return `- **${event.title}**\n  ${timeStr}${location}${recur}${first}${calLine}\n  ID: \`${event.uid}\``
    })

    const output = `## ${t('calendar.event_list')} (${formatDate(startDate)} ~ ${formatDate(endDate)})\n\n${t('calendar.total_events', { count: collected.length })}\n\n${eventList.join('\n\n')}${syncHint}`
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_list',
      toolResult: truncateOutput(output, 800)
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.list_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 创建日程
 */
async function calendarCreate(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const title = args.title as string
  const startStr = args.start as string
  const endStr = args.end as string | undefined
  const allDay = args.all_day as boolean | undefined
  const location = args.location as string | undefined
  const description = args.description as string | undefined
  const reminderMinutes = args.reminder_minutes as number | undefined

  if (!calendarId || !title || !startStr) {
    return { success: false, output: '', error: t('calendar.params_required') }
  }

  const recurrenceRead = readRecurrencePatch(args, 'create')
  if (!recurrenceRead.ok) {
    return { success: false, output: '', error: recurrenceReadError(recurrenceRead.error) }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  // 解析时间
  const allDayFlag = Boolean(allDay)
  const startDate = parseUserDateTime(startStr, allDayFlag)
  if (!startDate) {
    return { success: false, output: '', error: t('calendar.invalid_time', { value: startStr }) }
  }
  const endInput = endStr ? parseUserDateTime(endStr, allDayFlag) : null
  if (endStr && !endInput) {
    return { success: false, output: '', error: t('calendar.invalid_time', { value: endStr }) }
  }
  // 没给结束时：全天按一天，定时按一小时
  const rawEnd = endInput ?? (allDayFlag ? startDate : new Date(startDate.getTime() + 60 * 60 * 1000))
  const endDate = resolveEnd(startDate, rawEnd, allDayFlag)
  if (!endDate) {
    return { success: false, output: '', error: t('calendar.end_before_start') }
  }

  if (recurrenceRead.patch?.until && !untilOnOrAfterStart(recurrenceRead.patch.until, startDate, allDayFlag)) {
    return { success: false, output: '', error: t('calendar.recurrence_until_before_start') }
  }
  const rrule = mergeRRule(undefined, recurrenceRead.patch, allDayFlag)

  // 构建确认信息
  let confirmInfo = `${t('calendar.create_confirm')}\n\n`
  confirmInfo += `**${t('calendar.title')}**: ${title}\n`
  confirmInfo += `**${t('calendar.time')}**: ${formatDateTime(startDate)} - ${formatDateTime(endDate)}\n`
  if (allDayFlag) confirmInfo += `**${t('calendar.all_day')}**: ${t('misc.yes')}\n`
  if (location) confirmInfo += `**${t('calendar.location')}**: ${location}\n`
  if (reminderMinutes) confirmInfo += `**${t('calendar.reminder')}**: ${t('calendar.reminder_minutes', { minutes: reminderMinutes })}\n`
  if (rrule) {
    confirmInfo += `**${t('calendar.recurrence')}**: ${formatRecurrenceLabel(rrule)}\n`
  }

  // 显示创建信息
  executor.addStep({
    type: 'tool_call',
    content: confirmInfo,
    toolName: 'calendar_create',
    toolArgs: { title, start: startStr, location },
    riskLevel: 'moderate'
  })

  if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'calendar_create',
      { title, start: startStr },
      'moderate'
    )

    if (!approved) {
      return { success: false, output: '', error: t('calendar.user_rejected') }
    }
  }

  try {
    // 生成唯一 UID
    const uid = generateUID()
    
    // 构建 iCalendar 数据
    const icalData = buildICalEvent({
      uid,
      title,
      start: startDate,
      end: endDate,
      allDay: allDayFlag,
      location,
      description,
      reminderMinutes,
      rrule
    })

    // 创建事件。tsdav 只返回 Response、不校验 ok，服务端拒绝时不会抛异常
    const response = await session.client.createCalendarObject({
      calendar: { url: calendarId },
      filename: `${uid}.ics`,
      iCalString: icalData
    })

    if (!response.ok) {
      return {
        success: false,
        output: '',
        error: await describeWriteFailure('create', response.status, undefined, calendarId, session)
      }
    }

    // 回读核验：读不到、或标题与开始时间对不上，都不能报「已创建」
    const verified = await verifyEventWritten(
      calendarId,
      uid,
      {
        allDay: allDayFlag,
        title,
        start: startDate,
        end: endDate,
        location: location || undefined,
        description: description || undefined,
        recurrence: rrule
      },
      session,
      'create'
    )
    if (!verified.ok) {
      return { success: false, output: '', error: verified.error }
    }

    refreshCalendarCacheAfterWrite(session, calendarId)
    const output = withNote(t('calendar.created', { title }), verified.note)
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_create',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 更新日程
 */
async function calendarUpdate(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const eventId = args.event_id as string
  const title = args.title as string | undefined
  const startStr = args.start as string | undefined
  const endStr = args.end as string | undefined
  const location = args.location as string | undefined
  const description = args.description as string | undefined

  if (!calendarId || !eventId) {
    return { success: false, output: '', error: t('calendar.event_id_required') }
  }

  const recurrenceRead = readRecurrencePatch(args, 'update')
  if (!recurrenceRead.ok) {
    return { success: false, output: '', error: recurrenceReadError(recurrenceRead.error) }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    // 通过 UID 直接获取事件（比获取所有事件要高效）
    const eventObj = await fetchEventByUid(calendarId, eventId, session)
    
    if (!eventObj) {
      return { success: false, output: '', error: t('calendar.event_not_found', { id: eventId }) }
    }

    const originalEvent = parseICalEvent(eventObj.data, eventObj.url, eventObj.etag)
    if (!originalEvent) {
      return { success: false, output: '', error: t('calendar.event_parse_failed') }
    }

    const allDayFlag = originalEvent.allDay || false
    const startInput = startStr ? parseUserDateTime(startStr, allDayFlag) : null
    if (startStr && !startInput) {
      return { success: false, output: '', error: t('calendar.invalid_time', { value: startStr }) }
    }
    const endInput = endStr ? parseUserDateTime(endStr, allDayFlag) : null
    if (endStr && !endInput) {
      return { success: false, output: '', error: t('calendar.invalid_time', { value: endStr }) }
    }
    const nextStart = startInput ?? originalEvent.start
    if (recurrenceRead.patch?.until && !untilOnOrAfterStart(recurrenceRead.patch.until, nextStart, allDayFlag)) {
      return { success: false, output: '', error: t('calendar.recurrence_until_before_start') }
    }
    const mergedRRule = mergeRRule(originalEvent.recurrence, recurrenceRead.patch, allDayFlag)
    const setsBound = recurrenceRead.patch?.until != null
      || (typeof recurrenceRead.patch?.count === 'number' && recurrenceRead.patch.count > 0)
    // 认不出原来的频率时不要把整条重复写丢；让调用方带上频率再改
    if (recurrenceRead.patch && !mergedRRule && (setsBound || originalEvent.recurrence)) {
      return { success: false, output: '', error: t('calendar.recurrence_freq_required') }
    }
    const nextRRule = recurrenceRead.patch ? mergedRRule : originalEvent.recurrence

    // 构建确认信息
    const changes: string[] = []
    const momentDiffers = (next: Date, prev: Date) =>
      allDayFlag ? !isSameLocalDay(next, prev) : next.getTime() !== prev.getTime()
    const titleChanged = Boolean(title) && title !== originalEvent.title
    const startChanged = startInput != null && momentDiffers(startInput, originalEvent.start)

    // 只改了开始时间：会议时长不变，结束时间跟着后移
    let nextEnd = endInput ?? originalEvent.end
    if (startChanged && !endInput) {
      nextEnd = shiftEnd(originalEvent.start, originalEvent.end, nextStart, allDayFlag)
    }
    if (startChanged || endInput) {
      const resolved = resolveEnd(nextStart, nextEnd, allDayFlag)
      if (!resolved) {
        return { success: false, output: '', error: t('calendar.end_before_start') }
      }
      nextEnd = resolved
    }
    const endChanged = (startChanged || endInput != null) && momentDiffers(nextEnd, originalEvent.end)

    const locationChanged = location !== undefined && (location || '') !== (originalEvent.location || '')
    const descriptionChanged = description !== undefined && description !== (originalEvent.description || '')
    if (titleChanged) changes.push(`${t('calendar.title')}: ${originalEvent.title} → ${title}`)
    if (startChanged) changes.push(`${t('calendar.start')}: ${formatDateTime(originalEvent.start)} → ${formatDateTime(nextStart)}`)
    if (endChanged) changes.push(`${t('calendar.end')}: ${formatDateTime(originalEvent.end)} → ${formatDateTime(nextEnd)}`)
    if (locationChanged) changes.push(`${t('calendar.location')}: ${originalEvent.location || '(无)'} → ${location || '(无)'}`)
    if (descriptionChanged) changes.push(`${t('calendar.description')}: ${originalEvent.description || '(无)'} → ${description || '(无)'}`)
    const recurrenceChanged = (nextRRule ?? '') !== (originalEvent.recurrence ?? '')
    if (recurrenceChanged) {
      const before = originalEvent.recurrence
        ? formatRecurrenceLabel(originalEvent.recurrence)
        : t('calendar.recurrence_none')
      const after = nextRRule
        ? formatRecurrenceLabel(nextRRule)
        : t('calendar.recurrence_none')
      changes.push(`${t('calendar.recurrence')}: ${before} → ${after}`)
    }

    if (changes.length === 0) {
      return { success: false, output: '', error: t('calendar.no_changes') }
    }

    // 他人发起的会议多半改不动，提前把这一点摆出来，别等写完才失败
    if (organizerIsOther(originalEvent.organizer, session.username)) {
      changes.push(t('calendar.organizer_warning', { organizer: originalEvent.organizer || '' }))
    }

    let confirmInfo = `${t('calendar.update_confirm')}\n\n`
    confirmInfo += `**${t('calendar.event')}**: ${originalEvent.title}\n\n`
    confirmInfo += `**${t('calendar.changes')}**:\n${changes.map(c => `- ${c}`).join('\n')}`

    // 显示修改信息
    executor.addStep({
      type: 'tool_call',
      content: confirmInfo,
      toolName: 'calendar_update',
      toolArgs: { event_id: eventId, changes },
      riskLevel: 'moderate'
    })

    if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
      const approved = await executor.waitForConfirmation(
        toolCallId,
        'calendar_update',
        { event_id: eventId },
        'moderate'
      )

      if (!approved) {
        return { success: false, output: '', error: t('calendar.user_rejected') }
      }
    }

    // 只在原始数据上改这次要变的项，保留发起人、参会人等其余内容，
    // 不能用 buildICalEvent 重建——那样会把他人的会议邀请抹成孤立事件。
    // 没变的项不传：只改标题时，开始、结束时间不会被重写成别的写法
    const changed = {
      title: titleChanged ? title : undefined,
      start: startChanged ? nextStart : undefined,
      end: endChanged ? nextEnd : undefined,
      location: locationChanged ? (location ?? '') : undefined,
      description: descriptionChanged ? (description ?? '') : undefined,
      rrule: recurrenceChanged ? (nextRRule ?? '') : undefined
    }
    const icalData = patchICalEvent(eventObj.data, { ...changed, allDay: allDayFlag })

    // 更新事件。必须检查响应状态码：tsdav 只返回 Response、不校验 ok，
    // 服务端回 403（无编辑权限）或 412（版本冲突）时不会抛异常
    const response = await session.client.updateCalendarObject({
      calendarObject: {
        url: eventObj.url,
        etag: eventObj.etag,
        data: icalData
      }
    })

    if (!response.ok) {
      return {
        success: false,
        output: '',
        error: await describeWriteFailure('update', response.status, originalEvent.organizer, eventObj.url, session)
      }
    }

    // 回读核验：拿到 2xx 不等于内容真的落盘，读回来对一次再报成功
    const verified = await verifyEventWritten(
      calendarId,
      eventId,
      {
        allDay: allDayFlag,
        title: changed.title,
        start: changed.start,
        end: changed.end,
        location: changed.location,
        description: changed.description,
        recurrence: changed.rrule
      },
      session,
      'update'
    )
    if (!verified.ok) {
      return { success: false, output: '', error: verified.error }
    }

    refreshCalendarCacheAfterWrite(session, calendarId)
    const output = withNote(t('calendar.updated', { title: title || originalEvent.title }), verified.note)
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_update',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.update_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 删除日程
 */
async function calendarDelete(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const eventIds = args.event_ids as string[]

  if (!calendarId || !eventIds || eventIds.length === 0) {
    return { success: false, output: '', error: t('calendar.event_ids_required') }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    // 通过 UID 直接获取要删除的事件（比获取所有事件要高效）
    const eventsToDelete: Array<{ id: string; url: string; etag?: string; title: string; organizer?: string }> = []
    
    for (const eventId of eventIds) {
      const eventObj = await fetchEventByUid(calendarId, eventId, session)
      if (eventObj) {
        const event = parseICalEvent(eventObj.data, eventObj.url, eventObj.etag)
        if (event) {
          eventsToDelete.push({
            id: eventId,
            url: eventObj.url,
            etag: eventObj.etag,
            title: event.title,
            organizer: event.organizer
          })
        }
      }
    }

    if (eventsToDelete.length === 0) {
      return { success: false, output: '', error: t('calendar.events_not_found') }
    }

    // 构建确认信息
    let confirmInfo = `${t('calendar.delete_confirm')}\n\n`
    confirmInfo += `**${t('calendar.events_to_delete')}** (${eventsToDelete.length}):\n`
    confirmInfo += eventsToDelete.map(e => `- ${e.title}`).join('\n')

    // 显示删除信息
    executor.addStep({
      type: 'tool_call',
      content: confirmInfo,
      toolName: 'calendar_delete',
      toolArgs: { count: eventsToDelete.length },
      riskLevel: 'moderate'
    })

    if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
      const approved = await executor.waitForConfirmation(
        toolCallId,
        'calendar_delete',
        { count: eventsToDelete.length },
        'moderate'
      )

      if (!approved) {
        return { success: false, output: '', error: t('calendar.user_rejected') }
      }
    }

    // 删除事件。tsdav 只返回 Response、不校验 ok，无权删除时也不会抛错，
    // 所以这里必须自己看状态码，再读回确认日程真的没了，失败的如实列出
    const deletedTitles: string[] = []
    const failures: string[] = []
    for (const event of eventsToDelete) {
      try {
        const response = await session.client.deleteCalendarObject({
          calendarObject: {
            url: event.url,
            etag: event.etag
          }
        })
        if (!response.ok) {
          failures.push(`${event.title}：${await describeWriteFailure('delete', response.status, event.organizer, event.url, session)}`)
          continue
        }
        const notDeleted = deleteFailureMessage(await verifyResourceDeleted(event.url, session))
        if (notDeleted) {
          failures.push(`${event.title}：${notDeleted}`)
          continue
        }
        deletedTitles.push(event.title)
      } catch (e) {
        log.error(`Failed to delete event: ${event.title}`, e)
        failures.push(`${event.title}：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // 只要有没删掉的，整体不报成功；已删掉的与没删掉的分别列出，免得被误以为全没动
    if (failures.length > 0) {
      return {
        success: false,
        output: '',
        error: deletedTitles.length === 0
          ? failures.join('；')
          : t('calendar.deleted_with_failures', {
            count: deletedTitles.length,
            deleted: deletedTitles.join('、'),
            failures: failures.join('；')
          })
      }
    }

    refreshCalendarCacheAfterWrite(session, calendarId)
    const output = t('calendar.deleted', { count: deletedTitles.length })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_delete',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.delete_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

// ============ 待办事项功能 ============

/**
 * 列出待办事项
 */
async function todoList(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const statusFilter = args.status as string | undefined
  const limit = Math.min(Math.max((args.limit as number) || 50, 1), 200)

  if (!calendarId) {
    return { success: false, output: '', error: t('calendar.todo_calendar_id_required') }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    // 获取认证凭据
    const credential = await getCalendarCredential(session.accountId)
    const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, prefer-const
    let calendarObjects: any[] = []

    // 方法1：使用 REPORT calendar-query 查询 VTODO
    try {
      // 构建状态过滤条件
      let compFilter = '<C:comp-filter name="VTODO"'
      if (statusFilter && statusFilter !== 'all') {
        const statusMap: Record<string, string> = {
          'needs-action': 'NEEDS-ACTION',
          'in-process': 'IN-PROCESS',
          'completed': 'COMPLETED',
          'cancelled': 'CANCELLED'
        }
        const icalStatus = statusMap[statusFilter]
        if (icalStatus) {
          compFilter += `>
            <C:prop-filter name="STATUS">
              <C:text-match collation="i;ascii-casemap">${icalStatus}</C:text-match>
            </C:prop-filter>
          </C:comp-filter>`
        } else {
          compFilter += '/>'
        }
      } else if (!statusFilter) {
        // 默认不返回已完成和已取消的
        compFilter += '/>'
      } else {
        compFilter += '/>'
      }

      const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      ${compFilter}
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

      const reportResponse = await fetch(calendarId, {
        method: 'REPORT',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/xml; charset=utf-8',
          'Depth': '1'
        },
        body: reportBody
      })

      const reportText = await reportResponse.text()

      if (reportResponse.status === 207) {
        const calDataMatches = reportText.match(/<[^>]*calendar-data[^>]*>([\s\S]*?)<\/[^>]*calendar-data>/gi) || []

        for (const match of calDataMatches) {
          let data = match.replace(/<[^>]+>/g, '').trim()
          if (data.startsWith('<![CDATA[')) {
            data = data.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '')
          }
          data = data.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

          if (data.includes('VTODO')) {
            calendarObjects.push({
              url: calendarId,
              data: data
            })
          }
        }
      }
    } catch {
      // REPORT 失败，将尝试备选方法
    }

    // 方法2：如果 REPORT 没有返回数据，使用 PROPFIND + GET
    if (calendarObjects.length === 0) {
      // eslint-disable-next-line prefer-const
      let todoUrls: string[] = []
      try {
        const propfindBody = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <D:getcontenttype/>
  </D:prop>
</D:propfind>`

        const propfindResponse = await fetch(calendarId, {
          method: 'PROPFIND',
          headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/xml; charset=utf-8',
            'Depth': '1'
          },
          body: propfindBody
        })

        const responseText = await propfindResponse.text()
        const hrefMatches = responseText.match(/<[^>]*href[^>]*>([^<]+)<\/[^>]*href>/gi) || []

        for (const match of hrefMatches) {
          const hrefContent = match.replace(/<[^>]+>/g, '').trim()
          if (hrefContent === calendarId ||
              hrefContent === calendarId.replace(/\/$/, '') ||
              !hrefContent) {
            continue
          }
          if (hrefContent.includes('.ics') || hrefContent.match(/\/[A-Za-z0-9_-]{10,}\/?$/)) {
            const fullUrl = hrefContent.startsWith('http') ? hrefContent : new URL(hrefContent, calendarId).href
            todoUrls.push(fullUrl)
          }
        }
      } catch {
        // PROPFIND 失败
      }

      // 并行获取，筛选包含 VTODO 的
      if (todoUrls.length > 0) {
        const fetchLimit = Math.min(todoUrls.length, 200)
        const urlsToFetch = todoUrls.slice(0, fetchLimit)

        const BATCH_SIZE = 20
        for (let i = 0; i < urlsToFetch.length; i += BATCH_SIZE) {
          const batch = urlsToFetch.slice(i, i + BATCH_SIZE)
          const batchPromises = batch.map(async (todoUrl) => {
            try {
              const response = await fetch(todoUrl, {
                method: 'GET',
                headers: { 'Authorization': authHeader }
              })
              if (response.ok) {
                const data = await response.text()
                if (data.includes('VTODO')) {
                  return {
                    url: todoUrl,
                    etag: response.headers.get('etag') || undefined,
                    data
                  }
                }
              }
              return null
            } catch {
              return null
            }
          })

          const batchResults = await Promise.all(batchPromises)
          for (const result of batchResults) {
            if (result) calendarObjects.push(result)
          }
        }
      }
    }

    // 解析待办事项
    const todos: CalendarTodo[] = []
    for (const obj of calendarObjects) {
      if (!obj.data) continue
      const todo = parseICalTodo(obj.data, obj.url, obj.etag)
      if (todo) {
        // 默认过滤：不返回已完成/已取消的（除非明确请求）
        if (!statusFilter) {
          if (todo.status === 'completed' || todo.status === 'cancelled') continue
        } else if (statusFilter !== 'all') {
          if (todo.status !== statusFilter) continue
        }
        todos.push(todo)
        if (todos.length >= limit) break
      }
    }

    // 按优先级排序（高优先级在前），优先级相同则按截止日期排序
    todos.sort((a, b) => {
      const pa = a.priority || 0
      const pb = b.priority || 0
      if (pa !== pb) {
        // 有优先级的排在无优先级前面，优先级数值小的更高
        if (pa === 0) return 1
        if (pb === 0) return -1
        return pa - pb
      }
      // 有截止日期的排在前面
      if (a.due && b.due) return a.due.getTime() - b.due.getTime()
      if (a.due) return -1
      if (b.due) return 1
      return 0
    })

    if (todos.length === 0) {
      const output = t('calendar.no_todos')
      executor.addStep({
        type: 'tool_result',
        content: output,
        toolName: 'calendar_todo_list',
        toolResult: output
      })
      return { success: true, output }
    }

    const todoListItems = todos.map(todo => {
      const statusIcon = todo.status === 'completed' ? '✅' :
        todo.status === 'in-process' ? '🔄' :
        todo.status === 'cancelled' ? '❌' : '⬜'
      const priorityStr = todo.priority ? ` ${formatPriority(todo.priority)}` : ''
      const dueStr = todo.due ? `\n  📅 ${t('calendar.todo_due')}: ${formatDateTime(todo.due)}` : ''
      const percentStr = (todo.percentComplete !== undefined && todo.percentComplete > 0) 
        ? `\n  📊 ${todo.percentComplete}%` : ''
      const categoriesStr = todo.categories?.length 
        ? `\n  🏷️ ${todo.categories.join(', ')}` : ''
      return `- ${statusIcon} **${todo.title}**${priorityStr}${dueStr}${percentStr}${categoriesStr}\n  ID: \`${todo.uid}\``
    })

    const filterLabel = statusFilter === 'all' ? t('calendar.todo_all') :
      statusFilter === 'completed' ? t('calendar.todo_status_completed') :
      statusFilter === 'in-process' ? t('calendar.todo_status_in_process') :
      statusFilter === 'cancelled' ? t('calendar.todo_status_cancelled') :
      t('calendar.todo_status_pending')

    const output = `## ${t('calendar.todo_list_title')} (${filterLabel})\n\n${t('calendar.total_todos', { count: todos.length })}\n\n${todoListItems.join('\n\n')}`
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_todo_list',
      toolResult: truncateOutput(output, 800)
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.todo_list_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 创建待办事项
 */
async function todoCreate(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const title = args.title as string
  const dueStr = args.due as string | undefined
  const priority = args.priority as number | undefined
  const description = args.description as string | undefined
  const categories = args.categories as string[] | undefined

  if (!calendarId || !title) {
    return { success: false, output: '', error: t('calendar.todo_params_required') }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  // 构建确认信息
  let confirmInfo = `${t('calendar.todo_create_confirm')}\n\n`
  confirmInfo += `**${t('calendar.title')}**: ${title}\n`
  if (dueStr) confirmInfo += `**${t('calendar.todo_due')}**: ${dueStr}\n`
  if (priority) confirmInfo += `**${t('calendar.todo_priority')}**: ${formatPriority(priority)}\n`
  if (description) confirmInfo += `**${t('calendar.todo_description')}**: ${description}\n`
  if (categories?.length) confirmInfo += `**${t('calendar.todo_categories')}**: ${categories.join(', ')}\n`

  executor.addStep({
    type: 'tool_call',
    content: confirmInfo,
    toolName: 'calendar_todo_create',
    toolArgs: { title, due: dueStr },
    riskLevel: 'moderate'
  })

  if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'calendar_todo_create',
      { title, due: dueStr },
      'moderate'
    )

    if (!approved) {
      return { success: false, output: '', error: t('calendar.user_rejected') }
    }
  }

  try {
    const uid = generateUID()
    const dueDate = dueStr ? new Date(dueStr) : undefined

    const icalData = buildICalTodo({
      uid,
      title,
      due: dueDate,
      priority,
      description,
      categories,
      status: 'needs-action'
    })

    const response = await session.client.createCalendarObject({
      calendar: { url: calendarId },
      filename: `${uid}.ics`,
      iCalString: icalData
    })

    // tsdav 只返回 Response、不校验 ok，服务端拒绝时不会抛异常
    if (!response.ok) {
      return {
        success: false,
        output: '',
        error: await describeWriteFailure('create', response.status, undefined, calendarId, session)
      }
    }

    // 回读核验：读不到、或标题对不上，都不能报「已创建」
    const verified = await verifyTodoWritten(calendarId, uid, { title }, session, 'create')
    if (!verified.ok) {
      return { success: false, output: '', error: verified.error }
    }

    const output = t('calendar.todo_created', { title })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_todo_create',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.todo_create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 更新待办事项
 */
async function todoUpdate(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const todoId = args.todo_id as string
  const title = args.title as string | undefined
  const dueStr = args.due as string | undefined
  const priority = args.priority as number | undefined
  const status = args.status as string | undefined
  const percentComplete = args.percent_complete as number | undefined
  const description = args.description as string | undefined
  const categories = args.categories as string[] | undefined

  if (!calendarId || !todoId) {
    return { success: false, output: '', error: t('calendar.todo_id_required') }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    // 通过 UID 获取待办事项
    const todoObj = await fetchTodoByUid(calendarId, todoId, session)
    if (!todoObj) {
      return { success: false, output: '', error: t('calendar.todo_not_found', { id: todoId }) }
    }

    const originalTodo = parseICalTodo(todoObj.data, todoObj.url, todoObj.etag)
    if (!originalTodo) {
      return { success: false, output: '', error: t('calendar.event_parse_failed') }
    }

    // 构建变更列表
    const changes: string[] = []
    if (title && title !== originalTodo.title) changes.push(`${t('calendar.title')}: ${originalTodo.title} → ${title}`)
    if (dueStr) {
      const oldDue = originalTodo.due ? formatDateTime(originalTodo.due) : t('calendar.todo_no_due')
      changes.push(`${t('calendar.todo_due')}: ${oldDue} → ${dueStr}`)
    }
    if (priority !== undefined && priority !== originalTodo.priority) {
      changes.push(`${t('calendar.todo_priority')}: ${formatPriority(originalTodo.priority || 0)} → ${formatPriority(priority)}`)
    }
    if (status && status !== originalTodo.status) {
      changes.push(`${t('calendar.todo_status')}: ${formatTodoStatus(originalTodo.status)} → ${formatTodoStatus(status)}`)
    }
    if (percentComplete !== undefined && percentComplete !== originalTodo.percentComplete) {
      changes.push(`${t('calendar.todo_progress')}: ${originalTodo.percentComplete || 0}% → ${percentComplete}%`)
    }
    if (description !== undefined && description !== originalTodo.description) {
      changes.push(`${t('calendar.todo_description')}: ${t('calendar.todo_updated_field')}`)
    }
    if (categories && JSON.stringify(categories) !== JSON.stringify(originalTodo.categories)) {
      changes.push(`${t('calendar.todo_categories')}: ${categories.join(', ')}`)
    }

    if (changes.length === 0) {
      return { success: false, output: '', error: t('calendar.no_changes') }
    }

    let confirmInfo = `${t('calendar.todo_update_confirm')}\n\n`
    confirmInfo += `**${t('calendar.todo_item')}**: ${originalTodo.title}\n\n`
    confirmInfo += `**${t('calendar.changes')}**:\n${changes.map(c => `- ${c}`).join('\n')}`

    executor.addStep({
      type: 'tool_call',
      content: confirmInfo,
      toolName: 'calendar_todo_update',
      toolArgs: { todo_id: todoId, changes },
      riskLevel: 'moderate'
    })

    if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
      const approved = await executor.waitForConfirmation(
        toolCallId,
        'calendar_todo_update',
        { todo_id: todoId },
        'moderate'
      )

      if (!approved) {
        return { success: false, output: '', error: t('calendar.user_rejected') }
      }
    }

    // 构建更新后的 VTODO
    const updatedTodo = {
      uid: originalTodo.uid,
      title: title || originalTodo.title,
      due: dueStr ? new Date(dueStr) : originalTodo.due,
      priority: priority !== undefined ? priority : originalTodo.priority,
      status: (status || originalTodo.status || 'needs-action') as CalendarTodo['status'],
      percentComplete: percentComplete !== undefined ? percentComplete : originalTodo.percentComplete,
      description: description !== undefined ? description : originalTodo.description,
      categories: categories || originalTodo.categories,
      start: originalTodo.start
    }

    // 如果标记为完成，自动设置完成时间和百分比
    if (status === 'completed') {
      updatedTodo.percentComplete = 100
    }

    const icalData = buildICalTodo(updatedTodo)

    const response = await session.client.updateCalendarObject({
      calendarObject: {
        url: todoObj.url,
        etag: todoObj.etag,
        data: icalData
      }
    })

    if (!response.ok) {
      return {
        success: false,
        output: '',
        error: await describeWriteFailure('update', response.status, undefined, todoObj.url, session)
      }
    }

    // 回读核验：这次改了标题或状态的，读回来要对得上
    const verified = await verifyTodoWritten(
      calendarId,
      todoId,
      {
        title: title && title !== originalTodo.title ? updatedTodo.title : undefined,
        status: status ? updatedTodo.status : undefined
      },
      session,
      'update'
    )
    if (!verified.ok) {
      return { success: false, output: '', error: verified.error }
    }

    const output = t('calendar.todo_updated', { title: updatedTodo.title })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_todo_update',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.todo_update_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 删除待办事项
 */
async function todoDelete(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  resolvedSession?: CalendarSession
): Promise<ToolResult> {
  const calendarId = args.calendar_id as string
  const todoIds = args.todo_ids as string[]

  if (!calendarId || !todoIds || todoIds.length === 0) {
    return { success: false, output: '', error: t('calendar.todo_ids_required') }
  }

  const session = resolvedSession ?? getFirstOpenSession()
  if (!session || !session.client) {
    return { success: false, output: '', error: t('calendar.not_connected') }
  }

  try {
    const todosToDelete: Array<{ url: string; etag?: string; title: string }> = []

    for (const todoId of todoIds) {
      const todoObj = await fetchTodoByUid(calendarId, todoId, session)
      if (todoObj) {
        const todo = parseICalTodo(todoObj.data, todoObj.url, todoObj.etag)
        if (todo) {
          todosToDelete.push({
            url: todoObj.url,
            etag: todoObj.etag,
            title: todo.title
          })
        }
      }
    }

    if (todosToDelete.length === 0) {
      return { success: false, output: '', error: t('calendar.todos_not_found') }
    }

    let confirmInfo = `${t('calendar.todo_delete_confirm')}\n\n`
    confirmInfo += `**${t('calendar.todos_to_delete')}** (${todosToDelete.length}):\n`
    confirmInfo += todosToDelete.map(e => `- ${e.title}`).join('\n')

    executor.addStep({
      type: 'tool_call',
      content: confirmInfo,
      toolName: 'calendar_todo_delete',
      toolArgs: { count: todosToDelete.length },
      riskLevel: 'moderate'
    })

    if (riskNeedsConfirm('moderate', config.executionMode, config.commandRiskPolicy)) {
      const approved = await executor.waitForConfirmation(
        toolCallId,
        'calendar_todo_delete',
        { count: todosToDelete.length },
        'moderate'
      )

      if (!approved) {
        return { success: false, output: '', error: t('calendar.user_rejected') }
      }
    }

    const deletedTitles: string[] = []
    const failures: string[] = []
    for (const todo of todosToDelete) {
      try {
        const response = await session.client.deleteCalendarObject({
          calendarObject: {
            url: todo.url,
            etag: todo.etag
          }
        })
        if (!response.ok) {
          failures.push(`${todo.title}：${await describeWriteFailure('delete', response.status, undefined, todo.url, session)}`)
          continue
        }
        const notDeleted = deleteFailureMessage(await verifyResourceDeleted(todo.url, session))
        if (notDeleted) {
          failures.push(`${todo.title}：${notDeleted}`)
          continue
        }
        deletedTitles.push(todo.title)
      } catch (e) {
        log.error(`Failed to delete todo: ${todo.title}`, e)
        failures.push(`${todo.title}：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // 只要有没删掉的，整体不报成功；已删掉的与没删掉的分别列出
    if (failures.length > 0) {
      return {
        success: false,
        output: '',
        error: deletedTitles.length === 0
          ? failures.join('；')
          : t('calendar.deleted_with_failures', {
            count: deletedTitles.length,
            deleted: deletedTitles.join('、'),
            failures: failures.join('；')
          })
      }
    }

    const output = t('calendar.todos_deleted', { count: deletedTitles.length })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'calendar_todo_delete',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('calendar.todo_delete_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

// ============ 辅助函数 ============

/**
 * 已知不支持 VTODO 的服务商
 * 这些服务商的 CalDAV 实现只支持 VEVENT，不支持 VTODO
 */
const PROVIDERS_WITHOUT_TODO: string[] = [
  'wecom',    // 企业微信
  'google',   // Google Calendar
  'outlook'   // Microsoft Outlook
]

/**
 * 检测 CalDAV 服务器是否支持 VTODO
 * 
 * 策略：
 * 1. 已知不支持的服务商直接返回 false
 * 2. 其他服务商尝试发送 VTODO REPORT 请求探测
 */
async function detectTodoSupport(
  provider: string,
  calendars: Calendar[],
  credential: string,
  username: string
): Promise<boolean> {
  // 已知不支持的服务商直接返回
  if (PROVIDERS_WITHOUT_TODO.includes(provider)) {
    log.info(`Provider "${provider}" is known to not support VTODO`)
    return false
  }

  // 对于未知服务商，尝试发送 VTODO REPORT 探测
  if (calendars.length === 0) {
    return false
  }

  const calendarUrl = calendars[0].id
  if (!calendarUrl) return false

  const authHeader = `Basic ${Buffer.from(`${username}:${credential}`).toString('base64')}`

  try {
    // 发送一个简单的 VTODO REPORT 查询，只要不返回错误就说明支持
    const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VTODO"/>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

    const response = await fetch(calendarUrl, {
      method: 'REPORT',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        'Depth': '1'
      },
      body: reportBody,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })

    // 207 Multi-Status 说明服务器能处理 VTODO 查询（即使结果为空）
    // 4xx/5xx 错误说明不支持
    if (response.status === 207) {
      log.info('VTODO support detected via REPORT probe')
      return true
    }

    log.info(`VTODO REPORT probe returned status ${response.status}, assuming not supported`)
    return false
  } catch (error) {
    log.info('VTODO REPORT probe failed, assuming not supported:', error)
    return false
  }
}

/**
 * 通过事件 UID 直接获取单个事件
 * 比 fetchCalendarObjects 获取所有事件要高效得多
 */
export async function fetchEventByUid(
  calendarId: string,
  eventUid: string,
  session: import('./session').CalendarSession
): Promise<{ url: string; etag?: string; data: string } | null> {
  // 获取认证凭据
  const credential = await getCalendarCredential(session.accountId)
  if (!credential) return null
  
  const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`
  
  // 尝试多种 URL 格式
  const possibleUrls = [
    `${calendarId}${eventUid}.ics`,
    `${calendarId}${encodeURIComponent(eventUid)}.ics`,
    `${calendarId.replace(/\/$/, '')}/${eventUid}.ics`,
    `${calendarId.replace(/\/$/, '')}/${encodeURIComponent(eventUid)}.ics`
  ]
  
  for (const eventUrl of possibleUrls) {
    try {
      const response = await fetch(eventUrl, {
        method: 'GET',
        headers: { 'Authorization': authHeader },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      
      if (response.ok) {
        const data = await response.text()
        if (data.includes('VEVENT')) {
          return {
            url: eventUrl,
            etag: response.headers.get('etag') || undefined,
            data
          }
        }
      }
    } catch {
      // 继续尝试下一个 URL
    }
  }
  
  // 如果直接 URL 不行，使用 REPORT 查询
  try {
    const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:prop-filter name="UID">
          <C:text-match collation="i;octet">${eventUid}</C:text-match>
        </C:prop-filter>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

    const response = await fetch(calendarId, {
      method: 'REPORT',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        'Depth': '1'
      },
      body: reportBody,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    
    if (response.status === 207) {
      const responseText = await response.text()
      const found = readReportResource(responseText, calendarId, 'VEVENT')
      if (found) return found
    }
  } catch {
    // REPORT 失败
  }
  
  return null
}

/**
 * 写操作被服务端拒绝时，探测当前账户对该资源的写权限。
 * 走标准的 current-user-privilege-set；服务端不支持时返回 unknown。
 * 目的只是把「被拒绝的原因」从猜测收敛到有依据的判断，不支持的场景不硬猜。
 */
async function probeWritePermission(
  resourceUrl: string,
  operation: WriteOperation,
  session: import('./session').CalendarSession
): Promise<'write' | 'read-only' | 'unknown'> {
  try {
    const credential = await getCalendarCredential(session.accountId)
    if (!credential) return 'unknown'
    const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`

    const response = await fetch(resourceUrl, {
      method: 'PROPFIND',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        'Depth': '0'
      },
      body: `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:current-user-privilege-set/>
  </D:prop>
</D:propfind>`,
      signal: AbortSignal.timeout(8000)
    })

    if (!response.ok && response.status !== 207) return 'unknown'
    return readWritePrivilege(await response.text(), operation)
  } catch {
    return 'unknown'
  }
}

/**
 * 把写操作被服务端拒绝的状态码翻译成人能看懂的说明。
 * 403 的原因不止一种（非发起人、日历只读、授权范围不足、服务端策略），
 * 所以先做一次权限取证，取不到就如实列出可能性，不下单因结论。
 */
export async function describeWriteFailure(
  operation: WriteOperation,
  status: number,
  organizer: string | undefined,
  resourceUrl: string,
  session: import('./session').CalendarSession
): Promise<string> {
  const hint = organizer && organizerIsOther(organizer, session.username)
    ? t('calendar.organizer_hint', { organizer })
    : ''

  if (status === 401 || status === 403) {
    const probe = await probeWritePermission(resourceUrl, operation, session)
    if (probe === 'read-only') {
      return t('calendar.write_forbidden_readonly', { status, hint })
    }
    if (probe === 'write') {
      return t('calendar.write_forbidden_privileged', { status, hint })
    }
    return t('calendar.write_forbidden', { status, hint })
  }
  // 创建时的 412 是「同名日程已存在」，不是被别人改过
  if (status === 412 && operation !== 'create') {
    return t('calendar.write_conflict', { status })
  }
  return t('calendar.write_rejected', { status })
}

/** 写入后回读前的等待。只在第一次核对不过时用；测试里可以改短 */
export const verifyTiming = { retryDelayMs: 800 }

/** 读取单个日程 / 待办时每次请求的等待上限，服务端卡住时不至于一直挂着 */
const FETCH_TIMEOUT_MS = 15000

/** 核对通过时可带一句需要告诉用户的说明（例如某一项没能核对） */
type VerifyResult =
  | { ok: true; note?: string; fresh?: { url: string; etag?: string; data: string } }
  | { ok: false; error: string }

/** 在成功说明后面附上核对时发现的情况 */
function withNote(output: string, note: string | undefined): string {
  return note ? `${output}\n${note}` : output
}

/** 核对不过时等一拍再核一次：部分服务端写入后短暂延迟才可见 */
async function checkWithRetry<T extends { ok: boolean }>(check: () => Promise<T>): Promise<T> {
  const first = await check()
  if (first.ok) return first
  await new Promise(resolve => setTimeout(resolve, verifyTiming.retryDelayMs))
  return check()
}

const FIELD_LABEL_KEYS: Record<CheckedField, TranslationKey> = {
  title: 'calendar.title',
  start: 'calendar.start',
  end: 'calendar.end',
  location: 'calendar.location',
  description: 'calendar.description',
  recurrence: 'calendar.recurrence'
}

type VerifyKind = 'create' | 'update'

/** 回读发现对不上时的说明。创建后日程已经在服务端，要提醒别重复创建 */
function mismatchMessage(kind: VerifyKind, field: string, expected: string, actual: string): string {
  return t(kind === 'create' ? 'calendar.create_mismatch' : 'calendar.verify_mismatch', { field, expected, actual })
}

/** 读不到时的说明。创建与修改的后果不同：创建读不到，重复创建可能出现两份 */
function missingMessage(kind: VerifyKind): string {
  return t(kind === 'create' ? 'calendar.create_unconfirmed' : 'calendar.verify_read_failed')
}

/**
 * 写后回读核验：重新拉一次事件，对照这次预期的结果。
 * 服务端回了 2xx 但内容没变的情况并不罕见，这一步避免把「请求发出去」当成「事情办成了」。
 */
export async function verifyEventWritten(
  calendarId: string,
  eventId: string,
  expected: ExpectedWrite,
  session: import('./session').CalendarSession,
  kind: VerifyKind
): Promise<VerifyResult> {
  return checkWithRetry<VerifyResult>(async () => {
    const fresh = await fetchEventByUid(calendarId, eventId, session)
    if (!fresh) return { ok: false, error: missingMessage(kind) }

    const parsed = parseICalEvent(fresh.data, fresh.url, fresh.etag)
    if (!parsed) return { ok: false, error: t('calendar.verify_parse_failed') }

    const mismatch = findMismatch(expected, parsed, {
      moment: (date, allDay) => (allDay ? formatDate(date) : formatDateTime(date)),
      recurrence: rrule => (rrule ? formatRecurrenceLabel(rrule) : t('calendar.recurrence_none')),
      empty: t('calendar.value_empty')
    })
    if (mismatch) {
      return {
        ok: false,
        error: mismatchMessage(kind, t(FIELD_LABEL_KEYS[mismatch.field]), mismatch.expected, mismatch.actual)
      }
    }

    // 时区认不出而没能核对的时刻，不能当成对上了：除时刻之外还有别的项核对过，
    // 就照实附一句说明；这次只有时刻可核对，则整体是「未能确认」
    if (unverifiedMoments(expected, parsed).length > 0) {
      const note = t('calendar.verify_time_unconfirmed')
      const checkedOthers = [expected.title, expected.location, expected.description, expected.recurrence]
        .some(value => value !== undefined)
      return checkedOthers ? { ok: true, note, fresh } : { ok: false, error: note }
    }
    return { ok: true, fresh }
  })
}

/**
 * 单场例外修改（RECURRENCE-ID）写后回读核验：
 * 确认服务端保留了对应的覆盖 VEVENT 且字段与预期一致。
 */
export async function verifyOccurrenceWritten(
  calendarId: string,
  eventId: string,
  recurrenceId: Date,
  expected: ExpectedWrite,
  session: import('./session').CalendarSession
): Promise<VerifyResult> {
  return checkWithRetry<VerifyResult>(async () => {
    const fresh = await fetchEventByUid(calendarId, eventId, session)
    if (!fresh) return { ok: false, error: missingMessage('update') }

    const unfolded = fresh.data.replace(/\r?\n[ \t]/g, '')
    const lines = unfolded.split(/\r?\n/)
    const overrideRange = findOverrideEventRange(lines, recurrenceId, expected.allDay)
    if (!overrideRange) {
      return { ok: false, error: '服务端未保留单场修改（可能不支持单场例外）' }
    }

    const overrideText = lines.slice(overrideRange[0], overrideRange[1] + 1).join('\n')
    const parsed = parseICalEvent(overrideText, fresh.url, fresh.etag)
    if (!parsed) return { ok: false, error: t('calendar.verify_parse_failed') }

    const mismatch = findMismatch(expected, parsed, {
      moment: (date, allDay) => (allDay ? formatDate(date) : formatDateTime(date)),
      recurrence: rrule => (rrule ? formatRecurrenceLabel(rrule) : t('calendar.recurrence_none')),
      empty: t('calendar.value_empty')
    })
    if (mismatch) {
      return {
        ok: false,
        error: mismatchMessage('update', t(FIELD_LABEL_KEYS[mismatch.field]), mismatch.expected, mismatch.actual)
      }
    }

    if (unverifiedMoments(expected, parsed).length > 0) {
      const note = t('calendar.verify_time_unconfirmed')
      const checkedOthers = [expected.title, expected.location, expected.description]
        .some(value => value !== undefined)
      return checkedOthers ? { ok: true, note, fresh } : { ok: false, error: note }
    }
    return { ok: true, fresh }
  })
}

/**
 * 单场删除（EXDATE）写后回读核验：
 * 确认该场次已从展开结果中消失。
 */
export async function verifyOccurrenceDeleted(
  calendarId: string,
  eventId: string,
  recurrenceId: Date,
  allDay: boolean,
  session: import('./session').CalendarSession
): Promise<VerifyResult> {
  return checkWithRetry<VerifyResult>(async () => {
    const fresh = await fetchEventByUid(calendarId, eventId, session)
    if (!fresh) return { ok: true }

    const rangeStart = recurrenceId.getTime() - 24 * 60 * 60 * 1000
    const rangeEnd = recurrenceId.getTime() + 48 * 60 * 60 * 1000
    const expanded = expandICalEventsInRange(fresh.data, rangeStart, rangeEnd, fresh.url, fresh.etag)
    const stillPresent = expanded.some(ev =>
      sameRecurrenceId(ev.recurrenceId ?? ev.start, recurrenceId, allDay)
    )
    if (stillPresent) {
      return { ok: false, error: '服务端未应用单场删除（该场次仍存在）' }
    }
    return { ok: true, fresh }
  })
}

/** 待办写入后回读：核对标题与状态（待办没有日程那么多项） */
async function verifyTodoWritten(
  calendarId: string,
  todoId: string,
  expected: { title?: string; status?: NonNullable<CalendarTodo['status']> },
  session: import('./session').CalendarSession,
  kind: VerifyKind
): Promise<VerifyResult> {
  const statusLabel = (status: string) =>
    t(`calendar.todo_status_${status.replace('-', '_')}` as TranslationKey)

  return checkWithRetry<VerifyResult>(async () => {
    const fresh = await fetchTodoByUid(calendarId, todoId, session)
    if (!fresh) return { ok: false, error: missingMessage(kind) }

    const parsed = parseICalTodo(fresh.data, fresh.url, fresh.etag)
    if (!parsed) return { ok: false, error: t('calendar.verify_parse_failed') }

    if (expected.title !== undefined && normalizeText(expected.title) !== normalizeText(parsed.title)) {
      return {
        ok: false,
        error: mismatchMessage(kind, t('calendar.title'), expected.title, parsed.title)
      }
    }
    const actualStatus = parsed.status ?? 'needs-action'
    if (expected.status && expected.status !== actualStatus) {
      return {
        ok: false,
        error: mismatchMessage(kind, t('calendar.todo_status'), statusLabel(expected.status), statusLabel(actualStatus))
      }
    }
    return { ok: true }
  })
}

/** 一个资源现在的状态：还在、没了、没问成 */
type ResourceState = 'present' | 'absent' | 'unknown'

/**
 * 直接问服务端：这个地址上的资源还在不在。
 * 只有明确的「不存在」（404 / 410）才算没了；读取出错、鉴权失败等不能当成没了。
 */
async function probeResourceState(
  resourceUrl: string,
  session: import('./session').CalendarSession
): Promise<ResourceState> {
  try {
    const credential = await getCalendarCredential(session.accountId)
    if (!credential) return 'unknown'
    const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`
    const response = await fetch(resourceUrl, {
      method: 'GET',
      headers: { 'Authorization': authHeader },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (response.status === 404 || response.status === 410) return 'absent'
    if (!response.ok) return 'unknown'
    // 200 但内容不是日历（登录页、网关提示页等）：既不能说它还在，也不能说它没了
    return /BEGIN:V(EVENT|TODO)/.test(await response.text()) ? 'present' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** 删除后回读：确认那个地址上的资源已经没了。第一次不过再等一拍核一次 */
export async function verifyResourceDeleted(
  resourceUrl: string,
  session: import('./session').CalendarSession
): Promise<ResourceState> {
  const result = await checkWithRetry(async () => {
    const state = await probeResourceState(resourceUrl, session)
    return { ok: state === 'absent', state }
  })
  return result.state
}

/** 把删除后回读的结果翻译成失败说明；已删掉返回 null */
export function deleteFailureMessage(state: ResourceState): string | null {
  if (state === 'present') return t('calendar.delete_not_applied')
  if (state === 'unknown') return t('calendar.delete_unconfirmed')
  return null
}

function recurrenceReadError(code: RecurrenceReadError): string {
  switch (code) {
    case 'bound_conflict':
      return t('calendar.recurrence_bound_conflict')
    case 'freq_invalid':
      return t('calendar.recurrence_freq_invalid')
    case 'until_invalid':
      return t('calendar.recurrence_until_invalid')
    case 'count_invalid':
      return t('calendar.recurrence_count_invalid')
    case 'freq_required':
      return t('calendar.recurrence_freq_required')
  }
}

function formatRecurrenceLabel(rrule: string): string {
  const view = viewRecurrence(rrule)
  if (!view) return rrule
  let label = t(`calendar.recurrence_${view.freq}` as TranslationKey)
  if (view.until) label += t('calendar.recurrence_until', { date: view.until })
  if (view.count != null) label += t('calendar.recurrence_count', { count: view.count })
  return label
}

function singleEventOverlapsRange(
  eventStart: number,
  eventEnd: number,
  startTime: number,
  endTime: number
): boolean {
  if (eventEnd > eventStart) {
    return eventEnd > startTime && eventStart <= endTime
  }
  return eventStart >= startTime && eventStart <= endTime
}

/** 兜底判断：单次看半开区间重叠；无法解析展开的罕见重复规则看查询开始前还没截止。 */
function eventInRange(event: CalendarEvent, startTime: number, endTime: number): boolean {
  const eventStart = event.start.getTime()
  const eventEnd = event.end.getTime()
  if (singleEventOverlapsRange(eventStart, eventEnd, startTime, endTime)) {
    return true
  }
  if (!event.recurrence || eventStart > endTime) return false
  return !recurrenceEndedBefore(event.recurrence, new Date(startTime), event.start, event.end)
}

function splitVEventBlocks(allLines: string[]): string[][] {
  const blocks: string[][] = []
  let current: string[] | null = null
  for (const line of allLines) {
    if (line.startsWith('BEGIN:VEVENT')) {
      current = [line]
      continue
    }
    if (current) {
      current.push(line)
      if (line.startsWith('END:VEVENT')) {
        blocks.push(current)
        current = null
      }
    }
  }
  return blocks
}

function extractLineTzid(line: string): string {
  const tzidMatch = line.match(/TZID=("[^"]+"|[^:;]+)/)
  return tzidMatch ? tzidMatch[1].replace(/^"|"$/g, '') : ''
}

function extractExdatesFromLines(lines: string[]): Date[] {
  const dates: Date[] = []
  let nestedDepth = 0
  for (const line of lines) {
    if (line.startsWith('BEGIN:VEVENT') || line.startsWith('END:VEVENT')) continue
    if (line.startsWith('BEGIN:')) {
      nestedDepth++
      continue
    }
    if (line.startsWith('END:') && nestedDepth > 0) {
      nestedDepth--
      continue
    }
    if (nestedDepth > 0) continue
    if (!line.startsWith('EXDATE')) continue

    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const tzid = extractLineTzid(line)
    const rawList = line.slice(colonIdx + 1).trim()
    for (const token of rawList.split(',')) {
      const cleaned = token.trim()
      if (!cleaned) continue
      const resolved = resolveICalDate(cleaned, tzid)
      if (!Number.isNaN(resolved.date.getTime())) {
        dates.push(resolved.date)
      }
    }
  }
  return dates
}

function extractRecurrenceId(lines: string[]): Date | null {
  let nestedDepth = 0
  for (const line of lines) {
    if (line.startsWith('BEGIN:VEVENT') || line.startsWith('END:VEVENT')) continue
    if (line.startsWith('BEGIN:')) {
      nestedDepth++
      continue
    }
    if (line.startsWith('END:') && nestedDepth > 0) {
      nestedDepth--
      continue
    }
    if (nestedDepth > 0) continue
    if (!line.startsWith('RECURRENCE-ID')) continue

    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const tzid = extractLineTzid(line)
    const value = line.slice(colonIdx + 1).trim()
    if (!value) continue
    const resolved = resolveICalDate(value, tzid)
    return Number.isNaN(resolved.date.getTime()) ? null : resolved.date
  }
  return null
}

function isCancelledVEvent(lines: string[]): boolean {
  let nestedDepth = 0
  for (const line of lines) {
    if (line.startsWith('BEGIN:VEVENT') || line.startsWith('END:VEVENT')) continue
    if (line.startsWith('BEGIN:')) {
      nestedDepth++
      continue
    }
    if (line.startsWith('END:') && nestedDepth > 0) {
      nestedDepth--
      continue
    }
    if (nestedDepth > 0) continue
    if (line.trim().toUpperCase() === 'STATUS:CANCELLED') return true
  }
  return false
}

/**
 * 解析一份 iCalendar 文本并精确展开 [startTime, endTime] 内真实发生的场次。
 * - 重复日程按 RRULE 精确展开每一场真实开始/结束时间（不再把周四/周日误报到周一）
 * - 自动排除主日程的 EXDATE（单场取消）
 * - 自动处理同文件中的 RECURRENCE-ID 覆盖实例（单场改期/改地点/单场取消）
 */
export function expandICalEventsInRange(
  icalData: string | undefined,
  startTime: number,
  endTime: number,
  url?: string,
  etag?: string,
  maxOccurrences = 200
): CalendarEvent[] {
  if (!icalData) return []

  const unfoldedData = icalData.replace(/\r?\n[ \t]/g, '')
  const allLines = unfoldedData.split(/\r?\n/)
  const blocks = splitVEventBlocks(allLines)

  if (blocks.length === 0) {
    const fallback = parseICalEvent(icalData, url, etag)
    if (!fallback) return []
    return eventInRange(fallback, startTime, endTime) ? [fallback] : []
  }

  let masterBlock: string[] | null = null
  const overrideBlocks: Array<{ lines: string[]; recurrenceId: Date }> = []

  for (const block of blocks) {
    const recId = extractRecurrenceId(block)
    if (recId) {
      overrideBlocks.push({ lines: block, recurrenceId: recId })
    } else if (!masterBlock) {
      masterBlock = block
    }
  }

  const results: CalendarEvent[] = []
  let masterRecurrence: string | undefined

  if (masterBlock && !isCancelledVEvent(masterBlock)) {
    const masterEvent = parseICalEvent(masterBlock.join('\n'), url, etag)
    if (masterEvent) {
      masterRecurrence = masterEvent.recurrence
      if (masterEvent.recurrence) {
        const masterExdates = extractExdatesFromLines(masterBlock)
        const overrideExdates = overrideBlocks.map(o => o.recurrenceId)
        const allExdates = [...masterExdates, ...overrideExdates]

        if (viewRecurrence(masterEvent.recurrence)) {
          const occurrences = expandRecurrenceInRange(
            masterEvent.recurrence,
            masterEvent.start,
            masterEvent.end,
            new Date(startTime),
            new Date(endTime),
            {
              exdates: allExdates,
              allDay: masterEvent.allDay,
              maxOccurrences,
            }
          )
          for (const occ of occurrences) {
            results.push({
              ...masterEvent,
              start: occ.start,
              end: occ.end,
              recurrenceId: occ.start,
            })
          }
        } else if (eventInRange(masterEvent, startTime, endTime)) {
          // 极罕见的非标准 RRULE 频率兜底
          results.push({
            ...masterEvent,
            recurrenceId: masterEvent.start,
          })
        }
      } else if (singleEventOverlapsRange(
        masterEvent.start.getTime(),
        masterEvent.end.getTime(),
        startTime,
        endTime
      )) {
        results.push(masterEvent)
      }
    }
  }

  for (const override of overrideBlocks) {
    if (isCancelledVEvent(override.lines)) continue
    const ev = parseICalEvent(override.lines.join('\n'), url, etag)
    if (!ev) continue
    if (singleEventOverlapsRange(ev.start.getTime(), ev.end.getTime(), startTime, endTime)) {
      results.push({
        ...ev,
        recurrence: ev.recurrence || masterRecurrence,
        recurrenceId: override.recurrenceId,
      })
    }
  }

  return results
}

function readAlarmBlock(icalData: string): string | undefined {
  const eventStart = icalData.indexOf('BEGIN:VEVENT')
  const eventEnd = icalData.indexOf('END:VEVENT')
  const scope = eventStart >= 0 && eventEnd > eventStart
    ? icalData.slice(eventStart, eventEnd)
    : icalData
  const start = scope.indexOf('BEGIN:VALARM')
  const end = scope.indexOf('END:VALARM')
  if (start < 0 || end < start) return undefined
  return scope.slice(start, end + 'END:VALARM'.length)
}

/**
 * 从日历 URL 中提取名称
 */
function extractCalendarName(url: string): string {
  const parts = url.split('/')
  const name = parts[parts.length - 2] || parts[parts.length - 1] || 'Calendar'
  return decodeURIComponent(name)
}

/**
 * 解析 iCalendar 事件数据
 */
export function parseICalEvent(icalData: string | undefined, url?: string, etag?: string): CalendarEvent | null {
  if (!icalData) {
    return null
  }
  
  try {
    // 处理折叠行（以空格或制表符开头的行是上一行的续行）
    const unfoldedData = icalData.replace(/\r?\n[ \t]/g, '')
    
    // 简单解析 iCalendar 格式
    const allLines = unfoldedData.split(/\r?\n/)
    // 重复日程里单独改过的场次排在前面时，也要读主日程
    const masterRange = findMasterEventRange(allLines)
    const lines = masterRange ? allLines.slice(masterRange[0], masterRange[1] + 1) : allLines
    let uid = ''
    let summary = ''
    let dtstart = ''
    let dtend = ''
    let duration = ''
    let dtstartTzid = ''
    let dtendTzid = ''
    let location = ''
    let description = ''
    let isAllDay = false
    let inVEvent = false
    let organizer = ''
    const attendees: string[] = []
    // 日程里嵌套的子块（提醒等）深度：子块里的属性不属于日程本身
    let nestedDepth = 0

    // 提取时区信息的辅助函数
    const extractTzid = (line: string): string => {
      const tzidMatch = line.match(/TZID=("[^"]+"|[^:;]+)/)
      return tzidMatch ? tzidMatch[1].replace(/^"|"$/g, '') : ''
    }

    for (const line of lines) {
      // 只解析 VEVENT 块内的内容
      if (line.startsWith('BEGIN:VEVENT')) {
        inVEvent = true
        continue
      }
      if (line.startsWith('END:VEVENT')) {
        break // 只取第一个事件
      }
      if (!inVEvent) continue

      // 提醒（VALARM）等子块里也有 DESCRIPTION 之类的属性，不能算到日程头上
      if (line.startsWith('BEGIN:')) {
        nestedDepth++
        continue
      }
      if (line.startsWith('END:') && nestedDepth > 0) {
        nestedDepth--
        continue
      }
      if (nestedDepth > 0) continue

      if (line.startsWith('UID:')) {
        uid = line.substring(4).trim()
      } else if (line.startsWith('SUMMARY')) {
        // 可能是 SUMMARY: 或 SUMMARY;LANGUAGE=...:
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          summary = unescapeICalText(line.substring(colonIdx + 1).trim())
        }
      } else if (line.startsWith('DTSTART')) {
        const match = line.match(/DTSTART[^:]*:(.+)/)
        if (match) {
          dtstart = match[1].trim()
          dtstartTzid = extractTzid(line)
          isAllDay = line.includes('VALUE=DATE') && !line.includes('VALUE=DATE-TIME')
        }
      } else if (line.startsWith('DTEND')) {
        const match = line.match(/DTEND[^:]*:(.+)/)
        if (match) {
          dtend = match[1].trim()
          dtendTzid = extractTzid(line)
        }
      } else if (line.startsWith('DURATION')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) duration = line.substring(colonIdx + 1).trim()
      } else if (line.startsWith('LOCATION')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          location = unescapeICalText(line.substring(colonIdx + 1).trim())
        }
      } else if (line.startsWith('DESCRIPTION')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          description = unescapeICalText(line.substring(colonIdx + 1).trim())
        }
      } else if (line.startsWith('ORGANIZER')) {
        const mail = readCalAddress(line)
        if (mail) organizer = mail
      } else if (line.startsWith('ATTENDEE')) {
        const mail = readCalAddress(line)
        if (mail && !attendees.includes(mail)) attendees.push(mail)
      }
    }

    // 如果没有找到 VEVENT 块，尝试直接解析（兼容简化格式）
    if (!inVEvent) {
      for (const line of lines) {
        if (line.startsWith('UID:')) {
          uid = line.substring(4).trim()
        } else if (line.startsWith('SUMMARY')) {
          const colonIdx = line.indexOf(':')
          if (colonIdx !== -1) {
            summary = unescapeICalText(line.substring(colonIdx + 1).trim())
          }
        } else if (line.startsWith('DTSTART')) {
          const match = line.match(/DTSTART[^:]*:(.+)/)
          if (match) {
            dtstart = match[1].trim()
            dtstartTzid = extractTzid(line)
            isAllDay = line.includes('VALUE=DATE') && !line.includes('VALUE=DATE-TIME')
          }
        } else if (line.startsWith('DTEND')) {
          const match = line.match(/DTEND[^:]*:(.+)/)
          if (match) {
            dtend = match[1].trim()
            dtendTzid = extractTzid(line)
          }
        }
      }
    }

    if (!uid || !dtstart) {
      log.info('Missing required fields - uid:', uid, 'dtstart:', dtstart, 'summary:', summary)
      return null
    }

    // 如果没有标题，使用 "(无标题)" 
    if (!summary) {
      summary = '(无标题)'
    }

    const alarmBlock = readAlarmBlock(unfoldedData)
    const startMoment = resolveICalDate(dtstart, dtstartTzid)
    const endMoment = dtend ? resolveICalDate(dtend, dtendTzid || dtstartTzid) : null
    // 没有结束时间时：有时长就按时长算；全天日程按一天；其余结束即开始
    const spanned = parseICalDuration(duration)
    const end = endMoment
      ? endMoment.date
      : spanned
        ? addICalDuration(startMoment.date, spanned, isAllDay)
        : isAllDay
          ? addICalDuration(startMoment.date, { days: 1, ms: 0 }, true)
          : startMoment.date
    return {
      uid,
      title: summary,
      start: startMoment.date,
      end,
      timeZoneUnknown: !startMoment.resolved || (endMoment ? !endMoment.resolved : false) || undefined,
      allDay: isAllDay,
      location: location || undefined,
      description: description || undefined,
      // 只在主日程里找：单独改过的场次排在前面时，整份文本里第一个日程并不带规则
      recurrence: readRRuleValue(lines.join('\n')),
      alarmBlock,
      organizer: organizer || undefined,
      attendees: attendees.length > 0 ? attendees : undefined,
      url,
      etag
    }
  } catch (error) {
    log.error('Failed to parse iCal event:', error, 'Data:', icalData?.substring(0, 500))
    return null
  }
}

/**
 * 解析 iCalendar 日期格式。
 * resolved 为 false 表示原始数据里的时区认不出来，时刻只是按本机时区估的。
 */
function resolveICalDate(dateStr: string, tzid?: string): { date: Date; resolved: boolean } {
  // 格式: 20240115T090000Z 或 20240115 或带时区 20240115T090000
  if (dateStr.length === 8) {
    // 全天事件 YYYYMMDD
    const year = parseInt(dateStr.substring(0, 4))
    const month = parseInt(dateStr.substring(4, 6)) - 1
    const day = parseInt(dateStr.substring(6, 8))
    return { date: new Date(year, month, day), resolved: true }
  }

  // 带时间 YYYYMMDDTHHMMSS 或 YYYYMMDDTHHMMSSZ
  const cleanStr = dateStr.replace('Z', '')
  const year = parseInt(cleanStr.substring(0, 4))
  const month = parseInt(cleanStr.substring(4, 6)) - 1
  const day = parseInt(cleanStr.substring(6, 8))
  const hour = parseInt(cleanStr.substring(9, 11)) || 0
  const minute = parseInt(cleanStr.substring(11, 13)) || 0
  const second = parseInt(cleanStr.substring(13, 15)) || 0

  if (dateStr.endsWith('Z')) {
    // UTC 时间
    return { date: new Date(Date.UTC(year, month, day, hour, minute, second)), resolved: true }
  }

  // 没有时区标识的是「浮动时间」，本来就按本机时间理解
  if (!tzid) {
    return { date: new Date(year, month, day, hour, minute, second), resolved: true }
  }

  // 标准时区名（Asia/Shanghai、Europe/Berlin 等）按真实规则换算，含夏令时
  const zoned = zonedToUtc(year, month + 1, day, hour, minute, second, tzid)
  if (zoned) return { date: zoned, resolved: true }

  // 非标准写法：企业微信用 TZ08 表示 UTC+8
  const tzOffsets: Record<string, number> = {
    'TZ08': 8, 'TZ09': 9, 'TZ00': 0, 'TZ-05': -5, 'TZ-08': -8
  }
  if (tzOffsets[tzid] !== undefined) {
    return { date: new Date(Date.UTC(year, month, day, hour - tzOffsets[tzid], minute, second)), resolved: true }
  }

  // 认不出的时区：按本机时区估一个，并如实标明不可信
  return { date: new Date(year, month, day, hour, minute, second), resolved: false }
}

function parseICalDate(dateStr: string, tzid?: string): Date {
  return resolveICalDate(dateStr, tzid).date
}

/**
 * 反转义 iCalendar 文本
 */
function unescapeICalText(text: string): string {
  // 一次扫完：分步替换会把「反斜杠 + n」先误当成换行
  return text.replace(/\\([nN,;\\])/g, (_match, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch))
}

/**
 * 转义 iCalendar 文本
 */
function escapeICalText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
}

/**
 * 按 RFC 5545 把一行折叠到 75 字节以内（续行以单个空格开头），
 * 避免长描述、长地点被服务端拒收。
 */
export function foldICalLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= 75) return line

  const chunks: string[] = []
  let current = ''
  let currentBytes = 0
  for (const char of line) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    const limit = chunks.length === 0 ? 75 : 74
    if (currentBytes + charBytes > limit) {
      chunks.push(current)
      current = char
      currentBytes = charBytes
    } else {
      current += char
      currentBytes += charBytes
    }
  }
  if (current) chunks.push(current)
  return chunks.join('\r\n ')
}

/**
 * 在原始 iCalendar 数据上做字段级替换。
 *
 * 与 buildICalEvent 重建整份数据不同，这里只动传入的那几项，
 * ORGANIZER、ATTENDEE、STATUS、CLASS、提醒等一律原样保留——否则他人发起的会议邀请
 * 会被抹成一份没有发起人、没有参会人的孤立事件，服务端要么拒收要么忽略。
 * 只改主日程（重复日程里单独改过的场次不动），按规范递增 SEQUENCE、刷新 DTSTAMP；
 * 提醒等子块里的同名属性（如提醒的 DESCRIPTION）不算日程自己的。
 */
export function patchICalEvent(
  originalData: string,
  patch: {
    title?: string
    start?: Date
    end?: Date
    allDay?: boolean
    location?: string
    description?: string
    rrule?: string
  }
): string {
  const lines = originalData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  const updates = new Map<string, string | null>()

  if (patch.title !== undefined) {
    updates.set('SUMMARY', `SUMMARY:${escapeICalText(patch.title)}`)
  }
  if (patch.start) {
    updates.set('DTSTART', patch.allDay
      ? `DTSTART;VALUE=DATE:${formatICalDate(patch.start, true)}`
      : `DTSTART:${formatICalDateUTC(patch.start)}`)
  }
  if (patch.end) {
    updates.set('DTEND', patch.allDay
      ? `DTEND;VALUE=DATE:${formatICalDate(patch.end, true)}`
      : `DTEND:${formatICalDateUTC(patch.end)}`)
  }
  if (patch.location !== undefined) {
    updates.set('LOCATION', patch.location ? `LOCATION:${escapeICalText(patch.location)}` : null)
  }
  if (patch.description !== undefined) {
    updates.set('DESCRIPTION', patch.description ? `DESCRIPTION:${escapeICalText(patch.description)}` : null)
  }
  if (patch.rrule !== undefined) {
    updates.set('RRULE', patch.rrule ? `RRULE:${patch.rrule}` : null)
  }

  const out: string[] = []
  const applied = new Set<string>()
  // 只改主日程；重复日程里单独改过的场次（带 RECURRENCE-ID）和其它组件原样放过
  const range = findMasterEventRange(lines)
  let nestedDepth = 0
  let sequenceSeen = false
  let dtstampSeen = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!range || i <= range[0] || i > range[1]) {
      out.push(line)
      continue
    }

    if (i === range[1]) {
      // 原日程里没有的属性，在日程结束前补上
      for (const [key, value] of updates) {
        if (!applied.has(key) && value !== null) out.push(value)
      }
      if (!sequenceSeen) out.push('SEQUENCE:1')
      if (!dtstampSeen) out.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
      out.push(line)
      continue
    }

    if (line.startsWith('BEGIN:')) {
      nestedDepth++
      out.push(line)
      continue
    }
    if (nestedDepth > 0) {
      if (line.startsWith('END:')) nestedDepth--
      out.push(line)
      continue
    }

    const key = line.split(/[;:]/, 1)[0].toUpperCase()

    if (updates.has(key)) {
      const value = updates.get(key)
      // 同名属性重复出现时，只在第一处落笔
      if (!applied.has(key) && typeof value === 'string') out.push(value)
      applied.add(key)
      continue
    }
    // 写入结束时间后，不能再留着时长：两者并存不合规
    if (key === 'DURATION' && typeof updates.get('DTEND') === 'string') continue
    if (key === 'SEQUENCE') {
      const parsed = parseInt(line.substring(line.indexOf(':') + 1), 10)
      out.push(`SEQUENCE:${Number.isFinite(parsed) ? parsed + 1 : 1}`)
      sequenceSeen = true
      continue
    }
    if (key === 'DTSTAMP') {
      out.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
      dtstampSeen = true
      continue
    }
    out.push(line)
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.map(foldICalLine).join('\r\n') + '\r\n'
}

const ICAL_WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

/**
 * 当重复日程整体跨星期平移（例如从周四挪到周五）且 RRULE 里有单个无序数 BYDAY（如 BYDAY=TH）时，
 * 同步把 BYDAY 更新到目标星期，避免被原 BYDAY 钉在旧星期上。
 */
export function shiftRRuleByDay(rrule: string, fromDate: Date, toDate: Date): string {
  const fromDay = fromDate.getDay()
  const toDay = toDate.getDay()
  if (fromDay === toDay) return rrule
  const parts = rrule.split(';')
  let changed = false
  const nextParts = parts.map(part => {
    const m = /^BYDAY=([A-Z]{2})$/i.exec(part.trim())
    if (!m) return part
    changed = true
    return `BYDAY=${ICAL_WEEKDAYS[toDay]}`
  })
  return changed ? nextParts.join(';') : rrule
}

function sameRecurrenceId(a: Date, b: Date, allDay: boolean): boolean {
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return false
  if (allDay) return isSameLocalDay(a, b)
  return Math.abs(a.getTime() - b.getTime()) <= 60 * 1000
}

function findOverrideEventRange(lines: string[], targetRecurrenceId: Date, allDay: boolean): [number, number] | null {
  let start = -1
  let depth = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (start < 0) {
      if (line.startsWith('BEGIN:VEVENT')) {
        start = i
        depth = 0
      }
      continue
    }
    if (line.startsWith('BEGIN:')) {
      depth++
    } else if (line.startsWith('END:VEVENT') && depth === 0) {
      const block = lines.slice(start, i + 1)
      const recId = extractRecurrenceId(block)
      if (recId && sameRecurrenceId(recId, targetRecurrenceId, allDay)) {
        return [start, i]
      }
      start = -1
    } else if (line.startsWith('END:')) {
      depth = Math.max(0, depth - 1)
    }
  }
  return null
}

/**
 * 修改重复日程的「仅这一场」：
 * - 若 .ics 内已存在匹配 recurrenceId 的 RECURRENCE-ID 覆盖块，直接就地更新该覆盖块；
 * - 否则从主日程克隆一份 VEVENT，去掉 RRULE/RDATE/EXDATE、写入 RECURRENCE-ID 与目标字段，追加到 VCALENDAR 末尾。
 */
export function patchICalSingleOccurrence(
  originalData: string,
  patch: {
    recurrenceId: Date
    allDay: boolean
    title?: string
    start: Date
    end: Date
    location?: string
    description?: string
  }
): string {
  const lines = originalData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  const updates = new Map<string, string | null>()

  if (patch.title !== undefined) {
    updates.set('SUMMARY', `SUMMARY:${escapeICalText(patch.title)}`)
  }
  updates.set(
    'DTSTART',
    patch.allDay
      ? `DTSTART;VALUE=DATE:${formatICalDate(patch.start, true)}`
      : `DTSTART:${formatICalDateUTC(patch.start)}`
  )
  updates.set(
    'DTEND',
    patch.allDay
      ? `DTEND;VALUE=DATE:${formatICalDate(patch.end, true)}`
      : `DTEND:${formatICalDateUTC(patch.end)}`
  )
  if (patch.location !== undefined) {
    updates.set('LOCATION', patch.location ? `LOCATION:${escapeICalText(patch.location)}` : null)
  }
  if (patch.description !== undefined) {
    updates.set('DESCRIPTION', patch.description ? `DESCRIPTION:${escapeICalText(patch.description)}` : null)
  }

  const patchBlockLines = (
    blockLines: string[],
    options: { stripRecurrenceProps: boolean; injectRecurrenceIdLine?: string }
  ): string[] => {
    const outBlock: string[] = []
    const applied = new Set<string>()
    let nestedDepth = 0
    let sequenceSeen = false
    let dtstampSeen = false

    for (let i = 0; i < blockLines.length; i++) {
      const line = blockLines[i]
      if (i === 0) {
        outBlock.push(line)
        if (options.injectRecurrenceIdLine) {
          outBlock.push(options.injectRecurrenceIdLine)
        }
        continue
      }
      if (i === blockLines.length - 1) {
        for (const [key, value] of updates) {
          if (!applied.has(key) && value !== null) outBlock.push(value)
        }
        if (!sequenceSeen) outBlock.push('SEQUENCE:1')
        if (!dtstampSeen) outBlock.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
        outBlock.push(line)
        continue
      }
      if (line.startsWith('BEGIN:')) {
        nestedDepth++
        outBlock.push(line)
        continue
      }
      if (nestedDepth > 0) {
        if (line.startsWith('END:')) nestedDepth--
        outBlock.push(line)
        continue
      }

      const key = line.split(/[;:]/, 1)[0].toUpperCase()
      if (
        options.stripRecurrenceProps &&
        (key === 'RRULE' || key === 'RDATE' || key === 'EXDATE' || key === 'RECURRENCE-ID')
      ) {
        continue
      }
      if (key === 'STATUS' && line.trim().toUpperCase() === 'STATUS:CANCELLED') {
        outBlock.push('STATUS:CONFIRMED')
        continue
      }
      if (updates.has(key)) {
        const value = updates.get(key)
        if (!applied.has(key) && typeof value === 'string') outBlock.push(value)
        applied.add(key)
        continue
      }
      if (key === 'DURATION') continue
      if (key === 'SEQUENCE') {
        const parsed = parseInt(line.substring(line.indexOf(':') + 1), 10)
        outBlock.push(`SEQUENCE:${Number.isFinite(parsed) ? parsed + 1 : 1}`)
        sequenceSeen = true
        continue
      }
      if (key === 'DTSTAMP') {
        outBlock.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
        dtstampSeen = true
        continue
      }
      outBlock.push(line)
    }
    return outBlock
  }

  const existingOverride = findOverrideEventRange(lines, patch.recurrenceId, patch.allDay)
  let resultLines: string[]

  if (existingOverride) {
    const [startIdx, endIdx] = existingOverride
    const patchedOverride = patchBlockLines(lines.slice(startIdx, endIdx + 1), {
      stripRecurrenceProps: false,
    })
    resultLines = [
      ...lines.slice(0, startIdx),
      ...patchedOverride,
      ...lines.slice(endIdx + 1),
    ]
  } else {
    const masterRange = findMasterEventRange(lines)
    if (!masterRange) {
      return originalData
    }
    const recurrenceIdLine = patch.allDay
      ? `RECURRENCE-ID;VALUE=DATE:${formatICalDate(patch.recurrenceId, true)}`
      : `RECURRENCE-ID:${formatICalDateUTC(patch.recurrenceId)}`
    const newOverride = patchBlockLines(lines.slice(masterRange[0], masterRange[1] + 1), {
      stripRecurrenceProps: true,
      injectRecurrenceIdLine: recurrenceIdLine,
    })

    let endCalIdx = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim().toUpperCase() === 'END:VCALENDAR') {
        endCalIdx = i
        break
      }
    }
    if (endCalIdx >= 0) {
      resultLines = [
        ...lines.slice(0, endCalIdx),
        ...newOverride,
        ...lines.slice(endCalIdx),
      ]
    } else {
      resultLines = [...lines, ...newOverride]
    }
  }

  while (resultLines.length > 0 && resultLines[resultLines.length - 1] === '') resultLines.pop()
  return resultLines.map(foldICalLine).join('\r\n') + '\r\n'
}

/**
 * 删除重复日程的「仅这一场」：
 * - 若存在对应 RECURRENCE-ID 的覆盖块，移除之；
 * - 在主日程追加对应的 EXDATE，递增 SEQUENCE 并更新 DTSTAMP。
 */
export function addExdateToICalEvent(
  originalData: string,
  recurrenceId: Date,
  allDay: boolean
): string {
  let lines = originalData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)

  // 先移除同 recurrenceId 的覆盖块（若有）
  const existingOverride = findOverrideEventRange(lines, recurrenceId, allDay)
  if (existingOverride) {
    lines = [
      ...lines.slice(0, existingOverride[0]),
      ...lines.slice(existingOverride[1] + 1),
    ]
  }

  const masterRange = findMasterEventRange(lines)
  if (!masterRange) {
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines.map(foldICalLine).join('\r\n') + '\r\n'
  }

  const masterBlock = lines.slice(masterRange[0], masterRange[1] + 1)
  const existingExdates = extractExdatesFromLines(masterBlock)
  const alreadyExcluded = existingExdates.some(d => sameRecurrenceId(d, recurrenceId, allDay))
  const exdateLine = allDay
    ? `EXDATE;VALUE=DATE:${formatICalDate(recurrenceId, true)}`
    : `EXDATE:${formatICalDateUTC(recurrenceId)}`

  const out: string[] = []
  let nestedDepth = 0
  let sequenceSeen = false
  let dtstampSeen = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (i <= masterRange[0] || i > masterRange[1]) {
      out.push(line)
      continue
    }
    if (i === masterRange[1]) {
      if (!alreadyExcluded) out.push(exdateLine)
      if (!sequenceSeen) out.push('SEQUENCE:1')
      if (!dtstampSeen) out.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
      out.push(line)
      continue
    }
    if (line.startsWith('BEGIN:')) {
      nestedDepth++
      out.push(line)
      continue
    }
    if (nestedDepth > 0) {
      if (line.startsWith('END:')) nestedDepth--
      out.push(line)
      continue
    }
    const key = line.split(/[;:]/, 1)[0].toUpperCase()
    if (key === 'SEQUENCE') {
      const parsed = parseInt(line.substring(line.indexOf(':') + 1), 10)
      out.push(`SEQUENCE:${Number.isFinite(parsed) ? parsed + 1 : 1}`)
      sequenceSeen = true
      continue
    }
    if (key === 'DTSTAMP') {
      out.push(`DTSTAMP:${formatICalDateUTC(new Date())}`)
      dtstampSeen = true
      continue
    }
    out.push(line)
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.map(foldICalLine).join('\r\n') + '\r\n'
}

/**
 * 构建 iCalendar 事件数据
 */
export function buildICalEvent(params: {
  uid: string
  title: string
  start: Date
  end: Date
  allDay: boolean
  location?: string
  description?: string
  reminderMinutes?: number
  /** 修改时原样写回，避免把已有提醒换成另一种 */
  alarmBlock?: string
  /** RRULE 正文，不含前缀 */
  rrule?: string
}): string {
  const { uid, title, start, end, allDay, location, description, reminderMinutes, alarmBlock, rrule } = params
  
  const now = new Date()
  // DTSTAMP 与定时事件的 DTSTART/DTEND 一律用 UTC 带 Z，
  // 避免写成「浮动时间」后被各端按本地时区各自解释导致时间漂移
  const dtstamp = formatICalDateUTC(now)
  
  let dtstart: string
  let dtend: string
  
  if (allDay) {
    // 全天事件用本地日期，转 UTC 会因时区偏移落到前一天
    dtstart = `DTSTART;VALUE=DATE:${formatICalDate(start, true)}`
    dtend = `DTEND;VALUE=DATE:${formatICalDate(end, true)}`
  } else {
    dtstart = `DTSTART:${formatICalDateUTC(start)}`
    dtend = `DTEND:${formatICalDateUTC(end)}`
  }
  
  let ical = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//SailFish//Calendar//EN
BEGIN:VEVENT
UID:${uid}
DTSTAMP:${dtstamp}
${dtstart}
${dtend}
SUMMARY:${escapeICalText(title)}`

  if (location) {
    ical += `\nLOCATION:${escapeICalText(location)}`
  }
  
  if (description) {
    ical += `\nDESCRIPTION:${escapeICalText(description)}`
  }
  
  if (reminderMinutes && reminderMinutes > 0) {
    ical += `
BEGIN:VALARM
TRIGGER:-PT${reminderMinutes}M
ACTION:DISPLAY
DESCRIPTION:Reminder
END:VALARM`
  } else if (alarmBlock) {
    ical += `\n${alarmBlock}`
  }
  
  if (rrule) {
    ical += `\nRRULE:${rrule}`
  }
  
  ical += `
END:VEVENT
END:VCALENDAR`

  // 按规范：每行以回车换行结尾，超过 75 字节的行折叠
  return ical.split(/\r?\n/).map(foldICalLine).join('\r\n') + '\r\n'
}

/**
 * 格式化日期为 iCalendar 格式
 */
function formatICalDate(date: Date, dateOnly: boolean): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  
  if (dateOnly) {
    return `${year}${month}${day}`
  }
  
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  const second = String(date.getSeconds()).padStart(2, '0')
  
  return `${year}${month}${day}T${hour}${minute}${second}`
}

/**
 * 格式化日期为 iCalendar UTC 格式（用于 CalDAV 查询）
 */
function formatICalDateUTC(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  const hour = String(date.getUTCHours()).padStart(2, '0')
  const minute = String(date.getUTCMinutes()).padStart(2, '0')
  const second = String(date.getUTCSeconds()).padStart(2, '0')
  
  return `${year}${month}${day}T${hour}${minute}${second}Z`
}

/**
 * 生成唯一 UID
 */
export function generateUID(): string {
  const timestamp = Date.now().toString(36)
  const random = Math.random().toString(36).substring(2, 10)
  return `${timestamp}-${random}@sfterminal`
}

/**
 * 格式化日期显示
 */
function formatDate(date: Date): string {
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
}

/**
 * 格式化时间显示
 */
function formatTime(date: Date): string {
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  })
}

/**
 * 格式化日期时间显示
 */
function formatDateTime(date: Date): string {
  return `${formatDate(date)} ${formatTime(date)}`
}

/**
 * 截断输出
 */
function truncateOutput(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return text.slice(0, maxLength) + '\n\n... (' + t('calendar.output_truncated') + ')'
}

// ============ 待办事项辅助函数 ============

/**
 * 通过待办 UID 直接获取单个待办事项
 */
async function fetchTodoByUid(
  calendarId: string,
  todoUid: string,
  session: import('./session').CalendarSession
): Promise<{ url: string; etag?: string; data: string } | null> {
  const credential = await getCalendarCredential(session.accountId)
  if (!credential) return null

  const authHeader = `Basic ${Buffer.from(`${session.username}:${credential}`).toString('base64')}`

  // 尝试多种 URL 格式（与事件相同的策略）
  const possibleUrls = [
    `${calendarId}${todoUid}.ics`,
    `${calendarId}${encodeURIComponent(todoUid)}.ics`,
    `${calendarId.replace(/\/$/, '')}/${todoUid}.ics`,
    `${calendarId.replace(/\/$/, '')}/${encodeURIComponent(todoUid)}.ics`
  ]

  for (const todoUrl of possibleUrls) {
    try {
      const response = await fetch(todoUrl, {
        method: 'GET',
        headers: { 'Authorization': authHeader },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })

      if (response.ok) {
        const data = await response.text()
        if (data.includes('VTODO')) {
          return {
            url: todoUrl,
            etag: response.headers.get('etag') || undefined,
            data
          }
        }
      }
    } catch {
      // 继续尝试下一个 URL
    }
  }

  // 如果直接 URL 不行，使用 REPORT 查询
  try {
    const reportBody = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VTODO">
        <C:prop-filter name="UID">
          <C:text-match collation="i;octet">${todoUid}</C:text-match>
        </C:prop-filter>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

    const response = await fetch(calendarId, {
      method: 'REPORT',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        'Depth': '1'
      },
      body: reportBody,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })

    if (response.status === 207) {
      const responseText = await response.text()
      const found = readReportResource(responseText, calendarId, 'VTODO')
      if (found) return found
    }
  } catch {
    // REPORT 失败
  }

  return null
}

/**
 * 解析 iCalendar VTODO 数据
 */
function parseICalTodo(icalData: string | undefined, url?: string, etag?: string): CalendarTodo | null {
  if (!icalData) return null

  try {
    // 处理折叠行
    const unfoldedData = icalData.replace(/\r?\n[ \t]/g, '')
    const lines = unfoldedData.split(/\r?\n/)

    let uid = ''
    let summary = ''
    let due = ''
    let dueTzid = ''
    let dtstart = ''
    let dtstartTzid = ''
    let completedDate = ''
    let priority = 0
    let status = ''
    let percentComplete = -1
    let description = ''
    let categories = ''
    let inVTodo = false

    const extractTzid = (line: string): string => {
      const tzidMatch = line.match(/TZID=([^:;]+)/)
      return tzidMatch ? tzidMatch[1] : ''
    }

    for (const line of lines) {
      if (line.startsWith('BEGIN:VTODO')) {
        inVTodo = true
        continue
      }
      if (line.startsWith('END:VTODO')) {
        break
      }
      if (!inVTodo) continue

      if (line.startsWith('UID:')) {
        uid = line.substring(4).trim()
      } else if (line.startsWith('SUMMARY')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          summary = unescapeICalText(line.substring(colonIdx + 1).trim())
        }
      } else if (line.startsWith('DUE')) {
        const match = line.match(/DUE[^:]*:(.+)/)
        if (match) {
          due = match[1].trim()
          dueTzid = extractTzid(line)
        }
      } else if (line.startsWith('DTSTART')) {
        const match = line.match(/DTSTART[^:]*:(.+)/)
        if (match) {
          dtstart = match[1].trim()
          dtstartTzid = extractTzid(line)
        }
      } else if (line.startsWith('COMPLETED')) {
        const match = line.match(/COMPLETED[^:]*:(.+)/)
        if (match) {
          completedDate = match[1].trim()
        }
      } else if (line.startsWith('PRIORITY:')) {
        priority = parseInt(line.substring(9).trim()) || 0
      } else if (line.startsWith('STATUS:')) {
        status = line.substring(7).trim()
      } else if (line.startsWith('PERCENT-COMPLETE:')) {
        percentComplete = parseInt(line.substring(17).trim()) || 0
      } else if (line.startsWith('DESCRIPTION')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          description = unescapeICalText(line.substring(colonIdx + 1).trim())
        }
      } else if (line.startsWith('CATEGORIES')) {
        const colonIdx = line.indexOf(':')
        if (colonIdx !== -1) {
          categories = line.substring(colonIdx + 1).trim()
        }
      }
    }

    if (!uid) return null

    if (!summary) {
      summary = '(无标题)'
    }

    // 映射 iCal STATUS 到内部状态
    const statusMap: Record<string, CalendarTodo['status']> = {
      'NEEDS-ACTION': 'needs-action',
      'IN-PROCESS': 'in-process',
      'COMPLETED': 'completed',
      'CANCELLED': 'cancelled'
    }

    // 按未转义的逗号分割（即不是 \, 的逗号），然后反转义
    const parsedCategories = categories
      ? categories.split(/(?<!\\),/).map(c => unescapeICalText(c.trim())).filter(Boolean)
      : undefined

    return {
      uid,
      title: summary,
      due: due ? parseICalDate(due, dueTzid) : undefined,
      start: dtstart ? parseICalDate(dtstart, dtstartTzid) : undefined,
      completed: completedDate ? parseICalDate(completedDate) : undefined,
      priority: priority || undefined,
      status: statusMap[status] || 'needs-action',
      percentComplete: percentComplete >= 0 ? percentComplete : undefined,
      description: description || undefined,
      categories: parsedCategories,
      url,
      etag
    }
  } catch (error) {
    log.error('Failed to parse iCal todo:', error, 'Data:', icalData?.substring(0, 500))
    return null
  }
}

/**
 * 构建 iCalendar VTODO 数据
 */
function buildICalTodo(params: {
  uid: string
  title: string
  due?: Date
  start?: Date
  priority?: number
  status?: CalendarTodo['status']
  percentComplete?: number
  description?: string
  categories?: string[]
}): string {
  const { uid, title, due, start, priority, status, percentComplete, description, categories } = params

  const now = new Date()
  const dtstamp = formatICalDate(now, false)

  let ical = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//SailFish//Calendar//EN
BEGIN:VTODO
UID:${uid}
DTSTAMP:${dtstamp}
SUMMARY:${escapeICalText(title)}`

  if (start) {
    ical += `\nDTSTART:${formatICalDate(start, false)}`
  }

  if (due) {
    ical += `\nDUE:${formatICalDate(due, false)}`
  }

  if (priority !== undefined && priority > 0) {
    ical += `\nPRIORITY:${priority}`
  }

  // 映射状态到 iCal 格式
  const statusICalMap: Record<string, string> = {
    'needs-action': 'NEEDS-ACTION',
    'in-process': 'IN-PROCESS',
    'completed': 'COMPLETED',
    'cancelled': 'CANCELLED'
  }
  if (status) {
    ical += `\nSTATUS:${statusICalMap[status] || 'NEEDS-ACTION'}`
  }

  if (percentComplete !== undefined && percentComplete >= 0) {
    ical += `\nPERCENT-COMPLETE:${percentComplete}`
  }

  // 如果状态为完成，添加完成时间
  if (status === 'completed') {
    ical += `\nCOMPLETED:${formatICalDate(now, false)}`
  }

  if (description) {
    ical += `\nDESCRIPTION:${escapeICalText(description)}`
  }

  if (categories?.length) {
    ical += `\nCATEGORIES:${categories.map(c => escapeICalText(c)).join(',')}`
  }

  ical += `
END:VTODO
END:VCALENDAR`

  return ical
}

/**
 * 格式化优先级显示
 */
function formatPriority(priority: number): string {
  if (priority >= 1 && priority <= 4) return '🔴 ' + t('calendar.todo_priority_high')
  if (priority === 5) return '🟡 ' + t('calendar.todo_priority_medium')
  if (priority >= 6 && priority <= 9) return '🔵 ' + t('calendar.todo_priority_low')
  return ''
}

/**
 * 格式化待办状态显示
 */
function formatTodoStatus(status?: string): string {
  switch (status) {
    case 'needs-action': return t('calendar.todo_status_needs_action')
    case 'in-process': return t('calendar.todo_status_in_process')
    case 'completed': return t('calendar.todo_status_completed')
    case 'cancelled': return t('calendar.todo_status_cancelled')
    default: return t('calendar.todo_status_needs_action')
  }
}
