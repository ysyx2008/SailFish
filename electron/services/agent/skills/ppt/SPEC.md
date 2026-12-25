# PPT 技能 (ppt skill)

> Last verified: 2026-12-26

## 设计目标

为 Agent 提供**统一基于内置 OfficeCLI 引擎**的 PowerPoint（`.pptx`）与新版 WPS 演示（`.dps/.dpt`）全生命周期能力——从零多风格原生建稿、已有文件保格式原位精确编辑、交付前静态体检与缩略图视觉自检、以及单份/批量套模板。

- **要解决的问题**：旧版 `html2pptx` 依赖本机 Chrome/Edge 浏览器渲染，且无法原生输出渐变背景、原生可编辑图表、原生表格、带箭头连接线、Mermaid 矢量图与幻灯片转场，同时单一蓝鲸样式示例导致产出风格高度趋同。
- **成功标准**：
  - 零浏览器依赖，本地内置 `officecli` 即可输出标准 OpenXML 原生可编辑 `.pptx`（`validate` 0 错误）；
  - 支持按题材自由选择多种风格色板与版式组合（暖纸杂志、深色科技、瑞士极简、森林生态、高对比陶土、经典海军蓝等），打破单一风格；
  - 保留 SailFish 桌面体验闭环：Canvas 高保真预览、划选元素精准定位、写前自动 `.bak` 备份、覆盖风险确认与原子写盘；
  - 长演示文稿支持分批 `mode: "append"` 直接向原 `.pptx` 续写，无需隐藏中间文件。
- **明确不做**：不提供 SSH 远程渲染；不通过裸 Shell 命令让模型手动拼 `officecli` 参数（统一走结构化 JSON 工具规避跨平台引号与 `$` 转义问题）。
  - 补充：如需调用主力工具尚未封装的 `officecli` 长尾或新增子命令，可走与 Word/Excel 共用的结构化直通逃生舱 `officecli_run`（传 `args: string[]` 与可选 `stdin`，同样不走 Shell）。

## 公开 API（工具）

| 工具 | 用途 | 关键参数 |
|------|------|----------|
| `ppt_create` | 基于 OfficeCLI 从零创建或分批追加原生可编辑 `.pptx` 并推送 Canvas 高保真预览 | `path`（.pptx）、`mode`（`replace`/`append`）、`theme`（字体与主题色）、`slides[]`（`background`/`transition`/`notes`/`elements[]`） |
| `ppt_read` | 读取已有 `.pptx` / `.dps` 带 `/slide[N]/shape[@id=M]` 精确路径的结构视图并推送预览 | `path`、`mode`（`annotated`/`outline`/`text`）、`start`/`end`、`max_lines` |
| `ppt_edit` | 原位精确编辑已有 `.pptx` / `.dps`（100% 保留母版、配色、动画与图表），写前自动留 `.bak` 原件并刷新预览 | `path`、`operations`（`replace` / `set_shape` / `set_table_cell` / `set_slide` / `add_element` / `clone_slide` / `move_slide` / `delete` / `set_notes` / `add_diagram`） |
| `ppt_inspect` | 静态排版体检（对比度、溢出、图片变形、断链等）+ OpenXML 校验 + 可选多页缩略图联系表 PNG 返回视觉核验 | `path`、`type`、`limit`、`screenshot`、`grid`、`page` |
| `ppt_merge_template` | 用 JSON 填充已有 PPT 模板中的 `{{占位符}}`（保留母版），支持单份或 `records` + `output_pattern` 批量生成 | `template`、`output`/`data` 或 `output_pattern`/`records`、`on_missing` |
| `officecli_run` | 与 Word/Excel 共用的薄直通逃生舱（不走 Shell，同时加载只注册一份），用于主力工具未覆盖的 `officecli` 长尾或新增子命令；禁用常驻/环境修改命令，写操作复用风险确认、`.bak` 备份、WPS 透明中转与预览刷新 | `args`、`stdin` |

## 支持的原生元素（`ppt_create` 与 `ppt_edit.add_element` 共用）

- `shape`：文本框、圆角/直角卡片、椭圆、线条、箭头等几何形状；支持纯色/渐变填充、透明度、阴影、旋转与段落排版（未显式传边框时默认无边框，避免套用默认蓝边）。`ppt_edit.set_shape` 同步支持 `line`/`line_width`/`opacity`/`shadow`/`rotation`/`geometry`/`margin`/`valign`。
- `chart`：原生可编辑图表（`column`/`bar`/`line`/`pie`/`doughnut`/`area`/`scatter`/`bubble`/`radar`/`stock`/`combo`/`waterfall`/`funnel`/`treemap`/`sunburst`/`boxWhisker`/`histogram`/`pareto` 及 `stacked`/`percentStacked`/`3d` 修饰符；不支持 `doughnut3d`），支持 `increase_color`/`decrease_color`/`total_color`（waterfall）、`secondary_axis`/`combo_types`/`combo_split`（combo）、多系列配色、`axis_min`/`axis_max`、图例与数据标签，以及深色页常用的 `title_color`/`axis_color`/`legend_color`/`label_color`/`chart_fill`/`plot_fill`（未设时默认深色字）。编译层校验 `scatter`/`bubble` 的 `categories` 为纯数值、`stock` 系列数为 3（高/低/收）或 4（开/高/低/收）、拒绝 `doughnut3d` 静默降级、`axis_min < axis_max`、`values` 非空且与 `categories` 等长、并拒绝未知字段。气泡大小/环宽/标签位置字体/3D 视角等扩展属性经 `props` 透传。
- `table`：原生表格，通过二维 `rows` 逐单元格写入（避免逗号/分号转义问题），支持 `header_fill`/`header_color` 表头配色、`body_fill`/`body_color` 数据行配色与 `highlight_row` 高亮行；`col_widths` 编译层校验列数一致与画布宽度边界并同步 `width`。
- `connector`：带箭头连接线（`straight`/`elbow`/`curve`，默认 `tail_end: "triangle"`）；`from`/`to` 支持直接填写同页元素 `name`，编译层自动映射为精确位置路径并拒绝自引用（`from === to`）。
- `picture`：本地图片嵌入，传 `alt` 时自动执行两步设置写入替代文本。
- `diagram`：Mermaid 原生矢量流程图/时序图（默认 `render: "native"`，离线可编辑；`render: "image"` 支持 `theme` 与 `background`）。

## 关键不变量与边界

- **画幅与坐标**：标准 16:9 宽屏（`33.87cm × 19.05cm`），按 `elements` 数组顺序从底层到顶层绘制。
- **原子性与安全**：
  - `mode: "replace"` 先在同目录临时 `.pptx` 构建全部页面，整批通过后再留 `.bak` 并原子替换目标文件；失败时清理临时文件，原文件不受损。
  - `mode: "append"` 目标文件不存在时直接报错（不静默新建）；存在时读取当前总页数后直接对目标文件执行原子 `batch` 追加，失败时由 OfficeCLI 自动回滚；追加时若传入 `theme` 会忽略并在返回中明确提示。
  - `ppt_create` 拒绝指向已存在目录的 `path`（不静默拼成 `<目录名>.pptx`）。
  - 坐标/尺寸/线宽/行高/列宽与内边距（`margin` 允许 `0`）拦截非零无单位裸数字，防止被当作 EMU。
  - `ppt_edit.clone_slide` 将 `after`/`before` 换算为 0-based `index` 下推给 OfficeCLI，并在执行前校验总页数越界。
  - `ppt_edit.delete` 删除 `/slide[N]/...[@id=M]` 前检测本页是否存在 `stCxn`/`endCxn` 引用该 id 的连接线，若有则在返回明细中发出悬空警告。
  - `ppt_inspect` 在本地合并补充 `picture`/`table`/`connector` 部分越界检查（容差 `0.5cm`，跳过整块在外避免与 OfficeCLI 重复），统一排序后切片 `limit`（默认 30、上限 100、传 0 或负数按默认 30 处理）；校验未通过时精简长命名空间 URI 并输出可读摘要而非大段原始 JSON。
  - `ppt_merge_template` 拒绝 `records: []` 空数组；模板直接以 `{{key}}` 引用对象/数组且无点号/下标引用时，序列化为紧凑单行 JSON（保留 `{{user.name}}` 点号访问能力）。
  - 覆盖非工作区且非本对话创建的已有文件时触发确认弹窗并留 `.bak`。
  - `ppt_create` 与 `ppt_edit` 从 `officecli batch` 返回中提取 `WARNING:` 行（如未知或不受支持的 `props` 键），去重后统一在返回末尾的告警区块透传提示。
- **读取视图**：`ppt_read` 的 `annotated` 视图保留元素 `name`、表格行列/列宽与单元格路径范围、图表类型/标题/分类/系列摘要；`outline` 视图优先取 `isTitle=true`，缺失时排除纯数字/KPI 短数值后按标题区与字号回退；`annotated` / `outline` / `text` 三种模式的 `max_lines` 均统一按行数截断并给出中文提示（可调大 `max_lines` 或用 `start`/`end` 缩小页码范围）。
- **Canvas 预览**：统一走 `renderOfficePreviewHtml` 生成高保真 HTML（通过 `contentFromFile: true` 外化落盘），支持划选元素带回精准路径与改后高亮。
- **supportedModes**：`local` | `assistant`。

## 验证

- 单元测试：验证 `compilePptSlidesToBatch` / `compilePptElementToBatch` 对主题、渐变、转场、6 类元素、同页 `name` 连接线解析、表格逐格写入、图片两步 `alt` 与 `append` 页码偏移的编译正确性。
- 端到端集成测试（内置 OfficeCLI 可用时运行）：真实生成多风格多元素 `.pptx`、追加页面、原位修改背景与增补元素，并通过 `officecli validate` 断言 0 OpenXML 错误。
