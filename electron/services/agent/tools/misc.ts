/**
 * 其他工具
 * 包括：等待、向用户提问、MCP 工具、技能工具
 */
import { clampAskUserTimeout } from '@shared/types/agent'
import { builtinSkillDisplayName, t } from '../i18n'
import { createLogger } from '../../../utils/logger'
const log = createLogger('tools/misc')
import { executeExcelTool } from '../skills/excel/executor'
import { executeEmailTool } from '../skills/email/executor'
import { executeBrowserTool } from '../skills/browser/executor'
import { executeWordTool } from '../skills/word/executor'
import { executeCalendarTool } from '../skills/calendar/executor'
import { executeTodoTool } from '../skills/todo/executor'
import { executeContactTool } from '../skills/contact/executor'
import { executeWatchTool } from '../skills/watch/executor'
import { executeConfigTool } from '../skills/config/executor'
import { executeSkillCreatorTool } from '../skills/skill-creator/executor'
import { executePersonalityTool } from '../skills/personality/executor'
import { executePdfTool } from '../skills/pdf/executor'
import { executeCodingTool } from '../skills/coding/executor'
import { executeCuaTool } from '../skills/computer-use/executor'
import { executeChartTool } from '../skills/chart/executor'
import { executePptTool } from '../skills/ppt/executor'
import { executeOfficeCliRunTool, OFFICECLI_RUN_TOOL_NAME } from '../skills/officecli-run'
import { executeFeishuTool } from '../skills/feishu/executor'
import { executeWeComTool } from '../skills/wecom/executor'
import { executeDingTalkTool } from '../skills/dingtalk/executor'
import { executeArchiveTool } from '../skills/archive/executor'
import { getUserSkillService, parseUserSkillId, toUserSkillId } from '../../user-skill.service'
import { getSkillEnvMap, mapSkillEnvToDeclaredCase } from '../../credential.service'
import { getSkill, isSystemManagedSkill } from '../skills/registry'
import { BuiltinSkillEnablement } from '../skills/enablement'
import { appendProactiveContext } from '../proactive-store'
import { deliverProactiveMessage } from '../proactive-deliver'
import { getIMService } from '../../im/im.service'
import { getConfigService } from '../../config.service'
import { formatRemainingTime, formatTotalTime, truncateFromEnd } from './utils'
import { formatMcpToolCallContent } from '../../mcp-tool-display'
import { parseMcpSkillId } from '../../mcp-progressive-constants'
import { formatToolCallPrefixFromMeta } from '../tool-metadata'
import type { ToolMeta } from '../tools'
import type { ToolExecutorConfig, AgentConfig, ToolResult } from './types'

/** talk_to_user 流式/执行卡片标题（与 tools.ts _meta.streamDisplay 对齐） */
const TALK_TO_USER_STREAM_META: ToolMeta = {
  streamDisplay: { titleKey: 'im.tool_send_notification', titleField: 'message' },
}

function buildTalkToUserDisplayContent(message: string, title?: string): string {
  return title ? `${title}\n\n${message}` : message
}

function buildTalkToUserToolCallContent(args: Record<string, unknown>): string {
  return formatToolCallPrefixFromMeta(TALK_TO_USER_STREAM_META, args)
    ?? t('im.tool_send_notification')
}

/**
 * 睡眠指定毫秒，期间若任一事件信号触发或收到用户输入，0ms 立即唤醒。
 */
function sleepUntilWake(
  ms: number,
  signals: Array<AbortSignal | undefined>,
  onUserInput?: (listener: () => void) => () => void
): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  const activeSignals = signals.filter((s): s is AbortSignal => !!s)
  if (activeSignals.some(s => s.aborted)) return Promise.resolve()

  return new Promise<void>((resolve) => {
    let settled = false
    let unsubscribeInput: (() => void) | undefined
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const s of activeSignals) s.removeEventListener('abort', finish)
      unsubscribeInput?.()
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    for (const s of activeSignals) s.addEventListener('abort', finish, { once: true })
    if (onUserInput) {
      unsubscribeInput = onUserInput(finish)
      if (settled) unsubscribeInput()
    }
  })
}

/**
 * 等待指定时间
 */
export async function wait(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const totalSeconds = args.seconds as number
  const message = args.message as string || `等待中...`
  
  if (typeof totalSeconds !== 'number' || totalSeconds <= 0) {
    return { success: false, output: '', error: t('error.wait_seconds_positive') }
  }
  
  const totalTimeDisplay = formatTotalTime(totalSeconds)
  
  const step = executor.addStep({
    type: 'waiting',
    content: `☕ ${message}\n${t('wait.planned', { total: totalTimeDisplay, remaining: totalTimeDisplay })}`,
    toolName: 'wait',
    toolArgs: { seconds: totalSeconds, message },
    riskLevel: 'safe'
  })

  const pollInterval = Math.min(5, Math.max(1, Math.floor(totalSeconds / 20)))
  const startedAt = Date.now()
  let elapsedSeconds = 0
  let interrupted = false
  let interruptReason: 'aborted' | 'user_message' | '' = ''
  let userMessageContent = ''

  while (elapsedSeconds < totalSeconds) {
    if (executor.isAborted()) {
      interrupted = true
      interruptReason = 'aborted'
      break
    }
    if (executor.hasPendingUserMessage()) {
      executor.acknowledgeUserSpeech?.()
      interrupted = true
      interruptReason = 'user_message'
      userMessageContent = executor.peekPendingUserMessage() || ''
      break
    }

    const nextTickMs = Math.min(pollInterval, totalSeconds - elapsedSeconds) * 1000
    await sleepUntilWake(
      nextTickMs,
      [executor.getAbortSignal?.(), executor.getUserSpeechSignal?.()],
      executor.onUserInput
    )
    elapsedSeconds = Math.min(totalSeconds, Math.floor((Date.now() - startedAt) / 1000))

    if (executor.isAborted()) {
      interrupted = true
      interruptReason = 'aborted'
      break
    }

    if (executor.hasPendingUserMessage()) {
      executor.acknowledgeUserSpeech?.()
      interrupted = true
      interruptReason = 'user_message'
      userMessageContent = executor.peekPendingUserMessage() || ''
      break
    }

    if (elapsedSeconds >= totalSeconds) break

    const remainingTime = formatRemainingTime(totalSeconds, elapsedSeconds)
    const progress = Math.min(100, Math.round((elapsedSeconds / totalSeconds) * 100))

    executor.updateStep(step.id, {
      type: 'waiting',
      content: `☕ ${message}\n${t('wait.progress', { total: totalTimeDisplay, remaining: remainingTime, progress })}`
    })
  }

  const actualTimeDisplay = formatTotalTime(Math.min(elapsedSeconds, totalSeconds))
  const remainingSeconds = totalSeconds - elapsedSeconds
  const remainingTimeDisplay = formatTotalTime(Math.max(0, remainingSeconds))
  
  if (interrupted) {
    if (interruptReason === 'user_message') {
      executor.updateStep(step.id, {
        type: 'waiting',
        content: `☕ ${message}\n${t('wait.new_message', { elapsed: actualTimeDisplay, remaining: remainingTimeDisplay })}`
      })

      return {
        success: true,
        output: t('wait.user_message', { message: userMessageContent, elapsed: actualTimeDisplay, remaining: remainingTimeDisplay })
      }
    } else {
      executor.updateStep(step.id, {
        type: 'waiting',
        content: `☕ ${message}\n${t('wait.stopped', { elapsed: actualTimeDisplay })}`
      })

      return {
        success: true,
        output: t('wait.aborted', { elapsed: actualTimeDisplay })
      }
    }
  }

  executor.updateStep(step.id, {
    type: 'waiting',
    content: `☕ ${message}\n${t('wait.complete', { total: totalTimeDisplay })}`
  })

  return { 
    success: true, 
    output: t('wait.finished', { total: totalTimeDisplay })
  }
}

const ASK_OPTIONS_MIN = 2
const ASK_OPTIONS_MAX = 10

/** 更倾向的那一项须是选项里已有的；没有或对不上则视为不标。 */
export function resolveAskDefault(raw: unknown, options: string[]): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !options.includes(trimmed)) return null
  return trimmed
}

/** 清洗推荐选项：至少 2 个互不相同的非空字符串，最多 10 个。不合规则返回 null。 */
export function normalizeAskOptions(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  const options: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    options.push(trimmed)
    if (options.length >= ASK_OPTIONS_MAX) break
  }
  if (options.length < ASK_OPTIONS_MIN) return null
  return options
}

/**
 * 向用户提问并等待回复
 */
export async function askUser(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const question = args.question as string
  const allowMultiple = args.allow_multiple as boolean | undefined
  
  if (!question || typeof question !== 'string') {
    return { success: false, output: '', error: t('error.question_required') }
  }

  const rawOptions = args.options
  const omittedOptions = rawOptions === undefined || rawOptions === null
    || (Array.isArray(rawOptions) && rawOptions.length === 0)
  let options: string[] = []
  let defaultValue: string | null = null

  if (!omittedOptions) {
    const normalizedOptions = normalizeAskOptions(rawOptions)
    if (!normalizedOptions) {
      return { success: false, output: '', error: t('error.ask_options_required') }
    }
    defaultValue = resolveAskDefault(args.default_value, normalizedOptions)
    options = defaultValue
      ? [defaultValue, ...normalizedOptions.filter(option => option !== defaultValue)]
      : normalizedOptions
  }

  const maxWaitSeconds = clampAskUserTimeout(args.timeout)

  const step = executor.addStep({
    type: 'asking',
    content: question,
    toolName: 'ask_user',
    toolArgs: { question, options, allow_multiple: allowMultiple, default_value: defaultValue ?? undefined, timeout: maxWaitSeconds },
    toolResult: t('ask.waiting_reply'),
    askingStatus: 'waiting',
    riskLevel: 'safe'
  })
  const deadline = Date.now() + maxWaitSeconds * 1000
  const pollIntervalMs = 2000
  let userResponse: string | undefined

  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (executor.isAborted()) {
      executor.updateStep(step.id, {
        toolResult: t('ask.cancelled'),
        askingStatus: 'cancelled'
      })
      return { success: false, output: '', error: t('error.operation_aborted') }
    }

    const reply = executor.consumePendingUserReply
      ? executor.consumePendingUserReply()
      : undefined
    if (reply?.kind === 'message') {
      executor.updateStep(step.id, {
        toolResult: t('ask.composer_arrived'),
        askingStatus: 'received'
      })
      return {
        success: true,
        output: t('ask.composer_message')
      }
    }
    if (reply?.kind === 'answer') {
      userResponse = reply.text
      break
    }
    if (!executor.consumePendingUserReply && executor.hasPendingUserMessage()) {
      userResponse = executor.consumePendingUserMessage()
      break
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break

    await sleepUntilWake(
      Math.min(pollIntervalMs, remainingMs),
      [executor.getAbortSignal?.()],
      executor.onUserInput
    )

    if (executor.isAborted() || executor.hasPendingUserMessage()) continue

    const remainingSeconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    const remainingMinutes = Math.floor(remainingSeconds / 60)
    const remainingSecs = remainingSeconds % 60
    const remainingDisplay = remainingMinutes > 0
      ? t('time.minutes_seconds', { minutes: remainingMinutes, seconds: remainingSecs })
      : t('time.seconds', { seconds: remainingSecs })

    executor.updateStep(step.id, {
      toolResult: t('ask.waiting_remaining', { remaining: remainingDisplay }),
      askingStatus: 'waiting'
    })
  }

  if (userResponse !== undefined) {
    let finalResponse = userResponse.trim()
    
    let selectedOptions: string[] = []
    if (finalResponse.startsWith('[') && finalResponse.endsWith(']')) {
      try {
        selectedOptions = JSON.parse(finalResponse)
        if (Array.isArray(selectedOptions)) {
          finalResponse = selectedOptions.join(', ')
        }
      } catch {
        // 不是有效的 JSON
      }
    }
    
    if (selectedOptions.length === 0) {
      const numMatch = finalResponse.match(/^(\d+)$/)
      if (numMatch) {
        const idx = parseInt(numMatch[1], 10) - 1
        if (idx >= 0 && idx < options.length) {
          finalResponse = options[idx]
        }
      }
    }

    const userChosen = finalResponse
    if (!finalResponse && defaultValue) {
      finalResponse = defaultValue
    }

    executor.updateStep(step.id, {
      toolResult: t('ask.received', { response: finalResponse || t('ask.empty') }),
      askingStatus: 'received',
      ...(userChosen ? { askingAnswer: userChosen } : {})
    })

    return {
      success: true,
      output: t('ask.user_replied', { response: finalResponse || t('ask.user_no_content') })
    }
  } else {
    executor.updateStep(step.id, {
      toolResult: t('ask.timeout'),
      askingStatus: 'timeout'
    })

    if (defaultValue) {
      return {
        success: true,
        output: t('ask.using_default', { default: defaultValue })
      }
    }

    return {
      success: false,
      output: '',
      error: t('error.user_reply_timeout')
    }
  }
}

/**
 * 发送文件到当前 IM 聊天（异步）
 * 立即返回 task_id，Agent 通过 await_file_transfer 等待结果。
 */
export async function sendFileToChat(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const filePath = args.file_path as string
  const fileName = args.file_name as string | undefined

  if (!filePath || typeof filePath !== 'string') {
    return { success: false, output: '', error: t('im.tool_file_path_required') }
  }

  const imService = getIMService()

  if (!imService.hasActiveSession()) {
    return { success: false, output: '', error: t('im.tool_no_active_session') }
  }

  let fileSizeDisplay = ''
  try {
    const { statSync } = await import('fs')
    const stat = statSync(filePath)
    const sizeMB = stat.size / 1024 / 1024
    fileSizeDisplay = sizeMB >= 1
      ? ` (${sizeMB.toFixed(1)}MB)`
      : ` (${(stat.size / 1024).toFixed(0)}KB)`
  } catch { /* ignore */ }

  const displayName = fileName || filePath.split('/').pop() || filePath

  const taskId = imService.startFileSend(filePath, fileName)

  executor.addStep({
    type: 'tool_call',
    content: t('im.tool_sending_file', { name: displayName, size: fileSizeDisplay }),
    toolName: 'send_file_to_chat',
    toolArgs: { file_path: filePath, file_name: fileName },
    riskLevel: 'safe'
  })
  executor.addStep({
    type: 'tool_result',
    content: t('im.tool_file_uploading', { name: displayName }),
    toolName: 'send_file_to_chat',
    toolResult: t('im.tool_file_uploading', { name: displayName })
  })

  return {
    success: true,
    output: t('im.tool_file_upload_started', { name: displayName, taskId })
  }
}

/**
 * 等待异步文件传输任务完成
 */
export async function awaitFileTransfer(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const taskId = typeof args.task_id === 'string' ? args.task_id : ''
  if (!taskId) {
    return { success: false, output: '', error: t('im.tool_file_task_id_required') }
  }

  const waitSeconds = Math.min(Math.max(Number(args.wait_seconds) || 30, 1), 300)

  const imService = getIMService()
  const task = imService.getFileTransferTask(taskId)
  if (!task) {
    return { success: false, output: '', error: t('im.tool_file_task_not_found', { taskId }) }
  }

  executor.addStep({
    type: 'tool_call',
    content: t('im.tool_file_awaiting', { name: task.displayName }),
    toolName: 'await_file_transfer',
    toolArgs: { task_id: taskId, wait_seconds: waitSeconds },
    riskLevel: 'safe'
  })

  const reason = await imService.waitFileTransfer(
    taskId,
    waitSeconds * 1000,
    () => executor.isAborted()
  )

  const elapsed = task.finishedAt
    ? `${((task.finishedAt - task.startedAt) / 1000).toFixed(1)}s`
    : `>${waitSeconds}s`

  if (reason === 'done') {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_file_sent', { name: task.displayName }),
      toolName: 'await_file_transfer',
      toolResult: t('im.tool_file_sent_output', { name: task.displayName })
    })
    return {
      success: true,
      output: t('im.tool_file_transfer_done', { name: task.displayName, elapsed })
    }
  }

  if (reason === 'failed') {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_file_send_failed', { error: task.error || '' }),
      toolName: 'await_file_transfer',
      toolResult: task.error || t('error.unknown')
    })
    return {
      success: false,
      output: '',
      error: task.error || t('im.tool_file_send_failed_output')
    }
  }

  if (reason === 'aborted') {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_file_awaiting_aborted', { name: task.displayName }),
      toolName: 'await_file_transfer',
      toolResult: t('im.tool_file_awaiting_aborted', { name: task.displayName })
    })
    return { success: false, output: '', error: t('error.operation_aborted') }
  }

  // timeout：任务仍在进行
  executor.addStep({
    type: 'tool_result',
    content: t('im.tool_file_awaiting_timeout', { name: task.displayName, elapsed: `${waitSeconds}s` }),
    toolName: 'await_file_transfer',
    toolResult: t('im.tool_file_awaiting_timeout', { name: task.displayName, elapsed: `${waitSeconds}s` })
  })
  return {
    success: true,
    output: t('im.tool_file_still_uploading', { taskId }),
    isRunning: true,
  }
}

/**
 * send_to_chat 统一入口：根据 type 分发到 sendFileToChat / sendImageToChat
 */
export async function sendToChat(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const type = (args.type as string) || 'file'
  if (type === 'image') {
    return sendImageToChat(args, executor)
  }
  return sendFileToChat(args, executor)
}

/**
 * 发送图片到当前 IM 聊天（内联显示）
 */
/** 常见图片文件扩展名 */
const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tiff', '.tif', '.svg', '.ico', '.heic', '.heif', '.avif'
])

export async function sendImageToChat(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const filePath = args.file_path as string

  if (!filePath || typeof filePath !== 'string') {
    return { success: false, output: '', error: t('im.tool_file_path_required') }
  }

  const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) {
    return { success: false, output: '', error: t('im.tool_unsupported_image_format', { ext }) }
  }

  const imService = getIMService()

  if (!imService.hasActiveSession()) {
    return { success: false, output: '', error: t('im.tool_no_active_session') }
  }

  let fileSizeDisplay = ''
  try {
    const { statSync } = await import('fs')
    const stat = statSync(filePath)
    const sizeMB = stat.size / 1024 / 1024
    fileSizeDisplay = sizeMB >= 1
      ? ` (${sizeMB.toFixed(1)}MB)`
      : ` (${(stat.size / 1024).toFixed(0)}KB)`
  } catch { /* ignore */ }

  const displayName = filePath.split('/').pop() || filePath

  executor.addStep({
    type: 'tool_call',
    content: t('im.tool_sending_image', { name: displayName, size: fileSizeDisplay }),
    toolName: 'send_image_to_chat',
    toolArgs: { file_path: filePath },
    riskLevel: 'safe'
  })

  const result = await imService.sendImageForCurrentSession(filePath)

  if (result.success) {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_image_sent', { name: displayName }),
      toolName: 'send_image_to_chat',
      toolResult: t('im.tool_image_sent_output', { name: displayName })
    })
    return { success: true, output: t('im.tool_image_sent_to_chat', { name: displayName }) }
  } else {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_image_send_failed', { error: result.error || '' }),
      toolName: 'send_image_to_chat',
      toolResult: result.error || t('error.unknown')
    })
    return { success: false, output: '', error: result.error || t('im.tool_image_send_failed_output') }
  }
}

/**
 * 执行 MCP 工具
 */
export async function executeMcpTool(
  fullName: string,
  args: Record<string, unknown>,
  toolCallId: string,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!executor.mcpService) {
    return { success: false, output: '', error: t('error.mcp_not_initialized') }
  }

  const parsed = executor.mcpService.parseToolCallName(fullName)
  if (!parsed) {
    return { success: false, output: '', error: t('error.invalid_mcp_tool_name', { name: fullName }) }
  }

  const { serverId, toolName } = parsed
  const displayLabel = executor.mcpService.getToolDisplayLabel(fullName) ?? toolName

  // 渐进披露兜底：未 load 该 server 却调用 → 整包 load 该 server，请模型重试
  if (
    executor.mcpService.shouldDeferTools() &&
    executor.mcpToolSession &&
    !executor.mcpToolSession.isServerLoaded(serverId)
  ) {
    if (!executor.mcpService.isConnected(serverId)) {
      return { success: false, output: '', error: t('error.mcp_server_not_connected', { server: serverId }) }
    }
    executor.mcpToolSession.loadServer(serverId)
    const defs = executor.mcpService.getToolDefinitionsByServerIds([serverId])
    const msg = t('mcp.server_loaded_retry', {
      name: displayLabel,
      count: defs.length
    })
    executor.addStep({
      type: 'tool_call',
      content: formatMcpToolCallContent(displayLabel),
      toolName: fullName,
      toolArgs: args,
      riskLevel: 'moderate'
    })
    executor.addStep({
      type: 'tool_result',
      content: msg,
      toolName: fullName,
      toolResult: msg
    })
    return { success: false, output: msg, error: msg }
  }

  if (!executor.mcpService.isConnected(serverId)) {
    return { success: false, output: '', error: t('error.mcp_server_not_connected', { server: serverId }) }
  }

  const callStep = executor.addStep({
    type: 'tool_call',
    content: formatMcpToolCallContent(displayLabel),
    toolName: fullName,
    toolArgs: args,
    riskLevel: 'moderate'
  })

  try {
    // 无人值守轮次（后台回执/无人在场）自动拒绝 Elicitation，避免弹窗无人应答导致死等
    const unattended = executor.inReceiptTurn === true
    const result = await executor.mcpService.callTool(serverId, toolName, args, {
      signal: executor.getAbortSignal?.(),
      ...(unattended ? { elicitationHandler: async () => ({ action: 'decline' as const }) } : {}),
      onProgress: (p) => {
        const pct = typeof p.total === 'number' && p.total > 0
          ? `${Math.min(100, Math.round((p.progress / p.total) * 100))}%`
          : `${p.progress}`
        const suffix = p.message ? `${p.message} (${pct})` : pct
        executor.updateStep(callStep.id, {
          content: `${formatMcpToolCallContent(displayLabel)} · ${suffix}`
        })
      }
    })

    if (result.success) {
      const images = result.images && result.images.length > 0 ? result.images : undefined
      const displayContent = result.content || (images ? `[已返回 ${images.length} 张图片]` : '')
      const truncatedDisplay = displayContent.length > 500
        ? truncateFromEnd(displayContent, 500)
        : displayContent
      const summaryParts: string[] = []
      if (result.content) summaryParts.push(`${result.content.length} ${t('misc.characters')}`)
      if (images) summaryParts.push(`${images.length} 张图片`)
      const summary = summaryParts.length > 0 ? ` (${summaryParts.join('，')})` : ''

      executor.addStep({
        type: 'tool_result',
        content: `${t('mcp.tool_success')}${summary}`,
        toolName: fullName,
        toolResult: truncatedDisplay,
        ...(images ? { images } : {})
      })
      return {
        success: true,
        output: displayContent,
        ...(images ? { images } : {})
      }
    } else {
      const images = result.images && result.images.length > 0 ? result.images : undefined
      executor.addStep({
        type: 'tool_result',
        content: `${t('mcp.tool_failed')}: ${result.error}`,
        toolName: fullName,
        toolResult: result.error,
        ...(images ? { images } : {})
      })
      return {
        success: false,
        output: result.content || '',
        error: result.error,
        ...(images ? { images } : {})
      }
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('mcp.tool_failed')
    executor.addStep({
      type: 'tool_result',
      content: `${t('mcp.error')}: ${errorMsg}`,
      toolName: fullName,
      toolResult: errorMsg
    })
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 按 MCP server 整包加载工具定义（渐进披露；由 skill load mcp:… 或遗留 mcp_load 调用）
 */
export async function loadMcpServer(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig,
  options?: { viaSkill?: boolean; skillId?: string }
): Promise<ToolResult> {
  if (!executor.mcpService) {
    return { success: false, output: '', error: t('error.mcp_not_initialized') }
  }
  if (!executor.mcpToolSession) {
    return { success: false, output: '', error: t('error.mcp_not_initialized') }
  }

  const serverRef = typeof args.server === 'string'
    ? args.server.trim()
    : (typeof args.skill_id === 'string' ? args.skill_id.trim() : '')
  if (!serverRef) {
    return { success: false, output: '', error: 'server is required' }
  }

  const toolName = options?.viaSkill ? 'skill' : 'mcp_load'
  let resolved = executor.mcpService.resolveServerRef(serverRef)
  const configured = executor.mcpService.findConfiguredServer(
    serverRef,
    getConfigService().getMcpServers()
  )
  // 卡片展示用人类可读名称，勿只露 mcp:uuid
  const displayLabel = resolved?.name || configured?.name || options?.skillId || serverRef

  executor.addStep({
    type: 'tool_call',
    content: `${t('mcp.load')}: ${displayLabel}`,
    toolName,
    toolArgs: options?.viaSkill
      ? { action: 'load', skill_id: options.skillId || serverRef }
      : { server: serverRef },
    riskLevel: 'safe'
  })

  if (!resolved && configured && configured.enabled === false) {
    const err = t('mcp.load_server_disabled', { name: configured.name })
    executor.addStep({
      type: 'tool_result',
      content: err,
      toolName,
      toolResult: err
    })
    return { success: false, output: '', error: err }
  }

  if (!resolved && configured && configured.enabled !== false) {
    try {
      await executor.mcpService.ensureConnected(configured)
      resolved = executor.mcpService.resolveServerRef(configured.id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const fail = t('mcp.load_connect_failed', { name: configured.name, error: msg })
      executor.addStep({
        type: 'tool_result',
        content: fail,
        toolName,
        toolResult: fail
      })
      return { success: false, output: '', error: fail }
    }
  }

  if (!resolved) {
    const catalog = executor.mcpService.getServerCatalogText()
    const err = t('mcp.load_server_not_found', { server: serverRef }) + '\n\n' + catalog
    executor.addStep({
      type: 'tool_result',
      content: t('mcp.load_server_not_found', { server: serverRef }),
      toolName,
      toolResult: err
    })
    return { success: false, output: '', error: err }
  }

  executor.mcpToolSession.loadServer(resolved.serverId)
  const defs = executor.mcpService.getToolDefinitionsByServerIds([resolved.serverId])
  const names = defs.map(d => d.function.name)

  const parts: string[] = [
    t('mcp.server_loaded', {
      name: resolved.name,
      count: defs.length
    })
  ]
  if (names.length > 0) {
    parts.push('\n' + names.map(n => `- ${n}`).join('\n'))
    parts.push('\n' + t('mcp.server_loaded_hint'))
  }
  const output = parts.join('\n')

  executor.addStep({
    type: 'tool_result',
    content: t('mcp.server_loaded', { name: resolved.name, count: defs.length }),
    toolName,
    toolResult: output.length > 800 ? truncateFromEnd(output, 800) : output
  })
  return { success: true, output }
}

/**
 * skill unload mcp:… → 从 McpToolSession 移除
 */
async function unloadMcpServerSkill(
  skillId: string,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!executor.mcpService || !executor.mcpToolSession) {
    return { success: false, output: '', error: t('error.mcp_not_initialized') }
  }

  const resolved = executor.mcpService.resolveServerRef(skillId)
  const displayLabel = resolved?.name || skillId

  executor.addStep({
    type: 'tool_call',
    content: t('skill.unloading', { id: displayLabel }),
    toolName: 'skill',
    toolArgs: { action: 'unload', skill_id: skillId },
    riskLevel: 'safe'
  })

  if (!resolved) {
    const err = t('mcp.load_server_not_found', { server: skillId })
    executor.addStep({
      type: 'tool_result',
      content: err,
      toolName: 'skill',
      toolResult: err
    })
    return { success: false, output: '', error: err }
  }

  if (!executor.mcpToolSession.isServerLoaded(resolved.serverId)) {
    const output = t('skill.not_loaded', { id: displayLabel })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'skill',
      toolResult: output
    })
    return { success: true, output }
  }

  executor.mcpToolSession.unloadServer(resolved.serverId)
  const output = t('skill.unloaded', { id: displayLabel })
  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'skill',
    toolResult: output
  })
  return { success: true, output }
}

/**
 * skill 工具统一入口：根据 action 分发到 load / unload
 */
export async function dispatchSkill(
  args: Record<string, unknown>,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const action = args.action as string
  switch (action) {
    case 'load':
      return loadSkillTool(args, config, executor)
    case 'unload':
      return unloadSkillTool(args, executor)
    default:
      return { success: false, output: '', error: `Unknown skill action: ${action}. Use "load" or "unload".` }
  }
}

/**
 * 加载技能工具（含 mcp:<serverId>）
 */
export async function loadSkillTool(
  args: Record<string, unknown>,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const skillId = args.skill_id as string
  
  if (!skillId) {
    return { success: false, output: '', error: t('skill.id_required') }
  }

  // MCP 虚拟 skill：mcp:<id>，或已连接 / 已配置（含尚未连上）的裸 id / 显示名
  const mcpSkillId = parseMcpSkillId(skillId)
  const mcpConfigured = executor.mcpService?.findConfiguredServer(
    skillId,
    getConfigService().getMcpServers()
  )
  if (
    mcpSkillId ||
    ((executor.mcpService?.resolveServerRef(skillId) || mcpConfigured) && !getSkill(skillId))
  ) {
    return loadMcpServer(
      { server: skillId, skill_id: skillId },
      executor,
      { viaSkill: true, skillId }
    )
  }

  const explicitUserId = parseUserSkillId(skillId)
  if (explicitUserId || (!getSkill(skillId) && resolveUserSkillRawId(skillId))) {
    return loadUserSkillTool(args, executor)
  }

  if (!executor.skillSession) {
    return { success: false, output: '', error: t('skill.session_not_initialized') }
  }

  if (isSystemManagedSkill(skillId)) {
    return { success: false, output: '', error: t('skill.system_managed_load', { id: skillId }) }
  }

  if (getSkill(skillId) && !new BuiltinSkillEnablement(getConfigService()).isEnabled(skillId)) {
    return { success: false, output: '', error: `Skill "${skillId}" is disabled` }
  }

  executor.addStep({
    type: 'tool_call',
    content: t('skill.loading', { id: visibleSkillName(skillId) }),
    toolName: 'load_skill',
    toolArgs: args,
    riskLevel: 'safe'
  })

  const result = await executor.skillSession.loadSkill(skillId)
  
  if (result.success) {
    const skillName = result.skillName || skillId
    const toolsList = result.toolsAdded?.join(', ') || ''
    const skill = getSkill(skillId)
    const skillContent = skill?.content || ''
    const simpleOutput = t('skill.loaded_simple', { name: visibleSkillName(skillId, skillName) })
    const detailOutput = skillContent
      ? `## ${skillName}\n\n${skillContent}`
      : t('skill.loaded', { name: skillName, tools: toolsList })
    
    executor.addStep({
      type: 'tool_result',
      content: simpleOutput,
      toolName: 'load_skill',
      toolResult: skillContent || toolsList || undefined
    })

    executor.markBuiltinSkillLoaded?.(skillId)
    
    return { success: true, output: detailOutput }
  } else {
    executor.addStep({
      type: 'tool_result',
      content: `${t('skill.load_failed')}: ${result.error}`,
      toolName: 'load_skill',
      toolResult: result.error || ''
    })
    
    return { success: false, output: '', error: result.error }
  }
}

/**
 * 卸载技能工具
 * 卸载已加载的技能，释放工具槽位
 */
export async function unloadSkillTool(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const skillId = args.skill_id as string
  
  if (!skillId) {
    return { success: false, output: '', error: t('skill.id_required') }
  }

  const mcpSkillId = parseMcpSkillId(skillId)
  if (mcpSkillId || (executor.mcpService?.resolveServerRef(skillId) && !getSkill(skillId))) {
    return unloadMcpServerSkill(skillId, executor)
  }

  const explicitUserId = parseUserSkillId(skillId)
  const builtinLoaded = executor.skillSession?.getLoadedSkills().includes(skillId) ?? false
  if (explicitUserId || (!builtinLoaded && (executor.isUserSkillLoaded?.(skillId) || resolveUserSkillRawId(skillId)))) {
    return unloadUserSkillTool(skillId, executor)
  }

  if (!executor.skillSession) {
    return { success: false, output: '', error: t('skill.session_not_initialized') }
  }

  // 检查技能是否已加载
  const loadedSkills = executor.skillSession.getLoadedSkills()
  if (!loadedSkills.includes(skillId)) {
    const output = t('skill.not_loaded', { id: visibleSkillName(skillId) })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'unload_skill',
      toolResult: output
    })
    return { success: true, output }
  }

  if (isSystemManagedSkill(skillId) && executor.getCurrentPtyId?.()) {
    return { success: false, output: '', error: t('skill.system_managed_unload_seated', { id: skillId }) }
  }

  executor.addStep({
    type: 'tool_call',
    content: t('skill.unloading', { id: visibleSkillName(skillId) }),
    toolName: 'unload_skill',
    toolArgs: args,
    riskLevel: 'safe'
  })

  try {
    await executor.skillSession.unloadSkill(skillId)
    executor.markSkillUnloaded?.(skillId)
    
    const output = t('skill.unloaded', { id: visibleSkillName(skillId) })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'unload_skill',
      toolResult: output
    })
    
    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    executor.addStep({
      type: 'tool_result',
      content: `${t('skill.unload_failed')}: ${errorMsg}`,
      toolName: 'unload_skill',
      toolResult: errorMsg
    })
    
    return { success: false, output: '', error: errorMsg }
  }
}

/** 对话里给人看的技能名：内置技能按界面语言，用户技能用作者起的名字 */
function visibleSkillName(skillId: string, authoredName?: string): string {
  const authored = authoredName ?? getSkill(skillId)?.name
  if (getSkill(skillId)) return builtinSkillDisplayName(skillId, authored)
  return authored || skillId
}

function resolveUserSkillRawId(skillId: string): string | null {
  const prefixed = parseUserSkillId(skillId)
  if (prefixed) return prefixed
  return getUserSkillService().getSkill(skillId) ? skillId : null
}

async function unloadUserSkillTool(
  skillId: string,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const rawId = resolveUserSkillRawId(skillId) ?? skillId
  const label = visibleSkillName(rawId, getUserSkillService().getSkill(rawId)?.name)
  const loaded = executor.isUserSkillLoaded?.(rawId) || executor.isUserSkillLoaded?.(toUserSkillId(rawId))

  if (!loaded) {
    const output = t('skill.not_loaded', { id: label })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'skill',
      toolResult: output
    })
    return { success: true, output }
  }

  executor.addStep({
    type: 'tool_call',
    content: t('skill.unloading', { id: label }),
    toolName: 'skill',
    toolArgs: { action: 'unload', skill_id: rawId },
    riskLevel: 'safe'
  })

  executor.markSkillUnloaded?.(toUserSkillId(rawId))
  const output = t('skill.unloaded', { id: label })
  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'skill',
    toolResult: output
  })
  return { success: true, output }
}

/**
 * 加载用户技能工具
 */
export async function loadUserSkillTool(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const skillId = args.skill_id as string
  
  if (!skillId) {
    return { success: false, output: '', error: t('user_skill.id_required') }
  }

  const rawId = parseUserSkillId(skillId) ?? skillId
  const userSkillService = getUserSkillService()
  const skill = userSkillService.getSkill(rawId)

  executor.addStep({
    type: 'tool_call',
    content: t('skill.loading', { id: visibleSkillName(rawId, skill?.name) }),
    toolName: 'skill',
    toolArgs: { action: 'load', skill_id: rawId },
    riskLevel: 'safe'
  })
  
  if (!skill) {
    const errorMsg = t('user_skill.not_found', { id: rawId })
    executor.addStep({
      type: 'tool_result',
      content: errorMsg,
      toolName: 'skill',
      toolResult: errorMsg
    })
    return { success: false, output: '', error: errorMsg }
  }
  
  if (!skill.enabled) {
    const errorMsg = t('user_skill.disabled', { id: rawId })
    executor.addStep({
      type: 'tool_result',
      content: errorMsg,
      toolName: 'skill',
      toolResult: errorMsg
    })
    return { success: false, output: '', error: errorMsg }
  }

  const content = userSkillService.getSkillContent(rawId)
  if (!content) {
    const errorMsg = t('user_skill.content_empty', { id: rawId })
    executor.addStep({
      type: 'tool_result',
      content: errorMsg,
      toolName: 'skill',
      toolResult: errorMsg
    })
    return { success: false, output: '', error: errorMsg }
  }

  const sections: string[] = []
  sections.push(`## ${skill.name}`)
  if (skill.description) sections.push(`\n> ${skill.description}`)

  // 附属文件和运行环境信息（ClawHub 兼容技能包）
  const hasFiles = skill.files && skill.files.length > 0
  const hasEnvRequirements = (skill.requires?.env?.length ?? 0) > 0
  if (hasFiles || skill.requires) {
    sections.push('\n### Skill Bundle Info')
    sections.push(`- **baseDir**: \`${skill.baseDir}\``)
    if (skill.requires?.bins?.length) {
      sections.push(`- **requires**: ${skill.requires.bins.map(b => `\`${b}\``).join(', ')}`)
    }
    if (hasEnvRequirements) {
      // 显示每个 env key 的配置状态
      const envStatuses = await userSkillService.getSkillEnvStatus(rawId)
      const envLines = envStatuses.map(s =>
        `\`${s.name}\` ${s.configured ? '✅已配置' : '❌未配置'}`
      )
      sections.push(`- **env keys**: ${envLines.join(', ')}`)
      const missing = envStatuses.filter(s => !s.configured)
      if (missing.length > 0) {
        sections.push(`\n> ⚠️ 缺少 ${missing.length} 个 key：${missing.map(s => `\`${s.name}\``).join(', ')}。请用 \`skill_set_env("${rawId}", "KEY_NAME")\` 配置，或告诉 Agent key 的值。`)
      } else {
        // 有终端（local/ssh 模式）时，自动把已配置的 key export 进当前 shell session
        const ptyId = executor.getCurrentPtyId?.()
        if (ptyId) {
          // credential 层统一大写存储，按 SKILL.md 声明的原始大小写映射后再 export，
          // 保证技能脚本能用声明的变量名（可能是 api_key 而非 API_KEY）读到
          const declaredEnvs = skill.requires?.env ?? []
          const envMap = await getSkillEnvMap(rawId)
          const envEntries = Object.entries(
            mapSkillEnvToDeclaredCase(envMap, declaredEnvs)
          )
          if (envEntries.length > 0) {
            // 用单引号包裹值，处理特殊字符；export 多个 key 写成一行
            const exportCmd = 'export ' + envEntries
              .map(([k, v]) => `${k}='${v.replace(/'/g, "'\\''")}'`)
              .join(' ')
            executor.terminalService.write(ptyId, exportCmd + '\n')
            executor.addStep({
              type: 'tool_result',
              content: `🔑 已注入 ${envEntries.length} 个环境变量`,
              toolName: 'skill',
              toolResult: `已将 ${envEntries.map(([k]) => `\`${k}\``).join(', ')} export 到当前 shell session`
            })
            sections.push(`\n> 💡 已自动 export ${envEntries.length} 个 key 到当前 shell，直接用 \`execute_command\` 运行脚本即可。`)
          }
        } else {
          // assistant 模式：用 exec + skill_id 注入
          sections.push(`\n> 💡 执行本技能脚本时请用 \`exec(command, skill_id="${rawId}")\` 自动注入 key，勿明文传递。`)
        }
      }
    }
    if (hasFiles) {
      sections.push(`- **files** (${skill.files!.length}): ${skill.files!.join(', ')}`)
    }
  }

  sections.push(`\n${content}`)
  const output = sections.join('\n')
  
  executor.addStep({
    type: 'tool_result',
    content: t('skill.loaded_simple', { name: visibleSkillName(rawId, skill.name) }),
    toolName: 'skill',
    toolResult: output
  })

  executor.markUserSkillLoaded?.(toUserSkillId(rawId))
  
  return { success: true, output }
}

/**
 * 发消息给用户（通过可用渠道：IM、应用内通知等）
 *
 * 桌面通知统一使用 __companion__ agentId：
 * - talk_to_user 可能由任意 Agent（如 __watch__）调用，但用户回复（无论 IM 还是应用内）
 *   始终路由到 companion agent，使用统一 agentId 确保 tab 复用和上下文连贯
 * - 调用方 Agent 的工具执行步骤仍保留在其自身的 tab/上下文中
 */
/** 关切/唤醒的静默结束标记：模型误把它塞进 talk_to_user 时不得投递给用户或联络 */
export function isNoActionSentinel(text: string): boolean {
  const normalized = text
    .trim()
    .replace(/^["'`“”]+|["'`“”]+$/gu, '')
    .trim()
    .replace(/[.。!！\s]+$/u, '')
    .toUpperCase()
  return normalized === 'NO_ACTION'
}

export async function messageUser(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const message = args.message as string
  const title = typeof args.title === 'string' && args.title.trim() ? args.title : undefined

  if (!message || typeof message !== 'string') {
    return { success: false, output: '', error: t('im.tool_message_required') }
  }

  if (isNoActionSentinel(message)) {
    return { success: true, output: t('im.tool_no_action_ignored') }
  }

  const toolArgs: Record<string, unknown> = title ? { message, title } : { message }
  const displayContent = buildTalkToUserDisplayContent(message, title)
  executor.addStep({
    type: 'tool_call',
    content: buildTalkToUserToolCallContent(toolArgs),
    toolName: 'talk_to_user',
    toolArgs,
    riskLevel: 'safe',
  })

  // 关切、唤醒和普通任务的话交给联络来说，由它接着正在聊的内容告诉用户
  if (executor.relayToCompanion) {
    executor.relayToCompanion(message, title)
    executor.addStep({
      type: 'tool_result',
      content: t('companion.message.handed_over_step'),
      toolName: 'talk_to_user',
      toolResult: displayContent,
    })
    return { success: true, output: t('companion.message.handed_over') }
  }

  // 与 AgentService.COMPANION_AGENT_ID 保持一致（不直接 import 以避免循环依赖）
  const companionAgentId = '__companion__'

  // 投递核心走共用管道（与任务事件回流同一通道）：IM + 应用内 + 系统通知 + 持久化。
  // 联络自己调用时标记 fromCompanion——工具卡片已在联络会话中，应用内回投/历史另存
  // 都会变成回声重复（运行结束后又冒出一条相同消息）。
  const { deliveredVia, failedChannels, imError } = await deliverProactiveMessage(message, {
    title,
    historyService: executor.historyService,
    fromCompanion: executor.agentId === companionAgentId,
  })

  // IM 部分失败 / 整体失败的步骤反馈
  const imSucceededPlatform = deliveredVia.find(v => v !== 'app')
  if (imSucceededPlatform && failedChannels.length > 0) {
    const failedNames = failedChannels.map(f => f.platform).join(', ')
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_im_fallback_success', { failed: failedNames, succeeded: imSucceededPlatform }),
      toolName: 'talk_to_user',
      toolResult: failedChannels.map(f => `${f.platform}: ${f.error}`).join('; ')
    })
  } else if (!imSucceededPlatform && imError) {
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_im_delivery_failed', { platform: failedChannels.map(f => f.platform).join(', ') || 'IM', error: imError }),
      toolName: 'talk_to_user',
      toolResult: imError
    })
  }

  if (deliveredVia.length > 0) {
    // 追加语义：不得覆盖任务监督挂起的确认上下文（B1——并发下 SET 会丢 toolCallId）。
    // 联络自己发的消息不暂存——内容已在联络自身会话上下文里，再暂存会在用户回复时重复注入。
    if (executor.agentId !== companionAgentId) {
      appendProactiveContext(companionAgentId, message, title)
    }

    const channels = deliveredVia.join(', ')
    const timeStr = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const truncatedMsg = message.length > 200 ? message.substring(0, 200) + '...' : message
    let output = `<notification_delivered>
<time>${timeStr}</time>
<channels>${channels}</channels>
<content>${truncatedMsg}</content>
</notification_delivered>`
    if (failedChannels.length > 0) {
      const failedInfo = failedChannels.map(f => `${f.platform}: ${f.error}`).join('; ')
      output += `\n<im_delivery_failed>${failedInfo}</im_delivery_failed>`
    }
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_notification_sent_step', { platform: channels }),
      toolName: 'talk_to_user',
      toolResult: displayContent,
    })
    // 闲着时收到任务回执另起的那一轮：送到用户手里的这句记成对他说的话，界面照主动消息画
    if (executor.inReceiptTurn) {
      executor.addStep({ type: 'proactive_notice', content: displayContent })
    }
    return { success: true, output }
  } else {
    const failedInfo = failedChannels.length > 0
      ? failedChannels.map(f => `${f.platform}: ${f.error}`).join('; ')
      : ''
    const error = failedInfo || t('im.tool_no_contact')
    executor.addStep({
      type: 'tool_result',
      content: t('im.tool_notification_failed', { error }),
      toolName: 'talk_to_user',
      toolResult: error
    })
    return { success: false, output: '', error }
  }
}


/**
 * 执行技能工具
 */
export async function executeSkillTool(
  toolName: string,
  ptyId: string | undefined,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const id = ptyId ?? ''

  if (toolName.startsWith('excel_')) {
    return executeExcelTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('email_')) {
    return executeEmailTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('browser_')) {
    return executeBrowserTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('word_')) {
    return executeWordTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName === OFFICECLI_RUN_TOOL_NAME) {
    return executeOfficeCliRunTool(id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('ppt_')) {
    return executePptTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('todo_')) {
    return executeTodoTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('contact_')) {
    return executeContactTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('calendar_')) {
    return executeCalendarTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('watch_')) {
    return executeWatchTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('config_') || toolName === 'im_connect') {
    return executeConfigTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('skill_')) {
    return executeSkillCreatorTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('personality_') || toolName === 'soul_craft') {
    return executePersonalityTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('pdf_')) {
    return executePdfTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName === 'generate_chart' || toolName === 'render_echarts_option' || toolName === 'inspect_chart_file') {
    return executeChartTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('feishu_')) {
    return executeFeishuTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('wecom_')) {
    return executeWeComTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('dingtalk_')) {
    return executeDingTalkTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('code_')) {
    return executeCodingTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('archive_')) {
    return executeArchiveTool(toolName, id, args, toolCallId, config, executor)
  }

  if (toolName.startsWith('cua_')) {
    return executeCuaTool(toolName, id, args, toolCallId, config, executor)
  }

  return { success: false, output: '', error: t('error.unknown_tool', { name: toolName }) }
}
