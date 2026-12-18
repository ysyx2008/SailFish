/**
 * Excel 技能执行器
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { CanvasData } from '@shared/types'
import type { ToolResult, AgentConfig } from '../../types'
import type { ToolExecutorConfig } from '../../tool-executor'
import { t } from '../../i18n'
import { getTerminalStateService } from '../../../terminal-state.service'
import { isAutoApproveWorkspacePath } from '../../tools/file'
import { documentConversationId, officeFileCreatedInConversation, snapshotOfficeFileBeforeOverwrite } from '../office-file-backup'
import { riskNeedsConfirm } from '../../command-audit/confirm-policy'
import {
  isSessionOpen,
  getSession,
  createSession,
  markDirty,
  closeSession
} from './session'
import {
  PRESET_STYLES,
  getStyleConfig,
  applyHeaderStyle,
  applyDataStyle,
  applyFreezeHeader,
  autoFitColumns,
  applyCellStyle,
  type ExcelStyleConfig,
  type ExcelCellStyle
} from './styles'
import { mergeXlsxFile } from './template-merge'
import { formatCellValue, validateExpectedOriginals } from './cell-value'
import { renderExcelWorkbookPreviewHtml, type PreviewHighlights, type PreviewWorksheet } from './preview-html'
import { buildReadRangeMarkdownTable } from './read-markdown'
import { OfficeCli, OfficeCliNotFoundError, formatCriticalIssuesHint } from '../../../office/officecli'
import { inspectOfficeDocument } from '../../../office/inspect'
import {
  formatBatchMergeReport,
  mergeSingleWithOfficeCli,
  rollbackOutputOnMergeFailure,
  runBatchTemplateMerge,
  templateHasEachLoop,
} from '../../../office/batch-merge'
import { applyExcelEditOperations, loadExcelJs, renderExcelFilePreviewHtml, type ExcelEditOperation } from './officecli-ops'
import { app } from 'electron'
import { getKnowledgeService } from '../../../knowledge'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('ExcelExecutor')

// ==================== 样式管理基础设施 ====================

function getStylesFilePath(): string {
  return path.join(app.getPath('userData'), 'excel-styles.json')
}
const EXCEL_STYLE_TAG = 'excel_style'

const customStyles = new Map<string, ExcelStyleConfig>()
const styleDocIds = new Map<string, string>()
let defaultStyleName: string | null = null
let stylesLoaded = false

function loadCustomStyles(): void {
  if (stylesLoaded) return

  try {
    const knowledgeService = getKnowledgeService()

    if (knowledgeService && knowledgeService.isEnabled()) {
      const docs = knowledgeService.getDocuments()
      const styleDocs = docs.filter(doc => doc.tags.includes(EXCEL_STYLE_TAG))

      for (const doc of styleDocs) {
        try {
          const styleData = JSON.parse(doc.content)
          customStyles.set(styleData.name, styleData as ExcelStyleConfig)
          styleDocIds.set(styleData.name, doc.id)
          if (styleData.isDefault) {
            defaultStyleName = styleData.name
          }
        } catch (e) {
          log.error(`Failed to parse excel style doc ${doc.id}:`, e)
        }
      }
      log.info(`Loaded ${customStyles.size} custom excel styles from knowledge base`)
    } else {
      if (fs.existsSync(getStylesFilePath())) {
        const data = JSON.parse(fs.readFileSync(getStylesFilePath(), 'utf-8'))
        if (data.styles) {
          for (const [name, style] of Object.entries(data.styles)) {
            customStyles.set(name, style as ExcelStyleConfig)
          }
        }
        if (data.defaultStyle) {
          defaultStyleName = data.defaultStyle
        }
        log.info(`Loaded ${customStyles.size} custom excel styles from local file`)
      }
    }
  } catch (e) {
    log.error('Failed to load custom excel styles:', e)
  }

  stylesLoaded = true
}

async function saveStyleToKnowledge(style: ExcelStyleConfig): Promise<string | null> {
  try {
    const knowledgeService = getKnowledgeService()
    if (!knowledgeService || !knowledgeService.isEnabled()) return null

    const existingDocId = styleDocIds.get(style.name)
    if (existingDocId) {
      await knowledgeService.removeDocument(existingDocId)
    }

    const styleContent = JSON.stringify(style, null, 2)
    const docId = await knowledgeService.addDocument({
      filename: `excel-style-${style.name}.json`,
      fileType: 'json',
      content: styleContent,
      fileSize: Buffer.from(styleContent).length,
      parseTime: 0
    }, {
      tags: [EXCEL_STYLE_TAG, style.name],
      addedBy: 'agent',
      folder: '样式',
    })

    styleDocIds.set(style.name, docId)
    log.info(`Saved excel style "${style.name}" to knowledge base (doc: ${docId})`)
    return docId
  } catch (e) {
    log.error('Failed to save excel style to knowledge:', e)
    return null
  }
}

async function saveDefaultStyleSetting(): Promise<void> {
  const entries = Array.from(customStyles.entries())
  for (const [name, style] of entries) {
    const isDefault = name === defaultStyleName
    if (style.isDefault !== isDefault) {
      style.isDefault = isDefault
      await saveStyleToKnowledge(style)
    }
  }
}

function saveCustomStylesToFile(): void {
  try {
    const data = {
      styles: Object.fromEntries(customStyles),
      defaultStyle: defaultStyleName
    }
    const filePath = getStylesFilePath()
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2))
    log.info(`Saved ${customStyles.size} custom excel styles to local file`)
  } catch (e) {
    log.error('Failed to save custom excel styles to file:', e)
  }
}

/**
 * 解析样式名称 → ExcelStyleConfig
 */
function resolveStyle(styleName?: string): ExcelStyleConfig {
  loadCustomStyles()

  if (!styleName) {
    if (defaultStyleName) {
      return customStyles.get(defaultStyleName) || PRESET_STYLES[defaultStyleName] || getStyleConfig()
    }
    return getStyleConfig()
  }

  return customStyles.get(styleName) || getStyleConfig(styleName)
}

function generateExcelPreviewHtml(filePath: string, activeSheet?: string, highlights?: PreviewHighlights): string {
  const session = getSession(filePath)
  if (!session) return ''
  return renderExcelWorkbookPreviewHtml(session.workbook.worksheets as unknown as readonly PreviewWorksheet[], { activeSheet, highlights })
}

/** 实时预览仍带 content；历史按 filePath 重建，避免大表 HTML 撑爆记录。 */
function spreadsheetCanvasData(
  action: 'open' | 'update',
  filePath: string,
  content: string,
  extras?: { title?: string }
): CanvasData {
  return {
    action,
    renderer: 'spreadsheet',
    content,
    filePath,
    contentFromFile: true,
    ...(extras?.title ? { title: extras.title } : {})
  }
}


/**
 * 执行 Excel 技能工具
 */
export async function executeExcelTool(
  toolName: string,
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  switch (toolName) {
    case 'excel_open':
      return await excelOpen(ptyId, args, executor)
    case 'excel_read':
      return await excelRead(ptyId, args, executor)
    case 'excel_modify':
      return await excelModify(ptyId, args, toolCallId, config, executor)
    case 'excel_edit':
      return await excelEdit(ptyId, args, toolCallId, config, executor)
    case 'excel_inspect':
      return await excelInspect(ptyId, args, executor)
    case 'excel_save':
      return await excelSave(ptyId, args, toolCallId, config, executor)
    case 'excel_close':
      return await excelClose(ptyId, args, executor)
    case 'excel_from_markdown':
      return await excelFromMarkdown(ptyId, args, toolCallId, config, executor)
    case 'excel_analyze':
      return await excelAnalyze(ptyId, args, executor)
    case 'excel_create_style':
      return await excelCreateStyle(args, executor)
    case 'excel_edit_style':
      return await excelEditStyle(args, executor)
    case 'excel_delete_style':
      return await excelDeleteStyle(args, executor)
    case 'excel_list_styles':
      return await excelListStyles(executor)
    case 'excel_set_default_style':
      return await excelSetDefaultStyle(args, executor)
    case 'excel_merge_template':
      return await excelMergeTemplate(ptyId, args, executor)
    default:
      return { success: false, output: '', error: t('error.unknown_tool', { name: toolName }) }
  }
}

/**
 * 解析文件路径
 */
function resolvePath(ptyId: string, filePath: string): string {
  if (path.isAbsolute(filePath)) {
    return filePath
  }
  const terminalStateService = getTerminalStateService()
  const cwd = terminalStateService.getCwd(ptyId)
  return path.resolve(cwd, filePath)
}

function isExcelLikePath(filePath: string): boolean {
  return ['.xlsx', '.et', '.ett'].includes(path.extname(filePath).toLowerCase())
}

function isWpsSheetPath(filePath: string): boolean {
  return ['.et', '.ett'].includes(path.extname(filePath).toLowerCase())
}

function ensureExcelPath(filePath: string): string {
  return isExcelLikePath(filePath) ? filePath : `${filePath}.xlsx`
}

/**
 * 打开 Excel 文件
 */
async function excelOpen(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const createIfNotExists = args.create_if_not_exists === true

  // 检查是否已打开
  if (isSessionOpen(filePath)) {
    return { success: false, output: '', error: t('excel.already_open', { path: filePath }) }
  }

  // 检查文件是否存在
  const fileExists = fs.existsSync(filePath)
  if (!fileExists && !createIfNotExists) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  try {
    const ExcelJS = await loadExcelJs()
    const workbook = new ExcelJS.Workbook()

    if (fileExists) {
      await workbook.xlsx.readFile(filePath)
    }
    
    // 设置公式计算属性，确保 Excel 打开时自动重新计算所有公式
    workbook.calcProperties = {
      fullCalcOnLoad: true
    }

    createSession(filePath, workbook)

    // 返回工作簿概览
    const sheets: string[] = []
    workbook.eachSheet((worksheet) => {
      sheets.push(`- **${worksheet.name}**: ${worksheet.rowCount} ${t('excel.rows')} x ${worksheet.columnCount} ${t('excel.columns')}`)
    })

    const output = fileExists
      ? t('excel.opened', { path: filePath, sheets: sheets.length }) + '\n\n' + sheets.join('\n')
      : t('excel.created_new', { path: filePath })

    const previewHtml = generateExcelPreviewHtml(filePath)

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_open',
      toolResult: output,
      canvasData: spreadsheetCanvasData('open', filePath, previewHtml, {
        title: path.basename(filePath)
      })
    })

    return { success: true, output }
  } catch (error) {
    if (fileExists && isWpsSheetPath(filePath)) {
      return { success: false, output: '', error: t('excel.et_unsupported') }
    }
    const errorMsg = error instanceof Error ? error.message : t('excel.open_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 读取 Excel 数据
 */
async function excelRead(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const sheetName = args.sheet as string | undefined
  const range = args.range as string | undefined
  const includeStyles = args.include_styles === true

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('excel.not_open', { path: filePath }) }
  }

  const workbook = session.workbook

  // 如果没有指定 sheet，返回概览
  if (!sheetName) {
    const sheets: string[] = []
    workbook.eachSheet((worksheet) => {
      sheets.push(`- **${worksheet.name}**: ${worksheet.rowCount} ${t('excel.rows')} x ${worksheet.columnCount} ${t('excel.columns')}`)
    })

    const output = `## ${t('excel.workbook_overview')}\n\n${t('excel.file')}: ${path.basename(filePath)}\n${t('excel.sheet_count')}: ${workbook.worksheets.length}\n\n${sheets.join('\n')}\n\n💡 ${t('excel.read_hint')}`

    executor.addStep({
      type: 'tool_result',
      content: `${t('excel.read_success')}: ${workbook.worksheets.length} sheets`,
      toolName: 'excel_read',
      toolResult: truncateFromEnd(output, 500)
    })

    return { success: true, output }
  }

  // 读取指定 sheet
  const worksheet = workbook.getWorksheet(sheetName)
  if (!worksheet) {
    return { success: false, output: '', error: t('excel.sheet_not_found', { name: sheetName }) }
  }

  // 解析范围
  let startRow = 1, endRow = worksheet.rowCount
  let startCol = 1, endCol = worksheet.columnCount

  if (range) {
    const rangeMatch = range.match(/([A-Z]+)(\d+):([A-Z]+)(\d+)/i)
    if (rangeMatch) {
      startCol = columnLetterToNumber(rangeMatch[1])
      startRow = parseInt(rangeMatch[2])
      endCol = columnLetterToNumber(rangeMatch[3])
      endRow = parseInt(rangeMatch[4])
    }
  }

  // 应用限制（默认 50 行，上限 500 行）
  const userMaxRows = args.max_rows as number | undefined
  const maxRows = Math.min(Math.max(1, userMaxRows || 50), 500)
  const maxCols = 20
  const actualEndRow = Math.min(endRow, startRow + maxRows - 1)
  const actualEndCol = Math.min(endCol, startCol + maxCols - 1)
  const truncatedRows = endRow > actualEndRow
  const truncatedCols = endCol > actualEndCol

  // 读取数据
  const rows: string[][] = []
  for (let r = startRow; r <= actualEndRow; r++) {
    const row = worksheet.getRow(r)
    const cells: string[] = []
    for (let c = startCol; c <= actualEndCol; c++) {
      const cell = row.getCell(c)
      const val = formatCellValue(cell.value)
      if (includeStyles) {
        cells.push(val + formatCellStyle(cell))
      } else {
        cells.push(val)
      }
    }
    rows.push(cells)
  }

  // 生成 Markdown 表格
  let markdown = `## ${sheetName}\n\n`

  if (truncatedRows || truncatedCols) {
    markdown += `⚠️ ${t('excel.truncated', {
      totalRows: endRow - startRow + 1,
      totalCols: endCol - startCol + 1,
      showRows: actualEndRow - startRow + 1,
      showCols: actualEndCol - startCol + 1
    })}\n\n`
  }

  if (rows.length > 0) {
    const colHeaders: string[] = []
    for (let c = startCol; c <= actualEndCol; c++) {
      colHeaders.push(numberToColumnLetter(c))
    }
    markdown += buildReadRangeMarkdownTable(
      startRow,
      colHeaders,
      rows,
      t('excel.read_row_col'),
      t('excel.read_row_hint', { start: startRow, end: actualEndRow })
    )
  }

  const previewHtml = generateExcelPreviewHtml(filePath, sheetName)

  executor.addStep({
    type: 'tool_result',
    content: `${t('excel.read_success')}: ${sheetName} (${rows.length} ${t('excel.rows')})`,
    toolName: 'excel_read',
    toolResult: truncateFromEnd(markdown, 500),
    canvasData: previewHtml ? spreadsheetCanvasData('update', filePath, previewHtml) : undefined
  })

  return { success: true, output: markdown }
}

/**
 * 修改 Excel 数据
 */
async function excelModify(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const sheetName = args.sheet as string | undefined
  const cells = args.cells as Record<string, unknown> | undefined
  const addSheet = args.add_sheet as string | undefined
  const deleteSheet = args.delete_sheet as string | undefined

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('excel.not_open', { path: filePath }) }
  }

  const workbook = session.workbook
  const expectedOriginals = args.expected_originals as Record<string, unknown> | undefined

  if (expectedOriginals && Object.keys(expectedOriginals).length > 0) {
    if (!sheetName) {
      return { success: false, output: '', error: t('excel.expected_originals_need_sheet') }
    }
    const worksheetForCheck = workbook.getWorksheet(sheetName)
    const mismatches = validateExpectedOriginals(worksheetForCheck, expectedOriginals)
    if (mismatches.length > 0) {
      const lines = mismatches.map(m =>
        t('excel.expected_mismatch_line', { ref: m.ref, expected: m.expected, actual: m.actual })
      )
      return {
        success: false,
        output: '',
        error: t('excel.expected_mismatch_header') + '\n' + lines.join('\n')
      }
    }
  }

  const results: string[] = []
  const modifiedCells = new Set<string>()
  let shiftedCells: Set<string> | undefined
  let shiftedColSet: Set<string> | undefined

  // 添加新 Sheet
  if (addSheet) {
    if (workbook.getWorksheet(addSheet)) {
      return { success: false, output: '', error: t('excel.sheet_exists', { name: addSheet }) }
    }
    workbook.addWorksheet(addSheet)
    results.push(t('excel.sheet_added', { name: addSheet }))
    markDirty(filePath)
  }

  // 删除 Sheet
  if (deleteSheet) {
    const ws = workbook.getWorksheet(deleteSheet)
    if (!ws) {
      return { success: false, output: '', error: t('excel.sheet_not_found', { name: deleteSheet }) }
    }
    workbook.removeWorksheet(ws.id)
    results.push(t('excel.sheet_deleted', { name: deleteSheet }))
    markDirty(filePath)
  }

  // 修改单元格值
  if (cells && sheetName) {
    let worksheet = workbook.getWorksheet(sheetName)
    if (!worksheet) {
      worksheet = workbook.addWorksheet(sheetName)
      results.push(t('excel.sheet_added', { name: sheetName }))
    }

    let modCount = 0
    for (const [cellRef, value] of Object.entries(cells)) {
      const cell = worksheet.getCell(cellRef)

      if (typeof value === 'object' && value !== null) {
        const obj = value as Record<string, unknown>
        if ('formula' in obj) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          cell.value = { formula: String(obj.formula), result: obj.result as any }
        } else if ('text' in obj) {
          cell.value = String(obj.text)
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          cell.value = value as any
        }
      } else if (typeof value === 'string' && value.startsWith('=')) {
        cell.value = { formula: value.slice(1) }
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        cell.value = value as any
      }
      addCellsFromRef(modifiedCells, cellRef)
      modCount++
    }
    results.push(t('excel.cells_modified', { count: modCount, sheet: sheetName }))
    markDirty(filePath)
  }

  // 应用单元格样式
  const styles = args.styles as Record<string, unknown> | undefined
  if (styles && sheetName) {
    let worksheet = workbook.getWorksheet(sheetName)
    if (!worksheet) {
      worksheet = workbook.addWorksheet(sheetName)
      results.push(t('excel.sheet_added', { name: sheetName }))
    }

    // 按范围大小排序：大范围先应用，小范围/单个单元格后应用
    // 这样单个单元格的样式可以覆盖范围样式，不受 JSON 键序影响
    const entries = Object.entries(styles)
    entries.sort((a, b) => {
      const sizeA = calcRefCellCount(a[0])
      const sizeB = calcRefCellCount(b[0])
      return sizeB - sizeA
    })

    let styleCount = 0
    for (const [ref, styleObj] of entries) {
      const cellStyle = styleObj as ExcelCellStyle
      styleCount += applyStyleToRef(worksheet, ref, cellStyle)
      addCellsFromRef(modifiedCells, ref, worksheet.rowCount, worksheet.columnCount)
    }
    results.push(t('excel.styles_applied', { count: styleCount, sheet: sheetName }))
    markDirty(filePath)
  }

  // 合并单元格
  const mergeCells = args.merge_cells as string | undefined
  if (mergeCells && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      worksheet.mergeCells(mergeCells)
      addCellsFromRef(modifiedCells, mergeCells)
      results.push(`已合并单元格 ${mergeCells}`)
      markDirty(filePath)
    }
  }

  // 取消合并单元格
  const unmergeCells = args.unmerge_cells as string | undefined
  if (unmergeCells && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      worksheet.unMergeCells(unmergeCells)
      addCellsFromRef(modifiedCells, unmergeCells)
      results.push(`已取消合并 ${unmergeCells}`)
      markDirty(filePath)
    }
  }

  // 插入行
  const insertRows = args.insert_rows as { at: number; count?: number } | undefined
  if (insertRows && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const count = insertRows.count || 1
      spliceRowsPreservingMergesAndFormulas(worksheet, { kind: 'insert', at: insertRows.at, count })
      const mc = Math.max(worksheet.columnCount, 1)
      for (let r = insertRows.at; r < insertRows.at + count; r++) {
        for (let c = 1; c <= mc; c++) modifiedCells.add(`${r},${c}`)
      }
      results.push(`在第 ${insertRows.at} 行前插入了 ${count} 行`)
      markDirty(filePath)
    }
  }

  // 插入列
  const insertColumns = args.insert_columns as { at: string; count?: number } | undefined
  if (insertColumns && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const atCol = columnLetterToNumber(insertColumns.at)
      const count = insertColumns.count || 1
      const mr = Math.max(worksheet.rowCount, 1)
      worksheet.eachRow({ includeEmpty: true }, (row) => {
        row.splice(atCol, 0, ...Array.from({ length: count }, () => null))
      })
      for (let r = 1; r <= mr; r++) {
        for (let c = atCol; c < atCol + count; c++) modifiedCells.add(`${r},${c}`)
      }
      results.push(`在第 ${insertColumns.at} 列前插入了 ${count} 列`)
      markDirty(filePath)
    }
  }

  // 删除行（先红色高亮待删行 → 等待动画 → 执行删除 → 蓝色高亮上移行）
  const deleteRows = args.delete_rows as { from: number; to: number } | undefined
  if (deleteRows && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      if (deleteRows.from < 1 || deleteRows.to < deleteRows.from) {
        return { success: false, output: '', error: `删除行失败：无效的范围 ${deleteRows.from}-${deleteRows.to}` }
      }
      const count = deleteRows.to - deleteRows.from + 1
      const mc = Math.max(worksheet.columnCount, 1)

      // Phase 1: 红色高亮即将被删除的行（1 秒展示）
      const deletingCells = new Set<string>()
      for (let r = deleteRows.from; r <= deleteRows.to; r++) {
        for (let c = 1; c <= mc; c++) deletingCells.add(`${r},${c}`)
      }
      const preDeleteHtml = generateExcelPreviewHtml(filePath, sheetName, { deleting: deletingCells })
      if (preDeleteHtml) {
        executor.addStep({
          type: 'tool_result',
          content: '',
          toolName: 'excel_modify',
          toolResult: '',
          canvasData: spreadsheetCanvasData('update', filePath, preDeleteHtml)
        })
        await new Promise(resolve => setTimeout(resolve, 1100))
      }

      // Phase 2: 执行删除（同步平移合并单元格与公式引用）
      spliceRowsPreservingMergesAndFormulas(worksheet, {
        kind: 'delete',
        from: deleteRows.from,
        to: deleteRows.to
      })

      // Phase 3: 标记上移填补的行（黄色高亮）
      shiftedCells = new Set<string>()
      const shiftEnd = Math.min(deleteRows.from + count - 1, worksheet.rowCount)
      for (let r = deleteRows.from; r <= shiftEnd; r++) {
        for (let c = 1; c <= mc; c++) shiftedCells.add(`${r},${c}`)
      }

      results.push(`删除了第 ${deleteRows.from}-${deleteRows.to} 行（共 ${count} 行）`)
      markDirty(filePath)
    }
  }

  // 删除列（红色高亮待删列 → 等待动画 → 执行删除 → 右侧列向左滑入）
  const deleteColumns = args.delete_columns as { from: string; to: string } | undefined
  if (deleteColumns && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const fromCol = columnLetterToNumber(deleteColumns.from)
      const toCol = columnLetterToNumber(deleteColumns.to)
      if (fromCol < 1 || toCol < fromCol) {
        return { success: false, output: '', error: `删除列失败：无效的范围 ${deleteColumns.from}-${deleteColumns.to}` }
      }
      const colCount = toCol - fromCol + 1
      const mr = Math.max(worksheet.rowCount, 1)

      // Phase 1: 红色高亮即将被删除的列（1 秒展示）
      const deletingCells = new Set<string>()
      for (let r = 1; r <= mr; r++) {
        for (let c = fromCol; c <= toCol; c++) deletingCells.add(`${r},${c}`)
      }
      const preDeleteHtml = generateExcelPreviewHtml(filePath, sheetName, { deleting: deletingCells })
      if (preDeleteHtml) {
        executor.addStep({
          type: 'tool_result',
          content: '',
          toolName: 'excel_modify',
          toolResult: '',
          canvasData: spreadsheetCanvasData('update', filePath, preDeleteHtml)
        })
        await new Promise(resolve => setTimeout(resolve, 1100))
      }

      // Phase 2: 执行删除（逐行删除列区间，从右向左避免索引偏移）
      worksheet.eachRow({ includeEmpty: true }, (row) => {
        row.splice(fromCol, colCount)
      })

      // Phase 3: 标记左移填补的列
      shiftedColSet = new Set<string>()
      const newColCount = Math.max(worksheet.columnCount, 1)
      const shiftEnd = Math.min(fromCol + colCount - 1, newColCount)
      for (let r = 1; r <= mr; r++) {
        for (let c = fromCol; c <= shiftEnd; c++) shiftedColSet.add(`${r},${c}`)
      }

      results.push(`删除了第 ${deleteColumns.from}-${deleteColumns.to} 列（共 ${colCount} 列）`)
      markDirty(filePath)
    }
  }

  // 排序
  const sortArgs = args.sort as { range: string; column: string; order?: string; has_header?: boolean } | undefined
  if (sortArgs && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const sortResult = applySortToRange(worksheet, sortArgs)
      addCellsFromRef(modifiedCells, sortArgs.range)
      results.push(sortResult)
      markDirty(filePath)
    }
  }

  // 自动筛选
  const autoFilter = args.auto_filter as string | undefined
  if (autoFilter && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      if (autoFilter === 'remove') {
        // exceljs 接受 null 来移除 autoFilter
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(worksheet as any).autoFilter = null
        results.push('已移除自动筛选')
      } else {
        worksheet.autoFilter = autoFilter
        results.push(`已设置自动筛选：${autoFilter}`)
      }
      markDirty(filePath)
    }
  }

  // 数据验证
  const dataValidation = args.data_validation as {
    cells: string; type: string; values?: string[]
    min?: number; max?: number; formula?: string
    prompt?: string; error_message?: string
  } | undefined
  if (dataValidation && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const dvResult = applyDataValidation(worksheet, dataValidation)
      results.push(dvResult)
      markDirty(filePath)
    }
  }

  // 条件格式
  const conditionalFormat = args.conditional_format as {
    range: string; type: string; operator?: string
    value?: unknown; style?: Record<string, unknown>; priority?: number
  } | undefined
  if (conditionalFormat && sheetName) {
    const worksheet = workbook.getWorksheet(sheetName)
    if (worksheet) {
      const cfResult = applyConditionalFormat(worksheet, conditionalFormat)
      results.push(cfResult)
      markDirty(filePath)
    }
  }

  if (results.length === 0) {
    return { success: false, output: '', error: t('excel.no_operation') }
  }

  const output = results.join('\n') + '\n\n💡 ' + t('excel.save_reminder')

  const hl: PreviewHighlights = {}
  if (modifiedCells.size > 0) hl.modified = modifiedCells
  if (shiftedCells?.size) hl.shifted = shiftedCells
  if (shiftedColSet?.size) hl.shiftedCol = shiftedColSet
  const previewHtml = generateExcelPreviewHtml(filePath, sheetName, Object.keys(hl).length > 0 ? hl : undefined)

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'excel_modify',
    toolResult: output,
    canvasData: previewHtml ? spreadsheetCanvasData('update', filePath, previewHtml) : undefined
  })

  return { success: true, output }
}

/**
 * 保存 Excel 文件
 */
async function excelSave(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('excel.not_open', { path: filePath }) }
  }

  if (!session.dirty) {
    const output = t('excel.no_changes')
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_save',
      toolResult: output
    })
    return { success: true, output }
  }

  const fileExists = fs.existsSync(filePath)
  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  // 工作区外覆盖已有文件为高风险；工作区、新建、本场自己建的再覆盖为低风险
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const isDangerousOverwrite = fileExists && !inWorkspace && !createdHere
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: t(fileExists ? 'excel.confirm_overwrite_save' : 'excel.confirm_save', { path: filePath }),
    toolName: 'excel_save',
    toolArgs: args,
    riskLevel
  })

  // 工作区外覆盖：按 riskNeedsConfirm（dangerous × executionMode）决定是否弹窗
  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'excel_save',
      { path: filePath },
      riskLevel,
      t('excel.overwrite_save_action')
    )

    if (!approved) {
      return { success: false, output: '', error: t('excel.user_rejected') }
    }
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))

    await session.workbook.xlsx.writeFile(filePath)
    session.dirty = false

    const output = t('excel.saved', { path: filePath })

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_save',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('excel.save_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 关闭 Excel 文件
 */
async function excelClose(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const discardChanges = args.discard_changes === true

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('excel.not_open', { path: filePath }) }
  }

  if (session.dirty && !discardChanges) {
    return { success: false, output: '', error: t('excel.unsaved_changes', { path: filePath }) }
  }

  const wasDirty = closeSession(filePath, false)
  
  const output = wasDirty
    ? t('excel.closed_discarded', { path: filePath })
    : t('excel.closed', { path: filePath })

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'excel_close',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 从 Markdown 直接生成 Excel 文件（快速模式）
 */
async function excelFromMarkdown(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  const markdownArg = typeof args.markdown === 'string' && args.markdown.trim()
    ? args.markdown
    : undefined
  const markdownPathArg = typeof args.markdown_path === 'string' && args.markdown_path.trim()
    ? args.markdown_path.trim()
    : undefined

  if (!markdownArg && !markdownPathArg) {
    return { success: false, output: '', error: t('excel.markdown_input_required') }
  }
  if (markdownArg && markdownPathArg) {
    return { success: false, output: '', error: t('excel.markdown_input_conflict') }
  }

  let filePath = resolvePath(ptyId, args.path as string)
  const defaultSheetName = (args.sheet_name as string) || 'Sheet1'
  const styleName = args.style as string | undefined

  filePath = ensureExcelPath(filePath)

  let markdown = markdownArg
  if (markdownPathArg) {
    const markdownPath = resolvePath(ptyId, markdownPathArg)
    if (!fs.existsSync(markdownPath)) {
      return { success: false, output: '', error: t('error.file_not_found', { path: markdownPath }) }
    }

    try {
      markdown = fs.readFileSync(markdownPath, 'utf-8')
      if (!markdown.trim()) {
        return { success: false, output: '', error: t('excel.markdown_empty', { path: markdownPath }) }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : t('excel.from_md_failed')
      return {
        success: false,
        output: '',
        error: t('excel.markdown_read_failed', { path: markdownPath, detail })
      }
    }
  }

  if (typeof markdown !== 'string') {
    return { success: false, output: '', error: t('excel.markdown_input_required') }
  }

  // 解析 Markdown 表格
  const sheets = parseMarkdownTables(markdown, defaultSheetName)
  if (sheets.length === 0) {
    return { success: false, output: '', error: t('excel.no_tables_found') }
  }

  // 解析样式（显式指定不存在的样式名时明确报错，不再静默回退默认样式）
  if (styleName) {
    loadCustomStyles()
    if (!customStyles.has(styleName) && !PRESET_STYLES[styleName]) {
      const available = [
        ...Object.keys(PRESET_STYLES),
        ...Array.from(customStyles.keys())
      ]
      return {
        success: false,
        output: '',
        error: `未知的 Excel 样式名 "${styleName}"。可用样式：${available.join(', ')}`
      }
    }
  }
  const styleConfig = resolveStyle(styleName)
  const columnTypesArg = args.column_types as Record<string, string> | undefined

  const fileExists = fs.existsSync(filePath)
  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  // 工作区外覆盖已有文件为高风险；工作区、新建、本场自己建的再覆盖为低风险
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const isDangerousOverwrite = fileExists && !inWorkspace && !createdHere
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  // tool_call 卡片的 content 与 buildPreToolCallDisplay('excel_from_markdown') 共享同一前缀
  // （t('excel.generating_from_md')/t('excel.overwriting_from_md') + ': ' + path），让流式预创建卡片
  // 接管到执行器接管的瞬间不出现视觉跳变；"是否需要确认"由 riskLevel 着色与确认弹窗承载，
  // "(N 个 Sheet)" 是流式阶段拿不到的运行时信息，作为后缀追加，不影响前缀对齐。
  const tcKey = fileExists ? 'excel.overwriting_from_md' : 'excel.generating_from_md'
  const sheetSuffix = t('excel.sheet_count_suffix', { count: sheets.length })
  executor.addStep({
    type: 'tool_call',
    content: `${t(tcKey)}: ${filePath}${sheetSuffix}`,
    toolName: 'excel_from_markdown',
    toolArgs: { path: filePath, sheets: sheets.length },
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'excel_from_markdown',
      { path: filePath },
      riskLevel,
      t('excel.overwriting_from_md')
    )

    if (!approved) {
      return { success: false, output: '', error: t('excel.user_rejected') }
    }
  }

  try {
    if (isSessionOpen(filePath)) {
      const session = getSession(filePath)
      if (session?.dirty) {
        return { success: false, output: '', error: t('excel.unsaved_changes', { path: filePath }) }
      }
      closeSession(filePath, false)
    }

    const ExcelJS = await loadExcelJs()
    const workbook = new ExcelJS.Workbook()
    workbook.calcProperties = { fullCalcOnLoad: true }

    const sheetSummaries: string[] = []

    for (const sheet of sheets) {
      const worksheet = workbook.addWorksheet(sheet.name)

      // 写入表头 + 应用主题样式
      if (sheet.headers.length > 0) {
        const headerRow = worksheet.addRow(sheet.headers)
        headerRow.eachCell((cell, colNumber) => {
          applyHeaderStyle(cell, styleConfig)
          const rawHeader = sheet.headers[colNumber - 1]
          if (typeof rawHeader === 'string' && rawHeader.includes('\n')) {
            cell.alignment = { ...(cell.alignment || {}), wrapText: true }
          }
        })
      }

      // 解析每列的强制类型（支持按表头名或列字母指定 text / number / auto）
      const resolveColumnType = (colIndex: number): SmartColumnType => {
        if (!columnTypesArg) return 'auto'
        const colLetter = numberToColumnLetter(colIndex + 1)
        const headerName = sheet.headers[colIndex]
        const raw =
          (headerName !== undefined ? columnTypesArg[headerName] : undefined) ??
          columnTypesArg[colLetter] ??
          columnTypesArg[colLetter.toLowerCase()]
        if (raw === 'text' || raw === 'number' || raw === 'auto') return raw
        return 'auto'
      }

      // 写入数据行 + 应用主题样式
      for (let i = 0; i < sheet.rows.length; i++) {
        const parsedRow = sheet.rows[i].map((raw, colIdx) => parseSmartCell(raw, resolveColumnType(colIdx)))
        const dataRow = worksheet.addRow(parsedRow.map(p => p.value))
        dataRow.eachCell((cell, colNumber) => {
          applyDataStyle(cell, styleConfig, i)
          const parsed = parsedRow[colNumber - 1]
          if (parsed?.numFmt) {
            cell.numFmt = parsed.numFmt
          }
          if (parsed?.hasNewline) {
            cell.alignment = { ...(cell.alignment || {}), wrapText: true }
          }
        })
      }

      // 自动调整列宽
      if (styleConfig.config.autoWidth !== false) {
        autoFitColumns(worksheet)
      }

      // 冻结表头
      if (styleConfig.config.freezeHeader) {
        applyFreezeHeader(worksheet)
      }

      sheetSummaries.push(`- **${sheet.name}**: ${sheet.rows.length} ${t('excel.rows')}`)
    }

    // 确保目录存在
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))
    await workbook.xlsx.writeFile(filePath)

    const output = t('excel.created_from_md', { path: filePath, sheets: sheets.length }) + '\n\n' + sheetSummaries.join('\n')

    let previewHtml = ''
    try {
      createSession(filePath, workbook)
      previewHtml = generateExcelPreviewHtml(filePath)
    } catch (e) {
      log.warn('Failed to generate Excel from-markdown preview:', e)
    } finally {
      if (isSessionOpen(filePath)) {
        closeSession(filePath, true)
      }
    }

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_from_markdown',
      toolResult: output,
      canvasData: previewHtml
        ? spreadsheetCanvasData('open', filePath, previewHtml, { title: path.basename(filePath) })
        : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('excel.from_md_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

// ============ 工作簿分析 ============

type AnalysisCheck = 'errors' | 'formulas' | 'summary' | 'duplicates' | 'structure'
const ALL_CHECKS: AnalysisCheck[] = ['errors', 'formulas', 'summary', 'duplicates', 'structure']

async function excelAnalyze(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }

  const filePath = resolvePath(ptyId, args.path as string)
  const sheetName = args.sheet as string | undefined
  const checks = (args.checks as string[] | undefined)?.filter(c => ALL_CHECKS.includes(c as AnalysisCheck)) as AnalysisCheck[] || ALL_CHECKS

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('excel.not_open', { path: filePath }) }
  }

  const workbook = session.workbook
  const worksheets = sheetName
    ? [workbook.getWorksheet(sheetName)].filter(Boolean) as import('exceljs').Worksheet[]
    : workbook.worksheets

  if (worksheets.length === 0) {
    return { success: false, output: '', error: sheetName ? t('excel.sheet_not_found', { name: sheetName }) : 'No worksheets found' }
  }

  const sections: string[] = [`## 工作簿分析报告\n\n文件：${path.basename(filePath)}\n`]
  let totalIssues = 0

  // 若启用了错误检查且工作表存在无缓存结果的公式，提前用 officecli 触发一次公式求值，避免与 excel_inspect 结果矛盾
  const evaluatedFormulaErrors = checks.includes('errors')
    ? await evaluateUncachedFormulaErrors(workbook, worksheets)
    : { errorsBySheet: new Map<string, ErrorCellInfo[]>(), uncachedBySheet: new Map<string, number>(), evaluated: true }

  for (const ws of worksheets) {
    sections.push(`### Sheet: ${ws.name} (${ws.rowCount} 行 × ${ws.columnCount} 列)\n`)

    try {

    if (checks.includes('errors')) {
      const cachedErrors = findErrorCells(ws)
      const evalErrors = evaluatedFormulaErrors.errorsBySheet.get(ws.name) || []
      const seenRefs = new Set(cachedErrors.map(e => e.ref))
      const errorCells: ErrorCellInfo[] = [...cachedErrors]
      for (const err of evalErrors) {
        if (!seenRefs.has(err.ref)) {
          seenRefs.add(err.ref)
          errorCells.push(err)
        }
      }

      const uncachedCount = evaluatedFormulaErrors.uncachedBySheet.get(ws.name) || 0
      if (errorCells.length > 0) {
        totalIssues += errorCells.length
        sections.push(`#### 🔴 错误单元格 (${errorCells.length} 个)\n`)
        const displayErrors = errorCells.slice(0, 50)
        sections.push('| 单元格 | 错误类型 | 公式 |')
        sections.push('|--------|----------|------|')
        for (const e of displayErrors) {
          sections.push(`| ${e.ref} | ${e.errorType} | ${e.formula || '-'} |`)
        }
        if (errorCells.length > 50) {
          sections.push(`\n... 还有 ${errorCells.length - 50} 个错误`)
        }
        if (!evaluatedFormulaErrors.evaluated && uncachedCount > 0) {
          sections.push(`\n> ⚠️ 另有 ${uncachedCount} 个公式缺少缓存值且未能自动求值，建议运行 \`excel_inspect\` 或在 Excel/LibreOffice 中重算确认。`)
        }
        sections.push('')
      } else if (!evaluatedFormulaErrors.evaluated && uncachedCount > 0) {
        sections.push(`#### ⚠️ 未检出缓存错误（有 ${uncachedCount} 个公式缺少缓存值，未能自动求值，请用 \`excel_inspect\` 或在 Excel/LibreOffice 中重算确认）\n`)
      } else {
        sections.push('#### ✅ 未发现错误单元格\n')
      }
    }

    if (checks.includes('formulas')) {
      const formulaStats = analyzeFormulas(ws)
      sections.push('#### 📊 公式分析\n')
      sections.push(`- 公式单元格：${formulaStats.formulaCount} 个`)
      sections.push(`- 硬编码值：${formulaStats.hardcodedCount} 个`)
      sections.push(`- 空单元格：${formulaStats.emptyCount} 个`)
      if (formulaStats.totalNonEmpty > 0) {
        sections.push(`- 公式占比：${(formulaStats.formulaCount / formulaStats.totalNonEmpty * 100).toFixed(1)}%`)
      }
      if (formulaStats.uniqueFormulas.length > 0) {
        sections.push(`- 常见公式模式 (前 10)：`)
        for (const f of formulaStats.uniqueFormulas.slice(0, 10)) {
          sections.push(`  - \`${f.pattern}\` × ${f.count}`)
        }
      }
      sections.push('')
    }

    if (checks.includes('summary')) {
      const dataSummary = analyzeDataSummary(ws)
      if (dataSummary.columns.length > 0) {
        sections.push('#### 📋 数据摘要\n')
        sections.push('| 列 | 数据类型 | 非空 | 空值率 | 最小值 | 最大值 | 平均值 |')
        sections.push('|-----|---------|------|--------|--------|--------|--------|')
        for (const col of dataSummary.columns.slice(0, 30)) {
          const emptyRate = col.totalRows > 0 ? ((col.emptyCount / col.totalRows) * 100).toFixed(0) + '%' : '-'
          sections.push(`| ${col.letter}: ${col.header} | ${col.dominantType} | ${col.nonEmptyCount} | ${emptyRate} | ${col.min ?? '-'} | ${col.max ?? '-'} | ${col.avg ?? '-'} |`)
        }
        sections.push('')
      }
    }

    if (checks.includes('duplicates')) {
      const dupes = findDuplicateRows(ws)
      if (dupes.length > 0) {
        totalIssues += dupes.length
        sections.push(`#### ⚠️ 重复行 (${dupes.length} 组)\n`)
        const displayDupes = dupes.slice(0, 20)
        for (const d of displayDupes) {
          sections.push(`- 行 ${d.rows.join(', ')}：\`${d.preview}\``)
        }
        if (dupes.length > 20) {
          sections.push(`\n... 还有 ${dupes.length - 20} 组重复`)
        }
        sections.push('')
      } else {
        sections.push('#### ✅ 未发现重复行\n')
      }
    }

    if (checks.includes('structure')) {
      const structIssues = analyzeStructure(ws)
      if (structIssues.length > 0) {
        totalIssues += structIssues.length
        sections.push(`#### ⚠️ 结构问题 (${structIssues.length} 个)\n`)
        for (const issue of structIssues.slice(0, 20)) {
          sections.push(`- ${issue}`)
        }
        sections.push('')
      } else {
        sections.push('#### ✅ 结构正常\n')
      }
    }

    } catch (e) {
      sections.push(`\n⚠️ 分析 Sheet "${ws.name}" 时出错：${e instanceof Error ? e.message : String(e)}\n`)
    }
  }

  sections.push(`---\n**总计问题数**：${totalIssues}`)

  const output = sections.join('\n')

  executor.addStep({
    type: 'tool_result',
    content: `分析完成：${worksheets.length} 个 Sheet，发现 ${totalIssues} 个问题`,
    toolName: 'excel_analyze',
    toolResult: truncateFromEnd(output, 800)
  })

  return { success: true, output }
}

interface ErrorCellInfo {
  ref: string
  errorType: string
  formula?: string
}

/** exceljs 单元格值是一组没有字符串索引签名的对象，读 formula / result / error 前先看成普通字典 */
function cellValueRecord(value: object): Record<string, unknown> {
  return value as unknown as Record<string, unknown>
}

function findErrorCells(ws: import('exceljs').Worksheet): ErrorCellInfo[] {
  const errors: ErrorCellInfo[] = []
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    row.eachCell({ includeEmpty: false }, (cell, colNum) => {
      const val = cell.value
      if (val && typeof val === 'object') {
        const obj = cellValueRecord(val)
        if ('error' in obj) {
          errors.push({
            ref: `${numberToColumnLetter(colNum)}${rowNum}`,
            errorType: String(obj.error),
            formula: 'formula' in obj ? String(obj.formula) : undefined
          })
        }
        if ('result' in obj && typeof obj.result === 'object' && obj.result !== null && 'error' in (obj.result as Record<string, unknown>)) {
          errors.push({
            ref: `${numberToColumnLetter(colNum)}${rowNum}`,
            errorType: String((obj.result as Record<string, unknown>).error),
            formula: 'formula' in obj ? String(obj.formula) : undefined
          })
        }
      }
    })
  })
  return errors
}

const EXCEL_ERROR_TOKEN_RE = /#(DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|NULL!)/i
const MAX_ANALYZE_RECALC_FORMULAS = 500

async function evaluateUncachedFormulaErrors(
  workbook: import('exceljs').Workbook,
  worksheets: import('exceljs').Worksheet[]
): Promise<{
  errorsBySheet: Map<string, ErrorCellInfo[]>
  uncachedBySheet: Map<string, number>
  evaluated: boolean
}> {
  const errorsBySheet = new Map<string, ErrorCellInfo[]>()
  const uncachedBySheet = new Map<string, number>()
  const formulaCmds: Array<{ command: 'set'; path: string; props: { formula: string } }> = []
  const formulaBySheetRef = new Map<string, string>()

  for (const ws of worksheets) {
    let uncached = 0
    ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
      row.eachCell({ includeEmpty: false }, (cell, colNum) => {
        const val = cell.value
        if (!val || typeof val !== 'object') return
        const obj = cellValueRecord(val)
        if (!('formula' in obj) || typeof obj.formula !== 'string') return
        const hasCachedResult = 'result' in obj && obj.result !== undefined && obj.result !== null
        const hasCachedError = 'error' in obj && obj.error !== undefined && obj.error !== null
        if (hasCachedResult || hasCachedError) return

        uncached++
        const ref = `${numberToColumnLetter(colNum)}${rowNum}`
        const normalizedFormula = obj.formula.startsWith('=') ? obj.formula.slice(1) : obj.formula
        formulaBySheetRef.set(`${ws.name}!${ref}`, normalizedFormula)
        if (formulaCmds.length < MAX_ANALYZE_RECALC_FORMULAS) {
          formulaCmds.push({
            command: 'set',
            path: `/${ws.name}/${ref}`,
            props: { formula: normalizedFormula }
          })
        }
      })
    })
    if (uncached > 0) {
      uncachedBySheet.set(ws.name, uncached)
    }
  }

  const totalUncached = Array.from(uncachedBySheet.values()).reduce((sum, n) => sum + n, 0)
  if (totalUncached === 0) {
    return { errorsBySheet, uncachedBySheet, evaluated: true }
  }
  if (totalUncached > MAX_ANALYZE_RECALC_FORMULAS) {
    return { errorsBySheet, uncachedBySheet, evaluated: false }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch {
    return { errorsBySheet, uncachedBySheet, evaluated: false }
  }

  const tmpPath = path.join(os.tmpdir(), `sailfish-excel-analyze-${process.pid}-${Date.now()}.xlsx`)
  try {
    await workbook.xlsx.writeFile(tmpPath)
    await cli.batch(tmpPath, formulaCmds)
    const issuesRes = await cli.viewIssues(tmpPath, { limit: 200 })
    for (const issue of issuesRes.issues) {
      if (issue.severity !== 0) continue
      const errMatch = issue.message.match(EXCEL_ERROR_TOKEN_RE)
      if (!errMatch) continue
      const errorType = errMatch[0].toUpperCase()
      const loc = issue.path || ''
      const bangIdx = loc.lastIndexOf('!')
      if (bangIdx <= 0) continue
      const sheet = loc.slice(0, bangIdx).replace(/^'|'$/g, '')
      const ref = loc.slice(bangIdx + 1).toUpperCase()
      const list = errorsBySheet.get(sheet) || []
      list.push({
        ref,
        errorType,
        formula: formulaBySheetRef.get(`${sheet}!${ref}`) || (issue.context ? issue.context.replace(/^=/, '') : undefined)
      })
      errorsBySheet.set(sheet, list)
    }
    return { errorsBySheet, uncachedBySheet, evaluated: true }
  } catch (err) {
    log.warn('Failed to evaluate uncached formulas via OfficeCli:', err)
    return { errorsBySheet, uncachedBySheet, evaluated: false }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

interface FormulaStats {
  formulaCount: number
  hardcodedCount: number
  emptyCount: number
  totalNonEmpty: number
  uniqueFormulas: { pattern: string; count: number }[]
}

function analyzeFormulas(ws: import('exceljs').Worksheet): FormulaStats {
  let formulaCount = 0
  let hardcodedCount = 0
  let emptyCount = 0
  const formulaPatterns = new Map<string, number>()

  // 按完整 rowCount × columnCount 矩阵统计，与 analyzeDataSummary 的空值率口径保持一致
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    for (let c = 1; c <= ws.columnCount; c++) {
      const val = row.getCell(c).value
      if (val === null || val === undefined || val === '') {
        emptyCount++
        continue
      }
      if (typeof val === 'object' && val !== null && 'formula' in cellValueRecord(val)) {
        formulaCount++
        const formula = String(cellValueRecord(val).formula)
        const pattern = formula.replace(/[A-Z]+\d+/g, '_REF_').replace(/\d+/g, 'N')
        formulaPatterns.set(pattern, (formulaPatterns.get(pattern) || 0) + 1)
      } else {
        hardcodedCount++
      }
    }
  }

  const uniqueFormulas = Array.from(formulaPatterns.entries())
    .map(([pattern, count]) => ({ pattern, count }))
    .sort((a, b) => b.count - a.count)

  return {
    formulaCount,
    hardcodedCount,
    emptyCount,
    totalNonEmpty: formulaCount + hardcodedCount,
    uniqueFormulas
  }
}

interface ColumnSummary {
  letter: string
  header: string
  dominantType: string
  totalRows: number
  nonEmptyCount: number
  emptyCount: number
  min?: string
  max?: string
  avg?: string
}

function analyzeDataSummary(ws: import('exceljs').Worksheet): { columns: ColumnSummary[] } {
  const columns: ColumnSummary[] = []
  if (ws.rowCount < 1 || ws.columnCount < 1) return { columns }

  const headerRow = ws.getRow(1)

  for (let c = 1; c <= Math.min(ws.columnCount, 30); c++) {
    const header = formatCellValue(headerRow.getCell(c).value)
    const typeCounts = new Map<string, number>()
    let nonEmpty = 0
    let empty = 0
    const numericValues: number[] = []

    for (let r = 2; r <= ws.rowCount; r++) {
      const cell = ws.getRow(r).getCell(c)
      const val = cell.value
      if (val === null || val === undefined || val === '') {
        empty++
        continue
      }
      nonEmpty++
      const cellType = typeof val === 'number' ? 'number'
        : typeof val === 'boolean' ? 'boolean'
        : (val instanceof Date) ? 'date'
        : (typeof val === 'object' && val !== null && 'formula' in cellValueRecord(val)) ? 'formula'
        : 'text'
      typeCounts.set(cellType, (typeCounts.get(cellType) || 0) + 1)

      if (typeof val === 'number') {
        numericValues.push(val)
      } else if (typeof val === 'object' && val !== null && 'result' in cellValueRecord(val)) {
        const result = cellValueRecord(val).result
        if (typeof result === 'number') numericValues.push(result)
      }
    }

    let dominantType = '-'
    let maxCount = 0
    for (const [type, count] of typeCounts) {
      if (count > maxCount) { dominantType = type; maxCount = count }
    }

    const col: ColumnSummary = {
      letter: numberToColumnLetter(c),
      header: header.slice(0, 20) || `(col ${c})`,
      dominantType,
      totalRows: ws.rowCount - 1,
      nonEmptyCount: nonEmpty,
      emptyCount: empty
    }

    if (numericValues.length > 0) {
      col.min = Math.min(...numericValues).toFixed(2)
      col.max = Math.max(...numericValues).toFixed(2)
      col.avg = (numericValues.reduce((a, b) => a + b, 0) / numericValues.length).toFixed(2)
    }

    columns.push(col)
  }

  return { columns }
}

function findDuplicateRows(ws: import('exceljs').Worksheet): { rows: number[]; preview: string }[] {
  const rowHashes = new Map<string, { rows: number[]; display: string }>()

  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1) return
    const values: string[] = []
    row.eachCell({ includeEmpty: true }, (cell) => {
      values.push(formatCellValue(cell.value))
    })
    const hash = JSON.stringify(values)
    const display = values.join(' | ')
    if (!rowHashes.has(hash)) rowHashes.set(hash, { rows: [], display })
    rowHashes.get(hash)!.rows.push(rowNum)
  })

  return Array.from(rowHashes.values())
    .filter(entry => entry.rows.length > 1)
    .map(entry => ({
      rows: entry.rows,
      preview: entry.display.length > 80 ? entry.display.slice(0, 80) + '...' : entry.display
    }))
}

function analyzeStructure(ws: import('exceljs').Worksheet): string[] {
  const issues: string[] = []
  if (ws.rowCount === 0) {
    issues.push('Sheet 为空')
    return issues
  }

  const headerColCount = ws.getRow(1).cellCount

  // 空行检测（数据区域中间的空行）
  let lastNonEmptyRow = 0
  const emptyRowsInMiddle: number[] = []
  ws.eachRow({ includeEmpty: true }, (row, rowNum) => {
    let hasValue = false
    row.eachCell({ includeEmpty: false }, () => { hasValue = true })
    if (hasValue) {
      if (lastNonEmptyRow > 0 && rowNum - lastNonEmptyRow > 1) {
        for (let r = lastNonEmptyRow + 1; r < rowNum; r++) {
          emptyRowsInMiddle.push(r)
        }
      }
      lastNonEmptyRow = rowNum
    }
  })
  if (emptyRowsInMiddle.length > 0 && emptyRowsInMiddle.length <= 10) {
    issues.push(`数据中间有空行：${emptyRowsInMiddle.join(', ')}`)
  } else if (emptyRowsInMiddle.length > 10) {
    issues.push(`数据中间有 ${emptyRowsInMiddle.length} 个空行`)
  }

  // 不规则行检测
  const irregularRows: number[] = []
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1) return
    if (row.cellCount !== headerColCount && row.cellCount > 0 && headerColCount > 0) {
      irregularRows.push(rowNum)
    }
  })
  if (irregularRows.length > 0 && irregularRows.length <= 10) {
    issues.push(`列数不一致的行（表头 ${headerColCount} 列）：行 ${irregularRows.join(', ')}`)
  } else if (irregularRows.length > 10) {
    issues.push(`${irregularRows.length} 行的列数与表头 (${headerColCount} 列) 不一致`)
  }

  return issues
}

function numberToColumnLetter(num: number): string {
  let result = ''
  while (num > 0) {
    num--
    result = String.fromCharCode(65 + (num % 26)) + result
    num = Math.floor(num / 26)
  }
  return result
}

// ============ Markdown 解析 ============

interface ParsedSheet {
  name: string
  headers: string[]
  rows: string[][]
}

/**
 * 清理 Sheet 名称，确保符合 Excel 限制（31 字符，禁止 \/*?:[]）
 */
function sanitizeSheetName(name: string): string {
  let cleaned = name.replace(/[\\/*?:[\]]/g, '_')
  if (cleaned.length > 31) {
    cleaned = cleaned.slice(0, 31)
  }
  return cleaned || 'Sheet'
}

/**
 * 从 Markdown 提取所有表格，按 ## 标题分成多个 Sheet
 */
function parseMarkdownTables(markdown: string, defaultSheetName: string): ParsedSheet[] {
  const sheets: ParsedSheet[] = []
  const lines = markdown.split('\n')

  let currentTitle = ''
  let tableLines: string[] = []
  let sheetIndex = 0

  const flushTable = () => {
    if (tableLines.length === 0) return

    const parsed = parseTableLines(tableLines)
    if (parsed) {
      const rawName = currentTitle || (sheetIndex === 0 ? defaultSheetName : `Sheet${sheetIndex + 1}`)
      const name = sanitizeSheetName(rawName)
      let finalName = name
      let dupIdx = 2
      while (sheets.some(s => s.name === finalName)) {
        finalName = sanitizeSheetName(`${name} (${dupIdx++})`)
      }
      sheets.push({ name: finalName, headers: parsed.headers, rows: parsed.rows })
      sheetIndex++
    }
    tableLines = []
  }

  for (const line of lines) {
    const trimmed = line.trim()

    // 检测 ## 标题
    const headingMatch = trimmed.match(/^#{1,3}\s+(.+)$/)
    if (headingMatch) {
      flushTable()
      currentTitle = headingMatch[1].trim()
      continue
    }

    // 检测表格行（以 | 开头或包含 |）
    if (trimmed.startsWith('|') || (trimmed.includes('|') && tableLines.length > 0)) {
      tableLines.push(trimmed)
    } else if (tableLines.length > 0 && trimmed === '') {
      // 空行结束当前表格
      flushTable()
    } else if (tableLines.length > 0) {
      // 非表格行结束当前表格
      flushTable()
    }
  }

  flushTable()
  return sheets
}

/**
 * 解析表格行（含分隔符行）
 */
function parseTableLines(lines: string[]): { headers: string[]; rows: string[][] } | null {
  if (lines.length < 2) return null

  const parseRow = (line: string): string[] => {
    let trimmed = line.trim()
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
    return trimmed
      .split('|')
      .map(cell => cell.trim().replace(/<br\s*\/?>/gi, '\n'))
  }

  const headers = parseRow(lines[0])

  // 找到分隔符行（---）并跳过
  let dataStart = 1
  if (lines.length > 1) {
    const possibleSep = lines[1].trim()
    if (/^[\s|:-]+$/.test(possibleSep)) {
      dataStart = 2
    }
  }

  const rows: string[][] = []
  for (let i = dataStart; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || /^[\s|:-]+$/.test(trimmed)) continue
    rows.push(parseRow(trimmed))
  }

  if (headers.length === 0) return null
  return { headers, rows }
}

type SmartColumnType = 'auto' | 'text' | 'number'

export interface ParsedSmartCell {
  value: string | number | boolean
  numFmt?: string
  hasNewline?: boolean
}

/** 超过 15 位有效数字的数字串（银行卡号/长 ID 等）转 Number 会丢精度，保持为文本 */
function exceedsSafeDigitPrecision(numericStr: string): boolean {
  const unsigned = numericStr.replace(/^-/, '')
  const [intPart = '', decPart = ''] = unsigned.split('.')
  // 去掉前导 0 后看有效整数位 + 小数位长度
  const sigInt = intPart.replace(/^0+/, '')
  if (sigInt.length > 15) return true
  if (sigInt.length + decPart.length > 15 && decPart.length === 0) return true
  if (decPart.length === 0) {
    const num = Number(numericStr)
    if (!Number.isSafeInteger(num)) return true
  }
  return false
}

/**
 * 智能解析单元格值：数字、百分比、布尔值、前导零/长数字保护、换行标记
 */
export function parseSmartCell(
  value: string,
  forcedType: SmartColumnType = 'auto'
): ParsedSmartCell {
  if (value === '') return { value: '' }
  const hasNewline = value.includes('\n')

  if (forcedType === 'text') {
    return { value, hasNewline }
  }

  // 布尔（仅 auto 模式）
  if (forcedType === 'auto') {
    if (value.toLowerCase() === 'true') return { value: true }
    if (value.toLowerCase() === 'false') return { value: false }
  }

  // 百分比（如 5%、12.5%、-0.25%）→ 存数值 + 匹配小数位数的百分比格式
  const pctMatch = value.match(/^(-?\d+(?:\.(\d+))?)%$/)
  if (pctMatch) {
    const num = Number((parseFloat(pctMatch[1]) / 100).toPrecision(12))
    if (Number.isFinite(num)) {
      const decDigits = pctMatch[2]?.length ?? 0
      const numFmt = decDigits > 0 ? `0.${'0'.repeat(Math.min(decDigits, 6))}%` : '0%'
      return { value: num, numFmt }
    }
  }

  // 前导零整数（如 00123、01、-005）在 auto 模式下保持为文本；0 和 0.5 不受影响
  if (forcedType === 'auto' && /^-?0\d+$/.test(value)) {
    return { value, hasNewline }
  }

  // 纯数字（含负数、小数）
  if (/^-?\d+(\.\d+)?$/.test(value)) {
    if (forcedType === 'auto' && exceedsSafeDigitPrecision(value)) {
      return { value, hasNewline }
    }
    return { value: Number(value) }
  }

  // 千分位数字（如 1,234 或 1,234.56）
  if (/^-?\d{1,3}(,\d{3})*(\.\d+)?$/.test(value)) {
    const plain = value.replace(/,/g, '')
    if (forcedType === 'auto' && exceedsSafeDigitPrecision(plain)) {
      return { value, hasNewline }
    }
    return { value: Number(plain) }
  }

  return { value, hasNewline }
}

// ============ 插行/删行：合并单元格与公式引用同步 ============

const EXCEL_MAX_ROWS_LIMIT = 1048576

/**
 * 插入行后同步调整公式中的同表行引用（跳过字符串字面量与跨 Sheet 引用）。
 * Excel 原生插行时相对与 $ 绝对行引用均会随物理行一起移动。
 */
export function adjustFormulaForRowInsert(formula: string, at: number, count: number): string {
  if (count <= 0) return formula
  return formula.replace(
    /"(?:""|[^"])*"|(?:(?:'(?:''|[^'])*'|[A-Za-z0-9_\u4e00-\u9fa5.]+)!)(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)|(?<![A-Za-z0-9_$!])(\$?)([A-Z]+)(\$?)(\d+)(?![A-Za-z0-9_(])/g,
    (match, _crossRef, c1, col, c2, rowStr) => {
      if (!col || !rowStr) return match
      const rowNum = parseInt(rowStr, 10)
      if (rowNum >= at) {
        const nextRow = rowNum + count
        if (nextRow <= EXCEL_MAX_ROWS_LIMIT) {
          return `${c1}${col}${c2}${nextRow}`
        }
      }
      return match
    }
  )
}

/**
 * 删除行 [from..to] 后同步调整公式中的同表行引用（跳过字符串字面量与跨 Sheet 引用）。
 */
export function adjustFormulaForRowDelete(formula: string, from: number, to: number): string {
  const count = to - from + 1
  if (count <= 0) return formula
  return formula.replace(
    /"(?:""|[^"])*"|(?:(?:'(?:''|[^'])*'|[A-Za-z0-9_\u4e00-\u9fa5.]+)!)(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)|(?<![A-Za-z0-9_$!])(\$?)([A-Z]+)(\$?)(\d+):(\$?)([A-Z]+)(\$?)(\d+)(?![A-Za-z0-9_(])|(?<![A-Za-z0-9_$!])(\$?)([A-Z]+)(\$?)(\d+)(?![A-Za-z0-9_(])/g,
    (match, _crossRef, rc1, rcol1, rc2, rrow1, rc3, rcol2, rc4, rrow2, sc1, scol, sc2, srow) => {
      // 范围引用 A1:B5
      if (rcol1 && rrow1 && rcol2 && rrow2) {
        const r1 = parseInt(rrow1, 10)
        const r2 = parseInt(rrow2, 10)
        const minR = Math.min(r1, r2)
        const maxR = Math.max(r1, r2)
        if (minR >= from && maxR <= to) {
          return '#REF!'
        }
        const mapBound = (r: number, isStart: boolean): number => {
          if (r > to) return r - count
          if (r < from) return r
          return isStart ? from : from - 1
        }
        const nr1 = mapBound(r1, r1 <= r2)
        const nr2 = mapBound(r2, r2 < r1)
        if (nr1 < 1 || nr2 < 1) return '#REF!'
        return `${rc1}${rcol1}${rc2}${nr1}:${rc3}${rcol2}${rc4}${nr2}`
      }
      // 单个单元格引用 A2
      if (scol && srow) {
        const r = parseInt(srow, 10)
        if (r >= from && r <= to) return '#REF!'
        if (r > to) return `${sc1}${scol}${sc2}${r - count}`
      }
      return match
    }
  )
}

interface MergeBox {
  sc: number
  sr: number
  ec: number
  er: number
}

function parseMergeBox(ref: string): MergeBox | null {
  const m = ref.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (!m) return null
  return {
    sc: columnLetterToNumber(m[1].toUpperCase()),
    sr: parseInt(m[2], 10),
    ec: columnLetterToNumber(m[3].toUpperCase()),
    er: parseInt(m[4], 10)
  }
}

function spliceRowsPreservingMergesAndFormulas(
  worksheet: import('exceljs').Worksheet,
  op: { kind: 'insert'; at: number; count: number } | { kind: 'delete'; from: number; to: number }
): void {
  // 1. 记录并暂时解除所有合并单元格，同时清空非主格值避免 spliceRows 摊平覆盖
  const rawMerges = Array.isArray(worksheet.model?.merges) ? [...worksheet.model.merges] : []
  const boxes: MergeBox[] = []
  for (const ref of rawMerges) {
    const box = parseMergeBox(ref)
    if (!box) continue
    boxes.push(box)
    try {
      worksheet.unMergeCells(box.sr, box.sc, box.er, box.ec)
    } catch {
      // 忽略异常合并区
    }
    for (let r = box.sr; r <= box.er; r++) {
      for (let c = box.sc; c <= box.ec; c++) {
        if (r === box.sr && c === box.sc) continue
        worksheet.getRow(r).getCell(c).value = null
      }
    }
  }

  // 2. 执行实际的行插入/删除
  if (op.kind === 'insert') {
    worksheet.spliceRows(op.at, 0, ...Array.from({ length: op.count }, () => []))
  } else {
    const count = op.to - op.from + 1
    worksheet.spliceRows(op.from, count)
  }

  // 3. 平移并重新应用合并单元格
  for (const box of boxes) {
    let { sc, sr, ec, er } = box
    if (op.kind === 'insert') {
      if (sr >= op.at) {
        sr += op.count
        er += op.count
      } else if (er >= op.at) {
        er += op.count
      }
    } else {
      const count = op.to - op.from + 1
      if (sr >= op.from && er <= op.to) {
        continue
      }
      if (sr > op.to) {
        sr -= count
        er -= count
      } else if (er >= op.from) {
        if (sr >= op.from) sr = op.from
        if (er <= op.to) er = op.from - 1
        else er -= count
      }
    }
    if (er < sr || (sr === er && sc === ec)) continue
    for (let r = sr; r <= er; r++) {
      for (let c = sc; c <= ec; c++) {
        if (r === sr && c === sc) continue
        worksheet.getRow(r).getCell(c).value = null
      }
    }
    try {
      worksheet.mergeCells(sr, sc, er, ec)
    } catch {
      // 忽略冲突合并区
    }
  }

  // 4. 遍历全表更新公式中的行号引用，并清理过时的 result 缓存
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      const val = cell.value
      if (!val || typeof val !== 'object') return
      const obj = cellValueRecord(val)
      if (!('formula' in obj) || typeof obj.formula !== 'string') return
      const oldFormula = obj.formula
      const newFormula = op.kind === 'insert'
        ? adjustFormulaForRowInsert(oldFormula, op.at, op.count)
        : adjustFormulaForRowDelete(oldFormula, op.from, op.to)
      if (newFormula !== oldFormula) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        cell.value = { formula: newFormula } as any
      }
    })
  })
}

// ============ 辅助函数 ============

/**
 * 对指定范围的数据排序
 */
function applySortToRange(
  worksheet: import('exceljs').Worksheet,
  args: { range: string; column: string; order?: string; has_header?: boolean }
): string {
  const rangeMatch = args.range.match(/([A-Z]+)(\d+):([A-Z]+)(\d+)/i)
  if (!rangeMatch) return '排序失败：无效的范围格式'

  const startCol = columnLetterToNumber(rangeMatch[1])
  const startRow = parseInt(rangeMatch[2])
  const endCol = columnLetterToNumber(rangeMatch[3])
  const endRow = parseInt(rangeMatch[4])
  const sortColNum = columnLetterToNumber(args.column)
  if (sortColNum < startCol || sortColNum > endCol) {
    return `排序失败：排序列 ${args.column} 不在范围 ${args.range} 内`
  }
  const ascending = args.order !== 'desc'
  const hasHeader = args.has_header !== false

  const dataStartRow = hasHeader ? startRow + 1 : startRow

  // 收集所有行数据
  const rows: { sortVal: unknown; rowData: unknown[][] }[] = []
  for (let r = dataStartRow; r <= endRow; r++) {
    const row = worksheet.getRow(r)
    const rowData: unknown[][] = []
    for (let c = startCol; c <= endCol; c++) {
      const cell = row.getCell(c)
      rowData.push([cell.value, cell.style ? JSON.parse(JSON.stringify(cell.style)) : {}])
    }
    const sortCell = row.getCell(sortColNum)
    let sortVal = sortCell.value
    if (typeof sortVal === 'object' && sortVal !== null) {
      const obj = cellValueRecord(sortVal)
      if ('result' in obj) sortVal = obj.result as typeof sortVal
      else if ('text' in obj) sortVal = obj.text as typeof sortVal
    }
    rows.push({ sortVal, rowData })
  }

  // 排序
  rows.sort((a, b) => {
    const va = a.sortVal
    const vb = b.sortVal
    if (va === null || va === undefined) return 1
    if (vb === null || vb === undefined) return -1
    if (typeof va === 'number' && typeof vb === 'number') {
      return ascending ? va - vb : vb - va
    }
    const sa = String(va)
    const sb = String(vb)
    return ascending ? sa.localeCompare(sb, 'zh-CN') : sb.localeCompare(sa, 'zh-CN')
  })

  // 回写排序后的数据
  for (let i = 0; i < rows.length; i++) {
    const r = dataStartRow + i
    const row = worksheet.getRow(r)
    for (let j = 0; j < rows[i].rowData.length; j++) {
      const c = startCol + j
      const cell = row.getCell(c)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cell.value = rows[i].rowData[j][0] as any
      if (rows[i].rowData[j][1]) {
        Object.assign(cell, { style: rows[i].rowData[j][1] })
      }
    }
  }

  return `已按列 ${args.column} ${ascending ? '升序' : '降序'}排序（${rows.length} 行数据）`
}

/**
 * 应用数据验证规则
 */
function applyDataValidation(
  worksheet: import('exceljs').Worksheet,
  args: {
    cells: string; type: string; values?: string[]
    min?: number; max?: number; formula?: string
    prompt?: string; error_message?: string
  }
): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const validation: any = { showErrorMessage: true }

  if (args.error_message) validation.error = args.error_message
  if (args.prompt) {
    validation.showInputMessage = true
    validation.promptTitle = '输入提示'
    validation.prompt = args.prompt
  }

  switch (args.type) {
    case 'list':
      if (!args.values || args.values.length === 0) return '数据验证失败：list 类型需要 values 参数'
      validation.type = 'list'
      validation.allowBlank = true
      validation.formulae = [`"${args.values.map(v => v.replace(/"/g, '""')).join(',')}"`]
      break
    case 'number':
    case 'decimal':
      validation.type = args.type === 'number' ? 'whole' : 'decimal'
      validation.allowBlank = true
      if (args.min !== undefined && args.max !== undefined) {
        validation.operator = 'between'
        validation.formulae = [args.min, args.max]
      } else if (args.min !== undefined) {
        validation.operator = 'greaterThanOrEqual'
        validation.formulae = [args.min]
      } else if (args.max !== undefined) {
        validation.operator = 'lessThanOrEqual'
        validation.formulae = [args.max]
      }
      break
    case 'textLength':
      validation.type = 'textLength'
      validation.allowBlank = true
      if (args.min !== undefined && args.max !== undefined) {
        validation.operator = 'between'
        validation.formulae = [args.min, args.max]
      } else if (args.max !== undefined) {
        validation.operator = 'lessThanOrEqual'
        validation.formulae = [args.max]
      }
      break
    case 'custom':
      if (!args.formula) return '数据验证失败：custom 类型需要 formula 参数'
      validation.type = 'custom'
      validation.formulae = [args.formula]
      break
    default:
      return `数据验证失败：不支持的类型 "${args.type}"`
  }

  // 直接写入 dataValidations.model 的范围 key，避免逐格 getRow/getCell 把空行实体化，
  // 同时避免 ExcelJS 写出重复的两条 <dataValidation>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dvModel = (worksheet as any).dataValidations?.model as Record<string, unknown> | undefined
  const rangeMatch = args.cells.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (rangeMatch && dvModel) {
    const sc = columnLetterToNumber(rangeMatch[1].toUpperCase())
    const sr = parseInt(rangeMatch[2], 10)
    const ec = columnLetterToNumber(rangeMatch[3].toUpperCase())
    const er = parseInt(rangeMatch[4], 10)
    const normalizedRange = `${rangeMatch[1].toUpperCase()}${sr}:${rangeMatch[3].toUpperCase()}${er}`

    // 清理已被新范围覆盖的旧单格或同名 key，防止重复
    for (const existingKey of Object.keys(dvModel)) {
      if (existingKey.toUpperCase() === normalizedRange) {
        delete dvModel[existingKey]
        continue
      }
      const singleMatch = existingKey.match(/^([A-Z]+)(\d+)$/i)
      if (singleMatch) {
        const c = columnLetterToNumber(singleMatch[1].toUpperCase())
        const r = parseInt(singleMatch[2], 10)
        if (c >= sc && c <= ec && r >= sr && r <= er) {
          delete dvModel[existingKey]
        }
      }
    }

    dvModel[normalizedRange] = { ...validation }
    return `已为 ${normalizedRange} 设置数据验证（${args.type}）`
  }

  // 单个单元格
  const singleRef = args.cells.trim().toUpperCase()
  if (dvModel) {
    dvModel[singleRef] = { ...validation }
  } else {
    worksheet.getCell(singleRef).dataValidation = validation
  }
  return `已为 ${singleRef} 设置数据验证（${args.type}）`
}

/**
 * 应用条件格式
 */
function getExistingRulesCount(worksheet: import('exceljs').Worksheet, range: string): number {
  // exceljs 4.x: conditionalFormattings is a plain array but not declared in types
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cfArray = (worksheet as any).conditionalFormattings as Array<{ ref: string; rules: unknown[] }> | undefined
  if (!cfArray) return 0
  const existing = cfArray.find(cf => cf.ref === range)
  return existing ? existing.rules.length : 0
}

function applyConditionalFormat(
  worksheet: import('exceljs').Worksheet,
  args: {
    range: string; type: string; operator?: string
    value?: unknown; style?: Record<string, unknown>; priority?: number
  }
): string {
  const existingCount = getExistingRulesCount(worksheet, args.range)

  switch (args.type) {
    case 'highlight': {
      if (!args.operator) return '条件格式失败：highlight 类型需要 operator 参数'
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rule: any = {
        type: 'cellIs',
        operator: args.operator,
        priority: args.priority || (existingCount + 1),
        style: buildConditionalStyle(args.style)
      }
      if (args.operator === 'between' && Array.isArray(args.value)) {
        rule.formulae = args.value.map(v => typeof v === 'string' ? v : Number(v))
      } else if (args.operator === 'containsText') {
        rule.type = 'containsText'
        rule.operator = 'containsText'
        rule.text = String(args.value)
      } else if (args.value !== undefined) {
        rule.formulae = [typeof args.value === 'string' ? args.value : Number(args.value)]
      }
      worksheet.addConditionalFormatting({ ref: args.range, rules: [rule] })
      return `已为 ${args.range} 添加条件格式（${args.operator}）`
    }
    case 'colorScale': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rule: any = {
        type: 'colorScale',
        priority: args.priority || (existingCount + 1),
        cfvo: [
          { type: 'min' },
          { type: 'max' }
        ],
        color: [
          { argb: 'FFF8696B' },
          { argb: 'FF63BE7B' }
        ]
      }
      worksheet.addConditionalFormatting({ ref: args.range, rules: [rule] })
      return `已为 ${args.range} 添加色阶条件格式`
    }
    case 'dataBar': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rule: any = {
        type: 'dataBar',
        priority: args.priority || (existingCount + 1),
        minLength: 0,
        maxLength: 100,
        cfvo: [
          { type: 'min' },
          { type: 'max' }
        ],
        color: { argb: 'FF638EC6' }
      }
      worksheet.addConditionalFormatting({ ref: args.range, rules: [rule] })
      return `已为 ${args.range} 添加数据条条件格式`
    }
    case 'duplicates': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rule: any = {
        type: 'expression',
        priority: args.priority || (existingCount + 1),
        formulae: [`COUNTIF(${args.range},${args.range.split(':')[0]})>1`],
        style: buildConditionalStyle(args.style || { background: 'FFC7CE', color: '9C0006' })
      }
      worksheet.addConditionalFormatting({ ref: args.range, rules: [rule] })
      return `已为 ${args.range} 添加重复值高亮`
    }
    case 'topN': {
      const n = typeof args.value === 'number' ? args.value : 10
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rule: any = {
        type: 'top10',
        priority: args.priority || (existingCount + 1),
        rank: n,
        percent: false,
        bottom: false,
        style: buildConditionalStyle(args.style || { background: 'C6EFCE', color: '006100' })
      }
      worksheet.addConditionalFormatting({ ref: args.range, rules: [rule] })
      return `已为 ${args.range} 添加 Top ${n} 条件格式`
    }
    default:
      return `条件格式失败：不支持的类型 "${args.type}"`
  }
}

function buildConditionalStyle(style?: Record<string, unknown>): Partial<import('exceljs').Style> {
  if (!style) return {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: any = {}

  if (style.background) {
    result.fill = {
      type: 'pattern',
      pattern: 'solid',
      bgColor: { argb: `FF${String(style.background).replace(/^#/, '')}` }
    }
  }

  const fontProps: Record<string, unknown> = {}
  if (style.color) fontProps.color = { argb: `FF${String(style.color).replace(/^#/, '')}` }
  if (style.bold) fontProps.bold = true
  if (style.italic) fontProps.italic = true
  if (Object.keys(fontProps).length > 0) result.font = fontProps

  return result
}

/**
 * 解析引用并应用样式到对应单元格
 * 支持单个单元格 "A1"、范围 "A1:C3"、整列 "A:A"、整行 "1:1"
 */
function applyStyleToRef(
  worksheet: import('exceljs').Worksheet,
  ref: string,
  cellStyle: ExcelCellStyle
): number {
  let count = 0

  // 范围格式 "A1:C3"
  const rangeMatch = ref.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (rangeMatch) {
    const startCol = columnLetterToNumber(rangeMatch[1])
    const startRow = parseInt(rangeMatch[2])
    const endCol = columnLetterToNumber(rangeMatch[3])
    const endRow = parseInt(rangeMatch[4])
    for (let r = startRow; r <= endRow; r++) {
      for (let c = startCol; c <= endCol; c++) {
        applyCellStyle(worksheet.getRow(r).getCell(c), cellStyle)
        count++
      }
    }
    return count
  }

  // 整列格式 "A:A" 或 "A:C"
  const colMatch = ref.match(/^([A-Z]+):([A-Z]+)$/i)
  if (colMatch) {
    const startCol = columnLetterToNumber(colMatch[1])
    const endCol = columnLetterToNumber(colMatch[2])
    const maxRow = Math.max(worksheet.rowCount, 1)
    for (let r = 1; r <= maxRow; r++) {
      for (let c = startCol; c <= endCol; c++) {
        applyCellStyle(worksheet.getRow(r).getCell(c), cellStyle)
        count++
      }
    }
    return count
  }

  // 整行格式 "1:1" 或 "1:3"
  const rowMatch = ref.match(/^(\d+):(\d+)$/)
  if (rowMatch) {
    const startRow = parseInt(rowMatch[1])
    const endRow = parseInt(rowMatch[2])
    const maxCol = Math.max(worksheet.columnCount, 1)
    for (let r = startRow; r <= endRow; r++) {
      for (let c = 1; c <= maxCol; c++) {
        applyCellStyle(worksheet.getRow(r).getCell(c), cellStyle)
        count++
      }
    }
    return count
  }

  // 单个单元格 "A1"
  applyCellStyle(worksheet.getCell(ref), cellStyle)
  return 1
}

/**
 * 计算引用覆盖的单元格数量（用于排序，大范围先应用）
 */
function calcRefCellCount(ref: string): number {
  const rangeMatch = ref.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (rangeMatch) {
    const cols = columnLetterToNumber(rangeMatch[3]) - columnLetterToNumber(rangeMatch[1]) + 1
    const rows = parseInt(rangeMatch[4]) - parseInt(rangeMatch[2]) + 1
    return cols * rows
  }
  // 整列/整行视为非常大的范围
  if (/^[A-Z]+:[A-Z]+$/i.test(ref)) return 100000
  if (/^\d+:\d+$/.test(ref)) return 100000
  // 单个单元格
  return 1
}

function columnLetterToNumber(letter: string): number {
  let result = 0
  for (let i = 0; i < letter.length; i++) {
    result = result * 26 + (letter.toUpperCase().charCodeAt(i) - 64)
  }
  return result
}

/**
 * 将单元格引用（A1、A1:C3、A:A、1:3）展开为 row,col 坐标并加入集合
 */
function addCellsFromRef(set: Set<string>, ref: string, maxRow?: number, maxCol?: number): void {
  // 范围 "A1:C3"
  const rangeMatch = ref.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (rangeMatch) {
    const sc = columnLetterToNumber(rangeMatch[1])
    const sr = parseInt(rangeMatch[2])
    const ec = columnLetterToNumber(rangeMatch[3])
    const er = parseInt(rangeMatch[4])
    for (let r = sr; r <= er; r++) {
      for (let c = sc; c <= ec; c++) {
        set.add(`${r},${c}`)
      }
    }
    return
  }

  // 整列 "A:C"
  const colMatch = ref.match(/^([A-Z]+):([A-Z]+)$/i)
  if (colMatch && maxRow) {
    const sc = columnLetterToNumber(colMatch[1])
    const ec = columnLetterToNumber(colMatch[2])
    for (let r = 1; r <= maxRow; r++) {
      for (let c = sc; c <= ec; c++) {
        set.add(`${r},${c}`)
      }
    }
    return
  }

  // 整行 "1:3"
  const rowMatch = ref.match(/^(\d+):(\d+)$/)
  if (rowMatch && maxCol) {
    const sr = parseInt(rowMatch[1])
    const er = parseInt(rowMatch[2])
    for (let r = sr; r <= er; r++) {
      for (let c = 1; c <= maxCol; c++) {
        set.add(`${r},${c}`)
      }
    }
    return
  }

  // 单个单元格 "A1"
  const cellMatch = ref.match(/^([A-Z]+)(\d+)$/i)
  if (cellMatch) {
    set.add(`${parseInt(cellMatch[2])},${columnLetterToNumber(cellMatch[1])}`)
  }
}

/**
 * 提取单元格的非默认样式，返回紧凑标注（如 `[bg:#4472C4 bold color:#FFF]`）
 * 仅在 include_styles=true 时调用
 */
function formatCellStyle(cell: import('exceljs').Cell): string {
  const parts: string[] = []

  // 背景色
  const fill = cell.fill
  if (fill && 'fgColor' in fill && fill.fgColor) {
    const argb = fill.fgColor.argb
    if (argb && argb !== 'FF000000' && argb !== '00000000') {
      // 去掉 alpha 前缀 FF，只保留 RGB
      const rgb = argb.length === 8 ? argb.slice(2) : argb
      parts.push(`bg:#${rgb}`)
    }
  }

  // 字体颜色
  const fontColor = cell.font?.color
  if (fontColor?.argb) {
    const argb = fontColor.argb
    if (argb !== 'FF000000') {
      const rgb = argb.length === 8 ? argb.slice(2) : argb
      parts.push(`color:#${rgb}`)
    }
  }

  // 加粗
  if (cell.font?.bold) parts.push('bold')

  // 斜体
  if (cell.font?.italic) parts.push('italic')

  // 字体名（非默认时）
  if (cell.font?.name && !['Calibri', '等线'].includes(cell.font.name)) {
    parts.push(`font:${cell.font.name}`)
  }

  // 字号（非默认 11 时）
  if (cell.font?.size && cell.font.size !== 11) {
    parts.push(`size:${cell.font.size}`)
  }

  // 对齐
  const horizontalAlign = cell.alignment?.horizontal as string | undefined
  if (horizontalAlign && horizontalAlign !== 'general') {
    parts.push(`align:${horizontalAlign}`)
  }

  // 数字格式
  if (cell.numFmt && cell.numFmt !== 'General') {
    parts.push(`fmt:${cell.numFmt}`)
  }

  if (parts.length === 0) return ''
  return `[${parts.join(' ')}]`
}

function truncateFromEnd(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return '...' + text.slice(-maxLength + 3)
}

// ============ 样式管理工具 ============

function sanitizeStyleName(name: unknown): string {
  if (!name || typeof name !== 'string') return ''
  return name.trim().replace(/[^\w\u4e00-\u9fff\u3000-\u303f\s-]/g, '').slice(0, 50)
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target }
  for (const key of Object.keys(source)) {
    if (
      source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) &&
      target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key] as Record<string, unknown>, source[key] as Record<string, unknown>)
    } else {
      result[key] = source[key]
    }
  }
  return result
}

async function excelCreateStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = sanitizeStyleName(args.name as string)
  if (!name) {
    return { success: false, output: '', error: t('excel.style_name_required') }
  }

  const configInput = args.config as Record<string, unknown> | undefined
  const baseStyle = args.base as string | undefined
  const setAsDefault = args.set_as_default === true

  try {
    // 构建基础配置
    let baseConfig: Record<string, unknown> = {}
    if (baseStyle) {
      const basePreset = PRESET_STYLES[baseStyle]
      if (basePreset) {
        baseConfig = JSON.parse(JSON.stringify(basePreset.config))
      } else if (customStyles.has(baseStyle)) {
        baseConfig = JSON.parse(JSON.stringify(customStyles.get(baseStyle)!.config))
      }
    }

    const mergedConfig = configInput
      ? deepMerge(baseConfig, configInput)
      : baseConfig

    const styleConfig: ExcelStyleConfig = {
      name,
      sourceType: 'custom',
      isDefault: setAsDefault,
      config: mergedConfig as ExcelStyleConfig['config']
    }

    if (setAsDefault) {
      defaultStyleName = name
    }

    customStyles.set(name, styleConfig)

    const docId = await saveStyleToKnowledge(styleConfig)
    if (!docId) {
      saveCustomStylesToFile()
    }

    const output = t('excel.style_created', { name }) +
      (setAsDefault ? '\n' + t('excel.style_set_as_default', { name }) : '')

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_create_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('excel.style_create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

async function excelEditStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = args.name as string
  const configPatch = args.config as Record<string, unknown> | undefined
  const newName = args.new_name as string | undefined

  if (!name) {
    return { success: false, output: '', error: t('excel.style_name_required') }
  }

  try {
    let existing: ExcelStyleConfig | undefined = customStyles.get(name)
    let isPreset = false

    if (!existing) {
      if (PRESET_STYLES[name]) {
        isPreset = true
        existing = JSON.parse(JSON.stringify(PRESET_STYLES[name]))
        existing!.sourceType = 'custom'
      } else {
        return { success: false, output: '', error: t('excel.style_not_found', { name }) }
      }
    }

    if (configPatch) {
      existing!.config = deepMerge(
        existing!.config as unknown as Record<string, unknown>,
        configPatch
      ) as ExcelStyleConfig['config']
    }

    const finalName = newName || (isPreset ? `${name}-custom` : name)
    existing!.name = finalName

    if (newName && newName !== name && !isPreset) {
      customStyles.delete(name)
      const oldDocId = styleDocIds.get(name)
      if (oldDocId) {
        try {
          const knowledgeService = getKnowledgeService()
          if (knowledgeService && knowledgeService.isEnabled()) {
            await knowledgeService.removeDocument(oldDocId)
          }
        } catch (e) { log.warn('Failed to remove old style doc:', e) }
        styleDocIds.delete(name)
      }
    }

    customStyles.set(finalName, existing!)

    const docId = await saveStyleToKnowledge(existing!)
    if (!docId) {
      saveCustomStylesToFile()
    }

    const output = isPreset
      ? t('excel.style_copied_and_edited', { from: name, to: finalName })
      : t('excel.style_edited', { name: finalName })

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_edit_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    return { success: false, output: '', error: errorMsg }
  }
}

async function excelDeleteStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = args.name as string
  if (!name) {
    return { success: false, output: '', error: t('excel.style_name_required') }
  }

  if (PRESET_STYLES[name] && !customStyles.has(name)) {
    return { success: false, output: '', error: t('excel.style_preset_cannot_delete', { name }) }
  }

  if (!customStyles.has(name)) {
    return { success: false, output: '', error: t('excel.style_not_found', { name }) }
  }

  try {
    customStyles.delete(name)

    const docId = styleDocIds.get(name)
    if (docId) {
      try {
        const knowledgeService = getKnowledgeService()
        if (knowledgeService && knowledgeService.isEnabled()) {
          await knowledgeService.removeDocument(docId)
        }
      } catch { /* ignore */ }
      styleDocIds.delete(name)
    }

    if (defaultStyleName === name) {
      defaultStyleName = null
    }

    saveCustomStylesToFile()

    const output = t('excel.style_deleted', { name })

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_delete_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    return { success: false, output: '', error: errorMsg }
  }
}

async function excelListStyles(
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const lines: string[] = ['## Excel 预设样式\n']

  for (const [key, style] of Object.entries(PRESET_STYLES)) {
    const isDefault = defaultStyleName === key
    const hBg = style.config.header?.background ? ` 表头#${style.config.header.background}` : ''
    const alt = style.config.data?.alternatingColors ? ' 交替行色' : ''
    const freeze = style.config.freezeHeader ? ' 冻结表头' : ''
    lines.push(`- **${key}**：${style.name}${hBg}${alt}${freeze}${isDefault ? ' ⭐默认' : ''}`)
  }

  if (customStyles.size > 0) {
    lines.push('\n## 自定义样式\n')
    for (const [name] of customStyles.entries()) {
      const isDefault = defaultStyleName === name
      lines.push(`- **${name}**${isDefault ? ' ⭐默认' : ''}`)
    }
  }

  const output = lines.join('\n')

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'excel_list_styles',
    toolResult: output
  })

  return { success: true, output }
}

async function excelSetDefaultStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = args.name as string
  if (!name) {
    return { success: false, output: '', error: t('excel.style_name_required') }
  }

  if (!PRESET_STYLES[name] && !customStyles.has(name)) {
    return { success: false, output: '', error: t('excel.style_not_found', { name }) }
  }

  defaultStyleName = name

  const knowledgeService = getKnowledgeService()
  if (knowledgeService && knowledgeService.isEnabled()) {
    await saveDefaultStyleSetting()
  } else {
    saveCustomStylesToFile()
  }

  const output = t('excel.style_set_as_default', { name })

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'excel_set_default_style',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 用 JSON 数据填充 Excel 模板
 */
async function excelMergeTemplate(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const templateRaw = args.template as string | undefined
  const outputRaw = args.output as string | undefined
  const data = args.data as Record<string, unknown> | undefined
  const records = Array.isArray(args.records) ? args.records as Record<string, unknown>[] : null
  const outputPattern = typeof args.output_pattern === 'string' ? args.output_pattern.trim() : ''
  const sheet = args.sheet as string | undefined
  const onMissing = (args.on_missing as 'error' | 'keep' | 'empty' | undefined) ?? 'error'

  if (!templateRaw) {
    return { success: false, output: '', error: t('excel.merge_template_required') }
  }

  const templatePath = resolvePath(ptyId, templateRaw)
  if (!fs.existsSync(templatePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: templatePath }) }
  }
  if (!isExcelLikePath(templatePath)) {
    return { success: false, output: '', error: t('excel.merge_not_xlsx', { path: templatePath }) }
  }

  if (isSessionOpen(templatePath)) {
    return { success: false, output: '', error: t('excel.merge_template_in_session', { path: templatePath }) }
  }

  const hasEach = await templateHasEachLoop(templatePath)
  const useOfficeCli = !hasEach && !sheet && onMissing !== 'empty' && Boolean(OfficeCli.locate())

  const mergeOneExcel = async (record: Record<string, unknown>, outPath: string) => {
    const originalBytes = fs.existsSync(outPath) ? fs.readFileSync(outPath) : null
    if (useOfficeCli) {
      const res = await mergeSingleWithOfficeCli(templatePath, outPath, record)
      if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
        rollbackOutputOnMergeFailure(outPath, originalBytes)
        throw new Error(t('excel.merge_missing_fields', { fields: res.unresolvedPlaceholders.join(', ') }))
      }
      return {
        replacedKeys: res.replacedKeys,
        unresolvedPlaceholders: res.unresolvedPlaceholders,
        loopSummary: '',
      }
    }
    const result = await mergeXlsxFile(templatePath, outPath, record, { onMissing, sheet })
    if (onMissing === 'error' && result.missing.length > 0) {
      rollbackOutputOnMergeFailure(outPath, originalBytes)
      throw new Error(t('excel.merge_missing_fields', { fields: result.missing.join(', ') }))
    }
    const loopSummary = result.loopExpansions.length > 0
      ? '\n' + result.loopExpansions
        .map(l => t('excel.merge_loop_summary', { sheet: l.sheet, field: l.field, count: l.count }))
        .join('\n')
      : ''
    return {
      replacedKeys: result.replaced.length,
      unresolvedPlaceholders: result.missing,
      loopSummary,
    }
  }

  // 批量模式：records + output_pattern
  if (records && records.length > 0) {
    if (!outputPattern) {
      return { success: false, output: '', error: '批量模式需要提供 output_pattern（如 "output/报价单-{{customer}}.xlsx"）。' }
    }
    executor.addStep({
      type: 'tool_call',
      content: `批量填充 Excel 模板（${records.length} 份）：${templatePath}`,
      toolName: 'excel_merge_template',
      toolArgs: { template: templatePath, count: records.length, output_pattern: outputPattern },
    })

    const summary = await runBatchTemplateMerge({
      templatePath,
      records,
      outputPattern,
      defaultExt: path.extname(templatePath) || '.xlsx',
      resolvePath: p => resolvePath(ptyId, p),
      beforeWrite: outPath => snapshotOfficeFileBeforeOverwrite(outPath, documentConversationId(executor)),
      mergeOne: async (record, outPath) => {
        const r = await mergeOneExcel(record, outPath)
        return { replacedKeys: r.replacedKeys, unresolvedPlaceholders: r.unresolvedPlaceholders }
      },
    })

    let previewHtml = ''
    if (summary.firstSuccessPath) {
      try {
        previewHtml = await renderExcelFilePreviewHtml(summary.firstSuccessPath)
      } catch (e) {
        log.warn('Failed to generate Excel batch merge preview:', e)
      }
    }

    const report = formatBatchMergeReport(summary)
    executor.addStep({
      type: 'tool_result',
      content: `Excel 批量生成完成：${summary.succeeded}/${summary.total} 份`,
      toolName: 'excel_merge_template',
      toolResult: report.slice(0, 500),
      canvasData: previewHtml && summary.firstSuccessPath
        ? spreadsheetCanvasData('open', summary.firstSuccessPath, previewHtml, { title: path.basename(summary.firstSuccessPath) })
        : undefined,
    })

    return {
      success: summary.succeeded > 0,
      output: report,
      ...(summary.succeeded === 0 ? { error: report } : {}),
    }
  }

  // 单份模式
  if (!outputRaw) {
    return { success: false, output: '', error: t('excel.merge_output_required') }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { success: false, output: '', error: t('excel.merge_data_required') }
  }

  const outputPath = resolvePath(ptyId, outputRaw)
  if (templatePath === outputPath) {
    return { success: false, output: '', error: t('excel.merge_same_path') }
  }

  const outDir = path.dirname(outputPath)
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true })
  }

  try {
    snapshotOfficeFileBeforeOverwrite(outputPath, documentConversationId(executor))
    const merged = await mergeOneExcel(data, outputPath)

    let previewHtml = ''
    try {
      previewHtml = await renderExcelFilePreviewHtml(outputPath)
    } catch (e) {
      log.warn('Failed to generate Excel merge preview:', e)
    }

    const missingNote = merged.unresolvedPlaceholders.length > 0
      ? '\n' + t('excel.merge_missing_fields_warning', { fields: merged.unresolvedPlaceholders.join(', ') })
      : ''

    const output = t('excel.merge_success', {
      output: outputPath,
      replaced: merged.replacedKeys
    }) + merged.loopSummary + missingNote

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'excel_merge_template',
      toolResult: output,
      canvasData: previewHtml
        ? spreadsheetCanvasData('open', outputPath, previewHtml, { title: path.basename(outputPath) })
        : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    const missingPrefix = t('excel.merge_missing_fields', { fields: '' }).slice(0, 6)
    return {
      success: false,
      output: '',
      error: errorMsg.startsWith(missingPrefix) ? errorMsg : t('excel.merge_failed', { error: errorMsg }),
    }
  }
}

/**
 * 基于 OfficeCLI 对已有 Excel / WPS 表格执行保结构原位编辑（保留透视表、图表、条件格式）
 */
async function excelEdit(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  const rawOps = args.operations
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return { success: false, output: '', error: '请提供至少一条 operations 原位编辑操作。' }
  }

  const filePath = resolvePath(ptyId, String(args.path))
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  // 若正被旧 ExcelJS 会话以未保存状态打开，拒绝覆盖以免丢会话内修改
  const existingSession = getSession(filePath)
  if (existingSession?.dirty) {
    return {
      success: false,
      output: '',
      error: `文件 ${filePath} 在当前会话中有未保存的修改，请先 excel_save 保存或 excel_close(discard_changes=true) 后再调用 excel_edit。`
    }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法执行保结构原位编辑。' }
    }
    throw err
  }

  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const riskLevel = !inWorkspace && !createdHere ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: `原位编辑表格：${filePath}`,
    toolName: 'excel_edit',
    toolArgs: args,
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'excel_edit',
      { path: filePath, operations: rawOps },
      riskLevel,
      '原位编辑表格'
    )
    if (!approved) {
      return { success: false, output: '', error: t('excel.user_rejected') }
    }
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))
    const summary = await applyExcelEditOperations(
      cli,
      filePath,
      rawOps as ExcelEditOperation[],
      p => resolvePath(ptyId, p)
    )

    // 清理干净的旧会话缓存，避免后续读到旧内存副本
    if (existingSession && !existingSession.dirty) {
      closeSession(filePath, true)
    }

    let previewHtml: string | undefined
    try {
      previewHtml = await renderExcelFilePreviewHtml(filePath)
    } catch (e) {
      log.warn('Failed to render Excel edit preview:', e)
    }

    const issueHint = await formatCriticalIssuesHint(filePath)
    const header = `已完成 ${summary.succeededOps} 项表格原位编辑：${filePath}`
    const detailLines = summary.details.length > 0
      ? '\n\n' + summary.details.map(line => `- ${line}`).join('\n')
      : ''
    const output = `${header}${detailLines}${issueHint ?? ''}`

    executor.addStep({
      type: 'tool_result',
      content: header,
      toolName: 'excel_edit',
      toolResult: output.slice(0, 500),
      canvasData: previewHtml
        ? spreadsheetCanvasData('open', filePath, previewHtml, { title: path.basename(filePath) })
        : undefined
    })

    return { success: true, output }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 基于 OfficeCLI 体检 Excel / WPS 表格的公式错误与结构问题
 */
async function excelInspect(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  const filePath = resolvePath(ptyId, String(args.path))
  const typeArg = typeof args.type === 'string' && ['format', 'content', 'structure'].includes(args.type)
    ? args.type as 'format' | 'content' | 'structure'
    : undefined
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined

  executor.addStep({
    type: 'tool_call',
    content: `体检表格：${filePath}`,
    toolName: 'excel_inspect',
    toolArgs: args
  })

  try {
    const res = await inspectOfficeDocument(filePath, { type: typeArg, limit })
    if (!res.success) {
      return { success: false, output: '', error: res.error || '表格体检失败' }
    }
    executor.addStep({
      type: 'tool_result',
      content: `表格体检完成：${res.issueCount} 项问题（错误 ${res.criticalCount}）`,
      toolName: 'excel_inspect',
      toolResult: res.output.slice(0, 500)
    })
    return { success: true, output: res.output }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

