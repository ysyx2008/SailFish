/**
 * Agent 角色子模块统一导出。
 * 导入本模块即完成内置工作台角色与内核角色的幂等注册。
 */
export type {
  AgentRole,
  AgentRoleCapabilities,
  AgentRolePromptMode,
  AgentRoleToolDefinition,
  RoleToolFilterContext,
  WorkbenchRoleBundle,
} from '@sailfish/workbench-sdk/role'

export {
  RoleRegistry,
  roleRegistry,
  WATCH_ROLE_ID,
  WAKEUP_ROLE_ID,
  SUB_AGENT_ROLE_ID,
  DEFAULT_FALLBACK_ROLE_ID,
  type RoleResolveHint,
} from './registry'

export {
  WATCH_ROLE,
  WAKEUP_ROLE,
  SUB_AGENT_ROLE,
  registerBuiltinRoles,
} from './builtin'
