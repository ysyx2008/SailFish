/**
 * 任意工具卡住时用户插话统一接管与事件驱动唤醒 —— 真实 SailFish.run() 端到端验证。
 *
 * 覆盖：
 * 1. MCP 慢工具（渐进披露加载，无任何内置插话感知）卡住时用户插话 → 外层自动转后台 → 立刻先回答用户 → 后台完成后唤醒汇报
 * 2. 外层转后台后的 MCP 工具，用户点「停止」→ 传给工具的 AbortSignal 立刻触发取消且不再汇报
 * 3. 同批次多工具排队：第 1 个卡住时用户插话 → 第 2 个跳过不执行，且 tool_call_id 协议完整
 * 4. 风险命令等待用户确认时，用户不点按钮直接插话 → 确认卡自动解除，立刻进入下一轮
 * 5. ask_user 等用户输入时点选项 / 插话 → 事件驱动毫秒级唤醒（不卡旧 2000ms 轮询）
 * 6. 真实子进程 exec 自收口（acknowledgeUserSpeech）不触发外层重复转后台或假完成通知
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import type { ToolDefinition } from '../../ai.service'
import type { AgentContext, AgentServices, AgentStep } from '../types'

let tmpDir: string

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpDir,
    getName: () => 'SailFish',
    getVersion: () => '1.0.0',
    isPackaged: false
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

vi.mock('../../knowledge', () => ({
  getKnowledgeService: () => ({
    isEnabled: () => false,
    searchConversations: async () => [],
    buildContext: async () => '',
  })
}))

import { SailFish } from '../sailfish'
import { getExecManager } from '../tools/exec-manager'

type Msg = {
  role?: string
  content?: unknown
  tool_call_id?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

type LlmResponse = {
  content?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

const itPosix = process.platform === 'win32' ? it.skip : it

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(pred: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await sleep(20)
  }
}

function lastUserText(messages: Msg[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return String(messages[i].content || '')
  }
  return ''
}

function tc(name: string, args: Record<string, unknown>, id = `tc-${name}-${Math.random().toString(36).slice(2, 7)}`) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }
}

interface MockMcpCallOptions {
  signal?: AbortSignal
  onProgress?: (p: { progress: number; total?: number; message?: string }) => void
}

const DEMO_MCP_DEFS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'mcp_demo_slow_query',
      description: '模拟慢速 MCP 查询工具',
      parameters: { type: 'object', properties: { q: { type: 'string' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mcp_demo_second_step',
      description: '模拟排队的第二个 MCP 工具',
      parameters: { type: 'object', properties: {} }
    }
  }
]

function makeMockMcpService(
  callToolImpl: (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: MockMcpCallOptions
  ) => Promise<{ success: boolean; content?: string; error?: string }>
) {
  return {
    shouldDeferTools: () => true,
    getServerStatuses: () => [{ id: 'demo', name: 'Demo MCP', connected: true, toolCount: 2 }],
    getServerCatalogText: () => '- mcp:demo (Demo MCP)',
    getToolDefinitionsByServerIds: (ids: string[]) => ids.includes('demo') ? DEMO_MCP_DEFS : [],
    parseToolCallName: (fullName: string) => {
      if (fullName === 'mcp_demo_slow_query') return { serverId: 'demo', toolName: 'slow_query' }
      if (fullName === 'mcp_demo_second_step') return { serverId: 'demo', toolName: 'second_step' }
      return null
    },
    getToolDisplayLabel: (fullName: string) => fullName,
    isConnected: (serverId: string) => serverId === 'demo',
    resolveServerRef: (ref: string) => (ref === 'demo' || ref === 'mcp:demo') ? { serverId: 'demo', name: 'Demo MCP' } : null,
    findConfiguredServer: () => null,
    callTool: vi.fn(callToolImpl),
  }
}

function makeServices(
  responder: (call: { index: number; messages: Msg[] }) => LlmResponse | Promise<LlmResponse>,
  mcpService?: ReturnType<typeof makeMockMcpService>
): AgentServices {
  let index = 0
  const inflight = new Set<() => void>()
  return {
    aiService: {
      chat: vi.fn().mockResolvedValue(''),
      chatWithToolsStream: vi.fn(async (
        messages: Msg[],
        _tools: ToolDefinition[],
        onChunk: (s: string) => void,
        _onToolCall: unknown,
        onDone: (r: unknown) => void,
        onError?: (e: string) => void
      ) => {
        let cancelled = false
        const cancel = () => { cancelled = true }
        inflight.add(cancel)
        try {
          const r = await responder({ index: index++, messages: JSON.parse(JSON.stringify(messages)) })
          if (cancelled) {
            onError?.('aborted')
            return
          }
          const content = r.content ?? ''
          if (content) onChunk(content)
          onDone({ content, tool_calls: r.tool_calls })
        } finally {
          inflight.delete(cancel)
        }
      }),
      abort: vi.fn(() => {
        for (const cancel of inflight) cancel()
        inflight.clear()
      })
    } as any,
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
      hasVisionCapability: vi.fn().mockReturnValue(true),
      getCommandRiskPolicy: vi.fn().mockReturnValue(undefined),
      isAutoApprovalReviewEnabled: vi.fn().mockReturnValue(false)
    } as any,
    hostProfileService: {
      generateHostContext: vi.fn().mockReturnValue(''),
      addNote: vi.fn(),
      getProfile: vi.fn().mockReturnValue(null)
    } as any,
    mcpService: mcpService as any,
    historyService: undefined,
    conversationManager: undefined
  }
}

function ctx(): AgentContext {
  return {
    terminalOutput: [],
    systemInfo: { os: 'darwin', shell: '/bin/zsh' },
    terminalType: 'assistant',
    cwd: tmpDir,
  }
}

function newAgent(services: AgentServices, id: string, mode: 'free' | 'strict' = 'free'): SailFish {
  const agent = new SailFish(services)
  agent.setAgentId(id)
  agent.updateConfig({ executionMode: mode })
  return agent
}

describe('任意工具统一打断与事件驱动唤醒（真实 SailFish.run() E2E）', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-tool-interrupt-e2e-'))
  })

  afterEach(() => {
    getExecManager()._resetForTest()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MCP 慢工具卡住时用户插话：外层自动转后台、立刻先回答用户、后台完成后唤醒汇报', async () => {
    let toolStarted = false
    let resolveMcp!: (v: { success: boolean; content: string }) => void
    let onProgressRef: MockMcpCallOptions['onProgress']
    const timeline: string[] = []
    let interruptElapsedMs = -1
    let interruptSentAt = 0

    const mcp = makeMockMcpService((_serverId, _toolName, _args, options) => {
      toolStarted = true
      onProgressRef = options?.onProgress
      return new Promise(resolve => {
        resolveMcp = resolve
      })
    })

    const services = makeServices(({ index, messages }) => {
      const last = lastUserText(messages)
      if (index === 0) {
        return { content: '先加载 MCP 工具', tool_calls: [tc('skill', { action: 'load', skill_id: 'mcp:demo' })] }
      }
      if (index === 1) {
        return { content: '我来查一下', tool_calls: [tc('mcp_demo_slow_query', { q: 'report' })] }
      }
      if (last.includes('先别等了')) {
        interruptElapsedMs = Date.now() - interruptSentAt
        timeline.push('answered-user')
        return { content: '1+1 等于 2，之前的查询我放后台继续跑着。' }
      }
      if (last.includes('MCP_REPORT_READY_42')) {
        timeline.push('reported-background')
        return { content: '后台查询完成了，结果是 MCP_REPORT_READY_42。' }
      }
      return { content: '收到' }
    }, mcp)

    const agent = newAgent(services, 'e2e-mcp-detach')
    const steps: AgentStep[] = []

    const runPromise = agent.run('查一下慢接口', ctx(), {
      callbacks: {
        onStep: (_id, s) => steps.push({ ...s }),
      }
    })

    await waitFor(() => toolStarted)

    // 工具卡住期间用户插话
    interruptSentAt = Date.now()
    agent.addUserMessage('先别等了，1+1 等于几？')

    // 等模型先回复用户
    await waitFor(() => timeline.includes('answered-user'))
    expect(interruptElapsedMs).toBeLessThan(600)

    // 转后台之后，工具内部的 onProgress 不应再污染前台步骤
    const stepCountBeforeProgress = steps.length
    onProgressRef?.({ progress: 50, total: 100, message: 'halfway' })
    expect(steps.length).toBe(stepCountBeforeProgress)

    // 现在让后台 MCP 工具完成
    resolveMcp({ success: true, content: 'MCP_REPORT_READY_42' })

    const finalAnswer = await runPromise
    expect(timeline).toEqual(['answered-user', 'reported-background'])
    expect(finalAnswer).toContain('MCP_REPORT_READY_42')
  }, 15000)

  it('外层转后台的 MCP 工具，用户点停止后立刻 abort 后台工具且不再推送完成通知', async () => {
    let toolStarted = false
    let capturedSignal: AbortSignal | undefined
    let resolveMcp!: (v: { success: boolean; content: string }) => void
    const timeline: string[] = []

    const mcp = makeMockMcpService((_serverId, _toolName, _args, options) => {
      toolStarted = true
      capturedSignal = options?.signal
      return new Promise(resolve => {
        resolveMcp = resolve
      })
    })

    const services = makeServices(({ index, messages }) => {
      const last = lastUserText(messages)
      if (index === 0) {
        return { content: '先加载 MCP', tool_calls: [tc('skill', { action: 'load', skill_id: 'mcp:demo' })] }
      }
      if (index === 1) {
        return { content: '开始查', tool_calls: [tc('mcp_demo_slow_query', { q: 'hang' })] }
      }
      if (last.includes('先回我')) {
        timeline.push('answered')
        return { content: '好的，查询放后台了。' }
      }
      if (last.includes('SHOULD_NOT_REPORT')) {
        timeline.push('unexpected-report')
      }
      return { content: 'ok' }
    }, mcp)

    const agent = newAgent(services, 'e2e-mcp-stop')

    const runPromise = agent.run('跑一个会卡住的 MCP 工具', ctx(), {})

    await waitFor(() => toolStarted)

    // 先插话把它转后台
    agent.addUserMessage('先回我一句')
    await waitFor(() => timeline.includes('answered'))
    expect(capturedSignal?.aborted).toBe(false)

    // 后台挂着等期间用户点击停止
    agent.abort()
    await waitFor(() => capturedSignal?.aborted === true)
    expect(capturedSignal?.aborted).toBe(true)

    // 即使工具之后延迟 resolve，也不应再触发汇报
    resolveMcp({ success: true, content: 'SHOULD_NOT_REPORT' })
    await runPromise.catch(() => {})
    expect(timeline).toEqual(['answered'])
  }, 15000)

  it('同批次多工具排队：第 1 个卡住期间用户插话，第 2 个跳过不执行且 tool_call_id 协议完整', async () => {
    let firstStarted = false
    let secondCallCount = 0
    let resolveFirst!: (v: { success: boolean; content: string }) => void
    let messagesOnAfterInterruptCall: Msg[] = []

    const mcp = makeMockMcpService((_serverId, toolName) => {
      if (toolName === 'slow_query') {
        firstStarted = true
        return new Promise(resolve => {
          resolveFirst = resolve
        })
      }
      secondCallCount++
      return Promise.resolve({ success: true, content: 'second-ran' })
    })

    const services = makeServices(({ index, messages }) => {
      if (index === 0) {
        return { content: '先加载 MCP', tool_calls: [tc('skill', { action: 'load', skill_id: 'mcp:demo' })] }
      }
      if (index === 1) {
        return {
          content: '依次执行两个 MCP 工具',
          tool_calls: [
            tc('mcp_demo_slow_query', { q: 'first' }, 'call-1'),
            tc('mcp_demo_second_step', {}, 'call-2'),
          ]
        }
      }
      if (index === 2) {
        messagesOnAfterInterruptCall = messages
        return { content: '收到插话，第二个工具已跳过。' }
      }
      return { content: '第一个后台完成了。' }
    }, mcp)

    const agent = newAgent(services, 'e2e-batch-skip')
    const runPromise = agent.run('执行两个工具', ctx(), {})

    await waitFor(() => firstStarted)
    agent.addUserMessage('打断一下，别跑第二个了')

    await waitFor(() => messagesOnAfterInterruptCall.length > 0)

    // 第二个工具完全没有执行
    expect(secondCallCount).toBe(0)

    // 协议完整性：assistant 发的 call-1 和 call-2 都必须有对应的 role: 'tool' 消息
    const toolMsgs = messagesOnAfterInterruptCall.filter(m => m.role === 'tool')
    const toolCallIds = toolMsgs.map(m => m.tool_call_id)
    expect(toolCallIds).toContain('call-1')
    expect(toolCallIds).toContain('call-2')

    // 释放第一个后台工具让 run 干净收尾
    resolveFirst({ success: true, content: 'first-done' })
    await runPromise
  }, 15000)

  itPosix('风险命令等确认卡时用户不点按钮直接插话：确认卡自动解除，立刻响应新话', async () => {
    let confirmRequested = false
    let answeredAfterInterrupt = false
    let interruptElapsedMs = -1
    let interruptSentAt = 0

    const command = `rm -rf ${path.join(os.tmpdir(), `sf-nonexistent-confirm-e2e-${process.pid}`)}`
    const services = makeServices(({ index, messages }) => {
      const last = lastUserText(messages)
      if (index === 0) {
        return {
          content: '准备删除临时目录',
          tool_calls: [tc('exec', { command })]
        }
      }
      if (last.includes('算了别删了')) {
        interruptElapsedMs = Date.now() - interruptSentAt
        answeredAfterInterrupt = true
        return { content: '好的，已经取消删除。' }
      }
      return { content: '完成' }
    })

    const agent = newAgent(services, 'e2e-confirm-interrupt', 'strict')

    const runPromise = agent.run('帮我删掉那个临时目录', ctx(), {
      callbacks: {
        onNeedConfirm: () => {
          confirmRequested = true
          // 故意不调 agent.confirmToolCall，模拟用户无视按钮直接打字插话
        }
      }
    })

    await waitFor(() => confirmRequested)

    interruptSentAt = Date.now()
    agent.addUserMessage('算了别删了，直接结束吧')

    await waitFor(() => answeredAfterInterrupt)
    expect(interruptElapsedMs).toBeLessThan(500)

    const finalAnswer = await runPromise
    expect(finalAnswer).toContain('已经取消删除')
  }, 15000)

  it('ask_user 等用户输入时点选项：事件驱动毫秒级唤醒（不再卡旧 2000ms 轮询）', async () => {
    let askingStep: AgentStep | undefined
    let answeredAfterClick = false
    let clickElapsedMs = -1
    let clickedAt = 0

    const services = makeServices(({ index, messages }) => {
      const last = lastUserText(messages)
      if (index === 0) {
        return {
          content: '请问选哪个？',
          tool_calls: [tc('ask_user', { question: '选方案 A 还是 B？', options: ['方案 A', '方案 B'] })]
        }
      }
      if (index === 1 || last.includes('方案 A')) {
        clickElapsedMs = Date.now() - clickedAt
        answeredAfterClick = true
        return { content: '好的，按方案 A 执行。' }
      }
      return { content: 'ok' }
    })

    const agent = newAgent(services, 'e2e-ask-user-wakeup')

    const runPromise = agent.run('帮我选一下', ctx(), {
      callbacks: {
        onStep: (_id, s) => {
          if (s.type === 'asking') askingStep = { ...s }
        }
      }
    })

    await waitFor(() => !!askingStep)
    await sleep(50)

    clickedAt = Date.now()
    agent.addUserMessage('方案 A', { silent: true })

    await waitFor(() => answeredAfterClick)
    // 旧实现有 2000ms 固定轮询，事件驱动应在 300ms 内完成响应
    expect(clickElapsedMs).toBeLessThan(300)

    const finalAnswer = await runPromise
    expect(finalAnswer).toContain('方案 A')
  }, 15000)

  itPosix('真实子进程 exec 自收口不触发外层重复转后台，命令跑完只报一次结果', async () => {
    const reports: string[] = []
    let answeredInterrupt = false
    let execStarted = false

    const services = makeServices(({ index, messages }) => {
      const last = lastUserText(messages)
      if (index === 0) {
        return {
          content: '开始跑命令',
          tool_calls: [tc('exec', { command: 'echo start; sleep 1.5; echo REAL_EXEC_FINISHED', wait_seconds: 30 })]
        }
      }
      if (last.includes('插个话')) {
        answeredInterrupt = true
        return { content: '先回你，命令继续在后台跑。' }
      }
      if (last.includes('REAL_EXEC_FINISHED')) {
        reports.push(last)
        return { content: '命令跑完了：REAL_EXEC_FINISHED' }
      }
      if (last.includes('已执行完成') || last.includes('已完成')) {
        reports.push(`UNEXPECTED_DETACH_NOTICE: ${last}`)
        return { content: '意外通知' }
      }
      return { content: '继续' }
    })

    const agent = newAgent(services, 'e2e-exec-ack')

    const runPromise = agent.run('跑个耗时命令', ctx(), {
      callbacks: {
        onStep: (_id, s) => {
          if (s.type === 'tool_call' && s.toolName === 'exec') execStarted = true
        }
      }
    })

    await waitFor(() => execStarted)
    await sleep(200)

    agent.addUserMessage('插个话，先回答我')
    await waitFor(() => answeredInterrupt)

    const finalAnswer = await runPromise
    expect(finalAnswer).toContain('REAL_EXEC_FINISHED')
    expect(reports.length).toBe(1)
    expect(reports[0]).toContain('REAL_EXEC_FINISHED')
    expect(reports[0]).not.toContain('UNEXPECTED_DETACH_NOTICE')
  }, 15000)
})
