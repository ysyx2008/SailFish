/**
 * PPT 技能 - OfficeCLI 原生演示文稿编译器
 *
 * 将结构化 JSON 幻灯片定义编译为 `officecli batch` 命令序列，支持：
 * - 主题字体与配色方案（/theme）
 * - 纯色 / 线性渐变 / 径向渐变 / 图片铺底背景 + 幻灯片转场（fade / morph / push / wipe 等）
 * - 原生可编辑元素：shape（几何形状/卡片/文本框）、chart（原生图表）、table（原生表格）、
 *   connector（带箭头连接线，自动解析同页元素 name → 位置路径）、picture（图片 + 两步 alt）、
 *   diagram（Mermaid 原生矢量流程图/架构图）
 * - 演讲者备注（notes）
 * - 追加续写模式（mode="append" 直接基于已有 .pptx 末尾页码续写）
 */

import {
  OfficeCli,
  OfficeCliError,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'

export interface PptThemeSpec {
  heading_font?: string
  body_font?: string
  heading_font_ea?: string
  body_font_ea?: string
  dk1?: string
  lt1?: string
  dk2?: string
  lt2?: string
  accent1?: string
  accent2?: string
  accent3?: string
  accent4?: string
  accent5?: string
  accent6?: string
}

export interface PptShapeElement {
  type: 'shape'
  name?: string
  geometry?: string
  x?: string
  y?: string
  width?: string
  height?: string
  fill?: string
  opacity?: number
  line?: string
  line_width?: string
  shadow?: string
  rotation?: number | string
  text?: string
  font?: string
  size?: number | string
  color?: string
  bold?: boolean
  italic?: boolean
  align?: 'left' | 'center' | 'right' | 'justify'
  valign?: 'top' | 'middle' | 'bottom'
  margin?: string
  /** 高级透传属性（直接写入 officecli props，优先级低于显式字段或补充未列举属性） */
  props?: Record<string, string | number | boolean>
}

export interface PptChartSeries {
  name: string
  values: Array<number | string> | string
  color?: string
}

export interface PptChartElement {
  type: 'chart'
  name?: string
  chart_type: string
  title?: string
  categories?: string[] | string
  series: PptChartSeries[]
  x?: string
  y?: string
  width?: string
  height?: string
  axis_min?: number | string
  axis_max?: number | string
  legend?: string
  data_labels?: boolean | string
  colors?: string[] | string
  title_color?: string
  axis_color?: string
  legend_color?: string
  label_color?: string
  chart_fill?: string
  plot_fill?: string
  /** waterfall 正向柱色（"#RRGGBB"） */
  increase_color?: string
  /** waterfall 负向柱色（"#RRGGBB"） */
  decrease_color?: string
  /** waterfall 合计/小计柱色（"#RRGGBB"） */
  total_color?: string
  /** combo 图表使用次坐标轴的 1-based 系列索引（如 [2] 或 "2,3"） */
  secondary_axis?: number[] | string
  /** combo 图表各系列类型（如 ["column", "line"] 或 "column,line"） */
  combo_types?: string[] | string
  /** combo 图表主/次类型切分点（前 N 个系列使用主类型） */
  combo_split?: number
  props?: Record<string, string | number | boolean>
}

export interface PptTableElement {
  type: 'table'
  name?: string
  rows: string[][]
  x?: string
  y?: string
  width?: string
  height?: string
  header_fill?: string
  header_color?: string
  body_fill?: string
  body_color?: string
  style?: string
  col_widths?: string[] | string
  row_height?: string
  font?: string
  size?: number | string
  /** 高亮行（1-based，含表头，例如最后一行总计/本公司行） */
  highlight_row?: number
  highlight_fill?: string
  highlight_color?: string
  props?: Record<string, string | number | boolean>
}

export interface PptConnectorElement {
  type: 'connector'
  shape?: 'straight' | 'elbow' | 'curve' | string
  /** 起点元素名（同页 shape/picture/table/chart 的 name）或完整路径（如 /slide[1]/shape[1]） */
  from?: string
  /** 终点元素名或完整路径 */
  to?: string
  x?: string
  y?: string
  width?: string
  height?: string
  line?: string
  line_width?: string
  tail_end?: string
  head_end?: string
  props?: Record<string, string | number | boolean>
}

export interface PptPictureElement {
  type: 'picture'
  name?: string
  src: string
  alt?: string
  x?: string
  y?: string
  width?: string
  height?: string
  rotation?: number | string
  props?: Record<string, string | number | boolean>
}

export interface PptDiagramElement {
  type: 'diagram'
  mermaid: string
  render?: 'native' | 'auto' | 'image'
  theme?: string
  /** image 模式画布背景（"transparent" 或 "#RRGGBB"） */
  background?: string
  x?: string
  y?: string
  width?: string
  height?: string
  props?: Record<string, string | number | boolean>
}

export type PptElementSpec =
  | PptShapeElement
  | PptChartElement
  | PptTableElement
  | PptConnectorElement
  | PptPictureElement
  | PptDiagramElement

export interface PptSlideSpec {
  /** 纯色（#FAF7F2）、线性渐变（#0F172A-#1E293B-135）、径向渐变（radial:#1E293B-#0F172A-center）或本地图片（image:/abs/path.jpg） */
  background?: string
  /** 转场动画，如 fade / morph / push-right / wipe / none */
  transition?: string
  /** 演讲者备注 */
  notes?: string
  /** 页面元素列表（按顺序绘制：底层先放，顶层后放） */
  elements?: PptElementSpec[]
}

export interface SlideElementContext {
  shapeCount: number
  chartCount: number
  tableCount: number
  pictureCount: number
  connectorCount: number
  /** 同页元素 name → 位置路径（如 /slide[1]/shape[2]），绕过 OfficeCLI connector 不支持 @name= 的限制 */
  nameToPath: Map<string, string>
}

export function createSlideElementContext(): SlideElementContext {
  return {
    shapeCount: 0,
    chartCount: 0,
    tableCount: 0,
    pictureCount: 0,
    connectorCount: 0,
    nameToPath: new Map(),
  }
}

const SLIDE_WIDTH_CM = 33.87
const LENGTH_TOLERANCE_CM = 0.1

const KNOWN_CHART_KEYS = new Set([
  'type',
  'name',
  'chart_type',
  'title',
  'categories',
  'series',
  'x',
  'y',
  'width',
  'height',
  'axis_min',
  'axis_max',
  'legend',
  'data_labels',
  'colors',
  'title_color',
  'axis_color',
  'legend_color',
  'label_color',
  'chart_fill',
  'plot_fill',
  'increase_color',
  'decrease_color',
  'total_color',
  'secondary_axis',
  'combo_types',
  'combo_split',
  'props',
])

const KNOWN_CHART_SERIES_KEYS = new Set(['name', 'values', 'color'])

export function parseLengthToCm(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  const match = text.match(/^(-?\d+(?:\.\d+)?)\s*(cm|mm|in|pt|px|emu)$/i)
  if (!match) return null
  const num = Number(match[1])
  if (!Number.isFinite(num)) return null
  switch (match[2].toLowerCase()) {
    case 'cm': return num
    case 'mm': return num / 10
    case 'in': return num * 2.54
    case 'pt': return (num * 2.54) / 72
    case 'px': return (num * 2.54) / 96
    case 'emu': return num / 360000
    default: return null
  }
}

/** 拦截无单位的裸数值（如 x: "2"），防止 OfficeCLI 按原始 EMU 解析导致不可见 */
export function assertLengthHasUnit(
  raw: string | number | undefined,
  fieldLabel: string,
  opts?: { allowZero?: boolean; allowFourValues?: boolean }
): void {
  if (raw === undefined || raw === null) return
  const text = String(raw).trim()
  if (!text) return
  const parts = opts?.allowFourValues ? text.split(',').map(p => p.trim()) : [text]
  for (const part of parts) {
    if (!part) continue
    if (/^-?\d+(?:\.\d+)?$/.test(part)) {
      if (opts?.allowZero && Number(part) === 0) continue
      throw new OfficeCliError(
        `${fieldLabel} 缺少单位（当前值 "${part}" 会被当作 EMU 导致尺寸/位置异常），请加上 cm / mm / in / pt / px / emu 等单位`
      )
    }
  }
}

function splitList(raw: string[] | string): string[] {
  if (Array.isArray(raw)) return raw.map(v => String(v).trim())
  return String(raw).split(/[,;]/).map(v => v.trim()).filter(Boolean)
}

function formatChartColorSpec(color: string): string {
  return `:${color.trim().replace(/^#/, '')}`
}

function mergeExtraProps(
  target: Record<string, string>,
  extra?: Record<string, string | number | boolean>
): void {
  if (!extra || typeof extra !== 'object') return
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null) continue
    if (!(k in target)) {
      target[k] = String(v)
    }
  }
}

function compileThemeCommand(theme: PptThemeSpec): OfficeCliBatchCommand | null {
  const props: Record<string, string> = {}
  if (theme.heading_font) props.headingFont = theme.heading_font
  if (theme.body_font) props.bodyFont = theme.body_font
  if (theme.heading_font_ea) props['headingFont.ea'] = theme.heading_font_ea
  if (theme.body_font_ea) props['bodyFont.ea'] = theme.body_font_ea
  if (theme.dk1) props.dk1 = theme.dk1
  if (theme.lt1) props.lt1 = theme.lt1
  if (theme.dk2) props.dk2 = theme.dk2
  if (theme.lt2) props.lt2 = theme.lt2
  if (theme.accent1) props.accent1 = theme.accent1
  if (theme.accent2) props.accent2 = theme.accent2
  if (theme.accent3) props.accent3 = theme.accent3
  if (theme.accent4) props.accent4 = theme.accent4
  if (theme.accent5) props.accent5 = theme.accent5
  if (theme.accent6) props.accent6 = theme.accent6
  if (Object.keys(props).length === 0) return null
  return { command: 'set', path: '/theme', props }
}

function resolveEndpointRef(ref: string | undefined, ctx: SlideElementContext): string | undefined {
  if (!ref) return undefined
  const trimmed = ref.trim()
  if (!trimmed) return undefined
  // 已经是绝对路径或纯数字索引，直接透传
  if (trimmed.startsWith('/') || /^\d+$/.test(trimmed)) return trimmed
  // 匹配同页已注册的 name
  const mapped = ctx.nameToPath.get(trimmed)
  if (mapped) return mapped
  return trimmed
}

/**
 * 将单个元素编译为 1 条或多条 `officecli batch` 命令。
 * 可同时服务 `ppt_create`（整页构建）与 `ppt_edit`（向已有页面增补元素）。
 */
export function compilePptElementToBatch(
  slidePath: string,
  el: PptElementSpec,
  ctx: SlideElementContext
): OfficeCliBatchCommand[] {
  const cmds: OfficeCliBatchCommand[] = []

  switch (el.type) {
    case 'shape': {
      ctx.shapeCount += 1
      const shapePath = `${slidePath}/shape[${ctx.shapeCount}]`
      if (el.name?.trim()) {
        ctx.nameToPath.set(el.name.trim(), shapePath)
      }
      const props: Record<string, string> = {}
      if (el.name) props.name = el.name
      if (el.geometry) props.geometry = el.geometry
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'shape.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'shape.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'shape.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'shape.height')
        props.height = el.height
      }
      // 显式传 fill 则用之；纯文本框未传 fill 时默认 none，避免 OfficeCLI 套默认蓝底
      if (el.fill !== undefined) {
        props.fill = el.fill
      } else if (el.text !== undefined && !el.geometry) {
        props.fill = 'none'
      }
      // 未显式传 line 时默认 none，避免 OfficeCLI 给形状自动套默认蓝色边框
      if (el.line !== undefined) {
        props.line = el.line
      } else if (el.geometry !== 'line') {
        props.line = 'none'
      }
      if (el.line_width !== undefined) {
        assertLengthHasUnit(el.line_width, 'shape.line_width', { allowZero: true })
        props.lineWidth = el.line_width
      }
      if (el.opacity !== undefined) props.opacity = String(el.opacity)
      if (el.shadow !== undefined) props.shadow = el.shadow
      if (el.rotation !== undefined) props.rotation = String(el.rotation)
      if (el.text !== undefined) props.text = el.text
      if (el.font !== undefined) props.font = el.font
      if (el.size !== undefined) props.size = String(el.size)
      if (el.color !== undefined) props.color = el.color
      if (el.bold !== undefined) props.bold = String(el.bold)
      if (el.italic !== undefined) props.italic = String(el.italic)
      if (el.align !== undefined) props.align = el.align
      if (el.valign !== undefined) props.valign = el.valign
      if (el.margin !== undefined) {
        assertLengthHasUnit(el.margin, 'shape.margin', { allowZero: true, allowFourValues: true })
        props.margin = el.margin
      }
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'shape',
        props,
      })
      break
    }

    case 'chart': {
      if (!el.chart_type?.trim()) {
        throw new OfficeCliError('chart 元素必须指定 chart_type（如 column / bar / line / pie / doughnut / area）')
      }
      if (!Array.isArray(el.series) || el.series.length === 0) {
        throw new OfficeCliError('chart 元素必须提供至少一个 series 数据系列')
      }
      const unknownChartKeys = Object.keys(el as unknown as Record<string, unknown>).filter(
        k => !KNOWN_CHART_KEYS.has(k) && (el as unknown as Record<string, unknown>)[k] !== undefined
      )
      if (unknownChartKeys.length > 0) {
        throw new OfficeCliError(
          `chart 元素包含不支持的字段：${unknownChartKeys.join(', ')}（如要传 OfficeCLI 原生属性请放入 props；combo 次坐标轴请使用 secondary_axis）`
        )
      }
      const axisMinNum = el.axis_min !== undefined ? Number(el.axis_min) : undefined
      const axisMaxNum = el.axis_max !== undefined ? Number(el.axis_max) : undefined
      if (
        axisMinNum !== undefined &&
        axisMaxNum !== undefined &&
        Number.isFinite(axisMinNum) &&
        Number.isFinite(axisMaxNum) &&
        axisMinNum >= axisMaxNum
      ) {
        throw new OfficeCliError(`chart axis_min（${el.axis_min}）必须小于 axis_max（${el.axis_max}）`)
      }

      const categoryItems = el.categories !== undefined
        ? (Array.isArray(el.categories)
            ? el.categories.map(c => String(c).trim())
            : String(el.categories).split(',').map(c => c.trim()))
        : undefined
      const chartTypeTrimmed = el.chart_type.trim()
      if (/doughnut.*3d|3d.*doughnut/i.test(chartTypeTrimmed)) {
        throw new OfficeCliError(
          `OfficeCLI 不支持 3D 圆环图（${chartTypeTrimmed} 会被静默降级为 2D doughnut），请改用 doughnut 或 pie3d`
        )
      }
      if (/^stock/i.test(chartTypeTrimmed) && el.series.length !== 3 && el.series.length !== 4) {
        throw new OfficeCliError(
          `stock 图表需要 3 或 4 个系列（3 系列按 高/低/收；4 系列按 开/高/低/收），当前为 ${el.series.length} 个`
        )
      }
      if (/^(scatter|bubble)/i.test(chartTypeTrimmed) && categoryItems !== undefined) {
        const nonNumeric = categoryItems.filter(item => item === '' || !Number.isFinite(Number(item)))
        if (nonNumeric.length > 0) {
          throw new OfficeCliError(
            `${chartTypeTrimmed} 图表的 categories 在 OfficeCLI 中映射为数值 X 轴，非数值会静默变为 0：${nonNumeric.join(', ')}（请改为纯数字 X 值，或改用 line / column 等分类轴图表）`
          )
        }
      }

      el.series.forEach((s, idx) => {
        const unknownSeriesKeys = Object.keys(s as unknown as Record<string, unknown>).filter(
          k => !KNOWN_CHART_SERIES_KEYS.has(k) && (s as unknown as Record<string, unknown>)[k] !== undefined
        )
        if (unknownSeriesKeys.length > 0) {
          throw new OfficeCliError(
            `chart series[${idx + 1}] 包含不支持的字段：${unknownSeriesKeys.join(', ')}（如要指定次坐标轴请在 chart 上设 secondary_axis: [${idx + 1}]）`
          )
        }
        const valueItems = Array.isArray(s.values)
          ? s.values
          : String(s.values ?? '').split(',').map(v => v.trim()).filter(v => v !== '')
        if (valueItems.length === 0) {
          throw new OfficeCliError(`chart series[${idx + 1}]（${s.name ?? `Series ${idx + 1}`}）的 values 不能为空`)
        }
        if (categoryItems !== undefined && categoryItems.length > 0 && valueItems.length !== categoryItems.length) {
          throw new OfficeCliError(
            `chart series[${idx + 1}]（${s.name ?? `Series ${idx + 1}`}）的 values 数量（${valueItems.length}）与 categories 数量（${categoryItems.length}）不一致`
          )
        }
      })

      ctx.chartCount += 1
      const chartPath = `${slidePath}/chart[${ctx.chartCount}]`
      if (el.name?.trim()) {
        ctx.nameToPath.set(el.name.trim(), chartPath)
      }
      const props: Record<string, string> = {
        chartType: chartTypeTrimmed,
      }
      if (el.name) props.name = el.name
      if (el.title) props.title = el.title
      if (el.categories !== undefined) {
        props.categories = Array.isArray(el.categories) ? el.categories.join(',') : el.categories
      }
      el.series.forEach((s, idx) => {
        const n = idx + 1
        props[`series${n}.name`] = s.name ?? `Series ${n}`
        props[`series${n}.values`] = Array.isArray(s.values) ? s.values.join(',') : String(s.values ?? '')
        if (s.color) props[`series${n}.color`] = s.color
      })
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'chart.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'chart.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'chart.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'chart.height')
        props.height = el.height
      }
      if (el.axis_min !== undefined) props.axismin = String(el.axis_min)
      if (el.axis_max !== undefined) props.axismax = String(el.axis_max)
      if (el.legend !== undefined) props.legend = el.legend
      if (el.data_labels !== undefined) props.dataLabels = String(el.data_labels)
      if (el.colors !== undefined) {
        props.colors = Array.isArray(el.colors) ? el.colors.join(',') : el.colors
      }
      if (el.title_color?.trim()) props['title.color'] = el.title_color.trim()
      if (el.axis_color?.trim()) props.axisfont = formatChartColorSpec(el.axis_color)
      if (el.legend_color?.trim()) props.legendFont = formatChartColorSpec(el.legend_color)
      if (el.label_color?.trim()) props.labelfont = formatChartColorSpec(el.label_color)
      if (el.chart_fill?.trim()) props.chartareafill = el.chart_fill.trim()
      if (el.plot_fill?.trim()) props.plotFill = el.plot_fill.trim()
      if (el.increase_color?.trim()) props.increaseColor = el.increase_color.trim()
      if (el.decrease_color?.trim()) props.decreaseColor = el.decrease_color.trim()
      if (el.total_color?.trim()) props.totalColor = el.total_color.trim()
      if (el.secondary_axis !== undefined) {
        props.secondaryaxis = Array.isArray(el.secondary_axis)
          ? el.secondary_axis.join(',')
          : String(el.secondary_axis).trim()
      }
      if (el.combo_types !== undefined) {
        props.combotypes = Array.isArray(el.combo_types)
          ? el.combo_types.join(',')
          : String(el.combo_types).trim()
      }
      if (el.combo_split !== undefined) props.combosplit = String(el.combo_split)
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'chart',
        props,
      })
      break
    }

    case 'table': {
      if (!Array.isArray(el.rows) || el.rows.length === 0 || !Array.isArray(el.rows[0]) || el.rows[0].length === 0) {
        throw new OfficeCliError('table 元素必须提供非空二维 rows 数组')
      }
      const rowCount = el.rows.length
      const colCount = Math.max(...el.rows.map(r => (Array.isArray(r) ? r.length : 0)))
      if (colCount === 0) {
        throw new OfficeCliError('table 元素列数不能为 0')
      }
      ctx.tableCount += 1
      const tablePath = `${slidePath}/table[${ctx.tableCount}]`
      if (el.name?.trim()) {
        ctx.nameToPath.set(el.name.trim(), tablePath)
      }
      const props: Record<string, string> = {
        rows: String(rowCount),
        cols: String(colCount),
      }
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'table.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'table.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'table.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'table.height')
        props.height = el.height
      }
      if (el.header_fill) props.headerFill = el.header_fill
      if (el.body_fill) props.bodyFill = el.body_fill
      if (el.style) props.style = el.style
      if (el.row_height) {
        assertLengthHasUnit(el.row_height, 'table.row_height')
        props.rowHeight = el.row_height
      }
      if (el.col_widths !== undefined) {
        const widthItems = splitList(el.col_widths)
        widthItems.forEach((w, i) => assertLengthHasUnit(w, `table.col_widths[${i}]`))
        if (widthItems.length !== colCount) {
          throw new OfficeCliError(
            `table col_widths 数量（${widthItems.length}）与列数（${colCount}）不一致`
          )
        }
        const parsedCm = widthItems.map(parseLengthToCm)
        if (parsedCm.every((v): v is number => v !== null)) {
          if (parsedCm.some(v => v <= 0)) {
            throw new OfficeCliError('table col_widths 每列宽度必须大于 0')
          }
          const totalCm = parsedCm.reduce((sum, v) => sum + v, 0)
          if (totalCm > SLIDE_WIDTH_CM + LENGTH_TOLERANCE_CM) {
            throw new OfficeCliError(
              `table col_widths 合计宽度（${totalCm.toFixed(2)}cm）超出 16:9 画布宽度（${SLIDE_WIDTH_CM}cm）`
            )
          }
          const xCm = parseLengthToCm(el.x)
          if (xCm !== null && xCm + totalCm > SLIDE_WIDTH_CM + LENGTH_TOLERANCE_CM) {
            throw new OfficeCliError(
              `table 起点 x（${xCm.toFixed(2)}cm）加列宽合计（${totalCm.toFixed(2)}cm）超出 16:9 画布宽度（${SLIDE_WIDTH_CM}cm）`
            )
          }
          // 同步 width 与 colWidths 合计，避免 OfficeCLI 只改 gridCol 不改 a:ext cx
          props.width = `${Number(totalCm.toFixed(2))}cm`
        }
        props.colWidths = widthItems.join(',')
      }
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'table',
        props,
      })

      // 逐单元格写入文本与样式，彻底规避 data= 逗号/分号转义问题
      for (let r = 0; r < rowCount; r++) {
        const row = el.rows[r] ?? []
        const isHeader = r === 0
        const isHighlight = el.highlight_row !== undefined && el.highlight_row === r + 1
        for (let c = 0; c < colCount; c++) {
          const cellText = row[c] !== undefined && row[c] !== null ? String(row[c]) : ''
          const cellProps: Record<string, string> = { text: cellText }
          if (el.font) cellProps.font = el.font
          if (el.size !== undefined) cellProps.size = String(el.size)
          if (isHeader) {
            cellProps.bold = 'true'
            if (el.header_color) cellProps.color = el.header_color
            else if (el.header_fill) cellProps.color = '#FFFFFF'
          } else if (el.body_color && (!isHighlight || !el.highlight_fill)) {
            cellProps.color = el.body_color
          }
          if (isHighlight) {
            cellProps.bold = 'true'
            if (el.highlight_fill) cellProps.fill = el.highlight_fill
            if (el.highlight_color) cellProps.color = el.highlight_color
          }
          cmds.push({
            command: 'set',
            path: `${tablePath}/tr[${r + 1}]/tc[${c + 1}]`,
            props: cellProps,
          })
        }
      }
      break
    }

    case 'connector': {
      ctx.connectorCount += 1
      const props: Record<string, string> = {
        shape: el.shape || 'straight',
      }
      const fromRef = resolveEndpointRef(el.from, ctx)
      const toRef = resolveEndpointRef(el.to, ctx)
      if (fromRef && toRef && fromRef === toRef) {
        throw new OfficeCliError(`connector 不能自引用同一端点：${fromRef}`)
      }
      if (fromRef) props.from = fromRef
      if (toRef) props.to = toRef
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'connector.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'connector.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'connector.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'connector.height')
        props.height = el.height
      }
      if (el.line !== undefined) props.line = el.line
      if (el.line_width !== undefined) {
        assertLengthHasUnit(el.line_width, 'connector.line_width', { allowZero: true })
        props.lineWidth = el.line_width
      }
      if (el.tail_end !== undefined) {
        props.tailEnd = el.tail_end
      } else {
        props.tailEnd = 'triangle'
      }
      if (el.head_end !== undefined) props.headEnd = el.head_end
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'connector',
        props,
      })
      break
    }

    case 'picture': {
      if (!el.src?.trim()) {
        throw new OfficeCliError('picture 元素必须提供本地图片绝对路径 src')
      }
      ctx.pictureCount += 1
      const picPath = `${slidePath}/picture[${ctx.pictureCount}]`
      if (el.name?.trim()) {
        ctx.nameToPath.set(el.name.trim(), picPath)
      }
      const props: Record<string, string> = {
        src: el.src,
      }
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'picture.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'picture.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'picture.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'picture.height')
        props.height = el.height
      }
      if (el.rotation !== undefined) props.rotation = String(el.rotation)
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'picture',
        props,
      })
      // OfficeCLI picture alt 需要通过后续 set 写入
      if (el.alt?.trim()) {
        cmds.push({
          command: 'set',
          path: picPath,
          props: { alt: el.alt.trim() },
        })
      }
      break
    }

    case 'diagram': {
      if (!el.mermaid?.trim()) {
        throw new OfficeCliError('diagram 元素必须提供 mermaid 源码')
      }
      const props: Record<string, string> = {
        mermaid: el.mermaid,
        render: el.render || 'native',
      }
      if (el.x !== undefined) {
        assertLengthHasUnit(el.x, 'diagram.x')
        props.x = el.x
      }
      if (el.y !== undefined) {
        assertLengthHasUnit(el.y, 'diagram.y')
        props.y = el.y
      }
      if (el.width !== undefined) {
        assertLengthHasUnit(el.width, 'diagram.width')
        props.width = el.width
      }
      if (el.height !== undefined) {
        assertLengthHasUnit(el.height, 'diagram.height')
        props.height = el.height
      }
      if (el.theme) props.theme = el.theme
      if (el.background) props.background = el.background
      mergeExtraProps(props, el.props)

      cmds.push({
        command: 'add',
        parent: slidePath,
        type: 'diagram',
        props,
      })
      break
    }

    default: {
      const unknownType = (el as { type?: unknown }).type
      throw new OfficeCliError(`不支持的 PPT 元素类型：${String(unknownType)}`)
    }
  }

  return cmds
}

/**
 * 将多页幻灯片定义编译为单一 `officecli batch` 命令数组。
 * @param slides 幻灯片定义列表
 * @param startSlideIndex 1-based 起始页码（replace 为 1，append 为已有总页数 + 1）
 * @param theme 可选主题设置（通常仅新建时传入）
 */
export function compilePptSlidesToBatch(
  slides: PptSlideSpec[],
  startSlideIndex = 1,
  theme?: PptThemeSpec
): OfficeCliBatchCommand[] {
  if (!Array.isArray(slides) || slides.length === 0) {
    throw new OfficeCliError('slides 不能为空，至少需要 1 页幻灯片')
  }

  const commands: OfficeCliBatchCommand[] = []

  if (theme) {
    const themeCmd = compileThemeCommand(theme)
    if (themeCmd) commands.push(themeCmd)
  }

  slides.forEach((slide, idx) => {
    const slideIndex = startSlideIndex + idx
    const slidePath = `/slide[${slideIndex}]`
    const slideProps: Record<string, string> = {
      layout: 'blank',
    }
    if (slide.background) slideProps.background = slide.background
    if (slide.transition) slideProps.transition = slide.transition

    commands.push({
      command: 'add',
      parent: '/',
      type: 'slide',
      props: slideProps,
    })

    const ctx = createSlideElementContext()
    if (Array.isArray(slide.elements)) {
      for (const el of slide.elements) {
        commands.push(...compilePptElementToBatch(slidePath, el, ctx))
      }
    }

    if (slide.notes?.trim()) {
      commands.push({
        command: 'add',
        parent: slidePath,
        type: 'notes',
        props: { text: slide.notes.trim() },
      })
    }
  })

  return commands
}

/** 读取已有 PPTX 的当前总页数（用于 append 模式计算续写起始页码） */
export async function getPptSlideCount(cli: OfficeCli, filePath: string): Promise<number> {
  const root = await cli.get(filePath, '/')
  if (!root) return 0
  if (typeof root.childCount === 'number' && Number.isFinite(root.childCount)) {
    return root.childCount
  }
  if (Array.isArray(root.children)) {
    return root.children.filter(c => c.type === 'slide').length
  }
  return 0
}
