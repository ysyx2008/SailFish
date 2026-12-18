---
name: commit-scoped-changes
description: When committing or staging changes, only include files related to the current task or conversation; do not stage or commit unrelated modifications. Before committing, update docs/ideas.md when the change matches an existing idea. After a commit lands on develop or main, retitle the chat to 「【已合入】<what this work does>」, a short line in the conversation's language. Follow the commit cadence in AGENTS.md. Use when delivering a verified batch, when the user asks to commit or stage, or when preparing to run git add/commit.
---

# 只提交当前相关修改

执行或建议 git 提交时，**只提交与当前对话/任务直接相关的修改**，不把工作区里其他无关改动一并提交。

## 何时使用本技能

- 按根目录 `AGENTS.md` 的「提交节奏」交付已验证的一批改动
- 用户要求提交、stage、或说「提交一下」
- 你即将执行或建议 `git add` / `git commit` 时

## 步骤

1. **看当前任务**：根据本轮对话，明确「当前任务」是什么（例如：修复 config 技能、新增某 API、改某处文案）。
2. **看工作区**：运行 `git status`，列出所有已修改/未跟踪文件。
3. **划定范围**：只把**与当前任务直接相关**的文件纳入本次提交；其余视为无关，不 stage。
4. **执行提交**：
   - 只对相关文件执行 `git add <path>...`，再 `git commit`。提交由智能体完成。
5. 若工作区存在明显与当前任务无关的修改，在提交后**简短提醒**用户还有未提交的改动（可列出文件），避免用户误以为都已提交。
6. **提交前核对 SPEC 与想法本**：
   - 若本轮改动涉及新拍板的产品取舍、交互或对外行为变化，核对对应模块的 `SPEC.md` / `*_SPEC.md` 是否已同步更新（原本没有 SPEC 的存量模块先补建），随本次实现一起提交；普通内部实现调整不必机械同步。
   - 对照想法本（下面一节），对得上的状态改动和功能放进同一次提交。

## 想法本

准备提交前打开 `docs/ideas.md`，只看「未完成」和「做成了但不上线」，对一下**这次改动**。找到相关条目时，按 [maintain-ideas](../maintain-ideas/SKILL.md) 技能维护条目。

- **对得上**：改那一条的状态，不要等以后再补。合进主线（`develop`）的挪到「已完成」；做了但还留在分支里、不准备这次合进去的，挪到「做成了但不上线」并写上分支名。**已落实**写用户能感知的结果。
- **子任务合回父分支**：仅表示该级任务已合入，不等于进入 `develop`；想法本按实际所在父分支记录进展，不能据此标记主线已完成。
- **对不上**：不动本子，也不要因为这次做了件本子里没有的事就新记一条。修复、重构、依赖升级通常对不上。
- **和代码一起交**：想法本的状态改动纳入本次提交，不要留在工作区里。
- **追溯记录**随相关更新一起提交。有现成的批次结束标签或提交哈希时可以引用。单纯补哈希、补验收记录或修正变基后失效的引用，放进下一次相关更新。
- **不要顺手全本对照**。整本从「上次对照提交」重对一遍，只在用户说「对照一下 / 哪些做了」时做。

## 提交标题

按 `CONTRIBUTING.md` 的提交规范写，不带类型前缀的不合规。

## 对话标题

提交落在 `develop` 或 `main` 上时，和协作规范里工作树合入之后一样，整句标题改成「【已合入】<这一路做什么>」，用对话的语言写成一句短的。

## 要求

- 只 `git add` 和 `git commit` 与当前需求、当前修复或当前功能相关的文件。
- 不要把未完成的重构、调试代码、别的功能改动、顺手改的格式/注释等一并提交。
- 每个 commit 保持语义清晰，便于回滚和 code review。

## 示例

- **当前任务**：修复 config 技能的某处逻辑 → 只提交 `electron/services/agent/skills/config/` 下相关文件；若同时改动了 `prompt-builder.ts` 且与本次修复无关，不提交。
- **当前任务**：新增一个 API → 只提交该 API 涉及的新增/修改文件，不把本地顺手改的格式化、注释等一起提交。
