/**
 * WebChatService 回合看门狗集成测试（假定时器 + 桩 Agent）：
 * - 静默回合被看门狗按时收尾：走中止路径、状态复位、终局可对账；
 * - 收尾时悬空工具调用被补上合成结果，落盘历史满足「每个工具调用
 *   都有结果」的配对不变量，下一回合可正常组装、不受污染；
 * - 长工具在飞（赛跑窗口内）不误杀；步骤持续流动的正常回合不触发；
 * - 等确认期间冻结计时；用户中止归类为 aborted；
 * - 假进展：先静默提醒模型自纠（silent 注入），再犯才收尾。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebChatService } from '../web-chat.service'

function makeService(thresholdMs?: number) {
  const svc = new WebChatService()
  let agentCallbacks: any = null
  const agentService = {
    runAssistant: vi.fn((_id: string, _msg: string, _ctx: any, _cfg: any, _profile: any, cb: any) => {
      agentCallbacks = cb
      return new Promise<string>(() => { /* 永不 settle：模拟挂死 */ })
    }),
    abort: vi.fn().mockReturnValue(true),
    confirmToolCall: vi.fn().mockReturnValue(true),
    getRunStatus: vi.fn(),
    cleanupAgent: vi.fn(),
    addUserMessage: vi.fn().mockReturnValue(true)
  }
  svc.setDependencies({
    agentService,
    configService: {
      getActiveAiProfile: () => null,
      getAgentDebugMode: () => false,
      get: (key: string) => (key === 'webTurnWatchdogTimeoutMs' ? thresholdMs : undefined)
    },
    mainWindow: null
  } as never)
  const caller = {
    onStep: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
    onNeedConfirm: vi.fn()
  }
  return { svc, agentService, caller, agentCb: () => agentCallbacks }
}

/** 组装不变量：助手消息里每个工具调用步都必须有结果（协议配对完整） */
function expectNoDanglingToolCalls(svc: WebChatService) {
  for (const msg of svc.getHistory()) {
    for (const step of msg.steps ?? []) {
      if (step.type === 'tool_call') {
        expect(step.toolResult, `tool_call step ${step.id} must carry a result`).not.toBeNull()
        expect(step.toolResult).not.toBeUndefined()
      }
    }
  }
}

describe('WebChatService turn watchdog', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('wraps up a silent turn: aborts, resets state, closes dangling tool calls, stays usable', async () => {
    const { svc, agentService, caller, agentCb } = makeService(60_000)
    void svc.sendMessage('long task', caller)

    // 回合产生一步文本和一个悬空的工具调用（在飞、无结果），随后彻底静默
    agentCb().onStep('run', { id: 'm1', type: 'message', content: 'working', isStreaming: false })
    agentCb().onStep('run', { id: 'tc1', type: 'tool_call', toolName: 'remote_exec', toolArgs: { command: 'x' }, isStreaming: true })
    expect(svc.isRunning).toBe(true)

    // 工具合法窗口（600 秒赛跑 + 60 秒宽限）内不误杀
    await vi.advanceTimersByTimeAsync(300_000)
    expect(svc.isRunning).toBe(true)
    expect(agentService.abort).not.toHaveBeenCalled()

    // 窗口过后仍无结果事件 → 看门狗收尾
    await vi.advanceTimersByTimeAsync(400_000)
    expect(agentService.abort).toHaveBeenCalledTimes(1)
    expect(svc.isRunning).toBe(false)
    expect(caller.onError).toHaveBeenCalledTimes(1)
    expect(caller.onComplete).not.toHaveBeenCalled()

    // 对账：终局为 watchdog_timeout，带起止时间
    const status = svc.getTurnStatus()
    expect(status?.state).toBe('watchdog_timeout')
    expect(status?.turnId).toBe(1)
    expect(status?.endedAt).toBeGreaterThan(status?.startedAt ?? 0)

    // 落盘历史：助手消息带终局标记，悬空工具调用已被补上合成结果
    const history = svc.getHistory()
    expect(history).toHaveLength(2)
    const assistant = history[1]
    expect(assistant.turnState).toBe('watchdog_timeout')
    const dangling = (assistant.steps ?? []).find((s: any) => s.id === 'tc1')
    expect(typeof dangling.toolResult).toBe('string')
    expect(dangling.toolResult.length).toBeGreaterThan(0)
    expect(dangling.success).toBe(false)
    expect(dangling.isStreaming).toBe(false)
    expectNoDanglingToolCalls(svc)

    // Agent 迟到的完成回调被丢弃，不污染已落盘历史
    agentCb().onComplete('run', 'late result')
    expect(svc.getHistory()).toHaveLength(2)
    expect(svc.getHistory()[1].content).not.toBe('late result')

    // 下一回合照常开工、照常完成（且因静默挂死已轮换底层 agentId 防并发重入）
    const agentIdAfterWrapup = svc.getAgentId()
    expect(agentIdAfterWrapup).not.toBe(agentService.abort.mock.calls[0][0])
    void svc.sendMessage('next task', caller)
    expect(svc.isRunning).toBe(true)
    agentCb().onComplete('run', 'second result')
    expect(svc.isRunning).toBe(false)
    expect(svc.getTurnStatus()?.state).toBe('completed')
    expect(svc.getHistory()).toHaveLength(4)
    expectNoDanglingToolCalls(svc)
  })

  it('a long tool inside its race window is not killed; finishing steps complete the turn normally', async () => {
    const { svc, agentService, agentCb } = makeService(60_000)
    void svc.sendMessage('task', undefined)
    agentCb().onStep('run', { id: 'tc1', type: 'tool_call', toolName: 'exec', toolArgs: {}, isStreaming: true })

    await vi.advanceTimersByTimeAsync(300_000)
    expect(svc.isRunning).toBe(true)
    expect(agentService.abort).not.toHaveBeenCalled()

    agentCb().onStep('run', { id: 'tc1', type: 'tool_call', toolName: 'exec', toolArgs: {}, toolResult: 'done', success: true, isStreaming: false })
    agentCb().onComplete('run', 'final')
    expect(svc.isRunning).toBe(false)
    expect(svc.getTurnStatus()?.state).toBe('completed')
  })

  it('a turn with steady step flow never trips the watchdog', async () => {
    const { svc, agentService, agentCb } = makeService(60_000)
    void svc.sendMessage('task', undefined)
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(20_000)
      agentCb().onStep('run', { id: `m${i}`, type: 'message', content: `chunk ${i}`, isStreaming: false })
    }
    expect(agentService.abort).not.toHaveBeenCalled()
    agentCb().onComplete('run', 'final')
    expect(svc.getTurnStatus()?.state).toBe('completed')
  })

  it('waiting for tool confirmation freezes the watchdog', async () => {
    const { svc, agentService, agentCb } = makeService(60_000)
    void svc.sendMessage('task', undefined)
    agentCb().onStep('run', {
      id: 'c1', type: 'confirm', toolCallId: 'tc9', toolName: 'exec', toolArgs: {}, riskLevel: 'high'
    })
    expect(svc.pendingConfirm).not.toBeNull()

    await vi.advanceTimersByTimeAsync(300_000)
    expect(svc.isRunning).toBe(true)
    expect(agentService.abort).not.toHaveBeenCalled()

    expect(svc.confirmToolCall()).toBe(true)
    agentCb().onComplete('run', 'final')
    expect(svc.getTurnStatus()?.state).toBe('completed')
  })

  it('a user abort that settles through onError is classified as aborted', async () => {
    const { svc, agentCb } = makeService(60_000)
    void svc.sendMessage('task', undefined)
    expect(svc.abort()).toBe(true)
    agentCb().onError('run', 'User aborted Agent execution')
    expect(svc.isRunning).toBe(false)
    expect(svc.getTurnStatus()?.state).toBe('aborted')
    expect(svc.getHistory()[1].turnState).toBe('aborted')
  })

  it('a stuck loop gets one silent nudge first, then a wrap-up on repeat offense', async () => {
    const { svc, agentService, agentCb } = makeService(undefined)
    void svc.sendMessage('task', undefined)
    const fire = (id: string) => agentCb().onStep('run', {
      id, type: 'tool_call', toolName: 'read_file',
      toolArgs: { path: '/tmp/a.txt' }, toolResult: 'same content', success: true, isStreaming: false
    })

    fire('s1'); fire('s2'); fire('s3')
    expect(agentService.addUserMessage).not.toHaveBeenCalled()
    fire('s4')
    // 第 4 次同款：静默注入提醒（最后一个参数 silent=true，不上墙成用户消息）
    expect(agentService.addUserMessage).toHaveBeenCalledTimes(1)
    const nudgeArgs = agentService.addUserMessage.mock.calls[0]
    expect(nudgeArgs[1]).toContain('read_file')
    expect(nudgeArgs[6]).toBe(true)
    expect(svc.isRunning).toBe(true)

    fire('s5')
    expect(agentService.addUserMessage).toHaveBeenCalledTimes(1)
    fire('s6')
    // 第 6 次同款：收尾
    expect(agentService.abort).toHaveBeenCalledTimes(1)
    expect(svc.isRunning).toBe(false)
    expect(svc.getTurnStatus()?.state).toBe('watchdog_stuck')
    expect(svc.getHistory()[1].turnState).toBe('watchdog_stuck')
    expectNoDanglingToolCalls(svc)
  })
})
