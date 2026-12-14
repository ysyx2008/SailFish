# 应用内截图反馈直达私有仓库设计方案

- 日期：2026-12-14
- 状态：进行中
- 分支：`feat/in-app-feedback`（父分支：`develop`）

## 设计目标

用户在使用旗鱼遇到界面异常、交互卡顿或报错时，能够**不离开应用、在几秒内把「标注好的截图 + 一句话说明 + 已脱敏的环境与日志摘要」直接提交到官方私有反馈仓库**（`ysyx2008/SailFish-Feedback`）。

- **极低门槛**：复用现有微信式全屏截图标注能力（红框 / 箭头 / 画笔 / 马赛克）和现有崩溃诊断脱敏摘要能力，无需登录、无需跳转外网或手工找日志文件。
- **隐私安全**：截图提交至私有仓库独立 `assets` 分支，不暴露公网图床；文本摘要沿用 `diagnostics` 脱敏规则（不含用户名、主机名、家目录、密钥及 AI 对话原文），并支持提交前展开预览。
- **AI 友好闭环**：反馈直接成为私有仓库 GitHub Issue（带结构化标签与编号），开发与 AI 可直接用 `gh issue list / view` 读取图文与日志、定位问题并跟踪状态。
- **国内稳定直连**：中转服务面向阿里云函数计算（FC 3.0，建议中国香港地域）设计，兼顾国内三网直连与访问 `api.github.com` 的稳定性，零第三方依赖，可原地单测与本地启动联调。

## 架构与数据流

```
旗鱼桌面端（FeedbackModal + FeedbackService）
  │  POST https://sailfisck-relay-byxswvucku.cn-hongkong.fcapp.run/api/feedback
  │  JSON: { category, message, contact?, diagnosticsSummary?, env, screenshots[] }
  ▼
轻量中转服务（services/feedback-relay/，阿里云 FC 香港 / 本地 Node）
  │  1. 校验请求体、截图数量（≤3）与体积上限（单张 ≤800KB，总量 ≤2.5MB）
  │  2. IP 内存滑动窗口限流（单 IP 每小时 ≤5 次）
  │  3. 若含截图：通过 GitHub Contents API 上传到私有仓库 `assets` 分支 `attachments/YYYY-MM/<id>.<ext>`
  │  4. 通过 GitHub Issues API 在私有仓库创建 Issue，正文内嵌截图与折叠的脱敏诊断摘要，自动打标签
  ▼
私有 GitHub 仓库（ysyx2008/SailFish-Feedback）
```

## 任务拆解

1. **共享类型**（`packages/shared-types/src/feedback.ts`）：定义 `FeedbackCategory`、`FeedbackScreenshotInput`、`FeedbackSubmitRequest`、`FeedbackSubmitResult`、`FeedbackDiagnosticsPreview`。
2. **主进程服务**（`electron/services/feedback/feedback.service.ts`）：
   - 复用 `DiagnosticsService` 获取脱敏摘要与环境信息；
   - 校验入参与体积限制，向中转接口发起带超时的 `POST` 请求（支持 `SAILFISH_FEEDBACK_ENDPOINT` 覆盖）；
   - 提供失败兜底的纯文本反馈格式化方法；
   - 配套单测（`electron/services/feedback/__tests__/feedback.service.test.ts`）。
3. **IPC / Preload / 菜单接入**：
   - `electron/main.ts`、`electron/preload.ts`、`src/vite-env.d.ts` 暴露 `window.electronAPI.feedback`；
   - `electron/services/menu.service.ts` 帮助菜单「报告问题」改为触发应用内反馈弹窗（`openFeedback`）。
4. **前端反馈弹窗与入口**：
   - `src/components/FeedbackModal.vue`：遵循 `docs/design-system.md` 扁平风格与全部主题令牌；支持截图并标注（截图期间临时隐藏反馈弹窗、保留旗鱼主窗口）、剪贴板粘贴图片、选图、Canvas 自动压缩、展开预览脱敏诊断摘要、提交成功回显编号 `#N`、失败时提供一键复制反馈文本兜底；
   - `src/components/AppSidebar.vue` 左下角秘书菜单加入「反馈问题」；
   - `src/App.vue` 挂载弹窗并响应菜单与侧栏入口；
   - 补齐 `zh-CN` / `en-US` i18n 文案。
5. **中转服务**（`services/feedback-relay/`）：
   - 纯 Node 20+ 零依赖实现 `handler.mjs`、`fc-index.mjs`（阿里云 FC 3.0 入口）、`local-server.mjs`（本地联调）、`README.md`（部署清单）与单测 `handler.test.mjs`。

## 验收方式

1. 单元测试：`vitest run` 覆盖客户端 `FeedbackService` 校验、脱敏、提交成功/失败/超时、兜底文本，以及 `services/feedback-relay` 的校验、限流、截图上传、Issue 创建与错误处理。
2. 静态检查：`npm run typecheck`、`npm run lint:check`、`npm run check:i18n` 全部通过。
3. 真实桌面界面验证：使用 `scripts/ui-e2e/launch.mjs` 隐身隔离窗口打开应用，触发侧栏「反馈问题」弹窗，验证浅/深主题排版、粘贴图片、展开脱敏摘要、端到端对接本地中转服务提交反馈并回显编号。
4. 用户验收：用 `review in-app-feedback` 打开桌面端，从左下角菜单或「帮助 → 报告问题」进入，实测「截图并标注 → 提交」体验；按 `services/feedback-relay/README.md` 部署到阿里云 FC（香港）后即全链路生效。
