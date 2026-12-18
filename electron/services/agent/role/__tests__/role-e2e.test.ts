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

vi.mock('../../../user-skill.service', () => ({
  getUserSkillService: () => ({
    getEnabledSkills: () => [],
    buildSkillsSummary: () => '',
  }),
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
  })

  afterEach(() => {
    roleRegistry.unregisterWorkbenchRoles('studio')
  })

  it('联络角色通过 RoleRegistry 全链路生效：携带 manage_tasks、无 plan/dispatch_agents、注入定位提示词与 companion 标签', async () => {
    const { services, captured } = makeCapturedServices()
    const agent = new SailFish(services)
    agent.setAgentId(COMPANION_AGENT_KEY)

    await agent.run('你好', baseContext())

    expect(captured).toHaveLength(1)
    const { messages, tools } = captured[0]
    const names = tools.map(t => t.function.name)
    expect(names).toContain(MANAGE_TASKS)
    expect(names).not.toContain('plan')
    expect(names).not.toContain('dispatch_agents')
    expect(names).not.toContain('list_workbench_artifacts')

    const sys = String(messages.find(m => m.role === 'system')?.content ?? '')
    expect(sys).toContain('# 联络线定位')

    const user = String(messages.find(m => m.role === 'user')?.content ?? '')
    expect(user).toContain('<sf_workbench>companion</sf_workbench>')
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
