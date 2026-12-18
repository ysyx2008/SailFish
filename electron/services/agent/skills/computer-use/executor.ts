/**
 * 操作电脑（Computer Use）技能 — 工具执行器
 */
import type { AgentConfig } from '../../types'
import type { ToolExecutorConfig, ToolResult } from '../../tools/types'
import { riskNeedsConfirm } from '../../command-audit'
import {
  cuaMcpClient,
  cuaOverlayService,
  resolveInstalledBinaryPath,
  checkCuaPermissions,
  getCuaWorkMode,
  type CuaClientLike,
  type CuaOverlayServiceLike,
  type CuaOverlayAnnotationItem,
} from '../../../cua'
import { getConfigService } from '../../../config.service'
import type { CuaPermissionsStatus, CuaWorkMode } from '@shared/types/cua'

export interface CuaExecutorDeps {
  client: CuaClientLike
  resolveBinaryPath: () => string | null
  checkPermissions: () => CuaPermissionsStatus
  getWorkMode?: () => CuaWorkMode
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  overlay?: CuaOverlayServiceLike
}

const DEFAULT_FOLLOW_UP_SETTLE_MS = 300
const MAX_FOLLOW_UP_SETTLE_MS = 3_000
const DEFAULT_FOLLOW_UP_IMAGE_DIM = 1024
const FOLLOW_UP_SCREENSHOT_TIMEOUT_MS = 8_000

const registeredRunFinishExecutors = new WeakSet<object>()
const MAX_APP_NAME_CACHE = 200
const windowAppNameCache = new Map<string, string>()

function setCachedAppName(key: string, appName: string): void {
  const cleaned = appName.trim()
  if (!cleaned) return
  if (windowAppNameCache.size >= MAX_APP_NAME_CACHE && !windowAppNameCache.has(key)) {
    const firstKey = windowAppNameCache.keys().next().value
    if (firstKey !== undefined) windowAppNameCache.delete(firstKey)
  }
  windowAppNameCache.set(key, cleaned)
}

export function cacheWindowAppNames(content: string | undefined, args?: Record<string, unknown>): void {
  if (typeof args?.pid === 'number' && typeof args?.app === 'string' && args.app.trim()) {
    setCachedAppName(`pid:${args.pid}`, args.app)
  }
  if (!content || !content.trim()) return
  try {
    const parsed = JSON.parse(content) as unknown
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).windows)
        ? ((parsed as Record<string, unknown>).windows as unknown[])
        : []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const pid = typeof rec.pid === 'number' ? rec.pid : undefined
      const wid = typeof rec.window_id === 'number' ? rec.window_id : typeof rec.id === 'number' ? rec.id : undefined
      const app =
        (typeof rec.app === 'string' && rec.app.trim()) ||
        (typeof rec.app_name === 'string' && rec.app_name.trim()) ||
        (typeof rec.owner_name === 'string' && rec.owner_name.trim()) ||
        (typeof rec.process_name === 'string' && rec.process_name.trim()) ||
        ''
      if (!app) continue
      if (pid !== undefined) setCachedAppName(`pid:${pid}`, app)
      if (pid !== undefined && wid !== undefined) setCachedAppName(`${pid}:${wid}`, app)
    }
  } catch {
    // 非 JSON 文本输出时忽略
  }
}

export function resolveTargetAppName(args: Record<string, unknown>): string | undefined {
  const pid = typeof args.pid === 'number' ? args.pid : undefined
  const wid = typeof args.window_id === 'number' ? args.window_id : undefined
  if (pid !== undefined && wid !== undefined) {
    const exact = windowAppNameCache.get(`${pid}:${wid}`)
    if (exact) return exact
  }
  if (pid !== undefined) {
    return windowAppNameCache.get(`pid:${pid}`)
  }
  return undefined
}

export function clearWindowAppNameCache(): void {
  windowAppNameCache.clear()
}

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
  overlay: cuaOverlayService,
}

const READ_ONLY_TOOLS = new Set([
  'cua_list_windows',
  'cua_window_state',
  'cua_desktop_state',
  'cua_zoom',
  'cua_annotate',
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

interface ResolvedDelivery {
  args: Record<string, unknown>
  effectiveDeliveryMode: CuaWorkMode
  requiresForegroundConfirm: boolean
}

function withResolvedDeliveryMode(
  args: Record<string, unknown>,
  workMode: CuaWorkMode
): ResolvedDelivery {
  const cleaned = stripFollowUpOptions(args)
  if (workMode === 'background') {
    if (cleaned.delivery_mode === 'foreground') {
      return {
        args: stripUndefined({
          ...cleaned,
          delivery_mode: 'foreground',
        }),
        effectiveDeliveryMode: 'foreground',
        requiresForegroundConfirm: true,
      }
    }
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'background',
      }),
      effectiveDeliveryMode: 'background',
      requiresForegroundConfirm: false,
    }
  }
  const deliveryMode: CuaWorkMode = cleaned.delivery_mode === 'background' ? 'background' : 'foreground'
  return {
    args: stripUndefined({
      ...cleaned,
      delivery_mode: deliveryMode,
    }),
    effectiveDeliveryMode: deliveryMode,
    requiresForegroundConfirm: false,
  }
}

const KEY_LABEL_MAP: Record<string, string> = {
  return: '回车键',
  enter: '回车键',
  escape: 'Esc 键',
  esc: 'Esc 键',
  space: '空格键',
  tab: 'Tab 键',
  backspace: '退格键',
  delete: '删除键',
  pagedown: '向下翻页键',
  page_down: '向下翻页键',
  pageup: '向上翻页键',
  page_up: '向上翻页键',
  home: '行首键',
  end: '行尾键',
  up: '方向上键',
  arrowup: '方向上键',
  down: '方向下键',
  arrowdown: '方向下键',
  left: '方向左键',
  arrowleft: '方向左键',
  right: '方向右键',
  arrowright: '方向右键',
}

const MODIFIER_LABEL_MAP: Record<string, string> = {
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Option',
  option: 'Option',
  shift: 'Shift',
}

function formatSingleKeyLabel(key: string): string {
  const trimmed = key.trim()
  return KEY_LABEL_MAP[trimmed.toLowerCase()] ?? `按键 ${trimmed}`
}

function formatHotkeyLabel(keys: unknown[]): string {
  return keys
    .map((k) => {
      const s = String(k).trim()
      const lower = s.toLowerCase()
      return MODIFIER_LABEL_MAP[lower] ?? KEY_LABEL_MAP[lower] ?? s
    })
    .join('+')
}

interface MappedMcpCall {
  mcpTool: string
  mcpArgs: Record<string, unknown>
  stepLabel: string
  effectiveDeliveryMode?: CuaWorkMode
  requiresForegroundConfirm?: boolean
}

function mapToolToMcp(
  toolName: string,
  args: Record<string, unknown>,
  workMode: CuaWorkMode
): MappedMcpCall | { error: string } {
  const appName = resolveTargetAppName(args)
  const targetLabel = appName ? `「${appName}」` : ''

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
        stepLabel: targetLabel ? `读取${targetLabel}画面与元素` : `读取窗口 #${args.window_id} 画面与元素`,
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
        stepLabel: targetLabel ? `放大查看${targetLabel}区域` : `放大截取窗口 #${args.window_id} 区域`,
      }

    case 'cua_click': {
      const clickType = args.click_type === 'double' || args.click_type === 'right' ? args.click_type : 'single'
      const mcpTool = clickType === 'double' ? 'double_click' : clickType === 'right' ? 'right_click' : 'click'
      const { click_type: _ct, ...rest } = args
      const resolved = withResolvedDeliveryMode(rest, workMode)
      const actionVerb = clickType === 'double' ? '双击' : clickType === 'right' ? '右键点击' : '点击'
      return {
        mcpTool,
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `${actionVerb}${targetLabel}元素` : `${actionVerb}桌面元素`,
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        requiresForegroundConfirm: resolved.requiresForegroundConfirm,
      }
    }

    case 'cua_type_text': {
      if (typeof args.text !== 'string') {
        return { error: 'cua_type_text 需要提供 text 参数' }
      }
      const resolved = withResolvedDeliveryMode(args, workMode)
      return {
        mcpTool: 'type_text',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `向${targetLabel}输入文本` : '向桌面窗口输入文本',
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        requiresForegroundConfirm: resolved.requiresForegroundConfirm,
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
        stepLabel: targetLabel ? `设置${targetLabel}输入框内容` : '设置桌面输入框内容',
      }

    case 'cua_press_key': {
      if (Array.isArray(args.keys) && args.keys.length > 0) {
        const { key: _k, ...rest } = args
        const resolved = withResolvedDeliveryMode(rest, workMode)
        return {
          mcpTool: 'hotkey',
          mcpArgs: resolved.args,
          stepLabel: targetLabel
            ? `在${targetLabel}发送快捷键 ${formatHotkeyLabel(args.keys)}`
            : `发送快捷键 ${formatHotkeyLabel(args.keys)}`,
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          requiresForegroundConfirm: resolved.requiresForegroundConfirm,
        }
      }
      if (typeof args.key === 'string' && args.key.trim()) {
        const { keys: _ks, ...rest } = args
        const resolved = withResolvedDeliveryMode(rest, workMode)
        return {
          mcpTool: 'press_key',
          mcpArgs: resolved.args,
          stepLabel: targetLabel
            ? `在${targetLabel}按下${formatSingleKeyLabel(args.key)}`
            : `按下${formatSingleKeyLabel(args.key)}`,
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          requiresForegroundConfirm: resolved.requiresForegroundConfirm,
        }
      }
      return { error: 'cua_press_key 需要提供 key 或 keys 参数' }
    }

    case 'cua_scroll': {
      const resolved = withResolvedDeliveryMode(args, workMode)
      const dirMap: Record<string, string> = { up: '上', down: '下', left: '左', right: '右' }
      const dirLabel = dirMap[String(args.direction || '')] ?? String(args.direction || '')
      return {
        mcpTool: 'scroll',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `向${dirLabel}滚动${targetLabel}` : `向${dirLabel}滚动窗口`,
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        requiresForegroundConfirm: resolved.requiresForegroundConfirm,
      }
    }

    case 'cua_drag': {
      const resolved = withResolvedDeliveryMode(args, workMode)
      return {
        mcpTool: 'drag',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `在${targetLabel}拖拽` : '在桌面窗口拖拽',
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        requiresForegroundConfirm: resolved.requiresForegroundConfirm,
      }
    }

    case 'cua_window_action': {
      const action = args.action
      if (action === 'launch') {
        const launchTarget = args.name || args.bundle_id || ''
        return {
          mcpTool: 'launch_app',
          mcpArgs: stripUndefined({ name: args.name, bundle_id: args.bundle_id }),
          stepLabel: launchTarget ? `启动「${launchTarget}」` : '启动应用',
        }
      }
      if (action === 'bring_to_front') {
        return {
          mcpTool: 'bring_to_front',
          mcpArgs: stripUndefined({ pid: args.pid, window_id: args.window_id }),
          stepLabel: targetLabel ? `将${targetLabel}置于前台` : '将窗口置于前台',
          effectiveDeliveryMode: 'foreground',
          requiresForegroundConfirm: workMode === 'background',
        }
      }
      if (action === 'invoke_menu') {
        const resolved = withResolvedDeliveryMode(
          { pid: args.pid, window_id: args.window_id, path: args.path, delivery_mode: args.delivery_mode },
          workMode
        )
        return {
          mcpTool: 'invoke_menu',
          mcpArgs: resolved.args,
          stepLabel: '触发应用菜单',
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          requiresForegroundConfirm: resolved.requiresForegroundConfirm,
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

function buildActionHighlightItems(
  toolName: string,
  args: Record<string, unknown>,
  color: 'accent' | 'blue' = 'accent'
): CuaOverlayAnnotationItem[] {
  if (
    (toolName === 'cua_click' || toolName === 'cua_type_text' || toolName === 'cua_scroll') &&
    typeof args.x === 'number' &&
    typeof args.y === 'number'
  ) {
    return [{ type: 'circle', x: args.x, y: args.y, radius: 24, color }]
  }
  if (
    toolName === 'cua_drag' &&
    typeof args.from_x === 'number' &&
    typeof args.from_y === 'number' &&
    typeof args.to_x === 'number' &&
    typeof args.to_y === 'number'
  ) {
    return [
      {
        type: 'arrow',
        from_x: args.from_x,
        from_y: args.from_y,
        to_x: args.to_x,
        to_y: args.to_y,
        color,
      },
    ]
  }
  return []
}

async function executeAnnotateTool(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig,
  overlay?: CuaOverlayServiceLike
): Promise<ToolResult> {
  const action = args.action === 'clear' ? 'clear' : 'show'
  const stepLabel = action === 'clear' ? '清除屏幕指路标注' : '在屏幕上绘制指路标注'

  executor.addStep({
    type: 'tool_call',
    content: stepLabel,
    toolName: 'cua_annotate',
    toolArgs: args,
    riskLevel: 'safe',
  })

  if (!overlay) {
    const err = '当前运行环境未启用透明浮层服务'
    executor.addStep({ type: 'tool_result', content: `失败：${err}`, toolName: 'cua_annotate', toolResult: err })
    return { success: false, output: '', error: err }
  }

  if (action === 'clear') {
    overlay.clear()
    const msg = '已清除屏幕指路标注'
    executor.addStep({ type: 'tool_result', content: msg, toolName: 'cua_annotate', toolResult: msg })
    return { success: true, output: msg }
  }

  if (!Array.isArray(args.items) || args.items.length === 0) {
    const err = 'cua_annotate 的 show 动作需要提供非空的 items 标注数组'
    executor.addStep({ type: 'tool_result', content: `失败：${err}`, toolName: 'cua_annotate', toolResult: err })
    return { success: false, output: '', error: err }
  }

  try {
    const res = await overlay.showAnnotations({
      items: args.items as CuaOverlayAnnotationItem[],
      durationMs: typeof args.duration_ms === 'number' ? args.duration_ms : undefined,
      originX: typeof args.origin_x === 'number' ? args.origin_x : undefined,
      originY: typeof args.origin_y === 'number' ? args.origin_y : undefined,
      banner: typeof args.banner === 'string' ? args.banner : undefined,
    })
    const msg = `已在屏幕上展示 ${res.count} 处指路标注（停留 ${(res.durationMs / 1000).toFixed(1)} 秒后自动淡出，按 Esc 可立即清除）`
    executor.addStep({ type: 'tool_result', content: msg, toolName: 'cua_annotate', toolResult: msg })
    return { success: true, output: msg }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    executor.addStep({ type: 'tool_result', content: `失败：${msg}`, toolName: 'cua_annotate', toolResult: msg })
    return { success: false, output: '', error: msg }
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
  // 0. 透明浮层指路工具（纯本机 Electron 浮层，不依赖 cua-driver 与键鼠权限）
  if (toolName === 'cua_annotate') {
    return executeAnnotateTool(args, executor, deps.overlay)
  }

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

  // 3. 参数映射（遵循用户在「设置 → 集成 → 操作电脑」中配置的工作方式，默认前台）
  const workMode: CuaWorkMode = deps.getWorkMode ? deps.getWorkMode() : 'foreground'
  const mapped = mapToolToMcp(toolName, args, workMode)
  if ('error' in mapped) {
    return { success: false, output: '', error: mapped.error }
  }

  const readOnly = isReadOnly(toolName, args)
  const riskLevel = 'safe' as const
  executor.addStep({
    type: 'tool_call',
    content: mapped.stepLabel,
    toolName,
    toolArgs: args,
    riskLevel,
  })

  const needsForegroundConfirm = Boolean(mapped.requiresForegroundConfirm)
  const needsRiskConfirm =
    !readOnly && riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)

  if (needsForegroundConfirm || needsRiskConfirm) {
    const confirmArgs = needsForegroundConfirm
      ? {
          ...args,
          _foregroundNotice:
            '当前为后台工作模式，本次操作将临时把目标窗口置前并短暂占用鼠标/键盘（操作期间连按两次 Esc 可急停）',
        }
      : args
    const approved = await executor.waitForConfirmation(toolCallId, toolName, confirmArgs, riskLevel)
    if (!approved) {
      return {
        success: false,
        output: '',
        error: needsForegroundConfirm ? '用户拒绝了本次临时借用前台操作' : '用户拒绝了本次桌面操作',
      }
    }
  }

  const timeoutMs =
    mapped.mcpTool === 'verify_state' && typeof args.timeout_ms === 'number'
      ? Math.min(60_000, Math.max(15_000, args.timeout_ms + 5_000))
      : 15_000

  const parentSignal = executor.getAbortSignal?.()
  const usePersistentSession = Boolean(deps.overlay && executor.onRunFinished)
  if (deps.overlay && executor.requestAbort) {
    deps.overlay.setSessionStopHandler?.(() => {
      executor.requestAbort?.()
    })
  }
  if (usePersistentSession && deps.overlay && executor.onRunFinished && !registeredRunFinishExecutors.has(executor)) {
    registeredRunFinishExecutors.add(executor)
    const overlayRef = deps.overlay
    executor.onRunFinished(({ aborted, failed }) => {
      registeredRunFinishExecutors.delete(executor)
      overlayRef.setSessionStopHandler?.(null)
      if (aborted) {
        overlayRef.endPersistentSession({
          banner: '旗鱼已中止操作',
          tone: 'red',
          lingerMs: 2_000,
        })
      } else if (failed) {
        overlayRef.endPersistentSession({
          banner: '旗鱼操作未完成',
          tone: 'red',
          lingerMs: 3_200,
        })
      } else {
        overlayRef.endPersistentSession({
          banner: '旗鱼已完成本次操作',
          tone: 'green',
          lingerMs: 3_000,
        })
      }
    })
  }

  const isForegroundExecution =
    mapped.effectiveDeliveryMode === 'foreground' || (workMode === 'foreground' && !readOnly)
  const useForegroundGuard = isForegroundExecution && Boolean(deps.overlay)
  const highlightItems = buildActionHighlightItems(toolName, args, isForegroundExecution ? 'accent' : 'blue')
  const guard = useForegroundGuard
    ? deps.overlay!.beginForegroundGuard({
        parentSignal,
        highlightItems,
        banner: `正在操作 · ${mapped.stepLabel}`,
        subtitle: '连按两次 Esc 急停 · 双击回旗鱼',
        keepBannerOnRelease: usePersistentSession,
      })
    : null
  if (!guard && deps.overlay) {
    if (usePersistentSession) {
      if (readOnly) {
        deps.overlay.setPersistentStatus({
          banner: `正在查看 · ${mapped.stepLabel}`,
          subtitle: '连按两次 Esc 急停 · 双击回旗鱼',
          tone: 'green',
          pulse: true,
        })
      } else {
        deps.overlay.setPersistentStatus({
          banner: `后台操作 · ${mapped.stepLabel}`,
          subtitle: '连按两次 Esc 急停 · 双击回旗鱼',
          tone: 'blue',
          pulse: true,
          highlightItems,
        })
      }
    } else if (readOnly) {
      deps.overlay.showActionHint({
        banner: `旗鱼正在查看 · ${mapped.stepLabel}`,
        tone: 'green',
      })
    } else {
      deps.overlay.showActionHint({
        banner: `旗鱼后台操作 · ${mapped.stepLabel}`,
        tone: 'blue',
        highlightItems,
      })
    }
  }
  const activeSignal = guard ? guard.signal : parentSignal
  let guardReleased = false
  const releaseGuard = () => {
    if (guardReleased) return
    guardReleased = true
    guard?.release()
  }

  try {
    // 点击 / 拖拽前先画快速瞄准收束靶环，让用户看清即将落点的位置
    if (
      (toolName === 'cua_click' || toolName === 'cua_drag') &&
      highlightItems.length > 0 &&
      deps.overlay?.previewTarget &&
      !activeSignal?.aborted
    ) {
      const aimItems = highlightItems.map((item) =>
        item.type === 'circle' ? { ...item, aim: true } : item
      )
      await deps.overlay.previewTarget(aimItems, 180)
    }

    const res = await deps.client.callTool(mapped.mcpTool, mapped.mcpArgs, {
      signal: activeSignal,
      timeoutMs,
    })

    if (res.success && toolName === 'cua_list_windows') {
      cacheWindowAppNames(res.content, args)
    }

    if (!res.success) {
      const emergencyStopped = Boolean(guard?.isEmergencyStopped())
      const errMsg = emergencyStopped
        ? '用户连按两次 Esc 中止了本次桌面操作'
        : res.error || '桌面操作执行失败'
      releaseGuard()
      if (deps.overlay) {
        if (emergencyStopped) {
          if (usePersistentSession) {
            deps.overlay.endPersistentSession({
              banner: '旗鱼已中止操作',
              tone: 'red',
              lingerMs: 2_000,
            })
          } else {
            deps.overlay.showActionHint({
              banner: '旗鱼已中止操作',
              tone: 'red',
              durationMs: 1_800,
            })
          }
        } else {
          const shortErr = errMsg.replace(/\s+/g, ' ').slice(0, 48)
          if (usePersistentSession) {
            deps.overlay.setPersistentStatus({
              banner: `旗鱼操作出错 · ${shortErr}`,
              tone: 'red',
              pulse: false,
              transitionToThinkingAfterMs: 2_400,
              thinkingBanner: '旗鱼正在思考如何处理…',
            })
          } else {
            deps.overlay.showActionHint({
              banner: `旗鱼操作出错 · ${shortErr}`,
              tone: 'red',
              durationMs: 3_200,
            })
          }
        }
      }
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

    if (finalImages.length === 0 && shouldCaptureFollowUp(toolName, args) && !activeSignal?.aborted) {
      const settleMs = clampSettleMs(args.settle_ms)
      const sleepFn = deps.sleep ?? defaultSleep
      if (settleMs > 0) {
        await sleepFn(settleMs, activeSignal)
      }
      if (!activeSignal?.aborted) {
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
            signal: activeSignal,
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

    releaseGuard()
    if (deps.overlay) {
      if (usePersistentSession) {
        deps.overlay.setPersistentStatus({
          banner: `旗鱼已完成 · ${mapped.stepLabel}`,
          tone: 'green',
          pulse: false,
          transitionToThinkingAfterMs: 1_200,
          thinkingBanner: '旗鱼正在思考下一步…',
        })
      } else {
        deps.overlay.showActionHint({
          banner: `旗鱼已完成 · ${mapped.stepLabel}`,
          tone: 'green',
          durationMs: 2_200,
        })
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
  } finally {
    releaseGuard()
  }
}
