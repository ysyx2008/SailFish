/**
 * Excel 技能工具定义
 */

import type { ToolDefinition, ToolDefinitionWithMeta } from '../../tools'
import { officecliRunTool } from '../officecli-run'

export const excelTools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'excel_read',
      description: `读取 Excel（.xlsx）或新版 WPS 表格（.et/.ett）数据（无状态，免打开会话）。

**读取模式**：
1. 不指定 sheet：返回工作簿概览（所有 Sheet 名称、行列数与合并区数量）并推送表格预览
2. 指定 sheet：返回该 Sheet 的数据（Markdown 表格格式，首列为 1-based Excel 行号）
3. 指定 sheet + range：返回指定单元格范围的数据

**大表处理**：默认最多显示 50 行 x 20 列，超出部分显示摘要；可通过 max_rows 调整（上限 500）。
**include_styles**：设为 true 时在非默认样式单元格后附加样式标注（如 \`文本[bg:#FF9900]\`）。
**建议**：修改已有表格前先用 range 读表头与目标行，再配合 \`excel_edit\` 的 \`expected_originals\` 锚定位置。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '表格文件路径（绝对路径或相对于当前目录），支持 .xlsx / .et / .ett'
          },
          sheet: {
            type: 'string',
            description: 'Sheet 名称（可选，不指定则返回概览）'
          },
          range: {
            type: 'string',
            description: '单元格范围（可选，如 "A1:D100"）'
          },
          max_rows: {
            type: 'number',
            description: '最大返回行数（默认 50，上限 500）'
          },
          include_styles: {
            type: 'boolean',
            description: '是否在输出中包含单元格样式信息（背景色、字体颜色、粗体等），默认 false'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_from_markdown',
      description: `从 Markdown 内容直接生成新的 Excel 文件（无状态快速建表）。

**输入方式**：
- 直接传入 markdown：适合动态生成表格内容后立刻转 Excel
- 传入 markdown_path：适合直接把本地 .md 文件里的表格转成 Excel，不必重新生成全文
- markdown 和 markdown_path 二选一，不能同时传

**Markdown 格式要求**：
- 使用标准 Markdown 表格语法
- 第一行为表头，自动加粗
- 多个表格用 \`## 标题\` 分隔，每个标题+表格成为一个 Sheet
- 没有标题的表格使用默认 Sheet 名

**示例**：
\`\`\`markdown
## 销售数据

| 月份 | 销售额 | 增长率 |
|------|--------|--------|
| 1月  | 10000  | 5%     |
| 2月  | 12000  | 20%    |

## 员工信息

| 姓名 | 部门 | 入职日期   |
|------|------|-----------|
| 张三 | 技术 | 2024-01-01 |
\`\`\`

**特性**：
- 自动调整列宽
- 表头加粗 + 底色 + 边框
- 数字自动识别（不会变成文本）
- 文件已存在时会覆盖。本场对话开始前就有的文件，程序会先留下一份原文件（原名加 .bak）；本场新建或已经留过的，不再多留`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '目标文件路径（默认 .xlsx，也可使用 .et/.ett），绝对路径或相对于当前目录'
          },
          markdown: {
            type: 'string',
            description: 'Markdown 内容（包含表格）'
          },
          markdown_path: {
            type: 'string',
            description: '本地 Markdown 文件路径（.md/.markdown/.txt 等文本文件），绝对路径或相对于当前目录'
          },
          sheet_name: {
            type: 'string',
            description: '当 Markdown 中只有一个表格且无标题时使用的 Sheet 名（默认 "Sheet1"）'
          },
          style: {
            type: 'string',
            description: '样式主题名称：simple（默认，蓝色表头）、business（商务蓝，交替行色）、dark（深色表头）、colorful（绿色，交替行色）、minimal（极简）、finance（深蓝财务风），或自定义样式名；传入不存在的样式名将报错'
          },
          column_types: {
            type: 'object',
            description: '可选：按表头列名或列字母强制指定列类型（"text" | "number" | "auto"），例如 {"工号": "text", "A": "text"}。默认 auto 会自动识别数字/百分比，并保留前导零与超 15 位长数字串为文本。',
            additionalProperties: { type: 'string', enum: ['text', 'number', 'auto'] }
          }
        },
        required: ['path']
      }
    },
    // 流式预卡片：与 word_from_markdown 同构，path 占位符兜底，markdown 字段累计字符数尾缀
    _meta: {
      streamDisplay: {
        titleKey: 'excel.generating_from_md',
        titleField: 'path',
        progressFields: ['markdown']
      }
    }
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'excel_edit',
      description: `直接编辑已有 Excel（.xlsx）或新版 WPS 表格（.et/.ett），完整保留原有透视表、图表、条件格式、数据验证与自定义主题，并自动路由插删行（同步偏移公式与合并单元格）和中文拼音排序。

特点与保障：
- 一步原子写入：无需 open/save/close；单次调用可顺序执行多条 operations 并刷新表格预览。
- 写前自动留 \`.bak\` 原件备份（本场新建的文件除外）。
- 支持 \`expected_originals\` 写前校验（如 \`{"Sheet1!A2": "序号"}\` 或搭配 \`expected_sheet\`），任一不匹配整次失败、零写入。
- 支持单元格写值/公式/样式、合并单元格（\`merge\`）、数据验证（\`data_validation\`）、自动筛选（\`auto_filter\`）、条件格式（\`conditional_format\`）、图表（\`add_chart\`）、数据透视表（\`add_pivottable\`）、迷你图（\`add_sparkline\`）、批注（\`add_comment\`）、结构化表（\`add_table\`）、超链接（\`set_hyperlink\`）、插行/删行（\`insert_rows\`/\`delete_rows\`）、排序（\`sort\`）、增删改 Sheet 以及 \`import_csv\`。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已有表格文件路径（.xlsx / .et / .ett）'
          },
          expected_originals: {
            type: 'object',
            description: '可选写前校验：目标单元格当前值必须与预期一致才执行写入，任一不匹配零写入。键支持 "Sheet1!A2" 或 "A2"（配合 expected_sheet / 首条操作 sheet），空单元格用 ""。'
          },
          expected_sheet: {
            type: 'string',
            description: '当 expected_originals 的键不带 Sheet 前缀时使用的默认 Sheet 名（可选）'
          },
          operations: {
            type: 'array',
            description: '按顺序执行的编辑操作列表（至少 1 项）',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: [
                    'set_cell',
                    'set_cells',
                    'merge',
                    'data_validation',
                    'auto_filter',
                    'conditional_format',
                    'add_chart',
                    'add_pivottable',
                    'add_sparkline',
                    'add_comment',
                    'add_table',
                    'set_hyperlink',
                    'insert_rows',
                    'delete_rows',
                    'sort',
                    'add_sheet',
                    'rename_sheet',
                    'delete_sheet',
                    'import_csv',
                    'delete'
                  ],
                  description: '操作类型'
                },
                sheet: { type: 'string', description: '目标 Sheet 名' },
                cell: { type: 'string', description: '单元格或区域坐标（如 "B2" 或 "A1:C3"，用于 set_cell / add_comment / set_hyperlink）' },
                range: { type: 'string', description: '目标区域（如 "A1:C1"、"B2:B100"，用于 merge / data_validation / auto_filter / conditional_format / add_table / sort）' },
                unmerge: { type: 'boolean', description: '是否取消合并（用于 merge，默认 false）' },
                value: { description: '单元格值（用于 set_cell；以 = 开头的字符串会按公式解析，保留字面量请设 type: "string"；超 15 位数字请传字符串）或条件格式阈值（用于 conditional_format）' },
                value2: { description: '条件格式第二阈值（用于 conditional_format 的 between/notBetween）' },
                formula: { type: 'string', description: '单元格公式（如 "SUM(B2:B10)"，用于 set_cell）、自定义验证公式（用于 data_validation）或条件格式公式（如 "=$B2>1000"，用于 conditional_format 的 rule_type: "formula"）' },
                type: { type: 'string', enum: ['string', 'number', 'boolean'], description: '强制数据类型（用于 set_cell，可选；布尔值会自动设为 boolean）' },
                dv_type: { type: 'string', enum: ['list', 'whole', 'decimal', 'textlength', 'custom'], description: '数据验证类型（用于 data_validation）' },
                values: { type: 'array', items: { type: 'string' }, description: '下拉选项列表（用于 data_validation 的 list 类型）或透视表值汇总字段列表（如 ["销售额:sum", "数量:count"]，用于 add_pivottable）' },
                min: { type: 'number', description: '最小值（用于 data_validation 的 whole/decimal/textlength）' },
                max: { type: 'number', description: '最大值（用于 data_validation 的 whole/decimal/textlength）' },
                prompt: { type: 'string', description: '输入提示文案（用于 data_validation）' },
                error_message: { type: 'string', description: '非法输入报错文案（用于 data_validation）' },
                rule_type: { type: 'string', description: '条件格式规则类型（如 cellIs / dataBar / colorScale / topN / bottom / bottomPercent / containsText / duplicateValues / formula，用于 conditional_format）' },
                operator: { type: 'string', description: '比较运算符（如 greaterThan / lessThan / between / equal，用于 conditional_format）' },
                fill: { type: 'string', description: '条件格式命中背景色（十六进制，如 "FFF2CC"，用于 conditional_format）' },
                bar_color: { type: 'string', description: '数据条颜色（十六进制，用于 conditional_format 的 dataBar）' },
                text: { type: 'string', description: '匹配文本（用于 conditional_format 的 containsText）或批注正文（用于 add_comment）' },
                rank: { type: 'number', description: '排名数量（用于 conditional_format 的 topN / bottom）' },
                percent: { type: 'boolean', description: '是否按百分比计算排名（用于 conditional_format）' },
                min_color: { type: 'string', description: '色阶最小值颜色（用于 conditional_format 的 colorScale）' },
                max_color: { type: 'string', description: '色阶最大值颜色（用于 conditional_format 的 colorScale）' },
                mid_color: { type: 'string', description: '色阶中间值颜色（用于 conditional_format 的 colorScale）' },
                chart_type: { type: 'string', description: '图表类型（如 column / bar / line / pie / area / scatter / doughnut，用于 add_chart）' },
                data_range: { type: 'string', description: '数据源区域（add_chart 仅接受单个连续区域，如 "Sheet1!A1:C6" 或 "A1:C6"，不支持逗号分隔多区域，且单列默认作为分类轴；add_sparkline 如 "B2:M2"）' },
                title: { type: 'string', description: '图表标题（用于 add_chart）' },
                anchor: { type: 'string', description: '图表放置位置（如 "E2:L18"，用于 add_chart）' },
                category_title: { type: 'string', description: '分类轴标题（用于 add_chart）' },
                value_title: { type: 'string', description: '数值轴标题（用于 add_chart）' },
                source: { type: 'string', description: '透视表数据源区域（如 "Sheet1!A1:E100"，用于 add_pivottable）' },
                position: { type: 'string', description: '透视表放置锚点单元格（如 "G2"，用于 add_pivottable，可选）' },
                style: { type: 'string', description: '透视表样式名（如 "PivotStyleMedium9"，用于 add_pivottable，可选）' },
                rows: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '透视表行维度字段名列表（如 ["地区", "品类"]，用于 add_pivottable）'
                },
                cols: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '透视表列维度字段名列表（用于 add_pivottable，可选）'
                },
                filters: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '透视表筛选维度字段名列表（用于 add_pivottable，可选）'
                },
                aggregate: { type: 'string', description: '透视表默认汇总方式（sum/avg/count/max/min 等，用于 add_pivottable，可选）' },
                layout: { type: 'string', enum: ['compact', 'outline', 'tabular'], description: '透视表布局样式（用于 add_pivottable，可选）' },
                grand_totals: { type: 'string', description: '透视表总计显示（both/rows/cols/none，用于 add_pivottable，可选）' },
                subtotals: { type: 'string', description: '透视表小计显示（top/bottom/off，用于 add_pivottable，可选）' },
                sort: { type: 'string', enum: ['asc', 'desc'], description: '透视表排序方向（用于 add_pivottable，可选）' },
                sparkline_type: { type: 'string', enum: ['line', 'column', 'winloss'], description: '迷你图类型（用于 add_sparkline）' },
                location: { type: 'string', description: '迷你图放置单元格（如 "N2"，用于 add_sparkline）' },
                negative_color: { type: 'string', description: '迷你图负值颜色（十六进制，用于 add_sparkline，可选）' },
                markers: { type: 'boolean', description: '折线迷你图是否显示数据点标记（用于 add_sparkline，可选）' },
                author: { type: 'string', description: '批注作者（用于 add_comment）' },
                header_row: { type: 'boolean', description: '结构化表是否包含表头行（用于 add_table）' },
                total_row: { type: 'boolean', description: '结构化表是否显示汇总行（用于 add_table）' },
                url: { type: 'string', description: '超链接地址（如 "https://..." 或 "#Sheet2!A1"，传 "none" 可移除，用于 set_hyperlink）' },
                tooltip: { type: 'string', description: '超链接悬停提示（用于 set_hyperlink）' },
                at: { type: 'number', description: '插行位置（1-based 行号，在该行之前插入，用于 insert_rows）' },
                count: { type: 'number', description: '插入行数（默认 1，用于 insert_rows）' },
                from: { type: 'number', description: '删除起始行号（1-based，含，用于 delete_rows）' },
                to: { type: 'number', description: '删除结束行号（1-based，含，用于 delete_rows）' },
                column: { type: 'string', description: '排序依据列字母（如 "A"、"B"，用于 sort）' },
                order: { type: 'string', enum: ['asc', 'desc'], description: '排序方向（默认 asc，中文按拼音排，用于 sort）' },
                has_header: { type: 'boolean', description: '排序范围首行是否为表头（默认 true，用于 sort）' },
                number_format: { type: 'string', description: '数字格式代码（如 "#,##0.00"、"0%"、"yyyy-mm-dd"）' },
                font: { type: 'string', description: '字体名称' },
                size: { type: 'number', description: '字号' },
                bold: { type: 'boolean', description: '加粗' },
                italic: { type: 'boolean', description: '斜体' },
                color: { type: 'string', description: '文字颜色（十六进制，如 "FF0000"）' },
                background: { type: 'string', description: '填充底色（十六进制，如 "F2F2F2"）' },
                align: { type: 'string', enum: ['left', 'center', 'right'], description: '水平对齐' },
                wrap_text: { type: 'boolean', description: '自动换行（用于 set_cell）' },
                cells: {
                  type: 'object',
                  description: '批量单元格键值映射（用于 set_cells），支持值、{"formula": "SUM(B2:B10)"} 或 {"text": "=原样文本"}'
                },
                name: { type: 'string', description: '新 Sheet 名称（用于 add_sheet）或结构化表名称（用于 add_table）' },
                new_name: { type: 'string', description: '重命名后的 Sheet 名称（用于 rename_sheet）' },
                csv_path: { type: 'string', description: '要导入的 CSV/TSV 文件路径（用于 import_csv）' },
                path: { type: 'string', description: '要删除的节点路径（如 "/Sheet1/row[5]"，用于 delete）' }
              },
              required: ['op']
            }
          }
        },
        required: ['path', 'operations']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_inspect',
      description: `对 Excel（.xlsx / .et / .ett）执行全面检查与深度数据分析（无需打开会话）。

一次覆盖：
1. **OpenXML 结构校验（validation）**：Schema 合规性与静态排版/结构问题
2. **公式报错检测（errors）**：检出 #DIV/0! / #VALUE! / #REF! / #NAME? / #N/A（对无缓存公式自动触发求值）
3. **公式与空值审计（formulas）**：公式数、硬编码数、空单元格数及常见公式模式
4. **列数据摘要（summary）**：各列数据类型、空值率、数值列 min/max/avg
5. **重复行与结构异常（duplicates / structure）**：重复行、中间空行、列数不一致`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '表格文件路径（.xlsx / .et / .ett）' },
          sheet: { type: 'string', description: '限定分析的 Sheet 名称（可选，默认分析全部 Sheet）' },
          checks: {
            type: 'array',
            items: { type: 'string', enum: ['validation', 'errors', 'formulas', 'summary', 'duplicates', 'structure'] },
            description: '可选：按需指定检查项（默认全部执行）'
          },
          type: { type: 'string', enum: ['format', 'content', 'structure'], description: 'OfficeCLI 静态问题过滤类型（可选）' },
          limit: { type: 'number', description: 'OfficeCLI 最多返回问题条数（默认 30）' }
        },
        required: ['path']
      }
    },
    _meta: {
      parallelizable: true,
    }
  } as ToolDefinitionWithMeta,
  // ========== 样式管理工具 ==========
  {
    type: 'function',
    function: {
      name: 'excel_create_style',
      description: `创建自定义 Excel 主题样式。创建的样式保存到知识库，后续 excel_from_markdown 可直接使用。

**创建方式**：
1. 直接指定 config JSON
2. base + config：基于已有样式修改部分属性

**config 属性**：
- header: { font, fontSize, bold, color(文字色), background(背景色), align, border:{style,color} }
- data: { font, fontSize, color, align, border:{style,color}, alternatingColors:[奇数行色, 偶数行色] }
- autoWidth: 自动调整列宽（默认 true）
- freezeHeader: 冻结表头行（默认 false）

**示例**（用户说"表头红底白字，数据行交替灰白"）：
config: { header: { background:"C00000", color:"FFFFFF", bold:true }, data: { alternatingColors:["FFFFFF","F2F2F2"] } }`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '样式名称，用于后续引用'
          },
          config: {
            type: 'object',
            description: '样式配置 JSON'
          },
          base: {
            type: 'string',
            description: '基础样式名称（预设或自定义），新样式会在此基础上覆盖 config 中指定的属性'
          },
          set_as_default: {
            type: 'boolean',
            description: '是否设为默认样式'
          }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_edit_style',
      description: `修改已有 Excel 样式的部分属性（增量更新）。

- 对预设样式：自动复制为自定义副本后修改
- 未指定的属性保持不变`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '要编辑的样式名称'
          },
          config: {
            type: 'object',
            description: '要修改的配置属性（增量合并）'
          },
          new_name: {
            type: 'string',
            description: '重命名样式（可选）'
          }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_delete_style',
      description: `删除自定义 Excel 样式。预设样式不能删除。`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '要删除的自定义样式名称'
          }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_list_styles',
      description: `列出所有可用的 Excel 主题样式，包括预设样式和用户自定义样式。`,
      parameters: {
        type: 'object',
        properties: {},
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_set_default_style',
      description: `设置默认 Excel 主题样式。后续 excel_from_markdown 如不指定样式，将使用此默认样式。`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '样式名称（预设或自定义）'
          }
        },
        required: ['name']
      }
    }
  },
  // ========== 模板填充工具 ==========
  {
    type: 'function',
    function: {
      name: 'excel_merge_template',
      description: `用 JSON 数据填充 Excel 模板（.xlsx）中的 {{占位符}}，输出新文件。

**何时用**：
- 你有一份**已存在**的 .xlsx 模板（含 {{占位符}}），需要按数据**填充**生成新报表
- 典型场景：财务月报、运营日报、批量发票、对账单等

**何时不用**：
- 从零创建新表格 → 用 excel_from_markdown
- 改单元格值/样式/公式/图表 → 用 excel_edit

**创建模板的方式**：用 excel_from_markdown 或 excel_edit 在单元格里写 {{占位符}} 即可。模板存到 \`{userData}/agent-workspace/templates/\` 便于复用。

**支持的占位符语法**：
- {{key}} 单元格简单替换
- {{user.name}} 嵌套字段
- {{items[0].amount}} 数组索引
- {{#each rows}}...{{/each}} 行循环（必须在同一行的不同单元格中标记）
- {{this}} / {{.}} 循环内当前项
- {{@index}} / {{@index1}} 循环内序号

**行循环规则**（v1 仅支持单行模板）：
- 在某行 A 列写 \`{{#each rows}}\`，同一行最末列写 \`{{/each}}\`
- 该行作为模板，会被复制成 N 行（N = 数组长度）
- 单元格样式（背景/字体/边框/数字格式）完整保留
- 公式中的相对行引用自动按行偏移：\`=A2*B2\` 复制到下一行变 \`=A3*B3\`，绝对引用 \`=$A$1\` 不变

**v1 限制**：模板行内不可有合并单元格、不支持嵌套循环、不支持 each 跨多行模板、不调整图表数据源。

**示例**：
excel_merge_template({
  template: "/templates/月报.xlsx",
  output: "/output/月报-2026-04.xlsx",
  data: {
    month: "2026-04",
    rows: [
      { name: "服务A", revenue: 12000, cost: 8000 },
      { name: "服务B", revenue: 15000, cost: 9500 }
    ]
  }
})`,
      parameters: {
        type: 'object',
        properties: {
          template: {
            type: 'string',
            description: '模板表格路径（.xlsx 或新版 WPS 表格），绝对路径或相对当前目录'
          },
          output: {
            type: 'string',
            description: '单份输出 .xlsx 文件路径（单份模式必填，不能与 template 相同）'
          },
          data: {
            type: 'object',
            description: '单份 JSON 数据对象，字段名对应模板中的 {{占位符}}（单份模式必填）'
          },
          output_pattern: {
            type: 'string',
            description: '批量输出路径模板，支持 {{字段}} 与 {{@index1}}（批量模式必填，如 "output/报价单-{{customer}}.xlsx"）'
          },
          records: {
            type: 'array',
            items: { type: 'object' },
            description: '批量 JSON 数据对象数组（批量模式必填，每条生成一份表格成品）'
          },
          sheet: {
            type: 'string',
            description: '可选：限定只处理某个 sheet，不指定则处理所有 sheet'
          },
          on_missing: {
            type: 'string',
            enum: ['error', 'keep', 'empty'],
            description: '缺失字段处理策略：error=报错(默认) / keep=保留原占位符 / empty=填空字符串'
          }
        },
        required: ['template']
      }
    }
  },
  officecliRunTool
]

