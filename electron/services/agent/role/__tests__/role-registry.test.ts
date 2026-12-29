import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0'),
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))

vi.mock('../../../user-skill.service', () => ({
  getUserSkillService: () => ({ getEnabledSkills: () => [] }),
}))

vi.mock('../../../config.service', () => ({
  getConfigService: () => ({ get: () => undefined }),
}))

vi.mock('../../../web-search/index', () => ({
  isConfigured: () => false,
  getApiKey: () => '',
}))

import {
  RoleRegistry,
  roleRegistry,
  registerBuiltinRoles,
  WATCH_ROLE_ID,
  WAKEUP_ROLE_ID,
  SUB_AGENT_ROLE_ID,
  type AgentRole,
  type WorkbenchRoleBundle,
} from '../index'
import { MANAGE_TASKS } from '@sailfish/workbench-companion/agent-tools'
import { COMPANION_ROLE_PROMPT } from '@sailfish/workbench-companion/prompt'
import { getAgentTools } from '../../tools'

describe('RoleRegistry', () => {
  it('默认单例已注册全部内置工作台角色与内核角色', () => {
    expect(roleRegistry.get('companion')?.workbenchKind).toBe('companion')
    expect(roleRegistry.get('assistant')?.workbenchKind).toBe('assistant')
    expect(roleRegistry.get('local')?.workbenchKind).toBe('local')
    expect(roleRegistry.get('ssh')?.workbenchKind).toBe('ssh')
    expect(roleRegistry.get(WATCH_ROLE_ID)?.workbenchKind).toBeUndefined()
    expect(roleRegistry.get(WAKEUP_ROLE_ID)?.workbenchKind).toBeUndefined()
    expect(roleRegistry.get(SUB_AGENT_ROLE_ID)?.promptMode).toBe('sub-agent')
  })

  it('联络角色携带工作台标签、全渠道角色提示词、manage_tasks 专属工具和收口能力集', () => {
    const role = roleRegistry.resolve({ conversationKind: 'companion', terminalType: 'assistant' })
    expect(role.id).toBe('companion')
    expect(role.workbenchTag).toBe('companion')
    expect(role.rolePrompt).toBe(COMPANION_ROLE_PROMPT)
    expect(role.extraTools?.map(t => t.function.name)).toContain(MANAGE_TASKS)
    expect(role.capabilities).toEqual({
      supportsGoal: false,
      hasArtifactPanel: false,
      hasTerminalSeat: false,
      supportsPlan: false,
      supportsSubAgents: false,
      workersMayUseRemoteHosts: false,
    })
  })

  it('按 conversationKind 与 terminalType 正确解析内置任务 / 后台角色', () => {
    expect(roleRegistry.resolve({ conversationKind: 'task', terminalType: 'assistant' }).id).toBe('assistant')
    expect(roleRegistry.resolve({ conversationKind: 'task', terminalType: 'local' }).id).toBe('local')
    expect(roleRegistry.resolve({ conversationKind: 'task', terminalType: 'ssh' }).id).toBe('ssh')
    expect(roleRegistry.resolve({ conversationKind: 'task' }).id).toBe('assistant')
    expect(roleRegistry.resolve({ conversationKind: 'watch', terminalType: 'assistant' }).id).toBe('watch')
    expect(roleRegistry.resolve({ conversationKind: 'wakeup', terminalType: 'assistant' }).id).toBe('wakeup')
  })

  it('isSubAgent 优先级最高，返回内核 sub-agent 角色', () => {
    const role = roleRegistry.resolve({
      isSubAgent: true,
      roleId: 'companion',
      workbenchKind: 'companion',
      conversationKind: 'companion',
      terminalType: 'assistant',
    })
    expect(role.id).toBe(SUB_AGENT_ROLE_ID)
    expect(role.promptMode).toBe('sub-agent')
  })

  it('支持单个工作台声明多个角色（1 : N），并按 roleId > workbenchKind 默认角色解析', () => {
    const reg = new RoleRegistry()
    registerBuiltinRoles(reg)

    const devRole: AgentRole = {
      id: 'coding:dev',
      workbenchKind: 'coding',
      workbenchTag: 'coding',
      rolePrompt: '你是编程工作台的主程开发角色。',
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
      id: 'coding:reviewer',
      workbenchKind: 'coding',
      workbenchTag: 'coding',
      rolePrompt: '你是编程工作台的只读代码评审角色。',
      capabilities: {
        supportsGoal: false,
        hasArtifactPanel: false,
        hasTerminalSeat: false,
        supportsPlan: false,
        supportsSubAgents: false,
        workersMayUseRemoteHosts: false,
      },
    }
    const codingBundle: WorkbenchRoleBundle = {
      workbenchKind: 'coding',
      defaultRoleId: devRole.id,
      roles: [devRole, reviewerRole],
    }

    reg.registerWorkbenchRoles(codingBundle)

    expect(reg.listByWorkbench('coding').map(r => r.id)).toEqual(['coding:dev', 'coding:reviewer'])
    expect(reg.getDefaultForWorkbench('coding')?.id).toBe('coding:dev')

    // 未指定 roleId 时取工作台默认角色
    expect(
      reg.resolve({
        workbenchKind: 'coding',
        conversationKind: 'task',
        terminalType: 'assistant',
      }).id,
    ).toBe('coding:dev')

    // 显式指定 roleId 时切到对应细分角色
    expect(
      reg.resolve({
        workbenchKind: 'coding',
        roleId: 'coding:reviewer',
        conversationKind: 'task',
        terminalType: 'assistant',
      }).id,
    ).toBe('coding:reviewer')

    // 未知 roleId 平滑回退到工作台默认角色
    expect(
      reg.resolve({
        workbenchKind: 'coding',
        roleId: 'coding:nonexistent',
        conversationKind: 'task',
        terminalType: 'assistant',
      }).id,
    ).toBe('coding:dev')
  })

  it('registerWorkbenchRoles 校验空列表、缺失默认角色与不匹配的 workbenchKind', () => {
    const reg = new RoleRegistry()
    const baseCaps = roleRegistry.get('assistant')!.capabilities

    expect(() =>
      reg.registerWorkbenchRoles({
        workbenchKind: 'empty',
        defaultRoleId: 'x',
        roles: [],
      }),
    ).toThrow(/roles 不能为空/)

    expect(() =>
      reg.registerWorkbenchRoles({
        workbenchKind: 'custom',
        defaultRoleId: 'missing',
        roles: [{ id: 'custom:a', workbenchKind: 'custom', capabilities: baseCaps }],
      }),
    ).toThrow(/defaultRoleId/)

    expect(() =>
      reg.registerWorkbenchRoles({
        workbenchKind: 'custom',
        defaultRoleId: 'custom:a',
        roles: [{ id: 'custom:a', workbenchKind: 'other', capabilities: baseCaps }],
      }),
    ).toThrow(/不匹配的 workbenchKind/)

    // 同 bundle 内重复 role.id 报错
    expect(() =>
      reg.registerWorkbenchRoles({
        workbenchKind: 'dup',
        defaultRoleId: 'dup:a',
        roles: [
          { id: 'dup:a', capabilities: baseCaps },
          { id: 'dup:a', capabilities: baseCaps },
        ],
      }),
    ).toThrow(/重复角色 ID/)

    // 跨工作台占用同名 role.id 报错
    reg.registerWorkbenchRoles({
      workbenchKind: 'wb1',
      defaultRoleId: 'shared-id',
      roles: [{ id: 'shared-id', capabilities: baseCaps }],
    })
    expect(reg.get('shared-id')?.workbenchKind).toBe('wb1')
    expect(() =>
      reg.registerWorkbenchRoles({
        workbenchKind: 'wb2',
        defaultRoleId: 'shared-id',
        roles: [{ id: 'shared-id', capabilities: baseCaps }],
      }),
    ).toThrow(/已被工作台 wb1 占用/)

    // 子 Agent 角色缺失时必须 Fail-Closed 抛错，不得静默降级为普通角色
    expect(() =>
      reg.resolve({ isSubAgent: true, conversationKind: 'task', terminalType: 'assistant' }),
    ).toThrow(/子 Agent 角色.*未注册/)
  })

  it('内置角色能力矩阵与产品契约一致（产出物面板 / 终端座位 / 目标 / 计划 / 并行同事 / 伙计远程）', () => {
    const assistant = roleRegistry.resolve({ conversationKind: 'task', terminalType: 'assistant' }).capabilities
    const local = roleRegistry.resolve({ conversationKind: 'task', terminalType: 'local' }).capabilities
    const ssh = roleRegistry.resolve({ conversationKind: 'task', terminalType: 'ssh' }).capabilities
    const companion = roleRegistry.resolve({ conversationKind: 'companion' }).capabilities
    const watch = roleRegistry.resolve({ conversationKind: 'watch' }).capabilities
    const wakeup = roleRegistry.resolve({ conversationKind: 'wakeup' }).capabilities
    const sub = roleRegistry.resolve({ conversationKind: 'task', isSubAgent: true }).capabilities

    // 产出物面板：仅独立助手工作台开启
    expect(assistant.hasArtifactPanel).toBe(true)
    expect(local.hasArtifactPanel).toBe(false)
    expect(ssh.hasArtifactPanel).toBe(false)
    expect(companion.hasArtifactPanel).toBe(false)
    expect(watch.hasArtifactPanel).toBe(false)
    expect(wakeup.hasArtifactPanel).toBe(false)
    expect(sub.hasArtifactPanel).toBe(false)

    // 终端座位：任务三类工作台开启；联络 / 关切 / 唤醒 / 子同事关闭
    expect(assistant.hasTerminalSeat).toBe(true)
    expect(local.hasTerminalSeat).toBe(true)
    expect(ssh.hasTerminalSeat).toBe(true)
    expect(companion.hasTerminalSeat).toBe(false)
    expect(watch.hasTerminalSeat).toBe(false)
    expect(wakeup.hasTerminalSeat).toBe(false)
    expect(sub.hasTerminalSeat).toBe(false)

    // 任务目标（/goal）：只开给任务角色
    expect(assistant.supportsGoal).toBe(true)
    expect(local.supportsGoal).toBe(true)
    expect(ssh.supportsGoal).toBe(true)
    expect(companion.supportsGoal).toBe(false)
    expect(watch.supportsGoal).toBe(false)
    expect(wakeup.supportsGoal).toBe(false)
    expect(sub.supportsGoal).toBe(false)

    // 多步计划与并行同事：联络收口关闭，任务 / 关切 / 唤醒开启
    expect(assistant.supportsPlan).toBe(true)
    expect(assistant.supportsSubAgents).toBe(true)
    expect(companion.supportsPlan).toBe(false)
    expect(companion.supportsSubAgents).toBe(false)
    expect(watch.supportsPlan).toBe(true)
    expect(watch.supportsSubAgents).toBe(true)
    expect(wakeup.supportsPlan).toBe(true)
    expect(wakeup.supportsSubAgents).toBe(true)

    // 伙计连远程主机：仅用户在场的任务角色允许；联络（不支持派人）、后台关切、唤醒与子同事自身禁止
    expect(assistant.workersMayUseRemoteHosts).toBe(true)
    expect(local.workersMayUseRemoteHosts).toBe(true)
    expect(ssh.workersMayUseRemoteHosts).toBe(true)
    expect(companion.workersMayUseRemoteHosts).toBe(false)
    expect(watch.workersMayUseRemoteHosts).toBe(false)
    expect(wakeup.workersMayUseRemoteHosts).toBe(false)
    expect(sub.workersMayUseRemoteHosts).toBe(false)
  })

  it('COMPANION_ROLE.filterTools 分层白名单硬收口：保留协调/沟通/记忆/知识/轻联网与秘书轻工具，收走重执行/写邮件/技能/MCP/插件工具', () => {
    const companionRole = roleRegistry.resolve({ conversationKind: 'companion', terminalType: 'assistant' })
    expect(companionRole.filterTools).toBeTypeOf('function')
    expect(companionRole.preloadedSkills).toEqual(['todo', 'contact', 'calendar', 'watch', 'email'])

    const makeTool = (name: string) => ({
      type: 'function' as const,
      function: { name, description: name, parameters: { type: 'object', properties: {} } },
    })
    const catalog = [
      ...getAgentTools(undefined, { mode: 'assistant', includeContextTools: true, remoteChannel: 'feishu' }),
      ...(companionRole.extraTools ?? []),
      makeTool('execute_command'),
      makeTool('web_search'),
      makeTool('web_fetch'),
      makeTool('mcp_github_list_issues'),
      makeTool('plugin_demo_run'),
      makeTool('word_create'),
      makeTool('browser_click'),
      makeTool('watch_create'),
      makeTool('todo_create'),
      makeTool('todo_complete'),
      makeTool('calendar_create'),
      makeTool('contact_add'),
      makeTool('email_read'),
      makeTool('email_list'),
      makeTool('email_send'),
      makeTool('email_delete'),
      makeTool('email_download_attachment'),
      makeTool('future_exec_tool'),
    ]

    const kept = companionRole.filterTools!(catalog, {}).map(t => t.function.name)

    expect(new Set(kept)).toEqual(new Set([
      MANAGE_TASKS,
      'talk_to_user',
      'ask_user',
      'send_to_chat',
      'await_file_transfer',
      'context',
      'recall',
      'search_history',
      'manage_memory',
      'search_knowledge',
      'list_knowledge',
      'get_knowledge_doc',
      'focus_knowledge_folder',
      'web_search',
      'web_fetch',
      'watch_create',
      'todo_create',
      'todo_complete',
      'calendar_create',
      'contact_add',
      'email_read',
      'email_list',
    ]))
  })

  it('SUB_AGENT_ROLE.filterTools 按普通子同事 vs 组长席位正确裁剪工具', () => {
    const subRole = roleRegistry.resolve({ conversationKind: 'task', isSubAgent: true })
    expect(subRole.filterTools).toBeTypeOf('function')

    const catalog = getAgentTools(undefined, { mode: 'assistant' })
    const asWorker = subRole.filterTools!(catalog, { isLead: false }).map(t => t.function.name)
    const asLead = subRole.filterTools!(catalog, { isLead: true }).map(t => t.function.name)

    expect(asWorker).not.toContain('dispatch_agents')
    expect(asWorker).not.toContain('ask_user')
    expect(asLead).toContain('dispatch_agents')
    expect(asLead).not.toContain('ask_user')
  })
})
