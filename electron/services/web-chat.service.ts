/**
 * Web Chat Service - Web 远程会话服务
 *
 * 管理通过 Gateway HTTP 端点发起的 Web 会话。
 * 后端直驱 Agent 执行，前端仅渲染；SSE 实时推送事件给 Web 客户端。
 *
 * 架构：
 *   Web 客户端 ──→ GatewayService ──→ WebChatService.sendMessage()
 *                                              │
 *                              后端直接调用 agentService.runAssistant()
 *                                              │
 *                          IPC 推送到桌面前端渲染 + SSE 推送到 Web 客户端
 */

import * as os from 'os'
import * as path from 'path'
import { getDefaultShell, getLocalOS } from '../utils/platform'
import { v4 as uuidv4 } from 'uuid'
import {
  THINKING_MODES,
  approvalFromSettings,
  executionModeOfApproval,
  isApprovalMode,
  type AbortSource,
  type AiProfile,
  type ApprovalMode,
  type AttachmentInfo,
  type ExecutionMode,
  type RemoteChannel,
  type ThinkingMode,
} from '@shared/types'
import { isAskingSettled } from '@shared/types/agent'
import {
  AttachmentValidationError,
  prepareWebAgentMedia,
  saveUploadedAttachment,
  type WebChatAttachmentSummary,
  type WebUploadedAttachment,
} from './web-chat-attachments'
import { createLogger } from '../utils/logger'
import { t } from './agent/i18n'
import {
  TurnProgressWatchdog,
  DEFAULT_WEB_TURN_WATCHDOG_TIMEOUT_MS,
  MIN_WEB_TURN_WATCHDOG_TIMEOUT_MS,
  type TurnStallReason
} from './web-turn-watchdog'

const log = createLogger('WebChat')

/** 看门狗静默检查间隔：30 秒一查，阈值以分钟计，开销可忽略 */
const WATCHDOG_TICK_MS = 30_000

// ==================== 类型定义 ====================

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  timestamp: number
  steps?: any[]
  /** 回合终局标记（正常完成不设）：供页面/对账区分出错、中止与看门狗收尾 */
  turnState?: WebTurnState
  attachments?: WebChatAttachmentSummary[]
  previewImages?: string[]
}

/** 回合终局：运行中 / 已完成 / 出错 / 用户中止 / 看门狗判挂死收尾（静默、打转） */
export type WebTurnState =
  | 'running' | 'completed' | 'error' | 'aborted' | 'watchdog_timeout' | 'watchdog_stuck'

/** 一回合的对账信息：页面重连时据此恢复界面状态 */
export interface WebTurnInfo {
  turnId: number
  state: WebTurnState
  startedAt: number
  lastProgressAt: number
  endedAt?: number
}

export interface WebChatModelOption {
  id: string
  name: string
  model: string
  provider: string
  modelType?: 'chat' | 'vision'
  thinkingMode?: ThinkingMode
  isDefault: boolean
}

export interface WebChatDependencies {
  agentService: {
    runAssistant: (agentId: string, userMessage: string, context: any, config?: any, profileId?: string, callbacks?: any) => Promise<string>
    abort: (agentId: string, source?: AbortSource) => boolean
    confirmToolCall: (agentId: string, toolCallId: string, approved: boolean, modifiedArgs?: Record<string, unknown>, alwaysAllow?: boolean) => boolean
    getRunStatus: (agentId: string) => any
    cleanupAgent: (agentId: string) => void
    addUserMessage: (agentId: string, message: string, attachments?: AttachmentInfo[], documentContext?: string, images?: string[], workbenchContext?: import('@shared/types').WorkbenchContext, silent?: boolean) => boolean
    updateConfig?: (agentId: string, config: Record<string, unknown>) => void
  }
  configService: {
    getActiveAiProfile: () => any
    getAiProfiles?: () => AiProfile[]
    hasVisionCapability?: (profileId?: string) => boolean
    getAgentDebugMode: () => boolean
    get: (key: any) => any
    set?: (key: any, value: any) => void
  }
  mainWindow: {
    webContents: {
      send: (channel: string, ...args: any[]) => void
      isDestroyed: () => boolean
    }
  } | null
  sftpService?: {
    on: (event: string, listener: (...args: any[]) => void) => any
    off: (event: string, listener: (...args: any[]) => void) => any
  }
}

/**
 * 调用方提供的回调，用于各通道（SSE / IM）各自处理 Agent 输出
 */
export interface AgentCallbacks {
  onStep?: (agentId: string, step: any) => void
  onNeedConfirm?: (confirmation: any) => void
  onConfirmDismissed?: () => void
  onComplete?: (agentId: string, result: string) => void
  onError?: (agentId: string, error: string) => void
}

export interface SendMessageOptions {
  attachmentIds?: string[]
}

export const VISIBLE_STEP_TYPES = new Set([
  'tool_call', 'error', 'confirm', 'auto_review',
  'plan_created', 'plan_updated', 'plan_archived',
  'asking', 'waiting'
])

// ==================== 核心服务 ====================

export type WebChatEventListener = (event: any) => void

export class WebChatService {
  private deps: WebChatDependencies | null = null
  /** 内部 Agent 执行 ID（每次 clearHistory 更新），保证多次 Web 会话隔离 */
  private agentId: string = `remote-agent-${uuidv4()}`
  /** 前端 IPC 目标 agentId — 固定路由到联络常驻 tab */
  private static readonly DESKTOP_AGENT_ID = '__companion__'
  private _isRunning = false
  private history: ChatMessage[] = []
  private _pendingConfirm: any | null = null
  /** Web 端独立的审批模式；未显式设置时沿用桌面设置的新对话起步档位 */
  private _approvalMode: ApprovalMode | null = null
  /** Web 端当前选用的模型配置 ID；undefined 表示跟随桌面默认激活模型 */
  private _profileId: string | undefined = undefined
  /** Web 端当前思考模式覆盖；undefined 表示未加载，null 表示跟随模型自身配置 */
  private _thinkingMode: ThinkingMode | null | undefined = undefined
  private _tabCreated = false

  /** 已上传待发送的附件索引（只认本服务签发的 ID，防客户端传入任意本地路径） */
  private uploadedAttachments = new Map<string, WebUploadedAttachment>()

  private _callerCallbacks: AgentCallbacks | null = null
  private _currentAssistantMsg: ChatMessage | null = null

  // ---- 回合看门狗与对账状态 ----
  private _watchdog = new TurnProgressWatchdog()
  private _watchdogTimer: ReturnType<typeof setInterval> | null = null
  private _sftpProgressHandler: (() => void) | null = null
  private _turnCounter = 0
  private _currentTurn: WebTurnInfo | null = null
  private _lastTurn: WebTurnInfo | null = null
  /** 用户主动中止过本回合（终局归类为 aborted） */
  private _abortRequested = false
  /** 看门狗已判定挂死并正在收尾（终局归类为 watchdog_*） */
  private _watchdogWrapup: { reason: TurnStallReason } | null = null

  // ---- 事件广播：供 SSE /api/chat/events 端点使用 ----
  private listeners = new Set<WebChatEventListener>()
  private emittedStepIds = new Set<string>()
  private currentMessageStepId: string | null = null

  subscribe(listener: WebChatEventListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitEvent(event: any) {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* ignore */ }
    }
  }

  setDependencies(deps: WebChatDependencies) {
    this.deps = deps
  }

  setMainWindow(win: WebChatDependencies['mainWindow']) {
    if (this.deps) {
      this.deps.mainWindow = win
    }
  }

  getConfigValue(key: any): any {
    return this.deps?.configService.get(key)
  }

  // ==================== 审批模式与模型选择 ====================

  private getDefaultApprovalMode(): ApprovalMode {
    const rawMode = this.deps?.configService.get('executionMode')
    const mode: ExecutionMode =
      rawMode === 'strict' || rawMode === 'relaxed' || rawMode === 'free' ? rawMode : 'relaxed'
    const autoReview = this.deps?.configService.get('autoApprovalReview') === true
    return approvalFromSettings(mode, autoReview)
  }

  get approvalMode(): ApprovalMode {
    if (this._approvalMode) return this._approvalMode
    const persisted = this.deps?.configService.get('webChatApprovalMode')
    if (isApprovalMode(persisted)) {
      this._approvalMode = persisted
      return persisted
    }
    return this.getDefaultApprovalMode()
  }

  set approvalMode(mode: ApprovalMode) {
    if (!isApprovalMode(mode)) return
    this._approvalMode = mode
    this.deps?.configService.set?.('webChatApprovalMode', mode)
    this.deps?.agentService.updateConfig?.(this.agentId, {
      executionMode: executionModeOfApproval(mode),
      autoApprovalReview: mode === 'autoReview',
    })
  }

  get executionMode(): ExecutionMode {
    return executionModeOfApproval(this.approvalMode)
  }

  set executionMode(mode: ExecutionMode) {
    if (mode !== 'strict' && mode !== 'relaxed' && mode !== 'free') return
    this.approvalMode = mode
  }

  getAvailableModels(): WebChatModelOption[] {
    const profiles = this.deps?.configService.getAiProfiles?.()
    if (!Array.isArray(profiles) || profiles.length === 0) return []
    const defaultId = this.getDefaultProfileId()
    return profiles
      .filter((p): p is AiProfile => Boolean(p && typeof p.id === 'string'))
      .map(p => ({
        id: p.id,
        name: p.name || p.model || p.id,
        model: p.model || '',
        provider: p.provider || '',
        ...(p.modelType ? { modelType: p.modelType } : {}),
        ...(p.thinkingMode ? { thinkingMode: p.thinkingMode } : {}),
        isDefault: p.id === defaultId,
      }))
  }

  private getDefaultProfileId(): string | undefined {
    const active = this.deps?.configService.getActiveAiProfile?.()
    if (typeof active === 'string' && active.trim()) return active
    if (active && typeof active === 'object' && typeof active.id === 'string') return active.id
    return undefined
  }

  getEffectiveProfileId(): string | undefined {
    const models = this.getAvailableModels()
    if (!this._profileId) {
      const persisted = this.deps?.configService.get('webChatProfileId')
      if (typeof persisted === 'string' && persisted.trim()) {
        this._profileId = persisted.trim()
      }
    }
    if (this._profileId) {
      if (models.length === 0 || models.some(m => m.id === this._profileId)) {
        return this._profileId
      }
      // 之前选中的模型已被删除，自动回退到默认模型
      this._profileId = undefined
      this.deps?.configService.set?.('webChatProfileId', '')
    }
    return this.getDefaultProfileId()
  }

  setProfileId(profileId: string | undefined | null): boolean {
    if (!profileId) {
      this._profileId = undefined
      this.deps?.configService.set?.('webChatProfileId', '')
      const fallback = this.getDefaultProfileId()
      if (fallback) {
        this.deps?.agentService.updateConfig?.(this.agentId, { profileId: fallback })
      }
      return true
    }
    const models = this.getAvailableModels()
    if (models.length > 0 && !models.some(m => m.id === profileId)) {
      return false
    }
    this._profileId = profileId
    this.deps?.configService.set?.('webChatProfileId', profileId)
    this.deps?.agentService.updateConfig?.(this.agentId, { profileId })
    return true
  }

  getThinkingMode(): ThinkingMode | undefined {
    if (this._thinkingMode === undefined) {
      const persisted = this.deps?.configService.get('webChatThinkingMode')
      if (typeof persisted === 'string' && (THINKING_MODES as readonly string[]).includes(persisted)) {
        this._thinkingMode = persisted as ThinkingMode
      } else {
        this._thinkingMode = null
      }
    }
    return this._thinkingMode ?? undefined
  }

  setThinkingMode(mode: ThinkingMode | null | undefined | ''): boolean {
    if (!mode) {
      this._thinkingMode = null
      this.deps?.configService.set?.('webChatThinkingMode', '')
      this.deps?.agentService.updateConfig?.(this.agentId, { thinkingMode: null })
      return true
    }
    if (!(THINKING_MODES as readonly string[]).includes(mode)) {
      return false
    }
    this._thinkingMode = mode
    this.deps?.configService.set?.('webChatThinkingMode', mode)
    this.deps?.agentService.updateConfig?.(this.agentId, { thinkingMode: mode })
    return true
  }

  // ==================== 附件管理 ====================

  async uploadAttachment(
    input: { filename?: string; mimeType?: string; dataBase64?: string },
    uploadDir?: string,
  ): Promise<WebUploadedAttachment> {
    const saved = await saveUploadedAttachment(input, uploadDir)
    this.uploadedAttachments.set(saved.id, saved)
    return saved
  }

  resolveAttachmentIds(ids?: string[]): WebUploadedAttachment[] {
    if (!ids || ids.length === 0) return []
    const items: WebUploadedAttachment[] = []
    const seen = new Set<string>()
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new AttachmentValidationError('Invalid attachment id', 400)
      }
      if (seen.has(rawId)) continue
      seen.add(rawId)
      const found = this.uploadedAttachments.get(rawId)
      if (!found) {
        throw new AttachmentValidationError(`Attachment not found: ${rawId}`, 400)
      }
      items.push(found)
    }
    return items
  }

  private toAttachmentSummaries(items: WebUploadedAttachment[]): WebChatAttachmentSummary[] {
    return items.map(item => ({
      id: item.id,
      filename: item.filename,
      fileSize: item.fileSize,
      fileType: path.extname(item.filename).replace(/^\./, '').toLowerCase() || (item.isImage ? 'image' : 'file'),
      isImage: item.isImage,
    }))
  }

  private formatPromptWithAttachments(text: string, unconsumed: WebUploadedAttachment[], allItems: WebUploadedAttachment[]): string {
    const parts: string[] = []
    if (text) parts.push(text)
    if (unconsumed.length > 0) {
      const lines = unconsumed.map(a => `- ${a.filename}: ${a.filePath}`)
      parts.push(`[用户附带了以下文件，可使用文件工具读取]\n${lines.join('\n')}`)
    }
    if (parts.length === 0 && allItems.length > 0) {
      const names = allItems.map(a => a.filename).join(', ')
      return `[用户发送了附件: ${names}]`
    }
    return parts.join('\n\n')
  }

  // ==================== 状态查询 ====================

  getState() {
    return {
      agentId: this.agentId,
      isRunning: this._isRunning,
      history: this.history,
      pendingConfirm: this._pendingConfirm,
      approvalMode: this.approvalMode,
      executionMode: this.executionMode,
      profileId: this.getEffectiveProfileId() ?? null,
      thinkingMode: this.getThinkingMode() ?? null,
      // 对账用：当前回合信息 + 进行中助手消息快照（页面重连时据此重建气泡）
      turn: this.getTurnStatus(),
      currentAssistant: this._currentAssistantMsg
        ? JSON.parse(JSON.stringify(this._currentAssistantMsg))
        : null
    }
  }

  /**
   * 对账查询：正在跑的回合返回实时状态（含最后进展时间），
   * 已结束的返回最近一回合的终局；从没跑过返回 null。
   */
  getTurnStatus(): WebTurnInfo | null {
    if (this._currentTurn) {
      return { ...this._currentTurn, lastProgressAt: this._watchdog.lastProgressAt }
    }
    return this._lastTurn ? { ...this._lastTurn } : null
  }

  getHistory(): ChatMessage[] { return this.history }
  get isRunning(): boolean { return this._isRunning }
  get pendingConfirm(): any | null { return this._pendingConfirm }
  getAgentId(): string { return this.agentId }

  // ==================== 核心操作 ====================

  private ensureDesktopTab(): void {
    if (!this._tabCreated) {
      this._tabCreated = true
      this.sendToDesktop('gateway:remoteTabCreated', {
        agentId: WebChatService.DESKTOP_AGENT_ID,
        title: '远程对话'
      })
    }
  }

  /**
   * 发送消息：后端直驱 Agent 执行，不依赖前端转发
   *
   * 执行流程：
   * 1. 解析附件（若有）并通知前端创建 tab + 显示任务开始
   * 2. 直接调用 agentService.runAssistant
   * 3. 通过回调将事件推送到前端（IPC）和 SSE 订阅者
   */
  async sendMessage(
    message: string,
    callbacks?: AgentCallbacks,
    remoteChannel?: RemoteChannel,
    options?: SendMessageOptions,
  ): Promise<void> {
    if (!this.deps) throw new Error('Dependencies not set')
    if (this._isRunning) throw new Error('Agent is already running')

    const trimmed = message.trim()
    const uploadedItems = this.resolveAttachmentIds(options?.attachmentIds)
    if (!trimmed && uploadedItems.length === 0) {
      throw new AttachmentValidationError('Message or attachments required', 400)
    }

    const effectiveProfileId = this.getEffectiveProfileId()
    const hasVision = this.deps.configService.hasVisionCapability?.(effectiveProfileId) ?? false
    const media = uploadedItems.length > 0
      ? await prepareWebAgentMedia(uploadedItems, { hasVisionCapability: hasVision })
      : null

    // 消费已绑定的附件 ID，避免重复提交
    for (const item of uploadedItems) {
      this.uploadedAttachments.delete(item.id)
    }

    const promptText = media
      ? this.formatPromptWithAttachments(trimmed, media.unconsumed, uploadedItems)
      : trimmed
    const attachmentSummaries = uploadedItems.length > 0
      ? this.toAttachmentSummaries(uploadedItems)
      : undefined

    this.ensureDesktopTab()

    const remoteChannelValue = remoteChannel || 'desktop'
    const approval = this.approvalMode
    log.info(
      `sendMessage: agentId=${this.agentId}, remoteChannel=${remoteChannelValue}, approval=${approval}, profile=${effectiveProfileId || 'default'}, attachments=${uploadedItems.length}, message="${trimmed.substring(0, 60)}"`
    )

    this.history.push({
      role: 'user',
      content: trimmed,
      timestamp: Date.now(),
      ...(attachmentSummaries ? { attachments: attachmentSummaries } : {}),
      ...(media?.previewImages.length ? { previewImages: media.previewImages } : {}),
    })

    this._currentAssistantMsg = {
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      steps: []
    }

    this._isRunning = true
    this._pendingConfirm = null
    this._callerCallbacks = callbacks || null
    this.emittedStepIds.clear()
    this.currentMessageStepId = null

    // 看门狗与对账：登记本回合、开始计时
    this._abortRequested = false
    this._watchdogWrapup = null
    this._turnCounter++
    const turnStart = Date.now()
    this._currentTurn = {
      turnId: this._turnCounter,
      state: 'running',
      startedAt: turnStart,
      lastProgressAt: turnStart
    }
    this._watchdog.startTurn(turnStart)
    this.startWatchdogTimer()

    this.emitEvent({
      type: 'task_started',
      message: trimmed,
      ...(attachmentSummaries ? { attachments: attachmentSummaries } : {}),
      ...(media?.previewImages.length ? { previewImages: media.previewImages } : {}),
    })

    // 通知前端显示任务开始（前端仅设置 running 状态，不驱动执行）
    this.sendToDesktop('gateway:remoteTaskStarted', {
      agentId: WebChatService.DESKTOP_AGENT_ID,
      message: promptText,
      remoteChannel: remoteChannelValue
    })

    // 后端直驱 Agent
    const context = {
      terminalOutput: [] as string[],
      systemInfo: { os: getLocalOS(), shell: getDefaultShell() },
      terminalType: 'assistant' as const,
      cwd: os.homedir(),
      remoteChannel: remoteChannelValue,
      ...(media?.images.length ? { images: media.images } : {}),
      ...(media?.previewImages.length ? { previewImages: media.previewImages } : {}),
      ...(media?.docPreviewImages.length ? { docPreviewImages: media.docPreviewImages } : {}),
      ...(media?.attachments.length ? { attachments: media.attachments } : {}),
      ...(media?.documentContext ? { documentContext: media.documentContext } : {}),
    }

    const debugMode = this.deps.configService.getAgentDebugMode()
    // 绑定本次回合所属的 agentId，避免 clearHistory() 换掉 agentId 并立刻开启新回合后，
    // 旧回合迟到的 onStep/onComplete/onError/catch 回调污染或误关新回合。
    const runAgentId = this.agentId
    const isStaleRun = () => this.agentId !== runAgentId

    const agentCallbacks = {
      onStart: (_runId: string, userTask: string) => {
        if (isStaleRun()) return
        this.sendToDesktop('agent:running', {
          agentId: WebChatService.DESKTOP_AGENT_ID,
          userTask,
        })
      },
      onStep: (_runId: string, step: any) => {
        if (isStaleRun()) return
        this.onAgentStep(step)
        this.sendToDesktop('agent:step', {
          agentId: WebChatService.DESKTOP_AGENT_ID,
          step: JSON.parse(JSON.stringify(step))
        })
      },
      onStepRemoved: (_runId: string, stepId: string) => {
        if (isStaleRun()) return
        this.sendToDesktop('agent:stepRemoved', {
          agentId: WebChatService.DESKTOP_AGENT_ID,
          stepId,
        })
      },
      onContextBar: (_runId: string, contextBar: import('@shared/types').AgentContextBar) => {
        if (isStaleRun()) return
        this.sendToDesktop('agent:contextBar', {
          agentId: WebChatService.DESKTOP_AGENT_ID,
          contextBar: JSON.parse(JSON.stringify(contextBar)),
        })
      },
      onNeedConfirm: (confirmation: any) => {
        if (isStaleRun()) return
        const clonedArgs = confirmation.toolArgs !== undefined
          ? JSON.parse(JSON.stringify(confirmation.toolArgs))
          : undefined
        this.handleNeedConfirm({
          toolCallId: confirmation.toolCallId,
          toolName: confirmation.toolName,
          toolArgs: clonedArgs,
          riskLevel: confirmation.riskLevel,
          ...(confirmation.displayName !== undefined ? { displayName: confirmation.displayName } : {}),
          ...(confirmation.reasons !== undefined ? { reasons: confirmation.reasons } : {}),
          ...(confirmation.remoteAccess ? { remoteAccess: confirmation.remoteAccess } : {})
        })
        this.sendToDesktop('agent:needConfirm', {
          agentId: WebChatService.DESKTOP_AGENT_ID,
          toolCallId: confirmation.toolCallId,
          toolName: confirmation.toolName,
          toolArgs: clonedArgs,
          riskLevel: confirmation.riskLevel,
          displayName: confirmation.displayName,
          reasons: confirmation.reasons,
          ...(confirmation.remoteAccess ? { remoteAccess: confirmation.remoteAccess } : {})
        })
      },
      onConfirmDismissed: () => {
        if (isStaleRun()) return
        this.dismissPendingConfirm()
      },
      onComplete: (_runId: string, result: string, pendingUserMessages?: Array<string | import('@shared/types').PendingUserHandoff>) => {
        if (isStaleRun()) return
        // 看门狗已收尾的回合，Agent 迟到的回调不再往桌面重复播报
        if (this.onAgentComplete(result)) {
          this.sendToDesktop('agent:complete', { agentId: WebChatService.DESKTOP_AGENT_ID, result, pendingUserMessages })
        }
      },
      onError: (_runId: string, error: string) => {
        if (isStaleRun()) return
        if (this.onAgentError(error)) {
          this.sendToDesktop('agent:error', { agentId: WebChatService.DESKTOP_AGENT_ID, error })
        }
      }
    }

    try {
      await this.deps.agentService.runAssistant(
        runAgentId,
        promptText,
        context,
        {
          enabled: true,
          commandTimeout: 30000,
          autoExecuteSafe: true,
          autoExecuteModerate: true,
          executionMode: executionModeOfApproval(approval),
          autoApprovalReview: approval === 'autoReview',
          thinkingMode: this.getThinkingMode() ?? null,
          debugMode
        },
        effectiveProfileId,
        agentCallbacks
      )
    } catch (error) {
      if (isStaleRun()) return
      const errorMsg = error instanceof Error ? error.message : String(error)
      if (this._isRunning) {
        this.onAgentError(errorMsg)
        this.sendToDesktop('agent:error', { agentId: WebChatService.DESKTOP_AGENT_ID, error: errorMsg })
      }
    }
  }

  /**
   * 统一登记并转发待确认工具调用（同时覆盖 agentCallbacks.onNeedConfirm 与旧 confirm step 路径）
   */
  private handleNeedConfirm(raw: any): void {
    if (!this._isRunning || !raw) return
    const toolCallId = raw.toolCallId || raw.id
    if (toolCallId && this._pendingConfirm?.toolCallId === toolCallId) return

    this._pendingConfirm = {
      toolCallId,
      toolName: raw.toolName,
      toolArgs: raw.toolArgs,
      riskLevel: raw.riskLevel,
      ...(raw.displayName !== undefined ? { displayName: raw.displayName } : {}),
      ...(raw.reasons !== undefined ? { reasons: raw.reasons } : {}),
      ...(raw.remoteAccess ? { remoteAccess: raw.remoteAccess } : {}),
    }
    // 确认在等用户：看门狗冻结静默计时，别把「等人」误判成挂死
    this._watchdog.setConfirmPending(true, Date.now())
    this._callerCallbacks?.onNeedConfirm?.(this._pendingConfirm)
    this.emitEvent({ type: 'need_confirm', confirmation: this._pendingConfirm })
  }

  /**
   * 统一消隐待确认状态：清状态、解冻看门狗、通知调用方、广播 SSE 并关闭桌面确认框（幂等）
   */
  private dismissPendingConfirm(): void {
    if (!this._pendingConfirm) return
    this._pendingConfirm = null
    this._watchdog.setConfirmPending(false, Date.now())
    this._callerCallbacks?.onConfirmDismissed?.()
    this.emitEvent({ type: 'confirm_dismissed' })
    this.sendToDesktop('agent:confirmResolved', {
      agentId: WebChatService.DESKTOP_AGENT_ID,
    })
  }

  /**
   * Agent 步骤事件处理：更新内部状态 + 广播 SSE + 转发给调用方回调
   */
  onAgentStep(step: any): void {
    if (!this._isRunning) return

    // 看门狗先记账（进展/在飞工具/假进展计数），判定在本步处理完后执行
    const verdict = this._watchdog.observeStep(step, Date.now())

    const serializedStep = JSON.parse(JSON.stringify(step))

    if (this._currentAssistantMsg && VISIBLE_STEP_TYPES.has(step.type)) {
      const idx = this._currentAssistantMsg.steps!.findIndex((s: any) => s.id === step.id)
      if (idx === -1) {
        this._currentAssistantMsg.steps!.push(serializedStep)
      } else {
        this._currentAssistantMsg.steps![idx] = serializedStep
      }
    }

    if (step.type === 'message' && step.content && !step.isStreaming) {
      if (this._currentAssistantMsg) this._currentAssistantMsg.content = step.content
    }

    // 广播 SSE 事件
    if (step.type === 'thinking') {
      if (!this.emittedStepIds.has(step.id)) {
        this.emittedStepIds.add(step.id)
        this.emitEvent({ type: 'thinking', content: step.content })
      }
    } else if (step.type === 'message' && step.content) {
      if (!this.emittedStepIds.has(step.id)) {
        this.emittedStepIds.add(step.id)
        this.currentMessageStepId = step.id
        this.emitEvent({ type: 'text_new', content: step.content, stepId: step.id })
      } else {
        this.emitEvent({ type: 'text_replace', content: step.content, stepId: step.id })
      }
    } else if (VISIBLE_STEP_TYPES.has(step.type)) {
      if (!this.emittedStepIds.has(step.id)) {
        this.emittedStepIds.add(step.id)
        this.emitEvent({ type: 'step', step: serializedStep })
      } else {
        this.emitEvent({ type: 'step_update', step: serializedStep })
      }
      if (step.type === 'tool_call') {
        this.currentMessageStepId = null
      }
    }

    // 转发确认请求
    if (step.type === 'confirm') {
      this.handleNeedConfirm(step)
    }

    this._callerCallbacks?.onStep?.(this.agentId, step)

    // 假进展判定：先提醒模型自纠，再犯才收尾（静默判定走定时器，不经这里）
    if (verdict.action === 'nudge') {
      this.sendWatchdogNudge(verdict.toolName)
    } else if (verdict.action === 'wrapup') {
      this.wrapupStalledTurn(verdict.reason)
    }
  }

  /**
   * Agent 执行完成。返回 true 表示本回合在此刻真正收尾；
   * 看门狗已收尾后 Agent 迟到的回调返回 false，调用方不要再重复播报。
   */
  onAgentComplete(result: string): boolean {
    if (!this._isRunning) return false

    if (this._currentAssistantMsg) {
      this._currentAssistantMsg.content = result
      this.history.push(this._currentAssistantMsg)
      this._currentAssistantMsg = null
    }

    this._isRunning = false
    this._pendingConfirm = null

    log.info(`onAgentComplete: agentId=${this.agentId}, result="${result.substring(0, 60)}"`)

    this._callerCallbacks?.onComplete?.(this.agentId, result)
    this._callerCallbacks = null

    this.emitEvent({ type: 'complete', content: result })
    this.emittedStepIds.clear()
    this.currentMessageStepId = null
    this.finishTurnTracking('completed')
    return true
  }

  /**
   * Agent 执行出错（含看门狗收尾、用户中止的归类）。返回值语义同 onAgentComplete。
   */
  onAgentError(error: string): boolean {
    if (!this._isRunning) return false

    const state: WebTurnState = this._watchdogWrapup
      ? (this._watchdogWrapup.reason === 'silence' ? 'watchdog_timeout' : 'watchdog_stuck')
      : (this._abortRequested ? 'aborted' : 'error')

    if (this._currentAssistantMsg) {
      this._currentAssistantMsg.content = `Error: ${error}`
      if (state !== 'error') this._currentAssistantMsg.turnState = state
      this.history.push(this._currentAssistantMsg)
      this._currentAssistantMsg = null
    }

    this._isRunning = false
    this._pendingConfirm = null

    log.info(`onAgentError: agentId=${this.agentId}, state=${state}, error="${error.substring(0, 80)}"`)

    this._callerCallbacks?.onError?.(this.agentId, error)
    this._callerCallbacks = null

    this.emitEvent({ type: 'error', error })
    this.emittedStepIds.clear()
    this.currentMessageStepId = null
    this.finishTurnTracking(state)
    return true
  }

  confirmToolCall(
    toolCallId?: string,
    approved = true,
    modifiedArgs?: Record<string, unknown>,
    alwaysAllow?: boolean
  ): boolean {
    if (!this.deps || !this._pendingConfirm) return false
    const id = toolCallId || this._pendingConfirm.toolCallId
    const result = this.deps.agentService.confirmToolCall(
      this.agentId, id, approved, modifiedArgs, alwaysAllow
    )
    if (result) {
      this.dismissPendingConfirm()
    }
    return result
  }

  abort(source: AbortSource = 'user'): boolean {
    if (!this.deps || !this._isRunning) return false
    this._abortRequested = true
    return this.deps.agentService.abort(this.agentId, source)
  }

  async supplement(message: string, attachmentIds?: string[]): Promise<boolean> {
    if (!this.deps || !this._isRunning) return false
    const trimmed = message.trim()
    const uploadedItems = this.resolveAttachmentIds(attachmentIds)
    if (!trimmed && uploadedItems.length === 0) return false

    let media = null
    if (uploadedItems.length > 0) {
      const effectiveProfileId = this.getEffectiveProfileId()
      const hasVision = this.deps.configService.hasVisionCapability?.(effectiveProfileId) ?? false
      media = await prepareWebAgentMedia(uploadedItems, { hasVisionCapability: hasVision })
      for (const item of uploadedItems) {
        this.uploadedAttachments.delete(item.id)
      }
    }

    const promptText = media
      ? this.formatPromptWithAttachments(trimmed, media.unconsumed, uploadedItems)
      : trimmed

    return this.deps.agentService.addUserMessage(
      this.agentId,
      promptText,
      media?.attachments.length ? media.attachments : undefined,
      media?.documentContext,
      media?.images.length ? media.images : undefined,
    )
  }

  clearHistory(): void {
    // 挂死自救：先中止在跑的回合、再复位运行标志。此前不复位 _isRunning，
    // 回合一旦挂死，清历史后新消息仍被当作补充信息，Web 通道只能重启恢复。
    if (this._isRunning) {
      try { this.abort('system') } catch { /* ignore */ }
      this._isRunning = false
    }
    if (this.deps) {
      this.deps.agentService.cleanupAgent(this.agentId)
    }
    const hadPendingConfirm = Boolean(this._pendingConfirm)
    this.agentId = `remote-agent-${uuidv4()}`
    this._tabCreated = false
    this.history = []
    this._pendingConfirm = null
    this._callerCallbacks = null
    this._currentAssistantMsg = null
    this.stopWatchdogTimer()
    this._watchdog.endTurn()
    this._currentTurn = null
    this._lastTurn = null
    this._watchdogWrapup = null
    this._abortRequested = false
    this.uploadedAttachments.clear()
    if (hadPendingConfirm) {
      this.sendToDesktop('agent:confirmResolved', {
        agentId: WebChatService.DESKTOP_AGENT_ID,
      })
    }
    this.emitEvent({ type: 'history_cleared' })
  }

  getAgentStatus(): any {
    if (!this.deps) return null
    return this.deps.agentService.getRunStatus(this.agentId)
  }

  async dispose(): Promise<void> {
    this.stopWatchdogTimer()
    this.uploadedAttachments.clear()
    if (this.deps) {
      try { this.deps.agentService.cleanupAgent(this.agentId) } catch { /* ignore */ }
    }
  }

  // ==================== 回合看门狗 ====================

  /** 静默阈值：读配置（合法值 ≥60 秒才用），否则默认 15 分钟 */
  private watchdogTimeoutMs(): number {
    const raw = this.deps?.configService.get('webTurnWatchdogTimeoutMs')
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_WEB_TURN_WATCHDOG_TIMEOUT_MS
      ? raw
      : DEFAULT_WEB_TURN_WATCHDOG_TIMEOUT_MS
  }

  private startWatchdogTimer(): void {
    this.stopWatchdogTimer()
    // 与 SFTP 大文件断点续传协同：传输期间持续有字节进度即刷新看门狗时钟，不误判静默
    if (this.deps?.sftpService) {
      const onTransferProgress = () => {
        if (this._isRunning) this._watchdog.noteProgress(Date.now())
      }
      this._sftpProgressHandler = onTransferProgress
      try { this.deps.sftpService.on('transfer-progress', onTransferProgress) } catch { /* ignore */ }
    }

    const timer = setInterval(() => {
      if (!this._isRunning) return
      const verdict = this._watchdog.checkSilence(Date.now(), this.watchdogTimeoutMs())
      if (verdict.action === 'wrapup') this.wrapupStalledTurn(verdict.reason)
    }, WATCHDOG_TICK_MS)
    // 不让看门狗定时器单独吊住进程退出
    if (typeof (timer as NodeJS.Timeout).unref === 'function') {
      ;(timer as NodeJS.Timeout).unref()
    }
    this._watchdogTimer = timer
  }

  private stopWatchdogTimer(): void {
    if (this._sftpProgressHandler) {
      try { this.deps?.sftpService?.off('transfer-progress', this._sftpProgressHandler) } catch { /* ignore */ }
      this._sftpProgressHandler = null
    }
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer)
      this._watchdogTimer = null
    }
  }

  /** 回合收尾的统一记账：停表、把当前回合挪进「最近一回合」供对账查询 */
  private finishTurnTracking(state: WebTurnState): void {
    const lastProgressAt = this._watchdog.lastProgressAt
    this.stopWatchdogTimer()
    this._watchdog.endTurn()
    if (this._currentTurn) {
      this._currentTurn.state = state
      this._currentTurn.lastProgressAt = lastProgressAt
      this._currentTurn.endedAt = Date.now()
      this._lastTurn = this._currentTurn
      this._currentTurn = null
    }
    this._watchdogWrapup = null
    this._abortRequested = false
  }

  /**
   * 假进展提醒：回合还在正常运转、只是原地打转时，静默注入一条
   * 纠正提示让模型自纠（silent 注入只进待处理队列、不上墙，
   * 不会冒充用户发言）。只提醒一次，再犯由计数阈值走收尾。
   */
  private sendWatchdogNudge(toolName: string): void {
    if (!this.deps) return
    log.warn(`Turn watchdog nudge: agentId=${this.agentId}, tool=${toolName || 'unknown'}（疑似原地打转，先提醒模型自纠）`)
    try {
      this.deps.agentService.addUserMessage(
        this.agentId,
        t('webchat.watchdog_nudge_stuck', { name: toolName || '?' }),
        undefined, undefined, undefined, undefined, true
      )
    } catch { /* ignore */ }
  }

  /**
   * 挂死收尾：走既有中止路径 + 既有出错收口，不另起一套状态复位。
   * - 先给悬空工具调用补「结果未知」的合成结果再落盘：半截回合里
   *   「有调用、无结果」的步会让下一回合组装历史时配不上对；
   * - Agent 迟到的完成/出错回调会被 _isRunning 守卫丢弃，不污染下一回合；
   * - 桌面端单独补一份 error 播报（迟到回调那份已被 transitioned 守卫拦下）。
   */
  private wrapupStalledTurn(reason: TurnStallReason): void {
    if (!this._isRunning || this._watchdogWrapup) return
    this._watchdogWrapup = { reason }
    const message = reason === 'silence'
      ? t('error.web_turn_no_progress', { minutes: Math.round(this.watchdogTimeoutMs() / 60_000) })
      : t('error.web_turn_stuck_loop')
    log.warn(`Turn watchdog wrap-up: agentId=${this.agentId}, reason=${reason}`)

    const staleAgentId = this.agentId
    this.closeDanglingToolCalls()
    try { this.deps?.agentService.abort(staleAgentId, 'system') } catch { /* ignore */ }
    // 静默挂死时底层 run 可能尚未真正退出：先隔离旧 agentId，避免紧接着的新回合与其并发重入
    if (reason === 'silence') {
      try { this.deps?.agentService.cleanupAgent(staleAgentId) } catch { /* ignore */ }
      this.agentId = `remote-agent-${uuidv4()}`
    }
    this.onAgentError(message)
    this.sendToDesktop('agent:error', { agentId: WebChatService.DESKTOP_AGENT_ID, error: message })
  }

  /** 闭合当前助手消息里悬空的工具调用/提问步，补合成结果与终态 */
  private closeDanglingToolCalls(): void {
    const msg = this._currentAssistantMsg
    if (!msg?.steps) return
    for (const step of msg.steps) {
      if (step.type === 'tool_call' && step.toolResult == null) {
        step.toolResult = t('error.tool_result_unknown')
        step.success = false
        step.isStreaming = false
      } else if (step.type === 'asking' && !isAskingSettled(step.askingStatus)) {
        step.askingStatus = 'cancelled'
      }
    }
  }

  // ==================== 内部方法 ====================

  private sendToDesktop(channel: string, ...args: any[]) {
    try {
      const mw = this.deps?.mainWindow
      if (mw && !mw.webContents.isDestroyed()) {
        mw.webContents.send(channel, ...args)
      }
    } catch { /* window destroyed */ }
  }
}

// ==================== 单例管理 ====================

let instance: WebChatService | null = null

export function getWebChatService(): WebChatService {
  if (!instance) instance = new WebChatService()
  return instance
}
