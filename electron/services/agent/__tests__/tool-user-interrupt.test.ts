import { describe, it, expect, vi } from 'vitest'
import { raceToolExecution } from '../tool-timeout'
import { DetachedToolWatch } from '../detached-tool-watch'
import { StreamingToolExecutor } from '../streaming-tool-executor'
import { wait, askUser } from '../tools/misc'
import type { AgentRun, ToolResult } from '../types'
import type { ToolCall } from '../../ai.service'
import type { ToolExecutorConfig } from '../tools/types'

function makeToolCall(id: string, name = 'mcp_slow_tool'): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: '{}' },
  }
}

function createRun(): AgentRun {
  return {
    id: 'run-user-interrupt',
    messages: [],
    taskMessageLog: [],
    steps: [],
    aborted: false,
    abortController: new AbortController(),
    pendingUserMessages: [],
    context: {},
  } as unknown as AgentRun
}

describe('raceToolExecution with userSpeechSignal', () => {
  it('returns user_interrupted after grace period when user speaks and tool does not self-settle', async () => {
    const userSpeech = new AbortController()
    const started = Date.now()
    const pending = raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 60_000,
      userSpeechSignal: userSpeech.signal,
      userSpeechGraceMs: 25,
      toolName: 'mcp_slow_tool',
    })

    setTimeout(() => userSpeech.abort(), 10)
    const outcome = await pending
    expect(outcome).toEqual({ status: 'user_interrupted' })
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('prefers completed when tool self-settles within grace period upon userSpeechSignal', async () => {
    const userSpeech = new AbortController()
    const toolPromise = new Promise<string>((resolve) => {
      userSpeech.signal.addEventListener('abort', () => {
        // 模拟自带精细收口的工具在微任务/几毫秒内自行返回
        queueMicrotask(() => resolve('self-settled-with-task-id'))
      }, { once: true })
    })

    const pending = raceToolExecution(toolPromise, {
      timeoutMs: 60_000,
      userSpeechSignal: userSpeech.signal,
      userSpeechGraceMs: 50,
      toolName: 'exec',
    })

    userSpeech.abort()
    const outcome = await pending
    expect(outcome).toEqual({ status: 'completed', value: 'self-settled-with-task-id' })
  })

  it('returns user_interrupted immediately when userSpeechSignal is already aborted and grace is 0', async () => {
    const userSpeech = new AbortController()
    userSpeech.abort()
    const outcome = await raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 60_000,
      userSpeechSignal: userSpeech.signal,
      userSpeechGraceMs: 0,
    })
    expect(outcome).toEqual({ status: 'user_interrupted' })
  })

  it('prefers aborted over user_interrupted when stop signal fires during grace period', async () => {
    const stopController = new AbortController()
    const userSpeech = new AbortController()
    const pending = raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 60_000,
      signals: [stopController.signal],
      userSpeechSignal: userSpeech.signal,
      userSpeechGraceMs: 80,
    })

    userSpeech.abort()
    setTimeout(() => stopController.abort(), 10)
    const outcome = await pending
    expect(outcome).toEqual({ status: 'aborted' })
  })

  it('cancels grace timer when tool acknowledges userSpeech via userSpeechAckSignal (async self-cleanup > graceMs)', async () => {
    const userSpeech = new AbortController()
    const ackController = new AbortController()
    const toolPromise = new Promise<string>((resolve) => {
      userSpeech.signal.addEventListener('abort', () => {
        // 工具感知插话后立刻确认自收口，然后做耗时的异步收尾（如落盘，超过 20ms 宽限）
        ackController.abort()
        setTimeout(() => resolve('async-self-settled'), 60)
      }, { once: true })
    })

    const pending = raceToolExecution(toolPromise, {
      timeoutMs: 60_000,
      userSpeechSignal: userSpeech.signal,
      userSpeechAckSignal: ackController.signal,
      userSpeechGraceMs: 20,
      toolName: 'exec',
    })

    userSpeech.abort()
    const outcome = await pending
    expect(outcome).toEqual({ status: 'completed', value: 'async-self-settled' })
  })

  it('swallows late rejection even when signal is already aborted before race starts', async () => {
    const stopController = new AbortController()
    stopController.abort()
    let rejectLate!: (err: Error) => void
    const toolPromise = new Promise<string>((_resolve, reject) => { rejectLate = reject })

    const outcome = await raceToolExecution(toolPromise, {
      timeoutMs: 60_000,
      signals: [stopController.signal],
    })
    expect(outcome).toEqual({ status: 'aborted' })

    rejectLate(new Error('late boom after pre-aborted race'))
    await new Promise(resolve => setTimeout(resolve, 10))
  })
})

describe('DetachedToolWatch', () => {
  it('delivers background notice when detached tool finishes successfully', async () => {
    let resolveTool!: (v: { result: ToolResult; toolArgs: Record<string, unknown> }) => void
    const promise = new Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>((resolve) => {
      resolveTool = resolve
    })
    const notices: string[] = []
    const abortController = new AbortController()

    const watch = new DetachedToolWatch({
      toolCallId: 'tc-1',
      toolName: 'mcp_query_db',
      promise,
      abortController,
      deliverNotice: (text) => notices.push(text),
    })

    expect(watch.isPending()).toBe(true)
    expect(watch.checkpoint()).toContain('mcp_query_db')

    resolveTool({ result: { success: true, output: '42 rows returned' }, toolArgs: {} })
    await promise
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(watch.isPending()).toBe(false)
    expect(watch.checkpoint()).toBeUndefined()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('mcp_query_db')
    expect(notices[0]).toContain('42 rows returned')
  })

  it('delivers failure notice when detached tool rejects', async () => {
    let rejectTool!: (err: Error) => void
    const promise = new Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>((_resolve, reject) => {
      rejectTool = reject
    })
    const notices: string[] = []

    const watch = new DetachedToolWatch({
      toolCallId: 'tc-2',
      toolName: 'mcp_broken',
      promise,
      abortController: new AbortController(),
      deliverNotice: (text) => notices.push(text),
    })

    rejectTool(new Error('connection reset'))
    await promise.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(watch.isPending()).toBe(false)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('mcp_broken')
    expect(notices[0]).toContain('connection reset')
  })

  it('aborts tool AbortController, returns stop note, and suppresses late notice on stop()', async () => {
    let resolveTool!: (v: { result: ToolResult; toolArgs: Record<string, unknown> }) => void
    const promise = new Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>((resolve) => {
      resolveTool = resolve
    })
    const notices: string[] = []
    const abortController = new AbortController()

    const watch = new DetachedToolWatch({
      toolCallId: 'tc-3',
      toolName: 'mcp_long_job',
      promise,
      abortController,
      deliverNotice: (text) => notices.push(text),
    })

    const noteFn = watch.stop()
    expect(abortController.signal.aborted).toBe(true)
    expect(watch.isPending()).toBe(false)
    expect(noteFn?.()).toContain('mcp_long_job')

    // 迟到的完成结果不应再送回执
    resolveTool({ result: { success: true, output: 'late result' }, toolArgs: {} })
    await promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notices).toHaveLength(0)
  })

  it('suppresses late notice without aborting underlying tool on release()', async () => {
    let resolveTool!: (v: { result: ToolResult; toolArgs: Record<string, unknown> }) => void
    const promise = new Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>((resolve) => {
      resolveTool = resolve
    })
    const notices: string[] = []
    const abortController = new AbortController()

    const watch = new DetachedToolWatch({
      toolCallId: 'tc-4',
      toolName: 'mcp_bg_job',
      promise,
      abortController,
      deliverNotice: (text) => notices.push(text),
    })

    watch.release()
    expect(abortController.signal.aborted).toBe(false)
    expect(watch.isPending()).toBe(false)

    resolveTool({ result: { success: true, output: 'late result' }, toolArgs: {} })
    await promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notices).toHaveLength(0)
  })

  it('does not emit misleading finished notice when detached tool returns isRunning: true', async () => {
    let resolveTool!: (v: { result: ToolResult; toolArgs: Record<string, unknown> }) => void
    const promise = new Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>((resolve) => {
      resolveTool = resolve
    })
    const notices: string[] = []

    const watch = new DetachedToolWatch({
      toolCallId: 'tc-5',
      toolName: 'custom_bg_tool',
      promise,
      abortController: new AbortController(),
      deliverNotice: (text) => notices.push(text),
    })

    resolveTool({ result: { success: true, isRunning: true, output: 'still running' }, toolArgs: {} })
    await promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(watch.isPending()).toBe(false)
    expect(notices).toHaveLength(0)
  })
})

describe('StreamingToolExecutor user interruption takeover', () => {
  it('detaches running slow tool and skips queued subsequent tools when user speaks', async () => {
    const userSpeech = new AbortController()
    const startedIds: string[] = []
    const interruptedIds: string[] = []
    let capturedAbortSignal: AbortSignal | undefined

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['mcp_slow', 'mcp_next']),
      isConcurrencySafe: () => false,
      getUserSpeechSignal: () => userSpeech.signal,
      userSpeechGraceMs: 20,
      onToolUserInterrupted: (ctx) => {
        interruptedIds.push(ctx.toolCall.id)
        // 验证转后台时拿到专属 abortController，后续用户按停可触发它
        expect(ctx.abortController.signal.aborted).toBe(false)
        return { success: true, isRunning: true, output: `moved ${ctx.toolCall.function.name} to background` }
      },
      executeFn: async (tc, opts) => {
        startedIds.push(tc.id)
        if (tc.id === 'tc1') {
          capturedAbortSignal = opts?.abortSignal
          return new Promise(() => {})
        }
        return { result: { success: true, output: 'should not run' }, toolArgs: {} }
      },
    })

    executor.addTool(makeToolCall('tc1', 'mcp_slow'))
    executor.addTool(makeToolCall('tc2', 'mcp_next'))

    await vi.waitFor(() => {
      expect(startedIds).toEqual(['tc1'])
    })

    userSpeech.abort()
    const results = await executor.waitForAll()

    expect(startedIds).toEqual(['tc1'])
    expect(interruptedIds).toEqual(['tc1'])
    expect(capturedAbortSignal?.aborted).toBe(false)
    // 流式执行器后续清理调用 abort() 不应误杀已转后台的工具
    executor.abort()
    expect(capturedAbortSignal?.aborted).toBe(false)
    expect(results).toHaveLength(2)
    expect(results[0].toolCall.id).toBe('tc1')
    expect(results[0].result.isRunning).toBe(true)
    expect(results[1].toolCall.id).toBe('tc2')
    expect(results[1].result.success).toBe(false)
    expect(results[1].result.error).toContain('跳过')
  })

  it('does not detach tools exempt via getToolTimeoutMs === null (blocksUntilUserInput)', async () => {
    const userSpeech = new AbortController()
    const interrupted = vi.fn()
    let resolveExempt!: () => void

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['ask_user']),
      getToolTimeoutMs: () => null,
      getUserSpeechSignal: () => userSpeech.signal,
      userSpeechGraceMs: 10,
      onToolUserInterrupted: interrupted,
      executeFn: async () => {
        await new Promise<void>((resolve) => { resolveExempt = resolve })
        return { result: { success: true, output: 'user replied' }, toolArgs: {} }
      },
    })

    executor.addTool(makeToolCall('tc-ask', 'ask_user'))
    await new Promise(resolve => setTimeout(resolve, 10))

    userSpeech.abort()
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(interrupted).not.toHaveBeenCalled()

    resolveExempt()
    const results = await executor.waitForAll()
    expect(results[0].result.output).toBe('user replied')
  })
})

describe('Event-driven 0ms wakeup for wait and ask_user', () => {
  it('wait() wakes immediately on userSpeechSignal without waiting for pollInterval', async () => {
    const userSpeech = new AbortController()
    let pendingMsg: string | undefined
    const listeners = new Set<() => void>()

    const executor = {
      addStep: () => ({ id: 'step-1' }),
      updateStep: vi.fn(),
      isAborted: () => false,
      getAbortSignal: () => undefined,
      getUserSpeechSignal: () => userSpeech.signal,
      onUserInput: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      hasPendingUserMessage: () => pendingMsg !== undefined,
      peekPendingUserMessage: () => pendingMsg,
    } as unknown as ToolExecutorConfig

    const started = Date.now()
    const pending = wait({ seconds: 60, message: 'waiting' }, executor)

    setTimeout(() => {
      pendingMsg = '不用等了'
      userSpeech.abort()
      for (const fn of listeners) fn()
    }, 15)

    const res = await pending
    expect(res.success).toBe(true)
    expect(res.output).toContain('不用等了')
    // 原来 pollInterval 是 3 秒，现在应 <200ms 立即唤醒
    expect(Date.now() - started).toBeLessThan(300)
  })

  it('askUser() wakes immediately on onUserInput without waiting for 2s poll interval', async () => {
    const listeners = new Set<() => void>()
    let queuedReply: { kind: 'answer'; text: string } | undefined

    const executor = {
      addStep: () => ({ id: 'step-ask' }),
      updateStep: vi.fn(),
      isAborted: () => false,
      getAbortSignal: () => undefined,
      onUserInput: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      hasPendingUserMessage: () => queuedReply !== undefined,
      consumePendingUserReply: () => {
        const r = queuedReply
        queuedReply = undefined
        return r
      },
    } as unknown as ToolExecutorConfig

    const started = Date.now()
    const pending = askUser({ question: '选哪个？', options: ['A', 'B'], timeout: 60 }, executor)

    setTimeout(() => {
      queuedReply = { kind: 'answer', text: 'A' }
      for (const fn of listeners) fn()
    }, 15)

    const res = await pending
    expect(res.success).toBe(true)
    expect(res.output).toContain('A')
    // 原来轮询间隔是 2000ms，现在应 <300ms 立即唤醒
    expect(Date.now() - started).toBeLessThan(300)
  })
})
