/**
 * 发送气泡的轻量 FLIP 入场动画。
 * 直接对真实消息气泡执行 GPU 合成层（transform + opacity）动画，
 * 不拆字形、不建全局 body 浮层、不按住或平移 virtua 虚拟列表。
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

export const SEND_FLIGHT_DURATION_MS = 380
export const SEND_FLIGHT_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)'
const CAPTURE_TTL_MS = 1000
const HOLD_TIMEOUT_MS = 600
const MAX_LAYOUT_WAITS = 4
const MIN_UPWARD_SHIFT_PX = 24
const MAX_HORIZONTAL_SHIFT_PX = 28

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
 * 计算气泡入场起点相对最终落点的位移 (dx, dy)。
 * - 纵向从输入框上沿 / 对话区底边向上升入落点，保证第 1 帧就贴近对话区底边可见，不反向掉落。
 * - 横向仅保留轻微收敛偏移，既有从输入框汇入右侧气泡的方向感，又不在宽屏中跨屏横飞。
 */
export function computeFlightOffset(
  source: RectLike,
  target: RectLike,
  container: RectLike,
): { dx: number; dy: number } {
  const peek = Math.min(target.height * 0.25, 16)
  const clampedBottomTop = container.bottom - peek
  const rawStartTop = Math.min(source.top, clampedBottomTop)
  const maxDy = Math.max(container.height, 480)
  const dy = Math.min(maxDy, Math.max(MIN_UPWARD_SHIFT_PX, rawStartTop - target.top))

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

/** 每个面板一份；capture 在清空输入前调用，play 在气泡落位后调用。 */
export class MessageSendTransition {
  private sourceRect: RectLike | null = null
  private capturedAt = 0
  private container: HTMLElement | null = null
  private target: HTMLElement | null = null
  private animation: Animation | null = null
  private keyframes: Keyframe[] | null = null
  private startedAt = 0
  private domObserver: MutationObserver | null = null
  private frame: number | null = null
  private layoutWaits = 0
  private expiry: ReturnType<typeof setTimeout> | null = null
  private holdReplies = true
  private listening = false
  private readonly motion: MediaQueryList | null =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  private readonly interrupted = () => this.cancel()
  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.cancel()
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
   * 当调用方为了防闪而先隐藏新气泡 / 暂缓回复时调用，设置短兜底超时，
   * 确保若后续因异常未进入 play，也能自动恢复真实消息可见。
   */
  armHold(holdReplies: boolean) {
    if (!this.pending) return
    this.holdReplies = holdReplies
    this.setExpiry(HOLD_TIMEOUT_MS)
  }

  play(container: HTMLElement, options?: { holdReplies?: boolean }) {
    if (!this.pending || this.motion?.matches) {
      this.cancel()
      return
    }
    if (this.layoutWaits === 0 && options?.holdReplies !== undefined) {
      this.holdReplies = options.holdReplies
    }
    const source = this.sourceRect!
    const target = flightContent(container)
    const targetRect = target?.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const ready = !!target && !!targetRect && slotInView(targetRect, containerRect)
    if (!ready) {
      if (this.layoutWaits++ < MAX_LAYOUT_WAITS) {
        this.frame = requestAnimationFrame(() => {
          this.frame = null
          if (this.sourceRect === source) this.play(container)
        })
        return
      }
      this.cancel()
      return
    }

    this.sourceRect = null
    this.capturedAt = 0
    this.layoutWaits = 0

    if (typeof target.animate !== 'function') {
      this.cancel()
      return
    }

    const { dx, dy } = computeFlightOffset(source, targetRect, containerRect)
    this.container = container
    this.keyframes = [
      { transform: `translate3d(${dx}px, ${dy}px, 0) scale(0.96)`, opacity: 0.12, offset: 0 },
      { opacity: 1, offset: 0.24 },
      { transform: 'translate3d(0px, 0px, 0) scale(1)', opacity: 1, offset: 1 },
    ]
    this.startedAt = performance.now()
    container.classList.add('message-send-active')

    this.attachAnimation(target, 0)
    this.observeTargetReplacement(container)

    // 与第 0 帧动画同一同步周期解除 concealOutgoing，避免落点先闪或交接闪烁。
    this.onPlayingChange(true, this.holdReplies)
    this.addInterruptListeners()
    this.setExpiry(SEND_FLIGHT_DURATION_MS + 120)
  }

  cancel() {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame)
      this.frame = null
    }
    this.clearExpiry()
    this.disconnectObserver()
    this.sourceRect = null
    this.capturedAt = 0
    this.layoutWaits = 0
    this.keyframes = null
    this.startedAt = 0

    const animation = this.animation
    this.animation = null
    if (animation) animation.cancel()

    if (this.target) {
      this.target.style.willChange = ''
      delete this.target.dataset.sendFlight
      this.target = null
    }
    if (this.container) {
      this.container.classList.remove('message-send-active')
      this.container = null
    }
    this.removeInterruptListeners()
    this.onPlayingChange(false, false)
  }

  private attachAnimation(target: HTMLElement, elapsedMs: number) {
    if (!this.keyframes || typeof target.animate !== 'function') {
      this.cancel()
      return
    }
    if (this.target && this.target !== target) {
      this.target.style.willChange = ''
      delete this.target.dataset.sendFlight
    }
    const prev = this.animation
    this.animation = null
    if (prev) prev.cancel()

    this.target = target
    target.style.willChange = 'transform, opacity'
    target.dataset.sendFlight = 'moving'

    const animation = target.animate(this.keyframes, {
      duration: SEND_FLIGHT_DURATION_MS,
      easing: SEND_FLIGHT_EASING,
      fill: 'both',
    })
    if (elapsedMs > 0) animation.currentTime = elapsedMs
    this.animation = animation

    void animation.finished.then(
      () => {
        if (this.animation !== animation) return
        if (this.target && this.target.isConnected === false && this.reattachIfReplaced()) return
        this.cancel()
      },
      () => {
        if (this.animation !== animation) return
        if (this.target && this.target.isConnected === false) {
          this.reattachIfReplaced()
        }
      },
    )
  }

  /**
   * 后端回推正式 step 替换乐观 step 时，Vue 会销毁旧气泡 DOM 并挂载新节点。
   * 在动画有效期内无缝把同一进度续接到新节点，避免气泡半路闪停。
   */
  private reattachIfReplaced(): boolean {
    if (!this.container || !this.keyframes) return false
    const elapsed = performance.now() - this.startedAt
    if (elapsed >= SEND_FLIGHT_DURATION_MS) return false
    const nextTarget = flightContent(this.container)
    if (!nextTarget || nextTarget === this.target) return false
    this.attachAnimation(nextTarget, elapsed)
    return true
  }

  private observeTargetReplacement(container: HTMLElement) {
    this.disconnectObserver()
    if (typeof MutationObserver !== 'function') return
    this.domObserver = new MutationObserver(() => {
      if (!this.target || this.target.isConnected !== false) return
      if (!this.reattachIfReplaced()) {
        // 新节点可能在同一批微任务里随后挂载，等待下一帧确认；超时由 expiry 兜底。
        const elapsed = performance.now() - this.startedAt
        if (elapsed >= SEND_FLIGHT_DURATION_MS) this.cancel()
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

  private setExpiry(ms: number) {
    this.clearExpiry()
    this.expiry = setTimeout(() => {
      this.expiry = null
      this.cancel()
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
    window.addEventListener('wheel', this.interrupted, { passive: true })
    window.addEventListener('resize', this.interrupted)
    window.addEventListener('keydown', this.onKeyDown)
    this.motion?.addEventListener('change', this.interrupted)
  }

  private removeInterruptListeners() {
    if (!this.listening || typeof window === 'undefined') return
    this.listening = false
    window.removeEventListener('wheel', this.interrupted)
    window.removeEventListener('resize', this.interrupted)
    window.removeEventListener('keydown', this.onKeyDown)
    this.motion?.removeEventListener('change', this.interrupted)
  }
}
