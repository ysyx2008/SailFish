import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetCredential } = vi.hoisted(() => ({
  mockGetCredential: vi.fn(),
}))

vi.mock('../../../../credential.service', () => ({
  getCalendarCredential: mockGetCredential,
}))

import {
  clearCalendarCache,
  setCalendarCacheDir,
  setCachedCalendars,
  setCalendarSyncMeta,
  upsertCachedCalendarEvent,
} from '../cache'
import {
  closeAllSessions,
  createSession,
  getActiveAccountId,
  isSessionOpen,
} from '../session'
import { executeCalendarTool, setCalendarAccounts } from '../executor'
import type { AgentConfig } from '../../types'
import type { ToolExecutorConfig } from '../../tool-executor'

function makeExecutor(): ToolExecutorConfig {
  return {
    addStep: vi.fn(),
    waitForConfirmation: vi.fn(async () => true),
    terminalService: { getTerminalType: () => 'assistant' },
  } as any
}

const freeConfig: AgentConfig = {
  executionMode: 'free',
} as AgentConfig

const ICS_WORK = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:work-evt-1',
  'SUMMARY:工作周会',
  'DTSTART:20261218T020000Z',
  'DTEND:20261218T030000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

const ICS_HOME = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:home-evt-1',
  'SUMMARY:家庭聚餐',
  'DTSTART:20261218T110000Z',
  'DTEND:20261218T120000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

describe('calendar multi-account aggregation & routing', () => {
  let tmpDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    await closeAllSessions()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cal-multi-'))
    setCalendarCacheDir(tmpDir)

    setCalendarAccounts([
      { id: 'cal-acc-1', name: '企业微信', provider: 'wecom', username: 'work@corp.com' },
      { id: 'cal-acc-2', name: '个人 iCloud', provider: 'icloud', username: 'me@icloud.com' },
    ])
    mockGetCredential.mockImplementation(async (id: string) => `secret-${id}`)

    const now = Date.now()
    setCachedCalendars('cal-acc-1', [
      { id: 'https://caldav.wecom.work/cals/work/', name: '工作日历', url: 'https://caldav.wecom.work/cals/work/', readonly: false },
    ])
    setCalendarSyncMeta('cal-acc-1', 'https://caldav.wecom.work/cals/work/', { syncedAt: now })
    upsertCachedCalendarEvent('cal-acc-1', 'https://caldav.wecom.work/cals/work/', {
      url: 'https://caldav.wecom.work/cals/work/work-evt-1.ics',
      etag: '"e1"',
      data: ICS_WORK,
    })

    setCachedCalendars('cal-acc-2', [
      { id: 'https://caldav.icloud.com/cals/home/', name: '个人日历', url: 'https://caldav.icloud.com/cals/home/', readonly: false },
    ])
    setCalendarSyncMeta('cal-acc-2', 'https://caldav.icloud.com/cals/home/', { syncedAt: now })
    upsertCachedCalendarEvent('cal-acc-2', 'https://caldav.icloud.com/cals/home/', {
      url: 'https://caldav.icloud.com/cals/home/home-evt-1.ics',
      etag: '"e2"',
      data: ICS_HOME,
    })
  })

  afterEach(async () => {
    await closeAllSessions()
    setCalendarAccounts([])
    clearCalendarCache()
    setCalendarCacheDir(null)
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('lists calendars from all configured accounts when account_id is omitted', async () => {
    const res = await executeCalendarTool('calendar_list', 'tab-1', {}, 't1', freeConfig, makeExecutor())
    expect(res.success).toBe(true)
    expect(res.output).toContain('工作日历')
    expect(res.output).toContain('cal-acc-1')
    expect(res.output).toContain('个人日历')
    expect(res.output).toContain('cal-acc-2')
  })

  it('aggregates events across all accounts when listing by date range without account_id', async () => {
    const res = await executeCalendarTool(
      'calendar_list',
      'tab-1',
      { start_date: '2026-12-18', end_date: '2026-12-18' },
      't2',
      freeConfig,
      makeExecutor()
    )
    expect(res.success).toBe(true)
    expect(res.output).toContain('工作周会')
    expect(res.output).toContain('家庭聚餐')
    expect(res.output).toContain('企业微信')
    expect(res.output).toContain('个人 iCloud')
  })

  it('still returns events from healthy accounts when one account has missing credentials', async () => {
    mockGetCredential.mockImplementation(async (id: string) => (id === 'cal-acc-2' ? 'secret-2' : null))
    const res = await executeCalendarTool(
      'calendar_list',
      'tab-1',
      { start_date: '2026-12-18', end_date: '2026-12-18' },
      't3',
      freeConfig,
      makeExecutor()
    )
    expect(res.success).toBe(true)
    expect(res.output).toContain('家庭聚餐')
    expect(res.output).toContain('企业微信')
  })

  it('routes to the owning account automatically when only calendar_id is provided', async () => {
    // 即使当前活动会话是 cal-acc-1，传 cal-acc-2 的 calendar_id 仍应查到个人日历事件
    createSession('cal-acc-1', '企业微信', 'work@corp.com', null, [
      { id: 'https://caldav.wecom.work/cals/work/', name: '工作日历', url: 'https://caldav.wecom.work/cals/work/', readonly: false },
    ])
    expect(getActiveAccountId()).toBe('cal-acc-1')

    const res = await executeCalendarTool(
      'calendar_list',
      'tab-1',
      { calendar_id: 'https://caldav.icloud.com/cals/home/', start_date: '2026-12-18', end_date: '2026-12-18' },
      't4',
      freeConfig,
      makeExecutor()
    )
    expect(res.success).toBe(true)
    expect(res.output).toContain('家庭聚餐')
    expect(res.output).not.toContain('工作周会')
  })

  it('closes session and clears disk cache when an account is removed', async () => {
    createSession('cal-acc-2', '个人 iCloud', 'me@icloud.com', null, [])
    const cacheFile = path.join(tmpDir, 'cal-acc-2.json')
    expect(fs.existsSync(cacheFile)).toBe(true)

    setCalendarAccounts([
      { id: 'cal-acc-1', name: '企业微信', provider: 'wecom', username: 'work@corp.com' },
    ])
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(isSessionOpen('cal-acc-2')).toBe(false)
    expect(fs.existsSync(cacheFile)).toBe(false)
  })

  it('clears disk cache when an account changes serverUrl or username', async () => {
    const cacheFile = path.join(tmpDir, 'cal-acc-1.json')
    expect(fs.existsSync(cacheFile)).toBe(true)

    setCalendarAccounts([
      { id: 'cal-acc-1', name: '企业微信', provider: 'wecom', username: 'new-work@corp.com' },
      { id: 'cal-acc-2', name: '个人 iCloud', provider: 'icloud', username: 'me@icloud.com' },
    ])
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(fs.existsSync(cacheFile)).toBe(false)
  })
})
