/**
 * 联络工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI / 前端均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'
import { COMPANION_WORKBENCH_AGENT_TOOLS, MANAGE_TASKS } from './agent-tools'
import { COMPANION_ROLE_PROMPT } from './prompt'

/**
 * 联络（前台协调者）允许使用的工具白名单。
 * 采用白名单硬收口：执行/终端/文件/联网/技能加载、MCP（mcp_*）、插件（plugin_*）
 * 以及未来新增的执行类工具默认一律不进入联络会话。
 */
export const COMPANION_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  // 任务管理与协调
  MANAGE_TASKS,
  // 沟通与触达
  'talk_to_user',
  'ask_user',
  'send_to_chat',
  'await_file_transfer',
  // 记忆与上下文连续性
  'context',
  'recall',
  'search_history',
  'manage_memory',
  // 知识库（轻量只读检索与自动翻档案范围）
  'search_knowledge',
  'list_knowledge',
  'get_knowledge_doc',
  'focus_knowledge_folder',
])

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
    workersMayUseRemoteHosts: false,
  },
  rolePrompt: COMPANION_ROLE_PROMPT,
  extraTools: COMPANION_WORKBENCH_AGENT_TOOLS,
  filterTools: (tools) => tools.filter((tool) => COMPANION_ALLOWED_TOOLS.has(tool.function.name)),
}

export const COMPANION_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'companion',
  defaultRoleId: COMPANION_ROLE.id,
  roles: [COMPANION_ROLE],
}
