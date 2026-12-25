/**
 * PPT 技能执行器（OfficeCLI 原生引擎）
 */

import * as fs from 'fs'
import * as path from 'path'
import type { CanvasData } from '@shared/types'
import type { ToolResult, AgentConfig } from '../../types'
import type { ToolExecutorConfig } from '../../tool-executor'
import { getTerminalStateService } from '../../../terminal-state.service'
import { isAutoApproveWorkspacePath } from '../../tools/file'
import { documentConversationId, officeFileCreatedInConversation, snapshotOfficeFileBeforeOverwrite } from '../office-file-backup'
import { riskNeedsConfirm } from '../../command-audit/confirm-policy'
import { t } from '../../i18n'
import {
  OfficeCli,
  OfficeCliNotFoundError,
  extractOfficeCliBatchWarnings,
  formatCriticalIssuesHint,
  formatOfficeCliBatchWarningsHint,
  renderOfficePreviewHtml,
  type OfficeCliViewMode,
} from '../../../office/officecli'
import { inspectOfficeDocument } from '../../../office/inspect'
import { collectPptTemplatePlaceholderExprs } from '../../../office/pptx-xml'
import {
  formatBatchMergeReport,
  mergeSingleWithOfficeCli,
  rollbackOutputOnMergeFailure,
  runBatchTemplateMerge,
} from '../../../office/batch-merge'
import {
  compilePptSlidesToBatch,
  getPptSlideCount,
  type PptSlideSpec,
  type PptThemeSpec,
} from './officecli-create'
import {
  applyPptEditOperations,
  formatPptAnnotatedTree,
  formatPptOutlineFromTree,
  type PptEditOperation,
} from './officecli-ops'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('PptSkill')

function resolvePath(ptyId: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath
  const cwd = getTerminalStateService().getCwd(ptyId)
  return path.resolve(cwd, filePath)
}

export async function executePptTool(
  toolName: string,
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  switch (toolName) {
    case 'ppt_create':
      return pptCreate(ptyId, args, toolCallId, config, executor)
    case 'ppt_read':
      return pptRead(ptyId, args, executor)
    case 'ppt_edit':
      return pptEdit(ptyId, args, toolCallId, config, executor)
    case 'ppt_inspect':
      return pptInspect(ptyId, args, executor)
    case 'ppt_merge_template':
      return pptMergeTemplate(ptyId, args, executor)
    default:
      return { success: false, output: '', error: t('ppt.unknown_tool', { name: toolName }) }
  }
}

async function pptCreate(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const pathArg = args.path as string | undefined
  const slidesArg = args.slides as unknown
  const themeArg = args.theme as PptThemeSpec | undefined
  const mode = (args.mode as string | undefined)?.toLowerCase() === 'append' ? 'append' : 'replace'

  if (!pathArg?.trim()) {
    return { success: false, output: '', error: t('ppt.path_required') }
  }
  if (!Array.isArray(slidesArg) || slidesArg.length === 0) {
    return { success: false, output: '', error: t('ppt.slides_required') }
  }
  const slides = slidesArg as PptSlideSpec[]

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法创建 PPT。' }
    }
    throw err
  }

  const resolvedInput = resolvePath(ptyId, pathArg.trim())
  if (fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isDirectory()) {
    return {
      success: false,
      output: '',
      error: `输出路径是已存在的目录，请指定具体 .pptx 文件名：${resolvedInput}`,
    }
  }

  let pptxPath = resolvedInput
  if (!pptxPath.toLowerCase().endsWith('.pptx')) {
    pptxPath += '.pptx'
  }
  if (fs.existsSync(pptxPath) && fs.statSync(pptxPath).isDirectory()) {
    return {
      success: false,
      output: '',
      error: `输出路径是已存在的目录，请指定具体 .pptx 文件名：${pptxPath}`,
    }
  }

  const fileExists = fs.existsSync(pptxPath)
  if (mode === 'append' && !fileExists) {
    return {
      success: false,
      output: '',
      error: `append 模式目标文件不存在：${pptxPath}（如需新建文件请使用 mode: "replace"）`,
    }
  }
  const isAppend = mode === 'append' && fileExists
  const inWorkspace = isAutoApproveWorkspacePath(pptxPath)
  const createdHere = officeFileCreatedInConversation(pptxPath, documentConversationId(executor))
  const isDangerousOverwrite = fileExists && !createdHere && !inWorkspace
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  const tcKey = isAppend
    ? 'ppt.appending'
    : fileExists
      ? 'ppt.overwriting_from_html'
      : 'ppt.generating_from_html'

  const step = executor.addStep({
    type: 'tool_call',
    content: `${t(tcKey)}: ${pptxPath}`,
    toolName: 'ppt_create',
    toolArgs: { path: pptxPath, slides: slides.length, mode },
    riskLevel,
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'ppt_create',
      { path: pptxPath },
      riskLevel,
      t('ppt.overwrite_confirm')
    )
    if (!approved) {
      return { success: false, output: '', error: t('ppt.user_rejected') }
    }
  }

  let tmpPath: string | undefined
  try {
    let totalSlides = slides.length
    let batchWarnings: string[] = []

    if (isAppend) {
      // 追加模式：读取当前页数后直接向目标文件原子 batch 追加
      snapshotOfficeFileBeforeOverwrite(pptxPath, documentConversationId(executor))
      const existingCount = await getPptSlideCount(cli, pptxPath)
      const commands = compilePptSlidesToBatch(slides, existingCount + 1)
      const batchRes = await cli.batch(pptxPath, commands)
      batchWarnings = extractOfficeCliBatchWarnings(batchRes)
      totalSlides = existingCount + slides.length
    } else {
      // 新建 / 重建模式：先在同目录临时文件构建完毕，成功后再原子替换目标文件
      const commands = compilePptSlidesToBatch(slides, 1, themeArg)
      const dir = path.dirname(pptxPath)
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      tmpPath = path.join(dir, `.sf-ppt-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pptx`)
      await cli.createBlank(tmpPath, { force: true })
      const batchRes = await cli.batch(tmpPath, commands)
      batchWarnings = extractOfficeCliBatchWarnings(batchRes)

      snapshotOfficeFileBeforeOverwrite(pptxPath, documentConversationId(executor))
      if (fileExists) {
        await cli.closeQuietly(pptxPath)
      }
      fs.renameSync(tmpPath, pptxPath)
      tmpPath = undefined
    }

    const previewHtml = await renderOfficePreviewHtml(pptxPath)
    const issueHint = await formatCriticalIssuesHint(pptxPath)

    const output = isAppend
      ? t('ppt.appended_from_html', {
          path: pptxPath,
          added: slides.length,
          slides: totalSlides,
        })
      : t('ppt.created_from_html', {
          path: pptxPath,
          slides: totalSlides,
        })

    let canvasData: CanvasData | undefined
    if (previewHtml) {
      canvasData = {
        action: 'open',
        renderer: 'html',
        title: path.basename(pptxPath),
        content: previewHtml,
        filePath: pptxPath,
        contentFromFile: true,
      }
    }

    const themeIgnoredHint =
      isAppend && themeArg && typeof themeArg === 'object' && Object.keys(themeArg).length > 0
        ? '\n注：append 模式沿用已有演示文稿主题，传入的 theme 已被忽略。'
        : ''
    const warningsHint = formatOfficeCliBatchWarningsHint(batchWarnings)

    const finalOutput = `${output}${themeIgnoredHint}${warningsHint}${issueHint ?? ''}`

    executor.updateStep(step.id, { content: output })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'ppt_create',
      toolResult: finalOutput,
      canvasData,
    })

    return { success: true, output: finalOutput }
  } catch (error) {
    if (tmpPath && fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // 清理临时文件失败忽略
      }
    }
    const raw = error instanceof Error ? error.message : String(error)
    log.error('ppt_create failed:', error)
    return { success: false, output: '', error: raw }
  }
}

async function pptRead(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('ppt.path_required') }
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
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法读取 PPT 结构。' }
    }
    throw err
  }

  const rawMode = typeof args.mode === 'string' ? args.mode.toLowerCase() : 'annotated'
  const mode: OfficeCliViewMode = rawMode === 'outline' || rawMode === 'text' ? rawMode : 'annotated'
  const start = typeof args.start === 'number' && args.start > 0 ? args.start : undefined
  const end = typeof args.end === 'number' && args.end > 0 ? args.end : undefined
  const maxLines = typeof args.max_lines === 'number' && args.max_lines > 0 ? args.max_lines : undefined

  executor.addStep({
    type: 'tool_call',
    content: `读取 PPT：${filePath}`,
    toolName: 'ppt_read',
    toolArgs: args,
  })

  try {
    let content = ''
    if (mode === 'annotated' || mode === 'outline') {
      try {
        const singleSlide = start !== undefined && end !== undefined && start === end
        const rawTree = singleSlide
          ? await cli.getTree(filePath, `/slide[${start}]`, 1)
          : await cli.getTree(filePath, '/', 2)
        content = mode === 'outline'
          ? formatPptOutlineFromTree(rawTree, { start, end, maxLines })
          : formatPptAnnotatedTree(rawTree, { start, end, maxLines })
      } catch {
        content = ''
      }
    }
    if (!content) {
      // 不向 officecli view 下推 maxLines（text 模式会按页数截断且提示英文 --start/--end），统一在本地按行截断
      const rawContent = await cli.view(filePath, mode, { start, end })
      if (maxLines !== undefined && rawContent) {
        const rawLines = rawContent.split(/\r?\n/)
        if (rawLines.length > maxLines) {
          content = `${rawLines.slice(0, maxLines).join('\n')}\n...（已按 max_lines=${maxLines} 截断，当前范围共 ${rawLines.length} 行，可调大 max_lines 或用 start/end 缩小页码范围）`
        } else {
          content = rawContent
        }
      } else {
        content = rawContent
      }
    }
    const previewHtml = await renderOfficePreviewHtml(filePath)

    let canvasData: CanvasData | undefined
    if (previewHtml) {
      canvasData = {
        action: 'open',
        renderer: 'html',
        title: path.basename(filePath),
        content: previewHtml,
        filePath,
        contentFromFile: true,
      }
    }

    const output = content || '(空演示文稿)'
    executor.addStep({
      type: 'tool_result',
      content: `已读取 PPT：${path.basename(filePath)}`,
      toolName: 'ppt_read',
      toolResult: output.slice(0, 500),
      canvasData,
    })
    return { success: true, output }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function pptEdit(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('ppt.path_required') }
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
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法编辑 PPT。' }
    }
    throw err
  }

  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const riskLevel = !inWorkspace && !createdHere ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: `修改 PPT：${filePath}`,
    toolName: 'ppt_edit',
    toolArgs: args,
    riskLevel,
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'ppt_edit',
      { path: filePath, operations: rawOps },
      riskLevel,
      '修改 PPT'
    )
    if (!approved) {
      return { success: false, output: '', error: t('ppt.user_rejected') }
    }
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))
    const summary = await applyPptEditOperations(cli, filePath, rawOps as PptEditOperation[])
    const previewHtml = await renderOfficePreviewHtml(filePath)
    const issueHint = await formatCriticalIssuesHint(filePath)

    const header = `已修改 PPT：${filePath}（完成 ${summary.succeededOps} 项修改）`
    const detailLines = summary.details.length > 0
      ? '\n\n' + summary.details.map(line => `- ${line}`).join('\n')
      : ''
    const warningsHint = formatOfficeCliBatchWarningsHint(summary.warnings)
    const output = `${header}${detailLines}${warningsHint}${issueHint ?? ''}`

    let canvasData: CanvasData | undefined
    if (previewHtml) {
      canvasData = {
        action: 'open',
        renderer: 'html',
        title: path.basename(filePath),
        content: previewHtml,
        filePath,
        contentFromFile: true,
      }
    }

    executor.addStep({
      type: 'tool_result',
      content: header,
      toolName: 'ppt_edit',
      toolResult: output.slice(0, 500),
      canvasData,
    })

    return { success: true, output }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function pptInspect(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('ppt.path_required') }
  }
  const filePath = resolvePath(ptyId, String(args.path))
  const typeArg = typeof args.type === 'string' && ['format', 'content', 'structure'].includes(args.type)
    ? args.type as 'format' | 'content' | 'structure'
    : undefined
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined
  const screenshot = args.screenshot === true
  const grid = typeof args.grid === 'number' ? args.grid : undefined
  const page = typeof args.page === 'string' && args.page.trim() ? args.page.trim() : undefined

  executor.addStep({
    type: 'tool_call',
    content: `检查 PPT：${filePath}`,
    toolName: 'ppt_inspect',
    toolArgs: args,
  })

  try {
    const res = await inspectOfficeDocument(filePath, {
      type: typeArg,
      limit,
      screenshot,
      grid,
      page,
    })
    if (!res.success) {
      return { success: false, output: '', error: res.error || 'PPT 检查失败' }
    }
    executor.addStep({
      type: 'tool_result',
      content: `PPT 检查完成：${res.issueCount} 项问题（错误 ${res.criticalCount}）`,
      toolName: 'ppt_inspect',
      toolResult: res.output.slice(0, 500),
    })
    return {
      success: true,
      output: res.output,
      ...(res.images ? { images: res.images } : {}),
    }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function collectStringValues(obj: unknown, out: string[] = []): string[] {
  if (typeof obj === 'string') {
    out.push(obj)
  } else if (Array.isArray(obj)) {
    for (const item of obj) collectStringValues(item, out)
  } else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) {
      collectStringValues(v, out)
    }
  }
  return out
}

function formatUnresolvedPlaceholdersMessage(
  unresolved: string[],
  data: Record<string, unknown>
): string {
  const valueStrings = collectStringValues(data)
  const fromValues: string[] = []
  const missing: string[] = []
  for (const key of unresolved) {
    const hasKey = Object.prototype.hasOwnProperty.call(data, key)
    const appearsInValue = valueStrings.some(v => v.includes(`{{${key}}}`))
    if (hasKey && appearsInValue) {
      fromValues.push(key)
    } else {
      missing.push(key)
    }
  }
  const parts: string[] = []
  if (missing.length > 0) {
    parts.push(`模板中存在未替换的占位符：${missing.join(', ')}`)
  }
  if (fromValues.length > 0) {
    parts.push(`数据值本身包含 {{…}}，合并时会被当作未替换占位符（对应字段已传入）：${fromValues.join(', ')}`)
  }
  return parts.join('；')
}

async function compactDirectObjectValuesForMerge(
  templatePath: string,
  data: Record<string, unknown>,
  cachedExprs?: Set<string>
): Promise<Record<string, unknown>> {
  const objectKeys = Object.keys(data).filter(k => {
    const v = data[k]
    return v !== null && typeof v === 'object'
  })
  if (objectKeys.length === 0) return data

  const exprs = cachedExprs ?? await collectPptTemplatePlaceholderExprs(templatePath)
  if (exprs.size === 0) return data

  let cloned: Record<string, unknown> | null = null
  for (const key of objectKeys) {
    const directUsed = exprs.has(key)
    const nestedUsed = [...exprs].some(e => e.startsWith(`${key}.`) || e.startsWith(`${key}[`))
    if (directUsed && !nestedUsed) {
      if (!cloned) cloned = { ...data }
      cloned[key] = JSON.stringify(data[key])
    }
  }
  return cloned ?? data
}

async function pptMergeTemplate(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const templateRaw = typeof args.template === 'string' ? args.template : ''
  if (!templateRaw) {
    return { success: false, output: '', error: '请提供模板文件路径 template。' }
  }
  const templatePath = resolvePath(ptyId, templateRaw)
  if (!fs.existsSync(templatePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: templatePath }) }
  }
  if (!OfficeCli.locate()) {
    return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法执行 PPT 模板合并。' }
  }

  const onMissing = args.on_missing === 'keep' ? 'keep' : 'error'
  const records = Array.isArray(args.records) ? args.records as Record<string, unknown>[] : null
  const outputPattern = typeof args.output_pattern === 'string' ? args.output_pattern.trim() : ''

  if (records && records.length === 0) {
    return { success: false, output: '', error: '批量模式 records 不能为空数组，未生成任何文件。' }
  }

  // 批量模式
  if (records && records.length > 0) {
    if (!outputPattern) {
      return { success: false, output: '', error: '批量模式需要提供 output_pattern（如 "output/汇报-{{name}}.pptx"）。' }
    }
    executor.addStep({
      type: 'tool_call',
      content: `批量填充 PPT 模板（${records.length} 份）：${templatePath}`,
      toolName: 'ppt_merge_template',
      toolArgs: { template: templatePath, count: records.length, output_pattern: outputPattern },
    })

    const cachedExprs = records.some(r => Object.values(r).some(v => v !== null && typeof v === 'object'))
      ? await collectPptTemplatePlaceholderExprs(templatePath)
      : undefined
    const summary = await runBatchTemplateMerge({
      templatePath,
      records,
      outputPattern,
      defaultExt: path.extname(templatePath) || '.pptx',
      resolvePath: p => resolvePath(ptyId, p),
      beforeWrite: outPath => snapshotOfficeFileBeforeOverwrite(outPath, documentConversationId(executor)),
      mergeOne: async (record, outPath) => {
        const originalBytes = fs.existsSync(outPath) ? fs.readFileSync(outPath) : null
        const normalizedData = await compactDirectObjectValuesForMerge(templatePath, record, cachedExprs)
        const res = await mergeSingleWithOfficeCli(templatePath, outPath, normalizedData)
        if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
          rollbackOutputOnMergeFailure(outPath, originalBytes)
          throw new Error(formatUnresolvedPlaceholdersMessage(res.unresolvedPlaceholders, record))
        }
        return {
          replacedKeys: res.replacedKeys,
          unresolvedPlaceholders: res.unresolvedPlaceholders,
        }
      },
    })

    let canvasData: CanvasData | undefined
    if (summary.firstSuccessPath) {
      const previewHtml = await renderOfficePreviewHtml(summary.firstSuccessPath)
      if (previewHtml) {
        canvasData = {
          action: 'open',
          renderer: 'html',
          title: path.basename(summary.firstSuccessPath),
          content: previewHtml,
          filePath: summary.firstSuccessPath,
          contentFromFile: true,
        }
      }
    }

    const report = formatBatchMergeReport(summary)
    executor.addStep({
      type: 'tool_result',
      content: `PPT 批量生成完成：${summary.succeeded}/${summary.total} 份`,
      toolName: 'ppt_merge_template',
      toolResult: report.slice(0, 500),
      canvasData,
    })
    return {
      success: summary.succeeded > 0,
      output: report,
      ...(summary.succeeded === 0 ? { error: report } : {}),
    }
  }

  // 单份模式
  const outputRaw = typeof args.output === 'string' ? args.output : ''
  const data = args.data as Record<string, unknown> | undefined
  if (!outputRaw) {
    return { success: false, output: '', error: '请提供输出路径 output（或批量模式传 records + output_pattern）。' }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { success: false, output: '', error: '请提供 JSON 数据对象 data（或批量模式传 records）。' }
  }
  const outputPath = resolvePath(ptyId, outputRaw)
  if (path.resolve(outputPath) === path.resolve(templatePath)) {
    return { success: false, output: '', error: '输出路径不能与模板路径相同。' }
  }

  executor.addStep({
    type: 'tool_call',
    content: `填充 PPT 模板：${outputPath}`,
    toolName: 'ppt_merge_template',
    toolArgs: { template: templatePath, output: outputPath },
  })

  try {
    const originalBytes = fs.existsSync(outputPath) ? fs.readFileSync(outputPath) : null
    snapshotOfficeFileBeforeOverwrite(outputPath, documentConversationId(executor))
    const normalizedData = await compactDirectObjectValuesForMerge(templatePath, data)
    const res = await mergeSingleWithOfficeCli(templatePath, outputPath, normalizedData)
    if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
      rollbackOutputOnMergeFailure(outputPath, originalBytes)
      return {
        success: false,
        output: '',
        error: formatUnresolvedPlaceholdersMessage(res.unresolvedPlaceholders, data),
      }
    }

    const previewHtml = await renderOfficePreviewHtml(outputPath)
    const warn = res.unresolvedPlaceholders.length > 0
      ? `\n${formatUnresolvedPlaceholdersMessage(res.unresolvedPlaceholders, data)}`
      : ''
    const output = `已生成 PPT：${outputPath}（替换 ${res.replacedKeys} 处占位符）${warn}`

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'ppt_merge_template',
      toolResult: output,
      canvasData: previewHtml
        ? {
            action: 'open',
            renderer: 'html',
            title: path.basename(outputPath),
            content: previewHtml,
            filePath: outputPath,
            contentFromFile: true,
          }
        : undefined,
    })
    return { success: true, output }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
