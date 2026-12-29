/**
 * agent.ts 单元测试
 * 测试 Agent 基类的核心功能：执行循环、状态管理、工具调用、回调机制等
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// Mock Electron 模块（必须在导入 Agent 之前）
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

// Mock fs 模块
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

// Mock im.service 打断 agent.ts → tools/misc → im.service → agent/index → sailfish → agent.ts 循环依赖
vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

// fs 是假的（existsSync 恒为 true），真去落盘会一直找不到空文件名
vi.mock('../pasted-image', async (importOriginal) => ({
  ...await importOriginal<typeof import('../pasted-image')>(),
  savePastedImage: vi.fn().mockReturnValue('/mock/pasted.png'),
}))

import { Agent } from '../agent'
import { savePastedImage } from '../pasted-image'
import { sanitizeParentMessages, applyForkTurns } from '../sanitize-parent-messages'
import { splitMessagesIntoTasks } from '../../conversation/messages'
import type { ToolDefinition, AiMessage } from '../../ai.service'
import type { 
  AgentContext, 
  AgentServices, 
  PromptOptions,
  AgentCallbacks,
  AgentStep,
  RunOptions,
  TokenUsage
} from '../types'
import { TaskMemoryStore } from '../task-memory'
import { Conversation, ConversationManager, ConversationStore } from '../../conversation'
import { SUMMARY_CEILING_OUTPUT_TOKENS, SUMMARY_MIN_OUTPUT_TOKENS } from '../../ai-request-budget'
import { GoalContract } from '../goal/goal-contract'

// ==================== Mock 实现 ====================

/**
 * 测试用 Agent 实现类
 * 因为 Agent 是抽象类，需要创建具体实现来测试
 */
class TestAgent extends Agent {
  public mockTools: ToolDefinition[] = []
  public mockSystemPrompt: string = 'Test system prompt'

  getAvailableTools(): ToolDefinition[] {
    return this.mockTools
  }

  protected buildSystemPrompt(_context: AgentContext, _options: PromptOptions): string {
    return this.mockSystemPrompt
  }

  protected getAgentId(): string {
    return 'test-agent'
  }

  // 暴露受保护的方法用于测试
  public exposeCurrentRun() {
    return this.currentRun
  }

  public exposeTaskMemory() {
    return this.taskMemory
  }
  
  public exposeServices() {
    return this.services
  }

  public exposeProfileId() {
    return this.profileId
  }
  
  public exposeGetSkillSession() {
    return this.getSkillSession()
  }

  // 暴露 finalizeToolCallStep 和 addStep 用于测试 tool_call 成功/失败的 UI 回填语义
  public testFinalizeToolCallStep(run: any, toolCallId: string, success: boolean) {
    return (this as any).finalizeToolCallStep(run, toolCallId, success)
  }

  // 暴露 executeToolSingle 用于测试串行标准路径的统一超时赛跑接入
  public testExecuteToolSingle(run: any, toolCall: any, config: any) {
    return (this as any).executeToolSingle(run, toolCall, config)
  }

  // 打桩 executeToolWithChecks，隔离工具执行本体、只测路径层赛跑语义
  public stubExecuteToolWithChecks(impl: (run: any, toolCall: any, config: any) => Promise<any>) {
    (this as any).executeToolWithChecks = impl
  }

  public testAddStep(step: any) {
    return (this as any).addStep(step)
  }

  // 暴露 ensureToolResultStep / wrapExecutorConfigForToolCall 用于测试
  // 同名批量、并行混合成败、toolCallId 注入等场景
  public testEnsureToolResultStep(run: any, stepCountBefore: number, toolCall: any, result: any) {
    return (this as any).ensureToolResultStep(run, stepCountBefore, toolCall, result)
  }

  public testWrapExecutorConfigForToolCall(run: any, toolCall: any, base: any) {
    return (this as any).wrapExecutorConfigForToolCall(run, toolCall, base)
  }

  // 暴露 processToolResult / flushPendingToolImages 用于验证：
  // 多个工具返回图片时，user 消息不会夹在 tool 消息之间，破坏 OpenAI tool_calls 协议
  public testProcessToolResult(run: any, toolCall: any, result: any, toolArgs: any = {}) {
    return (this as any).processToolResult(run, toolCall, result, toolArgs)
  }

  public testFlushPendingToolImages(run: any) {
    return (this as any).flushPendingToolImages(run)
  }

  public testFlushRepeatNotices(run: any) {
    return (this as any).flushRepeatNotices(run)
  }

  // 注入 currentRun，便于直接针对 addStep/updateStep/finalizeToolCallStep 做单元测试
  // 而不必真正启动 agent.run 流程
  public injectCurrentRun(run: any) {
    (this as any).currentRun = run
  }

  /** 假装这一轮开跑时目标在推进：这一轮花的算在它头上 */
  public chargeRunToGoal(goalId?: string) {
    (this as any)._goalChargeId = goalId
  }

  /** 假装这一轮是目标自动续跑（或用户开的头），中途还没人开过口 */
  public startGoalRun(opts: { continuation: boolean }) {
    (this as any)._goalContinuationThisRun = opts.continuation;
    (this as any)._userSpokeThisGoalRun = false
  }

  public testToolExecutorConfig(run: any) {
    return (this as any).createToolExecutorConfig(run)
  }

  public testProcessPendingUserMessages(run: any) {
    return (this as any).processPendingUserMessages(run)
  }
}

// Mock AI 服务
function createMockAiService() {
  return {
    chatWithToolsStream: vi.fn(),
    abort: vi.fn()
  }
}

// Mock PTY 服务
function createMockPtyService() {
  return {
    onData: vi.fn().mockReturnValue(() => {}),
    write: vi.fn()
  }
}

// Mock 配置服务
function createMockConfigService() {
  return {
    get: vi.fn().mockReturnValue(undefined),
    getAgentMbti: vi.fn().mockReturnValue(null),
    getAiRules: vi.fn().mockReturnValue(''),
    getAgentPersonalityText: vi.fn().mockReturnValue(''),
    getAgentName: vi.fn().mockReturnValue(''),
    getLanguage: vi.fn().mockReturnValue('zh-CN'),
    getAiProfiles: vi.fn().mockReturnValue([{ id: 'test', contextLength: 128000 }]),
    getActiveAiProfile: vi.fn().mockReturnValue('test'),
    getAgentOnboardingCompleted: vi.fn().mockReturnValue(true),
    // 默认假设 profile 具备视觉能力——大多数测试关注的是「图片如何注入到 messages」
    // 等协议路径，需要图片真的被附带；「无视觉时剥图」的行为有专门的测试用例覆盖。
    hasVisionCapability: vi.fn().mockReturnValue(true)
  }
}

// 创建基础的 AgentServices mock
function createMockServices(overrides?: Partial<AgentServices>): AgentServices {
  const services: AgentServices = {
    aiService: createMockAiService() as any,
    ptyService: createMockPtyService() as any,
    configService: createMockConfigService() as any,
    ...overrides
  }
  // 有 historyService 即自动装配 ConversationManager，让会话回种/恢复走生产路径
  //（馆长发证）。无 historyService 的纯单测仍走 Agent 内部退化路径。
  if (services.historyService && !services.conversationManager) {
    services.conversationManager = new ConversationManager(new ConversationStore(services.historyService.getAgentRecordStore()))
  }
  return services
}

// 创建基础的 AgentContext
function createMockContext(overrides?: Partial<AgentContext>): AgentContext {
  return {
    ptyId: 'test-pty',
    terminalOutput: [],
    systemInfo: {
      os: 'darwin',
      shell: '/bin/zsh'
    },
    terminalType: 'local',
    ...overrides
  }
}

// ==================== Agent 构造和初始化 ====================

describe('Agent', () => {
  let agent: TestAgent
  let mockServices: AgentServices

  beforeEach(() => {
    vi.clearAllMocks()
    mockServices = createMockServices()
    agent = new TestAgent(mockServices)
  })

  // ==================== 上下文压缩的小结调用 ====================

  describe('summarizeForCompression', () => {
    const summarize = (a: TestAgent, conversation: AiMessage[] = [{ role: 'user', content: '干活' }]) =>
      (a as unknown as {
        summarizeForCompression(o: { conversation: AiMessage[]; keepRecent: number }): Promise<string | null>
      }).summarizeForCompression({ conversation, keepRecent: 2 })

    it('把小结指令追加在对话末尾，并照常带上 tools（前缀不变才吃得到缓存）', async () => {
      const chatWithTools = vi.fn().mockResolvedValue({ content: '交接小结' })
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      const result = await summarize(a, [{ role: 'user', content: '查磁盘' }])

      expect(result).toBe('交接小结')
      const [messages, tools] = chatWithTools.mock.calls[0]
      expect(messages[0]).toEqual({ role: 'user', content: '查磁盘' })
      expect(messages[messages.length - 1].role).toBe('user')
      // 走的是带 tools 的接口（tools schema 属于前缀，另起一次无 tools 的调用等于换前缀）
      expect(Array.isArray(tools)).toBe(true)
      // 首次不禁用工具调用：禁用会让部分 provider 不再把 tools 计入 prompt，白丢缓存
      const sent = chatWithTools.mock.calls[0][4] as { maxOutputTokens: number }
      expect(Object.keys(sent)).toEqual(['maxOutputTokens'])
      // 输出额度跟窗口走，落在下限与上界之间
      expect(sent.maxOutputTokens).toBeGreaterThanOrEqual(SUMMARY_MIN_OUTPUT_TOKENS)
      expect(sent.maxOutputTokens).toBeLessThanOrEqual(SUMMARY_CEILING_OUTPUT_TOKENS)
    })

    it('小结在输出额度处被截断 → 接着写一次并拼起来', async () => {
      const chatWithTools = vi
        .fn()
        .mockResolvedValueOnce({ content: '前半段，', finish_reason: 'length' })
        .mockResolvedValueOnce({ content: '后半段。', finish_reason: 'stop' })
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      expect(await summarize(a)).toBe('前半段，后半段。')
      expect(chatWithTools).toHaveBeenCalledTimes(2)
      const continued = chatWithTools.mock.calls[1][0] as AiMessage[]
      // 前缀不变：补写请求 = 原请求 + 已写出的半截 + 接着写的指令
      expect(continued[continued.length - 2]).toEqual({ role: 'assistant', content: '前半段，' })
      expect(continued[continued.length - 1].role).toBe('user')
    })

    it('补写后仍被截断 → 不再追问，用已写出的部分', async () => {
      const chatWithTools = vi
        .fn()
        .mockResolvedValueOnce({ content: '甲', finish_reason: 'length' })
        .mockResolvedValueOnce({ content: '乙', finish_reason: 'length' })
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      expect(await summarize(a)).toBe('甲乙')
      expect(chatWithTools).toHaveBeenCalledTimes(2)
    })

    it('模型转头去调工具没写正文 → 禁用工具调用重试一次', async () => {
      const chatWithTools = vi
        .fn()
        .mockResolvedValueOnce({ tool_calls: [{ id: 'x', type: 'function', function: { name: 'whatever', arguments: '{}' } }] })
        .mockResolvedValueOnce({ content: '重试拿到的小结' })
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      expect(await summarize(a)).toBe('重试拿到的小结')
      expect(chatWithTools).toHaveBeenCalledTimes(2)
      expect(chatWithTools.mock.calls[1][4]).toEqual({
        toolChoice: 'none',
        maxOutputTokens: expect.any(Number),
      })
    })

    it('重试仍拿不到正文 → 返回 null，由调用方回退固定模板', async () => {
      const chatWithTools = vi.fn().mockResolvedValue({ content: '   ' })
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      expect(await summarize(a)).toBeNull()
      expect(chatWithTools).toHaveBeenCalledTimes(2)
    })

    it('空对话 → 不发请求（没内容可交接）', async () => {
      const chatWithTools = vi.fn()
      const services = createMockServices({ aiService: { chatWithTools } as never })
      const a = new TestAgent(services)

      expect(await summarize(a, [])).toBeNull()
      expect(chatWithTools).not.toHaveBeenCalled()
    })
  })

  describe('constructor and initialization', () => {
    it('should initialize with default config', () => {
      expect(agent.executionMode).toBe('strict')
      expect(agent.commandTimeout).toBe(30000)
    })

    it('should create task memory store', () => {
      const taskMemory = agent.exposeTaskMemory()
      expect(taskMemory).toBeInstanceOf(TaskMemoryStore)
    })

    it('should store services reference', () => {
      const services = agent.exposeServices()
      expect(services).toBe(mockServices)
    })
  })

  // ==================== 配置更新 ====================

  describe('updateConfig', () => {
    it('should update execution mode', () => {
      agent.updateConfig({ executionMode: 'relaxed' })
      expect(agent.executionMode).toBe('relaxed')
    })

    it('should update command timeout', () => {
      agent.updateConfig({ commandTimeout: 60000 })
      expect(agent.commandTimeout).toBe(60000)
    })

    it('should handle partial config updates', () => {
      agent.updateConfig({ executionMode: 'free' })
      expect(agent.executionMode).toBe('free')
      expect(agent.commandTimeout).toBe(30000) // should remain unchanged
    })

    it('should update multiple config values at once', () => {
      agent.updateConfig({
        executionMode: 'relaxed',
        commandTimeout: 45000
      })
      expect(agent.executionMode).toBe('relaxed')
      expect(agent.commandTimeout).toBe(45000)
    })
  })

  // ==================== 运行状态检查 ====================

  describe('isRunning', () => {
    it('should return false when not running', () => {
      expect(agent.isRunning()).toBe(false)
    })
  })

  describe('getExecutionPhase', () => {
    it('should return idle when not running', () => {
      expect(agent.getExecutionPhase()).toBe('idle')
    })
  })

  describe('getRunStatus', () => {
    it('should return undefined when no run exists', () => {
      expect(agent.getRunStatus()).toBeUndefined()
    })
  })

  // ==================== 回调设置 ====================

  describe('setCallbacks', () => {
    it('should set callbacks', () => {
      const callbacks: AgentCallbacks = {
        onStep: vi.fn(),
        onComplete: vi.fn(),
        onError: vi.fn()
      }
      
      agent.setCallbacks(callbacks)
      // 回调会在实际运行时使用，这里只验证设置成功
      expect(true).toBe(true)
    })
  })

  // ==================== 中止功能 ====================

  describe('abort', () => {
    it('should return false when not running', () => {
      expect(agent.abort()).toBe(false)
    })
  })

  // ==================== 用户消息 ====================

  describe('addUserMessage', () => {
    it('should queue message before run starts', () => {
      expect(agent.addUserMessage('test message')).toBe(true)
      expect(agent.addUserMessage('second')).toBe(true)
    })

    it('should flush pre-run queue into user_supplement steps on initializeRun', async () => {
      const steps: AgentStep[] = []
      agent.setCallbacks({ onStep: (_id, step) => steps.push({ ...step }) })

      agent.addUserMessage('prep supplement')

      const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
      aiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk('Done')
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      await agent.run('Main task', createMockContext())

      const types = steps.map(s => s.type)
      const userTaskIdx = types.indexOf('user_task')
      const supplementIdx = types.indexOf('user_supplement')
      expect(userTaskIdx).toBeGreaterThanOrEqual(0)
      expect(supplementIdx).toBeGreaterThan(userTaskIdx)
      expect(steps[supplementIdx].content).toBe('prep supplement')
    })

    it('should append supplement after streaming message step (abort interrupts stream)', () => {
      agent.injectCurrentRun({
        id: 'run-1',
        isRunning: true,
        executionPhase: 'thinking',
        requestId: 'req-1',
        pendingUserMessages: [],
        steps: [
          { id: 'msg-1', type: 'message', content: 'streaming...', isStreaming: true, timestamp: 1 },
        ],
      })

      agent.addUserMessage('mid-stream supplement')

      const steps = agent.exposeCurrentRun()!.steps
      expect(steps.map(s => s.type)).toEqual(['message', 'user_supplement'])
      expect(steps[1].content).toBe('mid-stream supplement')
    })

    it('伙计敲门不掐断主人正在等的模型回复，只排进待处理；用户补话仍会打断', () => {
      const run = {
        id: 'run-1',
        isRunning: true,
        executionPhase: 'thinking',
        requestId: 'req-1',
        pendingUserMessages: [] as unknown[],
        steps: [],
      }
      agent.injectCurrentRun(run)
      const abort = agent.exposeServices().aiService.abort as ReturnType<typeof vi.fn>
      abort.mockClear()

      ;(agent as any).injectSubAgentKnock('[伙计 a 完成]')
      expect(abort).not.toHaveBeenCalled()
      expect(run.pendingUserMessages).toHaveLength(1)

      agent.addUserMessage('等一下，换个方向')
      expect(abort).toHaveBeenCalledWith('req-1')
      expect(run.pendingUserMessages).toHaveLength(2)
    })

    it('should append supplement after completed steps', () => {
      agent.injectCurrentRun({
        id: 'run-1',
        isRunning: true,
        executionPhase: 'executing_command',
        pendingUserMessages: [],
        steps: [
          { id: 'msg-1', type: 'message', content: 'done', isStreaming: false, timestamp: 1 },
          { id: 'tool-1', type: 'tool_call', content: 'browser_evaluate', timestamp: 2 },
        ],
      })

      agent.addUserMessage('after tool supplement')

      const steps = agent.exposeCurrentRun()!.steps
      expect(steps.map(s => s.type)).toEqual(['message', 'tool_call', 'user_supplement'])
    })

    describe('扫描版 PDF 页面图与用户自己贴的图分开存', () => {
      const USER_IMG = 'data:image/png;base64,USER'
      const PAGE_1 = 'data:image/jpeg;base64,PAGE1'
      const PAGE_2 = 'data:image/jpeg;base64,PAGE2'
      const savedImages = () => vi.mocked(savePastedImage).mock.calls.map(c => c[0])
      beforeEach(() => { vi.mocked(savePastedImage).mockClear() })

      it('新任务：气泡图只有用户自己贴的，页面图另放，模型仍拿到全部', async () => {
        const steps: AgentStep[] = []
        agent.setCallbacks({ onStep: (_id, step) => steps.push({ ...step }) })

        const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
        aiService.chatWithToolsStream.mockImplementation(
          (_messages, _tools, onChunk, _onToolCall, onDone) => {
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
            return Promise.resolve()
          }
        )

        await agent.run('看看这份扫描件', createMockContext({
          images: [USER_IMG, PAGE_1, PAGE_2],
          previewImages: [USER_IMG],
          docPreviewImages: [PAGE_1, PAGE_2],
        }))

        const userTask = steps.find(s => s.type === 'user_task')!
        expect(userTask.images).toEqual([USER_IMG])
        expect(userTask.docPreviewImages).toEqual([PAGE_1, PAGE_2])
        expect(savedImages()).toEqual([USER_IMG])
      })

      it('新任务：用户没贴图、只有页面图时，气泡图为空而不是退回显示全部', async () => {
        const steps: AgentStep[] = []
        agent.setCallbacks({ onStep: (_id, step) => steps.push({ ...step }) })

        const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
        aiService.chatWithToolsStream.mockImplementation(
          (_messages, _tools, onChunk, _onToolCall, onDone) => {
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
            return Promise.resolve()
          }
        )

        await agent.run('看看这份扫描件', createMockContext({
          images: [PAGE_1],
          previewImages: [],
          docPreviewImages: [PAGE_1],
        }))

        const userTask = steps.find(s => s.type === 'user_task')!
        expect(userTask.images).toEqual([])
        expect(userTask.docPreviewImages).toEqual([PAGE_1])
        expect(savedImages()).toEqual([])
      })

      it('补话：同样把页面图和用户的图分开', () => {
        agent.injectCurrentRun({
          id: 'run-1',
          isRunning: true,
          executionPhase: 'executing_command',
          pendingUserMessages: [],
          steps: [],
        })

        agent.addUserMessage(
          '再看这份', undefined, undefined, [USER_IMG, PAGE_1], undefined, undefined,
          { previewImages: [USER_IMG], docPreviewImages: [PAGE_1] },
        )

        const run = agent.exposeCurrentRun()!
        const supplement = run.steps.find(s => s.type === 'user_supplement')!
        expect(supplement.images).toEqual([USER_IMG])
        expect(supplement.docPreviewImages).toEqual([PAGE_1])
        // 给模型的那份仍是全部
        expect(run.pendingUserMessages[0].images).toEqual([USER_IMG, PAGE_1])
      })

      it('补话：用户没贴图只有页面图时，气泡不显示图；没说明怎么显示时保持原样全显示', () => {
        agent.injectCurrentRun({
          id: 'run-1',
          isRunning: true,
          executionPhase: 'executing_command',
          pendingUserMessages: [],
          steps: [],
        })

        agent.addUserMessage(
          '只有页面', undefined, undefined, [PAGE_1], undefined, undefined,
          { previewImages: [], docPreviewImages: [PAGE_1] },
        )
        agent.addUserMessage('普通图', undefined, undefined, [USER_IMG])

        const supplements = agent.exposeCurrentRun()!.steps.filter(s => s.type === 'user_supplement')
        expect(supplements[0].images).toBeUndefined()
        expect(supplements[0].docPreviewImages).toEqual([PAGE_1])
        expect(supplements[1].images).toEqual([USER_IMG])
        expect(supplements[1].docPreviewImages).toBeUndefined()
      })

      it('run 开始前缓冲的补话，上墙时同样分开', async () => {
        const steps: AgentStep[] = []
        agent.setCallbacks({ onStep: (_id, step) => steps.push({ ...step }) })

        agent.addUserMessage(
          '准备阶段的补话', undefined, undefined, [USER_IMG, PAGE_1], undefined, undefined,
          { previewImages: [USER_IMG], docPreviewImages: [PAGE_1] },
        )

        const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
        aiService.chatWithToolsStream.mockImplementation(
          (_messages, _tools, onChunk, _onToolCall, onDone) => {
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
            return Promise.resolve()
          }
        )
        await agent.run('Main task', createMockContext())

        const supplement = steps.find(s => s.type === 'user_supplement')!
        expect(supplement.images).toEqual([USER_IMG])
        expect(supplement.docPreviewImages).toEqual([PAGE_1])
        expect(savedImages()).toEqual([USER_IMG])
      })
    })

    it('should queue silent reply without user_supplement step', () => {
      agent.injectCurrentRun({
        id: 'run-1',
        isRunning: true,
        executionPhase: 'waiting',
        pendingUserMessages: [],
        steps: [
          { id: 'ask-1', type: 'tool_call', content: 'ask_user', timestamp: 1 },
        ],
      })

      expect(agent.addUserMessage('方案A', undefined, undefined, undefined, undefined, true)).toBe(true)

      const run = agent.exposeCurrentRun()!
      expect(run.steps.map(s => s.type)).toEqual(['tool_call'])
      expect(run.pendingUserMessages).toHaveLength(1)
      expect(run.pendingUserMessages[0].message).toBe('方案A')
      expect(run.pendingUserMessages[0].silent).toBe(true)
    })
  })

  // ==================== 目标：这一轮有没有人开口 ====================

  describe('目标：这一轮有没有人开口（改目标的前提）', () => {
    const runShell = (extra?: Record<string, unknown>) => ({
      id: 'run-goal',
      isRunning: true,
      steps: [],
      messages: [],
      taskMessageLog: [],
      pendingUserMessages: [] as Array<{ message: string; silent?: boolean }>,
      context: createMockContext(),
      ...extra,
    })

    it('用户开的头：有人开口', () => {
      const a = new TestAgent(createMockServices())
      a.startGoalRun({ continuation: false })
      expect(a.testToolExecutorConfig(runShell()).hasUserWordsThisRun()).toBe(true)
    })

    it('自动续跑、中途没人说话：没人开口', () => {
      const a = new TestAgent(createMockServices())
      a.startGoalRun({ continuation: true })
      expect(a.testToolExecutorConfig(runShell()).hasUserWordsThisRun()).toBe(false)
    })

    it('后台回执另起的一轮：不是用户开的头，没人开口', () => {
      const a = new TestAgent(createMockServices())
      a.startGoalRun({ continuation: false })
      expect(a.testToolExecutorConfig(runShell({ internalNotice: true })).hasUserWordsThisRun()).toBe(false)
    })

    it('自动续跑中途用户插话之后：有人开口；静默消息不算', () => {
      const a = new TestAgent(createMockServices())
      a.startGoalRun({ continuation: true })
      const silent = runShell({ pendingUserMessages: [{ message: '点选答题', silent: true }] })
      a.testProcessPendingUserMessages(silent)
      expect(a.testToolExecutorConfig(silent).hasUserWordsThisRun()).toBe(false)

      const spoken = runShell({ pendingUserMessages: [{ message: '把目标改成 X' }] })
      a.testProcessPendingUserMessages(spoken)
      expect(a.testToolExecutorConfig(spoken).hasUserWordsThisRun()).toBe(true)
    })

    it('下一轮开跑时重新算：上一轮的插话不带过来', () => {
      const a = new TestAgent(createMockServices())
      a.startGoalRun({ continuation: true })
      a.testProcessPendingUserMessages(runShell({ pendingUserMessages: [{ message: '改一下' }] }))
      a.startGoalRun({ continuation: true })
      expect(a.testToolExecutorConfig(runShell()).hasUserWordsThisRun()).toBe(false)
    })
  })

  // ==================== 联络开头的那一轮与任务回执 ====================

  describe('这一轮由谁开头 / 任务回执', () => {
    function withSupervisor() {
      const taskSupervisor = { handleRunFinished: vi.fn(), handleNeedsConfirmation: vi.fn(), handleAsking: vi.fn() }
      const services = createMockServices({ taskSupervisor: taskSupervisor as never })
      const a = new TestAgent(services)
      const aiService = services.aiService as unknown as ReturnType<typeof createMockAiService>
      aiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk('收到')
          onDone({ content: '收到', tool_calls: undefined })
          return Promise.resolve()
        }
      )
      return { a, taskSupervisor, aiService }
    }

    it('联络开的头：这一轮做完的事件带上归属；界面开的头没有', async () => {
      const { a, taskSupervisor } = withSupervisor()
      const onComplete = vi.fn()
      a.setCallbacks({ onComplete })

      await a.say('查一下', createMockContext(), { ledBy: 'companion' })
      expect(taskSupervisor.handleRunFinished.mock.calls[0][1]).toMatchObject({ status: 'success', ledBy: 'companion' })
      expect(onComplete.mock.calls[0][3]).toMatchObject({ ledBy: 'companion' })

      await a.say('再看看', createMockContext())
      expect(taskSupervisor.handleRunFinished.mock.calls[1][1].ledBy).toBeUndefined()
      expect(onComplete.mock.calls[1][3]?.ledBy).toBeUndefined()
    })

    it('联络开的头失败时：onError 回调也带上 ledBy', async () => {
      const { a, aiService } = withSupervisor()
      const onError = vi.fn()
      a.setCallbacks({ onError })
      aiService.chatWithToolsStream.mockImplementationOnce(
        (_messages, _tools, _onChunk, _onToolCall, _onDone, onErrorCb) => {
          onErrorCb('boom')
          return Promise.resolve()
        }
      )

      await expect(a.say('会炸的命令', createMockContext(), { ledBy: 'companion' })).rejects.toThrow('boom')
      expect(onError.mock.calls[0][2]).toMatchObject({ ledBy: 'companion' })
    })

    it('补进正在跑的那一轮不改归属', async () => {
      const { a } = withSupervisor()
      a.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [] })

      await a.say('补一句', createMockContext(), { ledBy: 'companion' })

      expect(a.exposeCurrentRun()!.ledBy).toBeUndefined()
    })

    it('向用户提问：带上问题、选项和这一轮的归属交给任务监督', () => {
      const { a, taskSupervisor } = withSupervisor()
      a.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [], ledBy: 'companion' })

      a.testAddStep({ type: 'asking', content: '订哪间？', toolArgs: { question: '订哪间？', options: ['A', 'B'] } })

      expect(taskSupervisor.handleAsking).toHaveBeenCalledWith(undefined, {
        question: '订哪间？', options: ['A', 'B'], ledBy: 'companion',
      })
    })

    const receipt = { body: '任务回执：做完了', footerWhenPresent: '【在场】', footerWhenAway: '【不在场】', footerBesideMessages: '【转答复】', display: '「整理日志」已完成：好了', events: [{ taskId: 'tab-t2', title: '整理日志', status: 'completed' as const }] }

    it('正在回复时回执送进这一轮，收进对话时上墙为回执步骤；用户开的头带「在场」尾巴，界面上只显示给人看的那句', () => {
      const { a } = withSupervisor()
      a.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [], messages: [], taskMessageLog: [], context: createMockContext() })
      ;(a as unknown as { _loopOpen: boolean })._loopOpen = true

      a.deliverTaskReceipt(receipt, { fallbackContext: createMockContext() })

      const run = a.exposeCurrentRun()!
      expect(run.pendingUserMessages).toEqual([
        expect.objectContaining({ message: '任务回执：做完了\n【在场】', silent: true, delivery: { kind: 'receipt', receipt } }),
      ])
      ;(a as unknown as { processPendingUserMessages(r: unknown): void }).processPendingUserMessages(run)
      expect(run.steps.map(s => s.type)).toEqual(['task_receipt'])
      expect(run.steps[0].content).toBe('「整理日志」已完成：好了')
      expect(run.steps[0].receiptEvents).toEqual(receipt.events)
    })

    it('回执自己叫醒的那一轮里用户不在场：送进去的是「不在场」尾巴', () => {
      const { a } = withSupervisor()
      a.injectCurrentRun({
        id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [], internalNotice: true, noticeKind: 'task_receipt',
      })
      ;(a as unknown as { _loopOpen: boolean })._loopOpen = true

      a.deliverTaskReceipt(receipt, { fallbackContext: createMockContext() })

      expect(a.exposeCurrentRun()!.pendingUserMessages[0].message).toBe('任务回执：做完了\n【不在场】')
    })

    it('闲着时另起一轮：开头是回执步骤、没有用户气泡，用调用方给的回调；用户按停过也照送', async () => {
      const { a } = withSupervisor()
      ;(a as unknown as { _dropBackgroundNotices: boolean })._dropBackgroundNotices = true
      const steps: AgentStep[] = []
      const onComplete = vi.fn()
      const callbacks: AgentCallbacks = { onStep: (_id, step) => steps.push(step), onComplete }

      a.deliverTaskReceipt(receipt, { callbacks, fallbackContext: createMockContext({ terminalType: 'assistant' }) })

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalled())
      expect(steps[0].type).toBe('task_receipt')
      expect(steps[0].content).toBe('「整理日志」已完成：好了')
      expect(steps[0].receiptEvents).toEqual(receipt.events)
      expect(steps.some(s => s.type === 'user_task')).toBe(false)
    })

    it('这一轮收场时没来得及收的回执，挪回去等下一轮', () => {
      const { a } = withSupervisor()
      const run = { pendingUserMessages: [
        { message: '任务回执：做完了\n【在场】', silent: true, backgroundNotice: true, delivery: { kind: 'receipt', receipt } },
        { message: '后台结果', silent: true, backgroundNotice: true },
      ] }

      ;(a as unknown as { reclaimUnreadDeliveries(r: unknown): void }).reclaimUnreadDeliveries(run)

      expect(run.pendingUserMessages.map(m => m.message)).toEqual(['后台结果'])
      expect((a as unknown as { _deferredDeliveries: unknown[] })._deferredDeliveries).toEqual([{ kind: 'receipt', receipt }])
    })

    it('回执轮写了最终正文且没调过 talk_to_user：收尾补 proactive_notice 并按上一次说话渠道回调 reply', async () => {
      const { a } = withSupervisor()
      const reply = vi.fn()
      const steps: AgentStep[] = []
      const onComplete = vi.fn()
      const callbacks: AgentCallbacks = { onStep: (_id, step) => steps.push(step), onComplete }

      // 模拟上一轮用户在微信跟联络说话
      await a.run('在微信问一句', createMockContext({ terminalType: 'assistant', remoteChannel: 'wechat' }))
      steps.length = 0
      onComplete.mockReset()

      a.deliverTaskReceipt(receipt, { callbacks, fallbackContext: createMockContext({ terminalType: 'assistant', remoteChannel: 'desktop' }), reply })
      await vi.waitFor(() => expect(onComplete).toHaveBeenCalled())

      const noticeIdx = steps.findIndex(s => s.type === 'proactive_notice')
      const finalIdx = steps.findIndex(s => s.type === 'final_result')
      expect(noticeIdx).toBeGreaterThan(-1)
      expect(finalIdx).toBeGreaterThan(noticeIdx)
      expect(steps[noticeIdx].content).toBe('收到')
      expect(reply).toHaveBeenCalledTimes(1)
      expect(reply).toHaveBeenCalledWith('收到', 'wechat')
    })

    it('回执轮已有 proactive_notice（已调过 talk_to_user）：不再重复补，也不调 reply', () => {
      const { a } = withSupervisor()
      const reply = vi.fn()
      ;(a as unknown as { _deliveryRunOptions: { fallbackContext: AgentContext; reply: typeof reply } })._deliveryRunOptions = {
        fallbackContext: createMockContext(),
        reply,
      }
      a.injectCurrentRun({
        id: 'run-r1',
        isRunning: true,
        internalNotice: true,
        noticeKind: 'task_receipt',
        steps: [{ id: 's1', type: 'proactive_notice', content: '已经说过啦', timestamp: 1 }],
        pendingUserMessages: [],
        messages: [],
        taskMessageLog: [],
        context: createMockContext({ remoteChannel: 'wechat' }),
      })
      const run = a.exposeCurrentRun()!

      ;(a as unknown as { noteReplyGiven(r: unknown, res: unknown): void }).noteReplyGiven(run, { content: '收尾总结' })

      expect(run.steps.filter(s => s.type === 'proactive_notice')).toHaveLength(1)
      expect(reply).not.toHaveBeenCalled()
    })

    it('回执轮无正文 / 被中止 / 普通用户轮：都不补 proactive_notice，不调 reply', () => {
      const { a } = withSupervisor()
      const reply = vi.fn()
      ;(a as unknown as { _deliveryRunOptions: { fallbackContext: AgentContext; reply: typeof reply } })._deliveryRunOptions = {
        fallbackContext: createMockContext(),
        reply,
      }

      // 1) 回执轮无正文
      a.injectCurrentRun({
        id: 'run-empty', isRunning: true, internalNotice: true, noticeKind: 'task_receipt',
        steps: [], pendingUserMessages: [], messages: [], taskMessageLog: [], context: createMockContext(),
      })
      const emptyRun = a.exposeCurrentRun()!
      ;(a as unknown as { noteReplyGiven(r: unknown, res: unknown): void }).noteReplyGiven(emptyRun, { content: '   ' })
      expect(emptyRun.steps.some(s => s.type === 'proactive_notice')).toBe(false)

      // 2) 回执轮被中止
      a.injectCurrentRun({
        id: 'run-abort', isRunning: true, aborted: true, internalNotice: true, noticeKind: 'task_receipt',
        steps: [], pendingUserMessages: [], messages: [], taskMessageLog: [], context: createMockContext(),
      })
      const abortedRun = a.exposeCurrentRun()!
      ;(a as unknown as { noteReplyGiven(r: unknown, res: unknown): void }).noteReplyGiven(abortedRun, { content: '半截话' })
      expect(abortedRun.steps.some(s => s.type === 'proactive_notice')).toBe(false)

      // 3) 普通用户轮
      a.injectCurrentRun({
        id: 'run-user', isRunning: true, internalNotice: false,
        steps: [], pendingUserMessages: [], messages: [], taskMessageLog: [], context: createMockContext(),
      })
      const userRun = a.exposeCurrentRun()!
      ;(a as unknown as { noteReplyGiven(r: unknown, res: unknown): void }).noteReplyGiven(userRun, { content: '正常回复' })
      expect(userRun.steps.some(s => s.type === 'proactive_notice')).toBe(false)

      expect(reply).not.toHaveBeenCalled()
    })

    it('查看步骤：会话里已收工的 + 正在跑这一轮已做过的；这一轮收工并进会话后不重复', () => {
      const { a } = withSupervisor()
      const conv = Conversation.create({ agentKey: 'tab-live', terminalType: 'assistant' }, { id: 'sess_live', createdAt: 1 })
      ;(a as unknown as { _conversation: unknown })._conversation = conv
      const step = (id: string, type: string): AgentStep => ({ id, type, content: id, timestamp: 1 } as AgentStep)
      conv.commitRun({
        runId: 'run0', userRequest: '上一轮', steps: [step('u0', 'user_task'), step('f0', 'final_result')],
        taskMessageLog: [], runMessages: [], taskStatus: 'success', result: '好了',
      })
      const running = { id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [step('u1', 'user_task'), step('t1', 'tool_call')] }
      a.injectCurrentRun(running)

      expect(a.getLiveStepsSnapshot().map(s => s.id)).toEqual(['u0', 'f0', 'u1', 't1'])
      expect(a.getSessionStepsSnapshot().map(s => s.id)).toEqual(['u0', 'f0'])

      // 这一轮收工：步骤并进会话，当前这一轮的引用还在，也不能算两遍
      conv.commitRun({
        runId: 'run-1', userRequest: '这一轮', steps: running.steps,
        taskMessageLog: [], runMessages: [], taskStatus: 'success', result: '好了',
      })
      expect(a.getLiveStepsSnapshot().map(s => s.id)).toEqual(['u0', 'f0', 'u1', 't1'])
    })

    it('结局：刚按停下的立刻算已停止，不等这一轮收工；没做过任何事的没有结局', () => {
      const { a } = withSupervisor()
      const conv = Conversation.create({ agentKey: 'tab-o', terminalType: 'assistant' }, { id: 'sess_o', createdAt: 1 })
      ;(a as unknown as { _conversation: unknown })._conversation = conv
      expect(a.getOutcome()).toBeUndefined()

      a.injectCurrentRun({ id: 'run-1', isRunning: false, aborted: true, pendingUserMessages: [], steps: [] })
      expect(a.getOutcome()).toBe('aborted')

      // 又开了新的一轮：不再沿用上一轮被停的说法
      conv.commitRun({
        runId: 'run0', userRequest: '做完', steps: [], taskMessageLog: [], runMessages: [], taskStatus: 'success', result: '好了',
      })
      a.injectCurrentRun({ id: 'run-2', isRunning: true, aborted: false, pendingUserMessages: [], steps: [] })
      expect(a.getOutcome()).toBe('completed')
      expect(a.getAbortSource()).toBeUndefined()
    })

    it('用户主动停止：记录 abortSource=user 且不被后续重复 abort 覆盖，handleError 中止态按 aborted 上报', () => {
      const { a, taskSupervisor } = withSupervisor()
      const conv = Conversation.create({ agentKey: 'tab-u', terminalType: 'assistant' }, { id: 'sess_u', createdAt: 1 })
      ;(a as unknown as { _conversation: unknown; _agentId: string })._conversation = conv
      ;(a as unknown as { _agentId: string })._agentId = 'tab-u'
      a.injectCurrentRun({
        id: 'run-u',
        originalUserRequest: '查待办',
        isRunning: true,
        aborted: false,
        pendingUserMessages: [],
        steps: [],
        ledBy: 'companion',
        taskMessageLog: [],
        messages: [],
        context: { terminalOutput: [] },
      })

      expect(a.abort('user')).toBe(true)
      expect(a.abort('system')).toBe(false)
      expect(a.getOutcome()).toBe('aborted')
      expect(a.getAbortSource()).toBe('user')

      const run = a.exposeCurrentRun()!
      ;(a as unknown as { handleError(r: unknown, err: unknown): void }).handleError(run, new Error('连接已断开'))
      expect(taskSupervisor.handleRunFinished).toHaveBeenCalledWith('tab-u', expect.objectContaining({
        status: 'aborted',
        abortSource: 'user',
        ledBy: 'companion',
      }))
    })

    it('会话重置之后，遗留的上一轮不算在眼下这场里（步骤、结局都不带出来）', () => {
      const { a } = withSupervisor()
      const step = (id: string, type: string): AgentStep => ({ id, type, content: id, timestamp: 1 } as AgentStep)
      a.injectCurrentRun({ id: 'run-1', isRunning: false, aborted: true, pendingUserMessages: [], steps: [step('u1', 'user_task')] })
      // 没有会话（刚重置 / 还没开）
      expect(a.getLiveStepsSnapshot()).toEqual([])
      expect(a.getOutcome()).toBeUndefined()
    })

    it('运行状态带上这一轮是谁开的头', () => {
      const { a } = withSupervisor()
      a.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [], ledBy: 'companion' })
      expect(a.getRunStatus()?.ledBy).toBe('companion')

      a.injectCurrentRun({ id: 'run-2', isRunning: true, pendingUserMessages: [], steps: [] })
      expect(a.getRunStatus()).not.toHaveProperty('ledBy')
    })
  })

  // ==================== 说一句：补进当前一轮还是开新一轮 ====================

  describe('say', () => {
    it('正在跑时补进当前一轮，立即返回，不开新一轮', async () => {
      agent.injectCurrentRun({
        id: 'run-1',
        isRunning: true,
        executionPhase: 'executing_command',
        pendingUserMessages: [],
        steps: [],
      })

      const said = await agent.say('顺便看下日志', createMockContext({ images: ['data:image/png;base64,AA'] }))

      expect(said).toEqual({ outcome: 'supplemented' })
      const run = agent.exposeCurrentRun()!
      expect(run.steps.map(s => s.type)).toEqual(['user_supplement'])
      expect(run.pendingUserMessages[0].message).toBe('顺便看下日志')
      expect(run.pendingUserMessages[0].images).toEqual(['data:image/png;base64,AA'])
    })

    it('补话时不改执行档', async () => {
      agent.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [] })
      const before = agent.executionMode

      await agent.say('补一句', createMockContext(), { config: { executionMode: before === 'free' ? 'strict' : 'free' } })

      expect(agent.executionMode).toBe(before)
    })

    it('空闲时开新一轮并带上执行档，返回这一轮的结果', async () => {
      const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
      aiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk('好了')
          onDone({ content: '好了', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const said = await agent.say('做件事', createMockContext(), { config: { executionMode: 'free' } })

      expect(said).toEqual({ outcome: 'ran', result: '好了' })
      expect(agent.executionMode).toBe('free')
    })

    it('说话的一方不知道窗口：接着用这场上一轮的窗格；知道就用它说的', async () => {
      const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
      aiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onDone({ content: 'ok', tool_calls: undefined })
          return Promise.resolve()
        }
      )
      expect(agent.withKnownPane(createMockContext({ ptyId: undefined })).ptyId).toBeUndefined()

      await agent.run('先做一件', createMockContext({ ptyId: 'pty-a' }))

      const pty = agent.exposeServices().ptyService as unknown as { hasInstance: ReturnType<typeof vi.fn> }
      pty.hasInstance = vi.fn().mockReturnValue(true)
      expect(agent.withKnownPane(createMockContext({ ptyId: undefined })).ptyId).toBe('pty-a')
      expect(agent.withKnownPane(createMockContext({ ptyId: 'pty-b' })).ptyId).toBe('pty-b')

      pty.hasInstance.mockReturnValue(false)
      expect(agent.withKnownPane(createMockContext({ ptyId: undefined })).ptyId).toBeUndefined()
    })
  })

  describe('adoptPane', () => {
    it('这一轮还没有窗时用界面刚开的窗；已经有窗不动', () => {
      agent.injectCurrentRun({ id: 'run-1', isRunning: true, pendingUserMessages: [], steps: [], context: createMockContext({ ptyId: undefined }) })
      expect(agent.adoptPane('pty-new')).toBe(true)
      expect(agent.exposeCurrentRun()!.ptyId).toBe('pty-new')
      expect(agent.adoptPane('pty-other')).toBe(false)
      expect(agent.exposeCurrentRun()!.ptyId).toBe('pty-new')
    })
  })

  // ==================== 工具确认 ====================

  describe('confirmToolCall', () => {
    it('should return false when not running', () => {
      expect(agent.confirmToolCall('tool-1', true)).toBe(false)
    })
  })

  // ==================== 清理 ====================

  describe('cleanup', () => {
    it('should not throw when no run exists', () => {
      expect(() => agent.cleanup()).not.toThrow()
    })
  })

  // ==================== tool_call 结果回填 ====================
  // 这组测试确保 UI 能按"执行结果"给 tool_call 左竖条着色：
  //   - 失败 → 红（exec-failed）
  //   - 成功 → 无特殊色（success=true，但视觉上不加竖条）
  // 避免此前"风险色红"被误读为"执行失败"。
  describe('finalizeToolCallStep', () => {
    // 构造一个最小化的 fake run，让 addStep/updateStep 可以工作
    function makeFakeRun(): any {
      return {
        id: 'fake-run',
        steps: [],
        pendingPreToolCallStepIds: undefined,
        pendingPreToolCallText: undefined,
        activeToolCallStepIds: undefined
      }
    }

    it('should backfill success=false onto the registered tool_call step', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const toolCallId = 'tc-fail'
      const step = agent.testAddStep({
        type: 'tool_call',
        content: 'running...',
        toolName: 'execute_command',
        isStreaming: true
      })
      // 模拟 wrapExecutorConfigForToolCall 完成登记
      run.activeToolCallStepIds = new Map<string, string>([[toolCallId, step.id]])

      agent.testFinalizeToolCallStep(run, toolCallId, false)

      expect(run.activeToolCallStepIds.has(toolCallId)).toBe(false)
      expect(step.success).toBe(false)
      expect(step.isStreaming).toBe(false)
    })

    it('should backfill success=true onto pending pre-created tool_call step when executor never re-addStep', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const toolCallId = 'tc-orphan'
      const step = agent.testAddStep({
        type: 'tool_call',
        content: 'pre-created',
        toolName: 'execute_command',
        isStreaming: true
      })
      run.pendingPreToolCallStepIds = new Map<string, string>([[toolCallId, step.id]])
      run.pendingPreToolCallText = new Map<string, string>([[toolCallId, 'pre-created']])

      agent.testFinalizeToolCallStep(run, toolCallId, true)

      expect(run.pendingPreToolCallStepIds.has(toolCallId)).toBe(false)
      expect(run.pendingPreToolCallText.has(toolCallId)).toBe(false)
      expect(step.success).toBe(true)
      expect(step.isStreaming).toBe(false)
    })

    it('should be a no-op when no tool_call step is registered', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)
      expect(() => agent.testFinalizeToolCallStep(run, 'nonexistent', false)).not.toThrow()
    })
  })

  // ==================== tool_result step 配对（按 toolCallId） ====================
  // 这组测试覆盖之前的 bug：同一批次中多次同名工具调用时，因为 ensureToolResultStep
  // 按 toolName 去重导致只有第 1 个 result 卡能显示。修复后改用 toolCallId 配对。
  describe('ensureToolResultStep (toolCallId 配对)', () => {
    function makeFakeRun(): any {
      return {
        id: 'fake-run',
        steps: [],
        pendingPreToolCallStepIds: undefined,
        pendingPreToolCallText: undefined,
        activeToolCallStepIds: undefined
      }
    }

    function makeToolCall(id: string, name: string, args: Record<string, unknown> = {}) {
      return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } } as any
    }

    it('should emit one tool_result per call when same-named tool is invoked multiple times in a batch', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const baseline = run.steps.length
      const tcA = makeToolCall('tc-a', 'exec', { command: 'ls' })
      const tcB = makeToolCall('tc-b', 'exec', { command: 'pwd' })
      const tcC = makeToolCall('tc-c', 'exec', { command: 'whoami' })

      // 工具自己未 emit tool_result（exec 成功路径就是这种），由 ensureToolResultStep 兜底
      agent.testEnsureToolResultStep(run, baseline, tcA, { success: true, output: 'fileA' })
      agent.testEnsureToolResultStep(run, baseline, tcB, { success: true, output: 'fileB' })
      agent.testEnsureToolResultStep(run, baseline, tcC, { success: true, output: 'fileC' })

      const results = run.steps.filter((s: any) => s.type === 'tool_result')
      expect(results).toHaveLength(3)
      expect(results.map((s: any) => s.toolCallId)).toEqual(['tc-a', 'tc-b', 'tc-c'])
      expect(results.map((s: any) => s.toolResult)).toEqual(['fileA', 'fileB', 'fileC'])
      expect(results.every((s: any) => s.success === true)).toBe(true)
    })

    it('should backfill success precisely per toolCallId in a parallel mixed-result batch', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const baseline = run.steps.length
      const tcA = makeToolCall('tc-a', 'read_file', { path: '/a' })
      const tcB = makeToolCall('tc-b', 'read_file', { path: '/b' })
      const tcC = makeToolCall('tc-c', 'read_file', { path: '/c' })

      // 模拟工具自己 emit 的 tool_result 卡（read_file 走这条路径），都是 success=undefined
      // 由 wrapExecutorConfigForToolCall 给 toolCallId 盖戳；这里直接显式带上模拟
      agent.testAddStep({ type: 'tool_result', content: '✅', toolName: 'read_file', toolCallId: 'tc-a', toolResult: 'A content' })
      agent.testAddStep({ type: 'tool_result', content: '❌', toolName: 'read_file', toolCallId: 'tc-b', toolResult: 'ENOENT' })
      agent.testAddStep({ type: 'tool_result', content: '✅', toolName: 'read_file', toolCallId: 'tc-c', toolResult: 'C content' })

      // A 完成（成功）→ 只回填 tc-a 那张，不会污染 tc-b / tc-c
      agent.testEnsureToolResultStep(run, baseline, tcA, { success: true, output: 'A content' })
      // B 完成（失败）→ 只回填 tc-b 那张
      agent.testEnsureToolResultStep(run, baseline, tcB, { success: false, error: 'ENOENT' })
      // C 完成（成功）→ 只回填 tc-c 那张
      agent.testEnsureToolResultStep(run, baseline, tcC, { success: true, output: 'C content' })

      const results = run.steps.filter((s: any) => s.type === 'tool_result')
      expect(results).toHaveLength(3)
      const byId = Object.fromEntries(results.map((s: any) => [s.toolCallId, s.success]))
      expect(byId).toEqual({ 'tc-a': true, 'tc-b': false, 'tc-c': true })
    })

    it('should fall back to toolName matching when an existing step has no toolCallId (legacy compat)', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const baseline = run.steps.length
      const tc = makeToolCall('tc-legacy', 'read_file', { path: '/x' })

      // 模拟老版本的 step，只有 toolName，没有 toolCallId
      agent.testAddStep({ type: 'tool_result', content: '✅', toolName: 'read_file', toolResult: 'legacy' })

      agent.testEnsureToolResultStep(run, baseline, tc, { success: true, output: 'legacy' })

      // 不应再追加新 tool_result（按 toolName 退化匹配命中），且 success 被回填
      const results = run.steps.filter((s: any) => s.type === 'tool_result')
      expect(results).toHaveLength(1)
      expect(results[0].success).toBe(true)
    })

    it('wrapExecutorConfigForToolCall stamps toolCallId on tool_call / tool_result steps automatically', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const tc = makeToolCall('tc-stamp', 'exec', { command: 'date' })

      // 构造一个最小可用的 base ToolExecutorConfig：只关心 addStep / updateStep 两个钩子
      const base = {
        addStep: (step: any) => agent.testAddStep(step),
        updateStep: (id: string, patch: any) => {
          const target = run.steps.find((s: any) => s.id === id)
          if (target) Object.assign(target, patch)
        },
        // 其他字段对本测试无关，置空即可
        isAborted: () => false,
        waitForConfirmation: () => Promise.resolve(true)
      }

      const wrapped = agent.testWrapExecutorConfigForToolCall(run, tc, base)
      // tool_call 类型应被自动盖戳
      const callStep = wrapped.addStep({ type: 'tool_call', content: 'running', toolName: 'exec' })
      expect(callStep.toolCallId).toBe('tc-stamp')
      // tool_result 类型也应被盖戳
      const resultStep = wrapped.addStep({ type: 'tool_result', content: '✅', toolName: 'exec' })
      expect(resultStep.toolCallId).toBe('tc-stamp')
      // 其他类型不应被改动
      const msgStep = wrapped.addStep({ type: 'message', content: 'hello' })
      expect(msgStep.toolCallId).toBeUndefined()
    })

    it('should not overwrite an existing toolCallId set by the tool implementation', () => {
      const run = makeFakeRun()
      agent.injectCurrentRun(run)

      const tc = makeToolCall('tc-outer', 'exec')
      const base = {
        addStep: (step: any) => agent.testAddStep(step),
        updateStep: () => {},
        isAborted: () => false,
        waitForConfirmation: () => Promise.resolve(true)
      }

      const wrapped = agent.testWrapExecutorConfigForToolCall(run, tc, base)
      const step = wrapped.addStep({ type: 'tool_call', content: 'x', toolName: 'exec', toolCallId: 'tc-inner' })
      expect(step.toolCallId).toBe('tc-inner')
    })
  })

  // ==================== 串行标准路径的统一超时赛跑 ====================
  // 覆盖缺口：executeToolSingle 此前直调 executeToolWithChecks、无超时包装，
  // 串行单工具不 settle 则回合永不结束。接入 raceToolExecution（与流式执行器、
  // 批量路径同口径）后：正常完成走原结果；超时产出「结果未知」结果收尾；
  // 中止产出中止结果；超时后迟到的结果不写回已收尾的回合。
  describe('executeToolSingle (统一超时赛跑)', () => {
    function makeRun(): any {
      return {
        id: 'fake-run',
        steps: [],
        messages: [],
        taskMessageLog: [],
        requestId: undefined,
        aborted: false,
        abortController: new AbortController(),
        pendingPreToolCallStepIds: undefined,
        pendingPreToolCallText: undefined,
        activeToolCallStepIds: undefined
      }
    }

    function makeToolCall(id = 'tc-single', name = 'read_file') {
      return { id, type: 'function', function: { name, arguments: '{"path":"/tmp/x"}' } } as any
    }

    function toolMessages(run: any) {
      return run.messages.filter((m: any) => m.role === 'tool')
    }

    it('passes through the real result when the tool settles in time', async () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      agent.stubExecuteToolWithChecks(async () => ({
        result: { success: true, output: 'file-body' },
        toolArgs: { path: '/tmp/x' }
      }))

      await agent.testExecuteToolSingle(run, makeToolCall(), {})

      const tools = toolMessages(run)
      expect(tools).toHaveLength(1)
      expect(tools[0].tool_call_id).toBe('tc-single')
      expect(tools[0].content).toBe('file-body')
    })

    it('finishes the turn with an unknown-outcome result when the tool never settles (timeout)', async () => {
      vi.useFakeTimers()
      try {
        const run = makeRun()
        agent.injectCurrentRun(run)
        agent.stubExecuteToolWithChecks(() => new Promise(() => {}))

        const pending = agent.testExecuteToolSingle(run, makeToolCall(), {})
        await vi.advanceTimersByTimeAsync(600_000)
        await pending

        const tools = toolMessages(run)
        expect(tools).toHaveLength(1)
        expect(tools[0].content).toContain('最终结果未知')
      } finally {
        vi.useRealTimers()
      }
    })

    it('finishes with an aborted result when the run is aborted mid-flight', async () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      agent.stubExecuteToolWithChecks(() => new Promise(() => {}))

      const pending = agent.testExecuteToolSingle(run, makeToolCall(), {})
      run.abortController.abort()
      await pending

      const tools = toolMessages(run)
      expect(tools).toHaveLength(1)
      expect(tools[0].content).toContain('操作已中止')
      expect(tools[0].content).not.toContain('最终结果未知')
    })

    it('drops a late tool result instead of writing it back after timeout', async () => {
      vi.useFakeTimers()
      try {
        const run = makeRun()
        agent.injectCurrentRun(run)
        let resolveLate!: (value: any) => void
        agent.stubExecuteToolWithChecks(() => new Promise(resolve => { resolveLate = resolve }))

        const pending = agent.testExecuteToolSingle(run, makeToolCall(), {})
        await vi.advanceTimersByTimeAsync(600_000)
        await pending
        expect(toolMessages(run)).toHaveLength(1)

        resolveLate({ result: { success: true, output: 'late-body' }, toolArgs: {} })
        await vi.advanceTimersByTimeAsync(1_000)

        const tools = toolMessages(run)
        expect(tools).toHaveLength(1)
        expect(tools[0].content).toContain('最终结果未知')
        expect(tools[0].content).not.toContain('late-body')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ==================== 工具返回图片的延迟注入 ====================
  // 这组测试覆盖之前的 bug：多个 read_file 并行返回图片时，旧实现立即在每个
  // tool 消息后 push 一条 user 消息，导致 user 夹在同批 tool 消息之间，
  // 触发 DeepSeek "insufficient tool messages following tool_calls message" 校验错误。
  // 修复后：图片暂存到 pendingToolImages，由 flushPendingToolImages 在批次结束时
  // 合并为单条 user 消息追加到所有 tool 消息之后。
  describe('processToolResult + flushPendingToolImages (image deferral)', () => {
    function makeRun(): any {
      return {
        id: 'fake-run',
        steps: [],
        messages: [],
        taskMessageLog: [],
        requestId: undefined
      }
    }

    function makeToolCall(id: string, name: string) {
      return { id, type: 'function', function: { name, arguments: '{}' } } as any
    }

    it('should NOT push image user-message immediately; accumulate in pendingToolImages', () => {
      const run = makeRun()
      const tc = makeToolCall('tc-a', 'read_file')

      agent.testProcessToolResult(run, tc, {
        success: true,
        output: 'ok',
        images: ['data:image/png;base64,AAAA']
      })

      // tool 消息已 push，但 user 图片消息没有
      expect(run.messages).toHaveLength(1)
      expect(run.messages[0]).toMatchObject({ role: 'tool', tool_call_id: 'tc-a' })
      expect(run.pendingToolImages).toEqual(['data:image/png;base64,AAAA'])
    })

    it('should preserve OpenAI tool_calls protocol when multiple tools return images in one batch', () => {
      const run = makeRun()
      // 模拟一批 assistant.tool_calls 已经 push 过
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc-a', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'tc-b', type: 'function', function: { name: 'read_file', arguments: '{}' } }
        ]
      })

      // 两个工具依次完成，每个都返回图片
      agent.testProcessToolResult(run, makeToolCall('tc-a', 'read_file'), {
        success: true, output: 'ok-a', images: ['data:image/png;base64,AAA']
      })
      agent.testProcessToolResult(run, makeToolCall('tc-b', 'read_file'), {
        success: true, output: 'ok-b', images: ['data:image/png;base64,BBB']
      })

      // 此时 messages 中只能是 assistant → tool_a → tool_b（user 还没注入）
      expect(run.messages.map((m: any) => m.role)).toEqual(['assistant', 'tool', 'tool'])
      expect(run.pendingToolImages).toEqual(['data:image/png;base64,AAA', 'data:image/png;base64,BBB'])

      // 批次结束 flush
      agent.testFlushPendingToolImages(run)

      // 最终序列：assistant → tool → tool → user(合并的图片)
      // 关键：两条 tool 消息之间没有 user 消息，DeepSeek API 才会接受
      expect(run.messages.map((m: any) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
      const userMsg = run.messages[3]
      expect(userMsg.images).toEqual(['data:image/png;base64,AAA', 'data:image/png;base64,BBB'])
      expect(run.pendingToolImages).toEqual([])
    })

    it('should not write images to taskMessageLog (they are too large to persist)', () => {
      const run = makeRun()
      agent.testProcessToolResult(run, makeToolCall('tc-a', 'read_file'), {
        success: true, output: 'ok', images: ['data:image/png;base64,large']
      })
      agent.testFlushPendingToolImages(run)

      const userInLog = run.taskMessageLog.find((m: any) => m.role === 'user')
      expect(userInLog).toBeDefined()
      expect(userInLog.images).toBeUndefined()
      expect(userInLog.content).toBeTruthy()
    })

    it('flushPendingToolImages should be idempotent (no-op when pending is empty)', () => {
      const run = makeRun()

      agent.testFlushPendingToolImages(run)
      expect(run.messages).toEqual([])

      agent.testProcessToolResult(run, makeToolCall('tc-a', 'read_file'), {
        success: true, output: 'ok', images: ['data:image/png;base64,CCC']
      })
      agent.testFlushPendingToolImages(run)
      const lengthAfterFirst = run.messages.length

      // 再 flush 一次，不应再产生 user 消息
      agent.testFlushPendingToolImages(run)
      expect(run.messages).toHaveLength(lengthAfterFirst)
    })

    it('should not flush when no tool returns images', () => {
      const run = makeRun()
      agent.testProcessToolResult(run, makeToolCall('tc-a', 'execute_command'), {
        success: true, output: 'plain text output'
      })
      agent.testFlushPendingToolImages(run)

      expect(run.messages.map((m: any) => m.role)).toEqual(['tool'])
      // 无图片场景下不需要初始化 pendingToolImages（undefined 或空数组都视为"无暂存"）
      expect(run.pendingToolImages?.length ?? 0).toBe(0)
    })

    it('should drop images and inject "no vision" hint when current profile lacks vision capability', () => {
      // 当前 profile 不支持视觉时，flushPendingToolImages 应剥图但仍 push 一条 user 提示，
      // 让 AI 主动告知用户切换视觉模型，避免它凭文件名/上下文瞎编内容
      const noVisionConfig = {
        ...createMockConfigService(),
        hasVisionCapability: vi.fn().mockReturnValue(false)
      }
      const noVisionAgent = new TestAgent(createMockServices({ configService: noVisionConfig as any }))
      const run = makeRun()
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc-a', type: 'function', function: { name: 'read_file', arguments: '{}' } }
        ]
      })
      noVisionAgent.testProcessToolResult(run, makeToolCall('tc-a', 'read_file'), {
        success: true, output: 'ok', images: ['data:image/png;base64,AAA', 'data:image/png;base64,BBB']
      })
      noVisionAgent.testFlushPendingToolImages(run)

      // 序列：assistant → tool → user(无视觉提示，不带 images)
      expect(run.messages.map((m: any) => m.role)).toEqual(['assistant', 'tool', 'user'])
      const userMsg = run.messages[2]
      expect(userMsg.images).toBeUndefined()
      expect(userMsg.content).toBeTruthy()
      expect(userMsg._systemInjected).toBe(true)
    })

    it('should mark vision-mode tool image messages as _systemInjected', () => {
      // 系统注入的 user 消息必须打 _systemInjected 标记，
      // 否则 splitMessagesIntoTasks 会把它当作任务边界，把同一个 task 切碎，
      // 造成「孤儿 tool」违规序列
      const run = makeRun()
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc-a', type: 'function', function: { name: 'read_file', arguments: '{}' } }
        ]
      })
      agent.testProcessToolResult(run, makeToolCall('tc-a', 'read_file'), {
        success: true, output: 'ok', images: ['data:image/png;base64,CCC']
      })
      agent.testFlushPendingToolImages(run)
      const userMsg = run.messages.find((m: any) => m.role === 'user')
      expect(userMsg?._systemInjected).toBe(true)
    })

    it('should batch-prune older _systemInjected tool images once above high water (8) down to low water (3) while preserving user images', () => {
      const run = makeRun()
      // 用户自己发送的图片必须始终保留
      run.messages.push({
        role: 'user',
        content: '帮我看一下这个界面',
        images: ['data:image/png;base64,USER_IMG']
      })

      const pushShot = (i: number) => {
        run.messages.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: `tc-${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }
          ]
        })
        agent.testProcessToolResult(run, makeToolCall(`tc-${i}`, 'read_file'), {
          success: true,
          output: `shot-${i}`,
          images: [`data:image/png;base64,SHOT_${i}`]
        })
        agent.testFlushPendingToolImages(run)
      }

      // 高水位（8 张）以内不提前裁剪，以保住 Prompt Cache 前缀
      for (let i = 1; i <= 8; i++) {
        pushShot(i)
      }

      expect(run.messages[0].images).toEqual(['data:image/png;base64,USER_IMG'])
      const beforeOverflow = run.messages.filter((m: any) => m.role === 'user' && m._systemInjected)
      expect(beforeOverflow).toHaveLength(8)
      for (let i = 0; i < 8; i++) {
        expect(beforeOverflow[i].images).toEqual([`data:image/png;base64,SHOT_${i + 1}`])
      }

      // 超过高水位（第 9 张）时一次性裁剪到低水位（仅保留最新 3 张）
      pushShot(9)

      // 用户图片未被触碰
      expect(run.messages[0].images).toEqual(['data:image/png;base64,USER_IMG'])

      const injected = run.messages.filter((m: any) => m.role === 'user' && m._systemInjected)
      expect(injected).toHaveLength(9)
      // 前 6 张较早的工具截图已批量剥离
      for (let i = 0; i < 6; i++) {
        expect(injected[i].images).toBeUndefined()
        expect(injected[i].content).toContain('[更早的工具截图已省略]')
      }
      // 最近 3 张保留
      expect(injected[6].images).toEqual(['data:image/png;base64,SHOT_7'])
      expect(injected[7].images).toEqual(['data:image/png;base64,SHOT_8'])
      expect(injected[8].images).toEqual(['data:image/png;base64,SHOT_9'])
    })
  })

  describe('同一失败连着重复', () => {
    function makeRun(): any {
      return {
        id: 'fake-run',
        steps: [],
        messages: [],
        taskMessageLog: [],
        requestId: undefined,
      }
    }

    function makeToolCall(id: string) {
      return { id, type: 'function', function: { name: 'exec', arguments: '{}' } }
    }

    const sameArgs = { command: 'node -e "x"' }

    it('五次相同失败不夹进 tool 消息中间，这批写完才补一句；接着再失败不再补', () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      for (let i = 0; i < 5; i++) {
        agent.testProcessToolResult(
          run,
          makeToolCall(`tc-${i}`),
          { success: false, output: '', error: 'boom' },
          sameArgs,
        )
      }

      expect(run.messages.map((m: any) => m.role)).toEqual(['tool', 'tool', 'tool', 'tool', 'tool'])
      expect(run.pendingRepeatNotices).toHaveLength(1)

      agent.testFlushRepeatNotices(run)

      expect(run.messages.map((m: any) => m.role)).toEqual(['tool', 'tool', 'tool', 'tool', 'tool', 'user'])
      expect(run.messages[5]._systemInjected).toBe(true)
      expect(run.messages[5].content).toContain('exec')
      expect(run.messages[5].content).toContain('5')
      expect(run.taskMessageLog[5]).toMatchObject({ role: 'user', _systemInjected: true })
      expect(run.pendingRepeatNotices).toBeUndefined()
      expect(run.steps.some((s: any) => s.content?.includes('5'))).toBe(true)

      agent.testProcessToolResult(
        run,
        makeToolCall('tc-5'),
        { success: false, output: '', error: 'boom' },
        sameArgs,
      )
      agent.testFlushRepeatNotices(run)
      expect(run.messages.filter((m: any) => m.role === 'user')).toHaveLength(1)
    })

    it('同一个工具用两组参数交替失败，点明时不把名字说两遍', () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      const argsA = { command: 'node -e "a"' }
      const argsB = { command: 'node -e "b"' }
      for (let i = 0; i < 3; i++) {
        agent.testProcessToolResult(run, makeToolCall(`a-${i}`), { success: false, output: '', error: 'boom' }, argsA)
        agent.testProcessToolResult(run, makeToolCall(`b-${i}`), { success: false, output: '', error: 'boom' }, argsB)
      }
      agent.testFlushRepeatNotices(run)
      const notice = run.messages.find((m: any) => m.role === 'user')
      expect(notice.content).toContain('两组不同的参数')
      expect(notice.content).not.toContain('「exec」和「exec」')
    })

    it('命令还在跑，不记成失败；终端忙、这次没启动，算失败', () => {
      const running = makeRun()
      agent.injectCurrentRun(running)
      for (let i = 0; i < 5; i++) {
        agent.testProcessToolResult(
          running,
          makeToolCall(`tc-${i}`),
          { success: true, output: 'still going', isRunning: true },
          sameArgs,
        )
      }
      expect(running.pendingRepeatNotices).toBeUndefined()

      const busy = makeRun()
      agent.injectCurrentRun(busy)
      for (let i = 0; i < 5; i++) {
        agent.testProcessToolResult(
          busy,
          makeToolCall(`busy-${i}`),
          { success: false, output: '', error: '终端正在执行命令', isRunning: true },
          sameArgs,
        )
      }
      expect(busy.pendingRepeatNotices).toHaveLength(1)
    })

    it('这批工具结果还没写全时不插话，写全之后补在最后', () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      const ids = ['tc-0', 'tc-1', 'tc-2', 'tc-3', 'tc-4', 'tc-5']
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'exec', arguments: '{}' } })),
      })
      for (let i = 0; i < 5; i++) {
        agent.testProcessToolResult(
          run,
          makeToolCall(ids[i]),
          { success: false, output: '', error: 'boom' },
          sameArgs,
        )
      }
      agent.testFlushRepeatNotices(run)
      expect(run.messages.some((m: any) => m.role === 'user')).toBe(false)
      expect(run.pendingRepeatNotices).toHaveLength(1)

      run.messages.push({ role: 'tool', tool_call_id: 'tc-5', content: 'boom' })
      agent.testFlushRepeatNotices(run)
      expect(run.messages.map((m: any) => m.role)).toEqual([
        'assistant', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool', 'user',
      ])
    })

    it('调用方没带上参数时，按模型原文判断是不是同一次', () => {
      const run = makeRun()
      agent.injectCurrentRun(run)
      for (let i = 0; i < 5; i++) {
        agent.testProcessToolResult(
          run,
          {
            id: `raw-${i}`,
            type: 'function',
            function: { name: 'exec', arguments: JSON.stringify({ command: `node -e "${i}"` }) },
          },
          { success: false, output: '', error: 'boom' },
          {},
        )
      }
      expect(run.pendingRepeatNotices).toBeUndefined()
    })
  })
})

// ==================== Agent run 方法测试 ====================

describe('Agent run method', () => {
  let agent: TestAgent
  let mockServices: AgentServices
  let mockAiService: ReturnType<typeof createMockAiService>
  let mockPtyService: ReturnType<typeof createMockPtyService>

  beforeEach(() => {
    vi.clearAllMocks()
    mockAiService = createMockAiService()
    mockPtyService = createMockPtyService()
    mockServices = createMockServices({
      aiService: mockAiService as any,
      ptyService: mockPtyService as any
    })
    agent = new TestAgent(mockServices)
  })

  describe('run lifecycle', () => {
    it('should throw if already running', async () => {
      // 模拟一个简单的 AI 响应
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, onDone) => {
          // 延迟完成以模拟运行状态
          setTimeout(() => {
            onDone({ content: 'Done', tool_calls: undefined })
          }, 100)
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      const promise1 = agent.run('First task', context)
      
      // 立即尝试第二次运行应该抛出错误
      await expect(agent.run('Second task', context)).rejects.toThrow('Agent is already running')
      
      // 等待第一个运行完成
      await promise1
    })

    it('should return AI response content', async () => {
      const expectedResponse = 'Task completed successfully'
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk(expectedResponse)
          onDone({ content: expectedResponse, tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      const result = await agent.run('Test task', context)
      
      expect(result).toBe(expectedResponse)
    })

    it('should set up output listener', async () => {
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, onDone) => {
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      await agent.run('Test task', context)
      
      // 验证 onData 被调用来设置监听器
      expect(mockPtyService.onData).toHaveBeenCalled()
    })

    it('should handle errors during execution', async () => {
      const errorMessage = 'AI service error'
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, _onDone, onError) => {
          onError(errorMessage)
          return Promise.reject(new Error(errorMessage))
        }
      )

      const context = createMockContext()
      
      await expect(agent.run('Test task', context)).rejects.toThrow(errorMessage)
    })

    it('should call onComplete callback on success', async () => {
      const onComplete = vi.fn()
      const expectedResponse = 'Task done'
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk(expectedResponse)
          onDone({ content: expectedResponse, tool_calls: undefined })
          return Promise.resolve()
        }
      )

      agent.setCallbacks({ onComplete })
      
      const context = createMockContext()
      await agent.run('Test task', context)
      
      expect(onComplete).toHaveBeenCalled()
    })

    it('收场时还没领的伙计敲门不交回界面当成用户要说的话', async () => {
      const onComplete = vi.fn()
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          const run = (agent as any).currentRun
          run.pendingUserMessages.push({ message: '[伙计 a 完成]', silent: true, subAgentKnock: true })
          run.pendingUserMessages.push({ message: '用户排队的话' })
          run.aborted = true
          onChunk('x')
          onDone({ content: 'x', tool_calls: undefined })
          return Promise.resolve()
        }
      )
      agent.setCallbacks({ onComplete })
      await agent.run('Test task', createMockContext())
      expect(onComplete).toHaveBeenCalled()
      const handed = onComplete.mock.calls[0][2] as Array<{ message: string }>
      expect(handed.map(m => m.message)).toEqual(['用户排队的话'])
    })

    it('should call onError callback on failure', async () => {
      const onError = vi.fn()
      const errorMessage = 'Test error'
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, _onDone, onErrorCb) => {
          onErrorCb(errorMessage)
          return Promise.reject(new Error(errorMessage))
        }
      )

      agent.setCallbacks({ onError })
      
      const context = createMockContext()
      
      try {
        await agent.run('Test task', context)
      } catch {
        // 预期抛出错误
      }
      
      expect(onError).toHaveBeenCalled()
    })
  })

  describe('interrupt keeps the partial reply', () => {
    function streamScript(
      turns: Array<(onChunk: (chunk: string) => void, onDone: (result: Record<string, unknown>) => void) => void>
    ) {
      const seen: Array<Array<{ role: string; content?: string; reasoning_content?: string }>> = []
      mockAiService.chatWithToolsStream.mockImplementation(
        (messages: Array<{ role: string; content?: string; reasoning_content?: string }>, _tools, onChunk, _onToolCall, onDone) => {
          seen.push(messages.map(m => ({
            role: m.role,
            content: m.content,
            reasoning_content: m.reasoning_content
          })))
          const turn = turns[seen.length - 1]
          if (!turn) throw new Error(`unexpected model call #${seen.length}`)
          turn(onChunk, onDone)
          return Promise.resolve()
        }
      )
      return seen
    }

    it('puts the interrupted reply before the user supplement on the next request', async () => {
      const partial = '收到，来一次真正的深度测试'
      const seen = streamScript([
        (onChunk, onDone) => {
          onChunk(partial)
          agent.addUserMessage('算了不做了')
          onDone({ content: partial, aborted: true, reasoning_content: '想了想' })
        },
        (_onChunk, onDone) => {
          onDone({ content: '停在这' })
        }
      ])

      await agent.run('深度测试下', createMockContext())

      expect(seen).toHaveLength(2)
      const second = seen[1]
      const assistantIdx = second.findIndex(m => m.role === 'assistant' && m.content === partial)
      const userIdx = second.findIndex(m => m.role === 'user' && (m.content || '').includes('算了不做了'))
      expect(assistantIdx).toBeGreaterThanOrEqual(0)
      expect(userIdx).toBeGreaterThan(assistantIdx)
      expect(second[assistantIdx].reasoning_content).toBe('想了想')
    })

    it('keeps streamed text when the abort result omits content', async () => {
      const partial = '派 5 个伙计并行开工'
      const seen = streamScript([
        (onChunk, onDone) => {
          onChunk(partial)
          agent.addUserMessage('算了不做了')
          onDone({ aborted: true })
        },
        (_onChunk, onDone) => {
          onDone({ content: '停在这' })
        }
      ])

      await agent.run('深度测试下', createMockContext())

      const second = seen[1]
      const assistantIdx = second.findIndex(m => m.role === 'assistant' && (m.content || '').includes(partial))
      const userIdx = second.findIndex(m => m.role === 'user' && (m.content || '').includes('算了不做了'))
      expect(assistantIdx).toBeGreaterThanOrEqual(0)
      expect(userIdx).toBeGreaterThan(assistantIdx)
    })

    it('does not insert an empty assistant message when nothing was said', async () => {
      const seen = streamScript([
        (_onChunk, onDone) => {
          agent.addUserMessage('算了不做了')
          onDone({ aborted: true })
        },
        (_onChunk, onDone) => {
          onDone({ content: '停在这' })
        }
      ])

      await agent.run('深度测试下', createMockContext())

      const second = seen[1]
      const supplementAt = second.findIndex(m => m.role === 'user' && (m.content || '').includes('算了不做了'))
      expect(supplementAt).toBeGreaterThanOrEqual(0)
      expect(second.slice(0, supplementAt).some(m => m.role === 'assistant')).toBe(false)
    })

    it('does not store the reply twice when the user stops instead of speaking', async () => {
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk('半截')
          agent.abort()
          onDone({ content: '半截', aborted: true })
          return Promise.resolve()
        }
      )

      await agent.run('深度测试下', createMockContext())

      const tasks = agent.exposeTaskMemory().getTasksInOrder()
      const assistants = (tasks[0]?.messages || []).filter(m => m.role === 'assistant' && m.content === '半截')
      expect(assistants).toHaveLength(1)
    })
  })

  describe('companion / wakeup profile binding', () => {
    const completeImmediately = () => {
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, onDone) => {
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )
    }

    it('keeps the liaison-selected model when WeChat comes in without an explicit profile', async () => {
      completeImmediately()
      const config = mockServices.configService as unknown as { getActiveAiProfile: ReturnType<typeof vi.fn> }
      config.getActiveAiProfile.mockReturnValue('local-8081')
      agent.setAgentId('__companion__')
      agent.updateConfig({ profileId: 'deepseek-v4-flash' })

      await agent.run('from wechat', createMockContext())

      expect(agent.exposeProfileId()).toBe('deepseek-v4-flash')
      expect(mockAiService.chatWithToolsStream).toHaveBeenCalled()
      const passedProfileId = mockAiService.chatWithToolsStream.mock.calls[0][6]
      expect(passedProfileId).toBe('deepseek-v4-flash')
    })

    it('does not pin the default when liaison has never selected a model', async () => {
      completeImmediately()
      const config = mockServices.configService as unknown as { getActiveAiProfile: ReturnType<typeof vi.fn> }
      config.getActiveAiProfile.mockReturnValue('local-8081')
      agent.setAgentId('__companion__')

      await agent.run('from wechat', createMockContext())

      expect(agent.exposeProfileId()).toBeUndefined()
      config.getActiveAiProfile.mockReturnValue('deepseek-v4-flash')
      await agent.run('from wechat again', createMockContext())
      expect(agent.exposeProfileId()).toBeUndefined()
    })

    it('wakeup still follows the default model when none is passed', async () => {
      completeImmediately()
      const config = mockServices.configService as unknown as { getActiveAiProfile: ReturnType<typeof vi.fn> }
      config.getActiveAiProfile.mockReturnValue('local-8081')
      agent.setAgentId('__wakeup__')
      agent.updateConfig({ profileId: 'deepseek-v4-flash' })

      await agent.run('heartbeat', createMockContext())

      expect(agent.exposeProfileId()).toBe('local-8081')
    })

    it('watch follows the current default each run when none is passed', async () => {
      completeImmediately()
      const config = mockServices.configService as unknown as { getActiveAiProfile: ReturnType<typeof vi.fn> }
      config.getActiveAiProfile.mockReturnValue('local-8081')
      agent.setAgentId('__watch__:erp')
      agent.updateConfig({ profileId: 'kimi' })

      await agent.run('patrol', createMockContext())

      expect(agent.exposeProfileId()).toBe('local-8081')
      expect(mockAiService.chatWithToolsStream.mock.calls[0][6]).toBe('local-8081')

      config.getActiveAiProfile.mockReturnValue('deepseek-v4-flash')
      await agent.run('patrol again', createMockContext())

      expect(agent.exposeProfileId()).toBe('deepseek-v4-flash')
      expect(mockAiService.chatWithToolsStream.mock.calls[1][6]).toBe('deepseek-v4-flash')
    })

    it('watch keeps a model passed in for this run', async () => {
      completeImmediately()
      const config = mockServices.configService as unknown as { getActiveAiProfile: ReturnType<typeof vi.fn> }
      config.getActiveAiProfile.mockReturnValue('local-8081')
      agent.setAgentId('__watch__:erp')

      await agent.run('patrol', createMockContext(), { profileId: 'kimi' })

      expect(agent.exposeProfileId()).toBe('kimi')
      expect(mockAiService.chatWithToolsStream.mock.calls[0][6]).toBe('kimi')
    })
  })

  describe('task memory', () => {
    it('should save task to memory on success', async () => {
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          onChunk('Done')
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      await agent.run('Test task', context)
      
      const taskMemory = agent.exposeTaskMemory()
      expect(taskMemory.getTaskCount()).toBe(1)
    })

    it('should save task to memory on failure', async () => {
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, _onDone, onError) => {
          onError('Failed')
          return Promise.reject(new Error('Failed'))
        }
      )

      const context = createMockContext()
      
      try {
        await agent.run('Test task', context)
      } catch {
        // 预期抛出错误
      }
      
      const taskMemory = agent.exposeTaskMemory()
      expect(taskMemory.getTaskCount()).toBe(1)
    })

    it('should restore from HistoryService when sessionId is provided', async () => {
      const sessionId = 'session_test_123'
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue({
          id: sessionId,
          timestamp: Date.now() - 5000,
          terminalId: 'test-pty',
          terminalType: 'local',
          userTask: 'Previous task',
          steps: [
            { id: 'ut1', type: 'user_task', content: 'Previous task', timestamp: Date.now() - 5000 },
            { id: 'fr1', type: 'final_result', content: 'Previous result', timestamp: Date.now() - 4000 }
          ],
          messages: [
            { role: 'user', content: 'Previous task' },
            { role: 'assistant', content: 'Previous result' }
          ],
          finalResult: 'Previous result',
          duration: 1000,
          status: 'completed'
        }),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const agentWithHistory = new TestAgent(services)

      mockAiService = services.aiService as any
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('Done')
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId, sessionStartTime: Date.now() - 5000 })
      await agentWithHistory.run('New task', context)

      const taskMemory = agentWithHistory.exposeTaskMemory()
      // 应该有 2 个任务：从 HistoryService 恢复的 + 当前的
      expect(taskMemory.getTaskCount()).toBe(2)
      expect(mockHistoryService.getAgentRecordById).toHaveBeenCalledWith(sessionId)
    })

    it('续聊后保存的记录仍保留旧步骤的 canvasData（防产出物丢失回归）', async () => {
      const sessionId = 'session_canvas_keep'
      const savedRecords: any[] = []
      const oldCanvas = { action: 'open', renderer: 'markdown', title: 'a.md', filePath: '/tmp/a.md', content: '# A', contentFromFile: true }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue({
          id: sessionId,
          timestamp: Date.now() - 5000,
          terminalId: 'test-pty',
          terminalType: 'local',
          userTask: 'Previous task',
          steps: [
            { id: 'ut1', type: 'user_task', content: 'Previous task', timestamp: Date.now() - 5000 },
            { id: 'tr1', type: 'tool_result', content: 'wrote a.md', toolName: 'write_text_file', timestamp: Date.now() - 4500, canvasData: oldCanvas },
            { id: 'fr1', type: 'final_result', content: 'done', timestamp: Date.now() - 4000 }
          ],
          messages: [
            { role: 'user', content: 'Previous task' },
            { role: 'assistant', content: 'done' }
          ],
          finalResult: 'done',
          duration: 1000,
          status: 'completed'
        }),
        saveAgentRecord: vi.fn((r) => { savedRecords.push(JSON.parse(JSON.stringify(r))) }),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const agentWithHistory = new TestAgent(services)
      mockAiService = services.aiService as any
      mockAiService.chatWithToolsStream.mockImplementation(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          onChunk('Done'); onDone({ content: 'Done', tool_calls: undefined }); return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId, sessionStartTime: Date.now() - 5000 })
      await agentWithHistory.run('New task', context)

      // 所有保存的记录里，旧的 a.md 步骤都应保留 canvasData（contentFromFile 标记 + filePath）
      const stepsWithOldCanvas = savedRecords
        .flatMap(r => r.steps)
        .filter((s: any) => s.id === 'tr1')
      expect(stepsWithOldCanvas.length).toBeGreaterThan(0)
      for (const s of stepsWithOldCanvas) {
        expect(s.canvasData?.filePath).toBe('/tmp/a.md')
        expect(s.canvasData?.contentFromFile).toBe(true)
      }
    })

    it('落过盘的步骤后来原地改了：收尾保存整份重写，没改过就照旧追加', async () => {
      const saves: Array<{ options?: { forceRewrite?: boolean; knownCounts?: { steps: number; messages: number } }; steps: any[] }> = []
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(undefined),
        getRecentAgentRecords: vi.fn().mockReturnValue([]),
        saveAgentRecord: vi.fn((r, options) => { saves.push({ options, steps: JSON.parse(JSON.stringify(r.steps)) }) }),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }
      const services = createMockServices({ historyService: mockHistoryService as any })
      const agentWithHistory = new TestAgent(services)
      let editInPlace = true
      ;(services.aiService as any).chatWithToolsStream.mockImplementation(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          const run = (agentWithHistory as any).currentRun
          const first = run.steps[0]
          if (editInPlace) (agentWithHistory as any).updateStep(first.id, { content: `${first.content}（改过）` })
          onChunk('Done'); onDone({ content: 'Done', tool_calls: undefined }); return Promise.resolve()
        }
      )

      await agentWithHistory.run('Edit me', createMockContext({ sessionId: 'session_rewrite' }))
      const final = saves[saves.length - 1]
      expect(final.options?.forceRewrite).toBe(true)
      expect(final.steps[0].content).toContain('（改过）')

      saves.length = 0
      ;(services.aiService as any).chatWithToolsStream.mockImplementationOnce(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          const run = (agentWithHistory as any).currentRun
          const saved = run.steps.find((s: any) => run.savedStepIds?.has(s.id))
          ;(agentWithHistory as any).removeStep(saved.id)
          onChunk('Done'); onDone({ content: 'Done', tool_calls: undefined }); return Promise.resolve()
        }
      )
      await agentWithHistory.run('Remove one', createMockContext({ sessionId: 'session_rewrite' }))
      expect(saves[saves.length - 1].options?.forceRewrite).toBe(true)

      editInPlace = false
      saves.length = 0
      await agentWithHistory.run('Again', createMockContext({ sessionId: 'session_rewrite' }))
      expect(saves[saves.length - 1].options?.forceRewrite).toBeUndefined()
      expect(saves[saves.length - 1].options?.knownCounts).toBeDefined()
    })

    /**
     * 防回归：新开 tab 的第一次对话不应被全局历史污染
     *
     * 场景：用户新开一个 terminal/SSH/独立助手 tab，前端生成新 sessionId 传给后端。
     * 由于是新 sessionId，HistoryService 必然找不到对应 record。此时普通 Agent
     * **绝对不能**走 restoreRecentTaskMemory fallback——那会把全局最近 N 个无关任务
     * 注入 TaskMemory，让 LLM 误以为是连续对话，沿用历史里的工具名造成幻觉调用
     * （例如截图反馈过的 `Unknown tool: generate_chart` 案例：上次对话用过 chart
     * 技能，新 tab 第一次说"画个图"，AI 直接捏造 generate_chart 而不是先 load 技能）。
     */
    it('should NOT restore global recent history for normal agent when sessionId record missing', async () => {
      const newSessionId = 'session_brand_new_tab'
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(undefined),
        getRecentAgentRecords: vi.fn().mockReturnValue([
          {
            id: 'session_other_tab',
            timestamp: Date.now() - 10000,
            terminalId: 'other-pty',
            terminalType: 'local',
            userTask: 'Unrelated task from another tab',
            steps: [
              { id: 'ut1', type: 'user_task', content: 'Unrelated task', timestamp: Date.now() - 10000 },
              { id: 'fr1', type: 'final_result', content: 'Unrelated result', timestamp: Date.now() - 9000 }
            ],
            messages: [
              { role: 'user', content: 'Unrelated task' },
              { role: 'assistant', content: 'Unrelated result' }
            ],
            finalResult: 'Unrelated result',
            duration: 1000,
            status: 'completed'
          }
        ]),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const normalAgent = new TestAgent(services)
      // 默认情况下 _persistentNamedAgent === false（普通 tab Agent）
      expect(normalAgent.isPersistentNamedAgent()).toBe(false)

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('OK')
          onDone({ content: 'OK', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId: newSessionId, sessionStartTime: Date.now() })
      await normalAgent.run('First message in new tab', context)

      // sessionId 找不到 record → 普通 Agent 直接返回，**不**调用 getRecentAgentRecords
      expect(mockHistoryService.getAgentRecordById).toHaveBeenCalledWith(newSessionId)
      expect(mockHistoryService.getRecentAgentRecords).not.toHaveBeenCalled()
      // TaskMemory 仅含本次新任务，没有任何全局历史
      const taskMemory = normalAgent.exposeTaskMemory()
      expect(taskMemory.getTaskCount()).toBe(1)
    })

    /**
     * 持久命名 Agent（Companion / Watch）的 fallback 行为必须保留。
     * 这些 Agent 重启后用 `session_${Date.now()}` 找不到 record，但语义上是「同一个
     * 长期 Agent」，需要从全局最近历史恢复工作记忆才能记得最近聊过什么。
     */
    it('should restore companion recent history for persistent named agent when sessionId record missing', async () => {
      const newSessionId = 'session_companion_after_restart'
      const recentRecord = {
        id: 'session_previous',
        timestamp: Date.now() - 10000,
        terminalId: 'companion-pty',
        terminalType: 'assistant',
        agentKey: '__companion__',
        userTask: 'Previous companion chat',
        steps: [
          { id: 'ut1', type: 'user_task', content: 'Previous companion chat', timestamp: Date.now() - 10000 },
          { id: 'fr1', type: 'final_result', content: 'Previous reply', timestamp: Date.now() - 9000 }
        ],
        messages: [
          { role: 'user', content: 'Previous companion chat' },
          { role: 'assistant', content: 'Previous reply' }
        ],
        finalResult: 'Previous reply',
        duration: 1000,
        status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(undefined),
        getRecentAgentRecords: vi.fn().mockReturnValue([recentRecord]),
        getRecentRecordsByAgentKey: vi.fn().mockReturnValue([recentRecord]),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const companion = new TestAgent(services)
      companion.setAgentId('__companion__')
      expect(companion.isPersistentNamedAgent()).toBe(true)

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('Hi again')
          onDone({ content: 'Hi again', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId: newSessionId, sessionStartTime: Date.now() })
      await companion.run('Hello after restart', context)

      // companion 走同 agentKey 的最近历史（getRecentRecordsByAgentKey），不走全局 fallback
      expect(mockHistoryService.getRecentRecordsByAgentKey).toHaveBeenCalledWith('__companion__', expect.any(Number))
      expect(mockHistoryService.getRecentAgentRecords).not.toHaveBeenCalled()
      // 工作记忆 = 恢复的 1 条 + 当前 1 条
      const taskMemory = companion.exposeTaskMemory()
      expect(taskMemory.getTaskCount()).toBe(2)
    })

    /**
     * 防回归（本次修复的核心）：companion 即使 sessionId 精确命中「最新单条」，也必须再从
     * 同 agentKey 最近多条历史重建工作记忆——否则会丢掉同期其它并行 companion 会话（典型：
     * 另一条 companion 线刚写完的文档），导致「屏幕合并展示看得见、AI 上下文只有单条记不住」。
     */
    it('should merge companion recent records into memory even when sessionId record is found', async () => {
      const latestId = 'session_companion_latest'
      const latestRecord = {
        id: latestId,
        timestamp: Date.now() - 5000,
        terminalId: 'companion-pty',
        terminalType: 'assistant',
        agentKey: '__companion__',
        userTask: '继续',
        steps: [
          { id: 'ut1', type: 'user_task', content: '继续', timestamp: Date.now() - 5000 },
          { id: 'fr1', type: 'final_result', content: '哪个方向？', timestamp: Date.now() - 4500 }
        ],
        messages: [
          { role: 'user', content: '继续' },
          { role: 'assistant', content: '哪个方向？' }
        ],
        finalResult: '哪个方向？',
        duration: 500,
        status: 'completed'
      }
      // 另一条并行 companion 会话（写文档那条），不应被「精确命中单条」漏掉
      const otherRecord = {
        id: 'session_companion_other',
        timestamp: Date.now() - 60000,
        terminalId: 'companion-pty',
        terminalType: 'assistant',
        agentKey: '__companion__',
        userTask: '写中证协案例文档',
        steps: [
          { id: 'ut2', type: 'user_task', content: '写中证协案例文档', timestamp: Date.now() - 60000 },
          { id: 'fr2', type: 'final_result', content: '已写完 docx', timestamp: Date.now() - 59000 }
        ],
        messages: [
          { role: 'user', content: '写中证协案例文档' },
          { role: 'assistant', content: '已写完 docx' }
        ],
        finalResult: '已写完 docx',
        duration: 1000,
        status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(latestRecord),
        getRecentAgentRecords: vi.fn().mockReturnValue([otherRecord]),
        getRecentRecordsByAgentKey: vi.fn().mockReturnValue([latestRecord, otherRecord]),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const companion = new TestAgent(services)
      companion.setAgentId('__companion__')

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('好的')
          onDone({ content: '好的', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId: latestId, sessionStartTime: Date.now() })
      await companion.run('就上次那个，继续', context)

      // companion 走同 agentKey 的最近历史；即命中 latest 也调用（excludeId 排除 latest 后取其它并行线）
      expect(mockHistoryService.getRecentRecordsByAgentKey).toHaveBeenCalledWith('__companion__', expect.any(Number))
      expect(mockHistoryService.getRecentAgentRecords).not.toHaveBeenCalled()
      // 工作记忆 = 其它并行线 1 条 + latest 1 条 + 当前 1 条 = 3
      const taskMemory = companion.exposeTaskMemory()
      expect(taskMemory.getTaskCount()).toBe(3)
    })

    /**
     * 防回归（本次调整的核心）：companion 恢复工作记忆时**不得**装入 task tab 的记录。
     * 旧实现取全局最近 N 条（不区分 agentKey），会把刚在任务 tab 做的事灌进联络的 AI 上下文，
     * 让用户在联络里感觉「Agent 在串台」。新实现按 agentKey 过滤，task record 一律不进 companion 工作记忆。
     */
    it('should NOT load task tab records into companion working memory (isolation)', async () => {
      const latestCompanion = {
        id: 'session_companion_a',
        timestamp: Date.now() - 5000,
        terminalId: 'companion-pty',
        terminalType: 'assistant',
        agentKey: '__companion__',
        userTask: '在吗',
        steps: [
          { id: 'ut1', type: 'user_task', content: '在吗', timestamp: Date.now() - 5000 },
          { id: 'fr1', type: 'final_result', content: '在的', timestamp: Date.now() - 4500 }
        ],
        messages: [
          { role: 'user', content: '在吗' },
          { role: 'assistant', content: '在的' }
        ],
        finalResult: '在的',
        duration: 500,
        status: 'completed'
      }
      // 任务 tab 刚跑的记录——必须被排除
      const taskRecord = {
        id: 'session_task_x',
        timestamp: Date.now() - 3000,
        terminalId: 'task-pty',
        terminalType: 'local',
        agentKey: 'task-tab-1',
        userTask: '部署 nginx 到生产环境',
        steps: [
          { id: 'ut2', type: 'user_task', content: '部署 nginx 到生产环境', timestamp: Date.now() - 3000 },
          { id: 'fr2', type: 'final_result', content: '已部署', timestamp: Date.now() - 2500 }
        ],
        messages: [
          { role: 'user', content: '部署 nginx 到生产环境' },
          { role: 'assistant', content: '已部署' }
        ],
        finalResult: '已部署',
        duration: 500,
        status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(latestCompanion),
        // 全局 fallback 即使被调用也会返回含 taskRecord；companion 不应走这条路径
        getRecentAgentRecords: vi.fn().mockReturnValue([taskRecord, latestCompanion]),
        // companion 走这条：只返回同 agentKey 的（不含 taskRecord）
        getRecentRecordsByAgentKey: vi.fn().mockReturnValue([latestCompanion]),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const companion = new TestAgent(services)
      companion.setAgentId('__companion__')

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('在')
          onDone({ content: '在', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId: latestCompanion.id, sessionStartTime: Date.now() })
      await companion.run('在吗', context)

      // companion 走同 agentKey 路径，**不**走全局 getRecentAgentRecords
      expect(mockHistoryService.getRecentRecordsByAgentKey).toHaveBeenCalledWith('__companion__', expect.any(Number))
      expect(mockHistoryService.getRecentAgentRecords).not.toHaveBeenCalled()
      // 工作记忆里**不应**出现任务 tab 的 userRequest
      const taskMemory = companion.exposeTaskMemory()
      const allTasks = taskMemory.getTasksInOrder()
      expect(allTasks.some(t => t.userRequest.includes('部署 nginx'))).toBe(false)
    })

    /**
     * 防回归：wakeup 仍走全局 main 树（排除 wakeup 噪声），不进 companion 的同 agentKey 路径。
     * wakeup 是 Agent 的内心独白，需参考用户在任意 tab 的最近活动做决策——全局借记忆对 wakeup 成立。
     * 注：普通 watch（__watch__）已改为逐次失忆（seedFromHistoryOnColdStart=false），不再借记忆。
     */
    it('should restore global recent history for wakeup agent (not companion-scoped)', async () => {
      const wakeupLatest = {
        id: 'session_wakeup_latest',
        timestamp: Date.now() - 5000,
        terminalId: 'watch-pty',
        terminalType: 'assistant',
        agentKey: '__wakeup__',
        userTask: '[当前时间：06:00] 触发事件：心跳',
        steps: [
          { id: 'ut1', type: 'user_task', content: '[当前时间：06:00] 触发事件：心跳', timestamp: Date.now() - 5000 },
          { id: 'fr1', type: 'final_result', content: 'NO_ACTION', timestamp: Date.now() - 4500 }
        ],
        messages: [
          { role: 'user', content: '[当前时间：06:00] 触发事件：心跳' },
          { role: 'assistant', content: 'NO_ACTION' }
        ],
        finalResult: 'NO_ACTION',
        duration: 500,
        status: 'completed'
      }
      // 用户在任务 tab 的活动——wakeup 应能借作工作记忆（全局路径）
      const taskActivity = {
        id: 'session_task_y',
        timestamp: Date.now() - 3000,
        terminalId: 'task-pty',
        terminalType: 'local',
        agentKey: 'task-tab-2',
        userTask: '排查磁盘满',
        steps: [
          { id: 'ut2', type: 'user_task', content: '排查磁盘满', timestamp: Date.now() - 3000 },
          { id: 'fr2', type: 'final_result', content: '已清理日志', timestamp: Date.now() - 2500 }
        ],
        messages: [
          { role: 'user', content: '排查磁盘满' },
          { role: 'assistant', content: '已清理日志' }
        ],
        finalResult: '已清理日志',
        duration: 500,
        status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(wakeupLatest),
        // 全局路径返回 [taskActivity]——wakeup 命中的 latest 是 wakeup 噪声，会被 isWakeupNoise 排除，
        // 再 excludeId 排除 latest 自身，所以 getRecentAgentRecords 应返回 taskActivity
        getRecentAgentRecords: vi.fn().mockReturnValue([taskActivity]),
        getRecentRecordsByAgentKey: vi.fn().mockReturnValue([wakeupLatest]),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const wakeup = new TestAgent(services)
      wakeup.setAgentId('__wakeup__')

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          onChunk('ok'); onDone({ content: 'ok', tool_calls: undefined }); return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId: wakeupLatest.id, sessionStartTime: Date.now() })
      await wakeup.run('wakeup', context)

      // wakeup 走全局 getRecentAgentRecords，不进 companion 的同 agentKey 路径
      expect(mockHistoryService.getRecentAgentRecords).toHaveBeenCalled()
      expect(mockHistoryService.getRecentRecordsByAgentKey).not.toHaveBeenCalled()
      // 工作记忆含任务 tab 的活动（全局借记忆对 wakeup 成立）。
      // 注：latest 自身（wakeup 那条）由 restoreFromSessionRecord 恢复供 checkpoint 续写，
      // restoreRecentTaskMemory 的全局路径已用 isWakeupNoise 排除它（不会再加一份）。
      const taskMemory = wakeup.exposeTaskMemory()
      const allTasks = taskMemory.getTasksInOrder()
      expect(allTasks.some(t => t.userRequest.includes('排查磁盘满'))).toBe(true)
    })

    /**
     * 防回归（联络分裂根因①）：持久命名 Agent 在「无 context.sessionId」时（IM/网关/主动
     * 消息等入口），不能新起 session_${Date.now()}，而应从最近一条同 agentKey 历史回种
     * sessionId，让所有入口续写到同一条会话，避免建出与历史断链的并行记录。
     */
    it('should seed sessionId from latest record for persistent named agent when context has no sessionId', async () => {
      const persistedRecord = {
        id: 'session_persisted_companion',
        timestamp: Date.now() - 100000,
        terminalId: 'companion-pty',
        terminalType: 'assistant',
        userTask: '昨天聊的事',
        steps: [
          { id: 'ut1', type: 'user_task', content: '昨天聊的事', timestamp: Date.now() - 100000 },
          { id: 'fr1', type: 'final_result', content: '记得', timestamp: Date.now() - 99000 }
        ],
        messages: [
          { role: 'user', content: '昨天聊的事' },
          { role: 'assistant', content: '记得' }
        ],
        finalResult: '记得',
        duration: 1000,
        status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(persistedRecord),
        getRecentAgentRecords: vi.fn().mockReturnValue([]),
        getLatestRecordByAgentKey: vi.fn().mockReturnValue(persistedRecord),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const companion = new TestAgent(services)
      companion.setAgentId('__companion__')

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          onChunk('好'); onDone({ content: '好', tool_calls: undefined }); return Promise.resolve()
        }
      )

      // 关键：context 不带 sessionId（模拟 IM/主动消息入口）
      const context = createMockContext({ terminalType: 'assistant' })
      await companion.run('在吗', context)

      expect(mockHistoryService.getLatestRecordByAgentKey).toHaveBeenCalledWith('__companion__')
      // 回种到历史最近一条，而不是新起 session_${Date.now()}
      expect(companion.getSessionId()).toBe('session_persisted_companion')
    })

    /**
     * 防回归（根因①的边界）：startNewSession（wakeup 每次独立记录）/ resetSession（清空对话）
     * 后，本次有意要全新会话，必须抑制回种，避免覆盖历史最近一条记录。
     * 注：watch 已改为 seedFromHistoryOnColdStart=false（逐次失忆），本测试用 wakeup
     * （仍为持久命名 Agent）覆盖 suppress 机制。
     */
    it('should NOT seed sessionId after startNewSession (suppressed) even for persistent named agent', async () => {
      const persistedRecord = {
        id: 'session_persisted_x', timestamp: Date.now() - 100000, terminalId: 'p',
        terminalType: 'assistant', userTask: 'x', steps: [], messages: [],
        finalResult: 'x', duration: 1, status: 'completed'
      }
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue(undefined),
        getRecentAgentRecords: vi.fn().mockReturnValue([]),
        getLatestRecordByAgentKey: vi.fn().mockReturnValue(persistedRecord),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }
      const services = createMockServices({ historyService: mockHistoryService as any })
      const wakeupLike = new TestAgent(services)
      wakeupLike.setAgentId('__wakeup__')

      const ai = services.aiService as any
      ai.chatWithToolsStream.mockImplementation(
        (_m: any, _t: any, onChunk: any, _otc: any, onDone: any) => {
          onChunk('ok'); onDone({ content: 'ok', tool_calls: undefined }); return Promise.resolve()
        }
      )

      wakeupLike.startNewSession() // 有意要独立会话
      const context = createMockContext({ terminalType: 'assistant' })
      await wakeupLike.run('wakeup', context)

      // 抑制生效：不回种，生成新 session_，且不等于历史那条
      expect(mockHistoryService.getLatestRecordByAgentKey).not.toHaveBeenCalled()
      expect(wakeupLike.getSessionId()).not.toBe('session_persisted_x')
      expect(wakeupLike.getSessionId()).toMatch(/^session_\d+$/)
    })

    it('should restore from steps when messages field is missing (old records)', async () => {
      const sessionId = 'session_old_record'
      const mockHistoryService = {
        getAgentRecordById: vi.fn().mockReturnValue({
          id: sessionId,
          timestamp: Date.now() - 5000,
          terminalId: 'test-pty',
          terminalType: 'local',
          userTask: 'Old task without messages',
          steps: [
            { id: 'ut1', type: 'user_task', content: 'Old task 1', timestamp: Date.now() - 5000 },
            { id: 'tc1', type: 'tool_call', content: 'Running command', toolName: 'execute_command', timestamp: Date.now() - 4500 },
            { id: 'tr1', type: 'tool_result', content: 'OK', toolName: 'execute_command', toolResult: 'success', timestamp: Date.now() - 4000 },
            { id: 'fr1', type: 'final_result', content: 'Task 1 done', timestamp: Date.now() - 3500 },
            { id: 'ut2', type: 'user_task', content: 'Old task 2', timestamp: Date.now() - 3000 },
            { id: 'fr2', type: 'final_result', content: 'Task 2 done', timestamp: Date.now() - 2000 }
          ],
          // messages field is intentionally missing (old record)
          finalResult: 'Task 2 done',
          duration: 3000,
          status: 'completed'
        }),
        saveAgentRecord: vi.fn(),
        getAgentRecordStore: vi.fn(() => mockHistoryService)
      }

      const services = createMockServices({ historyService: mockHistoryService as any })
      const agentWithHistory = new TestAgent(services)

      mockAiService = services.aiService as any
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages: any, _tools: any, onChunk: any, _onToolCall: any, onDone: any) => {
          onChunk('Done')
          onDone({ content: 'Done', tool_calls: undefined })
          return Promise.resolve()
        }
      )

      const context = createMockContext({ sessionId, sessionStartTime: Date.now() - 5000 })
      await agentWithHistory.run('New task', context)

      const taskMemory = agentWithHistory.exposeTaskMemory()
      // 应该有 3 个任务：从 steps 恢复的 2 个 + 当前的 1 个
      expect(taskMemory.getTaskCount()).toBe(3)
      expect(mockHistoryService.getAgentRecordById).toHaveBeenCalledWith(sessionId)
    })
  })

  describe('with tool calls', () => {
    it('should execute tool calls from AI response', async () => {
      const toolCall = {
        id: 'call-1',
        type: 'function' as const,
        function: {
          name: 'test_tool',
          arguments: '{}'
        }
      }

      let callCount = 0
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          callCount++
          if (callCount === 1) {
            // 第一次调用返回工具调用
            onDone({ content: '', tool_calls: [toolCall] })
          } else {
            // 第二次调用返回最终响应
            onChunk('Final response')
            onDone({ content: 'Final response', tool_calls: undefined })
          }
          return Promise.resolve()
        }
      )

      agent.mockTools = [{
        type: 'function',
        function: {
          name: 'test_tool',
          description: 'A test tool',
          parameters: { type: 'object', properties: {} }
        }
      }]

      const context = createMockContext()
      const result = await agent.run('Test with tools', context)
      
      // 应该调用两次 AI：第一次返回工具调用，第二次返回最终响应
      expect(mockAiService.chatWithToolsStream).toHaveBeenCalledTimes(2)
      expect(result).toBe('Final response')
    })

    it('should batch adjacent parallelizable tools together', async () => {
      // 测试分批逻辑：使用只读工具来测试分批
      // [read_file, read_file, search_knowledge, read_file]
      // 全是可并行工具，应该在一个批次并行执行
      const toolCalls = [
        { id: 'call-1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call-2', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"b.txt"}' } },
        { id: 'call-3', type: 'function' as const, function: { name: 'file_search', arguments: '{"pattern":"*.ts"}' } },
        { id: 'call-4', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"c.txt"}' } },
      ]

      let callCount = 0
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          callCount++
          if (callCount === 1) {
            onDone({ content: '', tool_calls: toolCalls })
          } else {
            // 验证所有工具结果都已返回
            const messages = _messages as AiMessage[]
            const toolResults = messages.filter(m => m.role === 'tool')
            expect(toolResults.length).toBe(4)
            
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
          }
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      await agent.run('Test parallel tools', context)

      expect(mockAiService.chatWithToolsStream).toHaveBeenCalledTimes(2)
    })

    it('should execute multiple parallelizable tools in parallel', async () => {
      // 测试多个可并行工具确实是并行执行的
      const toolCalls = [
        { id: 'call-1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call-2', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"b.txt"}' } },
      ]

      let callCount = 0
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          callCount++
          if (callCount === 1) {
            onDone({ content: '', tool_calls: toolCalls })
          } else {
            // 检查消息历史中的工具结果
            const messages = _messages as AiMessage[]
            const toolResults = messages.filter(m => m.role === 'tool')
            // 应该有 2 个工具结果，且顺序正确
            expect(toolResults.length).toBe(2)
            expect(toolResults[0].tool_call_id).toBe('call-1')
            expect(toolResults[1].tool_call_id).toBe('call-2')
            
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
          }
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      await agent.run('Test parallel execution', context)

      expect(mockAiService.chatWithToolsStream).toHaveBeenCalledTimes(2)
    })

    it('should maintain execution order for mixed tool calls', async () => {
      // 测试混合工具调用保持正确的执行顺序
      // [read_file(A), execute_command(B), read_file(C)]
      // 期望：先执行 A，再执行 B，最后执行 C
      // 使用 free 模式跳过确认
      agent.updateConfig({ executionMode: 'free' })
      
      const toolCalls = [
        { id: 'call-1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call-2', type: 'function' as const, function: { name: 'execute_command', arguments: '{"command":"echo test"}' } },
        { id: 'call-3', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"c.txt"}' } },
      ]

      let callCount = 0
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          callCount++
          if (callCount === 1) {
            onDone({ content: '', tool_calls: toolCalls })
          } else {
            // 检查消息历史中的工具结果顺序
            const messages = _messages as AiMessage[]
            const toolResults = messages.filter(m => m.role === 'tool')
            // 应该有 3 个工具结果，且顺序与原始调用顺序一致
            expect(toolResults.length).toBe(3)
            expect(toolResults[0].tool_call_id).toBe('call-1')
            expect(toolResults[1].tool_call_id).toBe('call-2')
            expect(toolResults[2].tool_call_id).toBe('call-3')
            
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
          }
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      await agent.run('Test mixed tools order', context)

      expect(mockAiService.chatWithToolsStream).toHaveBeenCalledTimes(2)
    })
  })
})

// ==================== Agent 运行时状态管理测试 ====================

describe('Agent runtime state management', () => {
  let agent: TestAgent
  let mockServices: AgentServices
  let mockAiService: ReturnType<typeof createMockAiService>

  beforeEach(() => {
    vi.clearAllMocks()
    mockAiService = createMockAiService()
    mockServices = createMockServices({
      aiService: mockAiService as any
    })
    agent = new TestAgent(mockServices)
  })

  describe('abort during execution', () => {
    it('should abort running task', async () => {
      let resolveAi: (() => void) | undefined
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, onDone) => {
          return new Promise<void>((resolve) => {
            resolveAi = () => {
              onDone({ content: 'Aborted', tool_calls: undefined })
              resolve()
            }
          })
        }
      )

      const context = createMockContext()
      const promise = agent.run('Long running task', context)
      
      // 等待一下让 agent 开始运行
      await new Promise(resolve => setTimeout(resolve, 10))
      
      // 现在应该在运行中
      expect(agent.isRunning()).toBe(true)
      
      // 中止
      const aborted = agent.abort()
      expect(aborted).toBe(true)
      expect(agent.exposeCurrentRun()?.abortController?.signal.aborted).toBe(true)
      
      // 验证 AI 服务的 abort 被调用
      expect(mockAiService.abort).toHaveBeenCalled()
      
      // 完成 AI 调用
      resolveAi?.()
      await promise
    })
  })

  describe('addUserMessage during execution', () => {
    it('should add message to pending queue', async () => {
      // 使用同步的方式来测试，避免 Promise 超时问题
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, onChunk, _onToolCall, onDone) => {
          // 模拟稍微延迟的响应
          setTimeout(() => {
            onChunk('Done')
            onDone({ content: 'Done', tool_calls: undefined })
          }, 50)
          return Promise.resolve()
        }
      )

      const context = createMockContext()
      const promise = agent.run('Task', context)
      
      // 等待一下让 agent 开始运行
      await new Promise(resolve => setTimeout(resolve, 10))
      
      // 添加用户消息
      const added = agent.addUserMessage('User supplement')
      expect(added).toBe(true)
      
      // 等待完成
      await promise
    }, 10000) // 增加超时时间
  })

  describe('getRunStatus during execution', () => {
    it('should return correct status', async () => {
      let resolveAi: (() => void) | undefined
      
      mockAiService.chatWithToolsStream.mockImplementation(
        (_messages, _tools, _onChunk, _onToolCall, onDone) => {
          return new Promise<void>((resolve) => {
            resolveAi = () => {
              onDone({ content: 'Done', tool_calls: undefined })
              resolve()
            }
          })
        }
      )

      const context = createMockContext()
      const promise = agent.run('Task', context)
      
      // 等待一下让 agent 开始运行
      await new Promise(resolve => setTimeout(resolve, 10))
      
      const status = agent.getRunStatus()
      expect(status).toBeDefined()
      expect(status!.isRunning).toBe(true)
      expect(status!.hasPendingConfirmation).toBe(false)
      
      // 完成
      resolveAi?.()
      await promise
    })
  })
})

// ==================== Agent 步骤回调测试 ====================

describe('Agent step callbacks', () => {
  let agent: TestAgent
  let mockServices: AgentServices
  let mockAiService: ReturnType<typeof createMockAiService>

  beforeEach(() => {
    vi.clearAllMocks()
    mockAiService = createMockAiService()
    mockServices = createMockServices({
      aiService: mockAiService as any
    })
    agent = new TestAgent(mockServices)
  })

  it('should call onStep for initial thinking step', async () => {
    // 在调用瞬间 snapshot type，避免后续 updateStep 把 initial thinking step 改造为 message 时
    // 通过对象引用回溯影响断言（见 callAiWithStreaming 第一个 chunk 的 step 复用逻辑）
    const stepTypes: string[] = []
    const onStep = vi.fn((_runId: string, step: { type: string }) => {
      stepTypes.push(step.type)
    })
    
    mockAiService.chatWithToolsStream.mockImplementation(
      (_messages, _tools, onChunk, _onToolCall, onDone) => {
        onChunk('Response')
        onDone({ content: 'Response', tool_calls: undefined })
        return Promise.resolve()
      }
    )

    agent.setCallbacks({ onStep })
    
    const context = createMockContext()
    await agent.run('Test', context)
    
    // 应该至少调用一次 onStep
    expect(onStep).toHaveBeenCalled()
    
    // 第一个步骤是 user_task（后端统一生成），第二个是 thinking 占位（"正在准备..."）
    expect(stepTypes[0]).toBe('user_task')
    expect(stepTypes[1]).toBe('thinking')
  })

  it('开跑先于第一句上墙，并带上会话的形态（界面据此认领）', async () => {
    const order: string[] = []
    const onStart = vi.fn(() => { order.push('start') })
    const onStep = vi.fn((_id: string, step: { type: string }) => { order.push(step.type) })

    mockAiService.chatWithToolsStream.mockImplementation(
      (_messages, _tools, onChunk, _onToolCall, onDone) => {
        onChunk('Response')
        onDone({ content: 'Response', tool_calls: undefined })
        return Promise.resolve()
      }
    )

    agent.setCallbacks({ onStart, onStep })

    const context = createMockContext()
    await agent.run('Hello task', context)

    expect(onStart).toHaveBeenCalledOnce()
    expect(onStart).toHaveBeenCalledWith(
      expect.any(String),
      'Hello task',
      expect.objectContaining({ sessionId: expect.any(String), terminalType: context.terminalType })
    )
    expect(order.indexOf('start')).toBeLessThan(order.indexOf('user_task'))
  })

  it('should call onStep for message step', async () => {
    const onStep = vi.fn()
    
    mockAiService.chatWithToolsStream.mockImplementation(
      (_messages, _tools, onChunk, _onToolCall, onDone) => {
        onChunk('Response')
        onDone({ content: 'Response', tool_calls: undefined })
        return Promise.resolve()
      }
    )

    agent.setCallbacks({ onStep })
    
    const context = createMockContext()
    await agent.run('Test', context)
    
    // 检查是否有 message 类型的步骤
    const messageCalls = onStep.mock.calls.filter(
      (call) => call[1]?.type === 'message'
    )
    expect(messageCalls.length).toBeGreaterThan(0)
  })
})

// ==================== SkillSession 持久化测试 ====================

describe('Agent SkillSession persistence', () => {
  let agent: TestAgent

  beforeEach(() => {
    const services = createMockServices()
    agent = new TestAgent(services)
  })

  it('should return same skillSession instance on multiple calls (lazy init)', () => {
    // 第一次获取
    const session1 = agent.exposeGetSkillSession()
    
    // 第二次获取
    const session2 = agent.exposeGetSkillSession()
    
    // 应该是同一个实例（延迟初始化后持久化）
    expect(session1).toBeDefined()
    expect(session2).toBeDefined()
    expect(session1).toBe(session2)
  })

  it('should have getLoadedSkills method', () => {
    const session = agent.exposeGetSkillSession()
    
    // 初始状态应该没有加载任何技能
    expect(session.getLoadedSkills()).toEqual([])
  })

  it('should cleanup skillSession and currentRun when agent cleanup is called', () => {
    // 先触发 skillSession 初始化
    const session = agent.exposeGetSkillSession()
    expect(session).toBeDefined()
    
    // cleanup
    agent.cleanup()
    
    // currentRun 应该被清理
    expect(agent.exposeCurrentRun()).toBeUndefined()
  })
})

// ==================== 新会话：后端起号、第一句起标题 ====================

describe('新任务会话的第一句', () => {
  function setup(existingRecord?: Record<string, unknown>) {
    const history = {
      getAgentRecordById: vi.fn().mockReturnValue(existingRecord),
      saveAgentRecord: vi.fn(),
      updateConversationTitle: vi.fn().mockReturnValue(true),
      getAgentRecordStore: vi.fn(() => history),
    }
    const services = createMockServices({ historyService: history as any })
    const ai = services.aiService as any
    ai.chat = vi.fn().mockResolvedValue('整理日志')
    ai.chatWithToolsStream.mockImplementation((_m: any, _t: any, onChunk: any, _c: any, onDone: any) => {
      onChunk('好了')
      onDone({ content: '好了', tool_calls: undefined })
      return Promise.resolve()
    })
    const titleCalls = () => ai.chat.mock.calls.filter((c: any[]) => String(c[0]?.[0]?.content).includes('会话短标题'))
    return { agent: new TestAgent(services), history, ai, titleCalls }
  }

  it('没带会话号时后端起号，开跑时告诉界面，并起侧栏标题', async () => {
    const { agent, history, titleCalls } = setup()
    const onStart = vi.fn()

    await agent.run('帮我整理一下日志', createMockContext(), { callbacks: { onStart } })

    const session = onStart.mock.calls[0][2]
    expect(session.sessionId).toMatch(/^session_/)
    expect(session.sessionStartTime).toEqual(expect.any(Number))
    await expect(agent.waitForInitialTitle()).resolves.toBe('整理日志')
    expect(titleCalls()).toHaveLength(1)
    expect(history.updateConversationTitle).toHaveBeenCalledWith(session.sessionId, '整理日志')
  })

  it('接着已有会话说不再起首个标题', async () => {
    const sessionId = 'session_old'
    const { agent, titleCalls } = setup({
      id: sessionId,
      timestamp: Date.now() - 5000,
      terminalId: 'test-pty',
      terminalType: 'local',
      userTask: '之前的事',
      steps: [{ id: 'ut1', type: 'user_task', content: '之前的事', timestamp: Date.now() - 5000 }],
      messages: [{ role: 'user', content: '之前的事' }],
      duration: 1000,
      status: 'completed',
    })

    await agent.run('接着做', createMockContext({ sessionId, sessionStartTime: Date.now() - 5000 }))

    await expect(agent.waitForInitialTitle()).resolves.toBeNull()
    expect(titleCalls()).toHaveLength(0)
  })

  it('第一句起不出标题：开头不问模型，第一轮结束按整段对话补一次', async () => {
    const { agent, history, ai } = setup()

    await agent.run('   ', createMockContext())

    // 补标题在后台发出，等它写完再看
    await vi.waitFor(() => expect(history.updateConversationTitle).toHaveBeenCalledTimes(1))
    expect(history.updateConversationTitle).toHaveBeenCalledWith(expect.stringMatching(/^session_/), '整理日志')
    expect(ai.chat).toHaveBeenCalledTimes(1)
    const messages = ai.chat.mock.calls[0][0] as Array<{ content?: string }>
    expect(messages.length).toBeGreaterThan(1)
    expect(String(messages.at(-1)?.content)).toContain('整段对话')
  })

  it('第一句有字、标题已经起好：第一轮结束不再补', async () => {
    const { agent, history, ai } = setup()

    await agent.run('帮我整理一下日志', createMockContext())
    await agent.waitForInitialTitle()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(ai.chat).toHaveBeenCalledTimes(1)
    expect(history.updateConversationTitle).toHaveBeenCalledTimes(1)
  })

  it('引导会话用固定标题，不问模型', async () => {
    const { agent, history, titleCalls } = setup()

    await agent.run('__onboarding__', createMockContext())

    expect(titleCalls()).toHaveLength(0)
    expect(history.updateConversationTitle).toHaveBeenCalledWith(expect.stringMatching(/^session_/), '认识一下')
  })
})

// ==================== 每场对话自己的审批方式 ====================

describe('每场对话自己的审批方式', () => {
  function setup(opts: { record?: Record<string, unknown>; executionMode?: string; review?: boolean } = {}) {
    const history = {
      getAgentRecordById: vi.fn().mockReturnValue(opts.record),
      saveAgentRecord: vi.fn(),
      updateConversationTitle: vi.fn().mockReturnValue(true),
      updateConversationApproval: vi.fn().mockReturnValue(true),
      getAgentRecordStore: vi.fn(() => history),
    }
    const config = createMockConfigService() as any
    config.get = vi.fn((key: string) => key === 'executionMode' ? (opts.executionMode ?? 'relaxed') : undefined)
    config.isAutoApprovalReviewEnabled = vi.fn().mockReturnValue(opts.review === true)
    const services = createMockServices({ historyService: history as any, configService: config })
    const ai = services.aiService as any
    ai.chat = vi.fn().mockResolvedValue('标题')
    ai.chatWithToolsStream.mockImplementation((_m: any, _t: any, _onChunk: any, _c: any, onDone: any) => {
      onDone({ content: '好了', tool_calls: undefined })
      return Promise.resolve()
    })
    return { agent: new TestAgent(services), history }
  }
  const reviewApplies = (agent: TestAgent) => (agent as any).autoReviewApplies(false) as boolean

  it('新对话按起步值起步，并记进这场', async () => {
    const { agent, history } = setup({ executionMode: 'relaxed', review: true })
    await agent.run('做件事', createMockContext())

    expect(agent.getApproval()).toBe('autoReview')
    expect(agent.executionMode).toBe('relaxed')
    expect(reviewApplies(agent)).toBe(true)
    expect(history.saveAgentRecord.mock.calls.at(-1)?.[0].approval).toBe('autoReview')
  })

  it('开跑前定下的交给新会话，不看起步值', async () => {
    const { agent } = setup({ executionMode: 'strict' })
    agent.setApproval('free')
    await agent.run('做件事', createMockContext())

    expect(agent.getApproval()).toBe('free')
    expect(agent.executionMode).toBe('free')
  })

  it('接回的会话用它记下的方式', async () => {
    const record = {
      id: 'session_old', timestamp: 1, terminalId: '', agentKey: 'tab-1', terminalType: 'local',
      userTask: 'x', steps: [], duration: 1, status: 'completed', approval: 'strict',
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }],
    }
    const { agent } = setup({ record, executionMode: 'free' })
    await agent.run('接着做', createMockContext({ sessionId: 'session_old', sessionStartTime: 1 }))

    expect(agent.getApproval()).toBe('strict')
    expect(agent.executionMode).toBe('strict')
  })

  it('跑着的时候改：这一轮立即按新方式问，并落盘', async () => {
    const { agent, history } = setup({ review: true })
    await agent.run('先做一件', createMockContext())
    agent.injectCurrentRun({ id: 'r', isRunning: true, pendingUserMessages: [], steps: [], config: { executionMode: 'relaxed' } })

    agent.setApproval('strict')

    expect(agent.exposeCurrentRun()!.config.executionMode).toBe('strict')
    expect(history.updateConversationApproval).toHaveBeenCalledWith(expect.stringMatching(/^session_/), 'strict')
    expect(reviewApplies(agent)).toBe(false)
  })

  it('渠道给某一轮指定执行档时按它跑，不改这场记下的方式', async () => {
    const { agent } = setup({ executionMode: 'relaxed', review: true })
    await agent.run('先做一件', createMockContext())

    agent.updateConfig({ executionMode: 'free' })
    await agent.run('再做一件', createMockContext())
    expect(agent.executionMode).toBe('free')
    expect(agent.getApproval()).toBe('autoReview')

    await agent.run('第三件', createMockContext())
    expect(agent.executionMode).toBe('relaxed')
  })

  it('渠道发起的第一轮：这场记下的是起步值，替我审批那一轮跟全局开关', async () => {
    const { agent } = setup({ executionMode: 'strict', review: false })
    agent.updateConfig({ executionMode: 'relaxed' })
    await agent.run('IM 来的一句', createMockContext())

    expect(agent.executionMode).toBe('relaxed')
    expect(agent.getApproval()).toBe('strict')
    expect(reviewApplies(agent)).toBe(false)
  })

  it('这场记的是替我审批，渠道那一轮不跟着它', async () => {
    const { agent } = setup({ review: false })
    agent.setApproval('autoReview')
    await agent.run('桌面上一句', createMockContext())
    expect(reviewApplies(agent)).toBe(true)

    agent.updateConfig({ executionMode: 'relaxed' })
    await agent.run('IM 来的一句', createMockContext())
    expect(reviewApplies(agent)).toBe(false)
    expect(agent.getApproval()).toBe('autoReview')
  })

  it('IM 明确开了替我审批：这一轮走评审，不改这场记下的', async () => {
    const { agent } = setup({ executionMode: 'relaxed', review: false })
    await agent.run('桌面上一句', createMockContext())
    expect(agent.getApproval()).toBe('relaxed')
    expect(reviewApplies(agent)).toBe(false)

    agent.updateConfig({ executionMode: 'relaxed', autoApprovalReview: true })
    await agent.run('IM 来的一句', createMockContext())
    expect(reviewApplies(agent)).toBe(true)
    expect(agent.executionMode).toBe('relaxed')
    expect(agent.getApproval()).toBe('relaxed')

    await agent.run('回到桌面', createMockContext())
    expect(reviewApplies(agent)).toBe(false)
    expect(agent.executionMode).toBe('relaxed')
  })

  it('IM 明确没开替我审批：不跟着桌面这场，也不跟着全局开关', async () => {
    const { agent } = setup({ review: true })
    await agent.run('桌面上一句', createMockContext())
    expect(reviewApplies(agent)).toBe(true)

    agent.updateConfig({ executionMode: 'relaxed', autoApprovalReview: false })
    await agent.run('IM 来的一句', createMockContext())
    expect(reviewApplies(agent)).toBe(false)
    expect(agent.getApproval()).toBe('autoReview')
  })

  it('自由档即使带了替我审批也不评', async () => {
    const { agent } = setup({ review: false })
    agent.updateConfig({ executionMode: 'free', autoApprovalReview: true })
    await agent.run('IM 来的一句', createMockContext())
    expect(agent.executionMode).toBe('free')
    expect(reviewApplies(agent)).toBe(false)
  })

  it('换成全新一场时，之前先记下的不带过去', () => {
    const { agent } = setup()
    agent.setApproval('free')
    agent.startNewSession()
    expect(agent.getApproval()).toBeUndefined()
  })
})

// ==================== 每场任务的出身（谁派的） ====================

describe('每场任务的出身（谁派的）', () => {
  function setup(opts: { record?: Record<string, unknown> } = {}) {
    const history = {
      getAgentRecordById: vi.fn().mockReturnValue(opts.record),
      saveAgentRecord: vi.fn(),
      updateConversationTitle: vi.fn().mockReturnValue(true),
      updateConversationApproval: vi.fn().mockReturnValue(true),
      getAgentRecordStore: vi.fn(() => history),
    }
    const services = createMockServices({ historyService: history as any, configService: createMockConfigService() as any })
    const ai = services.aiService as any
    ai.chat = vi.fn().mockResolvedValue('标题')
    ai.chatWithToolsStream.mockImplementation((_m: any, _t: any, _onChunk: any, _c: any, onDone: any) => {
      onDone({ content: '好了', tool_calls: undefined })
      return Promise.resolve()
    })
    const agent = new TestAgent(services)
    const started: Array<Record<string, unknown> | undefined> = []
    agent.setCallbacks({ onStart: (_id, _task, session) => { started.push(session as Record<string, unknown> | undefined) } })
    return { agent, history, started }
  }
  const lastSaved = (history: ReturnType<typeof setup>['history']) => history.saveAgentRecord.mock.calls.at(-1)?.[0]

  it('开跑前记下的出身，新会话建好时交给它：写进落盘记录，也告诉界面', async () => {
    const { agent, history, started } = setup()
    agent.armAssignedBy('companion')
    await agent.run('做件事', createMockContext())

    expect(lastSaved(history)?.assignedBy).toBe('companion')
    expect(started[0]?.assignedBy).toBe('companion')
  })

  it('用户自己开的：记录里没有这一项，开跑事件里也没有', async () => {
    const { agent, history, started } = setup()
    await agent.run('做件事', createMockContext())

    expect(lastSaved(history)).not.toHaveProperty('assignedBy')
    expect(started[0]).not.toHaveProperty('assignedBy')
  })

  it('同一场里接着聊，出身不变', async () => {
    const { agent, history } = setup()
    agent.armAssignedBy('companion')
    await agent.run('第一句', createMockContext())
    await agent.run('第二句', createMockContext())

    expect(lastSaved(history)?.assignedBy).toBe('companion')
  })

  it('换成全新一场（新对话 / 另起会话）时，先记下的不带过去', async () => {
    const reset = setup()
    reset.agent.armAssignedBy('companion')
    reset.agent.resetSession()
    await reset.agent.run('做件事', createMockContext())
    expect(lastSaved(reset.history)).not.toHaveProperty('assignedBy')

    // 已经交给上一场的，也不会跟到下一场
    const next = setup()
    next.agent.armAssignedBy('companion')
    await next.agent.run('第一场', createMockContext())
    next.agent.startNewSession()
    await next.agent.run('第二场', createMockContext())
    expect(lastSaved(next.history)).not.toHaveProperty('assignedBy')
  })

  it('重开历史里的联络派任务：出身从记录接回，接着聊仍是联络派的', async () => {
    const record = {
      id: 'session_assigned', timestamp: 1, terminalId: '', agentKey: 'assistant-1', terminalType: 'assistant',
      userTask: 'x', steps: [], duration: 1, status: 'completed', assignedBy: 'companion',
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }],
    }
    const { agent, history } = setup({ record })
    await agent.run('接着做', createMockContext({ sessionId: 'session_assigned', sessionStartTime: 1 }))

    expect(lastSaved(history)?.assignedBy).toBe('companion')
  })

  it('用户自己的任务被联络再交代一句，不因此变成联络派的', async () => {
    const { agent, history } = setup()
    await agent.run('我自己开的', createMockContext())
    // 联络再交代：只是这一轮由联络开头，不经过 armAssignedBy
    await agent.run('联络补一句', createMockContext(), { ledBy: 'companion' })

    expect(lastSaved(history)).not.toHaveProperty('assignedBy')
  })

  describe('用户亲自说过话', () => {
    const dispatched = async () => {
      const ctx = setup()
      ctx.agent.armAssignedBy('companion')
      await ctx.agent.run('联络交代的活', createMockContext(), { ledBy: 'companion' })
      return ctx
    }

    it('联络开的头、联络再交代、目标自动续跑都不算', async () => {
      const { agent, history } = await dispatched()
      await agent.run('联络再交代一句', createMockContext(), { ledBy: 'companion' })
      await agent.run('继续', createMockContext(), { goalContinuation: true })
      expect(lastSaved(history)).not.toHaveProperty('userSpoke')
    })

    it('用户接着说一句就记下，联络之后再交代也不撤销', async () => {
      const { agent, history } = await dispatched()
      await agent.run('我来说一句', createMockContext())
      expect(lastSaved(history)?.userSpoke).toBe(true)
      await agent.run('联络再交代一句', createMockContext(), { ledBy: 'companion' })
      expect(lastSaved(history)?.userSpoke).toBe(true)
    })

    it('重开历史里用户说过话的任务，联络再交代时标记还在', async () => {
      const record = {
        id: 'session_spoke', timestamp: 1, terminalId: '', agentKey: 'assistant-1', terminalType: 'assistant',
        userTask: 'x', steps: [], duration: 1, status: 'completed', assignedBy: 'companion', userSpoke: true,
        messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }],
      }
      const { agent, history } = setup({ record })
      await agent.run('接着做', createMockContext({ sessionId: 'session_spoke', sessionStartTime: 1 }), { ledBy: 'companion' })
      expect(lastSaved(history)?.userSpoke).toBe(true)
    })

    it('跑着时补话：用户打的字算；联络补的、点选答案不算', async () => {
      const supplement = async (speak: (agent: TestAgent) => unknown) => {
        const { agent, history } = await dispatched()
        agent.injectCurrentRun({ id: 'run-x', isRunning: true, pendingUserMessages: [], steps: [] })
        await speak(agent)
        agent.injectCurrentRun(undefined as never)
        await agent.run('联络收尾', createMockContext(), { ledBy: 'companion' })
        return lastSaved(history)?.userSpoke
      }
      expect(await supplement(a => a.say('联络补一句', createMockContext(), { ledBy: 'companion' }))).toBeUndefined()
      expect(await supplement(a => a.addUserMessage('方案A', undefined, undefined, undefined, undefined, true))).toBeUndefined()
      expect(await supplement(a => a.addUserMessage('等一下，先别动'))).toBe(true)
    })

    it('开跑前就打好的字，开跑时一并记下', async () => {
      const { agent, history } = setup()
      agent.armAssignedBy('companion')
      agent.addUserMessage('顺便看下日志')
      await agent.run('联络交代的活', createMockContext(), { ledBy: 'companion' })
      expect(lastSaved(history)?.userSpoke).toBe(true)
    })
  })
})

describe('Agent.appendGoalNotice', () => {
  it('结束后的说明写进会话，不写进已收工的 run', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    agent.ensureConversation({ terminalType: 'assistant', sessionId: 'sess_notice' })
    const finished = { id: 'run1', isRunning: false, steps: [] as AgentStep[] }
    agent.injectCurrentRun(finished)

    agent.appendGoalNotice('目标已暂停。点继续才会再推进。')

    expect(finished.steps).toHaveLength(0)
    const steps = (agent as any)._conversation.steps as AgentStep[]
    expect(steps.some(s => s.type === 'proactive_notice' && s.systemInjected && s.content.includes('已暂停'))).toBe(true)
  })

  it('还在跑时写进当前 run，等这一轮一起落盘', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    agent.ensureConversation({ terminalType: 'assistant', sessionId: 'sess_notice2' })
    const running = { id: 'run2', isRunning: true, steps: [] as AgentStep[] }
    agent.injectCurrentRun(running)

    agent.appendGoalNotice('目标已暂停。点继续才会再推进。')

    expect(running.steps).toHaveLength(1)
    expect(running.steps[0].systemInjected).toBe(true)
    const steps = (agent as any)._conversation.steps as AgentStep[]
    expect(steps.some(s => s.type === 'proactive_notice')).toBe(false)
  })
})

describe('Agent goal visibility', () => {
  it('会话还没建时，通知也带着刚挂上的目标', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)

    let notified: ReturnType<GoalContract['snapshot']> | undefined
    agent.setGoalChangedListener((goal) => { notified = goal })
    agent.setGoal(started)
    agent.notifyGoalChanged()

    expect(agent.getGoal()?.objective).toBe('把测试跑绿')
    expect(notified?.objective).toBe('把测试跑绿')
    expect(notified?.status).toBe('active')
  })

  it('推进中把这一轮已经报上来的 token 算进通知，不改落盘的账', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    agent.setGoal(started)

    let notified: ReturnType<GoalContract['snapshot']> | undefined
    agent.setGoalChangedListener((goal) => { notified = goal })
    agent.chargeRunToGoal(started.goalId)
    agent.injectCurrentRun({
      id: 'run-live',
      isRunning: true,
      tokenUsage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 12_500 },
    })
    agent.notifyGoalChanged()

    expect(agent.getGoal()?.tokensUsed).toBe(0)
    expect(notified?.tokensUsed).toBe(12_500)

    agent.injectCurrentRun({ id: 'run-live', isRunning: false, tokenUsage: { total_tokens: 12_500 } })
    agent.notifyGoalChanged()
    expect(notified?.tokensUsed).toBe(0)
  })

  it('这一轮不算在目标头上时（暂停期间随口聊的），通知里也不加', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    agent.setGoal(started)

    let notified: ReturnType<GoalContract['snapshot']> | undefined
    agent.setGoalChangedListener((goal) => { notified = goal })
    agent.chargeRunToGoal(undefined)
    agent.injectCurrentRun({
      id: 'run-chat',
      isRunning: true,
      tokenUsage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 9_000 },
    })
    agent.notifyGoalChanged()

    expect(notified?.tokensUsed).toBe(0)
  })

  it('这一轮里目标刚宣布达成：已经花的 token 和时间仍然算上，数字不倒退', () => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    agent.setGoal(started)

    let notified: ReturnType<GoalContract['snapshot']> | undefined
    agent.setGoalChangedListener((goal) => { notified = goal })
    agent.chargeRunToGoal(started.goalId)
    ;(agent as any)._runStartedAt = Date.now() - 40_000
    agent.injectCurrentRun({
      id: 'run-live',
      isRunning: true,
      tokenUsage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 470_000 },
    })
    started.markAchieved()
    agent.notifyGoalChanged()

    expect(notified?.status).toBe('achieved')
    expect(notified?.tokensUsed).toBe(470_000)
    expect(notified?.timeUsedSeconds).toBeGreaterThanOrEqual(40)
  })
})

describe('Agent goal accounting', () => {
  const runOnce = async (prepare: (goal: GoalContract) => void, options?: RunOptions) => {
    const agent = new TestAgent(createMockServices())
    agent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    agent.setGoal(started)
    prepare(started)

    const aiService = agent.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
    aiService.chatWithToolsStream.mockImplementation(
      (_messages, _tools, onChunk, _onToolCall, onDone) => {
        onChunk('好')
        onDone({
          content: '好',
          tool_calls: undefined,
          usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 },
        })
        return Promise.resolve()
      }
    )
    await agent.run('go', createMockContext(), options)
    return { outcome: agent.getLastRunOutcome(), goal: started }
  }

  it('开跑时目标在推进：这一轮的用量记在它头上', async () => {
    const { outcome, goal } = await runOnce(() => {})
    expect(outcome?.goalId).toBe(goal.goalId)
    expect(outcome?.tokenDelta).toBe(1000)
  })

  it('开跑时目标已暂停：这一轮不算在它头上', async () => {
    const { outcome } = await runOnce(goal => { goal.pause() })
    expect(outcome?.goalId).toBeUndefined()
    expect(outcome?.tokenDelta).toBe(1000)
  })

  it('续跑和预算用尽后的收尾那一轮，仍算在目标头上', async () => {
    const { outcome, goal } = await runOnce(g => { g.accountUsage({ expectedGoalId: g.goalId, tokenDelta: 1, timeDeltaSeconds: 0 }) }, { goalContinuation: true })
    expect(outcome?.goalId).toBe(goal.goalId)
  })

  it('这一轮带了开头说明：紧跟在系统塞进来的那一轮后面上墙一行小字，不冒用户气泡', async () => {
    const steps: AgentStep[] = []
    await runOnce(() => {}, {
      goalContinuation: true,
      openingNotice: '已继续推进目标。',
      callbacks: { onStep: (_runId, step) => { steps.push(step) } },
    })

    const types = steps.map(s => s.type)
    const task = types.indexOf('user_task')
    const notice = types.indexOf('proactive_notice')
    expect(task).toBeGreaterThanOrEqual(0)
    expect(notice).toBe(task + 1)
    expect(steps[task].systemInjected).toBe(true)
    expect(steps[notice]).toMatchObject({ content: '已继续推进目标。', systemInjected: true })
  })

  it('没有开头说明的续跑：不多出小字', async () => {
    const steps: AgentStep[] = []
    await runOnce(() => {}, {
      goalContinuation: true,
      callbacks: { onStep: (_runId, step) => { steps.push(step) } },
    })

    expect(steps.some(s => s.type === 'proactive_notice')).toBe(false)
  })
})

describe('伙计的用量算进主人这场', () => {
  function parentRun() {
    return {
      id: 'parent-run',
      isRunning: true,
      originalUserRequest: '派伙计去看',
      aborted: false,
      executionPhase: 'executing_tool' as const,
      steps: [] as AgentStep[],
      messages: [] as AiMessage[],
      taskMessageLog: [] as AiMessage[],
      pendingUserMessages: [],
      realtimeOutputBuffer: [] as string[],
      config: { enabled: true, maxSteps: 0, commandTimeout: 30000, autoExecuteSafe: true, autoExecuteModerate: true, executionMode: 'strict' as const, debugMode: false },
      context: createMockContext(),
      tokenUsage: undefined as TokenUsage | undefined,
    }
  }

  it('伙计问完一次模型，主人这场的消耗、落盘用量和目标已用都加上这一次', async () => {
    const parent = new TestAgent(createMockServices())
    parent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    parent.setGoal(started)
    parent.chargeRunToGoal(started.goalId)
    const run = parentRun()
    parent.injectCurrentRun(run)

    let consumed = 0
    let prompt = 0
    let completion = 0
    let cacheHit = 0
    parent.setCallbacks({
      onContextBar: (_id, bar) => {
        consumed = bar.consumedTokens ?? 0
        prompt = bar.consumedPromptTokens ?? 0
        completion = bar.consumedCompletionTokens ?? 0
        cacheHit = bar.consumedCacheHitTokens ?? 0
      },
    })
    let goalShown = 0
    parent.setGoalChangedListener(goal => { goalShown = goal?.tokensUsed ?? 0 })

    const child = new TestAgent(createMockServices())
    child.markAsSubAgent()
    child.bindConfirmationHost(parent, '甲')
    const childAi = child.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
    const usage = {
      prompt_tokens: 4000,
      completion_tokens: 300,
      total_tokens: 4300,
      cache_hit_tokens: 3500,
      cache_miss_tokens: 500,
    }
    childAi.chatWithToolsStream.mockImplementation(
      (_messages, _tools, _onChunk, _onToolCall, onDone) => {
        onDone({ content: '看完了', usage })
        return Promise.resolve()
      }
    )

    await child.run('去看那段日志', createMockContext())
    await child.run('再看一眼', createMockContext())

    expect(run.tokenUsage).toEqual({
      prompt_tokens: 8000,
      completion_tokens: 600,
      total_tokens: 8600,
      cache_hit_tokens: 7000,
      cache_miss_tokens: 1000,
    })
    expect(consumed).toBe(8600)
    expect(prompt).toBe(8000)
    expect(completion).toBe(600)
    expect(cacheHit).toBe(7000)
    expect(goalShown).toBe(8600)
    expect(parent.getGoal()?.tokensUsed).toBe(0)
  })

  it('接口没回报精确用量时，估算只进眼前的数字，不进落盘和目标', async () => {
    const parent = new TestAgent(createMockServices())
    parent.setAgentId('tab-1')
    const started = GoalContract.start('把测试跑绿')
    if ('error' in started) throw new Error(started.error)
    parent.setGoal(started)
    parent.chargeRunToGoal(started.goalId)
    const run = parentRun()
    parent.injectCurrentRun(run)

    let consumed = 0
    parent.setCallbacks({
      onContextBar: (_id, bar) => { consumed = bar.consumedTokens ?? 0 },
    })
    let goalShown = 0
    parent.setGoalChangedListener(goal => { goalShown = goal?.tokensUsed ?? 0 })

    const child = new TestAgent(createMockServices())
    child.markAsSubAgent()
    child.bindConfirmationHost(parent, '甲')
    const childAi = child.exposeServices().aiService as unknown as ReturnType<typeof createMockAiService>
    childAi.chatWithToolsStream.mockImplementation(
      (_messages, _tools, onChunk, _onToolCall, onDone) => {
        onChunk('看了一半')
        onDone({ content: '看了一半' })
        return Promise.resolve()
      }
    )

    await child.run('去看那段日志', createMockContext())

    expect(run.tokenUsage).toBeUndefined()
    expect(consumed).toBeGreaterThan(0)
    expect(goalShown).toBe(0)
  })
})


describe('组织历史按根会话过滤', () => {
  it('保留当前会话两种来源，排除sourceSessionId或组织来源属于其它会话的记录', () => {
    const a=new TestAgent(createMockServices())
    vi.spyOn(a,'getSessionId').mockReturnValue('child-session')
    vi.spyOn(a,'rootSessionId').mockReturnValue('root-session')
    const view=(teamId:string,sessionId?:string)=>({teamId,sessionId,members:[],teams:[],total:0,live:0})
    ;(a as any)._conversation={steps:[
      {organization:view('own-without-source')},
      {sourceSessionId:'root-session',organization:view('own-with-source','root-session')},
      {sourceSessionId:'foreign',organization:view('foreign-step','root-session')},
      {organization:view('foreign-org','foreign')},
    ]}
    const executor=a.testToolExecutorConfig({context:createMockContext(),pendingUserMessages:[]})
    expect(executor.getOrganizationHistory().map((v:{teamId?:string})=>v.teamId)).toEqual(['own-without-source','own-with-source'])
  })
})


describe('运行时用户上下文来源',()=>{
  const makeRun=(pending:unknown[])=>({id:'context-run',isRunning:true,steps:[],messages:[{role:'user',content:'原始用户任务'},{role:'assistant',content:'原始答复'}],taskMessageLog:[{role:'user',content:'原始用户任务'},{role:'assistant',content:'原始答复'}],pendingUserMessages:pending,context:createMockContext()})
  it('敲门、后台通知和任务回执均仍送主模型，但不冒充用户轮次',()=>{
    const a=new TestAgent(createMockServices())
    const run=makeRun([{message:'仅敲门通知',silent:true,subAgentKnock:true},{message:'仅后台通知',silent:true,backgroundNotice:true},{message:'仅任务回执',silent:true,delivery:{kind:'receipt',receipt:{body:'仅任务回执',footerWhenPresent:'',footerWhenAway:'',footerBesideMessages:'',display:'做完了'}}}])
    a.injectCurrentRun(run);a.testProcessPendingUserMessages(run)
    expect(run.messages.at(-1)?.content).toContain('仅敲门通知')
    const cleaned=sanitizeParentMessages(run.messages as AiMessage[])
    expect(cleaned).toEqual([{role:'user',content:'原始用户任务'},{role:'assistant',content:'原始答复'}])
    expect(applyForkTurns(cleaned,{kind:'last',n:1})[0].content).toBe('原始用户任务')
    expect(sanitizeParentMessages(run.taskMessageLog as AiMessage[])).toEqual(cleaned)
  })
  it('同批混合保留每条用户交代和静默点选答案，重开后仍能裁剪且不多切任务',()=>{
    const a=new TestAgent(createMockServices())
    const run=makeRun([{message:'混合敲门通知',silent:true,subAgentKnock:true},{message:'用户中途改任务',userInput:true},{message:'用户点选的答案',silent:true,userInput:true},{message:'混合后台通知',silent:true,backgroundNotice:true},{message:'未知静默通知',silent:true}])
    a.injectCurrentRun(run);a.testProcessPendingUserMessages(run)
    const live=sanitizeParentMessages(run.messages as AiMessage[])
    const restored=sanitizeParentMessages(JSON.parse(JSON.stringify(run.taskMessageLog)))
    expect(restored).toEqual(live)
    expect(JSON.stringify(live)).toContain('用户中途改任务')
    expect(JSON.stringify(live)).not.toContain('混合敲门通知')
    expect(JSON.stringify(live)).not.toContain('混合后台通知')
    expect(JSON.stringify(live)).not.toContain('未知静默通知')
    const last=applyForkTurns(live,{kind:'last',n:1})
    expect(last).toHaveLength(1)
    expect(last[0].content).toContain('用户点选的答案')
    expect(last[0].content).not.toContain('用户中途改任务')
    expect(splitMessagesIntoTasks(run.taskMessageLog as AiMessage[],()=> 'task-id')).toHaveLength(1)
  })
})
