# 操作电脑（Computer Use）内置技能设计方案

> 日期：2026-12-14
> 状态：进行中
> 分支：`feat/computer-use`（父分支：`develop`）

## 背景与目标

为旗鱼内置「操作电脑（Computer Use）」高级技能，让具备视觉能力的模型能够直接查看并操作本机桌面软件（如没有开放 API/MCP 的企业私有化客户端、本地桌面工具等）。

## 核心设计决策

1. **默认关闭（Opt-in）**：作为内置技能 `computer-use` 注册，`defaultEnabled: false`，复用 `BuiltinSkillEnablement`（`enabledOptInSkills`）。
2. **独立设置页（集成 → 操作电脑）**：与「浏览器助手」并列于设置侧栏「集成」分组；统一承载技能开关、驱动组件按需下载/本地导入/卸载、macOS 系统权限检测与跳转。技能页的内置技能列表保持开关同步并提供「前往配置」直达入口。
3. **锁版本按需下载**：锁定官方稳定版 `cua-driver-rs-v0.73.7` 精简 `-binary` 包（macOS Universal 43 MB / Win x64 31.7 MB / Win arm64 29.5 MB / Linux 27–30 MB），硬编码 SHA-256 校验，安装到 `{userData}/tools/cua-driver/0.73.7/`，不增加默认安装包体积。
4. **私有 stdio MCP 子进程**：由 `electron/services/cua/client.ts` 私有管理 `cua-driver mcp --direct --embedded`（不混入用户 MCP 列表）。`--direct --embedded` 使 macOS TCC 权限归属宿主应用本身，无需安装独立 `CuaDriver.app`。强制注入 `CUA_DRIVER_RS_TELEMETRY_ENABLED=false`、`CUA_TELEMETRY=0` 禁用遥测；懒启动 + 闲置回收 + 应用退出清理。
5. **精简工具集（12 个 `cua_*` 工具）**：从上游 63 个工具中精选桌面观测（4 个，risk=`safe`）与交互操作（8 个，risk=`moderate`），避免污染上下文，也不与自有 `browser_*` 技能重叠。交互操作默认 `delivery_mode: 'background'`，减少抢占用户鼠标与焦点。
6. **单轮工具截图滚动裁剪**：在 `agent.ts` 的 `flushPendingToolImages` 中加入通用窗口（默认保留最近 3 张 `_systemInjected` 工具截图，更早的剥离 `images` 保留占位说明），不触碰用户自带图片，不引入具体工具名以严守 OOP 边界。

## 任务拆解

1. 共享类型 `packages/shared-types/src/cua.ts` 与兼容导出
2. 驱动服务层 `electron/services/cua/`（`pack.ts` / `permissions.ts` / `client.ts` / `index.ts`）
3. 内置技能层 `electron/services/agent/skills/computer-use/`（`SPEC.md` / `tools.ts` / `executor.ts` / `index.ts`）与 `tools/misc.ts`、`skills/index.ts` 接入
4. Agent 单轮工具截图滚动裁剪（`electron/services/agent/agent.ts`）
5. 主进程 IPC（`electron/main.ts`）与预加载桥接（`electron/preload.ts`、`src/vite-env.d.ts`）
6. 前端「集成 → 操作电脑」独立设置页（`src/components/Settings/ComputerUseSettings.vue`）、`SettingsModal.vue`、`SkillSettings.vue` 与中英文 i18n
7. 单元测试、OOP 边界测试、类型检查与构建验证
