/**
 * AgentRole 端到端测试（真实 SailFish.run() + 脚本化假模型）
 *
 * 验证角色对象不只停留在注册表查询，而是真正贯通 SailFish 的完整执行链路：
 * - 工作台角色（companion）通过 RoleRegistry 注入 manage_tasks、全渠道定位提示词与 <sf_workbench>companion</sf_workbench>；
 * - 同一工作台下的多角色（一台多角）按显式 roleId 切换能力开关、专属工具、角色提示词与工具裁剪钩子。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/tmp/sailfish-role-e2e-test'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0'),
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))

vi.mock('../../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null),
}))

let mockEnabledUserSkills: Array<{ id: string; name: string; description?: string }> = []

vi.mock('../../../user-skill.service', () => ({
  getUserSkillService: () => ({
    getEnabledSkills: () => mockEnabledUserSkills,
    buildSkillsSummary: () =>
      mockEnabledUserSkills.length > 0
        ? `# 用户技能\n\n有 ${mockEnabledUserSkills.length} 个用户技能可用，用 skill 工具 load/unload。\n` +
          mockEnabledUserSkills.map(s => `- \`${s.id}\`: ${s.name}`).join('\n')
        : '',
    getSkill: () => undefined,
  }),
  parseUserSkillId: () => null,
  toUserSkillId: (id: string) => `user:${id}`,
}))

vi.mock('../../../config.service', () => ({
  getConfigService: () => ({ get: () => undefined }),
}))

vi.mock('../../../web-search/index', () => ({
  isConfigured: () => false,
  getApiKey: () => '',
}))

import { SailFish } from '../../sailfish'
import { roleRegistry, type AgentRole } from '../index'
import type { AgentContext, AgentServices } from '../../types'
import type { AiMessage, ToolDefinition } from '../../../ai.service'
import { COMPANION_AGENT_KEY } from '@shared/types'
import { MANAGE_TASKS } from '@sailfish/workbench-companion/agent-tools'
import { executeTool } from '../../tools/index'
import type { ToolExecutorConfig } from '../../tools/types'

function makeCapturedServices() {
  const captured: Array<{ messages: AiMessage[]; tools: ToolDefinition[] }> = []
  const services: AgentServices = {
    aiService: {
      chat: vi.fn().mockResolvedValue(''),
      chatWithTools: vi.fn().mockResolvedValue({ content: '', tool_calls: [] }),
      chatWithToolsStream: vi.fn(async (
        messages: AiMessage[],
        tools: ToolDefinition[],
        _onChunk: (s: string) => void,
        _onToolCall: unknown,
        onDone: (r: { content: string; tool_calls: [] }) => void,
      ) => {
        captured.push({ messages: [...messages], tools: [...tools] })
        onDone({ content: 'ok', tool_calls: [] })
        return () => {}
      }),
    } as unknown as AgentServices['aiService'],
    ptyService: {} as AgentServices['ptyService'],
    configService: {
      getAgentOnboardingCompleted: () => true,
      getProactiveCompact: () => 'off',
      getLanguage: () => 'zh-CN',
      get: () => undefined,
      getActiveAiProfile: () => '',
      getAiProfiles: () => [],
      getAgentMbti: () => null,
      getAgentName: () => 'SailFish',
      getAiRules: () => '',
      hasVisionCapability: () => false,
      isAutoApprovalReviewEnabled: () => false,
    } as unknown as AgentServices['configService'],
  }
  return { services, captured }
}

function baseContext(extra?: Partial<AgentContext>): AgentContext {
  return {
    terminalType: 'assistant',
    terminalOutput: [],
    systemInfo: { os: 'darwin', shell: '/bin/zsh' },
    ...extra,
  }
}

describe('AgentRole 端到端（真实 SailFish.run）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEnabledUserSkills = []
  })

  afterEach(() => {
    roleRegistry.unregisterWorkbenchRoles('studio')
  })

  it('联络角色通过 RoleRegistry 全链路生效：静默预加载轻量秘书技能、保留轻联网与邮箱只读，排除重执行/写邮件/技能/MCP/插件且执行层拦截绕过与 command_probe', async () => {
    const { services, captured } = makeCapturedServices()
    services.mcpService = {
      shouldDeferTools: () => true,
      getServerCatalogText: () => '- github（mcp:github）：查询 PR/Issue',
      getToolDefinitionsByServerIds: () => [
        {
          type: 'function',
          function: {
            name: 'mcp_github_list_issues',
            description: 'mock mcp tool',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      getServerStatuses: () => [],
    } as unknown as AgentServices['mcpService']
    services.pluginRegistry = {
      getToolDefinitions: () => [
        {
          type: 'function',
          function: {
            name: 'plugin_demo_run',
            description: 'mock plugin tool',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      executeTool: vi.fn().mockResolvedValue({ success: true, output: 'plugin-ran' }),
      hookBus: { hasHandlers: () => false },
    } as unknown as AgentServices['pluginRegistry']

    const agent = new SailFish(services)
    agent.setAgentId(COMPANION_AGENT_KEY)

    await agent.run('你好', baseContext())

    expect(captured).toHaveLength(1)
    const { messages, tools } = captured[0]
    const names = tools.map(t => t.function.name)
    for (const kept of [
      MANAGE_TASKS,
      'talk_to_user',
      'ask_user',
      'search_knowledge',
      'search_history',
      'web_fetch',
      'todo_list',
      'todo_complete',
      'contact_search',
      'calendar_list',
      'calendar_create',
      'email_list',
      'email_read',
      'watch_list',
      'watch_create',
    ]) {
      expect(names).toContain(kept)
    }
    for (const removed of [
      'exec',
      'await_exec',
      'read_file',
      'file_search',
      'edit_file',
      'write_text_file',
      'email_send',
      'email_delete',
      'email_download_attachment',
      'skill',
      'plan',
      'dispatch_agents',
      'list_workbench_artifacts',
      'manage_workbench_artifacts',
      'manage_pane',
      'list_ssh_sessions',
      'mcp_github_list_issues',
      'plugin_demo_run',
    ]) {
      expect(names).not.toContain(removed)
    }

    const sys = String(messages.find(m => m.role === 'system')?.content ?? '')
    expect(sys).toContain('# 联络线定位')
    expect(sys).not.toContain('# 可用的 MCP 连接器')
    expect(sys).not.toContain('# 用户技能')
    expect(sys).toContain('# 旗鱼已启用的后台能力')

    const user = String(messages.find(m => m.role === 'user')?.content ?? '')
    expect(user).toContain('<sf_workbench>companion</sf_workbench>')

    // 执行层硬拦：即使绕过 schema 层直接调用 executeTool，也必须拒绝不在可用列表里的工具
    const executor = {
      agentId: COMPANION_AGENT_KEY,
      isAborted: () => false,
      isToolAllowed: (name: string) => agent.getAvailableTools().some(t => t.function.name === name),
      skillSession: (agent as unknown as { getSkillSession: () => ToolExecutorConfig['skillSession'] }).getSkillSession(),
      pluginRegistry: services.pluginRegistry,
      mcpService: services.mcpService,
    } as unknown as ToolExecutorConfig
    for (const blockedName of ['exec', 'read_file', 'email_send', 'email_delete', 'skill', 'mcp_github_list_issues', 'plugin_demo_run']) {
      const res = await executeTool(
        undefined,
        { id: `tc-${blockedName}`, type: 'function', function: { name: blockedName, arguments: '{}' } },
        {} as never,
        [],
        executor,
      )
      expect(res.success).toBe(false)
    }
    expect(
      (services.pluginRegistry!.executeTool as ReturnType<typeof vi.fn>).mock.calls,
    ).toHaveLength(0)

    // 联络会话内调用 watch_create(command_probe) 也必须在执行层被拦截
    const probeRes = await executeTool(
      undefined,
      {
        id: 'tc-watch-probe',
        type: 'function',
        function: {
          name: 'watch_create',
          arguments: JSON.stringify({
            name: '非法命令探针',
            prompt: '检查磁盘',
            triggers: [{ type: 'command_probe', command: 'df -h', probe_interval: 60, trigger_on: 'output_changed' }],
          }),
        },
      },
      {} as never,
      [],
      executor,
    )
    expect(probeRes.success).toBe(false)
    expect(probeRes.error).toContain('command_probe')

    // 尊重用户内置技能开关：禁用 todo 技能时，联络不预加载也不暴露 todo_* 工具
    const disabledRun = makeCapturedServices()
    disabledRun.services.configService = {
      ...disabledRun.services.configService!,
      get: (key: string) => (key === 'disabledBuiltinSkills' ? ['todo'] : undefined),
    } as unknown as AgentServices['configService']
    const disabledAgent = new SailFish(disabledRun.services)
    disabledAgent.setAgentId(COMPANION_AGENT_KEY)
    await disabledAgent.run('看下待办', baseContext())
    const disabledNames = disabledRun.captured[0].tools.map(t => t.function.name)
    expect(disabledNames).not.toContain('todo_list')
    expect(disabledNames).not.toContain('todo_complete')
    expect(disabledNames).toContain('contact_search')

    // 对比：普通任务（assistant）不受联络收口影响，仍持有执行/技能/计划/子智能体/插件与 MCP 目录
    const taskRun = makeCapturedServices()
    taskRun.services.mcpService = services.mcpService
    taskRun.services.pluginRegistry = services.pluginRegistry
    const taskAgent = new SailFish(taskRun.services)
    taskAgent.setAgentId('tab-task-1')
    await taskAgent.run('帮我干活', baseContext())

    const taskNames = taskRun.captured[0].tools.map(t => t.function.name)
    expect(taskNames).toContain('exec')
    expect(taskNames).toContain('read_file')
    expect(taskNames).toContain('write_text_file')
    expect(taskNames).toContain('skill')
    expect(taskNames).toContain('plan')
    expect(taskNames).toContain('dispatch_agents')
    expect(taskNames).toContain('plugin_demo_run')
    expect(taskNames).not.toContain(MANAGE_TASKS)
    const taskSys = String(taskRun.captured[0].messages.find(m => m.role === 'system')?.content ?? '')
    expect(taskSys).toContain('# 可用的 MCP 连接器')
    expect(taskSys).not.toContain('# 旗鱼已启用的后台能力')
  })

  it('联络系统提示词注入三态「旗鱼已启用的后台能力」，并抑制带 skill load 指引的「# 用户技能」', async () => {
    mockEnabledUserSkills = [
      {
        id: 'wind-finance',
        name: '万得金融',
        description: '用于金融数据、行情查询、市场分析、今日大盘、市场主线、板块轮动、资金流向、估值、选股、复盘与交易计划等场景。',
      },
    ]
    const configuredServers = [
      { id: 'qcc-risk', name: '企查查-风险信息', enabled: true, whenToUse: '查询企业工商与风险信息' },
      { id: 'yingmi', name: '盈米基金', enabled: true },
      { id: 'uninit-mcp', name: '烯牛数据', enabled: true },
      { id: 'disabled-mcp', name: '已停用数据源', enabled: false },
    ]
    const { services, captured } = makeCapturedServices()
    services.configService = {
      ...services.configService!,
      get: () => undefined,
      getMcpServers: () => configuredServers,
    } as unknown as AgentServices['configService']
    services.mcpService = {
      shouldDeferTools: () => true,
      getServerCatalogText: () => '- mcp:qcc-risk（企查查-风险信息）：查询企业工商与风险信息',
      getServerStatuses: () => [
        { id: 'qcc-risk', name: '企查查-风险信息', connected: true, toolCount: 38, resourceCount: 0, promptCount: 0 },
        { id: 'yingmi', name: '盈米基金', connected: false, error: '连接超时', toolCount: 0, resourceCount: 0, promptCount: 0 },
        { id: 'disabled-mcp', name: '已停用数据源', connected: false, error: '已停用', toolCount: 0, resourceCount: 0, promptCount: 0 },
      ],
      getDelegatedCatalogItems: (cfgs?: typeof configuredServers) => {
        expect(cfgs).toEqual(configuredServers)
        return {
          connected: [
            { id: 'qcc-risk', name: '企查查-风险信息', whenToUse: '查询企业工商与风险信息', toolCount: 38 },
          ],
          disconnected: [
            { id: 'yingmi', name: '盈米基金', error: '连接超时' },
            { id: 'uninit-mcp', name: '烯牛数据' },
          ],
        }
      },
      getToolDefinitionsByServerIds: () => [],
      getAllTools: () => [],
    } as unknown as AgentServices['mcpService']

    const companion = new SailFish(services)
    companion.setAgentId(COMPANION_AGENT_KEY)
    await companion.run('帮我查下某公司风险', baseContext())

    const companionSys = String(
      captured[0].messages.find(m => m.role === 'system')?.content ?? '',
    )
    expect(companionSys).toContain('# 旗鱼已启用的后台能力')
    expect(companionSys).not.toMatch(/^# 用户技能$/m)
    expect(companionSys).not.toContain('用 skill 工具 load/unload')
    expect(companionSys).not.toContain('# 可用的 MCP 连接器')
    // 后台内置技能包含未预加载的 word，不重复列联络已预加载的本地待办
    expect(companionSys).toMatch(/## 内置技能（\d+）/)
    expect(companionSys).toContain('Word')
    expect(companionSys).not.toMatch(/## 内置技能（\d+）[\s\S]*?- 本地待办/)
    // 已启用用户技能（不截断长描述）
    expect(companionSys).toContain('## 用户技能（1）')
    expect(companionSys).toContain(
      '万得金融：用于金融数据、行情查询、市场分析、今日大盘、市场主线、板块轮动、资金流向、估值、选股、复盘与交易计划等场景。',
    )
    // 三态 MCP：x/y 已连通 + 未连通项带 [未连通] 与原因 + 已停用不出现
    expect(companionSys).toContain('## MCP 连接器（1/3 已连通）')
    expect(companionSys).toContain('- 企查查-风险信息：查询企业工商与风险信息')
    expect(companionSys).toContain('- [未连通] 盈米基金（连接超时）')
    expect(companionSys).toContain('- [未连通] 烯牛数据（当前未连接）')
    expect(companionSys).not.toContain('已停用数据源')

    // 对照：普通任务（assistant）仍走原有「# 用户技能」与「# 可用的 MCP 连接器」，不注入后台能力目录
    const taskRun = makeCapturedServices()
    taskRun.services.configService = services.configService
    taskRun.services.mcpService = services.mcpService
    const taskAgent = new SailFish(taskRun.services)
    taskAgent.setAgentId('tab-task-catalog-check')
    await taskAgent.run('查一下某公司风险', baseContext())

    const taskSys = String(
      taskRun.captured[0].messages.find(m => m.role === 'system')?.content ?? '',
    )
    expect(taskSys).toContain('# 用户技能')
    expect(taskSys).toContain('# 可用的 MCP 连接器')
    expect(taskSys).not.toContain('# 旗鱼已启用的后台能力')

    // 热复用路径：同一联络会话第二轮（MCP 连通态变化 + 用户技能停用）实时原地刷新，不重复叠加
    mockEnabledUserSkills = []
    ;(services.mcpService as unknown as { getDelegatedCatalogItems: () => unknown }).getDelegatedCatalogItems = () => ({
      connected: [
        { id: 'qcc-risk', name: '企查查-风险信息', whenToUse: '查询企业工商与风险信息', toolCount: 38 },
        { id: 'yingmi', name: '盈米基金', toolCount: 71 },
      ],
      disconnected: [
        { id: 'uninit-mcp', name: '烯牛数据' },
      ],
    })
    await companion.run('再看一眼 MCP 状态', baseContext())

    const hotSys = String(
      captured[1].messages.find(m => m.role === 'system')?.content ?? '',
    )
    expect(hotSys.match(/# 旗鱼已启用的后台能力/g)).toHaveLength(1)
    expect(hotSys).not.toContain('万得金融')
    expect(hotSys).toContain('## MCP 连接器（2/3 已连通）')
    expect(hotSys).toContain('- 盈米基金（71 工具）')
    expect(hotSys).not.toContain('[未连通] 盈米基金')
    expect(hotSys).toContain('- [未连通] 烯牛数据（当前未连接）')
  })

  it('自定义工作台多角色（一台多角）：按 roleId 切换专属工具、工具过滤、系统提示词与工作台标签', async () => {
    const customTool = {
      type: 'function' as const,
      function: {
        name: 'review_checklist',
        description: '仅评审角色可见的检查清单工具',
        parameters: { type: 'object', properties: {} },
      },
    }
    const devRole: AgentRole = {
      id: 'studio:dev',
      workbenchKind: 'studio',
      workbenchTag: 'studio',
      rolePrompt: '# 工作室开发角色\n负责编码实现。',
      capabilities: {
        supportsGoal: true,
        hasArtifactPanel: false,
        hasTerminalSeat: true,
        supportsPlan: true,
        supportsSubAgents: true,
        workersMayUseRemoteHosts: false,
      },
    }
    const reviewerRole: AgentRole = {
      id: 'studio:reviewer',
      workbenchKind: 'studio',
      workbenchTag: 'studio-review',
      rolePrompt: '# 工作室评审角色\n只读审查，不修改文件。',
      extraTools: [customTool],
      capabilities: {
        supportsGoal: false,
        hasArtifactPanel: false,
        hasTerminalSeat: false,
        supportsPlan: false,
        supportsSubAgents: false,
        workersMayUseRemoteHosts: false,
      },
      filterTools: tools => tools.filter(t => t.function.name !== 'write_text_file' && t.function.name !== 'edit_file'),
    }

    roleRegistry.registerWorkbenchRoles({
      workbenchKind: 'studio',
      defaultRoleId: devRole.id,
      roles: [devRole, reviewerRole],
    })

    // 1. 只传 workbenchKind → 命中默认 dev 角色
    const runDev = makeCapturedServices()
    const devAgent = new SailFish(runDev.services)
    devAgent.setAgentId('tab-studio-dev')
    await devAgent.run('帮我写个函数', baseContext({ workbenchKind: 'studio' }))

    const devNames = runDev.captured[0].tools.map(t => t.function.name)
    expect(devNames).toContain('plan')
    expect(devNames).toContain('write_text_file')
    expect(devNames).not.toContain('review_checklist')
    expect(String(runDev.captured[0].messages[0].content)).toContain('# 工作室开发角色')
    expect(String(runDev.captured[0].messages.find(m => m.role === 'user')?.content)).toContain('<sf_workbench>studio</sf_workbench>')

    // 2. 同一工作台显式指定 roleId=studio:reviewer → 切换到只读评审角色
    const runReview = makeCapturedServices()
    const reviewAgent = new SailFish(runReview.services)
    reviewAgent.setAgentId('tab-studio-review')
    await reviewAgent.run('帮我审一下代码', baseContext({ workbenchKind: 'studio', roleId: 'studio:reviewer' }))

    const reviewNames = runReview.captured[0].tools.map(t => t.function.name)
    expect(reviewNames).toContain('review_checklist')
    expect(reviewNames).not.toContain('plan')
    expect(reviewNames).not.toContain('dispatch_agents')
    expect(reviewNames).not.toContain('write_text_file')
    expect(reviewNames).not.toContain('edit_file')
    expect(String(runReview.captured[0].messages[0].content)).toContain('# 工作室评审角色')
    expect(String(runReview.captured[0].messages.find(m => m.role === 'user')?.content)).toContain('<sf_workbench>studio-review</sf_workbench>')
  })
})
