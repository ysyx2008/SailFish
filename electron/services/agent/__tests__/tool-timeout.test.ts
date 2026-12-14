import { describe, it, expect } from 'vitest'
import {
  raceToolExecution,
  buildToolTimeoutResult,
  TOOL_EXECUTION_TIMEOUT_MS
} from '../tool-timeout'

describe('raceToolExecution', () => {
  it('returns the completed value when the tool settles first', async () => {
    const outcome = await raceToolExecution(Promise.resolve('ok'), { timeoutMs: 1_000 })
    expect(outcome).toEqual({ status: 'completed', value: 'ok' })
  })

  it('times out instead of hanging when the tool never settles', async () => {
    const outcome = await raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 30,
      toolName: 'read_file'
    })
    expect(outcome).toEqual({ status: 'timeout' })
  })

  it('aborts promptly when the signal fires, without waiting for the timeout', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const pending = raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 60_000,
      signals: [controller.signal]
    })
    setTimeout(() => controller.abort(), 10)
    const outcome = await pending
    expect(outcome).toEqual({ status: 'aborted' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('returns aborted immediately when a signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const outcome = await raceToolExecution(new Promise<string>(() => {}), {
      timeoutMs: 60_000,
      signals: [undefined, controller.signal]
    })
    expect(outcome).toEqual({ status: 'aborted' })
  })

  it('keeps the timeout outcome when the tool resolves late', async () => {
    let resolveLate!: (value: string) => void
    const toolPromise = new Promise<string>(resolve => { resolveLate = resolve })
    const outcome = await raceToolExecution(toolPromise, { timeoutMs: 20 })
    expect(outcome).toEqual({ status: 'timeout' })

    resolveLate('late-result')
    await new Promise(resolve => setTimeout(resolve, 10))
    // 赛跑已收口，迟到结果不改变结局
    expect(outcome).toEqual({ status: 'timeout' })
  })

  it('swallows a late rejection after timeout (no unhandled rejection)', async () => {
    let rejectLate!: (err: Error) => void
    const toolPromise = new Promise<string>((_resolve, reject) => { rejectLate = reject })
    const outcome = await raceToolExecution(toolPromise, { timeoutMs: 20 })
    expect(outcome).toEqual({ status: 'timeout' })

    rejectLate(new Error('late failure'))
    // 若迟到 reject 未被处理，vitest 会以 unhandled rejection 报错
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(outcome).toEqual({ status: 'timeout' })
  })

  it('propagates a rejection that arrives before the timeout', async () => {
    await expect(
      raceToolExecution(Promise.reject(new Error('boom')), { timeoutMs: 1_000 })
    ).rejects.toThrow('boom')
  })
})

describe('buildToolTimeoutResult', () => {
  it('states facts: waiting stopped, outcome unknown, not confirmed stopped', () => {
    const result = buildToolTimeoutResult('read_file', 90_000)
    expect(result.success).toBe(false)
    expect(result.output).toBe('')
    expect(result.error).toContain('read_file')
    expect(result.error).toContain('90')
    expect(result.error).toContain('已停止等待')
    expect(result.error).toContain('最终结果未知')
    expect(result.error).toContain('未确认已停止')
  })

  it('default timeout is 10 minutes (600s), per the diagnosis report', () => {
    expect(TOOL_EXECUTION_TIMEOUT_MS).toBe(600_000)
    const result = buildToolTimeoutResult('read_file')
    expect(result.error).toContain('600')
  })
})
