/**
 * WebChatService.clearHistory 运行标志复位测试
 *
 * 此前 clearHistory 不复位 _isRunning：回合挂死后清历史也救不回，
 * isRunning 永远为 true、新消息一直被降级为补充信息，Web 通道只能
 * 重启应用恢复（见 Web 回合挂死定位报告卡点 3）。
 */

import { describe, it, expect, vi } from 'vitest'
import { WebChatService } from '../web-chat.service'

function makeService() {
  const svc = new WebChatService()
  const agentService = {
    runAssistant: vi.fn(),
    abort: vi.fn().mockReturnValue(true),
    confirmToolCall: vi.fn(),
    getRunStatus: vi.fn(),
    cleanupAgent: vi.fn(),
    addUserMessage: vi.fn()
  }
  svc.setDependencies({
    agentService,
    configService: {
      getActiveAiProfile: () => null,
      getAgentDebugMode: () => false,
      get: () => undefined
    },
    mainWindow: null
  } as never)
  return { svc, agentService }
}

describe('WebChatService.clearHistory', () => {
  it('aborts a hung run and resets isRunning so the channel recovers without restart', () => {
    const { svc, agentService } = makeService()
    ;(svc as any)._isRunning = true
    ;(svc as any).history = [{ role: 'user', content: 'hi', timestamp: 1 }]

    svc.clearHistory()

    expect(agentService.abort).toHaveBeenCalledTimes(1)
    expect(agentService.cleanupAgent).toHaveBeenCalledTimes(1)
    expect(svc.isRunning).toBe(false)
    expect(svc.getHistory()).toEqual([])
  })

  it('does not abort when nothing is running', () => {
    const { svc, agentService } = makeService()
    expect(svc.isRunning).toBe(false)

    svc.clearHistory()

    expect(agentService.abort).not.toHaveBeenCalled()
    expect(agentService.cleanupAgent).toHaveBeenCalledTimes(1)
    expect(svc.isRunning).toBe(false)
  })

  it('ignores late callbacks from an aborted run after clearHistory + new sendMessage', async () => {
    const { svc, agentService } = makeService()
    let staleCallbacks: any
    let resolveStale!: () => void
    let callCount = 0
    agentService.runAssistant.mockImplementation((_agentId: string, _msg: string, _ctx: any, _cfg: any, _opts: any, cbs: any) => {
      callCount++
      if (callCount === 1) {
        staleCallbacks = cbs
        return new Promise<void>(resolve => { resolveStale = resolve })
      }
      return new Promise<void>(() => {})
    })

    // 启动第一轮（挂住）
    const first = svc.sendMessage('first', { onComplete: vi.fn(), onError: vi.fn() } as any, 'web')
    expect(svc.isRunning).toBe(true)

    // 清空历史并立即发起新回合
    svc.clearHistory()
    expect(svc.isRunning).toBe(false)
    const newComplete = vi.fn()
    const newError = vi.fn()
    void svc.sendMessage('second', { onComplete: newComplete, onError: newError } as any, 'web')
    expect(svc.isRunning).toBe(true)

    // 旧回合迟到的 onComplete / onError 不得把新回合的 isRunning 置为 false 或误触新回合回调
    staleCallbacks.onComplete('r1', 'stale result')
    staleCallbacks.onError('r1', 'stale error')
    resolveStale()
    await first

    expect(svc.isRunning).toBe(true)
    expect(newComplete).not.toHaveBeenCalled()
    expect(newError).not.toHaveBeenCalled()
  })
})
