<script setup lang="ts">
/**
 * Canvas DocumentRenderer
 *
 * Word / WPS 文字 HTML 预览（mammoth 转换，只读）。
 * 选区即作用域：划一段后发送时静默附带摘录，右键快捷指令当场发出。
 */
import { computed, inject, nextTick, onMounted, onUnmounted, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown, ChevronRight, GitCompareArrows, Wand2, X } from 'lucide-vue-next'
import type { WordRevisionItem } from '@shared/types'
import { useAssistantArtifactStore } from '../store'
import { useArtifactContentHydration } from '../composables/useArtifactContentHydration'
import { requireArtifactDesktopHost } from '../host'
import { artifactBasename } from '../domain/artifact-actions'
import {
  applyStickyMarks,
  captureSelectionSnapshot,
  clearStickyMarks,
  excerptFromRange,
  extractDataPathsFromRange,
  findHighlightTargets,
  rangeFromExcerpt,
  rangeInsideRoot,
  restoreSelectionRangeFromSnapshot,
  shouldKeepDocumentSelection,
  STICKY_MARK_CLASS,
  type DocumentSelectionSnapshot
} from '../domain/html-sticky-selection'
import { SET_COMPOSER_DRAFT_KEY, SUBMIT_COMPOSER_MESSAGE_KEY, type ArtifactComposerQuote } from '../composer-quote'
import { registerSelectionScopeProvider } from '../selection-scope'
import {
  clampContextMenuPosition,
  intersectViewport,
  selectionAnchorBox,
  type ContextMenuBox
} from '../domain/context-menu-position'
import { useSelectionActionHint } from '../composables/useSelectionActionHint'
import SelectionActionHint from '../ui/SelectionActionHint.vue'
import '../ui/quote-context-menu.css'

const CTX_MENU_ESTIMATE = { width: 200, height: 200 }

const OFFICE_FRAME_THEME_STYLE = `<style data-sf-office-theme>
html, body {
  background: #2a2a2a !important;
  scrollbar-gutter: stable;
}
body {
  padding: 20px 16px !important;
}
.page-wrapper {
  margin: 0 auto 20px !important;
}
.page {
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45) !important;
  border-radius: 2px !important;
}
::selection {
  background: rgba(77, 158, 255, 0.35);
  color: inherit;
}
.sf-doc-sticky-mark {
  background: rgba(77, 158, 255, 0.35);
  color: inherit;
}
@keyframes sf-doc-changed-fade {
  0% {
    background-color: rgba(77, 158, 255, 0.28);
    outline: 2px solid rgba(77, 158, 255, 0.55);
    outline-offset: 2px;
    border-radius: 3px;
  }
  70% {
    background-color: rgba(77, 158, 255, 0.16);
    outline: 2px solid rgba(77, 158, 255, 0.25);
    outline-offset: 2px;
    border-radius: 3px;
  }
  100% {
    background-color: transparent;
    outline: 2px solid transparent;
    outline-offset: 2px;
    border-radius: 3px;
  }
}
.sf-doc-changed-flash {
  animation: sf-doc-changed-fade 1.6s ease-out forwards;
}
@media (prefers-reduced-motion: reduce) {
  .sf-doc-changed-flash {
    animation: none;
    background-color: rgba(77, 158, 255, 0.18);
    outline: 1px solid rgba(77, 158, 255, 0.45);
    outline-offset: 2px;
    border-radius: 3px;
  }
}
</style>`

const OFFICE_EXTERNAL_ASSET_RE = /d\.officecli\.ai|fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net/i
const OFFICE_CORE_RENDER_SCRIPT_RE = /\bfunction\s+_wordInit\b|\bfunction\s+scaleSlides\b/
const SCRIPT_TAG_RE = new RegExp('<script\\b([^>]*)>([\\s\\S]*?)<' + '/script>', 'gi')

function stripExternalOfficeAssets(html: string): string {
  return html
    .replace(/<link\b[^>]*\bhref\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*>/gi, '')
    .replace(/@import\s+url\(\s*['"]?https?:\/\/[^)]+\)\s*;?/gi, '')
    .replace(SCRIPT_TAG_RE, (full, attrs: string, body: string) => {
      if (/\bsrc\s*=\s*(?:"https?:\/\/|'https?:\/\/|https?:\/\/)/i.test(attrs)) return ''
      if (!OFFICE_EXTERNAL_ASSET_RE.test(body)) return full
      if (!OFFICE_CORE_RENDER_SCRIPT_RE.test(body)) return ''
      const patched = body.replace(
        /function\s+_loadKatexLazy\s*\([^)]*\)\s*\{[\s\S]*?document\.head\.appendChild\(s\);\s*\}/,
        `function _loadKatexLazy(){document.querySelectorAll('.katex-formula:not(.katex-rendered)').forEach(function(el){el.textContent=el.dataset.formula;el.style.fontFamily='monospace';el.style.color='#666';el.classList.add('katex-rendered');});}`
      )
      return `<script${attrs}>${patched}<` + '/script>'
    })
}

function injectOfficeFrameTheme(html: string): string {
  if (!html) return ''
  const cleaned = stripExternalOfficeAssets(html)
  if (/<\/head>/i.test(cleaned)) {
    return cleaned.replace(/<\/head>/i, `${OFFICE_FRAME_THEME_STYLE}\n</head>`)
  }
  return `${OFFICE_FRAME_THEME_STYLE}\n${cleaned}`
}

const props = defineProps<{
  tabId: string
  artifactId: string
}>()

const { t } = useI18n()
const artifactStore = useAssistantArtifactStore()
const { loadingFromDisk } = useArtifactContentHydration(props.tabId, toRef(props, 'artifactId'))
const setComposerDraft = inject(SET_COMPOSER_DRAFT_KEY, undefined)
const submitComposerMessage = inject(SUBMIT_COMPOSER_MESSAGE_KEY, undefined)
const desktopHost = requireArtifactDesktopHost()

const PAGE_VARS = ['--sf-page-w', '--sf-page-h', '--sf-m-t', '--sf-m-r', '--sf-m-b', '--sf-m-l'] as const

const rootRef = ref<HTMLElement | null>(null)
const stageRef = ref<HTMLElement | null>(null)
const pageRef = ref<HTMLElement | null>(null)
const contentRef = ref<HTMLElement | null>(null)
const iframeRef = ref<HTMLIFrameElement | null>(null)
const pageScale = ref(1)
const slotWidth = ref(0)
const slotHeight = ref(0)
let pageResize: ResizeObserver | null = null
let detachFrameListeners: (() => void) | null = null
let stickyRange: Range | null = null
/** Range 失效时仍可用，保证右键能拿到摘录 */
let lastExcerpt = ''
/** 选区对应的 OfficeCLI data-path 列表（Word 原位编辑指哪打哪） */
let lastDomPaths: string[] = []
/** 选区结构化快照（支持预览重载后按 data-path 与前后文锚点保留选中效果） */
let lastSnapshot: DocumentSelectionSnapshot | null = null
let snapshotOwner: { artifactId: string; filePath: string | null } | null = null
let pendingRestoreSnapshot: DocumentSelectionSnapshot | null = null
let officeFrameLoadSeq = 0
let lastPaintedOwner: { artifactId: string; filePath: string | null } | undefined
/** 避免同一次修改重复触发滚动高亮 */
let lastHighlightedStamp = 0
let lastHighlightedPathsRef: readonly string[] | undefined
let lastHighlightedTextsRef: readonly string[] | undefined
let highlightTimer: ReturnType<typeof setTimeout> | null = null
let highlightDelayTimer: ReturnType<typeof setTimeout> | null = null
/** 指针已离开预览：用背景钉住，并收掉原生选区，避免双重高亮 */
let pinSticky = false
/** 只在文档 HTML 真变时写 innerHTML，避免点输入框重绘冲掉高亮 */
let paintedHtml: string | null = null

const ctxVisible = ref(false)
const ctxX = ref(0)
const ctxY = ref(0)
const ctxMenuRef = ref<HTMLElement | null>(null)
const ctxQuotePayload = ref<{ excerpt: string } | null>(null)
/** 菜单标题里叫助手的名字，而不是「AI」 */
const assistantName = computed(() => desktopHost.getAssistantName())

const artifact = computed(() => artifactStore.getArtifactById(props.tabId, props.artifactId))
const content = computed(() => artifact.value?.content ?? '')
const filePath = computed(() => artifact.value?.filePath ?? null)
const isFullDocumentHtml = computed(() => /^\s*(?:<!doctype\s+html|<html\b)/i.test(content.value))
const officeSrcdoc = computed(() => (isFullDocumentHtml.value ? injectOfficeFrameTheme(content.value) : ''))

// ── Word 内置修订审阅栏状态 ──
const revisions = ref<WordRevisionItem[]>([])
const reviewExpanded = ref(false)
const reviewBusy = ref(false)
const reviewError = ref('')
let reviewFetchSeq = 0
let skipNextRevisionRefresh = false
let locateFlashTimer: ReturnType<typeof setTimeout> | null = null

const hasTrackChangeMarkup = computed(() =>
  isFullDocumentHtml.value && /class=["'][^"']*track-(?:ins|del)/.test(content.value)
)

const isWordDiskFile = computed(() =>
  !!filePath.value && /\.(?:docx|wps|wpt)$/i.test(filePath.value)
)

async function refreshRevisions() {
  if (skipNextRevisionRefresh) {
    skipNextRevisionRefresh = false
    return
  }
  const fp = filePath.value
  const api = window.electronAPI?.wordReview
  if (!fp || !isWordDiskFile.value || !hasTrackChangeMarkup.value || !api?.list) {
    revisions.value = []
    reviewExpanded.value = false
    reviewError.value = ''
    return
  }
  const seq = ++reviewFetchSeq
  try {
    const res = await api.list(fp)
    if (seq !== reviewFetchSeq) return
    revisions.value = res.success && Array.isArray(res.revisions) ? res.revisions : []
    reviewError.value = ''
    if (revisions.value.length === 0) reviewExpanded.value = false
  } catch {
    if (seq !== reviewFetchSeq) return
    revisions.value = []
  }
}

async function applyRevisionAction(target: string, action: 'accept' | 'reject') {
  const fp = filePath.value
  const api = window.electronAPI?.wordReview
  if (!fp || !api?.apply || reviewBusy.value) return
  reviewBusy.value = true
  reviewError.value = ''
  try {
    const res = await api.apply(fp, target, action)
    if (!res.success) {
      reviewError.value = t('canvas.wordReviewError', { error: res.error || 'unknown' })
      return
    }
    revisions.value = Array.isArray(res.revisions) ? res.revisions : []
    if (revisions.value.length === 0) reviewExpanded.value = false
    if (res.previewHtml) {
      skipNextRevisionRefresh = true
      // 审阅操作本身刷新预览时，不重放此前 AI 编辑残留的 highlightPaths 滚动高亮
      lastHighlightedStamp = Number.MAX_SAFE_INTEGER
      artifactStore.updateContent(props.tabId, res.previewHtml, props.artifactId)
      const latest = artifactStore.getArtifactById(props.tabId, props.artifactId)
      lastHighlightedStamp = latest?.updatedAt ?? Date.now()
    }
  } catch (err) {
    reviewError.value = t('canvas.wordReviewError', {
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    reviewBusy.value = false
  }
}

function locateRevisionInFrame(rev: WordRevisionItem) {
  const frameDoc = iframeRef.value?.contentDocument
  if (!frameDoc?.body) return
  const cls = rev.type === 'ins' ? '.track-ins' : rev.type === 'del' ? '.track-del' : '.track-ins, .track-del'
  const candidates = [...frameDoc.body.querySelectorAll(cls)] as HTMLElement[]
  const needle = rev.text.trim()
  let target: HTMLElement | null = null
  if (needle) {
    target = candidates.find(el => (el.textContent ?? '').trim().includes(needle)) ?? null
  }
  if (!target && rev.nativePath) {
    const targets = findHighlightTargets(frameDoc, [rev.nativePath], needle ? [needle] : undefined, 1)
    target = targets[0] ?? null
  }
  if (!target) target = candidates[0] ?? null
  if (!target) return

  const prefersReduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  target.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'center', inline: 'nearest' })
  target.classList.remove('sf-doc-changed-flash')
  void target.offsetWidth
  target.classList.add('sf-doc-changed-flash')
  if (locateFlashTimer) clearTimeout(locateFlashTimer)
  locateFlashTimer = setTimeout(() => {
    target?.classList.remove('sf-doc-changed-flash')
    locateFlashTimer = null
  }, 1800)
}

function revisionTypeLabel(type: WordRevisionItem['type']): string {
  if (type === 'ins') return t('canvas.wordReviewTypeIns')
  if (type === 'del') return t('canvas.wordReviewTypeDel')
  return t('canvas.wordReviewTypeOther')
}

function getActiveContentRoot(): HTMLElement | null {
  if (isFullDocumentHtml.value) {
    return iframeRef.value?.contentDocument?.body ?? null
  }
  return contentRef.value
}

function getActiveSelection(): Selection | null {
  if (isFullDocumentHtml.value) {
    return iframeRef.value?.contentWindow?.getSelection() ?? null
  }
  return window.getSelection()
}

function getSelectionAnchorBox(): ContextMenuBox | null {
  if (!isFullDocumentHtml.value) {
    return selectionAnchorBox(contentRef.value)
  }
  const iframe = iframeRef.value
  const root = getActiveContentRoot()
  const sel = getActiveSelection()
  const range = rangeInsideRoot(root, sel)
  if (!iframe || !range) return null
  const rect = range.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  const frameRect = iframe.getBoundingClientRect()
  return {
    left: frameRect.left + rect.left,
    top: frameRect.top + rect.top,
    right: frameRect.left + rect.right,
    bottom: frameRect.top + rect.bottom
  }
}

const {
  anchor: hintAnchor,
  show: showSelectionHint,
  hide: hideSelectionHint,
  refresh: refreshSelectionHint,
  hideOnTyping: hideHintOnTyping
} = useSelectionActionHint(getActiveContentRoot, getSelectionAnchorBox)

function placeCtxMenu(x: number, y: number, size = CTX_MENU_ESTIMATE) {
  const placed = clampContextMenuPosition({
    x,
    y,
    menuWidth: size.width,
    menuHeight: size.height,
    viewport: intersectViewport(rootRef.value?.getBoundingClientRect())
  })
  ctxX.value = placed.left
  ctxY.value = placed.top
}

function refineCtxMenu(x: number, y: number) {
  void nextTick(() => {
    const el = ctxMenuRef.value
    if (!el) return
    const r = el.getBoundingClientRect()
    placeCtxMenu(x, y, { width: r.width, height: r.height })
  })
}

const panelActive = computed(() => {
  const root = rootRef.value
  if (!root?.isConnected) return false
  if (!artifactStore.isVisible(props.tabId)) return false
  if (artifactStore.getActiveArtifact(props.tabId)?.id !== props.artifactId) return false
  if (artifactStore.getActiveArtifact(props.tabId)?.renderer !== 'document') return false
  return desktopHost.isTabActive(props.tabId)
})

function captureQuoteMeta(): { excerpt: string; domPaths: string[] } | null {
  const root = getActiveContentRoot()
  const live = rangeInsideRoot(root, getActiveSelection())
  const excerpt = live ? excerptFromRange(live) : lastExcerpt
  const domPaths = live ? extractDataPathsFromRange(root, live) : lastDomPaths
  return excerpt.trim() ? { excerpt: excerpt.trim(), domPaths } : null
}

function lockRange(range: Range): void {
  stickyRange = range
  lastExcerpt = excerptFromRange(range)
  const root = getActiveContentRoot()
  lastDomPaths = extractDataPathsFromRange(root, range)
  lastSnapshot = captureSelectionSnapshot(root, range)
  snapshotOwner = lastSnapshot ? { artifactId: props.artifactId, filePath: filePath.value } : null
  pendingRestoreSnapshot = null
}

function resolveStickyRange(): Range | null {
  const root = getActiveContentRoot()
  const live = rangeInsideRoot(root, getActiveSelection())
  if (live) {
    lockRange(live)
    return live
  }
  if (
    stickyRange
    && root
    && root.contains(stickyRange.startContainer)
    && root.contains(stickyRange.endContainer)
  ) {
    return stickyRange
  }
  if (root && lastSnapshot) {
    const ownerDoc = root.ownerDocument ?? document
    const recoveredBySnapshot = restoreSelectionRangeFromSnapshot(ownerDoc, root, lastSnapshot)
    if (recoveredBySnapshot) {
      stickyRange = recoveredBySnapshot
      return recoveredBySnapshot
    }
  }
  const recovered = rangeFromExcerpt(root, lastExcerpt)
  if (recovered) stickyRange = recovered
  return recovered
}

function pinStickyHighlight(): void {
  const el = getActiveContentRoot()
  if (!el) return
  pinSticky = true
  hideSelectionHint()
  if (el.querySelector(`.${STICKY_MARK_CLASS}`)) {
    getActiveSelection()?.removeAllRanges()
    return
  }
  const range = resolveStickyRange()
  applyStickyMarks(el, range)
  getActiveSelection()?.removeAllRanges()
}

function clearSticky(): void {
  pinSticky = false
  stickyRange = null
  lastExcerpt = ''
  lastDomPaths = []
  lastSnapshot = null
  snapshotOwner = null
  pendingRestoreSnapshot = null
  hideSelectionHint()
  clearStickyMarks(contentRef.value)
  clearStickyMarks(iframeRef.value?.contentDocument?.body ?? null)
}

function hasReusableSnapshotForCurrentDoc(): DocumentSelectionSnapshot | null {
  const candidate = pendingRestoreSnapshot ?? lastSnapshot
  if (!candidate || !snapshotOwner) return null
  if (!shouldKeepDocumentSelection(snapshotOwner, { artifactId: props.artifactId, filePath: filePath.value })) {
    return null
  }
  return candidate
}

function restoreStickySelectionInRoot(
  doc: Document,
  root: HTMLElement,
  snapshot: DocumentSelectionSnapshot,
  shouldScrollIntoView: boolean
): boolean {
  const restored = restoreSelectionRangeFromSnapshot(doc, root, snapshot)
  if (!restored) {
    clearSticky()
    return false
  }
  stickyRange = restored
  lastExcerpt = excerptFromRange(restored)
  const nextPaths = extractDataPathsFromRange(root, restored)
  lastDomPaths = nextPaths.length > 0 ? nextPaths : snapshot.domPaths
  lastSnapshot = captureSelectionSnapshot(root, restored) ?? snapshot
  snapshotOwner = { artifactId: props.artifactId, filePath: filePath.value }
  pendingRestoreSnapshot = null
  pinSticky = true
  hideSelectionHint()
  applyStickyMarks(root, restored)
  getActiveSelection()?.removeAllRanges()
  if (shouldScrollIntoView) {
    const firstMark = root.querySelector(`.${STICKY_MARK_CLASS}`)
    if (firstMark instanceof HTMLElement) {
      const win = doc.defaultView
      const prevLeft = win?.scrollX ?? 0
      firstMark.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' })
      if (win && win.scrollX !== prevLeft) {
        win.scrollTo({ left: prevLeft, top: win.scrollY, behavior: 'auto' })
      }
    }
  }
  return true
}

function buildSelectionScope(): ArtifactComposerQuote | null {
  const meta = captureQuoteMeta()
  const trimmed = meta?.excerpt.trim()
  if (!trimmed) return null
  const fp = filePath.value
  const title = artifact.value?.title ?? ''
  const label = fp ? artifactBasename(fp) : (title || 'Word')
  return {
    label,
    sourcePath: fp || null,
    sourceLinesAccurate: false,
    quoteOrigin: 'canvas',
    startLine: null,
    endLine: null,
    excerpt: trimmed,
    ...(meta && meta.domPaths.length > 0 ? { domPaths: meta.domPaths } : {})
  }
}

const QUOTE_ACTION_KEYS = ['rewrite', 'polish', 'proofread', 'translate', 'expand'] as const

function applyCtxQuoteAction(actionKey: string) {
  const meta = ctxQuotePayload.value
  if (!meta?.excerpt.trim()) {
    closeCtxMenu()
    return
  }
  submitComposerMessage?.(t(`canvas.quoteActions.${actionKey}`))
  closeCtxMenu()
}

function openCtxMenuAt(clientX: number, clientY: number, e: MouseEvent) {
  const meta = captureQuoteMeta()
  if (!meta?.excerpt.trim()) return
  e.preventDefault()
  e.stopPropagation()
  ctxQuotePayload.value = meta
  hideSelectionHint()
  placeCtxMenu(clientX, clientY)
  // 右键手势里 mousedown 可能晚于 contextmenu，推迟挂上以免当场被关掉
  requestAnimationFrame(() => {
    ctxVisible.value = true
    refineCtxMenu(clientX, clientY)
  })
}

function openCtxMenu(e: MouseEvent) {
  openCtxMenuAt(e.clientX, e.clientY, e)
}

function closeCtxMenu() {
  ctxVisible.value = false
  ctxQuotePayload.value = null
}

function isPreviewFocused(): boolean {
  if (isFullDocumentHtml.value) {
    return document.activeElement === iframeRef.value || Boolean(iframeRef.value?.contentDocument?.hasFocus?.())
  }
  const active = document.activeElement
  return !!(active && (contentRef.value?.contains(active) || pageRef.value?.contains(active)))
}

function onSelectionChange() {
  const root = getActiveContentRoot()
  const sel = getActiveSelection()
  const range = rangeInsideRoot(root, sel)
  if (range) {
    lockRange(range)
    if (pinSticky && !isPreviewFocused()) {
      sel?.removeAllRanges()
      return
    }
    pinSticky = false
    // 选区变长/挪位时提示跟着走；mouseup 之后再来的 selectionchange 也不会把它收掉
    refreshSelectionHint()
    clearStickyMarks(root)
    return
  }
  if (pinSticky) return
  if (stickyRange || lastExcerpt || lastSnapshot) pinStickyHighlight()
}

function onContentMouseUp(e: MouseEvent) {
  // 右键随后的 mouseup 常把原生选区折叠，不能据此清 sticky，否则菜单点完发送会丢作用域
  if (e.button === 2) return
  const root = getActiveContentRoot()
  const range = rangeInsideRoot(root, getActiveSelection())
  if (range) {
    pinSticky = false
    lockRange(range)
    clearStickyMarks(root)
    showSelectionHint()
    return
  }
  // 点预览空白才清；点到输入框不会进这个 handler
  const target = e.target as Node | null
  if (target && (rootRef.value?.contains(target) || root?.contains(target))) clearSticky()
}

function onOfficeFrameLoad() {
  detachFrameListeners?.()
  detachFrameListeners = null

  const frameSeq = ++officeFrameLoadSeq
  const restoreSnapshot = hasReusableSnapshotForCurrentDoc()
  if (restoreSnapshot) {
    // 同一份文档修改/刷新重载：暂存快照，等分页完成后把选中高亮恢复到修改后的对应范围
    pendingRestoreSnapshot = restoreSnapshot
    stickyRange = null
    hideSelectionHint()
  } else {
    clearSticky()
  }

  const iframe = iframeRef.value
  const frameDoc = iframe?.contentDocument
  const frameWin = iframe?.contentWindow
  if (!iframe || !frameDoc || !frameWin) return

  const onFrameContextMenu = (e: MouseEvent) => {
    const rect = iframe.getBoundingClientRect()
    openCtxMenuAt(rect.left + e.clientX, rect.top + e.clientY, e)
  }
  const onFrameMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return
    closeCtxMenu()
    pinSticky = false
    pendingRestoreSnapshot = null
    hideSelectionHint()
    clearStickyMarks(frameDoc.body)
  }
  const onFrameBlur = () => {
    if (stickyRange || lastExcerpt || lastSnapshot) pinStickyHighlight()
  }
  const onFrameKeydown = (e: KeyboardEvent) => {
    onGlobalKeydown(e)
    onWindowKeydown(e)
  }

  frameDoc.addEventListener('selectionchange', onSelectionChange)
  frameDoc.addEventListener('mouseup', onContentMouseUp)
  frameDoc.addEventListener('contextmenu', onFrameContextMenu)
  frameDoc.addEventListener('mousedown', onFrameMouseDown, true)
  frameWin.addEventListener('blur', onFrameBlur)
  frameWin.addEventListener('keydown', onFrameKeydown, true)

  detachFrameListeners = () => {
    frameDoc.removeEventListener('selectionchange', onSelectionChange)
    frameDoc.removeEventListener('mouseup', onContentMouseUp)
    frameDoc.removeEventListener('contextmenu', onFrameContextMenu)
    frameDoc.removeEventListener('mousedown', onFrameMouseDown, true)
    frameWin.removeEventListener('blur', onFrameBlur)
    frameWin.removeEventListener('keydown', onFrameKeydown, true)
  }

  // 等内嵌分页与宽度缩放脚本（setTimeout(paginate, 100)）完成后再定位并柔和闪烁刚修改的段落，
  // 并恢复同一文档在修改前的选中效果（除非对应内容已被删空）
  if (highlightDelayTimer) {
    clearTimeout(highlightDelayTimer)
    highlightDelayTimer = null
  }
  highlightDelayTimer = setTimeout(() => {
    highlightDelayTimer = null
    if (frameSeq !== officeFrameLoadSeq) return
    const scrolled = applyPostEditHighlight()
    const snapshot = pendingRestoreSnapshot
    if (snapshot && frameDoc.body) {
      restoreStickySelectionInRoot(frameDoc, frameDoc.body, snapshot, !scrolled)
    }
  }, 160)
}

function applyPostEditHighlight(): boolean {
  const cur = artifact.value
  if (!cur) return false
  const paths = cur.highlightPaths
  const texts = cur.highlightTexts
  if ((!paths || paths.length === 0) && (!texts || texts.length === 0)) return false
  if (cur.updatedAt <= lastHighlightedStamp) return false
  if (paths === lastHighlightedPathsRef && texts === lastHighlightedTextsRef) return false

  const frameDoc = isFullDocumentHtml.value ? iframeRef.value?.contentDocument ?? null : document
  const targets = findHighlightTargets(frameDoc, paths, texts)
  if (targets.length === 0) return false

  lastHighlightedStamp = cur.updatedAt
  lastHighlightedPathsRef = paths
  lastHighlightedTextsRef = texts
  if (highlightTimer) {
    clearTimeout(highlightTimer)
    highlightTimer = null
  }
  const prefersReduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  targets[0].scrollIntoView({
    behavior: prefersReduced ? 'auto' : 'smooth',
    block: 'center',
    inline: 'nearest'
  })
  for (const el of targets) {
    el.classList.remove('sf-doc-changed-flash')
    void el.offsetWidth
    el.classList.add('sf-doc-changed-flash')
  }
  highlightTimer = setTimeout(() => {
    for (const el of targets) el.classList.remove('sf-doc-changed-flash')
    highlightTimer = null
  }, 1800)
  return true
}

function onGlobalKeydown(e: KeyboardEvent) {
  hideHintOnTyping(e)
  if (e.key === 'Escape') closeCtxMenu()
}

function isTargetInsidePreviewContent(el: HTMLElement | null): boolean {
  if (!el) return false
  if (el.closest?.('.md-ctx-menu') || el.closest?.('.doc-review-bar')) return false
  if (isFullDocumentHtml.value) {
    return el === iframeRef.value
  }
  return !!(contentRef.value?.contains(el) || pageRef.value?.contains(el))
}

function pinIfPointerLeftPreview(target: EventTarget | null): void {
  const el = target as HTMLElement | null
  if (el?.closest?.('.md-ctx-menu')) return
  if (isTargetInsidePreviewContent(el)) {
    pinSticky = false
    hideSelectionHint()
    clearStickyMarks(getActiveContentRoot())
    return
  }
  if (stickyRange || lastExcerpt || lastSnapshot) pinStickyHighlight()
}

function onGlobalMouseDown(e: MouseEvent) {
  if (e.button !== 0) return
  const t = e.target as HTMLElement
  if (t.closest?.('.md-ctx-menu')) return
  closeCtxMenu()
  pinIfPointerLeftPreview(e.target)
}

function onPointerDownCapture(e: PointerEvent) {
  if (e.button !== 0) return
  pinIfPointerLeftPreview(e.target)
}

function onFocusIn(e: FocusEvent) {
  pinIfPointerLeftPreview(e.target)
}

function onWindowKeydown(e: KeyboardEvent) {
  const meta = e.metaKey || e.ctrlKey
  if (!meta || e.shiftKey || e.altKey) return
  if (e.key.toLowerCase() !== 'l') return
  if (!panelActive.value) return
  const quoteMeta = captureQuoteMeta()
  if (!quoteMeta?.excerpt.trim()) return
  e.preventDefault()
  e.stopPropagation()
  setComposerDraft?.('')
  hideSelectionHint()
  closeCtxMenu()
}

function applyPageBoxFromHtml(root: HTMLElement) {
  const page = pageRef.value
  if (!page) return
  for (const name of PAGE_VARS) page.style.removeProperty(name)
  const inner = root.querySelector('.sf-word-page')
  if (!(inner instanceof HTMLElement)) return
  for (const name of PAGE_VARS) {
    const value = inner.style.getPropertyValue(name)
    if (value) page.style.setProperty(name, value)
  }
}

function updatePageScale() {
  const stage = stageRef.value
  const page = pageRef.value
  if (!stage || !page) return
  const pageW = page.offsetWidth
  const pageH = page.offsetHeight
  const next = pageW > 0 ? Math.min(1, stage.clientWidth / pageW) : 1
  pageScale.value = next
  slotWidth.value = pageW * next
  slotHeight.value = pageH * next
}

function paintDocumentHtml(html: string) {
  if (isFullDocumentHtml.value) {
    paintedHtml = null
    return
  }
  const el = contentRef.value
  if (!el) return
  if (paintedHtml === html) return
  const currOwner = { artifactId: props.artifactId, filePath: filePath.value }
  const restoreSnapshot = shouldKeepDocumentSelection(lastPaintedOwner, currOwner)
    ? hasReusableSnapshotForCurrentDoc()
    : null
  lastPaintedOwner = currOwner
  paintedHtml = html
  el.innerHTML = html
  applyPageBoxFromHtml(el)
  if (restoreSnapshot) {
    restoreStickySelectionInRoot(document, el, restoreSnapshot, false)
  } else {
    clearSticky()
  }
  void nextTick(() => {
    if (pageResize) {
      if (stageRef.value) pageResize.observe(stageRef.value)
      if (pageRef.value) pageResize.observe(pageRef.value)
    }
    updatePageScale()
  })
}

watch(
  () => ({ artifactId: props.artifactId, filePath: filePath.value }),
  (curr, prev) => {
    if (prev && !shouldKeepDocumentSelection(prev, curr)) {
      clearSticky()
      lastHighlightedStamp = 0
      lastHighlightedPathsRef = undefined
      lastHighlightedTextsRef = undefined
    }
  }
)

watch(
  [content, loadingFromDisk],
  () => { void nextTick(() => paintDocumentHtml(content.value)) },
  { immediate: true }
)

watch(
  [content, filePath],
  () => { void refreshRevisions() },
  { immediate: true }
)

watch(panelActive, (active) => {
  if (active && pinSticky && (stickyRange || lastExcerpt || lastSnapshot)) pinStickyHighlight()
})

let unregisterSelectionScope: (() => void) | null = null

onMounted(() => {
  unregisterSelectionScope = registerSelectionScopeProvider(props.tabId, {
    getScope: () => buildSelectionScope(),
    clearScope: () => clearSticky(),
    retainAfterConsume: true
  })
  if (typeof ResizeObserver !== 'undefined') {
    pageResize = new ResizeObserver(() => updatePageScale())
    if (stageRef.value) pageResize.observe(stageRef.value)
    if (pageRef.value) pageResize.observe(pageRef.value)
  }
  rootRef.value?.addEventListener('contextmenu', openCtxMenu)
  document.addEventListener('selectionchange', onSelectionChange)
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('pointerdown', onPointerDownCapture, true)
  window.addEventListener('keydown', onWindowKeydown, true)
  window.addEventListener('keydown', onGlobalKeydown)
  document.addEventListener('mousedown', onGlobalMouseDown, true)
})

onUnmounted(() => {
  if (highlightDelayTimer) {
    clearTimeout(highlightDelayTimer)
    highlightDelayTimer = null
  }
  if (highlightTimer) {
    clearTimeout(highlightTimer)
    highlightTimer = null
  }
  if (locateFlashTimer) {
    clearTimeout(locateFlashTimer)
    locateFlashTimer = null
  }
  detachFrameListeners?.()
  detachFrameListeners = null
  pageResize?.disconnect()
  pageResize = null
  unregisterSelectionScope?.()
  unregisterSelectionScope = null
  rootRef.value?.removeEventListener('contextmenu', openCtxMenu)
  clearSticky()
  document.removeEventListener('selectionchange', onSelectionChange)
  document.removeEventListener('focusin', onFocusIn)
  document.removeEventListener('pointerdown', onPointerDownCapture, true)
  window.removeEventListener('keydown', onWindowKeydown, true)
  window.removeEventListener('keydown', onGlobalKeydown)
  document.removeEventListener('mousedown', onGlobalMouseDown, true)
})
</script>

<template>
  <div ref="rootRef" class="document-renderer">
    <!-- Word 内置审阅模式：仅在检测到原生修订时展示，无修订零占位 -->
    <div v-if="revisions.length > 0" class="doc-review-bar">
      <div class="doc-review-header">
        <button
          type="button"
          class="doc-review-toggle"
          :aria-expanded="reviewExpanded"
          @click="reviewExpanded = !reviewExpanded"
        >
          <ChevronDown v-if="reviewExpanded" :size="14" aria-hidden="true" />
          <ChevronRight v-else :size="14" aria-hidden="true" />
          <GitCompareArrows :size="14" aria-hidden="true" />
          <span class="doc-review-title">{{ t('canvas.wordReviewTitle') }}</span>
          <span class="doc-review-badge">{{ t('canvas.wordReviewCount', { count: revisions.length }) }}</span>
        </button>
        <div class="doc-review-actions">
          <button
            type="button"
            class="doc-review-btn doc-review-btn-accept"
            :disabled="reviewBusy"
            @click="applyRevisionAction('/revision', 'accept')"
          >
            <Check :size="14" aria-hidden="true" />
            <span>{{ reviewBusy ? t('canvas.wordReviewBusy') : t('canvas.wordReviewAcceptAll') }}</span>
          </button>
          <button
            type="button"
            class="doc-review-btn doc-review-btn-reject"
            :disabled="reviewBusy"
            @click="applyRevisionAction('/revision', 'reject')"
          >
            <X :size="14" aria-hidden="true" />
            <span>{{ t('canvas.wordReviewRejectAll') }}</span>
          </button>
        </div>
      </div>

      <div v-if="reviewError" class="doc-review-error" role="alert">
        {{ reviewError }}
      </div>

      <ul v-if="reviewExpanded" class="doc-review-list">
        <li
          v-for="rev in revisions"
          :key="rev.path"
          class="doc-review-item"
        >
          <button
            type="button"
            class="doc-review-item-main"
            @click="locateRevisionInFrame(rev)"
          >
            <span
              class="doc-review-dot"
              :class="rev.type === 'ins' ? 'is-ins' : rev.type === 'del' ? 'is-del' : 'is-other'"
              aria-hidden="true"
            />
            <span class="doc-review-type">{{ revisionTypeLabel(rev.type) }}</span>
            <span class="doc-review-text">{{ rev.text || '—' }}</span>
            <span v-if="rev.author" class="doc-review-author">{{ rev.author }}</span>
          </button>
          <div class="doc-review-item-ops">
            <button
              type="button"
              class="doc-review-icon-btn is-accept"
              :title="t('canvas.wordReviewAccept')"
              :aria-label="t('canvas.wordReviewAccept')"
              :disabled="reviewBusy"
              @click="applyRevisionAction(rev.path, 'accept')"
            >
              <Check :size="14" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="doc-review-icon-btn is-reject"
              :title="t('canvas.wordReviewReject')"
              :aria-label="t('canvas.wordReviewReject')"
              :disabled="reviewBusy"
              @click="applyRevisionAction(rev.path, 'reject')"
            >
              <X :size="14" aria-hidden="true" />
            </button>
          </div>
        </li>
      </ul>
    </div>

    <div v-if="loadingFromDisk && !content.trim()" class="document-loading">
      {{ t('canvas.htmlPreviewLoading') }}
    </div>
    <iframe
      v-else-if="isFullDocumentHtml"
      ref="iframeRef"
      class="document-office-frame"
      :srcdoc="officeSrcdoc"
      :title="artifact?.title || 'Word Preview'"
      @load="onOfficeFrameLoad"
    />
    <div v-else class="document-scroll" @mouseup="onContentMouseUp">
      <div ref="stageRef" class="document-page-stage">
        <div
          class="document-page-slot"
          :style="{ width: slotWidth ? `${slotWidth}px` : '100%', height: slotHeight ? `${slotHeight}px` : 'auto' }"
        >
          <div
            ref="pageRef"
            class="document-page"
            :style="{ transform: `scale(${pageScale})` }"
          >
            <div
              ref="contentRef"
              class="document-content"
            />
          </div>
        </div>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="ctxVisible"
        ref="ctxMenuRef"
        class="md-ctx-menu"
        :style="{ left: ctxX + 'px', top: ctxY + 'px' }"
        role="menu"
        @mousedown.prevent
      >
        <div class="md-ctx-group">{{ t('canvas.quoteActionGroup', { name: assistantName }) }}</div>
        <button
          v-for="key in QUOTE_ACTION_KEYS"
          :key="key"
          type="button"
          role="menuitem"
          class="md-ctx-item"
          @click="applyCtxQuoteAction(key)"
        >
          <Wand2 :size="14" aria-hidden="true" />
          <span>{{ t(`canvas.quoteActions.${key}`) }}</span>
        </button>
      </div>
    </Teleport>

    <SelectionActionHint :anchor="hintAnchor" :clip-el="rootRef" />
  </div>
</template>

<style scoped>
.document-renderer {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: #2a2a2a;
}

/* Word 内置审阅模式栏（扁平风格，严格复用设计令牌） */
.doc-review-bar {
  flex: 0 0 auto;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  color: var(--text-primary);
}

.doc-review-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2, 8px);
  padding: 6px var(--sp-3, 12px);
  min-height: 36px;
}

.doc-review-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 2px 6px 2px 2px;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--fs-desc, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.doc-review-toggle:hover {
  background: var(--bg-hover);
}

.doc-review-toggle:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 1px;
}

.doc-review-title {
  white-space: nowrap;
}

.doc-review-badge {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: var(--radius-full, 999px);
  background: color-mix(in srgb, var(--text-secondary) 16%, transparent);
  color: var(--text-secondary);
  font-size: var(--fs-meta, 11px);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.doc-review-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.doc-review-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--fs-desc, 12px);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.doc-review-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.doc-review-btn-accept:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-success) 50%, var(--border-color));
  color: var(--color-success);
}

.doc-review-btn-reject:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-error) 50%, var(--border-color));
  color: var(--color-error);
}

.doc-review-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.doc-review-btn:focus-visible,
.doc-review-icon-btn:focus-visible,
.doc-review-item-main:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 1px;
}

.doc-review-error {
  padding: 4px var(--sp-3, 12px) 6px;
  font-size: var(--fs-meta, 11px);
  color: var(--color-error);
}

.doc-review-list {
  list-style: none;
  margin: 0;
  padding: 4px var(--sp-2, 8px) 6px;
  max-height: 180px;
  overflow-y: auto;
  border-top: 1px solid var(--border-color);
  background: var(--bg-surface);
}

.doc-review-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 30px;
  padding: 2px 4px;
  border-radius: var(--radius-sm, 6px);
}

.doc-review-item:hover {
  background: var(--bg-hover);
}

.doc-review-item-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  padding: 2px 4px;
  text-align: left;
  color: var(--text-primary);
  font-size: var(--fs-desc, 12px);
  cursor: pointer;
}

.doc-review-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--radius-full, 999px);
  flex-shrink: 0;
}

.doc-review-dot.is-ins {
  background: var(--color-success);
}

.doc-review-dot.is-del {
  background: var(--color-error);
}

.doc-review-dot.is-other {
  background: var(--color-warning);
}

.doc-review-type {
  flex-shrink: 0;
  font-size: var(--fs-meta, 11px);
  font-weight: 500;
  color: var(--text-secondary);
}

.doc-review-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.doc-review-author {
  flex-shrink: 0;
  font-size: var(--fs-meta, 11px);
  color: var(--text-tertiary);
}

.doc-review-item-ops {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.doc-review-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.doc-review-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.doc-review-icon-btn.is-accept:hover:not(:disabled) {
  color: var(--color-success);
}

.doc-review-icon-btn.is-reject:hover:not(:disabled) {
  color: var(--color-error);
}

.doc-review-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.document-office-frame {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 0;
  border: none;
  background: #2a2a2a;
  display: block;
}

.document-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  /* 占位始终留着。滚动条一出现就挤窄可用宽度，纸张按这个宽度缩放，卡在临界宽度时会来回跳 */
  scrollbar-gutter: stable;
  padding: 20px 16px;
}

.document-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 200px;
  color: var(--text-secondary, #888);
  font-size: 13px;
}

.document-page-stage {
  display: flex;
  justify-content: center;
}

.document-page-slot {
  position: relative;
  flex: 0 0 auto;
}

.document-page {
  width: var(--sf-page-w, 210mm);
  min-height: var(--sf-page-h, 297mm);
  box-sizing: border-box;
  margin: 0;
  background: #fff;
  border-radius: 2px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.3);
  padding: var(--sf-m-t, 25.4mm) var(--sf-m-r, 25.4mm) var(--sf-m-b, 25.4mm) var(--sf-m-l, 25.4mm);
  transform-origin: top left;
}

.document-content :deep(.sf-word-page) {
  display: contents;
}

.document-content {
  --doc-sel-bg: color-mix(in srgb, var(--accent-primary, #4d9eff) 35%, transparent);
  color: #1a1a1a;
  font-family: '仿宋', '仿宋_GB2312', 'STFangsong', 'FangSong', '华文仿宋', 'Songti SC', 'SimSun', 'Times New Roman', serif;
  font-size: 16pt;
  line-height: 1.8;
  word-wrap: break-word;
  text-align: justify;
  user-select: text;
  -webkit-user-select: text;
  font-synthesis: none;
}

.document-content :deep(::selection) {
  background: var(--doc-sel-bg);
  color: inherit;
}

.document-content :deep(.sf-doc-sticky-mark) {
  background: var(--doc-sel-bg);
  color: inherit;
}

.document-content :deep(h1.document-title) {
  font-family: '方正小标宋简体', '方正小标宋', 'FZXiaoBiaoSong-B05S', 'STXiaoBiaoSong', '华文中宋', 'STZhongsong', 'Songti SC', serif;
  font-size: 22pt;
  font-weight: normal;
  margin: 0.5em 0 0.8em;
  color: #000;
  text-align: center;
}

.document-content :deep(h1) {
  font-family: '黑体', 'SimHei', 'STHeiti', 'Heiti SC', '华文黑体', sans-serif;
  font-size: 16pt;
  font-weight: normal;
  margin: 1em 0 0.5em;
  color: #000;
}

.document-content :deep(h2) {
  font-family: '楷体', '楷体_GB2312', 'STKaiti', 'Kaiti SC', 'KaiTi', '华文楷体', serif;
  font-size: 16px;
  font-weight: 600;
  margin: 0.8em 0 0.4em;
  color: #111;
}

.document-content :deep(h3) {
  font-family: '仿宋', '仿宋_GB2312', 'STFangsong', 'FangSong', '华文仿宋', serif;
  font-size: 15px;
  font-weight: 600;
  margin: 0.6em 0 0.3em;
  color: #222;
}

.document-content :deep(p) {
  margin: 0.4em 0;
  text-indent: 0;
}

.document-content :deep(ul),
.document-content :deep(ol) {
  padding-left: 2em;
  margin: 0.4em 0;
}

.document-content :deep(li) {
  margin: 0.15em 0;
  text-indent: 0;
}

.document-content :deep(table) {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  margin: 0.8em 0;
  font-size: 13px;
}

.document-content :deep(th),
.document-content :deep(td) {
  border: 1px solid #555;
  padding: 6px 10px;
  text-align: left;
  text-indent: 0;
  vertical-align: top;
}

.document-content :deep(th p),
.document-content :deep(td p) {
  text-indent: 0;
  margin: 0.15em 0;
}

.document-content :deep(th) {
  background: #f0f0f0;
  font-weight: 600;
  color: #111;
  text-align: center;
}

.document-content :deep(strong),
.document-content :deep(b) {
  font-weight: 700;
  color: #000;
}

.document-content :deep(em),
.document-content :deep(i) {
  font-style: italic;
}

.document-content :deep(u) {
  text-decoration: underline;
}

.document-content :deep(a) {
  color: #0563C1;
  text-decoration: underline;
}

.document-content :deep(img) {
  max-width: 100%;
  height: auto;
  margin: 0.5em 0;
}

.document-content :deep(blockquote) {
  border-left: 3px solid #ccc;
  padding-left: 12px;
  margin: 0.5em 0;
  color: #555;
}

.document-content :deep(hr) {
  border: none;
  border-top: 1px dashed #ccc;
  margin: 1.5em 0;
}

.document-content :deep(sup) {
  font-size: 0.75em;
  color: #666;
}
</style>
