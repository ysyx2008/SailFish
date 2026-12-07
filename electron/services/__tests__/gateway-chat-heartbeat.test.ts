/**
 * Gateway POST /api/chat SSE 心跳测试
 *
 * 长回合静默期（工具长时间执行、无步骤事件）时，POST 流此前没有任何字节
 * 下发，连接会被中间层判死、页面也分不清「还活着」与「真断了」。
 * 本测试驱动真实 handleChatMessage（假 req/res + 桩 WebChatService），
 * 验证：每 15 秒下发一帧 `: heartbeat` 注释帧；注释帧不进事件协议
 * （流里不得出现被污染的 data 帧）；回合完成时正常发 complete 并关流。
 */

import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

vi.mock('../web-chat.service', () => ({
  WebChatService: class {},
  VISIBLE_STEP_TYPES: new Set(['tool_call'])
}))
vi.mock('../watch/store', () => ({ getWatchStore: () => ({}) }))
vi.mock('../sensor/event-bus', () => ({ getEventBus: () => ({ emit: vi.fn() }) }))

import { GatewayService } from '../gateway.service'

class FakeReq extends EventEmitter {
  headers: Record<string, string> = {}
  socket = { remoteAddress: '127.0.0.1' }
}

class FakeRes extends EventEmitter {
  chunks: string[] = []
  statusCode = 0
  headers: Record<string, string> = {}
  ended = false

  writeHead(status: number, headers: Record<string, string>): this {
    this.statusCode = status
    this.headers = headers
    return this
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk)
    return true
  }

  end(): void {
    this.ended = true
    this.emit('close')
  }
}

describe('Gateway POST /api/chat SSE heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('emits comment-frame heartbeats during a silent turn without polluting the event protocol', async () => {
    const service = new GatewayService()

    let capturedCallbacks: any = null
    let resolveSend!: () => void
    const chatStub = {
      isRunning: false,
      executionMode: 'relaxed',
      sendMessage: vi.fn((_message: string, callbacks: any) => {
        capturedCallbacks = {
          ...callbacks,
          onComplete: (agentId: string, result: string) => {
            callbacks.onComplete(agentId, result)
            resolveSend()
          }
        }
        return new Promise<void>(resolve => { resolveSend = resolve })
      })
    }
    service.setDependencies({ webChatService: chatStub as never, mainWindow: null })

    const req = new FakeReq()
    const res = new FakeRes()
    const handlerPromise = (service as any).handleChatMessage(req, res)
    req.emit('data', Buffer.from(JSON.stringify({ message: '长任务' })))
    req.emit('end')
    // 等 handler 走完 readBody 并进入 sendMessage 的等待
    await vi.waitFor(() => {
      expect(chatStub.sendMessage).toHaveBeenCalled()
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toBe('text/event-stream')
    expect(res.chunks).toEqual([])

    // 静默 15 秒 → 第一帧心跳；再 15 秒 → 第二帧
    await vi.advanceTimersByTimeAsync(15_000)
    expect(res.chunks).toEqual([': heartbeat\n\n'])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(res.chunks).toEqual([': heartbeat\n\n', ': heartbeat\n\n'])

    // 心跳是注释帧：流里没有任何 data: 事件帧，协议未被污染
    expect(res.chunks.every(c => c.startsWith(':'))).toBe(true)
    expect(res.chunks.some(c => c.startsWith('data:'))).toBe(false)

    // 回合完成：正常发 complete 事件并关流，心跳随之停止
    capturedCallbacks.onComplete('agent-1', 'done')
    await handlerPromise
    expect(res.ended).toBe(true)
    const framesAfterComplete = res.chunks.length
    expect(res.chunks[framesAfterComplete - 1]).toContain('"type":"complete"')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(res.chunks.length).toBe(framesAfterComplete)
  })
})
