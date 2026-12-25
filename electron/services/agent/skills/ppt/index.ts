/**
 * PPT 技能：基于内置 OfficeCLI 的原生演示文稿创作、原位编辑、排版体检与套模板
 */

import { registerSkill } from '../registry'
import type { Skill } from '../types'
import { pptTools } from './tools'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('PptSkill')

const pptSkillContent = [
  '## 可用工具与分工（OfficeCLI 原生引擎）',
  '- `ppt_create`：从零新建或分批追加原生可编辑 `.pptx`（`mode: "replace"` / `"append"`），自动推送 Canvas 高保真预览。',
  '- `ppt_read`：读取已有 `.pptx` / `.dps` 带 `/slide[N]/shape[@id=M]` 路径的结构视图并推送预览。',
  '- `ppt_edit`：直接修改已有 `.pptx` / `.dps` 并保留原有母版、配色、动画与图表，支持改文字/表格/背景/转场、新增原生元素、克隆页版式、改备注与嵌入 Mermaid；写前自动留 `.bak`。',
  '- `ppt_inspect`：执行 OpenXML 校验与排版检查（对比度、溢出、图片变形、断链）；设 `screenshot: true` 可返回多页缩略图联系表 PNG 做视觉核验。',
  '- `ppt_merge_template`：向已有 `.pptx` / `.dps` 模板中的 `{{占位符}}` 填充单份或批量数据。',
  '- `officecli_run`（逃生舱）：仅用于主力工具未覆盖的长尾能力（如 `dump`/`raw-set`、底层节点查询或 `officecli` 新增子命令），不确定参数时先传 `["help", "pptx", ...]`。',
  '',
  '## 画布坐标系与绘制规则',
  '- 16:9 宽屏画布尺寸为 `33.87cm × 19.05cm`；左右留白约 `1.5cm`（可用内容宽 `30.87cm`），顶部标题区约 `1.2cm–3.4cm`，底部留白约 `1.2cm`。',
  '- `elements` 按数组顺序绘制：先放背景卡片/色块/图片，再放上层文字与指标，避免后放的填充形状遮挡文字。',
  '- 深色背景或深色卡片上的文字需显式设为浅色（如 `#FFFFFF` / `#E2E8F0`）。`chart` 与 `table` 未传文字色时默认深色字，`chart` 可设 `title_color` / `axis_color` / `legend_color` / `label_color` 与 `chart_fill` / `plot_fill`，`table` 可设 `body_fill` / `body_color`。',
  '- 长演示文稿（≥ 8 页）可分批生成：首批用 `mode: "replace"` 写前 4–5 页并设置 `theme`，后续用 `mode: "append"` 向同一 `path` 续写，避免单次输出被截断。',
  '',
  '## 视觉风格色板（按题材与受众选用，不局限于单一模板）',
  '同一份演示文稿围绕一套主色板保持统一（背景、主文字、次文字、主强调色、辅助色）：',
  '1. **暖纸杂志 / 编辑风**（品牌、设计、消费、人文）：背景 `#FAF7F2`，卡片 `#F0EAE1`，主字 `#1C1917`，次字 `#57534E`，强调 `#C2410C`（陶土红），封面可用深暖炭 `#1C1917-#292524-135`。',
  '2. **深色科技 / 极夜风**（AI、架构、开发者、发布会）：背景渐变 `#0B1120-#1E293B-135`，卡片 `#1E293B`（边框 `#334155`），主字 `#F8FAFC`，次字 `#CBD5E1`，强调 `#38BDF8`（青蓝）与 `#818CF8`（靛紫）。',
  '3. **瑞士极简 / 理性白**（季报、管理复盘、学术研究）：背景 `#FFFFFF`，卡片 `#F3F4F6`，细线 `#E5E7EB`，主字 `#111827`，次字 `#6B7280`，强调 `#DC2626`（国际红）或 `#1D4ED8`（克莱因蓝）。',
  '4. **森林生态 / 医疗健康**（ESG、生命科学、教育、农业）：背景 `#F4F7F5`，卡片 `#E6EFE9`，主字 `#1B4332`，次字 `#4A6659`，强调 `#2D6A4F` 与 `#D97706`（暖琥珀）。',
  '5. **高对比陶土 / 创意提案**（路演、活动、文化创意）：深底页 `#231917-#3B2823-135` + 奶油白字 `#FDF6EC`，浅底页 `#FFFBF5` + 砖红 `#D95D39` + 暖黄 `#E9C46A`。',
  '6. **经典商务 / 深海军**（传统金融、正式政务、财务汇报）：深底封面 `#1E2761-#0D1F35-180`，内容白底 `#FFFFFF`，卡片 `#F5F7FA`，主色 `#1E2761`，点缀 `#C9A227` 或 `#CADCFC`。',
  '',
  '## 常用原生元素与版式组合',
  '相邻两页交替版式结构有助于阅读节奏；每页字号通常为：标题 `32–44pt`、卡片主数字 `44–64pt`（`44pt` 单行框高扣除内边距后约需 `≥ 2.2cm`）、正文 `16–20pt`、来源脚注 `11–13pt`。',
  '- **封面 / 章节页**：线性或径向渐变底（或 `image:/abs/path` 铺底配半透明深色蒙层），搭配几何色带、大标题、副标题与日期元信息；可配 `transition: "fade"` 或 `"morph"`。',
  '- **图表 + 侧栏解读**：左侧原生 `chart`（宽约 `18–20cm`，增长/趋势折线图设 `axis_min: 0`），右侧 1 张解读卡片配 2–3 组关键数字与结论。',
  '- **3 列 / 4 列指标卡**：可用宽 `30.87cm`；3 列每卡宽 `9.78cm`（`x = 1.5 / 12.04 / 22.58cm`）；4 列每卡宽 `7.15cm`（`x = 1.5 / 9.41 / 17.32 / 25.23cm`）。',
  '- **2×2 四象限卡片**：上下两行、左右两列（每卡宽 `14.8cm`、高 `6.4cm`，`x = 1.5 / 17.57cm`，`y = 4.2 / 11.4cm`）。',
  '- **流程与架构**：圆角矩形（`name` 命名）+ `connector`（`from` / `to` 在 `ppt_create` 同页内可填元素 `name`，`ppt_edit.add_element` 需填路径，不可自引用），配色与字号可控且原生可编辑；`diamond` 内接文字区约为外接框 50%×50%。`diagram` 支持 Mermaid 流程图与 `sequenceDiagram`：`render: "native"` 为原生矢量（矩形浅蓝、菱形浅黄），不支持 `<br/>`、`subgraph` 与 `%%{init}%%`，语法错误行会被忽略；`render: "image"` 输出位图，支持 `theme: "dark"` 等主题，默认透明底，深色主题在浅页上需配合 `background`（如 `#0B1120`）。',
  '- **对比与明细表格**：原生 `table` 传二维 `rows`，可配 `header_fill` 与 `highlight_row` / `highlight_fill`（高亮行会自动加粗）。`col_widths` 数量需等于列数且 `x + 合计` 不超 `33.87cm`，编译层同步 `width`；`align`/`valign`/`margin` 在当前引擎下不生效。',
  '- **原生图表**：支持 `column` / `bar` / `line` / `pie` / `doughnut` / `area` / `scatter` / `bubble` / `radar` / `stock` / `combo` / `waterfall` / `funnel` / `treemap` / `sunburst` / `boxWhisker` / `histogram` / `pareto` 及 `stacked` / `percentStacked` / `3d` 修饰符（不支持 `doughnut3d`）。`scatter` / `bubble` 的 `categories` 映射为数值 X 轴（仅接受纯数字）；`stock` 需 3（高/低/收）或 4（开/高/低/收）系列；`boxWhisker` 每系列一箱且忽略 `categories`；`histogram` 仅用 `values`；`waterfall` 可设 `increase_color` / `decrease_color` / `total_color`；`combo` 可设 `secondary_axis` / `combo_types` / `combo_split`；气泡大小/环宽/标签位置字体/3D 视角需经 `props` 传入（`series1.bubbleSize` / `bubblescale` / `holesize` / `labelpos` / `labelfont` / `view3d` / `gapdepth` / `updownbars`）；`legend` 支持 `bottom` / `top` / `left` / `right` / `topRight` / `none`。',
  '- **坐标与单位**：位置/尺寸支持 `cm` / `mm` / `in` / `pt` / `px` / `emu`，非零裸数字会被拦截报错（避免被当作 EMU）；`margin` 允许传 `0` 或四值 `l,t,r,b`。形状 `props.gradient` 使用横杠分隔+末尾裸角度，`props.lineGradient` 使用逗号分隔+`angle=Ndeg`；`shadow` 仅接受颜色串或 `none`。',
  '- **原位编辑与合并边界**：`ppt_edit.replace` 不覆盖图表文字；`delete` 删除仍被本页连接线引用的端点时会提示悬空连接线；`clone_slide` 越界会报错；`table`/`connector`/`picture`/`diagram` 的自定义 `name` 不会被保留。`ppt_merge_template` 支持 `{{user.name}}` 点号访问嵌套对象，直接以 `{{key}}` 引用对象/数组时序列化为单行 JSON。',
  '',
  '## 生成后核验',
  '- `ppt_inspect(path, screenshot: true)` 返回 OpenXML 校验、静态问题与缩略图联系表。静态越界检查覆盖 `shape` / `picture` / `table` / `connector`（容差 `0.5cm`）；对比度检查目前仅覆盖部分 `shape` 场景（不包含浅底浅字如白底白字/白底浅灰、深卡片未写字色、渐变/背景图与图表/表格内部文字），表格溢出也未接入静态检查，`type: "content"` 暂无产出；这些项需结合截图核对。局部调整走 `ppt_edit`。',
].join('\n')

const pptSkill: Skill = {
  id: 'ppt',
  name: '幻灯片 / PPT',
  description:
    '制作与修改 PowerPoint / WPS 演示文稿，支持多风格排版、原生图表与流程图、排版检查和批量套模板，改已有文件不破坏原版式。',
  tools: pptTools,
  content: pptSkillContent,

  async init() {
    log.info('Initialized')
  },

  async cleanup() {
    log.info('Cleaned up')
  },
}

try {
  registerSkill(pptSkill)
} catch (error) {
  log.error('Failed to register:', error)
}

export { pptSkill }
export { executePptTool } from './executor'
