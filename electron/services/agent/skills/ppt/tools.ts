/**
 * PPT 技能工具定义（html2pptx 路线）
 */

import type { ToolDefinition, ToolDefinitionWithMeta } from '../../tools'

export const pptTools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'ppt_from_html',
      description: `从 HTML 幻灯片生成「原生可编辑」的 PowerPoint (.pptx)，并在助手 Canvas 中预览。

**原理**：每页是一段 HTML，用真实浏览器渲染后把每个元素（文本/列表/卡片/图片）映射成原生 PPT 元素——布局由浏览器排版，高保真且文字可编辑。

**怎么写**（加载 ppt 技能后详见技能文档）：
- \`slides\`：字符串数组，每个元素 = 一页的 body 内联 HTML（不要写 <html>/<body>/<head>，系统会包裹并把 body 固定为 16:9 1280×720px）
- \`css\`：所有页共享的 <style> 文本（配色、字体、卡片样式都写这里，省 token）
- 页面级用**绝对定位**（position:absolute; left/top/width 用 px）；卡片**内部**用文档流+padding，禁止卡内再套 absolute
- 卡片/徽章：外壳 <div> 做色块，文字放内层 <p>/<h*>；标题用 h2/h3 不要用 div
- 背景：每页第一个 \`<div class="bg" style="background:#xxx">\` 做整页底色；或在 css 里 body{background}
- **不支持 CSS 渐变**（用纯色）；图片用 <img> + 绝对路径；图表先 chart 技能出 PNG
- 内容不能超出页面（系统会报溢出错误让你精简）

**逐页追加（应对长 PPT 被模型输出截断）**：
- \`mode: "replace"\`（默认）从头生成整本；\`mode: "append"\` 把本次 slides 追加到同一 path 的已有 deck 末尾。
- 页数多时，先 replace 写前几页，再多次 append 续写——每次只发一小批，避免单次输出超长被截断。
- 同 path 旁会维护 \`<同名>.deck.json\`（slides 真相源），append 据此合并并整本重渲（已渲过的页走缓存，很快）。

**工作流**：调研/写要点 → 写共享 css + 各页 slides → 本工具导出 → Canvas 翻页确认 → 用 PowerPoint/Keynote 打开`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '输出 .pptx 路径（绝对或相对 cwd），应以 .pptx 结尾',
          },
          slides: {
            type: 'array',
            items: { type: 'string' },
            description: '每页一段 body 内联 HTML（绝对定位排版，文字必须在 <p>/<h*>/<ul> 内）',
          },
          css: {
            type: 'string',
            description: '所有页共享的 <style> 文本（配色/字体/卡片样式），可选但强烈建议；append 时省略则沿用首批的 css',
          },
          mode: {
            type: 'string',
            description: 'replace（默认，整本重建）| append（把 slides 追加到同 path 的已有 deck 末尾，用于分批续写长 PPT）',
          },
          size: {
            type: 'string',
            description: '画幅：widescreen（默认 16:9）| standard（4:3）；append 时沿用首批',
          },
          title: {
            type: 'string',
            description: '演示文稿元数据标题（可选）',
          },
        },
        required: ['path', 'slides'],
      },
    },
    _meta: {
      streamDisplay: {
        titleKey: 'ppt.generating_from_html',
        titleField: 'path',
        // slides 是数组（progressFields 只统计 string 字段），用 customProgress
        // 累加各页 HTML + css 的字符数，让 AI 流式写 slides 时进度可见。
        customProgress: (args) => {
          let chars = 0
          const slides = args.slides
          if (Array.isArray(slides)) {
            for (const s of slides) if (typeof s === 'string') chars += s.length
          }
          if (typeof args.css === 'string') chars += args.css.length
          return chars
        },
      },
    },
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'ppt_read',
      description: `读取已有 PowerPoint（.pptx）或新版 WPS 演示（.dps/.dpt）的结构与文本内容，并在助手 Canvas 推送高保真预览。

返回带节点路径（如 \`/slide[1]\`、\`/slide[1]/shape[2]\`、\`/slide[2]/table[1]/tr[1]/tc[1]\`）的结构视图，可直接作为 \`ppt_edit\` 的定位依据。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'PPT 文件路径（.pptx / .dps / .dpt，绝对或相对当前目录）',
          },
          mode: {
            type: 'string',
            enum: ['annotated', 'outline', 'text'],
            description: '视图模式：annotated（默认，带页面与元素路径及样式摘要）、outline（页标题大纲）、text（纯文本）',
          },
          start: {
            type: 'number',
            description: '起始页码（从 1 开始，可选）',
          },
          end: {
            type: 'number',
            description: '结束页码（可选）',
          },
          max_lines: {
            type: 'number',
            description: '最大返回行数（可选）',
          },
        },
        required: ['path'],
      },
    },
    _meta: {
      parallelizable: true,
    },
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'ppt_edit',
      description: `原位精确编辑已有 PowerPoint（.pptx）或新版 WPS 演示（.dps/.dpt），保留原始母版、配色、动画、图表与未触及页面。

特点与后果：
- 单次调用按顺序执行多条 operations 并立即落盘，同时刷新 Canvas 高保真预览。
- 覆盖本场对话开始前已存在的文件前，程序会先在旁边留下一份「原名.bak」原件。
- 支持按路径修改文本/样式/表格单元格、克隆已有页版式新增幻灯片、移动/删除页面、修改演讲者备注以及嵌入 Mermaid 原生流程图（\`add_diagram\`）。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已有 PPT 文件路径（.pptx / .dps / .dpt）',
          },
          operations: {
            type: 'array',
            description: '按顺序执行的原位编辑操作列表（至少 1 项）',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['replace', 'set_shape', 'set_table_cell', 'clone_slide', 'move_slide', 'delete', 'set_notes', 'add_diagram'],
                  description: '操作类型',
                },
                target: {
                  type: 'string',
                  description: 'replace 的作用域路径（默认 "/" 全文，可缩小到 "/slide[2]" 或 "/slide[2]/shape[1]"）',
                },
                path: {
                  type: 'string',
                  description: '目标路径（用于 set_shape / set_table_cell / move_slide / delete）',
                },
                find: { type: 'string', description: 'replace 查找文本或正则' },
                replace: { type: 'string', description: 'replace 替换文本' },
                regex: { type: 'boolean', description: 'replace 是否启用正则匹配（默认 false）' },
                text: { type: 'string', description: '新文本内容（set_shape / set_table_cell / set_notes）' },
                from: { type: 'string', description: 'clone_slide 要克隆的源页（如 "/slide[2]" 或 "2"）' },
                after: { type: 'string', description: 'clone_slide 插入到该页之后' },
                before: { type: 'string', description: 'clone_slide 插入到该页之前' },
                to: { type: 'string', description: 'move_slide 目标路径' },
                index: { type: 'number', description: '0-based 插入或移动索引' },
                slide: { type: 'string', description: '目标页码或路径（如 "1" 或 "/slide[1]"，用于 set_notes / add_diagram）' },
                font: { type: 'string', description: '字体名称' },
                size: { type: 'number', description: '字号（磅）' },
                color: { type: 'string', description: '文字颜色（十六进制或颜色名）' },
                fill: { type: 'string', description: '形状或单元格填充色' },
                bold: { type: 'boolean', description: '加粗' },
                italic: { type: 'boolean', description: '斜体' },
                align: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: '对齐方式' },
                x: { type: 'string', description: '横坐标（如 "1in"）' },
                y: { type: 'string', description: '纵坐标（如 "1.5in"）' },
                width: { type: 'string', description: '宽度（如 "8in" 或 "15cm"）' },
                height: { type: 'string', description: '高度（如 "2in" 或 "10cm"）' },
                mermaid: { type: 'string', description: 'Mermaid 流程图/架构图语法源码（用于 add_diagram，如 "flowchart TD; A[开始] --> B[完成]"）' },
                render: { type: 'string', enum: ['native', 'auto', 'image'], description: 'Mermaid 渲染方式：native（默认，离线可编辑原生图形）/ auto / image（用于 add_diagram）' },
                theme: { type: 'string', description: 'Mermaid 配色主题（default/dark/neutral/forest/base，仅 render=image 生效，用于 add_diagram）' },
              },
              required: ['op'],
            },
          },
        },
        required: ['path', 'operations'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ppt_inspect',
      description: `对 PowerPoint（.pptx / .dps）执行静态排版体检与 OpenXML 校验，可选生成多页缩略图联系表供视觉核验。

检出问题包括文字对比度过低、内容溢出、图片拉伸变形、断链引用与缺失标题等。开启 \`screenshot: true\` 时默认生成 2 列缩略图联系表并随结果返回。`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'PPT 文件路径（.pptx / .dps / .dpt）' },
          type: { type: 'string', enum: ['format', 'content', 'structure'], description: '问题类型过滤（可选）' },
          limit: { type: 'number', description: '最大返回问题条数（默认 30）' },
          screenshot: { type: 'boolean', description: '是否生成幻灯片缩略图联系表或单页截图返回给视觉分析（默认 false）' },
          grid: { type: 'number', description: '缩略图联系表列数（默认 2；传 0 且配 page 可截单页大图）' },
          page: { type: 'string', description: '页码范围（如 "1" 或 "1-4"，可选）' },
        },
        required: ['path'],
      },
    },
    _meta: {
      parallelizable: true,
    },
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'ppt_merge_template',
      description: `用 JSON 数据填充已有 PowerPoint 模板（.pptx / .dps）中的 {{占位符}}，完整保留原模板母版、配色、字体与排版，支持单份或批量生成。

两种模式：
- 单份模式：传 \`template\` + \`output\` + \`data\`（单个对象）
- 批量模式：传 \`template\` + \`output_pattern\`（如 \`"输出/汇报-{{name}}.pptx"\`）+ \`records\`（对象数组，按名单批量出稿）`,
      parameters: {
        type: 'object',
        properties: {
          template: {
            type: 'string',
            description: '模板 PPT 路径（.pptx / .dps / .dpt）',
          },
          output: {
            type: 'string',
            description: '单份输出路径（单份模式必填）',
          },
          data: {
            type: 'object',
            description: '单份 JSON 数据对象（单份模式必填）',
          },
          output_pattern: {
            type: 'string',
            description: '批量输出路径模板，支持 {{字段}} 与 {{@index1}}（批量模式必填，如 "output/聘书-{{name}}.pptx"）',
          },
          records: {
            type: 'array',
            items: { type: 'object' },
            description: '批量 JSON 数据对象数组（批量模式必填，每条生成一份成品）',
          },
          on_missing: {
            type: 'string',
            enum: ['error', 'keep'],
            description: '存在未替换占位符时的处理策略：error（默认，报错并清理半成品）或 keep（保留原占位符）',
          },
        },
        required: ['template'],
      },
    },
  },
]
