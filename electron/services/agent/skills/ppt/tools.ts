/**
 * PPT 技能工具定义（OfficeCLI 原生引擎）
 */

import type { ToolDefinition, ToolDefinitionWithMeta } from '../../tools'
import { officecliRunTool } from '../officecli-run'

const pptElementSchema = {
  type: 'object',
  description: '页面原生元素（按数组顺序从底层到顶层绘制）',
  properties: {
    type: {
      type: 'string',
      enum: ['shape', 'chart', 'table', 'connector', 'picture', 'diagram'],
      description: '元素类型：shape（文本框/卡片/几何图形）、chart（原生图表）、table（原生表格）、connector（连接线）、picture（图片）、diagram（Mermaid 原生矢量图）',
    },
    name: { type: 'string', description: '元素名称（shape/chart 支持保留自定义 name 供同页 connector 引用或 @name 定位；table/connector/picture/diagram 会落成默认名称）' },
    geometry: { type: 'string', description: 'shape 几何形状：rect / roundRect / ellipse / line / rightArrow / chevron / diamond 等' },
    x: { type: 'string', description: '左坐标，需带单位 cm / mm / in / pt / px / emu（非零裸数字会报错；16:9 画布宽 33.87cm）' },
    y: { type: 'string', description: '顶坐标，需带单位 cm / mm / in / pt / px / emu（非零裸数字会报错；16:9 画布高 19.05cm）' },
    width: { type: 'string', description: '宽度，需带单位 cm / mm / in / pt / px / emu（如 "9.5cm"）' },
    height: { type: 'string', description: '高度，需带单位 cm / mm / in / pt / px / emu（如 "4cm"）' },
    fill: { type: 'string', description: '填充色：纯色 "#RRGGBB"、线性渐变 "#C1-#C2-angle" 或 "none"' },
    opacity: { type: 'number', description: '不透明度（0-100，用于蒙层或柔和色块）' },
    line: { type: 'string', description: '边框/线条颜色（如 "#E5E7EB" 或 "none"）' },
    line_width: { type: 'string', description: '线条粗细，需带单位（如 "1.5pt"）' },
    shadow: { type: 'string', description: '外阴影颜色（如 "#000000"、"rgba(0,0,0,0.5)"）或 "none"；不支持预设名（如 "outer"/"soft"）' },
    rotation: { type: 'number', description: '顺时针旋转角度' },
    text: { type: 'string', description: '文本内容（支持 \\n 换行）' },
    font: { type: 'string', description: '字体名称（如 "PingFang SC" / "Georgia" / "Helvetica Neue"）' },
    size: { type: 'number', description: '字号（磅 pt，标题常用 32-48，正文 16-20）' },
    color: { type: 'string', description: '文字颜色（"#RRGGBB"）' },
    bold: { type: 'boolean', description: '加粗' },
    italic: { type: 'boolean', description: '斜体' },
    align: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: '水平对齐' },
    valign: { type: 'string', enum: ['top', 'middle', 'bottom'], description: '垂直对齐' },
    margin: { type: 'string', description: '形状内边距，可为 0、单值（如 "0.3cm"）或四值 "l,t,r,b"（非零值需带单位）' },
    // chart 专属字段
    chart_type: {
      type: 'string',
      description: '图表类型（chart 用）：column / bar / line / pie / doughnut / area / scatter / bubble / radar / stock / combo / waterfall / funnel / treemap / sunburst / boxWhisker / histogram / pareto（支持 stacked / percentStacked / 3d 修饰符；不支持 doughnut3d）。数据契约：scatter/bubble 的数值 X 放 categories；stock 需 3（高/低/收）或 4（开/高/低/收）系列；boxWhisker 每系列一个箱且忽略 categories；histogram 仅用 values。',
    },
    title: { type: 'string', description: '图表标题（chart 用）' },
    categories: {
      type: 'array',
      items: { type: 'string' },
      description: '分类轴标签列表（chart 用；scatter / bubble 中映射为数值 X 轴，需传纯数字字符串）',
    },
    series: {
      type: 'array',
      description: '数据系列列表（chart 用；values 数量需与 categories 一致且非空）',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          values: { type: 'array', items: { type: 'number' } },
          color: { type: 'string', description: '系列颜色（"#RRGGBB"，优先于 colors）' },
        },
        required: ['name', 'values'],
      },
    },
    axis_min: { type: 'number', description: '数值轴最小值（需小于 axis_max；趋势/增长图常设为 0）' },
    axis_max: { type: 'number', description: '数值轴最大值（需大于 axis_min）' },
    legend: { type: 'string', description: '图例位置（bottom / top / left / right / topRight / none）' },
    data_labels: { type: 'boolean', description: '是否显示数据标签' },
    colors: { type: 'array', items: { type: 'string' }, description: '各系列或扇区颜色列表（series.color 优先）' },
    title_color: { type: 'string', description: '图表标题文字色（"#RRGGBB"，chart 用；未设时默认深色字）' },
    axis_color: { type: 'string', description: '坐标轴标签文字色（"#RRGGBB"，chart 用；未设时默认深色字）' },
    legend_color: { type: 'string', description: '图例文字色（"#RRGGBB"，chart 用；未设时默认深色字）' },
    label_color: { type: 'string', description: '数据标签文字色（"#RRGGBB"，chart 用；未设时默认深色字）' },
    chart_fill: { type: 'string', description: '图表外区背景填充（"#RRGGBB" 或 "none"，chart 用）' },
    plot_fill: { type: 'string', description: '图表绘图区背景填充（"#RRGGBB" 或 "none"，chart 用）' },
    increase_color: { type: 'string', description: 'waterfall 正向柱色（"#RRGGBB"）' },
    decrease_color: { type: 'string', description: 'waterfall 负向柱色（"#RRGGBB"）' },
    total_color: { type: 'string', description: 'waterfall 合计/小计柱色（"#RRGGBB"）' },
    secondary_axis: { type: 'array', items: { type: 'number' }, description: 'combo 图表使用次坐标轴的 1-based 系列索引（如 [2]）' },
    combo_types: { type: 'array', items: { type: 'string' }, description: 'combo 图表各系列类型（如 ["column", "line"]）' },
    combo_split: { type: 'number', description: 'combo 图表主/次类型切分索引（前 N 个系列使用主类型）' },
    // table 专属字段
    rows: {
      type: 'array',
      description: '二维单元格文本数组，第 1 行为表头（table 用）',
      items: { type: 'array', items: { type: 'string' } },
    },
    header_fill: { type: 'string', description: '表头背景色（table 用）' },
    header_color: { type: 'string', description: '表头文字色（table 用，默认配深色表头为 #FFFFFF）' },
    body_fill: { type: 'string', description: '数据行背景填充色（"#RRGGBB"，table 用；未设时透明）' },
    body_color: { type: 'string', description: '数据行文字色（"#RRGGBB"，table 用；未设时默认黑字）' },
    style: { type: 'string', description: '表格预设样式（table 用；包内无 tableStyles 部件，medium1 在预览中可能渲染为纯黑表头）' },
    col_widths: { type: 'array', items: { type: 'string' }, description: '各列宽度数组（如 ["5cm","8cm"]；数量需等于列数且 x + 合计不超 33.87cm，编译层会同步 table width）' },
    row_height: { type: 'string', description: '统一行高（如 "1.1cm"）' },
    highlight_row: { type: 'number', description: '高亮行号（1-based 含表头，会同时加粗）' },
    highlight_fill: { type: 'string', description: '高亮行填充色' },
    highlight_color: { type: 'string', description: '高亮行文字色' },
    // connector 专属字段
    shape: { type: 'string', description: '连接线形状（connector 用）：straight / elbow / curve' },
    from: { type: 'string', description: '起点元素 name（ppt_create 同页）或路径（ppt_edit.add_element 需用路径），不能与 to 相同' },
    to: { type: 'string', description: '终点元素 name（ppt_create 同页）或路径（ppt_edit.add_element 需用路径），不能与 from 相同' },
    tail_end: { type: 'string', description: '终点箭头（connector 用，默认 triangle，可设 none / arrow / oval）' },
    head_end: { type: 'string', description: '起点箭头（connector 用）' },
    // picture 专属字段
    src: { type: 'string', description: '本地图片绝对路径（picture 用）' },
    alt: { type: 'string', description: '图片替代文本（picture 用）' },
    // diagram 专属字段
    mermaid: { type: 'string', description: 'Mermaid 流程图/时序图源码（diagram 用；native 渲染不支持 <br/>、subgraph 与 %%{init}%% 指令，语法错误行会被静默忽略）' },
    render: { type: 'string', enum: ['native', 'auto', 'image'], description: 'Mermaid 渲染模式（native 为原生矢量，矩形浅蓝/菱形浅黄；image 输出位图，支持 dark 等主题）' },
    theme: { type: 'string', description: 'Mermaid 配色主题（仅 render=image 生效；默认透明底，深色主题可配合 background）' },
    background: { type: 'string', description: 'Mermaid image 模式背景色（"transparent" 或 "#RRGGBB"）' },
    // 高级透传
    props: { type: 'object', description: '附加 OfficeCLI 原生属性键值对（chart/series 顶层未知字段会报错；未知或不受支持的 props 键会在返回中给出告警提示未生效）。常用图表扩展：series1.bubbleSize、bubblescale、holesize、labelpos、labelfont、view3d、gapdepth、updownbars；形状渐变 gradient 用横杠+末尾裸角度，lineGradient 用逗号+angle=Ndeg。' },
  },
  required: ['type'],
}

export const pptTools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'ppt_create',
      description: `基于内置 OfficeCLI 引擎创建或追加原生可编辑 PowerPoint（.pptx），并在助手 Canvas 中推送高保真预览。

能力与特点：
- 16:9 宽屏画布（33.87cm × 19.05cm），直接生成标准 OpenXML 原生元素，无需本机浏览器。
- 支持纯色 / 线性渐变 / 径向渐变 / 本地图片背景、幻灯片转场（fade / morph / push / wipe 等）、演讲者备注。
- 支持原生几何形状与卡片（shape）、可编辑原生图表（chart）、原生表格（table）、带箭头连接线（connector）、本地图片（picture）与 Mermaid 原生矢量图（diagram）。
- 长演示文稿可用 \`mode: "replace"\` 先建前几页，再用 \`mode: "append"\` 向同一文件末尾分批续写，避免单次输出超长被截断。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '输出 .pptx 路径（绝对或相对 cwd），自动补 .pptx 后缀',
          },
          mode: {
            type: 'string',
            enum: ['replace', 'append'],
            description: 'replace（默认，新建或重建整本）| append（向已存在的 .pptx 末尾追加新页面；目标文件不存在时报错；传入 theme 会被忽略并提示）',
          },
          theme: {
            type: 'object',
            description: '可选：设置演示文稿主题字体与主题色（仅新建/首轮建议传入）',
            properties: {
              heading_font: { type: 'string', description: '西文标题字体（如 Georgia / Helvetica Neue）' },
              body_font: { type: 'string', description: '西文正文字体（如 Calibri / Inter）' },
              heading_font_ea: { type: 'string', description: '中文标题字体（如 PingFang SC / Microsoft YaHei）' },
              body_font_ea: { type: 'string', description: '中文正文字体（如 PingFang SC / Microsoft YaHei）' },
              dk1: { type: 'string' },
              lt1: { type: 'string' },
              dk2: { type: 'string' },
              lt2: { type: 'string' },
              accent1: { type: 'string' },
              accent2: { type: 'string' },
              accent3: { type: 'string' },
              accent4: { type: 'string' },
              accent5: { type: 'string' },
              accent6: { type: 'string' },
            },
          },
          slides: {
            type: 'array',
            description: '幻灯片页面定义数组（至少 1 页）',
            items: {
              type: 'object',
              properties: {
                background: {
                  type: 'string',
                  description: '页面背景：纯色 "#FAF7F2"、线性渐变 "#0F172A-#1E293B-135"、径向渐变 "radial:#1E293B-#0F172A-center" 或本地图片 "image:/abs/path.jpg"',
                },
                transition: {
                  type: 'string',
                  description: '页面转场：fade / morph / push-right / wipe / none 等',
                },
                notes: {
                  type: 'string',
                  description: '该页演讲者备注',
                },
                elements: {
                  type: 'array',
                  items: pptElementSchema,
                  description: '该页元素列表（按顺序绘制，背景卡片在前、文字与图标在后）',
                },
              },
            },
          },
        },
        required: ['path', 'slides'],
      },
    },
    _meta: {
      streamDisplay: {
        titleKey: 'ppt.generating_from_html',
        titleField: 'path',
        customProgress: (args) => {
          try {
            return Array.isArray(args.slides) ? JSON.stringify(args.slides).length : 0
          } catch {
            return 0
          }
        },
      },
    },
  } as ToolDefinitionWithMeta,
  {
    type: 'function',
    function: {
      name: 'ppt_read',
      description: `读取已有 PowerPoint（.pptx）或新版 WPS 演示（.dps/.dpt）的结构与文本内容，并在助手 Canvas 推送高保真预览。

返回带节点路径（如 \`/slide[1]\`、\`/slide[1]/shape[@id=5]\`、\`/slide[1]/table[@id=102]/tr[1..3]/tc[1..2]\`）的结构视图，可直接作为 \`ppt_edit\` 的定位依据。
- \`annotated\`：保留元素 \`name\`，表格给出行列、列宽与单元格路径范围，图表给出类型、标题、分类与系列摘要。
- \`outline\`：优先取标题占位符，缺失时在非纯数字 KPI 文本中按标题区与字号回退。
- \`text\`：纯文本视图（不含图表文字）。`,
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
            description: '视图模式：annotated（默认，含 name、表格路径范围与图表摘要）、outline（页标题大纲）、text（纯文本）',
          },
          start: {
            type: 'number',
            description: '起始页码（从 1 开始，可选，三种模式均支持）',
          },
          end: {
            type: 'number',
            description: '结束页码（可选，三种模式均支持）',
          },
          max_lines: {
            type: 'number',
            description: '最大返回行数（可选，三种模式均支持）',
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
      description: `直接修改已有 PowerPoint（.pptx）或新版 WPS 演示（.dps/.dpt），保留原始母版、配色、动画、图表与未触及页面。

特点与后果：
- 单次调用按顺序执行多条 operations 并立即落盘，同时刷新 Canvas 高保真预览。
- 覆盖本场对话开始前已存在的文件前，程序会先在旁边留下一份「原名.bak」原件。
- 支持文本替换、改形状/表格单元格、改页面背景与转场（\`set_slide\`）、向指定页新增原生元素（\`add_element\`：形状/图表/表格/连接线/图片/Mermaid）、克隆已有页版式（\`clone_slide\`）、移动/删除页面、改备注以及嵌入 Mermaid 流程图（\`add_diagram\`）。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '已有 PPT 文件路径（.pptx / .dps / .dpt）',
          },
          operations: {
            type: 'array',
            description: '按顺序执行的编辑操作列表（至少 1 项）',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['replace', 'set_shape', 'set_table_cell', 'set_slide', 'add_element', 'clone_slide', 'move_slide', 'delete', 'set_notes', 'add_diagram'],
                  description: '操作类型',
                },
                target: {
                  type: 'string',
                  description: 'replace 的作用域路径（默认 "/" 全文，可缩小到 "/slide[2]" 或 "/slide[2]/shape[1]"；replace 不覆盖图表文字）',
                },
                path: {
                  type: 'string',
                  description: '目标路径（用于 set_shape / set_table_cell / move_slide / delete；delete 删除被本页连接线引用的端点时会提示悬空连接线）',
                },
                find: { type: 'string', description: 'replace 查找文本或正则' },
                replace: { type: 'string', description: 'replace 替换文本' },
                regex: { type: 'boolean', description: 'replace 是否启用正则匹配（默认 false）' },
                text: { type: 'string', description: '新文本内容（set_shape / set_table_cell / set_notes）' },
                from: { type: 'string', description: 'clone_slide 要克隆的源页（如 "/slide[2]" 或 "2"）' },
                after: { type: 'string', description: 'clone_slide 插入到该页之后（正整数页码或 /slide[N]，越界会报错，与 before 互斥）' },
                before: { type: 'string', description: 'clone_slide 插入到该页之前（正整数页码或 /slide[N]，越界会报错，与 after 互斥）' },
                to: { type: 'string', description: 'move_slide 目标路径' },
                index: { type: 'number', description: '0-based 插入或移动索引' },
                slide: { type: 'string', description: '目标页码或路径（如 "1" 或 "/slide[1]"，用于 set_slide / add_element / set_notes / add_diagram）' },
                background: { type: 'string', description: '页面背景（set_slide：纯色 / 渐变 / 图片），或 Mermaid image 模式画布背景（add_diagram："transparent" 或 "#RRGGBB"）' },
                transition: { type: 'string', description: '页面转场：fade / morph / push-right / none 等（用于 set_slide）' },
                element: pptElementSchema,
                font: { type: 'string', description: '字体名称' },
                size: { type: 'number', description: '字号（磅）' },
                color: { type: 'string', description: '文字颜色（十六进制或颜色名）' },
                fill: { type: 'string', description: '形状或单元格填充色' },
                bold: { type: 'boolean', description: '加粗' },
                italic: { type: 'boolean', description: '斜体' },
                align: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: '对齐方式' },
                valign: { type: 'string', enum: ['top', 'middle', 'bottom'], description: '垂直对齐（set_shape）' },
                margin: { type: 'string', description: '形状内边距（set_shape，可为 0、单值或四值 l,t,r,b，非零值需带单位）' },
                line: { type: 'string', description: '边框/线条颜色（set_shape，如 "#E5E7EB" 或 "none"）' },
                line_width: { type: 'string', description: '边框/线条粗细（set_shape，需带单位，如 "1.5pt"）' },
                opacity: { type: 'number', description: '不透明度 0-100（set_shape）' },
                shadow: { type: 'string', description: '外阴影颜色（如 "#000000"、"rgba(0,0,0,0.5)"）或 "none"；不支持预设名（set_shape）' },
                rotation: { type: 'number', description: '顺时针旋转角度（set_shape）' },
                geometry: { type: 'string', description: '几何形状类型（set_shape）' },
                x: { type: 'string', description: '横坐标，需带单位 cm / mm / in / pt / px / emu（如 "2cm"）' },
                y: { type: 'string', description: '纵坐标，需带单位 cm / mm / in / pt / px / emu（如 "3cm"）' },
                width: { type: 'string', description: '宽度，需带单位 cm / mm / in / pt / px / emu（如 "15cm"）' },
                height: { type: 'string', description: '高度，需带单位 cm / mm / in / pt / px / emu（如 "10cm"）' },
                mermaid: { type: 'string', description: 'Mermaid 流程图/时序图语法源码（add_diagram；native 渲染不支持 <br/>、subgraph 与 %%{init}%% 指令，语法错误行会被静默忽略）' },
                render: { type: 'string', enum: ['native', 'auto', 'image'], description: 'Mermaid 渲染方式：native（原生矢量，矩形浅蓝/菱形浅黄）/ auto / image（位图，支持 dark 等主题）（add_diagram）' },
                theme: { type: 'string', description: 'Mermaid 配色主题（仅 render=image 生效；默认透明底，可配合 background）（add_diagram）' },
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
      description: `对 PowerPoint（.pptx / .dps）执行排版检查与 OpenXML 校验，可选生成多页缩略图联系表供视觉核验。

静态检查覆盖 shape / picture / table / connector 的画布越界（容差 0.5cm）、部分形状的文字对比度、内容溢出、图片拉伸变形与断链引用（表格溢出与 type=content 暂无产出）。开启 \`screenshot: true\` 时默认生成 2 列缩略图联系表并随结果返回。`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'PPT 文件路径（.pptx / .dps / .dpt）' },
          type: { type: 'string', enum: ['format', 'content', 'structure'], description: '问题类型过滤（可选）' },
          limit: { type: 'number', description: '最大返回问题条数（默认 30，最大 100；传 0 或负数按默认 30 处理）' },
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
- 批量模式：传 \`template\` + \`output_pattern\`（如 \`"输出/汇报-{{name}}.pptx"\`）+ \`records\`（对象数组，按名单批量出稿）

注意：支持 \`{{user.name}}\` 点号访问嵌套对象；直接以 \`{{key}}\` 引用对象/数组时会被序列化为单行 JSON。数据值中若包含 \`{{…}}\` 字面量，合并时会被当作占位符扫描（跨段拆分的占位符也可能漏替且不报错）。\`records\` 传空数组会报错。`,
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
  officecliRunTool,
]
