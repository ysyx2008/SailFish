/**
 * Excel 技能 - OfficeCLI 保结构原位编辑操作编译与执行
 * 不经由 ExcelJS 全量重写，保留原始工作簿的透视表、图表、条件格式、数据验证与自定义主题。
 */

import * as fs from 'fs'
import * as path from 'path'
import JSZip from 'jszip'
import {
  OfficeCli,
  OfficeCliError,
  extractOfficeCliBatchWarnings,
  formatPartialCommitRollbackMessage,
  stripOfficeCliBatchWarningLines,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'
import { renderExcelWorkbookPreviewHtml, type PreviewWorksheet } from './preview-html'

export type ExcelCellInput =
  | string
  | number
  | boolean
  | null
  | { formula: string }
  | { text: string }

export type ExcelEditOperation =
  | {
      op: 'set_cell'
      /** Sheet 名称（如 "Sheet1"） */
      sheet: string
      /** 单元格或区域坐标（如 "B2" 或 "A1:C3"） */
      cell: string
      value?: string | number | boolean
      /** 公式（可带或不带前导 =） */
      formula?: string
      type?: 'string' | 'number' | 'boolean'
      number_format?: string
      font?: string
      size?: number | string
      bold?: boolean
      italic?: boolean
      color?: string
      background?: string
      align?: 'left' | 'center' | 'right'
      wrap_text?: boolean
    }
  | {
      op: 'set_cells'
      /** Sheet 名称 */
      sheet: string
      /** 单元格键值映射，支持值、{ formula } 或 { text } */
      cells: Record<string, ExcelCellInput>
    }
  | {
      op: 'merge'
      sheet: string
      /** 合并区域（如 "A1:C1"） */
      range: string
      /** true 表示取消合并 */
      unmerge?: boolean
    }
  | {
      op: 'data_validation'
      sheet: string
      /** 目标区域（如 "B2:B100"） */
      range: string
      /** 验证类型 */
      dv_type: 'list' | 'whole' | 'decimal' | 'textlength' | 'custom'
      values?: string[]
      min?: number
      max?: number
      formula?: string
      prompt?: string
      error_message?: string
    }
  | {
      op: 'auto_filter'
      sheet: string
      /** 筛选范围（如 "A1:F100"） */
      range: string
    }
  | {
      op: 'conditional_format'
      sheet: string
      /** 条件格式范围（如 "C2:C50"） */
      range: string
      /** 规则类型（如 cellIs / dataBar / colorScale / topN / bottom / bottomPercent / containsText / duplicateValues / formula；兼容 bottomN） */
      rule_type: string
      operator?: string
      value?: string | number
      value2?: string | number
      /** 公式型条件格式表达式（用于 rule_type: "formula"，如 "=$B2>1000"） */
      formula?: string
      fill?: string
      bar_color?: string
      text?: string
      rank?: number
      percent?: boolean
      min_color?: string
      max_color?: string
      mid_color?: string
    }
  | {
      op: 'add_chart'
      sheet: string
      /** 图表类型（如 column / bar / line / pie / area / scatter / doughnut） */
      chart_type: string
      /** 数据源区域（如 "Sheet1!A1:C6" 或 "A1:C6"） */
      data_range: string
      /** 图表标题（可选） */
      title?: string
      /** 图表锚点位置（如 "E2:L18"，可选） */
      anchor?: string
      /** 分类轴标题（可选） */
      category_title?: string
      /** 数值轴标题（可选） */
      value_title?: string
    }
  | {
      op: 'add_pivottable'
      sheet: string
      /** 数据源区域（如 "Sheet1!A1:E100" 或 "A1:E100"） */
      source: string
      /** 放置锚点单元格（如 "G2"，省略则自动放数据源旁） */
      position?: string
      /** 透视表名称（可选） */
      name?: string
      /** 透视表样式名（如 "PivotStyleMedium9"，可选） */
      style?: string
      /** 行维度字段列表或逗号分隔字符串（如 ["地区", "品类"] 或 "地区,品类"） */
      rows?: string[] | string
      /** 列维度字段列表或逗号分隔字符串（可选） */
      cols?: string[] | string
      /** 筛选字段列表或逗号分隔字符串（可选） */
      filters?: string[] | string
      /** 值汇总字段列表或逗号分隔字符串（如 ["销售额:sum", "数量:count"]） */
      values?: string[] | string
      /** 默认聚合方式（sum / avg / count / max / min 等，可选） */
      aggregate?: string
      /** 布局模式（compact / outline / tabular，可选） */
      layout?: 'compact' | 'outline' | 'tabular'
      /** 总计显示（both / rows / cols / none，可选） */
      grand_totals?: string
      /** 小计显示（top / bottom / off，可选） */
      subtotals?: string
      /** 排序（asc / desc，可选） */
      sort?: 'asc' | 'desc'
    }
  | {
      op: 'add_sparkline'
      sheet: string
      /** 迷你图类型（line / column / winloss） */
      sparkline_type: 'line' | 'column' | 'winloss'
      /** 数据源区域（如 "B2:M2"） */
      data_range: string
      /** 目标单元格（如 "N2"） */
      location: string
      /** 系列主色（十六进制，如 "#4472C4"，可选） */
      color?: string
      /** 负值颜色（十六进制，可选） */
      negative_color?: string
      /** 折线迷你图是否显示数据点标记（可选） */
      markers?: boolean
    }
  | {
      op: 'add_comment'
      sheet: string
      /** 目标单元格坐标（如 "B2"） */
      cell: string
      /** 批注正文 */
      text: string
      /** 作者（可选） */
      author?: string
    }
  | {
      op: 'add_table'
      sheet: string
      /** 表格范围（如 "A1:D10"） */
      range: string
      /** 表格名称（可选，如 "SalesTable"） */
      name?: string
      header_row?: boolean
      total_row?: boolean
    }
  | {
      op: 'set_hyperlink'
      sheet: string
      /** 目标单元格坐标（如 "A2"） */
      cell: string
      /** 超链接地址（如 "https://..." 或 "#Sheet2!A1"；传 "none" 可移除） */
      url: string
      /** 悬停提示（可选） */
      tooltip?: string
    }
  | {
      op: 'insert_rows'
      sheet: string
      /** 在第几行之前插入（1-based） */
      at: number
      /** 插入行数（默认 1） */
      count?: number
    }
  | {
      op: 'delete_rows'
      sheet: string
      /** 起始行号（1-based，含） */
      from: number
      /** 结束行号（1-based，含） */
      to: number
    }
  | {
      op: 'sort'
      sheet: string
      /** 排序范围（如 "A1:D20"） */
      range: string
      /** 排序列字母（如 "A"、"B"） */
      column: string
      order?: 'asc' | 'desc'
      has_header?: boolean
    }
  | {
      op: 'add_sheet'
      name: string
    }
  | {
      op: 'rename_sheet'
      sheet: string
      new_name: string
    }
  | {
      op: 'delete_sheet'
      sheet: string
    }
  | {
      op: 'import_csv'
      sheet: string
      csv_path: string
    }
  | {
      op: 'delete'
      /** 节点路径（如 "/Sheet1/row[5]"、"/Sheet1/A5"） */
      path: string
    }

export interface ExcelEditSummary {
  totalOps: number
  succeededOps: number
  details: string[]
  warnings?: string[]
}

function sheetPath(name: string): string {
  const trimmed = name.trim()
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function cellPath(sheet: string, cell: string): string {
  return `${sheetPath(sheet)}/${cell.trim()}`
}

function normalizeFormula(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('=') ? trimmed.slice(1) : trimmed
}

export type LocalExcelOp = Extract<ExcelEditOperation, { op: 'sort' }>

/** 将 OfficeCLI / Node 写入权限异常翻译为可读中文，避免暴露内部临时文件名 */
export function formatExcelPermissionError(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : String(err)
  const code = (err as { code?: unknown } | null)?.code
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    /Access to the path\b.*is denied/i.test(raw) ||
    /permission denied/i.test(raw) ||
    /read-?only file system/i.test(raw)
  ) {
    return '文件为只读或当前无写入权限，请取消只读属性或放开写权限后重试。'
  }
  return null
}

function assertWritableTarget(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  try {
    fs.accessSync(filePath, fs.constants.W_OK)
  } catch (err) {
    const friendly = formatExcelPermissionError(err)
    throw new OfficeCliError(friendly || '文件无法写入，请检查文件权限或是否被其他程序占用。', 'permission_denied')
  }
}

function atomicWriteBuffer(filePath: string, buf: Buffer): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, buf)
  fs.renameSync(tmpPath, filePath)
}

function xmlEscapeAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 兜底修复 OfficeCLI v1.0.165 写中文 Sheet 名内部超链接（如 #数据!A1）时误写成外部关系的问题：
 * 将 <Relationship Type=".../hyperlink" Target="#..." TargetMode="External"/> 改写为
 * <hyperlink ref="..." location="..."/>（无 r:id）并移除孤立关系。
 */
export async function fixInternalHyperlinksForCjk(filePath: string): Promise<boolean> {
  const raw = fs.readFileSync(filePath)
  const zip = await JSZip.loadAsync(raw)
  let modified = false

  const relFiles = Object.keys(zip.files).filter(
    name => !zip.files[name].dir && /^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/i.test(name)
  )

  for (const relPath of relFiles) {
    const sheetName = path.basename(relPath, '.rels')
    const sheetPathInZip = `xl/worksheets/${sheetName}`
    if (!zip.files[sheetPathInZip]) continue

    const relXml = await zip.files[relPath].async('string')
    const internalTargets = new Map<string, string>()
    const relTagRe = /<Relationship\b([^>]*?)\/>/g
    let relMatch: RegExpExecArray | null
    while ((relMatch = relTagRe.exec(relXml)) !== null) {
      const attrs = relMatch[1]
      if (!/Type=["'][^"']*\/relationships\/hyperlink["']/i.test(attrs)) continue
      if (!/TargetMode=["']External["']/i.test(attrs)) continue
      const targetMatch = attrs.match(/Target=["'](#[^"']+)["']/i)
      const idMatch = attrs.match(/Id=["']([^"']+)["']/i)
      if (targetMatch && idMatch) {
        const location = targetMatch[1].slice(1)
        internalTargets.set(idMatch[1], location)
      }
    }

    if (internalTargets.size === 0) continue

    let sheetXml = await zip.files[sheetPathInZip].async('string')
    const removedIds = new Set<string>()

    sheetXml = sheetXml.replace(/<((?:\w+:)?hyperlink)\b([^>]*?)\/>/g, (full, tag: string, attrs: string) => {
      const idMatch = attrs.match(/r:id=["']([^"']+)["']/i)
      if (!idMatch) return full
      const location = internalTargets.get(idMatch[1])
      if (!location) return full
      removedIds.add(idMatch[1])
      modified = true
      const refMatch = attrs.match(/\bref=["']([^"']+)["']/i)
      const tooltipMatch = attrs.match(/\btooltip=["']([^"']*)["']/i)
      const displayMatch = attrs.match(/\bdisplay=["']([^"']*)["']/i)
      const parts = [
        refMatch ? `ref="${refMatch[1]}"` : '',
        `location="${xmlEscapeAttr(location)}"`,
        tooltipMatch ? `tooltip="${tooltipMatch[1]}"` : '',
        displayMatch ? `display="${displayMatch[1]}"` : '',
      ].filter(Boolean)
      return `<${tag} ${parts.join(' ')} />`
    })

    if (removedIds.size > 0) {
      const newRelXml = relXml.replace(/<Relationship\b([^>]*?)\/>/g, (full, attrs: string) => {
        const idMatch = attrs.match(/Id=["']([^"']+)["']/i)
        if (idMatch && removedIds.has(idMatch[1])) return ''
        return full
      })
      zip.file(sheetPathInZip, sheetXml)
      zip.file(relPath, newRelXml)
    }
  }

  if (modified) {
    const outBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    atomicWriteBuffer(filePath, outBuf)
  }
  return modified
}

/**
 * 兜底规范化 OfficeCLI v1.0.165 add_pivottable 写入的非标包路径：
 * 将包根 pivotCache/... 迁入 xl/pivotCache/... 并同步更新 rels 与 [Content_Types].xml。
 */
export async function normalizePivotCachePaths(filePath: string): Promise<boolean> {
  const raw = fs.readFileSync(filePath)
  const zip = await JSZip.loadAsync(raw)
  const rootEntries = Object.keys(zip.files).filter(
    name => !zip.files[name].dir && name.startsWith('pivotCache/')
  )
  if (rootEntries.length === 0) return false

  for (const oldPath of rootEntries) {
    const content = await zip.files[oldPath].async('nodebuffer')
    zip.remove(oldPath)
    zip.file(`xl/${oldPath}`, content)
  }

  const patchTarget = (xml: string): string =>
    xml
      .replace(/Target=(["'])\/pivotCache\//g, 'Target=$1/xl/pivotCache/')
      .replace(/Target=(["'])\.\.\/\.\.\/pivotCache\//g, 'Target=$1../pivotCache/')
      .replace(/PartName=(["'])\/pivotCache\//g, 'PartName=$1/xl/pivotCache/')

  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir) continue
    if (
      name === '[Content_Types].xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      /^xl\/pivotTables\/_rels\/.*\.rels$/i.test(name) ||
      /^xl\/pivotCache\/_rels\/.*\.rels$/i.test(name)
    ) {
      const xml = await zip.files[name].async('string')
      const updated = patchTarget(xml)
      if (updated !== xml) {
        zip.file(name, updated)
      }
    }
  }

  const outBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  atomicWriteBuffer(filePath, outBuf)
  return true
}

export async function applyExcelEditOperations(
  cli: OfficeCli,
  filePath: string,
  operations: ExcelEditOperation[],
  resolveFilePath: (p: string) => string,
  applyLocalOp?: (op: LocalExcelOp) => Promise<string>
): Promise<ExcelEditSummary> {
  if (operations.length === 0) {
    return { totalOps: 0, succeededOps: 0, details: [] }
  }

  assertWritableTarget(filePath)

  const details: string[] = []
  const warnings: string[] = []
  let pendingBatch: OfficeCliBatchCommand[] = []
  let committedCount = 0
  let needsInternalHyperlinkFix = false
  let needsPivotCacheNormalize = false

  const runPostWriteFixes = async () => {
    if (!needsInternalHyperlinkFix && !needsPivotCacheNormalize) return
    await cli.closeQuietly(filePath)
    if (needsInternalHyperlinkFix) {
      await fixInternalHyperlinksForCjk(filePath)
      needsInternalHyperlinkFix = false
    }
    if (needsPivotCacheNormalize) {
      await normalizePivotCachePaths(filePath)
      needsPivotCacheNormalize = false
    }
  }

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return
    const batchSize = pendingBatch.length
    const res = await cli.batch(filePath, pendingBatch)
    committedCount += batchSize
    warnings.push(...extractOfficeCliBatchWarnings(res))
    for (const item of res.results) {
      if (!item.output) continue
      const cleaned = stripOfficeCliBatchWarningLines(item.output)
      if (cleaned) details.push(cleaned)
    }
    pendingBatch = []
  }

  const getCurrentSheetRowCount = async (sheetName: string): Promise<number> => {
    await flushBatch()
    await runPostWriteFixes()
    await cli.closeQuietly(filePath)
    const wb = await loadExcelWorkbookForRead(filePath)
    const ws = wb.getWorksheet(sheetName)
    if (!ws) {
      throw new OfficeCliError(`找不到 Sheet "${sheetName}"`)
    }
    return ws.rowCount
  }

  try {
    for (const op of operations) {
      switch (op.op) {
        case 'set_cell': {
          if (!op.sheet?.trim() || !op.cell?.trim()) {
            throw new OfficeCliError('set_cell 操作必须提供 sheet 与 cell')
          }
          const props: Record<string, string> = {}
          if (op.formula !== undefined) {
            props.formula = normalizeFormula(op.formula)
          } else if (op.value !== undefined) {
            props.value = String(op.value)
            if (!op.type && typeof op.value === 'boolean') {
              props.type = 'boolean'
            }
          }
          if (op.type) props.type = op.type
          if (op.number_format !== undefined) props.numberformat = op.number_format
          if (op.font !== undefined) props['font.name'] = op.font
          if (op.size !== undefined) props['font.size'] = String(op.size)
          if (op.bold !== undefined) props.bold = String(op.bold)
          if (op.italic !== undefined) props.italic = String(op.italic)
          if (op.color !== undefined) props['font.color'] = op.color
          if (op.background !== undefined) props.fill = op.background
          if (op.align !== undefined) props.align = op.align
          if (op.wrap_text !== undefined) props['alignment.wrapText'] = String(op.wrap_text)
          if (Object.keys(props).length === 0) {
            throw new OfficeCliError(`set_cell(${op.sheet}!${op.cell}) 至少需要提供一个要修改的属性`)
          }
          pendingBatch.push({
            command: 'set',
            path: cellPath(op.sheet, op.cell),
            props,
          })
          break
        }

        case 'set_cells': {
          if (!op.sheet?.trim()) {
            throw new OfficeCliError('set_cells 操作必须提供 sheet')
          }
          const entries = Object.entries(op.cells || {})
          if (entries.length === 0) {
            throw new OfficeCliError(`set_cells(${op.sheet}) 的 cells 不能为空`)
          }
          for (const [ref, val] of entries) {
            const props: Record<string, string> = {}
            if (val && typeof val === 'object' && 'formula' in val) {
              props.formula = normalizeFormula(String(val.formula))
            } else if (val && typeof val === 'object' && 'text' in val) {
              props.value = String(val.text)
              props.type = 'string'
            } else if (val === null || val === undefined) {
              props.value = ''
            } else if (typeof val === 'boolean') {
              props.value = String(val)
              props.type = 'boolean'
            } else {
              props.value = String(val)
            }
            pendingBatch.push({
              command: 'set',
              path: cellPath(op.sheet, ref),
              props,
            })
          }
          break
        }

        case 'merge': {
          if (!op.sheet?.trim() || !op.range?.trim()) {
            throw new OfficeCliError('merge 操作必须提供 sheet 与 range')
          }
          pendingBatch.push({
            command: 'set',
            path: cellPath(op.sheet, op.range),
            props: { merge: op.unmerge ? 'false' : 'true' },
          })
          break
        }

        case 'data_validation': {
          if (!op.sheet?.trim() || !op.range?.trim() || !op.dv_type) {
            throw new OfficeCliError('data_validation 操作必须提供 sheet、range 与 dv_type')
          }
          const props: Record<string, string> = {
            type: op.dv_type,
            ref: op.range.trim(),
            allowBlank: 'true',
            showError: 'true',
          }
          if (op.dv_type === 'list') {
            if (!op.values || op.values.length === 0) {
              throw new OfficeCliError('data_validation(list) 必须提供非空 values')
            }
            props.formula1 = op.values.join(',')
          } else if (op.dv_type === 'custom') {
            if (!op.formula) {
              throw new OfficeCliError('data_validation(custom) 必须提供 formula')
            }
            props.formula1 = normalizeFormula(op.formula)
          } else {
            if (op.min !== undefined && op.max !== undefined) {
              props.operator = 'between'
              props.formula1 = String(op.min)
              props.formula2 = String(op.max)
            } else if (op.min !== undefined) {
              props.operator = 'greaterThanOrEqual'
              props.formula1 = String(op.min)
            } else if (op.max !== undefined) {
              props.operator = 'lessThanOrEqual'
              props.formula1 = String(op.max)
            }
          }
          if (op.prompt) {
            props.showInput = 'true'
            props.promptTitle = '输入提示'
            props.prompt = op.prompt
          }
          if (op.error_message) {
            props.error = op.error_message
          }
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'validation',
            props,
          })
          break
        }

        case 'auto_filter': {
          if (!op.sheet?.trim() || !op.range?.trim()) {
            throw new OfficeCliError('auto_filter 操作必须提供 sheet 与 range')
          }
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'autofilter',
            props: { range: op.range.trim() },
          })
          break
        }

        case 'conditional_format': {
          if (!op.sheet?.trim() || !op.range?.trim() || !op.rule_type?.trim()) {
            throw new OfficeCliError('conditional_format 操作必须提供 sheet、range 与 rule_type')
          }
          const rawRuleType = op.rule_type.trim()
          // OfficeCLI help 列出了 bottomN，但运行时只接受 bottom（见 v1.0.165 实测）
          const normalizedRuleType = rawRuleType.toLowerCase() === 'bottomn' ? 'bottom' : rawRuleType
          const props: Record<string, string> = {
            type: normalizedRuleType,
            ref: op.range.trim(),
          }
          if (op.operator) props.operator = op.operator
          if (op.value !== undefined) props.value = String(op.value)
          if (op.value2 !== undefined) props.value2 = String(op.value2)
          if (op.formula !== undefined) props.formula = normalizeFormula(op.formula)
          if (op.fill) props.fill = op.fill
          if (op.bar_color) props.color = op.bar_color
          if (op.text !== undefined) props.text = op.text
          if (op.rank !== undefined) props.rank = String(op.rank)
          if (op.percent !== undefined) props.percent = String(op.percent)
          if (op.min_color) props.minColor = op.min_color
          if (op.max_color) props.maxColor = op.max_color
          if (op.mid_color) props.midColor = op.mid_color
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'conditionalformatting',
            props,
          })
          break
        }

        case 'add_chart': {
          if (!op.sheet?.trim() || !op.chart_type?.trim() || !op.data_range?.trim()) {
            throw new OfficeCliError('add_chart 操作必须提供 sheet、chart_type 与 data_range')
          }
          const dataRange = op.data_range.includes('!')
            ? op.data_range.trim()
            : `${op.sheet.trim()}!${op.data_range.trim()}`
          const props: Record<string, string> = {
            chartType: op.chart_type.trim(),
            dataRange,
          }
          if (op.title) props.title = op.title
          if (op.anchor) props.anchor = op.anchor
          if (op.category_title) props.catTitle = op.category_title
          if (op.value_title) props.axistitle = op.value_title
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'chart',
            props,
          })
          break
        }

        case 'add_pivottable': {
          if (!op.sheet?.trim() || !op.source?.trim()) {
            throw new OfficeCliError('add_pivottable 操作必须提供 sheet 与 source')
          }
          const source = op.source.includes('!')
            ? op.source.trim()
            : `${op.sheet.trim()}!${op.source.trim()}`
          const joinFieldList = (v?: string[] | string): string | undefined => {
            if (Array.isArray(v)) {
              const items = v.map(s => String(s).trim()).filter(Boolean)
              return items.length > 0 ? items.join(',') : undefined
            }
            return typeof v === 'string' && v.trim() ? v.trim() : undefined
          }
          const props: Record<string, string> = { source }
          if (op.position?.trim()) props.position = op.position.trim()
          if (op.name?.trim()) props.name = op.name.trim()
          if (op.style?.trim()) props.style = op.style.trim()
          const rows = joinFieldList(op.rows)
          const cols = joinFieldList(op.cols)
          const filters = joinFieldList(op.filters)
          const values = joinFieldList(op.values)
          if (rows) props.rows = rows
          if (cols) props.cols = cols
          if (filters) props.filters = filters
          if (values) props.values = values
          if (op.aggregate?.trim()) props.aggregate = op.aggregate.trim()
          if (op.layout) props.layout = op.layout
          if (op.grand_totals?.trim()) props.grandTotals = op.grand_totals.trim()
          if (op.subtotals?.trim()) props.subtotals = op.subtotals.trim()
          if (op.sort) props.sort = op.sort
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'pivottable',
            props,
          })
          needsPivotCacheNormalize = true
          break
        }

        case 'add_sparkline': {
          if (!op.sheet?.trim() || !op.sparkline_type || !op.data_range?.trim() || !op.location?.trim()) {
            throw new OfficeCliError('add_sparkline 操作必须提供 sheet、sparkline_type、data_range 与 location')
          }
          const props: Record<string, string> = {
            type: op.sparkline_type,
            dataRange: op.data_range.trim(),
            location: op.location.trim(),
          }
          if (op.color?.trim()) props.color = op.color.trim()
          if (op.negative_color?.trim()) props.negativeColor = op.negative_color.trim()
          if (op.markers !== undefined) props.markers = String(op.markers)
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'sparkline',
            props,
          })
          break
        }

        case 'add_comment': {
          if (!op.sheet?.trim() || !op.cell?.trim() || !op.text?.trim()) {
            throw new OfficeCliError('add_comment 操作必须提供 sheet、cell 与 text')
          }
          const props: Record<string, string> = {
            ref: op.cell.trim(),
            text: op.text,
          }
          if (op.author) props.author = op.author
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'comment',
            props,
          })
          break
        }

        case 'add_table': {
          if (!op.sheet?.trim() || !op.range?.trim()) {
            throw new OfficeCliError('add_table 操作必须提供 sheet 与 range')
          }
          const props: Record<string, string> = {
            ref: op.range.trim(),
          }
          if (op.name) props.displayName = op.name
          if (op.header_row !== undefined) props.headerRow = String(op.header_row)
          if (op.total_row !== undefined) props.totalRow = String(op.total_row)
          pendingBatch.push({
            command: 'add',
            parent: sheetPath(op.sheet),
            type: 'table',
            props,
          })
          break
        }

        case 'set_hyperlink': {
          if (!op.sheet?.trim() || !op.cell?.trim() || !op.url?.trim()) {
            throw new OfficeCliError('set_hyperlink 操作必须提供 sheet、cell 与 url')
          }
          const url = op.url.trim()
          const props: Record<string, string> = {
            link: url,
          }
          if (op.tooltip) props.tooltip = op.tooltip
          pendingBatch.push({
            command: 'set',
            path: cellPath(op.sheet, op.cell),
            props,
          })
          if (url.startsWith('#')) {
            needsInternalHyperlinkFix = true
          }
          break
        }

        case 'insert_rows': {
          if (!op.sheet?.trim()) {
            throw new OfficeCliError('insert_rows 操作必须提供 sheet')
          }
          const count = op.count ?? 1
          if (!Number.isInteger(op.at) || op.at < 1 || !Number.isInteger(count) || count < 1) {
            throw new OfficeCliError(`insert_rows 参数无效：at=${op.at}, count=${count}`)
          }
          if (count > 1000) {
            throw new OfficeCliError(`insert_rows 单次插入行数超出上限：count=${count}（最大 1000）`)
          }
          const sheetName = op.sheet.trim()
          const rowCount = await getCurrentSheetRowCount(sheetName)
          if (op.at > rowCount + 1) {
            throw new OfficeCliError(
              `insert_rows 位置越界：工作表 "${sheetName}" 当前共 ${rowCount} 行，at=${op.at} 不能超过 ${rowCount + 1}`
            )
          }
          // officecli add row 的 index 为 0-based，原生保留图表/迷你图并联动公式、合并、表格、条件格式与数据验证范围
          for (let i = 0; i < count; i++) {
            pendingBatch.push({
              command: 'add',
              parent: sheetPath(op.sheet),
              type: 'row',
              index: op.at - 1,
            })
          }
          break
        }

        case 'delete_rows': {
          if (!op.sheet?.trim()) {
            throw new OfficeCliError('delete_rows 操作必须提供 sheet')
          }
          if (!Number.isInteger(op.from) || !Number.isInteger(op.to) || op.from < 1 || op.to < op.from) {
            throw new OfficeCliError(`delete_rows 范围无效：${op.from}-${op.to}`)
          }
          const sheetName = op.sheet.trim()
          const rowCount = await getCurrentSheetRowCount(sheetName)
          if (rowCount === 0 || op.from > rowCount || op.to > rowCount) {
            throw new OfficeCliError(
              `delete_rows 范围越界：工作表 "${sheetName}" 当前共 ${rowCount} 行，无法删除第 ${op.from}-${op.to} 行`
            )
          }
          // 从末行倒序删除，避免前序删行引起后续行号偏移；原生保留图表/迷你图并联动范围
          for (let r = op.to; r >= op.from; r--) {
            pendingBatch.push({
              command: 'remove',
              path: `${sheetPath(op.sheet)}/row[${r}]`,
            })
          }
          break
        }

        case 'sort': {
          if (!applyLocalOp) {
            throw new OfficeCliError(`当前上下文未提供 ${op.op} 处理器`)
          }
          await flushBatch()
          await runPostWriteFixes()
          const msg = await applyLocalOp(op)
          committedCount += 1
          details.push(msg)
          break
        }

        case 'add_sheet': {
          if (!op.name?.trim()) {
            throw new OfficeCliError('add_sheet 操作必须提供 name')
          }
          pendingBatch.push({
            command: 'add',
            parent: '/',
            type: 'sheet',
            props: { name: op.name },
          })
          break
        }

        case 'rename_sheet': {
          if (!op.sheet?.trim() || !op.new_name?.trim()) {
            throw new OfficeCliError('rename_sheet 操作必须提供 sheet 与 new_name')
          }
          pendingBatch.push({
            command: 'set',
            path: sheetPath(op.sheet),
            props: { name: op.new_name },
          })
          break
        }

        case 'delete_sheet': {
          if (!op.sheet?.trim()) {
            throw new OfficeCliError('delete_sheet 操作必须提供 sheet')
          }
          pendingBatch.push({
            command: 'remove',
            path: sheetPath(op.sheet),
          })
          break
        }

        case 'import_csv': {
          if (!op.sheet?.trim() || !op.csv_path?.trim()) {
            throw new OfficeCliError('import_csv 操作必须提供 sheet 与 csv_path')
          }
          await flushBatch()
          const resolvedCsv = resolveFilePath(op.csv_path)
          if (!fs.existsSync(resolvedCsv)) {
            throw new OfficeCliError(`CSV 文件不存在：${resolvedCsv}`)
          }
          const msg = await cli.importCsv(filePath, sheetPath(op.sheet), resolvedCsv)
          committedCount += 1
          details.push(msg)
          break
        }

        case 'delete': {
          if (!op.path?.trim()) {
            throw new OfficeCliError('delete 操作必须提供 path')
          }
          pendingBatch.push({
            command: 'remove',
            path: op.path,
          })
          break
        }

        default: {
          const unknownOp = (op as { op?: unknown }).op
          throw new OfficeCliError(`不支持的 Excel 编辑操作类型：${String(unknownOp)}`)
        }
      }
    }

    await flushBatch()
    await runPostWriteFixes()
  } catch (err) {
    const friendlyPerm = formatExcelPermissionError(err)
    const msg = friendlyPerm ?? (err instanceof Error ? err.message : String(err))
    const code = friendlyPerm ? 'permission_denied' : (err instanceof OfficeCliError ? err.code : undefined)
    const suggestion = err instanceof OfficeCliError ? err.suggestion : undefined
    if (committedCount > 0) {
      throw new OfficeCliError(formatPartialCommitRollbackMessage(msg, committedCount), code, suggestion)
    }
    if (friendlyPerm) {
      throw new OfficeCliError(friendlyPerm, code, suggestion)
    }
    throw err
  }

  return {
    totalOps: operations.length,
    succeededOps: operations.length,
    details,
    ...(warnings.length > 0 ? { warnings: Array.from(new Set(warnings)) } : {}),
  }
}

/**
 * 只读加载磁盘 .xlsx/.et 并生成 Canvas 表格预览 HTML。
 * 兼容 OpenXML SDK（含 OfficeCLI）生成的带 x:/ap: 命名空间前缀的工作簿（仅在内存副本中规范，不触碰原文件）。
 */
/** 兼容 ESM（Vite/Vitest）与 CJS（CLI tsx）动态导入 exceljs */
export async function loadExcelJs(): Promise<typeof import('exceljs')> {
  const mod = await import('exceljs')
  const candidate = mod as unknown as { Workbook?: unknown; default?: typeof import('exceljs') }
  return (typeof candidate.Workbook === 'function'
    ? mod
    : candidate.default ?? mod) as unknown as typeof import('exceljs')
}

/**
 * 兼容加载磁盘上的 .xlsx/.et/.ett 工作簿（仅在内存副本中规范化，绝不改动原文件或写回磁盘）：
 * ExcelJS 对绝对 OPC 路径、非规范批注/VML 文件名及 x:/ap: 命名空间会抛错，命中 catch 后在此统一规整。
 * 1. 兼容 OpenXML SDK / OfficeCLI 的 x:/ap: 命名空间前缀
 * 2. 兼容工作表关系中的绝对 OPC 路径（/xl/comments*.xml、/xl/tables/table*.xml、/xl/drawings/*）
 * 3. 兼容非规范批注 XML 路径（如 openpyxl 3.1 的 xl/comments/comment1.xml → xl/comments1.xml）
 * 4. 兼容非规范 VML 批注文件名（如 vmldrawing.vml → vmlDrawing1.vml，匹配 ExcelJS 正则）
 */
function resolveWorksheetRelTargetToZipPath(target: string): string {
  const trimmed = target.trim()
  if (trimmed.startsWith('/')) {
    return path.posix.normalize(trimmed.slice(1))
  }
  return path.posix.normalize(path.posix.join('xl/worksheets', trimmed))
}

async function normalizeXlsxZipForExcelJs(zip: JSZip): Promise<void> {
  const usedVmlIndices = new Set<number>()
  const nonCanonicalVmls: string[] = []
  const usedCommentIndices = new Set<number>()
  const nonCanonicalComments = new Set<string>()
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir) continue
    const canonicalComment = name.match(/^xl\/comments(\d+)\.xml$/)
    if (canonicalComment) {
      usedCommentIndices.add(Number(canonicalComment[1]))
      continue
    }
    if (/^xl\/comments\/[^/]+\.xml$/i.test(name)) {
      nonCanonicalComments.add(name)
    }
    const canonical = name.match(/^xl\/drawings\/vmlDrawing(\d+)\.vml$/)
    if (canonical) {
      usedVmlIndices.add(Number(canonical[1]))
      continue
    }
    const otherVml = name.match(/^xl\/drawings\/([^/]+\.vml)$/)
    if (otherVml) {
      nonCanonicalVmls.push(otherVml[1])
    }
  }

  // 同时从工作表关系中收集任意指向非规范路径的 comments 部件（如 xl/comment1.xml）
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir || !/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name)) continue
    const rels = await zip.files[name].async('string')
    const relTagRe = /<Relationship\b([^>]*?)\/>/g
    let relMatch: RegExpExecArray | null
    while ((relMatch = relTagRe.exec(rels)) !== null) {
      const attrs = relMatch[1]
      if (!/Type=["'][^"']*\/relationships\/comments["']/i.test(attrs)) continue
      const targetMatch = attrs.match(/Target=["']([^"']+)["']/i)
      if (!targetMatch) continue
      const zipPath = resolveWorksheetRelTargetToZipPath(targetMatch[1])
      if (zip.files[zipPath] && !zip.files[zipPath].dir && !/^xl\/comments\d+\.xml$/.test(zipPath)) {
        nonCanonicalComments.add(zipPath)
      }
    }
  }

  const commentRenameMap = new Map<string, string>()
  let nextCommentIdx = 1
  for (const oldPath of Array.from(nonCanonicalComments).sort()) {
    while (usedCommentIndices.has(nextCommentIdx)) nextCommentIdx += 1
    const newFileName = `comments${nextCommentIdx}.xml`
    usedCommentIndices.add(nextCommentIdx)
    const content = await zip.files[oldPath].async('nodebuffer')
    zip.remove(oldPath)
    zip.file(`xl/${newFileName}`, content)
    commentRenameMap.set(oldPath, newFileName)
  }

  const vmlRenameMap = new Map<string, string>()
  let nextIdx = 1
  for (const oldFileName of nonCanonicalVmls.sort()) {
    while (usedVmlIndices.has(nextIdx)) nextIdx += 1
    const newFileName = `vmlDrawing${nextIdx}.vml`
    usedVmlIndices.add(nextIdx)
    const oldPath = `xl/drawings/${oldFileName}`
    const content = await zip.files[oldPath].async('nodebuffer')
    zip.remove(oldPath)
    zip.file(`xl/drawings/${newFileName}`, content)
    vmlRenameMap.set(oldFileName, newFileName)
  }

  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir) continue
    if (name === '[Content_Types].xml' && commentRenameMap.size > 0) {
      const ct = await zip.files[name].async('string')
      const updated = ct.replace(
        /PartName=(["'])\/([^"']+)\1/g,
        (match, quote: string, partPath: string) => {
          const renamed = commentRenameMap.get(partPath)
          return renamed ? `PartName=${quote}/xl/${renamed}${quote}` : match
        }
      )
      if (updated !== ct) {
        zip.file(name, updated)
      }
    } else if (name.endsWith('.xml')) {
      let xml = await zip.files[name].async('string')
      if (name.startsWith('xl/') && (xml.includes('<x:') || xml.includes('xmlns:x='))) {
        xml = xml
          .replace(
            /xmlns:x="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main"/g,
            'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
          )
          .replace(/<(\/?)x:/g, '<$1')
        zip.file(name, xml)
      } else if (name === 'docProps/app.xml' && xml.includes('xmlns:ap=')) {
        xml = xml.replace(/xmlns:ap=/g, 'xmlns=').replace(/<(\/?)ap:/g, '<$1')
        zip.file(name, xml)
      }
    } else if (/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name)) {
      let rels = await zip.files[name].async('string')
      let normalized = rels
        .replace(
          /Target=(["'])\/xl\/(comments\d+\.xml|tables\/table\d+\.xml|drawings\/[^"']+)\1/g,
          'Target=$1../$2$1'
        )
        .replace(
          /Target=(["'])\.\.\/drawings\/([^"']+)\1/g,
          (match, quote: string, fileName: string) => {
            const renamed = vmlRenameMap.get(fileName)
            return renamed ? `Target=${quote}../drawings/${renamed}${quote}` : match
          }
        )
      if (commentRenameMap.size > 0) {
        normalized = normalized.replace(
          /<Relationship\b([^>]*?)\/>/g,
          (full, attrs: string) => {
            if (!/Type=["'][^"']*\/relationships\/comments["']/i.test(attrs)) return full
            return full.replace(/Target=(["'])([^"']+)\1/i, (tMatch, quote: string, target: string) => {
              const zipPath = resolveWorksheetRelTargetToZipPath(target)
              const renamed = commentRenameMap.get(zipPath)
              return renamed ? `Target=${quote}../${renamed}${quote}` : tMatch
            })
          }
        )
      }
      if (normalized !== rels) {
        rels = normalized
        zip.file(name, rels)
      }
    }
  }
}

export function translateExcelReadError(filePath: string, err: unknown): string {
  const ext = path.extname(filePath).toLowerCase()
  const raw = err instanceof Error ? err.message : String(err)
  if (ext === '.xls') {
    return '暂不支持直接读取旧版 .xls 二进制格式，请用 Excel 或 WPS 另存为 .xlsx 后重试。'
  }
  if (ext === '.csv' || ext === '.tsv') {
    return `暂不支持用 Excel 读取工具直接读取 ${ext} 文本文件，请用文件读取工具查看，或通过 excel_edit 的 import_csv 导入。`
  }
  try {
    const st = fs.statSync(filePath)
    if (st.size === 0) {
      return `文件为空（0 字节），不是有效的 Excel 工作簿：${path.basename(filePath)}`
    }
  } catch {
    // 忽略 stat 异常
  }
  if (
    /end of central directory|is this a zip file|corrupt|invalid signature|unexpected end of/i.test(raw)
  ) {
    return `无法读取文件「${path.basename(filePath)}」：文件不是有效的 .xlsx 压缩包或已损坏。`
  }
  return raw
}

export async function loadExcelWorkbookForRead(filePath: string): Promise<import('exceljs').Workbook> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.xls' || ext === '.csv' || ext === '.tsv') {
    throw new Error(translateExcelReadError(filePath, ''))
  }
  try {
    const st = fs.statSync(filePath)
    if (st.size === 0) {
      throw new Error(translateExcelReadError(filePath, ''))
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('文件为空')) throw err
  }

  const ExcelJS = await loadExcelJs()
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.readFile(filePath)
    return wb
  } catch {
    try {
      const zip = await JSZip.loadAsync(fs.readFileSync(filePath))
      await normalizeXlsxZipForExcelJs(zip)
      const normalizedBuf = await zip.generateAsync({ type: 'nodebuffer' })
      const compatWb = new ExcelJS.Workbook()
      await compatWb.xlsx.load(normalizedBuf as unknown as Parameters<typeof compatWb.xlsx.load>[0])
      return compatWb
    } catch (fallbackErr) {
      throw new Error(translateExcelReadError(filePath, fallbackErr))
    }
  }
}

export async function renderExcelFilePreviewHtml(
  filePath: string,
  activeSheet?: string,
  highlights?: import('./preview-html').PreviewHighlights
): Promise<string> {
  const wb = await loadExcelWorkbookForRead(filePath)
  return renderExcelWorkbookPreviewHtml(
    wb.worksheets as unknown as readonly PreviewWorksheet[],
    { activeSheet, highlights }
  )
}
