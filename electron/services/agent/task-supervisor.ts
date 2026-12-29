/**
 * 任务监督（TaskSupervisor）——联络任务管理门面
 *
 * 联络（companion）作为任务 Agent 的总管（Supervisor 模式）：
 * - 查询：枚举任务列表 / 查看单个任务近况、产出物与最终答复分段（manage_tasks 工具的 list/inspect）
 * - 操作：创建任务（可选 cwd 与附件）、停止任务、再交代（可选附件）、删掉自己派出的任务、传达用户对危险确认的批准/拒绝（create/stop/instruct/delete/confirm）
 * - 回执：联络开头的那一轮（新建或再交代）做完 / 失败 / 被停 / 要确认 / 向用户提问 → 只交给联络。
 *   用户自己开头的那一轮什么都不送。
 *
 * 信任模型（转述制）：联络永不自行批准危险操作——只把确认请求转述给用户，
 * 再把用户的决定传达给任务。唯一例外是用户创建任务时显式声明「全自动」。
 *
 * 上下文隔离红线：向联络提供的永远是摘要、产出物清单、失败前最后进展与按需分段读取的最终答复，
 * 任务内部工具调用流水账与中间对话不进联络上下文。
 *
 * 事件源过滤：仅 kind=task 的会话冒泡；companion/watch/wakeup 自身不回流（防循环）。
 * 任务分出去的帮手（身份键里的 :sub:）也不是任务，不进列表、不回流。
 * 内存里已经没有的任务，从历史索引补已结束的摘要；列表分页，可按关键字 / 最后活跃日期找。
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import {
  inferConversationKind,
  resolveCanvasArtifactId,
  type AbortSource,
  type AgentHistorySummary,
  type ApprovalMode,
  type AssignedBy,
  type AttachmentInfo,
  type CanvasArtifact,
  type CanvasData,
  type RiskLevel,
  type TaskReceiptEvent,
  type TerminalType,
} from '@shared/types'
import { createLogger } from '../../utils/logger'
import { t } from './i18n'
import { getDefaultShell, getLocalOS } from '../../utils/platform'
import { getDocumentParserService, type ParsedDocument } from '../document-parser.service'
import type { HistoryService } from '../history.service'
import type { ConfigService } from '../config.service'
import type { AgentContext, AgentConfig, TaskReceiptText } from './types'
import type { SailFish } from './sailfish'

const log = createLogger('TaskSupervisor')

/** 完成/失败事件的防抖窗口：短时间多条合并成一份回执，联络少起几轮 */
const FINISH_DEBOUNCE_MS = 5000

/** 回执内联预算：多任务防抖合并批次总预算 24000 字，单条上限 8000 字、下限 1500 字 */
export const RECEIPT_INLINE_BUDGET = 24000
export const RECEIPT_INLINE_MAX = 8000
export const RECEIPT_INLINE_MIN = 1500

/** 界面折叠条（display）紧凑上限，与给联络读的 line 解耦 */
const RECEIPT_DISPLAY_SUMMARY_MAX = 400

/** inspect 分段读取最终答复的默认单次字符数与上限 */
export const INSPECT_RESULT_DEFAULT_LIMIT = 8000
const INSPECT_RESULT_MAX_LIMIT = 20000

/** 回执与 inspect 最多展开的产出物条数 */
const MAX_LISTED_ARTIFACTS = 10

/** 失败 / 被停回执附带的最后实质步骤条数 */
const FAILURE_LAST_STEPS_MAX = 2

/** 附件图片内联上限（与桌面/IM 一致） */
const TASK_ATTACHMENT_IMAGE_MAX_COUNT = 5
const TASK_ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024

const IMAGE_MIME_BY_EXT: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
])

const PARSEABLE_DOC_EXTS: ReadonlySet<string> = new Set([
  '.pdf', '.docx', '.doc', '.xlsx', '.xls',
  '.wps', '.wpt', '.et', '.ett',
  '.txt', '.md', '.markdown', '.json', '.xml', '.html', '.htm', '.csv',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.log',
  '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.go', '.rs', '.c', '.cpp', '.h',
  '.css', '.scss', '.less', '.vue', '.svelte', '.sh', '.bash', '.zsh', '.sql',
])

/** 联络这一轮默认不等任务回执（派完就收工，回执到了再另起一轮）；命令行通过 --task-wait 显式设上限 */
const DEFAULT_RECEIPT_WAIT_MS = 0

/** 刚派出去的头一阵：开跑是异步的，这段时间里看不到在跑也不算没了 */
const OWED_START_GRACE_MS = 30_000

/** 界面上回执里要确认的参数只露个头，全文在联络读到的回执里 */
const RECEIPT_DISPLAY_ARGS_MAX = 200

/** 回执里的一件事：给联络读的一行，和界面上给用户看的一句 */
interface ReceiptLine {
  line: string
  display: string
  event: TaskReceiptEvent
}

/** 仍在防抖窗口里的任务结束原始记录（发回执前按本批条数动态均分内联预算） */
interface PendingFinishedReceipt {
  agentKey: string
  title: string
  statusCode: 'success' | 'failed' | 'aborted'
  statusLabel: string
  abortSource?: AbortSource
  rawSummary: string
  artifacts: SupervisedTaskArtifact[]
  artifactTotal: number
  stepCount?: number
  lastSteps: string[]
}

/** 谁开的这一轮：联络经任务管理开的头才有回执 */
type LedBy = AssignedBy | undefined

/** 任务列表每页条数 */
const TASK_PAGE_SIZE = 20

/** 受管任务：kind=task，且不是任务分出去的帮手 */
function isManagedTaskKey(agentKey: string | undefined): agentKey is string {
  return !!agentKey && !agentKey.includes(':sub:') && inferConversationKind(agentKey) === 'task'
}

/** 展开开头的 ~ 为用户主目录 */
function expandHomeDir(rawPath: string): string {
  if (rawPath === '~') return os.homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2))
  }
  return rawPath
}

/** 用于落盘文件名的安全标识 */
function safeFilePart(value: string): string {
  return value.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'task'
}

/**
 * 解析受控任务结果落盘目录：优先使用 Electron userData/task-results（自动遵守测试隔离数据目录），
 * 非 Electron 环境退回到系统临时目录。
 */
export function resolveTaskResultsDir(customDir?: string): string {
  if (customDir) return customDir
  try {
    // 动态 require 避免纯 Node / Vitest 环境加载 electron 失败
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    const userData = electron?.app?.getPath?.('userData')
    if (userData && typeof userData === 'string') {
      return path.join(userData, 'task-results')
    }
  } catch {
    // 非 Electron 环境降级到临时目录
  }
  return path.join(os.tmpdir(), 'sailfish-task-results')
}

/**
 * 超长结果头尾预览（头 1/3 + 尾 2/3）：兼顾开头主题与结尾结论，总长不超过 limit。
 */
export function formatHeadTailPreview(text: string, limit: number): string {
  if (text.length <= limit) return text
  if (limit <= 40) return text.slice(0, Math.max(0, limit))
  const placeholderGap = '\n\n……（中间省略 0000000 字）……\n\n'
  const bodyBudget = Math.max(20, limit - placeholderGap.length)
  const headBudget = Math.floor(bodyBudget / 3)
  const tailBudget = bodyBudget - headBudget

  let head = text.slice(0, headBudget)
  const headBreak = head.lastIndexOf('\n')
  if (headBreak > Math.floor(headBudget * 0.6)) head = head.slice(0, headBreak)

  let tail = text.slice(text.length - tailBudget)
  const tailBreak = tail.indexOf('\n')
  if (tailBreak >= 0 && tailBreak < Math.floor(tailBudget * 0.4)) tail = tail.slice(tailBreak + 1)

  const omitted = Math.max(1, text.length - head.length - tail.length)
  return `${head}\n\n……（中间省略 ${omitted} 字）……\n\n${tail}`
}

/** 任务确认请求事件载荷（Agent 基类挂钩传入；不含 resolve，可安全跨边界） */
export interface TaskNeedsConfirmationEvent {
  toolCallId: string
  toolName: string
  riskLevel: RiskLevel
  displayName?: string
  reasons?: string[]
  /** 工具参数预览（已截断） */
  argsPreview: string
  ledBy?: LedBy
}

/** 任务运行结束事件载荷 */
export interface TaskRunFinishedEvent {
  status: 'success' | 'failed' | 'aborted'
  /** 结果或错误原文 */
  summary: string
  ledBy?: LedBy
  /** status === 'aborted' 时记录中止来源（如 'user' 表示用户手动停止） */
  abortSource?: AbortSource
}

/** 任务这一轮向用户提问 */
export interface TaskAskingEvent {
  question: string
  options: string[]
  ledBy?: LedBy
}

/** 任务产出物精简条目（供回执与 inspect 展示） */
export interface SupervisedTaskArtifact {
  title: string
  filePath?: string
  url?: string
  renderer?: string
}

/** inspect 按段只读返回的最终答复片段 */
export interface SupervisedTaskResultSlice {
  content: string
  offset: number
  length: number
  totalChars: number
  hasMore: boolean
  nextOffset?: number
  filePath?: string
}

/** 任务摘要（manage_tasks list 的单项） */
export interface SupervisedTaskInfo {
  agentKey: string
  title: string
  terminalType: TerminalType
  isRunning: boolean
  phase?: string
  currentToolName?: string
  /** 只在看得到这场全部步骤时才有：列表从历史目录补进来的条目不打开正文，不报 */
  stepCount?: number
  /** 这场任务的结局：在眼前的和只在历史里的说一样的话。正在跑、等确认的，以及还没做过任何事的没有这个字段 */
  settled?: 'completed' | 'failed' | 'aborted'
  /** settled === 'aborted' 时记录中止来源 */
  abortSource?: AbortSource
  pendingConfirmation?: {
    toolCallId: string
    toolName: string
    riskLevel: RiskLevel
    displayName?: string
    argsPreview: string
  }
}

/** 任务列表的查询条件：都不给时列全部 */
export interface TaskListQuery {
  /** 第几页，从 1 开始 */
  page?: number
  /** 关键字，范围同历史搜索 */
  keyword?: string
  /** 按最后活跃那天筛（与侧栏分组一致），格式同历史搜索 */
  startDate?: string
  endDate?: string
}

/** 任务列表的一页（manage_tasks list 的返回） */
export interface TaskListPage {
  tasks: SupervisedTaskInfo[]
  /** 符合条件的任务总数 */
  total: number
  page: number
  pageCount: number
  pageSize: number
}

/** inspect 可选项 */
export interface InspectTaskOptions {
  maxSteps?: number
  includeResult?: boolean
  resultOffset?: number
  resultLimit?: number
}

/** 任务近况（manage_tasks inspect 的返回） */
export interface SupervisedTaskDetail extends SupervisedTaskInfo {
  stepCount: number
  /** 最近步骤的一行摘要（已截断），按时间升序 */
  recentSteps: string[]
  /** 任务产出物清单（最多前 10 条） */
  artifacts: SupervisedTaskArtifact[]
  /** 产出物总数 */
  artifactTotal: number
  /** includeResult=true 时附带的最终答复分段 */
  result?: SupervisedTaskResultSlice
}

export interface CreateTaskOptions {
  title: string
  /** 任务简报：目标、要求、上下文（作为任务的首条用户消息） */
  brief: string
  /** 用户显式声明「全自动」时为 true（free 模式，不再逐条确认） */
  fullAuto?: boolean
  /** 可选：本地工作目录（未传时兜底用户主目录） */
  cwd?: string
  /** 可选：要透传给任务的本地文件路径数组（文档 / 图片 / 其他文件） */
  attachments?: string[]
}

export interface InstructTaskOptions {
  /** 可选：随本次补充消息一并透传给任务的本地文件路径数组 */
  attachments?: string[]
}

export interface TaskSupervisorOptions {
  /** 测试或调用方可指定受控结果落盘目录 */
  resultsDir?: string
}

/**
 * TaskSupervisor 的宿主接口——由 AgentService 结构式满足。
 * 定义在此文件，避免 tools → AgentService 的循环依赖，也便于单测 mock。
 */
export interface TaskSupervisorHost {
  getAllAgentEntries(): Array<{ agentKey: string; agent: SailFish }>
  getAgent(agentKey: string): SailFish | undefined
  confirmToolCall(agentKey: string, toolCallId: string, approved: boolean): boolean
  abort(agentKey: string): boolean
  /** 往一场对话里说一句——与用户在界面上说话是同一个入口：在跑就补进去，否则开新一轮 */
  say(
    agentKey: string,
    message: string,
    context: AgentContext,
    opts: { surface: 'assistant' | 'terminal'; config?: Partial<AgentConfig>; ledBy?: AssignedBy }
  ): Promise<unknown>
  /** 把回执交给联络：它这一轮还开着就送进这一轮，否则另起一轮 */
  deliverCompanionReceipt(receipt: TaskReceiptText): void
  /** 欠回执的账被清掉、却没有回执送来时，叫醒联络在等的那一轮重新看一遍还要不要等 */
  wakeCompanionWait(): void
  getHistoryService(): HistoryService | undefined
  getConfigService(): ConfigService | undefined
  /** 创建任务实例，锁住交办标题，定下这场的审批方式，记下是谁派的 */
  prepareAssignedTask(agentId: string, title: string, approval: ApprovalMode, assignedBy: AssignedBy): void
  /** 这场对话是谁派的；没有 = 用户自己开的或还没记下 */
  assignedByOf(agentKey: string): AssignedBy | undefined
  /**
   * 丢掉联络派出的这场任务：不再落盘，正在跑的先停，记录从历史里删掉。
   * 返回要让界面关掉的会话号（含还没落盘、只在内存里的那场）。
   */
  forgetAssignedTask(agentKey: string): string[]
}

interface MaterializedTaskAttachments {
  attachments: AttachmentInfo[]
  documentContext?: string
  images?: string[]
  previewImages?: string[]
  /** 既未内联为图片也未解析为 documentContext 的本地文件路径 */
  extraFilePaths: string[]
}

export class TaskSupervisor {
  private host: TaskSupervisorHost
  private readonly customResultsDir?: string
  /** 还在防抖窗口里的完成事件（发回执时按本批数量动态均分预算） */
  private finishBuffer: PendingFinishedReceipt[] = []
  /** 超长最终答复的落盘记录：agentKey -> { path, length } */
  private readonly archivedResults = new Map<string, { path: string; length: number }>()
  /** 联络开头的那一轮还没交回执的任务 → 派出的时刻。联络那一轮据此决定要不要继续等 */
  private readonly owed = new Map<string, number>()
  private finishFlushTimer: NodeJS.Timeout | null = null
  /** 宿主整体全自动（命令行 --free）：交办的任务也不问 */
  private fullAutoAssigned = false
  /** 联络这一轮为一个任务最多等多久；0 = 不等 */
  private receiptWaitLimitMs = DEFAULT_RECEIPT_WAIT_MS

  constructor(host: TaskSupervisorHost, options: TaskSupervisorOptions = {}) {
    this.host = host
    this.customResultsDir = options.resultsDir
  }

  /** 按本批完成条数计算单条回执的内联字数上限 */
  static inlineReceiptLimit(batchCount: number): number {
    const share = Math.floor(RECEIPT_INLINE_BUDGET / Math.max(1, batchCount))
    return Math.min(RECEIPT_INLINE_MAX, Math.max(RECEIPT_INLINE_MIN, share))
  }

  setFullAutoForAssignedTasks(on: boolean): void {
    this.fullAutoAssigned = on
  }

  /** 联络这一轮为一个任务最多等多久（毫秒）。0 = 派完就收工，回执另起一轮送来 */
  setReceiptWaitLimit(ms: number): void {
    this.receiptWaitLimitMs = Math.max(0, ms)
  }

  // ==================== 查询 ====================

  /** 内存里的受管任务（待确认 > 运行中 > 空闲） */
  listLiveTasks(): SupervisedTaskInfo[] {
    const rank = (t: SupervisedTaskInfo) => t.pendingConfirmation ? 0 : t.isRunning ? 1 : 2
    const tasks: SupervisedTaskInfo[] = []
    for (const { agentKey, agent } of this.host.getAllAgentEntries()) {
      if (!isManagedTaskKey(agentKey) || agent.isSessionDiscarded?.()) continue
      try {
        tasks.push(this.buildTaskInfo(agentKey, agent))
      } catch (err) {
        // 单个任务状态异常（如正在 dispose）不拖垮整个列表
        log.warn(`枚举任务 ${agentKey} 失败，已跳过:`, err)
      }
    }
    return tasks.sort((a, b) => rank(a) - rank(b))
  }

  /**
   * 任务列表的一页：内存里的排最前（待确认 > 运行中 > 空闲），其余按最后活跃从历史补，
   * 同一任务只出现一次。给了关键字或日期时，只留历史搜索命中的那些。
   */
  async listTasks(query: TaskListQuery = {}): Promise<TaskListPage> {
    const live = this.listLiveTasks()
    const keyword = query.keyword?.trim()
    const filtering = !!(keyword || query.startDate || query.endDate)

    let summaries: AgentHistorySummary[] = []
    try {
      summaries = await this.searchHistory({ ...query, keyword }, filtering)
    } catch (err) {
      log.warn('从历史补任务列表失败:', err)
    }

    const liveByKey = new Map(live.map(t => [t.agentKey, t]))
    const hitKeys = new Set(summaries.map(s => s.agentKey))
    const head = filtering ? live.filter(t => hitKeys.has(t.agentKey)) : live
    const seen = new Set(liveByKey.keys())
    const rest: SupervisedTaskInfo[] = []
    for (const summary of summaries) {
      const agentKey = summary.agentKey
      if (!isManagedTaskKey(agentKey) || seen.has(agentKey)) continue
      seen.add(agentKey)
      rest.push({
        agentKey,
        title: this.titleFromHistory(summary.title, summary.userTask, agentKey),
        terminalType: summary.terminalType,
        isRunning: false,
        settled: summary.status,
        ...(summary.status === 'aborted' && summary.abortSource ? { abortSource: summary.abortSource } : {}),
      })
    }

    const all = [...head, ...rest]
    const pageCount = Math.max(1, Math.ceil(all.length / TASK_PAGE_SIZE))
    const page = Number.isFinite(query.page) ? Math.max(1, Math.floor(query.page!)) : 1
    return {
      tasks: all.slice((page - 1) * TASK_PAGE_SIZE, page * TASK_PAGE_SIZE),
      total: all.length,
      page,
      pageCount,
      pageSize: TASK_PAGE_SIZE,
    }
  }

  /**
   * 单个任务近况：内存里有就看内存；没有则从历史读最近步骤摘要与产出物。
   * includeResult=true 时按 resultOffset / resultLimit 分段返回最终答复（不暴露中间对话与工具流水账）。
   */
  inspectTask(agentKey: string, optsOrMaxSteps: number | InspectTaskOptions = 8): SupervisedTaskDetail | undefined {
    if (!isManagedTaskKey(agentKey)) return undefined
    const opts: InspectTaskOptions = typeof optsOrMaxSteps === 'number'
      ? { maxSteps: optsOrMaxSteps }
      : optsOrMaxSteps
    const maxSteps = Math.max(1, opts.maxSteps ?? 8)

    const agent = this.host.getAgent(agentKey)
    if (agent) {
      // 连正在跑的这一轮一起看；步数和明细出自同一份，对得上
      const steps = agent.getLiveStepsSnapshot()
      const recentSteps = steps.slice(-maxSteps).map(s => this.summarizeStep(s))
      const allArtifacts = this.extractArtifactsFromSteps(steps)
      const detail: SupervisedTaskDetail = {
        ...this.buildTaskInfo(agentKey, agent),
        stepCount: steps.length,
        recentSteps,
        artifacts: allArtifacts.slice(0, MAX_LISTED_ARTIFACTS),
        artifactTotal: allArtifacts.length,
      }
      if (opts.includeResult) {
        detail.result = this.sliceTaskResult(agentKey, this.extractLiveFinalResult(steps), opts)
      }
      return detail
    }
    try {
      return this.inspectSettledTask(agentKey, maxSteps, opts)
    } catch (err) {
      log.warn(`从历史查看任务 ${agentKey} 失败:`, err)
      return undefined
    }
  }

  // ==================== 操作 ====================

  /** 传达用户对危险确认的批准/拒绝（转述制：本方法只传达，不生成决定） */
  confirmTask(agentKey: string, toolCallId: string, approved: boolean): { ok: boolean; reason?: string; title?: string } {
    if (!isManagedTaskKey(agentKey)) return { ok: false, reason: 'task_not_found' }
    const agent = this.host.getAgent(agentKey)
    if (!agent) {
      const title = this.settledTitle(agentKey)
      return title ? { ok: false, reason: 'settled', title } : { ok: false, reason: 'task_not_found' }
    }
    const title = this.resolveTaskTitle(agentKey)
    const delivered = this.host.confirmToolCall(agentKey, toolCallId, approved)
    return delivered ? { ok: true, title } : { ok: false, reason: 'confirmation_stale', title }
  }

  /** 停止执行中的任务（不关 tab、不销毁会话；abort 幂等） */
  stopTask(agentKey: string): { ok: boolean; reason?: string; title?: string } {
    if (!isManagedTaskKey(agentKey)) return { ok: false, reason: 'task_not_found' }
    const agent = this.host.getAgent(agentKey)
    if (!agent) {
      const title = this.settledTitle(agentKey)
      return title ? { ok: false, reason: 'settled', title } : { ok: false, reason: 'task_not_found' }
    }
    const title = this.resolveTaskTitle(agentKey)
    const stopped = this.host.abort(agentKey)
    return stopped ? { ok: true, title } : { ok: false, reason: 'not_running', title }
  }

  /**
   * 删掉联络自己派出的一场任务。用户自己开的、以及没记出身的，删不掉。
   * 正在做的先停掉，记录从列表和历史里消失。
   */
  deleteTask(agentKey: string): { ok: boolean; reason?: 'task_not_found' | 'not_owned'; title?: string } {
    if (!isManagedTaskKey(agentKey)) return { ok: false, reason: 'task_not_found' }
    const agent = this.host.getAgent(agentKey)
    const record = agent ? undefined : this.historyRecord(agentKey)
    if (!agent && !record) return { ok: false, reason: 'task_not_found' }

    const assignedBy = agent ? this.host.assignedByOf(agentKey) : record?.assignedBy
    const title = agent
      ? this.resolveTaskTitle(agentKey)
      : this.titleFromHistory(record?.title, record?.userTask, agentKey)
    if (assignedBy !== 'companion') return { ok: false, reason: 'not_owned', title }

    this.owed.delete(agentKey)
    this.archivedResults.delete(agentKey)
    this.finishBuffer = this.finishBuffer.filter(entry => entry.agentKey !== agentKey)
    if (this.finishBuffer.length === 0 && this.finishFlushTimer) {
      clearTimeout(this.finishFlushTimer)
      this.finishFlushTimer = null
    }
    this.host.forgetAssignedTask(agentKey)
    log.info(`联络删除自己派出的任务: ${agentKey}`)
    return { ok: true, title }
  }

  /**
   * 往一场已经存在的任务里再交代一句。
   * 还在跑：当场送进去。已经停了，或只剩历史：仍是原来那场，接着做。
   * 远程终端窗口已经不在时送不进去。
   */
  async instructTask(
    agentKey: string,
    message: string,
    opts?: InstructTaskOptions
  ): Promise<{
    ok: boolean
    reason?: 'task_not_found' | 'terminal_closed'
    title?: string
    delivered?: 'now' | 'next'
  }> {
    const text = message.trim()
    if (!text || !isManagedTaskKey(agentKey)) return { ok: false, reason: 'task_not_found' }

    const agent = this.host.getAgent(agentKey)
    const record = this.historyRecord(agentKey)
    if (!agent && !record) return { ok: false, reason: 'task_not_found' }

    const title = agent
      ? this.resolveTaskTitle(agentKey)
      : this.titleFromHistory(record?.title, record?.userTask ?? '', agentKey)
    const terminalType = agent?.getTerminalType() || record?.terminalType || 'assistant'
    if (!agent && terminalType === 'ssh') {
      return { ok: false, reason: 'terminal_closed', title }
    }

    const materialized = opts?.attachments?.length
      ? await this.materializeTaskAttachments(opts.attachments)
      : undefined

    // 只用来回报「当场听见 / 下一轮」，补话还是开新一轮由那场对话自己决定
    const status = agent?.getRunStatus()
    const running = !!status?.isRunning
    const delivered = running ? 'now' : 'next'
    // 在跑的那一轮若是用户开的头，补一句不改它的归属，也就不欠联络回执
    const wasOwed = this.owed.has(agentKey)
    if (!running || status?.ledBy === 'companion') this.owed.set(agentKey, Date.now())
    const sessionId = agent?.getSessionId() || record?.id
    const context: AgentContext = {
      ...this.contextWithoutWindow(terminalType),
      ...(sessionId ? { sessionId } : {}),
      ...(record?.timestamp ? { sessionStartTime: record.timestamp } : {}),
      ...(record?.sshHost ? { sshHost: record.sshHost } : {}),
      ...this.attachmentContextFields(materialized),
    }
    const finalMessage = this.appendExtraFileNote(text, materialized?.extraFilePaths)
    this.host.say(agentKey, finalMessage, context, {
      surface: terminalType === 'assistant' ? 'assistant' : 'terminal',
      config: agent ? undefined : this.runConfig(),
      ledBy: 'companion',
    }).catch(err => {
      if (!wasOwed) {
        this.owed.delete(agentKey)
        this.wakeCompanionWait()
      }
      log.error(`再交代失败 (${agentKey}):`, err)
    })
    return { ok: true, title, delivered }
  }

  /**
   * 创建任务（一期仅无终端助手形态）：新开一场助手对话，把简报作为第一句说进去。
   * 和用户在界面上新开一场是同一个入口；打开着的界面会把这场认领到侧栏。
   */
  async createTask(opts: CreateTaskOptions): Promise<{ agentKey: string; fullAuto: boolean; cwd?: string }> {
    const resolvedCwd = opts.cwd?.trim() ? this.validateCwd(opts.cwd.trim()) : undefined
    const materialized = opts.attachments?.length
      ? await this.materializeTaskAttachments(opts.attachments)
      : undefined

    const agentId = `assistant-${uuidv4()}`
    const fullAuto = opts.fullAuto === true || this.fullAutoAssigned
    // 等于用户在那场里选：没说全自动就是替我审批；只管这一场，不改起步值
    this.host.prepareAssignedTask(agentId, opts.title, fullAuto ? 'free' : 'autoReview', 'companion')
    this.owed.set(agentId, Date.now())

    const context: AgentContext = {
      ...this.contextWithoutWindow('assistant'),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...this.attachmentContextFields(materialized),
    }
    const finalBrief = this.appendExtraFileNote(opts.brief, materialized?.extraFilePaths)
    this.host.say(agentId, finalBrief, context, {
      surface: 'assistant',
      config: this.runConfig(),
      ledBy: 'companion',
    }).catch(err => {
      this.owed.delete(agentId)
      this.wakeCompanionWait()
      log.error(`任务执行失败 (${agentId}):`, err)
    })
    return { agentKey: agentId, fullAuto, ...(resolvedCwd ? { cwd: resolvedCwd } : {}) }
  }

  /**
   * 联络开头的这场任务，回执还没交给联络。联络那一轮据此决定要不要继续等。
   * 三种情形不再算欠：回执已经交出去、等了超过上限、头一阵之后既没在跑也没有排着的完成事件
   * （比如重启过，或开跑失败）。
   */
  isOwed(agentKey: string): boolean {
    const since = this.owed.get(agentKey)
    if (since === undefined) return false
    const age = Date.now() - since
    if (age >= this.receiptWaitLimitMs) {
      this.owed.delete(agentKey)
      return false
    }
    if (age >= OWED_START_GRACE_MS && !this.finishBuffer.some(e => e.agentKey === agentKey)) {
      let running = false
      try {
        running = !!this.host.getAgent(agentKey)?.getRunStatus()?.isRunning
      } catch {
        // 状态读不出来按没在跑算：宁可少等，不能卡死联络这一轮
      }
      if (!running) {
        this.owed.delete(agentKey)
        return false
      }
    }
    return true
  }

  // ==================== 回执（Agent 基类挂钩调用） ====================

  /**
   * 任务的危险确认请求。联络开头的那一轮：连同防抖窗口里攒着的完成事件，立刻交给联络转述。
   * 回执里带全部 ID，用户答复后联络凭此调 manage_tasks confirm。
   */
  handleNeedsConfirmation(agentKey: string | undefined, event: TaskNeedsConfirmationEvent): void {
    try {
      if (!isManagedTaskKey(agentKey) || event.ledBy !== 'companion') return
      const title = this.resolveTaskTitle(agentKey)
      const risk = t(`taskmgr.risk.${event.riskLevel}`)
      this.deliverNow({
        line: t('taskmgr.receipt.confirm_line', {
          title,
          taskId: agentKey,
          tool: `${event.toolName}${event.displayName ? `（${event.displayName}）` : ''}`,
          risk,
          args: event.argsPreview,
          toolCallId: event.toolCallId,
        }),
        display: t('taskmgr.receipt.display.confirm', {
          title,
          action: event.displayName || event.toolName,
          risk,
          args: this.truncate(event.argsPreview, RECEIPT_DISPLAY_ARGS_MAX),
        }),
        event: this.receiptEvent(agentKey, title, 'confirm'),
      })
    } catch (err) {
      log.warn('handleNeedsConfirmation 失败:', err)
    }
  }

  /** 任务向用户提问。联络开头的那一轮：立刻交给联络转述，用户的答复由联络经 instruct 送回 */
  handleAsking(agentKey: string | undefined, event: TaskAskingEvent): void {
    try {
      if (!isManagedTaskKey(agentKey) || event.ledBy !== 'companion') return
      const options = event.options.length > 0
        ? t('taskmgr.receipt.ask_options', { options: event.options.join(' / ') })
        : ''
      const title = this.resolveTaskTitle(agentKey)
      const normalizedQuestion = event.question.replace(/\s+/g, ' ').trim()
      const lineQuestion = this.truncate(normalizedQuestion, RECEIPT_INLINE_MAX)
      const displayQuestion = this.truncate(normalizedQuestion, RECEIPT_DISPLAY_SUMMARY_MAX)
      this.deliverNow({
        line: t('taskmgr.receipt.ask_line', { title, taskId: agentKey, question: lineQuestion }) + options,
        display: t('taskmgr.receipt.display.ask', { title, question: displayQuestion }) + options,
        event: this.receiptEvent(agentKey, title, 'asking'),
      })
    } catch (err) {
      log.warn('handleAsking 失败:', err)
    }
  }

  /**
   * 立即冲刷防抖窗口里的完成事件。供进程退出前调用（CLI 跑完即退，挂起的防抖会丢回执）；
   * 桌面常驻进程无需调用。
   *
   * 收尾竞态：任务 finalize 先置 isRunning=false、末尾才发完成事件，调用方观察到
   * 「全部空闲」时事件可能还在路上。因此冲刷后让出事件循环再复查一次，兜底晚到事件。
   */
  async flushPendingEvents(): Promise<void> {
    for (let round = 0; round < 2; round++) {
      this.flushFinishEvents()
      if (round === 0) await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  /** 任务完成 / 失败 / 被停。联络开头的那一轮：防抖合并后交给联络 */
  handleRunFinished(agentKey: string | undefined, event: TaskRunFinishedEvent): void {
    try {
      if (!isManagedTaskKey(agentKey) || event.ledBy !== 'companion') return
      const statusText = {
        success: t('taskmgr.status_completed'),
        failed: t('taskmgr.status_failed'),
        aborted: event.abortSource === 'user'
          ? t('taskmgr.status_aborted_by_user')
          : t('taskmgr.status_aborted'),
      } as const
      const title = this.resolveTaskTitle(agentKey)
      const { artifacts, artifactTotal } = this.collectArtifacts(agentKey)
      const { stepCount, lastSteps } = event.status === 'success'
        ? { stepCount: undefined, lastSteps: [] }
        : this.collectFailureProgress(agentKey)

      this.finishBuffer.push({
        agentKey,
        title,
        statusCode: event.status,
        statusLabel: statusText[event.status],
        ...(event.status === 'aborted' && event.abortSource ? { abortSource: event.abortSource } : {}),
        rawSummary: event.summary.trim(),
        artifacts,
        artifactTotal,
        stepCount,
        lastSteps,
      })
      if (this.finishFlushTimer) clearTimeout(this.finishFlushTimer)
      this.finishFlushTimer = setTimeout(() => this.flushFinishEvents(), FINISH_DEBOUNCE_MS)
      // 不拖住进程退出（CLI / 应用退出时挂起的防抖不应阻塞）
      this.finishFlushTimer.unref?.()
    } catch (err) {
      log.warn('handleRunFinished 失败:', err)
    }
  }

  // ==================== 内部 ====================

  private flushFinishEvents(): void {
    if (this.finishFlushTimer) {
      clearTimeout(this.finishFlushTimer)
      this.finishFlushTimer = null
    }
    if (this.finishBuffer.length === 0) return
    this.deliverReceipt(this.finishBuffer.splice(0), [])
  }

  /** 要用户拿主意的事不等防抖；攒着的完成事件一并带上，免得联络为它们再起一轮 */
  private deliverNow(entry: ReceiptLine): void {
    if (this.finishFlushTimer) {
      clearTimeout(this.finishFlushTimer)
      this.finishFlushTimer = null
    }
    this.deliverReceipt(this.finishBuffer.splice(0), [entry])
  }

  /**
   * 交出去之后，那几场任务就不再欠回执（提问 / 确认事件不销账：任务还没做完）。
   * 没投出去时账照样销（回执丢了，继续等也等不来），并叫醒联络在等的那一轮，免得它空等到下一个检查点。
   */
  private deliverReceipt(finished: PendingFinishedReceipt[], extra: ReceiptLine[]): void {
    const perItemBudget = TaskSupervisor.inlineReceiptLimit(finished.length)
    const renderedFinished = finished.map(item => this.renderFinishedReceipt(item, perItemBudget))
    const entries = [...renderedFinished, ...extra]
    let delivered = false
    try {
      this.host.deliverCompanionReceipt({
        body: [t('taskmgr.receipt.header'), ...entries.map(e => e.line)].join('\n'),
        footerWhenPresent: t('taskmgr.receipt.footer_present'),
        footerWhenAway: t('taskmgr.receipt.footer_away'),
        footerBesideMessages: t('taskmgr.receipt.footer_beside_messages'),
        display: entries.map(e => e.display).join('\n'),
        events: entries.map(e => e.event),
      })
      delivered = true
    } catch (err) {
      log.warn('任务回执投递失败:', err)
    }
    for (const item of finished) this.owed.delete(item.agentKey)
    if (!delivered) this.wakeCompanionWait()
  }

  /** 渲染单条任务结束回执：超过本条预算时落盘并给头尾预览，附带产出物清单与失败/被停进展摘要 */
  private renderFinishedReceipt(item: PendingFinishedReceipt, inlineBudget: number): ReceiptLine {
    const raw = item.rawSummary
    const omitRedundantAbortSummary = item.statusCode === 'aborted' && (
      !raw
      || raw === t('error.operation_aborted')
      || raw === t('error.operation_aborted_by_user')
    )
    let lineSummary: string
    if (omitRedundantAbortSummary) {
      this.archivedResults.delete(item.agentKey)
      lineSummary = ''
    } else if (!raw) {
      this.archivedResults.delete(item.agentKey)
      lineSummary = t('taskmgr.receipt.no_output')
    } else if (raw.length <= inlineBudget) {
      this.archivedResults.delete(item.agentKey)
      lineSummary = raw
    } else {
      const archivedPath = this.archiveTaskResult(item.agentKey, raw)
      const preview = formatHeadTailPreview(raw, inlineBudget)
      const notice = archivedPath
        ? t('taskmgr.receipt.truncated_archived', { total: raw.length, path: archivedPath, taskId: item.agentKey })
        : t('taskmgr.receipt.truncated_no_file', { total: raw.length, taskId: item.agentKey })
      lineSummary = `${notice}\n${preview}`
    }

    const lineParts: string[] = [
      omitRedundantAbortSummary
        ? t('taskmgr.receipt.finish_line_no_summary', {
            title: item.title,
            taskId: item.agentKey,
            status: item.statusLabel,
          })
        : t('taskmgr.receipt.finish_line', {
            title: item.title,
            taskId: item.agentKey,
            status: item.statusLabel,
            summary: lineSummary,
          }),
    ]

    if (item.statusCode !== 'success' && item.stepCount !== undefined) {
      if (item.lastSteps.length > 0) {
        lineParts.push(t('taskmgr.receipt.failure_steps', { steps: item.stepCount }))
        for (const stepLine of item.lastSteps) {
          lineParts.push(`    ${stepLine}`)
        }
      } else {
        lineParts.push(t('taskmgr.receipt.failure_step_count', { steps: item.stepCount }))
      }
    }

    if (item.artifacts.length > 0) {
      lineParts.push(t('taskmgr.receipt.artifacts_header', { total: item.artifactTotal }))
      for (const art of item.artifacts) {
        lineParts.push(`    - ${this.formatArtifactItem(art)}`)
      }
      if (item.artifactTotal > item.artifacts.length) {
        lineParts.push(t('taskmgr.receipt.artifacts_more', { rest: item.artifactTotal - item.artifacts.length }))
      }
    }

    const compactDisplaySummary = raw
      ? this.truncate(raw.replace(/\s+/g, ' ').trim(), RECEIPT_DISPLAY_SUMMARY_MAX)
      : t('taskmgr.receipt.no_output')

    return {
      line: lineParts.join('\n'),
      display: omitRedundantAbortSummary
        ? t('taskmgr.receipt.display.finish_no_summary', {
            title: item.title,
            status: item.statusLabel,
          })
        : t('taskmgr.receipt.display.finish', {
            title: item.title,
            status: item.statusLabel,
            summary: compactDisplaySummary,
          }),
      event: this.receiptEvent(
        item.agentKey,
        item.title,
        item.statusCode === 'success' ? 'completed' : item.statusCode,
        item.statusCode === 'aborted' ? item.abortSource : undefined
      ),
    }
  }

  private receiptEvent(
    agentKey: string,
    title: string,
    status: TaskReceiptEvent['status'],
    abortSource?: AbortSource
  ): TaskReceiptEvent {
    const sessionId = this.host.getAgent(agentKey)?.getSessionId()
    return {
      taskId: agentKey,
      ...(sessionId ? { sessionId } : {}),
      title,
      status,
      ...(status === 'aborted' && abortSource ? { abortSource } : {}),
    }
  }

  /** 将超长任务最终答复落盘到受控目录（userData/task-results） */
  private archiveTaskResult(agentKey: string, content: string): string | undefined {
    const dir = resolveTaskResultsDir(this.customResultsDir)
    const filePath = path.join(dir, `${safeFilePart(agentKey)}.md`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(filePath, content, 'utf-8')
      this.archivedResults.set(agentKey, { path: filePath, length: content.length })
      return filePath
    } catch (err) {
      log.warn(`任务结果落盘失败 (${filePath}):`, err)
      return undefined
    }
  }

  /** 尝试读取历史或兜底落盘文件 */
  private readArchivedResultFallback(agentKey: string): { text: string; filePath: string } | undefined {
    const known = this.archivedResults.get(agentKey)?.path
    const candidate = known ?? path.join(resolveTaskResultsDir(this.customResultsDir), `${safeFilePart(agentKey)}.md`)
    try {
      if (!fs.existsSync(candidate)) return undefined
      const stat = fs.statSync(candidate)
      if (!stat.isFile()) return undefined
      return { text: fs.readFileSync(candidate, 'utf-8'), filePath: candidate }
    } catch {
      return undefined
    }
  }

  /** 校验 create 传入的本地工作目录 */
  private validateCwd(rawCwd: string): string {
    const resolved = path.resolve(expandHomeDir(rawCwd))
    let stat: fs.Stats
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw new Error(t('taskmgr.invalid_cwd_missing', { cwd: rawCwd }))
    }
    if (!stat.isDirectory()) {
      throw new Error(t('taskmgr.invalid_cwd_not_dir', { cwd: rawCwd }))
    }
    return resolved
  }

  /**
   * 物化联络转交给任务的本地文件/图片路径，复用 AgentService.say 的 attachments / documentContext / images 通道。
   */
  private async materializeTaskAttachments(paths: string[]): Promise<MaterializedTaskAttachments> {
    const attachments: AttachmentInfo[] = []
    const docs: ParsedDocument[] = []
    const images: string[] = []
    const extraFilePaths: string[] = []
    const seen = new Set<string>()

    for (const raw of paths) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      const resolved = path.resolve(expandHomeDir(trimmed))
      if (seen.has(resolved)) continue
      seen.add(resolved)

      let stat: fs.Stats
      try {
        stat = fs.statSync(resolved)
      } catch {
        throw new Error(t('taskmgr.attachment_missing', { filePath: raw }))
      }
      if (!stat.isFile()) {
        throw new Error(t('taskmgr.attachment_not_file', { filePath: raw }))
      }

      const filename = path.basename(resolved)
      const ext = path.extname(filename).toLowerCase()
      const imageMime = IMAGE_MIME_BY_EXT.get(ext)
      if (imageMime) {
        const pathOnly = stat.size > TASK_ATTACHMENT_IMAGE_MAX_BYTES || images.length >= TASK_ATTACHMENT_IMAGE_MAX_COUNT
        attachments.push({
          filename,
          filePath: resolved,
          fileSize: stat.size,
          fileType: ext.slice(1),
          ...(pathOnly ? { imagePathOnly: true } : {}),
        })
        if (!pathOnly) {
          const bytes = await fs.promises.readFile(resolved)
          images.push(`data:${imageMime};base64,${bytes.toString('base64')}`)
        }
        continue
      }

      if (PARSEABLE_DOC_EXTS.has(ext)) {
        try {
          const parser = getDocumentParserService()
          const parsed = await parser.parseDocument({ name: filename, path: resolved, size: stat.size })
          docs.push(parsed)
          attachments.push({
            filename: parsed.filename || filename,
            filePath: resolved,
            fileSize: stat.size,
            fileType: parsed.fileType,
            ...(parsed.pageCount ? { totalPages: parsed.pageCount } : {}),
          })
          continue
        } catch (err) {
          log.warn(`解析任务附件文档失败 (${resolved})，降级为路径透传:`, err)
        }
      }

      attachments.push({
        filename,
        filePath: resolved,
        fileSize: stat.size,
        fileType: ext ? ext.slice(1) : 'file',
      })
      extraFilePaths.push(resolved)
    }

    const documentContext = docs.length > 0
      ? getDocumentParserService().formatAsContext(docs)
      : undefined

    return {
      attachments,
      documentContext: documentContext || undefined,
      images: images.length > 0 ? images : undefined,
      previewImages: images.length > 0 ? [...images] : undefined,
      extraFilePaths,
    }
  }

  private attachmentContextFields(materialized?: MaterializedTaskAttachments): Partial<AgentContext> {
    if (!materialized) return {}
    return {
      ...(materialized.attachments.length > 0 ? { attachments: materialized.attachments } : {}),
      ...(materialized.documentContext ? { documentContext: materialized.documentContext } : {}),
      ...(materialized.images?.length ? { images: materialized.images } : {}),
      ...(materialized.previewImages?.length ? { previewImages: materialized.previewImages } : {}),
    }
  }

  private appendExtraFileNote(message: string, extraFilePaths?: string[]): string {
    if (!extraFilePaths?.length) return message
    const list = extraFilePaths.map(p => `- ${p}`).join('\n')
    return `${message}\n\n附带文件：\n${list}`
  }

  /** 叫醒联络在等的那一轮；宿主出错不连累清账 */
  private wakeCompanionWait(): void {
    try {
      this.host.wakeCompanionWait()
    } catch (err) {
      log.warn('叫醒联络失败:', err)
    }
  }

  /** 历史里的任务会话摘要，按最后活跃从新到旧（同一任务可能有多条，由调用方去重） */
  private async searchHistory(query: TaskListQuery, filtering: boolean): Promise<AgentHistorySummary[]> {
    const history = this.host.getHistoryService()
    if (!history) return []
    if (!filtering) return history.listAgentHistorySummaries(true)
    return history.searchAgentHistorySummaries({
      keyword: query.keyword,
      startDate: query.startDate,
      endDate: query.endDate,
      dateBy: 'lastActive',
      filter: r => isManagedTaskKey(r.agentKey),
    })
  }

  private inspectSettledTask(
    agentKey: string,
    maxSteps: number,
    opts: InspectTaskOptions
  ): SupervisedTaskDetail | undefined {
    const record = this.host.getHistoryService()?.getLatestRecordByAgentKey(agentKey)
    if (!record || record.agentKey !== agentKey || !isManagedTaskKey(record.agentKey)) return undefined
    const steps = record.steps ?? []
    const allArtifacts = this.extractArtifactsFromRecord(record.artifacts, steps)
    const detail: SupervisedTaskDetail = {
      agentKey,
      title: this.titleFromHistory(record.title, record.userTask, agentKey),
      terminalType: record.terminalType,
      isRunning: false,
      stepCount: steps.length,
      settled: record.status,
      ...(record.status === 'aborted' && record.abortSource ? { abortSource: record.abortSource } : {}),
      recentSteps: steps.slice(-maxSteps).map(s => this.summarizeStep(s)),
      artifacts: allArtifacts.slice(0, MAX_LISTED_ARTIFACTS),
      artifactTotal: allArtifacts.length,
    }
    if (opts.includeResult) {
      const fromRecord = record.finalResult?.trim() || this.extractLiveFinalResult(steps)
      detail.result = this.sliceTaskResult(agentKey, fromRecord, opts)
    }
    return detail
  }

  /** 从步骤快照提取最后一条最终答复（兜底最后一条错误） */
  private extractLiveFinalResult(
    steps: ReadonlyArray<{ type: string; content?: string }>
  ): string | undefined {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].type === 'final_result' && steps[i].content?.trim()) {
        return steps[i].content!.trim()
      }
    }
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].type === 'error' && steps[i].content?.trim()) {
        return steps[i].content!.trim()
      }
    }
    return undefined
  }

  /** 按字符偏移与长度切片返回最终答复，优先用内存/历史完整正文，缺失时兜底读落盘文件 */
  private sliceTaskResult(
    agentKey: string,
    primaryText: string | undefined,
    opts: InspectTaskOptions
  ): SupervisedTaskResultSlice {
    let fullText = primaryText
    let filePath: string | undefined

    const knownArchived = this.archivedResults.get(agentKey)
    if (fullText !== undefined) {
      if (knownArchived && knownArchived.length === fullText.length && fs.existsSync(knownArchived.path)) {
        filePath = knownArchived.path
      }
    } else {
      const fallback = this.readArchivedResultFallback(agentKey)
      if (fallback) {
        fullText = fallback.text
        filePath = fallback.filePath
      }
    }

    const text = fullText ?? ''
    const totalChars = text.length
    const rawOffset = Number(opts.resultOffset)
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), totalChars) : 0
    const rawLimit = Number(opts.resultLimit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), INSPECT_RESULT_MAX_LIMIT)
      : INSPECT_RESULT_DEFAULT_LIMIT

    const content = text.slice(offset, offset + limit)
    const nextPos = offset + content.length
    const hasMore = nextPos < totalChars

    return {
      content,
      offset,
      length: content.length,
      totalChars,
      hasMore,
      ...(hasMore ? { nextOffset: nextPos } : {}),
      ...(filePath ? { filePath } : {}),
    }
  }

  /** 从内存或历史收集任务产出物（最多返回前 10 条及总数） */
  private collectArtifacts(agentKey: string): { artifacts: SupervisedTaskArtifact[]; artifactTotal: number } {
    const agent = this.host.getAgent(agentKey)
    if (agent) {
      const all = this.extractArtifactsFromSteps(agent.getLiveStepsSnapshot())
      return { artifacts: all.slice(0, MAX_LISTED_ARTIFACTS), artifactTotal: all.length }
    }
    const record = this.historyRecord(agentKey)
    if (!record) return { artifacts: [], artifactTotal: 0 }
    const all = this.extractArtifactsFromRecord(record.artifacts, record.steps ?? [])
    return { artifacts: all.slice(0, MAX_LISTED_ARTIFACTS), artifactTotal: all.length }
  }

  private extractArtifactsFromRecord(
    artifacts: CanvasArtifact[] | undefined,
    steps: ReadonlyArray<{ canvasData?: CanvasData }>
  ): SupervisedTaskArtifact[] {
    if (artifacts && artifacts.length > 0) {
      return artifacts.map(a => ({
        title: a.title || (a.filePath ? path.basename(a.filePath) : a.url || '未命名产出物'),
        ...(a.filePath ? { filePath: a.filePath } : {}),
        ...(a.url ? { url: a.url } : {}),
        ...(a.renderer ? { renderer: a.renderer } : {}),
      }))
    }
    return this.extractArtifactsFromSteps(steps)
  }

  private extractArtifactsFromSteps(
    steps: ReadonlyArray<{ canvasData?: CanvasData }>
  ): SupervisedTaskArtifact[] {
    const byId = new Map<string, SupervisedTaskArtifact>()
    for (const step of steps) {
      const cd = step.canvasData
      if (!cd) continue
      const id = resolveCanvasArtifactId(cd)
      if (cd.action === 'close') {
        byId.delete(id)
        continue
      }
      const prev = byId.get(id)
      const filePath = cd.filePath ?? prev?.filePath
      const url = cd.url ?? prev?.url
      const title = cd.title?.trim() || prev?.title || (filePath ? path.basename(filePath) : url || '未命名产出物')
      byId.set(id, {
        title,
        ...(filePath ? { filePath } : {}),
        ...(url ? { url } : {}),
        renderer: cd.renderer ?? prev?.renderer,
      })
    }
    return Array.from(byId.values())
  }

  private formatArtifactItem(art: SupervisedTaskArtifact): string {
    const loc = art.filePath || art.url
    return loc ? `${art.title}（${loc}）` : art.title
  }

  /** 失败 / 被停时采集总步数与最后 1–2 条实质执行步骤 */
  private collectFailureProgress(agentKey: string): { stepCount?: number; lastSteps: string[] } {
    const agent = this.host.getAgent(agentKey)
    const steps = agent
      ? agent.getLiveStepsSnapshot()
      : this.historyRecord(agentKey)?.steps
    if (!steps) return { stepCount: undefined, lastSteps: [] }
    const substantive = steps.filter(s =>
      s.type !== 'user_task' && s.type !== 'final_result' && s.type !== 'error'
    )
    const lastSteps = substantive
      .slice(-FAILURE_LAST_STEPS_MAX)
      .map(s => this.summarizeStep(s))
    return { stepCount: steps.length, lastSteps }
  }

  private settledTitle(agentKey: string): string | undefined {
    const record = this.host.getHistoryService()?.getLatestRecordByAgentKey(agentKey)
    if (!record || record.agentKey !== agentKey) return undefined
    return this.titleFromHistory(record.title, record.userTask, agentKey)
  }

  private titleFromHistory(title: string | undefined, userTask: string | undefined, agentKey: string): string {
    const custom = title?.trim()
    if (custom) return custom
    const brief = (userTask ?? '').replace(/\s+/g, ' ').trim()
    if (brief) return this.truncate(brief, 60)
    return agentKey.length > 16 ? `${agentKey.slice(0, 16)}…` : agentKey
  }

  private buildTaskInfo(agentKey: string, agent: SailFish): SupervisedTaskInfo & { stepCount: number } {
    const status = agent.getRunStatus()
    const pending = agent.getPendingConfirmationInfo()
    const isRunning = status?.isRunning ?? false
    const settled = isRunning || pending ? undefined : agent.getOutcome()
    const abortSource = settled === 'aborted' ? agent.getAbortSource?.() : undefined
    return {
      agentKey,
      title: this.resolveTaskTitle(agentKey),
      terminalType: agent.getTerminalType() ?? 'assistant',
      isRunning,
      phase: status?.phase,
      currentToolName: status?.currentToolName,
      stepCount: status?.stepCount ?? 0,
      ...(settled ? { settled } : {}),
      ...(abortSource ? { abortSource } : {}),
      pendingConfirmation: pending
        ? {
            toolCallId: pending.toolCallId,
            toolName: pending.toolName,
            riskLevel: pending.riskLevel,
            displayName: pending.displayName,
            argsPreview: pending.argsPreview,
          }
        : undefined,
    }
  }

  /** 展示标题：自定义标题 → 首条用户任务（截断）→ agentKey 前缀兜底 */
  private resolveTaskTitle(agentKey: string): string {
    return this.titleOf(agentKey) ?? (agentKey.length > 16 ? `${agentKey.slice(0, 16)}…` : agentKey)
  }

  /** 某场对话叫什么；没起过标题也还没说过话时没有 */
  titleOf(agentKey: string): string | undefined {
    const agent = this.host.getAgent(agentKey)
    const custom = agent?.getConversationTitle()
    if (custom) return custom
    const firstTask = agent?.getLiveStepsSnapshot().find(s => s.type === 'user_task')?.content
    return firstTask ? this.truncate(firstTask.replace(/\s+/g, ' ').trim(), 60) : undefined
  }

  private summarizeStep(step: { timestamp: number; type: string; toolName?: string; content?: string }): string {
    const time = new Date(step.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
    const namePart = step.toolName ? ` ${step.toolName}` : ''
    const content = this.truncate((step.content || '').replace(/\s+/g, ' ').trim(), 160)
    return `[${time}] ${step.type}${namePart}: ${content}`
  }

  private truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text
  }

  /** 不是从哪扇窗里说的：只知道本机环境，目录由那场对话开跑时自己定 */
  private contextWithoutWindow(terminalType: TerminalType): AgentContext {
    return {
      terminalOutput: [],
      systemInfo: { os: getLocalOS(), shell: getDefaultShell() },
      terminalType,
      remoteChannel: 'desktop',
    }
  }

  /** 新开一轮时的运行设置。审批方式不在这里：它是那场对话自己的 */
  private runConfig(): Partial<AgentConfig> {
    return {
      enabled: true,
      maxSteps: 0,
      commandTimeout: 30000,
      autoExecuteSafe: true,
      autoExecuteModerate: true,
      debugMode: this.host.getConfigService()?.getAgentDebugMode() ?? false,
    }
  }

  private historyRecord(agentKey: string) {
    const record = this.host.getHistoryService()?.getLatestRecordByAgentKey(agentKey)
    if (!record || record.agentKey !== agentKey || !isManagedTaskKey(record.agentKey)) return undefined
    return record
  }
}
