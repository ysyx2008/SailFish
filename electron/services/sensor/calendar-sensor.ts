/**
 * Calendar Sensor - 日历事件感知器（CalDAV + 本地 .ics 双模式）
 *
 * 优先使用 CalDAV 轮询已配置的日历账户获取事件，
 * 无账户时回退到扫描本地 .ics 文件。
 *
 * 产生两类事件：
 * - upcoming：日历事件即将开始（在 beforeMinutes 窗口内）
 * - changed：检测到新增或取消的日历事件
 *
 * 设计原则：纯确定性逻辑，不消耗 AI 资源。
 */
import * as fs from 'fs'
import * as path from 'path'
import type { Sensor, SensorEvent, EventBus } from './types'
import { createLogger } from '../../utils/logger'
import { getAccountLastSyncedAt, getCachedCalendars, setCachedCalendars } from '../agent/skills/calendar/cache'
import { expandICalEventsInRange, syncCalendarViaPropfindCache } from '../agent/skills/calendar/executor'

const log = createLogger('CalendarSensor')

interface CalendarEvent {
  uid: string
  summary: string
  description?: string
  location?: string
  dtstart: Date
  dtend?: Date
  account?: string
}

interface CalendarTarget {
  watchId: string
  icsPath?: string
  beforeMinutes: number
}

export interface CalendarAccountInfo {
  accountId: string
  name: string
  provider: string
  username: string
  serverUrl?: string
}

export type CalendarCredentialGetter = (accountId: string) => Promise<string | null>

interface AccountState {
  account: CalendarAccountInfo
  client: any
  authHeader: string
  calendars: any[]
  lastKnownUids: Set<string>
  connected: boolean
}

export const DEFAULT_CALENDAR_SYNC_INTERVAL_MINUTES = 15
const ALREADY_NOTIFIED_TTL_MS = 24 * 60 * 60 * 1000
const LOOKAHEAD_MS = 24 * 60 * 60 * 1000

let tsdavModule: typeof import('tsdav') | null = null

async function loadTsdav(): Promise<typeof import('tsdav')> {
  if (!tsdavModule) {
    tsdavModule = await import('tsdav')
  }
  return tsdavModule
}

export class CalendarSensor implements Sensor {
  readonly id = 'calendar'
  readonly name = 'Calendar'

  private _running = false
  private eventBus: EventBus
  private targets: Map<string, CalendarTarget> = new Map()
  private checkTimer: NodeJS.Timeout | null = null
  private syncIntervalMinutes = DEFAULT_CALENDAR_SYNC_INTERVAL_MINUTES
  private notifiedEvents: Map<string, number> = new Map()

  private accounts: CalendarAccountInfo[] = []
  private getCredential: CalendarCredentialGetter | null = null
  private accountStates: Map<string, AccountState> = new Map()
  private accountGenerations: Map<string, number> = new Map()

  get running(): boolean {
    return this._running
  }

  constructor(eventBus: EventBus) {
    this.eventBus = eventBus
  }

  private isAccountConfigChanged(prev: CalendarAccountInfo, next: CalendarAccountInfo): boolean {
    return (
      prev.name !== next.name ||
      prev.provider !== next.provider ||
      prev.username !== next.username ||
      (prev.serverUrl || '') !== (next.serverUrl || '')
    )
  }

  /**
   * 配置日历账户列表（CalDAV）。
   * 如果 Sensor 已运行，会热更新连接（停掉移除的、重连修改过的、连接新增的）。
   */
  async configureAccounts(accounts: CalendarAccountInfo[], getCredential: CalendarCredentialGetter): Promise<void> {
    this.getCredential = getCredential

    const oldMap = new Map(this.accounts.map(a => [a.accountId, a]))
    const newIds = new Set(accounts.map(a => a.accountId))

    const removed = this.accounts.filter(a => !newIds.has(a.accountId))
    const added = accounts.filter(a => !oldMap.has(a.accountId))
    const updated = accounts.filter(a => {
      const prev = oldMap.get(a.accountId)
      return prev ? this.isAccountConfigChanged(prev, a) : false
    })

    this.accounts = accounts

    if (this._running) {
      for (const acct of removed) {
        this.disconnectAccount(acct.accountId)
      }
      for (const acct of updated) {
        this.disconnectAccount(acct.accountId)
        await this.connectAccount(acct)
      }
      for (const acct of added) {
        await this.connectAccount(acct)
      }
    }

    log.info(`Configured ${accounts.length} account(s) (added=${added.length}, updated=${updated.length}, removed=${removed.length})`)
  }

  /** 凭据更新后热重连单个账户 */
  async reconnectAccount(accountId: string): Promise<void> {
    if (!this._running) return
    const acct = this.accounts.find(a => a.accountId === accountId)
    if (!acct) return
    this.disconnectAccount(accountId)
    await this.connectAccount(acct)
  }

  addTarget(watchId: string, target: Omit<CalendarTarget, 'watchId'>): void {
    this.targets.set(watchId, { ...target, watchId })
  }

  removeTarget(watchId: string): void {
    this.targets.delete(watchId)
  }

  getTargetCount(): number {
    return this.targets.size
  }

  shouldAutoStart(): boolean {
    return this.targets.size > 0 || this.accounts.length > 0
  }

  async start(): Promise<void> {
    if (this._running) return
    this._running = true

    // 并行连接所有已配置的 CalDAV 账户，避免单个超时阻塞其他账户
    await Promise.allSettled(this.accounts.map(acct => this.connectAccount(acct)))

    this.restartSyncTimer()
    if (this.syncIntervalMinutes > 0) {
      await this.checkUpcomingEvents()
    }

    log.info(`Started with ${this.accounts.length} CalDAV account(s), ${this.targets.size} target(s), interval=${this.syncIntervalMinutes}min`)
  }

  /** 动态调整后台同步间隔（分钟；0 表示仅手动同步） */
  setSyncIntervalMinutes(minutes: number): void {
    const normalized = Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : DEFAULT_CALENDAR_SYNC_INTERVAL_MINUTES
    this.syncIntervalMinutes = normalized
    if (this._running) {
      this.restartSyncTimer()
    }
    log.info(`Sync interval updated to ${normalized} min`)
  }

  getSyncIntervalMinutes(): number {
    return this.syncIntervalMinutes
  }

  getLastSyncedAt(): number | null {
    let latest = 0
    for (const acct of this.accounts) {
      const ts = getAccountLastSyncedAt(acct.accountId)
      if (ts && ts > latest) latest = ts
    }
    return latest > 0 ? latest : null
  }

  /** 立即执行一次全账户增量同步（供设置页「立即同步」按钮调用） */
  async syncNow(): Promise<{ syncedAccounts: number; syncedAt: number }> {
    for (const acct of this.accounts) {
      if (!this.accountStates.has(acct.accountId)) {
        await this.connectAccount(acct)
      }
    }
    await this.checkCalDAVEvents()
    const syncedAt = this.getLastSyncedAt() || Date.now()
    return { syncedAccounts: this.accountStates.size, syncedAt }
  }

  private restartSyncTimer(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer)
      this.checkTimer = null
    }
    if (this.syncIntervalMinutes > 0) {
      this.checkTimer = setInterval(
        () => this.checkUpcomingEvents(),
        this.syncIntervalMinutes * 60 * 1000
      )
    }
  }

  async stop(): Promise<void> {
    if (!this._running) return
    this._running = false

    if (this.checkTimer) {
      clearInterval(this.checkTimer)
      this.checkTimer = null
    }

    for (const id of this.accountStates.keys()) {
      this.disconnectAccount(id)
    }

    log.info('Stopped')
  }

  getAccountStatuses(): Array<{ accountId: string; name: string; connected: boolean }> {
    return this.accounts.map(a => ({
      accountId: a.accountId,
      name: a.name,
      connected: this.accountStates.get(a.accountId)?.connected ?? false
    }))
  }

  // ==================== CalDAV 账户管理 ====================

  private bumpGeneration(accountId: string): number {
    const next = (this.accountGenerations.get(accountId) || 0) + 1
    this.accountGenerations.set(accountId, next)
    return next
  }

  private isGenerationCurrent(accountId: string, gen: number): boolean {
    return this._running && this.accountGenerations.get(accountId) === gen
  }

  private async connectAccount(account: CalendarAccountInfo): Promise<void> {
    if (!this.getCredential || !this._running) return
    if (this.accountStates.has(account.accountId)) return

    const gen = this.bumpGeneration(account.accountId)

    const credential = await this.getCredential(account.accountId)
    if (!this.isGenerationCurrent(account.accountId, gen)) return
    if (!credential) {
      log.error(`No credential for ${account.name}`)
      return
    }

    const authHeader = `Basic ${Buffer.from(`${account.username}:${credential}`).toString('base64')}`

    // 优先使用本地已缓存的日历列表，避免启动时重复执行 login + fetchCalendars
    const cachedCals = getCachedCalendars(account.accountId)
    if (cachedCals && cachedCals.length > 0) {
      if (!this.isGenerationCurrent(account.accountId, gen)) return
      this.accountStates.set(account.accountId, {
        account,
        client: null,
        authHeader,
        calendars: cachedCals.map(c => ({ url: c.url || c.id, displayName: c.name })),
        lastKnownUids: new Set(),
        connected: true
      })
      log.info(`Connected to ${account.name} using cached calendar list (${cachedCals.length} calendars)`)
      return
    }

    try {
      const tsdav = await loadTsdav()
      if (!this.isGenerationCurrent(account.accountId, gen)) return

      const serverUrl = this.resolveServerUrl(account)
      if (!serverUrl) {
        // 配置缺失时跳过该账户，避免持续输出 error 干扰终端
        log.warn(`Skip account without server URL: ${account.name} (provider=${account.provider})`)
        return
      }

      const client = new tsdav.DAVClient({
        serverUrl,
        credentials: {
          username: account.username,
          password: credential
        },
        authMethod: 'Basic',
        defaultAccountType: 'caldav'
      })

      await client.login()
      if (!this.isGenerationCurrent(account.accountId, gen)) return
      const calendars = await client.fetchCalendars()
      if (!this.isGenerationCurrent(account.accountId, gen)) return

      if (calendars.length > 0) {
        setCachedCalendars(
          account.accountId,
          calendars.map(cal => ({
            id: cal.url || '',
            name: typeof cal.displayName === 'string' ? cal.displayName : (cal.url || ''),
            description: typeof cal.description === 'string' ? cal.description : undefined,
            color: typeof cal.calendarColor === 'string' ? cal.calendarColor : undefined,
            readonly: false,
            url: cal.url
          }))
        )
      }

      this.accountStates.set(account.accountId, {
        account,
        client,
        authHeader,
        calendars,
        lastKnownUids: new Set(),
        connected: true
      })

      log.info(`Connected to ${account.name} (${calendars.length} calendars)`)
    } catch (err) {
      if (!this.isGenerationCurrent(account.accountId, gen)) return
      log.error(`Failed to connect ${account.name}:`, err)
    }
  }

  private disconnectAccount(accountId: string): void {
    this.bumpGeneration(accountId)
    this.accountStates.delete(accountId)
  }

  private resolveServerUrl(account: CalendarAccountInfo): string {
    if (account.serverUrl) return account.serverUrl

    const configs: Record<string, string> = {
      google: 'https://apidata.googleusercontent.com/caldav/v2',
      icloud: 'https://caldav.icloud.com',
      outlook: 'https://outlook.office365.com/caldav',
      wecom: 'https://caldav.wecom.work',
      fastmail: 'https://caldav.fastmail.com/dav'
    }
    return configs[account.provider] || ''
  }

  // ==================== 事件检查 ====================

  private async checkUpcomingEvents(): Promise<void> {
    this.cleanupOldNotifications()

    // CalDAV 模式
    if (this.accountStates.size > 0) {
      await this.checkCalDAVEvents()
    }

    // 本地 .ics 模式（Watch target 指定了 icsPath 的情况）
    await this.checkLocalIcsEvents()
  }

  private async checkCalDAVEvents(): Promise<void> {
    const now = new Date()
    const timeMin = now.toISOString()
    const timeMax = new Date(now.getTime() + LOOKAHEAD_MS).toISOString()

    for (const [accountId, state] of this.accountStates) {
      try {
        const events = await this.fetchCalDAVEvents(state, timeMin, timeMax)
        const currentUids = new Set(events.map(e => e.uid))

        // 检测新增事件
        for (const evt of events) {
          if (!state.lastKnownUids.has(evt.uid)) {
            this.emitChangedEvent(evt, 'added', accountId)
          }
        }

        // 检测取消事件
        for (const uid of state.lastKnownUids) {
          if (!currentUids.has(uid)) {
            this.emitChangedEvent({ uid, summary: '(removed)', dtstart: now }, 'removed', accountId)
          }
        }

        // 检测即将开始的事件
        for (const evt of events) {
          this.checkAndEmitUpcoming(evt, accountId)
        }

        state.lastKnownUids = currentUids
      } catch (err) {
        log.error(`CalDAV poll error (${state.account.name}):`, err)
        state.connected = false
        // 尝试重连
        this.accountStates.delete(accountId)
        await this.connectAccount(state.account)
      }
    }
  }

  private async fetchCalDAVEvents(state: AccountState, timeMin: string, timeMax: string): Promise<CalendarEvent[]> {
    const events: CalendarEvent[] = []
    const preferPropfindCache = state.account.provider === 'wecom' || !state.client

    if (preferPropfindCache) {
      const perCal = await Promise.all(
        state.calendars.map(async (calendar) => {
          const calUrl = calendar?.url
          if (!calUrl) return [] as CalendarEvent[]
          try {
            const syncRes = await syncCalendarViaPropfindCache(
              state.account.accountId,
              calUrl,
              state.authHeader,
              { forceRefresh: false, swrMs: 0 }
            )
            const list: CalendarEvent[] = []
            for (const obj of syncRes.objects) {
              list.push(...this.parseVCalendarData(obj.data, state.account.name))
            }
            return list
          } catch (err) {
            log.warn(`Failed to sync calendar via PROPFIND cache:`, err instanceof Error ? err.message : err)
            return [] as CalendarEvent[]
          }
        })
      )
      for (const list of perCal) events.push(...list)
      return events
    }

    const tsdav = await loadTsdav()

    for (const calendar of state.calendars) {
      try {
        const objects = await tsdav.fetchCalendarObjects({
          calendar: calendar as any,
          timeRange: { start: timeMin, end: timeMax },
          headers: (state.client as any).authHeaders
        })

        for (const obj of objects) {
          const parsed = this.parseVCalendarData(obj.data, state.account.name)
          events.push(...parsed)
        }
      } catch (err) {
        // 标准 fetchCalendarObjects 失败时降级到 PROPFIND + ETag 增量缓存
        const calUrl = calendar?.url
        if (calUrl) {
          const syncRes = await syncCalendarViaPropfindCache(
            state.account.accountId,
            calUrl,
            state.authHeader
          )
          for (const obj of syncRes.objects) {
            events.push(...this.parseVCalendarData(obj.data, state.account.name))
          }
        } else {
          log.warn(`Failed to fetch calendar objects:`, err instanceof Error ? err.message : err)
        }
      }
    }

    return events
  }

  /** 从 VCALENDAR data 字符串中精确展开未来 LOOKAHEAD 窗口内的场次（支持 RRULE/EXDATE/RECURRENCE-ID） */
  private parseVCalendarData(data: string, accountName?: string): CalendarEvent[] {
    if (!data) return []

    const nowMs = Date.now()
    const maxMs = nowMs + LOOKAHEAD_MS
    const expanded = expandICalEventsInRange(data, nowMs, maxMs)
    const events: CalendarEvent[] = []

    for (const ev of expanded) {
      const startMs = ev.start.getTime()
      if (startMs < nowMs || startMs > maxMs) continue
      events.push({
        uid: ev.uid,
        summary: ev.title,
        description: ev.description,
        location: ev.location,
        dtstart: ev.start,
        dtend: ev.end,
        account: accountName
      })
    }

    return events
  }

  private checkAndEmitUpcoming(evt: CalendarEvent, _accountId: string): void {
    const now = new Date()
    const DEFAULT_BEFORE_MIN = 15

    // 有 Watch target 时按各自配置发送；无 target 时用默认窗口发给唤醒 batch
    const entries: Array<{ watchId?: string; beforeMinutes: number }> =
      this.targets.size > 0
        ? Array.from(this.targets.entries()).map(([wid, t]) => ({ watchId: wid, beforeMinutes: t.beforeMinutes || DEFAULT_BEFORE_MIN }))
        : [{ beforeMinutes: DEFAULT_BEFORE_MIN }]

    for (const { watchId, beforeMinutes } of entries) {
      const timeDiff = evt.dtstart.getTime() - now.getTime()
      const notifyKey = `${watchId ?? 'global'}:${evt.uid}:${evt.dtstart.getTime()}`

      if (timeDiff > 0 && timeDiff <= beforeMinutes * 60 * 1000 && !this.notifiedEvents.has(notifyKey)) {
        this.notifiedEvents.set(notifyKey, Date.now())

        const event: SensorEvent = {
          id: `cal-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'calendar',
          source: this.id,
          timestamp: Date.now(),
          watchId,
          payload: {
            uid: evt.uid,
            summary: evt.summary,
            description: evt.description,
            location: evt.location,
            startsAt: evt.dtstart.toISOString(),
            endsAt: evt.dtend?.toISOString(),
            minutesUntilStart: Math.round(timeDiff / 60000),
            account: evt.account,
            eventType: 'upcoming'
          },
          priority: timeDiff <= 5 * 60 * 1000 ? 'high' : 'normal'
        }

        if (watchId) {
          log.info(`Upcoming: "${evt.summary}" in ${Math.round(timeDiff / 60000)}min`)
        }
        this.eventBus.emit(event)
      }
    }
  }

  private emitChangedEvent(evt: CalendarEvent, changeType: 'added' | 'removed', accountId: string): void {
    const event: SensorEvent = {
      id: `cal-chg-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
      type: 'calendar',
      source: this.id,
      timestamp: Date.now(),
      payload: {
        uid: evt.uid,
        summary: evt.summary,
        description: evt.description,
        location: evt.location,
        startsAt: evt.dtstart.toISOString(),
        endsAt: evt.dtend?.toISOString(),
        account: evt.account || accountId,
        eventType: 'changed',
        changeType
      },
      priority: 'normal'
    }

    log.info(`Event ${changeType}: "${evt.summary}"`)
    this.eventBus.emit(event)
  }

  // ==================== 本地 .ics 回退 ====================

  private async checkLocalIcsEvents(): Promise<void> {
    for (const [watchId, target] of this.targets) {
      if (!target.icsPath && this.accountStates.size > 0) continue

      try {
        const icsFiles = this.findIcsFiles(target.icsPath)
        const now = new Date()
        const windowMs = target.beforeMinutes * 60 * 1000

        for (const icsFile of icsFiles) {
          const events = this.parseIcsFile(icsFile)

          for (const calEvent of events) {
            const timeDiff = calEvent.dtstart.getTime() - now.getTime()
            const notifyKey = `${watchId}:${calEvent.uid}:${calEvent.dtstart.getTime()}`

            if (timeDiff > 0 && timeDiff <= windowMs && !this.notifiedEvents.has(notifyKey)) {
              this.notifiedEvents.set(notifyKey, Date.now())

              const event: SensorEvent = {
                id: `cal-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
                type: 'calendar',
                source: this.id,
                timestamp: Date.now(),
                watchId,
                payload: {
                  uid: calEvent.uid,
                  summary: calEvent.summary,
                  description: calEvent.description,
                  location: calEvent.location,
                  startsAt: calEvent.dtstart.toISOString(),
                  endsAt: calEvent.dtend?.toISOString(),
                  minutesUntilStart: Math.round(timeDiff / 60000),
                  icsFile,
                  eventType: 'upcoming'
                },
                priority: timeDiff <= 5 * 60 * 1000 ? 'high' : 'normal'
              }

              this.eventBus.emit(event)
            }
          }
        }
      } catch (err) {
        log.error(`Error checking local ICS for watch ${watchId}:`, err)
      }
    }
  }

  // ==================== .ics 文件解析 ====================

  private findIcsFiles(icsPath?: string): string[] {
    if (!icsPath) {
      return this.findSystemCalendarFiles()
    }

    try {
      const resolved = path.resolve(icsPath)
      const stat = fs.statSync(resolved)

      if (stat.isFile() && resolved.endsWith('.ics')) {
        return [resolved]
      }

      if (stat.isDirectory()) {
        return fs.readdirSync(resolved)
          .filter(f => f.endsWith('.ics'))
          .map(f => path.join(resolved, f))
      }
    } catch {
      // path doesn't exist
    }

    return []
  }

  private findSystemCalendarFiles(): string[] {
    const home = process.env.HOME || process.env.USERPROFILE || ''
    const candidates: string[] = []

    if (process.platform === 'darwin') {
      const calDir = path.join(home, 'Library', 'Calendars')
      if (fs.existsSync(calDir)) {
        this.walkDir(calDir, candidates, '.ics', 3)
      }
    }

    return candidates
  }

  private walkDir(dir: string, result: string[], ext: string, maxDepth: number): void {
    if (maxDepth <= 0) return
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const fullPath = path.join(dir, entry.name)
        if (entry.isFile() && entry.name.endsWith(ext)) {
          result.push(fullPath)
          if (result.length >= 200) return
        } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
          this.walkDir(fullPath, result, ext, maxDepth - 1)
        }
      }
    } catch { /* permission denied etc. */ }
  }

  private parseIcsFile(filePath: string): CalendarEvent[] {
    try {
      const content = fs.readFileSync(filePath, 'utf-8')
      return this.parseVCalendarData(content)
    } catch (err) {
      log.error(`Failed to parse ${filePath}:`, err)
      return []
    }
  }

  // ==================== 工具方法 ====================

  private cleanupOldNotifications(): void {
    const now = Date.now()
    for (const [key, timestamp] of this.notifiedEvents) {
      if (now - timestamp > ALREADY_NOTIFIED_TTL_MS) {
        this.notifiedEvents.delete(key)
      }
    }
  }
}
