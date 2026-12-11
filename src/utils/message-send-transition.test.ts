import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  computeFlightOffset,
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

  it('新提问置顶时从容器底边附近向上飞入，且横向收敛在 ±28px 内', () => {
    const source = rect(20, 640, 560, 48)
    const target = rect(360, 62, 220, 44)
    const { dx, dy } = computeFlightOffset(source, target, container)
    expect(dy).toBeGreaterThan(400)
    expect(dy).toBeLessThanOrEqual(550)
    expect(dx).toBeLessThan(0)
    expect(dx).toBeGreaterThanOrEqual(-28)
  })

  it('补充气泡贴近底部时保底向上微位移，不反向掉落', () => {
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

describe('MessageSendTransition 状态机', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function makeElement(bounds: RectLike, extra?: Partial<{ animate: ReturnType<typeof vi.fn>; querySelectorAll: ReturnType<typeof vi.fn> }>) {
    const classes = new Set<string>()
    return {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      getBoundingClientRect: () => bounds,
      animate: extra?.animate,
      querySelectorAll: extra?.querySelectorAll,
    } as unknown as HTMLElement
  }

  it('capture 未消费超过 TTL 自动失效，且不产生残留副作用', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    transition.capture([sourceEl])
    expect(transition.pending).toBe(true)

    vi.advanceTimersByTime(1100)
    expect(transition.pending).toBe(false)
  })

  it('armHold 超时未进入 play 时自动 cancel 恢复状态', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    transition.capture([sourceEl])
    transition.armHold(true)
    onChange.mockClear()

    vi.advanceTimersByTime(650)
    expect(transition.pending).toBe(false)
    expect(onChange).toHaveBeenCalledWith(false, false)
  })

  it('连续两次 play 时旧定时器被清除，不会误杀第二次动画', () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    const animations: { cancel: ReturnType<typeof vi.fn>; resolveFinished: () => void }[] = []
    const makeAnim = () => {
      let resolveFinished = () => {}
      const finished = new Promise<void>(resolve => { resolveFinished = resolve })
      const cancel = vi.fn()
      const handle = { cancel, resolveFinished }
      animations.push(handle)
      return { cancel, finished }
    }

    const target1 = makeElement(rect(300, 62, 200, 40), { animate: vi.fn(makeAnim) })
    const container1 = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [target1]),
    })

    transition.capture([sourceEl])
    transition.armHold(true)
    transition.play(container1)
    expect(container1.classList.contains('message-send-active')).toBe(true)
    expect(target1.dataset.sendFlight).toBe('moving')

    // 推进 300ms 后发起第二次发送，旧的 500ms 兜底定时器必须被清掉
    vi.advanceTimersByTime(300)
    const target2 = makeElement(rect(300, 62, 200, 40), { animate: vi.fn(makeAnim) })
    const container2 = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [target2]),
    })
    transition.capture([sourceEl])
    transition.play(container2)

    expect(animations[0].cancel).toHaveBeenCalledTimes(1)
    expect(container1.classList.contains('message-send-active')).toBe(false)
    expect(container2.classList.contains('message-send-active')).toBe(true)

    // 再推进 250ms（超过第一次兜底点，但小于第二次结束点），第二次动画仍应存活
    vi.advanceTimersByTime(250)
    expect(container2.classList.contains('message-send-active')).toBe(true)
    expect(animations[1].cancel).not.toHaveBeenCalled()

    // 超过第二次兜底时长后自动收尾
    vi.advanceTimersByTime(SEND_FLIGHT_DURATION_MS)
    expect(container2.classList.contains('message-send-active')).toBe(false)
    expect(target2.dataset.sendFlight).toBeUndefined()
  })

  it('乐观气泡 DOM 在动画中途被替换时，按当前进度无缝续接到新节点', async () => {
    const onChange = vi.fn()
    const transition = new MessageSendTransition(onChange)
    const sourceEl = makeElement(rect(20, 620, 400, 40))

    let rejectFirst: (err?: unknown) => void = () => {}
    const firstAnim = {
      currentTime: 0,
      cancel: vi.fn(),
      finished: new Promise<void>((_, reject) => { rejectFirst = reject }),
    }
    const secondAnim = {
      currentTime: 0,
      cancel: vi.fn(),
      finished: new Promise<void>(() => {}),
    }

    const oldTarget = makeElement(rect(300, 62, 200, 40), {
      animate: vi.fn(() => firstAnim),
    }) as HTMLElement & { isConnected: boolean }
    oldTarget.isConnected = true

    const newTarget = makeElement(rect(300, 62, 200, 40), {
      animate: vi.fn(() => secondAnim),
    }) as HTMLElement & { isConnected: boolean }
    newTarget.isConnected = true

    let currentTarget: HTMLElement = oldTarget
    const container = makeElement(rect(0, 50, 600, 550), {
      querySelectorAll: vi.fn(() => [currentTarget]),
    })

    transition.capture([sourceEl])
    transition.play(container)
    expect(oldTarget.dataset.sendFlight).toBe('moving')

    // 模拟 120ms 后后端正式 step 替换乐观 step：旧节点脱离 DOM、新节点挂上、旧动画 abort
    vi.advanceTimersByTime(120)
    oldTarget.isConnected = false
    currentTarget = newTarget
    rejectFirst(new Error('AbortError'))
    await Promise.resolve()
    await Promise.resolve()

    expect(newTarget.dataset.sendFlight).toBe('moving')
    expect(secondAnim.currentTime).toBeGreaterThanOrEqual(120)
    expect(container.classList.contains('message-send-active')).toBe(true)

    transition.cancel()
    expect(secondAnim.cancel).toHaveBeenCalledTimes(1)
    expect(newTarget.dataset.sendFlight).toBeUndefined()
  })
})
