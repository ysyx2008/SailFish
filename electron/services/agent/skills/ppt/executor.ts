/**
 * PPT 技能执行器（html2pptx 路线）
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
import { buildPreviewDocument } from './preview'
import { renderHtmlToPptx, PptValidationError, type DeckSize } from './html-render-pptx'
import {
  OfficeCli,
  OfficeCliNotFoundError,
  formatCriticalIssuesHint,
  renderOfficePreviewHtml,
  type OfficeCliViewMode,
} from '../../../office/officecli'
import { inspectOfficeDocument } from '../../../office/inspect'
import {
  formatBatchMergeReport,
  mergeSingleWithOfficeCli,
  rollbackOutputOnMergeFailure,
  runBatchTemplateMerge,
} from '../../../office/batch-merge'
import {
  applyPptEditOperations,
  formatPptAnnotatedTree,
  type PptEditOperation,
} from './officecli-ops'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('PptSkill')

interface DeckSource {
  title?: string
  size: DeckSize
  css: string
  slides: string[]
}

function resolvePath(ptyId: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath
  const cwd = getTerminalStateService().getCwd(ptyId)
  return path.resolve(cwd, filePath)
}

function readDeckSource(deckJsonPath: string): DeckSource | null {
  try {
    if (!fs.existsSync(deckJsonPath)) return null
    const raw = JSON.parse(fs.readFileSync(deckJsonPath, 'utf-8'))
    if (!raw || !Array.isArray(raw.slides)) return null
    return {
      title: typeof raw.title === 'string' ? raw.title : undefined,
      size: raw.size === 'standard' ? 'standard' : 'widescreen',
      css: typeof raw.css === 'string' ? raw.css : '',
      slides: raw.slides.map((s: unknown) => String(s)),
    }
  } catch (err) {
    log.warn('readDeckSource failed:', err)
    return null
  }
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
    case 'ppt_from_html':
      return pptFromHtml(ptyId, args, toolCallId, config, executor)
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

async function pptFromHtml(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const pathArg = args.path as string
  const slidesArg = args.slides as unknown
  const cssArg = (args.css as string | undefined) || ''
  const sizeArg = (args.size as string | undefined)?.toLowerCase()
  const reqSize: DeckSize = sizeArg === 'standard' ? 'standard' : 'widescreen'
  const docTitle = args.title as string | undefined
  const mode = (args.mode as string | undefined)?.toLowerCase() === 'append' ? 'append' : 'replace'

  if (!pathArg) {
    return { success: false, output: '', error: t('ppt.path_required') }
  }
  const newSlides = Array.isArray(slidesArg)
    ? (slidesArg as unknown[]).map((s) => String(s)).filter((s) => s.trim())
    : []
  if (newSlides.length === 0) {
    return { success: false, output: '', error: t('ppt.slides_required') }
  }

  let pptxPath = resolvePath(ptyId, pathArg)
  if (!pptxPath.toLowerCase().endsWith('.pptx')) {
    pptxPath += '.pptx'
  }
  // deck 真相源：隐藏点文件，追加模式用。不污染用户目录、Finder 默认不显示。
  const deckJsonPath = path.join(
    path.dirname(pptxPath),
    '.' + path.basename(pptxPath).replace(/\.pptx$/i, '') + '.deck.json'
  )

  // 合并 deck 真相源：append 在已有 deck 末尾追加
  const prev = mode === 'append' ? readDeckSource(deckJsonPath) : null
  const owned = !!prev // 有 deck.json 视为本技能拥有，追加无需覆盖确认
  const deck: DeckSource = {
    title: docTitle || prev?.title,
    size: prev?.size || reqSize,
    css: cssArg || prev?.css || '',
    slides: prev ? [...prev.slides, ...newSlides] : newSlides,
  }

  const fileExists = fs.existsSync(pptxPath)
  const inWorkspace = isAutoApproveWorkspacePath(pptxPath)
  // 覆盖非本技能维护的已有文件 → dangerous（对齐 write_text_file）；owned / 工作区 / 新建 → safe
  const isDangerousOverwrite = fileExists && !owned && !inWorkspace
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'
  const appended = mode === 'append' && prev
  const tcKey = appended
    ? 'ppt.appending'
    : fileExists
      ? 'ppt.overwriting_from_html'
      : 'ppt.generating_from_html'

  const step = executor.addStep({
    type: 'tool_call',
    content: `${t(tcKey)}: ${pptxPath}`,
    toolName: 'ppt_from_html',
    toolArgs: { path: pptxPath, slides: deck.slides.length, mode, size: deck.size },
    riskLevel,
  })

  // 覆盖确认：按 riskNeedsConfirm（dangerous × executionMode）
  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'ppt_from_html',
      { path: pptxPath },
      riskLevel,
      t('ppt.overwrite_confirm')
    )
    if (!approved) {
      return { success: false, output: '', error: t('ppt.user_rejected') }
    }
  }

  // 预览仅走 app 内 Canvas（内联 HTML），不落盘——它只是中间态，用户无需感知，
  // 且单独用浏览器打开时容器查询缩放在非 Chromium 引擎表现不一致。
  let previewDoc = ''
  try {
    previewDoc = buildPreviewDocument(deck.slides, deck.css, deck.size)
  } catch (err) {
    log.warn('Preview doc build failed:', err)
  }

  try {
    // 覆盖已有 .pptx 前先释放可能存在的 OfficeCLI 常驻进程句柄与旧缓存
    if (fileExists && OfficeCli.locate()) {
      await OfficeCli.create().closeQuietly(pptxPath)
    }
    const result = await renderHtmlToPptx(
      {
        slides: deck.slides,
        css: deck.css,
        outputPath: pptxPath,
        title: deck.title,
        size: deck.size,
      },
      {
        isAborted: () => executor.isAborted(),
        onProgress: ({ done, total }) => {
          executor.updateStep(step.id, {
            content: `${t('ppt.rendering_progress', { done, total })}: ${pptxPath}`,
          })
        },
      }
    )

    // 渲染成功后再持久化 deck 真相源
    try {
      fs.writeFileSync(deckJsonPath, JSON.stringify(deck), 'utf-8')
    } catch (err) {
      log.warn('Persist deck source failed:', err)
    }

    const output = appended
      ? t('ppt.appended_from_html', {
          path: pptxPath,
          added: newSlides.length,
          slides: result.slideCount,
        })
      : t('ppt.created_from_html', {
          path: pptxPath,
          slides: result.slideCount,
        })

    let canvasData: CanvasData | undefined
    if (previewDoc) {
      canvasData = {
        action: 'open',
        renderer: 'html',
        title: path.basename(pptxPath),
        content: previewDoc,
        // Canvas 的"打开/在文件夹显示"指向真正的 .pptx 成品
        filePath: pptxPath,
        contentFromFile: true,
      }
    }

    const issueHint = await formatCriticalIssuesHint(pptxPath)
    const finalOutput = `${output}${issueHint ?? ''}`

    executor.updateStep(step.id, { content: output })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'ppt_from_html',
      toolResult: finalOutput,
      canvasData,
    })

    return { success: true, output: finalOutput }
  } catch (error) {
    if (error instanceof PptValidationError) {
      const msg = t('ppt.validation_failed') + '\n' + error.issues.join('\n')
      return { success: false, output: '', error: msg }
    }
    const raw = error instanceof Error ? error.message : String(error)
    let errorMsg = raw
    if (raw.includes('NO_BROWSER')) errorMsg = t('ppt.no_browser')
    else if (raw.includes('NO_SLIDES')) errorMsg = t('ppt.slides_required')
    else if (raw.includes('ABORTED')) errorMsg = t('ppt.user_rejected')
    log.error('ppt_from_html failed:', error)
    return { success: false, output: '', error: errorMsg }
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
    if (mode === 'annotated') {
      try {
        const singleSlide = start !== undefined && end !== undefined && start === end
        const rawTree = singleSlide
          ? await cli.getTree(filePath, `/slide[${start}]`, 1)
          : await cli.getTree(filePath, '/', 2)
        content = formatPptAnnotatedTree(rawTree, { start, end, maxLines })
      } catch {
        content = ''
      }
    }
    if (!content) {
      content = await cli.view(filePath, mode, { start, end, maxLines })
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
    return { success: false, output: '', error: '请提供至少一条 operations 原位编辑操作。' }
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
      return { success: false, output: '', error: '内置 OfficeCLI 引擎不可用，无法执行 PPT 原位编辑。' }
    }
    throw err
  }

  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const riskLevel = !inWorkspace && !createdHere ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: `原位编辑 PPT：${filePath}`,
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
      '原位编辑 PPT'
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

    const header = `已完成 ${summary.succeededOps} 项 PPT 原位编辑：${filePath}`
    const detailLines = summary.details.length > 0
      ? '\n\n' + summary.details.map(line => `- ${line}`).join('\n')
      : ''
    const output = `${header}${detailLines}${issueHint ?? ''}`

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
    content: `体检 PPT：${filePath}`,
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
      return { success: false, output: '', error: res.error || 'PPT 体检失败' }
    }
    executor.addStep({
      type: 'tool_result',
      content: `PPT 体检完成：${res.issueCount} 项问题（错误 ${res.criticalCount}）`,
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

    const summary = await runBatchTemplateMerge({
      templatePath,
      records,
      outputPattern,
      defaultExt: path.extname(templatePath) || '.pptx',
      resolvePath: p => resolvePath(ptyId, p),
      beforeWrite: outPath => snapshotOfficeFileBeforeOverwrite(outPath, documentConversationId(executor)),
      mergeOne: async (record, outPath) => {
        const originalBytes = fs.existsSync(outPath) ? fs.readFileSync(outPath) : null
        const res = await mergeSingleWithOfficeCli(templatePath, outPath, record)
        if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
          rollbackOutputOnMergeFailure(outPath, originalBytes)
          throw new Error(`缺失字段：${res.unresolvedPlaceholders.join(', ')}`)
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
    const res = await mergeSingleWithOfficeCli(templatePath, outputPath, data)
    if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
      rollbackOutputOnMergeFailure(outputPath, originalBytes)
      return {
        success: false,
        output: '',
        error: `模板中存在未替换的占位符：${res.unresolvedPlaceholders.join(', ')}`,
      }
    }

    const previewHtml = await renderOfficePreviewHtml(outputPath)
    const warn = res.unresolvedPlaceholders.length > 0
      ? `\n未替换占位符：${res.unresolvedPlaceholders.join(', ')}`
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
