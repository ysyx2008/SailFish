import { describe, it, expect, vi } from 'vitest'
import { StreamingToolExecutor } from '../streaming-tool-executor'
import type { AgentRun } from '../types'
import type { ToolCall } from '../../ai.service'

function makeToolCall(id: string, name = 'read_file'): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: '{"path":"/tmp/a.txt"}' },
  }
}

function createRun(): AgentRun {
  return {
    id: 'run-1',
    messages: [],
    taskMessageLog: [],
    steps: [],
    aborted: false,
    context: {},
  } as unknown as AgentRun
}

describe('StreamingToolExecutor parallelShare', () => {
  it('passes parallelShare=1 for a single concurrency-safe tool', async () => {
    const shares: number[] = []
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      isConcurrencySafe: () => true,
      executeFn: async (_tc, opts) => {
        shares.push(opts?.parallelShare ?? 0)
        return { result: { success: true, output: 'ok' }, toolArgs: {} }
      },
    })

    executor.addTool(makeToolCall('tc1'))
    await executor.waitForAll()

    expect(shares).toEqual([1])
  })

  it('passes parallelShare=N when N safe tools are queued before any completes', async () => {
    const shares: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      isConcurrencySafe: () => true,
      executeFn: async (tc, opts) => {
        shares.push(opts?.parallelShare ?? 0)
        if (tc.id === 'tc1') await firstGate
        return { result: { success: true, output: tc.id }, toolArgs: {} }
      },
    })

    executor.addTool(makeToolCall('tc1'))
    executor.addTool(makeToolCall('tc2'))
    executor.addTool(makeToolCall('tc3'))

    await vi.waitFor(() => {
      expect(shares.length).toBeGreaterThanOrEqual(1)
    })

    releaseFirst()
    await executor.waitForAll()
    expect(shares).toEqual([3, 3, 3])
  })

  it('does not count unsafe tools in parallelShare for safe tools', async () => {
    const shares: number[] = []
    let releaseUnsafe!: () => void
    const unsafeGate = new Promise<void>(resolve => {
      releaseUnsafe = resolve
    })

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file', 'edit_file']),
      isConcurrencySafe: (name) => name === 'read_file',
      executeFn: async (tc, opts) => {
        if (tc.function.name === 'read_file') {
          shares.push(opts?.parallelShare ?? 0)
        }
        if (tc.function.name === 'edit_file') await unsafeGate
        return { result: { success: true, output: tc.id }, toolArgs: {} }
      },
    })

    executor.addTool(makeToolCall('unsafe', 'edit_file'))
    executor.addTool(makeToolCall('safe1'))
    executor.addTool(makeToolCall('safe2'))

    await vi.waitFor(() => {
      expect(shares.length).toBe(0)
    })

    releaseUnsafe()
    await executor.waitForAll()

    expect(shares).toEqual([2, 2])
  })

  it('caps parallelShare by maxConcurrency when more safe tools are queued', async () => {
    const shares: number[] = []
    const gates = new Map<string, { promise: Promise<void>; release: () => void }>()
    const makeGate = (id: string) => {
      let release!: () => void
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      gates.set(id, { promise, release })
    }

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      isConcurrencySafe: () => true,
      maxConcurrency: 2,
      executeFn: async (tc, opts) => {
        shares.push(opts?.parallelShare ?? 0)
        const gate = gates.get(tc.id)
        if (gate) await gate.promise
        return { result: { success: true, output: tc.id }, toolArgs: {} }
      },
    })

    makeGate('tc1')
    makeGate('tc2')

    executor.addTool(makeToolCall('tc1'))
    executor.addTool(makeToolCall('tc2'))
    executor.addTool(makeToolCall('tc3'))

    await vi.waitFor(() => {
      expect(shares).toEqual([2, 2])
    })

    gates.get('tc1')!.release()

    await vi.waitFor(() => {
      expect(shares).toEqual([2, 2, 2])
    })

    gates.get('tc2')!.release()
    await executor.waitForAll()
  })
})

describe('StreamingToolExecutor abort', () => {
  // 契约变更（Web 回合挂死小修）：旧契约是「abort 后 waitForAll 仍等正在
  // 执行的工具自然收尾」，工具不理中止信号时回合永不结束。现在 abort 经
  // 超时赛跑联动：正在执行的工具立即以中止结果收尾，迟到的真实结果丢弃。
  it('abort 把排队中的工具标为已中止，正在执行的也立即以中止结果收尾', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const completed: string[] = []

    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      isConcurrencySafe: () => true,
      maxConcurrency: 1,
      executeFn: async (tc) => {
        if (tc.id === 'tc1') await firstGate
        return { result: { success: true, output: tc.id }, toolArgs: {} }
      },
      onToolCompleted: ({ toolCall }) => {
        completed.push(toolCall.id)
      },
    })

    executor.addTool(makeToolCall('tc1'))
    executor.addTool(makeToolCall('tc2'))

    await vi.waitFor(() => {
      expect(completed.length).toBe(0)
    })

    executor.abort()
    // 不释放 firstGate：正在执行的工具也必须能立即收尾，不再等它自然结束
    const results = await executor.waitForAll()

    expect(results).toHaveLength(2)
    expect(results[0].result.success).toBe(false)
    expect(results[0].result.error).toMatch(/中止|abort/i)
    expect(results[1].result.success).toBe(false)
    expect(results[1].result.error).toMatch(/中止|abort/i)
    expect(completed).toContain('tc2')

    // 迟到的真实结果不得改写已收尾的中止结果
    releaseFirst()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(results[0].result.success).toBe(false)
  })
})

describe('StreamingToolExecutor tool timeout race', () => {
  it('produces a timeout result instead of hanging when a tool never settles', async () => {
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      toolTimeoutMs: 50,
      executeFn: () => new Promise(() => {})
    })

    executor.addTool(makeToolCall('tc1'))
    const results = await executor.waitForAll()

    expect(results).toHaveLength(1)
    expect(results[0].result.success).toBe(false)
    expect(results[0].result.error).toContain('已停止等待')
    expect(results[0].result.error).toContain('最终结果未知')
  })

  it('drops a late tool result that arrives after the timeout', async () => {
    let resolveLate!: (value: { result: { success: boolean; output: string }; toolArgs: Record<string, unknown> }) => void
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      toolTimeoutMs: 50,
      executeFn: () => new Promise(resolve => { resolveLate = resolve })
    })

    executor.addTool(makeToolCall('tc1'))
    const results = await executor.waitForAll()
    expect(results[0].result.success).toBe(false)
    expect(results[0].result.error).toContain('已停止等待')

    // 工具迟到完成：不得改写已收尾的超时结果，也不得再触发完成回调
    resolveLate({ result: { success: true, output: 'late' }, toolArgs: {} })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(results[0].result.success).toBe(false)
    expect(results[0].result.output).toBe('')
    expect(executor.hasPending).toBe(false)
  })

  it('abort() settles an executing tool promptly instead of waiting for it', async () => {
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      toolTimeoutMs: 60_000,
      executeFn: () => new Promise(() => {})
    })

    executor.addTool(makeToolCall('tc1'))
    const waiting = executor.waitForAll()
    executor.abort()
    const results = await waiting

    expect(results).toHaveLength(1)
    expect(results[0].result.success).toBe(false)
    expect(results[0].result.error).toMatch(/中止|abort/i)
  })

  it('fills parsed toolArgs and invokes onToolTimeout on timeout', async () => {
    const onToolTimeout = vi.fn()
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      toolTimeoutMs: 40,
      onToolTimeout,
      executeFn: () => new Promise(() => {})
    })

    const tc = makeToolCall('tc-args')
    executor.addTool(tc)
    const results = await executor.waitForAll()

    expect(onToolTimeout).toHaveBeenCalledWith(tc)
    expect(results[0].toolArgs).toEqual({ path: '/tmp/a.txt' })
  })

  it('exempts tool from outer timeout when getToolTimeoutMs returns null', async () => {
    const executor = new StreamingToolExecutor({
      run: createRun(),
      availableToolNames: new Set(['read_file']),
      toolTimeoutMs: 30,
      getToolTimeoutMs: () => null,
      executeFn: () => new Promise(resolve => {
        setTimeout(() => resolve({ result: { success: true, output: 'waited' }, toolArgs: { path: '/tmp/a' } }), 70)
      })
    })

    executor.addTool(makeToolCall('tc-exempt'))
    const results = await executor.waitForAll()

    expect(results[0].result.success).toBe(true)
    expect(results[0].result.output).toBe('waited')
  })
})
