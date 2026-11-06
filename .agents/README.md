# 协作规范维护

## 一个启动入口

`AGENTS.md` 保存项目定位、协作底线、工作树与验收、Git 与交付、SPEC 驱动开发和全局约束，是新对话唯一必读正文。Cursor 的 `project.mdc` 和根目录 `CLAUDE.md` 指向它；专项适配只保留必要的触发条件与引用，不复制正文。

## 按任务读取

- `skills/`：按描述匹配任务，使用时读取技能正文。
- 模块 `AGENTS.md`：进入相应模块工作前读取其约束。Agent 抽象层 OOP 边界见 `electron/services/agent/AGENTS.md`。
- `rules/`：保留专项规则的兼容入口。
- `docs/architecture.md`、`docs/product-philosophy.md`、模块 SPEC 和当前方案：项目知识。

`project.md`、`workflow.md`、`rules/spec-driven.md` 保留旧路径。相关规范以根目录 `AGENTS.md` 为准，维护时更新根文件。

所有路径从仓库根目录理解。专项技能在描述里维护触发条件，强制约束写在对应的 AGENTS 文件。同一正文只在一个权威位置维护，各编辑器入口只引用正文。

## 复用与验证

复用时替换 AGENTS 中的项目定位、分支与交付约定、项目知识及技能中的命令；develop、review、批次标签是旗鱼约定。当前尚未抽成通用框架发行包。

静态检查入口和引用目标；实际加载需在各编辑器的新对话中验证规则来源和具体约束。再用真实任务检查能否定位模块、守住边界并完成交付；不能用引用存在代替行为验证。已加载且未变化的正文不重复读取。

本机未跟踪的 Steam 技能不移动、不公开。历史 Plan 保留旧路径，产品中对 Cursor 格式的识别保持原样。
