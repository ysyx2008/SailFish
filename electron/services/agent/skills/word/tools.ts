/**
 * Word 技能工具定义
 */

import type { ToolDefinition, ToolDefinitionWithMeta } from '../../tools'
import { officecliRunTool } from '../officecli-run'

export const wordTools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'word_create',
      description: `创建一个新的 Word 文档并打开会话。

**注意**：
- 文件路径应以 .docx 结尾；若用户给的是 .wps/.wpt，保持原后缀
- 创建后文档处于打开状态，可以添加内容
- 完成后请调用 word_save 保存，然后 word_close 关闭`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件路径（绝对路径或相对于当前目录），默认 .docx；也可使用 .wps/.wpt'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_open',
      description: `打开已存在的 Word 或 WPS 文字文档，建立会话。后续的读取和修改操作都在此会话中进行。

**注意**：
- 支持 .docx 以及新版 WPS 文字（.wps/.wpt）
- 同一文件不能重复打开
- 打开后请及时操作，5 分钟无操作会自动关闭
- 完成后请调用 word_save 保存（如有修改），然后 word_close 关闭`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件路径（绝对路径或相对于当前目录）'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_read',
      description: `读取 Word 文档内容（支持 .docx 和新版 WPS 文字 .wps/.wpt，无需先 word_open）。

默认返回带 DOM 路径（如 \`/body/p[2]\`、\`/body/p[@paraId=...]\`、\`/body/tbl[1]/tr[2]/tc[1]\`）与格式标记的结构化视图，并附带表格内容、页眉/页脚、批注与修订摘要，可直接作为 \`word_edit\` 的定位依据。长文档可先用 \`mode: "outline"\` 看目录结构，再用 \`start\` / \`end\` 分段精读。
如果文件正处于 \`word_open\` 会话中，则读取该会话内存中的内容。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件路径（绝对路径或相对于当前目录），无需先打开'
          },
          mode: {
            type: 'string',
            enum: ['annotated', 'outline', 'text'],
            description: '读取视图模式：annotated（默认，带 DOM 路径与段内格式标记）、outline（概览、页眉页脚与标题大纲）、text（带路径的纯文本）'
          },
          start: {
            type: 'number',
            description: '起始段落/行号（从 1 开始，可选，用于长文档分段读取）'
          },
          end: {
            type: 'number',
            description: '结束段落/行号（可选，配合 start 使用）'
          },
          max_lines: {
            type: 'number',
            description: '最大返回行数（可选）'
          },
          table_limit: {
            type: 'number',
            description: '每张表格最大返回行数（可选，0 表示省略表格明细）。传了 start/end/max_lines 且未指定本参数时，默认省略表格明细仅返回表格数量'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_edit',
      description: `直接修改已有的 Word 文档（支持 .docx 和新版 WPS 文字 .wps/.wpt），未触及的段落、样式、页眉页脚、表格边框、图片、批注与版式原样保留。

特点与生命周期：
- 无状态原子写入：不需要先 word_open，也不需要 word_save / word_close；单次调用可传入多条 operations 一次完成并刷新预览。
- 写入前自动备份：若文件在本场对话开始前已存在，程序会先在旁边留下一份「原名.bak」原件。
- 路径定位来自 word_read 返回的 DOM 路径（如 \`/body/p[2]\`、\`/body/p[@paraId=...]\`、\`/body/tbl[1]/tr[2]/tc[1]\`）。
- 支持原生修订模式：传 \`track_changes: true\` 时，替换、格式修改、插入段落（\`insert_paragraph\`）和删除段落（\`delete\`）会生成 Word 原生修订标记（w:del / w:ins），用户可在 Word 或内置审阅条中逐条接受或拒绝；修订模式下删除仅支持段落路径（如 \`/body/p[N]\`、\`/body/tbl[1]/tr[1]/tc[1]/p[1]\` 或 \`/body/p[@paraId=...]\`），非段落节点会报错。
- 插入段落/表格行时传 \`clone_from\` / \`clone_row\` 可继承原文档字体、缩进、编号与表格边框。

适用场景：修改已有文档（尤其是外部合同、公文、模板、复杂表格、需要保留原格式或带修订批注的精修）。从零生成整篇文档、重新套用新排版样式或嵌入图片时使用 word_from_markdown。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已有文档的文件路径（.docx / .wps / .wpt，绝对路径或相对于当前目录）'
          },
          track_changes: {
            type: 'boolean',
            description: '是否默认以 Word 原生修订模式（Track Changes）记录本次修改（默认 false）'
          },
          author: {
            type: 'string',
            description: '修订或批注作者名（默认「旗鱼」）'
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
                    'replace',
                    'set_paragraph',
                    'set_run',
                    'insert_paragraph',
                    'delete',
                    'set_cell',
                    'insert_table_row',
                    'add_comment',
                    'review_revision',
                    'add_diagram'
                  ],
                  description: '操作类型'
                },
                target: {
                  type: 'string',
                  description: 'replace 的作用域路径（默认 /body，可缩小到 /body/p[2]、/body/tbl[1]、/header、/footer），或 review_revision 的目标（如 /revision、/revision[@id=42]、/revision[@author=旗鱼]）'
                },
                path: {
                  type: 'string',
                  description: '目标节点 DOM 路径（用于 set_paragraph / set_run / delete / set_cell / add_comment）'
                },
                find: {
                  type: 'string',
                  description: 'replace 要查找的文本或正则'
                },
                replace: {
                  type: 'string',
                  description: 'replace 的替换文本（留空字符串表示删除匹配内容）'
                },
                regex: {
                  type: 'boolean',
                  description: 'replace 的 find 是否按正则表达式匹配（默认 false）'
                },
                text: {
                  type: 'string',
                  description: '新文本内容（用于 set_paragraph / set_run / insert_paragraph / set_cell / add_comment）'
                },
                parent: {
                  type: 'string',
                  description: 'insert_paragraph 的父容器路径（默认 /body）'
                },
                clone_from: {
                  type: 'string',
                  description: 'insert_paragraph 要克隆样式的已有段落路径（如 /body/p[3]），新段落会继承其字体、缩进、编号与行距'
                },
                after: {
                  type: 'string',
                  description: 'insert_paragraph 插入到该节点之后（如 /body/p[3] 或 /body/p[@paraId=...]）'
                },
                before: {
                  type: 'string',
                  description: 'insert_paragraph 插入到该节点之前'
                },
                index: {
                  type: 'number',
                  description: 'insert_paragraph 的 0-based 插入位置（可选）'
                },
                table: {
                  type: 'string',
                  description: 'set_cell 或 insert_table_row 的表格路径（如 /body/tbl[1]）或 1-based 序号（如 "1"）'
                },
                row: {
                  type: 'number',
                  description: 'set_cell 的 1-based 行号（未传 path 时使用）'
                },
                col: {
                  type: 'number',
                  description: 'set_cell 的 1-based 列号（未传 path 时使用）'
                },
                clone_row: {
                  type: 'string',
                  description: 'insert_table_row 克隆哪一行的样式（如 /body/tbl[1]/tr[2] 或 "2"，默认取 after_row/before_row 或第 2 行）'
                },
                after_row: {
                  type: 'string',
                  description: 'insert_table_row 插入到该行之后（如 /body/tbl[1]/tr[2] 或 "2"）'
                },
                before_row: {
                  type: 'string',
                  description: 'insert_table_row 插入到该行之前'
                },
                cells: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'insert_table_row 新行各单元格的文本数组（从第 1 列起）'
                },
                action: {
                  type: 'string',
                  enum: ['accept', 'reject'],
                  description: 'review_revision 的动作：accept（接受）或 reject（拒绝）'
                },
                style: { type: 'string', description: '段落样式名或 styleId（如 Heading1、Normal）' },
                align: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: '对齐方式' },
                bold: { type: 'boolean', description: '加粗' },
                italic: { type: 'boolean', description: '斜体' },
                underline: { type: 'boolean', description: '下划线' },
                strike: { type: 'boolean', description: '删除线' },
                font: { type: 'string', description: '字体名（如 仿宋、黑体、Times New Roman）' },
                size: { type: 'number', description: '字号（磅）' },
                color: { type: 'string', description: '文字颜色（如 #C00000 或 red）' },
                highlight: { type: 'string', description: '高亮底色（如 yellow、cyan）' },
                line_spacing: { type: 'string', description: '行距（如 1.5x 或 28pt）' },
                shading: { type: 'string', description: '单元格底纹颜色（十六进制，如 F2F2F2）' },
                track_changes: { type: 'boolean', description: '单条操作覆盖顶层 track_changes 开关' },
                author: { type: 'string', description: '单条操作覆盖顶层 author' },
                mermaid: { type: 'string', description: 'Mermaid 流程图/架构图语法源码（用于 add_diagram，如 "flowchart TD; A[开始] --> B[完成]"）' },
                render: { type: 'string', enum: ['native', 'auto', 'image'], description: 'Mermaid 渲染方式：native（默认，离线可编辑原生图形）/ auto / image（用于 add_diagram）' },
                width: { type: 'string', description: '图表宽度（如 "14cm"，用于 add_diagram，可选）' },
                height: { type: 'string', description: '图表高度（如 "8cm"，用于 add_diagram，可选）' },
                theme: { type: 'string', description: 'Mermaid 配色主题（default/dark/neutral/forest/base，仅 render=image 生效，用于 add_diagram）' }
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
      name: 'word_inspect',
      description: `对 Word / WPS 文档执行排版检查与 OpenXML 结构校验，可选生成页面截图供视觉核验。

返回内容包括：OpenXML 结构是否有效，以及按严重级别（错误 / 警告 / 提示）列出的排版与内容问题（如图片被固定行距裁切、域/目录缓存过期、空段落、格式异常等）和定位路径。开启 \`screenshot: true\` 时会附带页面渲染图像。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Word 文档路径（.docx / .wps / .wpt，绝对路径或相对于当前目录）'
          },
          type: {
            type: 'string',
            enum: ['format', 'content', 'structure'],
            description: '问题类型过滤（可选，不传则检查全部）'
          },
          limit: {
            type: 'number',
            description: '最多返回问题条数（可选，默认 30）'
          },
          screenshot: {
            type: 'boolean',
            description: '是否生成页面渲染截图并随结果返回供视觉核验（默认 false）'
          },
          page: {
            type: 'string',
            description: '配合 screenshot 使用的页码范围（如 "1" 或 "1-3"，可选，默认第 1 页）'
          }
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
      name: 'word_add',
      description: `向**新建的**（word_create）Word 文档添加内容。改动留在本次会话，由 word_save 写入文件。

**重要限制**：本工具**不能用于已通过 word_open 打开的现有文档**——内容会被保存时丢弃（XML 编辑模式只写回原 documentXml，不读 sections）。
- 向已有文档插入段落或表格行并保留原格式：使用 \`word_edit\`（\`insert_paragraph\` / \`insert_table_row\`）
- 重新生成整篇文档或嵌入图片：使用 \`word_from_markdown\`

**支持的内容类型**（仅在新建文档下生效）：
1. paragraph - 普通段落
2. heading - 标题（level 1-6）
3. list - 列表（使用 items 参数）
4. table - 表格（使用 rows 参数，二维数组）
5. image - 图片（使用 image_path 参数）
6. page_break - 分页符
7. toc - 目录（自动根据标题生成）
8. hyperlink - 超链接（使用 url 参数）
9. bookmark - 书签锚点（使用 bookmark_name 参数）
10. comment - 带批注的段落（使用 comment_text/comment_author 参数）
11. footnote - 带脚注的段落（使用 footnote_text 参数，适用于学术论文和正式文档）

**样式选项**（可选）：
- font: 字体名称（如"黑体"、"仿宋"、"Arial"）
- size: 字号（磅）
- bold: 粗体
- italic: 斜体
- underline: 下划线
- color: 文字颜色（十六进制，如"FF0000"红色、"0000FF"蓝色）
- highlight: 高亮背景色（如"yellow"、"cyan"）
- align: 对齐方式（left=左对齐, center=居中, right=右对齐, justify=两端对齐）
- indent: 首行缩进（字符数，0=顶格，2=缩进两字）

**公文格式示例**：
- 一级标题"一、总体要求"：font="黑体", size=16, indent=0
- 二级标题"（一）提高认识"：font="楷体", size=16, bold=true, indent=0
- 正文段落：font="仿宋", size=16, indent=2
- 重点文字：color="FF0000", bold=true`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          type: {
            type: 'string',
            enum: ['paragraph', 'heading', 'list', 'table', 'image', 'page_break', 'toc', 'hyperlink', 'bookmark', 'comment', 'footnote'],
            description: '内容类型'
          },
          content: {
            type: 'string',
            description: '文本内容（paragraph/heading 时使用）'
          },
          level: {
            type: 'number',
            description: '标题级别 1-6（仅 heading 类型时使用）'
          },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '列表项（仅 list 类型时使用），字符串数组'
          },
          rows: {
            type: 'array',
            items: { type: 'array' },
            description: '表格数据，二维字符串数组（仅 table 类型时使用），第一行为表头，如 [["列1","列2"],["数据1","数据2"]]'
          },
          font: {
            type: 'string',
            description: '字体名称，如"黑体"、"仿宋"、"楷体"、"宋体"、"Arial"（可选）'
          },
          size: {
            type: 'number',
            description: '字号（磅，可选）。常用：三号=16，四号=14，小四=12，五号=10.5'
          },
          bold: {
            type: 'boolean',
            description: '是否粗体（可选）'
          },
          italic: {
            type: 'boolean',
            description: '是否斜体（可选）'
          },
          underline: {
            type: 'boolean',
            description: '是否下划线（可选）'
          },
          color: {
            type: 'string',
            description: '文字颜色，十六进制（可选，如"FF0000"红色、"0000FF"蓝色、"000000"黑色）'
          },
          highlight: {
            type: 'string',
            description: '高亮背景色（可选，如"yellow"、"cyan"、"green"、"magenta"）'
          },
          align: {
            type: 'string',
            enum: ['left', 'center', 'right', 'justify'],
            description: '对齐方式（可选，默认 left 左对齐）'
          },
          indent: {
            type: 'number',
            description: '首行缩进字符数（可选，0=顶格，2=缩进两字符）'
          },
          image_path: {
            type: 'string',
            description: '图片文件路径（仅 type=image 时必填）'
          },
          image_width: {
            type: 'number',
            description: '图片宽度（像素，可选，默认保持原始尺寸）'
          },
          image_height: {
            type: 'number',
            description: '图片高度（像素，可选，默认保持原始尺寸）'
          },
          url: {
            type: 'string',
            description: '超链接URL（仅 type=hyperlink 时必填，如 "https://example.com"）'
          },
          bookmark_name: {
            type: 'string',
            description: '书签名称（仅 type=bookmark 时必填，用于创建文档内跳转锚点）'
          },
          comment_text: {
            type: 'string',
            description: '批注内容（仅 type=comment 时必填）'
          },
          comment_author: {
            type: 'string',
            description: '批注作者（仅 type=comment 时使用，可选）'
          },
          footnote_text: {
            type: 'string',
            description: '脚注内容（仅 type=footnote 时必填，如"参见《公司法》第三十条"）'
          }
        },
        required: ['path', 'type']
      }
    }
  },
  // ========== 修改工具 ==========
  {
    type: 'function',
    function: {
      name: 'word_replace',
      description: `在已打开的 Word 文档中查找并替换文本，完整保留原始文档格式。

**功能**：
- 在本次打开的文档上操作，不必再次打开
- 改动留在本次会话，由 word_save 写入文件
- 完整保留所有格式（字体、颜色、加粗、样式等）
- 支持全文查找替换，可选区分大小写
- 支持跨格式区域（Run）的文本匹配
- 返回替换的数量

**示例**：
word_replace({
  path: "/path/to/doc.docx",
  find: "旧文本",
  replace: "新文本"
})`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径（绝对路径或相对于当前目录）'
          },
          find: {
            type: 'string',
            description: '要查找的文本'
          },
          replace: {
            type: 'string',
            description: '替换为的文本'
          },
          case_sensitive: {
            type: 'boolean',
            description: '是否区分大小写（可选，默认 false）'
          }
        },
        required: ['path', 'find', 'replace']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_modify_paragraph',
      description: `修改已打开的 Word 文档中指定段落的内容或样式，保留其他格式不变。

**功能**：
- 在本次打开的文档上操作，不必再次打开
- 改动留在本次会话，由 word_save 写入文件
- 通过索引定位段落（从 0 开始，使用 word_read 查看索引）
- 可修改文本内容（保留原格式结构）
- 可修改样式（字体、字号、粗体等）

**示例**：
word_modify_paragraph({
  path: "/path/to/doc.docx",
  index: 2,
  content: "新的段落内容",
  bold: true,
  font: "黑体",
  color: "FF0000"
})`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径（绝对路径或相对于当前目录）'
          },
          index: {
            type: 'number',
            description: '段落索引（从 0 开始，使用 word_read 查看）'
          },
          content: {
            type: 'string',
            description: '新的段落内容（可选，不提供则只修改样式）'
          },
          font: {
            type: 'string',
            description: '字体名称（可选）'
          },
          size: {
            type: 'number',
            description: '字号（磅，可选）'
          },
          bold: {
            type: 'boolean',
            description: '是否粗体（可选）'
          },
          italic: {
            type: 'boolean',
            description: '是否斜体（可选）'
          },
          underline: {
            type: 'boolean',
            description: '是否下划线（可选）'
          },
          color: {
            type: 'string',
            description: '文字颜色，十六进制（可选，如"FF0000"红色、"00FF00"绿色、"0000FF"蓝色）'
          },
          align: {
            type: 'string',
            enum: ['left', 'center', 'right', 'justify'],
            description: '对齐方式（可选）'
          }
        },
        required: ['path', 'index']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_delete_paragraph',
      description: `删除已打开的 Word 文档中指定的段落，保留其他内容和格式不变。

**功能**：
- 在本次打开的文档上操作，不必再次打开
- 改动留在本次会话，由 word_save 写入文件
- 通过索引定位段落（从 0 开始，使用 word_read 查看索引）
- 删除后其他段落索引会变化

**示例**：
word_delete_paragraph({
  path: "/path/to/doc.docx",
  index: 3
})`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径（绝对路径或相对于当前目录）'
          },
          index: {
            type: 'number',
            description: '要删除的段落索引（从 0 开始）'
          }
        },
        required: ['path', 'index']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_save',
      description: `保存已打开的 Word 文档的修改。保存后会话仍然保持，可以继续操作。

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
      name: 'word_close',
      description: `关闭已打开的 Word 文档。

**注意**：
- 如果有未保存的修改，会提示是否丢弃
- 关闭后如需再次操作，需要重新 word_open`,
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
      name: 'word_set_page',
      description: `设置 Word 文档的页面属性（页眉、页脚、页码）。

**功能**：
- 设置页眉文字
- 设置页脚文字
- 添加页码（支持多种格式）

**注意**：文档需已打开；改动留在本次会话，由 word_save 写入文件。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          header: {
            type: 'string',
            description: '页眉文字（可选）'
          },
          footer: {
            type: 'string',
            description: '页脚文字（可选）'
          },
          page_number: {
            type: 'boolean',
            description: '是否添加页码（可选，默认 false）'
          },
          page_number_format: {
            type: 'string',
            enum: ['numeric', 'roman', 'letter'],
            description: '页码格式：numeric=阿拉伯数字(1,2,3)，roman=罗马数字(I,II,III)，letter=字母(A,B,C)，默认 numeric'
          },
          page_number_position: {
            type: 'string',
            enum: ['header', 'footer'],
            description: '页码位置：header=页眉，footer=页脚，默认 footer'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'word_track_changes',
      description: `启用或禁用 Word 文档的修订追踪功能。

**功能**：
- 启用后，所有后续修改都会被标记为修订
- 可以指定修订作者名称
- 适用于需要审阅和批注的协作文档

**注意**：文档需已打开；改动留在本次会话，由 word_save 写入文件。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已打开的文件路径'
          },
          enabled: {
            type: 'boolean',
            description: '是否启用修订追踪（true=启用，false=禁用）'
          },
          author: {
            type: 'string',
            description: '修订作者名称（可选，默认为"审阅者"）'
          }
        },
        required: ['path', 'enabled']
      }
    }
  },
  // ========== 快速模式工具 ==========
  {
    type: 'function',
    function: {
      name: 'word_from_markdown',
      description: `【推荐】从 Markdown 快速生成或重写 Word 文档。一次调用完成整个文档，效率远高于逐段 word_add。
目标文件已存在时会覆盖，可用于读取后整篇重写。若它在本场对话开始前就存在，程序会先在旁边留下一份原文件（原名加 .bak）；本场新建的，或本场已经留过的，不再多留。

**输入方式**：
- 直接传入 markdown：适合动态生成内容后立刻转 Word
- 传入 markdown_path：适合直接把本地 .md 文件转成 Word，不必重新生成全文
- markdown 和 markdown_path 二选一，不能同时传

**适用场景与后果**：
- 适合从零生成新文档、重写本场对话刚生成的草稿、整体换用新排版样式或嵌入图片。
- 目标文件已存在时会整篇重新生成并覆盖，不保留原文档的自定义版式、页眉页脚、合并单元格、批注与修订。需要保留原有格式做局部修改时，使用 \`word_read\` + \`word_edit\`。

**支持的 Markdown 语法**：
标题(# ## ###)、段落、列表(- 或 1.)、表格(| |)、加粗(**)、斜体(*)、代码块(\`\`\`)、引用(>)
图片：\`![alt](path)\` — 独占一段时居中嵌入，段内则内联嵌入
- ⚠️ **路径含空格 / \`(\` / \`)\` / \`<\` / \`>\` 等特殊字符必须用尖括号包裹**：\`![alt](<path with space.png>)\`，否则 CommonMark 解析失败、整段会变成 Word 里的字面量文字看不到图片（macOS 路径几乎都含 \`Library/Application Support\` 等空格目录，绝对路径建议一律包 \`<>\`）
- 路径支持绝对路径和相对路径（相对 markdown_path 文件目录；inline markdown 时相对当前 cwd）
- 暂不支持 http(s)、data:、SVG（会降级为文字 \`[图片: alt]\`）
- 自定义尺寸：\`![描述|640x480](path)\`、\`![描述|280](path)\`（仅指定宽度时按原图比例，解析不到时按 4:3）或 \`![描述](<path> "640x480")\`，单位像素，默认 480×360（已按 A4 版面优化）。⚠️ 系统会按当前样式页宽自动做硬上限（A4 默认 ≈ 601px、公文样式 ≈ 589px），超出会等比缩。**不要按图片源分辨率填**——\`-density 300\` 转出来的 PNG 是 2400×1800 不代表你要嵌成 2400px 宽
脚注（GFM 风格）：
- 引用：\`正文[^1]。\` / \`参见[^source]\`
- 定义：\`[^1]: 脚注内容\` / \`[^source]: 出处说明\`，单独一行写在文档任意位置
- label 可以是数字或英文字符串，重复引用同一 label 共用一个脚注
- 渲染为 Word 原生脚注（页脚），不会出现在正文里
文档内跳转：
- 标题自动生成锚点（中文/英文都支持），用 \`[文本](#标题slug)\` 跳转
- slug 规则：小写化、去除内联标记，标点与空白统一替换为单个连字符 \`-\`（并去首尾连字符）；数字开头时书签自动加 \`a-\` 前缀，最多 40 字符。链接端走同一规则处理，因此如 \`1.1 背景与目标\` 应写 \`#1-1-背景与目标\`（不是 \`#11-背景与目标\`）
特殊标签：<p>顶格段落</p>、<p align="right">右对齐</p>、<center>居中</center>
文档标题：YAML front matter 的 title 字段 → Word Title 样式（详见技能文档）

**预设样式**（每个样式包含正文、标题、表格、代码块、引用的完整主题）：
- simple：简洁风格（默认，灰色表头）
- formal：正式报告（宋体，蓝色表头+交替行色）
- tech：技术文档（微软雅黑，深蓝表头）
- academic：学术论文（Times New Roman，双倍行距）

**按需加载的样式**（需先 load_skill 对应技能才能使用）：
- official / securities / meeting：加载 \`chinese-document-official\` 技能后可用（公文 / 证券公文 / 会议纪要 GB/T 9704-2012）
- regulation：加载 \`chinese-document-regulation\` 技能后可用（制度文件章/节/条/款/项编号）

也可传入通过 word_create_style 创建的自定义样式名。未注册的样式名会回退到 simple。
`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '输出文件路径（绝对路径或相对于当前目录）'
          },
          markdown: {
            type: 'string',
            description: 'Markdown 格式的文档内容'
          },
          markdown_path: {
            type: 'string',
            description: '本地 Markdown 文件路径（.md/.markdown/.txt 等文本文件），绝对路径或相对于当前目录'
          },
          style: {
            type: 'string',
            description: '样式模板名称：simple（默认）、formal、tech、academic；加载 chinese-document-official 后可用 official/securities/meeting；加载 chinese-document-regulation 后可用 regulation；也可传入 word_create_style 创建的自定义样式名（未注册回退到 simple）'
          },
          page_size: {
            type: 'string',
            enum: ['a4', 'letter'],
            description: '纸张大小（可选）：a4（默认，中国标准）、letter（美国标准）。公文样式已内置 A4+标准页边距，无需额外指定'
          }
        },
        required: ['path']
      }
    },
    // 流式预卡片：path 占位符兜底，markdown 字段累计字符数尾缀；
    // 与执行器 addStep 共享同一前缀 t('word.generating_from_md')
    _meta: {
      streamDisplay: {
        titleKey: 'word.generating_from_md',
        titleField: 'path',
        progressFields: ['markdown']
      }
    }
  } as ToolDefinitionWithMeta,
  // ========== 样式管理工具 ==========
  {
    type: 'function',
    function: {
      name: 'word_create_style',
      description: `创建自定义文档主题。用户可能用口语描述（如"标题用黑体二号居中，正文仿宋三号"），请翻译为 config。

**创建方式**：
1. 直接指定 config JSON
2. base + config：基于已有样式（如 official）修改部分属性
3. from_template：从 .docx 样板文件提取
4. from_description：从格式说明文档解析

创建的样式保存到知识库，后续 word_from_markdown 可直接使用。

**中文字号 → 磅值对照**：
初号=42, 小初=36, 一号=26, 小一=24, 二号=22, 小二=18, 三号=16, 小三=15, 四号=14, 小四=12, 五号=10.5, 小五=9

**config 属性**：
- font/fontAscii: 中文字体/西文字体
- fontSize: 正文字号（磅）
- lineSpacing: 行距倍数 | lineSpacingFixed: 固定行距（磅）
- firstLineIndent/firstLineIndentChars: 首行缩进
- title: { font, fontAscii, size, bold, align } — 文档标题（Word Title 样式，通过 front matter 指定）
- headings: { 1: { font, fontAscii, size, bold, align }, 2: {...}, ... }
- numberingRules: 编号层级规则数组
- table: { headerBackground, headerTextColor, headerBold, headerAlign, alternatingColors, borderColor, borderSize, fontSize, font, fontAscii, cellPadding }
- codeBlock: { font, fontSize, background, color }
- blockquote: { borderColor, italic, color }

**示例**（用户说"标题黑体二号居中，正文宋体四号，表头蓝底白字"）：
config: { font:"宋体", fontSize:14, headings:{1:{font:"黑体",size:22,align:"center"}}, table:{headerBackground:"4472C4",headerTextColor:"FFFFFF"} }`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '样式名称，用于后续引用'
          },
          config: {
            type: 'object',
            description: '样式配置 JSON，可指定 font/fontAscii/fontSize/lineSpacing/headings 等属性'
          },
          base: {
            type: 'string',
            description: '基础样式名称（预设或自定义），新样式会在此基础上覆盖 config 中指定的属性'
          },
          from_template: {
            type: 'string',
            description: '样板文档路径（.docx 或新版 WPS 文字），从中提取样式定义'
          },
          from_description: {
            type: 'string',
            description: '格式说明文档路径（PDF/Word/文本），AI 解析后生成样式'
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
      name: 'word_edit_style',
      description: `修改已有样式的部分属性（增量更新）。用户说"把一级标题改成黑体二号"就传 config: { headings: { 1: { font:"黑体", size:22 } } }。

- 对预设样式：未传 \`new_name\` 时会创建同名自定义副本并覆盖该预设（调用 \`word_delete_style\` 可恢复预设）；传入 \`new_name\` 时另存为新样式，原预设保持不变。
- 未指定的属性保持不变
- 字号对照：初号42 小初36 一号26 小一24 二号22 小二18 三号16 小三15 四号14 小四12 五号10.5 小五9`,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '要编辑的样式名称'
          },
          config: {
            type: 'object',
            description: '要修改的配置属性（增量合并），如 { "fontSize": 14, "headings": { "1": { "size": 22 } } }'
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
      name: 'word_delete_style',
      description: `删除自定义样式。预设样式不能删除。如果删除的是默认样式，会自动清除默认设置。`,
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
      name: 'word_list_styles',
      description: `列出所有可用的格式规范，包括预设样式和用户自定义样式。`,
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
      name: 'word_set_default_style',
      description: `设置默认格式规范。后续生成文档时如不指定样式，将使用此默认样式。`,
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
  // ========== 导出工具 ==========
  {
    type: 'function',
    function: {
      name: 'word_export_pdf',
      description: `将 Word 文档导出为 PDF。

**可用引擎与默认顺序**：
- macOS：默认优先 LibreOffice（headless），未安装或失败时回退 Microsoft Word
- Windows：默认优先 Microsoft Word，未安装或失败时回退 LibreOffice
- Linux：LibreOffice
- 可通过 \`engine\` 参数指定 \`libreoffice\` 或 \`word\`；指定引擎未安装时返回错误及当前可用引擎列表。

**使用方式**：
1. 可以直接导出任意 .docx 文件（无需先打开）
2. 如果文档已打开且有修改，会自动保存后再导出`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Word 文档路径（.docx）'
          },
          output_path: {
            type: 'string',
            description: 'PDF 输出路径（可选，默认与源文件同目录同名）'
          },
          engine: {
            type: 'string',
            enum: ['auto', 'libreoffice', 'word'],
            description: '导出引擎（可选，默认 auto）：libreoffice 使用 LibreOffice headless，word 使用 Microsoft Word，auto 按平台默认顺序并在失败时回退'
          }
        },
        required: ['path']
      }
    }
  },
  // ========== 模板填充工具 ==========
  {
    type: 'function',
    function: {
      name: 'word_merge_template',
      description: `用 JSON 数据填充 Word 模板（.docx）中的 {{占位符}}，输出新文档。

**何时用**：
- 你有一份**已存在**的 .docx 模板，里面写了 {{name}} {{date}} 这类占位符
- 你需要按数据**填充**生成新文档（日报/周报/合同/通知/报告等批量场景）

**何时不用**：
- 从零创作新文档 → 用 word_create / word_from_markdown
- 简单字符串替换无占位符语义 → 用 word_replace

**创建模板的方式**：用 word_create / word_from_markdown / word_add 创建文档时，在可变内容位置写 {{占位符}} 即可。模板存到 \`{userData}/agent-workspace/templates/\` 便于复用。

**支持的占位符语法**：
- {{key}} 简单替换
- {{user.name}} 嵌套字段
- {{items[0].title}} 数组索引
- {{#each items}}...{{/each}} 循环块（段落级或表格行级）
- {{this}} / {{.}} 循环内当前项
- {{@index}} / {{@index1}} 循环内序号（从 0 / 1 起）

**循环规则**：
- 段落级：{{#each xxx}} 和 {{/each}} 各自独占一段（段落 trim 后纯文本就是 marker），中间段落作为模板被复制 N 次
- 表格行级：{{#each xxx}} 和 {{/each}} 出现在**同一个 <w:tr> 行**内的某些单元格里，整行作为模板被复制 N 次

**格式保留**：占位符所在 run 的字体/字号/颜色自动继承给替换后的文本。

**v1 限制**：不支持嵌套循环、页眉/页脚/文本框内的占位符。

**示例**：
word_merge_template({
  template: "/templates/日报.docx",
  output: "/output/日报-2026-04-30.docx",
  data: { date: "2026-04-30", author: "张三", items: [{ title: "需求评审", status: "完成" }] }
})`,
      parameters: {
        type: 'object',
        properties: {
          template: {
            type: 'string',
            description: '模板路径（.docx 或新版 WPS 文字），绝对路径或相对当前目录'
          },
          output: {
            type: 'string',
            description: '单份输出 .docx 文件路径（单份模式必填，不能与 template 相同）'
          },
          data: {
            type: 'object',
            description: '单份 JSON 数据对象，字段名对应模板中的 {{占位符}}（单份模式必填）'
          },
          output_pattern: {
            type: 'string',
            description: '批量输出路径模板，支持 {{字段}} 与 {{@index1}}（批量模式必填，如 "output/通知-{{name}}.docx"）'
          },
          records: {
            type: 'array',
            items: { type: 'object' },
            description: '批量 JSON 数据对象数组（批量模式必填，按每条数据分别生成一份文档）'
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

