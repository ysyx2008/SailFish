/**
 * 联络工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI / 前端均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'
import { COMPANION_WORKBENCH_AGENT_TOOLS } from './agent-tools'
import { COMPANION_ROLE_PROMPT } from './prompt'

export const COMPANION_ROLE: AgentRole = {
  id: 'companion',
  workbenchKind: 'companion',
  workbenchTag: 'companion',
  capabilities: {
    supportsGoal: false,
    hasArtifactPanel: false,
    hasTerminalSeat: false,
    supportsPlan: false,
    supportsSubAgents: false,
    workersMayUseRemoteHosts: true,
  },
  rolePrompt: COMPANION_ROLE_PROMPT,
  extraTools: COMPANION_WORKBENCH_AGENT_TOOLS,
}

export const COMPANION_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'companion',
  defaultRoleId: COMPANION_ROLE.id,
  roles: [COMPANION_ROLE],
}
