/**
 * 发送气泡与历史对话的同步入场动画。
 * 由单个 rAF 循环同步驱动容器 scrollTop（历史与列表平滑上移）与真实消息气泡的
 * GPU 合成层（transform + opacity）入场，保证历史对话与新气泡零相位差、同曲线一起向上运动；
 * 不拆字形、不建全局 body 浮层、不给 virtua 虚拟列表套 translateY 平移锁。
 * 若乐观消息在动画中途被后端正式 step 替换导致 Vue 重建节点，自动按当前进度无缝续接。
 */

export interface RectLike {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface SendScrollPlan {
  /** 动画起点 scrollTop（当前位置，或距终点不超过 maxSlide 的预定位） */
  startScrollTop: number
  /** 动画终点 scrollTop（黄金分割锚点或贴底） */
  targetScrollTop: number
  /** 每帧写入 scrollTop 后通知外部同步滚动追踪状态 */
  onScrollFrame?: (scrollTop: number) => void
  /** 动画自然结束或对齐落位后的收尾回调 */
  onScrollSettled?: () => void
}

export const SEND_FLIGHT_DURATION_MS = 380
export const SEND_FLIGHT_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)'
const CAPTURE_TTL_MS = 1000
const HOLD_TIMEOUT_MS = 600
const MAX_LAYOUT_WAITS = 4
const MIN_UPWARD_SHIFT_PX = 24
const MAX_SYNCED_EXTRA_DY = 28
const MAX_HORIZONTAL_SHIFT_PX = 28
const OPACITY_RAMP_END = 0.24
const START_OPACITY = 0.12
const START_SCALE = 0.96

/**
 * 精确求值 cubic-bezier(0.16, 1, 0.3, 1)（expo-out，起步利落、尾段柔和减速、无过冲）。
 */
export function evaluateSendEasing(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const x1 = 0.16
  const y1 = 1
  const x2 = 0.3
  const y2 = 1

  const sampleX = (u: number) => ((1 - 3 * x2 + 3 * x1) * u + (3 * x2 - 6 * x1)) * u * u + 3 * x1 * u
  const sampleDX = (u: number) => (3 * (1 - 3 * x2 + 3 * x1) * u + 2 * (3 * x2 - 6 * x1)) * u + 3 * x1
  const sampleY = (u: number) => ((1 - 3 * y2 + 3 * y1) * u + (3 * y2 - 6 * y1)) * u * u + 3 * y1 * u

  let u = t
  for (let i = 0; i < 6; i++) {
    const dx = sampleX(u) - t
    if (Math.abs(dx) < 1e-6) break
    const slope = sampleDX(u)
    if (Math.abs(slope) < 1e-6) break
    u -= dx / slope
    if (u < 0 || u > 1) break
  }
  if (u < 0 || u > 1 || Math.abs(sampleX(u) - t) > 1e-5) {
    let lo = 0
    let hi = 1
    u = t
    for (let i = 0; i < 16; i++) {
      const x = sampleX(u)
      if (Math.abs(x - t) < 1e-6) break
      if (x < t) lo = u
      else hi = u
      u = (lo + hi) * 0.5
    }
  }
  return Math.min(1, Math.max(0, sampleY(u)))
}

/** 合并多个源区域（如输入框文本区与图片预览条）的包围盒。 */
export function unionRects(rects: readonly RectLike[]): RectLike | null {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  let count = 0
  for (const r of rects) {
    if (r.width <= 0 || r.height <= 0) continue
    if (r.left < left) left = r.left
    if (r.top < top) top = r.top
    if (r.right > right) right = r.right
    if (r.bottom > bottom) bottom = r.bottom
    count++
  }
  if (!count) return null
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

/**
 * 计算气泡入场起点相对其当前文档流位置的附加位移 (dx, dy)。
 * - scrollDelta <= 0.5（无列表滚动，如首轮/短历史）：纵向从输入框上沿 / 对话区底边向上升入落点，
 *   保证第 1 帧就贴近对话区底边可见，不反向掉落。
 * - scrollDelta > 0.5（有列表同步滚动，历史与新气泡一起向上运动）：列表本身会带着新气泡向上运动
 *   scrollDelta；若气泡在起点的自然位置比视口底边更靠上（半屏历史），用正向 dy 补齐到视口底边；
 *   若自然位置已在视口底边附近（长历史跟底态），只补齐到 source.top 的极小正向差值，绝不取负值叠压历史消息。
 * - 横向仅保留轻微收敛偏移，既有从输入框汇入右侧气泡的方向感，又不在宽屏中跨屏横飞。
 */
export function computeFlightOffset(
  source: RectLike,
  target: RectLike,
  container: RectLike,
  scrollDelta = 0,
): { dx: number; dy: number } {
  const peek = Math.min(target.height * 0.25, 16)
  const clampedBottomTop = container.bottom - peek
  const rawStartTop = Math.min(source.top, clampedBottomTop)
  const maxDy = Math.max(container.height, 480)

  let dy: number
  if (scrollDelta <= 0.5) {
    dy = Math.min(maxDy, Math.max(MIN_UPWARD_SHIFT_PX, rawStartTop - target.top))
  } else {
    const desiredStartTop = target.top < clampedBottomTop
      ? rawStartTop
      : Math.min(source.top, target.top + MAX_SYNCED_EXTRA_DY)
    const extra = Math.max(0, desiredStartTop - target.top)
    dy = Math.min(Math.max(0, maxDy - scrollDelta), extra)
  }

  const sourceCenterX = source.left + source.width / 2
  const targetCenterX = target.left + target.width / 2
  const rawDx = (sourceCenterX - targetCenterX) * 0.18
  const dx = Math.max(-MAX_HORIZONTAL_SHIFT_PX, Math.min(MAX_HORIZONTAL_SHIFT_PX, rawDx))

  return { dx, dy }
}

/** 只滚动超出视口的那一截，让补充气泡紧贴已输出内容显现。返回要加到 scrollTop 上的增量。 */
export function scrollDeltaToReveal(
  top: number,
  bottom: number,
  viewTop: number,
  viewBottom: number,
  margin = 8,
): number {
  if (bottom > viewBottom - margin) return bottom - (viewBottom - margin)
  if (top < viewTop + margin) return top - (viewTop + margin)
  return 0
}

function flightContent(root: ParentNode | null | undefined): HTMLElement | null {
  // 同一屏里可能先后标过提问和补话。补话在后面，落点取最后一处，避免误选顶上那条提问。
  const all = root?.querySelectorAll<HTMLElement>('.send-flight-target .message-content, .send-flight-target .step-content')
  return all && all.length ? all[all.length - 1] : null
}

function slotInView(rect: RectLike, viewport: RectLike): boolean {
  return rect.width > 0 && rect.height > 0 && rect.bottom > viewport.top + 4 && rect.top < viewport.bottom - 4
}

/** 每个面板一份；capture 在清空输入前调用，play 在气泡与滚动计划就绪后调用。 */
export class MessageSendTransition {
  private sourceRect: RectLike | null = null
  private capturedAt = 0
  private container: HTMLElement | null = null
  private target: HTMLElement | null = null
  private dx = 0
  private dy = 0
  private scrollPlan: SendScrollPlan | null = null
  private pendingScroll: SendScrollPlan | null = null
  private startedAt = 0
  private holding = false
  private playing = false
  private domObserver: MutationObserver | null = null
  private frame: number | null = null
  private layoutWaits = 0
  private expiry: ReturnType<typeof setTimeout> | null = null
  private holdReplies = true
  private listening = false
  private readonly motion: MediaQueryList | null =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  private readonly onWheel = () => this.cancel()
  private readonly onResize = () => this.cancel()
  private readonly onMotionChange = () => this.cancel({ snapScroll: true })
  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.cancel({ snapScroll: true })
  }

  constructor(private readonly onPlayingChange: (playing: boolean, holdReplies: boolean) => void = () => {}) {}

  /** capture 成功且未过期、play 接管前为 true。 */
  get pending(): boolean {
    if (!this.sourceRect) return false
    if (performance.now() - this.capturedAt > CAPTURE_TTL_MS) {
      this.sourceRect = null
      this.capturedAt = 0
      return false
    }
    return true
  }

  /** 发送动画正处于准备等待（armHold）或同步运动中。 */
  get active(): boolean {
    return this.holding || this.playing
  }

  capture(roots: HTMLElement[]) {
    this.cancel()
    if (this.motion?.matches) return
    const rect = unionRects(roots.map(el => el.getBoundingClientRect()))
    if (!rect) return
    this.sourceRect = rect
    this.capturedAt = performance.now()
    this.layoutWaits = 0
  }

  /**
   * 当调用方为了防闪而先隐藏新气泡 / 暂缓回复、并暂不立即跳走历史滚动时调用，
   * 设置短兜底超时，确保若后续因异常未进入 play，也能自动恢复真实消息可见。
   */
  armHold(holdReplies: boolean) {
    if (!this.pending) return
    this.holdReplies = holdReplies
    this.holding = true
    this.setExpiry(HOLD_TIMEOUT_MS, false)
  }

  /** 同步滚动期间若虚拟列表重新测量导致锚点微调，无缝更新滚动终点。 */
  updateScrollTarget(nextTargetScrollTop: number) {
    const plan = this.scrollPlan ?? this.pendingScroll
    if (!plan) return
    plan.targetScrollTop = nextTargetScrollTop
  }

  play(container: HTMLElement, options?: { holdReplies?: boolean; scroll?: SendScrollPlan }) {
    if (!this.pending || this.motion?.matches) {
      this.snapPlan(container, options?.scroll ?? this.pendingScroll)
      this.cancel()
      return
    }
    if (this.layoutWaits === 0) {
      if (options?.holdReplies !== undefined) this.holdReplies = options.holdReplies
      this.pendingScroll = options?.scroll ?? null
    }
    const source = this.sourceRect!
    const scrollPlan = this.pendingScroll
    const scrollDelta = scrollPlan ? Math.max(0, scrollPlan.targetScrollTop - scrollPlan.startScrollTop) : 0
    const target = flightContent(container)
    const targetRect = target?.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const finalRect: RectLike | null = targetRect
      ? {
          left: targetRect.left,
          top: targetRect.top - scrollDelta,
          right: targetRect.right,
          bottom: targetRect.bottom - scrollDelta,
          width: targetRect.width,
          height: targetRect.height,
        }
      : null
    const ready = !!target && !!targetRect && !!finalRect && slotInView(finalRect, containerRect)
    if (!ready) {
      if (this.layoutWaits++ < MAX_LAYOUT_WAITS) {
        this.frame = requestAnimationFrame(() => {
          this.frame = null
          if (this.sourceRect === source) this.play(container)
        })
        return
      }
      this.snapPlan(container, scrollPlan)
      this.cancel()
      return
    }

    if (typeof requestAnimationFrame !== 'function') {
      this.snapPlan(container, scrollPlan)
      this.cancel()
      return
    }

    this.sourceRect = null
    this.capturedAt = 0
    this.layoutWaits = 0
    this.holding = false
    this.playing = true
    this.pendingScroll = null

    const { dx, dy } = computeFlightOffset(source, targetRect, containerRect, scrollDelta)
    this.container = container
    this.target = target
    this.dx = dx
    this.dy = dy
    this.scrollPlan = scrollPlan
    this.startedAt = performance.now()

    container.classList.add('message-send-active')
    this.prepareTarget(target)
    this.applyBubbleStyle(target, 0, 0, 0)
    this.observeTargetReplacement(container)

    // 与第 0 帧动画同一同步周期解除 concealOutgoing，避免落点先闪或交接闪烁。
    this.onPlayingChange(true, this.holdReplies)
    this.addInterruptListeners()
    this.setExpiry(SEND_FLIGHT_DURATION_MS + 160, true)
    this.frame = requestAnimationFrame(this.tick)
  }

  cancel(options?: { snapScroll?: boolean }) {
    const snapContainer = this.container
    const snapPlan = options?.snapScroll ? (this.scrollPlan ?? this.pendingScroll) : null

    if (this.frame !== null) {
      cancelAnimationFrame(this.frame)
      this.frame = null
    }
    this.clearExpiry()
    this.disconnectObserver()
    this.sourceRect = null
    this.capturedAt = 0
    this.layoutWaits = 0
    this.dx = 0
    this.dy = 0
    this.startedAt = 0
    this.holding = false
    this.playing = false
    this.scrollPlan = null
    this.pendingScroll = null

    if (this.target) {
      this.cleanupTarget(this.target)
      this.target = null
    }
    if (this.container) {
      this.container.classList.remove('message-send-active')
      this.container = null
    }
    this.removeInterruptListeners()

    if (snapContainer && snapPlan) {
      this.snapPlan(snapContainer, snapPlan)
    }

    this.onPlayingChange(false, false)
  }

  private readonly tick = () => {
    this.frame = null
    const container = this.container
    if (!this.playing || !container || container.isConnected === false) {
      this.cancel()
      return
    }

    const elapsed = Math.max(0, performance.now() - this.startedAt)
    const t = Math.min(1, elapsed / SEND_FLIGHT_DURATION_MS)
    const p = evaluateSendEasing(t)

    if (this.scrollPlan) {
      const { startScrollTop, targetScrollTop, onScrollFrame } = this.scrollPlan
      if (Math.abs(targetScrollTop - startScrollTop) >= 0.5) {
        const nextScrollTop = startScrollTop + (targetScrollTop - startScrollTop) * p
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
        container.scrollTop = Math.min(maxScroll, Math.max(0, nextScrollTop))
        onScrollFrame?.(container.scrollTop)
      }
    }

    if (this.target && this.target.isConnected === false) {
      this.reattachIfReplaced()
    }

    if (t >= 1) {
      this.cancel({ snapScroll: true })
      return
    }

    if (this.target) {
      this.applyBubbleStyle(this.target, t, p, elapsed)
    }

    this.frame = requestAnimationFrame(this.tick)
  }

  private snapPlan(container: HTMLElement, plan: SendScrollPlan | null) {
    if (!plan) return
    if (container.isConnected !== false) {
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
      container.scrollTop = Math.min(maxScroll, Math.max(0, plan.targetScrollTop))
      plan.onScrollFrame?.(container.scrollTop)
    }
    plan.onScrollSettled?.()
  }

  private prepareTarget(target: HTMLElement) {
    target.style.willChange = 'transform, opacity'
    target.dataset.sendFlight = 'moving'
  }

  private cleanupTarget(target: HTMLElement) {
    target.style.transform = ''
    target.style.opacity = ''
    target.style.willChange = ''
    delete target.dataset.sendFlight
    delete target.dataset.sendFlightElapsed
  }

  private applyBubbleStyle(target: HTMLElement, t: number, p: number, elapsed: number) {
    const rem = 1 - p
    const tx = this.dx * rem
    const ty = this.dy * rem
    const scale = 1 - (1 - START_SCALE) * rem
    const opacity = t >= OPACITY_RAMP_END
      ? 1
      : START_OPACITY + (1 - START_OPACITY) * (t / OPACITY_RAMP_END)
    target.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`
    target.style.opacity = String(opacity)
    target.dataset.sendFlightElapsed = String(Math.round(elapsed))
  }

  /**
   * 后端回推正式 step 替换乐观 step 时，Vue 会销毁旧气泡 DOM 并挂载新节点。
   * 在动画有效期内无缝把当前进度续接到新节点，避免气泡半路闪停或闪现。
   */
  private reattachIfReplaced(): boolean {
    if (!this.playing || !this.container) return false
    const elapsed = Math.max(0, performance.now() - this.startedAt)
    if (elapsed >= SEND_FLIGHT_DURATION_MS) return false
    const nextTarget = flightContent(this.container)
    if (!nextTarget || nextTarget === this.target) return false
    if (this.target) this.cleanupTarget(this.target)
    this.target = nextTarget
    this.prepareTarget(nextTarget)
    const t = Math.min(1, elapsed / SEND_FLIGHT_DURATION_MS)
    const p = evaluateSendEasing(t)
    this.applyBubbleStyle(nextTarget, t, p, elapsed)
    return true
  }

  private observeTargetReplacement(container: HTMLElement) {
    this.disconnectObserver()
    if (typeof MutationObserver !== 'function') return
    this.domObserver = new MutationObserver(() => {
      if (!this.target || this.target.isConnected !== false) return
      if (!this.reattachIfReplaced()) {
        // 新节点可能在同一批微任务里随后挂载，等待下一帧 tick 续接；超时由 expiry 兜底。
        const elapsed = performance.now() - this.startedAt
        if (elapsed >= SEND_FLIGHT_DURATION_MS) this.cancel({ snapScroll: true })
      }
    })
    this.domObserver.observe(container, { childList: true, subtree: true })
  }

  private disconnectObserver() {
    if (this.domObserver) {
      this.domObserver.disconnect()
      this.domObserver = null
    }
  }

  private setExpiry(ms: number, snapScroll: boolean) {
    this.clearExpiry()
    this.expiry = setTimeout(() => {
      this.expiry = null
      this.cancel({ snapScroll })
    }, ms)
  }

  private clearExpiry() {
    if (this.expiry !== null) {
      clearTimeout(this.expiry)
      this.expiry = null
    }
  }

  private addInterruptListeners() {
    if (this.listening || typeof window === 'undefined') return
    this.listening = true
    window.addEventListener('wheel', this.onWheel, { passive: true })
    window.addEventListener('resize', this.onResize)
    window.addEventListener('keydown', this.onKeyDown)
    this.motion?.addEventListener('change', this.onMotionChange)
  }

  private removeInterruptListeners() {
    if (!this.listening || typeof window === 'undefined') return
    this.listening = false
    window.removeEventListener('wheel', this.onWheel)
    window.removeEventListener('resize', this.onResize)
    window.removeEventListener('keydown', this.onKeyDown)
    this.motion?.removeEventListener('change', this.onMotionChange)
  }
}
