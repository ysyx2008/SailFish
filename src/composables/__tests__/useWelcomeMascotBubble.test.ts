import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { effectScope, ref } from 'vue'
import { getRpgCharDelayMs, useWelcomeMascotBubble } from '../useWelcomeMascotBubble'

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

  it('未觉醒或关闭气泡开关时不调用模型；断网时优先展示 offline 气泡', async () => {
    const generateLine = vi.fn(async () => ({ success: true, text: '你好呀' }))
    const isOnline = ref(true)
    const awakened = ref(false)
    const enabled = ref(true)
    const active = ref(true)
    const ready = ref(true)
    const suppressAi = ref(false)

    const scope = effectScope()
    const state = scope.run(() => useWelcomeMascotBubble({
      isOnline,
      awakened,
      enabled,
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
      enabled: ref(true),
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
      enabled: ref(true),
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
})
