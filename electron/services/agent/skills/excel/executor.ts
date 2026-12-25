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
  PRESET_STYLES,
  getStyleConfig,
  applyHeaderStyle,
  applyDataStyle,
  applyFreezeHeader,
  autoFitColumns,
  type ExcelStyleConfig
} from './styles'
import { mergeXlsxFile } from './template-merge'
import { formatCellValue, validateExpectedOriginals } from './cell-value'
import { renderExcelWorkbookPreviewHtml, type PreviewWorksheet } from './preview-html'
import { buildReadRangeMarkdownTable } from './read-markdown'
import {
  OfficeCli,
  OfficeCliNotFoundError,
  extractOfficeCliBatchWarnings,
  formatCriticalIssuesHint,
  formatOfficeCliBatchWarningsHint,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'
import { inspectOfficeDocument } from '../../../office/inspect'
import {
  formatBatchMergeReport,
  mergeSingleWithOfficeCli,
  rollbackOutputOnMergeFailure,
  runBatchTemplateMerge,
  templateHasEachLoop,
} from '../../../office/batch-merge'
import {
  applyExcelEditOperations,
  formatExcelPermissionError,
  loadExcelJs,
  loadExcelWorkbookForRead,
  renderExcelFilePreviewHtml,
  translateExcelReadError,
  type ExcelEditOperation,
  type LocalExcelOp,
} from './officecli-ops'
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
 * 执行 Excel 技能工具（全无状态架构）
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
    case 'excel_read':
      return await excelRead(ptyId, args, executor)
    case 'excel_edit':
      return await excelEdit(ptyId, args, toolCallId, config, executor)
    case 'excel_inspect':
      return await excelInspect(ptyId, args, executor)
    case 'excel_from_markdown':
      return await excelFromMarkdown(ptyId, args, toolCallId, config, executor)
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
 * 无状态读取 Excel / WPS 表格数据（免 open，支持概览 / 指定 Sheet / 指定范围，并推送右侧预览）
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
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  const sheetName = args.sheet as string | undefined
  const range = args.range as string | undefined
  const includeStyles = args.include_styles === true

  let workbook: import('exceljs').Workbook
  try {
    workbook = await loadExcelWorkbookForRead(filePath)
  } catch (error) {
    if (isWpsSheetPath(filePath)) {
      return { success: false, output: '', error: t('excel.et_unsupported') }
    }
    const errorMsg = error instanceof Error ? error.message : t('excel.open_failed')
    return { success: false, output: '', error: errorMsg }
  }

  // 如果没有指定 sheet，返回工作簿概览并推送预览
  if (!sheetName) {
    const sheets: string[] = []
    workbook.eachSheet((worksheet) => {
      const stateLabel = worksheet.state === 'hidden'
        ? ' [hidden]'
        : worksheet.state === 'veryHidden'
          ? ' [veryHidden]'
          : ''
      const mergesCount = Array.isArray(worksheet.model?.merges) ? worksheet.model.merges.length : 0
      const mergeNote = mergesCount > 0 ? `（含 ${mergesCount} 处合并单元格）` : ''
      sheets.push(`- **${worksheet.name}**${stateLabel}: ${worksheet.rowCount} ${t('excel.rows')} x ${worksheet.columnCount} ${t('excel.columns')}${mergeNote}`)
    })

    const output = `## ${t('excel.workbook_overview')}\n\n${t('excel.file')}: ${path.basename(filePath)}\n${t('excel.sheet_count')}: ${workbook.worksheets.length}\n\n${sheets.join('\n')}\n\n💡 ${t('excel.read_hint')}`

    let previewHtml = ''
    try {
      previewHtml = renderExcelWorkbookPreviewHtml(
        workbook.worksheets as unknown as readonly PreviewWorksheet[]
      )
    } catch (e) {
      log.warn('Failed to render Excel read overview preview:', e)
    }

    executor.addStep({
      type: 'tool_result',
      content: `${t('excel.read_success')}: ${workbook.worksheets.length} sheets`,
      toolName: 'excel_read',
      toolResult: truncateFromEnd(output, 500),
      canvasData: previewHtml
        ? spreadsheetCanvasData('open', filePath, previewHtml, { title: path.basename(filePath) })
        : undefined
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
    const rangeMatch = range.trim().match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
    if (!rangeMatch) {
      return {
        success: false,
        output: '',
        error: `无效的 range 参数："${range}"（应为类似 "A1:D10" 的连续单元格区域）`
      }
    }
    startCol = columnLetterToNumber(rangeMatch[1])
    startRow = parseInt(rangeMatch[2], 10)
    endCol = columnLetterToNumber(rangeMatch[3])
    endRow = parseInt(rangeMatch[4], 10)
    if (startRow < 1 || startCol < 1 || endRow < startRow || endCol < startCol) {
      return {
        success: false,
        output: '',
        error: `无效的 range 参数："${range}"（起始行列须为正整数且不大于结束行列）`
      }
    }
  }

  // 应用限制（默认 50 行，上限 500 行；显式传入非正整数直接报错，不静默回退）
  let maxRows = 50
  if (args.max_rows !== undefined && args.max_rows !== null) {
    const rawMaxRows = Number(args.max_rows)
    if (!Number.isInteger(rawMaxRows) || rawMaxRows < 1) {
      return {
        success: false,
        output: '',
        error: `无效的 max_rows 参数：${String(args.max_rows)}（应为 1 到 500 之间的正整数）`
      }
    }
    maxRows = Math.min(rawMaxRows, 500)
  }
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

  let previewHtml = ''
  try {
    previewHtml = renderExcelWorkbookPreviewHtml(
      workbook.worksheets as unknown as readonly PreviewWorksheet[],
      { activeSheet: sheetName }
    )
  } catch (e) {
    log.warn('Failed to render Excel read preview:', e)
  }

  executor.addStep({
    type: 'tool_result',
    content: `${t('excel.read_success')}: ${sheetName} (${rows.length} ${t('excel.rows')})`,
    toolName: 'excel_read',
    toolResult: truncateFromEnd(markdown, 500),
    canvasData: previewHtml
      ? spreadsheetCanvasData('open', filePath, previewHtml, { title: path.basename(filePath) })
      : undefined
  })

  return { success: true, output: markdown }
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

      // 写入数据行 + 应用主题样式（空单元格落盘为 null，保证 ISBLANK / COUNTA 语义正确）
      for (let i = 0; i < sheet.rows.length; i++) {
        const parsedRow = sheet.rows[i].map((raw, colIdx) => parseSmartCell(raw, resolveColumnType(colIdx)))
        const rowValues = parsedRow.map(p => (p.value === '' ? null : p.value))
        const dataRow = worksheet.addRow(rowValues)
        const totalCols = Math.max(sheet.headers.length, parsedRow.length)
        for (let colNumber = 1; colNumber <= totalCols; colNumber++) {
          const cell = dataRow.getCell(colNumber)
          applyDataStyle(cell, styleConfig, i)
          const parsed = parsedRow[colNumber - 1]
          if (parsed?.numFmt) {
            cell.numFmt = parsed.numFmt
          }
          if (parsed?.hasNewline) {
            cell.alignment = { ...(cell.alignment || {}), wrapText: true }
          }
        }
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
      previewHtml = renderExcelWorkbookPreviewHtml(
        workbook.worksheets as unknown as readonly PreviewWorksheet[]
      )
    } catch (e) {
      log.warn('Failed to generate Excel from-markdown preview:', e)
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

// ============ 工作簿分析（合并入 excel_inspect） ============

type AnalysisCheck = 'errors' | 'formulas' | 'summary' | 'duplicates' | 'structure'
const ALL_ANALYSIS_CHECKS: AnalysisCheck[] = ['errors', 'formulas', 'summary', 'duplicates', 'structure']

async function buildWorkbookAnalysisReport(
  workbook: import('exceljs').Workbook,
  filePath: string,
  sheetName: string | undefined,
  checks: AnalysisCheck[]
): Promise<{ output: string; totalIssues: number; sheetCount: number } | { error: string }> {
  const worksheets = sheetName
    ? [workbook.getWorksheet(sheetName)].filter(Boolean) as import('exceljs').Worksheet[]
    : workbook.worksheets

  if (worksheets.length === 0) {
    return { error: sheetName ? t('excel.sheet_not_found', { name: sheetName }) : 'No worksheets found' }
  }

  const sections: string[] = [`## 工作簿深度分析\n\n文件：${path.basename(filePath)}\n`]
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

  sections.push(`---\n**深度分析问题数**：${totalIssues}`)

  return {
    output: sections.join('\n'),
    totalIssues,
    sheetCount: worksheets.length
  }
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
    await cli.closeQuietly(tmpPath).catch(() => {})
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

  // 不规则行检测（比较各行最后一个非空列号，避免 ExcelJS 空占位格干扰）
  const lastNonEmptyCol = (row: import('exceljs').Row): number => {
    let maxCol = 0
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const v = cell.value
      if (v !== null && v !== undefined && v !== '') {
        maxCol = Math.max(maxCol, colNumber)
      }
    })
    return maxCol
  }
  const headerLastCol = lastNonEmptyCol(ws.getRow(1))
  const irregularRows: number[] = []
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1) return
    const rowLastCol = lastNonEmptyCol(row)
    if (rowLastCol > 0 && headerLastCol > 0 && rowLastCol !== headerLastCol) {
      irregularRows.push(rowNum)
    }
  })
  if (irregularRows.length > 0 && irregularRows.length <= 10) {
    issues.push(`列数不一致的行（表头 ${headerLastCol} 列）：行 ${irregularRows.join(', ')}`)
  } else if (irregularRows.length > 10) {
    issues.push(`${irregularRows.length} 行的列数与表头 (${headerLastCol} 列) 不一致`)
  }

  // 数值列混入文本型数字检测（排除 00123 等前导零编码）
  const numericTextRe = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
  const numericCommaRe = /^-?\d{1,3}(?:,\d{3})*(?:\.\d+)?$/
  const maxCheckCols = Math.min(ws.columnCount, 30)
  for (let c = 1; c <= maxCheckCols; c++) {
    let numCount = 0
    const textNumRows: number[] = []
    for (let r = 2; r <= ws.rowCount; r++) {
      const val = ws.getRow(r).getCell(c).value
      if (typeof val === 'number') {
        numCount++
      } else if (typeof val === 'object' && val !== null && 'result' in cellValueRecord(val)) {
        if (typeof cellValueRecord(val).result === 'number') numCount++
      } else if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed && (numericTextRe.test(trimmed) || numericCommaRe.test(trimmed))) {
          textNumRows.push(r)
        }
      }
    }
    if (numCount > 0 && textNumRows.length > 0) {
      const header = formatCellValue(ws.getRow(1).getCell(c).value).slice(0, 20) || `(col ${c})`
      const colLetter = numberToColumnLetter(c)
      const rowList = textNumRows.length <= 10
        ? `行 ${textNumRows.join(', ')}`
        : `${textNumRows.length} 行（如行 ${textNumRows.slice(0, 5).join(', ')}）`
      issues.push(`数值列 ${colLetter}（${header}）混入文本型数字：${rowList}`)
    }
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

export function shiftFormulaRowsForSort(formula: string, rowDelta: number): string {
  if (rowDelta === 0) return formula
  return formula.replace(
    /"(?:""|[^"])*"|(?:(?:'(?:''|[^'])*'|[A-Za-z0-9_\u4e00-\u9fa5.]+)!)(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)|(?<![A-Za-z0-9_$!])(\$?)([A-Z]+)(\$?)(\d+)(?![A-Za-z0-9_(])/g,
    (match, _crossRef, c1, col, c2, rowStr) => {
      if (!col || !rowStr || c2 === '$') return match
      const nextRow = parseInt(rowStr, 10) + rowDelta
      if (nextRow < 1 || nextRow > EXCEL_MAX_ROWS_LIMIT) return match
      return `${c1}${col}${c2}${nextRow}`
    }
  )
}

function sortValueRank(val: unknown): number {
  if (typeof val === 'number') return 0
  const s = String(val)
  if (/^[0-9]/.test(s)) return 1
  if (/^[A-Za-z]/.test(s)) return 2
  if (/^\p{Script=Han}/u.test(s)) return 3
  return 4
}

/**
 * 与 Excel 中文默认排序习惯一致的比较器：
 * 空值始终排最后；其余按 数值 < 数字开头文本 < 拉丁字母 < 汉字（拼音序） < 其他 排列。
 */
export function compareExcelSortValues(va: unknown, vb: unknown, ascending: boolean): number {
  const emptyA = va === null || va === undefined || va === ''
  const emptyB = vb === null || vb === undefined || vb === ''
  if (emptyA && emptyB) return 0
  if (emptyA) return 1
  if (emptyB) return -1

  let cmp: number
  if (typeof va === 'number' && typeof vb === 'number') {
    cmp = va - vb
  } else {
    const rankA = sortValueRank(va)
    const rankB = sortValueRank(vb)
    if (rankA !== rankB) {
      cmp = rankA - rankB
    } else {
      cmp = String(va).localeCompare(String(vb), 'zh-CN')
    }
  }
  return ascending ? cmp : -cmp
}

/**
 * 仅用 ExcelJS 只读读取 + 通过 officecli batch 原位回写排序结果（绝不整包覆写，完整保留图表/迷你图/透视表/表格/批注），
 * 并按 Excel 中文默认序（数值 → 拉丁字母 → 汉字拼音）排序、拒绝含合并单元格的范围、重映射相对行引用公式、提示范围外联动风险。
 */
async function applySortViaOfficeCli(
  cli: OfficeCli,
  filePath: string,
  op: LocalExcelOp
): Promise<string> {
  const rangeMatch = op.range.trim().match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
  if (!rangeMatch) {
    throw new Error(`排序失败：无效的范围格式 "${op.range}"`)
  }

  const startCol = columnLetterToNumber(rangeMatch[1])
  const startRow = parseInt(rangeMatch[2], 10)
  const endCol = columnLetterToNumber(rangeMatch[3])
  const endRow = parseInt(rangeMatch[4], 10)
  const sortColNum = columnLetterToNumber(op.column)
  if (sortColNum < startCol || sortColNum > endCol) {
    throw new Error(`排序失败：排序列 ${op.column} 不在范围 ${op.range} 内`)
  }
  const ascending = op.order !== 'desc'
  const hasHeader = op.has_header !== false
  const dataStartRow = hasHeader ? startRow + 1 : startRow
  if (dataStartRow > endRow) {
    return `范围 ${op.range} 无可排序的数据行`
  }

  const wb = await loadExcelWorkbookForRead(filePath)
  const ws = wb.getWorksheet(op.sheet)
  if (!ws) {
    throw new Error(t('excel.sheet_not_found', { name: op.sheet }))
  }

  // 与 Excel 原生行为一致：排序范围与合并单元格相交时拒绝排序，防止合并区不随行走导致数据重复/错位
  const merges = Array.isArray(ws.model?.merges) ? ws.model.merges : []
  const conflictingMerges: string[] = []
  for (const mergeRef of merges) {
    const m = mergeRef.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i)
    if (!m) continue
    const mStartCol = columnLetterToNumber(m[1])
    const mStartRow = parseInt(m[2], 10)
    const mEndCol = columnLetterToNumber(m[3])
    const mEndRow = parseInt(m[4], 10)
    const intersects = !(mEndRow < startRow || mStartRow > endRow || mEndCol < startCol || mStartCol > endCol)
    if (intersects) {
      conflictingMerges.push(mergeRef)
    }
  }
  if (conflictingMerges.length > 0) {
    throw new Error(
      `排序失败：范围 ${op.range} 涉及合并单元格（${conflictingMerges.join('、')}），请先取消合并后再排序`
    )
  }

  interface SortCellSnapshot {
    col: number
    value: unknown
    formula?: string
  }
  interface SortRowSnapshot {
    oldRow: number
    sortVal: unknown
    cells: SortCellSnapshot[]
  }

  const rows: SortRowSnapshot[] = []
  let outsideNonEmptyCount = 0
  let outsideFormulaCount = 0

  for (let r = dataStartRow; r <= endRow; r++) {
    const row = ws.getRow(r)
    const cells: SortCellSnapshot[] = []
    for (let c = startCol; c <= endCol; c++) {
      const val = row.getCell(c).value
      let formula: string | undefined
      if (val && typeof val === 'object') {
        const obj = cellValueRecord(val)
        if ('formula' in obj && typeof obj.formula === 'string') {
          formula = obj.formula
        }
      }
      cells.push({ col: c, value: val, formula })
    }

    // 检查同一数据行中排序范围外是否有非空内容或公式（提醒用户可能被打散）
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      if (colNumber >= startCol && colNumber <= endCol) return
      const v = cell.value
      if (v === null || v === undefined || v === '') return
      outsideNonEmptyCount++
      if (typeof v === 'object' && 'formula' in cellValueRecord(v)) {
        outsideFormulaCount++
      }
    })

    let sortVal = row.getCell(sortColNum).value as unknown
    if (typeof sortVal === 'object' && sortVal !== null) {
      const obj = cellValueRecord(sortVal)
      if ('result' in obj) sortVal = obj.result
      else if ('text' in obj) sortVal = obj.text
      else if ('richText' in obj && Array.isArray(obj.richText)) {
        sortVal = (obj.richText as Array<{ text?: string }>).map(rt => rt.text ?? '').join('')
      }
    }
    rows.push({ oldRow: r, sortVal, cells })
  }

  rows.sort((a, b) => compareExcelSortValues(a.sortVal, b.sortVal, ascending))

  const cmds: OfficeCliBatchCommand[] = []
  let remappedFormulaCount = 0

  for (let i = 0; i < rows.length; i++) {
    const newRow = dataStartRow + i
    const item = rows[i]
    if (newRow === item.oldRow) continue
    const rowDelta = newRow - item.oldRow

    for (const snap of item.cells) {
      const colLetter = numberToColumnLetter(snap.col)
      const props: Record<string, string> = {}

      if (snap.formula !== undefined) {
        const nextFormula = shiftFormulaRowsForSort(snap.formula, rowDelta)
        if (nextFormula !== snap.formula) remappedFormulaCount++
        props.formula = nextFormula.startsWith('=') ? nextFormula.slice(1) : nextFormula
      } else {
        const val = snap.value
        if (val === null || val === undefined || val === '') {
          props.value = ''
        } else if (typeof val === 'boolean') {
          props.value = String(val)
          props.type = 'boolean'
        } else if (typeof val === 'number') {
          props.value = String(val)
          props.type = 'number'
        } else if (val instanceof Date) {
          const iso = val.toISOString()
          props.value = iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('T', ' ').slice(0, 19)
        } else if (typeof val === 'object') {
          const obj = cellValueRecord(val)
          if ('richText' in obj && Array.isArray(obj.richText)) {
            props.value = (obj.richText as Array<{ text?: string }>).map(rt => rt.text ?? '').join('')
            props.type = 'string'
          } else if ('text' in obj) {
            props.value = String(obj.text)
            props.type = 'string'
          } else {
            props.value = formatCellValue(val)
            props.type = 'string'
          }
        } else {
          props.value = String(val)
          props.type = 'string'
        }
      }

      cmds.push({
        command: 'set',
        path: `/${op.sheet.trim()}/${colLetter}${newRow}`,
        props,
      })
    }
  }

  const sortWarnings: string[] = []
  if (cmds.length > 0) {
    // 分块提交避免超大表一次性 JSON 过大（按顺序执行，保留图表/迷你图/表格等全部结构）
    const CHUNK = 5000
    for (let i = 0; i < cmds.length; i += CHUNK) {
      const batchRes = await cli.batch(filePath, cmds.slice(i, i + CHUNK))
      sortWarnings.push(...extractOfficeCliBatchWarnings(batchRes))
    }
  }

  const notes: string[] = []
  if (remappedFormulaCount > 0) {
    notes.push(`已重映射 ${remappedFormulaCount} 个公式的相对行引用`)
  }
  if (outsideNonEmptyCount > 0) {
    notes.push(
      `注意：排序范围 ${op.range} 外存在 ${outsideNonEmptyCount} 个非空单元格` +
      (outsideFormulaCount > 0 ? `（含 ${outsideFormulaCount} 个公式）` : '') +
      `未随行移动，请确认是否符合预期`
    )
  }
  const uniqueSortWarnings = Array.from(new Set(sortWarnings))
  if (uniqueSortWarnings.length > 0) {
    notes.push(`警告（部分属性或选项未生效）：${uniqueSortWarnings.join('；')}`)
  }
  const suffix = notes.length > 0 ? `；${notes.join('；')}` : ''
  return `已按列 ${op.column} ${ascending ? '升序' : '降序'}排序（${rows.length} 行数据，原位保留图表/迷你图等结构${suffix}）`
}

function columnLetterToNumber(letter: string): number {
  let result = 0
  for (let i = 0; i < letter.length; i++) {
    result = result * 26 + (letter.toUpperCase().charCodeAt(i) - 64)
  }
  return result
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
 * 基于 OfficeCLI 对已有 Excel / WPS 表格执行无状态原子编辑（保结构原位编辑 + 写前校验 + 插删行/中文排序自动路由）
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
    return { success: false, output: '', error: '请提供至少一条编辑操作（operations）。' }
  }

  const filePath = resolvePath(ptyId, String(args.path))
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法执行表格编辑。' }
    }
    throw err
  }

  // 写前校验 expected_originals（在任何写盘副作用前校验，任一不匹配整次失败、零写入）
  const expectedOriginals = args.expected_originals as Record<string, unknown> | undefined
  if (expectedOriginals && Object.keys(expectedOriginals).length > 0) {
    let checkWb: import('exceljs').Workbook
    try {
      checkWb = await loadExcelWorkbookForRead(filePath)
    } catch (err) {
      return { success: false, output: '', error: translateExcelReadError(filePath, err) }
    }
    const defaultExpectedSheet =
      (typeof args.expected_sheet === 'string' && args.expected_sheet.trim()) ||
      (rawOps.find((op): op is { sheet: string } => typeof (op as { sheet?: unknown })?.sheet === 'string' && Boolean((op as { sheet: string }).sheet.trim()))?.sheet) ||
      checkWb.worksheets[0]?.name

    // 按 Sheet 分组校验：支持 "Sheet1!A2" 或无前缀 "A2"（归入 defaultExpectedSheet）
    const grouped = new Map<string, Record<string, unknown>>()
    for (const [rawRef, expected] of Object.entries(expectedOriginals)) {
      const bangIdx = rawRef.lastIndexOf('!')
      const targetSheet = bangIdx > 0
        ? rawRef.slice(0, bangIdx).replace(/^'|'$/g, '')
        : defaultExpectedSheet
      const cellRef = bangIdx > 0 ? rawRef.slice(bangIdx + 1) : rawRef
      if (!targetSheet) {
        return { success: false, output: '', error: `写前校验失败：无法确定单元格 ${rawRef} 所属的 Sheet` }
      }
      const bucket = grouped.get(targetSheet) || {}
      bucket[cellRef] = expected
      grouped.set(targetSheet, bucket)
    }

    const allMismatches: Array<{ sheet: string; ref: string; expected: string; actual: string }> = []
    for (const [sheetKey, expectations] of grouped) {
      const ws = checkWb.getWorksheet(sheetKey)
      if (!ws) {
        return { success: false, output: '', error: t('excel.sheet_not_found', { name: sheetKey }) }
      }
      const mismatches = validateExpectedOriginals(ws, expectations)
      for (const m of mismatches) {
        allMismatches.push({ sheet: sheetKey, ...m })
      }
    }
    if (allMismatches.length > 0) {
      const detail = allMismatches
        .map(m => `${m.sheet}!${m.ref}：预期 "${m.expected}"，实际 "${m.actual}"`)
        .join('；')
      return {
        success: false,
        output: '',
        error: `写入被拒绝（expected_originals 校验未通过，零写入）：${detail}`
      }
    }
  }

  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const riskLevel = !inWorkspace && !createdHere ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: `编辑表格：${filePath}`,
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
      '编辑表格'
    )
    if (!approved) {
      return { success: false, output: '', error: t('excel.user_rejected') }
    }
  }

  // sort：只读读取计算 zh-CN 拼音序与重映射公式相对行引用，再通过 officecli batch 原位回写（保留图表/迷你图等全部部件）
  const applyLocalOp = async (op: LocalExcelOp): Promise<string> => {
    return await applySortViaOfficeCli(cli, filePath, op)
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))
    const summary = await applyExcelEditOperations(
      cli,
      filePath,
      rawOps as ExcelEditOperation[],
      p => resolvePath(ptyId, p),
      applyLocalOp
    )

    const firstSheet = rawOps.find(
      (op): op is { sheet: string } => typeof (op as { sheet?: unknown })?.sheet === 'string' && Boolean((op as { sheet: string }).sheet.trim())
    )?.sheet

    let previewHtml: string | undefined
    try {
      previewHtml = await renderExcelFilePreviewHtml(filePath, firstSheet)
    } catch (e) {
      log.warn('Failed to render Excel edit preview:', e)
    }

    const issueHint = await formatCriticalIssuesHint(filePath)
    const warningsHint = formatOfficeCliBatchWarningsHint(summary.warnings)
    const header = `已完成 ${summary.succeededOps} 项表格编辑：${filePath}`
    const detailLines = summary.details.length > 0
      ? '\n\n' + summary.details.map(line => `- ${line}`).join('\n')
      : ''
    const output = `${header}${detailLines}${warningsHint}${issueHint ?? ''}`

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
    const friendlyPerm = formatExcelPermissionError(error)
    return {
      success: false,
      output: '',
      error: friendlyPerm ?? (error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * 无状态体检与深度分析 Excel / WPS 表格（合并原 excel_inspect + excel_analyze，免 open）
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
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  const sheetName = typeof args.sheet === 'string' && args.sheet.trim() ? args.sheet.trim() : undefined
  const typeArg = typeof args.type === 'string' && ['format', 'content', 'structure'].includes(args.type)
    ? args.type as 'format' | 'content' | 'structure'
    : undefined
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined

  const rawChecks = Array.isArray(args.checks) ? (args.checks as string[]) : undefined
  const runValidation = !rawChecks || rawChecks.includes('validation')
  const analysisChecks: AnalysisCheck[] = rawChecks
    ? (rawChecks.filter(c => ALL_ANALYSIS_CHECKS.includes(c as AnalysisCheck)) as AnalysisCheck[])
    : ALL_ANALYSIS_CHECKS

  executor.addStep({
    type: 'tool_call',
    content: `检查与分析表格：${filePath}`,
    toolName: 'excel_inspect',
    toolArgs: args
  })

  try {
    const ext = path.extname(filePath).toLowerCase()
    if (ext === '.xls' || ext === '.csv' || ext === '.tsv') {
      return { success: false, output: '', error: translateExcelReadError(filePath, '') }
    }
    if (fs.statSync(filePath).size === 0) {
      return { success: false, output: '', error: translateExcelReadError(filePath, '') }
    }

    const parts: string[] = []
    let criticalCount = 0
    let totalIssues = 0

    // 1. OfficeCLI OpenXML 校验与静态体检
    if (runValidation) {
      const ocRes = await inspectOfficeDocument(filePath, { type: typeArg, limit })
      if (ocRes.success) {
        parts.push(ocRes.output)
        criticalCount += ocRes.criticalCount
        totalIssues += ocRes.issueCount
      } else if (ocRes.error) {
        parts.push(`> ⚠️ OfficeCLI 静态校验跳过：${ocRes.error}`)
      }
    }

    // 2. 深度工作簿分析（错误求值 / 公式统计 / 数据摘要 / 重复行 / 结构问题）
    if (analysisChecks.length > 0) {
      const wb = await loadExcelWorkbookForRead(filePath)
      const analysis = await buildWorkbookAnalysisReport(wb, filePath, sheetName, analysisChecks)
      if ('error' in analysis) {
        return { success: false, output: '', error: analysis.error }
      }
      parts.push(analysis.output)
      totalIssues += analysis.totalIssues
    }

    const output = parts.join('\n\n')
    executor.addStep({
      type: 'tool_result',
      content: `表格检查完成：发现 ${totalIssues} 项问题（严重错误 ${criticalCount}）`,
      toolName: 'excel_inspect',
      toolResult: truncateFromEnd(output, 800)
    })
    return { success: true, output }
  } catch (error) {
    if (isWpsSheetPath(filePath)) {
      return { success: false, output: '', error: t('excel.et_unsupported') }
    }
    return {
      success: false,
      output: '',
      error: translateExcelReadError(filePath, error)
    }
  }
}

