/**
 * 独立助手工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI 均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'

export const ASSISTANT_ROLE: AgentRole = {
  id: 'assistant',
  workbenchKind: 'assistant',
  capabilities: {
    supportsGoal: true,
    hasArtifactPanel: true,
    hasTerminalSeat: true,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: true,
  },
}

export const ASSISTANT_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'assistant',
  defaultRoleId: ASSISTANT_ROLE.id,
  roles: [ASSISTANT_ROLE],
}
