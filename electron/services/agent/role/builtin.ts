/**
 * 内置工作台角色与内核无工作台角色的统一注册引导。
 *
 * - 工作台角色（companion / assistant / local / ssh）来自各自 packages/workbench-* 的纯 TS `./roles` 子入口；
 * - 内核后台角色（watch / wakeup / sub-agent）无前端工作台，定义并归属在 agent 内核。
 * - OEM Fork 新增工作台时，只需在此追加 registerWorkbenchRoles(...)，不改 SailFish 核心。
 */
import type { AgentRole } from '@sailfish/workbench-sdk/role'
import { ASSISTANT_WORKBENCH_ROLES } from '@sailfish/workbench-assistant/roles'
import { COMPANION_WORKBENCH_ROLES } from '@sailfish/workbench-companion/roles'
import { LOCAL_WORKBENCH_ROLES } from '@sailfish/workbench-local/roles'
import { SSH_WORKBENCH_ROLES } from '@sailfish/workbench-ssh/roles'
import type { ToolDefinition } from '../../ai.service'
import { filterSubAgentTools } from '../tools'
import {
  RoleRegistry,
  roleRegistry,
  SUB_AGENT_ROLE_ID,
  WAKEUP_ROLE_ID,
  WATCH_ROLE_ID,
} from './registry'

/** 关切（Watch）：用户配置的后台一次性任务，无前端工作台 */
export const WATCH_ROLE: AgentRole = {
  id: WATCH_ROLE_ID,
  capabilities: {
    supportsGoal: false,
    hasArtifactPanel: false,
    hasTerminalSeat: false,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: false,
  },
}

/** 唤醒（Wakeup）：Agent 自主循环与内心独白，无前端工作台 */
export const WAKEUP_ROLE: AgentRole = {
  id: WAKEUP_ROLE_ID,
  capabilities: {
    supportsGoal: false,
    hasArtifactPanel: false,
    hasTerminalSeat: false,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: false,
  },
}

/**
 * 并行子同事 / 专家团成员（SubAgent）：无前端工作台。
 * 注：supportsPlan / supportsSubAgents 保持 true，具体工具准入交由 filterTools
 * 按 _meta.allowedForSubAgent 与 _meta.allowedForLead（组长席位）精确裁剪。
 */
export const SUB_AGENT_ROLE: AgentRole = {
  id: SUB_AGENT_ROLE_ID,
  promptMode: 'sub-agent',
  capabilities: {
    supportsGoal: false,
    hasArtifactPanel: false,
    hasTerminalSeat: false,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: false,
  },
  filterTools: (tools, ctx) =>
    filterSubAgentTools(tools as unknown as ToolDefinition[], {
      lead: !!ctx.isLead,
    }) as unknown as typeof tools,
}

/** 幂等注册全部内置工作台角色与内核角色 */
export function registerBuiltinRoles(registry: RoleRegistry = roleRegistry): void {
  registry.registerWorkbenchRoles(ASSISTANT_WORKBENCH_ROLES)
  registry.registerWorkbenchRoles(COMPANION_WORKBENCH_ROLES)
  registry.registerWorkbenchRoles(LOCAL_WORKBENCH_ROLES)
  registry.registerWorkbenchRoles(SSH_WORKBENCH_ROLES)
  registry.registerRole(WATCH_ROLE)
  registry.registerRole(WAKEUP_ROLE)
  registry.registerRole(SUB_AGENT_ROLE)
}

// 模块加载时完成默认注册，确保主进程、CLI 与单测开箱可用
registerBuiltinRoles(roleRegistry)
