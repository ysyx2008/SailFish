/** 发送时的排版过渡。只持有短暂的视觉副本，真实发送与消息渲染不等待动画。 */
interface Fragment {
  key: string
  rect: DOMRect
  visual: HTMLElement
  glyph?: true
}

const DURATION = 800
const EASING = 'cubic-bezier(0.16, 0.72, 0.28, 1)'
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

function fragments(roots: HTMLElement[]): Fragment[] {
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
          visual: copyVisual(node),
        })
        return
      }
    }
    if (node instanceof Text && node.parentElement) {
      const style = getComputedStyle(node.parentElement)
      for (const { segment, index } of segmenter.segment(node.data)) {
        if (!segment.trim()) continue
        if (result.length > MAX_FRAGMENTS) return
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + segment.length)
        const rect = range.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        const visual = document.createElement('span')
        visual.textContent = segment
        Object.assign(visual.style, {
          font: style.font, color: style.color, letterSpacing: style.letterSpacing,
          lineHeight: `${rect.height}px`, whiteSpace: 'pre',
        })
        result.push({ key: `text:${segment}`, rect, visual, glyph: true })
      }
      return
    }
    for (const child of Array.from(node.childNodes)) walk(child)
  }
  roots.forEach(walk)
  return result
}

/** 每个面板一份；capture 在清空输入前调用，play 在新一轮置顶完成后调用。 */
export class MessageSendTransition {
  private source: Fragment[] | null = null
  private layer: HTMLElement | null = null
  private container: HTMLElement | null = null
  private animations: Animation[] = []
  private frame: number | null = null
  private layoutWaits = 0
  private armTimer: ReturnType<typeof setTimeout> | null = null
  private expiry: ReturnType<typeof setTimeout> | null = null
  private landingTop = 0
  private readonly scrolled = () => {
    const target = this.container?.querySelector<HTMLElement>('.send-flight-target .message-content')
    if (!target || Math.abs(target.getBoundingClientRect().top - this.landingTop) > 2) this.cancel()
  }
  private readonly interrupted = () => this.cancel()
  private readonly motion = matchMedia('(prefers-reduced-motion: reduce)')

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
    Object.assign(layer.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '1000' })
    for (const part of source) {
      Object.assign(part.visual.style, {
        position: 'absolute', left: '0', top: '0', margin: '0',
        width: `${part.rect.width}px`, height: `${part.rect.height}px`,
        minWidth: '0', minHeight: '0', maxWidth: 'none', maxHeight: 'none',
        transform: `translate(${part.rect.left}px, ${part.rect.top}px)`,
        transformOrigin: 'top left', pointerEvents: 'none',
      })
      layer.append(part.visual)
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

  play(container: HTMLElement) {
    const source = this.source
    const target = container.querySelector<HTMLElement>('.send-flight-target .message-content')
    if (!source || !target || this.motion.matches) { this.cancel(); return }
    const destination = fragments([target])
    // virtua 先以隐藏态挂载新项，ResizeObserver 测量后才显示；等待真实布局，不能量到零就放弃。
    if (!destination.length && this.layoutWaits++ < 6) {
      this.frame = requestAnimationFrame(() => {
        this.frame = null
        if (this.source === source) this.play(container)
      })
      return
    }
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
    const viewport = container.getBoundingClientRect()
    if (targetRect.top < viewport.top || targetRect.bottom > viewport.bottom) { this.cancel(); return }
    if (this.expiry) clearTimeout(this.expiry)
    const layer = this.layer!
    layer.classList.add('is-moving')
    this.container = container
    this.landingTop = targetRect.top
    container.addEventListener('scroll', this.scrolled, { passive: true })
    const left = Math.min(...source.map(p => p.rect.left)) - 12
    const top = Math.min(...source.map(p => p.rect.top)) - 8
    const right = Math.max(...source.map(p => p.rect.right)) + 12
    const bottom = Math.max(...source.map(p => p.rect.bottom)) + 8
    const background = document.createElement('div')
    const targetStyle = getComputedStyle(target)
    Object.assign(background.style, { position: 'absolute', background: targetStyle.backgroundColor, borderRadius: targetStyle.borderRadius })
    layer.prepend(background)
    container.classList.add('message-send-active')
    this.animations.push(background.animate([
      { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px`, opacity: 0 },
      { left: `${targetRect.left}px`, top: `${targetRect.top}px`, width: `${targetRect.width}px`, height: `${targetRect.height}px`, opacity: 1 },
    ], { duration: DURATION, easing: EASING, fill: 'both' }))
    const sourceTextTop = Math.min(...source.filter(p => p.glyph).map(p => p.rect.top))
    const targetTextTop = Math.min(...destination.filter(p => p.glyph).map(p => p.rect.top))
    source.forEach((part, i) => {
      const end = paired[i]!
      const visual = part.visual
      const wraps = part.glyph && Math.abs(
        (part.rect.top - sourceTextTop) - (end.rect.top - targetTextTop)
      ) > part.rect.height / 2
      if (visual instanceof HTMLImageElement) {
        // 图片改变裁切框而非拉伸像素，保持原始比例。
        this.animations.push(visual.animate([
          { transform: `translate(${part.rect.left}px, ${part.rect.top}px)`, width: `${part.rect.width}px`, height: `${part.rect.height}px` },
          { transform: `translate(${end.rect.left}px, ${end.rect.top}px)`, width: `${end.rect.width}px`, height: `${end.rect.height}px` },
        ], { duration: DURATION, easing: EASING, fill: 'both' }))
      } else {
        this.animations.push(visual.animate([
          { transform: `translate(${part.rect.left}px, ${part.rect.top}px) scale(1, 1)` },
          { transform: `translate(${end.rect.left}px, ${end.rect.top}px) scale(${end.rect.width / part.rect.width}, ${end.rect.height / part.rect.height})` },
        ], { duration: DURATION, easing: EASING, fill: 'both' }))
      }
      if (wraps) {
        // 跨行的少数字形轻淡过渡，避免与沿原行移动的文字相撞。
        this.animations.push(visual.animate([
          { opacity: 1, offset: 0 }, { opacity: 0.12, offset: 0.25 },
          { opacity: 0.12, offset: 0.8 }, { opacity: 1, offset: 1 },
        ], { duration: DURATION, easing: EASING, fill: 'both' }))
      }
    })
    this.source = null
    this.expiry = setTimeout(() => this.cancel(), DURATION + 80)
    void this.animations[0].finished.then(() => this.cancel(), () => {})
  }

  cancel() {
    if (this.frame !== null) cancelAnimationFrame(this.frame)
    this.frame = null
    if (this.armTimer) clearTimeout(this.armTimer)
    this.armTimer = null
    if (this.expiry) clearTimeout(this.expiry)
    this.expiry = null
    this.source = null
    for (const animation of this.animations) animation.cancel()
    this.animations = []
    this.layer?.remove()
    this.layer = null
    this.container?.removeEventListener('scroll', this.scrolled)
    this.container?.classList.remove('message-send-active')
    this.container = null
    window.removeEventListener('wheel', this.interrupted)
    window.removeEventListener('pointerdown', this.interrupted)
    window.removeEventListener('resize', this.interrupted)
    window.removeEventListener('keydown', this.interrupted)
    this.motion.removeEventListener('change', this.interrupted)
  }
}
