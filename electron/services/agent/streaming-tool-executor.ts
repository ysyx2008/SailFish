/**
 * 流式工具并行执行器
 *
 * 在模型流式输出过程中，一旦检测到完整的 tool_call 就立即开始执行，
 * 无需等待整个 assistant 消息输出完毕。所有工具都经过完整安全链路
 * （plugin hooks、风险评估、用户确认），通过 Agent 注入的 executeFn 执行。
 *
 * 并发策略：只读工具可并行，有副作用的工具独占执行。
 * 结果处理：本执行器只负责执行和收集结果，消息历史写入由调用方按原始顺序完成。
 *
 * 与 agent.ts 中既有的 PARALLELIZABLE_TOOLS + 批量并行逻辑互补：
 * - 既有逻辑：等 AI 输出结束后再按批次并行/串行
 * - 本执行器：AI 还在输出时就开始跑工具，缩短总等待时间
 */

import type { ToolCall } from '../ai.service'
import type { ToolResult, AgentRun } from './types'
import { createLogger } from '../../utils/logger'
import { t } from './i18n'
import { raceToolExecution, buildToolTimeoutResult } from './tool-timeout'

const log = createLogger('StreamingToolExecutor')

type ToolStatus = 'queued' | 'executing' | 'completed'

interface TrackedTool {
  toolCall: ToolCall
  status: ToolStatus
  isConcurrencySafe: boolean
  promise?: Promise<void>
  result?: ToolResult
  toolArgs: Record<string, unknown>
}

/**
 * 工具执行函数签名（含安全检查：plugin hooks、风险评估、用户确认）。
 * 由 Agent 注入，StreamingToolExecutor 不直接依赖 Agent 内部实现。
 */
export interface ToolExecuteOptions {
  /** 与本批同时并行、共享 output 预算的只读工具数量（含自身） */
  parallelShare?: number
  /** 本次工具调用专属的中止信号（run abort 或转后台后用户按停时触发） */
  abortSignal?: AbortSignal
  /** 工具侧已感知用户插话并自行收口时调用，通知外层取消宽限接管 */
  acknowledgeUserSpeech?: () => void
  /** 外层接管转后台后触发，用于将工具后续 UI 步骤写入和交互弹窗静默降级 */
  detachedState?: { detached: boolean }
}

export interface ToolUserInterruptedContext {
  toolCall: ToolCall
  promise: Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>
  abortController: AbortController
  startedAt: number
}

export type ToolExecuteFn = (
  toolCall: ToolCall,
  options?: ToolExecuteOptions
) => Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>

export interface StreamingToolExecutorOptions {
  run: AgentRun
  /** 工具执行函数，包含完整安全链路 */
  executeFn: ToolExecuteFn
  /** 可用工具名集合，用于检测幻觉工具 */
  availableToolNames: Set<string>
  /**
   * 判断工具是否可并行执行（只读 / 无副作用）的回调。
   * 由调用方提供，本执行器不知道也不关心具体工具叫什么——
   * 真正的判定由 Agent 通过 ToolDefinition._meta.parallelizable 决定。
   * 不提供时默认全部串行（最保守）。
   */
  isConcurrencySafe?: (toolName: string) => boolean
  /** 最大并行数 */
  maxConcurrency?: number
  /**
   * 单个工具的等待上限（毫秒），默认 TOOL_EXECUTION_TIMEOUT_MS。
   * 超时只停止等待并产出超时结果，工具本身不会被强制取消。
   */
  toolTimeoutMs?: number
  /**
   * 按单个 tool_call 动态解析等待上限（毫秒）：
   * - 返回 null 表示该工具豁免外层硬超时（如自带交互等待与超时的工具）；
   * - 返回正数（读 `_meta.executionTimeoutMs` 声明，如大文件传输）覆盖默认上限；
   * - 返回 undefined 回落到 toolTimeoutMs / 默认 600 秒。
   */
  getToolTimeoutMs?: (toolCall: ToolCall) => number | null | undefined
  /** 工具触发外层超时时的清理钩子（如撤销该 toolCall 挂起的确认弹窗） */
  onToolTimeout?: (toolCall: ToolCall) => void
  /** 获取当前波次用户亲口插话信号（触发后给短暂宽限，未自收口的工具转后台） */
  getUserSpeechSignal?: () => AbortSignal | undefined
  /** 用户插话宽限期（毫秒），未指定时使用 tool-timeout 默认值 */
  userSpeechGraceMs?: number
  /**
   * 工具因用户插话被外层接管转后台时的钩子：
   * 由调用方决定撤销挂起确认卡或登记通用后台监视器，并返回写回本轮对话的 ToolResult。
   */
  onToolUserInterrupted?: (ctx: ToolUserInterruptedContext) => ToolResult
  /**
   * 每个工具完成时立即触发的回调。用于在 AI 流式输出阶段"完成一个显示一个"
   * 地把 UI 卡片切到完成态（兜底 tool_result 步骤、回填 success），
   * 而不必等 AI 输出结束、再统一处理。回调内的异常不会影响后续工具调度。
   */
  onToolCompleted?: (result: CompletedToolResult) => void
}

export interface CompletedToolResult {
  toolCall: ToolCall
  result: ToolResult
  toolArgs: Record<string, unknown>
}

export class StreamingToolExecutor {
  private tools: TrackedTool[] = []
  private executingCount = 0
  private aborted = false
  private userInterrupted = false
  /** abort() 时触发，供 executeOne 的超时赛跑感知执行器级中止 */
  private readonly abortController = new AbortController()
  private readonly maxConcurrency: number
  private readonly toolTimeoutMs?: number
  private readonly getToolTimeoutMs?: (toolCall: ToolCall) => number | null | undefined
  private readonly onToolTimeout?: (toolCall: ToolCall) => void
  private readonly getUserSpeechSignal?: () => AbortSignal | undefined
  private readonly userSpeechGraceMs?: number
  private readonly onToolUserInterrupted?: (ctx: ToolUserInterruptedContext) => ToolResult
  private readonly run: AgentRun
  private readonly executeFn: ToolExecuteFn
  private readonly availableToolNames: Set<string>
  private readonly isConcurrencySafe: (toolName: string) => boolean
  private readonly onToolCompleted?: (result: CompletedToolResult) => void

  /** 解析器：当有工具完成时唤醒 getRemainingResults */
  private completionResolve?: () => void
  /** 合并同一 tick 内连续 addTool，以便准确估算 parallelShare */
  private processQueueScheduled = false

  constructor(options: StreamingToolExecutorOptions) {
    this.run = options.run
    this.executeFn = options.executeFn
    this.availableToolNames = options.availableToolNames
    this.isConcurrencySafe = options.isConcurrencySafe ?? (() => false)
    this.maxConcurrency = options.maxConcurrency ?? 10
    this.toolTimeoutMs = options.toolTimeoutMs
    this.getToolTimeoutMs = options.getToolTimeoutMs
    this.onToolTimeout = options.onToolTimeout
    this.getUserSpeechSignal = options.getUserSpeechSignal
    this.userSpeechGraceMs = options.userSpeechGraceMs
    this.onToolUserInterrupted = options.onToolUserInterrupted
    this.onToolCompleted = options.onToolCompleted
  }

  /**
   * 添加一个完成的 tool_call 到执行队列。
   * 如果条件允许会立即开始执行。
   */
  addTool(toolCall: ToolCall): void {
    if (this.aborted) return

    this.tools.push({
      toolCall,
      status: 'queued',
      isConcurrencySafe: this.isConcurrencySafe(toolCall.function.name),
      toolArgs: {}
    })

    this.scheduleProcessQueue()
  }

  private scheduleProcessQueue(): void {
    if (this.processQueueScheduled) return
    this.processQueueScheduled = true
    queueMicrotask(() => {
      this.processQueueScheduled = false
      this.processQueue()
    })
  }

  /**
   * 获取目前已完成的工具结果（按添加顺序，只返回前缀连续已完成的部分）。
   * 已 yield 的结果不会再返回。
   */
  getCompletedResults(): CompletedToolResult[] {
    const results: CompletedToolResult[] = []
    while (this.tools.length > 0 && this.tools[0].status === 'completed') {
      const tracked = this.tools.shift()!
      results.push({
        toolCall: tracked.toolCall,
        result: tracked.result!,
        toolArgs: tracked.toolArgs
      })
    }
    return results
  }

  /**
   * 等待所有排队/执行中的工具完成，返回全部结果（按原始顺序）。
   * 在 AI 流式输出结束后调用。
   */
  async waitForAll(): Promise<CompletedToolResult[]> {
    this.failQueuedIfAborted()
    this.skipQueuedIfUserInterrupted()
    while (this.tools.some(t =>
      t.status === 'executing' || (t.status === 'queued' && !this.aborted && !this.run.aborted && !this.isUserInterrupted())
    )) {
      await this.waitForCompletion()
      this.failQueuedIfAborted()
      this.skipQueuedIfUserInterrupted()
    }
    this.failQueuedIfAborted()
    this.skipQueuedIfUserInterrupted()
    return this.getCompletedResults()
  }

  /**
   * 标记为已中止。排队中的立刻标成已中止；正在执行的经超时赛跑的中止
   * 联动立即产出中止结果收尾（工具本身可能仍在后台运行，迟到结果丢弃），
   * 消息历史不会缺 tool 结果。
   */
  abort(): void {
    this.aborted = true
    this.abortController.abort()
    this.failQueuedIfAborted()
    this.wakeWaiters()
  }

  private isUserInterrupted(): boolean {
    return this.userInterrupted || (this.getUserSpeechSignal?.()?.aborted ?? false)
  }

  private skipQueuedIfUserInterrupted(): void {
    if (!this.isUserInterrupted() || this.aborted || this.run.aborted) return
    this.userInterrupted = true
    for (const tracked of this.tools) {
      if (tracked.status !== 'queued') continue
      tracked.status = 'completed'
      tracked.result = { success: false, output: '', error: t('agent.tool_skipped_on_user_speech') }
      try {
        tracked.toolArgs = JSON.parse(tracked.toolCall.function.arguments)
      } catch {
        tracked.toolArgs = {}
      }
      if (this.onToolCompleted) {
        try {
          this.onToolCompleted({
            toolCall: tracked.toolCall,
            result: tracked.result,
            toolArgs: tracked.toolArgs
          })
        } catch (err) {
          log.warn(`onToolCompleted handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  private failQueuedIfAborted(): void {
    if (!this.aborted && !this.run.aborted) return
    for (const tracked of this.tools) {
      if (tracked.status !== 'queued') continue
      tracked.status = 'completed'
      tracked.result = { success: false, output: '', error: t('error.operation_aborted') }
      if (this.onToolCompleted) {
        try {
          this.onToolCompleted({
            toolCall: tracked.toolCall,
            result: tracked.result,
            toolArgs: tracked.toolArgs
          })
        } catch (err) {
          log.warn(`onToolCompleted handler threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  /**
   * 当前是否有工具在执行或排队
   */
  get hasPending(): boolean {
    return this.tools.some(t => t.status !== 'completed')
  }

  /**
   * 已添加的工具总数
   */
  get totalCount(): number {
    return this.tools.length
  }

  // ==================== 内部逻辑 ====================

  private processQueue(): void {
    if (this.aborted || this.run.aborted) return
    if (this.isUserInterrupted()) {
      this.skipQueuedIfUserInterrupted()
      this.wakeWaiters()
      return
    }

    for (const tracked of this.tools) {
      if (tracked.status !== 'queued') continue

      if (!this.canExecute(tracked)) break

      this.startExecution(tracked)
    }
  }

  /**
   * 判断当前工具是否可以启动执行。
   * 规则：
   * 1. 安全工具可以与其他安全工具并行（不超过 maxConcurrency）
   * 2. 非安全工具独占执行（前面的必须全部完成）
   * 3. 有非安全工具正在执行时，所有工具都等待
   */
  private canExecute(tracked: TrackedTool): boolean {
    if (this.executingCount >= this.maxConcurrency) return false

    const hasUnsafeExecuting = this.tools.some(
      t => t.status === 'executing' && !t.isConcurrencySafe
    )
    if (hasUnsafeExecuting) return false

    if (tracked.isConcurrencySafe) return true

    return this.executingCount === 0
  }

  private startExecution(tracked: TrackedTool): void {
    const parallelShare = this.computeOutputBudgetShare(tracked)

    tracked.status = 'executing'
    this.executingCount++

    tracked.promise = this.executeOne(tracked, parallelShare)
      .finally(() => {
        // executeOne 内部已设置 tracked.result；此处做防御性兜底
        if (!tracked.result) {
          tracked.result = { success: false, output: '', error: 'Tool execution ended without result' }
        }
        tracked.status = 'completed'
        this.executingCount--

        // 完成即回填：让外部（Agent UI 层）立即看到 tool_result，无需等 waitForAll
        if (this.onToolCompleted) {
          try {
            this.onToolCompleted({
              toolCall: tracked.toolCall,
              result: tracked.result,
              toolArgs: tracked.toolArgs
            })
          } catch (err) {
            log.warn(`onToolCompleted handler threw: ${err instanceof Error ? err.message : String(err)}`)
          }
        }

        this.wakeWaiters()
        this.scheduleProcessQueue()
      })
  }

  /**
   * 估算当前并行 wave 中共享 output 预算的只读工具数。
   * 在将 `starting` 标为 executing 之前调用：executing 为已在跑的同伴，queued 按剩余并发槽位封顶，
   * 避免把尚未启动（或受 maxConcurrency 挡住的）排队工具算进 share。
   */
  private computeOutputBudgetShare(starting: TrackedTool): number {
    if (!starting.isConcurrencySafe) return 1

    const executingSafeCount = this.tools.filter(
      t => t.isConcurrencySafe && t.status === 'executing'
    ).length
    const queuedSafeCount = this.tools.filter(
      t => t.isConcurrencySafe && t.status === 'queued'
    ).length

    const slotsAvailable = Math.max(0, this.maxConcurrency - executingSafeCount)
    const queuedStarting = Math.min(queuedSafeCount, slotsAvailable)

    return Math.max(1, executingSafeCount + queuedStarting)
  }

  private async executeOne(tracked: TrackedTool, parallelShare: number): Promise<void> {
    const { toolCall } = tracked

    if (this.run.aborted || this.aborted) {
      tracked.result = { success: false, output: '', error: t('error.operation_aborted') }
      return
    }

    // 检测幻觉工具
    if (!this.availableToolNames.has(toolCall.function.name)) {
      log.warn(`Rejected hallucinated tool in streaming executor: ${toolCall.function.name}`)
      tracked.result = {
        success: false,
        output: '',
        error: `Unknown tool: ${toolCall.function.name}`
      }
      return
    }

    try {
      const resolvedTimeout = this.getToolTimeoutMs?.(toolCall)
      if (resolvedTimeout === null) {
        // 豁免外层硬超时与用户插话转后台（如 blocksUntilUserInput 工具自带交互等待与超时）
        const execOptions = tracked.isConcurrencySafe ? { parallelShare } : undefined
        const completed = await this.executeFn(toolCall, execOptions)
        tracked.result = completed.result
        tracked.toolArgs = completed.toolArgs
        return
      }
      const timeoutMs = resolvedTimeout ?? this.toolTimeoutMs
      const toolAbortController = new AbortController()
      const forwardAbort = () => toolAbortController.abort()
      const parentSignals = [this.run.abortController?.signal, this.abortController.signal].filter(
        (s): s is AbortSignal => !!s
      )
      for (const s of parentSignals) {
        if (s.aborted) {
          toolAbortController.abort()
        } else {
          s.addEventListener('abort', forwardAbort, { once: true })
        }
      }
      const cleanupForward = () => {
        for (const s of parentSignals) s.removeEventListener('abort', forwardAbort)
      }

      const startedAt = Date.now()
      const userSpeechAckController = new AbortController()
      const detachedState = { detached: false }
      const execOptions: ToolExecuteOptions = {
        ...(tracked.isConcurrencySafe ? { parallelShare } : {}),
        abortSignal: toolAbortController.signal,
        acknowledgeUserSpeech: () => userSpeechAckController.abort(),
        detachedState,
      }
      // 统一超时与用户插话赛跑：
      // - 工具自行完成 → 取完成结果
      // - 工具声明自收口（acknowledgeUserSpeech）→ 取消宽限，等工具完成自身异步收尾
      // - 用户插话且宽限期满 → 交由 onToolUserInterrupted 包装为后台监视器继续运行
      // - 超时/中止 → 先产出结果让回合收尾
      let execPromise: Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>
      let outcome: Awaited<ReturnType<typeof raceToolExecution<{ result: ToolResult; toolArgs: Record<string, unknown> }>>>
      try {
        execPromise = this.executeFn(toolCall, execOptions)
        outcome = await raceToolExecution(execPromise, {
          timeoutMs,
          signals: parentSignals,
          userSpeechSignal: this.getUserSpeechSignal?.(),
          userSpeechAckSignal: userSpeechAckController.signal,
          userSpeechGraceMs: this.userSpeechGraceMs,
          toolName: toolCall.function.name
        })
      } catch (err) {
        cleanupForward()
        throw err
      }
      if (outcome.status === 'completed') {
        cleanupForward()
        tracked.result = outcome.value.result
        tracked.toolArgs = outcome.value.toolArgs
      } else {
        try {
          tracked.toolArgs = JSON.parse(toolCall.function.arguments)
        } catch {
          tracked.toolArgs = {}
        }
        if (outcome.status === 'user_interrupted') {
          this.userInterrupted = true
          detachedState.detached = true
          // 生命周期已移交给 DetachedToolWatch（登记在 BackgroundWatchList 中，按停止时由 watch.stop() 触发 toolAbortController.abort()）；
          // 立刻解绑执行器级 abort 转发，防止流式阶段收尾调用 streamingExecutor.abort() 误杀已转后台的工具。
          cleanupForward()
          tracked.result = this.onToolUserInterrupted
            ? this.onToolUserInterrupted({
                toolCall,
                promise: execPromise,
                abortController: toolAbortController,
                startedAt,
              })
            : {
                success: true,
                isRunning: true,
                output: t('agent.tool_moved_to_background_on_user_speech', { name: toolCall.function.name }),
              }
          this.skipQueuedIfUserInterrupted()
        } else if (outcome.status === 'timeout') {
          cleanupForward()
          this.onToolTimeout?.(toolCall)
          tracked.result = buildToolTimeoutResult(toolCall.function.name, timeoutMs)
        } else {
          cleanupForward()
          tracked.result = { success: false, output: '', error: t('error.operation_aborted') }
        }
      }
    } catch (err) {
      tracked.result = {
        success: false,
        output: '',
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private waitForCompletion(): Promise<void> {
    return new Promise<void>(resolve => {
      this.completionResolve = resolve
      // 安全超时：防止永久挂起
      setTimeout(() => {
        if (this.completionResolve === resolve) {
          this.completionResolve = undefined
          resolve()
        }
      }, 60_000)
    })
  }

  private wakeWaiters(): void {
    if (this.completionResolve) {
      const resolve = this.completionResolve
      this.completionResolve = undefined
      resolve()
    }
  }
}

/**
 * 检测 tool_call 的 arguments 是否是完整可解析的 JSON。
 * 流式中 arguments 是逐步拼接的字符串，只有完整 JSON 才意味着该 tool_call 已就绪。
 */
export function isToolCallComplete(toolCall: ToolCall): boolean {
  if (!toolCall.id || !toolCall.function.name || !toolCall.function.arguments) {
    return false
  }
  try {
    JSON.parse(toolCall.function.arguments)
    return true
  } catch {
    return false
  }
}
