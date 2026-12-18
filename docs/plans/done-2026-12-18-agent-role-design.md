# Agent 角色对象（AgentRole）重构方案

> 落盘日期：2026-12-18
> 状态：已完成（分支 `refactor/agent-role`，阶段 1 与阶段 2 均已落地并验证，对外契约已沉淀至 `electron/services/agent/SPEC.md` 与 `electron/services/conversation/SPEC.md`）
> 范围：`packages/shared-types/`、`packages/workbench-sdk/`、`packages/workbench-{companion,assistant,local,ssh}/`、`electron/services/agent/`、`electron/services/conversation/`
> 关联：`docs/workbench-monorepo-design.md`、`electron/services/agent/SPEC.md`、`electron/services/agent/AGENTS.md`、`electron/services/conversation/SPEC.md`

---

## 1. 背景与设计目标

### 1.1 当前痛点

1. **`SailFish` 里长出了针对具体工作台的硬编码分支**
   - `electron/services/agent/sailfish.ts` 已出现 3 处 `if (this._agentId === COMPANION_AGENT_KEY)`（追加 `manage_tasks` 工具、拼接 `COMPANION_ROLE_PROMPT`、覆盖 `<sf_workbench>` 为 `companion`），同时直接 import 了 `@sailfish/workbench-companion` 的具体模块。
   - 另有多处 `if (this.isSubAgent())` 负责切换子同事的工具过滤与精简系统提示词。
2. **`CONVERSATION_POLICY` 膨胀到 16 列，混杂了两类职责**
   - 一类是**会话存储与生命周期策略**（历史树、冷启动回种、列表可见性、审批回看窗口、请求排队档位），真正属于 `Conversation`。
   - 另一类是**角色能力与工作台界面形态**（`supportsGoal`、`hasArtifactPanel`、`hasTerminalSeat`、`supportsPlan`、`supportsSubAgents`、`workersMayUseRemoteHosts`），本质属于「当前坐镇前台干活的是什么角色」。
3. **跨渠道入口需要后端直接感知工作台角色**
   - 联络不仅从桌面前端进入，还从 IM、Web、CLI 和后台任务回执触发，无法依赖前端 IPC 传 `workbenchPrompt`。工作台需要一个零 UI 依赖的纯后端角色声明入口。
4. **后续扩展缺统一接入点**
   - 新增工作台（如编程工作台或 OEM 业务岗位台），或在同一工作台下细分多个角色（如开发主程 / 代码评审），如果继续沿用 `sailfish.ts` 分支 + `policy.ts` 加列，耦合会越来越重。

### 1.2 设计目标

- **舞台与主角解耦（支持 1 : N）**：工作台（Workbench）是舞台，角色（`AgentRole`）是台上的主角。一个工作台可声明多个角色（指定默认角色），当前内置工作台默认为 1 个角色，为「一台多角」预留干净的扩展位。
- **角色各归其位**：
  - 面向用户的工作台角色，归属在各自的 `packages/workbench-*/` 包内；
  - 没有前端工作台的内核后台角色（`watch`、`wakeup`、`sub-agent`），留在 `electron/services/agent/` 内核中。
- **组合优于继承**：保留 `SailFish` 作为统一执行引擎，通过组合 `AgentRole` 消除具体角色硬分支，不引入 `CompanionAgent` / `TaskAgent` 等子类继承树。
- **`CONVERSATION_POLICY` 瘦身**：把角色能力开关迁入 `AgentRole`，让 `policy.ts` 回归纯会话策略表。
- **纯重构、零行为变化、零数据迁移**：阶段 1、2 不改变任何对外行为，不修改历史落盘格式。

### 1.3 明确不做的事

- **本轮不做前端多角色切换 UI**（只在接口、注册表与上下文上预留 `roleId`）。
- **不改动技能系统（Skill）与专家团（`dispatch_agents`）的定位**：技能是正交的领域工具箱，专家团是临时协办子成员，三者互不吞并。
- **不强行消灭 `agent.ts` 中全部 `_isSubAgent` 判断**：`agent.ts` 中大量 `_isSubAgent` 处理的是父子运行态拓扑（确认宿主委托给父 Agent、不写主会话索引、不扣父 Goal 预算、中断留痕等），它们不是“角色差异”而是“子执行实例的父子归属”，留在 `Agent` 抽象层更清晰，避免把 `AgentRole` 做成二十个零碎钩子的胖接口。

---

## 2. 核心概念与边界

| 概念 | 职责 | 归属 |
|---|---|---|
| **Workbench（工作台）** | 界面形态、画布与区域布局、工作台级渲染与前端交互 | `packages/workbench-*`（前端入口） |
| **AgentRole（角色）** | 全渠道生效的角色定位提示词、专属工具、能力边界与工具裁剪 | 各 `packages/workbench-*` 的 `./roles` 子入口；内核无工作台角色在 `electron/services/agent/role/` |
| **Conversation（会话）** | 对话记录、历史树、冷启动回种、列表可见性、审批档位与排队优先级 | `electron/services/conversation/` |
| **Skill（技能）** | 按需加载的领域工具箱（Word / Excel / Browser / 编程等），可跨角色复用 | `electron/services/agent/skills/` |

### 2.1 工作台与角色的 `1 : N` 约定

- 每个工作台包导出 `roles: readonly AgentRole[]` 与 `defaultRoleId: string`。
- 全局唯一 `roleId` 命名约定：
  - 内置工作台默认角色用简短语义名：`'companion'`、`'assistant'`、`'local'`、`'ssh'`；
  - 同一工作台新增细分角色时，采用 `<workbenchKind>:<slug>`（如 `'coding:dev'`、`'coding:reviewer'`）；
  - 内核无工作台角色：`'watch'`、`'wakeup'`、`'sub-agent'`。
- **与前端 `WorkbenchDescriptor.agentPrompt` 的分工**：
  - **全渠道角色定位文案**（不管桌面、IM、Web、CLI、回执都生效的，例如联络的 `# 联络线定位`）放在 `AgentRole.rolePrompt`；
  - **依赖桌面界面的画布操作说明**（仅桌面窗口打开时才成立的，例如独立助手的产出物面板与分屏交互说明）继续由前端工作台经 `context.workbenchPrompt` 注入，两者顺序拼接，互不覆盖。

---

## 3. 接口与注册表设计

### 3.1 类型归属（零 Vue 依赖）

- `WorkbenchKind` 从 `packages/workbench-sdk/src/types.ts` 迁入 `@sailfish/shared-types`（`workbench-sdk` 保留 re-export 兼容），成为前后端共享的唯一真相源。
- 在 `@sailfish/workbench-sdk` 新增纯 TS、零 Vue 依赖的子入口 `@sailfish/workbench-sdk/role`（导出 `AgentRole`、`AgentRoleCapabilities`、`WorkbenchRoleBundle` 等类型）。所有 `packages/workbench-*` 已依赖 `@sailfish/workbench-sdk`，可直接以类型安全的方式导出 `./roles`，且后端与 CLI 引入时不沾染 Vue / Pinia / DOM。

### 3.2 `AgentRole` 契约

```ts
export interface AgentRoleCapabilities {
  /** 是否允许挂自动推进目标（/goal） */
  supportsGoal: boolean
  /** 是否有产出物面板（决定是否暴露画布/产出物工具） */
  hasArtifactPanel: boolean
  /** 是否有终端座位（决定是否暴露窗格管理工具） */
  hasTerminalSeat: boolean
  /** 是否允许在当前会话内维护多步任务计划（plan 工具及核心规则） */
  supportsPlan: boolean
  /** 是否允许在当前会话内派并行同事（dispatch_agents 系列工具及核心规则） */
  supportsSubAgents: boolean
  /** 派出的伙计是否允许连用户已存远程主机 */
  workersMayUseRemoteHosts: boolean
}

export interface RoleToolFilterContext {
  isLead?: boolean
  isTeamMember?: boolean
  unattended?: boolean
}

export interface AgentRole {
  /** 全局唯一角色 ID */
  readonly id: string
  /** 所属工作台；内核无工作台角色（watch / wakeup / sub-agent）不填 */
  readonly workbenchKind?: WorkbenchKind
  /** 注入 <sf_workbench> 的标签；不填则回退为当前 run 的 terminalType */
  readonly workbenchTag?: string
  /** 角色能力边界 */
  readonly capabilities: AgentRoleCapabilities
  /** 全渠道生效的角色定位提示词片段 */
  readonly rolePrompt?: string | (() => string | undefined)
  /** 该角色专属的额外工具（如联络的 manage_tasks） */
  readonly extraTools?: readonly ToolDefinition[]
  /** 可选：角色级工具裁剪（如 sub-agent 过滤、未来只读评审角色过滤写工具） */
  readonly filterTools?: (tools: ToolDefinition[], ctx: RoleToolFilterContext) => ToolDefinition[]
}

export interface WorkbenchRoleBundle {
  readonly workbenchKind: WorkbenchKind
  readonly defaultRoleId: string
  readonly roles: readonly AgentRole[]
}
```

> 关于子同事提示词：`sub-agent` 的系统提示词走独立精简模板（`PromptBuilder.buildSubAgentSystemPrompt` + `childContext.systemSuffix()`），阶段 2 可在内核角色侧通过专用策略或 `promptMode: 'standard' | 'sub-agent'` 声明，避免把整套 `PromptBuilder` 内部参数暴露给工作台包。

### 3.3 工作台包导出规范

每个工作台包在 `package.json` 的 `exports` 中新增 `"./roles": "./src/roles.ts"`（纯 TS，禁止引入 `.vue` / `pinia` / 浏览器全局对象）：

- `packages/workbench-companion/src/roles.ts`：导出 `companionRole`（携带 `COMPANION_ROLE_PROMPT`、`COMPANION_WORKBENCH_AGENT_TOOLS`、`workbenchTag: 'companion'` 及联络能力集）。
- `packages/workbench-assistant/src/roles.ts`：导出 `assistantRole`（独立任务助手默认能力集）。
- `packages/workbench-local/src/roles.ts`：导出 `localRole`（本地终端任务默认能力集）。
- `packages/workbench-ssh/src/roles.ts`：导出 `sshRole`（SSH 终端任务默认能力集）。

### 3.4 `RoleRegistry` 与解析顺序

位于 `electron/services/agent/role/registry.ts`：

- `registerRole(role: AgentRole)`：注册单个内核角色（`watch` / `wakeup` / `sub-agent`）。
- `registerWorkbenchRoles(bundle: WorkbenchRoleBundle)`：注册一个工作台的全部角色及其默认角色。
- `get(roleId)` / `getDefaultForWorkbench(workbenchKind)` / `listByWorkbench(workbenchKind)`：精确查、查默认、列可选。
- `resolve(hint)` 解析顺序（自上而下，确保向后兼容）：
  1. `hint.isSubAgent === true` → `'sub-agent'`
  2. `hint.roleId` 存在且已注册 → 对应角色
  3. `hint.workbenchKind` 存在且有默认角色 → 该工作台默认角色
  4. `hint.conversationKind` 为 `'companion' | 'watch' | 'wakeup'` → 对应角色
  5. `hint.terminalType`（`'local' | 'ssh' | 'assistant'`）→ 对应内置工作台默认角色，兜底 `'assistant'`

主进程与 CLI 在 `electron/services/agent/role/builtin.ts` 统一幂等注册内置工作台角色与内核角色；OEM Fork 新增工作台时只需在此处追加一行 `registerWorkbenchRoles(...)`。

---

## 4. `CONVERSATION_POLICY` 瘦身前后对照

| 字段 | 归属 | 理由 |
|---|---|---|
| `accumulates` | 留 `CONVERSATION_POLICY` | 会话是否跨 run 累积 transcript |
| `seedFromHistoryOnColdStart` | 留 `CONVERSATION_POLICY` | 会话冷启动是否回种历史 |
| `visibleInList` | 留 `CONVERSATION_POLICY` | 会话是否进入侧栏列表 |
| `historyTree` | 留 `CONVERSATION_POLICY` | 落盘到 main 还是 watch 历史树 |
| `perWatchContinuity` | 留 `CONVERSATION_POLICY` | Watch 连续性预留钩子 |
| `autoApprovalReview` | 留 `CONVERSATION_POLICY` | 会话审批模型（用户在场与否） |
| `autoReviewEarlierWordsWithinMs` | 留 `CONVERSATION_POLICY` | 审批回看原话时间窗 |
| `restoreSkillsOnReopen` | 留 `CONVERSATION_POLICY` | 重开会话是否恢复历史技能 |
| `skillNotesOnUserMessage` | 留 `CONVERSATION_POLICY` | 用户开口是否附带技能背景 |
| `modelRequestPriority` | 留 `CONVERSATION_POLICY` | 请求缓冲池排队档位 |
| `supportsGoal` | **迁入 `AgentRole.capabilities`** | 角色是否支持推进目标 |
| `hasArtifactPanel` | **迁入 `AgentRole.capabilities`** | 工作台角色是否有产出物面板 |
| `hasTerminalSeat` | **迁入 `AgentRole.capabilities`** | 工作台角色是否有终端座位 |
| `supportsPlan` | **迁入 `AgentRole.capabilities`** | 角色是否具备多步计划工具与规则 |
| `supportsSubAgents` | **迁入 `AgentRole.capabilities`** | 角色是否具备派并行同事能力 |
| `workersMayUseRemoteHosts` | **迁入 `AgentRole.capabilities`** | 角色派出的伙计是否可触达远程主机 |

外部调用点同步迁移：
- `electron/services/agent/goal/goal-runtime.ts`：读 `supportsGoal` 改为经 `roleRegistry.resolve(...)` 获取。
- `electron/services/agent/tools/sub-agent.ts`：读 `workersMayUseRemoteHosts` 改为由 `ToolExecutorConfig` 或 `roleRegistry.resolve(...)` 提供。

---

## 5. 分阶段实施与验收清单

> 纯重构独立开分支（如 `refactor/agent-role`），按阶段分提交，每阶段可独立验证与回滚。

### 阶段 1：立住 `AgentRole` 骨架，消除 `sailfish.ts` 联络硬分支

- **改动**：
  1. `WorkbenchKind` 迁至 `@sailfish/shared-types`（`@sailfish/workbench-sdk` 保留 re-export）。
  2. `@sailfish/workbench-sdk` 新增纯 TS 子入口 `./role`。
  3. 为 `workbench-{companion,assistant,local,ssh}` 增加 `./roles` 导出。
  4. 新增 `electron/services/agent/role/`（`RoleRegistry` + 内置工作台/内核角色注册 + 单元测试）。
  5. `Agent` 新增 `resolveRole()`，`SailFish` 通过 `this.resolveRole()` 获取 `extraTools`、`rolePrompt`、`workbenchTag`，移除 `sailfish.ts` 中 3 处 `COMPANION_AGENT_KEY` 判断以及对 `@sailfish/workbench-companion` 的直接 import。
  6. 在 `AgentContext` 中预留可选 `workbenchKind?: WorkbenchKind` 与 `roleId?: string`（暂不改持久化格式）。
- **验收**：
  - `sailfish.ts` 零 `COMPANION_AGENT_KEY` 引用、零具体工作台包 import。
  - 新增 `role-registry.test.ts` 覆盖一台一角、一台多角、显式 `roleId` 优先级与默认回退。
  - `agent.test.ts`、`prompt-builder.test.ts`、`companion-*.e2e.test.ts`、`oop-boundary.test.ts` 及 `vue-tsc --noEmit` 全绿。

### 阶段 2：`CONVERSATION_POLICY` 瘦身与 `SubAgentRole` 收口

- **改动**：
  1. `agent.ts` 的 5 个能力查询方法（`supportsGoal` / `hasArtifactPanel` / `hasTerminalSeat` / `supportsPlan` / `supportsSubAgents`）及 `goal-runtime.ts`、`tools/sub-agent.ts` 改为读 `AgentRole.capabilities`。
  2. 从 `CONVERSATION_POLICY` 移除这 6 列并同步更新 `policy.ts` 注释表与 `policy.test.ts`。
  3. 在 `sailfish.ts` 中通过 `role.filterTools` 和内核 `sub-agent` 角色收口子同事的工具过滤与提示词分支。
  4. 补充 OOP 护栏（断言 `sailfish.ts` 不再直接引用具体 `*_AGENT_KEY` 或具体工作台包）。
- **验收**：
  - 全量 `vitest` + `vue-tsc --noEmit` + `bash electron/cli/test-cli.sh` 回归通过。
  - 更新 `electron/services/agent/SPEC.md`、`electron/services/conversation/SPEC.md` 与 `docs/architecture.md` 相关架构说明。

### 阶段 3（按需，不在本批实施）

- 当编程工作台或 OEM 工作台实际引入多角色时，再按需将 `roleId` 纳入 `Conversation` 持久化字段，并在前端工作台提供角色切换 UI。

---

## 6. 待对齐的确认点

1. **执行节奏**：新开纯重构分支后，是**分两个提交一次做完阶段 1 + 阶段 2**，还是**先只做阶段 1** 合入后再找时机做阶段 2？
2. **类型入口位置**：`AgentRole` 接口放在 `@sailfish/workbench-sdk/role`（纯 TS、零 Vue 依赖），各工作台包导出 `./roles`，是否符合你对工作台包的预期？
3. **`_isSubAgent` 边界**：`sailfish.ts` 里子同事的工具过滤和提示词收进 `SubAgentRole`，而 `agent.ts` 里属于父子运行态拓扑的 `_isSubAgent` 保持不动、不硬塞进 `AgentRole`，这个切法是否认同？
