# 联络（Companion）工作台 SPEC

> Last verified: 2026-10-01
> 范围：`src/workbench/companion/` + 渲染组件 `src/components/workbench/CompanionWorkbench.vue`。
> 工作台体系通用规则见 `src/workbench/SPEC.md`；联络的产品定位见 `docs/architecture.md`「任务 / 联络 双入口模型」。

---

## 一、职责

联络（`__companion__`）工作台 = **仅聊天锚点区（AiPanel）**。

联络的定位是「人 / 常驻关系线」：IM / Gateway / 桌面多渠道汇入同一个 `__companion__` 会话，
AI 也能主动找人（`talk_to_user` / Watch 通知）。它不是「专注产出文件」的工作台，因此：

- **不含产出物面板**（那是独立助手工作台 `assistant` 专属）
- **不含历史对话侧栏**（Hub 层 `RecentConversationsPanel`，联络 tab 激活时本就不显示）

## 二、与工作台体系的关系

- `kind = 'companion'`，与 `assistant` **平级**（不是 assistant 的子类型）。
- `tab.type` 仍是 `'assistant'`（后端 Agent context mode 不变）；靠 `resolveWorkbenchKind(tab)`
  按 `agentId === '__companion__'` 映射到 `companion` 工作台。这是 `tab.type ≠ WorkbenchKind` 的典型例子。

## 三、关键文件

| 文件 | 职责 |
|---|---|
| `descriptor.ts` | 声明 `kind='companion'` / renderer，注册到体系 |
| `prompt.ts` | Agent prompt 片段归属地；当前无界面能力 → `undefined` |
| `CompanionWorkbench.vue` | 渲染器（在 `src/components/workbench/`），仅渲染全宽 `AiPanel` |

## 对话时间

联络是一条连续的线，旁边没有「每场对话的日期」可以看。打开之后要能分辨这段话是什么时候说的。

- 在说出口的话前面标时间，居中、灰色、小号，样子像「昨天 20:11」。
- 开头第一句会标。后面相邻两句隔了不到五分钟，不再重复标。
- 标的是说给对方听的：你发的、秘书说的、秘书主动找来的。中间在干活、在想，不单独标时间。
- 任务对话不加。任务列表里已经有最后沟通日期。

## 处理任务回执的那一轮（2026-10-11）

联络派出去的任务交回回执、联络闲着时，它会关起门处理一轮。你不在这场对话里，这一轮应该看起来像「秘书处理完，回头跟你说了一句」，而不是一串工具日志。

- 这一轮整轮收成一行，放在最前面，点开能看到全部过程（包括它怎么发的消息、送没送到）。
- 这一行是旁注，不是它开口（2026-12-23）：不带头像，左边没有竖线，也不和上一轮连在一起。头像只出现在它真正对你说的那句话、或要你动手的那一步旁边，一次回执不出现两个头像。
- 这一行先说后台发生了什么，再说处理到哪了：「● 任务「xx」已完成 · 正在处理回执 · 9 秒」，整轮收场才把后半句换成「已处理回执」，中途两步之间的空档仍算正在处理。用户由此知道是后台任务有了结果、它才又动起来的。
- 结果分五种：已完成、失败了、已停止、等你确认、有问题问你，前面配同义的状态点。几个任务一起回来时写「「xx」等 3 个任务已完成」，结果不一样时写「有了新进展」，状态点取最需要留意的那件；各件详情点开看，展开后一件一行。
- 任务名可以点，直接打开那个任务；点行上其他地方仍是展开或收起这一轮的过程（2026-12-23）。
- **你正跟它聊着时回来的回执**（2026-12-23）：插在当时的位置，同样只写一行「● 任务「xx」已完成」，任务名可以点开。不把任务交回的原文贴出来——它接着就会把结果说给你听，原文压成一段既难读又重复。没存是哪个任务的旧记录仍显示原文。
- 不播报它心里在想什么。旧记录里没有存是哪个任务，仍写「处理了任务回执」。
- 要标时间时，时间标在这一行上面，不夹在它和那句话中间。
- 它真正送到你手里的那句话，作为一句正常的回话跟在后面，和关切、提醒找你时的样子一样；不再露出「发送 IM 通知」这样的工具卡片。
- 「它对你说了这句」是记在对话记录里的事实，不是界面看到某个工具临时猜出来的。历史、重启后的联络记录看到的都是同一条。
- 没送到就没有这句回话；失败原因留在过程里。
- 只管回执那一轮。平时你在跟它聊天时，它调用发消息的样子不变。

## 四、注意事项

- **UI 与 prompt 一致**：联络不挂产出物面板，且 `resolveWorkbenchAgentPrompt('companion', …)`
  返回 `undefined`（不注入产出物面板能力 prompt）。两者必须保持一致——别只改一处。
- **协调者工具硬收口（2026-12-22）**：联络定位为前台协调者，全渠道（桌面 / IM / CLI）统一通过 `COMPANION_ROLE.filterTools` 白名单硬收口工具，并经执行入口二次校验防绕过；具体保留/收走清单与边界见 `electron/services/agent/SPEC.md`「联络任务管理：交办—复命闭环」。
- **身份判断**用稳定常量 `'__companion__'`（见 `registry.ts COMPANION_AGENT_ID` / `stores/terminal.ts COMPANION_TAB_AGENT_ID`），不要用标题等脆弱匹配。
- **talk_to_user 桌面呈现**：Watch/IM 主动消息经 `watch:proactive-message` 注入联络 tab；进行中任务延迟、完成后 flush；step 类型为 `proactive_notice`（非 `user_task`/`final_result`）。IM 触发 companion run 时须收到 `agent:running` 才能正确延迟（见 `agent/SPEC.md`、`im/SPEC.md`）。窗口不在前面时，Mac 的程序坞图标会一直跳，直到回到这个窗口；Windows 是任务栏图标闪。这不靠系统通知，没有证书也能看见。系统通知仍会试一次，有证书时一起出现。
- **后续扩展**：联络若长出专属界面能力，在 `CompanionWorkbench.vue` 加区域、在 `prompt.ts` 导出片段即可，无需动 assistant 工作台。
- **空状态分流**：联络 tab 无历史消息时，欢迎说明走 `WelcomePanel.vue` 内的 `isCompanionTab` 分支（轻量居中：标题 + 多渠道/主动找你两点），不展示独立助手的能力网格/执行模式/注意事项，也不放示例 chips。`isCompanionTab` 由 AiPanel 按 `tab.agentId === COMPANION_AGENT_KEY` 派生传入，与 `resolveWorkbenchKind` 同源。
