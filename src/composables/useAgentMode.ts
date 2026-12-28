/**
 * Agent 模式 composable
 * 处理 Agent 任务的运行、确认、事件监听等
 * 同时管理 AI 面板的滚动和终端状态
 */
import { ref, computed, watch, nextTick, onMounted, onUnmounted, Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTerminalStore, COMPANION_TAB_AGENT_ID } from '../stores/terminal'
import { useConfigStore } from '../stores/config'
import { resolveConversationDisplayTitle } from '../utils/conversation-title'
import { applySearchMatch, isCurrentSearchRequest } from '../utils/history-search-stream'
import type { ExecutionMode, AttachmentInfo, AgentRecord, AgentHistorySummary, WorkbenchContext, ApprovalMode, RelayedMessage } from '@shared/types'
import { executionModeOfApproval } from '@shared/types'
import { useDefaultApproval, type ApprovalTarget } from './useApprovalUiState'
import type { AgentStep, AgentState, ParsedDocument } from '../stores/terminal'
import type { MessageScrollerHandle } from '../types/message-scroller'
import { createLogger } from '../utils/logger'
import { isAssistantConversationSurfaceVisible, shouldMarkRunEndUnseen } from '../utils/agent-tab-ui-meta'
import { useTts } from './useTts'
import { PinnedDispatchTracker } from '../utils/pinned-dispatch'
import type { ProcessFoldView, StepPart } from '../utils/process-fold'
import { IncrementalAgentListCache } from '../utils/agent-virtual-items'
import { resolveWorkbenchAgentPrompt, resolveWorkbenchKind } from '../workbench'
import { showConfirm, showAlert } from './useConfirm'
import { toast } from './useToast'
import { exactSlashCommand, formatSlashInvocation, parseGoalHint, resolveExactSlash } from './slash-commands'
import { liveGoalOfAny, rememberLiveGoalFor, revealLiveGoal } from './goal/live'
import { goalClearNeedsConfirm, goalReplaceNeedsConfirm } from './goal/clear'
import { formatAccelerator } from '../utils/shortcut'
import { toIpcPlain } from '../utils/ipc-plain'
import { coalescePendingHandoff, decideFollowUpDrain, mergePendingIntoQueue, optimisticPlaceholderConfirmedBy, turnFailureAlreadyVisible, withFailedAtHead, withRetried } from './follow-up-drain'
import { stepWarrantsNewMessageHint } from './new-message-hint'
import { scrollDeltaToReveal, type SendScrollPlan } from '../utils/message-send-transition'
import { NEW_TURN_ANCHOR_RATIO, turnAnchorScrollOffset, turnMinHeightForAnchor } from '../utils/message-turn-anchor'

const log = createLogger('Agent')

export function getLocalSystemInfo() {
  const platform = navigator.platform.toLowerCase()
  if (platform.includes('win')) {
    return { os: 'windows', shell: 'powershell', description: '' }
  } else if (platform.includes('mac')) {
    return { os: 'macos', shell: 'zsh', description: '' }
  }
  return { os: 'linux', shell: 'bash', description: '' }
}

const SCROLL_THRESHOLD = 100
const SCROLL_THROTTLE_MS = 1000
/** 现场灌入的主动提醒与刚落盘的那条时间可能差几十毫秒，按同文 + 短窗口去重 */
const COMPANION_PROACTIVE_DEDUP_MS = 5000

type CompanionStepLike = {
  id?: string
  type: string
  content: string
  timestamp?: number
}

function isDuplicateCompanionLiveStep(
  step: CompanionStepLike,
  mergedSteps: CompanionStepLike[],
  mergedIds: Set<string>
): boolean {
  if (step.id && mergedIds.has(step.id)) return true
  if (step.type !== 'proactive_notice') return false
  return mergedSteps.some(existing =>
    existing.type === 'proactive_notice'
    && existing.content === step.content
    && Math.abs((existing.timestamp ?? 0) - (step.timestamp ?? 0)) < COMPANION_PROACTIVE_DEDUP_MS
  )
}

export interface AgentTaskGroup {
  id: string
  /**
   * group 在 agentTaskGroups 数组中的 0-based 索引。
   * fork（"另开一聊"）时 untilTaskCount = index + 1，对齐后端按 user_task step 的切分。
   */
  index: number
  userTask: string
  images?: string[]
  /** 扫描版 PDF 的页面图：仅调试模式下显示（老记录没有，页面图混在 images 里） */
  docPreviewImages?: string[]
  attachments?: AttachmentInfo[]
  steps: AgentStep[]
  /** 这场已经收场后出现的过程（如人主动压缩），画在收场后面 */
  afterEndSteps: AgentStep[]
  finalResult?: string
  /** 收场时间。有它时，这场过程行不再转圈计时 */
  endedAt?: number
  /** 用户按下发送的时间。开头那段过程的秒数从这里算 */
  askedAt?: number
  isCurrentTask: boolean
  isProactive?: boolean
  isOnboarding?: boolean
  isReceipt?: boolean
  isSystemInjected?: boolean
}

export interface FollowUpQueueItem {
  id: string
  message: string
  /** 传给模型的完整图片（含文档预览页） */
  images?: string[]
  /** 气泡里显示的图：用户自己贴的 */
  previewImages?: string[]
  /** 扫描版 PDF 的页面图：仅调试模式下在气泡里显示 */
  docPreviewImages?: string[]
  /** 仅输入框待发图片，编辑时填回用 */
  pendingImages?: string[]
  attachments?: AttachmentInfo[]
  /** 入队时的完整文档快照，编辑时填回输入框用 */
  parsedDocs?: ParsedDocument[]
  documentContext?: string
  workbenchContext?: WorkbenchContext
  /** 正在输入框里改这条——仍占队列位置，不参与 drain */
  editing?: boolean
  /** 这条没送到后台。队列停在这里，等用户重试 / 编辑 / 删除 */
  failed?: { reason: string }
}

export interface FollowUpQueueViewItem {
  id: string
  message: string
  editing?: boolean
  failed?: { reason: string }
}

/** 编辑历史消息并重新发送的快照负载（不读写输入框、不进排队队列） */
export interface ResendMessagePayload {
  message: string
  images?: string[]
  previewImages?: string[]
  docPreviewImages?: string[]
  attachments?: AttachmentInfo[]
  documentContext?: string
  /** 截断后保留的前缀步骤（与新乐观 user_task 在同一帧同步写入，避免空档闪烁） */
  truncatedSteps?: AgentStep[]
  sessionId?: string
  /** 编辑的消息原本已在视口内，原地保持滚动位置，不再强制滚到黄金分割锚点 */
  keepInPlace?: boolean
}

/** 没送出去、要还给输入框的一句话（文字 + 图片 + 附件） */
export type HandBackDraft = Pick<
  FollowUpQueueItem,
  'message' | 'images' | 'previewImages' | 'pendingImages' | 'attachments' | 'parsedDocs'
>

/** 发送调用本身出错：话没到后台。已送到后台再失败的走另一条路。 */
function describeSendFailure(error: unknown, ipcFailedText: string, unknownText: string): string {
  const raw = error instanceof Error ? error.message : String(error || '')
  if (raw.includes('Error invoking remote method')) return ipcFailedText
  return raw || unknownText
}

export interface VirtualItem {
  id: string
  type: 'user_task' | 'step' | 'final_result' | 'proactive_message' | 'proactive_notice' | 'goal_notice' | 'confirm' | 'waiting_input' | 'folded_turn' | 'time_marker'
  /** 联络时间标记对应的时刻 */
  timestamp?: number
  group?: AgentTaskGroup
  step?: AgentStep
  fold?: ProcessFoldView
  expanded?: boolean
  /** 这一格显示这条步骤的哪一半：只想的那截 / 只说出口的那句 / 整条 */
  part?: StepPart
  /** 折叠行点开后要显示的步骤。渲染在折叠行自己这一格里，高度才好平滑撑开 */
  children?: VirtualItem[]
  content?: string
  size: number
  isFirstStep?: boolean
  /** 关切头行处理完后已隐藏，来源挂到紧跟的回话气泡上供悬停查看 */
  relayedSources?: RelayedMessage[]
  /** 成功收场：尾注挂在这一场的最后一格 */
  showTaskCompleteFooter?: boolean
}

export function useAgentMode(
  messagesRef: Ref<HTMLDivElement | null>,
  getDocumentContext: () => Promise<string>,
  getHostIdByTabId: (tabId: string) => Promise<string>,  // 根据 tabId 获取 hostId（不依赖 activeTab）
  autoProbeHostProfile: () => Promise<void>,
  tabId: Ref<string>,  // 每个 AiPanel 实例固定绑定的 tab ID
  imageCallbacks?: {
    getImages: () => string[]          // 全部图片（传给 AI 视觉模型）
    getPreviewImages?: () => string[]  // 气泡里显示的图（用户自己贴的，不含文档页面图），默认同 getImages
    getDocPreviewImages?: () => string[]  // 扫描版 PDF 的页面图（仅调试模式下显示），默认没有
    getPendingImages?: () => string[]  // 仅输入框待发图片（不含文档页），编辑填回用
    clearImages: () => void
  },
  attachmentCallbacks?: {
    getAttachments: () => AttachmentInfo[]  // 获取当前已上传文件的元信息
    clearAttachments: () => void            // 清空已上传文件列表
    getParsedDocs?: () => ParsedDocument[]  // 入队/编辑时保留完整文档快照
  },
  scrollerRef?: Ref<MessageScrollerHandle | null>,
  tabActive?: Ref<boolean | undefined>,
  /** 普通发送没送达时，把这句话放回输入框（文字接在已有文字前，图和附件追加） */
  handBackToComposer?: (draft: HandBackDraft) => void,
  onNewTurnPositioned?: (container: HTMLElement, scroll?: SendScrollPlan) => void,
  /** 运行中补充：先标出即将飞入的那条，滚进视口后再播放；传 null 表示这句没送到，取消动画 */
  onSupplementFlight?: (stepId: string | null) => void,
  onSupplementPositioned?: (container: HTMLElement, scroll?: SendScrollPlan) => void,
  /** 输入已捕获、飞入还没开始。 */
  sendMotionPending?: () => boolean,
  /** 新一轮已经上墙、飞入还没开画。先隐藏气泡并暂缓本轮回复，避免先闪一帧。 */
  onNewTurnHeld?: () => void,
  /** 发送同步动画正在准备或播放中，阻止跟底 observer/重测抢占 scrollTop。 */
  isSendMotionActive?: () => boolean,
  /** 同步滚动途中虚拟列表重测导致锚点微调时，无缝更新终点 scrollTop。 */
  onSendScrollTargetUpdated?: (targetScrollTop: number) => void,
  /** 面板宽度变化等需立即取消发送动画的场景。 */
  onSendMotionCancel?: () => void,
) {
  const { t } = useI18n()
  const terminalStore = useTerminalStore()
  const configStore = useConfigStore()
  const tts = useTts()
  const queueShortcutLabel = () => formatAccelerator(configStore.keyboardShortcuts.queueFollowUp)

  watch(
    () => [configStore.ttsSettings.enabled, configStore.ttsSettings.autoSpeak] as const,
    ([enabled, autoSpeak]) => {
      if (enabled && autoSpeak) {
        tts.enable()
      } else if (tts.isEnabled.value) {
        tts.stop()
        tts.isEnabled.value = false
      }
    },
    { immediate: true },
  )

  // 当前终端 ID（使用传入的 tabId，不再依赖 activeTabId）
  const currentTabId = tabId

  // ==================== 输入和滚动状态 ====================
  
  // 输入文本
  const inputText = ref('')

  /** 运行中 ⌘/Ctrl+Enter：等当前任务结束后作为下一件新任务，不插入当前执行 */
  const followUpQueue = ref<FollowUpQueueItem[]>([])
  const followUpQueueView = computed<FollowUpQueueViewItem[]>(() =>
    followUpQueue.value.map(({ id, message, editing, failed }) => ({ id, message, editing, failed }))
  )
  /** 正在输入框里改的那条排队 id；有值时回车/⌘回车都是保存回原位 */
  const editingFollowUpId = ref<string | null>(null)
  const editingFollowUpSnapshot = ref<FollowUpQueueItem | null>(null)
  const isEditingFollowUp = computed(() => editingFollowUpId.value != null)
  
  // 是否有新消息（用户不在底部时显示提示）
  const hasNewMessage = ref(false)
  // 阅读中收到内容更新后，随虚拟列表重测复核提示；单纯重排不产生新消息。
  let newMessageHintRequested = false
  let readingHintFrame: number | null = null
  let readingHintDirty = false
  const cancelReadingHint = () => {
    if (readingHintFrame !== null) {
      cancelAnimationFrame(readingHintFrame)
      readingHintFrame = null
    }
    readingHintDirty = false
  }
  // 新一轮把提问锚在视口靠上的黄金分割处；这条最小高度让「贴底」正好落在那里，输出超过后再跟底。
  const turnMinHeight = ref(0)
  let activeTurnAnchorRatio = NEW_TURN_ANCHOR_RATIO
  const listCache = new IncrementalAgentListCache()
  watch(currentTabId, () => {
    turnMinHeight.value = 0
    activeTurnAnchorRatio = NEW_TURN_ANCHOR_RATIO
    hasNewMessage.value = false
    newMessageHintRequested = false
    cancelReadingHint()
    listCache.reset()
  })
  
  // 标志：是否跳过 scroll 事件的状态更新（用于避免强制滚动时被 scroll 事件覆盖）
  let skipScrollUpdate = false

  // 用户主动跟底：发消息 / 点「新消息」后保持贴底跟随，直到用户明确上滚。
  // 虚拟列表 scrollHeight 异步修正时，scroll 事件会短暂误判「不在底部」；
  // 仅靠 checkIsNearBottom 会让 isUserNearBottom 抖动，hasNewMessage 闪烁并中断 ResizeObserver 跟底。
  let stickyFollowBottom = false
  let lastKnownScrollTop = 0
  let lastKnownScrollHeight = 0
  let lastAutoScrollAt = 0
  let scrollGraceTimer: ReturnType<typeof setTimeout> | null = null
  const AUTO_SCROLL_GRACE_MS = 150

  // 容器宽度变化驱动的 reflow 保护期截止时间戳。任何改变 AiPanel 宽度的操作
  // （产出物面板展开/收起、侧边栏、拖拽分隔条、窗口 resize、分屏）都会让聊天内容
  // reflow：同样内容变窄→变高，scrollHeight 变大但 scrollTop 不动，checkIsNearBottom()
  // 误判"离底"→污染 isUserNearBottom / 清掉 stickyFollowBottom → 流式 chunk 再来时
  // 停在上面一点并亮起「新消息」。reflow 期间 updateScrollPosition 跳过状态更新避免误判。
  let containerReflowGuardUntil = 0
  const CONTAINER_REFLOW_GUARD_MS = 500

  // hideUntilSettled 期间用 rAF 探测 scrollHeight 稳定后淡入；记录帧 / 定时器 id，
  // 组件卸载或重新触发时取消，避免卸载后 messagesRef 变 null 导致 tick 空转到兜底定时器。
  let pendingRevealFrame: number | null = null
  let pendingRevealTimer: ReturnType<typeof setTimeout> | null = null
  const cancelPendingReveal = () => {
    if (pendingRevealFrame !== null) {
      cancelAnimationFrame(pendingRevealFrame)
      pendingRevealFrame = null
    }
    if (pendingRevealTimer !== null) {
      clearTimeout(pendingRevealTimer)
      pendingRevealTimer = null
    }
  }

  // virtua 内置 scroll position adjustment，不再需要 FLIP / suppressFlip 机制。
  // suppressLayoutResizeCompensation 保留为空操作以兼容调用点；
  // 思考块展开的视区锚定由 anchorElementViewportY 负责。

  // 智能滚动节流状态
  let scrollPending = false
  let lastScrollTime = 0

  // Agent 执行模式设置
  const executionMode = ref<ExecutionMode>(
    configStore.executionMode === 'strict' || configStore.executionMode === 'free'
      ? configStore.executionMode
      : 'relaxed'
  )
  // 联络和即时通讯共用的那一档。新对话的起步档不在这里。
  const channelApproval = ref<ApprovalMode>('relaxed')
  const commandTimeout = ref(10)     // 命令超时时间（秒），默认 10 秒
  const activeProfileId = ref<string>(configStore.activeAiProfileId || '')  // 当前终端选择的 AI 配置档案 ID（每个终端独立，初始值继承全局设置）
  const activeThinkingMode = ref<import('@shared/types').ThinkingMode | undefined>(undefined) // 本场对话临时思考模式覆盖；undefined 表示跟随模型配置
  const collapsedTaskIds = ref<Set<string>>(new Set())  // 已折叠的任务 ID
  const expandedProcessFoldIds = ref<Set<string>>(new Set())

  // 清理事件监听的函数
  let cleanupStepListener: (() => void) | null = null
  let cleanupStepRemovedListener: (() => void) | null = null
  let cleanupContextBarListener: (() => void) | null = null
  let cleanupModelFailoverListener: (() => void) | null = null
  let cleanupConfirmListener: (() => void) | null = null
  let cleanupConfirmResolvedListener: (() => void) | null = null
  let cleanupSecureInputListener: (() => void) | null = null
  let cleanupCompleteListener: (() => void) | null = null
  let cleanupErrorListener: (() => void) | null = null
  let cleanupGoalListener: (() => void) | null = null

  // 获取当前 tab（基于固定的 tabId）
  const currentTab = computed(() => {
    return terminalStore.tabs.find(t => t.id === currentTabId.value)
  })

  /** 设置里「启用 TTS + 自动朗读」且非远程会话时，对话流才喂给 TTS */
  const shouldAutoSpeak = computed(() =>
    configStore.ttsSettings.enabled
    && configStore.ttsSettings.autoSpeak
    && !currentTab.value?.isRemote
  )

  // ==================== 终端状态 ====================
  
  // 当前终端的 AI 加载状态（每个终端独立）
  const isLoading = computed(() => {
    return currentTab.value?.aiLoading || false
  })

  // 获取当前终端的系统信息。独立助手滑回对话台后不再展示这台终端的主机信息。
  const currentSystemInfo = computed(() => {
    const tab = currentTab.value
    if (!tab?.systemInfo) return null
    if (tab.type === 'assistant' && !tab.ptyId) return null
    return tab.systemInfo
  })

  // 获取当前终端选中的文本
  const terminalSelectedText = computed(() => {
    return currentTab.value?.selectedText || ''
  })

  // 获取最近的错误
  const lastError = computed(() => {
    return currentTab.value?.lastError
  })

  // ==================== 滚动相关 ====================
  
  // 用户是否在底部附近（从 store 获取，每个终端独立）
  const isUserNearBottom = computed(() => {
    const id = currentTabId.value
    if (!id) return true
    return terminalStore.getAiScrollNearBottom(id)
  })

  // 设置当前 tab 的 isUserNearBottom 状态
  const setIsUserNearBottom = (value: boolean) => {
    const id = currentTabId.value
    if (id) {
      terminalStore.setAiScrollNearBottom(id, value)
    }
  }

  // 检查用户是否在底部附近
  const checkIsNearBottom = () => {
    if (!messagesRef.value) return true
    const { scrollTop, scrollHeight, clientHeight } = messagesRef.value
    return scrollHeight - scrollTop - clientHeight < SCROLL_THRESHOLD
  }

  /** 锚点留白不算未读内容：按最后一项的真实位置判断，而非滚动条离底距离。 */
  const hasContentBelowViewport = () => {
    const el = messagesRef.value
    const lastIndex = flattenedItems.value.length - 1
    if (!el || lastIndex < 0) return false
    const lastRow = el.querySelector<HTMLElement>(`[data-index="${lastIndex}"]`)
    // 重测后仍未挂载，说明最后一项在虚拟列表渲染范围外，即视口下方。
    if (!lastRow) return true
    const viewportBottom = el.getBoundingClientRect().top + el.clientTop + el.clientHeight
    return lastRow.getBoundingClientRect().bottom > viewportBottom + 1
  }

  /**
   * 复核阅读态下的「新消息」提示：
   * 跨过一整帧布局与 ResizeObserver 重测再判，避免新行未挂载或估算偏移瞬闪；
   * 期间重复触发只合批并标记 dirty，绝不无限重置，防止高速流式输出把提示饿死。
   */
  const scheduleReadingHint = () => {
    newMessageHintRequested = true
    if (readingHintFrame !== null) {
      readingHintDirty = true
      return
    }
    const tabId = currentTabId.value
    readingHintFrame = requestAnimationFrame(() => {
      readingHintFrame = requestAnimationFrame(() => {
        readingHintFrame = null
        const needsFollowUp = readingHintDirty
        readingHintDirty = false
        if (
          currentTabId.value !== tabId
          || tabActive?.value === false
          || !newMessageHintRequested
          || shouldFollowBottom()
        ) return
        hasNewMessage.value = hasContentBelowViewport()
        if (needsFollowUp) scheduleReadingHint()
      })
    })
  }

  /**
   * scrollTop 下降是否由布局收缩/虚拟列表重测引起（浏览器 clamp scrollTop），
   * 而非用户主动上滚。ThinkingBlock 折叠、图片 reflow、item 估算→实测修正时常见。
   */
  const isLayoutInducedScrollUp = (el: HTMLElement): boolean => {
    const scrollTopDrop = lastKnownScrollTop - el.scrollTop
    if (scrollTopDrop <= 10) return false

    const scrollHeightDrop = lastKnownScrollHeight - el.scrollHeight
    if (scrollHeightDrop > 5 && scrollTopDrop <= scrollHeightDrop + 15) {
      return true
    }

    // sticky 跟底 / 程序化贴底后，scrollHeight 仍在变化时的 scroll 抖动，不计为用户离开
    if (
      stickyFollowBottom
      && Date.now() - lastAutoScrollAt < AUTO_SCROLL_GRACE_MS * 4
      && Math.abs(el.scrollHeight - lastKnownScrollHeight) > 5
    ) {
      return true
    }

    return false
  }

  const saveScrollTop = () => {
    const id = currentTabId.value
    if (!id || !messagesRef.value) return
    const el = messagesRef.value
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    terminalStore.setAiScrollTop(id, el.scrollTop)
    if (maxScroll > 0) {
      terminalStore.setAiScrollRatio(id, el.scrollTop / maxScroll)
    }
    setIsUserNearBottom(checkIsNearBottom() || stickyFollowBottom)

    // 重排尚未测量完时保留原阅读锚点，避免用布局收缩后的临时位置覆盖它。
    if (el.clientWidth !== prevContainerWidth || isInContainerReflow()) return

    // 锚定复原：优先记可见的本轮提问，否则记视口顶部那条 item。
    // findItemIndex 是 O(log n) 二分，每次 scroll 调用代价可忽略。
    const scroller = scrollerRef?.value
    if (scroller?.findItemIndex && scroller?.getItemOffset) {
      let idx = scroller.findItemIndex(el.scrollTop)
      let taskIndex = flattenedItems.value.length - 1
      while (taskIndex >= 0 && flattenedItems.value[taskIndex].type !== 'user_task') taskIndex--
      if (taskIndex >= 0) {
        const taskTop = scroller.getItemOffset(taskIndex) - el.scrollTop
        if (taskTop >= -1 && taskTop < el.clientHeight) idx = taskIndex
      }
      const itemTop = scroller.getItemOffset(idx)
      const item = flattenedItems.value[idx]
      if (item?.id != null) {
        terminalStore.setAiScrollAnchor(id, { id: item.id, offset: el.scrollTop - itemTop })
      }
    }
  }

  const applySavedScrollTop = () => {
    if (!messagesRef.value) return
    const id = currentTabId.value
    if (!id) return
    const el = messagesRef.value
    const savedRatio = terminalStore.getAiScrollRatio(id)
    const saved = terminalStore.getAiScrollTop(id)
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    if (savedRatio !== undefined && maxScroll > 0) {
      el.scrollTop = savedRatio * maxScroll
    } else if (saved !== undefined) {
      el.scrollTop = saved
    }
  }

  /**
   * 锚定复原：用保存时的"视口顶 item id + offset"把那条消息钉回原视口位置。
   * scrollToIndex 内部用当前尺寸表算 itemPosition 再 scrollTop = itemPosition + offset，
   * offset 与上方 item 尺寸无关 → 即使上方估算→实测高度修正也不漂移。
   * 返回 false 时调用方回退到 ratio 复原。
   */
  const applyAnchorScrollTop = (): boolean => {
    const id = currentTabId.value
    if (!id) return false
    const anchor = terminalStore.getAiScrollAnchor(id)
    const scroller = scrollerRef?.value
    if (!anchor || !scroller?.scrollToIndex) return false
    const idx = flattenedItems.value.findIndex(i => i.id === anchor.id)
    if (idx < 0) return false
    scroller.scrollToIndex(idx, { align: 'start', offset: anchor.offset })
    return true
  }

  const restoreScrollTop = async () => {
    const id = currentTabId.value
    if (!id || !messagesRef.value) return
    const hasAnchor = !!terminalStore.getAiScrollAnchor(id)
    const hasRatio = terminalStore.getAiScrollTop(id) !== undefined
      || terminalStore.getAiScrollRatio(id) !== undefined
    if (!hasAnchor && !hasRatio) return

    // 优先锚定复原（精确钉回原视口 item）；锚点失效（item 被删 / 库方法缺失）时回退 ratio
    const apply = () => {
      if (!applyAnchorScrollTop()) {
        applySavedScrollTop()
      }
    }

    apply()
    await nextTick()
    apply()
    requestAnimationFrame(() => {
      apply()
      setIsUserNearBottom(checkIsNearBottom())
    })
    setTimeout(() => {
      apply()
      setIsUserNearBottom(checkIsNearBottom())
    }, 150)
    // 虚拟列表 / Mermaid 等在 display:none 恢复后重测高度，晚到的 layout 需再对齐一次
    setTimeout(() => {
      apply()
      setIsUserNearBottom(checkIsNearBottom())
    }, 500)
  }

  /** 切回激活 tab：恢复滚动位置 */
  const restoreScrollPositionOnTabActivate = async () => {
    const id = currentTabId.value
    if (!id || !messagesRef.value) return

    await nextTick()

    if (terminalStore.getAiScrollNearBottom(id)) {
      scrollToHistoryBottomWithRetry()
    } else {
      await restoreScrollTop()
    }
  }

  /**
   * 历史恢复贴底期间隐藏消息列表，避免虚拟滚动尺寸重排造成的视觉弹跳。
   * opacity:0 不影响布局，待 scrollHeight 稳定后淡入。
   */
  const isHistoryScrollPending = ref(false)
  /** 历史冷加载 / 淡入后短窗口：禁指数追底，只硬钉（不延长打开等待） */
  let suppressFollowAnimUntil = 0

  /**
   * 历史对话滚到底部（重试 + 500ms 等待 mermaid/活图渲染后对齐）。
   * virtua 内置 scroll position adjustment，只需多次钉底即可。
   * @param opts.hideUntilSettled 历史冷加载路径传 true：额外 opacity:0，等 scrollHeight
   *        连续 2 rAF 稳定（或 520ms 兜底）后淡入；期间禁跟底滑动动画。
   */
  const scrollToHistoryBottomWithRetry = (opts?: { hideUntilSettled?: boolean }) => {
    const hide = opts?.hideUntilSettled === true
    if (hide) {
      // 冷加载：隐藏 + 禁跟底滑动，只硬钉；打开速度不变，避免测高过程中指数追底露馅
      isHistoryScrollPending.value = true
      suppressFollowAnimUntil = Math.max(suppressFollowAnimUntil, Date.now() + 600)
      cancelFollowScrollAnimation()
    }
    guardAfterAutoScroll()

    const apply = () => {
      // 历史路径一律硬钉，不走 animateFollowBottom
      pinFollowBottom()
    }
    void nextTick(() => {
      apply()
      setTimeout(() => {
        apply()
        saveScrollTop()
      }, 150)
      setTimeout(() => {
        apply()
        saveScrollTop()
      }, 500)

      if (!hide) return

      cancelPendingReveal()
      let revealed = false
      let lastH = -1
      let stable = 0
      const doReveal = () => {
        if (revealed) return
        revealed = true
        pendingRevealFrame = null
        pendingRevealTimer = null
        // 淡入前再硬钉一次；淡入后短窗口继续禁滑动（晚到的 mermaid/图片测高）
        pinFollowBottom()
        suppressFollowAnimUntil = Math.max(suppressFollowAnimUntil, Date.now() + 400)
        isHistoryScrollPending.value = false
      }
      pendingRevealTimer = setTimeout(doReveal, 520)
      const tick = () => {
        pendingRevealFrame = null
        if (revealed) return
        const el = messagesRef.value
        if (!el) return
        const h = el.scrollHeight
        if (h > 0 && h === lastH) stable++
        else stable = 0
        lastH = h
        if (stable >= 2) {
          doReveal()
        } else {
          pendingRevealFrame = requestAnimationFrame(tick)
        }
      }
      pendingRevealFrame = requestAnimationFrame(tick)
    })
  }

  /** 延长程序化贴底保护窗口，避免 scroll 事件在虚拟列表高度修正前误判离底 */
  const extendScrollGrace = () => {
    skipScrollUpdate = true
    if (scrollGraceTimer) clearTimeout(scrollGraceTimer)
    scrollGraceTimer = setTimeout(() => {
      scrollGraceTimer = null
      skipScrollUpdate = false
    }, AUTO_SCROLL_GRACE_MS)
  }

  /** ResizeObserver / scrollToBottom 程序化贴底后，短暂屏蔽 scroll 事件对跟底状态的污染 */
  const guardAfterAutoScroll = () => {
    lastAutoScrollAt = Date.now()
    stickyFollowBottom = true
    setIsUserNearBottom(true)
    hasNewMessage.value = false
    newMessageHintRequested = false
    cancelReadingHint()
    extendScrollGrace()
  }

  const shouldFollowBottom = () => stickyFollowBottom || isUserNearBottom.value

  /** 兼容保留：virtua 下视区锚定由调用方用 anchorElementViewportY 完成 */
  const suppressLayoutResizeCompensation = (_ms: number) => {
    // no-op
  }

  /** 把 anchorEl 钉回切换前的视口纵坐标，保持用户点击的那一行画面稳定 */
  const anchorElementViewportY = (anchorEl: HTMLElement, targetViewportTop: number) => {
    const el = messagesRef.value
    if (!el) return
    const delta = anchorEl.getBoundingClientRect().top - targetViewportTop
    if (Math.abs(delta) < 0.5) return
    el.scrollTop += delta
    lastKnownScrollTop = el.scrollTop
    lastKnownScrollHeight = el.scrollHeight
  }

  /**
   * 若 el 底部超出滚动容器视口，向下滚刚好露出（含 padding）。
   * @returns 是否发生了滚动
   */
  const ensureElementVisibleInViewport = (el: HTMLElement, padding = 16): boolean => {
    const container = messagesRef.value
    if (!container) return false
    const containerRect = container.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const visibleBottom = containerRect.bottom - padding
    const overflow = elRect.bottom - visibleBottom
    if (overflow <= 0.5) return false
    container.scrollTop += overflow
    lastKnownScrollTop = container.scrollTop
    lastKnownScrollHeight = container.scrollHeight
    return true
  }

  // 容器宽度变化驱动的 reflow 进行中：此期间 scroll 事件算出的 checkIsNearBottom() 不可信
  // （scrollHeight 因宽度变化而变，与用户滚动意图无关），updateScrollPosition 应跳过状态更新。
  const isInContainerReflow = () => Date.now() < containerReflowGuardUntil

  /** Agent run 结束收口：清运行态。releaseHeldRun 只给面板自己这轮收回来时用。 */
  const finalizeAgentRunWithScrollSettle = (tabId: string, releaseHeldRun = false) => {
    terminalStore.finalizeAgentRunState(tabId, releaseHeldRun)
  }

  /** 用户主动上滚离开底部：清除跟底粘性与 grace 窗口，避免流式 chunk 继续拽底 */
  const userScrolledAway = () => {
    newMessageHintRequested = hasNewMessage.value
    stickyFollowBottom = false
    setIsUserNearBottom(false)
    // 不在这里亮起「新消息」：用户上滚不代表有新内容，只有 doScrollIfNeeded 发现
    // 实际有新内容到来且用户不在底部时才显示提示。
    if (scrollGraceTimer) {
      clearTimeout(scrollGraceTimer)
      scrollGraceTimer = null
    }
    skipScrollUpdate = false
    cancelFlipAnimation()
  }

  // 更新用户滚动位置状态（由组件的 scroll 事件调用）
  const updateScrollPosition = () => {
    const el = messagesRef.value
    if (!el) return

    // 宽度刚变化、ResizeObserver 尚未接管时的 clamp 不是用户滚动。
    if (el.clientWidth !== prevContainerWidth) return
    const { scrollTop, scrollHeight } = el
    if (hasNewMessage.value && !hasContentBelowViewport()) hasNewMessage.value = false

    // 不在底部且 scrollTop 减小 → 用户上滚阅读，须优先于 skipScrollUpdate 早退
    // （拖滚动条上滚不会触发 wheel，但会触发 scroll；grace 期内早退会漏判）
    // 布局收缩/虚拟列表重测导致的 scrollTop clamp 不算用户上滚，避免误清 stickyFollowBottom。
    if (scrollTop < lastKnownScrollTop - 10 && !checkIsNearBottom()) {
      if (!isLayoutInducedScrollUp(el)) {
        userScrolledAway()
        lastKnownScrollTop = scrollTop
        lastKnownScrollHeight = scrollHeight
        saveScrollTop()
        return
      }
      lastKnownScrollTop = scrollTop
      lastKnownScrollHeight = scrollHeight
      return
    }

    // 跳过强制滚动期间的状态更新，避免被 scroll 事件覆盖
    if (skipScrollUpdate) return

    // 容器宽度变化驱动的 reflow 进行中：scrollHeight 因内容 reflow 而变，与用户滚动意图无关。
    // 此期间 checkIsNearBottom() 不可信，跳过状态更新，避免误判"离底"清掉 stickyFollowBottom。
    // 但保留"用户主动滚到底部→恢复跟底"的通道：reflow 期间用户仍可能主动滚到底，此时应恢复
    // stickyFollowBottom，避免 reflow 结束后第一次流式 chunk 因 sticky=false 而不贴底。
    if (isInContainerReflow()) {
      if (checkIsNearBottom()) {
        stickyFollowBottom = true
        setIsUserNearBottom(true)
      }
      lastKnownScrollTop = scrollTop
      lastKnownScrollHeight = scrollHeight
      return
    }

    const nearBottom = checkIsNearBottom()
    const outsideAutoScrollGrace = Date.now() - lastAutoScrollAt > AUTO_SCROLL_GRACE_MS
    const scrolledUpSignificantly =
      outsideAutoScrollGrace && scrollTop < lastKnownScrollTop - SCROLL_THRESHOLD

    if (nearBottom) {
      stickyFollowBottom = true
      hasNewMessage.value = false
    } else if (scrolledUpSignificantly) {
      if (!isLayoutInducedScrollUp(el)) {
        userScrolledAway()
        lastKnownScrollTop = scrollTop
        lastKnownScrollHeight = scrollHeight
        saveScrollTop()
        return
      }
    }

    lastKnownScrollTop = scrollTop
    lastKnownScrollHeight = scrollHeight
    setIsUserNearBottom(nearBottom || stickyFollowBottom)
    saveScrollTop()
  }

  // ==================== 跟底平滑滚动 ====================
  // 不用 translateY FLIP，也不用「from/to + 进度 p」的三次缓动：
  // 流式长高时重算 from/to 会放大瞬时速度，表现为流畅中突然微跳。
  // 改为每帧指数逼近当前底部：目标抬高只增加 remain，速度连续、无重定向尖峰。
  const FOLLOW_CATCHUP_RATE = 14 // ~250ms 收到 95%；略大则更跟手
  const FOLLOW_CATCHUP_BOOST_REMAIN = 280 // 落后较多时略加快，避免字快时拖尾
  let followAnimRaf: number | null = null
  let followAnimLastTs = 0

  const cancelFollowScrollAnimation = () => {
    if (followAnimRaf !== null) {
      cancelAnimationFrame(followAnimRaf)
      followAnimRaf = null
    }
    followAnimLastTs = 0
    const wrapper = followObservedTarget
    if (wrapper) {
      wrapper.style.transition = ''
      wrapper.style.transform = ''
    }
  }

  /** 兼容旧调用名 */
  const cancelFlipAnimation = cancelFollowScrollAnimation

  /** 硬切钉底（发消息 / 点新消息） */
  const pinFollowBottom = () => {
    cancelFollowScrollAnimation()
    const el = messagesRef.value
    if (!el) return
    // 直接写 el.scrollTop 钉底，不调用 virtua.scrollTo(scrollSize)：
    // 后者会挂起随每次 UPDATE_SIZE_EVENT 续期的 150ms 重试订阅，
    // 在随后发新消息增大 turnMinHeight 时会把视口强行瞬移到底部，破坏历史与新气泡的同步上移。
    el.scrollTop = el.scrollHeight
    lastKnownScrollTop = el.scrollTop
    lastKnownScrollHeight = el.scrollHeight
  }

  /** 跟底态：指数逼近底部；历史冷加载窗口内改硬钉，避免打开时露滑动 */
  const animateFollowBottom = () => {
    if (isSendMotionActive?.()) return
    if (isHistoryScrollPending.value || Date.now() < suppressFollowAnimUntil) {
      pinFollowBottom()
      return
    }
    const el = messagesRef.value
    if (!el) return
    const target = Math.max(0, el.scrollHeight - el.clientHeight)
    if (target - el.scrollTop <= 0.5) return
    if (followAnimRaf !== null) return

    followAnimLastTs = 0
    const tick = (now: number) => {
      const box = messagesRef.value
      if (!box || !shouldFollowBottom() || isSendMotionActive?.()) {
        followAnimRaf = null
        followAnimLastTs = 0
        return
      }
      // 冷加载窗口中途切入：停动画、硬钉
      if (isHistoryScrollPending.value || Date.now() < suppressFollowAnimUntil) {
        followAnimRaf = null
        followAnimLastTs = 0
        pinFollowBottom()
        return
      }

      if (!followAnimLastTs) followAnimLastTs = now
      const dt = Math.min(0.048, (now - followAnimLastTs) / 1000)
      followAnimLastTs = now

      const latestTarget = Math.max(0, box.scrollHeight - box.clientHeight)
      const cur = box.scrollTop
      const remain = latestTarget - cur

      if (remain <= 0.5) {
        if (remain > 0) box.scrollTop = latestTarget
        lastKnownScrollTop = box.scrollTop
        lastKnownScrollHeight = box.scrollHeight
        followAnimRaf = null
        followAnimLastTs = 0
        return
      }

      // 1 - e^(-k dt)：逼近目标，不过冲；字快时 remain 大则自然加快
      const rate = remain > FOLLOW_CATCHUP_BOOST_REMAIN
        ? FOLLOW_CATCHUP_RATE * 1.35
        : FOLLOW_CATCHUP_RATE
      const alpha = 1 - Math.exp(-rate * dt)
      box.scrollTop = cur + remain * alpha
      lastKnownScrollTop = box.scrollTop
      lastKnownScrollHeight = box.scrollHeight
      followAnimRaf = requestAnimationFrame(tick)
    }

    followAnimRaf = requestAnimationFrame(tick)
  }

  const scrollToBottom = async () => {
    // 同步先设 sticky，避免 nextTick 前到达的 step 因 sticky=false 误判离底
    guardAfterAutoScroll()
    cancelFollowScrollAnimation()

    await nextTick()
    pinFollowBottom()

    guardAfterAutoScroll()
    requestAnimationFrame(() => saveScrollTop())
  }

  const computeTurnAnchorScrollTop = (index: number): number | null => {
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (!el || !scroller) return null
    const paddingTop = parseFloat(getComputedStyle(el).paddingTop) || 0
    const offset = turnAnchorScrollOffset(paddingTop, el.clientHeight, activeTurnAnchorRatio)
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    return Math.min(maxScroll, Math.max(0, scroller.getItemOffset(index) + offset))
  }

  const computeTurnTargetScrollTop = (index: number): number | null => {
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (!el || !scroller) return null
    if (scroller.scrollSize <= turnMinHeight.value) {
      return computeTurnAnchorScrollTop(index)
    }
    return Math.max(0, el.scrollHeight - el.clientHeight)
  }

  const syncSendScrollFrame = (el: HTMLElement) => {
    lastKnownScrollTop = el.scrollTop
    lastKnownScrollHeight = el.scrollHeight
    guardAfterAutoScroll()
  }

  const scrollTurnToAnchor = (index: number) => {
    const el = messagesRef.value
    const target = computeTurnAnchorScrollTop(index)
    if (!el || target === null) return
    // 直接写 scrollTop 并由 onMessageListResize 在跟底态下持续跟进重测，
    // 不调用 virtua.scrollToIndex：后者会挂起随每次 resize 续期的 150ms 内部订阅，
    // 在流式输出或刚落位时若用户立刻上滚，会绕过 shouldFollowBottom 把视口强行拽回锚点。
    el.scrollTop = target
    lastKnownScrollTop = el.scrollTop
    lastKnownScrollHeight = el.scrollHeight
  }

  const updateTurnMinHeight = (index: number) => {
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (!el || !scroller) return false
    const paddingBottom = parseFloat(getComputedStyle(el).paddingBottom) || 0
    const height = turnMinHeightForAnchor(scroller.getItemOffset(index), el.clientHeight, paddingBottom, activeTurnAnchorRatio)
    if (Math.abs(height - turnMinHeight.value) < 0.5) return false
    turnMinHeight.value = height
    return true
  }

  // virtua 的 resize 表示列表项已重新测量；根节点 min-height 会掩盖内容收缩，
  // 因此不能只靠根 ResizeObserver 的「变高」回调更新锚点留白。
  const onMessageListResize = async () => {
    const resizeTabId = currentTabId.value
    await nextTick()
    if (currentTabId.value !== resizeTabId || tabActive?.value === false) return
    // step 更新时的 DOM 仍可能使用前一帧的行偏移；重测后以真实位置收口，
    // 不让可见内容沿用旧的「视口下方」判定，也不漏掉刚移出视口的新增内容。
    if (newMessageHintRequested && !shouldFollowBottom()) scheduleReadingHint()
    if (!turnMinHeight.value) return
    let index = flattenedItems.value.length - 1
    while (index >= 0 && flattenedItems.value[index].type !== 'user_task') index--
    if (index < 0) return
    const id = currentTabId.value
    const anchor = id ? terminalStore.getAiScrollAnchor(id) : undefined
    const keepUserAnchor = isInContainerReflow() && anchor?.id === flattenedItems.value[index].id
    const changed = updateTurnMinHeight(index)
    if (isSendMotionActive?.()) {
      if (isInContainerReflow()) {
        onSendMotionCancel?.()
      } else {
        if (changed) {
          await nextTick()
          if (currentTabId.value !== id) return
        }
        if (isSendMotionActive?.()) {
          const nextTarget = computeTurnTargetScrollTop(index)
          if (nextTarget !== null) onSendScrollTargetUpdated?.(nextTarget)
          return
        }
        // 动画在等待 nextTick 期间刚结束：继续向下完成最终锚点对齐，不丢掉这次重测。
      }
    }
    if (!changed && !keepUserAnchor) return
    await nextTick()
    if (currentTabId.value !== id) return
    if (keepUserAnchor && applyAnchorScrollTop()) {
      // 复用保存的锚点（可带负 offset），阅读态也保持原来的提问高度。
      const el = messagesRef.value
      if (el) {
        lastKnownScrollTop = el.scrollTop
        lastKnownScrollHeight = el.scrollHeight
      }
      return
    }
    if (!shouldFollowBottom()) return
    const scroller = scrollerRef?.value
    if (scroller && scroller.scrollSize <= turnMinHeight.value) {
      // 回答还没填满锚点下方时，按提问锚点对齐，
      // 避免和尚未收口的高度修正同时争抢「滚到底部」。
      scrollTurnToAnchor(index)
    } else {
      pinFollowBottom()
    }
    guardAfterAutoScroll()
    saveScrollTop()
  }

  const scrollNewTurnToTop = async (tabId: string) => {
    guardAfterAutoScroll()
    cancelFollowScrollAnimation()
    await nextTick()
    if (currentTabId.value !== tabId) return
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (!el || !scroller) return
    let index = flattenedItems.value.length - 1
    while (index >= 0 && flattenedItems.value[index].type !== 'user_task') index--
    if (index < 0) return

    const animateWithHistory = !!sendMotionPending?.() && tabActive?.value !== false
    if (!animateWithHistory) {
      // 无发送动画（减少动态效果、排队执行、后台页签等）：直接对齐黄金分割处。
      updateTurnMinHeight(index)
      await nextTick()
      if (currentTabId.value !== tabId || messagesRef.value !== el) return
      scrollTurnToAnchor(index)
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      if (currentTabId.value !== tabId || messagesRef.value !== el) return
      if (updateTurnMinHeight(index)) await nextTick()
      if (currentTabId.value !== tabId || messagesRef.value !== el) return
      if (scroller.scrollSize <= turnMinHeight.value) {
        scrollTurnToAnchor(index)
      } else {
        pinFollowBottom()
      }
      guardAfterAutoScroll()
      saveScrollTop()
      onNewTurnPositioned?.(el)
      return
    }

    // 有发送动画：先留出底部锚点空间，保持 scrollTop 在发送前的位置，
    // 让历史对话与新气泡在同一个动画循环里同步平滑向上运动到位。
    const beforeScrollTop = el.scrollTop
    updateTurnMinHeight(index)
    await nextTick()
    if (currentTabId.value !== tabId || messagesRef.value !== el) return
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    if (currentTabId.value !== tabId || messagesRef.value !== el) return
    if (updateTurnMinHeight(index)) await nextTick()
    if (currentTabId.value !== tabId || messagesRef.value !== el) return
    if (!shouldFollowBottom()) return

    const targetScrollTop = computeTurnTargetScrollTop(index)
    if (targetScrollTop === null) return

    const itemOffset = scroller.getItemOffset(index)
    const maxSlide = Math.max(el.clientHeight * 1.5, 900)
    // 保证新气泡在动画起点已处于 virtua 底部缓冲区（400px）内，可被直接测量挂载。
    const minStartForMount = Math.max(0, itemOffset - el.clientHeight - 240)
    let startScrollTop = beforeScrollTop

    if (targetScrollTop < beforeScrollTop - 0.5) {
      el.scrollTop = targetScrollTop
      syncSendScrollFrame(el)
      startScrollTop = targetScrollTop
    } else if (targetScrollTop - beforeScrollTop > 0.5) {
      const clampedStart = Math.min(
        targetScrollTop,
        Math.max(beforeScrollTop, targetScrollTop - maxSlide, minStartForMount),
      )
      if (clampedStart > el.scrollTop + 0.5) {
        el.scrollTop = clampedStart
        syncSendScrollFrame(el)
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        if (currentTabId.value !== tabId || messagesRef.value !== el) return
        if (!shouldFollowBottom()) return
      }
      startScrollTop = el.scrollTop
    }

    const scrollPlan: SendScrollPlan = {
      startScrollTop,
      targetScrollTop,
      onScrollFrame: () => {
        if (messagesRef.value === el) syncSendScrollFrame(el)
      },
      onScrollSettled: () => {
        const settle = async () => {
          if (currentTabId.value !== tabId || messagesRef.value !== el || !shouldFollowBottom()) return
          let latestIdx = flattenedItems.value.length - 1
          while (latestIdx >= 0 && flattenedItems.value[latestIdx].type !== 'user_task') latestIdx--
          if (latestIdx >= 0) {
            if (updateTurnMinHeight(latestIdx)) {
              await nextTick()
              if (currentTabId.value !== tabId || messagesRef.value !== el || !shouldFollowBottom()) return
            }
            const settled = computeTurnTargetScrollTop(latestIdx)
            if (settled !== null) {
              el.scrollTop = settled
              lastKnownScrollTop = el.scrollTop
              lastKnownScrollHeight = el.scrollHeight
            }
          }
          guardAfterAutoScroll()
          saveScrollTop()
        }
        void settle()
      },
    }

    onNewTurnPositioned?.(el, scrollPlan)
  }

  const revealSupplement = async (tabId: string, stepId: string) => {
    await nextTick()
    if (currentTabId.value !== tabId) return
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (!el) return
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const findSupplementNode = () => {
      const byStep = el.querySelector<HTMLElement>(`[data-agent-step-id="${CSS.escape(stepId)}"] .step-content`)
      if (byStep) return byStep
      const all = el.querySelectorAll<HTMLElement>('.send-flight-target .step-content')
      return all.length ? all[all.length - 1] : null
    }
    let target = findSupplementNode()
    if (!target && scroller) {
      let index = flattenedItems.value.length - 1
      while (index >= 0 && flattenedItems.value[index].step?.id !== stepId && flattenedItems.value[index].step?.type !== 'user_supplement') {
        index--
      }
      if (index >= 0) {
        scroller.scrollToIndex(index, { align: 'nearest' })
        await frame()
        if (currentTabId.value !== tabId || messagesRef.value !== el) return
        target = findSupplementNode()
      }
    }
    if (target) {
      // 只滚动超出视口的那一小截，不把视口拽进新提问锚点下方的留白里。
      const box = el.getBoundingClientRect()
      const rect = target.getBoundingClientRect()
      const delta = scrollDeltaToReveal(rect.top, rect.bottom, box.top, box.bottom)
      if (Math.abs(delta) >= 0.5) {
        const max = Math.max(0, el.scrollHeight - el.clientHeight)
        const targetScrollTop = Math.min(max, Math.max(0, el.scrollTop + delta))
        if (sendMotionPending?.() && tabActive?.value !== false && targetScrollTop > el.scrollTop + 0.5) {
          const scrollPlan: SendScrollPlan = {
            startScrollTop: el.scrollTop,
            targetScrollTop,
            onScrollFrame: () => {
              if (messagesRef.value === el) syncSendScrollFrame(el)
            },
            onScrollSettled: () => {
              if (currentTabId.value !== tabId || messagesRef.value !== el) return
              guardAfterAutoScroll()
              saveScrollTop()
            },
          }
          onSupplementPositioned?.(el, scrollPlan)
          return
        }
        el.scrollTop = targetScrollTop
        await frame()
        if (currentTabId.value !== tabId || messagesRef.value !== el) return
      }
    }
    saveScrollTop()
    onSupplementPositioned?.(el)
  }

  // 实际执行滚动：跟底意图交给 sticky；平滑追底由 followResizeObserver 单点完成。
  // 禁止在这里先硬钉底，否则 RO 看到 gap≈0，动画被跳过。
  const doScrollIfNeeded = async () => {
    lastScrollTime = Date.now()
    await nextTick()

    if (shouldFollowBottom()) {
      if (messagesRef.value) {
        stickyFollowBottom = true
        setIsUserNearBottom(true)
        hasNewMessage.value = false
        extendScrollGrace()
        // RO 漏触发时的兜底：下一帧仍离底再追一次
        requestAnimationFrame(() => {
          const el = messagesRef.value
          if (!el || !shouldFollowBottom()) return
          if (!checkIsNearBottom()) {
            animateFollowBottom()
            guardAfterAutoScroll()
          }
        })
      }
    } else {
      scheduleReadingHint()
    }
  }

  // 智能滚动：只有用户在底部附近时才自动滚动（带节流）
  const scrollToBottomIfNeeded = async () => {
    const now = Date.now()
    
    // 节流：如果距离上次滚动时间过短，标记为待处理
    if (now - lastScrollTime < SCROLL_THROTTLE_MS) {
      if (!scrollPending) {
        scrollPending = true
        requestAnimationFrame(() => {
          scrollPending = false
          doScrollIfNeeded()
        })
      }
      return
    }
    
    await doScrollIfNeeded()
  }

  // ==================== 跟底态：内容高度变化时平滑追底 ====================
  // virtua 负责上方 item 高度修正的视区锚定，但不负责「最后一项流式长高时保持贴底」。
  // 这里只在 shouldFollowBottom 且内容变高时启动/维持指数追底。
  let followResizeObserver: ResizeObserver | null = null
  let followObservedTarget: HTMLElement | null = null
  let prevFollowContentHeight = 0

  const installFollowResizeObserver = () => {
    uninstallFollowResizeObserver()
    const el = messagesRef.value
    if (!el) return
    // Virtualizer 是滚动容器的最后一个子节点（WelcomePanel / Modal 在其前或 fixed）
    const target = el.lastElementChild as HTMLElement | null
    if (!target) return
    followObservedTarget = target
    prevFollowContentHeight = target.offsetHeight
    followResizeObserver = new ResizeObserver((entries) => {
      if (tabActive?.value === false) return
      if (!shouldFollowBottom()) return
      const newH = entries[0]?.contentRect.height ?? target.offsetHeight
      const grew = newH > prevFollowContentHeight + 0.5
      prevFollowContentHeight = newH
      if (!grew || isSendMotionActive?.()) return

      guardAfterAutoScroll()
      animateFollowBottom()
    })
    followResizeObserver.observe(target)
  }

  const uninstallFollowResizeObserver = () => {
    cancelFollowScrollAnimation()
    if (followResizeObserver && followObservedTarget) {
      followResizeObserver.unobserve(followObservedTarget)
    }
    followResizeObserver?.disconnect()
    followResizeObserver = null
    followObservedTarget = null
    prevFollowContentHeight = 0
  }

  // ==================== 容器宽度变化感知（保留） ====================
  // virtua 处理动态高度的 scroll adjustment；这里只处理宽度变化导致的 reflow。
  let containerWidthObserver: ResizeObserver | null = null
  let prevContainerWidth = 0

  const installContainerWidthObserver = () => {
    uninstallContainerWidthObserver()
    const el = messagesRef.value
    if (!el) return
    prevContainerWidth = el.clientWidth
    containerWidthObserver = new ResizeObserver(() => {
      if (tabActive?.value === false) return
      const newWidth = el.clientWidth
      if (newWidth === prevContainerWidth) return
      prevContainerWidth = newWidth

      containerReflowGuardUntil = Date.now() + CONTAINER_REFLOW_GUARD_MS

      if (turnMinHeight.value) {
        void onMessageListResize()
        return
      }
      if (!shouldFollowBottom()) return

      guardAfterAutoScroll()
      void scrollToBottom()
    })
    containerWidthObserver.observe(el)
  }

  const uninstallContainerWidthObserver = () => {
    containerWidthObserver?.disconnect()
    containerWidthObserver = null
    prevContainerWidth = 0
    containerReflowGuardUntil = 0
  }

  const onMessagesWheel = (e: WheelEvent) => {
    if (e.deltaY < 0) {
      userScrolledAway()
    }
  }

  // messagesRef 由 AiPanel 赋值；跟随它生命周期挂载/卸载观察器
  watch(messagesRef, (el, oldEl) => {
    if (oldEl === el) return
    oldEl?.removeEventListener('wheel', onMessagesWheel)
    uninstallFollowResizeObserver()
    uninstallContainerWidthObserver()
    if (el) {
      lastKnownScrollTop = el.scrollTop
      lastKnownScrollHeight = el.scrollHeight
      el.addEventListener('wheel', onMessagesWheel, { passive: true })
      requestAnimationFrame(() => {
        installFollowResizeObserver()
        installContainerWidthObserver()
      })
    }
  }, { flush: 'post' })

  // 停止生成
  const stopGeneration = async () => {
    if (currentTabId.value) {
      // 传入 tabId 只中止当前终端的请求，不影响其他终端
      await window.electronAPI.ai.abort(currentTabId.value)
      terminalStore.setAiLoading(currentTabId.value, false)
    }
  }

  // Agent 状态
  const agentState = computed((): AgentState | undefined => {
    return currentTab.value?.agentState as AgentState | undefined
  })

  const isAgentRunning = computed(() => {
    return agentState.value?.isRunning || false
  })

  const pendingConfirm = computed(() => {
    return agentState.value?.pendingConfirm
  })

  const pendingSecureInput = computed(() => {
    return agentState.value?.pendingSecureInput
  })

  const agentUserTask = computed(() => {
    return agentState.value?.userTask
  })

  // 当前执行计划 - 从 steps 中提取最新的 plan
  const currentPlan = computed((): AgentPlan | undefined => {
    const steps = agentState.value?.steps || []
    // 倒序查找最新的 plan 相关步骤
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]
      // 如果遇到 plan_archived，说明计划已被归档，当前无活跃计划
      if (step.type === 'plan_archived') {
        return undefined
      }
      // 如果遇到 plan_created 或 plan_updated 且有 plan 数据
      if ((step.type === 'plan_created' || step.type === 'plan_updated') && step.plan) {
        return step.plan as AgentPlan
      }
    }
    return undefined
  })

  // 该挂在对话顶部的几批派出去的人：还没干完的一直挂着，干完的挂到你下次说话
  const pinnedDispatchTracker = new PinnedDispatchTracker()
  const pinnedDispatches = computed((): AgentStep[] => pinnedDispatchTracker.update(agentState.value?.steps ?? [], agentState.value?.sessionId))

  // 切换任务步骤折叠状态
  const toggleStepsCollapse = (taskId: string) => {
    if (collapsedTaskIds.value.has(taskId)) {
      collapsedTaskIds.value.delete(taskId)
    } else {
      collapsedTaskIds.value.add(taskId)
    }
  }

  // 检查任务是否折叠
  const isStepsCollapsed = (taskId: string) => {
    return collapsedTaskIds.value.has(taskId)
  }

  const toggleProcessFold = (foldId: string) => {
    const next = new Set(expandedProcessFoldIds.value)
    if (next.has(foldId)) next.delete(foldId)
    else next.add(foldId)
    expandedProcessFoldIds.value = next
  }

  // 获取当前 tab 对应的 Agent 标识符（agentKey）。
  //
  // 概念模型：一个 tab = 一个 Agent + N 个终端窗格。
  //   - 终端 tab：agentKey = tab.id（稳定，不随分屏/focus 变化）
  //   - 助手 tab：agentKey = tab.agentId（前端生成的 UUID）
  //
  // 后端 AgentService 用 agentKey 在 Map 中索引 Agent 实例。Agent 内部通过每次 run 的
  // context.ptyId 知道要操作哪个窗格——窗格切换不影响 Agent 实例。
  const getAgentKey = (): string | undefined => {
    const tab = currentTab.value
    if (!tab) return undefined
    if (tab.type === 'assistant') return tab.agentId
    return tab.id
  }

  // 监听执行模式变化，实时更新运行中的 Agent
  watch(executionMode, async (newValue) => {
    const promises: Promise<unknown>[] = []

    // 远程 tab：同步到 WebChatService（运行时覆盖，不持久化）
    if (currentTab.value?.isRemote) {
      promises.push(
        window.electronAPI.webChat.setExecutionMode(newValue).catch(err => {
          log.error('Failed to sync execution mode to WebChatService:', err)
        })
      )
    }

    const key = getAgentKey()
    if (key && isAgentRunning.value) {
      promises.push(
        window.electronAPI.agent.updateConfig(key, currentTab.value?.isRemote
          ? { executionMode: newValue, autoApprovalReview: channelApproval.value === 'autoReview' }
          : { executionMode: newValue })
      )
    }

    await Promise.all(promises)
  })

  // 下拉框：普通对话改眼前这场。联络页（标了 isRemote）改的是和 IM 运行模式同一个档。
  const defaultApproval = useDefaultApproval()
  const approvalTarget: ApprovalTarget = {
    current: computed<ApprovalMode>(() => {
      if (currentTab.value?.isRemote) return channelApproval.value
      return agentState.value?.approval ?? defaultApproval.current.value
    }),
    commit: (next) => {
      const tab = currentTab.value
      if (!tab) return
      if (tab.isRemote) {
        channelApproval.value = next
        executionMode.value = executionModeOfApproval(next)
        void window.electronAPI.im.setExecutionMode(next)
        return
      }
      terminalStore.setAgentApproval(currentTabId.value, next)
      const key = getAgentKey()
      if (key) {
        window.electronAPI.agent.setApproval(key, next, tab.type === 'assistant' ? 'assistant' : 'terminal')
          .catch(err => log.warn('同步审批方式失败:', err))
      }
    },
  }

  /** 眼前这场按哪一档问（替我审批按宽松档） */
  const effectiveExecutionMode = computed<ExecutionMode>(() => executionModeOfApproval(approvalTarget.current.value))

  // 监听超时设置变化
  watch(commandTimeout, async (newValue) => {
    const key = getAgentKey()
    if (key && isAgentRunning.value) {
      await window.electronAPI.agent.updateConfig(key, { commandTimeout: newValue * 1000 })
    }
  })

  // 监听模型配置与临时思考模式变化，实时同步到 Agent
  watch([activeProfileId, activeThinkingMode], async ([newProfileId, newThinkingMode]) => {
    const key = getAgentKey()
    if (!key) return
    const patch: { profileId?: string; thinkingMode: import('@shared/types').ThinkingMode | null } = {
      thinkingMode: newThinkingMode ?? null,
    }
    if (newProfileId) {
      // 切模型即刻同步后端绑定：不再要求 Agent 正在运行——否则空闲时 IM 联络进来
      // 会沿用上一次的 profileId（表现为「联络一直粘滞 DeepSeek」）。详见 agent/SPEC.md。
      patch.profileId = newProfileId
    }
    await window.electronAPI.agent.updateConfig(key, patch)
  })

  const selectModelWithThinking = (
    profileId: string,
    thinkingMode: import('@shared/types').ThinkingMode | undefined
  ) => {
    activeProfileId.value = profileId
    activeThinkingMode.value = thinkingMode
  }
  // 按任务分组的步骤（每个任务包含：用户任务 + 步骤块 + 最终结果；历史已完结组增量缓存）
  const taskGroupsState = computed(() => {
    const allSteps = agentState.value?.steps || []
    const result = listCache.computeTaskGroups(allSteps)

    // 诊断日志：仅在远程 tab 且有变化时打印
    const tab = currentTab.value
    if (tab?.isRemote) {
      const stepTypes = allSteps.map(s => s.type)
      const userTaskCount = stepTypes.filter(t => t === 'user_task').length
      const finalResultCount = stepTypes.filter(t => t === 'final_result').length
      log.debug(`[Groups] tabId=${tab.id}, totalSteps=${allSteps.length}, groups=${result.groups.length}, userTasks=${userTaskCount}, finals=${finalResultCount}, orphaned=${result.orphanedStepCount}, stepTypes=[${stepTypes.join(',')}]`)
    }

    return result
  })

  const agentTaskGroups = computed((): AgentTaskGroup[] => taskGroupsState.value.groups)

  const isStreamingOutput = (group: AgentTaskGroup): boolean => {
    if (group.steps.length === 0) return false
    const lastStep = group.steps[group.steps.length - 1]
    if (lastStep.type === 'message' && (lastStep.isStreaming || lastStep.content.length > 0)) {
      return true
    }
    if (lastStep.type === 'waiting' || lastStep.type === 'asking' || lastStep.type === 'waiting_password') {
      return true
    }
    return false
  }

  // 用户刚点选/提交的 asking 步骤：本地立刻锁住，并在卡片下方 0ms 承接折叠行
  const answeredAskStepId = ref<string | null>(null)
  const answeredAskAt = ref<number | undefined>(undefined)
  const markAskAnswered = (stepId?: string | null) => {
    if (!stepId) return
    answeredAskStepId.value = stepId
    answeredAskAt.value = Date.now()
  }
  watch(currentTabId, () => {
    answeredAskStepId.value = null
    answeredAskAt.value = undefined
  })

  const flattenedItems = computed((): VirtualItem[] => {
    const tab = currentTab.value
    const isCompanion = tab?.type === 'assistant' && tab.agentId === COMPANION_TAB_AGENT_ID
    return listCache.computeVirtualItems({
      allSteps: agentState.value?.steps || [],
      groupsResult: taskGroupsState.value,
      debugMode: configStore.agentDebugMode,
      foldProcessByUser: configStore.foldAgentProcess && approvalTarget.current.value !== 'strict',
      isAgentRunning: isAgentRunning.value,
      preparingText: t('ai.preparing'),
      continuingText: t('ai.processFold.continuing'),
      answeredAskStepId: answeredAskStepId.value,
      answeredAskAt: answeredAskAt.value,
      expandedFoldIds: expandedProcessFoldIds.value,
      pendingConfirm: !!pendingConfirm.value,
      pendingSecureInput: !!pendingSecureInput.value,
      isCompanion,
    })
  })

  // 运行 Agent 或发送补充消息
  const runAgent = async (
    overrideMessage?: string,
    options?: {
      workbenchContext?: WorkbenchContext
      enqueue?: boolean
      queuedPayload?: FollowUpQueueItem
      /** 编辑历史消息并重新发送时的快照：不读写输入框，也不进排队队列 */
      resendPayload?: ResendMessagePayload
      /** 目标已经挂好，这句只是上墙的那句话（带着 `/goal`）：照常开跑，不再当成新命令重设一遍 */
      goalArmed?: boolean
    }
  ) => {
    const queued = options?.queuedPayload
    const resend = options?.resendPayload
    const snapshotPayload = queued ?? resend
    const hasImageData = (
      snapshotPayload ? (snapshotPayload.images?.length ?? 0) : (imageCallbacks?.getImages()?.length ?? 0)
    ) > 0
    const message = overrideMessage ?? inputText.value
    const putBackQueued = () => {
      if (!queued) return
      if (followUpQueue.value.some(entry => entry.id === queued.id)) return
      followUpQueue.value = [queued, ...followUpQueue.value]
    }
    /** 排队项没送到后台：回到队首并标成没送出去，队列停在这里，不往后开 */
    const putBackQueuedAsFailed = (reason: string) => {
      if (!queued) return
      log.warn('排队的这条没送到后台，队列先停在这里:', reason)
      followUpQueue.value = withFailedAtHead(followUpQueue.value, queued, reason)
    }
    // attachments 含已落盘图片元信息，不只是文档
    const hasAttachments = snapshotPayload
      ? (((queued?.parsedDocs?.length ?? 0) > 0) || ((snapshotPayload.attachments?.length ?? 0) > 0))
      : (
          (attachmentCallbacks?.getParsedDocs?.()?.length ?? 0) > 0 ||
          (attachmentCallbacks?.getAttachments()?.length ?? 0) > 0
        )
    if (
      (!message.trim() &&
        !hasImageData &&
        !hasAttachments &&
        !options?.workbenchContext?.selectionScope?.excerpt?.trim()) ||
      !currentTabId.value
    ) {
      putBackQueued()
      return
    }

    const tabId = currentTabId.value

    const isAssistantMode = currentTab.value?.type === 'assistant'

    // 如果 Agent 正在运行，发送补充消息而不是启动新任务
    // 用 getAgentKey() 拿 Agent 启动时绑定的稳定 key（不随激活窗格变化）
    const agentKey = getAgentKey()
    // 联络常驻线：界面旗标可能落后于后端（IM 已开工、桌面 isRunning 还没置上）。
    // 这时再走「新开一轮」会撞上 already running，回车后字就没了。
    // 编辑重发（resend）前已由 truncateBeforeStep 保证会话空闲，跳过异步检查以实现单帧原子替换、避免闪烁。
    const injectIntoCurrentRun = resend ? false : await checkInjectIntoCurrentRun()
    const compactSlash = resolveExactSlash(message)
    if (injectIntoCurrentRun) {
      // 排队项是「上一轮结束后的下一轮」，不是插进当前这场。
      // 这时若还判成「正在跑」，插进去会用已经清空的输入框，图和附件都丢，队列里也不见了。
      if (queued && !options?.enqueue) {
        putBackQueued()
        if (!isAgentRunning.value) scheduleNextFollowUp(tabId)
        return
      }
      if (compactSlash?.def.id === 'compact' && !options?.enqueue) {
        putBackQueued()
        toast.warning(t('ai.slashCompactRunning', { shortcut: queueShortcutLabel() }))
        return
      }
      if (options?.enqueue) {
        if (compactSlash?.def.id === 'compact') {
          followUpQueue.value = [
            ...followUpQueue.value,
            {
              id: `followup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              message
            }
          ]
          inputText.value = ''
          return
        }
        const attachments = attachmentCallbacks?.getAttachments() || []
        const parsedDocs = attachmentCallbacks?.getParsedDocs?.() || []
        const documentContext = await getDocumentContext()
        const images = imageCallbacks?.getImages() || []
        const previewImages = imageCallbacks?.getPreviewImages?.() || images
        const docPreviewImages = imageCallbacks?.getDocPreviewImages?.() || []
        const pendingImages = imageCallbacks?.getPendingImages?.() || []
        followUpQueue.value = [
          ...followUpQueue.value,
          {
            id: `followup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            message,
            images: images.length > 0 ? images : undefined,
            previewImages: previewImages.length > 0 ? previewImages : undefined,
            docPreviewImages: docPreviewImages.length > 0 ? docPreviewImages : undefined,
            pendingImages: pendingImages.length > 0 ? pendingImages : undefined,
            attachments: attachments.length > 0 ? attachments : undefined,
            parsedDocs: parsedDocs.length > 0 ? parsedDocs.map(d => ({ ...d })) : undefined,
            documentContext: documentContext || undefined,
            workbenchContext: options.workbenchContext
          }
        ]
        inputText.value = ''
        if (attachments.length > 0 || parsedDocs.length > 0) attachmentCallbacks?.clearAttachments()
        if (images.length > 0 || attachments.some(a => a.imagePathOnly)) imageCallbacks?.clearImages()
        return
      }

      if (!agentKey) return

      inputText.value = ''

      // 收集附件元信息、文档内容、图片（与新任务路径对齐）
      const supplementAttachments = attachmentCallbacks?.getAttachments() || []
      const images = imageCallbacks?.getImages() || []
      const previewImages = imageCallbacks?.getPreviewImages?.() || images
      const docPreviewImages = imageCallbacks?.getDocPreviewImages?.() || []
      const pendingImagesSnapshot = imageCallbacks?.getPendingImages?.() || []
      const optimisticId = `__optimistic_user_supplement_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const parsedDocs = attachmentCallbacks?.getParsedDocs?.() || []

      // 输入框这边已经清掉了，先上墙，避免等 IPC / 步骤回调期间对话里什么都没有
      onSupplementFlight?.(optimisticId)
      terminalStore.addAgentStep(tabId, {
        id: optimisticId,
        type: 'user_supplement',
        content: message,
        images: previewImages.length > 0 ? previewImages : undefined,
        docPreviewImages: docPreviewImages.length > 0 ? docPreviewImages : undefined,
        attachments: supplementAttachments.length > 0 ? supplementAttachments : undefined,
        timestamp: Date.now(),
      })
      void revealSupplement(tabId, optimisticId)

      let documentContext = ''
      try {
        documentContext = await getDocumentContext()
      } catch (err) {
        log.warn('读取附件文档失败:', err)
      }
      // 这句话连同图和附件已经取走：送到了就在对话里，没送到就整份排到下一轮，输入框都不再留
      if (supplementAttachments.length > 0 || parsedDocs.length > 0) attachmentCallbacks?.clearAttachments()
      if (images.length > 0 || supplementAttachments.some(a => a.imagePathOnly)) imageCallbacks?.clearImages()

      const said = await sayAsSupplement(tabId, {
        message,
        attachments: supplementAttachments,
        documentContext,
        images,
        previewImages,
        docPreviewImages,
        workbenchContext: options?.workbenchContext
      })

      if (!said.delivered) {
        // 后台没收到：对话里不留一句 AI 没听见的话，连同图和附件还给输入框
        onSupplementFlight?.(null)
        terminalStore.removeOptimisticAgentSteps(tabId, [optimisticId])
        handBackUndelivered(said.reason, {
          message,
          images: images.length > 0 ? images : undefined,
          previewImages: previewImages.length > 0 ? previewImages : undefined,
          pendingImages: pendingImagesSnapshot.length > 0 ? pendingImagesSnapshot : undefined,
          attachments: supplementAttachments.length > 0 ? supplementAttachments : undefined,
          parsedDocs: parsedDocs.length > 0 ? parsedDocs.map(doc => ({ ...doc })) : undefined,
        })
      }
      return
    }

    if (compactSlash?.def.id === 'compact') {
      if (!queued) inputText.value = ''
      const result = await compactContext(compactSlash.hint)
      if (!result.ok) {
        if (result.reason === 'running') {
          putBackQueued()
          toast.warning(t('ai.slashCompactRunning', { shortcut: queueShortcutLabel() }))
        } else if (result.reason === 'failed') {
          toast.error(t('ai.slashCompactFailed'))
        } else {
          toast.info(t('ai.slashCompactEmpty'))
        }
      }
      return
    }

    if (compactSlash?.def.id === 'goal' && !options?.goalArmed) {
      if (!queued) inputText.value = ''
      await handleGoalSlash(compactSlash.hint)
      return
    }

    const startTime = Date.now()

    // 并发软上限检查：超过 MAX_CONCURRENT_AGENTS 时提示用户，但不强制阻止
    if (terminalStore.isAtConcurrencyLimit) {
      log.warn(`[concurrency] running=${terminalStore.runningAgentCount}, at limit, continuing anyway`)
      // toast 提示由调用方决定是否显示；这里仅记录日志，不阻塞手动操作
    }

    // 新任务开始，重置 TTS（会停止旧播报）
    if (shouldAutoSpeak.value) {
      tts.startNewTask()
    }

    const target = resolveSayTarget(tabId)
    // 终端还在连接、甚至连不上时可以没有可用窗格——对话照样开跑，不能把字悄悄扔掉
    if (!target || !target.hasWindowContext) {
      log.error('无法获取终端上下文')
      // 话没送出去：排队项标成没送出去留在队首，普通发送放回输入框（图和附件还在输入框里没动）
      if (queued) putBackQueuedAsFailed(t('ai.unknownError'))
      else handBackUndelivered(t('ai.unknownError'), { message })
      return
    }

    if (!snapshotPayload) {
      inputText.value = ''
    }

    // 同步收集附件/图片（不阻塞 UI）；排队项与编辑重发只认快照，绝不回读输入框
    // ——否则排队/重发期间用户输入框里的草稿和图会被错挂到这条任务上
    const images = snapshotPayload ? (snapshotPayload.images ?? []) : (imageCallbacks?.getImages() || [])
    const previewImages = snapshotPayload
      ? (snapshotPayload.previewImages ?? [])
      : (imageCallbacks?.getPreviewImages?.() || images)
    const docPreviewImages = snapshotPayload
      ? (snapshotPayload.docPreviewImages ?? [])
      : (imageCallbacks?.getDocPreviewImages?.() || [])
    // 图片路径挂在待发预览上；必须先取附件再清预览，否则路径到不了模型
    const attachments = snapshotPayload ? (snapshotPayload.attachments ?? []) : (attachmentCallbacks?.getAttachments() || [])
    // 没送达时要把输入框原样还回去：清掉之前先留一份待发图片和完整文档的快照
    const pendingImagesSnapshot = snapshotPayload
      ? (queued?.pendingImages ?? previewImages)
      : (imageCallbacks?.getPendingImages?.() || [])
    const parsedDocsSnapshot = snapshotPayload
      ? (queued?.parsedDocs ?? [])
      : (attachmentCallbacks?.getParsedDocs?.() || [])
    if (!snapshotPayload && (images.length > 0 || attachments.some(a => a.imagePathOnly))) {
      imageCallbacks?.clearImages()
    }
    // getDocumentContext 依赖 uploadedDocs，须在其完成后再 clearAttachments

    // 排队项先确认后台已经空出来。还占着就放回队列，不要先上墙再停住。
    if (queued) {
      const busyKey = getAgentKey()
      if (busyKey && await isBackendRunActive(busyKey)) {
        putBackQueued()
        scheduleNextFollowUp(tabId, 400)
        return
      }
    }

    // 立即进入运行态 + 乐观 user_task，用户消息与「正在准备...」零等待上墙
    // 上一轮的收尾若晚到，不能把这一轮的「正在跑」清掉，否则排队会以为又空了再开一条。
    const epoch = ++agentRunEpoch
    if (resend?.truncatedSteps) {
      terminalStore.replaceAgentSteps(tabId, resend.truncatedSteps, resend.sessionId)
    } else {
      activeTurnAnchorRatio = NEW_TURN_ANCHOR_RATIO
      terminalStore.clearAgentState(tabId, true)
    }
    const stableAgentKey = isAssistantMode
      ? currentTab.value?.agentId
      : tabId
    terminalStore.setAgentRunning(tabId, true, stableAgentKey, message)
    terminalStore.setPanelRunOpen(tabId, true)
    const optimisticUserStepId = `__optimistic_user_task_${startTime}`
    // 先按住本轮回复，再写入提问。反过来的话「正在准备」会先占一行，历史抖 20 像素。
    if (sendMotionPending?.()) onNewTurnHeld?.()
    terminalStore.addAgentStep(tabId, {
      id: optimisticUserStepId,
      type: 'user_task',
      content: message,
      images: previewImages.length > 0 ? previewImages : undefined,
      docPreviewImages: docPreviewImages.length > 0 ? docPreviewImages : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: startTime,
    })
    if (resend?.keepInPlace) {
      // 被编辑的消息已在视口中且 turnMinHeight 已提前撑住，原地保持滚动位置不跳动
      guardAfterAutoScroll()
      cancelFollowScrollAnimation()
      const el = messagesRef.value
      if (el) {
        lastKnownScrollTop = el.scrollTop
        lastKnownScrollHeight = el.scrollHeight
      }
      saveScrollTop()
    } else {
      void scrollNewTurnToTop(tabId)
    }

    // 异步上下文在 UI 反馈之后并行获取，不阻塞首屏。
    // 放进同一段收尾里：这里失败也要把「正在跑」清掉，否则排队会一直等下去。
    let requeueBecauseBusy = false
    let supplementedInstead = false
    // 发送调用有了回应（哪怕是失败结果）才算送到后台；之前出错都是话没到
    let delivered = false
    let undelivered = false
    const showTurnFailure = (content: string) => {
      const steps = agentState.value?.steps || []
      if (!turnFailureAlreadyVisible(steps, optimisticUserStepId)) {
        terminalStore.addAgentStep(tabId, {
          id: `final_result_${Date.now()}`,
          type: 'final_result',
          content,
          timestamp: Date.now()
        })
      }
      terminalStore.setAgentFinalResult(tabId, content)
    }
    try {
      const [hostId, documentContext] = await Promise.all([
        getHostIdByTabId(tabId),
        snapshotPayload
          ? Promise.resolve(snapshotPayload.documentContext || '')
          : getDocumentContext()
      ])

      if (!snapshotPayload && attachments.length > 0) {
        attachmentCallbacks?.clearAttachments()
      }

      // 首次运行时自动探测主机信息（后台执行，不阻塞）
      autoProbeHostProfile().catch(e => {
        log.warn('主机探测失败:', e)
      })

      const result = await sayToConversation(target, message, {
        hostId,
        documentContext,
        images,
        previewImages,
        docPreviewImages,
        attachments,
        workbenchContext: options?.workbenchContext,
      })
      delivered = true
      // 那场其实还在跑（别处刚让它动起来）：这句已补进当前一轮，正式步骤会自己上墙，运行态由那一轮收尾
      if (result.success && result.outcome === 'supplemented') {
        supplementedInstead = true
      } else if (!result.success) {
        const busyKey = getAgentKey()
        if (queued && busyKey && await isBackendRunActive(busyKey)) {
          requeueBecauseBusy = true
          putBackQueued()
        } else {
          const finalContent = result.aborted
            ? t('ai.taskAbortedMessage')
            : t('ai.agentExecutionFailed', { error: result.error })
          showTurnFailure(finalContent)
        }
      } else if (result.result) {
        terminalStore.setAgentFinalResult(tabId, result.result)
      }
    } catch (error) {
      log.error('Agent 运行失败:', error)
      const raw = error instanceof Error ? error.message : String(error || '')
      const busyKey = getAgentKey()
      // 话没到后台是真故障，优先于「后台还忙就等一等」——否则会不停自动重试同一条
      if (delivered && queued && busyKey && await isBackendRunActive(busyKey)) {
        requeueBecauseBusy = true
        putBackQueued()
      } else if (!delivered) {
        // 话没到后台：对话里撤掉这句，排队项留在队首等处理，普通发送还给输入框
        undelivered = true
        terminalStore.removeOptimisticAgentSteps(tabId, [optimisticUserStepId])
        const reason = describeSendFailure(error, t('ai.agentIpcFailed'), t('ai.unknownError'))
        if (queued) {
          putBackQueuedAsFailed(reason)
        } else {
          handBackUndelivered(reason, {
            message,
            images: images.length > 0 ? images : undefined,
            previewImages: previewImages.length > 0 ? previewImages : undefined,
            pendingImages: pendingImagesSnapshot.length > 0 ? pendingImagesSnapshot : undefined,
            attachments: attachments.length > 0 ? attachments : undefined,
            parsedDocs: parsedDocsSnapshot.length > 0 ? parsedDocsSnapshot : undefined,
          })
        }
      } else {
        // IPC 序列化失败等不应把脏堆栈甩给用户（对齐 AiSettings testConnectionFailed）
        const isIpcNoise =
          raw.includes('Error invoking remote method') ||
          (raw.includes('SyntaxError') && raw.includes('is not valid JSON'))
        const errorMessage = isIpcNoise ? t('ai.agentIpcFailed') : (raw || t('ai.unknownError'))
        showTurnFailure(t('ai.agentRunError', { error: errorMessage }))
      }
    } finally {
      // 上一轮的收尾若晚于下一轮开工，不能清掉下一轮的运行态
      if (epoch === agentRunEpoch && supplementedInstead) {
        terminalStore.removeOptimisticAgentSteps(tabId, [optimisticUserStepId])
      } else if (epoch === agentRunEpoch) {
        if (requeueBecauseBusy || undelivered) {
          terminalStore.removeOptimisticAgentSteps(tabId, [optimisticUserStepId])
        } else {
          // 只固化这一轮自己的临时任务。别的临时消息还在等它自己的正式步骤，不能改掉编号。
          terminalStore.commitOptimisticAgentSteps(tabId, optimisticUserStepId)
        }
        finalizeAgentRunWithScrollSettle(tabId, true)
      }
    }

    if (requeueBecauseBusy && epoch === agentRunEpoch) {
      scheduleNextFollowUp(tabId, 400)
    }

    if (epoch === agentRunEpoch) {
      await scrollToBottomIfNeeded()
    }
  }

  /** 为保留的本地文档/文件夹附件重新构建 documentContext 及嵌入图片（文件不存在时保留路径元信息） */
  const buildResendDocumentAssets = async (attachments?: AttachmentInfo[]): Promise<{
    documentContext: string
    docPreviewImages: string[]
    allDocImages: string[]
  }> => {
    if (!attachments?.length) {
      return { documentContext: '', docPreviewImages: [], allDocImages: [] }
    }
    const targetFiles = attachments.filter(a => !!a.filePath && a.fileType !== 'image')
    if (targetFiles.length === 0) {
      return { documentContext: '', docPreviewImages: [], allDocImages: [] }
    }
    try {
      const parsed: Array<{
        filename: string
        filePath?: string
        fileType: string
        content: string
        fileSize: number
        parseTime: number
        pageCount?: number
        totalPages?: number
        images?: string[]
        metadata?: Record<string, string>
        error?: string
      }> = []
      for (const file of targetFiles) {
        if (file.fileType === 'folder') {
          parsed.push({
            filename: file.filename,
            filePath: file.filePath,
            fileType: 'folder',
            content: '',
            fileSize: 0,
            parseTime: 0,
          })
          continue
        }
        try {
          const doc = await window.electronAPI.document.parse({
            name: file.filename,
            path: file.filePath!,
            size: file.fileSize || 0,
          })
          if (doc) parsed.push(doc)
        } catch (err) {
          log.warn('重发消息时重新解析附件失败，降级为路径元信息:', file.filename, err)
          parsed.push({
            filename: file.filename,
            filePath: file.filePath,
            fileType: file.fileType || 'unknown',
            content: '',
            fileSize: file.fileSize || 0,
            parseTime: 0,
          })
        }
      }
      if (parsed.length === 0) {
        return { documentContext: '', docPreviewImages: [], allDocImages: [] }
      }
      const textContext = await window.electronAPI.document.formatAsContext(parsed)
      const docPreviewImages: string[] = []
      const allDocImages: string[] = []
      const imageHints: string[] = []
      for (const d of parsed) {
        if (d.images && d.images.length > 0) {
          allDocImages.push(...d.images)
          if (d.fileType === 'pdf') {
            docPreviewImages.push(...d.images)
            const totalPages = d.totalPages || d.pageCount || 0
            const pathHint = d.filePath ? `，路径: ${d.filePath}` : ''
            const pageDesc = d.images.length >= totalPages
              ? `全部 ${totalPages} 页已作为图片附上`
              : `前 ${d.images.length} 页已作为图片附上（共 ${totalPages} 页）。如需查看更多页面，使用 pdf_view_page 工具`
            imageHints.push(`[扫描版 PDF: ${d.filename}${pathHint}，${pageDesc}]`)
          } else {
            const pathHint = d.filePath ? `，路径: ${d.filePath}` : ''
            imageHints.push(`[${d.filename}${pathHint}，文档正文中包含 ${d.images.length} 张图片已附上]`)
          }
        }
      }
      const documentContext = [textContext, imageHints.join('\n')].filter(Boolean).join('\n\n')
      return { documentContext, docPreviewImages, allDocImages }
    } catch (err) {
      log.warn('构建重发文档上下文失败:', err)
      return { documentContext: '', docPreviewImages: [], allDocImages: [] }
    }
  }

  /**
   * 编辑历史消息并重新发送：
   * 1. 若会话运行中，后端先中止并等待收尾；
   * 2. 原地截断该消息（user_task 或 user_supplement）及其之后的全部步骤与上下文；
   * 3. 用编辑后的内容在同一会话中重新发送。
   */
  const editAndResendMessage = async (
    stepId: string,
    payload: {
      message: string
      images?: string[]
      docPreviewImages?: string[]
      attachments?: AttachmentInfo[]
    }
  ): Promise<boolean> => {
    const tabId = currentTabId.value
    const tab = currentTab.value
    if (!tabId || !tab) return false

    const trimmed = payload.message.trim()
    const hasImages = (payload.images?.length ?? 0) > 0
    const hasAttachments = (payload.attachments?.length ?? 0) > 0
    if (!trimmed && !hasImages && !hasAttachments) return false

    const agentKey = getAgentKey()
    if (!agentKey) return false
    if (!resolveSayTarget(tabId)?.hasWindowContext) return false

    const surface: 'assistant' | 'terminal' = tab.type === 'assistant' ? 'assistant' : 'terminal'
    tts.stop()

    // 历史图片（含 sft-local://history-image/...）由主进程在 agent:say 中直接读盘转 dataURL，
    // 渲染进程只需重新解析保留的本地文档/文件夹附件
    const hasRetainedPdf = (payload.attachments ?? []).some(a => a.fileType === 'pdf')
    const resolvedPreviewImages = (payload.images ?? []).filter(Boolean)
    const fallbackDocPreviewImages = hasRetainedPdf ? (payload.docPreviewImages ?? []).filter(Boolean) : []
    const docAssets = await buildResendDocumentAssets(payload.attachments)

    const truncateRes = await window.electronAPI.agent.truncateBeforeStep({
      agentKey,
      stepId,
      sessionId: agentState.value?.sessionId,
      surface,
    })

    if (!truncateRes.success) {
      toast.error(truncateRes.error || t('ai.editResend.failed'))
      return false
    }

    // 尽量保留未截断前缀的原对象引用，避免未改动的历史步骤全量换引用触发重渲染
    const prevSteps = agentState.value?.steps || []
    let prefixMatches = prevSteps.length >= truncateRes.steps.length
    if (prefixMatches) {
      for (let i = 0; i < truncateRes.steps.length; i++) {
        if (prevSteps[i].id !== truncateRes.steps[i].id) {
          prefixMatches = false
          break
        }
      }
    }
    const preservedSteps = prefixMatches
      ? prevSteps.slice(0, truncateRes.steps.length)
      : truncateRes.steps

    // 在修改 steps 之前，根据被编辑消息当前的位置同步锁定 turnMinHeight，
    // 防止截断瞬间 scrollHeight 骤降导致浏览器强行 clamp scrollTop（整屏闪跳）。
    let keepInPlace = false
    const el = messagesRef.value
    const scroller = scrollerRef?.value
    if (el && scroller) {
      const targetItemIdx = flattenedItems.value.findIndex(item =>
        (item.type === 'user_task' && item.group?.id === stepId)
        || (item.type === 'step' && item.step?.id === stepId)
      )
      if (targetItemIdx >= 0) {
        const style = getComputedStyle(el)
        const paddingTop = parseFloat(style.paddingTop) || 0
        const paddingBottom = parseFloat(style.paddingBottom) || 0
        const itemOffset = scroller.getItemOffset(targetItemIdx)
        const topInViewport = itemOffset + paddingTop - el.scrollTop
        if (topInViewport >= 0 && topInViewport <= el.clientHeight - 160 && el.clientHeight > 0) {
          keepInPlace = true
          activeTurnAnchorRatio = Math.max(0, Math.min(0.8, topInViewport / el.clientHeight))
        } else {
          activeTurnAnchorRatio = NEW_TURN_ANCHOR_RATIO
        }
        turnMinHeight.value = turnMinHeightForAnchor(
          itemOffset,
          el.clientHeight,
          paddingBottom,
          activeTurnAnchorRatio,
        )
      }
    }

    const finalDocPreviewImages = docAssets.docPreviewImages.length > 0
      ? docAssets.docPreviewImages
      : fallbackDocPreviewImages
    const finalAllDocImages = docAssets.allDocImages.length > 0
      ? docAssets.allDocImages
      : fallbackDocPreviewImages
    const allImages = [...resolvedPreviewImages, ...finalAllDocImages]
    const resendPayload: ResendMessagePayload = {
      message: payload.message,
      images: allImages.length > 0 ? allImages : undefined,
      previewImages: resolvedPreviewImages.length > 0 ? resolvedPreviewImages : undefined,
      docPreviewImages: finalDocPreviewImages.length > 0 ? finalDocPreviewImages : undefined,
      attachments: payload.attachments?.length ? payload.attachments.map(a => ({ ...a })) : undefined,
      documentContext: docAssets.documentContext || undefined,
      truncatedSteps: preservedSteps,
      sessionId: truncateRes.sessionId,
      keepInPlace,
    }

    // 同步进入截断 + 新乐观 user_task 上墙，不阻塞关闭编辑态
    void runAgent(payload.message, { resendPayload })
    return true
  }

  const abortAgent = async () => {
    tts.stop()
    const agentKey = getAgentKey()
    if (!agentKey) return

    try {
      await window.electronAPI.agent.abort(agentKey)
    } catch (error) {
      log.error('中止 Agent 失败:', error)
    }
  }

  const removeFollowUp = (id: string) => {
    const wasEditing = editingFollowUpId.value === id
    if (wasEditing) {
      editingFollowUpId.value = null
      editingFollowUpSnapshot.value = null
    }
    const wasFailed = !!followUpQueue.value.find(item => item.id === id)?.failed
    followUpQueue.value = followUpQueue.value.filter(item => item.id !== id)
    const tabId = currentTabId.value
    if ((wasEditing || wasFailed) && tabId && !isAgentRunning.value) scheduleNextFollowUp(tabId)
  }

  /** 重试没送出去的那一条：摘掉标记、挪到队首，空闲就马上开；还在忙就等这一轮结束后接着往下走。 */
  const retryFollowUp = (id: string) => {
    const item = followUpQueue.value.find(entry => entry.id === id)
    if (!item?.failed || item.editing) return
    followUpQueue.value = withRetried(followUpQueue.value, id)
    const tabId = currentTabId.value
    if (tabId && !isAgentRunning.value) scheduleNextFollowUp(tabId)
  }

  const takeFollowUp = (id: string): FollowUpQueueItem | undefined => {
    const item = followUpQueue.value.find(entry => entry.id === id)
    if (!item) return undefined
    followUpQueue.value = followUpQueue.value.filter(entry => entry.id !== id)
    return item
  }

  const isBackendAgentBusy = async (key: string): Promise<boolean> => {
    try {
      const phase = await window.electronAPI.agent.getExecutionPhase(key)
      const name = typeof phase === 'string' ? phase : phase?.phase
      return !!name && name !== 'idle'
    } catch {
      return false
    }
  }

  /** 上一轮的 run 对象还在，但已经收场时阶段不会回到空闲；这里只看它是不是还在跑。 */
  const isBackendRunActive = async (key: string): Promise<boolean> => {
    try {
      const status = await window.electronAPI.agent.getStatus(key) as { isRunning?: boolean } | undefined
      return status?.isRunning === true
    } catch {
      return false
    }
  }

  const handleGoalSlash = async (hint: string): Promise<void> => {
    const agentKey = getAgentKey()
    const tab = currentTab.value
    if (!agentKey || !tab || tab.agentId === COMPANION_TAB_AGENT_ID) {
      toast.warning(t('goal.onlyTask'))
      return
    }
    const action = {
      agentKey,
      sessionId: agentState.value?.sessionId,
      terminalType: tab.type,
      sshHost: tab.sshConfig?.host,
    }
    const parsed = parseGoalHint(hint)
    if (parsed.kind === 'status') {
      const current = await window.electronAPI.goal.get(agentKey, action.sessionId)
      toast.info(current ? t('goal.statusLine', {
        status: t(`goal.status.${current.status}`),
        tokens: current.tokenBudget !== undefined ? `${current.tokensUsed}/${current.tokenBudget}` : String(current.tokensUsed),
        objective: current.objective,
      }) : t('goal.noneHint'))
      return
    }
    if (parsed.kind === 'pause') {
      const result = await window.electronAPI.goal.pause(action)
      if (result.ok) {
        rememberLiveGoalFor([agentKey, tab.id], result.goal)
        toast.success(t('goal.paused'))
      } else {
        toast.error(t('goal.actionFailed'))
      }
      return
    }
    if (parsed.kind === 'resume') {
      const result = await window.electronAPI.goal.resume({ ...action, profileId: configStore.activeAiProfileId })
      if (result.ok) {
        rememberLiveGoalFor([agentKey, tab.id], result.goal)
        toast.success(t('goal.resumed'))
      } else {
        toast.error(t('goal.actionFailed'))
      }
      return
    }
    if (parsed.kind === 'clear') {
      if (goalClearNeedsConfirm(liveGoalOfAny([agentKey, tab.id]))) {
        const ok = await showConfirm({
          title: t('goal.clear'),
          message: t('goal.clearConfirm'),
          type: 'danger',
          confirmText: t('goal.clear'),
          cancelText: t('common.cancel'),
        })
        if (!ok) return
      }
      const result = await window.electronAPI.goal.clear(action)
      if (result.ok) {
        rememberLiveGoalFor([agentKey, tab.id], null)
        toast.success(t('goal.cleared'))
      } else {
        toast.error(t('goal.actionFailed'))
      }
      return
    }
    if (parsed.kind === 'edit') {
      if (!parsed.objective) {
        toast.warning(t('goal.editNeedText'))
        return
      }
      const result = await window.electronAPI.goal.edit({ ...action, objective: parsed.objective })
      if (result.ok) {
        rememberLiveGoalFor([agentKey, tab.id], result.goal)
        toast.success(t('goal.edited'))
      } else {
        toast.error(t('goal.actionFailed'))
      }
      return
    }

    const objective = parsed.objective
    const existing = await window.electronAPI.goal.get(agentKey, action.sessionId)
    let replace = false
    if (goalReplaceNeedsConfirm(existing)) {
      replace = await showConfirm({
        title: t('slash.goalDesc'),
        message: t('goal.replaceConfirm'),
        confirmText: t('common.confirm'),
        cancelText: t('common.cancel'),
      })
      if (!replace) return
    }
    const result = await window.electronAPI.goal.set({
      ...action,
      objective,
      replace,
    })
    if (!result.ok) {
      toast.error(t('goal.setFailed'))
      return
    }
    rememberLiveGoalFor([agentKey, tab.id, tab.agentId].filter((key): key is string => !!key), result.goal)
    terminalStore.setAgentGoal(tab.id, result.goal)
    revealLiveGoal(agentKey)
    const goalDef = exactSlashCommand('goal')
    await runAgent(goalDef ? formatSlashInvocation(goalDef, objective) : `/goal ${objective}`, { goalArmed: true })
  }

  const compactContext = async (hint?: string): Promise<
    | { ok: true; freedTokens: number }
    | { ok: false; reason: 'running' | 'empty' | 'failed' }
  > => {
    const agentKey = getAgentKey()
    const tab = currentTab.value
    const tabId = currentTabId.value
    // 联络页也标了 isRemote（为了不进普通助手列表），但它是本机这场对话，要能压。
    // 真正的远程 Gateway 页没有本地上下文，仍然直接说没什么可压。
    const companion = tab?.agentId === COMPANION_TAB_AGENT_ID
    if (!agentKey || !tab || !tabId || (tab.isRemote && !companion)) return { ok: false, reason: 'empty' }
    if (isAgentRunning.value) return { ok: false, reason: 'running' }
    const extra = hint?.trim()
    const title = extra
      ? `${t('ai.toolNames.compress_context')}：${extra}`
      : t('ai.toolNames.compress_context')
    const epoch = ++agentRunEpoch
    terminalStore.setAgentRunning(tabId, true, agentKey, title)
    try {
      return await window.electronAPI.agent.compactContext({
        agentKey,
        sessionId: agentState.value?.sessionId,
        sessionStartTime: agentState.value?.sessionStartTime,
        terminalType: tab.type,
        sshHost: tab.sshConfig?.host,
        hint
      })
    } finally {
      if (epoch === agentRunEpoch) {
        terminalStore.finalizeAgentRunState(tabId)
        if (!isAgentRunning.value) scheduleNextFollowUp(tabId)
      }
    }
  }

  /** 这句话在界面上按「补进当前这场」显示，还是按「开新一轮」显示。只管显示，实际怎样由那场对话决定。 */
  const checkInjectIntoCurrentRun = async (): Promise<boolean> => {
    if (isAgentRunning.value) return true
    const key = getAgentKey()
    if (!key) return false
    // 联络常驻线：界面旗标可能落后于后端（IM 已开工、桌面 isRunning 还没置上）
    if (currentTab.value?.agentId === COMPANION_TAB_AGENT_ID) {
      return agentTaskGroups.value.some(group => group.isCurrentTask) && await isBackendAgentBusy(key)
    }
    // 别处（联络替你交代、另一个界面）已经让这场跑起来了
    return isBackendRunActive(key)
  }

  /**
   * 这场对话说话要带的东西：哪场（agentKey）、什么形态、只有窗口才知道的上下文。
   * 助手会话必须自报形态——漏了它，落盘的会话形态会被兜底成「本地终端」。
   * 终端拿不到可用窗格时 hasWindowContext=false，只带形态（补话照样能送到）。
   */
  const resolveSayTarget = (tabId: string): {
    agentKey: string
    surface: 'assistant' | 'terminal'
    context: AgentContext
    hasWindowContext: boolean
  } | undefined => {
    const tab = currentTab.value
    if (!tab) return undefined
    if (tab.type === 'assistant') {
      if (!tab.agentId) return undefined
      const hosted = terminalStore.getAgentContext(tabId)
      const hostedPtyId = terminalStore.getActivePtyId(tab)
      return {
        agentKey: tab.agentId,
        surface: 'assistant',
        hasWindowContext: true,
        context: {
          mode: (hosted?.mode === 'split' && (hosted.panes?.length ?? 0) > 1) ? 'split' : 'single',
          terminalOutput: hosted?.terminalOutput ?? [],
          systemInfo: hosted?.systemInfo ?? getLocalSystemInfo(),
          terminalType: 'assistant',
          ...(hostedPtyId ? { ptyId: hostedPtyId } : {}),
          ...(hosted && 'panes' in hosted && hosted.panes
            ? { panes: hosted.panes, activePaneId: hosted.activePaneId }
            : {}),
        },
      }
    }
    // agentKey = tabId（Agent 索引主键），context.ptyId = 当前激活窗格（Agent 操作目标），两者不耦合
    const terminalContext = terminalStore.getAgentContext(tabId)
    return {
      agentKey: tabId,
      surface: 'terminal',
      hasWindowContext: !!terminalContext,
      context: terminalContext ?? { terminalOutput: [], systemInfo: getLocalSystemInfo(), terminalType: tab.type },
    }
  }

  /** 往这场对话里说一句。补进当前一轮还是开新一轮由那场决定，返回实际发生的那种。 */
  const sayToConversation = (
    target: NonNullable<ReturnType<typeof resolveSayTarget>>,
    message: string,
    input: {
      hostId?: string
      documentContext?: string
      images?: string[]
      previewImages?: string[]
      docPreviewImages?: string[]
      attachments?: AttachmentInfo[]
      workbenchContext?: WorkbenchContext
    }
  ) => {
    const tab = currentTab.value
    // 排队项是从响应式队列里取出来的代理对象，直接过 IPC 会整句送不出去
    const images = toIpcPlain(input.images ?? [])
    const docPreviewImages = input.docPreviewImages ? toIpcPlain(input.docPreviewImages) : []
    // 没单独给显示图时默认全部显示；但带着文档页面图时，全部图里含页面图，不能当成用户贴的都显示出来
    const previewImages = input.previewImages
      ? toIpcPlain(input.previewImages)
      : (docPreviewImages.length > 0 ? [] : images)
    const attachments = toIpcPlain(input.attachments)
    const workbenchContext = toIpcPlain(input.workbenchContext)
    // workbenchPrompt 对所有工作台类型都需要注入（local/ssh/assistant 各有专属 prompt；companion 当前无）
    const workbenchPrompt = tab ? resolveWorkbenchAgentPrompt(resolveWorkbenchKind(tab), tab) : undefined
    terminalStore.noteUserSpoke(agentState.value?.sessionId)
    return window.electronAPI.agent.say({
      agentKey: target.agentKey,
      surface: target.surface,
      message,
      context: {
        ...target.context,
        hostId: input.hostId,
        ...(target.surface === 'assistant'
          ? { remoteChannel: tab?.remoteChannel }
          : { sshHost: tab?.sshConfig?.host }),
        documentContext: input.documentContext,
        images: images.length > 0 ? images : undefined,
        previewImages: previewImages.length < images.length ? previewImages : undefined,
        docPreviewImages: docPreviewImages.length > 0 ? docPreviewImages : undefined,
        attachments: attachments?.length ? attachments : undefined,
        sessionId: agentState.value?.sessionId,
        sessionStartTime: agentState.value?.sessionStartTime,
        ...(workbenchPrompt ? { workbenchPrompt } : {}),
        ...(workbenchContext ? { workbenchContext } : {}),
      },
      // 审批方式记在那场对话上。联络和 IM 用同一个档。
      config: {
        ...(tab?.isRemote ? {
          executionMode: executionModeOfApproval(channelApproval.value),
          autoApprovalReview: channelApproval.value === 'autoReview',
        } : {}),
        commandTimeout: commandTimeout.value * 1000,
      },
      profileId: activeProfileId.value || undefined,
      thinkingMode: activeThinkingMode.value ?? null,
    })
  }

  /**
   * 界面已按补话显示的一句送进这场。送到后端就算送达（delivered）；发送调用本身出错才是没送达，带回原因交由调用方还给用户。
   * 后端回失败（补话本身不会失败）是那一轮开了却报错或被中止：这句已被那一轮接走、错误已显示在对话里，不能再重发。
   */
  const sayAsSupplement = async (tabId: string, payload: {
    message: string
    attachments?: AttachmentInfo[]
    documentContext?: string
    images?: string[]
    previewImages?: string[]
    docPreviewImages?: string[]
    workbenchContext?: WorkbenchContext
  }): Promise<{ delivered: true } | { delivered: false; reason: string }> => {
    const target = resolveSayTarget(tabId)
    if (!target) return { delivered: false, reason: t('ai.unknownError') }
    try {
      const hostId = await getHostIdByTabId(tabId)
      const result = await sayToConversation(target, payload.message, { hostId, ...payload })
      if (!result.success) log.warn('补话落成了新一轮且未成功:', result.error)
      return { delivered: true }
    } catch (err) {
      log.warn('插入补充消息失败:', err)
      return { delivered: false, reason: describeSendFailure(err, t('ai.agentIpcFailed'), t('ai.unknownError')) }
    }
  }

  /** 普通发送没送达：话还给输入框，提示原因。没有输入框可还时才退到队列最前面标成没送出去。 */
  const handBackUndelivered = (reason: string, draft: HandBackDraft) => {
    log.warn('这句话没送到后台:', reason)
    // 输入框正被拿来改排队项时不能往里放，否则两句话会混在一起存回那条排队项
    if (handBackToComposer && !editingFollowUpId.value) {
      handBackToComposer(draft)
      toast.warning(t('ai.sendNotDelivered', { reason }))
      return
    }
    followUpQueue.value = [{
      id: `followup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ...draft,
      failed: { reason },
    }, ...followUpQueue.value]
  }

  /** 追加进当前这场还在跑的对话；不中止任务、不另起一轮。 */
  const appendToCurrentConversation = async (payload: {
    message: string
    attachments?: AttachmentInfo[]
    documentContext?: string
    images?: string[]
    workbenchContext?: WorkbenchContext
    silent?: boolean
  }): Promise<boolean> => {
    const agentKey = getAgentKey()
    if (!agentKey) return false
    return window.electronAPI.agent.addMessage(
      agentKey,
      payload.message,
      payload.attachments,
      payload.documentContext,
      payload.images,
      payload.workbenchContext,
      payload.silent
    )
  }

  let followUpDrainTimer: ReturnType<typeof setTimeout> | null = null
  let followUpDrainInFlight = false
  /** 后开的一轮序号更大。先结束的那一轮不能把后一轮的「正在跑」清掉。 */
  let agentRunEpoch = 0

  const cancelFollowUpDrain = () => {
    if (followUpDrainTimer) {
      clearTimeout(followUpDrainTimer)
      followUpDrainTimer = null
    }
  }

  const drainFollowUp = async (tabId: string) => {
    followUpDrainInFlight = true
    let retryInMs: number | null = null
    try {
      const next = followUpQueue.value[0]
      const decision = decideFollowUpDrain({
        hasQueued: !!next,
        headEditing: !!next?.editing,
        tabAlive: terminalStore.tabs.some(tab => tab.id === tabId),
        agentRunning: isAgentRunning.value,
        anyFailed: followUpQueue.value.some(entry => entry.failed),
      })
      // 还在忙就留在队列里。空闲的那一下会再来排，不能这一拍直接扔掉。
      if (decision === 'wait') {
        log.warn('排队的下一条先不开：上一轮结束时还显示在忙，等空闲后会自动开始')
        return
      }
      if (decision !== 'start' || !next) return
      const key = getAgentKey()
      if (key && await isBackendRunActive(key)) {
        log.warn('排队的下一条先不开：上一轮在后台还没结束')
        retryInMs = 400
        return
      }
      if (isAgentRunning.value || followUpQueue.value[0]?.id !== next.id) return
      if (!takeFollowUp(next.id)) return
      log.info('任务结束，启动排队中的下一条:', next.message)
      void runAgent(next.message, {
        workbenchContext: next.workbenchContext,
        queuedPayload: next
      })
    } finally {
      followUpDrainInFlight = false
      if (retryInMs != null) scheduleNextFollowUp(tabId, retryInMs)
    }
  }

  /** 当前 run 结束后按顺序开下一件。延后取出，以便关 tab / 手动删掉 / 插入当前对话能拦住。 */
  const scheduleNextFollowUp = (tabId: string, delayMs = 100): boolean => {
    if (followUpDrainTimer || followUpDrainInFlight || followUpQueue.value.length === 0) return false
    // 队首正在编辑：等改完再开；不跳过它去跑后面的
    if (followUpQueue.value[0]?.editing) return false
    // 有一条没送出去：整个队列停住，等用户重试 / 编辑 / 删除
    if (followUpQueue.value.some(entry => entry.failed)) return false
    terminalStore.requestAgentCompleteTabAttentionSkip(tabId)
    followUpDrainTimer = setTimeout(() => {
      followUpDrainTimer = null
      void drainFollowUp(tabId)
    }, delayMs)
    return true
  }

  // 完成事件若没排上（或排上时还显示在忙），只要从「正在跑」回到空闲，就再试一次。
  watch(isAgentRunning, (running, wasRunning) => {
    if (!wasRunning || running) return
    const tabId = currentTabId.value
    if (tabId) scheduleNextFollowUp(tabId)
  })

  /** 把排队中的一条追加进当前这场（与回车补充同一条路）；闲着则马上开下一件。不打断正在跑的任务。 */
  const insertFollowUp = async (id: string) => {
    if (editingFollowUpId.value === id) return
    const index = followUpQueue.value.findIndex(entry => entry.id === id)
    const queuedItem = followUpQueue.value[index]
    if (
      queuedItem &&
      resolveExactSlash(queuedItem.message)?.def.id === 'compact' &&
      await checkInjectIntoCurrentRun()
    ) {
      toast.warning(t('ai.slashCompactCannotInsert'))
      return
    }
    const item = takeFollowUp(id)
    if (!item) return
    cancelFollowUpDrain()

    if (resolveExactSlash(item.message)?.def.id === 'compact') {
      log.info('插入排队压缩为下一件任务:', item.message)
      void runAgent(item.message, { queuedPayload: item })
      return
    }

    if (isAgentRunning.value && currentTabId.value) {
      const said = await sayAsSupplement(currentTabId.value, {
        message: item.message,
        attachments: item.attachments,
        documentContext: item.documentContext,
        images: item.images,
        // 排队项没有显示图就是一张都不显示（与开新一轮时同一个解释），别让 say 退回去显示全部图
        previewImages: item.previewImages ?? [],
        docPreviewImages: item.docPreviewImages,
        workbenchContext: item.workbenchContext
      })
      // 没送达：回到原来的位置并标成没送出去，队列停在这里等用户处理
      if (!said.delivered) {
        log.warn('排队的这条没送到后台，队列先停在这里:', said.reason)
        followUpQueue.value = withFailedAtHead(followUpQueue.value, item, said.reason)
      }
      return
    }

    log.info('插入排队消息为下一件任务:', item.message)
    void runAgent(item.message, {
      workbenchContext: item.workbenchContext,
      queuedPayload: item
    })
  }

  /** 开始编辑：标记队列位为「编辑中」，返回快照供输入框填入。调用方须先确认输入框空闲。 */
  const beginEditFollowUp = (id: string): FollowUpQueueItem | null => {
    if (editingFollowUpId.value) return null
    const item = followUpQueue.value.find(entry => entry.id === id)
    if (!item || item.editing) return null
    cancelFollowUpDrain()
    editingFollowUpId.value = id
    editingFollowUpSnapshot.value = {
      ...item,
      images: item.images ? [...item.images] : undefined,
      previewImages: item.previewImages ? [...item.previewImages] : undefined,
      docPreviewImages: item.docPreviewImages ? [...item.docPreviewImages] : undefined,
      pendingImages: item.pendingImages ? [...item.pendingImages] : undefined,
      attachments: item.attachments ? item.attachments.map(a => ({ ...a })) : undefined,
      parsedDocs: item.parsedDocs ? item.parsedDocs.map(d => ({ ...d })) : undefined,
      workbenchContext: item.workbenchContext ? { ...item.workbenchContext } : undefined,
    }
    followUpQueue.value = followUpQueue.value.map(entry =>
      entry.id === id ? { ...entry, editing: true } : entry
    )
    return editingFollowUpSnapshot.value
  }

  /** 取消编辑：原样恢复，清除编辑标记；若手头已空闲则继续 drain */
  const cancelEditFollowUp = () => {
    const id = editingFollowUpId.value
    const snap = editingFollowUpSnapshot.value
    const tabId = currentTabId.value
    if (!id || !snap) {
      editingFollowUpId.value = null
      editingFollowUpSnapshot.value = null
      return
    }
    followUpQueue.value = followUpQueue.value.map(entry =>
      entry.id === id ? { ...snap, editing: undefined } : entry
    )
    editingFollowUpId.value = null
    editingFollowUpSnapshot.value = null
    if (tabId && !isAgentRunning.value) scheduleNextFollowUp(tabId)
  }

  /**
   * 保存编辑回原位。内容全空则删掉这条。
   * workbenchContext 沿用入队快照（编辑态不重新吃选区）。
   */
  const saveEditFollowUp = async (payload: {
    message: string
    images?: string[]
    previewImages?: string[]
    docPreviewImages?: string[]
    pendingImages?: string[]
    attachments?: AttachmentInfo[]
    parsedDocs?: ParsedDocument[]
    documentContext?: string
  }): Promise<boolean> => {
    const id = editingFollowUpId.value
    const snap = editingFollowUpSnapshot.value
    const tabId = currentTabId.value
    if (!id || !snap) return false

    const message = payload.message.trim()
    const images = payload.images?.length ? payload.images : undefined
    const previewImages = payload.previewImages?.length ? payload.previewImages : undefined
    const docPreviewImages = payload.docPreviewImages?.length ? payload.docPreviewImages : undefined
    const pendingImages = payload.pendingImages?.length ? payload.pendingImages : undefined
    const attachments = payload.attachments?.length ? payload.attachments : undefined
    const parsedDocs = payload.parsedDocs?.length
      ? payload.parsedDocs.map(d => ({ ...d }))
      : undefined
    const documentContext = payload.documentContext || undefined
    const empty = !message && !images?.length && !attachments?.length && !parsedDocs?.length

    if (empty) {
      followUpQueue.value = followUpQueue.value.filter(entry => entry.id !== id)
    } else {
      const updated: FollowUpQueueItem = {
        id,
        message,
        images,
        previewImages,
        docPreviewImages,
        pendingImages,
        attachments,
        parsedDocs,
        documentContext,
        workbenchContext: snap.workbenchContext,
      }
      followUpQueue.value = followUpQueue.value.map(entry =>
        entry.id === id ? updated : entry
      )
    }

    editingFollowUpId.value = null
    editingFollowUpSnapshot.value = null
    if (tabId && !isAgentRunning.value) scheduleNextFollowUp(tabId)
    return true
  }

  const reorderFollowUp = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) return
    const list = [...followUpQueue.value]
    if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return
    const [moved] = list.splice(fromIndex, 1)
    if (!moved) return
    // drop 目标行 = 插到该行之前；from < to 时先 splice 会让目标左移一位
    list.splice(fromIndex < toIndex ? toIndex - 1 : toIndex, 0, moved)
    followUpQueue.value = list
  }

  // alwaysAllow: 会话内存白名单（路径类等仍可用；命令类 UI 已改为加入规则）
  const confirmToolCall = async (
    approved: boolean,
    opts?: { alwaysAllow?: boolean },
  ) => {
    const confirm = pendingConfirm.value as (typeof pendingConfirm.value & { ptyId?: string }) | undefined
    if (!confirm) return

    // 必须用 needConfirm 事件里的 agentKey（ptyId），不能依赖当前激活 tab 的 getAgentKey()
    const agentKey = confirm.ptyId ?? confirm.agentId ?? getAgentKey()
    if (!agentKey) return

    const ownerTabId = terminalStore.findTabIdByPtyId(agentKey)
      ?? terminalStore.findTabIdByAgentId(agentKey)
      ?? currentTabId.value

    // 先乐观清态，防止重负载或 IPC 延迟时卡片残留导致重复点击发出多条 stale confirm
    if (ownerTabId) {
      terminalStore.setAgentPendingConfirm(ownerTabId, undefined)
    }
    if (currentTabId.value && currentTabId.value !== ownerTabId) {
      const curConfirm = terminalStore.getAgentState(currentTabId.value)?.pendingConfirm
      if (curConfirm?.toolCallId === confirm.toolCallId) {
        terminalStore.setAgentPendingConfirm(currentTabId.value, undefined)
      }
    }

    try {
      await window.electronAPI.agent.confirm({
        ptyId: agentKey,
        toolCallId: confirm.toolCallId,
        approved,
        modifiedArgs: undefined,
        alwaysAllow: opts?.alwaysAllow,
      })
    } catch (error) {
      log.error('确认工具调用失败:', error)
    }
  }

  /** 未知命令：二次确认后写入用户命令规则，再允许本次执行 */
  const confirmTrustCommandAndAllow = async () => {
    const confirm = pendingConfirm.value
    const offer = confirm?.trustCommandOffer
    if (!offer) return
    const confirmed = await showConfirm({
      type: 'warning',
      title: t('common.confirm'),
      message: t('ai.trustCommandConfirm', { cmd: offer.cmd }),
    })
    if (!confirmed) return
    try {
      const result = await window.electronAPI.commandRules.upsert({
        cmd: offer.cmd,
        baseLevel: offer.baseLevel,
        writesTo: offer.writesTo,
      })
      if (!result.ok) {
        await showAlert(t('common.error'), t('ai.trustCommandFailed'))
        return
      }
      await confirmToolCall(true)
    } catch (error) {
      log.error('信任命令并加入规则失败:', error)
      await showAlert(t('common.error'), t('ai.trustCommandFailed'))
    }
  }

  // 提交安全输入（用户在安全输入框里填了 key 并确认）
  const submitSecureInput = async (value: string) => {
    const req = pendingSecureInput.value
    if (!req) return
    const agentKey = getAgentKey()
    if (!agentKey) return
    try {
      await window.electronAPI.agent.resolveSecureInput({
        ptyId: req.ptyId || agentKey,
        requestId: req.requestId,
        value
      })
    } finally {
      if (currentTabId.value) {
        terminalStore.setAgentPendingSecureInput(currentTabId.value, undefined)
      }
    }
  }

  // 取消安全输入
  const cancelSecureInput = async () => {
    const req = pendingSecureInput.value
    if (!req) return
    const agentKey = getAgentKey()
    if (!agentKey) return
    try {
      await window.electronAPI.agent.resolveSecureInput({
        ptyId: req.ptyId || agentKey,
        requestId: req.requestId,
        cancelled: true
      })
    } finally {
      if (currentTabId.value) {
        terminalStore.setAgentPendingSecureInput(currentTabId.value, undefined)
      }
    }
  }

  const resumeActiveGoal = async () => {
    const tabId = currentTabId.value
    if (!tabId) return
    const tab = currentTab.value
    const isAssistantMode = tab?.type === 'assistant'
    const agentKey = isAssistantMode ? tab?.agentId : tabId
    if (!agentKey) return

    const action = {
      agentKey,
      sessionId: agentState.value?.sessionId,
      terminalType: (tab?.type || 'assistant') as TerminalType,
      sshHost: tab?.sshConfig?.host,
      profileId: activeProfileId.value || undefined,
    }

    if (isAgentRunning.value) {
      await window.electronAPI.goal.resume(action)
      return
    }

    const hostedContext = isAssistantMode ? terminalStore.getAgentContext(tabId) : null
    const hostedPtyId = tab && isAssistantMode ? terminalStore.getActivePtyId(tab) : undefined
    const context = isAssistantMode
      ? {
          mode: (hostedContext?.mode === 'split' && (hostedContext.panes?.length ?? 0) > 1)
            ? 'split' as const
            : 'single' as const,
          terminalOutput: hostedContext?.terminalOutput ?? [],
          systemInfo: hostedContext?.systemInfo ?? getLocalSystemInfo(),
          terminalType: 'assistant' as const,
          sessionId: agentState.value?.sessionId,
          sessionStartTime: agentState.value?.sessionStartTime,
          ...(hostedPtyId ? { ptyId: hostedPtyId } : {}),
        }
      : terminalStore.getAgentContext(tabId)

    if (!isAssistantMode && !context) return

    const workbenchPrompt = tab
      ? resolveWorkbenchAgentPrompt(resolveWorkbenchKind(tab), tab)
      : undefined

    terminalStore.setAgentRunning(tabId, true, agentKey)
    try {
      const result = await window.electronAPI.goal.resume({
        ...action,
        context: {
          ...(context as AgentContext),
          sessionId: agentState.value?.sessionId,
          sessionStartTime: agentState.value?.sessionStartTime,
          sshHost: tab?.sshConfig?.host,
          ...(workbenchPrompt ? { workbenchPrompt } : {}),
        },
      })
      if (!result.ok) {
        terminalStore.setAgentRunning(tabId, false, agentKey)
      }
    } catch (error) {
      log.error('恢复目标失败:', error)
      terminalStore.setAgentRunning(tabId, false, agentKey)
    }
  }

  // 发送 Agent 回复（用于用户点击选项快速回复）
  const sendAgentReply = async (message: string) => {
    if (!message.trim() || !currentTabId.value) return

    const key = getAgentKey()
    if (!isAgentRunning.value || !key) return

    await appendToCurrentConversation({ message, silent: true })
  }

  // 获取步骤类型的图标
  const getStepIcon = (type: AgentStep['type']): string => {
    switch (type) {
      case 'thinking': return '🤔'
      case 'tool_call': return '🔧'
      case 'tool_result': return '📋'
      case 'message':
      case 'proactive_notice':
        return '💬'
      case 'error': return '❌'
      case 'confirm': return '⚠️'
      case 'user_task': return '👤'
      case 'final_result': return '✅'
      case 'user_supplement': return '💡'
      case 'waiting': return '⏳'
      case 'asking': return '❓'
      case 'waiting_password': return '🔐'
      case 'plan_created': return '📋'
      case 'plan_updated': return '📋'
      case 'plan_archived': return '📦'
      case 'auto_review': return '✅'
      case 'task_receipt': return '📨'
      default: return '•'
    }
  }

  // 获取风险等级的颜色类
  const getRiskClass = (riskLevel?: string): string => {
    switch (riskLevel) {
      case 'safe': return 'risk-safe'
      case 'moderate': return 'risk-moderate'
      case 'dangerous': return 'risk-dangerous'
      case 'blocked': return 'risk-blocked'
      default: return ''
    }
  }

  /**
   * 根据工具步骤的执行结果返回竖条样式类。
   * 仅用于 tool_call 步骤：把"风险色"替换为"执行结果色"，和确认对话框里的风险红/黄/绿视觉解耦。
   *   - success === false → 红色（exec-failed）
   *   - success === true  → 绿色（exec-success）
   *   - undefined         → 空串（由上游的 risk-pending/无色样式兜底表示"运行中"）
   */
  const getExecStatusClass = (step: AgentStep): string => {
    if (step.success === false) return 'exec-failed'
    if (step.success === true) return 'exec-success'
    return ''
  }

  // 设置 Agent 事件监听
  // 注意：每个 AiPanel 实例都会注册监听器，所以需要确保只处理属于自己 tab 的事件
  const setupAgentListeners = () => {
    // 先清理旧的监听器，防止热重载时重复注册
    cleanupAgentListeners()
    // 将 agent 事件路由到 tab：终端 tab 用 ptyId（= tabId），助手 tab 用 tab.agentId
    const resolveTabIdForAgentEvent = (agentId: string, ptyId?: string): string | undefined => {
      if (ptyId) {
        return terminalStore.findTabIdByPtyId(ptyId)
          ?? terminalStore.findTabIdByAgentId(ptyId)
      }
      return terminalStore.findTabIdByAgentId(agentId)
    }

    const isEventForThisTab = (agentId: string, ptyId?: string): boolean => {
      const foundTabId = resolveTabIdForAgentEvent(agentId, ptyId)
      return foundTabId === currentTabId.value
    }
    
    // 监听步骤更新
    cleanupStepListener = window.electronAPI.agent.onStep((data: { agentId: string; ptyId?: string; step: AgentStep; wakeup?: boolean }) => {
      // 唤醒模式的 step 只给 Awaken 面板，不进入对话记录
      if (data.wakeup) return
      // 只处理属于当前 tab 的事件（使用 ptyId 可靠匹配）
      if (!isEventForThisTab(data.agentId, data.ptyId)) return
      
      const tabId = currentTabId.value
      // 只换掉被这条正式消息接住的临时气泡。另一句话、或图没带上的同一句，留在墙上。
      const confirmedIds = (agentState.value?.steps ?? [])
        .filter(step => optimisticPlaceholderConfirmedBy(step, data.step))
        .map(step => step.id)
      if (confirmedIds.length > 0) terminalStore.removeOptimisticAgentSteps(tabId, confirmedIds)

      // 「准备中 → 思考中」切换：乐观移除 startup 占位，避免「占位 + 新 message」中间态闪现。
      // 后端 removeStep IPC 到达时 removeAgentStep 幂等跳过。
      if (data.step.type === 'message' && data.step.isStreaming) {
        const startupStep = (agentState.value?.steps ?? [])
          .find(s => s.placeholder === 'startup')
        if (startupStep) {
          terminalStore.removeAgentStep(tabId, startupStep.id)
        }
      }

      // 先记下墙上是不是已经有这一步。伙计进度会反复刷新同一张卡片，正文不变。
      const previousStep = (agentState.value?.steps ?? []).find(step => step.id === data.step.id)
      terminalStore.addAgentStep(tabId, data.step)

      // TTS: 流式 message / final_result 喂给语音合成（远程会话不播报）
      if (shouldAutoSpeak.value && tts.isEnabled.value) {
        if (data.step.type === 'message' && data.step.content) {
          tts.feedContent(data.step.content)
        } else if (data.step.type === 'final_result' && data.step.content) {
          tts.flush()
          tts.feedContent(data.step.content)
          tts.flush()
        } else {
          tts.flush()
        }
      }
      
      // 贴着底就跟着滚。没贴底时，只有真多出一句（或这句话还在长）才亮「新消息」。
      // 伙计原地改「正在做什么」不算。
      if (shouldFollowBottom() || stepWarrantsNewMessageHint(previousStep, data.step)) {
        scrollToBottomIfNeeded()
      }
    })

    // 监听步骤移除（后端撤销临时占位步骤，如初始"正在准备..."）
    cleanupStepRemovedListener = window.electronAPI.agent.onStepRemoved((data: { agentId: string; ptyId?: string; stepId: string }) => {
      if (!isEventForThisTab(data.agentId, data.ptyId)) return
      terminalStore.removeAgentStep(currentTabId.value, data.stepId)
    })

    cleanupContextBarListener = window.electronAPI.agent.onContextBar((data) => {
      if (!isEventForThisTab(data.agentId, data.ptyId)) return
      terminalStore.setAgentContextBar(currentTabId.value, data.contextBar)
    })

    cleanupModelFailoverListener = window.electronAPI.agent.onModelFailover((data) => {
      if (!isEventForThisTab(data.agentId, data.ptyId)) return
      if (data.notice.usedId) {
        activeProfileId.value = data.notice.usedId
        activeThinkingMode.value = undefined
      }
      toast.warning(t('ai.modelFailover', { from: data.notice.fromName, name: data.notice.usedName }), 6000)
    })

    // 监听需要确认
    cleanupConfirmListener = window.electronAPI.agent.onNeedConfirm((data) => {
      // 类型转换，添加 ptyId 支持
      const eventData = data as { agentId: string; ptyId?: string; toolCallId: string; toolName: string; toolArgs: Record<string, unknown>; riskLevel: string }
      // 只处理属于当前 tab 的事件（使用 ptyId 可靠匹配）
      if (!isEventForThisTab(eventData.agentId, eventData.ptyId)) return
      
      terminalStore.setAgentPendingConfirm(currentTabId.value, data)

      // TTS 播报确认请求
      if (shouldAutoSpeak.value && tts.isEnabled.value) {
        tts.flush()
        const args = eventData.toolArgs
        const risk = eventData.riskLevel === 'dangerous' ? '注意，这是高风险操作。'
          : eventData.riskLevel === 'moderate' ? '这是中等风险操作。'
          : ''
        let action = ''
        if (args.command) {
          action = `我需要执行 ${args.command}`
        } else if (args.path) {
          action = `我需要操作文件 ${args.path}`
        } else {
          action = '接下来的操作'
        }
        tts.feedContent(`${risk}${action}，请确认。`)
        tts.flush()
      }

      // 需要确认时强制滚动，确保用户看到确认框
      // 多次滚动：虚拟列表测量实际高度需要时间，首次滚动可能基于估算值
      scrollToBottom()
      setTimeout(() => scrollToBottom(), 150)
    })

    // 监听确认已被其他渠道处理（如 IM 端确认后清除桌面确认框）
    cleanupConfirmResolvedListener = window.electronAPI.agent.onConfirmResolved((data) => {
      const foundTabId = terminalStore.findTabIdByAgentId(data.agentId)
      if (foundTabId === currentTabId.value) {
        terminalStore.setAgentPendingConfirm(currentTabId.value, undefined)
      }
    })

    // 监听安全输入请求（技能 API Key 等）
    cleanupSecureInputListener = window.electronAPI.agent.onNeedSecureInput((data) => {
      if (!isEventForThisTab(data.agentId, data.ptyId)) return
      terminalStore.setAgentPendingSecureInput(currentTabId.value, data)
      scrollToBottom()
      setTimeout(() => scrollToBottom(), 150)
    })

    // 监听完成
    cleanupCompleteListener = window.electronAPI.agent.onComplete((data: { agentId: string; ptyId?: string; result: string; pendingUserMessages?: Array<string | import('@shared/types').PendingUserHandoff>; aborted?: boolean; ledBy?: import('@shared/types').AssignedBy }) => {
      // 与 onStep 同一套路由：助手完成事件的 ptyId 是 agentId，不能只按终端窗格找
      const foundTabId = resolveTabIdForAgentEvent(data.agentId, data.ptyId)
      if (foundTabId !== currentTabId.value) return

      finalizeAgentRunWithScrollSettle(currentTabId.value)
      // 上一轮收尾时没吃进去的补充，排到队首，跟已经在排队的一起开下一轮。
      // 图和附件在这条交接里要留下；只剩文字的旧事件也能接着用。
      const pending = coalescePendingHandoff(data.pendingUserMessages)
      if (pending && foundTabId) {
        terminalStore.requestAgentCompleteTabAttentionSkip(foundTabId)
        followUpQueue.value = mergePendingIntoQueue(followUpQueue.value, pending, (item) => ({
          id: `followup_pending_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          message: item.message,
          images: item.images,
          previewImages: item.previewImages ?? item.images,
          docPreviewImages: item.docPreviewImages,
          attachments: item.attachments,
          documentContext: item.documentContext,
          workbenchContext: item.workbenchContext,
        }))
      }

      if (foundTabId && scheduleNextFollowUp(foundTabId)) return

      // 任务在后台 tab 结束时，标签栏高亮（与待确认一致），便于多 tab 定位
      if (
        foundTabId &&
        shouldMarkRunEndUnseen({ ledBy: data.ledBy, aborted: data.aborted, failed: false }) &&
        !isAssistantConversationSurfaceVisible(foundTabId, terminalStore.conversationSurface)
      ) {
        terminalStore.setAgentCompletedUnseen(foundTabId, true)
      }
    })

    cleanupGoalListener = window.electronAPI.goal?.onUpdated((payload) => {
      if (!payload.goal) return
      if (!isEventForThisTab(payload.agentKey, payload.agentKey)) return
      const tab = currentTab.value
      if (!tab || !currentTabId.value) return
      rememberLiveGoalFor(
        [payload.agentKey, tab.id, tab.agentId].filter((key): key is string => !!key),
        payload.goal
      )
      terminalStore.setAgentGoal(currentTabId.value, payload.goal)
      revealLiveGoal(payload.agentKey)
    })

    // 监听错误
    cleanupErrorListener = window.electronAPI.agent.onError((data: { agentId: string; ptyId?: string; error: string; aborted?: boolean; ledBy?: import('@shared/types').AssignedBy }) => {
      const foundTabId = resolveTabIdForAgentEvent(data.agentId, data.ptyId)
      if (foundTabId !== currentTabId.value) return

      finalizeAgentRunWithScrollSettle(currentTabId.value)
      // handleError 已通过 onStep 推送 error + final_result，此处不再重复 add error step。

      if (foundTabId && scheduleNextFollowUp(foundTabId)) return

      if (
        foundTabId &&
        shouldMarkRunEndUnseen({ ledBy: data.ledBy, aborted: data.aborted, failed: true }) &&
        !isAssistantConversationSurfaceVisible(foundTabId, terminalStore.conversationSurface)
      ) {
        terminalStore.setAgentCompletedUnseen(foundTabId, true)
      }
    })
  }

  // 清理 Agent 事件监听
  const cleanupAgentListeners = () => {
    if (cleanupStepListener) {
      cleanupStepListener()
      cleanupStepListener = null
    }
    if (cleanupStepRemovedListener) {
      cleanupStepRemovedListener()
      cleanupStepRemovedListener = null
    }
    if (cleanupContextBarListener) {
      cleanupContextBarListener()
      cleanupContextBarListener = null
    }
    if (cleanupModelFailoverListener) {
      cleanupModelFailoverListener()
      cleanupModelFailoverListener = null
    }
    if (cleanupConfirmListener) {
      cleanupConfirmListener()
      cleanupConfirmListener = null
    }
    if (cleanupConfirmResolvedListener) {
      cleanupConfirmResolvedListener()
      cleanupConfirmResolvedListener = null
    }
    if (cleanupSecureInputListener) {
      cleanupSecureInputListener()
      cleanupSecureInputListener = null
    }
    if (cleanupCompleteListener) {
      cleanupCompleteListener()
      cleanupCompleteListener = null
    }
    if (cleanupErrorListener) {
      cleanupErrorListener()
      cleanupErrorListener = null
    }
    if (cleanupGoalListener) {
      cleanupGoalListener()
      cleanupGoalListener = null
    }
  }

  // ==================== 历史对话功能 ====================

  // 近期历史记录（用于欢迎页展示）
  const recentHistory = ref<AgentHistorySummary[]>([])
  const isLoadingHistory = ref(false)

  // 查看更多弹窗：一次拉取索引中的全部标题摘要，本地筛选 + 分页展示；点开行再 getAgentRecordById
  const showHistoryModal = ref(false)
  const historyModalSummaries = ref<AgentHistorySummary[]>([])
  const isLoadingAllHistory = ref(false)
  const HISTORY_PAGE_SIZE = 20
  const historyModalDisplayCount = ref(HISTORY_PAGE_SIZE)
  const historySearchKeyword = ref('')

  /**
   * 输入框实时：仅本地按摘要标题（首条 user_task）筛选已加载的 listAgentSummaries。
   * 回车 / 搜索按钮：置 true 并走 IPC 全文检索（整段对话中的用户消息与结果等）。
   */
  const historyFullTextSearchActive = ref(false)
  const historySearchResults = ref<AgentRecord[]>([])
  const historySearchTotalMatched = ref(0)
  const historySearchHasMore = ref(false)
  const isHistorySearchLoading = ref(false)
  const historySearchFetchLimit = ref(HISTORY_PAGE_SIZE)
  const historySearchRequestId = ref(0)

  const clearHistorySearchState = () => {
    historySearchResults.value = []
    historySearchTotalMatched.value = 0
    historySearchHasMore.value = false
    historySearchFetchLimit.value = HISTORY_PAGE_SIZE
  }

  const historyModalSearchRequestId = (reqId: number) => `history-modal-${reqId}`

  const abortInFlightHistorySearch = () => {
    void window.electronAPI.history.abortSearchAgentRecords()
  }

  const appendHistorySearchHit = (hit: AgentHistorySummary | AgentRecord) => {
    const next = applySearchMatch(historySearchResults.value, historySearchTotalMatched.value, hit as AgentRecord)
    historySearchResults.value = next.hits
    historySearchTotalMatched.value = next.liveCount
  }

  let cleanupHistorySearchMatch: (() => void) | null = null

  const executeHistorySearch = async (reqId: number) => {
    const kw = historySearchKeyword.value.trim()
    if (!kw) {
      if (reqId === historySearchRequestId.value) {
        isHistorySearchLoading.value = false
      }
      return
    }
    try {
      const res = await window.electronAPI.history.searchAgentRecords({
        keyword: kw,
        limit: historySearchFetchLimit.value,
        excludeWakeup: true,
        requestId: historyModalSearchRequestId(reqId),
      })
      if (reqId !== historySearchRequestId.value) return
      for (const record of res.records as AgentRecord[]) {
        appendHistorySearchHit(record)
      }
      historySearchTotalMatched.value = res.totalMatched
      historySearchHasMore.value = res.hasMore
    } catch (e) {
      log.error('搜索历史记录失败:', e)
      if (reqId !== historySearchRequestId.value) return
      if (historySearchResults.value.length === 0) {
        historySearchTotalMatched.value = 0
        historySearchHasMore.value = false
      }
    } finally {
      if (reqId === historySearchRequestId.value) {
        isHistorySearchLoading.value = false
      }
    }
  }

  const filteredHistorySummaries = computed(() => {
    const kw = historySearchKeyword.value.trim().toLowerCase()
    const base = historyModalSummaries.value
    if (!kw) return base
    return base.filter((s: AgentHistorySummary) => {
      const display = resolveConversationDisplayTitle(s)
      return [s.userTask, display].join(' ').toLowerCase().includes(kw)
    })
  })

  const allHistory = computed((): Array<AgentHistorySummary | AgentRecord> => {
    if (historyFullTextSearchActive.value) {
      return historySearchResults.value
    }
    return filteredHistorySummaries.value.slice(0, historyModalDisplayCount.value)
  })

  const hasMoreHistory = computed(() => {
    if (historyFullTextSearchActive.value) {
      return historySearchHasMore.value
    }
    return historyModalDisplayCount.value < filteredHistorySummaries.value.length
  })

  // 加载近期历史（最近 5 条，用于欢迎页）
  const loadRecentHistory = async () => {
    if (isLoadingHistory.value) return
    isLoadingHistory.value = true
    try {
      const summaries = await window.electronAPI.history.listAgentSummaries(true)
      recentHistory.value = summaries
        .sort((a, b) => (b.timestamp + b.duration) - (a.timestamp + a.duration))
        .slice(0, 5)
    } catch (e) {
      log.error('加载历史记录失败:', e)
    } finally {
      isLoadingHistory.value = false
    }
  }

  const loadMoreHistory = () => {
    if (historyFullTextSearchActive.value) {
      historySearchFetchLimit.value += HISTORY_PAGE_SIZE
      isHistorySearchLoading.value = true
      const reqId = historySearchRequestId.value
      void executeHistorySearch(reqId)
    } else {
      historyModalDisplayCount.value += HISTORY_PAGE_SIZE
    }
  }

  const setHistorySearchKeyword = (value: string) => {
    if (historyFullTextSearchActive.value) {
      historySearchRequestId.value += 1
      abortInFlightHistorySearch()
    }
    historySearchKeyword.value = value
    historyFullTextSearchActive.value = false
    historyModalDisplayCount.value = HISTORY_PAGE_SIZE
  }

  /** Enter / 搜索按钮：后端全文检索（非输入实时） */
  const flushHistorySearch = () => {
    const kw = historySearchKeyword.value.trim()
    if (!kw) {
      historySearchRequestId.value += 1
      historyFullTextSearchActive.value = false
      historyModalDisplayCount.value = HISTORY_PAGE_SIZE
      clearHistorySearchState()
      abortInFlightHistorySearch()
      return
    }
    historySearchRequestId.value += 1
    const reqId = historySearchRequestId.value
    historySearchFetchLimit.value = HISTORY_PAGE_SIZE
    historyFullTextSearchActive.value = true
    // 立即清空旧结果，避免等待 IPC 时仍显示上一条全文结果，看起来像卡住
    historySearchResults.value = []
    historySearchTotalMatched.value = 0
    historySearchHasMore.value = false
    isHistorySearchLoading.value = true
    void executeHistorySearch(reqId)
  }

  const clearHistorySearch = () => {
    historySearchRequestId.value += 1
    historySearchKeyword.value = ''
    historyModalDisplayCount.value = HISTORY_PAGE_SIZE
    historyFullTextSearchActive.value = false
    clearHistorySearchState()
    isHistorySearchLoading.value = false
    abortInFlightHistorySearch()
  }

  // 打开历史弹窗：单次 IPC 读全量摘要（来自 agent-index.json）
  const openHistoryModal = async () => {
    showHistoryModal.value = true
    historySearchRequestId.value += 1
    historySearchKeyword.value = ''
    historyModalDisplayCount.value = HISTORY_PAGE_SIZE
    historyFullTextSearchActive.value = false
    clearHistorySearchState()
    isHistorySearchLoading.value = false
    abortInFlightHistorySearch()
    isLoadingAllHistory.value = true
    try {
      historyModalSummaries.value = await window.electronAPI.history.listAgentSummaries(true)
    } catch (e) {
      log.error('加载历史摘要失败:', e)
      historyModalSummaries.value = []
    } finally {
      isLoadingAllHistory.value = false
    }
  }

  // 关闭历史弹窗
  const closeHistoryModal = () => {
    showHistoryModal.value = false
    historyModalSummaries.value = []
    historySearchRequestId.value += 1
    historySearchKeyword.value = ''
    historyModalDisplayCount.value = HISTORY_PAGE_SIZE
    historyFullTextSearchActive.value = false
    clearHistorySearchState()
    isHistorySearchLoading.value = false
    abortInFlightHistorySearch()
  }

  // 加载历史记录到当前会话
  // 注意：仅把对话内容恢复到当前 tab 的 AiPanel，不改写 tab 标题。
  // 终端 tab 标题代表主机（本地/SSH），助手 tab 标题代表助手身份或用户手动重命名，
  // 加载历史对话不应覆盖既有标题；对话标题由侧栏/历史列表单独呈现。
  const loadHistoryRecord = async (record: AgentRecord) => {
    terminalStore.restoreAgentHistory(currentTabId.value, record)
    // 关闭弹窗（如果是从弹窗中选择的）
    closeHistoryModal()

    // 等待 Vue 响应式更新完成（Virtualizer 挂载 / 列表项更新）
    await nextTick()
    scrollToHistoryBottomWithRetry({ hideUntilSettled: true })
  }

  // 检查是否有现有对话（用于确认是否覆盖）
  const hasExistingConversation = computed(() => {
    const steps = agentState.value?.steps || []
    return steps.length > 0
  })

  // 格式化历史时间
  const formatHistoryTime = (timestamp: number): string => {
    const date = new Date(timestamp)
    const now = new Date()
    const isToday = date.toDateString() === now.toDateString()
    
    if (isToday) {
      return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    } else {
      return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    }
  }

  // 远程 tab：从 IM 持久化配置加载执行模式
  const loadRemoteExecutionMode = async () => {
    if (!currentTab.value?.isRemote) return
    try {
      const config = await window.electronAPI.im.getConfig()
      const mode = config.executionMode
      if (mode === 'strict' || mode === 'relaxed' || mode === 'free' || mode === 'autoReview') {
        channelApproval.value = mode
        executionMode.value = executionModeOfApproval(mode)
      }
    } catch (err) {
      log.warn('Failed to load remote execution mode, using default:', err)
    }
  }

  // 联络常驻 tab：挂载时把合并视图上墙。已经恢复过、或正在跑任务则不动。
  // 现场已灌进的提醒/消息接到历史后面，按 id（及短时间窗内同文主动提醒）去重，
  // 不因为已经有几条提醒就放弃整段历史。
  const restoreCompanionHistoryIfNeeded = async () => {
    if (currentTab.value?.agentId !== COMPANION_TAB_AGENT_ID) return
    if (agentState.value?.loadedFromHistory) return
    if (isAgentRunning.value) return
    try {
      const merged = await window.electronAPI.history.getCompanionMergedView()
      if (!merged) return
      if (agentState.value?.loadedFromHistory) return
      if (isAgentRunning.value) return

      const liveSteps = agentState.value?.steps ?? []
      const mergedSteps = merged.steps ?? []
      const mergedIds = new Set(mergedSteps.map(s => s.id).filter(Boolean))
      const extraLive = liveSteps.filter(step => !isDuplicateCompanionLiveStep(step, mergedSteps, mergedIds))
      const steps = extraLive.length > 0
        ? [...mergedSteps, ...extraLive].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
        : mergedSteps
      terminalStore.restoreAgentHistory(currentTabId.value, { ...merged, steps })
    } catch (err) {
      log.warn('[Companion] 恢复历史会话失败:', err)
    }
  }

  // 后台助手会话回填：联络交办的任务 tab 以 activate:false 创建，AiPanel 首次激活才挂载
  // ——挂载前的 agent:step 无人接收。用户从侧栏点开 tab 时，从后端会话快照回填缺失步骤，
  // 并同步运行态与 sessionId（续聊必须带上，否则后端会另开 session 断链）。
  // 与 await 期间流入的 live step 按 id 去重合并（snapshot 是更旧的前缀，prepend 缺失部分）。
  const restoreBackgroundSessionIfNeeded = async () => {
    const tab = currentTab.value
    if (!tab || tab.isRemote) return
    const agentKey = tab.type === 'assistant' ? tab.agentId : tab.id
    if (!agentKey || agentKey === COMPANION_TAB_AGENT_ID) return
    if (tab.type !== 'assistant' && tab.type !== 'local' && tab.type !== 'ssh') return
    try {
      const snapshot = await window.electronAPI.agent.getSessionSnapshot(agentKey)
      if (!snapshot) return
      const current = agentState.value?.steps ?? []
      const existingIds = new Set(current.map(s => s.id))
      const missing = snapshot.steps.filter(s => !existingIds.has(s.id))
      if (missing.length > 0) {
        const liveTab = terminalStore.tabs.find(t => t.id === currentTabId.value)
        if (liveTab?.agentState) {
          liveTab.agentState = { ...liveTab.agentState, steps: [...missing, ...liveTab.agentState.steps] }
        }
      }
      if (snapshot.isRunning && agentState.value && !agentState.value.isRunning) {
        terminalStore.setAgentRunning(currentTabId.value, true, agentKey)
      }
      if (snapshot.approval && !agentState.value?.approval) {
        terminalStore.setAgentApproval(currentTabId.value, snapshot.approval)
      }
      if (snapshot.sessionId && agentState.value && !agentState.value.sessionId) {
        const liveTab = terminalStore.tabs.find(t => t.id === currentTabId.value)
        if (liveTab?.agentState) {
          liveTab.agentState = { ...liveTab.agentState, sessionId: snapshot.sessionId }
        }
      }
    } catch (err) {
      log.warn('[Task] 回填后台会话失败:', err)
    }
  }

  // 生命周期
  let cleanupChannelApproval: (() => void) | null = null
  onMounted(() => {
    setupAgentListeners()
    loadRecentHistory()
    loadRemoteExecutionMode()
    cleanupChannelApproval = window.electronAPI.config.onChanged(() => {
      void loadRemoteExecutionMode()
    })
    void restoreCompanionHistoryIfNeeded()
    void restoreBackgroundSessionIfNeeded()
    cleanupHistorySearchMatch = window.electronAPI.history.onSearchMatch((payload) => {
      if (!isCurrentSearchRequest(historyModalSearchRequestId(historySearchRequestId.value), payload.requestId)) return
      appendHistorySearchHit(payload.summary)
    })
  })

  onUnmounted(() => {
    cleanupChannelApproval?.()
    cleanupAgentListeners()
    uninstallFollowResizeObserver()
    uninstallContainerWidthObserver()
    cancelPendingReveal()
    cancelReadingHint()
    cleanupHistorySearchMatch?.()
    abortInFlightHistorySearch()
    cancelFollowUpDrain()
  })

  return {
    // 输入和终端状态
    inputText,
    isLoading,
    currentSystemInfo,
    terminalSelectedText,
    lastError,
    // 滚动相关
    hasNewMessage,
    turnMinHeight,
    onMessageListResize,
    isUserNearBottom,
    isHistoryScrollPending,
    updateScrollPosition,
    saveScrollTop,
    restoreScrollTop,
    restoreScrollPositionOnTabActivate,
    scrollToHistoryBottomWithRetry,
    scrollToBottom,
    scrollToBottomIfNeeded,
    suppressLayoutResizeCompensation,
    anchorElementViewportY,
    ensureElementVisibleInViewport,
    stopGeneration,
    // Agent 执行
    executionMode,
    approvalTarget,
    effectiveExecutionMode,
    commandTimeout,
    activeProfileId,
    activeThinkingMode,
    selectModelWithThinking,
    collapsedTaskIds,
    agentState,
    isAgentRunning,
    pendingConfirm,
    pendingSecureInput,
    agentUserTask,
    currentPlan,
    pinnedDispatches,
    agentTaskGroups,
    flattenedItems,
    isStreamingOutput,
    toggleStepsCollapse,
    isStepsCollapsed,
    toggleProcessFold,
    runAgent,
    editAndResendMessage,
    compactContext,
    handleGoalSlash,
    resumeActiveGoal,
    abortAgent,
    followUpQueueView,
    retryFollowUp,
    isEditingFollowUp,
    removeFollowUp,
    insertFollowUp,
    beginEditFollowUp,
    cancelEditFollowUp,
    saveEditFollowUp,
    reorderFollowUp,
    confirmToolCall,
    confirmTrustCommandAndAllow,
    submitSecureInput,
    cancelSecureInput,
    sendAgentReply,
    answeredAskStepId,
    markAskAnswered,
    getStepIcon,
    getRiskClass,
    getExecStatusClass,
    // 历史对话功能
    recentHistory,
    isLoadingHistory,
    showHistoryModal,
    allHistory,
    isLoadingAllHistory,
    isHistorySearchLoading,
    historyFullTextSearchActive,
    historySearchTotalMatched,
    hasMoreHistory,
    historySearchKeyword,
    setHistorySearchKeyword,
    flushHistorySearch,
    clearHistorySearch,
    loadRecentHistory,
    loadMoreHistory,
    openHistoryModal,
    closeHistoryModal,
    loadHistoryRecord,
    hasExistingConversation,
    formatHistoryTime,
    getAgentKey,  // 获取当前 tab 对应的 Agent 标识符
    // TTS 语音播报
    ttsIsSpeaking: tts.isSpeaking,
    ttsIsEnabled: tts.isEnabled,
    ttsToggle: tts.toggle,
    ttsStop: tts.stop,
  }
}
