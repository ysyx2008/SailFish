/**
 * SSH 终端工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI 均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'

export const SSH_ROLE: AgentRole = {
  id: 'ssh',
  workbenchKind: 'ssh',
  capabilities: {
    supportsGoal: true,
    hasArtifactPanel: false,
    hasTerminalSeat: true,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: true,
  },
}

export const SSH_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'ssh',
  defaultRoleId: SSH_ROLE.id,
  roles: [SSH_ROLE],
}
