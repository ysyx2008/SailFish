# SailFish 项目约定

- 集成分支 `develop`，生产分支 `main`；主目录用 `git worktree list` 识别。
- 工作树优先由编辑器管理，否则建在仓库外；按环境命名（Codex 用 `codex/`），不改他人分支。
- 工作树在 Git 中没有父子关系；任务创建时明确父分支，即默认合入目标。普通任务的父分支是 `develop`，从功能任务拆出的子任务以该功能分支为父分支，用户指定目标时优先遵从。创建后用 `git config --local branch.<子分支>.sailfish-parent <父分支>` 记录，恢复任务时读取并核对分支仍存在；交付也写明目标。这是仓库本地配置，不随 clone 或 push 传播，不用 upstream 字段代替。旧任务缺少记录、记录失效或与已确认目标冲突时先确认，不按目录、提交图或当前所在分支猜测，也不自动回退到 `develop`。
- 父分支改名时同步所有子任务的父分支记录；父任务仍有未完成子任务时，保留父分支和工作树。改变子任务归属需用户明确同意，并更新记录及交付目标。
- 初始化：`bash .cursor/setup-worktree-unix.sh`，保留旧路径兼容 Cursor；纯文档不装依赖。
- 用户验收：`review` / `review <名字>` / `review --cli <名字> [一句话]`；未装短命令用 `npm run review` / `npm run review:cli`。外部工作树可能不在列表中，交付提供实际目录及适用命令。
- 界面验证走 `scripts/ui-e2e/launch.mjs` 的 launchApp 和临时数据；不自行跑 dev 或 review 使用真实数据、抢占用户窗口。
- 回归与发布分别见 `.agents/skills/cli-testing/SKILL.md`、`.agents/skills/release/SKILL.md`。
- 本项目使用 `--no-ff` 和开始/结束附注标签，操作前读 `.agents/workflow.md`。

发布需授权。本机 Steam 技能未纳入 Git；需要时查 `.agents/skills/steam-publish/SKILL.md` 或旧 `.cursor/skills/steam-publish/SKILL.md`，缺失则说明，不迁移或公开本机文件。
