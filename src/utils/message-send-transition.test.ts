import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  computeFlightOffset,
  evaluateSendEasing,
  MessageSendTransition,
  scrollDeltaToReveal,
  SEND_FLIGHT_DURATION_MS,
  unionRects,
  type RectLike,
} from './message-send-transition'

const rect = (left: number, top: number, width: number, height: number): RectLike => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
})

describe('evaluateSendEasing', () => {
  it('端点精确且严格单调递增、无过冲（起步利落、尾段柔和减速）', () => {
    expect(evaluateSendEasing(-0.1)).toBe(0)
    expect(evaluateSendEasing(0)).toBe(0)
    expect(evaluateSendEasing(1)).toBe(1)
    expect(evaluateSendEasing(1.5)).toBe(1)

    let prev = 0
    for (let i = 1; i <= 20; i++) {
      const p = evaluateSendEasing(i / 20)
      expect(p).toBeGreaterThanOrEqual(prev)
      expect(p).toBeLessThanOrEqual(1)
      prev = p
    }
    // cubic-bezier(0.16, 1, 0.3, 1) 在 t=0.25 时应已超过一半路程
    expect(evaluateSendEasing(0.25)).toBeGreaterThan(0.55)
    expect(evaluateSendEasing(0.5)).toBeGreaterThan(0.8)
  })
})

describe('unionRects', () => {
  it('合并多个非空矩形的包围盒并忽略空矩形', () => {
    expect(unionRects([
      rect(0, 0, 0, 0),
      rect(20, 620, 400, 40),
      rect(30, 560, 120, 50),
    ])).toEqual({
      left: 20,
      top: 560,
      right: 420,
      bottom: 660,
      width: 400,
      height: 100,
    })
  })

  it('全为空时返回 null', () => {
    expect(unionRects([rect(0, 0, 0, 20)])).toBeNull()
  })
})

describe('computeFlightOffset', () => {
  const container = rect(0, 50, 600, 550) // bottom = 600

  it('无列表滚动时从容器底边附近向上飞入，且横向收敛在 ±28px 内', () => {
    const source = rect(20, 640, 560, 48)
    const target = rect(360, 62, 220, 44)
    const { dx, dy } = computeFlightOffset(source, target, container)
    expect(dy).toBeGreaterThan(400)
    expect(dy).toBeLessThanOrEqual(550)
    expect(dx).toBeLessThan(0)
    expect(dx).toBeGreaterThanOrEqual(-28)
  })

  it('有列表同步滚动且长历史跟底态时，附加 dy 极小且非负，绝不叠压历史消息', () => {
    const source = rect(20, 616, 560, 48)
    // 气泡紧贴最后一条历史消息下方，自然起点就在视口底边附近
    const targetAtStart = rect(360, 598, 220, 44)
    const { dy } = computeFlightOffset(source, targetAtStart, container, 340)
    expect(dy).toBeGreaterThanOrEqual(0)
    expect(dy).toBeLessThanOrEqual(28)
    expect(dy).toBe(18)
  })

  it('有列表同步滚动且自然起点略低于视口底边时，附加 dy 不取负值', () => {
    const source = rect(20, 616, 560, 48)
    const targetAtStart = rect(360, 622, 220, 44)
    const { dy } = computeFlightOffset(source, targetAtStart, container, 340)
    expect(dy).toBe(0)
  })

  it('有列表同步滚动且半屏历史时，用正向 dy 补齐到视口底边让历史与气泡同时抵达终点', () => {
    const source = rect(20, 620, 560, 48)
    const targetAtStart = rect(360, 380, 220, 44)
    const { dy } = computeFlightOffset(source, targetAtStart, container, 120)
    // clampedBottomTop = 600 - 11 = 589，额外补 589 - 380 = 209
    expect(dy).toBe(209)
  })

  it('补充气泡贴近底部且无滚动时保底向上微位移，不反向掉落', () => {
    const source = rect(20, 620, 560, 48)
    const target = rect(360, 560, 220, 40)
    const { dy } = computeFlightOffset(source, target, container)
    expect(dy).toBeGreaterThanOrEqual(24)
  })

  it('源在目标上方等异常位置时仍保底正向升入', () => {
    const source = rect(20, 100, 560, 48)
    const target = rect(360, 400, 220, 40)
    const { dy } = computeFlightOffset(source, target, container)
    expect(dy).toBe(24)
  })
})

describe('scrollDeltaToReveal', () => {
  it('只滚动超出视口底部的那一截', () => {
    expect(scrollDeltaToReveal(360, 420, 0, 400)).toBe(28)
  })

  it('落在视口上方时往回滚', () => {
    expect(scrollDeltaToReveal(-30, 20, 0, 400)).toBe(-38)
  })

  it('已经在视口里时不滚', () => {
    expect(scrollDeltaToReveal(120, 160, 0, 400)).toBe(0)
  })
})

describe('MessageSendTransition 状态机与同步滚动', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number,
    )
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function makeElement(
    bounds: RectLike,
    extra?: Partial<{
      scrollTop: number
      scrollHeight: number
      clientHeight: number
      isConnected: boolean
      querySelectorAll: ReturnType<typeof vi.fn>
    }>,
  ) {
    const classes = new Set<string>()
    return {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      scrollTop: extra?.scrollTop ?? 0,
      scrollHeight: extra?.scrollHeight ?? 2000,
      clientHeight: extra?.clientHeight ?? bounds.height,
      isConnected: extra?.isConnected ?? true,
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      getBoundingClientRect: () => bounds,
      querySelectorAll: extra?.querySelectorAll,
    } as unknown as HTMLElement & {
      scrollTop: number
      scrollHeight: number
      clientHeight: number
      isConnected: boolean
    }
  }

  it('capture 未消费超过 TTL 自动失效，且不产生残留副作用', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    transition.capture([sourceEl])
    expect(transition.pending).toBe(true)
    expect(transition.active).toBe(false)

    vi.advanceTimersByTime(1100)
    expect(transition.pending).toBe(false)
  })

  it('armHold 期间 active 为 true，超时未进入 play 时自动 cancel 恢复状态', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    transition.capture([sourceEl])
    transition.armHold(true)
    expect(transition.active).toBe(true)
    onChange.mockClear()

    vi.advanceTimersByTime(650)
    expect(transition.pending).toBe(false)
    expect(transition.active).toBe(false)
    expect(onChange).toHaveBeenCalledWith(false, false)
  })

  it('历史滚动与气泡位移在同一个 rAF 循环里同步平滑推进，结束后清理样式并精确落位', () => {
    const onChange = vi.fn()
    const onScrollFrame = vi.fn()
    const onScrollSettled = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    // 起点在视口底边（598），滚完 340px 后落到 258（视口靠上黄金分割处）
    const target = makeElement(rect(360, 598, 220, 44))
    const container = makeElement(rect(0, 50, 600, 550), {
      scrollTop: 500,
      scrollHeight: 1600,
      clientHeight: 550,
      querySelectorAll: vi.fn(() => [target]),
    })

    transition.capture([sourceEl])
    transition.armHold(true)
    transition.play(container, {
      holdReplies: true,
      scroll: {
        startScrollTop: 500,
        targetScrollTop: 840,
        onScrollFrame,
        onScrollSettled,
      },
    })

    // 第 0 帧：历史仍在起点 500，未提前瞬移
    expect(container.scrollTop).toBe(500)
    expect(target.dataset.sendFlight).toBe('moving')
    expect(target.style.transform).toContain('translate3d(')
    expect(transition.active).toBe(true)

    // 推进 80ms：历史与气泡同步处于中间位置
    vi.advanceTimersByTime(80)
    const midScroll = container.scrollTop
    expect(midScroll).toBeGreaterThan(500)
    expect(midScroll).toBeLessThan(840)
    expect(onScrollFrame).toHaveBeenCalled()
    expect(target.dataset.sendFlight).toBe('moving')

    // 动画中途若 virtua 重测微调终点，应无缝追新终点
    transition.updateScrollTarget(856)

    // 推进至结束
    vi.advanceTimersByTime(SEND_FLIGHT_DURATION_MS)
    expect(container.scrollTop).toBe(856)
    expect(onScrollSettled).toHaveBeenCalledTimes(1)
    expect(transition.active).toBe(false)
    expect(container.classList.contains('message-send-active')).toBe(false)
    expect(target.dataset.sendFlight).toBeUndefined()
    expect(target.style.transform).toBe('')
    expect(target.style.opacity).toBe('')
  })

  it('用户滚动打断 cancel() 保持当前 scrollTop 不强拽；snapScroll: true 时直接落位', () => {
    const transition = new MessageSendTransition()
    const sourceEl = makeElement(rect(20, 620, 400, 40))
    const target = makeElement(rect(360, 598, 220, 44))
    const container = makeElement(rect(0, 50, 600, 550), {
      scrollTop: 500,
      scrollHeight: 1600,
      clientHeight: 550,
      querySelectorAll: vi.fn(() => [target]),
    })

    const onSettled1 = vi.fn()
    transition.capture([sourceEl])
    transition.play(container, {
      scroll: { startScrollTop: 500, targetScrollTop: 840, onScrollSettled: onSettled1 },
    })
    vi.advanceTimersByTime(64)
    const interruptedAt = container.scrollTop
    expect(interruptedAt).toBeGreaterThan(500)
    expect(interruptedAt).toBeLessThan(840)

    // 默认 cancel（模拟滚轮/拖滚动条上翻）：保留当前位置，不强拽到终点
    transition.cancel()
    expect(container.scrollTop).toBe(interruptedAt)
    expect(onSettled1).not.toHaveBeenCalled()

    // snapScroll: true（模拟按 Esc 跳过动画）：直接落到终点
    const onSettled2 = vi.fn()
    container.scrollTop = 500
    transition.capture([sourceEl])
    transition.play(container, {
      scroll: { startScrollTop: 500, targetScrollTop: 840, onScrollSettled: onSettled2 },
    })
    vi.advanceTimersByTime(64)
    transition.cancel({ snapScroll: true })
    expect(container.scrollTop).toBe(840)
    expect(onSettled2).toHaveBeenCalledTimes(1)
  })

  it('连续两次 play 时旧定时器被清除，不会误杀第二次动画', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    const target1 = makeElement(rect(300, 62, 200, 40))
    const container1 = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [target1]),
    })

    transition.capture([sourceEl])
    transition.armHold(true)
    transition.play(container1)
    expect(container1.classList.contains('message-send-active')).toBe(true)
    expect(target1.dataset.sendFlight).toBe('moving')

    // 推进 300ms 后发起第二次发送，旧的兜底定时器必须被清掉
    vi.advanceTimersByTime(300)
    const target2 = makeElement(rect(300, 62, 200, 40))
    const container2 = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [target2]),
    })
    transition.capture([sourceEl])
    transition.play(container2)

    expect(container1.classList.contains('message-send-active')).toBe(false)
    expect(target1.dataset.sendFlight).toBeUndefined()
    expect(container2.classList.contains('message-send-active')).toBe(true)

    // 再推进 200ms（仍在第二次 380ms 内），第二次动画仍应存活
    vi.advanceTimersByTime(200)
    expect(container2.classList.contains('message-send-active')).toBe(true)
    expect(target2.dataset.sendFlight).toBe('moving')

    // 推进至第二次结束，自动收尾清理
    vi.advanceTimersByTime(SEND_FLIGHT_DURATION_MS)
    expect(container2.classList.contains('message-send-active')).toBe(false)
    expect(target2.dataset.sendFlight).toBeUndefined()
  })

  it('乐观气泡 DOM 在动画中途被替换时，按当前进度无缝续接到新节点', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    const oldTarget = makeElement(rect(300, 62, 200, 40))
    const newTarget = makeElement(rect(300, 62, 200, 40))

    let currentTarget: HTMLElement = oldTarget
    const container = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [currentTarget]),
    })

    transition.capture([sourceEl])
    transition.play(container)
    expect(oldTarget.dataset.sendFlight).toBe('moving')

    // 模拟 120ms 后后端正式 step 替换乐观 step：旧节点脱离 DOM、新节点挂上
    vi.advanceTimersByTime(120)
    oldTarget.isConnected = false
    currentTarget = newTarget
    vi.advanceTimersByTime(20)

    expect(newTarget.dataset.sendFlight).toBe('moving')
    expect(Number(newTarget.dataset.sendFlightElapsed)).toBeGreaterThanOrEqual(120)
    expect(newTarget.style.transform).toContain('translate3d(')
    expect(container.classList.contains('message-send-active')).toBe(true)

    transition.cancel()
    expect(newTarget.dataset.sendFlight).toBeUndefined()
    expect(newTarget.style.transform).toBe('')
  })
})
