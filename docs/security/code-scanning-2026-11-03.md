# Code scanning 告警核实（2026-11-03）

范围：GitHub `ysyx2008/SailFish` 的 20 条 open CodeQL 告警；扫描提交
`4f6aee9e`，本次核实基线 `ff40cd02`。逐条检查规则指出的位置、数据用途与下游，
没有把扫描器的 high 等级直接视为已经证实的漏洞。

## 核实结论

以下告警在当前用途下均判为误报。此结论仅覆盖本次列出的规则和数据流，不代表整个模块已完成安全审计。
告警地址统一为 `https://github.com/ysyx2008/SailFish/security/code-scanning/<编号>`。

| 编号 | 位置 / 规则 | 核实依据 |
| --- | --- | --- |
| 69 | `command-audit/__tests__/cd-anchor.test.ts` / 环境值进入 Shell | `bash -c` 的程序是常量；临时目录经独立 argv 传入，脚本内用带双引号的 `$1`。目录中的 Shell 特殊字符不会被再次解析为命令。 |
| 68 | 同上 | 常量脚本中的 `"$1/not-here"`；临时目录是位置参数，不是脚本拼接。 |
| 67 | 同上 | 常量脚本中的 `"$1"`；临时目录是位置参数，不是脚本拼接。 |
| 66 | `ai.service.ts` / 资源耗尽 | `waitForRetry` 的三个调用点：429 先限到 120000ms，5xx 与网络重试的指数退避限到 60000ms；各类重试次数有限。`Retry-After` 数字乘法溢出亦经过上限；支持 AbortSignal 取消并移除监听器。 |
| 63 | `remote-exec/remote-host.ts` / 密码哈希强度 | SHA-256 截断摘要是进程内连接与认证失败分组键。真实认证仍使用原凭据；没有存成密码验证器，不导出摘要供登录或鉴权，不将该键写日志。无需改成慢密码哈希；本结论不允许把它复用为持久密码验证器。 |
| 62 | `__tests__/mcp-connect-logging.test.ts` / URL 子串过滤 | `includes` 是断言日志仍保留可识别的主机，不是 URL 信任或允许列表判断；同一测试逐项断言日志、错误与界面状态不含 SECRET。生产脱敏用 `new URL(raw).origin` 与精确替换，独立测试覆盖。 |
| 61 | `model-request-buffer.ts` / 密码哈希强度 | API key 摘要只作为进程内请求缓冲池分组键，日志标签只保留模型和接口主机。不是密码存储或认证验证器；随机 API key 也不是低熵用户密码。 |
| 59 | `coding/checkpoint.ts` / 反斜杠未转义 | `excludePattern` 第一次 replace 已转义反斜杠及 Git ignore 特殊字符；第二次只处理尾随空格，不应重复转义之前的反斜杠。输出写进影子仓库 `info/exclude`，不交给 Shell 执行。补充真实 Git 测试覆盖特殊文件名和相似小文件。 |
| 58 | `knowledge/index.ts` / 弱加密算法 | MD5 用于知识文档内容去重、内容变化比较，不用于保护会话 ID、签名、口令验证或权限判断。规则将到达内容字段的 sessionId 当成敏感认证数据。既有内容摘要也不是文档主键；本次不更换落盘摘要格式。 |
| 57 | `agent/task-memory.ts` / 不完整 HTML 过滤 | `cleanSummarySource` 清理概要来源文本，进入任务记忆和模型上下文；不是可信 HTML 生成器。聊天 Markdown 渲染的 `renderer.html` 会转义原始 HTML，不能依赖此函数保证 HTML 安全。 |
| 56 | `src/utils/tool-call-link.ts` / 反斜杠未转义 | 空格替换是为在展示内容中定位 `Application\ Support` 等路径写法，后续只做 `indexOf`，不构造 Shell 或 HTML。`ToolCallContent.vue` 使用 Vue 文本插值和属性绑定展示。 |
| 52 | `utils/html-sanitize.ts` / script 残留 | HTML 转 Markdown 给浏览器工具的模型上下文读取，不是返回可信 HTML。实体解码后允许出现字面尖括号；界面仍使用受控 Markdown 渲染。 |
| 51 | 同上 / 注释残留 | 同一文本转换边界；注释剥离不承担 DOM 安全隔离。 |
| 50 | 同上 / script 残留 | HTML 转纯文本函数没有生产调用方；即使调用也只承诺文本转换，不能作为 HTML 安全过滤器。已在模块注释明确输出边界。 |
| 49 | 同上 / 注释残留 | 同上；不是可信 HTML 生成器。 |
| 48 | `word/styles.ts` / script 残留 | 对齐段落 HTML 提取后进入 marked，再构造 docx `TextRun`/`Paragraph`；内联 HTML token 除换行外忽略，不把残留字符串作为网页 HTML 执行。 |
| 47 | 同上 / 注释残留 | 同一 docx 文本构建路径；过滤不是浏览器安全边界。 |
| 46 | `word/executor.ts` / script 残留 | `stripHtmlTagsSimple` 用在 word_open 的内容提取，生成段落、标题、列表、表格的文字；不返回可信 HTML，不注入浏览器 DOM。 |
| 45 | 同上 / 注释残留 | 同一文档内容提取路径，残留标签文本不会变成可执行脚本。 |
| 44 | `ppt/preview.ts` / script 残留 | `stripExternalScriptTags` 只移除 CDN 依赖以便改用内联图表包。产出物本就允许交互脚本，当前由 HtmlRenderer 的独立 webview 承载；这段替换不是禁止脚本的安全过滤器。没有以陈旧 SPEC 中的 iframe/CSP 描述作为安全保证。 |

## 本次变更与验证

- 补测检查点的大文件排除：含反斜杠、`*`、`?`、字符组与尾随空格的文件名，
  用真实 Git 快照检查大文件被排除、相似小文件仍被保留（Windows 跳过不合法文件名）。
- 扩展非流式 AI 请求的真实 HTTP 假服务测试：超大秒数、数值溢出、远期日期，
  检查实际等待定时器为 120000ms、没有立即重试，且中止后释放名额。
- 两个测试模块模拟日志器，避免写桌面日志；HTTP 服务、文档与影子仓库均用测试临时数据。
- 明确 HTML 转文本工具的输出不能直接作为可信 HTML 注入 DOM。
- 不改变运行行为、公共接口、权限和持久数据格式；不关闭 CodeQL 工作流或放宽规则。

验证结果：

- `npx vitest run checkpoint.test.ts ai-request-buffer-wiring.test.ts`：针对性测试 52/52 通过。
- 相关模块测试 333/333 通过（任务记忆、命令审计、MCP 日志脱敏、请求池、SSH 假主机、Word、路径链接与 PPT 真浏览器渲染）。
- `SFT_CLI_NO_BORROW=1 bash electron/cli/test-cli.sh --no-ai`：104 通过、0 失败、3 项真实 AI 测试按参数跳过。
- `npx vue-tsc --noEmit` 与 `git diff --check` 通过。
- 部分回归需启动本机临时 HTTP/SSH 服务和浏览器；沙箱内端口受限，改在获准的环境重跑通过。
- 自动审批拒绝 Claude CLI 独立审查，理由是会向外部服务发送源码和 diff；没有绕过。
  已按 claude-review 技能降级为结构化自审：逐条核对规则匹配位置、用途、调用方、
  HTML/命令执行边界、失败与取消路径、摘要的落盘兼容和测试断言。未完成独立审查。

远端处理：已通过 GitHub API 将上述 20 条逐一标记为 `dismissed`，
原因均为 `false positive`，每条附简要用途与验证依据。
重新读取仓库全部告警，确认这 20 条状态正确，当前 `open` 数量为 **0**。
GitHub 单条说明限 280 字符，完整依据保留在本文。没有禁用或缩减扫描规则。
