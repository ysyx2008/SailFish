import { describe, it, expect, vi } from 'vitest'
import {
  buildWelcomeMascotPrompt,
  formatSensorEventForMascot,
  generateWelcomeMascotLine,
  normalizeMascotLine,
  WELCOME_MASCOT_MAX_CHARS_ZH,
  WELCOME_MASCOT_MAX_CHARS_EN,
} from '../welcome-mascot-bubble'
import type { SensorEvent } from '../sensor/types'

describe('welcome-mascot-bubble', () => {
  it('normalizeMascotLine 去掉引号、换行并按语言做长度硬截断', () => {
    expect(normalizeMascotLine('「收到一封新邮件，我去瞄一眼」\n第二行不要', 'zh-CN')).toBe('收到一封新邮件，我去瞄一眼')
    const tooLongZh = '这是一句明显超过十六个字限制的非常非常长的话'
    const normalizedZh = normalizeMascotLine(tooLongZh, 'zh-CN')
    expect(Array.from(normalizedZh).length).toBeLessThanOrEqual(WELCOME_MASCOT_MAX_CHARS_ZH)
    expect(normalizedZh.endsWith('…')).toBe(true)

    const tooLongEn = 'This is definitely a very long English sentence that exceeds the forty five character limit'
    const normalizedEn = normalizeMascotLine(tooLongEn, 'en-US')
    expect(Array.from(normalizedEn).length).toBeLessThanOrEqual(WELCOME_MASCOT_MAX_CHARS_EN)
    expect(normalizedEn.endsWith('…')).toBe(true)
  })

  it('buildWelcomeMascotPrompt 包含 MBTI、事件线索、小技巧与去重列表', () => {
    const prompt = buildWelcomeMascotPrompt({
      trigger: 'event',
      language: 'zh-CN',
      agentName: '旗鱼',
      mbti: 'ENFP',
      mbtiStyle: '活泼热情、机灵俏皮',
      timeLabel: '2026-12-15 星期二 12:35（午间）',
      daysTogether: 42,
      trustLabel: '老搭档',
      watchAnomalyCount: 1,
      openTodoCount: 3,
      overdueTodoCount: 1,
      recentTitles: ['修 MCP 断网重连'],
      eventSummary: '刚收到一封新邮件（周报），正要去看看',
      recentLines: ['中午记得吃饭呀'],
    })

    expect(prompt).toContain('MBTI: ENFP')
    expect(prompt).toContain('活泼热情、机灵俏皮')
    expect(prompt).toContain('刚收到一封新邮件（周报）')
    expect(prompt).toContain('中午记得吃饭呀')
    expect(prompt).toContain(`${WELCOME_MASCOT_MAX_CHARS_ZH} 字以内`)
  })

  it('formatSensorEventForMascot 转换邮件与日程事件，忽略 heartbeat', () => {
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

  it('generateWelcomeMascotLine 成功返回规范化文案，异常时安全降级不抛错', async () => {
    const ok = await generateWelcomeMascotLine(
      vi.fn(async () => '“在呢，刚瞄了眼邮箱~”'),
      {
        trigger: 'click',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 12:35（午间）',
        daysTogether: 10,
      }
    )
    expect(ok).toEqual({ success: true, text: '在呢，刚瞄了眼邮箱~' })

    const fail = await generateWelcomeMascotLine(
      vi.fn(async () => { throw new Error('network error') }),
      {
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 12:35（午间）',
        daysTogether: 10,
      }
    )
    expect(fail.success).toBe(false)
  })
})
