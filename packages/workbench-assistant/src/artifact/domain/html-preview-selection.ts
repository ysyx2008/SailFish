/**
 * HTML 文件预览选区：客页报告 ↔ 宿主坐标 / 作用域。
 * 客页逻辑必须自包含（toString 注入 webview），不能闭包外部 import。
 */

export const HTML_PREVIEW_SELECTION_CHANNEL = 'sf-html-selection'
export const HTML_PREVIEW_SELECTION_CMD_CHANNEL = 'sf-html-selection-cmd'

export type HtmlPreviewSelectionBox = {
  left: number
  top: number
  right: number
  bottom: number
}

export type HtmlPreviewSelectionSnapshot = {
  excerpt: string
  domPaths: string[]
  startPath?: string
  atStart?: boolean
  atEnd?: boolean
  prefix?: string
  suffix?: string
}

export type HtmlPreviewSelectionReport = {
  kind: 'mouseup' | 'selectionchange' | 'scroll' | 'restored'
  excerpt: string
  box: HtmlPreviewSelectionBox | null
  domPaths?: string[]
  snapshot?: HtmlPreviewSelectionSnapshot | null
}

export type HtmlPreviewSelectionCmd =
  | { op: 'pin' }
  | { op: 'clear' }
  | { op: 'restore'; snapshot: HtmlPreviewSelectionSnapshot }

export function isHtmlFilePreviewSelectionEnabled(_opts: {
  isPptPreview: boolean
}): boolean {
  return true
}

function parseDomPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim())
  return out.length > 0 ? out : undefined
}

function parseSnapshot(value: unknown): HtmlPreviewSelectionSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  const excerpt = typeof o.excerpt === 'string' ? o.excerpt.replace(/\u00a0/g, ' ').trim() : ''
  if (!excerpt) return null
  const domPaths = parseDomPaths(o.domPaths) ?? []
  const snap: HtmlPreviewSelectionSnapshot = { excerpt, domPaths }
  if (typeof o.startPath === 'string' && o.startPath.trim()) snap.startPath = o.startPath.trim()
  if (typeof o.atStart === 'boolean') snap.atStart = o.atStart
  if (typeof o.atEnd === 'boolean') snap.atEnd = o.atEnd
  if (typeof o.prefix === 'string') snap.prefix = o.prefix
  if (typeof o.suffix === 'string') snap.suffix = o.suffix
  return snap
}

export function parseHtmlPreviewSelectionReport(value: unknown): HtmlPreviewSelectionReport | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (
    o.kind !== 'mouseup'
    && o.kind !== 'selectionchange'
    && o.kind !== 'scroll'
    && o.kind !== 'restored'
  ) return null
  const excerpt = typeof o.excerpt === 'string' ? o.excerpt.replace(/\u00a0/g, ' ').trim() : ''
  const domPaths = parseDomPaths(o.domPaths)
  const snapshot = parseSnapshot(o.snapshot)
  return {
    kind: o.kind,
    excerpt,
    box: parseBox(o.box),
    ...(domPaths ? { domPaths } : {}),
    ...(snapshot ? { snapshot } : {})
  }
}

function parseBox(value: unknown): HtmlPreviewSelectionBox | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (
    typeof o.left !== 'number' ||
    typeof o.top !== 'number' ||
    typeof o.right !== 'number' ||
    typeof o.bottom !== 'number'
  ) {
    return null
  }
  if (o.right <= o.left && o.bottom <= o.top) return null
  return { left: o.left, top: o.top, right: o.right, bottom: o.bottom }
}

/** 客页 CSS 盒 × 缩放 + webview 在宿主里的位置 → 视口坐标 */
export function hostBoxFromGuest(
  guest: HtmlPreviewSelectionBox,
  webview: { left: number; top: number },
  zoom: number
): HtmlPreviewSelectionBox {
  const z = zoom > 0 ? zoom : 1
  return {
    left: webview.left + guest.left * z,
    top: webview.top + guest.top * z,
    right: webview.left + guest.right * z,
    bottom: webview.top + guest.bottom * z
  }
}

export function htmlPreviewSelectionGuestScript(): string {
  return `(${installHtmlPreviewSelectionGuest.toString()})()`
}

/**
 * 跑在预览页主世界。toString 后注入，禁止引用外部绑定。
 */
export function installHtmlPreviewSelectionGuest(): void {
  const w = window as Window & {
    __sfArtifactHost?: { post: (data: unknown) => void }
    __sfArtifactGuest?: { handle: (cmd: unknown) => void }
  }
  if (w.__sfArtifactGuest) return

  const MARK = 'sf-doc-sticky-mark'
  let lastExcerpt = ''
  let pinSticky = false

  function ensureStyle(): void {
    if (document.getElementById('sf-html-sel-style')) return
    const style = document.createElement('style')
    style.id = 'sf-html-sel-style'
    style.textContent = `.${MARK}{background:rgba(77,158,255,0.35);color:inherit}`
    document.documentElement.appendChild(style)
  }

  function excerptOf(range: Range): string {
    return range.toString().replace(/\u00a0/g, ' ').trim()
  }

  function liveRange(): Range | null {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
    const range = sel.getRangeAt(0)
    if (!excerptOf(range)) return null
    return range
  }

  function boxOf(range: Range): { left: number; top: number; right: number; bottom: number } | null {
    try {
      const r = range.getBoundingClientRect()
      if (r.width <= 0 && r.height <= 0) return null
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    } catch {
      return null
    }
  }

  function normalizeText(s: string): string {
    return s.replace(/\u00a0/g, ' ')
  }

  function closestPathEl(node: Node | null): HTMLElement | null {
    let cur: Node | null = node
    while (cur && cur !== document.body) {
      if (cur.nodeType === Node.ELEMENT_NODE) {
        const el = cur as HTMLElement
        if (el.getAttribute('data-path')?.trim() || el.getAttribute('data-slide')?.trim()) {
          return el
        }
      }
      cur = cur.parentNode
    }
    return null
  }

  function pathOfEl(el: HTMLElement | null): string {
    if (!el) return ''
    const dp = el.getAttribute('data-path')?.trim()
    if (dp) return dp.replace(/\/table(\[\d+\])/g, '/tbl$1')
    const ds = el.getAttribute('data-slide')?.trim()
    if (ds && /^\d+$/.test(ds)) return `/slide[${ds}]`
    return ''
  }

  function extractPaths(range: Range): string[] {
    const slices = textSlices(range)
    const out: string[] = []
    const seen = new Set<string>()
    for (const s of slices) {
      const p = pathOfEl(closestPathEl(s.node))
      if (p && !seen.has(p)) {
        seen.add(p)
        out.push(p)
        if (out.length >= 12) break
      }
    }
    if (out.length === 0) {
      const p = pathOfEl(closestPathEl(range.startContainer))
      if (p) out.push(p)
    }
    return out
  }

  function textOffsetIn(container: Element, targetNode: Text, nodeOffset: number): number {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let total = 0
    let cur = walker.nextNode()
    while (cur) {
      const text = cur as Text
      if (text === targetNode) return total + Math.max(0, Math.min(nodeOffset, text.data.length))
      total += text.data.length
      cur = walker.nextNode()
    }
    return total
  }

  function rangeFromOffsets(container: Element, startOff: number, endOff: number): Range | null {
    if (endOff <= startOff) return null
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let total = 0
    let startNode: Text | null = null
    let startNodeOff = 0
    let endNode: Text | null = null
    let endNodeOff = 0
    let cur = walker.nextNode()
    while (cur) {
      const text = cur as Text
      const len = text.data.length
      if (len > 0) {
        const nextTotal = total + len
        if (!startNode && startOff >= total && startOff < nextTotal) {
          startNode = text
          startNodeOff = startOff - total
        }
        if (endOff > total && endOff <= nextTotal) {
          endNode = text
          endNodeOff = endOff - total
        }
        total = nextTotal
      }
      cur = walker.nextNode()
    }
    if (!startNode || !endNode) return null
    const r = document.createRange()
    r.setStart(startNode, startNodeOff)
    r.setEnd(endNode, endNodeOff)
    return r.collapsed || !excerptOf(r) ? null : r
  }

  function buildSnapshot(range: Range): {
    excerpt: string
    domPaths: string[]
    startPath?: string
    atStart?: boolean
    atEnd?: boolean
    prefix?: string
    suffix?: string
  } | null {
    const excerpt = excerptOf(range)
    if (!excerpt) return null
    const domPaths = extractPaths(range)
    const slices = textSlices(range)
    if (slices.length === 0) return { excerpt, domPaths }
    const startEl = closestPathEl(slices[0].node)
    const endEl = closestPathEl(slices[slices.length - 1].node)
    if (startEl && startEl === endEl) {
      const startPath = pathOfEl(startEl)
      const fullText = normalizeText(startEl.textContent ?? '')
      const sOff = textOffsetIn(startEl, slices[0].node, slices[0].start)
      const eOff = textOffsetIn(startEl, slices[slices.length - 1].node, slices[slices.length - 1].end)
      return {
        excerpt,
        domPaths,
        ...(startPath ? { startPath } : {}),
        atStart: fullText.slice(0, sOff).trim().length === 0,
        atEnd: fullText.slice(eOff).trim().length === 0,
        prefix: fullText.slice(Math.max(0, sOff - 24), sOff),
        suffix: fullText.slice(eOff, Math.min(fullText.length, eOff + 24))
      }
    }
    return { excerpt, domPaths }
  }

  function findElementByPath(targetPath: string): HTMLElement | null {
    if (!targetPath) return null
    const candidates = document.body.querySelectorAll('[data-path], [data-slide]')
    for (const el of candidates) {
      if (pathOfEl(el as HTMLElement) === targetPath) return el as HTMLElement
    }
    return null
  }

  function report(kind: 'mouseup' | 'selectionchange' | 'scroll'): void {
    const range = liveRange()
    const excerpt = range ? excerptOf(range) : lastExcerpt
    const domPaths = range ? extractPaths(range) : []
    const snapshot = range ? buildSnapshot(range) : null
    w.__sfArtifactHost?.post({
      kind,
      excerpt: kind === 'scroll' ? excerpt : (range ? excerpt : ''),
      box: range ? boxOf(range) : null,
      ...(domPaths.length > 0 ? { domPaths } : {}),
      ...(snapshot ? { snapshot } : {})
    })
  }

  function textSlices(range: Range): { node: Text; start: number; end: number }[] {
    if (range.collapsed) return []
    const start = range.startContainer
    const end = range.endContainer
    if (start === end && start.nodeType === Node.TEXT_NODE) {
      const a = Math.min(range.startOffset, range.endOffset)
      const b = Math.max(range.startOffset, range.endOffset)
      return b > a ? [{ node: start as Text, start: a, end: b }] : []
    }
    const ancestor = range.commonAncestorContainer
    const root = ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentNode : ancestor
    if (!root) return []
    const out: { node: Text; start: number; end: number }[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const text = node as Text
      if (range.intersectsNode(text) && text.data.length > 0) {
        const from = text === start ? range.startOffset : 0
        const to = text === end ? range.endOffset : text.data.length
        if (to > from) out.push({ node: text, start: from, end: to })
      }
      node = walker.nextNode()
    }
    return out
  }

  function rangeFromExcerpt(excerpt: string): Range | null {
    const needle = excerpt.replace(/\u00a0/g, ' ').trim()
    if (!needle) return null
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const text = node as Text
      const idx = text.data.replace(/\u00a0/g, ' ').indexOf(needle)
      if (idx >= 0) {
        const range = document.createRange()
        range.setStart(text, idx)
        range.setEnd(text, idx + needle.length)
        return range
      }
      node = walker.nextNode()
    }
    return null
  }

  function clearMarks(): void {
    const marks = [...document.querySelectorAll(`.${MARK}`)]
    for (const mark of marks) {
      const parent = mark.parentNode
      if (!parent) continue
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
      parent.removeChild(mark)
      parent.normalize()
    }
  }

  function applyMarks(range: Range): void {
    ensureStyle()
    clearMarks()
    let slices: { node: Text; start: number; end: number }[]
    try {
      slices = textSlices(range)
    } catch {
      return
    }
    for (let i = slices.length - 1; i >= 0; i--) {
      const { node, start, end } = slices[i]
      if (end < node.data.length) node.splitText(end)
      const mid = start > 0 ? node.splitText(start) : node
      const mark = document.createElement('span')
      mark.className = MARK
      mid.parentNode?.insertBefore(mark, mid)
      mark.appendChild(mid)
    }
  }

  function pin(): void {
    pinSticky = true
    if (document.querySelector(`.${MARK}`)) {
      window.getSelection()?.removeAllRanges()
      return
    }
    const range = liveRange() ?? rangeFromExcerpt(lastExcerpt)
    if (range) {
      lastExcerpt = excerptOf(range)
      applyMarks(range)
    }
    window.getSelection()?.removeAllRanges()
  }

  function clear(): void {
    pinSticky = false
    lastExcerpt = ''
    clearMarks()
  }

  function restore(snapshot: {
    excerpt?: string
    domPaths?: string[]
    startPath?: string
    atStart?: boolean
    atEnd?: boolean
    prefix?: string
    suffix?: string
  } | null): void {
    if (!snapshot || !snapshot.excerpt) {
      clear()
      w.__sfArtifactHost?.post({ kind: 'restored', excerpt: '', box: null })
      return
    }
    let range: Range | null = null
    if (snapshot.startPath) {
      const el = findElementByPath(snapshot.startPath)
      if (el) {
        const text = normalizeText(el.textContent ?? '')
        if (text.trim()) {
          if (snapshot.atStart && snapshot.atEnd) {
            range = rangeFromOffsets(el, 0, text.length)
          } else {
            let sOff: number | null = snapshot.atStart ? 0 : null
            let eOff: number | null = snapshot.atEnd ? text.length : null
            if (sOff === null && snapshot.prefix) {
              const pIdx = text.indexOf(snapshot.prefix)
              if (pIdx >= 0) sOff = pIdx + snapshot.prefix.length
            }
            if (eOff === null && snapshot.suffix) {
              const sIdx = text.indexOf(snapshot.suffix, sOff ?? 0)
              if (sIdx >= 0) eOff = sIdx
            }
            if (sOff !== null && eOff !== null) {
              range = eOff > sOff ? rangeFromOffsets(el, sOff, eOff) : null
            } else {
              const exIdx = text.indexOf(normalizeText(snapshot.excerpt).trim())
              if (exIdx >= 0) {
                range = rangeFromOffsets(el, exIdx, exIdx + normalizeText(snapshot.excerpt).trim().length)
              }
            }
          }
        }
      }
    }
    if (!range && !snapshot.startPath) {
      range = rangeFromExcerpt(snapshot.excerpt)
    }
    if (!range) {
      clear()
      w.__sfArtifactHost?.post({ kind: 'restored', excerpt: '', box: null })
      return
    }
    const newExcerpt = excerptOf(range)
    const newPaths = extractPaths(range)
    const newSnap = buildSnapshot(range)
    lastExcerpt = newExcerpt
    pinSticky = true
    applyMarks(range)
    window.getSelection()?.removeAllRanges()
    w.__sfArtifactHost?.post({
      kind: 'restored',
      excerpt: newExcerpt,
      box: null,
      ...(newPaths.length > 0 ? { domPaths: newPaths } : {}),
      ...(newSnap ? { snapshot: newSnap } : {})
    })
  }

  function onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    pinSticky = false
    clearMarks()
  }

  function onMouseUp(e: MouseEvent): void {
    if (e.button === 2) return
    const range = liveRange()
    if (range) {
      pinSticky = false
      lastExcerpt = excerptOf(range)
      clearMarks()
      report('mouseup')
      return
    }
    if (!pinSticky) {
      lastExcerpt = ''
      report('mouseup')
    }
  }

  function onSelectionChange(): void {
    if (pinSticky) return
    const range = liveRange()
    if (range) lastExcerpt = excerptOf(range)
    report('selectionchange')
  }

  function onScroll(): void {
    if (pinSticky) return
    w.__sfArtifactHost?.post({ kind: 'scroll', excerpt: lastExcerpt, box: null })
  }

  function onBlur(): void {
    if (lastExcerpt) pin()
  }

  document.addEventListener('mousedown', onMouseDown, true)
  document.addEventListener('mouseup', onMouseUp, true)
  document.addEventListener('selectionchange', onSelectionChange)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('blur', onBlur)

  w.__sfArtifactGuest = {
    handle(cmd: unknown) {
      const o = cmd && typeof cmd === 'object' ? (cmd as Record<string, unknown>) : null
      const op = o && typeof o.op === 'string' ? o.op : ''
      if (op === 'pin') pin()
      if (op === 'clear') clear()
      if (op === 'restore') restore((o?.snapshot ?? null) as Parameters<typeof restore>[0])
    }
  }
}
