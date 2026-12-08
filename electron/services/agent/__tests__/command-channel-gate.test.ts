/**
 * 执行方式在分发收口（executeToolWithChecks）的集成单测：
 * - visibleOnly 下 exec 被结构化拒绝，执行器本体根本不被调用
 * - askBackground 下 exec 先走确认门：拒绝 → 中止结果；批准 → 穿过门（以 remote_exec
 *   无远程范围时的干净报错证明已到达执行器）
 * - 设置切换即时生效：同一 Agent 上改档后下一次调用按新档判定
 * - 默认 auto：不拦、不问（remote_exec 直接到达执行器）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    readdirSync: vi.fn().mockReturnValue([])
  }
})

vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

import { Agent } from '../agent'
import type { AgentServices } from '../types'

class GateTestAgent extends Agent {
  getAvailableTools(): any[] {
    return []
  }

  protected buildSystemPrompt(): string {
    return 'test'
  }

  protected getAgentId(): string {
    return 'gate-test-agent'
  }

  public testExecuteToolWithChecks(run: any, toolCall: any, config: any) {
    return (this as any).executeToolWithChecks(run, toolCall, config)
  }
}

function createMockServices(): AgentServices {
  return {
    aiService: { chatWithToolsStream: vi.fn(), abort: vi.fn() } as any,
    ptyService: { onData: vi.fn().mockReturnValue(() => {}), write: vi.fn() } as any,
    configService: {
      get: vi.fn().mockReturnValue(undefined),
      getAgentMbti: vi.fn().mockReturnValue(null),
      getAiRules: vi.fn().mockReturnValue(''),
      getAgentPersonalityText: vi.fn().mockReturnValue(''),
      getAgentName: vi.fn().mockReturnValue(''),
      getLanguage: vi.fn().mockReturnValue('zh-CN'),
      getAiProfiles: vi.fn().mockReturnValue([{ id: 'test', contextLength: 128000 }]),
      getActiveAiProfile: vi.fn().mockReturnValue('test'),
      getAgentOnboardingCompleted: vi.fn().mockReturnValue(true),
      hasVisionCapability: vi.fn().mockReturnValue(true)
    } as any
  }
}

const makeRun = () => ({
  steps: [],
  pendingPreToolCallStepIds: new Map(),
  pendingPreToolCallText: new Map(),
  activeToolCallStepIds: new Map(),
  aborted: false,
  ptyId: 'pty-1',
  config: {},
  context: { terminalOutput: [] }
}) as any

const makeToolCall = (name: string, args: Record<string, unknown> = {}) => ({
  id: `call-${name}`,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) }
}) as any

const makeConfig = (confirmResult = true) => ({
  waitForConfirmation: vi.fn().mockResolvedValue(confirmResult),
  addStep: vi.fn().mockImplementation((step: any) => ({ ...step, id: 'step-1', timestamp: 0 })),
  updateStep: vi.fn()
}) as any

describe('executeToolWithChecks 执行方式拦截', () => {
  let agent: GateTestAgent

  beforeEach(() => {
    vi.clearAllMocks()
    agent = new GateTestAgent(createMockServices())
  })

  it('默认 auto：remote_exec 不拦不问，直接到达执行器（无范围报错）', async () => {
    const config = makeConfig()
    const { result } = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), config
    )
    expect(config.waitForConfirmation).not.toHaveBeenCalled()
    expect(result.success).toBe(false)
    expect(result.error).not.toContain('只走可见终端')
    expect(result.error).not.toContain('只走后台')
    expect(result.error).not.toContain('操作已中止')
  })

  it('visibleOnly：exec 被结构化拒绝，确认门不触发', async () => {
    agent.setCommandChannelMode('visibleOnly')
    const config = makeConfig()
    const { result } = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('exec', { command: 'ls' }), config
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('只走可见终端')
    expect(result.error).toContain('execute_command')
    expect(config.waitForConfirmation).not.toHaveBeenCalled()
  })

  it('backgroundOnly：execute_command 被拒绝，remote_exec 放行到达执行器', async () => {
    agent.setCommandChannelMode('backgroundOnly')
    const blocked = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('execute_command', { command: 'ls' }), makeConfig()
    )
    expect(blocked.result.success).toBe(false)
    expect(blocked.result.error).toContain('只走后台')

    const passed = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), makeConfig()
    )
    expect(passed.result.error).not.toContain('只走后台')
  })

  it('askBackground：用户拒绝 → 中止结果，且确认只问人（humanOnly）', async () => {
    agent.setCommandChannelMode('askBackground')
    const config = makeConfig(false)
    const { result } = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('exec', { command: 'ls' }), config
    )
    expect(config.waitForConfirmation).toHaveBeenCalledTimes(1)
    const call = config.waitForConfirmation.mock.calls[0]
    expect(call[1]).toBe('exec')
    expect(call[7]).toMatchObject({ humanOnly: true })
    expect(result.success).toBe(false)
    expect(result.error).toContain('操作已中止')
  })

  it('askBackground：用户批准 → 穿过门到达执行器；可见通道不问', async () => {
    agent.setCommandChannelMode('askBackground')
    const config = makeConfig(true)
    const { result } = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), config
    )
    expect(config.waitForConfirmation).toHaveBeenCalledTimes(1)
    // 到达执行器：remote_exec 无远程范围时的报错，与通道拦截/中止文案都不同
    expect(result.error).not.toContain('操作已中止')
    expect(result.error).not.toContain('只走')
  })

  it('切换即时生效：auto → visibleOnly 后 exec 立刻被拒，改回 auto 后恢复放行判定', async () => {
    const before = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), makeConfig()
    )
    expect(before.result.error).not.toContain('只走可见终端')

    agent.setCommandChannelMode('visibleOnly')
    const during = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), makeConfig()
    )
    expect(during.result.error).toContain('只走可见终端')

    agent.setCommandChannelMode('auto')
    const after = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), makeConfig()
    )
    expect(after.result.error).not.toContain('只走可见终端')
  })

  it('visibleOnly 下 execute_command（可见通道）不拦', async () => {
    agent.setCommandChannelMode('visibleOnly')
    const config = makeConfig()
    const { result } = await agent.testExecuteToolWithChecks(
      makeRun(), makeToolCall('remote_exec', { host: 'h1', command: 'uptime' }), config
    )
    // remote_exec 属后台通道被拦，确认门不触发（拒绝不是询问）
    expect(result.error).toContain('只走可见终端')
    expect(config.waitForConfirmation).not.toHaveBeenCalled()
  })
})
