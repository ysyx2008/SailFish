/**
 * RoleRegistry — Agent 角色注册表（支持单工作台声明多个角色「1 : N」）。
 *
 * 职责：
 * - 统一登记工作台角色包（WorkbenchRoleBundle）与内核无工作台角色（watch / wakeup / sub-agent）。
 * - 按运行期上下文解析当前对话应使用的 AgentRole，消除具体角色/工作台的硬编码分支。
 */
import type { ConversationKind, TerminalType, WorkbenchKind } from '@shared/types'
import type { AgentRole, WorkbenchRoleBundle } from '@sailfish/workbench-sdk/role'

export const WATCH_ROLE_ID = 'watch'
export const WAKEUP_ROLE_ID = 'wakeup'
export const SUB_AGENT_ROLE_ID = 'sub-agent'
export const DEFAULT_FALLBACK_ROLE_ID = 'assistant'

export interface RoleResolveHint {
  /** 是否为并行子同事 / 专家团成员 */
  isSubAgent?: boolean
  /** 显式指定的角色 ID（优先级高于工作台默认角色） */
  roleId?: string
  /** 显式指定的工作台类型 */
  workbenchKind?: WorkbenchKind
  /** 会话类别（task / companion / watch / wakeup） */
  conversationKind: ConversationKind
  /** 当前运行终端形态（local / ssh / assistant） */
  terminalType?: TerminalType
}

export class RoleRegistry {
  private readonly rolesById = new Map<string, AgentRole>()
  private readonly workbenchBundles = new Map<WorkbenchKind, WorkbenchRoleBundle>()

  /** 注册单个角色（内核无工作台角色或自定义角色） */
  registerRole(role: AgentRole): void {
    if (!role.id) {
      throw new Error('RoleRegistry.registerRole: role.id 不能为空')
    }
    this.rolesById.set(role.id, role)
  }

  /** 注册某个工作台的角色包（支持一台多角，并校验 defaultRoleId 与归属一致性） */
  registerWorkbenchRoles(bundle: WorkbenchRoleBundle): void {
    if (!bundle.workbenchKind) {
      throw new Error('RoleRegistry.registerWorkbenchRoles: workbenchKind 不能为空')
    }
    if (!bundle.roles.length) {
      throw new Error(`RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): roles 不能为空`)
    }
    let hasDefault = false
    const seenIds = new Set<string>()
    const normalizedRoles: AgentRole[] = []
    for (const role of bundle.roles) {
      if (!role.id) {
        throw new Error(`RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): role.id 不能为空`)
      }
      if (seenIds.has(role.id)) {
        throw new Error(
          `RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): 同一工作台包中存在重复角色 ID=${role.id}`,
        )
      }
      seenIds.add(role.id)

      if (role.workbenchKind && role.workbenchKind !== bundle.workbenchKind) {
        throw new Error(
          `RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): 角色 ${role.id} 声明了不匹配的 workbenchKind=${role.workbenchKind}`,
        )
      }
      const existing = this.rolesById.get(role.id)
      if (existing && existing.workbenchKind && existing.workbenchKind !== bundle.workbenchKind) {
        throw new Error(
          `RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): 角色 ID=${role.id} 已被工作台 ${existing.workbenchKind} 占用`,
        )
      }
      if (role.id === bundle.defaultRoleId) hasDefault = true
      normalizedRoles.push(role.workbenchKind ? role : { ...role, workbenchKind: bundle.workbenchKind })
    }
    if (!hasDefault) {
      throw new Error(
        `RoleRegistry.registerWorkbenchRoles(${bundle.workbenchKind}): defaultRoleId=${bundle.defaultRoleId} 不在 roles 列表中`,
      )
    }

    // 幂等重注册同一工作台时，清理该工作台已移除的旧角色 ID
    const previous = this.workbenchBundles.get(bundle.workbenchKind)
    if (previous) {
      for (const oldRole of previous.roles) {
        if (!seenIds.has(oldRole.id)) {
          this.rolesById.delete(oldRole.id)
        }
      }
    }

    const normalizedBundle: WorkbenchRoleBundle = {
      workbenchKind: bundle.workbenchKind,
      defaultRoleId: bundle.defaultRoleId,
      roles: normalizedRoles,
    }
    this.workbenchBundles.set(bundle.workbenchKind, normalizedBundle)
    for (const role of normalizedRoles) {
      this.rolesById.set(role.id, role)
    }
  }

  /** 注销某个工作台的角色包（主要用于测试隔离清理） */
  unregisterWorkbenchRoles(workbenchKind: WorkbenchKind): void {
    const existing = this.workbenchBundles.get(workbenchKind)
    if (!existing) return
    for (const role of existing.roles) {
      this.rolesById.delete(role.id)
    }
    this.workbenchBundles.delete(workbenchKind)
  }

  /** 按全局唯一 ID 查询角色 */
  get(roleId: string): AgentRole | undefined {
    return this.rolesById.get(roleId)
  }

  /** 查询某个工作台的默认角色 */
  getDefaultForWorkbench(workbenchKind: WorkbenchKind): AgentRole | undefined {
    const bundle = this.workbenchBundles.get(workbenchKind)
    if (!bundle) return undefined
    return this.rolesById.get(bundle.defaultRoleId)
  }

  /** 列出某个工作台下所有可选角色（供「一台多角」场景扩展） */
  listByWorkbench(workbenchKind: WorkbenchKind): readonly AgentRole[] {
    return this.workbenchBundles.get(workbenchKind)?.roles ?? []
  }

  /** 列出全部已注册角色 */
  listAll(): readonly AgentRole[] {
    return Array.from(this.rolesById.values())
  }

  /**
   * 按优先级解析当前运行上下文对应的角色：
   * 1. isSubAgent → 内核 sub-agent 角色
   * 2. 显式 roleId（已注册）
   * 3. 显式 workbenchKind → 该工作台默认角色
   * 4. conversationKind 为 companion / watch / wakeup → 对应角色
   * 5. terminalType（local / ssh / assistant）→ 对应内置工作台默认角色
   * 6. 兜底 assistant 默认角色
   */
  resolve(hint: RoleResolveHint): AgentRole {
    if (hint.isSubAgent) {
      const sub = this.rolesById.get(SUB_AGENT_ROLE_ID)
      if (!sub) {
        throw new Error(
          `RoleRegistry.resolve: 子 Agent 角色 (${SUB_AGENT_ROLE_ID}) 未注册，拒绝降级为普通角色`,
        )
      }
      return sub
    }

    if (hint.roleId) {
      const explicit = this.rolesById.get(hint.roleId)
      if (explicit) return explicit
    }

    if (hint.workbenchKind) {
      const wbDefault = this.getDefaultForWorkbench(hint.workbenchKind)
      if (wbDefault) return wbDefault
    }

    if (hint.conversationKind === 'companion') {
      const companion = this.getDefaultForWorkbench('companion') ?? this.rolesById.get('companion')
      if (companion) return companion
    }

    if (hint.conversationKind === 'watch') {
      const watch = this.rolesById.get(WATCH_ROLE_ID)
      if (watch) return watch
    }

    if (hint.conversationKind === 'wakeup') {
      const wakeup = this.rolesById.get(WAKEUP_ROLE_ID)
      if (wakeup) return wakeup
    }

    if (hint.terminalType) {
      const terminalRole = this.getDefaultForWorkbench(hint.terminalType)
      if (terminalRole) return terminalRole
    }

    const fallback =
      this.getDefaultForWorkbench(DEFAULT_FALLBACK_ROLE_ID) ??
      this.rolesById.get(DEFAULT_FALLBACK_ROLE_ID)
    if (!fallback) {
      throw new Error(
        `RoleRegistry.resolve: 无法解析角色（hint=${JSON.stringify(hint)}），请确认已注册内置角色`,
      )
    }
    return fallback
  }
}

/** 全局默认角色注册表实例 */
export const roleRegistry = new RoleRegistry()
