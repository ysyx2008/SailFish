# Excel 技能结合 OfficeCLI 整体重构设计方案

状态：已完成
日期：2026-12-18
分支：`feat/word-officecli`（目标分支：`develop`）

## 1. 背景与目标

目前 SailFish 的 Office 三件套中，PPT 已彻底围绕 `officecli` 采用无状态极简设计（5 个工具），而 Excel 仍处于「旧 ExcelJS 会话工具（`open/read/modify/analyze/save/close`）+ 新 OfficeCLI 工具（`edit/inspect`）」并存的割裂状态：

1. **模型容易选错路**：写单元格、合并、筛选、条件格式、数据验证在 `excel_modify` 与 `excel_edit` 中高度重叠，前者需要 4 步且会全量重写破坏图表/透视表，后者一步保结构完成。
2. **工具割裂**：`excel_inspect` 免打开文件，`excel_analyze` 必须先 `excel_open`；未保存会话还会阻塞 `excel_edit`。
3. **能力未释放**：`officecli` 原生支持的图表（`chart`）、批注（`comment`）、结构化表（`table`）、超链接（`hyperlink`）等 ExcelJS 难以胜任的能力尚未暴露。

**设计目标**：将 Excel 核心业务工具彻底无状态化（从 15 个收敛到 10 个，主力仅 5 个），对模型屏蔽底层引擎差异；底层按强项自动路由——绝大多数写入走 `officecli batch` 保结构且自带公式求值，`officecli` 尚有缺口的插删行（带公式/合并区同步）和中文拼音排序由内置精确处理器自动衔接。

## 2. 工具清单与对外契约变化

### 下线的旧工具（5 个）
- `excel_open`
- `excel_modify`
- `excel_save`
- `excel_close`
- `excel_analyze`

> 兼容说明：前端 `src/i18n/locales/*/ai.ts`、`src/utils/process-fold.ts` 与 `artifact-disk-sync.ts` 中对旧工具名的展示映射保留，以确保历史对话记录正常显示。

### 保留与升级的主力工具（5 个 + 5 个样式管理）

1. **`excel_read`（无状态，免 open）**
   - 直接读取磁盘上的 `.xlsx / .et / .ett`。
   - 不传 `sheet`：返回工作簿概览（各 Sheet 名称、行列数、表头预览、合并区数量，以及图表/透视表存在情况提示）。
   - 传 `sheet`（可选 `range`）：返回带 1-based Excel 行号与 A/B/C 列字母的 Markdown 表格。
   - 自动推送或刷新右侧表格预览（`renderer: 'spreadsheet'`，`contentFromFile: true`）。

2. **`excel_edit`（无状态统一编辑主力）**
   - 安全保障：
     - 保留 `.bak` 自动备份（本场新建除外）与风险策略判定；
     - 新增可选顶层参数 `expected_originals`（支持 `{ "A2": "序号" }` 配合 `expected_sheet` 或 `{ "Sheet1!A2": "序号" }`），在任何写入副作用之前校验，任一不匹配整次调用失败、零写入；
     - 执行后自动刷新右侧表格预览。
   - 底层路由策略（按 `operations` 顺序执行，连续 `officecli` 操作合并为一次 `batch`）：
     - **走 `officecli batch`**：
       - `set_cell` / `set_cells`（值、公式、文本、数字格式、字体、颜色、底色、对齐、自动换行）
       - `merge`（合并 / 取消合并）
       - `data_validation`（下拉列表、数值、文本长度、自定义公式）
       - `auto_filter`（自动筛选）
       - `conditional_format`（条件格式：高亮、数据条、色阶、TopN、文本、公式等）
       - `add_chart`（新增图表：柱状、折线、饼图等，指定数据区与锚点位置）
       - `add_comment`（添加单元格批注）
       - `add_table`（创建结构化 Table）
       - `set_hyperlink`（设置或移除单元格超链接）
       - `add_sheet` / `rename_sheet` / `delete_sheet` / `import_csv` / `delete`
     - **走内置精确处理器**（`officecli 1.0.72` 实测不支持或有缺口）：
       - `insert_rows`（在指定行前插入 N 行，同步偏移同表公式引用并保留/平移合并单元格）
       - `delete_rows`（删除指定行区间，同步收缩/重算公式引用并保留/平移合并单元格）
       - `sort`（按列升序/降序，支持 `zh-CN` 中文拼音序与数值准确排序）

3. **`excel_inspect`（合并原 `excel_inspect` + `excel_analyze`，免 open）**
   - 一次调用覆盖：
     - `structure` / `validation`：OpenXML 结构校验、空行/不规则行检测
     - `errors`：公式求值报错（`#DIV/0! / #VALUE! / #REF! / #NAME? / #N/A`，对无缓存公式自动触发 `officecli` 求值）
     - `formulas`：公式统计、硬编码占比、空单元格数（与空值率口径一致）
     - `summary`：各列数据类型、空值率、数值列 min/max/avg
     - `duplicates`：重复行检测
   - 支持 `sheet`（限定单个 Sheet）和 `checks`（按需选择检查项，默认全选）参数。

4. **`excel_from_markdown`**：保持现状（含前导零/长数字保护、百分比数值化、`<br>` 换行、`column_types`、未知样式名报错）。
5. **`excel_merge_template`**：保持现状（单份/批量模板填充、无循环走 `officecli merge`、带 `{{#each}}` 走展开器）。
6. **样式管理工具（5 个）**：`excel_create_style` / `excel_edit_style` / `excel_delete_style` / `excel_list_styles` / `excel_set_default_style` 保持不变。

## 3. 风险与取舍

- **取消内存未保存草稿（`discard_changes`）**：改为无状态原子写入 + `.bak` 自动备份；用户如需回退整份文件，旁边的 `.bak` 保留了本场动手前的原件。
- **混合操作文件锁/顺序一致性**：`excel_edit` 中如果混排了 `officecli` 操作与 `insert_rows / delete_rows / sort`，严格按顺序先 flush 前序 `officecli batch`，再由内置处理器读写同一磁盘文件，再继续后续 `officecli batch`，保证最终状态与操作顺序严格一致。

## 4. 分批实施与验收计划

- **Batch 1**：无状态化 `excel_read` + 合并 `excel_analyze` 能力进入 `excel_inspect`，补齐单测。
- **Batch 2**：全面升级 `excel_edit`（合入 `expected_originals`、`insert_rows / delete_rows / sort` 自动路由、`add_chart / add_comment / add_table / set_hyperlink`），补齐单测与 `officecli validate` 校验。
- **Batch 3**：下线旧的 5 个会话工具并清理 `session.ts` 等死代码，更新 `tools.ts`、`index.ts`、`SPEC.md`、`artifact-disk-sync.ts`，跑全量单测与类型检查。
