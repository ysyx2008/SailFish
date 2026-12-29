/**
 * AgentRole（角色对象）公共契约 — 纯 TypeScript，零 Vue/DOM 依赖。
 *
 * 供各工作台包导出 `./roles` 与主进程/CLI 角色注册表共同使用。
 * 工作台（Workbench）是「舞台」，角色（AgentRole）是「台上的主角」；
 * 一个工作台可声明多个角色（指定 defaultRoleId），当前内置工作台默认 1 个角色。
 */
import type { WorkbenchKind } from '@sailfish/shared-types'

/**
 * 角色能力边界：描述该角色在工具、提示词与界面形态上具备哪些能力。
 * 与 CONVERSATION_POLICY（会话存储、历史树、审批档位与排队优先级）职责分离。
 */
export interface AgentRoleCapabilities {
  /** 是否允许挂「会自己推进的目标」（/goal） */
  supportsGoal: boolean
  /** 是否有产出物面板（决定是否暴露画布/产出物工具） */
  hasArtifactPanel: boolean
  /** 是否有终端座位（决定是否暴露窗格管理工具） */
  hasTerminalSeat: boolean
  /** 是否允许在当前会话内创建多步任务计划（plan 工具及对应核心规则） */
  supportsPlan: boolean
  /** 是否允许在当前会话内派并行同事（dispatch_agents 系列工具及对应核心规则） */
  supportsSubAgents: boolean
  /** 派出的伙计能否连接用户已存远程主机 */
  workersMayUseRemoteHosts: boolean
}

/**
 * 角色贡献工具的最小结构契约（结构兼容后端 ToolDefinition，避免 SDK 反向依赖 electron/）。
 */
export interface AgentRoleToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
  _meta?: Record<string, unknown>
}

/** 角色级工具裁剪上下文 */
export interface RoleToolFilterContext {
  /** 是否拥有组长下派席位（项目组织场景） */
  isLead?: boolean
  /** 是否为专家团成员 */
  isTeamMember?: boolean
  /** 本次运行是否无人值守 */
  unattended?: boolean
}

/**
 * 系统提示词组装模式：
 * - standard：常规主对话（走标准 PromptBuilder）
 * - sub-agent：后台子成员精简模板（走 PromptBuilder.buildSubAgentSystemPrompt + 成员身份后缀）
 */
export type AgentRolePromptMode = 'standard' | 'sub-agent'

/**
 * Agent 角色对象。
 * 保持轻量、无状态、纯组合，供 SailFish 按当前运行上下文解析使用。
 */
export interface AgentRole {
  /** 全局唯一角色 ID（内置默认角色用简名如 companion/assistant，多角色建议 <workbenchKind>:<slug>） */
  readonly id: string
  /** 所属工作台类型；内核无工作台角色（watch / wakeup / sub-agent）不填 */
  readonly workbenchKind?: WorkbenchKind
  /** 注入 <sf_workbench> 的标签；不填时回退为当前 run 的 terminalType */
  readonly workbenchTag?: string
  /** 角色能力边界 */
  readonly capabilities: AgentRoleCapabilities
  /** 系统提示词组装模式，默认 'standard' */
  readonly promptMode?: AgentRolePromptMode
  /** 全渠道生效的角色定位提示词片段（覆盖桌面 / IM / Web / CLI / 回执） */
  readonly rolePrompt?: string | (() => string | undefined)
  /** 该角色默认预加载的内置技能 ID（静默随 run 装配；具体暴露哪些工具仍受 filterTools 约束） */
  readonly preloadedSkills?: readonly string[]
  /**
   * 是否在系统提示词中注入只读的「后台任务可用能力目录」（三态区分：后台内置技能、已启用用户技能、
   * 已连通 MCP 与已启用但未连通 MCP），并隐藏面向本会话直接 `skill load` 的「# 用户技能」节。
   * 适用于不挂载 `skill` / MCP 工具、通过委派后台任务完成执行类工作的协调者角色。
   */
  readonly delegatedCapabilityCatalog?: boolean
  /** 该角色专属的额外工具（如联络工作台贡献的 manage_tasks） */
  readonly extraTools?: readonly AgentRoleToolDefinition[]
  /** 可选：角色级工具裁剪钩子（如子同事过滤或只读评审角色过滤写工具） */
  readonly filterTools?: <T extends AgentRoleToolDefinition>(
    tools: T[],
    ctx: RoleToolFilterContext,
  ) => T[]
}

/**
 * 单个工作台导出的角色包（支持 1 个工作台声明 N 个角色，并指定默认角色）。
 */
export interface WorkbenchRoleBundle {
  readonly workbenchKind: WorkbenchKind
  readonly defaultRoleId: string
  readonly roles: readonly AgentRole[]
}
