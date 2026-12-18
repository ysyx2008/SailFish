import { describe, it, expect, vi } from 'vitest'
import {
  buildMascotContextHint,
  buildMascotCueCandidates,
  buildWelcomeMascotMessages,
  buildWelcomeMascotPrompt,
  buildWorkbenchStatusCandidates,
  compareSemver,
  extractReleaseHighlights,
  filterTodayOrOverdueTodos,
  formatAppUpdateForMascot,
  formatSensorEventForMascot,
  generateWelcomeMascotLine,
  getMbtiTemperament,
  hasSubstantiveMascotCues,
  makeSensorEventKey,
  makeWatchFailureKey,
  markSpotlightTipShown,
  maybePickMascotTip,
  normalizeMascotLine,
  pickActiveVersionSpotlightTips,
  pickPresetMascotLine,
  pickRecentSensorEventForMascot,
  pickRecentSensorEventItemForMascot,
  pickRecentWatchFailures,
  pickTodoForMascot,
  pickWeightedMascotCue,
  reconcileMascotVersionState,
  WELCOME_MASCOT_MAX_CHARS_ZH,
  WELCOME_MASCOT_MAX_CHARS_EN,
  WELCOME_MASCOT_HARD_MAX_CHARS_ZH,
  WELCOME_MASCOT_HARD_MAX_CHARS_EN,
  WELCOME_MASCOT_SPOTLIGHT_MAX_AGE_MS,
} from '../welcome-mascot-bubble'
import { MASCOT_TIPS_ZH, MASCOT_TIPS_EN } from '../welcome-mascot-tips'
import { AppLifecycleSensor } from '../sensor/app-lifecycle-sensor'
import { buildPersonaSystemPrompt } from '../agent/prompt-builder'
import type { EventBus, SensorEvent } from '../sensor/types'
import type { AiMessage } from '../ai.service'

describe('welcome-mascot-bubble', () => {
  it('normalizeMascotLine 去掉引号、换行，略超提示词目标时留余量，超硬上限才截断', () => {
    expect(normalizeMascotLine('「收到一封新邮件，我去瞄一眼」\n第二行不要', 'zh-CN')).toBe('收到一封新邮件，我去瞄一眼')

    // 略超提示词目标（24 字 / 68 字符），尤其含英文名时，应完整保留不硬砍
    const slightlyOverZh = 'SailFish 仓库刚更新的内容，要现在看看吗？'
    expect(Array.from(slightlyOverZh).length).toBeGreaterThan(WELCOME_MASCOT_MAX_CHARS_ZH)
    expect(normalizeMascotLine(slightlyOverZh, 'zh-CN')).toBe(slightlyOverZh)

    const slightlyOverEn = 'SailFish repo just picked up a few fresh commits, want to take a quick look?'
    expect(Array.from(slightlyOverEn).length).toBeGreaterThan(WELCOME_MASCOT_MAX_CHARS_EN)
    expect(normalizeMascotLine(slightlyOverEn, 'en-US')).toBe(slightlyOverEn)

    // 真正超出兜底硬上限时才截断
    const tooLongZh = '这是一句明显超过四十个字兜底上限的非常非常长非常非常长的话确实需要被优雅地截断掉才行'
    const normalizedZh = normalizeMascotLine(tooLongZh, 'zh-CN')
    expect(Array.from(normalizedZh).length).toBeLessThanOrEqual(WELCOME_MASCOT_HARD_MAX_CHARS_ZH)
    expect(normalizedZh.endsWith('…')).toBe(true)

    const tooLongEn = 'This is definitely a very long English sentence that exceeds the ninety six character hard display limit by quite a lot indeed'
    const normalizedEn = normalizeMascotLine(tooLongEn, 'en-US')
    expect(Array.from(normalizedEn).length).toBeLessThanOrEqual(WELCOME_MASCOT_HARD_MAX_CHARS_EN)
    expect(normalizedEn.endsWith('…')).toBe(true)
  })

  it('getMbtiTemperament 正确划分四大气质与默认回退', () => {
    expect(getMbtiTemperament('INTJ')).toBe('NT')
    expect(getMbtiTemperament('enfp')).toBe('NF')
    expect(getMbtiTemperament('ISTJ')).toBe('SJ')
    expect(getMbtiTemperament('ESFP')).toBe('SP')
    expect(getMbtiTemperament(null)).toBe('default')
    expect(getMbtiTemperament('')).toBe('default')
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

  it('buildWorkbenchStatusCandidates 仅基于真实工作台状态生成状态短句', () => {
    const items = buildWorkbenchStatusCandidates({
      language: 'zh-CN',
      activeWatchCount: 3,
      watchAnomalyCount: 0,
      connectedMcpCount: 8,
      sessionHours: 2,
      daysTogether: 15,
    })
    expect(items.map(i => i.text)).toEqual([
      '后台 3 个关切都在正常跑着，没啥异常。',
      '已连上 8 个工具连接器，随时能开工。',
      '今天已经一起忙了 2 小时，记得歇口水。',
      '算算咱们已经一起搭档 15 天了。',
    ])
    expect(items[0].contextHint).toContain('3 个启用中的关切')
    expect(items[1].contextHint).toContain('8 个 MCP 工具连接器')

    // 有异常时不输出「都在正常跑着」
    const withAnomaly = buildWorkbenchStatusCandidates({
      language: 'zh-CN',
      activeWatchCount: 3,
      watchAnomalyCount: 1,
      connectedMcpCount: 0,
      sessionHours: 0,
      daysTogether: 1,
    })
    expect(withAnomaly).toEqual([])
  })

  it('open 无真料时直接走时段预置问候且不调用 AI，并尽量避开 recentLines', async () => {
    const chat = vi.fn(async () => '不该被调用')
    const first = await generateWelcomeMascotLine(
      chat,
      {
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-15 星期二 18:17（傍晚）',
        timePeriod: 'evening',
        daysTogether: 10,
      },
      { randomFn: () => 0 }
    )
    expect(chat).not.toHaveBeenCalled()
    expect(first.success).toBe(true)
    expect(first.source).toBe('preset')
    expect(first.category).toBe('open_greeting')
    expect(first.text).toBeTruthy()
    expect(first.contextHint).toBeUndefined()

    const second = pickPresetMascotLine(
      {
        trigger: 'open',
        language: 'zh-CN',
        timePeriod: 'evening',
        recentLines: [first.text!],
      },
      () => 0
    )
    expect(second).not.toBe(first.text)
  })

  it('click 第 1 下在真实状态、实用提示、MBTI 轻闲聊之间轮换且避开最近类别', async () => {
    const chat = vi.fn(async (_messages: AiMessage[]) => '下午容易犯困，要不要先喝口水再开工？')
    const baseCtx = {
      trigger: 'click' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      mbti: 'ENFP',
      mbtiStyle: '活泼热情',
      timeLabel: '2026-12-16 星期三 15:10（下午）',
      timePeriod: 'afternoon' as const,
      daysTogether: 12,
      activeWatchCount: 2,
      watchAnomalyCount: 0,
      connectedMcpCount: 4,
      clickStreak: 1,
    }

    // 1) 无历史类别，randomFn=0 选中 status
    const r1 = await generateWelcomeMascotLine(chat, baseCtx, { randomFn: () => 0 })
    expect(r1.success).toBe(true)
    expect(r1.category).toBe('status')
    expect(r1.text).toContain('后台 2 个关切都在正常跑着')
    expect(r1.contextHint).toContain('2 个启用中的关切')
    expect(chat).not.toHaveBeenCalled()

    // 2) 最近刚出过 status，randomFn=0 轮换到 tip
    const r2 = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, recentClickCategories: ['status'] },
      { randomFn: () => 0 }
    )
    expect(r2.success).toBe(true)
    expect(r2.category).toBe('tip')
    expect(r2.contextHint).toBeTruthy()
    expect(chat).not.toHaveBeenCalled()

    // 3) 最近刚出过 status 和 tip，轮换到 banter 并走 AI 轻闲聊（prompt 不提“点头像”）
    const r3 = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, recentClickCategories: ['status', 'tip'] },
      { randomFn: () => 0, clickBanterAiProbability: 1 }
    )
    expect(r3.success).toBe(true)
    expect(r3.source).toBe('ai')
    expect(r3.category).toBe('banter')
    expect(r3.text).toBe('下午容易犯困，要不要先喝口水再开工？')
    expect(chat).toHaveBeenCalledTimes(1)
    const sentPrompt = String(chat.mock.calls[0]?.[0]?.[0]?.content ?? '')
    expect(sentPrompt).not.toContain('点头像')
    expect(sentPrompt).not.toContain('打了个招呼')
    expect(sentPrompt).toContain('MBTI: ENFP')
  })

  it('click 轻闲聊走 AI 失败时平滑回退到按 MBTI 分档的预置句', async () => {
    const failingChat = vi.fn(async () => {
      throw new Error('timeout')
    })
    const res = await generateWelcomeMascotLine(
      failingChat,
      {
        trigger: 'click',
        language: 'zh-CN',
        agentName: '旗鱼',
        mbti: 'INTJ',
        timeLabel: '2026-12-16 星期三 15:10（下午）',
        timePeriod: 'afternoon',
        daysTogether: 1,
        clickStreak: 1,
        recentClickCategories: ['tip'],
      },
      { randomFn: () => 0, clickBanterAiProbability: 1 }
    )
    expect(res.success).toBe(true)
    expect(res.source).toBe('preset')
    expect(res.category).toBe('banter')
    expect(res.text).toBeTruthy()
  })

  it('click 连点递进：第 2 下及以上优先走觉醒 AI 即兴回应并传入连点次数，AI 异常时回退到按 MBTI 分档的预置句', async () => {
    const aiChat = vi.fn(async (msgs: AiMessage[]) => {
      const userText = msgs[msgs.length - 1]?.content ?? ''
      return userText.includes('第 4 次') ? '再戳我就要罢工了' : '怎么又戳我，有事直说'
    })
    const common = {
      trigger: 'click' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-16 星期三 15:10（下午）',
      daysTogether: 10,
    }

    // 默认连戳 85% 照常进入含待办的正常轮换（随机数 0.5 >= 0.15 不进彩蛋，有待办线索时可正常轮到 cues）
    const streakCues = await generateWelcomeMascotLine(
      aiChat,
      {
        ...common,
        mbti: 'INTJ',
        clickStreak: 2,
        selectedCue: {
          kind: 'todo',
          key: 'todo:t1',
          weight: 2,
          promptLine: '待办事项：推进项目周报（未到期）',
          contextHint: '待办事项：推进项目周报（未到期）',
        },
        recentClickCategories: ['tip', 'banter'],
      },
      { randomFn: () => 0.2 }
    )
    expect(streakCues.source).toBe('ai')
    expect(streakCues.category).toBe('cues')
    expect(streakCues.contextHint).toBe('待办事项：推进项目周报（未到期）')
    aiChat.mockClear()

    // 命中 15% 连戳彩蛋分支（clickStreakPokeProbability: 1 用于稳定测试彩蛋分支）
    const aiMid = await generateWelcomeMascotLine(
      aiChat,
      { ...common, mbti: 'INTJ', clickStreak: 2 },
      { randomFn: () => 0.1, clickStreakPokeProbability: 1 }
    )
    expect(aiMid.source).toBe('ai')
    expect(aiMid.category).toBe('poke_mid')
    expect(aiMid.text).toBe('怎么又戳我，有事直说')
    expect(aiChat.mock.calls[0]?.[0]?.[0]?.content).toContain('第 2 次')

    const aiHigh = await generateWelcomeMascotLine(
      aiChat,
      { ...common, mbti: 'INTJ', clickStreak: 4 },
      { randomFn: () => 0.1, clickStreakPokeProbability: 1 }
    )
    expect(aiHigh.source).toBe('ai')
    expect(aiHigh.category).toBe('poke_high')
    expect(aiHigh.text).toBe('再戳我就要罢工了')
    expect(aiChat.mock.calls[1]?.[0]?.[0]?.content).toContain('第 4 次')

    // 未说过的预置句可低概率穿插（randomFn >= 0.75）
    const presetPoke = await generateWelcomeMascotLine(
      aiChat,
      { ...common, mbti: 'INTJ', clickStreak: 2 },
      { randomFn: () => 0.9, clickStreakPokeProbability: 1 }
    )
    expect(presetPoke.source).toBe('preset')
    expect(presetPoke.category).toBe('poke_mid')

    // 预置句都说过后，即使命中预置概率也直接转 AI，绝不循环
    const allNtMid = [
      '连续点我，是在测试我的响应延迟吗？',
      '嗯？连戳两下了，有什么待解的难题？',
      '收到信号了，说吧，想让我分析什么？',
    ]
    const noLoop = await generateWelcomeMascotLine(
      aiChat,
      { ...common, mbti: 'INTJ', clickStreak: 2, recentLines: allNtMid },
      { randomFn: () => 0.9, clickStreakPokeProbability: 1 }
    )
    expect(noLoop.source).toBe('ai')
    expect(noLoop.text).toBe('怎么又戳我，有事直说')

    // AI 异常时按 MBTI 气质兜底，不同 MBTI 风格不同
    const failChat = vi.fn(async () => { throw new Error('offline') })
    const ntFallback = await generateWelcomeMascotLine(failChat, { ...common, mbti: 'INTJ', clickStreak: 2 }, { randomFn: () => 0, clickStreakPokeProbability: 1 })
    const nfFallback = await generateWelcomeMascotLine(failChat, { ...common, mbti: 'ENFP', clickStreak: 2 }, { randomFn: () => 0, clickStreakPokeProbability: 1 })
    expect(ntFallback.source).toBe('preset')
    expect(ntFallback.category).toBe('poke_mid')
    expect(ntFallback.text).not.toBe(nfFallback.text)
  })

  it('pickRecentWatchFailures 只取 24 小时内启用关切的失败/超时记录，保留完整名称并支持去重', () => {
    const now = new Date(2026, 11, 17, 20, 0, 0).getTime()
    const recentAt = new Date(2026, 11, 17, 9, 0, 0).getTime()
    const timeoutAt = new Date(2026, 11, 17, 18, 30, 0).getTime()
    const staleAt = now - 25 * 60 * 60 * 1000
    const longName = 'SailFish 仓库新动态（非机器人 PR/Issue）'

    const watches = [
      { id: 'w1', name: longName, enabled: true, lastRun: { status: 'failed', at: recentAt } },
      { id: 'w2', name: '生产接口巡检', enabled: true, lastRun: { status: 'timeout', at: timeoutAt } },
      { id: 'w3', name: '昨天很久前的失败', enabled: true, lastRun: { status: 'failed', at: staleAt } },
      { id: 'w4', name: '已停用关切', enabled: false, lastRun: { status: 'failed', at: timeoutAt } },
      { id: 'w5', name: '正常关切', enabled: true, lastRun: { status: 'completed', at: timeoutAt } },
    ]

    const picked = pickRecentWatchFailures(watches, now)
    expect(picked).toEqual([
      { id: 'w2', name: '生产接口巡检', status: 'timeout', at: timeoutAt },
      { id: 'w1', name: longName, status: 'failed', at: recentAt },
    ])

    // open 场景去重：已提醒过的同一次失败不再重复返回，新一次失败（at 变更）会重新进入
    const seen = new Set([makeWatchFailureKey('w1', recentAt), makeWatchFailureKey('w2', timeoutAt)])
    expect(pickRecentWatchFailures(watches, now, undefined, seen)).toEqual([])
    const rerunFailed = [{ id: 'w1', name: longName, enabled: true, lastRun: { status: 'failed', at: now - 60_000 } }]
    expect(pickRecentWatchFailures(rerunFailed, now, undefined, seen)).toHaveLength(1)
  })

  it('watchFailures 显式为空时，即使 watchAnomalyCount > 0 也不触发实质线索冒泡，但仍保留工作台状态判断', () => {
    expect(
      hasSubstantiveMascotCues({
        trigger: 'open',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-17 星期四 20:00（晚间）',
        daysTogether: 10,
        watchAnomalyCount: 1,
        watchFailures: [],
      })
    ).toBe(false)
  })

  it('buildWelcomeMascotPrompt 与 buildMascotContextHint 清晰写明定时关切未跑通事实且不截断名称', () => {
    const failedAt = new Date(2026, 11, 17, 9, 0, 0).getTime()
    const fullName = 'SailFish 仓库新动态（非机器人 PR/Issue）'
    const ctx = {
      trigger: 'open' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-17 星期四 20:00（晚间）',
      daysTogether: 42,
      watchAnomalyCount: 1,
      watchFailures: [{ id: 'w1', name: fullName, status: 'failed' as const, at: failedAt }],
    }
    const prompt = buildWelcomeMascotPrompt(ctx)
    expect(prompt).toContain(`定时关切（后台自动巡检任务）上次执行未跑通：「${fullName}」（09:00 失败）`)
    expect(buildMascotContextHint(ctx)).toBe(`定时关切（后台自动巡检任务）上次执行未跑通：「${fullName}」（09:00 失败）`)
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

  it('filterTodayOrOverdueTodos 只保留已逾期与今天内到期的待办，且纯日期今天不会在白天误判逾期', () => {
    const now = new Date(2026, 11, 18, 14, 0, 0)
    const todos = [
      { title: '无截止备忘' },
      { title: '明天达观科技交流', dueDate: '2026-12-19' },
      { title: '今天纯日期待办', dueDate: '2026-12-18' },
      { title: '昨天逾期的材料', dueDate: '2026-12-17' },
    ]
    const res = filterTodayOrOverdueTodos(todos, now)
    expect(res.overdueCount).toBe(1)
    expect(res.urgent.map(t => t.title)).toEqual(['昨天逾期的材料', '今天纯日期待办'])
  })

  it('pickTodoForMascot 支持全量未完成待办按紧迫度与优先级排序，并逐条轮换', () => {
    const now = new Date(2026, 11, 18, 10, 0, 0)
    const todos = [
      { id: 't-low', title: '给旧设备装游戏', priority: 'low' },
      { id: 't-high-nodue', title: '推进三投联动 Skill', priority: 'high' },
      { id: 't-normal-later', title: '跟踪合同签署', priority: 'high', dueDate: '2026-12-22' },
      { id: 't-due-soon', title: '投行智能体数据对接', priority: 'urgent', dueDate: '2026-12-31', createdAt: '2026-07-27T00:00:00.000Z' },
      { id: 't-today', title: '把节点性工作发一发', priority: 'high', dueDate: '2026-12-18' },
    ]

    const seen = new Set<string>()
    const order: string[] = []
    for (let i = 0; i < todos.length; i++) {
      const res = pickTodoForMascot(todos, { language: 'zh-CN', now, excludeKeys: seen, allowWrapAround: false })
      expect(res.picked).toBeDefined()
      expect(res.totalCount).toBe(5)
      expect(res.overdueCount).toBe(0)
      order.push(res.picked!.item.id!)
      seen.add(res.picked!.key)
    }
    expect(order).toEqual(['t-today', 't-due-soon', 't-normal-later', 't-high-nodue', 't-low'])

    // open 场景（allowWrapAround: false）全轮完后不再重复冒泡
    const exhaustedOpen = pickTodoForMascot(todos, { language: 'zh-CN', now, excludeKeys: seen, allowWrapAround: false })
    expect(exhaustedOpen.picked).toBeUndefined()
    expect(exhaustedOpen.wrappedAround).toBe(false)

    // click 场景（allowWrapAround: true）全轮完后回绕从头开始
    const wrappedClick = pickTodoForMascot(todos, { language: 'zh-CN', now, excludeKeys: seen, allowWrapAround: true })
    expect(wrappedClick.picked?.item.id).toBe('t-today')
    expect(wrappedClick.picked?.displayLabel).toContain('今天到期')
    expect(wrappedClick.wrappedAround).toBe(true)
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

  it('MASCOT_TIPS_ZH 与 MASCOT_TIPS_EN 数量一致、无重复且全部不超过展示硬上限', () => {
    expect(MASCOT_TIPS_ZH.length).toBeGreaterThanOrEqual(100)
    expect(MASCOT_TIPS_ZH.length).toBe(MASCOT_TIPS_EN.length)
    expect(new Set(MASCOT_TIPS_ZH.map(i => i.text)).size).toBe(MASCOT_TIPS_ZH.length)
    expect(new Set(MASCOT_TIPS_EN.map(i => i.text)).size).toBe(MASCOT_TIPS_EN.length)
    for (const item of MASCOT_TIPS_ZH) {
      expect(Array.from(item.text).length).toBeLessThanOrEqual(WELCOME_MASCOT_HARD_MAX_CHARS_ZH)
      expect(item.contextHint.trim().length).toBeGreaterThan(0)
    }
    for (const item of MASCOT_TIPS_EN) {
      expect(Array.from(item.text).length).toBeLessThanOrEqual(WELCOME_MASCOT_HARD_MAX_CHARS_EN)
      expect(item.contextHint.trim().length).toBeGreaterThan(0)
    }
  })

  it('reconcileMascotVersionState 与 pickActiveVersionSpotlightTips 仅对升级用户开启 7 天新功能优先期，看过或到期自动退场', () => {
    const now = new Date(2026, 11, 18, 10, 0, 0).getTime()

    // 1. 全新安装：只记版本号，不开 spotlight
    const fresh = reconcileMascotVersionState(null, '11.17.0', now)
    expect(fresh).toEqual({ lastSeenVersion: '11.17.0' })
    expect(pickActiveVersionSpotlightTips('zh-CN', fresh, now)).toEqual([])

    // 2. 升级：开启新版本 spotlight，挑出本版带 sinceVersion 的 tips
    const upgraded = reconcileMascotVersionState({ lastSeenVersion: '11.16.0' }, '11.17.0', now)
    expect(upgraded.spotlightVersion).toBe('11.17.0')
    const active = pickActiveVersionSpotlightTips('zh-CN', upgraded, now)
    expect(active.length).toBeGreaterThan(0)
    expect(active.every(t => t.sinceVersion === '11.17.0')).toBe(true)

    // 3. 展示过一条后不再重复出现；全部展示完自动退场
    let state = upgraded
    for (const tip of active) {
      state = markSpotlightTipShown(state, tip.text)
    }
    expect(pickActiveVersionSpotlightTips('zh-CN', state, now)).toEqual([])

    // 4. 超过 7 天自动退场
    expect(
      pickActiveVersionSpotlightTips('zh-CN', upgraded, now + WELCOME_MASCOT_SPOTLIGHT_MAX_AGE_MS + 1000)
    ).toEqual([])

    // 5. 降级不触发 spotlight
    const downgraded = reconcileMascotVersionState(upgraded, '11.16.0', now)
    expect(downgraded.spotlightVersion).toBeUndefined()
    expect(compareSemver('11.17.0', '11.16.9')).toBeGreaterThan(0)
  })

  it('generateWelcomeMascotLine 在 open 无急事时由觉醒 AI 自然介绍新功能，有急事时仍先说急事，AI 异常平滑降级原文', async () => {
    const spotlight = [
      { text: '新版本日程可直接拖拽待办排期。', contextHint: '介绍 11.17.0 新功能：待办拖拽排期', sinceVersion: '11.17.0' },
    ]
    const chat = vi.fn(async (messages: AiMessage[]) => {
      const text = messages.map(m => m.content).join('\n')
      if (text.includes('刚升级到 v11.17.0')) return '刚更完新版，待办现在能直接拖进日程排时间了。'
      return '待办今天到期，记得处理'
    })

    // 无急事 open → 交给觉醒 AI 带着升级事实自然说出，并返回 spotlightTipText 供精准去重
    const openNewFeature = await generateWelcomeMascotLine(chat, {
      trigger: 'open',
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-18 星期五 10:00（上午）',
      daysTogether: 30,
      versionSpotlightTips: spotlight,
    })
    expect(openNewFeature.source).toBe('ai')
    expect(openNewFeature.category).toBe('version_spotlight')
    expect(openNewFeature.text).toBe('刚更完新版，待办现在能直接拖进日程排时间了。')
    expect(openNewFeature.spotlightTipText).toBe(spotlight[0].text)
    expect(chat.mock.calls[0]?.[0]?.[0]?.content).toContain('刚升级到 v11.17.0，新增的一项实用能力：')

    // 有急事 open → 急事优先，不让新功能盖过正事
    const openUrgent = await generateWelcomeMascotLine(chat, {
      trigger: 'open',
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-18 星期五 10:00（上午）',
      daysTogether: 30,
      openTodoTitles: ['提交季度汇报'],
      versionSpotlightTips: spotlight,
    })
    expect(openUrgent.category).toBe('cues')
    expect(openUrgent.text).toBe('待办今天到期，记得处理')

    // AI 异常时平滑降级到静态 tip 原文，仍保留 spotlightTipText
    const failChat = vi.fn(async () => { throw new Error('offline') })
    const fallbackSpotlight = await generateWelcomeMascotLine(
      failChat,
      {
        trigger: 'click',
        language: 'zh-CN',
        agentName: '旗鱼',
        timeLabel: '2026-12-18 星期五 10:00（上午）',
        daysTogether: 30,
        clickStreak: 2,
        recentClickCategories: ['banter'],
        versionSpotlightTips: spotlight,
      },
      { randomFn: () => 0.5 }
    )
    expect(fallbackSpotlight.source).toBe('preset')
    expect(fallbackSpotlight.category).toBe('version_spotlight')
    expect(fallbackSpotlight.text).toBe(spotlight[0].text)
    expect(fallbackSpotlight.spotlightTipText).toBe(spotlight[0].text)
  })

  it('extractReleaseHighlights 与 formatAppUpdateForMascot 清洗 HTML/Markdown 更新日志并生成事件摘要', () => {
    const htmlNotes = '<h3>v11.18.0</h3><ul><li>日程支持待办拖拽排期</li><li>新增模型测速对比</li><li>其他细节优化</li></ul>'
    expect(extractReleaseHighlights(htmlNotes)).toBe('日程支持待办拖拽排期；新增模型测速对比')

    const availZh = formatAppUpdateForMascot('available', { version: '11.18.0', releaseNotes: htmlNotes }, 'zh-CN')
    expect(availZh?.kind).toBe('app_update_available')
    expect(availZh?.summary).toContain('v11.18.0')
    expect(availZh?.summary).toContain('日程支持待办拖拽排期')

    const downEn = formatAppUpdateForMascot('downloaded', { version: '11.18.0', releaseNotes: '- Drag todos to calendar\n- Faster search' }, 'en-US')
    expect(downEn?.kind).toBe('app_update_downloaded')
    expect(downEn?.summary).toContain('v11.18.0')
    expect(downEn?.summary).toContain('Drag todos to calendar')
  })

  it('formatSensorEventForMascot 接入 milestone 与 awakening_enabled 生命周期事件，忽略普通启停事件', () => {
    const daysEvt: SensorEvent = {
      id: 'm1',
      type: 'milestone',
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'high',
      payload: { milestoneType: 'days_together', value: 30 },
    }
    expect(formatSensorEventForMascot(daysEvt, 'zh-CN')).toEqual({
      kind: 'milestone',
      summary: '咱们已经相伴满 30 天了',
    })

    const firstConvEvt: SensorEvent = {
      id: 'm2',
      type: 'milestone',
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'high',
      payload: { milestoneType: 'conversations', value: 1 },
    }
    expect(formatSensorEventForMascot(firstConvEvt, 'zh-CN')?.summary).toBe('刚才完成了咱们的第一次正式对话')

    const awakenEvt: SensorEvent = {
      id: 'l1',
      type: 'app_lifecycle',
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'normal',
      payload: { event: 'awakening_enabled' },
    }
    expect(formatSensorEventForMascot(awakenEvt, 'zh-CN')).toEqual({
      kind: 'awakening_enabled',
      summary: '刚刚开启觉醒，正式成为用户的桌面搭档',
    })

    const startedEvt: SensorEvent = {
      id: 'l2',
      type: 'app_lifecycle',
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'low',
      payload: { event: 'app_started' },
    }
    expect(formatSensorEventForMascot(startedEvt, 'zh-CN')).toBeNull()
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

  it('open 有真料时调用 AI 并返回规范化文案与 contextHint，异常时安全降级不抛错', async () => {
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
      category: 'cues',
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

  it('buildPersonaSystemPrompt 完整保留觉醒人格核心 5 块（不截断）并排除工具脚手架', () => {
    const longIdentity = '我是小鱼干，一个性格毒舌但办事靠谱的私人秘书。' + '补充设定'.repeat(60)
    const longSoul = '称呼用户为“老板”，说话干净利落，绝不写官话。' + '灵魂准则'.repeat(60)
    const persona = buildPersonaSystemPrompt({
      agentName: '小鱼干',
      mbtiType: 'INTJ',
      identityContent: longIdentity,
      soulContent: longSoul,
      userProfileContent: '用户喜欢喝手冲咖啡，常在深夜写代码。',
      bondContext: '你和用户已相伴 30 天，一起完成了 50 次任务。你们的关系：伙伴（羁绊值 60/100）。',
      aiRules: '平时说话别加感叹号。',
    })

    expect(persona).toContain(longIdentity)
    expect(persona).toContain(longSoul)
    expect(persona).toContain('# 关于用户')
    expect(persona).toContain('手冲咖啡')
    expect(persona).toContain('# 你的灵魂（重要！）')
    expect(persona).toContain('## 风格参考（MBTI）')
    expect(persona).toContain('# 你与用户的羁绊')
    expect(persona).toContain('# 用户自定义规则（必须遵守）')
    expect(persona).toContain('平时说话别加感叹号')
    expect(persona).not.toContain('# 主机环境')
    expect(persona).not.toContain('# 运行环境')
  })

  it('提供 personaSystemPrompt 时拆为 system + user 两条消息，user 不重复拼接人设', async () => {
    const persona = buildPersonaSystemPrompt({
      agentName: '小鱼干',
      mbtiType: 'ENFP',
      identityContent: '我是小鱼干',
      soulContent: '称呼用户为“船长”',
      userProfileContent: '',
      bondContext: '你和用户已相伴 15 天。',
      aiRules: '',
    })

    const messages = buildWelcomeMascotMessages({
      trigger: 'open',
      language: 'zh-CN',
      agentName: '小鱼干',
      personaSystemPrompt: persona,
      mbti: 'ENFP',
      timeLabel: '2026-12-16 星期三 14:00（下午）',
      daysTogether: 15,
      openTodoTitles: ['整理周报'],
    })

    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe('system')
    expect(messages[0].content).toBe(persona)
    expect(messages[1].role).toBe('user')
    expect(messages[1].content).toContain('整理周报')
    expect(messages[1].content).not.toContain('- 人设：')
    expect(messages[1].content).not.toContain('- 关系：')

    const chat = vi.fn(async (_msgs: AiMessage[]) => '船长，周报待办别忘了过一下')
    const res = await generateWelcomeMascotLine(chat, {
      trigger: 'open',
      language: 'zh-CN',
      agentName: '小鱼干',
      personaSystemPrompt: persona,
      mbti: 'ENFP',
      timeLabel: '2026-12-16 星期三 14:00（下午）',
      daysTogether: 15,
      openTodoTitles: ['整理周报'],
    })
    expect(res.success).toBe(true)
    expect(chat.mock.calls[0]?.[0]).toHaveLength(2)
    expect(chat.mock.calls[0]?.[0]?.[0]?.role).toBe('system')
  })

  it('pickRecentSensorEventItemForMascot 按 excludeKeys 去重，同一条生命周期事件不反复冒泡', () => {
    const now = Date.now()
    const events = [
      {
        id: 'evt-awaken-1',
        type: 'app_lifecycle' as const,
        source: 'app_lifecycle',
        timestamp: now - 120_000,
        priority: 'normal' as const,
        payload: { event: 'awakening_enabled' },
      },
      {
        id: 'evt-conv-1',
        type: 'milestone' as const,
        source: 'app_lifecycle',
        timestamp: now - 30_000,
        priority: 'normal' as const,
        payload: { milestoneType: 'conversations', value: 1 },
      },
    ]

    const first = pickRecentSensorEventItemForMascot(events, 'zh-CN', now)
    expect(first).toEqual({
      key: 'evt-conv-1',
      summary: '刚才完成了咱们的第一次正式对话',
    })

    // 标记 evt-conv-1 已说过后，跳过它；如两条都已说过则返回 undefined
    const seen = new Set<string>([makeSensorEventKey(events[1])])
    const second = pickRecentSensorEventItemForMascot(events, 'zh-CN', now, undefined, seen)
    expect(second?.key).toBe('evt-awaken-1')

    seen.add(makeSensorEventKey(events[0]))
    expect(pickRecentSensorEventItemForMascot(events, 'zh-CN', now, undefined, seen)).toBeUndefined()
    expect(pickRecentSensorEventForMascot(events, 'zh-CN', now, undefined, seen)).toBeUndefined()
  })

  it('formatSensorEventForMascot 接入 MCP 与微信等 IM 连接失败事件，忽略连接成功事件', () => {
    const mcpFail = {
      id: 'lifecycle-conn-mcp-1',
      type: 'app_lifecycle' as const,
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'normal' as const,
      payload: { event: 'connection_failed', channel: 'mcp', id: 'srv-1', name: 'GitHub' },
    }
    expect(formatSensorEventForMascot(mcpFail, 'zh-CN')).toEqual({
      kind: 'connection_failed',
      summary: 'MCP 服务「GitHub」连接失败了',
    })
    expect(formatSensorEventForMascot(mcpFail, 'en-US')).toEqual({
      kind: 'connection_failed',
      summary: 'MCP server "GitHub" failed to connect',
    })

    const wechatFail = {
      id: 'lifecycle-conn-im-1',
      type: 'app_lifecycle' as const,
      source: 'app_lifecycle',
      timestamp: Date.now(),
      priority: 'normal' as const,
      payload: { event: 'connection_failed', channel: 'im', id: 'wechat', name: 'wechat' },
    }
    expect(formatSensorEventForMascot(wechatFail, 'zh-CN')).toEqual({
      kind: 'connection_failed',
      summary: '微信连接失败或断开了',
    })
    expect(formatSensorEventForMascot(wechatFail, 'en-US')).toEqual({
      kind: 'connection_failed',
      summary: 'WeChat connection failed or disconnected',
    })

    // 连接成功（im_connected）不通过气泡打扰用户
    const imConnected = {
      id: 'im-conn-wechat-1',
      type: 'im_connected' as const,
      source: 'im:wechat',
      timestamp: Date.now(),
      priority: 'normal' as const,
      payload: { platform: 'wechat' },
    }
    expect(formatSensorEventForMascot(imConnected, 'zh-CN')).toBeNull()
  })

  it('AppLifecycleSensor.notifyConnectionFailed 同一通道在恢复前只报一次，恢复后重新解锁', () => {
    const emitted: SensorEvent[] = []
    const mockBus: EventBus = {
      emit: (evt) => { emitted.push(evt) },
      on: () => {},
      off: () => {},
      pending: () => 0,
      recentEvents: () => emitted,
    }
    const sensor = new AppLifecycleSensor(mockBus)
    // 传感器未启动时不发送，也不污染去重状态
    expect(sensor.notifyConnectionFailed({ channel: 'im', id: 'wechat', name: 'wechat' })).toBe(false)
    expect(emitted).toHaveLength(0)

    // 模拟已运行态
    ;(sensor as unknown as { _running: boolean })._running = true

    // 首次失败正常上报
    expect(sensor.notifyConnectionFailed({ channel: 'im', id: 'wechat', name: 'wechat', reason: 'timeout' })).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(emitted[0].payload).toMatchObject({ event: 'connection_failed', channel: 'im', id: 'wechat' })

    // 尚未恢复前重复失败被抑制，防止自动重连刷屏
    expect(sensor.notifyConnectionFailed({ channel: 'im', id: 'wechat', name: 'wechat' })).toBe(false)
    expect(emitted).toHaveLength(1)

    // 不同通道（如 MCP）互不影响
    expect(sensor.notifyConnectionFailed({ channel: 'mcp', id: 'gh', name: 'GitHub' })).toBe(true)
    expect(emitted).toHaveLength(2)

    // 微信恢复连接后清除去重，下次再断可重新提醒
    sensor.clearConnectionFailureState('im', 'wechat')
    expect(sensor.notifyConnectionFailed({ channel: 'im', id: 'wechat', name: 'wechat' })).toBe(true)
    expect(emitted).toHaveLength(3)
  })

  it('buildMascotCueCandidates 与 pickWeightedMascotCue 按紧迫度赋权、严格去重并在回绕时避开最后一条', () => {
    const now = new Date(2026, 11, 18, 10, 0, 0)
    const candidates = buildMascotCueCandidates({
      language: 'zh-CN',
      now,
      recentEvent: { key: 'evt-1', summary: '刚收到一封新邮件（周报）' },
      watchFailures: [{ id: 'w-1', name: '接口巡检', status: 'failed', at: now.getTime() - 60_000 }],
      todos: [
        { id: 't-today', title: '把节点性工作发一发', dueDate: '2026-12-18', priority: 'normal' },
        { id: 't-soon', title: '投行智能体推进', dueDate: '2026-12-19', priority: 'urgent' },
        { id: 't-high', title: '跟进合同签署', dueDate: '2026-12-28', priority: 'high' },
        { id: 't-low', title: '整理学习笔记', priority: 'low' },
      ],
    })

    // 权重校验：动态/关切异常/今日到期=4，即将到期或紧急=3，高优未到期=2，普通未到期=1
    const weightByKey = Object.fromEntries(candidates.map(c => [c.key, c.weight]))
    expect(weightByKey['event:evt-1']).toBe(4)
    expect(weightByKey[`watch:w-1:${now.getTime() - 60_000}`]).toBe(4)
    expect(weightByKey['todo:t-today']).toBe(4)
    expect(weightByKey['todo:t-soon']).toBe(3)
    expect(weightByKey['todo:t-high']).toBe(2)
    expect(weightByKey['todo:t-low']).toBe(1)

    // 严格去重：逐个抽完 6 条，绝不重复
    const seen = new Set<string>()
    let lastKey: string | undefined
    for (let i = 0; i < candidates.length; i++) {
      const res = pickWeightedMascotCue(candidates, {
        excludeKeys: seen,
        lastKey,
        allowWrapAround: false,
        randomFn: () => 0.99,
      })
      expect(res.wrappedAround).toBe(false)
      expect(res.picked).toBeDefined()
      expect(seen.has(res.picked!.key)).toBe(false)
      seen.add(res.picked!.key)
      lastKey = res.picked!.key
    }

    // open（allowWrapAround: false）全说完后返回 undefined，不再反复唠叨
    const exhaustedOpen = pickWeightedMascotCue(candidates, {
      excludeKeys: seen,
      lastKey,
      allowWrapAround: false,
      randomFn: () => 0,
    })
    expect(exhaustedOpen.picked).toBeUndefined()
    expect(exhaustedOpen.wrappedAround).toBe(false)

    // click（allowWrapAround: true）回绕时避开刚说过的 lastKey，防止连续撞车
    const wrappedClick = pickWeightedMascotCue(candidates, {
      excludeKeys: seen,
      lastKey,
      allowWrapAround: true,
      randomFn: () => 0,
    })
    expect(wrappedClick.wrappedAround).toBe(true)
    expect(wrappedClick.picked).toBeDefined()
    expect(wrappedClick.picked!.key).not.toBe(lastKey)
  })

  it('selectedCue 单主题模式：只把选定的一件事送给 AI、精准对齐 contextHint 并限制 recentLines 为最近 5 条', () => {
    const selectedCue = {
      kind: 'todo' as const,
      key: 'todo:t-soon',
      weight: 3,
      promptLine: '待办事项：投行智能体推进（紧急，即将到期）',
      contextHint: '待办事项：投行智能体推进（紧急，即将到期）',
    }
    const recentLines = Array.from({ length: 10 }, (_, i) => `历史句 ${i + 1}`)
    const ctx = {
      trigger: 'click' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-18 星期五 10:00（上午）',
      daysTogether: 10,
      selectedCue,
      // 即使同时传入其他旧字段，单主题模式下也不应被拼进 prompt
      openTodoTitles: ['不应出现的其他待办'],
      recentEventSummary: '不应出现的其他动态',
      recentLines,
    }

    expect(hasSubstantiveMascotCues(ctx)).toBe(true)
    expect(buildMascotContextHint(ctx)).toBe(selectedCue.contextHint)

    const prompt = buildWelcomeMascotPrompt(ctx)
    expect(prompt).toContain('这次要提的事：待办事项：投行智能体推进（紧急，即将到期）')
    expect(prompt).not.toContain('不应出现的其他待办')
    expect(prompt).not.toContain('不应出现的其他动态')
    expect(prompt).not.toContain('每次只挑其中一件说')
    // 只保留最近 5 条历史句（6~10）
    expect(prompt).toContain('历史句 10')
    expect(prompt).toContain('历史句 6')
    expect(prompt).not.toContain('历史句 5')
  })

  it('open 主动冒泡支持穿插未说过的常规实用 Tips，且急事线索不被常规 Tip 抢风头', async () => {
    const chat = vi.fn(async () => '今天到期的节点性工作记得推进一下。')
    const baseCtx = {
      trigger: 'open' as const,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-18 星期五 10:00（上午）',
      timePeriod: 'morning' as const,
      daysTogether: 10,
    }

    // 1) 无待提线索且命中 idle tip 概率：秒出未说过的常规 Tip，不调用 AI
    const idleTip = await generateWelcomeMascotLine(chat, baseCtx, {
      randomFn: () => 0.9,
      openIdleTipProbability: 0.4,
    })
    expect(chat).not.toHaveBeenCalled()
    expect(idleTip.success).toBe(true)
    expect(idleTip.source).toBe('preset')
    expect(idleTip.category).toBe('tip')
    expect(idleTip.contextHint).toBeTruthy()

    // 2) 非急事待办（weight < 4）且命中穿插概率：可穿插常规 Tip，不消耗 AI 调用
    const nonUrgentCue = {
      kind: 'todo' as const,
      key: 'todo:t-normal',
      weight: 1,
      promptLine: '待办事项：整理学习笔记（未到期）',
      contextHint: '待办事项：整理学习笔记（未到期）',
    }
    const mixedTip = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: nonUrgentCue, recentLines: [idleTip.text!] },
      { randomFn: () => 0.9, openNonUrgentTipProbability: 0.25 }
    )
    expect(chat).not.toHaveBeenCalled()
    expect(mixedTip.category).toBe('tip')
    expect(mixedTip.text).not.toBe(idleTip.text)

    // 3) 急事线索（weight === 4，如今日到期待办）：即使随机数很高也不被常规 Tip 抢风头
    const urgentCue = {
      kind: 'todo' as const,
      key: 'todo:t-today',
      weight: 4,
      promptLine: '待办事项：把节点性工作发一发（今天到期）',
      contextHint: '待办事项：把节点性工作发一发（今天到期）',
    }
    const urgentRes = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: urgentCue },
      { randomFn: () => 0.99, openNonUrgentTipProbability: 1 }
    )
    expect(chat).toHaveBeenCalledTimes(1)
    expect(urgentRes.category).toBe('cues')
    expect(urgentRes.source).toBe('ai')
  })

  it('后续切回首页（isFirstOpen === false）按线索轻重分层克制开口，未命中时安静跳过且不调 AI', async () => {
    const chat = vi.fn(async () => '今天那件事记得收个尾。')
    const baseCtx = {
      trigger: 'open' as const,
      isFirstOpen: false,
      language: 'zh-CN',
      agentName: '旗鱼',
      timeLabel: '2026-12-18 星期五 10:00（上午）',
      timePeriod: 'morning' as const,
      daysTogether: 10,
    }

    // 1) 空闲无新事：默认 0.25 概率开口；随机数 0.5 (>= 0.25) 安静跳过，0.1 (< 0.25) 开口
    const idleSkipped = await generateWelcomeMascotLine(chat, baseCtx, {
      randomFn: () => 0.5,
    })
    expect(idleSkipped).toEqual({ success: true, skipped: true })
    expect(chat).not.toHaveBeenCalled()

    const idleSpoke = await generateWelcomeMascotLine(chat, baseCtx, {
      randomFn: () => 0.1,
    })
    expect(idleSpoke.success).toBe(true)
    expect(idleSpoke.skipped).toBeUndefined()
    expect(idleSpoke.text).toBeTruthy()

    // 2) 普通未到期待办（weight < 4）：默认 0.45 概率；0.6 安静跳过，0.2 开口
    const normalCue = {
      kind: 'todo' as const,
      key: 'todo:t-normal',
      weight: 1,
      promptLine: '待办事项：整理周报（未到期）',
      contextHint: '待办事项：整理周报（未到期）',
    }
    const normalSkipped = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: normalCue },
      { randomFn: () => 0.6 }
    )
    expect(normalSkipped).toEqual({ success: true, skipped: true })
    expect(chat).not.toHaveBeenCalled()

    const normalSpoke = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: normalCue },
      { randomFn: () => 0.2, openNonUrgentTipProbability: 0 }
    )
    expect(normalSpoke.success).toBe(true)
    expect(normalSpoke.category).toBe('cues')
    expect(chat).toHaveBeenCalledTimes(1)

    // 3) 高优/急事线索（weight >= 4）：默认 0.9 概率；0.8 照常开口，0.95 才偶尔留白
    const urgentCue = {
      kind: 'recent_event' as const,
      key: 'evt:1',
      weight: 4,
      promptLine: '刚发生的动态：10 分钟后有日程「产品评审」',
      contextHint: '10 分钟后有日程「产品评审」',
    }
    const urgentSpoke = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: urgentCue },
      { randomFn: () => 0.8 }
    )
    expect(urgentSpoke.success).toBe(true)
    expect(urgentSpoke.category).toBe('cues')
    expect(chat).toHaveBeenCalledTimes(2)

    const urgentSkipped = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, selectedCue: urgentCue },
      { randomFn: () => 0.95 }
    )
    expect(urgentSkipped).toEqual({ success: true, skipped: true })
    expect(chat).toHaveBeenCalledTimes(2)

    // 4) 首次进入首页（isFirstOpen: true）即使空闲且随机数 0.99 也必定迎一句
    const firstOpen = await generateWelcomeMascotLine(
      chat,
      { ...baseCtx, isFirstOpen: true },
      { randomFn: () => 0.99 }
    )
    expect(firstOpen.success).toBe(true)
    expect(firstOpen.skipped).toBeUndefined()
    expect(firstOpen.text).toBeTruthy()
  })

  it('关切失败与连接失败线索均携带精简原因，且提示词明确气泡只做提醒不承诺代办', () => {
    const now = Date.UTC(2026, 11, 18, 8, 0, 0)
    const failures = pickRecentWatchFailures(
      [
        {
          id: 'w-dns',
          name: 'SailFish 仓库新动态',
          enabled: true,
          lastRun: {
            at: now - 10 * 60 * 1000,
            status: 'failed',
            error: '请求错误: 无法解析大模型 API 服务器地址 api.deepseek.com，DNS 解析失败',
          },
        },
      ],
      now
    )
    expect(failures).toHaveLength(1)
    expect(failures[0].error).toContain('DNS 解析失败')

    const candidates = buildMascotCueCandidates({
      language: 'zh-CN',
      watchFailures: failures,
    })
    expect(candidates[0].promptLine).toContain('DNS 解析失败')

    const watchEvt = formatSensorEventForMascot(
      {
        id: 'e-wf',
        type: 'watch_failure',
        source: 'watch:w-dns',
        timestamp: now,
        payload: { watchName: 'SailFish 仓库新动态', error: 'DNS 解析失败，网络断开' },
        priority: 'high',
      },
      'zh-CN'
    )
    expect(watchEvt?.summary).toContain('DNS 解析失败')

    const imEvt = formatSensorEventForMascot(
      {
        id: 'e-im',
        type: 'app_lifecycle',
        source: 'app_lifecycle',
        timestamp: now,
        payload: { event: 'connection_failed', channel: 'im', id: 'wechat', reason: '登录态已过期' },
        priority: 'normal',
      },
      'zh-CN'
    )
    expect(imEvt?.summary).toContain('微信连接失败或断开了')
    expect(imEvt?.summary).toContain('登录态已过期')

    const prompt = buildWelcomeMascotPrompt({
      trigger: 'event',
      agentName: '旗鱼',
      language: 'zh-CN',
      timeLabel: '2026-12-18 15:40',
      daysTogether: 10,
      eventSummary: imEvt?.summary,
    })
    expect(prompt).toContain('不在这里替用户直接操作或承诺代办')
  })
})
