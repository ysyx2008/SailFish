<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, useSlots, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRandomPlaceholder } from '../composables/useRandomPlaceholder'
import { X, Plus, Square, ArrowUp, Check, Mic, MicOff, Loader2, Volume2, Pencil, CornerDownLeft, GripVertical, Sparkles, RotateCcw, Search } from 'lucide-vue-next'
import { useMentions } from '../composables/useMentions'
import {
  formatSlashInvocation,
  matchSlashCommands,
  parseGoalHint,
  parseLeadingSlash,
  primarySlashName,
  resolveExactSlash,
  shouldShowSlashHint,
  type SlashCommandDef
} from '../composables/slash-commands'
import { decorateShortcut, formatAccelerator, resolveComposerChord } from '../utils/shortcut'
import { toast } from '../composables/useToast'
import { useComposerQuoteStore } from '../stores/composer-quote'
import { useConversationSkillsStore, type ConversationSkillChip } from '../stores/conversation-skills'
import { useConfigStore } from '../stores/config'
import type { ComposerQuoteSnippet } from '../stores/composer-quote'
import type { ParsedDocument } from '../stores/terminal'
import type { ParsingDocument } from '../composables/useDocumentUpload'
import type { ContextCompositionId, ContextCompositionNode, TerminalType } from '@shared/types'
import HoverTipOverlay from './HoverTipOverlay.vue'
import ComposerEditor from './ComposerEditor.vue'
import ComposerFileChip from './ComposerFileChip.vue'
import ComposerAddMenu from './ComposerAddMenu.vue'
import AttachmentContextMenu from './AttachmentContextMenu.vue'
import { useAttachmentActions } from '../composables/useAttachmentActions'
import { COMPOSER_CHIP_CHAR } from '../composables/composer-editor-text'
import { chipsToMarkers, markersToChips } from '../composables/composer-attachment-chips'
import { withFileNames } from '../utils/conversation-title'
import { isSameAttachment, useComposerAttachmentChips } from '../composables/useComposerAttachmentChips'
import { SUPPORTED_IMAGE_TYPES } from '../composables/useImageUpload'
import { useHoverTip, BUTTON_HOVER_TIP_DELAY_MS } from '../composables/useHoverTip'
import { useOutputTokenRate } from '../composables/useOutputTokenRate'
import { isSameSkillId, isUserSkillId } from '@sailfish/shared-types'
import { isFlowArrowKey, moveInFlow, type TileBox } from '../composables/skill-flow-nav'
import {
  skillListKeyAction,
  skillSearchKeyAction,
  stepSkillIndex,
  type SkillPickerKey,
} from '../composables/skill-picker-keys'

interface ContextStats {
  tokenEstimate: number
  maxTokens: number
  percentage: number
  cacheHitRate?: number
  effectiveModel?: string
  composition?: ContextCompositionNode
  consumedTokens?: number
  consumedPromptTokens?: number
  consumedCompletionTokens?: number
  consumedCacheHitTokens?: number
}

interface PendingImage {
  id: string
  name: string
  dataUrl: string
  size?: number
  pathOnly?: boolean
}

interface UploadedDoc {
  filename: string
  fileType: string
  fileSize: number
  filePath?: string
  error?: string
}

const props = defineProps<{
  currentTabId: string
  visible?: boolean
  contextStats: ContextStats
  uploadedDocs: UploadedDoc[]
  parsingDocs: ParsingDocument[]
  pendingImages: PendingImage[]
  isAttaching: boolean
  isAgentRunning: boolean
  isLoading: boolean
  canSendEmpty: boolean
  hasImages: boolean
  isRecording: boolean
  recordingDuration?: number
  maxRecordingDuration?: number
  isTranscribing: boolean
  isPushToTalk: boolean
  audioAvailable: boolean
  isSpeechInitializing: boolean
  /** 语音输入功能总开关（快捷键非空即启用）；关闭时隐藏麦克风按钮 */
  voiceInputEnabled: boolean
  formatFileSize: (size?: number) => string
  openImagePreview: (url: string) => void
  removeImage: (id: string) => void
  selectAttachment: () => void
  /** 微信式截图（框选后图片进待发送区）；不传则加号菜单不显示截图项 */
  captureScreenshot?: (options?: { hideMainWindow?: boolean }) => void
  removeUploadedDoc: (index: number) => void
  /** 按新顺序整体换掉已上传文件的先后（让文件顺序跟着胶囊在文字里的先后走） */
  reorderUploadedDocs?: (docs: ParsedDocument[]) => void
  clearUploadedDocs: () => void
  handlePaste: (event: ClipboardEvent) => void
  handleRecordClick: () => void
  stopGeneration: () => void
  abortAgent: () => void
  ttsIsSpeaking: boolean
  ttsStop: () => void
  beforeSendTransition?: (elements: HTMLElement[]) => void
  submitMessage: (message: string, options?: { workbenchContext?: import('@shared/types').WorkbenchContext; enqueue?: boolean; armGoal?: boolean }) => void | Promise<void>
  submitEmptyMessage: () => void | Promise<void>
  followUpQueue?: { id: string; message: string; editing?: boolean; failed?: { reason: string } }[]
  isEditingFollowUp?: boolean
  removeFollowUp?: (id: string) => void
  insertFollowUp?: (id: string) => void
  retryFollowUp?: (id: string) => void
  beginEditFollowUp?: (id: string) => void
  cancelEditFollowUp?: () => void
  reorderFollowUp?: (fromIndex: number, toIndex: number) => void
  clearTabError: () => void
  /**
   * 发送时取出的旁路工作台上下文（不上聊天气泡）。
   * 助手工作台用于 Markdown 选区作用域。
   */
  consumeWorkbenchContext?: () => import('@shared/types').WorkbenchContext | undefined
  compactContext?: (hint?: string) => Promise<
    | { ok: true; freedTokens: number }
    | { ok: false; reason: 'running' | 'empty' | 'failed' }
  >
  onGoalSlash?: (hint: string) => void | Promise<void>
  supportsGoal?: boolean
  goalAgentKey?: string
  terminalType?: TerminalType
  sessionId?: string
  /** 这场对话开始的时刻。均速用它当整场时间的起点 */
  sessionStartedAt?: number
  /** 已经停住时，最后有动静的时刻 */
  sessionEndedAt?: number
  sshHost?: string
  resumeGoal?: () => void | Promise<void>
  /** 嵌入欢迎页等非面板场景：去掉顶部分割线，使用独立圆角容器 */
  embedded?: boolean
  /** 文档铺满：同一套输入，换成浮在文档上的薄胶囊 */
  overlay?: boolean
  /** 覆盖默认 placeholder（如欢迎页传入随机值） */
  placeholder?: string
  /** 覆盖默认随机池 i18n 键（默认 ai.inputPlaceholderPools） */
  placeholderPoolsKey?: string
  /** 随机池为空时的 fallback i18n 键 */
  placeholderFallbackKey?: string
}>()

const { t, te } = useI18n()

const effectiveMaxRecordingDuration = computed(() => props.maxRecordingDuration ?? 60)
const voiceButtonTitle = computed(() => {
  if (!props.audioAvailable) return t('ai.noAudioDevice')
  if (props.isRecording) return t('ai.stopRecordingWithLimit', { seconds: effectiveMaxRecordingDuration.value })
  if (props.isTranscribing) return t('ai.transcribing')
  return t('ai.startRecording')
})

const COMPOSITION_COLORS: Partial<Record<ContextCompositionId, string>> = {
  // 一级：与分段条共用，彼此区分度高
  system: '#94a3b8',
  tools: '#a78bfa',
  messages: '#f472b6',
  // 二级
  identity: '#64748b',
  rules: '#22c55e',
  skills: '#f59e0b',
  knowledge: '#38bdf8',
  environment: '#818cf8',
  builtin: '#8b5cf6',
  mcp: '#e879f9',
  history: '#d946ef',
  currentUser: '#fb7185',
  images: '#fbbf24',
}

const TOP_LEVEL_IDS: ContextCompositionId[] = ['system', 'tools', 'messages']

const topLevelComposition = computed(() => {
  const root = props.contextStats.composition
  if (!root?.children?.length) return []
  return root.children.filter(c => TOP_LEVEL_IDS.includes(c.id))
})

const compositionTotalChars = computed(() => {
  const root = props.contextStats.composition
  if (root && root.chars > 0) return root.chars
  return topLevelComposition.value.reduce((s, c) => s + c.chars, 0)
})

function compositionPercent(chars: number): number {
  const total = compositionTotalChars.value
  if (total <= 0) return 0
  return Math.max(0, Math.round((chars / total) * 1000) / 10)
}

/** 固定一位小数，右侧百分比列对齐 */
function formatCompositionPercent(chars: number): string {
  return `${compositionPercent(chars).toFixed(1)}%`
}

function compositionLabel(id: ContextCompositionId): string {
  return t(`ai.contextComposition.${id}`)
}

function compositionColor(id: ContextCompositionId): string {
  return COMPOSITION_COLORS[id] || '#94a3b8'
}

/** Teleport 到 body，避免被 ai-panel / composer 的 overflow 裁切 */
const contextMiniEl = ref<HTMLElement | null>(null)
const contextTipEl = ref<HTMLElement | null>(null)
const showContextTip = ref(false)
const contextTipStyle = ref<Record<string, string>>({})
let tipHideTimer: ReturnType<typeof setTimeout> | null = null
let tipShowTimer: ReturnType<typeof setTimeout> | null = null
let tipRepositionBound = false
/** 避免路过用量数字就弹出；与系统 title 延迟接近 */
const CONTEXT_TIP_SHOW_DELAY_MS = 450

function clearTipHideTimer() {
  if (tipHideTimer) {
    clearTimeout(tipHideTimer)
    tipHideTimer = null
  }
}

function clearTipShowTimer() {
  if (tipShowTimer) {
    clearTimeout(tipShowTimer)
    tipShowTimer = null
  }
}

function bindTipRepositionListeners() {
  if (tipRepositionBound) return
  tipRepositionBound = true
  window.addEventListener('scroll', updateContextTipPosition, true)
  window.addEventListener('resize', updateContextTipPosition)
}

function unbindTipRepositionListeners() {
  if (!tipRepositionBound) return
  tipRepositionBound = false
  window.removeEventListener('scroll', updateContextTipPosition, true)
  window.removeEventListener('resize', updateContextTipPosition)
}

function updateContextTipPosition() {
  const el = contextMiniEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const maxW = window.innerWidth - 16
  const gap = 2
  const spaceAbove = rect.top
  const spaceBelow = window.innerHeight - rect.bottom
  // 用量数字在输入区底部：优先向上展开
  const placeAbove = spaceAbove >= 200 || spaceAbove >= spaceBelow

  // 按内容收缩，避免第一行被裁切；上限夹视口
  let tipWidth: number
  if (contextTipEl.value) {
    const prevWidth = contextTipEl.value.style.width
    contextTipEl.value.style.width = 'max-content'
    tipWidth = Math.min(Math.max(contextTipEl.value.offsetWidth, 120), maxW)
    contextTipEl.value.style.width = prevWidth
  } else {
    tipWidth = Math.min(360, maxW)
  }

  // 锚定数字中心，方便移入阅读。
  let left = rect.left + rect.width / 2 - tipWidth / 2
  left = Math.max(8, Math.min(left, window.innerWidth - tipWidth - 8))

  const base: Record<string, string> = {
    position: 'fixed',
    left: `${left}px`,
    width: 'max-content',
    maxWidth: `${maxW}px`,
  }

  if (placeAbove) {
    const maxH = Math.max(120, Math.min(spaceAbove - gap - 8, Math.floor(window.innerHeight * 0.65)))
    contextTipStyle.value = {
      ...base,
      bottom: `${window.innerHeight - rect.top + gap}px`,
      top: 'auto',
      maxHeight: `${maxH}px`,
    }
  } else {
    const maxH = Math.max(120, Math.min(spaceBelow - gap - 8, Math.floor(window.innerHeight * 0.65)))
    contextTipStyle.value = {
      ...base,
      top: `${rect.bottom + gap}px`,
      bottom: 'auto',
      maxHeight: `${maxH}px`,
    }
  }
}

function openContextTip() {
  clearTipHideTimer()
  clearTipShowTimer()
  // 弹层已打开时只续命（用量数字 ↔ tip 桥接）
  if (showContextTip.value) return
  tipShowTimer = setTimeout(() => {
    tipShowTimer = null
    if (!contextMiniEl.value || props.visible === false) return
    updateContextTipPosition()
    showContextTip.value = true
    bindTipRepositionListeners()
    nextTick(() => updateContextTipPosition())
  }, CONTEXT_TIP_SHOW_DELAY_MS)
}

function scheduleCloseContextTip() {
  clearTipShowTimer()
  clearTipHideTimer()
  // 用量数字与弹层之间有缝隙，稍长延迟便于鼠标移入弹层
  tipHideTimer = setTimeout(() => {
    closeContextTip()
  }, 280)
}

function closeContextTip() {
  clearTipShowTimer()
  clearTipHideTimer()
  showContextTip.value = false
  unbindTipRepositionListeners()
}

function keepContextTip() {
  clearTipShowTimer()
  clearTipHideTimer()
  showContextTip.value = true
}

onBeforeUnmount(() => {
  clearTipShowTimer()
  clearTipHideTimer()
  unbindTipRepositionListeners()
  skillChipsDrag = null
  skillChipsDragging.value = false
})

const quoteStore = useComposerQuoteStore()
const quoteSnippets = computed(() => quoteStore.getSnippets(props.currentTabId))
const conversationSkills = useConversationSkillsStore()
const configStore = useConfigStore()
const skillChips = computed(() => conversationSkills.getSkills(props.currentTabId))
const justAddedSkillIds = computed(() => conversationSkills.justAddedIds(props.currentTabId))
const showSkillChipRow = computed(
  () => configStore.showConversationSkillChips
)
const hasActiveSkillChips = computed(() => showSkillChipRow.value && skillChips.value.length > 0)

/**
 * 技能胶囊那一排的高度，固定死：
 * - 欢迎页里它出现时要把这么高的外边距抵消掉，才不会撑动整页；
 * - 技能面板开在上方时，要在还没有这一排时先留出同样大小的一格。
 * 前提：输入框按两行布局排（有左下角那块 footer-left 插槽，行距为 0），
 * 这一排出现时输入框恰好长高这么多。去掉那块插槽或改了行距，这里要跟着改。
 */
const SKILL_CHIPS_ROW_H = 27
const skillChipsRowVars = { '--skill-chips-row-h': `${SKILL_CHIPS_ROW_H}px` }

function onSkillPicked(skill: { id: string; name: string; description?: string }) {
  void conversationSkills.pin(props.currentTabId, skill)
}

/** 这场对话眼下开着的那颗技能胶囊；技能列表里的勾据此打 */
function chipForSkill(skillId: string): ConversationSkillChip | undefined {
  return skillChips.value.find(c => isSameSkillId(c.id, skillId))
}

function isSkillOn(skillId: string): boolean {
  return chipForSkill(skillId) !== undefined
}

const togglingSkillIds = new Set<string>()

/** 在技能列表里点一个：没开就开上，开着就摘掉。上一下还没落定时先不理，免得连点打架 */
async function onSkillToggled(skill: { id: string; name: string; description?: string }) {
  if (togglingSkillIds.has(skill.id)) return
  togglingSkillIds.add(skill.id)
  try {
    const chip = chipForSkill(skill.id)
    if (!chip) {
      await conversationSkills.pin(props.currentTabId, skill)
    } else if (conversationSkills.canRemove(props.currentTabId, chip)) {
      hideSkillChipTip()
      await conversationSkills.unpin(props.currentTabId, chip.id)
    }
  } catch (err) {
    // 调用方不 await 这里；通道出错别冒成未处理的 rejection，界面上勾保持原样即可
    console.error('切换技能失败:', err)
  } finally {
    togglingSkillIds.delete(skill.id)
  }
}

function skillChipInsertStyle(id: string): Record<string, string> | undefined {
  const i = justAddedSkillIds.value.indexOf(id)
  if (i < 0) return undefined
  return { '--skill-insert-delay': `${i * 72}ms` }
}

function skillChipTitle(s: ConversationSkillChip): string {
  if (s.unavailable) return t('ai.conversationSkillUnavailableTip')
  if (!conversationSkills.canRemove(props.currentTabId, s)) return t('ai.conversationSkillLockedTip')
  if (!isUserSkillId(s.id)) {
    const key = `skillSettings.builtinSkillDescs.${s.id}`
    if (te(key)) return String(t(key))
  }
  const description = s.description?.trim()
  return description || s.name
}

const { hoverTip: skillChipHoverTip, showTip: showSkillChipTip, hideTip: hideSkillChipTip } = useHoverTip({
  placement: 'top',
  delayMs: BUTTON_HOVER_TIP_DELAY_MS,
  wrap: true
})

function onSkillChipHover(e: MouseEvent, s: ConversationSkillChip) {
  if (skillChipsDragging.value) return
  showSkillChipTip(e, skillChipTitle(s))
}

function removeSkillChip(skillId: string) {
  hideSkillChipTip()
  void conversationSkills.unpin(props.currentTabId, skillId)
}

const skillChipsScrollerEl = ref<HTMLElement | null>(null)
const skillChipsCanScrollLeft = ref(false)
const skillChipsCanScrollRight = ref(false)
const skillChipsDragging = ref(false)
const SKILL_CHIPS_DRAG_THRESHOLD = 4
let skillChipsDrag: { pointerId: number; startX: number; startScroll: number; moved: boolean } | null = null
let suppressSkillChipClick = false

function onSkillChipsScroll() {
  hideSkillChipTip()
  updateSkillChipsOverflow()
}

function updateSkillChipsOverflow() {
  const el = skillChipsScrollerEl.value
  if (!el) {
    skillChipsCanScrollLeft.value = false
    skillChipsCanScrollRight.value = false
    return
  }
  const max = el.scrollWidth - el.clientWidth
  skillChipsCanScrollLeft.value = el.scrollLeft > 1
  skillChipsCanScrollRight.value = max - el.scrollLeft > 1
}

function scrollSkillChipIntoView(skillId: string) {
  const scroller = skillChipsScrollerEl.value
  if (!scroller) return
  const chips = skillChips.value
  const isNewest = chips[chips.length - 1]?.id === skillId
  const maxScroll = scroller.scrollWidth - scroller.clientWidth
  if (isNewest && maxScroll > 1) {
    scroller.scrollTo({ left: maxScroll, behavior: 'smooth' })
    return
  }
  const chip = scroller.querySelector<HTMLElement>(`[data-skill-id="${CSS.escape(skillId)}"]`)
  if (!chip) return
  const chipRect = chip.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  if (chipRect.left < scrollerRect.left + 8) {
    scroller.scrollLeft += chipRect.left - scrollerRect.left - 12
  } else if (chipRect.right > scrollerRect.right - 8) {
    scroller.scrollLeft += chipRect.right - scrollerRect.right + 12
  }
}

function revealNewestSkillChip(skillId: string) {
  scrollSkillChipIntoView(skillId)
  updateSkillChipsOverflow()
}

function onSkillChipsWheel(e: WheelEvent) {
  const el = skillChipsScrollerEl.value
  if (!el) return
  const max = el.scrollWidth - el.clientWidth
  if (max <= 0) return
  const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
  if (dx === 0) return
  const next = Math.min(max, Math.max(0, el.scrollLeft + dx))
  if (next === el.scrollLeft) return
  e.preventDefault()
  el.scrollLeft = next
}

function onSkillChipsPointerDown(e: PointerEvent) {
  if (e.button !== 0) return
  const target = e.target as HTMLElement | null
  if (target?.closest('.composer-skill-chip-remove')) return
  const el = skillChipsScrollerEl.value
  if (!el || el.scrollWidth <= el.clientWidth) return
  skillChipsDrag = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startScroll: el.scrollLeft,
    moved: false
  }
  el.setPointerCapture(e.pointerId)
}

function onSkillChipsPointerMove(e: PointerEvent) {
  if (!skillChipsDrag || skillChipsDrag.pointerId !== e.pointerId) return
  const el = skillChipsScrollerEl.value
  if (!el) return
  const dx = e.clientX - skillChipsDrag.startX
  if (!skillChipsDrag.moved && Math.abs(dx) < SKILL_CHIPS_DRAG_THRESHOLD) return
  skillChipsDrag.moved = true
  skillChipsDragging.value = true
  hideSkillChipTip()
  el.scrollLeft = skillChipsDrag.startScroll - dx
}

function endSkillChipsDrag(e: PointerEvent) {
  if (!skillChipsDrag || skillChipsDrag.pointerId !== e.pointerId) return
  const el = skillChipsScrollerEl.value
  if (el?.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
  if (skillChipsDrag.moved) suppressSkillChipClick = true
  skillChipsDrag = null
  skillChipsDragging.value = false
}

function onSkillChipsClickCapture(e: MouseEvent) {
  if (!suppressSkillChipClick) return
  suppressSkillChipClick = false
  e.preventDefault()
  e.stopPropagation()
}

watch(skillChips, async (chips, prev) => {
  const nextIds = new Set(chips.map(s => s.id))
  if (prev?.some(s => !nextIds.has(s.id))) hideSkillChipTip()
  await nextTick()
  updateSkillChipsOverflow()
})

watch(justAddedSkillIds, async (ids) => {
  const skillId = ids[ids.length - 1]
  if (!skillId) return
  await nextTick()
  requestAnimationFrame(() => revealNewestSkillChip(skillId))
  // 推进会改宽度，开口后再补滚一次确保队尾仍可见
  window.setTimeout(() => revealNewestSkillChip(skillId), 220)
})

watch(skillChipsScrollerEl, (el, _prev, onCleanup) => {
  if (!el) return
  const ro = new ResizeObserver(() => updateSkillChipsOverflow())
  ro.observe(el)
  el.addEventListener('wheel', onSkillChipsWheel, { passive: false })
  updateSkillChipsOverflow()
  onCleanup(() => {
    ro.disconnect()
    el.removeEventListener('wheel', onSkillChipsWheel)
  })
})

const { value: randomPlaceholder, pick: pickRandomPlaceholder } = useRandomPlaceholder(
  () => props.placeholderPoolsKey ?? 'ai.inputPlaceholderPools',
  () => props.placeholderFallbackKey ?? 'ai.inputPlaceholderAgent'
)

const sendShortcut = computed(() => formatAccelerator(configStore.keyboardShortcuts.sendMessage))
const queueShortcut = computed(() => formatAccelerator(configStore.keyboardShortcuts.queueFollowUp))

const followUpItems = computed(() => props.followUpQueue ?? [])
const followUpQueuePaused = computed(() => followUpItems.value.some(item => item.failed))
const isEditingFollowUp = computed(() => !!props.isEditingFollowUp)

function composerChord(event: KeyboardEvent): 'queue' | 'send' | null {
  return resolveComposerChord(
    event,
    configStore.keyboardShortcuts.sendMessage,
    configStore.keyboardShortcuts.queueFollowUp,
  )
}

const sendButtonTitle = computed(() => {
  if (isEditingFollowUp.value) {
    return t('ai.followUpEditSave', { shortcut: decorateShortcut(sendShortcut.value, t('ai.hintExecute')) })
  }
  if (props.isAgentRunning) {
    return t('ai.sendSupplementWithQueue', {
      send: decorateShortcut(sendShortcut.value, t('ai.hintExecute')),
      queue: decorateShortcut(queueShortcut.value, t('ai.hintQueueTask')),
    })
  }
  return t('ai.executeTask', { shortcut: decorateShortcut(sendShortcut.value, t('ai.hintExecute')) })
})

const composerPlaceholder = computed(
  () =>
    props.placeholder ??
    (isEditingFollowUp.value
      ? t('ai.inputPlaceholderEditFollowUp', { shortcut: decorateShortcut(sendShortcut.value, t('ai.hintEditSave')) })
      : props.isAgentRunning
        ? t('ai.inputPlaceholderSupplement', {
            send: decorateShortcut(sendShortcut.value, t('ai.hintParen')),
            queue: decorateShortcut(queueShortcut.value, t('ai.hintQueueShort')),
          })
        : randomPlaceholder.value || t(props.placeholderFallbackKey ?? 'ai.inputPlaceholderAgent'))
)

const followUpDragIndex = ref<number | null>(null)
const followUpDragOverIndex = ref<number | null>(null)

const handleFollowUpDragStart = (index: number, event: DragEvent) => {
  followUpDragIndex.value = index
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
  }
}

const handleFollowUpDragOver = (index: number, event: DragEvent) => {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  followUpDragOverIndex.value = index
}

const handleFollowUpDrop = (toIndex: number, event: DragEvent) => {
  event.preventDefault()
  const fromIndex = followUpDragIndex.value
  followUpDragIndex.value = null
  followUpDragOverIndex.value = null
  if (fromIndex == null || fromIndex === toIndex) return
  props.reorderFollowUp?.(fromIndex, toIndex)
}

const handleFollowUpDragEnd = () => {
  followUpDragIndex.value = null
  followUpDragOverIndex.value = null
}

const handleFollowUpQueueDragLeave = (event: DragEvent) => {
  const root = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (root && related && root.contains(related)) return
  followUpDragOverIndex.value = null
}

const handleCancelEditClick = () => {
  props.cancelEditFollowUp?.()
  inputText.value = ''
  void pickRandomPlaceholder()
}

/** 小文件瞬间解析完时不闪进度；超过此时长才露出解析中的小条 */
const PARSE_CHIP_REVEAL_MS = 200
const parsingChipsVisible = ref(false)
let parsingRevealTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => props.parsingDocs.length,
  (count) => {
    if (count === 0) {
      if (parsingRevealTimer) {
        clearTimeout(parsingRevealTimer)
        parsingRevealTimer = null
      }
      parsingChipsVisible.value = false
      return
    }
    if (parsingChipsVisible.value || parsingRevealTimer) return
    parsingRevealTimer = setTimeout(() => {
      parsingRevealTimer = null
      parsingChipsVisible.value = props.parsingDocs.length > 0
    }, PARSE_CHIP_REVEAL_MS)
  },
  { immediate: true }
)

const getParsePhaseLabel = (doc: ParsingDocument) => {
  if (doc.error) return doc.error
  if (doc.current !== undefined && doc.total !== undefined && doc.total > 0) {
    return `${t(`ai.documentParsePhase.${doc.phase}`)} ${doc.current}/${doc.total}`
  }
  return doc.message || t(`ai.documentParsePhase.${doc.phase}`)
}

const parseProgressLabel = (doc: ParsingDocument) => {
  if (doc.status === 'failed') return t('ai.documentParsePhase.failed')
  if (doc.current !== undefined && doc.total !== undefined && doc.total > 0) {
    return `${doc.current}/${doc.total}`
  }
  return t('ai.parsingInProgress')
}

/** 已进附件排的解析中文件；解析完立刻让位给正式小条，避免叠两条 */
const activeParsingDocs = computed(() => {
  if (!parsingChipsVisible.value) return []
  return props.parsingDocs.filter(doc =>
    !props.uploadedDocs.some(uploaded => isSameAttachment(uploaded, doc))
  )
})

/** embedded 模式：有附件时才显示外层统一容器，避免空态双层边框 */
const hasComposerAttachments = computed(
  () =>
    quoteSnippets.value.length > 0 ||
    props.pendingImages.length > 0 ||
    followUpItems.value.length > 0
)

onMounted(() => {
  nextTick(reconcileChips)
  conversationSkills.startListening()
  void conversationSkills.sync(props.currentTabId)
})

watch(
  () => props.currentTabId,
  (tabId) => {
    hideSkillChipTip()
    void conversationSkills.sync(tabId)
  }
)

watch(
  () => configStore.showConversationSkillChips,
  (visible) => {
    if (!visible) {
      hideSkillChipTip()
      skillChipsDrag = null
      skillChipsDragging.value = false
    }
  }
)

onBeforeUnmount(() => {
  disposeChips()
  if (parsingRevealTimer) {
    clearTimeout(parsingRevealTimer)
    parsingRevealTimer = null
  }
})

/** 输入框无文字时，有图片、已上传文件或引用摘录也可发送 */
const canSubmitMessage = computed(
  () =>
    !!inputText.value.trim() ||
    props.hasImages ||
    props.uploadedDocs.length > 0 ||
    quoteSnippets.value.length > 0
)

function removeQuoteSnippet(id: string) {
  quoteStore.removeSnippet(props.currentTabId, id)
}

function snippetChipSummary(s: ComposerQuoteSnippet): string {
  const count = [...s.excerpt].length
  if (s.quoteOrigin === 'terminal') {
    return t('ai.quoteSnippetChipTerminal', { label: s.label, count })
  }
  if (s.sourceLinesAccurate && s.startLine != null && s.endLine != null) {
    return t('ai.quoteSnippetChipRange', {
      label: s.label,
      start: s.startLine,
      end: s.endLine,
      count
    })
  }
  return t('ai.quoteSnippetChipPreview', { label: s.label, count })
}

/** 发送时附加给模型：带行号的完整摘录（显式引用胶囊；选区作用域已改走 workbenchContext） */
function formatQuotesAppendix(snippets: ComposerQuoteSnippet[]): string {
  if (snippets.length === 0) return ''
  const blocks: string[] = [t('ai.quoteSnippetAppendixIntro')]
  snippets.forEach((s, i) => {
    const n = i + 1
    const range =
      s.quoteOrigin === 'terminal'
        ? t('ai.quoteSnippetRangeTerminal')
        : s.sourceLinesAccurate && s.startLine != null && s.endLine != null
          ? t('ai.quoteSnippetRangeFileLines', { start: s.startLine, end: s.endLine })
          : t('ai.quoteSnippetRelativeLinesNote')
    blocks.push(`### ${t('ai.quoteSnippetAppendixHeading', { n, label: s.label, range })}`)
    if (s.sourcePath) {
      blocks.push(`${t('ai.quoteSnippetAppendixPath')}: ${s.sourcePath}`)
    }
    if (s.quoteOrigin === 'terminal') {
      blocks.push(t('ai.quoteSnippetAppendixTerminalDisclaimer'))
    } else if (!s.sourceLinesAccurate) {
      blocks.push(t('ai.quoteSnippetAppendixPreviewDisclaimer'))
    }
    blocks.push('')
    const lines = s.excerpt.split('\n')
    lines.forEach((line, idx) => {
      const num =
        s.sourceLinesAccurate && s.startLine != null ? s.startLine + idx : idx + 1
      blocks.push(`${String(num).padStart(5, ' ')} | ${line}`)
    })
  })
  return blocks.join('\n')
}

const inputText = ref('')
const composerRootEl = ref<HTMLElement | null>(null)
const isComposing = ref(false)
const mentionInputEl = ref<InstanceType<typeof ComposerEditor> | null>(null)
const mentionListEl = ref<HTMLDivElement | null>(null)
const mentionMenuEl = ref<HTMLDivElement | null>(null)
const skillMenuSearchEl = ref<HTMLInputElement | null>(null)
const currentTabIdRef = computed(() => props.currentTabId)
const uploadedDocsRef = computed(() => props.uploadedDocs as ParsedDocument[])

const {
  showMenu: showMentionMenu,
  menuType: mentionMenuType,
  suggestions: mentionSuggestions,
  selectedIndex: mentionSelectedIndex,
  isLoading: isMentionLoading,
  hasMore: mentionHasMore,
  totalCount: mentionTotalCount,
  currentDir: mentionCurrentDir,
  detectTrigger,
  openSkillMenu,
  skillMenuStandalone,
  searchQuery: mentionSearchQuery,
  setSkillSearch,
  selectSuggestion: doSelectSuggestion,
  clearMentions,
  closeMenu: closeMentionMenu,
  goBack: mentionGoBack,
  handleKeyDown: handleMentionKeyDown,
  expandMentions
} = useMentions(inputText, currentTabIdRef, uploadedDocsRef, onSkillPicked, onSkillToggled)

// ---- 文字里的文件胶囊 ----
const {
  chipView,
  onChips: onComposerChips,
  reconcile: reconcileChips,
  removeChip: removeComposerChip,
  markDrop: markFileDrop,
  resetRemoved: resetRemovedChips,
  dispose: disposeChips,
} = useComposerAttachmentChips({
  editor: mentionInputEl,
  uploadedDocs: () => props.uploadedDocs,
  parsingDocs: () => activeParsingDocs.value,
  removeUploadedDoc: (index) => props.removeUploadedDoc(index),
  reorderUploadedDocs: (docs) => props.reorderUploadedDocs?.(docs as ParsedDocument[]),
  onInserted: () => {
    // 文件是冲着输入框来的：焦点还在按钮 / 页面上时，把光标还给编辑区，方便接着打字；别处有焦点就不抢
    const active = document.activeElement
    if (!active || active === document.body || composerRootEl.value?.contains(active)) focusInput()
  },
})

// 换了对话：撤销历史里的胶囊不再有文件可还，别把上一个对话的文件还进来
watch(() => props.currentTabId, resetRemovedChips)

type ChipViewModel = ReturnType<typeof chipView>

/** 胶囊右侧的小字：正式文件显示大小，解析中显示进度 */
function chipStatusLabel(view: ChipViewModel): string {
  if (!view) return ''
  if (view.kind === 'parsing') return parseProgressLabel(view.doc)
  // 文件夹没有有意义的大小（系统记的是目录项自己的字节数）
  if (view.doc.fileType === 'folder') return ''
  return props.formatFileSize(view.doc.fileSize)
}

/** 悬停胶囊时的完整说明：文件名（胶囊里可能被截断），解析中 / 出错时再带上状态 */
function chipTip(view: ChipViewModel): string {
  if (!view) return ''
  const status = view.kind === 'parsing' ? getParsePhaseLabel(view.doc) : view.doc.error
  return status ? `${view.doc.filename} · ${status}` : view.doc.filename
}

// 双击打开、右键菜单：与发出后气泡里的文件胶囊同一套动作。解析中的文件还没有路径，不能打开
const { openAttachment } = useAttachmentActions()
const chipMenu = reactive<{ show: boolean; x: number; y: number; filename: string | null; filePath: string | null }>({
  show: false, x: 0, y: 0, filename: null, filePath: null,
})

function openComposerChip(chipKey: string | null) {
  const view = chipView(chipKey)
  if (!view || view.kind !== 'doc') return
  void openAttachment({ filename: view.doc.filename, filePath: view.doc.filePath })
}

function openComposerChipMenu(chipKey: string | null, e: MouseEvent) {
  const view = chipView(chipKey)
  if (!view) return
  e.preventDefault()
  e.stopPropagation()
  chipMenu.show = true
  chipMenu.x = e.clientX
  chipMenu.y = e.clientY
  chipMenu.filename = view.doc.filename
  chipMenu.filePath = view.kind === 'doc' ? (view.doc.filePath ?? null) : null
}

function closeComposerChipMenu() {
  chipMenu.show = false
  chipMenu.filename = null
  chipMenu.filePath = null
}

/** 给模型看的文件标记：夹在文字里替胶囊说「这里是哪个文件」 */
const attachmentMarker = (doc: { filename: string }) => t('ai.attachmentMarker', { name: doc.filename })

/** 发送前：把文字里的胶囊换成各自文件的标记；没有别的文字时返回空串（发送处按「只发了文件」处理） */
function serializeChipText(text: string): string {
  const withoutChips = text.split(COMPOSER_CHIP_CHAR).join('')
  if (!withoutChips.trim()) return ''
  const keys = mentionInputEl.value?.getChipKeys() ?? []
  const labels = keys.map((key) => {
    const view = chipView(key)
    return view ? attachmentMarker(view.doc) : null
  })
  return chipsToMarkers(text, labels)
}

/** 取回一句发出去过的话：文字里恰好是这些文件标记的地方还原成胶囊（文件按先后对应） */
const restoreMarkers = (text: string, docs: { filename: string }[]) =>
  markersToChips(text, docs.map(attachmentMarker))

/** 文件拖进输入框：记下松手的位置，解析好的胶囊稍后落在这里 */
function onComposerDropCapture(event: DragEvent) {
  const files = event.dataTransfer?.files
  if (!files || files.length === 0) return
  const hasDocument = Array.from(files).some(f => !SUPPORTED_IMAGE_TYPES.includes(f.type))
  if (!hasDocument) return
  markFileDrop({ x: event.clientX, y: event.clientY })
}

const slashSelectedIndex = ref(0)
const isCompacting = ref(false)

const parsedSlash = computed(() => parseLeadingSlash(inputText.value.trimStart()))
const slashMatches = computed(() => {
  if (showMentionMenu.value || !parsedSlash.value) return []
  return matchSlashCommands(parsedSlash.value.name)
})
const slashHintVisible = computed(() => {
  if (showMentionMenu.value) return false
  return shouldShowSlashHint(inputText.value)
})
/** 斜杠命令名在输入文字里的区间（高亮用） */
const slashHighlightRange = computed(() => {
  if (!parsedSlash.value || slashMatches.value.length === 0) return null
  const leading = inputText.value.match(/^\s*/)?.[0] ?? ''
  return { from: leading.length, to: leading.length + parsedSlash.value.raw.length }
})

watch(slashMatches, (matches) => {
  if (slashSelectedIndex.value >= matches.length) slashSelectedIndex.value = 0
})

const completeSlash = (def: SlashCommandDef) => {
  const leading = inputText.value.match(/^\s*/)?.[0] ?? ''
  const rest = parsedSlash.value?.rest ?? ''
  inputText.value = rest ? `${leading}/${primarySlashName(def)} ${rest}` : `${leading}/${primarySlashName(def)} `
  nextTick(focusInput)
}

const applySlashResult = (result: { ok: true; freedTokens: number } | { ok: false; reason: string }) => {
  if (result.ok) return
  if (result.reason === 'running') toast.warning(t('ai.slashCompactRunning', { shortcut: queueShortcut.value }))
  else if (result.reason === 'failed') toast.error(t('ai.slashCompactFailed'))
  else toast.info(t('ai.slashCompactEmpty'))
}

const runSlashCommand = async (def: SlashCommandDef, hint?: string) => {
  if (def.id !== 'compact') return
  if (isCompacting.value) return
  inputText.value = ''
  void pickRandomPlaceholder()
  if (!props.compactContext) {
    applySlashResult({ ok: false, reason: 'empty' })
    return
  }
  isCompacting.value = true
  nextTick(() => focusInput())
  try {
    applySlashResult(await props.compactContext(hint))
  } catch {
    applySlashResult({ ok: false, reason: 'failed' })
  } finally {
    isCompacting.value = false
  }
}

const focusInput = () => {
  mentionInputEl.value?.focus()
}
const inputContainerEl = ref<HTMLElement | null>(null)
const mentionMenuStyle = ref<Record<string, string>>({ visibility: 'hidden' })
const mentionMenuBelow = ref(false)
const mentionListCanScrollUp = ref(false)
const mentionListCanScrollDown = ref(false)
let mentionMenuRepositionBound = false

const MENTION_MENU_GAP = 8
/** 菜单和窗口上下边缘之间留的空，不贴着窗口底边 / 顶边 */
const MENTION_MENU_EDGE = 20
const MENTION_MENU_MAX_H = 320
/** 技能多选面板要一屏尽量多看，比 @ 菜单高 */
const SKILL_PICKER_MAX_H = 480

function updateMentionListOverflow() {
  const el = mentionListEl.value
  if (!el) {
    mentionListCanScrollUp.value = false
    mentionListCanScrollDown.value = false
    return
  }
  mentionListCanScrollUp.value = el.scrollTop > 1
  mentionListCanScrollDown.value = el.scrollHeight - el.scrollTop - el.clientHeight > 1
}

function updateMentionMenuPosition() {
  const anchor = inputContainerEl.value
  if (!anchor) return
  const rect = anchor.getBoundingClientRect()
  // 技能面板开着、胶囊那一排还没出现：开在上方时先给它留一格。
  // 开上第一个技能时输入框往上长进这一格，面板不用往上跳。
  const chipRowRoom =
    skillMenuStandalone.value && showSkillChipRow.value && !props.overlay && skillChips.value.length === 0
      ? SKILL_CHIPS_ROW_H
      : 0
  const spaceAbove = rect.top - MENTION_MENU_GAP - MENTION_MENU_EDGE - chipRowRoom
  const spaceBelow = window.innerHeight - rect.bottom - MENTION_MENU_GAP - MENTION_MENU_EDGE
  const placeBelow = spaceBelow > spaceAbove
  mentionMenuBelow.value = placeBelow
  const available = placeBelow ? spaceBelow : spaceAbove
  const cap = skillMenuStandalone.value ? SKILL_PICKER_MAX_H : MENTION_MENU_MAX_H
  const maxH = Math.max(80, Math.min(cap, available))
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 16))
  const width = Math.min(rect.width, window.innerWidth - left - 8)
  mentionMenuStyle.value = placeBelow
    ? {
        position: 'fixed',
        top: `${rect.bottom + MENTION_MENU_GAP}px`,
        bottom: 'auto',
        left: `${left}px`,
        width: `${width}px`,
        maxHeight: `${maxH}px`,
        visibility: 'visible'
      }
    : {
        position: 'fixed',
        top: 'auto',
        bottom: `${window.innerHeight - rect.top + MENTION_MENU_GAP + chipRowRoom}px`,
        left: `${left}px`,
        width: `${width}px`,
        maxHeight: `${maxH}px`,
        visibility: 'visible'
      }
  nextTick(updateMentionListOverflow)
}

function bindMentionMenuReposition() {
  if (mentionMenuRepositionBound) return
  mentionMenuRepositionBound = true
  window.addEventListener('scroll', updateMentionMenuPosition, true)
  window.addEventListener('resize', updateMentionMenuPosition)
}

function unbindMentionMenuReposition() {
  if (!mentionMenuRepositionBound) return
  mentionMenuRepositionBound = false
  window.removeEventListener('scroll', updateMentionMenuPosition, true)
  window.removeEventListener('resize', updateMentionMenuPosition)
}

function openSkillPicker() {
  openSkillMenu()
}

// ---- 加号菜单（添加文件 / 添加技能） ----
const addMenuOpen = ref(false)
const addMenuByKeyboard = ref(false)
const addBtnEl = ref<HTMLElement | null>(null)

function onAddButtonClick(event: MouseEvent) {
  if (props.isAttaching) return
  if (addMenuOpen.value) {
    addMenuOpen.value = false
    return
  }
  // 技能列表和 @ 菜单同占输入框上方，别让两张菜单叠着
  const hadSkillPanel = skillMenuStandalone.value
  closeMentionMenu()
  // 焦点原在技能搜索框里，搜索框没了就还给输入框，不落到页面上
  if (hadSkillPanel) focusInput()
  // 键盘触发的点击没有鼠标位置（detail 为 0）
  addMenuByKeyboard.value = event.detail === 0
  addMenuOpen.value = true
}

function closeAddMenu() {
  addMenuOpen.value = false
}

function onAddMenuAttach() {
  closeAddMenu()
  props.selectAttachment()
}

const openAppSettings = inject<((tab?: string, section?: string) => void) | null>('openAppSettings', null)

function onAddMenuScreenshot() {
  closeAddMenu()
  props.captureScreenshot?.()
}

function onAddMenuScreenshotHideWindow() {
  closeAddMenu()
  props.captureScreenshot?.({ hideMainWindow: true })
}

function onAddMenuScreenshotSettings() {
  closeAddMenu()
  openAppSettings?.('shortcuts')
}

function onAddMenuSkill() {
  closeAddMenu()
  openSkillPicker()
}

watch(
  () => props.isAttaching,
  (attaching) => {
    if (attaching) closeAddMenu()
  }
)

function onComposerSurfaceMouseDown(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (target.closest('button, textarea, input, a, .composer-editor, .composer-skill-chip')) return
  focusInput()
}

function closeMentionMenuAndFocusInput() {
  closeMentionMenu()
  nextTick(() => focusInput())
}

function onStandaloneSkillSearch(event: Event) {
  setSkillSearch((event.target as HTMLInputElement).value)
}

function moveSkillHighlight(key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight') {
  skillKeyboardNav.value = true
  setMentionSelectedIndex(moveInFlow(mentionSelectedIndex.value, key, skillTileBoxes()))
}

function toggleHighlightedSkill() {
  if (isMentionLoading.value) return
  const suggestion = mentionSuggestions.value[mentionSelectedIndex.value]
  if (suggestion) selectSuggestion(suggestion)
}

function pickerKey(event: KeyboardEvent): SkillPickerKey {
  return {
    key: event.key,
    shiftKey: event.shiftKey,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    repeat: event.repeat,
    isComposing: event.isComposing || event.keyCode === 229,
  }
}

function focusSkillList() {
  const list = mentionListEl.value
  if (!list) return
  skillKeyboardNav.value = true
  list.focus({ preventScroll: true })
  list.querySelector<HTMLElement>(`.mention-item[data-index="${mentionSelectedIndex.value}"]`)
    ?.scrollIntoView({ block: 'nearest' })
}

function focusSkillSearch() {
  skillMenuSearchEl.value?.focus()
}

/** 人在列表上接着打字：把这一下写进搜索框，焦点也回去，面板不收 */
function typeIntoSkillSearch(key: string) {
  const current = mentionSearchQuery.value
  setSkillSearch(key === 'Backspace' ? current.slice(0, -1) : current + key)
  focusSkillSearch()
  nextTick(() => {
    const input = skillMenuSearchEl.value
    if (!input) return
    const end = input.value.length
    input.setSelectionRange(end, end)
  })
}

function handleSkillSearchKeyDown(event: KeyboardEvent) {
  const action = skillSearchKeyAction(pickerKey(event), {
    count: mentionSuggestions.value.length,
    query: mentionSearchQuery.value,
    loading: isMentionLoading.value,
  })
  if (action === 'close') {
    event.preventDefault()
    closeMentionMenuAndFocusInput()
    return
  }
  if (action === 'swallow') {
    event.preventDefault()
    return
  }
  if (action === 'to-list') {
    event.preventDefault()
    focusSkillList()
    return
  }
  if (action === 'toggle') {
    event.preventDefault()
    toggleHighlightedSkill()
    return
  }
  if (action === 'move' && isFlowArrowKey(event.key)) {
    event.preventDefault()
    moveSkillHighlight(event.key)
  }
}

function handleSkillListKeyDown(event: KeyboardEvent) {
  const action = skillListKeyAction(pickerKey(event), {
    index: mentionSelectedIndex.value,
    count: mentionSuggestions.value.length,
    loading: isMentionLoading.value,
  })
  if (action == null) return
  event.preventDefault()
  if (action === 'close') {
    closeMentionMenuAndFocusInput()
    return
  }
  if (action === 'back-to-search') {
    focusSkillSearch()
    return
  }
  if (action === 'toggle') {
    toggleHighlightedSkill()
    return
  }
  if (action === 'type') {
    typeIntoSkillSearch(event.key)
    return
  }
  if (action === 'next' || action === 'prev') {
    skillKeyboardNav.value = true
    setMentionSelectedIndex(stepSkillIndex(
      mentionSelectedIndex.value,
      mentionSuggestions.value.length,
      action === 'next' ? 1 : -1,
    ))
    return
  }
  if (action === 'move' && isFlowArrowKey(event.key)) {
    moveSkillHighlight(event.key)
  }
}

/**
 * 点在面板里面不收起。
 * 点到技能上，键盘焦点落到列表，接着按 Tab / 空格。
 * 点搜索框装饰或底部简介，焦点留在原来的地方。滚动条照常拖。
 */
function onSkillPickerMouseDown(event: MouseEvent) {
  if (!skillMenuStandalone.value) return
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest('input')) return
  const list = mentionListEl.value
  if (list && (target === list || list.contains(target))) {
    const onScrollbar = target === list && (event.offsetX > list.clientWidth || event.offsetY > list.clientHeight)
    if (onScrollbar) return
    // 点到技能上，接下来的 Tab / 空格作用在列表上。描边仍只在用键盘走的时候出现。
    if (target.closest('.skill-pill')) list.focus({ preventScroll: true })
    else event.preventDefault()
    return
  }
  event.preventDefault()
  if (target.closest('.skill-picker-search')) focusSkillSearch()
}

/** 每个技能标签此刻在屏幕上的位置（按序号排；上下键要找隔壁一行里最近的那个） */
function skillTileBoxes(): Array<TileBox | undefined> {
  const boxes: Array<TileBox | undefined> = Array.from({ length: mentionSuggestions.value.length }, () => undefined)
  mentionListEl.value?.querySelectorAll<HTMLElement>('.mention-item[data-index]').forEach((el) => {
    const i = Number(el.dataset.index)
    if (!(i >= 0 && i < boxes.length)) return
    const r = el.getBoundingClientRect()
    boxes[i] = { left: r.left, top: r.top, width: r.width, height: r.height }
  })
  return boxes
}

/** 用键盘走的时候，高亮的标签加一圈描边；鼠标一动就撤掉 */
const skillKeyboardNav = ref(false)
let lastSkillPointer = { x: Number.NaN, y: Number.NaN }

/**
 * 鼠标在标签上移动才跟着换高亮。键盘走到看不见的地方时列表会自己滚，
 * 滚动后浏览器会对停着不动的鼠标补发事件，那种不算（位置没变）。
 */
function onSkillTilePointer(event: MouseEvent, index: number) {
  if (event.clientX === lastSkillPointer.x && event.clientY === lastSkillPointer.y) return
  lastSkillPointer = { x: event.clientX, y: event.clientY }
  skillKeyboardNav.value = false
  if (mentionSelectedIndex.value !== index) setMentionSelectedIndex(index)
}

/** 面板里分「我装的」「内置」两组；每项带着它在整份列表里的序号（高亮、键盘都按这个序号） */
const skillGroups = computed(() => {
  if (!skillMenuStandalone.value) return []
  type Item = { suggestion: (typeof mentionSuggestions.value)[number]; index: number }
  const mine: Item[] = []
  const builtin: Item[] = []
  mentionSuggestions.value.forEach((suggestion, index) => {
    ;(isUserSkillId(suggestion.id) ? mine : builtin).push({ suggestion, index })
  })
  return [
    { key: 'mine', title: t('mentions.skillGroupMine'), items: mine },
    { key: 'builtin', title: t('mentions.skillGroupBuiltin'), items: builtin },
  ].filter(group => group.items.length > 0)
})

const skillOnCount = computed(() => mentionSuggestions.value.filter(s => isSkillOn(s.id)).length)

/** 技能面板里高亮的那一个：底部一栏写它的全名和简介 */
const activeSkillSuggestion = computed(() =>
  skillMenuStandalone.value ? mentionSuggestions.value[mentionSelectedIndex.value] : undefined
)

watch(skillMenuStandalone, (open) => {
  if (!open) skillKeyboardNav.value = false
})

/**
 * 加载中的转圈：技能面板重新搜索时，旧的标签留在原地直到新结果到，不整块换成转圈
 * （面板这么大，换一下整个列表会抖）；只有还没有东西可显示时才转圈。
 */
const showMentionSpinner = computed(
  () => isMentionLoading.value && !(skillMenuStandalone.value && mentionSuggestions.value.length > 0)
)

const appendText = (text: string) => {
  if (!text.trim()) return
  inputText.value = inputText.value
    ? `${inputText.value} ${text}`.trim()
    : text
  nextTick(focusInput)
}

const setText = (text: string, docs?: { filename: string }[]) => {
  inputText.value = docs?.length ? restoreMarkers(text, docs) : text
  nextTick(focusInput)
}

const clearText = () => {
  inputText.value = ''
}

// 一次性脉冲提示：让用户从场景卡片填入 prompt 后，注意到输入框已就绪。
// 用户从欢迎区点击场景卡片 → setText 把 prompt 填进来 → flashHint 触发蓝色
// outline 脉冲 ~1.5s 引导用户「这就是输入框，按 Enter 就发送」。
const isFlashHint = ref(false)
let flashHintTimer: ReturnType<typeof setTimeout> | null = null

const flashHint = () => {
  if (flashHintTimer) {
    clearTimeout(flashHintTimer)
    flashHintTimer = null
  }
  // 先关再开，确保 CSS 动画从头重放（连续点击场景卡片时也能每次脉冲）
  isFlashHint.value = false
  nextTick(() => {
    isFlashHint.value = true
    flashHintTimer = setTimeout(() => {
      isFlashHint.value = false
      flashHintTimer = null
    }, 1500)
  })
}

watch(() => props.visible, (isVisible) => {
  if (isVisible) {
    nextTick(focusInput)
  }
}, { immediate: true })

watch(
  () => quoteSnippets.value.length,
  (len, prevLen) => {
    if (len > (prevLen ?? 0)) {
      nextTick(focusInput)
    }
  }
)

watch(mentionSelectedIndex, (newIndex) => {
  nextTick(() => {
    if (!mentionListEl.value) return
    const selectedItem = mentionListEl.value.querySelector<HTMLElement>(`.mention-item[data-index="${newIndex}"]`)
    selectedItem?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    updateMentionListOverflow()
  })
})

watch(showMentionMenu, async (open) => {
  if (!open) {
    unbindMentionMenuReposition()
    mentionListCanScrollUp.value = false
    mentionListCanScrollDown.value = false
    mentionMenuStyle.value = { visibility: 'hidden' }
    return
  }
  await nextTick()
  updateMentionMenuPosition()
  bindMentionMenuReposition()
  if (skillMenuStandalone.value) {
    await nextTick()
    skillMenuSearchEl.value?.focus()
  }
})

// @ 菜单开着时点星标：菜单没有收起再打开，只是换成了技能面板，搜索框也要接过焦点
watch(skillMenuStandalone, async (on) => {
  if (!on) return
  await nextTick()
  skillMenuSearchEl.value?.focus()
})

watch(
  // 技能胶囊那一排出现 / 消失会改变输入框高度，开着的列表要跟着挪
  [mentionSuggestions, mentionMenuType, isMentionLoading, hasActiveSkillChips],
  () => {
    if (!showMentionMenu.value) return
    nextTick(() => {
      updateMentionMenuPosition()
      updateMentionListOverflow()
    })
  }
)

onBeforeUnmount(unbindMentionMenuReposition)

const setMentionSelectedIndex = (index: number) => {
  mentionSelectedIndex.value = index
}

const handleInputChange = ({ text, cursor }: { text: string; cursor: number }) => {
  if (!parseLeadingSlash(text.trimStart())) {
    detectTrigger(text, cursor)
  }
}

const handleInputBlur = () => {
  setTimeout(() => {
    const active = document.activeElement
    if (mentionMenuEl.value?.contains(active)) return
    closeMentionMenu()
  }, 150)
}

const selectSuggestion = (suggestion: typeof mentionSuggestions.value[0]) => {
  // 技能列表是多选：点一个不收起，接着选下一个
  const keepOpen = skillMenuStandalone.value
  doSelectSuggestion(suggestion)
  if (!keepOpen) nextTick(focusInput)
}

const handleInputKeyDown = (event: KeyboardEvent) => {
  if (slashHintVisible.value && !showMentionMenu.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      slashSelectedIndex.value = Math.min(slashMatches.value.length - 1, slashSelectedIndex.value + 1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      slashSelectedIndex.value = Math.max(0, slashSelectedIndex.value - 1)
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      const selected = slashMatches.value[slashSelectedIndex.value]
      if (selected) completeSlash(selected)
      return
    }
    if (!isComposing.value && composerChord(event) === 'queue') {
      event.preventDefault()
      void handleSend({ enqueue: props.isAgentRunning && !isEditingFollowUp.value })
      return
    }
    if (!isComposing.value && composerChord(event) === 'send') {
      event.preventDefault()
      const selected = slashMatches.value[slashSelectedIndex.value]
      if (!selected) return
      if (resolveExactSlash(inputText.value.trim())) {
        void handleSend()
        return
      }
      completeSlash(selected)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !isComposing.value) {
      event.preventDefault()
      const selected = slashMatches.value[slashSelectedIndex.value]
      if (selected) completeSlash(selected)
      return
    }
  }

  if (showMentionMenu.value) {
    if (event.key === 'Escape' && skillMenuStandalone.value) {
      event.preventDefault()
      closeMentionMenuAndFocusInput()
      return
    }
    const handled = handleMentionKeyDown(event)
    if (handled) return
  }

  if (event.key === 'Escape' && isEditingFollowUp.value) {
    event.preventDefault()
    handleCancelEditClick()
    return
  }

  if (isComposing.value) return

  // 编辑排队消息：发送和排队都是保存回原位
  if (isEditingFollowUp.value) {
    if (composerChord(event)) {
      event.preventDefault()
      void handleSend()
    }
    return
  }

  const chord = composerChord(event)
  if (chord === 'queue') {
    event.preventDefault()
    void handleSend({ enqueue: props.isAgentRunning })
    return
  }

  if (chord === 'send') {
    event.preventDefault()
    void handleSend()
  }
}

const handleSend = async (opts?: { enqueue?: boolean }) => {
  if (isComposing.value) return
  // 压缩是一轮活，输入框不能锁死。压缩接不了补充，发出去的先排上，压完再走。
  if (isCompacting.value) opts = { enqueue: true }
  if (props.isAttaching) {
    toast.warning(t('ai.parsingPleaseWait'))
    return
  }
  closeMentionMenu()

  const rawInput = serializeChipText(inputText.value).trim()
  const exactSlash = !isEditingFollowUp.value ? resolveExactSlash(rawInput) : null
  if (exactSlash?.def.id === 'goal') {
    const parsed = parseGoalHint(exactSlash.hint)
    if (props.onGoalSlash) {
      inputText.value = ''
      void pickRandomPlaceholder()
      props.clearTabError()
      await props.onGoalSlash(exactSlash.hint)
      return
    }
    if (parsed.kind === 'set') {
      inputText.value = ''
      void pickRandomPlaceholder()
      props.clearTabError()
      await props.submitMessage(formatSlashInvocation(exactSlash.def, exactSlash.hint), { armGoal: true })
      return
    }
    toast.info(parsed.kind === 'status' ? t('goal.noneHint') : t('goal.onlyTask'))
    return
  }
  if (exactSlash) {
    const commandText = formatSlashInvocation(exactSlash.def, exactSlash.hint)
    if (opts?.enqueue) {
      inputText.value = ''
      void pickRandomPlaceholder()
      props.clearTabError()
      await props.submitMessage(commandText, { enqueue: true })
      return
    }
    if (props.isAgentRunning) {
      toast.warning(t('ai.slashCompactRunning', { shortcut: queueShortcut.value }))
      return
    }
    await runSlashCommand(exactSlash.def, exactSlash.hint)
    return
  }
  if (!isEditingFollowUp.value && slashHintVisible.value) {
    const selected = slashMatches.value[slashSelectedIndex.value]
    if (selected) {
      completeSlash(selected)
      return
    }
  }

  const quotesSnapshot = [...quoteStore.getSnippets(props.currentTabId)]
  // 编辑排队不吃选区作用域——保存时沿用入队快照
  const workbenchContext = isEditingFollowUp.value
    ? undefined
    : props.consumeWorkbenchContext?.()
  const hasSelectionScope = Boolean(workbenchContext?.selectionScope?.excerpt?.trim())
  const hasDocs = props.uploadedDocs.length > 0
  const hasComposerPayload =
    !!inputText.value.trim() ||
    props.hasImages ||
    hasDocs ||
    quotesSnapshot.length > 0 ||
    hasSelectionScope

  if (
    !opts?.enqueue &&
    !isEditingFollowUp.value &&
    !hasComposerPayload &&
    props.canSendEmpty &&
    props.isAgentRunning
  ) {
    props.clearTabError()
    await props.submitEmptyMessage()
    return
  }

  if (!isEditingFollowUp.value && !hasComposerPayload) {
    return
  }

  // 编辑排队且内容清空：仍提交，由上层从队列删掉
  if (
    isEditingFollowUp.value &&
    !inputText.value.trim() &&
    !props.hasImages &&
    !hasDocs &&
    quotesSnapshot.length === 0 &&
    !hasSelectionScope
  ) {
    inputText.value = ''
    void pickRandomPlaceholder()
    props.clearTabError()
    quoteStore.clearSnippets(props.currentTabId)
    await props.submitMessage('', {})
    return
  }

  if (!opts?.enqueue && !isEditingFollowUp.value) {
    const editor = mentionInputEl.value?.getDom()
    const images = composerRootEl.value?.querySelector<HTMLElement>('.image-preview-strip')
    props.beforeSendTransition?.([images, editor].filter((el): el is HTMLElement => !!el))
  }

  inputText.value = ''
  void pickRandomPlaceholder()
  props.clearTabError()

  await new Promise(resolve => setTimeout(resolve, 0))

  const { contextParts } = await expandMentions(rawInput)
  let mergedUser =
    contextParts.length > 0 ? `${rawInput}\n\n${contextParts.join('\n\n')}` : rawInput

  // 仅有选区作用域、用户未打字：气泡用短提示；摘录正文走 workbenchContext
  if (!mergedUser.trim() && hasSelectionScope && quotesSnapshot.length === 0) {
    mergedUser = t('ai.selectionScopeOnlyPrompt')
  } else if (!mergedUser.trim() && quotesSnapshot.length > 0) {
    mergedUser = t('ai.quoteOnlyPrompt')
  } else if (!mergedUser.trim() && hasDocs) {
    // 只发了文件：发出去的就是这些文件本身，不替用户补一句话（气泡里嵌成文件胶囊，标题显示文件名）
    mergedUser = props.uploadedDocs.map(attachmentMarker).join(' ')
  }

  // 显式引用胶囊仍附正文（终端等）；选区作用域不再拼进可见字符串
  const appendix = formatQuotesAppendix(quotesSnapshot)
  const finalMessage = appendix ? `${mergedUser}\n\n${appendix}` : mergedUser

  clearMentions()
  quoteStore.clearSnippets(props.currentTabId)

  await new Promise(resolve => setTimeout(resolve, 0))
  await props.submitMessage(finalMessage, {
    ...(workbenchContext ? { workbenchContext } : {}),
    ...(opts?.enqueue ? { enqueue: true } : {})
  })
}

const slots = useSlots()
const isTwoRow = computed(() => !props.overlay && !!slots['footer-left'])

// 加号换了位置（单行 ↔ 两行）或整个收起（overlay）时，菜单原来挂着的那颗按钮没了，先收起来
watch([isTwoRow, () => props.overlay], closeAddMenu)

function formatLiveTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.?0+$/, '')}k`
  return n.toLocaleString()
}

const displayedConsumed = ref(0)
let consumedAnimRaf = 0

watch(
  () => props.contextStats.consumedTokens ?? 0,
  (target) => {
    const start = displayedConsumed.value
    if (target <= start) {
      cancelAnimationFrame(consumedAnimRaf)
      displayedConsumed.value = target
      return
    }
    const delta = target - start
    const dur = Math.min(400, Math.max(120, delta * 0.35))
    const t0 = performance.now()
    cancelAnimationFrame(consumedAnimRaf)
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / dur)
      const eased = 1 - (1 - p) ** 2
      displayedConsumed.value = Math.round(start + delta * eased)
      if (p < 1) consumedAnimRaf = requestAnimationFrame(tick)
    }
    consumedAnimRaf = requestAnimationFrame(tick)
  },
  { immediate: true }
)

interface ConsumedTokenLine {
  label: string
  value: string
  note?: string
  color: string
}

interface ConsumedBreakdown {
  totalText: string
  bar: { key: string; tokens: number; color: string }[]
  input: ConsumedTokenLine
  cache?: ConsumedTokenLine
  miss?: ConsumedTokenLine
  output: ConsumedTokenLine
  rate?: { label: string; value: string }
}

const USAGE_COLOR_INPUT = '#60a5fa'
const USAGE_COLOR_CACHE = '#2dd4bf'
const USAGE_COLOR_MISS = '#94a3b8'
const USAGE_COLOR_OUTPUT = '#f472b6'

const consumedTokenLabel = computed(() => {
  if (!configStore.showSessionTokenUsage) return ''
  if (displayedConsumed.value <= 0) return ''
  return formatLiveTokens(displayedConsumed.value)
})

const { rateKind: outputRateKind, rateText: outputRateText } = useOutputTokenRate(
  () => props.contextStats.consumedCompletionTokens ?? 0,
  () => props.isAgentRunning,
  () => props.sessionId || props.currentTabId,
  () => props.sessionStartedAt,
  () => props.sessionEndedAt,
)

function usageShare(part: number, whole: number): string | undefined {
  if (whole <= 0) return undefined
  return t('ai.sessionConsumedCacheShare', { pct: Math.round((part / whole) * 100) })
}

const consumedBreakdown = computed((): ConsumedBreakdown | null => {
  const stats = props.contextStats
  if (!stats.consumedTokens || stats.consumedTokens <= 0) return null
  const promptN = stats.consumedPromptTokens ?? 0
  const completionN = stats.consumedCompletionTokens ?? 0
  const hit = stats.consumedCacheHitTokens
  const splitCache = hit !== undefined && promptN > 0 && hit <= promptN
  const missN = splitCache ? promptN - hit : 0
  const bar: ConsumedBreakdown['bar'] = []
  if (splitCache) {
    if (hit > 0) bar.push({ key: 'cache', tokens: hit, color: USAGE_COLOR_CACHE })
    if (missN > 0) bar.push({ key: 'miss', tokens: missN, color: USAGE_COLOR_MISS })
  } else if (promptN > 0) {
    bar.push({ key: 'input', tokens: promptN, color: USAGE_COLOR_INPUT })
  }
  if (completionN > 0) bar.push({ key: 'output', tokens: completionN, color: USAGE_COLOR_OUTPUT })

  const breakdown: ConsumedBreakdown = {
    totalText: `${t('ai.sessionConsumedTotal')} ${(promptN + completionN).toLocaleString()}`,
    bar,
    input: {
      label: t('ai.sessionConsumedIn'),
      value: promptN.toLocaleString(),
      color: USAGE_COLOR_INPUT,
    },
    output: {
      label: t('ai.sessionConsumedOut'),
      value: completionN.toLocaleString(),
      color: USAGE_COLOR_OUTPUT,
    },
  }
  if (splitCache) {
    breakdown.cache = {
      label: t('ai.sessionConsumedCache'),
      value: hit.toLocaleString(),
      note: usageShare(hit, promptN),
      color: USAGE_COLOR_CACHE,
    }
    breakdown.miss = {
      label: t('ai.sessionConsumedCacheMiss'),
      value: missN.toLocaleString(),
      note: usageShare(missN, promptN),
      color: USAGE_COLOR_MISS,
    }
  }
  if (outputRateText.value) {
    breakdown.rate = {
      label: outputRateKind.value === 'avg'
        ? t('ai.sessionConsumedRateAvg')
        : t('ai.sessionConsumedRateLive'),
      value: t('ai.sessionConsumedRate', { rate: outputRateText.value }),
    }
  }
  return breakdown
})

const consumedTokenLines = computed(() => {
  const breakdown = consumedBreakdown.value
  if (!breakdown) return []
  const lines: { label: string; value: string; note?: string }[] = [breakdown.input]
  if (breakdown.cache) lines.push(breakdown.cache)
  if (breakdown.miss) lines.push(breakdown.miss)
  lines.push(breakdown.output)
  if (breakdown.rate) lines.push(breakdown.rate)
  return lines
})

const consumedTokenTitle = computed(() =>
  consumedTokenLines.value
    .map(line => [line.label, line.value, line.note].filter(Boolean).join(' '))
    .join(' · ')
)

const contextUsageTitle = computed(() => {
  const stats = props.contextStats
  if (stats.tokenEstimate <= 0) return ''
  const model = stats.effectiveModel ? `${stats.effectiveModel} · ` : ''
  const cache = stats.cacheHitRate !== undefined ? ` · ${t('ai.sessionConsumedCache')} ${stats.cacheHitRate}%` : ''
  return `${model}${t('ai.context')}: ${stats.tokenEstimate.toLocaleString()} / ${(stats.maxTokens / 1000).toFixed(0)}K (${stats.percentage}%)${cache}`
})
const usageTokenTitle = computed(() => [contextUsageTitle.value, consumedTokenTitle.value].filter(Boolean).join(' · '))

const contextWaterOffset = computed(() => {
  const raw = props.contextStats.percentage
  const percentage = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0
  // 极值时让波峰/波谷也完全离开边界，保持真正的空/满。
  return percentage === 0 ? 108 : percentage === 100 ? -8 : 100 - percentage
})

watch([consumedTokenLabel, () => props.visible, () => props.overlay, isTwoRow], () => {
  if (!consumedTokenLabel.value || props.visible === false || props.overlay || !isTwoRow.value) closeContextTip()
})

watch(() => props.contextStats, () => {
  if (showContextTip.value) void nextTick(updateContextTipPosition)
}, { deep: true })

onBeforeUnmount(() => {
  cancelAnimationFrame(consumedAnimRaf)
})

/** 面板快捷指令当场发送：不改输入框里已有的字，选区仍走 consumeWorkbenchContext */
const submitPrepared = async (text: string) => {
  const trimmed = text.trim()
  if (!trimmed) return
  if (props.isAttaching) {
    toast.warning(t('ai.parsingPleaseWait'))
    return
  }
  closeMentionMenu()
  const workbenchContext = isEditingFollowUp.value
    ? undefined
    : props.consumeWorkbenchContext?.()
  await props.submitMessage(trimmed, {
    ...(workbenchContext ? { workbenchContext } : {}),
    ...(props.isAgentRunning && !isEditingFollowUp.value ? { enqueue: true } : {})
  })
}

defineExpose({
  focusInput,
  appendText,
  setText,
  clearText,
  flashHint,
  getText: () => inputText.value,
  restoreMarkers,
  refreshPlaceholder: () => { void pickRandomPlaceholder() },
  submitPrepared,
})

const handleSendClick = (event: MouseEvent) => {
  event.preventDefault()
  void handleSend()
}
</script>

<template>
  <div
    ref="composerRootEl"
    class="composer-root"
    :style="skillChipsRowVars"
    @drop.capture="onComposerDropCapture"
    :class="{
      'composer-root-embedded': embedded,
      'composer-root-chips-in-gap': embedded && !overlay && hasActiveSkillChips,
      'composer-root-embedded-filled': embedded && hasComposerAttachments,
      'composer-root-overlay': overlay,
      'composer-root-overlay-filled': overlay && hasComposerAttachments
    }"
  >
  <div
    v-if="followUpItems.length > 0"
    class="follow-up-queue"
    @dragleave="handleFollowUpQueueDragLeave"
  >
    <div class="follow-up-queue-header">
      {{ t(followUpQueuePaused ? 'ai.followUpQueueHeaderPaused' : 'ai.followUpQueueHeader', { count: followUpItems.length }) }}
    </div>
    <div
      v-for="(item, index) in followUpItems"
      :key="item.id"
      class="follow-up-row"
      :class="{
        'follow-up-row-editing': item.editing,
        'follow-up-row-drag-over': followUpDragOverIndex === index && followUpDragIndex !== index,
        'follow-up-row-dragging': followUpDragIndex === index,
      }"
      @dragover="handleFollowUpDragOver(index, $event)"
      @drop="handleFollowUpDrop(index, $event)"
      @dragend="handleFollowUpDragEnd"
    >
      <span
        v-if="!item.editing"
        class="follow-up-row-grip"
        draggable="true"
        :title="t('ai.followUpQueueReorder')"
        @dragstart="handleFollowUpDragStart(index, $event)"
      >
        <GripVertical :size="12" />
      </span>
      <span v-else class="follow-up-row-grip follow-up-row-grip-disabled">
        <GripVertical :size="12" />
      </span>
      <span
        v-if="item.editing"
        class="follow-up-row-text follow-up-row-text-editing"
      >{{ t('ai.followUpQueueEditing') }}</span>
      <div v-else class="follow-up-row-body">
        <span class="follow-up-row-text" :title="withFileNames(item.message)">{{ withFileNames(item.message) }}</span>
        <span
          v-if="item.failed"
          class="follow-up-row-failed"
          :title="item.failed.reason"
        >{{ t('ai.followUpQueueFailed', { reason: item.failed.reason }) }}</span>
      </div>
      <div v-if="!item.editing" class="follow-up-row-actions">
        <button
          v-if="item.failed"
          type="button"
          class="follow-up-row-icon-btn"
          :title="t('ai.followUpQueueRetry')"
          @click="retryFollowUp?.(item.id)"
        >
          <RotateCcw :size="12" />
        </button>
        <button
          type="button"
          class="follow-up-row-icon-btn"
          :title="t('ai.followUpQueueEdit')"
          @click="beginEditFollowUp?.(item.id)"
        >
          <Pencil :size="12" />
        </button>
        <button
          type="button"
          class="follow-up-row-icon-btn"
          :title="t('ai.followUpQueueInsert')"
          @click="insertFollowUp?.(item.id)"
        >
          <CornerDownLeft :size="12" />
        </button>
        <button
          type="button"
          class="follow-up-row-remove"
          :title="t('ai.followUpQueueRemove')"
          @click="removeFollowUp?.(item.id)"
        >
          <X :size="12" />
        </button>
      </div>
    </div>
  </div>

  <div v-if="quoteSnippets.length > 0" class="composer-quote-snips">
    <div class="composer-quote-snips-header">
      <span class="composer-quote-snips-title">{{ t('ai.quoteSnippetsSection') }}</span>
    </div>
    <div class="composer-quote-snips-list">
      <div v-for="s in quoteSnippets" :key="s.id" class="composer-quote-chip" :title="snippetChipSummary(s)">
        <span class="composer-quote-chip-label">{{ snippetChipSummary(s) }}</span>
        <button type="button" class="composer-quote-chip-remove" @click="removeQuoteSnippet(s.id)" :title="t('ai.quoteSnippetRemove')">
          <X :size="12" />
        </button>
      </div>
    </div>
  </div>

  <div
    v-if="isEditingFollowUp"
    class="follow-up-edit-banner"
  >
    <span class="follow-up-edit-banner-text">{{ t('ai.followUpEditBanner') }}</span>
    <button
      type="button"
      class="follow-up-edit-banner-cancel"
      @click="handleCancelEditClick"
    >
      {{ t('ai.followUpEditCancel') }}
    </button>
  </div>

  <div
    v-if="slashHintVisible"
    class="slash-hint"
    role="listbox"
    :aria-label="t('ai.slashHintKey', { shortcut: decorateShortcut(sendShortcut, t('ai.hintSlashSend')) })"
  >
    <button
      v-for="(cmd, index) in slashMatches"
      :key="cmd.id"
      type="button"
      class="slash-hint-item"
      :class="{ active: index === slashSelectedIndex }"
      role="option"
      :aria-selected="index === slashSelectedIndex"
      @mousedown.prevent="completeSlash(cmd)"
      @mouseenter="slashSelectedIndex = index"
    >
      <span class="slash-hint-name">/{{ primarySlashName(cmd) }}</span>
      <span class="slash-hint-desc">{{ t(cmd.id === 'goal' ? 'slash.goalDesc' : 'ai.slashCompactDesc') }}</span>
      <span class="slash-hint-key">{{ t('ai.slashHintKey', { shortcut: decorateShortcut(sendShortcut, t('ai.hintSlashSend')) }) }}</span>
    </button>
  </div>

  <div class="ai-input" :class="{ 'ai-input-embedded': embedded, 'ai-input-overlay': overlay, 'ai-input-editing-follow-up': isEditingFollowUp }">
    <slot name="goal" />
    <Teleport to="body">
      <div
        v-if="showContextTip && consumedTokenLabel"
        ref="contextTipEl"
        class="context-mini-tip is-detail session-usage-tip"
        role="tooltip"
        :id="`session-usage-${currentTabId}`"
        @keydown.esc.stop="closeContextTip"
        :style="contextTipStyle"
        @mouseenter="keepContextTip"
        @mouseleave="scheduleCloseContextTip"
        @mousedown.stop
      >
        <section v-if="contextStats.tokenEstimate > 0" class="context-usage-section">
          <div class="ctx-usage-simple">
            <span class="ctx-usage-simple-line">
              {{ contextUsageTitle }}
            </span>
          </div>
          <div v-if="topLevelComposition.length > 0" class="ctx-usage-detail">
            <div class="ctx-usage-segments">
              <div
                v-for="node in topLevelComposition"
                :key="node.id"
                class="ctx-usage-seg"
                :style="{ flexGrow: Math.max(node.chars, 1), flexBasis: '0px', background: compositionColor(node.id) }"
                :title="compositionLabel(node.id)"
              ></div>
            </div>
            <ul class="ctx-usage-list">
              <li v-for="node in topLevelComposition" :key="node.id" class="ctx-usage-item">
                <div class="ctx-usage-row">
                  <span class="ctx-usage-swatch" :style="{ background: compositionColor(node.id) }"></span>
                  <span class="ctx-usage-name">{{ compositionLabel(node.id) }}</span>
                  <span class="ctx-usage-pct-col">{{ formatCompositionPercent(node.chars) }}</span>
                </div>
                <ul v-if="node.children?.length" class="ctx-usage-children">
                  <li v-for="child in node.children" :key="child.id" class="ctx-usage-row child">
                    <span class="ctx-usage-swatch" :style="{ background: compositionColor(child.id) }"></span>
                    <span class="ctx-usage-name">{{ compositionLabel(child.id) }}</span>
                    <span class="ctx-usage-pct-col">{{ formatCompositionPercent(child.chars) }}</span>
                  </li>
                </ul>
              </li>
            </ul>
          </div>
        </section>
        <section v-if="consumedBreakdown" class="session-token-tip" :class="{ 'has-context': contextStats.tokenEstimate > 0 }">
          <div class="ctx-usage-simple">
            <span class="ctx-usage-simple-line">{{ consumedBreakdown.totalText }}</span>
          </div>
          <div v-if="consumedBreakdown.bar.length" class="ctx-usage-segments">
            <div
              v-for="part in consumedBreakdown.bar"
              :key="part.key"
              class="ctx-usage-seg"
              :style="{ flexGrow: part.tokens, flexBasis: '0px', background: part.color }"
            ></div>
          </div>
          <ul class="ctx-usage-list">
            <li class="ctx-usage-item">
              <div class="ctx-usage-row">
                <span
                  class="ctx-usage-swatch"
                  :class="{ 'session-token-swatch-group': !!consumedBreakdown.cache }"
                  :style="consumedBreakdown.cache ? undefined : { background: consumedBreakdown.input.color }"
                ></span>
                <span class="ctx-usage-name">{{ consumedBreakdown.input.label }}</span>
                <span class="ctx-usage-pct-col">{{ consumedBreakdown.input.value }}</span>
                <span class="session-token-share"></span>
              </div>
              <ul v-if="consumedBreakdown.cache" class="ctx-usage-children">
                <li class="ctx-usage-row child">
                  <span class="ctx-usage-swatch" :style="{ background: consumedBreakdown.cache.color }"></span>
                  <span class="ctx-usage-name">{{ consumedBreakdown.cache.label }}</span>
                  <span class="ctx-usage-pct-col">{{ consumedBreakdown.cache.value }}</span>
                  <span class="session-token-share">{{ consumedBreakdown.cache.note }}</span>
                </li>
                <li v-if="consumedBreakdown.miss" class="ctx-usage-row child">
                  <span class="ctx-usage-swatch" :style="{ background: consumedBreakdown.miss.color }"></span>
                  <span class="ctx-usage-name">{{ consumedBreakdown.miss.label }}</span>
                  <span class="ctx-usage-pct-col">{{ consumedBreakdown.miss.value }}</span>
                  <span class="session-token-share">{{ consumedBreakdown.miss.note }}</span>
                </li>
              </ul>
            </li>
            <li class="ctx-usage-item">
              <div class="ctx-usage-row">
                <span class="ctx-usage-swatch" :style="{ background: consumedBreakdown.output.color }"></span>
                <span class="ctx-usage-name">{{ consumedBreakdown.output.label }}</span>
                <span class="ctx-usage-pct-col">{{ consumedBreakdown.output.value }}</span>
                <span class="session-token-share"></span>
              </div>
            </li>
          </ul>
          <div v-if="consumedBreakdown.rate" class="session-token-rate">
            <span>{{ consumedBreakdown.rate.label }}</span>
            <span>{{ consumedBreakdown.rate.value }}</span>
          </div>
        </section>
      </div>
    </Teleport>

    <div v-if="pendingImages.length > 0" class="image-preview-strip">
      <div
        v-for="img in pendingImages"
        :key="img.id"
        class="image-preview-item"
        :class="{ 'is-path-only': img.pathOnly || !img.dataUrl }"
      >
        <div v-if="img.pathOnly || !img.dataUrl" class="image-path-only" :title="img.name">
          <span class="image-path-only-name">{{ img.name }}</span>
          <span v-if="img.size" class="image-path-only-size">{{ formatFileSize(img.size) }}</span>
        </div>
        <img v-else :src="img.dataUrl" :alt="img.name" class="image-thumbnail" @click="openImagePreview(img.dataUrl)" />
        <button class="image-remove-btn" @click="removeImage(img.id)" :title="t('ai.removeImage')">
          <X :size="12" />
        </button>
      </div>
    </div>

    <div
      ref="inputContainerEl"
      class="input-container"
      :class="{
        'flash-hint': isFlashHint,
        'input-container-two-row': isTwoRow,
        'has-skill-chips': hasActiveSkillChips
      }"
      @mousedown="onComposerSurfaceMouseDown"
    >
      <div
        v-if="!overlay && hasActiveSkillChips"
        class="composer-skill-chips"
        :class="{ 'is-dragging': skillChipsDragging, 'is-empowering': justAddedSkillIds.length > 0 }"
        :aria-label="t('ai.conversationSkills')"
      >
        <button
          type="button"
          class="composer-skill-chips-mark"
          :class="{ 'is-open': skillMenuStandalone }"
          :aria-label="t('ai.conversationSkillAdd')"
          :title="t('ai.conversationSkillAdd')"
          @mousedown.prevent
          @click="openSkillPicker"
        >
          <Sparkles :size="12" :stroke-width="1.75" />
        </button>
        <div
          class="composer-skill-chips-track"
          :class="{
            'can-scroll-left': skillChipsCanScrollLeft,
            'can-scroll-right': skillChipsCanScrollRight
          }"
        >
          <div
            ref="skillChipsScrollerEl"
            class="composer-skill-chips-scroller"
            @scroll="onSkillChipsScroll"
            @pointerdown="onSkillChipsPointerDown"
            @pointermove="onSkillChipsPointerMove"
            @pointerup="endSkillChipsDrag"
            @pointercancel="endSkillChipsDrag"
            @click.capture="onSkillChipsClickCapture"
          >
            <div
              v-for="s in skillChips"
              :key="s.id"
              class="composer-skill-chip"
              :class="{
                'is-new': justAddedSkillIds.includes(s.id),
                'is-unavailable': s.unavailable,
                'is-locked': !conversationSkills.canRemove(props.currentTabId, s)
              }"
              :style="skillChipInsertStyle(s.id)"
              :data-skill-id="s.id"
              @mouseenter="onSkillChipHover($event, s)"
              @mouseleave="hideSkillChipTip"
            >
              <button
                v-if="conversationSkills.canRemove(props.currentTabId, s)"
                type="button"
                class="composer-skill-chip-remove"
                @click="removeSkillChip(s.id)"
                :title="t('ai.conversationSkillRemove')"
              >
                <X :size="11" />
              </button>
              <span class="composer-skill-chip-label">{{ s.name }}</span>
            </div>
          </div>
        </div>
      </div>
      <button
        v-if="!overlay && !isTwoRow"
        ref="addBtnEl"
        type="button"
        class="upload-btn"
        :class="{ 'is-open': addMenuOpen }"
        :disabled="isAttaching"
        :title="t('ai.addMenu')"
        :aria-label="t('ai.addMenu')"
        aria-haspopup="menu"
        :aria-expanded="addMenuOpen"
        @mousedown.prevent
        @click="onAddButtonClick"
      >
        <span v-if="isAttaching" class="upload-spinner"></span>
        <Plus v-else :size="18" />
      </button>

      <div class="input-textarea-wrap">
        <ComposerEditor
          ref="mentionInputEl"
          v-model="inputText"
          :placeholder="composerPlaceholder"
          :highlight="slashHighlightRange"
          @input="handleInputChange"
          @keydown="handleInputKeyDown"
          @paste="handlePaste"
          @compositionstart="isComposing = true"
          @compositionend="isComposing = false"
          @blur="handleInputBlur"
          @chips="onComposerChips"
        >
          <template #chip="{ chipKey }">
            <ComposerFileChip
              :view="chipView(chipKey)"
              :status-label="chipStatusLabel(chipView(chipKey))"
              :tip="chipTip(chipView(chipKey))"
              :remove-title="t('ai.removeDoc')"
              @remove="removeComposerChip(chipKey)"
              @open="openComposerChip(chipKey)"
              @contextmenu="openComposerChipMenu(chipKey, $event)"
            />
          </template>
        </ComposerEditor>
      </div>

      <Teleport to="body">
      <div
        v-if="showMentionMenu"
        ref="mentionMenuEl"
        class="mention-menu"
        :class="{ 'place-below': mentionMenuBelow, 'is-skill-picker': skillMenuStandalone }"
        :style="mentionMenuStyle"
        @mousedown="onSkillPickerMouseDown"
      >
        <div v-if="mentionMenuType === null" class="mention-menu-header">
          {{ t('mentions.selectCommand') }}
        </div>
        <!-- 技能面板的搜索栏：没有表单式的框，前面一个放大镜，右边写开了几个 -->
        <div v-else-if="skillMenuStandalone" class="skill-picker-search">
          <Search :size="15" class="skill-picker-search-icon" aria-hidden="true" />
          <input
            ref="skillMenuSearchEl"
            class="mention-skill-search"
            :value="mentionSearchQuery"
            :placeholder="t('mentions.searchSkills')"
            @input="onStandaloneSkillSearch"
            @keydown="handleSkillSearchKeyDown"
            @focus="skillKeyboardNav = false"
            @blur="handleInputBlur"
          />
          <span v-if="mentionSuggestions.length > 0" class="skill-picker-count">
            {{ t('mentions.skillOn') }} <b>{{ skillOnCount }}</b> · {{ t('mentions.skillTotal', { n: mentionSuggestions.length }) }}
          </span>
        </div>
        <div v-else class="mention-menu-header">
          <span v-if="mentionMenuType === 'file'">📄 {{ t('mentions.file') }}</span>
          <span v-else-if="mentionMenuType === 'docs'">📚 {{ t('mentions.docs') }}</span>
          <span v-else-if="mentionMenuType === 'skill'">✨ {{ t('mentions.skill') }}</span>
          <span v-if="mentionCurrentDir" class="mention-path" :title="mentionCurrentDir">{{ mentionCurrentDir }}</span>
        </div>

        <div v-if="showMentionSpinner" class="mention-loading">
          <span class="mention-spinner"></span>
          {{ t('common.loading') }}
        </div>
        <div v-else-if="mentionSuggestions.length === 0" class="mention-empty">
          {{ t('mentions.noResults') }}
        </div>
        <div
          v-else
          class="mention-list-wrap"
          :class="{
            'can-scroll-up': mentionListCanScrollUp,
            'can-scroll-down': mentionListCanScrollDown
          }"
        >
          <!-- 技能面板：分组的标签，宽度随名字，名字完整；开着的是蓝色带勾的 -->
          <div
            v-if="skillMenuStandalone"
            ref="mentionListEl"
            class="mention-list skill-picker-body"
            role="listbox"
            aria-multiselectable="true"
            tabindex="0"
            @keydown="handleSkillListKeyDown"
            @blur="handleInputBlur"
            @scroll="updateMentionListOverflow"
          >
            <section
              v-for="group in skillGroups"
              :key="group.key"
              class="skill-group"
              role="group"
              :aria-label="group.title"
            >
              <div class="skill-group-head" aria-hidden="true">
                {{ group.title }}<span class="skill-group-count">{{ group.items.length }}</span><span class="skill-group-rule"></span>
              </div>
              <div class="skill-cloud">
                <div
                  v-for="{ suggestion, index } in group.items"
                  :key="suggestion.id"
                  class="mention-item skill-pill"
                  :class="{
                    active: index === mentionSelectedIndex,
                    'is-on': isSkillOn(suggestion.id),
                    'is-kb': skillKeyboardNav && index === mentionSelectedIndex
                  }"
                  :data-index="index"
                  role="option"
                  :aria-selected="isSkillOn(suggestion.id)"
                  @mousedown.prevent="$event.button === 0 && selectSuggestion(suggestion)"
                  @mousemove="onSkillTilePointer($event, index)"
                >
                  <span class="mention-label">{{ suggestion.label }}</span>
                  <!-- 勾挂在角上、不占宽度：开 / 摘时标签不变宽，不挤动同一行的其他标签 -->
                  <span v-if="isSkillOn(suggestion.id)" class="skill-pill-badge" aria-hidden="true">
                    <Check :size="9" :stroke-width="4" />
                  </span>
                </div>
              </div>
            </section>
          </div>
          <div v-else ref="mentionListEl" class="mention-list" @scroll="updateMentionListOverflow">
            <div
              v-for="(suggestion, index) in mentionSuggestions"
              :key="suggestion.id"
              class="mention-item"
              :class="{ active: index === mentionSelectedIndex }"
              :data-index="index"
              @mousedown.prevent="selectSuggestion(suggestion)"
              @mouseenter="setMentionSelectedIndex(index)"
            >
              <span class="mention-icon">{{ suggestion.icon }}</span>
              <div class="mention-content">
                <span class="mention-label">{{ suggestion.label }}</span>
                <span v-if="suggestion.description" class="mention-desc">{{ suggestion.description }}</span>
              </div>
            </div>
            <div v-if="mentionHasMore" class="mention-more">
              {{ t('mentions.moreItems', { count: mentionTotalCount - 50 }) }}
            </div>
          </div>
        </div>
        <!-- 技能面板底部：高亮那个的全名和简介（固定两行高），右边一行淡字的按键提示 -->
        <div v-if="skillMenuStandalone" class="skill-picker-foot">
          <div class="mention-skill-detail">
            <template v-if="activeSkillSuggestion">
              <span class="mention-skill-detail-name">{{ activeSkillSuggestion.label }}</span>
              <span v-if="activeSkillSuggestion.description" class="mention-skill-detail-desc">{{ activeSkillSuggestion.description }}</span>
            </template>
          </div>
          <div class="skill-picker-keys">
            <span><kbd>↵</kbd><kbd>{{ t('mentions.skillHintSpace') }}</kbd>{{ t('mentions.skillHintToggle') }}</span>
            <span><kbd>esc</kbd>{{ t('mentions.skillHintClose') }}</span>
          </div>
        </div>
        <div v-else class="mention-hint">
          <span
            v-if="mentionMenuType !== null"
            class="mention-back-btn"
            @mousedown.prevent="mentionGoBack(); focusInput()"
          >
            ← {{ t('mentions.back') }}
          </span>
          <span class="mention-hint-keys">
            <span>↑↓</span> {{ t('mentions.navigate') }}
            <span>Tab/Enter</span> {{ t('mentions.select') }}
            <span>Esc</span> {{ t('mentions.close') }}
          </span>
        </div>
      </div>
      </Teleport>

      <ComposerAddMenu
        :open="addMenuOpen"
        :anchor="addBtnEl"
        :focus-first="addMenuByKeyboard"
        :show-screenshot="!!props.captureScreenshot"
        @close="closeAddMenu"
        @attach="onAddMenuAttach"
        @screenshot="onAddMenuScreenshot"
        @screenshot-hide-window="onAddMenuScreenshotHideWindow"
        @screenshot-settings="onAddMenuScreenshotSettings"
        @skill="onAddMenuSkill"
      />

      <!-- 两行模式底栏 -->
      <div v-if="isTwoRow" class="input-bottom-bar">
        <div class="input-footer-left">
          <button
            ref="addBtnEl"
            type="button"
            class="upload-btn"
            :class="{ 'is-open': addMenuOpen }"
            :disabled="isAttaching"
            :title="t('ai.addMenu')"
            :aria-label="t('ai.addMenu')"
            aria-haspopup="menu"
            :aria-expanded="addMenuOpen"
            @mousedown.prevent
            @click="onAddButtonClick"
          >
            <span v-if="isAttaching" class="upload-spinner"></span>
            <Plus v-else :size="18" />
          </button>
          <slot name="footer-left" />
          <button
            v-if="consumedTokenLabel"
            ref="contextMiniEl"
            type="button"
            class="session-token-chip"
            :aria-label="usageTokenTitle"
            :aria-describedby="showContextTip ? `session-usage-${currentTabId}` : undefined"
            :aria-expanded="showContextTip"
            @mouseenter="openContextTip"
            @mouseleave="scheduleCloseContextTip"
            @focus="openContextTip"
            @blur="scheduleCloseContextTip"
            @click="openContextTip"
            @keydown.esc.stop="closeContextTip"
          >
            <svg
              v-if="contextStats.tokenEstimate > 0 && contextStats.maxTokens > 0"
              class="session-context-water"
              :class="{ warning: contextStats.percentage > 60, danger: contextStats.percentage > 85 }"
              viewBox="0 0 200 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <g class="session-water-level" :style="{ transform: `translateY(${contextWaterOffset}px)` }">
                <path class="session-wave-back" d="M0 0 Q25 -10 50 0 T100 0 T150 0 T200 0 T250 0 T300 0 T350 0 T400 0 V130 H0Z" />
                <path class="session-wave-front" d="M0 3 Q25 14 50 3 T100 3 T150 3 T200 3 T250 3 T300 3 T350 3 T400 3 V130 H0Z" />
              </g>
            </svg>
            <span class="session-token-label">{{ consumedTokenLabel }}</span>
          </button>
        </div>
        <div class="input-footer-right">
          <slot name="footer-right" />
          <button
            v-if="voiceInputEnabled && (!isLoading || isAgentRunning)"
            class="voice-btn"
            :class="{ recording: isRecording, transcribing: isTranscribing, ptt: isPushToTalk, unavailable: !audioAvailable }"
            :disabled="!audioAvailable || isTranscribing || isSpeechInitializing"
            :title="voiceButtonTitle"
            @click="handleRecordClick"
          >
            <svg
              v-if="isRecording"
              class="voice-progress-ring"
              viewBox="0 0 32 32"
              aria-hidden="true"
            >
              <rect class="voice-progress-track" x="1" y="1" width="30" height="30" rx="7" ry="7" fill="none" stroke-width="2" />
              <path
                class="voice-progress-bar"
                d="M 16 1 H 24 A 7 7 0 0 1 31 8 V 24 A 7 7 0 0 1 24 31 H 8 A 7 7 0 0 1 1 24 V 8 A 7 7 0 0 1 8 1 Z"
                pathLength="100"
                fill="none"
                stroke-width="2"
                stroke-linecap="round"
                :style="{ animationDuration: `${effectiveMaxRecordingDuration}s` }"
              />
            </svg>
            <Loader2 v-if="isTranscribing || isSpeechInitializing" :size="18" class="spin" />
            <MicOff v-else-if="isRecording || !audioAvailable" :size="18" />
            <Mic v-else :size="18" />
          </button>
          <button v-if="ttsIsSpeaking" class="tts-stop-btn" @click="ttsStop" :title="t('ai.stopTts')">
            <Volume2 :size="18" class="tts-speaking-icon" />
          </button>
          <button v-if="isLoading && !isAgentRunning && !isEditingFollowUp" class="stop-btn" @click="stopGeneration" :title="t('ai.stopGeneration')">
            <Square :size="16" fill="currentColor" />
          </button>
          <button
            v-else-if="isEditingFollowUp"
            class="send-btn send-btn-edit-follow-up"
            :disabled="isAttaching"
            :title="sendButtonTitle"
            @click="handleSendClick"
          >
            <Check :size="18" />
          </button>
          <button
            v-else-if="isAgentRunning && canSubmitMessage"
            class="send-btn send-btn-supplement"
            :disabled="isAttaching"
            :title="sendButtonTitle"
            @click="handleSendClick"
          >
            <ArrowUp :size="18" />
          </button>
          <button v-else-if="isAgentRunning && canSendEmpty" class="send-btn send-btn-default" :disabled="isAttaching" :title="t('ai.useDefault')" @click="handleSendClick">
            <Check :size="18" />
          </button>
          <button v-else-if="isAgentRunning" class="stop-btn" @click="abortAgent" :title="t('ai.stopAgent')">
            <Square :size="16" fill="currentColor" />
          </button>
          <button v-else class="send-btn send-btn-agent" :disabled="isAttaching || !canSubmitMessage" :title="sendButtonTitle" @click="handleSendClick">
            <ArrowUp :size="18" />
          </button>
        </div>
      </div>

      <!-- 单行模式右侧按钮 -->
      <template v-else>
        <slot name="inner-right" />

        <button
          v-if="!overlay && voiceInputEnabled && (!isLoading || isAgentRunning)"
          class="voice-btn"
          :class="{ recording: isRecording, transcribing: isTranscribing, ptt: isPushToTalk, unavailable: !audioAvailable }"
          :disabled="!audioAvailable || isTranscribing || isSpeechInitializing"
          :title="voiceButtonTitle"
          @click="handleRecordClick"
        >
          <svg
            v-if="isRecording"
            class="voice-progress-ring"
            viewBox="0 0 32 32"
            aria-hidden="true"
          >
            <rect class="voice-progress-track" x="1" y="1" width="30" height="30" rx="7" ry="7" fill="none" stroke-width="2" />
            <path
              class="voice-progress-bar"
              d="M 16 1 H 24 A 7 7 0 0 1 31 8 V 24 A 7 7 0 0 1 24 31 H 8 A 7 7 0 0 1 1 24 V 8 A 7 7 0 0 1 8 1 Z"
              pathLength="100"
              fill="none"
              stroke-width="2"
              stroke-linecap="round"
              :style="{ animationDuration: `${effectiveMaxRecordingDuration}s` }"
            />
          </svg>
          <Loader2 v-if="isTranscribing || isSpeechInitializing" :size="18" class="spin" />
          <MicOff v-else-if="isRecording || !audioAvailable" :size="18" />
          <Mic v-else :size="18" />
        </button>

        <button
          v-if="ttsIsSpeaking"
          class="tts-stop-btn"
          @click="ttsStop"
          :title="t('ai.stopTts')"
        >
          <Volume2 :size="18" class="tts-speaking-icon" />
        </button>

        <button
          v-if="isLoading && !isAgentRunning && !isEditingFollowUp"
          class="stop-btn"
          @click="stopGeneration"
          :title="t('ai.stopGeneration')"
        >
          <Square :size="16" fill="currentColor" />
        </button>
        <button
          v-else-if="isEditingFollowUp"
          class="send-btn send-btn-edit-follow-up"
          :disabled="isAttaching"
          :title="sendButtonTitle"
          @click="handleSendClick"
        >
          <Check :size="18" />
        </button>
        <button
          v-else-if="isAgentRunning && canSubmitMessage"
          class="send-btn send-btn-supplement"
          :disabled="isAttaching"
          :title="sendButtonTitle"
          @click="handleSendClick"
        >
          <ArrowUp :size="18" />
        </button>
        <button
          v-else-if="isAgentRunning && canSendEmpty"
          class="send-btn send-btn-default"
          :disabled="isAttaching"
          :title="t('ai.useDefault')"
          @click="handleSendClick"
        >
          <Check :size="18" />
        </button>
        <button
          v-else-if="isAgentRunning"
          class="stop-btn"
          @click="abortAgent"
          :title="t('ai.stopAgent')"
        >
          <Square :size="16" fill="currentColor" />
        </button>
        <button
          v-else
          class="send-btn send-btn-agent"
          :disabled="isAttaching || !canSubmitMessage"
          :title="sendButtonTitle"
          @click="handleSendClick"
        >
          <ArrowUp :size="18" />
        </button>
      </template>
    </div>
  </div>
  </div>
  <HoverTipOverlay :tip="skillChipHoverTip" />
  <AttachmentContextMenu
    :show="chipMenu.show"
    :x="chipMenu.x"
    :y="chipMenu.y"
    :filename="chipMenu.filename"
    :file-path="chipMenu.filePath"
    @close="closeComposerChipMenu"
  />
</template>

<style scoped>
.context-mini-tip {
  z-index: 10050;
  box-sizing: border-box;
  /* 简洁态贴合改前 tip：小字号、紧凑 padding、单行 */
  padding: 4px 8px;
  font-size: 10px;
  color: var(--text-primary);
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  white-space: nowrap;
  overflow: visible;
  pointer-events: auto;
}

.context-mini-tip.is-detail {
  padding: 8px 12px;
  font-size: 11px;
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  white-space: normal;
  overflow-x: visible;
  overflow-y: auto;
}

.ctx-usage-simple {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: max-content;
  max-width: 100%;
}

.ctx-usage-simple-line {
  font-variant-numeric: tabular-nums;
  white-space: normal;
  overflow-wrap: anywhere;
}

.ctx-usage-detail {
  width: 100%;
  margin-top: 2px;
}

.ctx-usage-segments {
  display: flex;
  height: 6px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--bg-tertiary);
  margin: 8px 0 6px;
}

.ctx-usage-seg {
  height: 100%;
  /* 非零块至少 3px；比例由 inline flex-grow=chars 决定 */
  min-width: 3px;
  flex-shrink: 1;
}

.ctx-usage-list,
.ctx-usage-children {
  list-style: none;
  margin: 0;
  padding: 0;
}

.ctx-usage-item + .ctx-usage-item {
  margin-top: 6px;
}

.ctx-usage-row {
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr) 4em;
  align-items: center;
  column-gap: 8px;
  padding: 4px 0;
}

.ctx-usage-row:not(.child) .ctx-usage-name {
  font-weight: 600;
  color: var(--text-primary);
}

/* 二级：缩进 + 弱化字重/颜色 */
.ctx-usage-row.child {
  grid-template-columns: 6px minmax(0, 1fr) 4em;
  margin-left: 16px;
  padding: 2px 0 2px 8px;
  border-left: 1px solid var(--border-color);
  column-gap: 8px;
}

.ctx-usage-row.child .ctx-usage-name {
  font-weight: 400;
  font-size: 10.5px;
  color: var(--text-secondary);
}

.ctx-usage-row.child .ctx-usage-swatch {
  width: 6px;
  height: 6px;
  opacity: 0.9;
}

.ctx-usage-row.child .ctx-usage-pct-col {
  opacity: 0.85;
}

.ctx-usage-swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  justify-self: center;
}

.ctx-usage-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ctx-usage-pct-col {
  font-variant-numeric: tabular-nums;
  font-size: 10px;
  color: var(--text-secondary);
  text-align: right;
  white-space: nowrap;
}

.ctx-usage-children {
  margin-top: 2px;
  margin-bottom: 2px;
}

.composer-quote-snips {
  padding: 8px 12px;
  background: var(--bg-tertiary);
  border-top: 1px solid var(--border-color);
}

.composer-quote-snips-header {
  margin-bottom: 6px;
}

.composer-quote-snips-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
}

.composer-quote-snips-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* 欢迎页：胶囊那一排长进输入框上方的空隙、不占版面——外边距把它的高度抵消掉，
   整页不重新居中，标题、输入框底边和下面的技能面板都停在原地 */
.composer-root-chips-in-gap {
  margin-top: calc(-1 * var(--skill-chips-row-h));
}

.composer-skill-chips {
  box-sizing: border-box;
  height: var(--skill-chips-row-h);
  --skill-fx-fill-start: color-mix(in srgb, var(--accent-decorative-primary) 22%, var(--bg-hover));
  --skill-fx-fill-peak: color-mix(in srgb, var(--accent-decorative-primary) 28%, var(--bg-hover));
  --skill-fx-edge: rgba(var(--accent-decorative-rgb), 0.85);
  --skill-fx-glow: rgba(var(--accent-decorative-rgb), 0.42);
  --skill-fx-sheen: rgba(var(--accent-decorative-rgb), 0.38);
  --skill-fx-stroke: rgba(var(--accent-decorative-rgb), 0.95);
  --skill-fx-shot: rgba(var(--accent-decorative-rgb), 0.95);
  --skill-fx-mark: rgba(var(--accent-decorative-rgb), 0.9);
  --skill-fx-mark-color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 1px 2px 7px;
}

[data-ui-theme="light"] .composer-skill-chips,
[data-ui-theme="sponsor-sakura"] .composer-skill-chips {
  --skill-fx-fill-start: color-mix(in srgb, var(--accent-primary) 36%, var(--bg-surface));
  --skill-fx-fill-peak: color-mix(in srgb, var(--accent-primary) 54%, var(--bg-surface));
  --skill-fx-edge: var(--accent-primary);
  --skill-fx-glow: rgba(var(--accent-rgb), 0.32);
  --skill-fx-sheen: rgba(255, 255, 255, 0.82);
  --skill-fx-stroke: var(--accent-primary);
  --skill-fx-shot: var(--accent-primary);
  --skill-fx-mark: rgba(var(--accent-rgb), 0.55);
  --skill-fx-mark-color: var(--accent-primary);
}

.composer-skill-chips-mark {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  padding: 2px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.composer-skill-chips-mark:hover,
.composer-skill-chips-mark.is-open {
  color: var(--text-secondary);
}

.composer-skill-chips.is-empowering .composer-skill-chips-mark {
  animation: skill-mark-emit 0.9s ease-out;
}

.composer-skill-chips.is-empowering .composer-skill-chips-mark::after {
  content: '';
  position: absolute;
  left: 10px;
  top: 50%;
  width: 22px;
  height: 2px;
  margin-top: -1px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--skill-fx-shot), transparent);
  pointer-events: none;
  animation: skill-energy-shot 0.42s ease-out both;
}

.composer-skill-chips-track {
  position: relative;
  flex: 1;
  min-width: 0;
}

.composer-skill-chips-track::before,
.composer-skill-chips-track::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 20px;
  pointer-events: none;
  z-index: 1;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.composer-skill-chips-track::before {
  left: 0;
  background: linear-gradient(to right, var(--bg-surface), transparent);
}

.composer-skill-chips-track::after {
  right: 0;
  background: linear-gradient(to left, var(--bg-surface), transparent);
}

.composer-skill-chips-track.can-scroll-left::before,
.composer-skill-chips-track.can-scroll-right::after {
  opacity: 1;
}

.composer-skill-chips-scroller {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  touch-action: pan-x;
  user-select: none;
  overscroll-behavior-x: contain;
}

.composer-skill-chips-scroller::-webkit-scrollbar {
  display: none;
}

.composer-skill-chips-track.can-scroll-left .composer-skill-chips-scroller,
.composer-skill-chips-track.can-scroll-right .composer-skill-chips-scroller {
  cursor: grab;
}

.composer-skill-chips.is-dragging .composer-skill-chips-scroller {
  cursor: grabbing;
}

.composer-skill-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 4px;
  max-width: 10.5rem;
  padding: 2px 7px 2px 5px;
  border-radius: var(--radius-sm);
  background: var(--bg-hover);
  font-size: var(--fs-meta);
  color: var(--text-secondary);
}

@property --skill-stroke {
  syntax: '<number>';
  inherits: false;
  initial-value: 0;
}

.composer-skill-chip.is-new {
  overflow: hidden;
  animation: skill-chip-insert 0.9s cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: var(--skill-insert-delay, 0ms);
}

.composer-skill-chip.is-new::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--skill-fx-sheen) 42%,
    color-mix(in srgb, var(--skill-fx-sheen) 22%, transparent) 72%,
    transparent 100%
  );
  background-size: 55% 100%;
  background-repeat: no-repeat;
  background-position: -60% 0;
  animation: skill-chip-sheen 0.7s ease-out both;
  animation-delay: calc(var(--skill-insert-delay, 0ms) + 120ms);
  pointer-events: none;
  z-index: 0;
}

.composer-skill-chip.is-new::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 1px;
  background: conic-gradient(
    from 220deg,
    var(--skill-fx-stroke) calc(var(--skill-stroke) * 1%),
    transparent 0
  );
  -webkit-mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  animation: skill-chip-stroke 0.56s ease-out both;
  animation-delay: calc(var(--skill-insert-delay, 0ms) + 160ms);
  pointer-events: none;
  z-index: 2;
}

.composer-skill-chip.is-unavailable {
  opacity: 0.5;
  color: var(--text-muted);
}

@keyframes skill-chip-insert {
  0% {
    max-width: 0;
    padding-left: 0;
    padding-right: 0;
    opacity: 0.75;
    transform: translateX(-10px);
    color: var(--text-primary);
    background: var(--skill-fx-fill-start);
    box-shadow: inset 2px 0 0 var(--skill-fx-edge);
    filter: none;
  }
  38% {
    max-width: 10.5rem;
    padding-left: 5px;
    padding-right: 7px;
    opacity: 1;
    transform: translateX(2px);
    color: var(--text-primary);
    background: var(--skill-fx-fill-peak);
    box-shadow: inset 2px 0 0 var(--skill-fx-edge);
    filter: drop-shadow(0 0 8px var(--skill-fx-glow));
  }
  52% {
    max-width: 10.5rem;
    padding-left: 5px;
    padding-right: 7px;
    transform: none;
    filter: drop-shadow(0 0 5px var(--skill-fx-glow));
  }
  100% {
    max-width: 10.5rem;
    padding-left: 5px;
    padding-right: 7px;
    opacity: 1;
    transform: none;
    color: var(--text-secondary);
    background: var(--bg-hover);
    box-shadow: none;
    filter: none;
  }
}

@keyframes skill-chip-sheen {
  0% {
    background-position: -60% 0;
    opacity: 0.95;
  }
  72% {
    background-position: 140% 0;
    opacity: 0.65;
  }
  100% {
    background-position: 140% 0;
    opacity: 0;
  }
}

@keyframes skill-chip-stroke {
  0% {
    --skill-stroke: 0;
    opacity: 1;
  }
  68% {
    --skill-stroke: 100;
    opacity: 1;
  }
  100% {
    --skill-stroke: 100;
    opacity: 0;
  }
}

@keyframes skill-mark-emit {
  0% {
    color: var(--text-muted);
    filter: none;
    transform: scale(1);
  }
  12% {
    color: var(--skill-fx-mark-color);
    filter: drop-shadow(0 0 8px var(--skill-fx-mark));
    transform: scale(1.22);
  }
  28% {
    transform: scale(1);
  }
  100% {
    color: var(--text-muted);
    filter: none;
    transform: none;
  }
}

@keyframes skill-energy-shot {
  0% {
    opacity: 0;
    transform: translateX(0) scaleX(0.35);
  }
  22% {
    opacity: 1;
    transform: translateX(6px) scaleX(1);
  }
  100% {
    opacity: 0;
    transform: translateX(34px) scaleX(0.4);
  }
}

@media (prefers-reduced-motion: reduce) {
  .composer-skill-chip.is-new,
  .composer-skill-chip.is-new::before,
  .composer-skill-chip.is-new::after,
  .composer-skill-chips.is-empowering .composer-skill-chips-mark,
  .composer-skill-chips.is-empowering .composer-skill-chips-mark::after {
    animation: none;
  }
}

.composer-skill-chip.is-locked {
  padding-left: 7px;
}

.composer-skill-chip-label {
  position: relative;
  z-index: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-skill-chip-remove {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: var(--radius-full);
}

.composer-skill-chip-remove:hover,
.composer-skill-chip-remove:focus-visible {
  color: var(--text-primary);
}

@media (hover: hover) {
  .composer-skill-chip-remove {
    opacity: 0.45;
  }

  .composer-skill-chip:hover .composer-skill-chip-remove,
  .composer-skill-chip-remove:focus-visible {
    opacity: 1;
  }
}

.composer-quote-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 5px 8px;
  border-radius: 999px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  font-size: 11px;
  color: var(--text-primary);
}

.composer-quote-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-quote-chip-remove {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  opacity: 0.7;
}

.composer-quote-chip-remove:hover {
  opacity: 1;
  background: rgba(var(--color-error-rgb), 0.12);
  color: var(--color-error);
}

.follow-up-queue {
  display: flex;
  flex-direction: column;
  padding: 8px 12px;
  background: var(--bg-tertiary);
  border-top: 1px solid var(--border-color);
  container-type: inline-size;
  container-name: follow-up-queue;
}

.follow-up-queue-header {
  margin-bottom: 4px;
  font-size: 11px;
  color: var(--text-muted);
}

.follow-up-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
  padding: 3px 6px;
  margin: 0 -6px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-primary);
}

.follow-up-row:hover {
  background: var(--bg-secondary);
}

.follow-up-row-dragging {
  opacity: 0.45;
}

.follow-up-row-drag-over {
  box-shadow: inset 0 2px 0 var(--accent-primary);
}

.follow-up-row-editing {
  color: var(--text-muted);
  font-style: italic;
}

.follow-up-row-grip {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  margin-top: 2px;
  color: var(--text-muted);
  cursor: grab;
  opacity: 0.55;
}

.follow-up-row-grip-disabled {
  cursor: default;
  opacity: 0.3;
}

.follow-up-row:active .follow-up-row-grip {
  cursor: grabbing;
}

.follow-up-row-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 没送出去的原因：一行，过长截断，完整内容在 title 里 */
.follow-up-row-failed {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--text-muted);
}

.follow-up-row-text {
  flex: 1;
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.follow-up-row-text-editing {
  -webkit-line-clamp: 1;
}

.follow-up-row-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 2px;
}

.follow-up-row-icon-btn {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  opacity: 0.75;
}

.follow-up-row-icon-btn:hover,
.follow-up-row-icon-btn:focus-visible {
  opacity: 1;
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* × 只在指到那一条时露出来，多条排队时不铺一列叉 */
.follow-up-row-remove {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.follow-up-row:hover .follow-up-row-remove,
.follow-up-row-remove:focus-visible {
  opacity: 0.7;
}

.follow-up-row-remove:hover {
  opacity: 1;
  background: rgba(var(--color-error-rgb), 0.12);
  color: var(--color-error);
}

.follow-up-edit-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  background: color-mix(in srgb, var(--accent-primary) 14%, var(--bg-tertiary));
  border-top: 1px solid color-mix(in srgb, var(--accent-primary) 35%, var(--border-color));
  font-size: 12px;
  color: var(--text-primary);
}

.follow-up-edit-banner-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.follow-up-edit-banner-cancel {
  flex-shrink: 0;
  padding: 2px 8px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.follow-up-edit-banner-cancel:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ai-input {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px 14px;
  border-top: 1px solid var(--border-color);
  background: linear-gradient(180deg, var(--bg-tertiary) 0%, var(--bg-primary) 100%);
}

/* embedded：空态仅保留内层 input-container；有附件时由 composer-root 统一外框 */
.composer-root:not(.composer-root-embedded):not(.composer-root-overlay) {
  display: contents;
}

.composer-root.composer-root-overlay {
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  margin: 0 auto;
}

.composer-root-overlay-filled {
  border: 1px solid var(--border-color);
  border-radius: 16px;
  background: var(--bg-secondary);
  box-shadow: 0 10px 36px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.composer-root-overlay-filled .composer-quote-snips,
.composer-root-overlay-filled .follow-up-queue,
.composer-root-overlay-filled .follow-up-edit-banner {
  border-top: none;
  background: transparent;
}

.ai-input.ai-input-overlay {
  padding: 0;
  gap: 6px;
  border-top: none;
  background: transparent;
}

.composer-root-overlay:not(.composer-root-overlay-filled) .input-container {
  padding: 6px 8px 6px 12px;
  box-shadow: 0 10px 36px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.04);
}

.composer-root-overlay .input-container-two-row {
  padding: 6px 8px 7px;
}

.composer-root-overlay .input-bottom-bar {
  margin-top: 2px;
}

.composer-root-overlay-filled .ai-input-overlay {
  padding: 8px;
  border-top: 1px solid var(--border-color);
}

.composer-root-overlay-filled .input-container {
  box-shadow: none;
}

.composer-root-embedded-filled {
  border: 1px solid var(--border-color);
  border-radius: 16px;
  background: var(--bg-secondary);
  overflow: hidden;
}

.composer-root-embedded-filled .composer-quote-snips,
.composer-root-embedded-filled .follow-up-queue {
  border-top: none;
  background: transparent;
  padding: 11px 11px 0;
}

/* 附件区与下方分割线之间留足间距（文档列表不要紧贴分隔线） */
.composer-root-embedded-filled .composer-quote-snips:has(~ .ai-input-embedded),
.composer-root-embedded-filled .follow-up-queue:has(~ .ai-input-embedded) {
  padding-bottom: 11px;
}

.composer-root-embedded-filled .follow-up-queue + .composer-quote-snips {
  padding-top: 8px;
}

.composer-root-embedded-filled .composer-quote-snips ~ .ai-input-embedded,
.composer-root-embedded-filled .follow-up-queue ~ .ai-input-embedded {
  border-top: 1px solid var(--border-color);
}

.ai-input.ai-input-embedded {
  border-top: none;
  border: none;
  border-radius: 0;
  background: transparent;
  padding: 0;
}

.composer-root-embedded-filled .ai-input-embedded {
  padding: 11px 11px 11px;
}

.composer-root-embedded-filled .ai-input-embedded .image-preview-strip {
  padding-top: 0;
  padding-left: 0;
  padding-right: 0;
}

.input-container {
  position: relative;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 8px 8px 10px;
  background: var(--bg-surface);
  border: none;
  border-radius: 16px;
  transition: box-shadow 0.2s ease;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15), inset 0 1px 0 rgba(255, 255, 255, 0.03);
}

.input-container.has-skill-chips:not(.input-container-two-row) {
  flex-wrap: wrap;
}

.input-container.has-skill-chips:not(.input-container-two-row) .composer-skill-chips {
  flex: 1 0 100%;
}

.input-container-two-row.has-skill-chips {
  grid-template-rows: auto auto auto;
}

/* 两行模式：grid 替代 flex-column */
.input-container-two-row {
  display: grid;
  grid-template-rows: auto auto;
  align-items: stretch;
  gap: 0;
  /* 四边等距：主操作键落在右下角，右和下不等距时它到两条边的距离就对不齐。
     文字要的额外内缩由编辑区自己的 padding 给，不靠这里加偏心。
     数值与外框圆角联动，改动见下方按钮圆角的同心说明。 */
  padding: 8px;
}

.input-container-two-row .input-textarea-wrap {
  width: 100%;
}

.input-textarea-wrap {
  flex: 1;
  min-width: 0;
  position: relative;
}

.slash-hint {
  margin: 0 0 8px;
  padding: 2px;
  border-radius: 12px;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.4);
}

.slash-hint-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
}

.slash-hint-item.active {
  background: rgba(var(--accent-rgb), 0.15);
}

.slash-hint-name {
  flex-shrink: 0;
  color: var(--accent-primary);
  font-weight: 600;
  font-size: 13px;
}

.slash-hint-desc {
  flex: 1;
  min-width: 0;
  color: var(--text-secondary);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.slash-hint-key {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: 11px;
}

.input-bottom-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 6px;
}

.input-footer-left {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.session-token-chip {
  position: relative;
  isolation: isolate;
  flex-shrink: 0;
  padding: 2px 7px;
  border: 0;
  border-radius: 4px;
  overflow: hidden;
  background: transparent;
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  cursor: help;
  user-select: none;
  white-space: nowrap;
}
.session-token-label { position: relative; z-index: 1; }
.session-context-water {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  color: var(--accent-primary);
  pointer-events: none;
}
.session-context-water.warning { color: var(--color-warning); }
.session-context-water.danger { color: var(--color-error); }
.session-water-level { transition: transform 0.8s ease; }
.session-wave-back, .session-wave-front { fill: currentColor; }
.session-wave-back { opacity: 0.16; animation: session-water-drift 10s linear infinite reverse; }
.session-wave-front { opacity: 0.15; animation: session-water-drift 10s linear infinite; }
@keyframes session-water-drift {
  from { transform: translateX(0); }
  to { transform: translateX(-200px); }
}
@media (prefers-reduced-motion: reduce) {
  .session-water-level { transition: none; }
  .session-wave-back, .session-wave-front { animation: none; }
}
.session-usage-tip { min-width: min(240px, calc(100vw - 16px)); }
.session-token-tip.has-context {
  border-top: 1px solid var(--border-color);
  margin-top: 10px;
  padding-top: 8px;
}

.session-token-tip .ctx-usage-row,
.session-token-tip .ctx-usage-row.child {
  grid-template-columns: 8px minmax(4.5em, 1fr) auto 3.2em;
}

.session-token-tip .ctx-usage-row.child {
  grid-template-columns: 6px minmax(4.5em, 1fr) auto 3.2em;
}

.session-token-tip .ctx-usage-pct-col {
  font-size: 11px;
  color: var(--text-primary);
}

.session-token-tip .ctx-usage-row.child .ctx-usage-pct-col {
  font-size: 10.5px;
  color: var(--text-secondary);
}

.session-token-swatch-group {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--border-color);
}

.session-token-share {
  font-variant-numeric: tabular-nums;
  font-size: 10px;
  color: var(--text-muted);
  text-align: right;
  white-space: nowrap;
}

.session-token-rate {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--border-color);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.input-footer-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.input-container:has(.ProseMirror-focused) {
  box-shadow: 0 0 0 2px var(--accent-primary), 0 4px 12px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}

/* flash-hint：场景卡片填入 prompt 后的一次性脉冲，提醒用户"输入框已就绪，按 Enter 发送"。
   动画期间盖过 :has(.ProseMirror-focused) 的 box-shadow（因 specificity + 动画在同 selector 上覆盖），
   1.5s 后 class 自动移除，恢复默认 / focus 态外观。 */
.input-container.flash-hint {
  animation: composerFlashHint 1.5s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes composerFlashHint {
  0% {
    box-shadow:
      0 0 0 0 rgba(var(--accent-decorative-rgb), 0.6),
      0 0 0 0 rgba(var(--accent-decorative-rgb), 0),
      inset 0 1px 0 rgba(255, 255, 255, 0.05);
  }
  25% {
    box-shadow:
      0 0 0 4px rgba(var(--accent-decorative-rgb), 0.55),
      0 0 22px 2px rgba(var(--accent-decorative-rgb), 0.4),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  100% {
    box-shadow:
      0 0 0 2px var(--accent-primary),
      0 4px 12px rgba(0, 0, 0, 0.2),
      inset 0 1px 0 rgba(255, 255, 255, 0.05);
  }
}

/* Composer 一行里的所有按钮共用同一个 32px / 8px 方格，主操作键也在这个格子里。
   尺寸不齐时最重要的那个反而最小，一行读起来就是拼的。

   圆角 8px 不是随手取的：按钮要跟外框圆角同心，半径必须等于外框半径减去两者
   的间距（16 − 8）。取大了角会鼓出父级弧线，取小了显方——两条弧线不平行，
   看上去就是「差一点」，但很难指出差在哪。外框圆角或内边距一改，这里得跟着改。 */
.upload-btn,
.voice-btn {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  box-sizing: border-box;
  background: transparent;
  border: none;
  color: var(--text-muted);
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.12s ease;
}

/* 悬停只换颜色、按下才缩——与主操作键同一套手感。
   悬停放大会让一行图标此起彼伏地跳。 */
.upload-btn:hover:not(:disabled),
.voice-btn:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-primary);
}

.upload-btn:active:not(:disabled),
.voice-btn:active:not(:disabled) {
  transform: scale(0.94);
}

.upload-btn:disabled,
.voice-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.upload-btn.is-open {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-primary);
}

.upload-spinner,
.mention-spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  border: 2px solid rgba(var(--accent-rgb), 0.2);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

.voice-btn.recording {
  color: var(--color-error);
  background: rgba(255, 100, 100, 0.12);
}

.voice-btn.recording:hover:not(:disabled) {
  color: var(--color-error);
  background: rgba(255, 100, 100, 0.2);
}

.voice-progress-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.voice-progress-track {
  stroke: rgba(255, 100, 100, 0.22);
}

.voice-progress-bar {
  stroke: var(--color-error);
  stroke-dasharray: 100;
  stroke-dashoffset: 100;
  animation: voice-ring-progress 60s linear forwards;
}

.voice-btn.transcribing {
  color: var(--accent-primary);
}

.voice-btn .spin {
  animation: spin 1s linear infinite;
}

@keyframes voice-ring-progress {
  from { stroke-dashoffset: 100; }
  to { stroke-dashoffset: 0; }
}

/*
 * 主操作键（发送 / 停止）的外观只有一处定义，变体只改 --btn-tint。
 *
 * 刻意做成纯平：一块实色、无渐变、无投影、无内高光。32px 上渐变跨不出层次、
 * 黑投影在深色底上看不见，这些只会让边缘发灰、像早年的拟物按钮。这个尺寸的
 * 立体感只能靠色块与底色的对比，不靠打光。
 */
.send-btn,
.stop-btn {
  flex-shrink: 0;
  align-self: center;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
  border: none;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.12s ease;
  --btn-tint: #5a7bff;
  color: #fff;
  background: var(--btn-tint);
}

/* 白箭头描边越细越挺；2.25 那档在小尺寸上会糊成一团。
   只作用于发送键——停止键是实心方块，与描边无关。 */
.send-btn svg {
  width: 16px;
  height: 16px;
  stroke-width: 2;
}

/* 实心方块比同尺寸的线稿箭头重得多，得收得比箭头更小才等重 */
.stop-btn svg {
  width: 12px;
  height: 12px;
}

.send-btn:hover:not(:disabled),
.stop-btn:hover:not(:disabled) {
  background: color-mix(in srgb, #fff 14%, var(--btn-tint));
}

/* 按下用缩放而不是位移：一行按钮里只有它上下跳会显得散 */
.send-btn:active:not(:disabled),
.stop-btn:active:not(:disabled) {
  transform: scale(0.94);
  background: color-mix(in srgb, #000 8%, var(--btn-tint));
}

.send-btn:focus-visible,
.stop-btn:focus-visible {
  outline: 2px solid var(--btn-tint);
  outline-offset: 2px;
}

/* 不可用时整块退成中性灰，不做「暗一点的绿」——半透明的品牌色压在深色底上
   会变成一坨发闷的橄榄色，读起来像坏了，而不是「还不能发」。
   顺带让空输入框安静下来：没话可发时它不该是全场最亮的东西。 */
.send-btn:disabled {
  cursor: not-allowed;
  background: color-mix(in srgb, var(--text-muted) 14%, transparent);
  color: var(--text-muted);
}

.send-btn-agent,
.send-btn-default {
  --btn-tint: var(--color-success);
}

.send-btn-supplement {
  --btn-tint: var(--color-warning);
}

.stop-btn {
  --btn-tint: var(--color-error);
}

.ai-input-editing-follow-up {
  border-color: color-mix(in srgb, var(--accent-primary) 55%, var(--border-color));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-primary) 28%, transparent);
}

.composer-root-embedded-filled:has(.ai-input-editing-follow-up) {
  border-color: color-mix(in srgb, var(--accent-primary) 55%, var(--border-color));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent-primary) 22%, transparent);
}

.tts-stop-btn {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
  border: none;
  cursor: pointer;
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent-primary);
  transition: background 0.15s ease, transform 0.12s ease;
}

.tts-stop-btn:hover {
  background: rgba(var(--accent-rgb), 0.24);
}

.tts-stop-btn:active {
  transform: scale(0.94);
}

@keyframes tts-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

.tts-speaking-icon {
  animation: tts-pulse 1.5s ease-in-out infinite;
}

.mention-menu {
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.4);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  z-index: 400;
}

.mention-menu.place-below {
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
}

.mention-menu-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-color);
}

/* 技能面板：圆角、淡边框、柔和投影，和加号菜单是一家人 */
.mention-menu.is-skill-picker {
  background: var(--bg-secondary);
  border-color: color-mix(in srgb, var(--text-primary) 9%, transparent);
  border-radius: 14px;
  box-shadow: 0 1px 0 color-mix(in srgb, var(--text-primary) 4%, transparent) inset, 0 20px 50px rgba(0, 0, 0, 0.42);
}

.mention-menu.is-skill-picker .mention-list-wrap::before {
  background: linear-gradient(to bottom, var(--bg-secondary), transparent);
}

.mention-menu.is-skill-picker .mention-list-wrap::after {
  background: linear-gradient(to top, var(--bg-secondary), transparent);
}

.skill-picker-search {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  height: 38px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border-color);
}

.skill-picker-search-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

/* 没有表单式的框：搜索栏整条就是输入区 */
.mention-skill-search {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  outline: none;
}

.mention-skill-search::placeholder {
  color: var(--text-muted);
}

.skill-picker-count {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
}

.skill-picker-count b {
  color: var(--accent-primary);
  font-weight: 600;
}

.mention-path {
  margin-left: auto;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
  font-family: var(--font-mono);
  flex-shrink: 1;
  min-width: 0;
  max-width: 85%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: right;
}

.mention-loading,
.mention-empty {
  padding: 20px;
  text-align: center;
  color: var(--text-muted);
  font-size: 12px;
}

.mention-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.mention-list-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.mention-list-wrap::before,
.mention-list-wrap::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 18px;
  pointer-events: none;
  z-index: 1;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.mention-list-wrap::before {
  top: 0;
  background: linear-gradient(to bottom, var(--bg-primary), transparent);
}

.mention-list-wrap::after {
  bottom: 0;
  background: linear-gradient(to top, var(--bg-primary), transparent);
}

.mention-list-wrap.can-scroll-up::before,
.mention-list-wrap.can-scroll-down::after {
  opacity: 1;
}

.mention-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.mention-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.12s;
}

.mention-item.active {
  background: rgba(var(--accent-rgb), 0.15);
}

.skill-picker-body {
  padding: 2px 16px 10px;
  outline: none;
}

.skill-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 12px 0 9px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.skill-group-count {
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}

.skill-group-rule {
  flex: 1;
  height: 1px;
  margin-left: 4px;
  background: var(--border-color);
}

/* 一行能排几个排几个，宽度随名字，名字完整不截断 */
.skill-cloud {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 6px;
}

/* 没开着的：一枚淡底的名字，没有边框、没有图标 */
.mention-item.skill-pill {
  position: relative;
  display: inline-flex;
  max-width: 100%;
  height: 30px;
  padding: 0 13px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
  box-shadow: inset 0 0 0 1px transparent;
  color: var(--text-secondary);
  font-size: 13px;
  white-space: nowrap;
  transition: background 0.14s, color 0.14s, box-shadow 0.14s;
}

.mention-item.skill-pill .mention-label {
  min-width: 0;
  font-size: inherit;
  font-weight: 400;
  color: inherit;
}

.mention-item.skill-pill.active {
  background: color-mix(in srgb, var(--text-primary) 11%, transparent);
  color: var(--text-primary);
}

/* 开着的：淡蓝底、蓝色细描边，角上挂勾。只换颜色，尺寸不动 */
.mention-item.skill-pill.is-on {
  background: rgba(var(--accent-rgb), 0.14);
  box-shadow: inset 0 0 0 1px rgba(var(--accent-rgb), 0.5);
  color: var(--text-primary);
}

.mention-item.skill-pill.is-on.active {
  background: rgba(var(--accent-rgb), 0.22);
}

.skill-pill-badge {
  position: absolute;
  top: -5px;
  right: -4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--accent-primary);
  color: #fff;
  box-shadow: 0 0 0 2px var(--bg-secondary);
  animation: skill-badge-pop 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
}

@keyframes skill-badge-pop {
  from { transform: scale(0.3); opacity: 0; }
  to { transform: scale(1); opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skill-pill-badge { animation: none; }
}

/* 键盘走到的那个：隔一道缝的焦点环，不和「开着」的描边混；鼠标悬停不加 */
.mention-item.skill-pill.is-kb {
  outline: 1.5px solid rgba(var(--accent-rgb), 0.85);
  outline-offset: 2px;
}

/* 底部：左边高亮那个的全名 + 简介（固定两行高，换标签时面板不跳），右边小键帽提示 */
.skill-picker-foot {
  flex-shrink: 0;
  display: flex;
  align-items: flex-end;
  gap: 16px;
  padding: 10px 16px 12px;
  border-top: 1px solid var(--border-color);
}

.mention-skill-detail {
  flex: 1;
  min-width: 0;
  height: 2.8em;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}

.mention-skill-detail-name {
  margin-right: 8px;
  font-weight: 600;
  color: var(--text-primary);
}

.skill-picker-keys {
  flex-shrink: 0;
  display: flex;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
}

.skill-picker-keys kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  margin-right: 5px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--border-color);
  border-bottom-width: 2px;
  font-family: inherit;
  font-size: 10.5px;
  line-height: 1;
  color: var(--text-secondary);
}

.mention-more {
  padding: 8px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
  border-top: 1px solid var(--border-color);
  background: var(--bg-tertiary);
}

.mention-icon {
  font-size: 16px;
  flex-shrink: 0;
}

.mention-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mention-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mention-cmd-hint {
  margin-left: 8px;
  font-weight: 400;
  font-size: 11px;
  color: var(--text-muted);
}

.mention-desc {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mention-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--bg-tertiary);
  border-top: 1px solid var(--border-color);
}

.mention-back-btn {
  cursor: pointer;
  padding: 4px 10px;
  background: var(--bg-surface);
  border-radius: 6px;
  font-size: 11px;
  color: var(--text-secondary);
  transition: all 0.15s;
  flex-shrink: 0;
}

.mention-back-btn:hover {
  background: var(--accent-primary);
  color: #fff;
}

.mention-hint-keys {
  display: flex;
  align-items: center;
  gap: 12px;
}

.mention-hint-keys span {
  padding: 2px 6px;
  background: var(--bg-surface);
  border-radius: 4px;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-secondary);
}

.image-preview-strip {
  display: flex;
  gap: 8px;
  padding: 8px 12px 4px;
  overflow-x: auto;
  flex-shrink: 0;
}

.image-preview-item {
  position: relative;
  flex-shrink: 0;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border-color);
  background: var(--bg-surface);
}

.image-preview-item.is-path-only {
  width: 108px;
}

.image-path-only {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: 6px;
  box-sizing: border-box;
}

.image-path-only-name {
  font-size: 10px;
  line-height: 1.25;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-all;
  color: var(--text-primary);
}

.image-path-only-size {
  font-size: 10px;
  color: var(--text-muted);
}

.image-thumbnail {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  cursor: pointer;
}

.image-remove-btn {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  border: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  opacity: 0;
  transition: opacity 0.15s;
}

.image-preview-item:hover .image-remove-btn {
  opacity: 1;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
