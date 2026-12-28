/**
 * WebChatService 远程审批回调（onNeedConfirm / onConfirmDismissed）回归测试
 *
 * Agent 运行时通过 callbacks.onNeedConfirm(confirmation) 触发确认（而非发送
 * type='confirm' 的 step）。此前 WebChatService 仅转发 IPC 给桌面端，未更新
 * _pendingConfirm、未冻结看门狗、也未推送给 Gateway SSE 与事件订阅方，导致
 * 远程 Web / API 客户端在 strict 或需确认工具上永久卡死且 /api/chat/confirm
 * 返回 400 No pending confirmation。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WebChatService } from '../web-chat.service'

function makeService(thresholdMs = 60_000) {
  const svc = new WebChatService()
  let agentCallbacks: any = null
  const agentService = {
    runAssistant: vi.fn((_id: string, _msg: string, _ctx: any, _cfg: any, _profile: any, cb: any) => {
      agentCallbacks = cb
      return new Promise<string>(() => { /* 模拟等待审批中的运行态 */ })
    }),
    abort: vi.fn().mockReturnValue(true),
    confirmToolCall: vi.fn().mockReturnValue(true),
    getRunStatus: vi.fn(),
    cleanupAgent: vi.fn(),
    addUserMessage: vi.fn().mockReturnValue(true)
  }
  const desktopSend = vi.fn()
  svc.setDependencies({
    agentService,
    configService: {
      getActiveAiProfile: () => null,
      getAgentDebugMode: () => false,
      get: (key: string) => (key === 'webTurnWatchdogTimeoutMs' ? thresholdMs : undefined)
    },
    mainWindow: {
      webContents: {
        send: desktopSend,
        isDestroyed: () => false
      }
    }
  } as never)
  const caller = {
    onStep: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
    onNeedConfirm: vi.fn(),
    onConfirmDismissed: vi.fn()
  }
  return { svc, agentService, caller, desktopSend, agentCb: () => agentCallbacks }
}

describe('WebChatService onNeedConfirm forwarding', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('syncs pendingConfirm, freezes watchdog, notifies caller & SSE, and allows remote confirmToolCall', async () => {
    const { svc, agentService, caller, desktopSend, agentCb } = makeService(60_000)
    const sseEvents: any[] = []
    svc.subscribe((ev) => sseEvents.push(ev))

    void svc.sendMessage('run command', caller, 'web')

    agentCb().onNeedConfirm({
      toolCallId: 'tc-strict-1',
      toolName: 'exec',
      toolArgs: { command: 'echo STRICT_OK' },
      riskLevel: 'moderate',
      displayName: '执行命令',
      reasons: ['strict mode']
    })

    // 1. 状态与桌面/远程两端均已同步
    expect(svc.pendingConfirm).toEqual({
      toolCallId: 'tc-strict-1',
      toolName: 'exec',
      toolArgs: { command: 'echo STRICT_OK' },
      riskLevel: 'moderate',
      displayName: '执行命令',
      reasons: ['strict mode']
    })
    expect(caller.onNeedConfirm).toHaveBeenCalledTimes(1)
    expect(caller.onNeedConfirm).toHaveBeenCalledWith(svc.pendingConfirm)
    expect(sseEvents.filter(e => e.type === 'need_confirm')).toHaveLength(1)
    expect(desktopSend).toHaveBeenCalledWith(
      'agent:needConfirm',
      expect.objectContaining({ toolCallId: 'tc-strict-1', toolName: 'exec' })
    )

    // 2. 等待确认期间看门狗冻结，不误杀回合
    await vi.advanceTimersByTimeAsync(300_000)
    expect(svc.isRunning).toBe(true)
    expect(agentService.abort).not.toHaveBeenCalled()

    // 3. 远程客户端调用 confirmToolCall 正常解阻并复位状态，同时通知桌面消隐与 SSE 广播
    expect(svc.confirmToolCall('tc-strict-1', true)).toBe(true)
    expect(agentService.confirmToolCall).toHaveBeenCalledWith(
      svc.getAgentId(), 'tc-strict-1', true, undefined, undefined
    )
    expect(svc.pendingConfirm).toBeNull()
    expect(caller.onConfirmDismissed).toHaveBeenCalledTimes(1)
    expect(sseEvents.filter(e => e.type === 'confirm_dismissed')).toHaveLength(1)
    expect(desktopSend).toHaveBeenCalledWith(
      'agent:confirmResolved',
      expect.objectContaining({ agentId: '__companion__' })
    )

    agentCb().onComplete('run', 'STRICT_OK')
    expect(svc.isRunning).toBe(false)
    expect(caller.onComplete).toHaveBeenCalledWith(svc.getAgentId(), 'STRICT_OK')
  })

  it('deduplicates when both onNeedConfirm callback and confirm step arrive for the same toolCallId', () => {
    const { svc, caller, agentCb } = makeService()
    const sseEvents: any[] = []
    svc.subscribe((ev) => sseEvents.push(ev))

    void svc.sendMessage('run command', caller, 'web')

    agentCb().onNeedConfirm({
      toolCallId: 'tc-dup-1',
      toolName: 'exec',
      toolArgs: { command: 'ls' },
      riskLevel: 'high'
    })
    agentCb().onStep('run', {
      id: 'step-1',
      type: 'confirm',
      toolCallId: 'tc-dup-1',
      toolName: 'exec',
      toolArgs: { command: 'ls' },
      riskLevel: 'high'
    })

    expect(caller.onNeedConfirm).toHaveBeenCalledTimes(1)
    expect(sseEvents.filter(e => e.type === 'need_confirm')).toHaveLength(1)
  })

  it('clears pendingConfirm, notifies desktop & caller, and unfreezes watchdog on onConfirmDismissed (idempotent)', () => {
    const { svc, caller, desktopSend, agentCb } = makeService()
    const sseEvents: any[] = []
    svc.subscribe((ev) => sseEvents.push(ev))

    void svc.sendMessage('run command', caller, 'web')
    agentCb().onNeedConfirm({
      toolCallId: 'tc-desk-1',
      toolName: 'exec',
      toolArgs: { command: 'pwd' },
      riskLevel: 'high'
    })
    expect(svc.pendingConfirm).not.toBeNull()

    agentCb().onConfirmDismissed()
    // 再次调用应幂等，不重复广播
    agentCb().onConfirmDismissed()
    expect(svc.pendingConfirm).toBeNull()
    expect(caller.onConfirmDismissed).toHaveBeenCalledTimes(1)
    expect(sseEvents.filter(e => e.type === 'confirm_dismissed')).toHaveLength(1)
    expect(desktopSend).toHaveBeenCalledWith(
      'agent:confirmResolved',
      expect.objectContaining({ agentId: '__companion__' })
    )
  })

  it('keeps pendingConfirm and watchdog frozen when confirmToolCall is rejected (e.g. mismatched toolCallId)', async () => {
    const { svc, agentService, caller, desktopSend, agentCb } = makeService(60_000)
    agentService.confirmToolCall.mockReturnValueOnce(false)

    void svc.sendMessage('run command', caller, 'web')
    agentCb().onNeedConfirm({
      toolCallId: 'tc-real-1',
      toolName: 'exec',
      toolArgs: { command: 'ls' },
      riskLevel: 'high'
    })

    expect(svc.confirmToolCall('tc-wrong-id', true)).toBe(false)
    expect(svc.pendingConfirm?.toolCallId).toBe('tc-real-1')
    expect(caller.onConfirmDismissed).not.toHaveBeenCalled()
    expect(desktopSend).not.toHaveBeenCalledWith('agent:confirmResolved', expect.anything())

    // 看门狗仍保持冻结
    await vi.advanceTimersByTimeAsync(180_000)
    expect(svc.isRunning).toBe(true)
    expect(agentService.abort).not.toHaveBeenCalled()
  })

  it('notifies desktop to dismiss confirm dialog when clearHistory clears a pending confirm', () => {
    const { svc, caller, desktopSend, agentCb } = makeService()
    void svc.sendMessage('first', caller, 'web')
    agentCb().onNeedConfirm({
      toolCallId: 'tc-clear-1',
      toolName: 'exec',
      toolArgs: {},
      riskLevel: 'high'
    })

    svc.clearHistory()
    expect(svc.pendingConfirm).toBeNull()
    expect(desktopSend).toHaveBeenCalledWith(
      'agent:confirmResolved',
      expect.objectContaining({ agentId: '__companion__' })
    )
  })

  it('ignores stale onNeedConfirm callbacks after clearHistory', () => {
    const { svc, caller, agentCb } = makeService()
    void svc.sendMessage('first', caller, 'web')
    const staleCb = agentCb()

    svc.clearHistory()
    staleCb.onNeedConfirm({
      toolCallId: 'tc-stale',
      toolName: 'exec',
      toolArgs: {},
      riskLevel: 'high'
    })

    expect(svc.pendingConfirm).toBeNull()
    expect(caller.onNeedConfirm).not.toHaveBeenCalled()
  })
})
