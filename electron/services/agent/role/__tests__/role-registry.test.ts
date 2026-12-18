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
      workersMayUseRemoteHosts: true,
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
  })
})
