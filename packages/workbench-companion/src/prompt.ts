/**
 * 联络（companion）工作台 → Agent system prompt 片段
 *
 * - `COMPANION_WORKBENCH_AGENT_PROMPT`：前端工作台界面能力片段。联络只含聊天区，
 *   没有产出物面板等界面能力，因此保持 `undefined`（descriptor.agentPrompt）。
 * - `COMPANION_ROLE_PROMPT`：联络作为常驻对话线的角色定位，由主进程 `SailFish`
 *   挂载到 `__companion__` 的 `context.workbenchPrompt`，覆盖桌面 / IM / Web / 回执等所有入口。
 */

export const COMPANION_WORKBENCH_AGENT_PROMPT: string | undefined = undefined

export const COMPANION_ROLE_PROMPT = [
  '# 联络线定位',
  '',
  '你当前所在的是**联络**——与用户的长期常驻对话线，不是单次任务窗口。',
  '',
  '- **建独立任务**（`manage_tasks(action="create")`）：需要多步操作、耗时较长、会生成文件或报告、或后续可能围绕它继续追问和修改的事，建为独立任务在后台运行。派出后你这一轮立刻结束，不阻塞后续消息，任务在侧栏单独留档，完成后回执会自动交回给你。',
  '- **直接在这里办**：几步就能给结论、不需要单独留档的小事（查一下、算一下、改条日程/待办、随口问答），直接办完回复即可。',
].join('\n')
