/** 发送时的排版过渡。只持有短暂的视觉副本，真实发送与消息渲染不等待动画。 */
interface Fragment {
  key: string
  rect: DOMRect
  /** 去掉补偿平移后的落点。文字先到 rect，再落到这里。 */
  layoutTop?: number
  layoutLeft?: number
  visual?: HTMLElement
  glyph?: true
}

const DURATION = 800
const EASING = 'cubic-bezier(0.08, 1, 0.12, 1)'
const MAX_FRAGMENTS = 600

function copyVisual(element: HTMLElement): HTMLElement {
  const clone = element.cloneNode(true) as HTMLElement
  const originals = [element, ...element.querySelectorAll('*')]
  const copies = [clone, ...clone.querySelectorAll('*')]
  originals.forEach((node, index) => {
    const style = getComputedStyle(node)
    const copy = copies[index] as HTMLElement
    for (const property of Array.from(style)) copy.style.setProperty(property, style.getPropertyValue(property))
    copy.removeAttribute('id')
    copy.removeAttribute('contenteditable')
    if (node.matches('button')) copy.style.visibility = 'hidden'
  })
  return clone
}

function fragments(roots: HTMLElement[], createVisual = true): Fragment[] {
  const result: Fragment[] = []
  const segmenter = new (Intl as typeof Intl & {
    Segmenter: new (locale: undefined, options: { granularity: 'grapheme' }) => {
      segment: (text: string) => Iterable<{ segment: string; index: number }>
    }
  }).Segmenter(undefined, { granularity: 'grapheme' })
  const walk = (node: Node) => {
    if (result.length > MAX_FRAGMENTS) return
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || node.matches('button, [aria-hidden="true"]')) return
      if (node.matches('[data-send-attachment], img')) {
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        result.push({
          key: node instanceof HTMLImageElement ? `image:${node.src}` : `file:${node.dataset.sendAttachment}`,
          rect,
          visual: createVisual ? copyVisual(node) : undefined,
        })
        return
      }
    }
    if (node instanceof Text && node.parentElement) {
      const style = createVisual ? getComputedStyle(node.parentElement) : null
      for (const { segment, index } of segmenter.segment(node.data)) {
        if (!segment.trim()) continue
        if (result.length > MAX_FRAGMENTS) return
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + segment.length)
        const rect = range.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        const visual = createVisual ? document.createElement('span') : undefined
        if (visual && style) {
          visual.textContent = segment
          Object.assign(visual.style, {
            font: style.font, color: style.color, letterSpacing: style.letterSpacing,
            lineHeight: `${rect.height}px`, whiteSpace: 'pre',
          })
        }
        result.push({ key: `text:${segment}`, rect, visual, glyph: true })
      }
      return
    }
    for (const child of Array.from(node.childNodes)) walk(child)
  }
  roots.forEach(walk)
  return result
}

interface PairedFragment { start: Fragment; end: Fragment }

/** 同一源行和目标行里、共享仿射变换的连续文字合成一组，保留精确换行位置。 */
function groupTextRuns(source: Fragment[], destination: Fragment[]): PairedFragment[][] {
  const runs: PairedFragment[][] = []
  source.forEach((start, i) => {
    const end = destination[i]
    const previous = runs[runs.length - 1]
    const first = previous?.[0]
    const last = previous?.[previous.length - 1]
    if (start.glyph && first?.start.glyph && last) {
      const a = first.start.rect
      const b = first.end.rect
      const sx = b.width / a.width
      const sy = b.height / a.height
      if (start.visual!.style.font === first.start.visual!.style.font
        && start.visual!.style.color === first.start.visual!.style.color
        && start.visual!.style.letterSpacing === first.start.visual!.style.letterSpacing
        && Math.abs(start.rect.top - a.top) < 0.5 && Math.abs(end.rect.top - b.top) < 0.5
        && start.rect.left >= last.start.rect.right - 0.5 && end.rect.left >= last.end.rect.right - 0.5
        && Math.abs(b.left + (start.rect.left - a.left) * sx - end.rect.left) < 0.5
        && Math.abs(start.rect.width * sx - end.rect.width) < 0.5
        && Math.abs(start.rect.height * sy - end.rect.height) < 0.5) {
        previous.push({ start, end })
        return
      }
    }
    runs.push([{ start, end }])
  })
  return runs
}

function flightContent(root: ParentNode | null | undefined): HTMLElement | null {
  return root?.querySelector<HTMLElement>('.send-flight-target .message-content, .send-flight-target .step-content') ?? null
}

function slotInView(target: HTMLElement, container: HTMLElement): boolean {
  const rect = target.getBoundingClientRect()
  const viewport = container.getBoundingClientRect()
  // 只要求落点的上沿在视口里。历史末尾可能在半中间，整条气泡也不必先跳到顶部。
  return rect.width > 0 && rect.height > 0 && rect.top >= viewport.top - 2 && rect.top <= viewport.bottom - 8
}

/** 一段动画里的两个空间阶段：先并入历史末尾，再和列表同速上移。进度偏移共用，起跑、时长和曲线也共用。 */
function joinedMotion(start: Keyframe, atSlot: Keyframe, risen: Keyframe, join: number, rise: number): Keyframe[] {
  if (Math.abs(rise) < 1) return [{ ...start, offset: 0 }, { ...atSlot, offset: 1 }]
  if (join <= 0.001) return [{ ...start, offset: 0 }, { ...risen, offset: 1 }]
  return [
    { ...start, offset: 0 },
    { ...atSlot, offset: Math.min(join, 0.999) },
    { ...risen, offset: 1 },
  ]
}

function listShiftY(list: HTMLElement): number {
  const transform = getComputedStyle(list).transform
  if (!transform || transform === 'none') return 0
  return new DOMMatrix(transform).m42
}

/** 每个面板一份；capture 在清空输入前调用，play 在气泡落位后调用。 */
export class MessageSendTransition {
  private source: Fragment[] | null = null
  private layer: HTMLElement | null = null
  private container: HTMLElement | null = null
  private animations: Animation[] = []
  private frame: number | null = null
  private idle: number | null = null
  private layoutWaits = 0
  private armTimer: ReturnType<typeof setTimeout> | null = null
  private expiry: ReturnType<typeof setTimeout> | null = null
  private landingTop = 0
  private holdReplies = true
  private contentShift = 0
  private contentRise: HTMLElement | null = null
  private containerWidth: number | null = null
  private reflowUntil = 0
  /** 已有对话的上移是平移，滚轮检查时把它减掉，只取消真正改了落点的滚动。 */
  private readonly scrolled = () => {
    const target = flightContent(this.container)
    const rise = this.contentRise ? listShiftY(this.contentRise) : 0
    const width = this.container?.clientWidth ?? 0
    // 关侧栏会改宽度并带着滚动。这一下不是用户上翻，位置由列表按回去。
    if (this.containerWidth != null && width !== this.containerWidth) {
      this.containerWidth = width
      this.reflowUntil = performance.now() + 80
      return
    }
    if (performance.now() < this.reflowUntil) return
    if (!target || Math.abs(target.getBoundingClientRect().top - rise - this.landingTop) > 2) this.cancel()
  }
  private readonly interrupted = () => this.cancel()
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)')

  constructor(private readonly onPlayingChange: (playing: boolean, holdReplies: boolean) => void = () => {}) {}

  /** capture 成功后、play 接管前为 true。用来决定要不要先按住列表，避免它先跳上去。 */
  get pending() { return this.source !== null }

  capture(roots: HTMLElement[]) {
    this.cancel()
    if (this.motion.matches) return
    const source = fragments(roots)
    if (!source.length || source.length > MAX_FRAGMENTS) return
    // 被编辑区裁掉的长输入不做整段搬移，避免隐藏内容突然出现在窗口里。
    const bounds = roots.map(root => root.getBoundingClientRect())
    if (source.some(part => part.rect.top < 0 || part.rect.bottom > innerHeight
      || !bounds.some(box => part.rect.top >= box.top - 1 && part.rect.bottom <= box.bottom + 1))) return
    this.source = source
    this.layoutWaits = 0
    const layer = document.createElement('div')
    layer.className = 'message-send-transition'
    layer.setAttribute('aria-hidden', 'true')
    layer.inert = true
    Object.assign(layer.style, {
      position: 'fixed', left: '0', top: '0', width: '0', height: '0', overflow: 'visible',
      pointerEvents: 'none', zIndex: '1000',
    })
    for (const part of source) {
      Object.assign(part.visual!.style, {
        position: 'absolute', left: '0', top: '0', margin: '0',
        width: `${part.rect.width}px`, height: `${part.rect.height}px`,
        minWidth: '0', minHeight: '0', maxWidth: 'none', maxHeight: 'none',
        transform: `translate(${part.rect.left}px, ${part.rect.top}px)`,
        transformOrigin: 'top left', pointerEvents: 'none',
      })
      layer.append(part.visual!)
    }
    this.layer = layer
    document.body.append(layer)
    this.expiry = setTimeout(() => this.cancel(), 1500)
    window.addEventListener('wheel', this.interrupted, { passive: true })
    window.addEventListener('pointerdown', this.interrupted)
    window.addEventListener('resize', this.interrupted)
    // 发送用的 Enter 仍在向 window 冒泡，不能把同一个按键当作用户中断。
    this.armTimer = setTimeout(() => {
      this.armTimer = null
      window.addEventListener('keydown', this.interrupted)
    }, 0)
    this.motion.addEventListener('change', this.interrupted)
  }

  play(container: HTMLElement, options?: { holdReplies?: boolean; contentShift?: number }) {
    if (this.layoutWaits === 0) {
      this.holdReplies = options?.holdReplies !== false
      this.contentShift = options?.contentShift ?? 0
    }
    const list = container.lastElementChild
    this.contentRise = list instanceof HTMLElement ? list : null
    const requested = Math.abs(this.contentShift) >= 1 ? this.contentShift : 0
    // 补偿平移留在列表上。清掉再量会让历史先闪到终点。
    if (this.contentRise && requested && Math.abs(listShiftY(this.contentRise)) < 1) {
      this.contentRise.style.transform = `translateY(${requested}px)`
    }
    const rise = this.contentRise && Math.abs(listShiftY(this.contentRise)) >= 1 ? listShiftY(this.contentRise) : 0
    const source = this.source
    const target = flightContent(container)
    if (!source || this.motion.matches) { this.cancel(); return }
    const destination = target ? fragments([target], false) : []
    // virtua 先以隐藏态挂载新项，滚动也要等一帧才把气泡带进视口。
    const inView = !!target && destination.length > 0 && slotInView(target, container)
    if (!inView && this.layoutWaits++ < 8) {
      this.frame = requestAnimationFrame(() => {
        this.frame = null
        if (this.source === source) this.play(container)
      })
      return
    }
    if (!target || !destination.length || !slotInView(target, container)) { this.cancel(); return }
    // 图片在编辑区上方、在气泡正文下方；按内容和出现次序对应，允许整块重排。
    const remaining = new Map<string, Fragment[]>()
    for (const part of destination) {
      const bucket = remaining.get(part.key) ?? []
      bucket.push(part)
      remaining.set(part.key, bucket)
    }
    const paired = source.map(part => remaining.get(part.key)?.shift())
    if (source.length !== destination.length || paired.some(part => !part)) {
      this.cancel()
      return
    }
    const targetRect = target.getBoundingClientRect()
    // 落点就是当前屏幕位置减去补偿平移。清掉平移再量会让滚动先窜出去，历史抖一下。
    const layoutRect = {
      top: targetRect.top - rise,
      left: targetRect.left,
      width: targetRect.width,
      height: targetRect.height,
    }
    destination.forEach(part => {
      part.layoutTop = part.rect.top - rise
      part.layoutLeft = part.rect.left
    })
    const sourceAnchor = Math.min(...source.map(part => part.rect.top))
    const slotAnchor = Math.min(...destination.map(part => part.rect.top))
    const layoutAnchor = Math.min(...destination.map(part => part.layoutTop ?? part.rect.top))
    const localGap = Math.max(0, sourceAnchor - slotAnchor)
    const screenRise = Math.max(0, slotAnchor - layoutAnchor)
    const join = localGap + screenRise > 1 ? localGap / (localGap + screenRise) : 0
    if (this.expiry) clearTimeout(this.expiry)
    // 起跑前不能没有退路。准备阶段若停住，飞入层会一直留着，窗口标题栏就拖不动。
    this.expiry = setTimeout(() => this.cancel(), 1500)
    const layer = this.layer!
    this.onPlayingChange(true, this.holdReplies)
    layer.classList.add('is-preparing')
    this.container = container
    this.landingTop = layoutRect.top
    // 补充气泡贴在列表底部，跟随输出会挪动它。用户上翻仍由滚轮和指针取消。
    if (this.holdReplies) container.addEventListener('scroll', this.scrolled, { passive: true })
    this.containerWidth = container.clientWidth
    const left = Math.min(...source.map(p => p.rect.left)) - 12
    const top = Math.min(...source.map(p => p.rect.top)) - 8
    const right = Math.max(...source.map(p => p.rect.right)) + 12
    const bottom = Math.max(...source.map(p => p.rect.bottom)) + 8
    const background = document.createElement('div')
    const targetStyle = getComputedStyle(target)
    Object.assign(background.style, {
      position: 'absolute', left: '0', top: '0', width: `${targetRect.width}px`, height: `${targetRect.height}px`,
      background: targetStyle.backgroundColor, borderRadius: targetStyle.borderRadius, transformOrigin: 'top left',
      pointerEvents: 'none', willChange: 'transform, opacity',
    })
    layer.prepend(background)
    container.classList.add('message-send-active')
    // 背景只变换合成层，不逐帧修改 left/top/width/height，避免牵动整个动画的布局与绘制。
    const motion = { duration: DURATION, easing: EASING, fill: 'both' as const }
    const backgroundStart = `translate3d(${left}px, ${top}px, 0) scale(${(right - left) / targetRect.width}, ${(bottom - top) / targetRect.height})`
    this.animations.push(background.animate(joinedMotion(
      { transform: backgroundStart, opacity: 0 },
      { transform: `translate3d(${targetRect.left}px, ${targetRect.top}px, 0) scale(1, 1)`, opacity: 1 },
      { transform: `translate3d(${layoutRect.left}px, ${layoutRect.top}px, 0) scale(1, 1)`, opacity: 1 },
      join, rise,
    ), motion))
    const sourceTextTop = Math.min(...source.filter(p => p.glyph).map(p => p.rect.top))
    const targetTextTop = Math.min(...destination.filter(p => p.glyph).map(p => p.rect.top))
    const runs = groupTextRuns(source, paired as Fragment[])
    const groups = document.createDocumentFragment()
    for (const run of runs) {
      const first = run[0]
      const start = first.start.rect
      const end = first.end.rect
      const landedLeft = first.end.layoutLeft ?? end.left
      const landedTop = first.end.layoutTop ?? end.top
      const scaleX = end.width / start.width
      const scaleY = end.height / start.height
      const visual = first.start.glyph ? document.createElement('div') : first.start.visual!
      if (first.start.glyph) {
        visual.dataset.sendRun = ''
        Object.assign(visual.style, {
          position: 'absolute', left: '0', top: '0', transformOrigin: 'top left', willChange: 'transform, opacity',
          width: `${Math.max(...run.map(p => p.start.rect.right)) - start.left}px`, height: `${start.height}px`,
        })
        for (const part of run) {
          Object.assign(part.start.visual!.style, {
            left: `${part.start.rect.left - start.left}px`, top: `${part.start.rect.top - start.top}px`, transform: 'none',
          })
          visual.append(part.start.visual!)
        }
        groups.append(visual)
      }
      const wraps = first.start.glyph && Math.abs(
        (start.top - sourceTextTop) - (end.top - targetTextTop)
      ) > start.height / 2
      if (visual instanceof HTMLImageElement) {
        this.animations.push(visual.animate(joinedMotion(
          { transform: `translate(${start.left}px, ${start.top}px)`, width: `${start.width}px`, height: `${start.height}px` },
          { transform: `translate(${end.left}px, ${end.top}px)`, width: `${end.width}px`, height: `${end.height}px` },
          { transform: `translate(${landedLeft}px, ${landedTop}px)`, width: `${end.width}px`, height: `${end.height}px` },
          join, rise,
        ), motion))
      } else {
        this.animations.push(visual.animate(joinedMotion(
          { transform: `translate3d(${start.left}px, ${start.top}px, 0) scale(1, 1)` },
          { transform: `translate3d(${end.left}px, ${end.top}px, 0) scale(${scaleX}, ${scaleY})` },
          { transform: `translate3d(${landedLeft}px, ${landedTop}px, 0) scale(${scaleX}, ${scaleY})` },
          join, rise,
        ), motion))
      }
      if (wraps) {
        this.animations.push(visual.animate([
          { opacity: 1, offset: 0 }, { opacity: 0.12, offset: 0.25 },
          { opacity: 0.12, offset: 0.8 }, { opacity: 1, offset: 1 },
        ], { duration: DURATION, easing: EASING, fill: 'both' }))
      }
    }
    layer.append(groups)
    this.source = null
    // 列表动画等到统一起跑再创建。提前创建会冻住补偿，起跑前的滚动就露成一帧闪动。
    const riseJoin = join
    const animations = [...this.animations]
    // 自动播放会让首帧栅格化、Vue 更新和 IPC 初始化挤进运动中途。
    // 先停在共同的零时刻，给图层一次实际绘制，再统一起跑。
    for (const animation of animations) { animation.pause(); animation.currentTime = 0 }
    this.expiry = setTimeout(() => this.cancel(), 1500)
    void Promise.all(animations.map(animation => animation.ready)).then(() => {
      if (this.layer !== layer) return
      this.idle = requestIdleCallback(() => {
        this.idle = null
        if (this.layer !== layer) return
        this.frame = requestAnimationFrame(() => {
          this.frame = requestAnimationFrame(() => {
            this.frame = null
            if (this.layer !== layer) return
            const riseEl = this.contentRise
            const shiftNow = riseEl ? listShiftY(riseEl) : 0
            if (riseEl && Math.abs(shiftNow) >= 1) {
              riseEl.dataset.sendRise = ''
              const riseAnimation = riseEl.animate(joinedMotion(
                { transform: `translateY(${shiftNow}px)` },
                { transform: `translateY(${shiftNow}px)` },
                { transform: 'translateY(0px)' },
                riseJoin, shiftNow,
              ), motion)
              riseAnimation.pause()
              riseAnimation.currentTime = 0
              this.animations.push(riseAnimation)
              animations.push(riseAnimation)
            }
            const startTime = document.timeline.currentTime
            for (const animation of animations) {
              animation.play()
              animation.startTime = startTime
            }
            // 等动画能画出同样的平移再丢掉内联值。用下一帧去清，会先空一帧，历史就闪在终点。
            const riseAnimation = animations.find(animation => animation.effect?.target === riseEl)
            void riseAnimation?.ready.then(() => {
              if (this.contentRise === riseEl && riseEl) riseEl.style.transform = ''
            })
            layer.classList.remove('is-preparing')
            layer.classList.add('is-moving')
            if (this.expiry) clearTimeout(this.expiry)
            this.expiry = setTimeout(() => this.cancel(), DURATION + 80)
          })
        })
      }, { timeout: 200 })
    }, () => { if (this.layer === layer) this.cancel() })
    void animations[0].finished.then(() => { if (this.layer === layer) this.cancel() }, () => {})
  }

  cancel() {
    if (this.idle !== null) cancelIdleCallback(this.idle)
    this.idle = null
    if (this.frame !== null) cancelAnimationFrame(this.frame)
    this.frame = null
    if (this.armTimer) clearTimeout(this.armTimer)
    this.armTimer = null
    if (this.expiry) clearTimeout(this.expiry)
    this.expiry = null
    this.source = null
    this.contentShift = 0
    for (const animation of this.animations) animation.cancel()
    this.animations = []
    if (this.contentRise) {
      this.contentRise.style.transform = ''
      this.contentRise.style.willChange = ''
      delete this.contentRise.dataset.sendHold
      delete this.contentRise.dataset.sendRise
      this.contentRise = null
    }
    this.layer?.remove()
    this.layer = null
    this.container?.removeEventListener('scroll', this.scrolled)
    this.container?.classList.remove('message-send-active')
    this.container = null
    this.containerWidth = null
    this.reflowUntil = 0
    window.removeEventListener('wheel', this.interrupted)
    window.removeEventListener('pointerdown', this.interrupted)
    window.removeEventListener('resize', this.interrupted)
    window.removeEventListener('keydown', this.interrupted)
    this.motion.removeEventListener('change', this.interrupted)
    this.onPlayingChange(false, false)
  }
}
