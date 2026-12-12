/**
 * Gateway 回合对账接口测试：
 * - GET /api/chat/status 带 turn（当前/最近一回合状态与时间线），
 *   页面重连时据此判断「进行中 / 已完成 / 已中止 / 挂死收尾」；
 * - GET /api/chat/events 的 init 帧带 turn 与 currentAssistant 快照，
 *   页面据此重建进行中气泡、补上断线期间错过的步骤。
 * 驱动真实 handler（假 req/res + 桩 WebChatService）。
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

  end(chunk?: string): void {
    if (chunk) this.chunks.push(chunk)
    this.ended = true
    this.emit('close')
  }
}

const TURN = {
  turnId: 3,
  state: 'watchdog_timeout',
  startedAt: 1_000,
  lastProgressAt: 2_000,
  endedAt: 3_000
}

const CURRENT_ASSISTANT = {
  role: 'assistant',
  content: 'partial',
  timestamp: 1_500,
  steps: [{ id: 'tc1', type: 'tool_call', toolName: 'exec' }]
}

function makeService() {
  const service = new GatewayService()
  const chatStub = {
    isRunning: false,
    pendingConfirm: null,
    executionMode: 'relaxed',
    getAgentStatus: () => ({ isRunning: false }),
    getTurnStatus: () => TURN,
    getState: () => ({
      agentId: 'remote-agent-x',
      isRunning: true,
      history: [{ role: 'user', content: 'hi', timestamp: 1 }],
      pendingConfirm: null,
      executionMode: 'relaxed',
      turn: { ...TURN, state: 'running', endedAt: undefined },
      currentAssistant: CURRENT_ASSISTANT
    }),
    subscribe: () => () => {}
  }
  service.setDependencies({ webChatService: chatStub as never, mainWindow: null })
  return service
}

describe('Gateway turn reconciliation endpoints', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('GET /api/chat/status includes the turn record', () => {
    const service = makeService()
    const res = new FakeRes()
    ;(service as any).handleChatStatus(new FakeReq(), res)
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.chunks.join(''))
    expect(body.isRunning).toBe(false)
    expect(body.turn).toEqual(TURN)
  })

  it('GET /api/chat/events init frame carries turn and the in-progress assistant snapshot', () => {
    const service = makeService()
    const req = new FakeReq()
    const res = new FakeRes()
    ;(service as any).handleChatEvents(req, res)
    expect(res.chunks.length).toBeGreaterThan(0)
    const first = res.chunks[0]
    expect(first.startsWith('data: ')).toBe(true)
    const init = JSON.parse(first.substring('data: '.length))
    expect(init.type).toBe('init')
    expect(init.isRunning).toBe(true)
    expect(init.turn.state).toBe('running')
    expect(init.currentAssistant).toEqual(CURRENT_ASSISTANT)
  })
})
