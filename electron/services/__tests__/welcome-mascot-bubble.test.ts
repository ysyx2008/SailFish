import { describe, it, expect, vi } from 'vitest'
import {
  buildMascotContextHint,
  buildWelcomeMascotPrompt,
  filterTodayOrOverdueTodos,
  formatSensorEventForMascot,
  generateWelcomeMascotLine,
  hasSubstantiveMascotCues,
  maybePickMascotTip,
  normalizeMascotLine,
  pickPresetMascotLine,
  pickRecentSensorEventForMascot,
  WELCOME_MASCOT_MAX_CHARS_ZH,
  WELCOME_MASCOT_MAX_CHARS_EN,
} from '../welcome-mascot-bubble'
import type { SensorEvent } from '../sensor/types'

describe('welcome-mascot-bubble', () => {
  it('normalizeMascotLine 去掉引号、换行并按语言做放宽后的长度截断', () => {
    expect(normalizeMascotLine('「收到一封新邮件，我去瞄一眼」\n第二行不要', 'zh-CN')).toBe('收到一封新邮件，我去瞄一眼')
    const tooLongZh = '这是一句明显超过二十四个字限制的非常非常长的话需要被优雅地截断掉'
    const normalizedZh = normalizeMascotLine(tooLongZh, 'zh-CN')
    expect(Array.from(normalizedZh).length).toBeLessThanOrEqual(WELCOME_MASCOT_MAX_CHARS_ZH)
    expect(normalizedZh.endsWith('…')).toBe(true)

    const tooLongEn = 'This is definitely a very long English sentence that exceeds the sixty eight character limit by quite a lot'
    const normalizedEn = normalizeMascotLine(tooLongEn, 'en-US')
    expect(Array.from(normalizedEn).length).toBeLessThanOrEqual(WELCOME_MASCOT_MAX_CHARS_EN)
    expect(normalizedEn.endsWith('…')).toBe(true)
  })

  it('hasSubstantiveMascotCues 区分无真料与有实质素材', () => {
    const emptyCtx = {
      trigger: 'open' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-15 星期二 18:17（傍晚）',
      daysTogether: 10,
    }
    expect(hasSubstantiveMascotCues(emptyCtx)).toBe(false)
    expect(hasSubstantiveMascotCues({ ...emptyCtx, openTodoTitles: ['整理周报'] })).toBe(true)
    expect(hasSubstantiveMascotCues({ ...emptyCtx, watchAnomalyNames: ['生产接口巡检'] })).toBe(true)
    expect(hasSubstantiveMascotCues({ ...emptyCtx, recentEventSummary: '刚收到一封新邮件（周报）' })).toBe(true)
    expect(hasSubstantiveMascotCues({ ...emptyCtx, trigger: 'event', eventSummary: '收到新邮件' })).toBe(true)
  })

  it('无真料时直接走预置短句且不调用 AI，并尽量避开 recentLines', async () => {
    const chat = vi.fn(async () => '不该被调用')
    const first = await generateWelcomeMascotLine(
      chat,
      {
        trigger: 'click',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 18:17（傍晚）',
        daysTogether: 10,
      },
      { randomFn: () => 0 }
    )
    expect(chat).not.toHaveBeenCalled()
    expect(first.success).toBe(true)
    expect(first.source).toBe('preset')
    expect(first.text).toBeTruthy()
    expect(first.contextHint).toBeUndefined()

    const second = pickPresetMascotLine(
      {
        trigger: 'click',
        language: 'zh-CN',
        recentLines: [first.text!],
      },
      () => 0
    )
    expect(second).not.toBe(first.text)
  })

  it('buildWelcomeMascotPrompt 包含具体待办名、关切名、近期事件与 MBTI，不写死俏皮/大白话腔调', () => {
    const prompt = buildWelcomeMascotPrompt({
      trigger: 'open',
      language: 'zh-CN',
      agentName: '旗鱼',
      mbti: 'ENFP',
      mbtiStyle: '活泼热情',
      timeLabel: '2026-12-15 星期二 12:35（午间）',
      daysTogether: 42,
      trustLabel: '老搭档',
      watchAnomalyCount: 1,
      watchAnomalyNames: ['生产网关健康检查'],
      openTodoCount: 3,
      overdueTodoCount: 1,
      openTodoTitles: ['发版前核对日志'],
      recentEventSummary: '刚收到一封新邮件（周报），正要去看看',
      recentLines: ['中午记得吃饭呀'],
    })

    expect(prompt).toContain('MBTI: ENFP')
    expect(prompt).toContain('生产网关健康检查')
    expect(prompt).toContain('发版前核对日志')
    expect(prompt).toContain('刚收到一封新邮件（周报）')
    expect(prompt).toContain('中午记得吃饭呀')
    expect(prompt).toContain(`${WELCOME_MASCOT_MAX_CHARS_ZH} 字以内`)
    expect(prompt).not.toContain('俏皮')
    expect(prompt).not.toContain('大白话')
  })

  it('pickRecentSensorEventForMascot 仅取近期有效事件，跳过过期与 heartbeat', () => {
    const now = 1_700_000_000_000
    const events: SensorEvent[] = [
      {
        id: 'old',
        type: 'email',
        source: 'email',
        timestamp: now - 40 * 60_000,
        priority: 'normal',
        payload: { subject: '过期邮件' },
      },
      {
        id: 'fresh',
        type: 'calendar',
        source: 'calendar',
        timestamp: now - 5 * 60_000,
        priority: 'normal',
        payload: { title: '下午评审会' },
      },
      {
        id: 'hb',
        type: 'heartbeat',
        source: 'heartbeat',
        timestamp: now - 1000,
        priority: 'low',
        payload: {},
      },
    ]
    expect(pickRecentSensorEventForMascot(events, 'zh-CN', now)).toContain('下午评审会')
    expect(pickRecentSensorEventForMascot([events[0], events[2]], 'zh-CN', now)).toBeUndefined()
  })

  it('filterTodayOrOverdueTodos 只保留已逾期与今天内到期的待办，滤掉明天和无截止项', () => {
    const now = new Date(2026, 11, 16, 12, 55, 0) // 2026-12-16 12:55 本地时间
    const todos = [
      { title: '无截止备忘' },
      { title: '明天达观科技交流', dueDate: new Date(2026, 11, 17, 10, 0, 0).toISOString() },
      { title: '今天下午评审', dueDate: new Date(2026, 11, 16, 16, 0, 0).toISOString() },
      { title: '昨天逾期的材料', dueDate: new Date(2026, 11, 15, 18, 0, 0).toISOString() },
    ]
    const res = filterTodayOrOverdueTodos(todos, now)
    expect(res.overdueCount).toBe(1)
    expect(res.urgent.map(t => t.title)).toEqual(['昨天逾期的材料', '今天下午评审'])
  })

  it('buildMascotContextHint 提取真实出处，供回复跳进联络时透传', () => {
    expect(
      buildMascotContextHint({
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-16 星期三 12:30（午间）',
        daysTogether: 5,
        openTodoTitles: ['整理周报', '发版核对'],
      })
    ).toBe('待办事项：整理周报、发版核对')
  })

  it('maybePickMascotTip 按概率返回精选实用技巧', () => {
    expect(maybePickMascotTip('zh-CN', 0.2, () => 0.5)).toBeUndefined()
    const tip = maybePickMascotTip('zh-CN', 0.2, () => 0.05)
    expect(tip).toBeTruthy()
    expect(tip).not.toContain('MBTI')
  })

  it('formatSensorEventForMascot 转换邮件与即将开始的日程事件，忽略 changed 日历变动与 heartbeat', () => {
    const emailEvent: SensorEvent = {
      id: 'e1',
      type: 'email',
      source: 'email',
      timestamp: Date.now(),
      priority: 'normal',
      payload: { subject: '项目进度确认' },
    }
    const emailRes = formatSensorEventForMascot(emailEvent, 'zh-CN')
    expect(emailRes?.kind).toBe('email')
    expect(emailRes?.summary).toContain('项目进度确认')

    const changedCalendarEvent: SensorEvent = {
      id: 'c1',
      type: 'calendar',
      source: 'calendar',
      timestamp: Date.now(),
      priority: 'normal',
      payload: { summary: '明天达观科技交流', eventType: 'changed', changeType: 'added' },
    }
    expect(formatSensorEventForMascot(changedCalendarEvent, 'zh-CN')).toBeNull()

    const upcomingCalendarEvent: SensorEvent = {
      id: 'c2',
      type: 'calendar',
      source: 'calendar',
      timestamp: Date.now(),
      priority: 'normal',
      payload: { summary: '项目周会', eventType: 'upcoming', minutesUntilStart: 15 },
    }
    expect(formatSensorEventForMascot(upcomingCalendarEvent, 'zh-CN')?.summary).toBe(
      '有个日程 15 分钟后开始：项目周会'
    )

    const heartbeatEvent: SensorEvent = {
      id: 'e2',
      type: 'heartbeat',
      source: 'heartbeat',
      timestamp: Date.now(),
      priority: 'low',
      payload: {},
    }
    expect(formatSensorEventForMascot(heartbeatEvent, 'zh-CN')).toBeNull()
  })

  it('有真料时调用 AI 并返回规范化文案与 contextHint，异常时安全降级不抛错', async () => {
    const ok = await generateWelcomeMascotLine(
      vi.fn(async () => '“刚看到你还有条周报待办，要不要一起过一下？”'),
      {
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 12:35（午间）',
        daysTogether: 10,
        openTodoTitles: ['整理周报'],
      }
    )
    expect(ok).toEqual({
      success: true,
      text: '刚看到你还有条周报待办，要不要一起过一下？',
      source: 'ai',
      contextHint: '待办事项：整理周报',
    })

    const fail = await generateWelcomeMascotLine(
      vi.fn(async () => { throw new Error('network error') }),
      {
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 12:35（午间）',
        daysTogether: 10,
        openTodoTitles: ['整理周报'],
      }
    )
    expect(fail.success).toBe(false)
  })
})
