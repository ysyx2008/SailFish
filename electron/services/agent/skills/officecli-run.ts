/**
 * OfficeCLI 通用薄直通逃生舱工具（word / excel / ppt 技能共用）
 *
 * 定位：常规读写/编辑/建稿/检查/套模板仍由 word_* / excel_* / ppt_* 主力工具承担；
 * 本工具仅用于调用主力工具尚未封装的 officecli 新命令或长尾能力，不走 Shell。
 */

import * as fs from 'fs'
import * as path from 'path'
import type { CanvasData, CanvasRendererType } from '@shared/types'
import type { ToolDefinitionWithMeta, ToolMeta } from '../tools'
import type { ToolResult, AgentConfig } from '../types'
import type { ToolExecutorConfig } from '../tool-executor'
import { getTerminalStateService } from '../../terminal-state.service'
import { isAutoApproveWorkspacePath } from '../tools/file'
import { riskNeedsConfirm } from '../command-audit/confirm-policy'
import { formatToolCallPrefixFromMeta } from '../tool-metadata'
import { TOOL_OUTPUT_FLAT_CAP } from '../tool-output-budget'
import { t } from '../i18n'
import {
  documentConversationId,
  officeFileCreatedInConversation,
  snapshotOfficeFileBeforeOverwrite,
} from './office-file-backup'
import { getSession, closeSession } from './word/session'
import { renderExcelFilePreviewHtml } from './excel/officecli-ops'
import {
  OfficeCli,
  OfficeCliNotFoundError,
  extractOfficeCliError,
  renderOfficePreviewHtml,
  type OfficeCliRunArgsOptions,
} from '../../office/officecli'
import {
  classifyOfficeCliArgs,
  isWpsExtension,
  rewriteArgRef,
  truncatePassthroughOutput,
} from '../../office/officecli-passthrough'

export const OFFICECLI_RUN_TOOL_NAME = 'officecli_run'

const OFFICECLI_RUN_STREAM_META: ToolMeta = {
  supportedModes: ['local', 'assistant'],
  parallelizable: false,
  streamDisplay: {
    customRender: (rawArgs: Record<string, unknown>) => {
      const title = t('officecli.running')
      const argv = Array.isArray(rawArgs.args)
        ? rawArgs.args.filter((item): item is string => typeof item === 'string')
        : []
      if (argv.length === 0) return title
      const summary = argv.slice(0, 3).join(' ')
      return `${title}: ${summary}${argv.length > 3 ? ' …' : ''}`
    },
  },
}

export const officecliRunTool: ToolDefinitionWithMeta = {
  type: 'function',
  function: {
    name: OFFICECLI_RUN_TOOL_NAME,
    description: `直接调用内置 OfficeCLI 引擎执行子命令，不经过 Shell（跨平台无方括号、引号与 $ 转义问题）。

定位与分工：
- 常规读写、编辑、建稿、检查与套模板由 \`word_*\`、\`excel_*\`、\`ppt_*\` 工具承担；本工具作为逃生舱，用于调用这些主力工具尚未封装的 \`officecli\` 新命令或长尾能力（如书签、自定义 XML 部件、原始节点查询、\`dump\`、\`raw-set\` 等）。
- 不确定子命令、元素或属性名时，可先传 \`["help", "<format>", ...]\`（\`format\` 为 \`docx\`/\`xlsx\`/\`pptx\`）查阅。

边界与副作用：
- 禁止调用常驻进程/预览服务命令（\`open\`/\`close\`/\`save\`/\`watch\`/\`unwatch\`）以及修改本机环境的命令（\`install\`/\`mcp\`/\`skills\`/\`plugins\`）。
- 只读命令（\`help\`/\`--version\`/\`get\`/\`query\`/\`dump\`/\`raw\`/\`validate\`，以及不带 \`-o\`/\`--out\` 的 \`view\`）免确认、不备份。
- 写操作（\`set\`/\`add\`/\`remove\`/\`move\`/\`swap\`/\`batch\`/\`raw-set\`/\`add-part\`/\`import\`/\`create\`/\`merge\`/\`refresh\`、带 \`-o\`/\`--out\` 的 \`view\`，以及未识别的新子命令）会按现有 Office 规则做覆盖风险检查，并在覆盖本场开始前已存在的文件前留 \`.bak\` 备份；写入支持的 Office 文档后会尝试刷新右侧预览。
- 新版 WPS 文件（\`.wps\`/\`.wpt\`/\`.et\`/\`.ett\`/\`.dps\`/\`.dpt\`）会自动经临时 OOXML 中转（写操作成功后再原子写回）。
- 超长输出会按单次上限截断；带 \`--json\` 时返回原样 JSON（exit code 2 表示带警告运行，仍需查看返回 JSON 中的 \`success\` 与 \`warnings\`）。`,
    parameters: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '传给 officecli 的参数数组（不含二进制名），例如 ["help", "docx", "bookmark"] 或 ["query", "/path/a.docx", "bookmark", "--json"]。',
        },
        stdin: {
          type: 'string',
          description: '传给 officecli 标准输入的内容（可选），主要用于 batch 的 JSON 命令数组。',
        },
      },
      required: ['args'],
    },
  },
  _meta: OFFICECLI_RUN_STREAM_META,
}

const WORD_PREVIEW_EXTS = new Set(['.docx', '.doc', '.wps', '.wpt'])
const EXCEL_PREVIEW_EXTS = new Set(['.xlsx', '.et', '.ett'])
const PPT_PREVIEW_EXTS = new Set(['.pptx', '.dps', '.dpt'])

function resolvePath(ptyId: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath
  const cwd = getTerminalStateService().getCwd(ptyId) || process.cwd()
  return path.resolve(cwd, filePath)
}

async function buildOfficePreviewCanvas(filePath: string): Promise<CanvasData | undefined> {
  if (!filePath || !fs.existsSync(filePath)) return undefined
  const ext = path.extname(filePath).toLowerCase()
  let renderer: CanvasRendererType | undefined
  let html: string | null = null

  try {
    if (WORD_PREVIEW_EXTS.has(ext)) {
      renderer = 'document'
      html = await renderOfficePreviewHtml(filePath)
    } else if (EXCEL_PREVIEW_EXTS.has(ext)) {
      renderer = 'spreadsheet'
      html = await renderExcelFilePreviewHtml(filePath)
    } else if (PPT_PREVIEW_EXTS.has(ext)) {
      renderer = 'html'
      html = await renderOfficePreviewHtml(filePath)
    }
  } catch {
    return undefined
  }

  if (!renderer || !html || !html.trim()) return undefined
  return {
    action: 'open',
    renderer,
    title: path.basename(filePath),
    content: html,
    filePath,
    contentFromFile: true,
  }
}

export async function executeOfficeCliRunTool(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const rawArgs = args.args
  if (!Array.isArray(rawArgs) || rawArgs.length === 0 || !rawArgs.every(item => typeof item === 'string')) {
    return {
      success: false,
      output: '',
      error: t('officecli.invalid_args'),
    }
  }
  if (args.stdin !== undefined && typeof args.stdin !== 'string') {
    return {
      success: false,
      output: '',
      error: t('officecli.invalid_stdin'),
    }
  }
  const stdin = args.stdin as string | undefined

  const classification = classifyOfficeCliArgs(
    rawArgs,
    candidate => fs.existsSync(resolvePath(ptyId, candidate))
  )
  if (classification.kind === 'invalid' || classification.kind === 'forbidden') {
    return {
      success: false,
      output: '',
      error: classification.reason,
    }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return { success: false, output: '', error: t('word.officecli_not_found') }
    }
    throw err
  }

  const displayPrefix = formatToolCallPrefixFromMeta(OFFICECLI_RUN_STREAM_META, args)
    ?? t('officecli.running')

  // 相对路径统一按当前工作目录解析为绝对路径（避免 Electron process.cwd 偏移）
  let effectiveArgs = [...rawArgs]
  let readOnlyOpt: OfficeCliRunArgsOptions['readOnlyPath']
  if (classification.sourcePath) {
    const absSource = resolvePath(ptyId, classification.sourcePath.value)
    effectiveArgs = rewriteArgRef(effectiveArgs, classification.sourcePath, absSource)
    readOnlyOpt = { original: absSource, ref: classification.sourcePath }
  }

  if (classification.kind === 'read') {
    executor.addStep({
      type: 'tool_call',
      content: displayPrefix,
      toolName: OFFICECLI_RUN_TOOL_NAME,
      toolArgs: args,
      riskLevel: 'safe',
    })

    try {
      const result = await cli.runArgs(effectiveArgs, {
        stdin,
        readOnlyPath: readOnlyOpt,
      })
      return finishToolResult(executor, displayPrefix, result)
    } catch (error) {
      return {
        success: false,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  // ===== 写操作（含未知子命令保守按写操作对待） =====
  for (const extra of classification.extraInputPaths) {
    const resolvedExtra = resolvePath(ptyId, extra.value)
    if (extra.prefix === '--data=' || effectiveArgs[extra.argIndex - 1] === '--data') {
      // merge --data 仅在确为已存在的相对文件路径时重写
      if (!path.isAbsolute(extra.value) && fs.existsSync(resolvedExtra)) {
        effectiveArgs = rewriteArgRef(effectiveArgs, extra, resolvedExtra)
      }
    } else {
      effectiveArgs = rewriteArgRef(effectiveArgs, extra, resolvedExtra)
    }
  }

  let targetAbs: string | undefined
  let writeOpt: OfficeCliRunArgsOptions['writePath']
  if (classification.targetPath) {
    targetAbs = resolvePath(ptyId, classification.targetPath.value)
    effectiveArgs = rewriteArgRef(effectiveArgs, classification.targetPath, targetAbs)
    writeOpt = {
      original: targetAbs,
      ref: classification.targetPath,
      proxyWps: classification.proxyWriteTarget,
    }
  }

  if (classification.isCreate && targetAbs && isWpsExtension(targetAbs)) {
    return {
      success: false,
      output: '',
      error: t('officecli.create_wps_unsupported'),
    }
  }

  const targetExists = targetAbs ? fs.existsSync(targetAbs) : false
  // create / merge 在目标已存在且未传 --force 时，officecli 自身会拒绝覆盖（file_exists）
  const officeCliRefusesOverwrite = (classification.isCreate || classification.isMerge)
    && targetExists
    && !classification.hasForce

  const convId = documentConversationId(executor)
  const existingWordSession = targetAbs && !officeCliRefusesOverwrite && WORD_PREVIEW_EXTS.has(path.extname(targetAbs).toLowerCase())
    ? getSession(targetAbs)
    : undefined
  if (existingWordSession?.dirty && targetAbs) {
    return {
      success: false,
      output: '',
      error: `${t('word.unsaved_changes', { path: targetAbs })}\n请先 word_save 保存或 word_close 关闭（discard_changes=true）后再使用 officecli_run。`,
    }
  }

  let riskLevel: 'safe' | 'dangerous' = 'safe'
  if (officeCliRefusesOverwrite) {
    riskLevel = 'safe'
  } else if (targetAbs) {
    if (targetExists) {
      const inWorkspace = isAutoApproveWorkspacePath(targetAbs)
      const createdHere = officeFileCreatedInConversation(targetAbs, convId)
      riskLevel = !inWorkspace && !createdHere ? 'dangerous' : 'safe'
    } else {
      riskLevel = 'safe'
    }
  } else {
    // 未知子命令且无法识别目标写入路径时保守按高风险确认
    riskLevel = 'dangerous'
  }

  executor.addStep({
    type: 'tool_call',
    content: displayPrefix,
    toolName: OFFICECLI_RUN_TOOL_NAME,
    toolArgs: args,
    riskLevel,
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const confirmArgs: Record<string, unknown> = targetAbs
      ? { path: targetAbs, args: rawArgs }
      : { args: rawArgs }
    const approved = await executor.waitForConfirmation(
      toolCallId,
      OFFICECLI_RUN_TOOL_NAME,
      confirmArgs,
      riskLevel,
      t('officecli.confirm_write_action')
    )
    if (!approved) {
      return { success: false, output: '', error: t('officecli.user_rejected') }
    }
  }

  try {
    // 覆盖已有文件前留 .bak；新建文件（create / merge / view -o）记录为本场新建
    const shouldSnapshotBeforeRun = Boolean(
      targetAbs
      && !officeCliRefusesOverwrite
      && (targetExists || classification.isCreate || classification.isMerge || classification.subcommand === 'view')
    )
    if (shouldSnapshotBeforeRun && targetAbs) {
      snapshotOfficeFileBeforeOverwrite(targetAbs, convId)
    }

    const closeBeforeRun: string[] = []
    if ((classification.isCreate || classification.isMerge) && targetExists && classification.hasForce && targetAbs) {
      closeBeforeRun.push(targetAbs)
    }
    const ensureParentDir: string[] = []
    if ((classification.isCreate || classification.isMerge || classification.subcommand === 'view') && targetAbs) {
      ensureParentDir.push(targetAbs)
    }

    const result = await cli.runArgs(effectiveArgs, {
      stdin,
      readOnlyPath: readOnlyOpt,
      writePath: writeOpt,
      closeBeforeRun,
      ensureParentDir,
    })

    let canvasData: CanvasData | undefined
    if (result.succeeded && targetAbs) {
      // 清理干净的旧 Word 会话缓存，避免后续读到旧内存副本
      if (existingWordSession && !existingWordSession.dirty) {
        closeSession(targetAbs, true)
      }
      canvasData = await buildOfficePreviewCanvas(targetAbs)
    }

    return finishToolResult(executor, displayPrefix, result, canvasData)
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function finishToolResult(
  executor: ToolExecutorConfig,
  displayPrefix: string,
  result: {
    stdout: string
    stderr: string
    code: number | null
    jsonPayload: Record<string, unknown> | null
    succeeded: boolean
  },
  canvasData?: CanvasData
): ToolResult {
  const rawStdout = result.stdout.trim()
  const rawStderr = result.stderr.trim()
  const truncatedOut = truncatePassthroughOutput(rawStdout, TOOL_OUTPUT_FLAT_CAP)

  if (!result.succeeded) {
    const parsedErr = extractOfficeCliError(
      result.jsonPayload,
      rawStderr || rawStdout || `officecli 执行失败（exit ${result.code ?? 'unknown'}）`
    )
    const errorMsg = parsedErr.suggestion
      ? `${parsedErr.message}\n建议：${parsedErr.suggestion}`
      : parsedErr.message
    executor.addStep({
      type: 'tool_result',
      content: `${displayPrefix} (${t('officecli.failed')})`,
      toolName: OFFICECLI_RUN_TOOL_NAME,
      toolResult: errorMsg.slice(0, 500),
    })
    return {
      success: false,
      output: truncatedOut.text,
      error: errorMsg,
    }
  }

  let output = truncatedOut.text
  if (!output) {
    output = rawStderr
      ? `${t('officecli.completed', { code: String(result.code ?? 0) })}\n${truncatePassthroughOutput(rawStderr, 2000).text}`
      : t('officecli.completed', { code: String(result.code ?? 0) })
  } else if (result.code === 2 && !result.jsonPayload && rawStderr) {
    output += `\n\n[warnings]\n${truncatePassthroughOutput(rawStderr, 2000).text}`
  }

  executor.addStep({
    type: 'tool_result',
    content: displayPrefix,
    toolName: OFFICECLI_RUN_TOOL_NAME,
    toolResult: output.slice(0, 500),
    ...(canvasData ? { canvasData } : {}),
  })

  return {
    success: true,
    output,
  }
}
