import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { effectScope, ref } from 'vue'
import {
  formatMascotReplyMessage,
  getRpgCharDelayMs,
  parseMascotReplyMessage,
  useWelcomeMascotBubble,
} from '../useWelcomeMascotBubble'

describe('useWelcomeMascotBubble', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('getRpgCharDelayMs 对逗号、句末标点与普通字给出不同停顿节奏', () => {
    expect(getRpgCharDelayMs('旗')).toBeLessThan(getRpgCharDelayMs('，'))
    expect(getRpgCharDelayMs('，')).toBeLessThan(getRpgCharDelayMs('。'))
    expect(getRpgCharDelayMs('~')).toBe(getRpgCharDelayMs('。'))
  })

  it('未觉醒时不调用模型；断网时优先展示 offline 气泡', async () => {
    const generateLine = vi.fn(async () => ({ success: true, text: '你好呀' }))
    const isOnline = ref(true)
    const awakened = ref(false)
    const active = ref(true)
    const ready = ref(true)
    const suppressAi = ref(false)

    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline,
      awakened,
      active,
      ready,
      suppressAi,
      pickTipHint: () => 'tip',
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    await vi.advanceTimersByTimeAsync(1000)
    expect(generateLine).not.toHaveBeenCalled()
    expect(state.bubbleMode.value).toBe('none')

    // 断网时即便未觉醒也优先展示离线气泡
    isOnline.value = false
    await Promise.resolve()
    expect(state.bubbleMode.value).toBe('offline')

    scope.stop()
  })

  it('已觉醒进入首页自动实时生成台词并按 RPG 逐字打出，停留后自动淡出', async () => {
    const generateLine = vi.fn(async () => ({ success: true, text: '午安，休息下~' }))
    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      pickTipHint: () => '按快捷键可语音输入',
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    // 600ms 稳定延迟后发出请求
    await vi.advanceTimersByTimeAsync(600)
    expect(generateLine).toHaveBeenCalledTimes(1)
    expect(generateLine).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'open' }))

    // 打字中
    await vi.advanceTimersByTimeAsync(100)
    expect(state.bubbleMode.value).toBe('ai')
    expect(state.isTyping.value).toBe(true)
    expect(state.displayedText.value.length).toBeGreaterThan(0)
    expect(state.displayedText.value.length).toBeLessThan(6)

    // 打完后显示完整文案且光标收起
    await vi.advanceTimersByTimeAsync(1000)
    expect(state.displayedText.value).toBe('午安，休息下~')
    expect(state.isTyping.value).toBe(false)

    // 停留 7 秒后自动收起
    await vi.advanceTimersByTimeAsync(7000)
    expect(state.bubbleMode.value).toBe('none')

    scope.stop()
  })

  it('点击旗鱼立刻进入 thinking 态，请求失败时回退到本地短句；事件气泡有冷却防刷屏', async () => {
    let resolveClick!: (val: { success: boolean; text?: string }) => void
    const generateLine = vi.fn((params: { trigger: string }) => {
      if (params.trigger === 'click') {
        return new Promise<{ success: boolean; text?: string }>((resolve) => {
          resolveClick = resolve
        })
      }
      return Promise.resolve({ success: true, text: '收到新邮件，我去看看' })
    })

    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      pickTipHint: () => 'tip',
      clickFallbackText: () => '在呢，随时待命~',
      generateLine,
    }))!

    // 点击立刻切 thinking
    state.triggerClickLine()
    expect(state.bubbleMode.value).toBe('thinking')

    // 模拟模型失败 → 回退到本地短句并打字打出
    resolveClick({ success: false })
    await vi.advanceTimersByTimeAsync(1500)
    expect(state.displayedText.value).toBe('在呢，随时待命~')

    // 连续触发 2 次后台事件，冷却期内只请求 1 次
    const beforeCalls = generateLine.mock.calls.length
    state.triggerEventLine('刚收到一封新邮件')
    state.triggerEventLine('又收到一封新邮件')
    await Promise.resolve()
    expect(generateLine.mock.calls.length - beforeCalls).toBe(1)

    scope.stop()
  })

  it('悬停气泡时暂停自动淡出，移开后恢复淡出，且 currentQuote 保留台词与事件背景', async () => {
    const generateLine = vi.fn(async () => ({ success: true, text: '收到新邮件，我先看看' }))
    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      pickTipHint: () => 'tip',
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    state.triggerEventLine('收到来自 Alice 的新邮件「Q3 评审」')
    await vi.advanceTimersByTimeAsync(1500)
    expect(state.bubbleMode.value).toBe('ai')
    expect(state.currentQuote.value).toEqual({
      text: '收到新邮件，我先看看',
      eventSummary: '收到来自 Alice 的新邮件「Q3 评审」',
    })

    // 悬停期间超过 7 秒也不淡出
    state.setHovered(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(state.bubbleMode.value).toBe('ai')

    // 移开鼠标后恢复倒计时淡出
    state.setHovered(false)
    await vi.advanceTimersByTimeAsync(7000)
    expect(state.bubbleMode.value).toBe('none')
    expect(state.currentQuote.value).toBeNull()

    scope.stop()
  })

  it('open 触发返回的 contextHint 也会保留在 currentQuote.eventSummary 里，便于跳进联络时带出处', async () => {
    const generateLine = vi.fn(async () => ({
      success: true,
      text: '周报待办要不要先过一下？',
      source: 'ai' as const,
      contextHint: '待办事项：整理周报',
    }))
    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    await vi.advanceTimersByTimeAsync(2000)
    expect(state.currentQuote.value).toEqual({
      text: '周报待办要不要先过一下？',
      eventSummary: '待办事项：整理周报',
    })

    scope.stop()
  })

  it('formatMascotReplyMessage 只生成纯净引用头，parseMascotReplyMessage 解析并兼容旧格式剥离背景行', () => {
    const formatted = formatMascotReplyMessage(
      { text: '收到新邮件，我去看看', eventSummary: '收到来自 Alice 的新邮件' },
      '什么邮件呀？'
    )
    expect(formatted).toBe('> 「收到新邮件，我去看看」\n\n什么邮件呀？')
    expect(parseMascotReplyMessage(formatted)).toEqual({
      quote: '收到新邮件，我去看看',
      body: '什么邮件呀？',
    })

    // 兼容旧历史里可能残留的 _背景：..._ 行，展示层干净剥离
    const legacy = '> 「中午好，下午那场交流」\n> _背景：有个日程快到了_\n\n下午是什么'
    expect(parseMascotReplyMessage(legacy)).toEqual({
      quote: '中午好，下午那场交流',
      body: '下午是什么',
    })

    expect(parseMascotReplyMessage('普通消息')).toBeNull()
  })

  it('短时间内连续点击头像会递增 clickStreak，超过冷却窗口后重置为 1', async () => {
    const receivedStreaks: Array<number | undefined> = []
    const generateLine = vi.fn(async (params: { trigger: string; clickStreak?: number }) => {
      if (params.trigger === 'click') {
        receivedStreaks.push(params.clickStreak)
      }
      return { success: true, text: `第${params.clickStreak ?? 0}下` }
    })

    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    // 连续点 4 次（每次间隔 1 秒）
    state.triggerClickLine()
    await vi.advanceTimersByTimeAsync(1000)
    state.triggerClickLine()
    await vi.advanceTimersByTimeAsync(1000)
    state.triggerClickLine()
    await vi.advanceTimersByTimeAsync(1000)
    state.triggerClickLine()
    await vi.advanceTimersByTimeAsync(1000)

    // 停顿超过 10 秒窗口后再点，重置为 1
    await vi.advanceTimersByTimeAsync(11_000)
    state.triggerClickLine()
    await vi.advanceTimersByTimeAsync(500)

    expect(receivedStreaks).toEqual([1, 2, 3, 4, 1])

    scope.stop()
  })

  it('实时事件与觉醒开启后的 open 调度不碰撞，避免把刚触发的事件气泡顶掉', async () => {
    const triggers: string[] = []
    const generateLine = vi.fn(async (params: { trigger: string }) => {
      triggers.push(params.trigger)
      return { success: true, text: '正式见面啦，以后多关照！' }
    })

    const awakened = ref(false)
    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened,
      active: ref(true),
      ready: ref(true),
      suppressAi: ref(false),
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    // 模拟在首页当场开启觉醒：awakened 刚变 true（埋下 600ms open 定时器），50ms 后实时事件到达
    awakened.value = true
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(50)
    state.triggerEventLine('刚刚开启觉醒，正式成为用户的桌面搭档')

    // 走过 600ms open 窗口与打字时间，应只触发 1 次 event，不再追加 open
    await vi.advanceTimersByTimeAsync(2000)
    expect(triggers).toEqual(['event'])
    expect(state.displayedText.value).toBe('正式见面啦，以后多关照！')

    scope.stop()
  })

  it('后续切回首页遵守 60 秒冷却，且后端返回 skipped 时安静不弹气泡', async () => {
    let callCount = 0
    const generateLine = vi.fn(async () => {
      callCount += 1
      if (callCount === 1) return { success: true, text: '早安！' }
      return { success: true, skipped: true }
    })

    const active = ref(true)
    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline: ref(true),
      awakened: ref(true),
      active,
      ready: ref(true),
      suppressAi: ref(false),
      clickFallbackText: () => '在呢~',
      generateLine,
    }))!

    // 首次进入首页
    await vi.advanceTimersByTimeAsync(10_000)
    expect(generateLine).toHaveBeenCalledTimes(1)
    expect(state.bubbleMode.value).toBe('none')

    // 30 秒后切出再切回（未满 60 秒冷却）：不发新请求
    active.value = false
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(30_000)
    active.value = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(generateLine).toHaveBeenCalledTimes(1)

    // 再过 35 秒切出再切回（已满 60 秒冷却）：发第 2 次请求，后端返回 skipped → 保持安静
    active.value = false
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(35_000)
    active.value = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(generateLine).toHaveBeenCalledTimes(2)
    expect(state.bubbleMode.value).toBe('none')
    expect(state.displayedText.value).toBe('')

    scope.stop()
  })
})
