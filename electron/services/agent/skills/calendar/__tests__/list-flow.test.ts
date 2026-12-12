/**
 * calendar_list 性能与展示测试：
 * 1. REPORT 返回 207 空 multistatus 时不误降级为 PROPFIND + GET / fetchCalendarObjects
 * 2. REPORT 不可用（非 207）时正常降级
 * 3. 不传 calendar_id 但传日期（或传 "all"）时一次并发查询所有日历并汇总排序
 * 4. calendar 工具元数据（parallelizable + streamDisplay 中英文展示）
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DAVClient } from 'tsdav'

vi.mock('../../../../credential.service', () => ({
  getCalendarCredential: vi.fn(async () => 'secret')
}))

import { executeCalendarTool, expandICalEventsInRange, syncCalendarViaPropfindCache } from '../executor'
import { calendarTools } from '../tools'
import { clearCalendarCache, setCalendarCacheDir } from '../cache'
import { closeAllSessions, createSession } from '../session'
import { buildPreToolCallDisplay, getMetaByName } from '../../../tool-metadata'
import { updateLocale } from '../../../i18n'
import type { AgentConfig } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'

interface RecordedReq {
  method: string
  path: string
  depth?: string
}

class FakeListCalDav {
  calendars = new Map<string, Map<string, { ics: string; etag: string }>>()
  ctags = new Map<string, string>()
  reportStatus = 207
  requests: RecordedReq[] = []
  baseUrl = ''

  private server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => this.handle(req, res))
  })

  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  reset(): void {
    this.calendars.clear()
    this.ctags.clear()
    this.reportStatus = 207
    this.requests = []
  }

  calUrl(name: string): string {
    return `${this.baseUrl}/cals/${name}/`
  }

  seed(calName: string, fileName: string, ics: string, etag = '"v1"'): void {
    let files = this.calendars.get(calName)
    if (!files) {
      files = new Map()
      this.calendars.set(calName, files)
    }
    files.set(`/cals/${calName}/${fileName}.ics`, { ics, etag })
  }

  remove(calName: string, fileName: string): void {
    this.calendars.get(calName)?.delete(`/cals/${calName}/${fileName}.ics`)
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = req.method || 'GET'
    const urlPath = new URL(req.url || '/', this.baseUrl).pathname
    const depth = typeof req.headers.depth === 'string' ? req.headers.depth : undefined
    this.requests.push({ method, path: urlPath, depth })

    const calMatch = urlPath.match(/^\/cals\/([^/]+)\/?$/)
    if (method === 'REPORT' && calMatch) {
      if (this.reportStatus !== 207) {
        res.statusCode = this.reportStatus
        res.end('Unsupported')
        return
      }
      const files = this.calendars.get(calMatch[1]) || new Map<string, { ics: string; etag: string }>()
      const responses = Array.from(files.entries()).map(([href, item]) =>
        `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:getetag>${item.etag}</D:getetag><C:calendar-data><![CDATA[${item.ics}]]></C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
      ).join('')
      res.statusCode = 207
      res.setHeader('Content-Type', 'application/xml; charset=utf-8')
      res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${responses}</D:multistatus>`)
      return
    }

    if (method === 'PROPFIND' && calMatch) {
      if (depth === '0') {
        const ctag = this.ctags.get(calMatch[1])
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        const propXml = ctag ? `<CS:getctag>${ctag}</CS:getctag>` : ''
        res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/"><D:response><D:href>${urlPath}</D:href><D:propstat><D:prop>${propXml}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
        return
      }
      const files = this.calendars.get(calMatch[1]) || new Map<string, { ics: string; etag: string }>()
      const responses = Array.from(files.entries()).map(([href, item]) =>
        `<D:response><D:href>${href}</D:href><D:propstat><D:prop><D:getetag>${item.etag}</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
      ).join('')
      res.statusCode = 207
      res.setHeader('Content-Type', 'application/xml; charset=utf-8')
      res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`)
      return
    }

    if (method === 'GET') {
      for (const files of this.calendars.values()) {
        const item = files.get(urlPath)
        if (item) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/calendar')
          res.setHeader('ETag', item.etag)
          res.end(item.ics)
          return
        }
      }
      res.statusCode = 404
      res.end('Not found')
      return
    }

    res.statusCode = 404
    res.end('Not found')
  }
}

function makeEventIcs(uid: string, title: string, startIso: string, endIso: string): string {
  const fmt = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `SUMMARY:${title}`,
    `DTSTART:${fmt(startIso)}`,
    `DTEND:${fmt(endIso)}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

const dummyConfig = {} as AgentConfig
const dummyExecutor = {
  addStep: vi.fn(),
  updateStep: vi.fn(),
  waitForConfirmation: vi.fn(async () => ({ approved: true })),
} as unknown as ToolExecutorConfig

describe('calendar_list performance & multi-calendar query', () => {
  const server = new FakeListCalDav()
  let fetchCalendarObjectsSpy: ReturnType<typeof vi.fn>
  let tmpCacheDir = ''

  beforeAll(async () => {
    tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cal-cache-test-'))
    setCalendarCacheDir(tmpCacheDir)
    await server.start()
  })

  afterAll(async () => {
    await server.stop()
    setCalendarCacheDir(null)
    fs.rmSync(tmpCacheDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    updateLocale('zh-CN')
    clearCalendarCache('acc-1')
    server.reset()
    await closeAllSessions()
    fetchCalendarObjectsSpy = vi.fn(async () => [])
    const fakeClient = {
      fetchCalendarObjects: fetchCalendarObjectsSpy,
      fetchCalendars: vi.fn(async () => []),
    } as unknown as DAVClient

    createSession(
      'acc-1',
      'Test Account',
      'user@example.com',
      fakeClient,
      [
        { id: server.calUrl('work'), name: '工作', readonly: false, url: server.calUrl('work') },
        { id: server.calUrl('home'), name: '家庭', readonly: false, url: server.calUrl('home') },
        { id: server.calUrl('empty'), name: '订阅', readonly: true, url: server.calUrl('empty') },
      ],
      [
        { url: server.calUrl('work') } as any,
        { url: server.calUrl('home') } as any,
        { url: server.calUrl('empty') } as any,
      ]
    )
  })

  afterEach(async () => {
    await closeAllSessions()
  })

  it('does NOT fallback to PROPFIND/GET/fetchCalendarObjects when REPORT returns empty 207 multistatus', async () => {
    const res = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { calendar_id: server.calUrl('empty'), start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-1',
      dummyConfig,
      dummyExecutor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('没有日程')
    expect(server.requests.filter(r => r.method === 'REPORT')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'PROPFIND')).toHaveLength(0)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(0)
    expect(fetchCalendarObjectsSpy).not.toHaveBeenCalled()
  })

  it('falls back to PROPFIND + GET when REPORT is unsupported (non-207)', async () => {
    server.reportStatus = 501
    server.seed('work', 'ev-1', makeEventIcs('ev-1', '周一早会', '2026-12-14T02:00:00Z', '2026-12-14T03:00:00Z'))

    const res = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { calendar_id: server.calUrl('work'), start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-2',
      dummyConfig,
      dummyExecutor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('周一早会')
    expect(server.requests.filter(r => r.method === 'REPORT')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)
  })

  it('queries all calendars in parallel in a single call when dates are given without calendar_id', async () => {
    server.seed('work', 'ev-late', makeEventIcs('ev-late', '下午评审', '2026-12-14T07:00:00Z', '2026-12-14T08:00:00Z'))
    server.seed('home', 'ev-early', makeEventIcs('ev-early', '送孩子上学', '2026-12-14T00:30:00Z', '2026-12-14T01:00:00Z'))

    const res = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-3',
      dummyConfig,
      dummyExecutor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('送孩子上学')
    expect(res.output).toContain('下午评审')
    expect(res.output).toContain('工作')
    expect(res.output).toContain('家庭')
    // 按时间排序：早的在前
    expect(res.output.indexOf('送孩子上学')).toBeLessThan(res.output.indexOf('下午评审'))
    // 3 个日历各发 1 次 REPORT，0 次 PROPFIND/GET
    expect(server.requests.filter(r => r.method === 'REPORT')).toHaveLength(3)
    expect(server.requests.filter(r => r.method === 'PROPFIND')).toHaveLength(0)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(0)
  })

  it('lists calendars when neither calendar_id nor dates are provided', async () => {
    const res = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      {},
      'tc-4',
      dummyConfig,
      dummyExecutor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('工作')
    expect(res.output).toContain('家庭')
    expect(res.output).toContain('订阅')
    expect(server.requests).toHaveLength(0)
  })

  it('wecom skips REPORT/fetchCalendarObjects and uses ETag local cache (0 GETs on second query, incremental fetch on change)', async () => {
    await closeAllSessions()
    const wecomSession = createSession(
      'acc-1',
      '企业微信日历',
      'user@gyzq.wecom.work',
      null,
      [
        { id: server.calUrl('work'), name: '工作日历', readonly: false, url: server.calUrl('work') },
      ],
      []
    )
    wecomSession.provider = 'wecom'

    server.seed('work', 'ev-1', makeEventIcs('ev-1', '周一早会', '2026-12-14T01:00:00Z', '2026-12-14T02:00:00Z'), '"etag-1"')
    server.seed('work', 'ev-2', makeEventIcs('ev-2', '下午评审', '2026-12-14T06:00:00Z', '2026-12-14T07:00:00Z'), '"etag-2"')

    // 第一次查询：跳过 REPORT，走 PROPFIND + 2 次 GET 并落盘缓存
    const res1 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-w1',
      dummyConfig,
      dummyExecutor
    )
    expect(res1.success).toBe(true)
    expect(res1.output).toContain('周一早会')
    expect(res1.output).toContain('下午评审')
    expect(server.requests.filter(r => r.method === 'REPORT')).toHaveLength(0)
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(2)

    // 第二次查询（不支持 ctag → SWR 新鲜期内秒出，0 次 PROPFIND、0 次 GET！）
    server.requests = []
    const res2 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-w2',
      dummyConfig,
      dummyExecutor
    )
    expect(res2.success).toBe(true)
    expect(res2.output).toContain('周一早会')
    expect(res2.output).toContain('下午评审')
    expect(server.requests).toHaveLength(0)

    // 第三次查询：ev-1 ETag 更新、ev-2 删除，传 force_refresh → 1 次 Depth:1 PROPFIND + 1 次 GET！
    server.seed('work', 'ev-1', makeEventIcs('ev-1', '周一早会（改期）', '2026-12-14T01:00:00Z', '2026-12-14T02:00:00Z'), '"etag-1-v2"')
    server.remove('work', 'ev-2')
    server.requests = []
    const res3 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14', force_refresh: true },
      'tc-w3',
      dummyConfig,
      dummyExecutor
    )
    expect(res3.success).toBe(true)
    expect(res3.output).toContain('周一早会（改期）')
    expect(res3.output).not.toContain('下午评审')
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)
  })

  it('uses Depth:0 getctag fast-path when server supports it (0 Depth:1 and 0 GET on hit, incremental sync on ctag change)', async () => {
    await closeAllSessions()
    const wecomSession = createSession(
      'acc-1',
      '企业微信日历',
      'user@gyzq.wecom.work',
      null,
      [{ id: server.calUrl('work'), name: '工作日历', readonly: false, url: server.calUrl('work') }],
      []
    )
    wecomSession.provider = 'wecom'
    server.ctags.set('work', 'ctag-v1')
    server.seed('work', 'ev-1', makeEventIcs('ev-1', '产品周会', '2026-12-14T01:00:00Z', '2026-12-14T02:00:00Z'), '"etag-1"')

    // 首次：Depth:0 拿到 ctag-v1 + Depth:1 + 1 GET
    await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-c1',
      dummyConfig,
      dummyExecutor
    )
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '0')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)

    // 第二次前台查询：纯读本地缓存秒出，0 次网络请求！
    server.requests = []
    const res2 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-c2',
      dummyConfig,
      dummyExecutor
    )
    expect(res2.output).toContain('产品周会')
    expect(server.requests).toHaveLength(0)

    // 后台定时同步（ctag 未变）：仅 1 次 Depth:0，0 次 Depth:1，0 次 GET！
    const authHeader = `Basic ${Buffer.from('user@gyzq.wecom.work:secret').toString('base64')}`
    await syncCalendarViaPropfindCache('acc-1', server.calUrl('work'), authHeader, { forceRefresh: false, swrMs: 0 })
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '0')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(0)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(0)

    // 后台定时同步（服务端新增日程且 ctag 升级到 ctag-v2）：Depth:0 发现变化 → Depth:1 + 仅 GET 新增那 1 条！
    server.ctags.set('work', 'ctag-v2')
    server.seed('work', 'ev-2', makeEventIcs('ev-2', '临时加会', '2026-12-14T05:00:00Z', '2026-12-14T06:00:00Z'), '"etag-2"')
    server.requests = []
    await syncCalendarViaPropfindCache('acc-1', server.calUrl('work'), authHeader, { forceRefresh: false, swrMs: 0 })
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '0')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)

    // 随后前台再查：0 网络请求秒出，已能直接看到后台同步回来的「临时加会」！
    server.requests = []
    const res3 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-c3',
      dummyConfig,
      dummyExecutor
    )
    expect(res3.output).toContain('产品周会')
    expect(res3.output).toContain('临时加会')
    expect(server.requests).toHaveLength(0)
  })

  it('records deferredEtags for historical items beyond 200 so second query does 0 GETs unless an old item changes', async () => {
    await closeAllSessions()
    const wecomSession = createSession(
      'acc-1',
      '企业微信日历',
      'user@gyzq.wecom.work',
      null,
      [{ id: server.calUrl('work'), name: '工作日历', readonly: false, url: server.calUrl('work') }],
      []
    )
    wecomSession.provider = 'wecom'

    for (let i = 1; i <= 210; i++) {
      server.seed(
        'work',
        `ev-${String(i).padStart(3, '0')}`,
        makeEventIcs(`ev-${i}`, `事件${i}`, '2025-01-01T01:00:00Z', '2025-01-01T02:00:00Z'),
        `"etag-${i}"`
      )
    }

    // 首次：最多拉 200 条，剩下 10 条历史记入 deferredEtags
    await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14' },
      'tc-d1',
      dummyConfig,
      dummyExecutor
    )
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(200)

    // 第二次（force_refresh 强制触发 Depth:1）：历史 10 条 ETag 未变，直接跳过，0 次 GET！
    server.requests = []
    await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14', force_refresh: true },
      'tc-d2',
      dummyConfig,
      dummyExecutor
    )
    expect(server.requests.filter(r => r.method === 'PROPFIND' && r.depth === '1')).toHaveLength(1)
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(0)

    // 第三次：其中 1 条旧历史（ev-001）ETag 变化，仅增量 GET 这 1 条！
    server.seed(
      'work',
      'ev-001',
      makeEventIcs('ev-1', '旧日程被改了', '2026-12-14T01:00:00Z', '2026-12-14T02:00:00Z'),
      '"etag-1-edited"'
    )
    server.requests = []
    const res3 = await executeCalendarTool(
      'calendar_list',
      'pty-1',
      { start_date: '2026-12-14', end_date: '2026-12-14', force_refresh: true },
      'tc-d3',
      dummyConfig,
      dummyExecutor
    )
    expect(res3.output).toContain('旧日程被改了')
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)
  })
})

describe('calendar tool metadata & i18n streamDisplay', () => {
  afterEach(() => {
    updateLocale('zh-CN')
  })

  it('marks read-only list tools as parallelizable', () => {
    expect(getMetaByName(calendarTools, 'calendar_list')?.parallelizable).toBe(true)
    expect(getMetaByName(calendarTools, 'calendar_todo_list')?.parallelizable).toBe(true)
    expect(getMetaByName(calendarTools, 'calendar_create')?.parallelizable).not.toBe(true)
    expect(getMetaByName(calendarTools, 'calendar_delete')?.parallelizable).not.toBe(true)
  })

  it('renders localized stream titles for calendar tools in zh-CN and en-US', () => {
    const listMeta = getMetaByName(calendarTools, 'calendar_list')
    const createMeta = getMetaByName(calendarTools, 'calendar_create')
    const updateMeta = getMetaByName(calendarTools, 'calendar_update')
    const deleteMeta = getMetaByName(calendarTools, 'calendar_delete')

    updateLocale('zh-CN')
    expect(buildPreToolCallDisplay('calendar_list', '{"start_date":"2026-12-14","end_date":"2026-12-14"}', listMeta))
      .toBe('查看日程: 2026-12-14')
    expect(buildPreToolCallDisplay('calendar_list', '{"start_date":"2026-12-14","end_date":"2026-12-20"}', listMeta))
      .toBe('查看日程: 2026-12-14 ~ 2026-12-20')
    // 流式输出半截 end_date 时不显示残缺的 "2026-"
    expect(buildPreToolCallDisplay('calendar_list', '{"start_date":"2026-12-17","end_date":"2026-', listMeta))
      .toBe('查看日程: 2026-12-17')
    expect(buildPreToolCallDisplay('calendar_list', '{}', listMeta))
      .toBe('列出日历')
    expect(buildPreToolCallDisplay('calendar_create', '{"title":"周会"}', createMeta))
      .toBe('创建日程: 周会')
    expect(buildPreToolCallDisplay('calendar_update', '{"event_id":"1"}', updateMeta))
      .toBe('修改日程')
    expect(buildPreToolCallDisplay('calendar_update', '{"event_id":"1","title":"新标题"}', updateMeta))
      .toBe('修改日程: 新标题')
    expect(buildPreToolCallDisplay('calendar_delete', '{"event_ids":["1"]}', deleteMeta))
      .toBe('删除日程')

    updateLocale('en-US')
    expect(buildPreToolCallDisplay('calendar_list', '{"start_date":"2026-12-14","end_date":"2026-12-14"}', listMeta))
      .toBe('List events: 2026-12-14')
    expect(buildPreToolCallDisplay('calendar_list', '{}', listMeta))
      .toBe('List calendars')
    expect(buildPreToolCallDisplay('calendar_create', '{"title":"Weekly Sync"}', createMeta))
      .toBe('Create event: Weekly Sync')
  })
})

describe('expandICalEventsInRange (RRULE + EXDATE + RECURRENCE-ID)', () => {
  const monStart = new Date(2026, 11, 14, 0, 0, 0).getTime()
  const monEnd = new Date(2026, 11, 14, 23, 59, 59, 999).getTime()
  const tueStart = new Date(2026, 11, 15, 0, 0, 0).getTime()
  const tueEnd = new Date(2026, 11, 15, 23, 59, 59, 999).getTime()

  it('filters out non-matching weekdays and reports the actual occurrence date/time', () => {
    const monMeeting = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:mon-sync',
      'SUMMARY:金融行业每周例会',
      'DTSTART;TZID=Asia/Shanghai:20260817T090000',
      'DTEND;TZID=Asia/Shanghai:20260817T103000',
      'RRULE:FREQ=WEEKLY;UNTIL=20270124T235959',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const thuMeeting = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:thu-sync',
      'SUMMARY:AI点金周例会',
      'DTSTART;TZID=Asia/Shanghai:20260910T143000',
      'DTEND;TZID=Asia/Shanghai:20260910T153000',
      'RRULE:FREQ=WEEKLY',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const sunClass = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:sun-class',
      'SUMMARY:大儿子网球课',
      'DTSTART;TZID=Asia/Shanghai:20260906T100000',
      'DTEND;TZID=Asia/Shanghai:20260906T113000',
      'RRULE:FREQ=WEEKLY;UNTIL=20270117T235959',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const monHits = [
      ...expandICalEventsInRange(monMeeting, monStart, monEnd),
      ...expandICalEventsInRange(thuMeeting, monStart, monEnd),
      ...expandICalEventsInRange(sunClass, monStart, monEnd),
    ]
    expect(monHits).toHaveLength(1)
    expect(monHits[0].uid).toBe('mon-sync')
    expect(monHits[0].start.getFullYear()).toBe(2026)
    expect(monHits[0].start.getMonth()).toBe(11)
    expect(monHits[0].start.getDate()).toBe(14)
    expect(monHits[0].start.getHours()).toBe(9)

    // 查周二：三个重复日程全都不应该命中
    const tueHits = [
      ...expandICalEventsInRange(monMeeting, tueStart, tueEnd),
      ...expandICalEventsInRange(thuMeeting, tueStart, tueEnd),
      ...expandICalEventsInRange(sunClass, tueStart, tueEnd),
    ]
    expect(tueHits).toHaveLength(0)
  })

  it('excludes cancelled occurrence via EXDATE', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:mon-exdate',
      'SUMMARY:周会',
      'DTSTART;TZID=Asia/Shanghai:20261207T090000',
      'DTEND;TZID=Asia/Shanghai:20261207T100000',
      'RRULE:FREQ=WEEKLY',
      'EXDATE;TZID=Asia/Shanghai:20261214T090000',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    expect(expandICalEventsInRange(ics, monStart, monEnd)).toHaveLength(0)
    const nextMon = expandICalEventsInRange(
      ics,
      new Date(2026, 11, 21, 0, 0, 0).getTime(),
      new Date(2026, 11, 21, 23, 59, 59).getTime()
    )
    expect(nextMon).toHaveLength(1)
    expect(nextMon[0].start.getDate()).toBe(21)
  })

  it('replaces rescheduled occurrence via RECURRENCE-ID override in the same .ics', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:mon-override',
      'SUMMARY:金融行业每周例会',
      'LOCATION:A会议室',
      'DTSTART;TZID=Asia/Shanghai:20261207T090000',
      'DTEND;TZID=Asia/Shanghai:20261207T100000',
      'RRULE:FREQ=WEEKLY',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:mon-override',
      'RECURRENCE-ID;TZID=Asia/Shanghai:20261214T090000',
      'SUMMARY:金融行业每周例会（改期）',
      'LOCATION:B会议室',
      'DTSTART;TZID=Asia/Shanghai:20261215T150000',
      'DTEND;TZID=Asia/Shanghai:20261215T160000',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    // 原定周一 12-14 的那一场已被覆盖，不应再出现在周一
    expect(expandICalEventsInRange(ics, monStart, monEnd)).toHaveLength(0)

    // 改期后的场次应出现在周二 12-15 15:00，带新标题和新地点
    const tueHits = expandICalEventsInRange(ics, tueStart, tueEnd)
    expect(tueHits).toHaveLength(1)
    expect(tueHits[0].title).toBe('金融行业每周例会（改期）')
    expect(tueHits[0].location).toBe('B会议室')
    expect(tueHits[0].start.getDate()).toBe(15)
    expect(tueHits[0].start.getHours()).toBe(15)
  })
})
