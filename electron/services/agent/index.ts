/**
 * Agent 服务
 * 
 * OOP 重构版本：AgentService 作为工厂和生命周期管理器
 * 实际执行逻辑在 Agent 基类和 SailFish 子类中
 */
import { randomUUID } from 'crypto'
import os from 'os'
import type { AiService, AiMessage } from '../ai.service'
import type { PtyService } from '../pty.service'
import type { SshService } from '../ssh.service'
import type { SftpService } from '../sftp.service'
import type { McpService } from '../mcp.service'
import type { ConfigService } from '../config.service'
import { UnifiedTerminalService } from '../unified-terminal.service'

import type {
  AgentConfig,
  AgentStep,
  AgentContext,
  AgentCallbacks,
  HostProfileServiceInterface,
  RiskLevel,
  AgentServices,
  RunStatus,
  AgentExecutionPhase,
  CommandRiskPolicy,
  CompactContextResult,
  TaskReceiptText,
  TerminalType,
} from './types'
import { COMPANION_AGENT_KEY, type AbortSource, type ApprovalMode, type AssignedBy, type VisibleConversationSkill, type GoalContract as GoalSnapshot } from '@shared/types'
import { getDefaultShell, getLocalOS } from '../../utils/platform'
import { SailFish } from './sailfish'
import { TaskSupervisor } from './task-supervisor'
import { deliverProactiveMessage, sendProactiveAskToIm, sendProactiveToIm } from './proactive-deliver'
import { CompanionRelay } from './companion-relay'
import type { CompanionDeliveryOptions, CompanionMessage } from './companion-delivery'
import { ConversationStore, ConversationManager, Companion, Conversation } from '../conversation'
import { CompanionSeedPicker, createThinkingFeed, type CompanionPickReply } from '../conversation/companion-seed'
import { assessCommandRisk, analyzeCommand } from './risk-assessor'
import type { CommandHandlingInfo } from './risk-assessor'
import { setConfigService as setI18nConfigService, t } from './i18n'
import { getTerminalStateService } from '../terminal-state.service'
import { getKnowledgeService } from '../knowledge'
import { createLogger } from '../../utils/logger'
import { conversationRootId } from './skills/browser/session-key'
import { setAttachLockRunningChecker } from './skills/browser/bridge-session'
import { GoalRuntime, agentSupportsGoal } from './goal/goal-runtime'
import { GoalContract } from './goal/goal-contract'

const log = createLogger('AgentService')

// 重新导出类型，供外部使用
export type {
  AgentConfig,
  AgentStep,
  AgentContext,
  RiskLevel,
  CommandHandlingInfo,
  AgentServices,
  RunStatus
}
export { assessCommandRisk, analyzeCommand }

// 导出 Agent 类
export { Agent } from './agent'
export { SailFish } from './sailfish'
/** @deprecated Use SailFish instead */
export { SailFish as TerminalAgent } from './sailfish'

/**
 * Agent 服务 - 工厂和生命周期管理器
 * 
 * 概念模型（v2）：一个 tab = 一个 Agent + N 个终端窗格。
 *   - 终端 Agent：agentKey = tabId（前端的 tab.id，跨多个窗格稳定）
 *   - 助手 Agent：agentKey = agentId（前端生成的 UUID）
 *   - 固定 Agent：__companion__（IM/桌面）、__watch__（关切）、__wakeup__（唤醒/心跳）
 *
 * Agent 实例的生命周期独立于底层 PTY/SSH。窗格关闭、SSH 断开都不应清理 Agent；
 * 只在 tab 关闭时由前端显式调 cleanupAgent(tabId) 清理。
 *
 * 职责：
 * - 创建和管理 SailFish 实例
 * - 管理全局回调
 */
export class AgentService {
  /** 陪伴 Agent 固定 ID：IM 对话、桌面助手共用同一实例 */
  static readonly COMPANION_AGENT_ID = '__companion__'
  /** Watch Agent key 前缀（legacy 整 key `__watch__`）；并发后每关切用 `watchAgentKeyFor(id)` → `__watch__:${id}` */
  static readonly WATCH_AGENT_ID = '__watch__'

  /** Agent 实例映射（按 agentKey 索引：终端 Agent 用 tabId，助手/固定 Agent 用 agentId） */
  private agents: Map<string, SailFish> = new Map()

  /** Companion 单例（关系线领域对象，setHistoryService 时装配）。 */
  private _companion?: Companion

  /** 依赖服务集合 */
  private services: AgentServices
  
  /** 默认回调 */
  private defaultCallbacks: AgentCallbacks = {}

  /** 不是从某个界面发起的一句（联络替用户说的等）：过程照样推给打开着的界面 */
  private uiCallbacksFor?: (agentKey: string) => AgentCallbacks | undefined

  private skillsChangedListeners: Array<(agentKey: string, skills: VisibleConversationSkill[]) => void> = []

  private readonly goalRuntime: GoalRuntime
  private goalUpdatedListener?: (payload: { agentKey: string; goal?: GoalSnapshot }) => void

  constructor(
    aiService: AiService, 
    ptyService: PtyService,
    hostProfileService?: HostProfileServiceInterface,
    mcpService?: McpService,
    configService?: ConfigService,
    sshService?: SshService,
    sftpService?: SftpService
  ) {
    // 创建统一终端服务
    let unifiedTerminalService: UnifiedTerminalService | undefined
    if (sshService) {
      unifiedTerminalService = new UnifiedTerminalService(ptyService, sshService)
    }
    
    // 组装服务集合
    this.services = {
      aiService,
      ptyService,
      sshService,
      sftpService,
      unifiedTerminalService,
      hostProfileService,
      mcpService,
      configService
    }

    // 任务监督（联络任务管理）：注入 services，供 Agent 基类事件挂钩与 manage_tasks 工具使用
    this.services.taskSupervisor = new TaskSupervisor(this)
    this.services.companionRelay = new CompanionRelay(this)

    // 初始化 i18n
    if (configService) {
      setI18nConfigService(configService)
    }

    setAttachLockRunningChecker((rootId) => this.isConversationRunning(rootId))

    this.goalRuntime = new GoalRuntime({
      persist: (agent) => agent.persistConversation(),
      notify: (agentKey, goal) => this.goalUpdatedListener?.({ agentKey, goal }),
      runAgent: (agent, message, context, options) => agent.run(message, context, options),
    })
  }

  onGoalUpdated(listener: (payload: { agentKey: string; goal?: GoalSnapshot }) => void): void {
    this.goalUpdatedListener = listener
  }
  
  // ==================== 服务设置（延迟初始化） ====================

  /**
   * 设置 SSH 服务
   */
  setSshService(sshService: SshService): void {
    this.services.sshService = sshService
    if (this.services.ptyService) {
      this.services.unifiedTerminalService = new UnifiedTerminalService(
        this.services.ptyService, 
        sshService
      )
    }
  }

  /**
   * 声明这个程序没有窗口（命令行）。Agent 手里不再有产出物面板和终端窗格的工具。
   */
  setHostWithoutUi(): void {
    this.services.hostHasUi = false
  }

  /**
   * 设置 SFTP 服务
   */
  setSftpService(sftpService: SftpService): void {
    this.services.sftpService = sftpService
  }

  /**
   * 设置 MCP 服务
   */
  setMcpService(mcpService: McpService): void {
    this.services.mcpService = mcpService
  }

  /**
   * 设置历史记录服务
   */
  setHistoryService(historyService: import('../history.service').HistoryService): void {
    this.services.historyService = historyService
    // 随 historyService 一并装配会话策略 / 查询接缝（按 kind 决策回种、会话查询委托）。
    // ConversationStore 现在直接包 AgentRecordStore（会话存储聚合），不再伸手进 HistoryService 这个大类。
    this.services.conversationManager = new ConversationManager(
      new ConversationStore(historyService.getAgentRecordStore())
    )
    // 装配 Companion 单例（关系线领域对象，封装 companion → task 抽取等流程）。
    // 当前为轻量版，只收口 fork 重构所需的 extractTask；后续工程搬迁合并视图/主动消息至此。
    this._companion = new Companion(historyService)
  }

  /**
   * 取会话管理器（读侧权威：会话 list/search/get/delete + kind 策略）。
   * 供 main.ts 的 history:* 读侧 IPC handler 走统一接缝，而非各处直接调 HistoryService。
   * 仅在 `setHistoryService` 后可用。
   */
  getConversationManager(): ConversationManager | undefined {
    return this.services.conversationManager
  }

  /**
   * 取 companion 关系线的合并视图 record（供联络 tab 重启后恢复历史展示）。
   * 薄转发到 `Companion.getMergedViewRecord`——companion 未装配（setHistoryService 未跑）返回 undefined。
   */
  getCompanionMergedViewRecord(): import('../history.service').AgentRecord | undefined {
    if (!this._companion) return undefined
    return this._companion.getMergedViewRecord() ?? undefined
  }

  /**
   * 设置插件注册表
   */
  setPluginRegistry(pluginRegistry: import('../plugin/registry').PluginRegistry): void {
    this.services.pluginRegistry = pluginRegistry
  }

  // ==================== 工厂方法 ====================

  /**
   * 把 ConfigService 中的 commandRiskPolicy 注入 Agent。
   * 仅在 Agent 新建时调用一次（默认值）；后续用户改 policy 后通过 updateConfig 覆盖。
   */
  private bindSkillsChangedHook(agentKey: string, agent: SailFish): void {
    agent.setSkillsChangedHook(() => {
      const skills = agent.listVisibleSkills()
      for (const listener of this.skillsChangedListeners) {
        listener(agentKey, skills)
      }
    })
  }

  onSkillsChanged(listener: (agentKey: string, skills: VisibleConversationSkill[]) => void): () => void {
    this.skillsChangedListeners.push(listener)
    return () => {
      this.skillsChangedListeners = this.skillsChangedListeners.filter(l => l !== listener)
    }
  }

  private applyDefaultCommandRiskPolicy(agent: SailFish): void {
    const cs = this.services.configService
    if (!cs) return
    try {
      agent.commandRiskPolicy = cs.getCommandRiskPolicy()
    } catch (err) {
      log.warn('Failed to apply default commandRiskPolicy:', err)
    }
  }

  /**
   * 获取或创建 Agent 实例
   *
   * @param agentKey Agent 标识符。终端 Agent 传 tabId，固定 Agent 传 __companion__/__watch__。
   *   形参名保留为 ptyId 仅为向后兼容；新代码请按 agentKey 语义传入。
   */
  getOrCreateAgent(ptyId: string): SailFish {
    let agent = this.agents.get(ptyId)
    if (!agent) {
      agent = new SailFish(this.services)
      agent.setAgentId(ptyId)
      agent.setCallbacks(this.defaultCallbacks)
      this.applyDefaultCommandRiskPolicy(agent)
      this.agents.set(ptyId, agent)
      agent.setGoalChangedListener((goal) => this.goalUpdatedListener?.({ agentKey: ptyId, goal }))
      log.info(`Created agent: agentKey=${ptyId}`)
    }
    this.bindSkillsChangedHook(ptyId, agent)
    return agent
  }

  /**
   * 获取 Agent 实例（不创建）
   * @param ptyId 实际语义为 agentKey（终端 = tabId，助手 = agentId UUID）
   */
  getAgent(ptyId: string): SailFish | undefined {
    return this.agents.get(ptyId)
  }

  /**
   * 枚举全部 in-memory Agent 实例（供 TaskSupervisor 枚举受管任务；
   * kind 过滤与排序决策在 supervisor 侧）。
   */
  getAllAgentEntries(): Array<{ agentKey: string; agent: SailFish }> {
    return Array.from(this.agents.entries()).map(([agentKey, agent]) => ({ agentKey, agent }))
  }

  /** 供 TaskSupervisor 持久化联络线事件（proactive_notice 记录） */
  getHistoryService(): import('../history.service').HistoryService | undefined {
    return this.services.historyService
  }

  /** 供 TaskSupervisor 在开跑前锁住交办标题、定下这场的审批方式、记下是谁派的 */
  prepareAssignedTask(agentId: string, title: string, approval: ApprovalMode, assignedBy: AssignedBy): void {
    const agent = this.createAssistantAgent(agentId)
    agent.armLockedTitle(title)
    agent.setApproval(approval)
    agent.armAssignedBy(assignedBy)
  }

  /** 这场对话是谁派的；没有 = 用户自己开的或还没记下 */
  assignedByOf(agentKey: string): AssignedBy | undefined {
    return this.getAgent(agentKey)?.getAssignedBy()
  }

  /**
   * 丢掉联络派出的这场任务：不再落盘，正在跑的先停，历史记录删掉，界面上的窗口关掉。
   * 返回要关掉的会话号。
   */
  forgetAssignedTask(agentKey: string): string[] {
    const agent = this.getAgent(agentKey)
    const liveSessionId = agent?.getSessionId()
    const running = !!agent?.getRunStatus()?.isRunning
    if (agent) {
      agent.discardSession(running ? () => this.cleanupAgent(agentKey) : undefined)
      if (running) agent.abort()
      else this.cleanupAgent(agentKey)
    }

    const deleted = this.services.historyService?.deleteCompanionTaskRecords(agentKey) ?? []
    const sessionIds = [...deleted]
    if (liveSessionId && !sessionIds.includes(liveSessionId)) sessionIds.push(liveSessionId)
    this.dropConversationKnowledge(sessionIds)
    this.notifyTasksRemoved(agentKey, sessionIds)
    return sessionIds
  }

  private dropConversationKnowledge(sessionIds: string[]): void {
    const knowledge = getKnowledgeService()
    if (!knowledge) return
    for (const id of sessionIds) {
      void knowledge.removeConversation(id).catch(err => {
        log.warn(`删除任务的对话索引失败 (${id}):`, err)
      })
    }
  }

  /** 告诉界面这些会话已经不在了，侧栏去掉、打开的窗口关掉 */
  private notifyTasksRemoved(agentKey: string, sessionIds: string[]): void {
    try {
      const { BrowserWindow } = require('electron') as typeof import('electron')
      const windows = BrowserWindow?.getAllWindows?.() ?? []
      for (const win of windows) {
        if (!win.isDestroyed()) {
          win.webContents.send('history:taskDeleted', { agentKey, sessionIds })
        }
      }
    } catch (err) {
      log.debug('通知界面任务已删除失败:', err)
    }
  }

  /**
   * 改某场对话的审批方式（界面下拉框）。实例还不在就按形态建出来先记着，开跑时交给会话。
   */
  setApproval(agentKey: string, approval: ApprovalMode, surface: 'assistant' | 'terminal'): void {
    const agent = surface === 'assistant' ? this.createAssistantAgent(agentKey) : this.getOrCreateAgent(agentKey)
    agent.setApproval(approval)
  }

  /** 供 TaskSupervisor 读取运行配置（如 CLI 直驱任务的 debugMode） */
  getConfigService(): ConfigService | undefined {
    return this.services.configService
  }

  /** 任务监督门面（构造时必然就绪）；CLI 等宿主用于轮询受管任务状态 / 转达确认 */
  getTaskSupervisor(): import('./task-supervisor').TaskSupervisor {
    return this.services.taskSupervisor!
  }

  /**
   * 按 sessionId 设置展示标题：同步所有匹配的 in-memory Conversation，并轻量落盘。
   * 标题未变化时不写盘。
   */
  setConversationTitleBySessionId(
    sessionId: string,
    title: string,
    opts?: { locked?: boolean }
  ): boolean {
    const trimmed = title.trim()
    if (!sessionId || !trimmed) return false

    for (const agent of this.agents.values()) {
      if (agent.getSessionId() === sessionId) {
        agent.setConversationTitle(trimmed, opts)
      }
    }

    const history = this.services.historyService
    if (history) {
      return history.updateConversationTitle(sessionId, trimmed, opts)
    }
    return true
  }

  /**
   * 检查是否存在 Agent 实例
   * @param ptyId 实际语义为 agentKey
   */
  hasAgent(ptyId: string): boolean {
    return this.agents.has(ptyId)
  }

  /**
   * 是否存在正在运行（ReAct 循环执行中）的 Agent。
   * 覆盖终端 / 助手 / Watch / IM 等所有 Agent 实例。
   * 用于数据目录迁移前提示用户：重启会中断进行中的任务。
   */
  hasRunningAgents(): boolean {
    return Array.from(this.agents.values()).some(agent => agent.isRunning())
  }

  /**
   * 这场对话（含伙计）是否还有人在跑。
   * 吸附锁用：占着用户浏览器的那场还在跑，别的对话不能抢。
   */
  isConversationRunning(rootId: string): boolean {
    const root = conversationRootId(rootId)
    for (const [key, agent] of this.agents) {
      if (conversationRootId(key) === root && agent.isRunning()) return true
    }
    return false
  }
  
  /**
   * 创建独立助手 Agent（无终端绑定）
   *
   * 注：是否为「持久命名 Agent」（固定 ID、跨重启回种历史）不再由这里手动 mark，而是由
   * Agent 按 `agentId → inferConversationKind → CONVERSATION_POLICY` 自决（companion/watch=true）。
   */
  createAssistantAgent(agentId: string): SailFish {
    let agent = this.agents.get(agentId)
    if (!agent) {
      agent = new SailFish(this.services)
      agent.setAgentId(agentId)
      agent.setCallbacks(this.defaultCallbacks)
      this.applyDefaultCommandRiskPolicy(agent)
      this.agents.set(agentId, agent)
      agent.setGoalChangedListener((goal) => this.goalUpdatedListener?.({ agentKey: agentId, goal }))
      log.info(`Created assistant agent: ${agentId} (persistentNamed=${agent.isPersistentNamedAgent()})`)
    }
    this.bindSkillsChangedHook(agentId, agent)
    return agent
  }

  /**
   * Fork（同质分叉）：从一个已存在的 task Agent 会话分叉出一个新的助手 Agent。
   *
   * @deprecated 新代码请用 `forkTask`——语义更清晰（task → task 同质分叉，区别于
   * companion → task 的 `extractTaskFromCompanion`）。本方法保留为薄转发，兼容现有调用点。
   */
  async forkAgent(opts: {
    sourceAgentKey: string
    newAgentId: string
    untilTaskCount?: number
    targetMode?: 'assistant'
    titleSuffix?: string
    sourceSessionId?: string
  }): Promise<{
    newSessionId: string
    newAgentId: string
    sourceUserTask: string
    newRecord: import('../history.service').AgentRecord
  } | null> {
    // companion 走 extractTaskFromCompanion（异质转化）；task 走 forkTask（同质分叉）。
    if (opts.sourceAgentKey === AgentService.COMPANION_AGENT_ID) {
      // untilTaskCount 是旧语义（截止到第 N 个，1-based）；新语义 anchorTaskIndex 是 0-based 锚点位置。
      // untilTaskCount = group.index + 1 → anchorTaskIndex = untilTaskCount - 1
      const anchorTaskIndex = opts.untilTaskCount !== undefined ? opts.untilTaskCount - 1 : undefined
      const result = await this.extractTaskFromCompanion({
        newAgentId: opts.newAgentId,
        anchorTaskIndex,
        titleSuffix: opts.titleSuffix
      })
      if (!result) return null
      return {
        newSessionId: result.newSessionId,
        newAgentId: result.newAgentId,
        sourceUserTask: result.sourceUserTask,
        newRecord: result.newRecord
      }
    }
    return this.forkTask({
      sourceAgentKey: opts.sourceAgentKey,
      newAgentId: opts.newAgentId,
      untilTaskCount: opts.untilTaskCount,
      titleSuffix: opts.titleSuffix,
      sourceSessionId: opts.sourceSessionId
    })
  }

  /**
   * 同质分叉（task → task）：从一个已存在的 task Agent 会话分叉出新助手 Agent。
   *
   * 流程：
   *  1. 取源 record：in-memory（`toCheckpointRecord`）优先；in-memory 空时从磁盘读
   *     `sourceSessionId`（lazy Agent 尚未通过首条消息装载会话的时序差场景）
   *  2. `Conversation.forkFromRecord` 截断产出新 Conversation（含 transcript）
   *  3. `startTaskFromConversation` 落盘 + 建 Agent + 装载
   *
   * 安全约束：
   *  - 源 Agent 不存在 / 在运行中（且未指定 untilTaskCount）/ 无会话数据时返回 null
   *  - HistoryService 未注入时返回 null（fork 必须能持久化）
   *  - 跨模式 fork（终端→助手）不传 cache snapshot：源 system prompt 含终端工具，
   *    新 Agent system prompt 不同，cache 不会命中且历史 messages 中残留的终端 tool_call
   *    在新工具列表里"看起来不存在"——保守起见走 cold start
   */
  async forkTask(opts: {
    sourceAgentKey: string
    newAgentId: string
    untilTaskCount?: number
    titleSuffix?: string
    /** 源 Agent 无 in-memory 会话时（如前端仅从 HistoryService 加载历史），用此 sessionId 从磁盘分叉 */
    sourceSessionId?: string
  }): Promise<{
    newSessionId: string
    newAgentId: string
    sourceUserTask: string
    /** 截断后的完整 AgentRecord——前端用它调 restoreAgentHistory 把 steps 填到新 tab */
    newRecord: import('../history.service').AgentRecord
  } | null> {
    const historyService = this.services.historyService
    if (!historyService) {
      log.warn(`forkTask: historyService not available`)
      return null
    }

    const sourceAgent = this.getAgent(opts.sourceAgentKey)
    // 运行中仅允许按 task 截断分叉（已完成段落）；全量 fork 会带上进行中的半截 task
    if (sourceAgent?.isRunning() && opts.untilTaskCount === undefined) {
      log.warn(`forkTask: source agent is running, refuse full fork`)
      return null
    }

    // 取源 record：in-memory 优先（toCheckpointRecord 含进行中状态，比磁盘更全）；
    // in-memory 空（lazy Agent 尚未装载）时从磁盘读 sourceSessionId。
    let sourceRecord: import('../history.service').AgentRecord | null = null
    let sourceTerminalType: import('@shared/types').TerminalType | undefined

    if (sourceAgent) {
      sourceRecord = sourceAgent.toRecordForFork()
      sourceTerminalType = sourceAgent.getTerminalType()
    }

    if (!sourceRecord && opts.sourceSessionId) {
      const historyRecord = historyService.getAgentRecordById(opts.sourceSessionId)
      if (historyRecord) {
        sourceRecord = historyRecord
        sourceTerminalType = historyRecord.terminalType
      }
    }

    if (!sourceRecord) {
      log.warn(
        `forkTask: no session data to fork: sourceAgentKey=${opts.sourceAgentKey}, ` +
        `sourceSessionId=${opts.sourceSessionId ?? 'none'}`
      )
      return null
    }

    const newSessionId = `session_${Date.now()}_fork_${randomUUID()}`
    const forkOpts = {
      untilTaskCount: opts.untilTaskCount,
      titleSuffix: opts.titleSuffix ?? ''
    }

    const forked = Conversation.forkFromRecord(sourceRecord, newSessionId, forkOpts)
    if (!forked) {
      log.warn(`forkTask: forkFromRecord returned null (no user_task in source)`)
      return null
    }
    const { conversation: newConversation, record: newRecord } = forked

    // 存档消息里没有系统提示。同模式也先带着这份历史；接着说时发现前缀没有系统提示，会冷启动补上。
    // 跨模式（terminal→assistant）系统提示本来就不同，不传这份前缀。
    const targetMode = 'assistant'
    const sourceIsAssistant = sourceTerminalType === undefined || sourceTerminalType === 'assistant'
    const isSameMode = targetMode === 'assistant' && sourceIsAssistant
    const cachePrefix = isSameMode && newRecord.messages && newRecord.messages.length > 0
      ? (newRecord.messages as AiMessage[])
      : undefined

    this.startTaskFromConversation(newConversation, newRecord, opts.newAgentId, { cachePrefix })

    log.info(
      `Forked task: source=${opts.sourceAgentKey} → new=${opts.newAgentId}, ` +
      `sessionId=${newSessionId}, untilTaskCount=${opts.untilTaskCount ?? 'all'}, ` +
      `cacheSnapshotCarried=${!!cachePrefix}, ` +
      `titleSuffix="${opts.titleSuffix ?? ''}", newRecord.userTask="${newRecord.userTask}"`
    )

    return {
      newSessionId,
      newAgentId: opts.newAgentId,
      sourceUserTask: newRecord.userTask,
      newRecord
    }
  }

  /**
   * 原地截断指定任务会话到某条用户消息（`user_task` 或 `user_supplement`）之前，
   * 用于「编辑历史消息并重新发送」。
   * 若会话正在运行，先中止并等待当前 run 彻底收尾再截断；
   * 若 Agent 尚未装载该会话（刚从历史打开），先从磁盘恢复后截断。
   */
  async truncateBeforeStep(opts: {
    agentKey: string
    stepId: string
    sessionId?: string
    surface: 'assistant' | 'terminal'
  }): Promise<{
    success: true
    sessionId: string
    steps: import('@shared/types').AgentStep[]
  } | {
    success: false
    error: string
  }> {
    if (opts.agentKey === COMPANION_AGENT_KEY) {
      return { success: false, error: '联络会话不支持编辑历史消息' }
    }

    const agent = opts.surface === 'assistant'
      ? this.createAssistantAgent(opts.agentKey)
      : this.getOrCreateAgent(opts.agentKey)

    if (agent.isRunning()) {
      agent.abort()
      await agent.waitForIdle(5000)
      if (agent.isRunning()) {
        return { success: false, error: '当前任务未能及时停止，请先手动停止后再编辑' }
      }
    }

    if (!agent.hasConversation() && opts.sessionId && this.services.historyService) {
      const record = this.services.historyService.getAgentRecordById(opts.sessionId)
      if (record) {
        const conv = Conversation.fromRecord(record)
        conv.rebind(opts.agentKey)
        agent.attachConversation(conv)
      }
    }

    const res = agent.truncateBeforeStep(opts.stepId)
    if (!res.ok) {
      return { success: false, error: res.error }
    }

    log.info(
      `Truncated conversation before step: agentKey=${opts.agentKey}, sessionId=${res.sessionId}, ` +
      `stepId=${opts.stepId}, remainingSteps=${res.steps.length}`
    )
    return {
      success: true,
      sessionId: res.sessionId,
      steps: res.steps
    }
  }

  /**
   * 异质转化（companion → task）：从 companion 关系线抽取一段开新任务。
   *
   * 与 `forkTask` 的语义差异：
   * - forkTask：同质分叉，单条 record 按 `untilTaskCount` 截止（task → task，连续工作流）
   * - extractTaskFromCompanion：异质转化，N 条 record 合并后按时间窗口取最近连续段
   *   （companion → task，升格种子，带最近这段在聊啥即可）
   *
   * companion 是「N 条物理 record 拼成的逻辑关系线」，in-memory 只装最近一段，
   * fork 必须从磁盘拉全部近期 record 合并才能正确选择窗口。详见 `Companion` 类。
   *
   * 流程：
   *  1. `Companion.extractTask` 拉最近 N 条 record 合并 + 时间窗口选择产出新 Conversation
   *  2. `startTaskFromConversation` 落盘 + 建 Agent + 装载
   *  3. 带过去的是历史对话，不传前缀缓存。继续说的第一轮冷启动，重做系统提示
   */
  async extractTaskFromCompanion(opts: {
    newAgentId: string
    anchorTaskIndex?: number
    anchorTaskStepId?: string
    titleSuffix?: string
    sourceSteps?: import('../history.service').AgentRecord['steps']
  }, hooks?: {
    /** 挑选时模型正在想的最新几句。不写进新任务 */
    onThinking?: (preview: string) => void
  }): Promise<{
    newSessionId: string
    newAgentId: string
    sourceUserTask: string
    newRecord: import('../history.service').AgentRecord
  } | null> {
    const historyService = this.services.historyService
    if (!historyService) {
      log.warn(`extractTaskFromCompanion: historyService not available`)
      return null
    }
    if (!this._companion) {
      log.warn(`extractTaskFromCompanion: companion not assembled (setHistoryService not called)`)
      return null
    }

    const newSessionId = `session_${Date.now()}_extract_${randomUUID()}`
    const forkOpts = {
      anchorTaskIndex: opts.anchorTaskIndex,
      anchorTaskStepId: opts.anchorTaskStepId,
      titleSuffix: opts.titleSuffix ?? '',
      sourceSteps: opts.sourceSteps,
    }

    // 挑选可能要等几秒（模型作答）；挑完再取一次联络最新记录，等待期间新进来的话不丢
    const picked = await this.pickCompanionSegments(forkOpts, hooks?.onThinking)
    const forked = this._companion.extractTaskWithLiveOverlay(
      newSessionId,
      this.getAgent(COMPANION_AGENT_KEY)?.toRecordForFork() ?? undefined,
      { ...forkOpts, pickedTaskStepIds: picked?.stepIds }
    )
    if (!forked) {
      log.warn(
        `extractTaskFromCompanion: companion.extractTask returned null ` +
        `(anchorTaskStepId=${opts.anchorTaskStepId ?? 'n/a'}, ` +
        `anchorTaskIndex=${opts.anchorTaskIndex ?? 'n/a'}, ` +
        `sourceSteps=${opts.sourceSteps?.length ?? 0})`
      )
      return null
    }
    const { conversation: newConversation, record: newRecord } = forked
    if (picked?.title) {
      newRecord.title = picked.title
      newConversation.setTitle(picked.title)
    }

    // 不把存档当成上一轮请求。继续说时冷启动一次，系统提示按这场任务重做，历史从工作记忆装。
    this.startTaskFromConversation(newConversation, newRecord, opts.newAgentId)

    log.info(
      `Extracted task from companion: new=${opts.newAgentId}, ` +
      `sessionId=${newSessionId}, anchorTaskStepId=${opts.anchorTaskStepId ?? 'n/a'}, ` +
      `anchorTaskIndex=${opts.anchorTaskIndex ?? 'n/a'}, ` +
      `titleSuffix="${opts.titleSuffix ?? ''}", newRecord.userTask="${newRecord.userTask}", ` +
      `title="${newRecord.title ?? ''}"`
    )

    return {
      newSessionId,
      newAgentId: opts.newAgentId,
      sourceUserTask: newRecord.userTask,
      newRecord
    }
  }

  /**
   * 让 AI 从锚点之前的各段用户对话里挑出相关的几段（回的是各段的 id）。
   * 联络眼前有对话前缀就接在它后面问（吃缓存）；没有就只发各段简述。
   * 返回 undefined：不必挑 / 挑选失败 / 回复对不上——调用方回退时间窗口。
   * 挑到了但没有可用标题时，title 缺省，侧栏仍用锚点那句话。
   */
  private async pickCompanionSegments(
    forkOpts: import('../conversation').CompanionExtractTaskOptions,
    onThinking?: (preview: string) => void
  ): Promise<CompanionPickReply | undefined> {
    const companionAgent = this.getAgent(COMPANION_AGENT_KEY)
    const candidates = this._companion?.listPickCandidates(
      companionAgent?.toRecordForFork() ?? undefined,
      forkOpts
    )
    if (!candidates) return undefined

    const picker = new CompanionSeedPicker(candidates)
    const instruction = picker.buildInstruction()
    // 只回几个序号，但不限输出额度：带思考的模型先想再答，限了会只想不答
    const feed = onThinking ? createThinkingFeed(onThinking) : undefined
    const askOpts = { purpose: 'Companion task pick', onThinking: feed?.push }
    try {
      const hot = !!companionAgent?.hasConversationPrefix()
      const reply = hot
        ? await companionAgent!.askOnConversationPrefix(instruction, askOpts)
        : await this.askPickWithoutPrefix(instruction, feed?.push)
      const parsed = picker.parseReply(reply)
      if (!parsed) {
        log.warn(`pickCompanionSegments: reply unusable, fall back to time window (hot=${hot})`)
        return undefined
      }
      log.info(
        `pickCompanionSegments: picked ${parsed.stepIds.length}/${picker.size} segments (hot=${hot})` +
        (parsed.title ? `, title="${parsed.title}"` : '')
      )
      return parsed
    } catch (e) {
      log.warn('pickCompanionSegments failed, fall back to time window:', e)
      return undefined
    } finally {
      feed?.flush()
    }
  }

  /** 联络眼前没有可接的对话前缀时，只发各段简述。要看思考过程时走流式。 */
  private async askPickWithoutPrefix(
    instruction: string,
    onThinking?: (delta: string) => void
  ): Promise<string | null> {
    const ai = this.services.aiService
    if (!ai) return null
    const messages: AiMessage[] = [{ role: 'user', content: instruction }]
    const result = onThinking && ai.chatWithToolsCollecting
      ? await ai.chatWithToolsCollecting(messages, [], undefined, { onReasoning: onThinking })
      : await ai.chatWithTools?.(messages, [], undefined, undefined)
    if (!result || result.thinkingOnly) return null
    return result.content?.trim() || null
  }

  /**
   * 把一个已构造好的 Conversation 落盘 + 建 Agent + 装载。
   *
   * `forkTask` / `extractTaskFromCompanion` 的共用编排底层。三步：
   *  1. `saveAgentRecord(newRecord)` 持久化为新 sessionId 的独立记录
   *  2. `createAssistantAgent(newAgentId)` 建新助手 Agent
   *  3. `attachConversation(newConversation)` 直接注入（含 transcript + 可选 cachePrefix）
   *
   * 新 Agent 首次 run 时 `initializeRun` 发现 `_conversation` 已存在跳过新建，`restoreFromHistory`
   * 因 taskMemory 非空跳过重建——fork 产物不再走磁盘往返。
   *
   * @param conversation 已构造好的会话（身份/transcript 已就绪）
   * @param record 与 conversation 配套的 record（含带后缀的 userTask，落盘用）
   * @param opts.cachePrefix 可选的 LLM 前缀缓存快照
   */
  private startTaskFromConversation(
    conversation: Conversation,
    record: import('../history.service').AgentRecord,
    newAgentId: string,
    opts?: { cachePrefix?: AiMessage[] }
  ): SailFish {
    // fork 产物的 agentKey 必须绑定到新 Agent，而非继承源会话：
    // 从 companion fork 时 record 会带 agentKey='__companion__'（见 extractTaskFromRecords
    // 的 ...earliest 展开），若不修正，listAgentHistorySummaries(excludeWakeup=true) 会把
    // 这条 task 记录误判为联络会话过滤掉，导致前端 pruneConversationMetadata 删除其自定义标题。
    conversation.rebind(newAgentId)
    record.agentKey = newAgentId

    const historyService = this.services.historyService!
    historyService.saveAgentRecord(record)
    const newAgent = this.createAssistantAgent(newAgentId)
    newAgent.attachConversation(conversation, { cachePrefix: opts?.cachePrefix })
    return newAgent
  }

  /**
   * 运行独立助手 Agent
   */
  async runAssistant(
    agentId: string,
    userMessage: string,
    context: AgentContext,
    config?: Partial<AgentConfig>,
    profileId?: string,
    callbacks?: AgentCallbacks
  ): Promise<string> {
    const agent = this.createAssistantAgent(agentId)
    
    if (config) {
      agent.updateConfig(config)
    }
    
    // assistant 模式无终端，用 HOME 目录兜底（避免系统提示词显示"未成功获取"触发 AI 执行 pwd）
    const enrichedContext: AgentContext = {
      ...context,
      cwd: context.cwd || os.homedir()
    }
    
    const hold = !!agent.getGoal()?.canContinue()
    if (hold) agent.setHoldComplete(true)
    const runOpts = { profileId, callbacks }
    try {
      const result = await agent.run(userMessage, enrichedContext, runOpts)
      await this.goalRuntime.afterUserTurn(agentId, agent, enrichedContext, runOpts)
      return result
    } catch (error) {
      await this.goalRuntime.afterUserTurn(agentId, agent, enrichedContext, runOpts, { continueIfIdle: false })
      throw error
    } finally {
      if (hold) agent.setHoldComplete(false)
    }
  }

  // ==================== 生命周期管理 ====================

  /**
   * 清理 Agent 实例
   *
   * @param ptyId 实际语义为 agentKey（终端 = tabId，助手 = agentId UUID）。
   *   ⚠️ 不应在 PTY 销毁/SSH 断开时调用——Agent 与底层连接生命周期解耦。
   *   仅在以下场景调用：
   *   - 用户关闭 tab（前端 closeTab 显式触发）
   *   - Worker Agent 任务完成（与 worker 终端 1:1 绑定）
   *   - 固定 Agent 的 IM/Web 会话彻底结束
   */
  cleanupAgent(ptyId: string): void {
    const agent = this.agents.get(ptyId)
    if (agent) {
      agent.cleanup()
      this.agents.delete(ptyId)
      log.info(`Cleaned up agent: agentKey=${ptyId}`)
    }
  }

  /**
   * 清理所有 Agent 实例
   */
  cleanupAllAgents(): void {
    Array.from(this.agents.entries()).forEach(([agentKey, agent]) => {
      agent.cleanup()
      log.info(`Cleaned up agent: agentKey=${agentKey}`)
    })
    this.agents.clear()
  }

  // ==================== 全局设置 ====================
  
  /**
   * 设置默认回调
   */
  setCallbacks(callbacks: AgentCallbacks): void {
    this.defaultCallbacks = callbacks
    // 更新已存在的 agents
    Array.from(this.agents.values()).forEach(agent => {
      agent.setCallbacks(callbacks)
    })
  }

  // ==================== 便捷方法（向后兼容） ====================

  /**
   * 运行 Agent
   * 
   * 向后兼容的便捷方法，内部委托给 SailFish
   */
  async run(
    ptyId: string,
    userMessage: string,
    context: AgentContext,
    config?: Partial<AgentConfig>,
    profileId?: string,
    workerOptions?: import('./types').WorkerAgentOptions,
    callbacks?: AgentCallbacks
  ): Promise<string> {
    const agent = this.getOrCreateAgent(ptyId)
    
    // 更新配置
    if (config) {
      agent.updateConfig(config)
    }
    
    const hold = !!agent.getGoal()?.canContinue()
    if (hold) agent.setHoldComplete(true)
    const runOpts = {
      profileId,
      workerOptions,
      callbacks,
      cwdResolver: this.terminalCwdResolver(ptyId, context)
    }
    try {
      const result = await agent.run(userMessage, context, runOpts)
      await this.goalRuntime.afterUserTurn(ptyId, agent, context, runOpts)
      return result
    } catch (error) {
      await this.goalRuntime.afterUserTurn(ptyId, agent, context, runOpts, { continueIfIdle: false })
      throw error
    } finally {
      if (hold) agent.setHoldComplete(false)
    }
  }

  /**
   * 往一场对话里说一句：找到（没有就建）这场的实例，交给它自己决定补进当前一轮还是开新一轮。
   * 助手形态没有终端，目录用主目录兜底；终端形态开跑后再问眼前那扇窗的目录。
   */
  async say(
    agentKey: string,
    message: string,
    context: AgentContext,
    opts: {
      surface: 'assistant' | 'terminal'
      config?: Partial<AgentConfig>
      profileId?: string
      thinkingMode?: import('@shared/types').ThinkingMode | null
      callbacks?: AgentCallbacks
      /** 联络经任务管理开的头。只在开新一轮时记下 */
      ledBy?: AssignedBy
    }
  ): Promise<{ outcome: 'supplemented' } | { outcome: 'ran'; result: string }> {
    const callbacks = opts.callbacks ?? this.uiCallbacksFor?.(agentKey)
    const ledBy = opts.ledBy ? { ledBy: opts.ledBy } : {}
    const thinkingOpt = 'thinkingMode' in opts ? { thinkingMode: opts.thinkingMode } : {}
    if (opts.surface === 'assistant') {
      const agent = this.createAssistantAgent(agentKey)
      const ctx = agent.withKnownPane(context)
      return this.sayAndMaybeContinue(
        agentKey,
        agent,
        message,
        { ...ctx, cwd: ctx.cwd || os.homedir() },
        { config: opts.config, profileId: opts.profileId, ...thinkingOpt, callbacks, ...ledBy }
      )
    }
    const agent = this.getOrCreateAgent(agentKey)
    const ctx = agent.withKnownPane(context)
    return this.sayAndMaybeContinue(agentKey, agent, message, ctx, {
      config: opts.config,
      profileId: opts.profileId,
      ...thinkingOpt,
      callbacks,
      cwdResolver: this.terminalCwdResolver(agentKey, ctx),
      ...ledBy,
    })
  }

  private async sayAndMaybeContinue(
    agentKey: string,
    agent: SailFish,
    message: string,
    context: AgentContext,
    options: import('./types').RunOptions & { config?: Partial<AgentConfig> }
  ): Promise<{ outcome: 'supplemented' } | { outcome: 'ran'; result: string }> {
    const hold = !!agent.getGoal()?.canContinue()
    if (hold) agent.setHoldComplete(true)
    try {
      const outcome = await agent.say(message, context, options)
      if (outcome.outcome === 'ran') {
        await this.goalRuntime.afterUserTurn(agentKey, agent, context, options)
      }
      return outcome
    } catch (error) {
      await this.goalRuntime.afterUserTurn(agentKey, agent, context, options, { continueIfIdle: false })
      throw error
    } finally {
      if (hold) agent.setHoldComplete(false)
    }
  }

  /** 联络那一轮为任务欠的账被清掉了（开跑失败、回执没投出去）：叫醒它重新看一遍还要不要等 */
  wakeCompanionWait(): void {
    this.getAgent(COMPANION_AGENT_KEY)?.reassessHold()
  }

  /**
   * 联络派出去的活回来了：把回执交给联络自己。
   * 另起一轮时过程推给宿主界面，不沿用上一轮留下的回调（可能是某个 IM 渠道的，会把过程直接发出去）；
   * 环境接着联络上一轮的（渠道、会话），从没跑过才用本机助手兜底。
   * 回执轮若直接写了最终正文而没主动发话，收尾自动补对用户说的话并送回上一条线。
   */
  deliverCompanionReceipt(receipt: TaskReceiptText): void {
    this.createAssistantAgent(COMPANION_AGENT_KEY).deliverTaskReceipt(receipt, this.companionDeliveryOptions())
  }

  /** 关切或任务要告诉用户的一条消息：交给联络来说，起轮的办法和回执一样 */
  deliverCompanionMessage(item: CompanionMessage): void {
    this.createAssistantAgent(COMPANION_AGENT_KEY).deliverCompanionMessage(item, this.companionDeliveryOptions())
  }

  /** 联络还没读到时撤回；已经读到了返回 false */
  withdrawCompanionMessage(id: string): boolean {
    const companion = this.getAgent(COMPANION_AGENT_KEY)
    return !companion || companion.withdrawCompanionMessage(id)
  }

  private companionDeliveryOptions(): CompanionDeliveryOptions {
    return {
      callbacks: this.uiCallbacksFor?.(COMPANION_AGENT_KEY),
      fallbackContext: {
        terminalOutput: [],
        systemInfo: { os: getLocalOS(), shell: getDefaultShell() },
        terminalType: 'assistant',
        remoteChannel: 'desktop',
        cwd: os.homedir(),
      },
      reply: async (text, target) => {
        // 转述的消息到达时已经提醒过，这里只补聊天渠道
        if (target === 'last') {
          await sendProactiveToIm(text)
          return
        }
        await deliverProactiveMessage(text, {
          fromCompanion: true,
          imTarget: target && target !== 'desktop' && target !== 'web' ? { platform: target } : 'none',
        })
      },
      ask: async (prompt, target) => {
        if (target === 'last') {
          await sendProactiveAskToIm(prompt)
          return
        }
        if (target && target !== 'desktop' && target !== 'web') {
          await sendProactiveAskToIm(prompt, { imTarget: { platform: target } })
        }
      },
    }
  }

  /** 宿主提供：给某场对话造一份推到界面的回调（没有窗口时返回 undefined） */
  setUiCallbacksFactory(factory: ((agentKey: string) => AgentCallbacks | undefined) | undefined): void {
    this.uiCallbacksFor = factory
  }

  /**
   * 终端形态的目录：延迟到 user_task 上墙之后再刷新，避免阻塞用户消息。
   * agentKey 是 tabId，不是终端；目录要问眼前那扇窗。
   */
  private terminalCwdResolver(agentKey: string, context: AgentContext): () => Promise<string> {
    const terminalStateService = getTerminalStateService()
    const targetPtyId = context.ptyId || agentKey
    return async () => {
      const cwd = await terminalStateService.refreshCwd(targetPtyId, 'initial')
      // 远程窗的 ~ 就是远端家目录，不能换成本机主目录
      if (context.terminalType === 'ssh') return cwd || '~'
      return (cwd && cwd !== '~') ? cwd : os.homedir()
    }
  }
  
  /**
   * 中止运行
   */
  abort(ptyId: string, source?: AbortSource): boolean {
    const agent = this.getAgent(ptyId)
    if (!agent) return false
    const ok = agent.abort(source)
    this.goalRuntime.onUserAbort(ptyId, agent)
    return ok
  }

  async compactContext(params: {
    agentKey: string
    sessionId?: string
    sessionStartTime?: number
    terminalType: TerminalType
    sshHost?: string
    hint?: string
    callbacks?: AgentCallbacks
  }): Promise<CompactContextResult> {
    const agent = this.getOrCreateAgent(params.agentKey)
    return agent.compactContext({
      sessionId: params.sessionId,
      sessionStartTime: params.sessionStartTime,
      terminalType: params.terminalType,
      sshHost: params.sshHost,
      hint: params.hint,
      callbacks: params.callbacks
    })
  }
    
  /**
   * 确认工具调用
   */
  confirmToolCall(
    ptyId: string,
    toolCallId: string,
    approved: boolean,
    modifiedArgs?: Record<string, unknown>,
    alwaysAllow?: boolean
  ): boolean {
    const agent = this.getAgent(ptyId)
    if (!agent) {
      log.info(`[confirm] rejected: agent not found (agentKey=${ptyId}, toolCallId=${toolCallId})`)
      return false
    }
    return agent.confirmToolCall(toolCallId, approved, modifiedArgs, alwaysAllow)
  }

  /**
   * 解决安全输入请求（前端弹框完成后调用）
   */
  resolveSecureInput(ptyId: string, requestId: string, saved: boolean): boolean {
    const agent = this.getAgent(ptyId)
    return agent?.resolveSecureInput(requestId, saved) ?? false
  }

  /**
   * 获取当前待处理的安全输入请求（供 main.ts IPC handler 取 skillId/envName）
   */
  getPendingSecureInput(ptyId: string): import('@shared/types').PendingSecureInput | undefined {
    const agent = this.getAgent(ptyId)
    if (!agent) return undefined
    const run = (agent as any).currentRun
    return run?.pendingSecureInput
      ? { ...run.pendingSecureInput, resolve: undefined }
      : undefined
  }
  
  /**
   * 添加用户消息
   */
  addUserMessage(ptyId: string, message: string, attachments?: import('@shared/types').AttachmentInfo[], documentContext?: string, images?: string[], workbenchContext?: import('@shared/types').WorkbenchContext, silent?: boolean): boolean {
    // 准备阶段 run() 尚未 initializeRun 时也要能接收补充（getAgent 会返回 undefined）
    const agent = this.getOrCreateAgent(ptyId)
    return agent.addUserMessage(message, attachments, documentContext, images, workbenchContext, silent)
  }
  
  /**
   * 重置 Agent 会话状态（前端"新对话"时调用）
   */
  resetSession(ptyId: string): void {
    const agent = this.getAgent(ptyId)
    agent?.resetSession()
  }

  /**
   * 开始新的持久化会话（保留工作记忆，仅重置 session 追踪）
   */
  startNewSession(agentId: string): void {
    const agent = this.getAgent(agentId)
    agent?.startNewSession()
  }

  /**
   * 为指定助手 Agent 预加载技能（会 create 若不存在）
   */
  async preloadSkills(agentId: string, skillIds: string[]): Promise<void> {
    if (!skillIds.length) return
    const agent = this.createAssistantAgent(agentId)
    await agent.preloadSkills(skillIds)
  }

  async pinSkill(agentKey: string, skillId: string): Promise<{ ok: boolean; error?: string; skills: VisibleConversationSkill[] }> {
    const agent = this.getOrCreateAgent(agentKey)
    const result = await agent.pinSkill(skillId)
    return { ...result, skills: agent.listVisibleSkills() }
  }

  async unpinSkill(agentKey: string, skillId: string): Promise<{ ok: true; skills: VisibleConversationSkill[] }> {
    const agent = this.getOrCreateAgent(agentKey)
    await agent.unpinSkill(skillId)
    return { ok: true, skills: agent.listVisibleSkills() }
  }

  hydrateSkills(agentKey: string, loadedSkills?: string[], userDismissedSkills?: string[]): VisibleConversationSkill[] {
    const agent = this.getOrCreateAgent(agentKey)
    agent.hydrateSkills(loadedSkills, userDismissedSkills)
    return agent.listVisibleSkills()
  }

  getVisibleSkills(agentKey: string): VisibleConversationSkill[] {
    return this.getAgent(agentKey)?.listVisibleSkills() ?? []
  }
  
  /**
   * 更新配置
   */
  updateConfig(ptyId: string, config: Partial<AgentConfig> & { profileId?: string; thinkingMode?: import('@shared/types').ThinkingMode | null }): void {
    const agent = this.getAgent(ptyId)
    agent?.updateConfig(config)
  }

  /**
   * 终端重连后同步运行中 Agent：同 id 时重绑输出监听；异 id 时切换默认操作窗格。
   * @param agentKey 终端 = tabId
   */
  remapPtyId(agentKey: string, oldPtyId: string, newPtyId: string): boolean {
    const agent = this.getAgent(agentKey)
    if (!agent) return false
    return agent.remapPtyId(oldPtyId, newPtyId)
  }

  /** 界面把别处开跑的一场接回来、刚给它开了窗：没有窗的这一轮就用它 */
  adoptPane(agentKey: string, ptyId: string): boolean {
    return this.getAgent(agentKey)?.adoptPane(ptyId) ?? false
  }

  /**
   * 把新的 commandRiskPolicy 同步到所有已存在的 Agent 实例。
   * 用户在设置页改 policy 后调用，保证运行中 Agent 立即生效。
   */
  broadcastCommandRiskPolicy(policy: CommandRiskPolicy): void {
    for (const agent of this.agents.values()) {
      agent.updateConfig({ commandRiskPolicy: policy })
    }
  }
  
  /**
   * 获取运行状态
   */
  getRunStatus(ptyId: string): RunStatus | undefined {
    const agent = this.getAgent(ptyId)
    return agent?.getRunStatus()
  }

  /**
   * 获取执行阶段
   */
  getExecutionPhase(ptyId: string): AgentExecutionPhase {
    const agent = this.getAgent(ptyId)
    return agent?.getExecutionPhase() ?? 'idle'
  }

  /**
   * 检查是否正在运行
   */
  isRunning(ptyId: string): boolean {
    const agent = this.getAgent(ptyId)
    return agent?.isRunning() ?? false
  }

  getGoal(agentKey: string, sessionId?: string): GoalSnapshot | undefined {
    const agent = this.resolveGoalAgent({ agentKey, sessionId })
    const live = agent?.getGoal()?.snapshot()
    if (live) return live
    if (!sessionId) return undefined
    const stored = this.services.conversationManager?.getRecord(sessionId)?.goal
    return GoalContract.fromStored(stored)?.snapshot()
  }

  setGoal(input: {
    agentKey: string
    objective: string
    terminalType: TerminalType
    sessionId?: string
    sshHost?: string
    tokenBudget?: number
    replace?: boolean
  }): { ok: true; goal: GoalSnapshot } | { ok: false; error: string } {
    if (!agentSupportsGoal(input.agentKey)) {
      return { ok: false, error: 'not_supported' }
    }
    const agent = this.resolveGoalAgent(input)
    if (!agent || !agent.supportsGoal()) {
      return { ok: false, error: 'not_supported' }
    }

    const existing = agent.getGoal()
    if (existing && !existing.isTerminal() && !input.replace) {
      return { ok: false, error: 'already_exists' }
    }

    const started = GoalContract.start(input.objective, input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : undefined)
    if ('error' in started) return { ok: false, error: started.error }

    agent.setGoal(started)
    agent.persistConversation()
    agent.notifyGoalChanged()
    return { ok: true, goal: started.snapshot() }
  }

  pauseGoal(input: { agentKey: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }): { ok: true; goal: GoalSnapshot } | { ok: false; error: string } {
    const agent = this.resolveGoalAgent(input)
    const goal = agent?.getGoal()
    if (!agent || !goal) return { ok: false, error: 'no_goal' }
    if (agent.isRunning()) {
      this.abort(input.agentKey, 'user')
      const paused = agent.getGoal()
      if (!paused) return { ok: false, error: 'no_goal' }
      return { ok: true, goal: paused.snapshot() }
    }
    const result = goal.pause()
    if (!result.ok) return { ok: false, error: result.error }
    agent.appendGoalNotice(t('goal.notice_paused'))
    agent.persistConversation()
    agent.notifyGoalChanged()
    return { ok: true, goal: goal.snapshot() }
  }

  async resumeGoal(input: {
    agentKey: string
    sessionId?: string
    terminalType?: TerminalType
    sshHost?: string
    context?: AgentContext
    profileId?: string
    /** 这一轮的过程推给谁。不传就沿用这个实例上一轮留下的；重启后点开的历史会话没有「上一轮」 */
    callbacks?: AgentCallbacks
  }): Promise<{ ok: true; goal: GoalSnapshot } | { ok: false; error: string }> {
    const agent = this.resolveGoalAgent(input)
    const goal = agent?.getGoal()
    if (!agent || !goal) return { ok: false, error: 'no_goal' }
    const context = input.context ?? agent.buildResumeContext()
    if (!context) return { ok: false, error: 'no_context' }
    const resumeContext: AgentContext = {
      ...context,
      sessionId: context.sessionId ?? agent.getSessionId(),
      sshHost: context.sshHost ?? input.sshHost,
    }
    agent.setHoldComplete(true)
    try {
      const result = await this.goalRuntime.resumeAndContinue(input.agentKey, agent, resumeContext, {
        profileId: input.profileId,
        ...(input.callbacks ? { callbacks: input.callbacks } : {}),
      })
      if (!result.ok) return { ok: false, error: result.error ?? 'resume_failed' }
      return { ok: true, goal: agent.getGoal()?.snapshot() ?? goal.snapshot() }
    } finally {
      agent.setHoldComplete(false)
    }
  }

  clearGoal(input: { agentKey: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }): { ok: true } | { ok: false; error: string } {
    const agent = this.resolveGoalAgent(input)
    if (!agent?.getGoal()) return { ok: false, error: 'no_goal' }
    if (agent.isRunning()) {
      this.abort(input.agentKey, 'user')
    }
    agent.clearGoal()
    agent.persistConversation()
    agent.notifyGoalChanged()
    return { ok: true }
  }

  editGoal(input: { agentKey: string; objective: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }): { ok: true; goal: GoalSnapshot } | { ok: false; error: string } {
    const agent = this.resolveGoalAgent(input)
    const goal = agent?.getGoal()
    if (!agent || !goal) return { ok: false, error: 'no_goal' }
    const result = goal.editObjective(input.objective)
    if (!result.ok) return { ok: false, error: result.error }
    agent.persistConversation()
    agent.notifyGoalChanged()
    return { ok: true, goal: goal.snapshot() }
  }

  private resolveGoalAgent(input: {
    agentKey: string
    sessionId?: string
    terminalType?: TerminalType
    sshHost?: string
  }): SailFish | undefined {
    if (!input.agentKey || !agentSupportsGoal(input.agentKey)) return undefined
    const agent = this.getOrCreateAgent(input.agentKey)
    const liveSession = agent.getSessionId()
    const sessionId = input.sessionId || liveSession
    if (!sessionId) return agent
    // 正在跑的这场不能被别场的记录换掉：问的是别场，这个 Agent 就不是它
    if (agent.isRunning() && liveSession && sessionId !== liveSession) return undefined
    const record = this.services.conversationManager?.getRecord(sessionId)
    agent.ensureConversation({
      terminalType: input.terminalType ?? record?.terminalType ?? 'assistant',
      sessionId,
      sshHost: input.sshHost ?? record?.sshHost,
      record,
    })
    return agent
  }
}
