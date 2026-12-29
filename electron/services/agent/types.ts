/**
 * Agent 服务类型定义
 */

// 从共享类型导入并重新导出（保持后端 import 路径兼容）
export type {
  TerminalType,
  ExecutionMode,
  ProactiveCompactStyle,
  RemoteChannel,
  RiskLevel,
  PlanStepStatus,
  StepProgress,
  AgentPlanStep,
  AgentPlan,
  AgentStep,
  AgentContextBar,
  PendingConfirmation,
  PendingSecureInput,
  AttachmentInfo,
  PendingUserHandoff,
  TokenUsage,
  CommandRiskPolicy,
  AgentPaneInfo,
  AgentRunSessionInfo,
} from '@shared/types'

// 本文件内部也要用（AgentRun.context），故单独 import 一份
import type { AgentContext, AssignedBy } from '@shared/types'
import type { FailureRepeatState, RepeatNotice } from './failure-repeat'
export type { AgentContext }

import type { ExecutionMode, PendingConfirmation, PendingSecureInput, AgentStep, AgentContextBar, AgentPlan, AttachmentInfo, TokenUsage, CommandRiskPolicy, PendingUserHandoff, AgentRunSessionInfo } from '@shared/types'

// Agent 配置
export interface AgentConfig {
  enabled: boolean
  maxSteps: number              // 最大执行步数，0 表示无限制（由 Agent 自行决定结束）
  commandTimeout: number        // 命令超时时间（毫秒），默认 30000
  autoExecuteSafe: boolean      // safe 命令自动执行
  autoExecuteModerate: boolean  // moderate 命令是否自动执行
  executionMode: ExecutionMode  // 执行模式：strict=所有命令需确认，relaxed=仅危险命令需确认，free=全自动（危险！）
  /**
   * 渠道这一轮是否先走替我审批。
   * 和 executionMode 一起传来才算数：IM 会明确传 true 或 false；
   * 没传的渠道（网页等）这一轮仍看桌面那个开关。
   */
  autoApprovalReview?: boolean
  debugMode: boolean            // 调试模式：显示详细的工具调用步骤
  /** 解析失败 / 未知命令 的风险策略（按 executionMode 分档），默认走 DEFAULT_COMMAND_RISK_POLICY */
  commandRiskPolicy?: CommandRiskPolicy
}

/**
 * 后端内部使用的 PendingConfirmation，包含 resolve 回调
 * IPC 传输时 resolve 会被剥离，前端使用 @shared/types 的 PendingConfirmation
 */
export type AgentUserWaitReason = 'asking' | 'confirming' | 'secure_input'

export interface AgentAskPrompt {
  question: string
  options?: string[]
  allowMultiple?: boolean
  defaultValue?: string
}

export interface AgentUserWaitEvent {
  waiting: boolean
  reason: AgentUserWaitReason
  ask?: AgentAskPrompt
}

export interface PendingConfirmationInternal extends PendingConfirmation {
  resolve: (approved: boolean, modifiedArgs?: Record<string, unknown>) => void
  /** 这张卡是伙计的。本次允许只对主人自己的操作生效，不借给伙计换个目录再用。 */
  fromWorker?: boolean
}

/**
 * 后端内部使用的 PendingSecureInput，包含 resolve 回调。
 * IPC 传输时 resolve 会被剥离，前端使用 @shared/types 的 PendingSecureInput。
 */
export interface PendingSecureInputInternal extends PendingSecureInput {
  /** 用户完成输入后调用：saved=true 表示已保存到凭证存储，false 表示已取消 */
  resolve: (saved: boolean) => void
}

// 之前任务的执行步骤（用于上下文）
export interface PreviousAgentStep {
  type: string
  content: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  toolResult?: string
  riskLevel?: string
}

// 之前已完成任务的上下文信息（包含完整执行步骤）
export interface PreviousTaskContext {
  userTask: string
  steps: PreviousAgentStep[]
  finalResult: string
  timestamp: number
  messages?: import('../ai.service').AiMessage[]
}

// AgentContext / AgentPaneInfo 已上移到 @shared/types（见文件顶部转出）

// 工具执行结果
export interface ToolResult {
  success: boolean
  output: string
  error?: string
  /** UI 卡片一行摘要（完整诊断放 error 给模型） */
  briefError?: string
  isRunning?: boolean  // 命令仍在后台执行（用于长耗时命令超时但未失败的情况）
  images?: string[]    // 图片 base64 data URL（read_file 读取图片时返回，注入 AI 上下文供视觉分析）
}

// Worker Agent 选项（智能巡检模式）
export interface WorkerAgentOptions {
  isWorker: boolean               // 是否作为 Worker 运行
  orchestratorId: string          // 所属协调器 ID
  planStepId?: string             // 对应的 AgentPlanStep ID
  terminalName: string            // 终端显示名
  reportProgress?: (step: AgentStep) => void  // 进度回调
}

// Agent 执行阶段（用于智能打断判断）
export type AgentExecutionPhase = 
  | 'thinking'           // AI 思考/生成响应中（安全打断）
  | 'executing_command'  // 执行终端命令中（可能可打断）
  | 'writing_file'       // 写入文件中（危险，不建议打断）
  | 'reading'            // 读取文件/搜索等只读操作中（安全打断）
  | 'waiting'            // wait 工具等待中（安全打断）
  | 'confirming'         // 等待用户确认中（安全打断）
  | 'idle'               // 空闲

// 工具白名单键（用于「本次允许」）
export interface AllowedToolKey {
  toolName: string
  argsHash: string  // 关键参数的哈希值（如文件路径）
}

/**
 * 交给联络的任务回执。正文一样，尾巴按联络当时的处境二选一：
 * 这一轮还开着（用户在场），或联络闲着时被叫醒另起一轮（用户不在这一轮里）。
 * 界面上的回执步骤另用写给用户看的文字：不带给联络的说明和编号。
 */
export interface TaskReceiptText {
  body: string
  footerWhenPresent: string
  footerWhenAway: string
  /** 和要告诉用户的消息一起取走时用：处境已经由那边说明，只留怎么把答复转回去 */
  footerBesideMessages: string
  display: string
  /** 回执里的各件事，界面据此显示哪个任务有了什么结果 */
  events?: import('@shared/types').TaskReceiptEvent[]
}

// 用户补充消息（Agent 运行中追加的对话）
export interface PendingUserMessage {
  /** 通过用户输入入口接收；通知不设置。silent点选回复仍可为用户输入。 */
  userInput?: true
  /** 用户在哪说的 */
  channel?: import('@shared/types').RemoteChannel
  message: string
  attachments?: AttachmentInfo[]
  documentContext?: string
  /** 给模型看的全部图片 */
  images?: string[]
  /** 气泡里显示的图：用户自己贴的（不含文档页面图）；缺省时显示 images */
  previewImages?: string[]
  /** 扫描版 PDF 的页面图：仅调试模式下在气泡里显示 */
  docPreviewImages?: string[]
  /** 用户本人打的字（联络补的话、点选的答案都不算） */
  spokenByUser?: true
  /** 旁路工作台上下文（不上 user_supplement 气泡） */
  workbenchContext?: import('@shared/types').WorkbenchContext
  /** 伙计敲门：注入对话但不上墙为 user_supplement */
  silent?: boolean
  /** 后台命令结束的通知：给模型看，不上墙，也不要在收场时当成用户的下一句排进队列 */
  backgroundNotice?: boolean
  /** 伙计的敲门 */
  subAgentKnock?: boolean
  /** 交给联络的来件（任务回执、关切要说的消息）：上墙为来件步骤；这一轮没来得及收，收场后另起一轮送回 */
  delivery?: import('./companion-delivery').CompanionDelivery
  /** 这条已经用来结束过一次等待。消息仍要交给模型，不能再结束下一次等待。 */
  consumedAsReply?: boolean
}

// Agent 运行状态
export interface AgentRun {
  id: string
  ptyId?: string
  requestId?: string  // AI Debug: 当前请求 ID（用于调试日志）
  originalUserRequest: string  // 当前任务的原始用户请求（用于保存任务记忆）
  messages: import('../ai.service').AiMessage[]
  steps: AgentStep[]
  isRunning: boolean
  aborted: boolean
  /** 本次 run 被中止时的来源（首次有效来源优先，不被后续重复 abort 覆盖） */
  abortSource?: import('@shared/types').AbortSource
  /** 本次 run 的中止信号；abort() 会 abort，长工具据此尽快退出 */
  abortController?: AbortController
  /**
   * 用户亲口插话信号（不含 silent 点选与后台回执）。
   * 与 hasPendingUserSpeech(run) 保持同步：插话到达时立即 abort，消息被消费清空后重建。
   */
  userSpeechController?: AbortController
  /** 任意用户输入到达（含点选 silent 回复）的即时监听器集合，用于阻塞等用户输入的工具 0ms 响应 */
  userInputListeners?: Set<() => void>
  /** 本轮 run 结束（成功、失败或中止）时触发的一次性监听器集合，供需随轮次收尾的工具使用 */
  runFinishListeners?: Set<(outcome: { aborted: boolean; failed: boolean }) => void>
  streamUpdateListeners?: Set<(update: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number; isFinal?: boolean }) => void>
  /** 本轮 run 进入/退出「等待用户回复/确认/安全输入」状态时的监听器集合 */
  userWaitListeners?: Set<(event: AgentUserWaitEvent) => void>
  pendingConfirmation?: PendingConfirmationInternal
  pendingSecureInput?: PendingSecureInputInternal
  pendingUserMessages: PendingUserMessage[]
  /** 上次落盘的步骤。记录只追加，这些步骤原地改了，要整份重写才留得下 */
  savedStepIds?: Set<string>
  stepsEditedAfterSave?: boolean
  config: AgentConfig
  context: AgentContext  // 运行上下文
  // 实时终端输出缓冲区（Agent 运行期间收集）
  realtimeOutputBuffer: string[]
  // 终端输出监听器的取消订阅函数
  outputUnsubscribe?: () => void
  // 当前执行计划（Plan/Todo 功能）
  currentPlan?: AgentPlan
  // Worker 模式选项（智能巡检）
  workerOptions?: WorkerAgentOptions
  // 当前执行阶段（用于智能打断）
  executionPhase: AgentExecutionPhase
  // 当前正在执行的工具名（用于显示）
  currentToolName?: string
  // 初始"正在准备..."步骤的 ID（在有实际输出时移除）
  initialStepId?: string
  // 技能会话
  skillSession?: import('./skills').SkillSession
  // 完整对话记录（append-only，不受 compress_context 影响）
  // 与 messages（工作窗口，可被压缩）分离，确保持久化的历史完整不丢失
  taskMessageLog: import('../ai.service').AiMessage[]
  /**
   * 最后一次 assistant 响应的 reasoning_content（思考模型特有，DeepSeek V3.2+ 等）。
   * 由 executeStep 在每次模型响应后更新，finalizeRun 在保存最终纯文本 assistant 消息时取用，
   * 避免 thinking 模式下丢失 reasoning_content 字段导致下轮任务被 DeepSeek 服务端拒绝。
   */
  lastAssistantReasoningContent?: string
  // 压缩归档：压缩后的原始消息归档在此，可通过 recall(archive_id) 找回
  compressedArchives?: Array<{
    id: string                                        // 归档 ID，如 "ca-1"
    messages: import('../ai.service').AiMessage[]     // 被压缩的原始消息
    summary: string                                   // AI 提供的摘要
    timestamp: number
  }>
  // 本次 run 累计的 token 用量（由 LLM provider 返回的精确值）
  tokenUsage?: TokenUsage
  /**
   * 流式生成阶段预先创建的 tool_call 步骤 ID：toolCallId → stepId。
   * 供工具执行器在进入 addStep 时"认领"并就地更新（而不是重复添加一张新卡），
   * 让"生成命令 → 执行命令 → 出结果"表现为同一张卡的状态迁移。
   */
  pendingPreToolCallStepIds?: Map<string, string>
  /**
   * 对应 pendingPreToolCallStepIds 的最后一次成功解析出的字符串值缓存，
   * 用于在后续片段 JSON 解析失败时保持显示不回退。
   */
  pendingPreToolCallText?: Map<string, string>
  /**
   * 流式参数早失败：toolCallId → 失败信息。
   * 在 onToolCallProgress 中由工具的 streamValidate 元数据命中（如「以 create 写已存在文件」）
   * 时记录，并立即中止当前 AI 生成；executeStep 随后据此合成「带 tool_calls 的 assistant
   * 消息 + 失败 tool 结果」，让循环继续、模型改用正确方式重试，而不必等整段参数流完。
   */
  streamEarlyFailures?: Map<string, { toolName: string; error: string; args: Record<string, unknown> }>
  /**
   * 这场 run 里，哪次工具调用是对哪台主机动的手。
   * 只记在内存里，不进对话历史、不改会话形态。
   */
  hostOperations?: Map<string, string>
  /** 这场不是用户开口，是把后台结果送回来。不上用户气泡，也不当新的一轮标题。 */
  internalNotice?: boolean
  /** 送回来的是交给联络的来件：开头写一条来件步骤 */
  noticeKind?: 'task_receipt'
  /** 已经读到、还没转述给用户的消息。seenAtStep 是读到时的步骤数，之后的步骤才可能在说它 */
  relays?: Array<{ item: import('./companion-delivery').CompanionMessage; seenAtStep: number }>
  /** 不在场的一轮里，从第几条步骤起还没给用户送过话（读到新来件、送出一段话时往后挪） */
  awayUntoldFrom?: number
  /** 来件叫醒的一轮里用户中途开了口：他在哪说的 */
  joinedFrom?: import('@shared/types').RemoteChannel
  /** 这一轮是联络开的头（经任务管理新建或再交代）。没有 = 用户开的头 */
  ledBy?: AssignedBy
  /**
   * 工具执行期间记录 toolCallId → tool_call 步骤 ID 的映射。
   * 工具结束后，Agent 使用它反向把 ToolResult.success 回填到 tool_call 步骤上，
   * 让 UI 可以把左侧竖条颜色从"风险色"切换为"执行结果色"（失败=红 / 成功=淡色），
   * 避免高风险但执行成功的命令被误读为"执行失败"。
   * 回填完成后 entry 会被清除。
   */
  activeToolCallStepIds?: Map<string, string>
  /**
   * 当前批次中工具返回的图片暂存区。
   *
   * 工具返回的图片不能在每次 tool 消息后立即追加 user 消息——这会破坏
   * OpenAI/DeepSeek 协议的"assistant.tool_calls 后必须连续跟随对应每个
   * tool_call_id 的 tool 消息（中间不允许夹杂 user/assistant）"约束，
   * 在多个 read_file 并行返回图片的场景下被 DeepSeek 严格校验拒绝
   * （报 "insufficient tool messages following tool_calls message"）。
   *
   * 因此 processToolResult 把图片累积到本字段，由 flushPendingToolImages
   * 在当前批次的所有 tool 消息都写入 messages 之后，统一合并为单条
   * user 消息追加到 messages 末尾。
   */
  pendingToolImages?: string[]
  /**
   * 同一失败是否在连着重复。只在这一轮里记账，不落盘。
   * 点明的句子先攒在 pendingRepeatNotices，等这批 tool 消息写完再追加，
   * 避免夹在 tool 消息中间破坏工具调用协议。
   */
  failureRepeat?: FailureRepeatState
  pendingRepeatNotices?: RepeatNotice[]

  /**
   * 本轮 AI 请求触发过「剥图降级」（视觉模型拒收图片后剥离 images 重试成功）。
   * commit 写 cache 前缀快照时据此剔除 images——前缀只装模型实际处理过的内容，
   * 防止带图毒前缀每轮循环「拒图→剥图→说看不到」（SPEC: 跨模型带图）。
   */
  imagesStripped?: boolean
}

// 主机档案服务接口
export interface HostProfileServiceInterface {
  generateHostContext: (hostId: string) => string
  addNote: (hostId: string, note: string) => void
  getProfile: (hostId: string) => {
    os?: string
    osVersion?: string
    shell?: string
    hostname?: string
    username?: string
    homeDir?: string
    installedTools?: string[]
    notes?: string[]
  } | null
}

// Agent 事件回调
export interface AgentCallbacks {
  onStep?: (agentId: string, step: AgentStep) => void
  /** run 开始（user_task 步骤已发出后），供各界面同步 isRunning；session 是这一轮所在的会话（新会话由后端起号） */
  onStart?: (agentId: string, userTask: string, session?: AgentRunSessionInfo) => void
  onStepRemoved?: (agentId: string, stepId: string) => void
  /** 会话级上下文栏快照（与 step 解耦；token/cache/拟用模型） */
  onContextBar?: (agentId: string, contextBar: AgentContextBar) => void
  onNeedConfirm?: (confirmation: PendingConfirmationInternal) => void
  /** 确认卡片该收掉了（伙计被打断、这场停了），不必等用户点 */
  onConfirmDismissed?: () => void
  /** 需要安全输入框时触发（如技能 API Key）。前端弹框，值直接写入加密存储，不经过 LLM。 */
  onNeedSecureInput?: (request: PendingSecureInputInternal) => void
  onComplete?: (agentId: string, result: string, pendingUserMessages?: Array<string | PendingUserHandoff>, extra?: { aborted?: boolean; ledBy?: AssignedBy }) => void
  onError?: (agentId: string, error: string, extra?: { aborted?: boolean; ledBy?: AssignedBy }) => void
  onTextChunk?: (agentId: string, chunk: string) => void
  /** 当前对话因模型不可用已换到下一个（不改默认模型） */
  onModelFailover?: (agentId: string, notice: import('../ai.service').AiModelFailoverNotice) => void
  /** 模型请求在缓冲池里排队：开始等 true，拿到名额或放弃 false。前台和成员均适用，附带排队、冷却或退避原因 */
  onModelWait?: (agentId: string, waiting: boolean, reason?: 'queued' | 'cooldown' | 'retry') => void
}

// 默认配置
export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  enabled: true,
  maxSteps: 0,                // 0 表示无限制，由 Agent 自行决定何时结束
  commandTimeout: 30000,
  autoExecuteSafe: true,
  autoExecuteModerate: true,
  executionMode: 'strict',    // 默认严格模式：所有命令都需确认
  debugMode: false            // 默认关闭调试模式，使用简洁交互
}

// ==================== 任务记忆相关类型（多层次上下文管理）====================

/**
 * 任务摘要（L2 层）
 * 包含执行过程中的关键信息，用于语义预加载和 recall
 */
export interface TaskDigest {
  commands: string[]              // 执行的关键命令
  paths: string[]                 // 涉及的文件路径
  services: string[]              // 涉及的服务名
  errors: string[]                // 遇到的错误
  keyFindings: string[]           // 关键发现
  pendingAction?: string          // 待确认的操作（如果任务在等待用户确认）
}

/**
 * 任务记忆（完整结构）
 * L1: summary（一句话总结）
 * L2: digest（关键信息摘要）
 * L3: fullSteps（完整执行步骤）
 */
export interface TaskMemory {
  id: string                      // 任务 ID
  userRequest: string             // 用户原始请求
  timestamp: number               // 执行时间
  status: 'success' | 'failed' | 'aborted' | 'pending_confirmation'
  
  // L1: 一句话总结（~50 字符）
  summary: string
  
  // L2: 关键步骤摘要（~500 字符）
  digest: TaskDigest
  
  // L3: 完整执行步骤（原始数据，用于 digest 提取、recall(detail="full") 等）
  fullSteps: AgentStep[]
  
  // 完整 API 对话记录（可选，用于 Level 0 上下文注入）
  // 有此字段时 getFullMessages 直接返回，无需从 fullSteps 重建
  messages?: import('../ai.service').AiMessage[]
  
  // 语义索引
  keywords: string[]              // 关键词（用于快速匹配）
  embedding?: number[]            // 向量嵌入（用于语义搜索，可选）
  
  // AI 建议的压缩级别（由 manage_memory 工具设置，用于 buildRecentTasksContext 优先取值）
  aiSuggestedLevel?: CompressionLevel
}

/**
 * L1 总结（精简版，用于上下文列表）
 */
export interface TaskSummary {
  id: string
  summary: string
  status: 'success' | 'failed' | 'aborted' | 'pending_confirmation'
  timestamp: number
}

/**
 * 相关任务摘要（语义预加载结果）
 */
export interface RelatedTaskDigest {
  taskId: string
  userRequest: string
  digest: TaskDigest
  relevanceScore: number
}

// ==================== 上下文构建器相关类型 ====================

/**
 * 留给 manage_memory 建议档、以及写交接失败时的规则兜底。
 * 同一场续聊的装配不再按档位降级：有检查点接检查点，没有就带原文。
 */
export type CompressionLevel = 0 | 1 | 2 | 3 | 4

// ContextBudget / TaskWithLevel / ContextBuildResult 定义在 context-builder.ts —— 只有它产出这些结构。
// 这里曾各留一份无人引用的副本，且已经漂移（TaskWithLevel.status 少了 pending_confirmation）。

// ==================== Agent OOP 架构相关类型 ====================

/**
 * Agent 依赖的服务集合
 * 通过依赖注入提供给 Agent
 */
export interface AgentServices {
  aiService: import('../ai.service').AiService
  ptyService: import('../pty.service').PtyService
  sshService?: import('../ssh.service').SshService
  sftpService?: import('../sftp.service').SftpService
  unifiedTerminalService?: import('../unified-terminal.service').UnifiedTerminalService
  hostProfileService?: HostProfileServiceInterface
  mcpService?: import('../mcp.service').McpService
  configService?: import('../config.service').ConfigService
  historyService?: import('../history.service').HistoryService
  /** 会话生命周期 / kind 策略接缝（按 kind 决策回种、会话查询委托）。随 historyService 装配。 */
  conversationManager?: import('../conversation').ConversationManager
  pluginRegistry?: import('../plugin/registry').PluginRegistry
  /**
   * 任务监督门面（联络任务管理：事件回流联络线 + manage_tasks 工具支撑）。
   * AgentService 构造时注入；基类仅依赖其接口，不关心具体实现。
   */
  taskSupervisor?: import('./task-supervisor').TaskSupervisor
  /** 要告诉用户的话交给联络来说。AgentService 构造时注入 */
  companionRelay?: import('./companion-relay').CompanionRelay
  /**
   * 这个程序本身有没有窗口，缺省为有。命令行没有：没有产出物面板，也没有终端座位，
   * 不论哪一类对话。
   */
  hostHasUi?: boolean
}

/**
 * Agent 运行选项
 */
export interface RunOptions {
  /** AI 配置档案 ID */
  profileId?: string
  /** 本场对话的临时思考模式覆盖；null 表示清除覆盖、跟随模型配置 */
  thinkingMode?: import('@shared/types').ThinkingMode | null
  /** Worker 模式选项（智能巡检时使用） */
  workerOptions?: WorkerAgentOptions
  /** 运行级别回调（覆盖默认回调） */
  callbacks?: AgentCallbacks
  /** 延迟解析 CWD（在 user_task 步骤发出后再执行，避免阻塞消息上墙） */
  cwdResolver?: () => Promise<string>
  /** 不是用户开口：不上用户气泡，结果送回后接着说 */
  internalNotice?: boolean
  /** 送回来的是交给联络的来件（任务回执、关切要说的消息） */
  noticeKind?: 'task_receipt'
  /** 叫醒这一轮的来件 */
  noticeDeliveries?: import('./companion-delivery').CompanionDelivery[]
  /** 这一轮是联络开的头。补进正在跑的那一轮时不起作用 */
  ledBy?: AssignedBy
  /** 空闲续跑：气泡用短提示，正文给模型；不是用户刚说的话 */
  goalContinuation?: boolean
  /** 这一轮开头先上墙的一行小字说明（系统说的，不是用户说的话，也不进模型） */
  openingNotice?: string
}

/**
 * 系统提示构建选项
 */
/** 带元数据的主机记忆条目（观察日志模型） */
export interface HostMemoryEntry {
  content: string
  createdAt: number
  volatility?: 'stable' | 'moderate' | 'volatile'
  source?: string
}

export interface AgentRunOutcome {
  aborted: boolean
  failed: boolean
  usageLimited: boolean
  unretryable: boolean
  tokenDelta: number
  durationSeconds: number
  /** 这一轮花的算在哪个目标头上；开跑时没有推进中的目标就没有 */
  goalId?: string
}

export interface PromptOptions {
  /** MBTI 风格类型 */
  mbtiType?: import('../config.service').AgentMbtiType
  /** 知识库上下文 */
  knowledgeContext?: string
  /** 知识库是否启用 */
  knowledgeEnabled?: boolean
  /** 从历史对话中语义检索的相关对话 */
  conversationHistory?: import('../knowledge/conversation-index').RecalledConversation[]
  /** L2 知识文档内容 */
  contextKnowledgeDoc?: string
  /** 用户自定义 AI 规则 */
  aiRules?: string
  /** 它有多主动地把已经用不上的过程先交接掉 */
  proactiveCompact?: import('@shared/types').ProactiveCompactStyle
  /** AI 名字 */
  agentName?: string
  /** 任务历史摘要 */
  taskSummaries?: string
  /** 相关任务摘要 */
  relatedTaskDigests?: string
  /** 可用任务 ID 列表 */
  availableTaskIds?: Array<{ id: string; summary: string }>
  /** 当前已设置的关切列表摘要（注入提示词，供 Agent 知晓避免重复创建） */
  watchListSummary?: string
  /** 羁绊上下文（注入提示词，影响对话语气） */
  bondContext?: string
  /** 是否为诞生引导对话（首次使用） */
  isOnboarding?: boolean
  /** 当前任务目标（有则注入完成审计说明） */
  goal?: import('@shared/types').GoalContract
}

/**
 * 知识库上下文加载结果
 */
export interface KnowledgeContextResult {
  context: string
  enabled: boolean
  conversationHistory: import('../knowledge/conversation-index').RecalledConversation[]
}

/**
 * 运行状态查询结果
 */
export interface RunStatus {
  isRunning: boolean
  phase: AgentExecutionPhase
  currentToolName?: string
  stepCount: number
  hasPendingConfirmation: boolean
  /** 这一轮是联络开的头；没有 = 用户开的头 */
  ledBy?: AssignedBy
}

/**
 * 单步执行结果
 */
export interface StepResult {
  /** 是否继续执行 */
  continue: boolean
  /** 如果不继续，返回的结果 */
  result?: string
  /** 是否需要中断（用户消息等） */
  interrupted?: boolean
}

/** 用户主动要求压缩上下文的结果 */
export type CompactContextReason = 'running' | 'empty' | 'failed'

export type CompactContextResult =
  | { ok: true; freedTokens: number; beforeTokens: number; afterTokens: number }
  | { ok: false; reason: CompactContextReason }
