/**
 * 本地终端工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI 均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'

export const LOCAL_ROLE: AgentRole = {
  id: 'local',
  workbenchKind: 'local',
  capabilities: {
    supportsGoal: true,
    hasArtifactPanel: false,
    hasTerminalSeat: true,
    supportsPlan: true,
    supportsSubAgents: true,
    workersMayUseRemoteHosts: true,
  },
}

export const LOCAL_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'local',
  defaultRoleId: LOCAL_ROLE.id,
  roles: [LOCAL_ROLE],
}
