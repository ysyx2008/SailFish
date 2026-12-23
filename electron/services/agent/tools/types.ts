/**
 * 工具执行器类型定义
 */
import type { HistoryService } from '../../history.service'
import type { McpService } from '../../mcp.service'
import type { UnifiedTerminalInterface } from '../../unified-terminal.service'
import type { SftpService } from '../../sftp.service'
import type { SshConfig } from '../../ssh.service'
import type { 
  AgentConfig, 
  AgentStep, 
  ToolResult, 
  RiskLevel,
  HostProfileServiceInterface,
  AgentPlan
} from '../types'
import type { SkillSession } from '../skills'
import type { McpToolSession } from '../mcp-tool-session'
import type { TaskMemoryStore } from '../task-memory'
import type { BackgroundWatch } from '../background-watch'
import type { CompressResult } from '../context-window'
import type { QueuedReplyTake } from '../pending-user-reply'

// 错误分类
export type ErrorCategory = 'transient' | 'permission' | 'not_found' | 'timeout' | 'fatal'

// 需要进行路径解码的参数名
export const PATH_PARAM_NAMES = new Set([
  'path', 'file_path', 'target_path', 'source_path',
  'dest_path', 'directory', 'dir', 'folder',
  'data_file', 'option_file'
])

/**
 * 工具执行器配置
 */
export interface ConfirmationOptions {
  /**
   * 只能由人批准：插件显式要求审批属于开发者门禁，「替我审批」不代批。
   */
  humanOnly?: boolean
  /** 这次确认批准的是一批远程主机和命令：卡片按主机、命令清单展示，评审员看到同一份 */
  remoteAccess?: import('@shared/types').RemoteAccessRequest
}

export interface ToolExecutorConfig {
  /** Agent 实例的逻辑 ID（用于 talk_to_user 等工具路由 proactive message） */
  agentId?: string
  /** 这一轮是闲着时收到任务回执另起的一轮：用户不在对话里 */
  inReceiptTurn?: boolean
  /** 当前会话 id（todo_create 自动记对话出处） */
  getSessionId?: () => string | undefined
  /** 当前这场对话（搜到的过往对话据此分辨「这场早些时候 / 另一场」） */
  getRecallingConversation?: () => import('../../knowledge/conversation-index').RecallingConversation | undefined
  /**
   * 文档备份归属的那场用户对话。
   * 伙计跟主人这场，不跟自己的临时会话，避免把「动手前」那份备份盖成改过的稿。
   */
  getDocumentConversationId?: () => string | undefined
  /** 专家团群聊全文随会话存的地方；没有历史服务时没有 */
  getExpertTeamChats?: () => import('../../history/expert-team-chat-store').ExpertTeamChatStore | undefined
  /** 是否为子 Agent 执行上下文（dispatch_agents 派生的子任务）。硬墙直接拦；高风险跟主人这场同一道门 */
  isSubAgent?: boolean
  /** 统一终端服务（支持 PTY 和 SSH） */
  terminalService: UnifiedTerminalInterface
  hostProfileService?: HostProfileServiceInterface
  mcpService?: McpService
  /** MCP 渐进披露会话（skill load mcp:… / 未 load 调用兜底） */
  mcpToolSession?: McpToolSession
  addStep: (step: Omit<AgentStep, 'id' | 'timestamp'>) => AgentStep
  updateStep: (stepId: string, updates: Partial<Omit<AgentStep, 'id' | 'timestamp'>>) => void
  waitForConfirmation: (
    toolCallId: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
    riskLevel: RiskLevel,
    /** 可选的人类可读动作名，用于前端确认卡片显示（如"覆盖生成 Word 文档"） */
    displayName?: string,
    /** 触发该风险等级的具体原因（人类可读，已按 locale 国际化）。仅命令类工具有值 */
    reasons?: string[],
    /** 未知命令可加入用户规则库的要约 */
    trustCommandOffer?: import('@shared/types').PendingConfirmation['trustCommandOffer'],
    opts?: ConfirmationOptions
  ) => Promise<boolean>
  /**
   * 请求安全输入框（如技能 API Key）。
   * 前端弹原生输入框，用户输入的值直接写入加密存储，不经过 LLM。
   * 返回 true=用户已保存，false=用户取消。
   */
  requestSecureInput: (
    skillId: string,
    envName: string,
    prompt: string,
    isUpdate?: boolean
  ) => Promise<boolean>
  isAborted: () => boolean
  /** 主动请求中止当前轮次（例如用户点击桌面浮层「停止」按钮或双击 Esc 急停） */
  requestAbort?: () => void
  /** 本次 run 的中止信号；长工具（历史搜索、文件搜索等）据此打断进行中的工作 */
  getAbortSignal?: () => AbortSignal | undefined
  /**
   * 用户亲口插话信号（不含后台通知与静默点选）。
   * 一旦用户在工具执行期间开口说话，该信号立即触发，等待型工具可据此 0ms 自行收口。
   */
  getUserSpeechSignal?: () => AbortSignal | undefined
  /**
   * 工具侧通知外层「已感知到用户插话，正在自行收口」。
   * 调用后外层取消 50ms 宽限接管，避免工具异步收尾（如落盘）被外层误转后台造成双回执。
   */
  acknowledgeUserSpeech?: () => void
  /**
   * 订阅任意用户输入到达事件（含点选项 silent 回复与输入框插话）。
   * 返回取消订阅函数，供阻塞等用户输入的工具实现 0ms 响应。
   */
  onUserInput?: (listener: () => void) => () => void
  /**
   * 订阅当前轮次结束事件（正常完成、失败或中止均触发一次）。
   * 返回取消订阅函数，供需要随轮次收尾的工具（如桌面状态字幕）使用。
   */
  onRunFinished?: (listener: (outcome: { aborted: boolean; failed: boolean }) => void) => () => void
  /**
   * 订阅当前轮次模型思考/流式回复的实时摘要更新（含等待计时）。
   * 返回取消订阅函数，供桌面实时字幕等观察者使用。
   */
  onStreamUpdate?: (listener: (update: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number; isFinal?: boolean }) => void) => () => void
  /**
   * 订阅当前轮次进入/退出「等待用户回复/确认/安全输入」状态变化。
   * 供桌面悬浮胶囊等观察者及时切换提示、释放全局快捷键并拉回主窗口。
   */
  onUserWaitChange?: (listener: (event: import('../types').AgentUserWaitEvent) => void) => () => void
  /**
   * 以静默回答形式提交当前等待中提问的回复（等价于点选选项/回答提问），0ms 唤醒等待中的工具。
   */
  submitUserReply?: (text: string) => void
  getHostId: () => string | undefined
  hasPendingUserMessage: () => boolean
  /** 用户本人插的话（不含后台悄悄塞进对话的通知）。等命令时据此让路。 */
  hasPendingUserSpeech?: () => boolean
  /**
   * 一条后台命令结束、当时没人在等：把事实送回这场对话。
   * 这场还开着就排进去；已经闲下来就接着开口，不上一条用户气泡。
   */
  deliverBackgroundNotice?: (text: string) => void
  /** 登记这场对话正在等 / 答应接着盯的后台工作：欠着结果时这一轮不收工，按停时一起停 */
  trackBackgroundWatch?: (watch: BackgroundWatch) => void
  findBackgroundWatch?: (key: string) => BackgroundWatch | undefined
  peekPendingUserMessage: () => string | undefined
  consumePendingUserMessage: () => string | undefined
  /**
   * 题还开着时，看有没有能结束等待的。
   * 点选项返回 answer，只结题、不留成追加消息。
   * 输入框来的返回 message：整条仍留在队列里，作为追加消息交给模型。
   * 没开口时返回 undefined。
   */
  consumePendingUserReply?: () => QueuedReplyTake | undefined
  getRealtimeTerminalOutput: () => string[]
  // Plan/Todo 功能
  getCurrentPlan: () => AgentPlan | undefined
  setCurrentPlan: (plan: AgentPlan | undefined) => void
  // Task Memory（任务记忆）
  getTaskMemory: () => TaskMemoryStore
  // SFTP 功能（用于 SSH 终端的文件写入）
  getSftpService?: () => SftpService | undefined
  getSshConfig?: (terminalId: string) => SshConfig | null
  // 技能系统
  skillSession?: SkillSession
  /** 用户在这场对话里亲手卸掉的技能；禁止预加载/重开悄悄装回，不拦秘书再装 */
  isSkillDismissed?: (skillId: string) => boolean
  /** 这场对话是否装着这份用户技能 */
  isUserSkillLoaded?: (skillId: string) => boolean
  /** 秘书装上用户技能后进胶囊 */
  markUserSkillLoaded?: (skillId: string) => void
  /** 秘书装上系统技能后进胶囊 */
  markBuiltinSkillLoaded?: (skillId: string) => void
  /** 秘书卸掉技能：这场不再开着，但不算用户点掉 */
  markSkillUnloaded?: (skillId: string) => void
  // 插件系统
  pluginRegistry?: import('../../plugin/registry').PluginRegistry
  /** 当前上下文用量（context 工具使用）。剩余量含本轮新增，属估算 */
  getContextUsage?: () => { used: number; total: number; remaining: number }
  // 上下文管理（context 压缩 / recall 取回归档）
  /** 和人按压缩同一套交接。hint 是要重点留下的补充，不是交接正文。 */
  compressCurrentContext?: (hint?: string) => Promise<CompressResult | null>
  getCompressedArchives?: () => Array<{ id: string; summary: string; messageCount: number; timestamp: number }>
  getCompressedArchive?: (archiveId: string) => import('../../ai.service').AiMessage[] | null
  // 历史记录服务（search_history 工具使用）
  historyService?: HistoryService
  // AI 服务（工具触发 LLM 调用时使用）
  getAiService?: () => import('../../ai.service').AiService | undefined
  getActiveProfileId?: () => string | undefined
  /**
   * 获取父 Agent 的运行上下文（systemInfo / cwd / hostId 等）。
   *
   * 子 Agent（dispatch_agents）需要复用这些项目级稳定信息构建自己的 system prompt——
   * 让子 Agent 也"知道"当前的 OS / Shell / CWD，跑命令时不会因环境信息缺失而出错。
   *
   * 返回 undefined 表示当前执行器不持有运行上下文（例如某些 mock 场景或非 Agent 调用），
   * 此时依赖此 getter 的工具应优雅降级或返回错误。
   */
  getAgentContext?: () => import('../types').AgentContext | undefined
  /** 运维专家要用的模型通道和用户原话；拿不到（测试、精简环境）就按原来的只读判定 */
  getRemoteExpertEnv?: () => import('../remote-access/expert').RemoteExpertEnv | undefined
  /** 这场对话开着替我审批。远程这一批只有这时才由专家直接放行，宽松仍弹卡 */
  isAutoReview?: () => boolean
  /**
   * 获取用户配置的 AI Rules（项目级编码约定）。
   *
   * 子 Agent 需要遵守同样的约定（如"用 npm 不用 yarn"、"测试用 vitest"），
   * 否则它写出来的代码 / 跑出来的命令风格会和父 Agent 不一致。
   */
  getAiRules?: () => string
  /**
   * 切换 Agent 当前默认操作的 ptyId（写入 run.ptyId / run.context.ptyId）。
   *
   * 用途：分屏场景下 manage_pane focus/close 关掉当前窗格后，让 Agent 的"操作指针"
   * 无缝迁移到剩余的某个窗格，不必依赖 args.pane_id 显式指定。
   */
  setCurrentPtyId?: (ptyId: string) => void
  /**
   * 读取 Agent 当前默认操作的 ptyId（即 run.ptyId / Agent 的 owner pty）。
   *
   * 用途：工具失败诊断时反查 Agent 所在 tab——例如 paneGoneResult 在目标
   * 窗格已死的情况下，需要用"还活着的 owner ptyId"找到对应 tab 拉最新窗格列表。
   * 不能依赖入参里那个目标 ptyId，因为它可能恰好就是已死的那个。
   */
  getCurrentPtyId?: () => string | undefined
  /**
   * 单次工具 output 字符/行预算（基于模型 contextLength 与当前上下文用量）。
   * read_file 等在返回前据此截断，防止最后一读撑爆上下文窗口。
   * @param currentTokensOverride 子 Agent 等独立消息链可传入自己的 prompt_tokens
   */
  getToolOutputBudget?: (currentTokensOverride?: number) => import('../tool-output-budget').ToolOutputBudget
  /** 这场 run 的伙计花名册（仅主人有） */
  getSubAgentRoster?: () => import('../sub-agent-roster').SubAgentRoster | undefined
  /** 父对话 messages，供伙计清洗开局 */
  getParentMessages?: () => import('../../ai.service').AiMessage[]
  /** 伙计完成时敲门 */
  knockParent?: (message: string) => void
  /** 协作群成员的发言席位，与是否填写岗位无关。 */
  teamSeat?: import('../sub-agent-roster').TeamSeat
  /** 被指定为组长才有 */
  leadSeat?: import('../org-ledger').LeadSeat
  /** 盘上的主会话号：伙计和组长名下的人都记在它下面 */
  getRootSessionId?: () => string | undefined
  /** 按团队恢复该会话最近保存的全貌；不改变实际成员管理权限。 */
  getOrganizationHistory?: () => import('@shared/types').OrganizationView[]
  /** 兼容只提供单份全貌的执行器。 */
  getCurrentOrganization?: () => import('@shared/types').OrganizationView | undefined
  /** 未按听众过滤的工具目录，供硬拦 */
  getToolCatalog?: () => import('../../ai.service').ToolDefinition[]
  /** 运行时校验工具是否对当前角色/会话开放（与 getAvailableTools 同源，防绕过执行） */
  isToolAllowed?: (toolName: string) => boolean
  /** 创建不进会话表的伙计实例 */
  createChildAgent?: (name: string) => import('../sub-agent-roster').ChildAgentHandle
  /** 这场会话以前派出的、已经停下的伙计（存在盘上，点名再交代时叫醒） */
  restoreDormantChildren?: () => import('../sub-agent-roster').DormantChild[]
  /** 这位伙计的远程通道：派出时带了主机范围才有 */
  getRemoteAccess?: () => import('../remote-access/worker-remote-access').WorkerRemoteAccess | undefined
  /**
   * 记下这次工具调用是对哪台主机动手。
   * 由会动手的工具经 hostScope 元数据触发，不按工具名分支。
   */
  noteHostOperation?: (hostId: string, meta?: { toolCallId?: string }) => void
  /** 任务监督门面（manage_tasks 工具使用；仅联络 Agent 注册该工具） */
  taskSupervisor?: import('../task-supervisor').TaskSupervisor
  /** 把要告诉用户的话交给联络来说。命令行没有，直接投递 */
  relayToCompanion?: (message: string, title?: string) => void
  /** 当前会话是否允许挂目标 */
  supportsGoal?: () => boolean
  getGoal?: () => import('../goal/goal-contract').GoalContract | undefined
  setGoal?: (goal: import('../goal/goal-contract').GoalContract) => void
  persistGoal?: () => void
  notifyGoalChanged?: () => void
  /** 这一轮是用户开的头，或中途有用户开口；纯自动续跑、没人说话的轮次为 false */
  hasUserWordsThisRun?: () => boolean
}

/** 常见图片扩展名（AI Vision 模型可直接处理的格式） */
export const VISION_IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'
])

/** 扩展名到 MIME 类型映射 */
export const IMAGE_MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp'
}

/** 需要转换后才能发给 Vision 模型的图片格式 */
export const CONVERTIBLE_IMAGE_EXTENSIONS = new Set(['.ico'])

// 重新导出常用类型
export type { AgentConfig, AgentStep, ToolResult, RiskLevel, AgentPlan }
