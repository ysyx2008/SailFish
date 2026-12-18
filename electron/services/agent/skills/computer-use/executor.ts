/**
 * 操作电脑（Computer Use）技能 — 工具执行器
 */
import type { AgentConfig } from '../../types'
import type { ToolExecutorConfig, ToolResult } from '../../tools/types'
import { riskNeedsConfirm } from '../../command-audit'
import {
  cuaMcpClient,
  resolveInstalledBinaryPath,
  checkCuaPermissions,
  getCuaWorkMode,
  type CuaClientLike,
} from '../../../cua'
import { getConfigService } from '../../../config.service'
import type { CuaPermissionsStatus, CuaWorkMode } from '@shared/types/cua'

export interface CuaExecutorDeps {
  client: CuaClientLike
  resolveBinaryPath: () => string | null
  checkPermissions: () => CuaPermissionsStatus
  getWorkMode?: () => CuaWorkMode
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const DEFAULT_FOLLOW_UP_SETTLE_MS = 300
const MAX_FOLLOW_UP_SETTLE_MS = 3_000
const DEFAULT_FOLLOW_UP_IMAGE_DIM = 1024
const FOLLOW_UP_SCREENSHOT_TIMEOUT_MS = 8_000

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const defaultDeps: CuaExecutorDeps = {
  client: cuaMcpClient,
  resolveBinaryPath: () => resolveInstalledBinaryPath(),
  checkPermissions: () => checkCuaPermissions(),
  getWorkMode: () => getCuaWorkMode(getConfigService()),
  sleep: defaultSleep,
}

const READ_ONLY_TOOLS = new Set([
  'cua_list_windows',
  'cua_window_state',
  'cua_desktop_state',
  'cua_zoom',
])

function isReadOnly(toolName: string, args: Record<string, unknown>): boolean {
  if (READ_ONLY_TOOLS.has(toolName)) return true
  if (toolName === 'cua_clipboard' && args.action === 'read') return true
  if (toolName === 'cua_window_action' && args.action === 'verify_state') return true
  return false
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

const FOLLOW_UP_OPTION_KEYS = new Set([
  'return_screenshot',
  'settle_ms',
  'include_accessibility_tree',
  'max_image_dimension',
])

function stripFollowUpOptions(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && !FOLLOW_UP_OPTION_KEYS.has(k)) {
      out[k] = v
    }
  }
  return out
}

const FOLLOW_UP_ELIGIBLE_TOOLS = new Set([
  'cua_click',
  'cua_type_text',
  'cua_set_value',
  'cua_press_key',
  'cua_scroll',
  'cua_drag',
])

function shouldCaptureFollowUp(toolName: string, args: Record<string, unknown>): boolean {
  if (args.return_screenshot === false) return false
  if (typeof args.pid !== 'number' || typeof args.window_id !== 'number') return false
  if (FOLLOW_UP_ELIGIBLE_TOOLS.has(toolName)) return true
  if (
    toolName === 'cua_window_action' &&
    (args.action === 'bring_to_front' || args.action === 'invoke_menu')
  ) {
    return true
  }
  return false
}

function clampSettleMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_FOLLOW_UP_SETTLE_MS
  return Math.min(MAX_FOLLOW_UP_SETTLE_MS, Math.max(0, Math.round(raw)))
}

const BACKGROUND_MODE_FOREGROUND_BLOCKED =
  '当前「操作电脑」处于后台工作模式，不允许前台投递。目标软件不支持后台操作时，可向用户说明情况，由用户决定是否前往「设置 → 集成 → 操作电脑」切换为前台工作，或由用户手动操作。'

const BACKGROUND_MODE_BRING_TO_FRONT_BLOCKED =
  '当前「操作电脑」处于后台工作模式，不允许将窗口置前。如需前台操作，可向用户说明情况，由用户决定是否前往「设置 → 集成 → 操作电脑」切换为前台工作，或由用户手动操作。'

function withResolvedDeliveryMode(
  args: Record<string, unknown>,
  workMode: CuaWorkMode
): { args: Record<string, unknown> } | { error: string } {
  const cleaned = stripFollowUpOptions(args)
  if (workMode === 'background') {
    if (cleaned.delivery_mode === 'foreground') {
      return { error: BACKGROUND_MODE_FOREGROUND_BLOCKED }
    }
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'background',
      }),
    }
  }
  const deliveryMode: CuaWorkMode = cleaned.delivery_mode === 'background' ? 'background' : 'foreground'
  return {
    args: stripUndefined({
      ...cleaned,
      delivery_mode: deliveryMode,
    }),
  }
}

interface MappedMcpCall {
  mcpTool: string
  mcpArgs: Record<string, unknown>
  stepLabel: string
}

function mapToolToMcp(
  toolName: string,
  args: Record<string, unknown>,
  workMode: CuaWorkMode
): MappedMcpCall | { error: string } {
  switch (toolName) {
    case 'cua_list_windows':
      return {
        mcpTool: 'list_windows',
        mcpArgs: stripUndefined({
          app: args.app,
          pid: args.pid,
          on_screen_only: args.on_screen_only ?? true,
        }),
        stepLabel: args.app ? `列出「${args.app}」的窗口` : '列出桌面窗口',
      }

    case 'cua_window_state':
      if (typeof args.pid !== 'number' || typeof args.window_id !== 'number') {
        return { error: 'cua_window_state 需要数字类型的 pid 和 window_id' }
      }
      return {
        mcpTool: 'get_window_state',
        mcpArgs: stripUndefined({
          pid: args.pid,
          window_id: args.window_id,
          include_screenshot: args.include_screenshot ?? true,
          include_accessibility_tree: args.include_accessibility_tree ?? true,
          query: args.query,
          max_elements: args.max_elements,
          max_image_dimension: args.max_image_dimension ?? 1280,
        }),
        stepLabel: `读取窗口 #${args.window_id} 画面与元素`,
      }

    case 'cua_desktop_state':
      return {
        mcpTool: 'get_desktop_state',
        mcpArgs: stripUndefined({
          max_image_dimension: args.max_image_dimension ?? 1280,
        }),
        stepLabel: '截取整屏桌面画面',
      }

    case 'cua_zoom':
      return {
        mcpTool: 'zoom',
        mcpArgs: stripUndefined({
          pid: args.pid,
          window_id: args.window_id,
          x1: args.x1,
          y1: args.y1,
          x2: args.x2,
          y2: args.y2,
        }),
        stepLabel: `放大截取窗口 #${args.window_id} 区域`,
      }

    case 'cua_click': {
      const clickType = args.click_type === 'double' || args.click_type === 'right' ? args.click_type : 'single'
      const mcpTool = clickType === 'double' ? 'double_click' : clickType === 'right' ? 'right_click' : 'click'
      const { click_type: _ct, ...rest } = args
      const resolved = withResolvedDeliveryMode(rest, workMode)
      if ('error' in resolved) return resolved
      return {
        mcpTool,
        mcpArgs: resolved.args,
        stepLabel: clickType === 'double' ? '双击桌面元素' : clickType === 'right' ? '右键点击桌面元素' : '点击桌面元素',
      }
    }

    case 'cua_type_text': {
      if (typeof args.text !== 'string') {
        return { error: 'cua_type_text 需要提供 text 参数' }
      }
      const resolved = withResolvedDeliveryMode(args, workMode)
      if ('error' in resolved) return resolved
      return {
        mcpTool: 'type_text',
        mcpArgs: resolved.args,
        stepLabel: '向桌面窗口输入文本',
      }
    }

    case 'cua_set_value':
      if (typeof args.value !== 'string' || typeof args.element_token !== 'string') {
        return { error: 'cua_set_value 需要提供 value 和 element_token' }
      }
      return {
        mcpTool: 'set_value',
        mcpArgs: stripUndefined({
          pid: args.pid,
          window_id: args.window_id,
          element_token: args.element_token,
          value: args.value,
        }),
        stepLabel: '设置桌面输入框内容',
      }

    case 'cua_press_key': {
      if (Array.isArray(args.keys) && args.keys.length > 0) {
        const { key: _k, ...rest } = args
        const resolved = withResolvedDeliveryMode(rest, workMode)
        if ('error' in resolved) return resolved
        return {
          mcpTool: 'hotkey',
          mcpArgs: resolved.args,
          stepLabel: `发送快捷键 ${args.keys.join('+')}`,
        }
      }
      if (typeof args.key === 'string' && args.key.trim()) {
        const { keys: _ks, ...rest } = args
        const resolved = withResolvedDeliveryMode(rest, workMode)
        if ('error' in resolved) return resolved
        return {
          mcpTool: 'press_key',
          mcpArgs: resolved.args,
          stepLabel: `按下按键 ${args.key}`,
        }
      }
      return { error: 'cua_press_key 需要提供 key 或 keys 参数' }
    }

    case 'cua_scroll': {
      const resolved = withResolvedDeliveryMode(args, workMode)
      if ('error' in resolved) return resolved
      return {
        mcpTool: 'scroll',
        mcpArgs: resolved.args,
        stepLabel: `向${args.direction || ''}滚动窗口`,
      }
    }

    case 'cua_drag': {
      const resolved = withResolvedDeliveryMode(args, workMode)
      if ('error' in resolved) return resolved
      return {
        mcpTool: 'drag',
        mcpArgs: resolved.args,
        stepLabel: '在桌面窗口拖拽',
      }
    }

    case 'cua_window_action': {
      const action = args.action
      if (action === 'launch') {
        return {
          mcpTool: 'launch_app',
          mcpArgs: stripUndefined({ name: args.name, bundle_id: args.bundle_id }),
          stepLabel: `启动应用 ${args.name || args.bundle_id || ''}`.trim(),
        }
      }
      if (action === 'bring_to_front') {
        if (workMode === 'background') {
          return { error: BACKGROUND_MODE_BRING_TO_FRONT_BLOCKED }
        }
        return {
          mcpTool: 'bring_to_front',
          mcpArgs: stripUndefined({ pid: args.pid, window_id: args.window_id }),
          stepLabel: '将窗口置于前台',
        }
      }
      if (action === 'invoke_menu') {
        const resolved = withResolvedDeliveryMode(
          { pid: args.pid, window_id: args.window_id, path: args.path, delivery_mode: args.delivery_mode },
          workMode
        )
        if ('error' in resolved) return resolved
        return {
          mcpTool: 'invoke_menu',
          mcpArgs: resolved.args,
          stepLabel: '触发应用菜单',
        }
      }
      if (action === 'verify_state') {
        return {
          mcpTool: 'verify_state',
          mcpArgs: stripUndefined({
            pid: args.pid,
            window_id: args.window_id,
            expect: args.expect,
            timeout_ms: args.timeout_ms,
          }),
          stepLabel: '验证窗口状态',
        }
      }
      return { error: `不支持的窗口动作: ${String(action)}` }
    }

    case 'cua_clipboard': {
      if (args.action === 'read') {
        return {
          mcpTool: 'clipboard_read',
          mcpArgs: { include_text: true },
          stepLabel: '读取系统剪贴板',
        }
      }
      if (args.action === 'write') {
        if (typeof args.text !== 'string') {
          return { error: 'cua_clipboard write 需要提供 text 参数' }
        }
        return {
          mcpTool: 'clipboard_write',
          mcpArgs: { text: args.text },
          stepLabel: '写入系统剪贴板',
        }
      }
      return { error: 'cua_clipboard 的 action 必须为 read 或 write' }
    }

    default:
      return { error: `未知的操作电脑工具: ${toolName}` }
  }
}

export async function executeCuaTool(
  toolName: string,
  _ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  deps: CuaExecutorDeps = defaultDeps
): Promise<ToolResult> {
  // 1. 驱动是否已安装
  const binPath = deps.resolveBinaryPath()
  if (!binPath) {
    return {
      success: false,
      output: '',
      error: '操作电脑驱动尚未安装。请让用户打开「设置 → 集成 → 操作电脑」点击下载驱动后再重试。',
    }
  }

  // 2. 系统权限检查（macOS 缺屏幕录制或辅助功能时给出明确指引）
  const perms = deps.checkPermissions()
  if (!perms.allGranted) {
    const missing: string[] = []
    if (perms.screenRecording !== 'granted') missing.push('屏幕录制')
    if (perms.accessibility !== 'granted') missing.push('辅助功能')
    return {
      success: false,
      output: '',
      error: `缺少系统权限（${missing.join('、')}）。请让用户打开「设置 → 集成 → 操作电脑」前往系统设置授权后重试。`,
    }
  }

  // 3. 参数映射（遵循用户在「设置 → 集成 → 操作电脑」中配置的工作方式）
  const workMode: CuaWorkMode = deps.getWorkMode ? deps.getWorkMode() : 'background'
  const mapped = mapToolToMcp(toolName, args, workMode)
  if ('error' in mapped) {
    return { success: false, output: '', error: mapped.error }
  }

  const riskLevel = isReadOnly(toolName, args) ? 'safe' : 'moderate'
  executor.addStep({
    type: 'tool_call',
    content: mapped.stepLabel,
    toolName,
    toolArgs: args,
    riskLevel,
  })

  if (riskLevel !== 'safe' && riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(toolCallId, toolName, args, riskLevel)
    if (!approved) {
      return { success: false, output: '', error: '用户拒绝了本次桌面操作' }
    }
  }

  const timeoutMs =
    mapped.mcpTool === 'verify_state' && typeof args.timeout_ms === 'number'
      ? Math.min(60_000, Math.max(15_000, args.timeout_ms + 5_000))
      : 15_000

  const res = await deps.client.callTool(mapped.mcpTool, mapped.mcpArgs, {
    signal: executor.getAbortSignal?.(),
    timeoutMs,
  })

  if (!res.success) {
    const errMsg = res.error || '桌面操作执行失败'
    executor.addStep({
      type: 'tool_result',
      content: `失败：${errMsg}`,
      toolName,
      toolResult: errMsg,
    })
    return {
      success: false,
      output: res.content || '',
      ...(res.images?.length ? { images: res.images } : {}),
      error: errMsg,
    }
  }

  let finalImages = res.images ? [...res.images] : []
  let finalOutput = res.content || ''

  const signal = executor.getAbortSignal?.()
  if (finalImages.length === 0 && shouldCaptureFollowUp(toolName, args) && !signal?.aborted) {
    const settleMs = clampSettleMs(args.settle_ms)
    const sleepFn = deps.sleep ?? defaultSleep
    if (settleMs > 0) {
      await sleepFn(settleMs, signal)
    }
    if (!signal?.aborted) {
      const includeTree = args.include_accessibility_tree === true
      const maxDim =
        typeof args.max_image_dimension === 'number' && args.max_image_dimension > 0
          ? args.max_image_dimension
          : DEFAULT_FOLLOW_UP_IMAGE_DIM
      const followUp = await deps.client.callTool(
        'get_window_state',
        {
          pid: args.pid,
          window_id: args.window_id,
          include_screenshot: true,
          include_accessibility_tree: includeTree,
          max_image_dimension: maxDim,
        },
        {
          signal,
          timeoutMs: FOLLOW_UP_SCREENSHOT_TIMEOUT_MS,
        }
      )
      if (followUp.success) {
        if (followUp.images?.length) {
          finalImages = [...followUp.images]
        }
        if (includeTree && followUp.content) {
          finalOutput = finalOutput
            ? `${finalOutput}\n\n[操作后窗口状态]\n${followUp.content}`
            : followUp.content
        }
      } else if (!followUp.aborted) {
        const note = `（动作已完成，跟进截图未获取：${followUp.error || '窗口可能已关闭或切换'}）`
        finalOutput = finalOutput ? `${finalOutput}\n${note}` : note
      }
    }
  }

  const summary = finalImages.length
    ? `${mapped.stepLabel}完成（含 ${finalImages.length} 张截图）`
    : `${mapped.stepLabel}完成`
  executor.addStep({
    type: 'tool_result',
    content: summary,
    toolName,
    toolResult: finalOutput || summary,
  })

  return {
    success: true,
    output: finalOutput || summary,
    ...(finalImages.length ? { images: finalImages } : {}),
  }
}
