/**
 * SailFish - 旗鱼 Agent 实现
 * 
 * 继承自 Agent 基类，实现具体的 Agent 行为：
 * - 工具列表管理（内置工具 + 可选技能）
 * - 系统提示构建
 * - 终端能力可选（通过 terminal 技能加载）
 */

import { Agent } from './agent'
import type { AiMessage, ToolDefinition } from '../ai.service'
import type {
  AgentContext,
  AgentServices,
  PromptOptions
} from './types'
import { getAgentTools, filterUnattendedTools, filterTeamMemberTools, AgentMode } from './tools'
import type { ToolExecutorConfig } from './tools/types'
import type { AgentRun } from './types'
import { toolStepsFromRecords, type ChildAgentHandle, type ChildSnapshot, type DormantChild, type SubAgentRoster, type TeamSeat } from './sub-agent-roster'
import { parentContextMessages, SubAgentContext, type ChildIdentity } from './sub-agent-context'
import type { PersistedChild } from '../history/sub-agent-record-store'
import { sanitizeToolCallSequence } from './context-builder'
import type { WorkerRemoteAccess } from './remote-access/worker-remote-access'
import { PromptBuilder, CACHE_BREAK_MARKER } from './prompt-builder'
import { BuiltinSkillEnablement, type SkillSession } from './skills'
import { getUserSkillService } from '../user-skill.service'
import type { AgentRole } from '@sailfish/workbench-sdk/role'
import { createLogger } from '../../utils/logger'

const log = createLogger('SailfishAgent')

/**
 * SailFish Agent
 * 
 * 旗鱼的核心 Agent 实现。默认拥有基础能力（文件操作、知识库、命令执行），
 * 终端交互能力（execute_command 等）通过 getAgentTools 按 context.terminalType 注入。
 */
export class SailFish extends Agent {
  /** 终端 ID（可选）。注意：仅作为向后兼容保留，不参与模式判断。
   * 模式（local/ssh/assistant）由 currentRun.context.terminalType 决定。 */
  readonly ptyId?: string
  
  private _personalitySkillLoaded = false
  /** 专家团里的专家才有 */
  private _teamSeat?: TeamSeat
  private readonly childContext = new SubAgentContext()
  private ownRoster?: SubAgentRoster

  bindChildIdentity(identity: ChildIdentity): void {
    this.childContext.bind(identity)
  }

  directMemberFacts(): ReadonlyArray<Pick<ChildSnapshot, 'name' | 'status'>> | undefined {
    return this.ownRoster?.knownMembers({ restoreDormant: () => this.restoreDormantChildren() })
      .map(({ name, status }) => ({ name, status }))
  }
  
  constructor(services: AgentServices, ptyId?: string) {
    super(services)
    this.ptyId = ptyId
  }
  
  /**
   * 获取技能会话，诞生引导时自动加载 personality 技能
   */
  protected getSkillSession(): SkillSession {
    const session = super.getSkillSession()
    // 诞生引导时自动加载 personality 技能
    if (this.currentRun && !this._personalitySkillLoaded && !this.isSubAgent()) {
      const isOnboarding = !(this.services.configService?.getAgentOnboardingCompleted() ?? true)
      if (isOnboarding) {
        this._personalitySkillLoaded = true
        session.loadSkill('personality').catch(err => {
          log.error('Failed to auto-load personality skill for onboarding:', err)
        })
      }
    }
    return session
  }

  // ==================== 实现抽象方法 ====================
  
  /**
   * 获取 Agent 标识
   */
  protected getAgentId(): string {
    if (this.ptyId) {
      return `terminal:${this.ptyId}`
    }
    return `assistant:${this.currentRun?.id || 'unknown'}`
  }
  
  /**
   * 获取当前可用的工具列表
   * 
   * 根据模式（local/ssh/assistant）返回不同的工具集
   * 如果有加载的技能，返回合并后的工具
   */
  getAvailableTools(): ToolDefinition[] {
    const raw = this.collectToolCatalog()
    const unattended = this.currentRun?.context?.unattended
    const afterUnattended = unattended ? filterUnattendedTools(raw) : raw
    const forTeam = filterTeamMemberTools(afterUnattended, !!this._teamSeat)
    const role = this.resolveRole()
    return role.filterTools
      ? role.filterTools(forTeam, {
          isLead: !!this.getLeadSeat(),
          isTeamMember: !!this._teamSeat,
          unattended: !!unattended,
        })
      : forTeam
  }

  /** 进专家团：之后看得到、用得了在群里说话的工具 */
  joinTeam(seat: TeamSeat): void {
    this._teamSeat = seat
  }

  protected collectToolCatalog() {
    const mode = this.getAgentMode()
    let remoteChannel = this.currentRun?.context?.remoteChannel

    if (!remoteChannel) {
      try {
        const { getIMService } = require('../../im/im.service')
        const lastContact = getIMService().getLastContact()
        const validPlatforms = ['dingtalk', 'feishu', 'slack', 'telegram', 'wecom']
        if (lastContact && validPlatforms.includes(lastContact.platform)) {
          remoteChannel = lastContact.platform as typeof remoteChannel
        }
      } catch {
        // IM service not available in CLI mode
      }
    }

    const unattended = this.currentRun?.context?.unattended
    const baseTools = getAgentTools(this.services.mcpService, {
      mode,
      remoteChannel,
      includeContextTools: this.contextManagementEnabled,
      mcpToolSession: this.getMcpToolSession(),
      unattended,
      supportsGoal: this.supportsGoal(),
      hasArtifactPanel: this.hasArtifactPanel(),
      hasTerminalSeat: this.hasTerminalSeat(),
      supportsPlan: this.supportsPlan(),
      supportsSubAgents: this.supportsSubAgents(),
      remoteAccess: this.remoteAccess?.grant.hasHosts() === true,
    }, this.services.pluginRegistry)

    // 角色专属工具由当前 AgentRole 声明贡献（如联络工作台贡献 manage_tasks），不进通用注册表
    const role = this.resolveRole()
    if (role.extraTools?.length) {
      baseTools.push(...(role.extraTools as unknown as ToolDefinition[]))
    }


    if (this.currentRun?.skillSession) {
      this.currentRun.skillSession.updateCoreTools(baseTools)
      return this.currentRun.skillSession.getAvailableTools()
    }
    return baseTools
  }

  protected createToolExecutorConfig(run: AgentRun): ToolExecutorConfig {
    const config = super.createToolExecutorConfig(run)
    if (this.isSubAgent()) this.ownRoster = config.getSubAgentRoster?.()
    return {
      ...config,
      createChildAgent: (name) => this.spawnChild(name),
      restoreDormantChildren: () => this.restoreDormantChildren(),
      teamSeat: this._teamSeat,
      leadSeat: this.getLeadSeat(),
      getRemoteAccess: () => this.remoteAccess,
    }
  }

  /** 派出时给这位伙计接上的远程通道；没有就碰不到远程 */
  private remoteAccess?: WorkerRemoteAccess

  setRemoteAccess(access: WorkerRemoteAccess): void {
    this.remoteAccess = access
  }

  private spawnChild(name: string): ChildAgentHandle {
    const child = this.newChildAgent(name)
    this.attachRecorderTo(child, name)
    return child
  }

  private newChildAgent(name: string): SailFish {
    const child = new SailFish(this.services)
    child.setAgentId(`${this.getConversationAgentId()}:sub:${name}`)
    child.markAsSubAgent()
    child.bindConfirmationHost(this.confirmationRoot(), name)
    child.inheritSkills(this.getSkillSession().getInheritableSkills())
    child.updateConfig({
      executionMode: this.executionMode,
      commandTimeout: this.commandTimeout,
      commandRiskPolicy: this.commandRiskPolicy,
      profileId: this.profileId,
    })
    child.shareModelSelection(this.modelSelection)
    return child
  }

  /**
   * 这场会话以前派出的、已经停下的伙计。盘上还记着「在干」的，是程序没来得及收尾就没了。
   * 这一轮自己派的也在盘上，由花名册按名字去重。
   */
  private restoreDormantChildren(): DormantChild[] {
    const sessionId = this.rootSessionId()
    const store = this.services.historyService?.getAgentRecordStore().subAgents
    if (!sessionId || !store) return []
    return store.list(sessionId).map((persisted): DormantChild => {
      const { state } = persisted
      const stopped = state.status === 'completed' || state.status === 'failed' || state.status === 'interrupted'
      return {
        name: state.name,
        teamId: state.teamId,
        askedName: state.askedName,
        description: state.description,
        prompt: state.prompt,
        shownPrompt: state.shownPrompt,
        role: state.role,
        lead: state.lead,
        reviewer: state.reviewer,
        parent: state.parent,
        team: state.team,
        result: state.result,
        error: state.error,
        blockedReason: state.blockedReason,
        interruptedCalls: state.interruptedCalls,
        status: stopped ? state.status as DormantChild['status'] : 'interrupted',
        ...(stopped ? {} : { abnormalExit: true }),
        revive: () => this.reviveChild(persisted),
      }
    })
  }

  /**
   * 从盘上叫醒一位：新建一个实例，会话里装回他自己的对话，开局是当时带的主人对话加他自己的对话
   * （没有留下对话的，从他的指令重新开始）。
   */
  private reviveChild(persisted: PersistedChild): ReturnType<DormantChild['revive']> {
    const { state } = persisted
    const sessionId = this.rootSessionId()
    const startedAt = this.rootSessionStartTime()
    const store = this.services.historyService?.getAgentRecordStore().subAgents
    if (!sessionId || startedAt === undefined || !store) throw new Error('这场会话没有存伙计的地方')
    const record = store.readRecord(persisted)
    const own = (record?.messages ?? []) as AiMessage[]
    const opening = store.readOpening(sessionId, state.opening)

    const child = this.newChildAgent(state.name)
    const recorder = store.recorderForRestored({ sessionId, startedAt, name: state.name }, state)
    if (recorder) child.attachChildRecorder(recorder)
    // 没有留下对话的，他的第一句就是原来的指令；也记进他的会话，下次再叫醒时仍在
    const ownMessages: AiMessage[] = own.length > 0 ? own : [{ role: 'user', content: state.prompt }]
    const history = sanitizeToolCallSequence(ownMessages.map(({ _cacheBreakpoint, ...rest }) => rest))
    child.seedOpeningMessages([...parentContextMessages(opening, state.parent), ...history])
    child.restoreChildTranscript(ownMessages, record?.steps)
    return { handle: child, steps: toolStepsFromRecords(record?.steps ?? []) }
  }

  /** 伙计的对话记录存在这场会话下面；没有会话或没有历史服务时这位就不存 */
  private attachRecorderTo(child: SailFish, name: string): void {
    const sessionId = this.rootSessionId()
    const startedAt = this.rootSessionStartTime()
    const store = this.services.historyService?.getAgentRecordStore().subAgents
    if (!sessionId || startedAt === undefined || !store) return
    const recorder = store.recorderFor({ sessionId, startedAt, name })
    if (recorder) child.attachChildRecorder(recorder)
  }
  
  /**
   * 构建系统提示词
   */
  protected buildSystemPrompt(context: AgentContext, options: PromptOptions): string {
    const role = this.resolveRole(context)
    if (role.promptMode === 'sub-agent') {
      const seat = this.getLeadSeat()
      this.ownRoster = seat?.ledger.rosterOwnedBy(seat.name)
      const shared = PromptBuilder.buildSubAgentSystemPrompt({
        context,
        aiRules: options.aiRules,
        hostProfileService: this.services.hostProfileService,
      })
      const identity = this.childContext.systemSuffix()
      return identity ? `${shared}\n\n${CACHE_BREAK_MARKER}\n\n${identity}` : shared
    }
    const skillEnablement = new BuiltinSkillEnablement(this.services.configService)
    const rolePrompt = typeof role.rolePrompt === 'function' ? role.rolePrompt() : role.rolePrompt
    // 角色定位提示词由当前 AgentRole 贡献，经 workbenchPrompt 透传，覆盖桌面 / IM / Web / CLI / 回执等全渠道
    const effectiveContext = rolePrompt
      ? {
          ...context,
          workbenchPrompt: [rolePrompt, context.workbenchPrompt?.trim()]
            .filter(Boolean)
            .join('\n\n'),
        }
      : context
    return new PromptBuilder({
      context: effectiveContext,
      hostProfileService: this.services.hostProfileService,
      executionMode: this.executionMode,
      autoApprovalReview: this.autoReviewApplies(context.unattended),
      mbtiType: options.mbtiType ?? null,
      knowledgeContext: options.knowledgeContext,
      knowledgeEnabled: options.knowledgeEnabled,
      conversationHistory: options.conversationHistory,
      contextKnowledgeDoc: options.contextKnowledgeDoc,
      aiRules: options.aiRules,
      agentName: options.agentName,
      taskSummaries: options.taskSummaries,
      relatedTaskDigests: options.relatedTaskDigests,
      availableTaskIds: options.availableTaskIds,
      watchListSummary: options.watchListSummary,
      bondContext: options.bondContext,
      isOnboarding: options.isOnboarding,
      goal: options.goal,
      skillsContent: [this.getSkillSession().getLoadedSkillsContent(), this.getLoadedUserSkillsContent()]
        .filter(Boolean)
        .join('\n\n'),
      loadedSkillsRoster: this.getLoadedSkillsRoster(),
      mcpServerCatalog:
        this.services.mcpService?.shouldDeferTools() &&
        this.getAvailableTools().some(t => t.function.name === 'skill')
          ? this.services.mcpService.getServerCatalogText()
          : undefined,
      delegatedCapabilityCatalog: role.delegatedCapabilityCatalog
        ? this.buildDelegatedCapabilityCatalog(role, skillEnablement)
        : undefined,
      proactiveCompact: options.proactiveCompact,
      isSkillEnabled: id => skillEnablement.isEnabled(id),
      supportsPlan: this.supportsPlan(),
      supportsSubAgents: this.supportsSubAgents(),
    }).build()
  }

  protected override buildDelegatedCapabilityCatalogForCurrentRun(
    context: AgentContext,
  ): string | undefined {
    const role = this.resolveRole(context)
    if (!role.delegatedCapabilityCatalog) return undefined
    return this.buildDelegatedCapabilityCatalog(
      role,
      new BuiltinSkillEnablement(this.services.configService),
    )
  }

  /**
   * 为委派型角色（如联络）组装只读的「后台任务可用能力目录」（三态区分）：
   * - 后台内置技能：已启用且不在当前角色 preloadedSkills 内；
   * - 已启用的用户技能：按用户开关过滤；
   * - 已连通的 MCP 连接器 / 已启用但当前未连通的 MCP 连接器（附原因）；
   * - 用户主动禁用的技能与 MCP 不列入。
   */
  private buildDelegatedCapabilityCatalog(
    role: AgentRole,
    skillEnablement: BuiltinSkillEnablement,
  ): string {
    const normalize = (raw: string | undefined): string =>
      raw ? raw.replace(/\s+/g, ' ').trim() : ''

    const blocks: string[] = []
    const preloaded = new Set(role.preloadedSkills ?? [])

    const builtinSkills = skillEnablement
      .enabledSkills()
      .filter(s => !preloaded.has(s.id))
    if (builtinSkills.length > 0) {
      const lines = builtinSkills.map(s => {
        const desc = normalize(s.description)
        return desc ? `- ${s.name}：${desc}` : `- ${s.name}`
      })
      blocks.push(`## 内置技能（${builtinSkills.length}）\n${lines.join('\n')}`)
    }

    const userSkills = getUserSkillService().getEnabledSkills()
    if (userSkills.length > 0) {
      const lines = userSkills.map(s => {
        const desc = normalize(s.description)
        return desc ? `- ${s.name}：${desc}` : `- ${s.name}`
      })
      blocks.push(`## 用户技能（${userSkills.length}）\n${lines.join('\n')}`)
    }

    const mcpService = this.services.mcpService
    if (mcpService) {
      const configuredServers = this.services.configService?.getMcpServers?.()
      let connected: Array<{ name: string; whenToUse?: string; toolCount: number }> = []
      let disconnected: Array<{ name: string; error?: string }> = []

      if (typeof mcpService.getDelegatedCatalogItems === 'function') {
        const items = mcpService.getDelegatedCatalogItems(configuredServers)
        connected = items.connected
        disconnected = items.disconnected
      } else if (typeof mcpService.getServerStatuses === 'function') {
        const disabledIds = new Set(
          (configuredServers ?? []).filter(c => c.enabled === false).map(c => c.id),
        )
        const seenIds = new Set<string>()
        for (const s of mcpService.getServerStatuses()) {
          if (disabledIds.has(s.id)) continue
          seenIds.add(s.id)
          if (s.connected) {
            connected.push({ name: s.name, toolCount: s.toolCount })
          } else {
            disconnected.push({ name: s.name, error: s.error })
          }
        }
        for (const cfg of configuredServers ?? []) {
          if (cfg.enabled === false || seenIds.has(cfg.id)) continue
          disconnected.push({ name: cfg.name })
        }
      }

      const totalMcp = connected.length + disconnected.length
      if (totalMcp > 0) {
        const lines: string[] = [
          ...connected.map(item => {
            const when = normalize(item.whenToUse)
            return when ? `- ${item.name}：${when}` : `- ${item.name}（${item.toolCount} 工具）`
          }),
          ...disconnected.map(item => {
            const reason = normalize(item.error) || '当前未连接'
            return `- [未连通] ${item.name}（${reason}）`
          }),
        ]
        blocks.push(`## MCP 连接器（${connected.length}/${totalMcp} 已连通）\n${lines.join('\n')}`)
      }
    }

    return blocks.join('\n\n')
  }

  // ==================== 模式判断 ====================
  
  /**
   * 获取 Agent 运行模式。
   * 从当前 run 的 context.terminalType 读取，与实例级 ptyId 完全解耦。
   * agentKey（tabId）与操作目标 ptyId 解耦后，实例级 ptyId 不可靠，不得用于模式判断。
   */
  private getAgentMode(): AgentMode {
    const terminalType = this.currentRun?.context?.terminalType
    if (terminalType === 'local' || terminalType === 'ssh') {
      return terminalType
    }
    return 'assistant'
  }
}
