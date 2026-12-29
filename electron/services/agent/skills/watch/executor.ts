/**
 * 关切技能执行器
 * 实现 Agent 对关切的完整 CRUD + 触发 + 历史查询
 */
import { clampWatchRunLimitSec, WATCH_RUN_LIMIT_DEFAULT_SEC, WATCH_RUN_LIMIT_MIN_SEC, WATCH_RUN_LIMIT_MAX_SEC } from '@sailfish/shared-types'
import { WatchState } from '../../../watch/state'
import { getWatchService } from '../../../watch/watch.service'
import type { WatchTrigger, WatchOutput, WatchDefinition, CreateWatchParams } from '../../../watch/types'
import type { ToolResult, ToolExecutorConfig, AgentConfig } from '../../tools/types'

export async function executeWatchTool(
  toolName: string,
  _ptyId: string,
  args: Record<string, unknown>,
  _toolCallId: string,
  _config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  switch (toolName) {
    case 'watch_list':
      return listWatches(args)
    case 'watch_create':
      return createWatch(args, executor)
    case 'watch_update':
      return updateWatch(args, executor)
    case 'watch_delete':
      return deleteWatch(args)
    case 'watch_toggle':
      return toggleWatch(args)
    case 'watch_trigger':
      return triggerWatch(args, executor)
    case 'watch_history':
      return getHistory(args)
    case 'watch_state_update':
      return updateWatchState(args)
    default:
      return { success: false, output: '', error: `未知的关切工具: ${toolName}` }
  }
}

async function listWatches(args: Record<string, unknown>): Promise<ToolResult> {
  const includeDisabled = args.include_disabled as boolean ?? true

  try {
    const service = getWatchService()
    let watches = service.getAll()

    if (!includeDisabled) {
      watches = watches.filter(w => w.enabled)
    }

    if (watches.length === 0) {
      return { success: true, output: '暂无关切。可通过对话让我帮你创建。' }
    }

    const list = watches.map(w => {
      const status = w.enabled ? '✓ 启用' : '○ 禁用'
      const triggers = w.triggers.map(t => formatTriggerBrief(t)).join(', ')
      const nextRun = w.nextRun ? new Date(w.nextRun).toLocaleString('zh-CN') : '—'
      const lastStatus = w.lastRun ? `${w.lastRun.status}` : '未执行'

      return `- **${w.name}** [${status}]
  ID: ${w.id}
  触发: ${triggers}
  单次最长: ${runLimitMinutes(w)} 分钟
  上次: ${lastStatus} | 下次: ${nextRun}
  指令: ${w.prompt.substring(0, 60)}${w.prompt.length > 60 ? '...' : ''}`
    }).join('\n\n')

    return { success: true, output: `共 ${watches.length} 个关切：\n\n${list}` }
  } catch (error) {
    return { success: false, output: '', error: `获取关切列表失败: ${errMsg(error)}` }
  }
}

function ensureTriggersAllowed(triggers: WatchTrigger[], executor: ToolExecutorConfig): ToolResult | null {
  const canRunCommands = !executor.isToolAllowed
    || executor.isToolAllowed('exec')
    || executor.isToolAllowed('execute_command')
  if (!canRunCommands && triggers.some(t => t.type === 'command_probe')) {
    return {
      success: false,
      output: '',
      error: '当前对话不提供命令执行能力，不能创建或修改 command_probe 触发器；如需定时执行命令探针，请交给独立任务处理，或改用 cron / interval / email / calendar / http_probe 等触发方式。',
    }
  }
  return null
}

async function createWatch(args: Record<string, unknown>, executor: ToolExecutorConfig): Promise<ToolResult> {
  const name = args.name as string
  const prompt = args.prompt as string
  const rawTriggers = args.triggers as Array<Record<string, unknown>> | undefined

  if (!name?.trim()) return { success: false, output: '', error: '名称不能为空' }
  if (!prompt?.trim()) return { success: false, output: '', error: '执行指令不能为空' }
  if (!rawTriggers?.length) return { success: false, output: '', error: '至少需要一个触发方式' }

  try {
    const triggers = rawTriggers.map(parseTrigger)
    const blocked = ensureTriggersAllowed(triggers, executor)
    if (blocked) return blocked
    const output = parseOutput(args.output as string | undefined)

    const params: CreateWatchParams = {
      name: name.trim(),
      prompt: prompt.trim(),
      triggers,
      description: (args.description as string)?.trim(),
      skills: args.skills as string[] | undefined,
      execution: { type: 'local', timeout: parseTimeoutMinutes(args.timeout_minutes) },
      output,
      priority: (args.priority as CreateWatchParams['priority']) || 'normal',
      enabled: args.enabled as boolean ?? true,
    }

    const service = getWatchService()
    const watch = service.create(params)

    const nextRun = watch.nextRun ? new Date(watch.nextRun).toLocaleString('zh-CN') : '—'
    const triggerDesc = watch.triggers.map(t => formatTriggerBrief(t)).join(', ')

    return {
      success: true,
      output: `✅ 关切创建成功\n名称：${watch.name}\nID：${watch.id}\n触发：${triggerDesc}\n单次最长：${runLimitMinutes(watch)} 分钟\n下次执行：${nextRun}`
    }
  } catch (error) {
    return { success: false, output: '', error: `创建关切失败: ${errMsg(error)}` }
  }
}

async function updateWatch(args: Record<string, unknown>, executor: ToolExecutorConfig): Promise<ToolResult> {
  const watchId = args.watch_id as string
  if (!watchId?.trim()) return { success: false, output: '', error: '关切 ID 不能为空' }

  try {
    const service = getWatchService()
    const existing = service.get(watchId)
    if (!existing) return { success: false, output: '', error: `关切不存在: ${watchId}` }

    const updates: Partial<CreateWatchParams> = {}
    if (args.name) updates.name = (args.name as string).trim()
    if (args.prompt) updates.prompt = (args.prompt as string).trim()
    if (args.triggers) {
      const triggers = (args.triggers as Array<Record<string, unknown>>).map(parseTrigger)
      const blocked = ensureTriggersAllowed(triggers, executor)
      if (blocked) return blocked
      updates.triggers = triggers
    }
    if (args.output) updates.output = parseOutput(args.output as string)
    if (args.priority) updates.priority = args.priority as CreateWatchParams['priority']
    if (args.enabled !== undefined) updates.enabled = args.enabled as boolean

    if (args.timeout_minutes !== undefined) {
      updates.execution = { ...existing.execution, timeout: parseTimeoutMinutes(args.timeout_minutes) }
    }

    const watch = service.update(watchId, updates)
    if (!watch) return { success: false, output: '', error: '更新失败' }

    return { success: true, output: `✅ 关切 "${watch.name}" 已更新\n单次最长：${runLimitMinutes(watch)} 分钟（从下一次运行生效）` }
  } catch (error) {
    return { success: false, output: '', error: `更新关切失败: ${errMsg(error)}` }
  }
}

async function deleteWatch(args: Record<string, unknown>): Promise<ToolResult> {
  const watchId = args.watch_id as string
  if (!watchId?.trim()) return { success: false, output: '', error: '关切 ID 不能为空' }

  try {
    const service = getWatchService()
    const watch = service.get(watchId)
    if (!watch) return { success: false, output: '', error: `关切不存在: ${watchId}` }

    const name = watch.name
    const ok = service.delete(watchId)
    return ok
      ? { success: true, output: `✅ 已删除关切：${name}` }
      : { success: false, output: '', error: '删除失败' }
  } catch (error) {
    return { success: false, output: '', error: `删除关切失败: ${errMsg(error)}` }
  }
}

async function toggleWatch(args: Record<string, unknown>): Promise<ToolResult> {
  const watchId = args.watch_id as string
  if (!watchId?.trim()) return { success: false, output: '', error: '关切 ID 不能为空' }

  try {
    const service = getWatchService()
    const watch = service.toggle(watchId)
    if (!watch) return { success: false, output: '', error: `关切不存在: ${watchId}` }

    const status = watch.enabled ? '启用' : '禁用'
    return { success: true, output: `✅ 关切 "${watch.name}" 已${status}` }
  } catch (error) {
    return { success: false, output: '', error: `切换关切状态失败: ${errMsg(error)}` }
  }
}

async function triggerWatch(args: Record<string, unknown>, executor: ToolExecutorConfig): Promise<ToolResult> {
  const watchId = args.watch_id as string
  if (!watchId?.trim()) return { success: false, output: '', error: '关切 ID 不能为空' }

  try {
    const service = getWatchService()
    const watch = service.get(watchId)
    if (!watch) return { success: false, output: '', error: `关切不存在: ${watchId}` }

    const step = executor.addStep({
      type: 'tool_call',
      content: `正在触发关切: ${watch.name}...`,
      toolName: 'watch_trigger',
      toolArgs: { watch_id: watchId },
      riskLevel: 'safe'
    })

    const result = await service.triggerWatch(watchId)

    executor.updateStep(step.id, {
      content: result.success
        ? `关切执行完成: ${watch.name}\n耗时: ${Math.round(result.duration / 1000)}s`
        : `关切执行失败: ${watch.name}\n错误: ${result.error}`
    })

    return result.success
      ? { success: true, output: `✅ 关切 "${watch.name}" 执行完成，耗时 ${Math.round(result.duration / 1000)} 秒${result.output ? `\n\n输出:\n${result.output}` : ''}` }
      : { success: false, output: result.output || '', error: result.error }
  } catch (error) {
    return { success: false, output: '', error: `触发关切失败: ${errMsg(error)}` }
  }
}

async function getHistory(args: Record<string, unknown>): Promise<ToolResult> {
  const watchId = args.watch_id as string | undefined
  const limit = args.limit as number ?? 10

  try {
    const service = getWatchService()
    const history = service.getHistory(watchId, limit)

    if (history.length === 0) {
      return { success: true, output: watchId ? `关切 ${watchId} 暂无执行记录` : '暂无执行记录' }
    }

    const statusIcons: Record<string, string> = {
      completed: '✓', failed: '✗', skipped: '⊘', timeout: '⏱', cancelled: '⊘', running: '●'
    }

    const list = history.map(r => {
      const icon = statusIcons[r.status] || '?'
      const time = new Date(r.at).toLocaleString('zh-CN')
      const dur = r.duration < 1000 ? `${r.duration}ms` : `${(r.duration / 1000).toFixed(1)}s`
      const extra = r.error ? `\n  错误: ${r.error}` : r.skipReason ? `\n  跳过: ${r.skipReason}` : ''
      return `${icon} **${r.watchName}** - ${time}\n  耗时: ${dur}${extra}`
    }).join('\n\n')

    return { success: true, output: `最近 ${history.length} 条执行记录:\n\n${list}` }
  } catch (error) {
    return { success: false, output: '', error: `获取历史记录失败: ${errMsg(error)}` }
  }
}

async function updateWatchState(args: Record<string, unknown>): Promise<ToolResult> {
  const watchId = args.watch_id as string | undefined
  const watchState = args.watch_state as Record<string, unknown> | undefined

  if (!watchId?.trim()) {
    return { success: false, output: '', error: '需要提供 watch_id' }
  }
  if (!watchState) {
    return { success: false, output: '', error: '需要提供 watch_state' }
  }

  try {
    const service = getWatchService()
    const watch = service.get(watchId)
    if (!watch) return { success: false, output: '', error: `关切不存在: ${watchId}` }
    const merged = WatchState.merge(watch.state, watchState)
    service.updateWatchState(watchId, merged)

    return { success: true, output: `✅ 状态已更新: watch_state(${Object.keys(watchState).join(', ')})` }
  } catch (error) {
    return { success: false, output: '', error: `状态更新失败: ${errMsg(error)}` }
  }
}

// ==================== 辅助函数 ====================

function parseTimeoutMinutes(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const min = WATCH_RUN_LIMIT_MIN_SEC / 60
  const max = WATCH_RUN_LIMIT_MAX_SEC / 60
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`timeout_minutes 必须是 ${min}–${max} 的整数（分钟）`)
  }
  return value * 60
}

function runLimitMinutes(watch: WatchDefinition): number {
  return clampWatchRunLimitSec(watch.execution.timeout ?? WATCH_RUN_LIMIT_DEFAULT_SEC) / 60
}

function parseTrigger(raw: Record<string, unknown>): WatchTrigger {
  const type = raw.type as string
  switch (type) {
    case 'cron': {
      const expression = raw.expression as string
      if (!expression?.trim()) throw new Error('cron 触发器需要 expression 字段')
      return { type: 'cron', expression }
    }
    case 'interval': {
      const seconds = Number(raw.seconds)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('interval 触发器需要有效的正数 seconds')
      return { type: 'interval', seconds }
    }
    case 'heartbeat':
      return { type: 'heartbeat' }
    case 'manual':
      return { type: 'manual' }
    case 'webhook':
      return { type: 'webhook', token: '' }
    case 'file_change': {
      const paths = raw.paths as string[] | undefined
      if (!paths?.length) throw new Error('file_change 触发器需要 paths 字段')
      return {
        type: 'file_change',
        paths,
        pattern: raw.pattern as string | undefined,
        events: raw.events as Array<'add' | 'change' | 'unlink'> | undefined
      }
    }
    case 'calendar':
      return { type: 'calendar', beforeMinutes: Number(raw.before_minutes) || 15 }
    case 'email': {
      const filter: { from?: string; subject?: string; unseen: boolean } = { unseen: true }
      if (typeof raw.filter_from === 'string' && raw.filter_from.trim()) filter.from = raw.filter_from.trim()
      if (typeof raw.filter_subject === 'string' && raw.filter_subject.trim()) filter.subject = raw.filter_subject.trim()
      return { type: 'email', filter }
    }
    case 'command_probe': {
      const command = raw.command as string
      if (!command?.trim()) throw new Error('command_probe 需要 command 字段')
      const interval = Number(raw.probe_interval || raw.interval)
      if (!Number.isFinite(interval) || interval < 10) throw new Error('command_probe 需要 probe_interval >= 10')
      const triggerOn = (raw.trigger_on || raw.triggerOn) as string
      if (!['output_changed', 'regex_match', 'exit_code_nonzero'].includes(triggerOn)) {
        throw new Error('command_probe 的 trigger_on 必须是 output_changed / regex_match / exit_code_nonzero')
      }
      return {
        type: 'command_probe',
        command: command.trim(),
        shell: raw.shell as string | undefined,
        interval,
        triggerOn: triggerOn as 'output_changed' | 'regex_match' | 'exit_code_nonzero',
        pattern: raw.pattern as string | undefined,
        workingDirectory: (raw.working_directory || raw.workingDirectory) as string | undefined,
      }
    }
    case 'http_probe': {
      const url = raw.url as string
      if (!url?.trim()) throw new Error('http_probe 需要 url 字段')
      const interval = Number(raw.probe_interval || raw.interval)
      if (!Number.isFinite(interval) || interval < 10) throw new Error('http_probe 需要 probe_interval >= 10')
      const triggerOn = (raw.trigger_on || raw.triggerOn) as string
      if (!['status_changed', 'status_error', 'body_changed', 'regex_match'].includes(triggerOn)) {
        throw new Error('http_probe 的 trigger_on 必须是 status_changed / status_error / body_changed / regex_match')
      }
      return {
        type: 'http_probe',
        url: url.trim(),
        method: raw.method as string | undefined,
        headers: raw.headers as Record<string, string> | undefined,
        body: raw.body as string | undefined,
        interval,
        triggerOn: triggerOn as 'status_changed' | 'status_error' | 'body_changed' | 'regex_match',
        pattern: raw.pattern as string | undefined,
        timeout: raw.timeout ? Number(raw.timeout) : undefined,
      }
    }
    default:
      throw new Error(`不支持的触发类型: ${type}`)
  }
}

function parseOutput(raw: string | undefined): WatchOutput {
  const validTypes = ['desktop', 'im', 'notification', 'log', 'silent'] as const
  const type = (typeof raw === 'string' && validTypes.includes(raw as typeof validTypes[number]))
    ? raw as WatchOutput['type']
    : 'desktop'
  return { type }
}

function formatTriggerBrief(t: WatchTrigger): string {
  switch (t.type) {
    case 'cron': return `定时(${t.expression})`
    case 'interval': {
      if (t.seconds >= 3600) return `每${Math.round(t.seconds / 3600)}小时`
      if (t.seconds >= 60) return `每${Math.round(t.seconds / 60)}分钟`
      return `每${t.seconds}秒`
    }
    case 'heartbeat': return '心跳'
    case 'manual': return '手动'
    case 'webhook': return 'Webhook'
    case 'file_change': return `文件变化(${t.paths.length}个路径)`
    case 'calendar': return `日历(提前${t.beforeMinutes}分钟)`
    case 'email': return '邮件'
    case 'command_probe': {
      const cmd = t.command.length > 30 ? t.command.substring(0, 27) + '...' : t.command
      return `命令探针(${cmd}, 每${formatInterval(t.interval)})`
    }
    case 'http_probe': {
      const host = (() => { try { return new URL(t.url).host } catch { return t.url } })()
      return `HTTP探针(${host}, 每${formatInterval(t.interval)})`
    }
    default: return (t as WatchTrigger).type
  }
}

function formatInterval(seconds: number): string {
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}小时`
  if (seconds >= 60) return `${Math.round(seconds / 60)}分钟`
  return `${seconds}秒`
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 将关切列表格式化为供系统提示词注入的摘要（供 Agent 知晓已有关切，避免重复创建）
 */
export function formatWatchListForPrompt(watches: WatchDefinition[]): string {
  if (watches.length === 0) return ''
  const enabled = watches.filter(w => w.enabled)
  const disabled = watches.filter(w => !w.enabled)
  const parts: string[] = []
  if (enabled.length > 0) {
    parts.push(enabled.map(w => `\`${w.id}\`(${w.name})`).join('、'))
  }
  if (disabled.length > 0) {
    parts.push('已禁用: ' + disabled.map(w => `\`${w.id}\`(${w.name})`).join('、'))
  }
  return parts.join('\n')
}
