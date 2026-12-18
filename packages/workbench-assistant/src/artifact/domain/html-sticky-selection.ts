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

export interface DocumentSelectionEdge {
  /** 规范化后的 OfficeCLI data-path（如 /body/p[2] 或 /body/tbl[1]/tr[2]/tc[1]） */
  path: string
  /** 选区端点是否贴在元素内容首/尾 */
  atBoundary: boolean
  /** 选区端点在元素纯文本里的字符偏移 */
  offset: number
  /** 起点前的上下文（对 start）或终点后的上下文（对 end） */
  context: string
}

export interface DocumentSelectionSnapshot {
  /** 选中原文 */
  excerpt: string
  /** 选区覆盖的规范化 data-path 列表 */
  domPaths: string[]
  /** 选区起点锚点（带 data-path 时有效） */
  startEdge?: DocumentSelectionEdge
  /** 选区终点锚点（带 data-path 时有效） */
  endEdge?: DocumentSelectionEdge
  /** 选区首元素紧邻的下一同级块文本指纹（用于识别“原段落被删、下一段顶上同 data-path”） */
  nextSiblingText?: string
}

const SELECTION_CONTEXT_LEN = 24
const SIBLING_FINGERPRINT_LEN = 60

function normalizeSelectionText(raw: string): string {
  return raw.replace(/\u00a0/g, ' ')
}

function fingerprintText(raw: string | null | undefined): string {
  return normalizeSelectionText(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, SIBLING_FINGERPRINT_LEN)
}

function findNextDataPathElement(root: Node, el: HTMLElement): HTMLElement | null {
  if (!('querySelectorAll' in root)) return null
  const all = [...(root as ParentNode).querySelectorAll('[data-path]')] as HTMLElement[]
  const idx = all.indexOf(el)
  if (idx < 0) return null
  for (let i = idx + 1; i < all.length; i++) {
    const candidate = all[i]
    if (!el.contains(candidate) && !candidate.contains(el)) {
      return candidate
    }
  }
  return null
}

function normalizeDataPath(raw: string): string {
  return raw.trim().replace(/\/table(\[\d+\])/g, '/tbl$1')
}

function findClosestDataPathElement(node: Node | null, root: Node | null): HTMLElement | null {
  let cur: Node | null = node
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const dp = (cur as Element).getAttribute('data-path')?.trim()
      if (dp) return cur as HTMLElement
    }
    cur = cur.parentNode
  }
  return null
}

/** 计算给定文本节点及其偏移在 container 全部纯文本中的字符偏移量 */
function textOffsetInElement(container: Element, targetNode: Text, nodeOffset: number): number {
  const ownerDoc = container.ownerDocument ?? document
  const walker = ownerDoc.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let total = 0
  let cur = walker.nextNode()
  while (cur) {
    const text = cur as Text
    if (text === targetNode) {
      return total + Math.max(0, Math.min(nodeOffset, text.data.length))
    }
    total += text.data.length
    cur = walker.nextNode()
  }
  return total
}

/** 根据字符偏移在 container 内定位到具体的 (Text, offset) 端点 */
function resolveTextPositionInElement(
  container: Element,
  targetOffset: number,
  bias: 'start' | 'end'
): { node: Text; offset: number } | null {
  const ownerDoc = container.ownerDocument ?? document
  const walker = ownerDoc.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let total = 0
  let lastNonEmpty: Text | null = null
  let firstText: Text | null = null
  let cur = walker.nextNode()
  while (cur) {
    const text = cur as Text
    const len = text.data.length
    if (len > 0) {
      if (!firstText) firstText = text
      lastNonEmpty = text
      const nextTotal = total + len
      const hit = bias === 'start'
        ? targetOffset >= total && targetOffset < nextTotal
        : targetOffset > total && targetOffset <= nextTotal
      if (hit) {
        return { node: text, offset: targetOffset - total }
      }
      total = nextTotal
    }
    cur = walker.nextNode()
  }
  if (!firstText || !lastNonEmpty) return null
  if (targetOffset <= 0) return { node: firstText, offset: 0 }
  return { node: lastNonEmpty, offset: lastNonEmpty.data.length }
}

/** 在元素文本中寻找最接近 hintOffset 的子串匹配索引；找不到返回 -1 */
function findNearestSubstring(
  haystack: string,
  needle: string,
  hintOffset: number,
  minIndex = 0
): number {
  if (!needle) return -1
  let bestIdx = -1
  let bestDist = Number.POSITIVE_INFINITY
  let from = Math.max(0, minIndex)
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    const dist = Math.abs(idx - hintOffset)
    if (dist < bestDist) {
      bestDist = dist
      bestIdx = idx
    }
    from = idx + 1
  }
  return bestIdx
}

function buildPathElementMap(doc: Document): Map<string, HTMLElement> {
  const byPath = new Map<string, HTMLElement>()
  if (!doc.body) return byPath
  for (const el of doc.body.querySelectorAll('[data-path]')) {
    const dp = el.getAttribute('data-path')?.trim()
    if (!dp) continue
    const htmlEl = el as HTMLElement
    byPath.set(dp, htmlEl)
    const tblAlias = dp.replace(/\/table(\[\d+\])/g, '/tbl$1')
    const tableAlias = dp.replace(/\/tbl(\[\d+\])/g, '/table$1')
    if (!byPath.has(tblAlias)) byPath.set(tblAlias, htmlEl)
    if (!byPath.has(tableAlias)) byPath.set(tableAlias, htmlEl)
  }
  return byPath
}

function lookupPathElement(byPath: Map<string, HTMLElement>, rawPath: string): HTMLElement | null {
  const p = rawPath.trim()
  if (!p) return null
  return byPath.get(p)
    ?? byPath.get(normalizeDataPath(p))
    ?? byPath.get(p.replace(/\/r(\[[^\]]*\])?$/, ''))
    ?? null
}

function createRangeForEndpoints(
  doc: Document,
  startEl: Element,
  startOffset: number,
  endEl: Element,
  endOffset: number
): Range | null {
  if (startEl === endEl && endOffset <= startOffset) return null
  const startPos = resolveTextPositionInElement(startEl, startOffset, 'start')
  const endPos = resolveTextPositionInElement(endEl, endOffset, 'end')
  if (!startPos || !endPos) return null
  try {
    const range = doc.createRange()
    range.setStart(startPos.node, startPos.offset)
    range.setEnd(endPos.node, endPos.offset)
    if (range.collapsed || !excerptFromRange(range)) return null
    return range
  } catch {
    return null
  }
}

export function shouldKeepDocumentSelection(
  prev: { filePath: string | null; artifactId: string } | undefined,
  curr: { filePath: string | null; artifactId: string }
): boolean {
  return !!prev
    && prev.filePath === curr.filePath
    && prev.artifactId === curr.artifactId
}

/**
 * 捕获选区的结构化快照（原文、data-path 与首尾前后文锚点），
 * 用于 Word 预览在修改刷新后重新定位并保留选中效果。
 */
export function captureSelectionSnapshot(
  root: Node | null,
  range: Range | null
): DocumentSelectionSnapshot | null {
  if (!root || !range || range.collapsed) return null
  const excerpt = excerptFromRange(range)
  if (!excerpt) return null
  const domPaths = extractDataPathsFromRange(root, range)
  const slices = textSlicesInRange(range)
  if (slices.length === 0) {
    return { excerpt, domPaths }
  }

  const firstSlice = slices[0]
  const lastSlice = slices[slices.length - 1]
  const startEl = findClosestDataPathElement(firstSlice.node, root)
  const endEl = findClosestDataPathElement(lastSlice.node, root)

  let startEdge: DocumentSelectionEdge | undefined
  let endEdge: DocumentSelectionEdge | undefined

  if (startEl) {
    const startPath = normalizeDataPath(startEl.getAttribute('data-path') ?? '')
    const fullText = normalizeSelectionText(startEl.textContent ?? '')
    const offset = textOffsetInElement(startEl, firstSlice.node, firstSlice.start)
    const before = fullText.slice(0, offset)
    const atBoundary = before.trim().length === 0
    const context = fullText.slice(Math.max(0, offset - SELECTION_CONTEXT_LEN), offset)
    if (startPath) {
      startEdge = { path: startPath, atBoundary, offset, context }
    }
  }

  if (endEl) {
    const endPath = normalizeDataPath(endEl.getAttribute('data-path') ?? '')
    const fullText = normalizeSelectionText(endEl.textContent ?? '')
    const offset = textOffsetInElement(endEl, lastSlice.node, lastSlice.end)
    const after = fullText.slice(offset)
    const atBoundary = after.trim().length === 0
    const context = fullText.slice(offset, Math.min(fullText.length, offset + SELECTION_CONTEXT_LEN))
    if (endPath) {
      endEdge = { path: endPath, atBoundary, offset, context }
    }
  }

  let nextSiblingText: string | undefined
  if (endEl) {
    const nextEl = findNextDataPathElement(root, endEl)
    const fp = fingerprintText(nextEl?.textContent)
    if (fp) nextSiblingText = fp
  }

  return {
    excerpt,
    domPaths,
    ...(startEdge ? { startEdge } : {}),
    ...(endEdge ? { endEdge } : {}),
    ...(nextSiblingText ? { nextSiblingText } : {})
  }
}

/**
 * 在刷新后的新文档 DOM 中恢复选区 Range：
 * 1. 单元素选区：优先用 data-path + 前后文锚点精确定位修改后的子串（含样式修改、文本替换与修订标记）；
 *    若原段落被整段删除（下一段顶上同一 data-path）或局部前后文紧贴说明选中文字被删空，返回 null；
 *    若前后文也被改写，退化为匹配原文或高亮该元素整体。
 * 2. 跨元素选区：按首尾 data-path 与边界锚点重建跨段落/单元格 Range。
 * 3. 无 data-path 的旧版 HTML：退化为按原文找回 Range。
 */
export function restoreSelectionRangeFromSnapshot(
  doc: Document | null,
  root: HTMLElement | null,
  snapshot: DocumentSelectionSnapshot | null
): Range | null {
  if (!doc || !root || !snapshot) return null
  const byPath = buildPathElementMap(doc)

  // 1. 优先用首尾 data-path 锚点精确还原
  if (snapshot.startEdge && snapshot.endEdge) {
    const startEl = lookupPathElement(byPath, snapshot.startEdge.path)
    const endEl = lookupPathElement(byPath, snapshot.endEdge.path)

    if (startEl && endEl && root.contains(startEl) && root.contains(endEl)) {
      if (startEl === endEl) {
        const text = normalizeSelectionText(startEl.textContent ?? '')
        if (!text.trim()) return null

        // 若新元素文本与原先紧随其后的下一段指纹一致，且与原选区不同，
        // 说明原段落已被整段删除、后面的段落顶替了相同 data-path 序号
        const newFp = fingerprintText(text)
        const oldExcerptFp = fingerprintText(snapshot.excerpt)
        if (
          snapshot.nextSiblingText
          && newFp === snapshot.nextSiblingText
          && snapshot.nextSiblingText !== oldExcerptFp
        ) {
          return null
        }

        // 原本就覆盖整段/整格：直接选中修改后的整段
        if (snapshot.startEdge.atBoundary && snapshot.endEdge.atBoundary) {
          return createRangeForEndpoints(doc, startEl, 0, startEl, text.length)
        }

        let startOffset: number | null = snapshot.startEdge.atBoundary ? 0 : null
        let endOffset: number | null = snapshot.endEdge.atBoundary ? text.length : null

        if (startOffset === null && snapshot.startEdge.context) {
          const hintPrefixStart = Math.max(0, snapshot.startEdge.offset - snapshot.startEdge.context.length)
          const idx = findNearestSubstring(text, snapshot.startEdge.context, hintPrefixStart)
          if (idx >= 0) startOffset = idx + snapshot.startEdge.context.length
        }

        if (endOffset === null && snapshot.endEdge.context) {
          const minSearch = startOffset ?? 0
          const idx = findNearestSubstring(text, snapshot.endEdge.context, snapshot.endEdge.offset, minSearch)
          if (idx >= 0) endOffset = idx
        }

        if (startOffset !== null && endOffset !== null) {
          // 前后文完整命中但紧贴在一起：说明选中的片段已被删除，不再强行高亮整段
          if (endOffset <= startOffset) return null
          return createRangeForEndpoints(doc, startEl, startOffset, startEl, endOffset)
        }

        // 前后文有一侧或两侧也跟着改了：先试在本元素内找回原文（应对仅改样式或段首加编号）
        const excerpt = normalizeSelectionText(snapshot.excerpt).trim()
        if (excerpt) {
          const idx = findNearestSubstring(text, excerpt, snapshot.startEdge.offset)
          if (idx >= 0) {
            return createRangeForEndpoints(doc, startEl, idx, startEl, idx + excerpt.length)
          }
        }

        // 整段已被较大幅度改写，仍保留该段高亮方便用户核对和继续微调
        return createRangeForEndpoints(doc, startEl, 0, startEl, text.length)
      }

      // 跨元素选区：确保文档顺序合法
      const pos = startEl.compareDocumentPosition(endEl)
      const ordered = (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      const firstEl = ordered ? startEl : endEl
      const lastEl = ordered ? endEl : startEl
      const firstEdge = ordered ? snapshot.startEdge : snapshot.endEdge
      const lastEdge = ordered ? snapshot.endEdge : snapshot.startEdge

      const firstText = normalizeSelectionText(firstEl.textContent ?? '')
      const lastText = normalizeSelectionText(lastEl.textContent ?? '')
      let startOffset = 0
      if (!firstEdge.atBoundary && firstEdge.context) {
        const hintStart = Math.max(0, firstEdge.offset - firstEdge.context.length)
        const idx = findNearestSubstring(firstText, firstEdge.context, hintStart)
        if (idx >= 0 && idx + firstEdge.context.length < firstText.length) {
          startOffset = idx + firstEdge.context.length
        }
      }
      let endOffset = lastText.length
      if (!lastEdge.atBoundary && lastEdge.context) {
        const idx = findNearestSubstring(lastText, lastEdge.context, lastEdge.offset)
        if (idx > 0) endOffset = idx
      }
      const range = createRangeForEndpoints(doc, firstEl, startOffset, lastEl, endOffset)
      if (range) return range
    }
  }

  // 2. 退路：按剩余仍存在的 domPaths 集合恢复整体选区
  if (snapshot.domPaths.length > 0) {
    const targets = findHighlightTargets(doc, snapshot.domPaths)
      .filter(el => root.contains(el) && (el.textContent ?? '').trim().length > 0)
    if (targets.length > 0) {
      const firstEl = targets[0]
      const lastEl = targets[targets.length - 1]
      const lastLen = (lastEl.textContent ?? '').length
      const range = createRangeForEndpoints(doc, firstEl, 0, lastEl, lastLen)
      if (range) return range
    }
    // 有明确 data-path 但在新文档中全都不复存在（已被整段删除）时，不误选其它段落
    return null
  }

  // 3. 无 data-path 的旧版预览（如 mammoth）：按原文找回
  return rangeFromExcerpt(root, snapshot.excerpt)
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
