/**
 * HTML 预览选区：从根节点内的原生 Selection 取出 Range，
 * 焦点离开后用 mark 钉住高亮（不依赖 CSS Highlight，避免点输入框不重绘）。
 */

export const STICKY_MARK_CLASS = 'sf-doc-sticky-mark'

/** 选区两端都在 root 内且有可见文字时，返回克隆 Range；否则 null */
export function rangeInsideRoot(root: Node | null, sel: Selection | null): Range | null {
  if (!root || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null
  const anchor = sel.anchorNode
  const focus = sel.focusNode
  if (!anchor || !focus) return null
  if (!root.contains(anchor) || !root.contains(focus)) return null
  const range = sel.getRangeAt(0)
  if (!excerptFromRange(range)) return null
  return range.cloneRange()
}

export function excerptFromRange(range: Range): string {
  return range.toString().replace(/\u00a0/g, ' ').trim()
}

export type SelectionOverlayRect = {
  left: number
  top: number
  width: number
  height: number
}

/** 与原生 ::selection 同一套行盒，相对 host 定位 */
export function overlayRectsForRange(range: Range, host: Element): SelectionOverlayRect[] {
  const origin = host.getBoundingClientRect()
  return [...range.getClientRects()]
    .filter(r => r.width > 0 && r.height > 0)
    .map(r => ({
      left: r.left - origin.left,
      top: r.top - origin.top,
      width: r.width,
      height: r.height
    }))
}

export function textSlicesInRange(range: Range): { node: Text; start: number; end: number }[] {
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
  const ownerDoc = root.ownerDocument ?? document
  const out: { node: Text; start: number; end: number }[] = []
  const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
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

/** 用选中原文在 root 里找回 Range（Range 失效时的退路；只匹配整段落在同一文本节点内的摘录） */
export function rangeFromExcerpt(root: Node | null, excerpt: string): Range | null {
  if (!root) return null
  const needle = excerpt.replace(/\u00a0/g, ' ').trim()
  if (!needle) return null
  const ownerDoc = root.ownerDocument ?? document
  const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node) {
    const text = node as Text
    const idx = text.data.replace(/\u00a0/g, ' ').indexOf(needle)
    if (idx >= 0) {
      const range = ownerDoc.createRange()
      range.setStart(text, idx)
      range.setEnd(text, idx + needle.length)
      return range
    }
    node = walker.nextNode()
  }
  return null
}

export function applyStickyMarks(root: ParentNode | null, range: Range | null): void {
  if (!root || !range || range.collapsed) return
  clearStickyMarks(root)
  let slices: { node: Text; start: number; end: number }[]
  try {
    slices = textSlicesInRange(range)
  } catch {
    return
  }
  const ownerDoc = ('ownerDocument' in root && root.ownerDocument) ? root.ownerDocument : document
  for (let i = slices.length - 1; i >= 0; i--) {
    const { node, start, end } = slices[i]
    if (end < node.data.length) node.splitText(end)
    const mid = start > 0 ? node.splitText(start) : node
    const mark = ownerDoc.createElement('span')
    mark.className = STICKY_MARK_CLASS
    mid.parentNode?.insertBefore(mark, mid)
    mark.appendChild(mid)
  }
}

export function clearStickyMarks(root: ParentNode | null): void {
  if (!root || !('querySelectorAll' in root)) return
  const marks = [...root.querySelectorAll(`.${STICKY_MARK_CLASS}`)]
  for (const mark of marks) {
    const parent = mark.parentNode
    if (!parent) continue
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
    parent.removeChild(mark)
    parent.normalize()
  }
}

/**
 * 从选区 Range 中提取覆盖到的 OfficeCLI data-path 列表（去重保序，最多 12 个）。
 * 同时兼容将 HTML 中的 /table[N] 规范为 word_edit 通用的 /tbl[N]。
 */
export function extractDataPathsFromRange(root: Node | null, range: Range | null, limit = 12): string[] {
  if (!root || !range || range.collapsed) return []
  const slices = textSlicesInRange(range)
  const paths: string[] = []
  const seen = new Set<string>()

  const pushClosestPath = (node: Node | null) => {
    let cur: Node | null = node
    while (cur && cur !== root) {
      if (cur.nodeType === Node.ELEMENT_NODE) {
        const dp = (cur as Element).getAttribute('data-path')?.trim()
        if (dp) {
          // OfficeCLI word_edit 路径常用 /tbl[N]，HTML 预览里可能是 /table[N] 或 /tbl[N]
          const normalized = dp.replace(/\/table(\[\d+\])/g, '/tbl$1')
          if (!seen.has(normalized)) {
            seen.add(normalized)
            paths.push(normalized)
          }
          return
        }
      }
      cur = cur.parentNode
    }
  }

  for (const slice of slices) {
    pushClosestPath(slice.node)
    if (paths.length >= limit) break
  }
  if (paths.length === 0) {
    pushClosestPath(range.startContainer)
  }
  return paths
}

/**
 * 根据修改返回的 DOM 路径和备选文本锚点，在预览文档中查找对应的块级元素用于滚动与高亮。
 * 兼容 /tbl[N] 与 /table[N] 互转，以及路径为 /body 或 @paraId 时的文本回退匹配。
 */
export function findHighlightTargets(
  doc: Document | null,
  paths?: readonly string[],
  fallbackTexts?: readonly string[],
  limit = 12
): HTMLElement[] {
  if (!doc?.body) return []
  const found: HTMLElement[] = []
  const seen = new Set<HTMLElement>()

  const push = (el: Element | null) => {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return
    const htmlEl = el as HTMLElement
    if (!seen.has(htmlEl)) {
      seen.add(htmlEl)
      found.push(htmlEl)
    }
  }

  const allPathEls = [...doc.body.querySelectorAll('[data-path]')]
  const byPath = new Map<string, Element>()
  for (const el of allPathEls) {
    const dp = el.getAttribute('data-path')?.trim()
    if (!dp) continue
    byPath.set(dp, el)
    // 同时索引 /tbl[N] 与 /table[N] 别名
    const tblAlias = dp.replace(/\/table(\[\d+\])/g, '/tbl$1')
    const tableAlias = dp.replace(/\/tbl(\[\d+\])/g, '/table$1')
    if (!byPath.has(tblAlias)) byPath.set(tblAlias, el)
    if (!byPath.has(tableAlias)) byPath.set(tableAlias, el)
  }

  if (paths && paths.length > 0) {
    for (const raw of paths) {
      const p = raw.trim()
      if (!p) continue
      const exact = byPath.get(p)
        ?? byPath.get(p.replace(/\/p\[\d+\]$/, ''))
        ?? byPath.get(p.replace(/\/r(\[[^\]]*\])?$/, ''))
      if (exact) {
        push(exact)
        if (found.length >= limit) return found
      }
    }
  }

  if (found.length === 0 && fallbackTexts && fallbackTexts.length > 0) {
    for (const needleRaw of fallbackTexts) {
      const needle = needleRaw.replace(/\s+/g, ' ').trim()
      if (needle.length < 2) continue
      // 优先匹配最内层（叶子）带 data-path 的节点，避免把整张大表全部高亮
      const matches = allPathEls.filter(el => {
        const txt = (el.textContent ?? '').replace(/\s+/g, ' ')
        return txt.includes(needle)
      })
      const leafMatches = matches.filter(
        el => !matches.some(other => other !== el && el.contains(other))
      )
      for (const el of leafMatches) {
        push(el)
        if (found.length >= limit) return found
      }
    }
  }

  return found
}
