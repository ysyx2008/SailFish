/**
 * 联络工作台角色定义（纯 TS，零 Vue 依赖，主进程 / CLI / 前端均可安全导入）。
 */
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'
import { COMPANION_WORKBENCH_AGENT_TOOLS, MANAGE_TASKS } from './agent-tools'
import { COMPANION_ROLE_PROMPT } from './prompt'

/**
 * 联络默认静默预加载的轻量秘书内置技能。
 * 具体暴露给模型的工具仍受 COMPANION_ALLOWED_TOOLS 白名单裁剪（例如 email 仅保留只读子集）。
 */
export const COMPANION_PRELOADED_SKILLS: readonly string[] = [
  'todo',
  'contact',
  'calendar',
  'watch',
  'email',
]

/**
 * 联络（前台秘书与任务协调者）允许使用的工具白名单。
 * 采用分层硬收口：保留轻量秘书直办工具（待办、联系人、日历、邮箱只读、安全关切、轻量联网）
 * 与协调/沟通/记忆/知识只读工具；命令执行、文件读写/搜索、写代码、做文档、操作电脑、
 * 邮件发送/删除/下载附件、技能加载（skill）、MCP（mcp_*）、插件（plugin_*）以及未来新增的执行类工具
 * 默认一律不进入联络会话。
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
  // 轻量联网检索与抓取
  'web_search',
  'web_fetch',
  // 本地待办（todo）
  'todo_list',
  'todo_create',
  'todo_update',
  'todo_complete',
  'todo_delete',
  // 本地联系人（contact）
  'contact_search',
  'contact_list',
  'contact_add',
  'contact_update',
  'contact_delete',
  // 日历（calendar，写操作沿用用户确认）
  'calendar_connect',
  'calendar_list',
  'calendar_create',
  'calendar_update',
  'calendar_delete',
  'calendar_todo_list',
  'calendar_todo_create',
  'calendar_todo_update',
  'calendar_todo_delete',
  // 邮箱只读（明确排除 email_send / email_delete / email_download_attachment）
  'email_connect',
  'email_list',
  'email_search',
  'email_read',
  // 关切管理（执行层对无命令执行权限会话拦截 command_probe）
  'watch_list',
  'watch_create',
  'watch_update',
  'watch_delete',
  'watch_toggle',
  'watch_trigger',
  'watch_history',
  'watch_state_update',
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
  preloadedSkills: COMPANION_PRELOADED_SKILLS,
  delegatedCapabilityCatalog: true,
  extraTools: COMPANION_WORKBENCH_AGENT_TOOLS,
  filterTools: (tools) => tools.filter((tool) => COMPANION_ALLOWED_TOOLS.has(tool.function.name)),
}

export const COMPANION_WORKBENCH_ROLES: WorkbenchRoleBundle = {
  workbenchKind: 'companion',
  defaultRoleId: COMPANION_ROLE.id,
  roles: [COMPANION_ROLE],
}
