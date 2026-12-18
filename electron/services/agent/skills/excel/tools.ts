/**
 * Excel 技能工具定义
 */

import type { ToolDefinition, ToolDefinitionWithMeta } from '../../tools'

export const excelTools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'excel_open',
      description: `打开 Excel 或 WPS 表格，建立会话。后续的读取和修改操作都在此会话中进行。

**注意**：
- 支持 .xlsx 以及新版 WPS 表格（.et/.ett）
- 同一文件不能重复打开
- 打开后请及时操作，5 分钟无操作会自动关闭（未保存的修改会丢失）
- 完成后请调用 excel_save 保存，然后 excel_close 关闭`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件路径（绝对路径或相对于当前目录），支持 .xlsx / .et / .ett'
          },
          create_if_not_exists: {
            type: 'boolean',
            description: '如果文件不存在，是否创建新文件（默认 false）'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_read',
      description: `读取已打开的 Excel 文件数据。

**读取模式**：
1. 不指定 sheet：返回工作簿概览（所有 Sheet 的名称和数据量）
2. 指定 sheet：返回该 Sheet 的数据（Markdown 表格格式）
3. 指定 sheet + range：返回指定单元格范围的数据

**大表处理**：默认最多显示 50 行 x 20 列，超出部分显示摘要。可通过 max_rows 参数调整（上限 500）。
**行号**：输出表格首列为 Excel 行号（1-based），填数据时请以此为准，勿假设「输出第 1 行 = 工作表第 1 行」。
**include_styles**：设为 true 时，在有非默认样式的单元格值后附加样式标注（如 \`文本[bg:#FF9900]\`），用于检查/复刻现有格式。
**建议**：先不指定 sheet 获取概览，再根据数据量决定读取策略。填表前用 range 读表头区，excel_modify 时用 expected_originals 锚定行号。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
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
      name: 'excel_save',
      description: `保存已打开的 Excel 文件的修改。保存后会话仍然保持，可以继续操作。

覆盖本场对话开始前已存在的文件时，程序会在旁边留下一份原文件（原名加 .bak）。本场新建的不留。同一场里再次保存不会再留。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_close',
      description: `关闭已打开的 Excel 文件。

**注意**：
- 如果有未保存的修改，会提示是否丢弃
- 关闭后如需再次操作，需要重新 excel_open`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          discard_changes: {
            type: 'boolean',
            description: '是否丢弃未保存的修改（默认 false，有未保存修改时会报错）'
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
      description: `从 Markdown 内容直接生成 Excel 文件（快速模式，无需 open/modify/save 流程）。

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
      name: 'excel_modify',
      description: `修改已打开的 Excel 文件。修改后需要调用 excel_save 保存。

**支持的操作**：
1. 修改单元格：使用 cells 参数
2. 添加新 Sheet：使用 add_sheet 参数
3. 删除 Sheet：使用 delete_sheet 参数

**cells 值格式**：
- 普通值：\`{"A1": "文本", "B1": 123}\`
- 公式：\`{"A1": {"formula": "SUM(B1:B10)"}}\`（注意：formula 值不要加等号）
- 强制文本：\`{"A1": {"text": "=这不是公式"}}\`

**styles 单元格样式**（可选，与 cells 同时使用或单独使用）：
- 格式：\`{"A1": {"bold": true, "background": "FFFF00"}, "B1:D1": {"align": "center"}}\`
- 支持范围：\`"A1:C3"\` 对范围内所有单元格应用同一样式
- 可用属性：font(字体名), fontSize, bold, italic, underline, color(十六进制), background(十六进制), align(left/center/right), verticalAlign(top/middle/bottom), wrapText, numberFormat(如"#,##0.00"), border("thin"/"medium"/"thick"/"none"/"all"或{style,color})

**写前校验（推荐）**：传入 expected_originals，工具会先核对目标区域当前值是否匹配，任一不符则**整次不写入**。用于确认标题行/数据行位置，避免写错行。

示例：填第 3 行前确认表头与空行
\`expected_originals: {"A2": "序号", "A3": ""}\` + \`cells: {"A3": 1, "B3": "某公司"}\`

**注意**：修改只在内存中生效，需要 excel_save 才能写入文件。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          sheet: {
            type: 'string',
            description: 'Sheet 名称（修改单元格时必填）'
          },
          cells: {
            type: 'object',
            description: '要修改的单元格，格式：{"A1": "值1", "B2": 123}'
          },
          expected_originals: {
            type: 'object',
            description: '写前校验：单元格当前值必须与预期一致才执行写入。格式：{"A2": "序号", "A3": ""}。空单元格用 "" 表示。与 cells 配合使用，任一不匹配则整次操作失败、零写入。'
          },
          styles: {
            type: 'object',
            description: `要设置的单元格样式，格式：{"A1": {样式}, "B1:D1": {样式}}

**样式属性**：
- font: 字体名称（如"微软雅黑"、"Arial"）
- fontSize: 字号
- bold/italic/underline: 布尔值
- color: 文字颜色（十六进制如"FF0000"）
- background: 背景色（十六进制如"F2F2F2"）
- align: 水平对齐（left/center/right）
- verticalAlign: 垂直对齐（top/middle/bottom）
- wrapText: 自动换行
- numberFormat: 数字格式（如"#,##0.00"、"0%"、"yyyy-mm-dd"）
- border: 边框（"thin"/"medium"/"thick"/"none"/"all"，或 {style, color}）

**范围语法**：单元格 "A1"、矩形区域 "A1:D10"、整列 "A:A"、整行 "1:1"`
          },
          add_sheet: {
            type: 'string',
            description: '要添加的新 Sheet 名称'
          },
          delete_sheet: {
            type: 'string',
            description: '要删除的 Sheet 名称'
          },
          merge_cells: {
            type: 'string',
            description: '合并单元格范围（如 "A1:C1"）。合并后左上角单元格的值保留。'
          },
          unmerge_cells: {
            type: 'string',
            description: '取消合并单元格范围（如 "A1:C1"）'
          },
          insert_rows: {
            type: 'object',
            description: '插入空行。格式：{"at": 行号, "count": 行数}。在指定行号位置之前插入，现有行下移。',
            properties: {
              at: { type: 'number', description: '插入位置（行号，1-based）' },
              count: { type: 'number', description: '插入行数（默认 1）' }
            },
            required: ['at']
          },
          insert_columns: {
            type: 'object',
            description: '插入空列。格式：{"at": "B", "count": 2}。在指定列字母位置之前插入，现有列右移。',
            properties: {
              at: { type: 'string', description: '插入位置（列字母，如 "B"）' },
              count: { type: 'number', description: '插入列数（默认 1）' }
            },
            required: ['at']
          },
          delete_rows: {
            type: 'object',
            description: '删除行。格式：{"from": 起始行号, "to": 结束行号}。删除 from 到 to（含）之间的所有行。',
            properties: {
              from: { type: 'number', description: '起始行号（1-based）' },
              to: { type: 'number', description: '结束行号（1-based，含）' }
            },
            required: ['from', 'to']
          },
          delete_columns: {
            type: 'object',
            description: '删除列。格式：{"from": "B", "to": "D"}。删除 from 到 to（含）之间的所有列，右侧列左移。',
            properties: {
              from: { type: 'string', description: '起始列字母（如 "B"）' },
              to: { type: 'string', description: '结束列字母（如 "D"，含）' }
            },
            required: ['from', 'to']
          },
          sort: {
            type: 'object',
            description: `对指定范围的数据按某列排序。
格式：{"range": "A1:D100", "column": "B", "order": "asc"}
- range：排序的数据范围（含表头则会自动跳过第一行）
- column：排序依据的列字母
- order：asc 升序 / desc 降序（默认 asc）
- has_header：范围的第一行是否为表头（默认 true，表头行不参与排序）`,
            properties: {
              range: { type: 'string', description: '排序范围（如 "A1:D100"）' },
              column: { type: 'string', description: '排序列字母（如 "B"）' },
              order: { type: 'string', description: 'asc 升序 / desc 降序' },
              has_header: { type: 'boolean', description: '第一行是否为表头（默认 true）' }
            },
            required: ['range', 'column']
          },
          auto_filter: {
            type: 'string',
            description: '设置自动筛选。传入范围如 "A1:F1"，Excel 打开后可在表头使用下拉筛选。传 "remove" 则移除已有筛选。'
          },
          data_validation: {
            type: 'object',
            description: `为单元格设置数据验证规则（下拉列表、数值范围等）。
格式：{"cells": "B2:B100", "type": "list", "values": ["进行中","已完成","已取消"]}

**type 类型**：
- list：下拉列表，values 为选项数组
- number：数值范围，min/max 指定上下限
- decimal：小数范围
- textLength：文本长度限制
- custom：自定义公式，formula 指定验证公式`,
            properties: {
              cells: { type: 'string', description: '应用验证的单元格范围' },
              type: { type: 'string', description: '验证类型：list / number / decimal / textLength / custom' },
              values: { type: 'array', items: { type: 'string' }, description: '下拉列表选项（type=list 时必填）' },
              min: { type: 'number', description: '最小值（type=number/decimal/textLength 时）' },
              max: { type: 'number', description: '最大值' },
              formula: { type: 'string', description: '自定义验证公式（type=custom 时）' },
              prompt: { type: 'string', description: '输入提示信息' },
              error_message: { type: 'string', description: '验证失败时的错误消息' }
            },
            required: ['cells', 'type']
          },
          conditional_format: {
            type: 'object',
            description: `为单元格范围添加条件格式规则。

**规则类型**：
- highlight：高亮满足条件的单元格
  operator: greaterThan / lessThan / between / equal / notEqual / containsText
  value: 比较值（between 时用 [min, max]）
- colorScale：双色/三色渐变（自动按数值范围着色）
- dataBar：数据条（在单元格内显示填充条）
- duplicates：高亮重复值
- topN：高亮前 N 名 / 后 N 名

**示例**：{"range":"B2:B100","type":"highlight","operator":"lessThan","value":0,"style":{"color":"FF0000","bold":true}}`,
            properties: {
              range: { type: 'string', description: '应用条件格式的范围' },
              type: { type: 'string', description: '规则类型：highlight / colorScale / dataBar / duplicates / topN' },
              operator: { type: 'string', description: 'highlight 的比较运算符' },
              value: { description: '比较值' },
              style: { type: 'object', description: '匹配时的样式 {background, color, bold, italic}' },
              priority: { type: 'number', description: '规则优先级（数字越小优先级越高）' }
            },
            required: ['range', 'type']
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'excel_edit',
      description: `基于内置 OfficeCLI 对已有 Excel（.xlsx）或新版 WPS 表格（.et/.ett）执行保结构原位精确编辑，不经全量重写，完整保留原工作簿中的透视表、图表、条件格式、数据验证与自定义主题。

特点与后果：
- 无状态原子写入：无需先 excel_open / excel_save / excel_close；单次调用执行多条 operations 并刷新表格预览。
- 写入前自动在旁边留下一份「原名.bak」原件（本场新建的文件除外）。
- 支持单个或批量单元格写值/公式、合并单元格（\`merge\`）、数据验证（\`data_validation\`）、自动筛选（\`auto_filter\`）、条件格式（\`conditional_format\`）、增删改 Sheet、以及通过 \`import_csv\` 将 CSV/TSV 直接导入指定 Sheet。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已有表格文件路径（.xlsx / .et / .ett）'
          },
          operations: {
            type: 'array',
            description: '按顺序执行的原位编辑操作列表（至少 1 项）',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['set_cell', 'set_cells', 'merge', 'data_validation', 'auto_filter', 'conditional_format', 'add_sheet', 'rename_sheet', 'delete_sheet', 'import_csv', 'delete'],
                  description: '操作类型'
                },
                sheet: { type: 'string', description: '目标 Sheet 名（用于 set_cell / set_cells / merge / data_validation / auto_filter / conditional_format / rename_sheet / delete_sheet / import_csv）' },
                cell: { type: 'string', description: '单元格或区域坐标（如 "B2" 或 "A1:C3"，用于 set_cell）' },
                range: { type: 'string', description: '目标区域（如 "A1:C1"、"B2:B100"，用于 merge / data_validation / auto_filter / conditional_format）' },
                unmerge: { type: 'boolean', description: '是否取消合并（用于 merge，默认 false）' },
                value: { description: '单元格值（用于 set_cell）或条件格式阈值（用于 conditional_format）' },
                value2: { description: '条件格式第二阈值（用于 conditional_format 的 between/notBetween）' },
                formula: { type: 'string', description: '单元格公式（如 "SUM(B2:B10)"，用于 set_cell）或自定义验证公式（用于 data_validation）' },
                type: { type: 'string', enum: ['string', 'number'], description: '强制数据类型（用于 set_cell，可选）' },
                dv_type: { type: 'string', enum: ['list', 'whole', 'decimal', 'textlength', 'custom'], description: '数据验证类型（用于 data_validation）' },
                values: { type: 'array', items: { type: 'string' }, description: '下拉选项列表（用于 data_validation 的 list 类型）' },
                min: { type: 'number', description: '最小值（用于 data_validation 的 whole/decimal/textlength）' },
                max: { type: 'number', description: '最大值（用于 data_validation 的 whole/decimal/textlength）' },
                prompt: { type: 'string', description: '输入提示文案（用于 data_validation）' },
                error_message: { type: 'string', description: '非法输入报错文案（用于 data_validation）' },
                rule_type: { type: 'string', description: '条件格式规则类型（如 cellIs / dataBar / colorScale / topN / bottomN / containsText / duplicateValues / formula，用于 conditional_format）' },
                operator: { type: 'string', description: '比较运算符（如 greaterThan / lessThan / between / equal，用于 conditional_format）' },
                fill: { type: 'string', description: '条件格式命中背景色（十六进制，如 "FFF2CC"，用于 conditional_format）' },
                bar_color: { type: 'string', description: '数据条颜色（十六进制，用于 conditional_format 的 dataBar）' },
                text: { type: 'string', description: '匹配文本（用于 conditional_format 的 containsText 等）' },
                rank: { type: 'number', description: '排名数量（用于 conditional_format 的 topN / bottomN）' },
                percent: { type: 'boolean', description: '是否按百分比计算排名（用于 conditional_format）' },
                min_color: { type: 'string', description: '色阶最小值颜色（用于 conditional_format 的 colorScale）' },
                max_color: { type: 'string', description: '色阶最大值颜色（用于 conditional_format 的 colorScale）' },
                mid_color: { type: 'string', description: '色阶中间值颜色（用于 conditional_format 的 colorScale）' },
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
                name: { type: 'string', description: '新 Sheet 名称（用于 add_sheet）' },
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
      description: `对 Excel（.xlsx / .et / .ett）执行静态体检与 OpenXML 结构校验（无需先 excel_open）。

检出问题包括公式求值报错（#DIV/0! / #REF! / #NAME? / #VALUE! / #N/A）、数值溢出与工作簿结构异常，并给出具体 Sheet!单元格 定位。`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '表格文件路径（.xlsx / .et / .ett）' },
          type: { type: 'string', enum: ['format', 'content', 'structure'], description: '问题类型过滤（可选）' },
          limit: { type: 'number', description: '最多返回问题条数（默认 30）' }
        },
        required: ['path']
      }
    },
    _meta: {
      parallelizable: true,
    }
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'excel_analyze',
      description: `分析已打开的 Excel 工作簿，发现问题并生成统计摘要。适用于模型审计、数据质量检查、错误排查。

**分析项目**：
1. **错误检测**：找出所有含错误值的单元格（#REF!、#VALUE!、#NAME?、#DIV/0!、#NULL!、#N/A）
2. **公式审计**：公式数量、硬编码数量、公式占比；标记可能需要公式但用了硬编码的位置
3. **数据摘要**：各列数据类型分布、空值率、数值列的统计信息（最小值/最大值/平均值）
4. **重复检测**：标记完全重复的行
5. **结构问题**：空行、空列、不规则行（列数不一致）

**典型使用场景**：
- "检查这个模型有没有公式错误"
- "审计这个财务表的数据质量"
- "找出所有错误单元格"`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          sheet: {
            type: 'string',
            description: 'Sheet 名称（可选，不指定则分析所有 Sheet）'
          },
          checks: {
            type: 'array',
            items: { type: 'string' },
            description: '要执行的检查项（可选，默认全部）：errors、formulas、summary、duplicates、structure'
          }
        },
        required: ['path']
      }
    }
  },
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
- 改单元格值/样式 → 用 excel_modify

**创建模板的方式**：用 excel_from_markdown 或 excel_modify 在单元格里写 {{占位符}} 即可。模板存到 \`{userData}/agent-workspace/templates/\` 便于复用。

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
  }
]

