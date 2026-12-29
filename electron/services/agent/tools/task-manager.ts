/**
 * manage_tasks 工具的执行器：联络 Agent 的任务管理。
 *
 * 工具定义由联络工作台贡献（@sailfish/workbench-companion/agent-tools），
 * 仅 __companion__ 注册（见 sailfish.getAvailableTools）；本文件只含执行逻辑。
 * 信任模型（转述制）：confirm 只把用户的决定传达给任务 Agent。
 */
import { t, type TranslationKey } from '../i18n'
import { createLogger } from '../../../utils/logger'
import type { ToolExecutorConfig, ToolResult } from './types'
import type {
  InspectTaskOptions,
  SupervisedTaskArtifact,
  SupervisedTaskInfo,
  TaskSupervisor,
} from '../task-supervisor'
import { TaskWatch, taskWatchKey } from './task-watch'

const log = createLogger('tools/task-manager')

/** 协议里的动作名 → 给用户看的说法。未知动作仍显示原词，便于对照报错。 */
const ACTION_LABEL: Record<string, TranslationKey> = {
  list: 'taskmgr.action.list',
  inspect: 'taskmgr.action.inspect',
  create: 'taskmgr.action.create',
  instruct: 'taskmgr.action.instruct',
  confirm: 'taskmgr.action.confirm',
  stop: 'taskmgr.action.stop',
  delete: 'taskmgr.action.delete',
}

function actionLabel(action: string): string {
  const key = ACTION_LABEL[action]
  return key ? t(key) : action
}

/** 解析并校验可选的 attachments 参数（本地文件路径字符串数组） */
function parseAttachmentsArg(raw: unknown): { paths?: string[] } | { error: string } {
  if (raw === undefined) return {}
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !item.trim())) {
    return { error: t('taskmgr.invalid_attachments') }
  }
  const paths = (raw as string[]).map(item => item.trim())
  return paths.length > 0 ? { paths } : {}
}

export async function manageTasks(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const supervisor = executor.taskSupervisor
  if (!supervisor) {
    return { success: false, output: '', error: t('taskmgr.not_available') }
  }

  const action = typeof args.action === 'string' ? args.action : ''
  const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
  const toolCallId = typeof args.tool_call_id === 'string' ? args.tool_call_id.trim() : ''
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
  const fullAuto = args.full_auto === true

  executor.addStep({
    type: 'tool_call',
    content: `${t('taskmgr.step')}：${actionLabel(action)}${title ? `「${title}」` : ''}`,
    toolName: 'manage_tasks',
    toolArgs: { ...args },
    riskLevel: 'safe',
  })

  const finish = (result: ToolResult, stepContent: string): ToolResult => {
    executor.addStep({
      type: 'tool_result',
      content: stepContent,
      toolName: 'manage_tasks',
      toolResult: result.success ? result.output : result.error,
    })
    return result
  }

  try {
    switch (action) {
      case 'list':
        return finish(await doList(supervisor, args), t('taskmgr.action.list'))

      case 'inspect':
        return finish(doInspect(supervisor, taskId, args), t('taskmgr.action.inspect'))

      case 'create': {
        if (!title) return finish(fail(t('taskmgr.missing_param', { param: 'title' })), t('taskmgr.action.create'))
        if (!brief) return finish(fail(t('taskmgr.missing_param', { param: 'brief' })), t('taskmgr.action.create'))
        const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : ''
        const parsedAttachments = parseAttachmentsArg(args.attachments)
        if ('error' in parsedAttachments) {
          return finish(fail(parsedAttachments.error), t('taskmgr.action.create'))
        }
        const created = await supervisor.createTask({
          title,
          brief,
          fullAuto,
          ...(cwd ? { cwd } : {}),
          ...(parsedAttachments.paths ? { attachments: parsedAttachments.paths } : {}),
        })
        const agentKey = created.agentKey
        log.info(`联络创建任务: 「${title}」(${agentKey}, fullAuto=${created.fullAuto}${created.cwd ? `, cwd=${created.cwd}` : ''})`)
        const mode = t(created.fullAuto ? 'taskmgr.mode_free' : 'taskmgr.mode_relaxed')
        const awaiting = awaitReceipt(supervisor, executor, agentKey, title)
        return finish(
          ok(`${t('taskmgr.created', { title, taskId: agentKey, mode })}${receiptTail(awaiting)}`),
          t('taskmgr.action.create')
        )
      }

      case 'confirm': {
        if (!taskId) return finish(fail(t('taskmgr.missing_param', { param: 'task_id' })), t('taskmgr.action.confirm'))
        if (!toolCallId) return finish(fail(t('taskmgr.missing_param', { param: 'tool_call_id' })), t('taskmgr.action.confirm'))
        if (typeof args.approve !== 'boolean') return finish(fail(t('taskmgr.missing_param', { param: 'approve' })), t('taskmgr.action.confirm'))
        const result = supervisor.confirmTask(taskId, toolCallId, args.approve)
        if (!result.ok) {
          const msg = result.reason === 'task_not_found'
            ? t('taskmgr.task_not_found', { taskId })
            : result.reason === 'settled'
              ? t('taskmgr.settled', { title: result.title ?? taskId })
              : t('taskmgr.confirm_stale')
          return finish(fail(msg), t('taskmgr.action.confirm'))
        }
        const decision = t(args.approve ? 'taskmgr.approve' : 'taskmgr.reject')
        log.info(`联络传达确认决定: task=${taskId}, toolCallId=${toolCallId}, approved=${args.approve}`)
        return finish(
          ok(t('taskmgr.confirm_done', { decision, title: result.title ?? taskId })),
          t('taskmgr.action.confirm')
        )
      }

      case 'delete': {
        if (!taskId) return finish(fail(t('taskmgr.missing_param', { param: 'task_id' })), t('taskmgr.action.delete'))
        const result = supervisor.deleteTask(taskId)
        if (!result.ok) {
          const msg = result.reason === 'not_owned'
            ? t('taskmgr.not_owned', { title: result.title ?? taskId })
            : t('taskmgr.task_not_found', { taskId })
          return finish(fail(msg), t('taskmgr.action.delete'))
        }
        return finish(ok(t('taskmgr.deleted', { title: result.title ?? taskId })), t('taskmgr.action.delete'))
      }

      case 'stop': {
        if (!taskId) return finish(fail(t('taskmgr.missing_param', { param: 'task_id' })), t('taskmgr.action.stop'))
        const result = supervisor.stopTask(taskId)
        if (!result.ok) {
          const msg = result.reason === 'task_not_found'
            ? t('taskmgr.task_not_found', { taskId })
            : result.reason === 'settled'
              ? t('taskmgr.settled', { title: result.title ?? taskId })
              : t('taskmgr.not_running', { title: result.title ?? taskId })
          return finish(fail(msg), t('taskmgr.action.stop'))
        }
        log.info(`联络停止任务: ${taskId}`)
        return finish(ok(t('taskmgr.stopped', { title: result.title ?? taskId })), t('taskmgr.action.stop'))
      }

      case 'instruct': {
        const message = typeof args.message === 'string' ? args.message.trim() : ''
        if (!taskId) return finish(fail(t('taskmgr.missing_param', { param: 'task_id' })), t('taskmgr.action.instruct'))
        if (!message) return finish(fail(t('taskmgr.missing_param', { param: 'message' })), t('taskmgr.action.instruct'))
        const parsedAttachments = parseAttachmentsArg(args.attachments)
        if ('error' in parsedAttachments) {
          return finish(fail(parsedAttachments.error), t('taskmgr.action.instruct'))
        }
        const result = parsedAttachments.paths
          ? await supervisor.instructTask(taskId, message, { attachments: parsedAttachments.paths })
          : await supervisor.instructTask(taskId, message)
        if (!result.ok) {
          const msg = result.reason === 'terminal_closed'
            ? t('taskmgr.terminal_closed', { title: result.title ?? taskId })
            : t('taskmgr.task_not_found', { taskId })
          return finish(fail(msg), t('taskmgr.action.instruct'))
        }
        log.info(`联络再交代: task=${taskId}, delivered=${result.delivered}`)
        const key = result.delivered === 'now' ? 'taskmgr.instruct_now' : 'taskmgr.instruct_next'
        const owed = supervisor.isOwed(taskId)
        const awaiting = owed && awaitReceipt(supervisor, executor, taskId, result.title ?? taskId)
        return finish(
          ok(`${t(key, { title: result.title ?? taskId })}${owed ? receiptTail(awaiting) : ''}`),
          t('taskmgr.action.instruct')
        )
      }

      default:
        return finish(fail(t('taskmgr.unknown_action', { action: action || '(empty)' })), t('taskmgr.step'))
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.error('manage_tasks 执行失败:', err)
    return finish(fail(msg), t('taskmgr.step'))
  }
}

/**
 * 联络开头的任务还欠回执：登记后这一轮闲下来不收工，等它交回来。
 * 对同一场任务再交代，沿用原来那一份。返回这一轮是否真的会等。
 */
function awaitReceipt(
  supervisor: TaskSupervisor,
  executor: ToolExecutorConfig,
  agentKey: string,
  title: string
): boolean {
  if (!executor.trackBackgroundWatch || !supervisor.isOwed(agentKey)) return false
  const existing = executor.findBackgroundWatch?.(taskWatchKey(agentKey))
  if (existing instanceof TaskWatch) {
    existing.rebind(executor)
  } else {
    executor.trackBackgroundWatch(new TaskWatch(supervisor, agentKey, title, executor))
  }
  return true
}

/** 告诉联络这一轮等不等它的回执（决定了回执是在这一轮里读到，还是另起一轮叫醒） */
function receiptTail(awaiting: boolean): string {
  return t(awaiting ? 'taskmgr.await_hold' : 'taskmgr.await_none')
}

function ok(output: string): ToolResult {
  return { success: true, output }
}

function fail(error: string): ToolResult {
  return { success: false, output: '', error }
}

function statusLabel(info: SupervisedTaskInfo): string {
  if (info.pendingConfirmation) return t('taskmgr.status_pending')
  if (info.isRunning) return t('taskmgr.status_running')
  if (info.settled === 'failed') return t('taskmgr.status_failed')
  if (info.settled === 'aborted') {
    return info.abortSource === 'user'
      ? t('taskmgr.status_aborted_by_user')
      : t('taskmgr.status_aborted')
  }
  if (info.settled === 'completed') return t('taskmgr.status_completed')
  return t('taskmgr.status_idle')
}

function formatTaskLine(index: number, info: SupervisedTaskInfo): string {
  const parts = [
    `${index}. 「${info.title}」`,
    t('taskmgr.line_status', { status: statusLabel(info) }),
  ]
  if (info.pendingConfirmation) {
    parts.push(t('taskmgr.line_pending', {
      tool: info.pendingConfirmation.displayName || info.pendingConfirmation.toolName,
      risk: info.pendingConfirmation.riskLevel,
      toolCallId: info.pendingConfirmation.toolCallId,
      args: info.pendingConfirmation.argsPreview || '-',
    }))
  } else if (info.isRunning && info.currentToolName) {
    parts.push(t('taskmgr.line_running', { tool: info.currentToolName }))
  }
  parts.push(`task_id=${info.agentKey}`)
  return parts.join('｜')
}

function formatArtifactLine(art: SupervisedTaskArtifact): string {
  const loc = art.filePath || art.url
  return loc ? `- ${art.title}（${loc}）` : `- ${art.title}`
}

async function doList(supervisor: TaskSupervisor, args: Record<string, unknown>): Promise<ToolResult> {
  const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '') || undefined
  const askedPage = Number(args.page)
  const query = {
    page: Number.isFinite(askedPage) ? askedPage : undefined,
    keyword: text('query'),
    startDate: text('start_date'),
    endDate: text('end_date'),
  }
  const filtering = !!(query.keyword || query.startDate || query.endDate)
  const { tasks, total, page, pageCount, pageSize } = await supervisor.listTasks(query)
  if (total === 0) return ok(t(filtering ? 'taskmgr.list_no_match' : 'taskmgr.list_empty'))
  if (tasks.length === 0) return ok(t('taskmgr.list_page_out', { page, pageCount, total }))
  const lines = tasks.map((task, i) => formatTaskLine((page - 1) * pageSize + i + 1, task))
  const out = [t('taskmgr.list_header', { page, pageCount, total }), ...lines]
  if (page < pageCount) out.push(t('taskmgr.list_next', { next: page + 1 }))
  return ok(out.join('\n'))
}

function doInspect(supervisor: TaskSupervisor, taskId: string, args: Record<string, unknown>): ToolResult {
  if (!taskId) return fail(t('taskmgr.missing_param', { param: 'task_id' }))
  const includeResult = args.include_result === true
  const rawOffset = Number(args.result_offset)
  const rawLimit = Number(args.result_limit)
  const inspectOpts: InspectTaskOptions | undefined = includeResult
    ? {
        includeResult: true,
        ...(Number.isFinite(rawOffset) ? { resultOffset: rawOffset } : {}),
        ...(Number.isFinite(rawLimit) ? { resultLimit: rawLimit } : {}),
      }
    : undefined

  const detail = inspectOpts
    ? supervisor.inspectTask(taskId, inspectOpts)
    : supervisor.inspectTask(taskId)
  if (!detail) return fail(t('taskmgr.task_not_found', { taskId }))

  const lines = [
    t('taskmgr.inspect_header', { title: detail.title, taskId: detail.agentKey }),
    t('taskmgr.inspect_meta', {
      terminalType: detail.terminalType,
      status: statusLabel(detail),
      steps: detail.stepCount,
    }),
  ]
  if (detail.pendingConfirmation) {
    lines.push(t('taskmgr.inspect_pending', {
      tool: detail.pendingConfirmation.displayName || detail.pendingConfirmation.toolName,
      risk: detail.pendingConfirmation.riskLevel,
      toolCallId: detail.pendingConfirmation.toolCallId,
      args: detail.pendingConfirmation.argsPreview || '-',
    }))
  }
  if (detail.artifacts && detail.artifacts.length > 0) {
    const total = detail.artifactTotal ?? detail.artifacts.length
    lines.push(t('taskmgr.inspect_artifacts', { total }))
    for (const art of detail.artifacts) {
      lines.push(formatArtifactLine(art))
    }
    if (total > detail.artifacts.length) {
      lines.push(t('taskmgr.inspect_artifacts_more', { rest: total - detail.artifacts.length }))
    }
  }
  lines.push(t('taskmgr.inspect_recent', { count: detail.recentSteps.length }))
  lines.push(...detail.recentSteps)

  if (detail.result) {
    const res = detail.result
    if (res.totalChars === 0) {
      lines.push(t('taskmgr.inspect_result_empty'))
    } else {
      const start = res.length > 0 ? res.offset + 1 : res.offset
      const end = res.offset + res.length
      lines.push(t('taskmgr.inspect_result_header', { start, end, total: res.totalChars }))
      if (res.filePath) {
        lines.push(t('taskmgr.inspect_result_file', { path: res.filePath }))
      }
      lines.push(res.content)
      lines.push(
        res.hasMore && res.nextOffset !== undefined
          ? t('taskmgr.inspect_result_next', { nextOffset: res.nextOffset })
          : t('taskmgr.inspect_result_eof')
      )
    }
  }

  return ok(lines.join('\n'))
}
