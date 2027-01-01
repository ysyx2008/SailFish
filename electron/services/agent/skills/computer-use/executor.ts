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
  getCuaShowSubtitle,
  getCuaShowThinkingSubtitle,
  getCuaBannerOpacity,
  getCachedAppIconDataUrl,
  resolveAppIconDataUrl,
  prefetchAppIcon,
  applyCoordinateRulerToDataUrl,
  computeScreenshotMeanDiff,
  SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD,
  SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD,
  type RulerCoordBox,
  type RulerClickMarker,
  type ScreenshotDiffResult,
  type CuaClientLike,
  type CuaOverlayServiceLike,
  type CuaOverlayAnnotationItem,
  type CuaOverlayScrollDirection,
  type CuaCursorMoveOptions,
} from '../../../cua'
import { getConfigService } from '../../../config.service'
import { createLogger } from '../../../../utils/logger'
import type { CuaPermissionsStatus } from '@shared/types/cua'

type CuaDeliveryMode = 'background' | 'foreground'

const log = createLogger('CuaExecutor')

export interface WindowSnapshotItem {
  pid: number
  windowId: number
  appName: string
  title: string
  bounds?: WindowBounds
  index: number
}

export interface WindowChangeDiff {
  added: WindowSnapshotItem[]
  promoted?: WindowSnapshotItem
}

export interface ExtraFollowUpWindow {
  window: WindowSnapshotItem
  kind: 'added' | 'promoted'
  width?: number
  height?: number
}

export interface CuaExecutorDeps {
  client: CuaClientLike
  resolveBinaryPath: () => string | null
  checkPermissions: () => CuaPermissionsStatus
  getShowSubtitle?: () => boolean
  getShowThinkingSubtitle?: () => boolean
  getBannerOpacity?: () => number
  applyScreenshotRuler?: (
    dataUrl: string,
    options?: { coordBox?: RulerCoordBox; clickMarker?: RulerClickMarker }
  ) => Promise<string>
  compareScreenshots?: (before: string, after: string) => Promise<ScreenshotDiffResult | null>
  listVisibleWindows?: (signal?: AbortSignal) => Promise<WindowSnapshotItem[] | null>
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  overlay?: CuaOverlayServiceLike
  platform?: NodeJS.Platform
  /** 当前宿主进程 PID（默认 process.pid，用于识别自身浮层导致的同进程遮挡拒绝） */
  ownPid?: number
}

const DEFAULT_FOLLOW_UP_SETTLE_MS = 120
const MAX_FOLLOW_UP_SETTLE_MS = 3_000
const DEFAULT_FOLLOW_UP_IMAGE_DIM = 1280
const FOLLOW_UP_SCREENSHOT_TIMEOUT_MS = 8_000
const WINDOW_DIFF_TIMEOUT_MS = 2_000
const WINDOW_SNAPSHOT_CACHE_TTL_MS = 4_000
const MAX_BATCH_STEPS = 10
const MAX_BATCH_SLEEP_MS = 2_000
const DEFAULT_BATCH_POINTER_SETTLE_MS = 60
const MIN_DIFF_WINDOW_WIDTH = 80
const MIN_DIFF_WINDOW_HEIGHT = 50
const IGNORED_SHELL_APPS = new Set([
  'dock',
  'window server',
  'windowmanager',
  'wallpaper',
  'control center',
  'systemuiserver',
  'notification center',
])

interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

interface WindowMeta {
  appName?: string
  bounds?: WindowBounds
  screenshotWidth?: number
  screenshotHeight?: number
}

interface DesktopScreenshotMeta {
  screenshotWidth: number
  screenshotHeight: number
  screenWidth?: number
  screenHeight?: number
  scaleFactor?: number
}

const MAX_CLIPBOARD_TEXT_CHARS = 16_000
const LAUNCH_TRACK_POLL_DELAYS_MS = [300, 400, 500]

export const THINKING_SUBTITLE_THROTTLE_MS = 1_200
export const SPEAKING_SUBTITLE_THROTTLE_MS = 450

export function computeSpeakingHoldMs(text: string): number {
  const len = text.trim().length
  if (len === 0) return 0
  return Math.min(5_500, Math.max(3_200, 2_200 + len * 45))
}

interface CuaSessionState {
  activeCalls: number
  unsubStream?: () => void
  unsubUserWait?: () => void
  waitingForUserCount: number
  lastFrontedKey?: string
  lastIconPid?: number
  lastWindowSnapshot?: {
    windows: WindowSnapshotItem[]
    at: number
  }
  shownCaptionText: string
  shownCaptionKind?: 'thinking' | 'speaking'
  lastThinkingCaptionAt: number
  lastSpeakingCaptionAt: number
  speakingText: string
  speakingUpdatedAt: number
  speakingHoldUntil: number
  speakingClearTimer?: NodeJS.Timeout
}

function getHeldSpeakingCaption(
  state: CuaSessionState,
  now = Date.now()
): { caption: string; captionKind: 'speaking' } {
  if (state.speakingText && now < state.speakingHoldUntil) {
    return { caption: state.speakingText, captionKind: 'speaking' }
  }
  return { caption: '', captionKind: 'speaking' }
}

function clearSpeakingTimer(state: CuaSessionState): void {
  if (state.speakingClearTimer) {
    clearTimeout(state.speakingClearTimer)
    state.speakingClearTimer = undefined
  }
}

function scheduleSpeakingClear(state: CuaSessionState, overlayRef: CuaOverlayServiceLike): void {
  clearSpeakingTimer(state)
  const remaining = Math.max(0, state.speakingHoldUntil - Date.now())
  state.speakingClearTimer = setTimeout(() => {
    state.speakingClearTimer = undefined
    if (Date.now() < state.speakingHoldUntil) return
    if (state.shownCaptionKind === 'speaking') {
      state.shownCaptionText = ''
      overlayRef.updatePersistentSubtitle?.('')
    }
  }, remaining + 20)
}

function getFreshWindowSnapshot(state: CuaSessionState, now = Date.now()): WindowSnapshotItem[] | null {
  const cached = state.lastWindowSnapshot
  if (!cached) return null
  if (now - cached.at > WINDOW_SNAPSHOT_CACHE_TTL_MS) return null
  return cached.windows
}

function updateWindowSnapshotCache(
  state: CuaSessionState,
  windows: WindowSnapshotItem[] | null,
  now = Date.now()
): void {
  if (!windows) return
  state.lastWindowSnapshot = { windows, at: now }
}

const sessionStates = new WeakMap<object, CuaSessionState>()
const MAX_APP_NAME_CACHE = 200
const MAX_LAST_SCREENSHOT_CACHE = 20
const windowAppNameCache = new Map<string, string>()
const windowMetaCache = new Map<string, WindowMeta>()
const windowLastRawScreenshotCache = new Map<string, string>()
let lastDesktopScreenshotMeta: DesktopScreenshotMeta | null = null

function recordDesktopScreenshotMeta(
  structuredContent?: Record<string, unknown>,
  content?: string
): void {
  const dims = extractScreenshotDimensions(structuredContent, content)
  if (!dims.width || !dims.height) return
  const screenW =
    typeof structuredContent?.screen_width === 'number' && structuredContent.screen_width > 0
      ? structuredContent.screen_width
      : typeof structuredContent?.screenshot_original_width === 'number' && structuredContent.screenshot_original_width > 0
        ? structuredContent.screenshot_original_width
        : undefined
  const screenH =
    typeof structuredContent?.screen_height === 'number' && structuredContent.screen_height > 0
      ? structuredContent.screen_height
      : typeof structuredContent?.screenshot_original_height === 'number' && structuredContent.screenshot_original_height > 0
        ? structuredContent.screenshot_original_height
        : undefined
  const scaleFactor =
    typeof structuredContent?.scale_factor === 'number' && structuredContent.scale_factor > 0
      ? structuredContent.scale_factor
      : undefined
  lastDesktopScreenshotMeta = {
    screenshotWidth: dims.width,
    screenshotHeight: dims.height,
    ...(screenW && screenH ? { screenWidth: screenW, screenHeight: screenH } : {}),
    ...(scaleFactor ? { scaleFactor } : {}),
  }
}

function setLastRawScreenshot(pid: number, wid: number, dataUrl: string): void {
  if (!dataUrl) return
  const key = `${pid}:${wid}`
  if (windowLastRawScreenshotCache.size >= MAX_LAST_SCREENSHOT_CACHE && !windowLastRawScreenshotCache.has(key)) {
    const firstKey = windowLastRawScreenshotCache.keys().next().value
    if (firstKey !== undefined) windowLastRawScreenshotCache.delete(firstKey)
  }
  windowLastRawScreenshotCache.delete(key)
  windowLastRawScreenshotCache.set(key, dataUrl)
}

function getLastRawScreenshot(pid: number, wid: number): string | undefined {
  return windowLastRawScreenshotCache.get(`${pid}:${wid}`)
}

function setCachedAppName(key: string, appName: string): void {
  const cleaned = appName.trim()
  if (!cleaned) return
  if (windowAppNameCache.size >= MAX_APP_NAME_CACHE && !windowAppNameCache.has(key)) {
    const firstKey = windowAppNameCache.keys().next().value
    if (firstKey !== undefined) windowAppNameCache.delete(firstKey)
  }
  windowAppNameCache.set(key, cleaned)
}

function parseBounds(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const b = raw as Record<string, unknown>
  if (
    typeof b.x === 'number' && Number.isFinite(b.x) &&
    typeof b.y === 'number' && Number.isFinite(b.y) &&
    typeof b.width === 'number' && Number.isFinite(b.width) && b.width > 0 &&
    typeof b.height === 'number' && Number.isFinite(b.height) && b.height > 0
  ) {
    return { x: b.x, y: b.y, width: b.width, height: b.height }
  }
  return undefined
}

function resolveCachedTargetBounds(pid?: number, wid?: number): WindowBounds | undefined {
  if (pid !== undefined && wid !== undefined) {
    const exact = windowMetaCache.get(`${pid}:${wid}`)?.bounds
    if (exact) return exact
  }
  if (pid !== undefined) {
    const prefix = `${pid}:`
    for (const [k, meta] of windowMetaCache.entries()) {
      if (k.startsWith(prefix) && meta.bounds) return meta.bounds
    }
  }
  return undefined
}

function syncOverlayTargetBounds(
  overlay: CuaOverlayServiceLike | undefined,
  pid?: number,
  wid?: number
): void {
  if (!overlay?.setActiveTargetBounds) return
  const bounds = resolveCachedTargetBounds(pid, wid)
  if (bounds) {
    overlay.setActiveTargetBounds(bounds)
  }
}

function upsertWindowMeta(pid: number, wid: number, patch: Partial<WindowMeta>): void {
  const key = `${pid}:${wid}`
  if (windowMetaCache.size >= MAX_APP_NAME_CACHE && !windowMetaCache.has(key)) {
    const firstKey = windowMetaCache.keys().next().value
    if (firstKey !== undefined) windowMetaCache.delete(firstKey)
  }
  const prev = windowMetaCache.get(key) ?? {}
  windowMetaCache.set(key, {
    ...prev,
    ...(patch.appName ? { appName: patch.appName } : {}),
    ...(patch.bounds ? { bounds: patch.bounds } : {}),
    ...(typeof patch.screenshotWidth === 'number' && patch.screenshotWidth > 0
      ? { screenshotWidth: patch.screenshotWidth }
      : {}),
    ...(typeof patch.screenshotHeight === 'number' && patch.screenshotHeight > 0
      ? { screenshotHeight: patch.screenshotHeight }
      : {}),
  })
}

function recordWindowItem(rec: Record<string, unknown>): void {
  const pid = typeof rec.pid === 'number' ? rec.pid : undefined
  const wid = typeof rec.window_id === 'number' ? rec.window_id : typeof rec.id === 'number' ? rec.id : undefined
  const app =
    (typeof rec.app === 'string' && rec.app.trim()) ||
    (typeof rec.app_name === 'string' && rec.app_name.trim()) ||
    (typeof rec.owner_name === 'string' && rec.owner_name.trim()) ||
    (typeof rec.process_name === 'string' && rec.process_name.trim()) ||
    ''
  const bounds = parseBounds(rec.window_bounds ?? rec.bounds)
  const screenshotWidth = typeof rec.screenshot_width === 'number' ? rec.screenshot_width : undefined
  const screenshotHeight = typeof rec.screenshot_height === 'number' ? rec.screenshot_height : undefined

  if (app && pid !== undefined) {
    setCachedAppName(`pid:${pid}`, app)
    prefetchAppIcon(pid)
  }
  if (app && pid !== undefined && wid !== undefined) setCachedAppName(`${pid}:${wid}`, app)
  if (pid !== undefined && wid !== undefined && (app || bounds || screenshotWidth || screenshotHeight)) {
    upsertWindowMeta(pid, wid, {
      ...(app ? { appName: app } : {}),
      ...(bounds ? { bounds } : {}),
      ...(screenshotWidth ? { screenshotWidth } : {}),
      ...(screenshotHeight ? { screenshotHeight } : {}),
    })
  }
}

export function cacheWindowAppNames(
  content: string | undefined,
  args?: Record<string, unknown>,
  structuredContent?: Record<string, unknown>
): void {
  if (typeof args?.pid === 'number' && typeof args?.app === 'string' && args.app.trim()) {
    setCachedAppName(`pid:${args.pid}`, args.app)
  }

  // 1. 优先读取 MCP structuredContent（含 app_name、window_bounds、screenshot_width/height）
  if (structuredContent && typeof structuredContent === 'object') {
    if (Array.isArray(structuredContent.windows)) {
      for (const item of structuredContent.windows) {
        if (item && typeof item === 'object') {
          recordWindowItem(item as Record<string, unknown>)
        }
      }
    } else {
      const merged: Record<string, unknown> = {
        ...(typeof args?.pid === 'number' ? { pid: args.pid } : {}),
        ...(typeof args?.window_id === 'number' ? { window_id: args.window_id } : {}),
        ...structuredContent,
      }
      if (typeof merged.pid === 'number') {
        recordWindowItem(merged)
      }
    }
  }

  if (!content || !content.trim()) return

  // 2. 兼容 JSON 字符串返回
  try {
    const parsed = JSON.parse(content) as unknown
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).windows)
        ? ((parsed as Record<string, unknown>).windows as unknown[])
        : parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).pid === 'number'
          ? [parsed]
          : []
    for (const item of list) {
      if (item && typeof item === 'object') {
        recordWindowItem(item as Record<string, unknown>)
      }
    }
    if (list.length > 0) return
  } catch {
    // 非 JSON 文本继续走文本行解析
  }

  // 3. 兼容 cua-driver list_windows 的人类可读文本行：
  //    - Firefox (pid 73930) "标题" [window_id: 61811]
  const lineRe = /^-\s+(.+?)\s+\(pid\s+(\d+)\).*?\[window_id:\s*(\d+)\]/gm
  let match: RegExpExecArray | null
  while ((match = lineRe.exec(content)) !== null) {
    const app = match[1].trim()
    const pid = Number(match[2])
    const wid = Number(match[3])
    if (app && Number.isFinite(pid)) {
      setCachedAppName(`pid:${pid}`, app)
      prefetchAppIcon(pid)
      if (Number.isFinite(wid)) {
        setCachedAppName(`${pid}:${wid}`, app)
        upsertWindowMeta(pid, wid, { appName: app })
      }
    }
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

export function resolveScreenPoint(
  x: number,
  y: number,
  args: Record<string, unknown>
): { x: number; y: number } {
  if (args.scope === 'desktop') {
    if (lastDesktopScreenshotMeta && lastDesktopScreenshotMeta.screenshotWidth > 0 && lastDesktopScreenshotMeta.screenshotHeight > 0) {
      const dipFactor = lastDesktopScreenshotMeta.scaleFactor && lastDesktopScreenshotMeta.scaleFactor > 0
        ? lastDesktopScreenshotMeta.scaleFactor
        : 1
      const logicalW = lastDesktopScreenshotMeta.screenWidth
        ? lastDesktopScreenshotMeta.screenWidth / dipFactor
        : lastDesktopScreenshotMeta.screenshotWidth
      const logicalH = lastDesktopScreenshotMeta.screenHeight
        ? lastDesktopScreenshotMeta.screenHeight / dipFactor
        : lastDesktopScreenshotMeta.screenshotHeight
      return {
        x: Math.round((x * logicalW) / lastDesktopScreenshotMeta.screenshotWidth),
        y: Math.round((y * logicalH) / lastDesktopScreenshotMeta.screenshotHeight),
      }
    }
    return { x, y }
  }
  const pid = typeof args.pid === 'number' ? args.pid : undefined
  const wid = typeof args.window_id === 'number' ? args.window_id : undefined
  if (pid === undefined || wid === undefined) {
    return { x, y }
  }
  const meta = windowMetaCache.get(`${pid}:${wid}`)
  if (!meta?.bounds) {
    return { x, y }
  }
  const scaleX =
    meta.screenshotWidth && meta.screenshotWidth > 0
      ? meta.bounds.width / meta.screenshotWidth
      : 1
  const scaleY =
    meta.screenshotHeight && meta.screenshotHeight > 0
      ? meta.bounds.height / meta.screenshotHeight
      : 1
  return {
    x: Math.round(meta.bounds.x + x * scaleX),
    y: Math.round(meta.bounds.y + y * scaleY),
  }
}

export function clearWindowAppNameCache(): void {
  windowAppNameCache.clear()
  windowMetaCache.clear()
  windowLastRawScreenshotCache.clear()
  zoomContextCache.clear()
  lastDesktopScreenshotMeta = null
}

export interface KeyboardScrollPlan {
  key: 'PageDown' | 'PageUp' | 'Down' | 'Up' | 'Left' | 'Right'
  repeatCount: number
  stepDelayMs: number
}

/**
 * 将滚动参数映射为纯键盘前台滚动计划（绝不移动真实物理鼠标）：
 * - by === 'page'（down/up）：PageDown / PageUp，重复 amount 次（默认 1，限幅 1–20）；
 * - left / right：Left / Right 方向键，重复 amount 次（默认 3，限幅 1–15）；
 * - by === 'line'（down/up）：小幅（amount < 8）走 Down / Up 方向键（默认 3 次），
 *   大幅（amount >= 8）折算为 PageDown / PageUp（round(amount / 8)，限幅 1–10）。
 */
export function buildKeyboardScrollPlan(args: Record<string, unknown>): KeyboardScrollPlan | null {
  const direction = typeof args.direction === 'string' ? args.direction : ''
  const isPage = args.by === 'page'
  const rawAmount =
    typeof args.amount === 'number' && Number.isFinite(args.amount) && args.amount >= 1
      ? Math.round(args.amount)
      : undefined

  if (direction === 'down' || direction === 'up') {
    if (isPage) {
      return {
        key: direction === 'down' ? 'PageDown' : 'PageUp',
        repeatCount: Math.max(1, Math.min(20, rawAmount ?? 1)),
        stepDelayMs: 50,
      }
    }
    const lineAmount = rawAmount ?? 3
    if (lineAmount >= 8) {
      return {
        key: direction === 'down' ? 'PageDown' : 'PageUp',
        repeatCount: Math.max(1, Math.min(10, Math.round(lineAmount / 8))),
        stepDelayMs: 50,
      }
    }
    return {
      key: direction === 'down' ? 'Down' : 'Up',
      repeatCount: Math.max(1, Math.min(15, lineAmount)),
      stepDelayMs: 35,
    }
  }

  if (direction === 'left' || direction === 'right') {
    return {
      key: direction === 'left' ? 'Left' : 'Right',
      repeatCount: Math.max(1, Math.min(15, rawAmount ?? 3)),
      stepDelayMs: 35,
    }
  }

  return null
}

async function executeKeyboardScroll(options: {
  client: CuaClientLike
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  plan: KeyboardScrollPlan
  direction: string
  targetPid?: number
  targetWindowId?: number
  signal?: AbortSignal
  timeoutMs: number
  reasonTag: 'page_key' | 'background_fallback'
}): Promise<{
  res: Awaited<ReturnType<CuaClientLike['callTool']>>
  sentCount: number
}> {
  const { client, sleepFn, plan, direction, targetPid, targetWindowId, signal, timeoutMs, reasonTag } = options
  let lastKeyRes: Awaited<ReturnType<CuaClientLike['callTool']>> = {
    success: false,
    content: '',
    error: 'keyboard scroll skipped',
  }
  let sentCount = 0
  for (let i = 0; i < plan.repeatCount; i++) {
    if (signal?.aborted) break
    lastKeyRes = await client.callTool(
      'press_key',
      stripUndefined({
        pid: targetPid,
        window_id: targetWindowId,
        key: plan.key,
        delivery_mode: 'foreground',
      }),
      { signal, timeoutMs }
    )
    if (!lastKeyRes.success) break
    sentCount++
    if (i + 1 < plan.repeatCount && !signal?.aborted) {
      await sleepFn(plan.stepDelayMs, signal)
    }
  }
  if (signal?.aborted || lastKeyRes.aborted) {
    return {
      sentCount,
      res: {
        success: false,
        content: '',
        error: lastKeyRes.aborted && lastKeyRes.error ? lastKeyRes.error : '操作已取消',
        aborted: true,
      },
    }
  }
  if (sentCount > 0) {
    const content =
      reasonTag === 'page_key'
        ? `Scrolled window ${direction} by page × ${sentCount} via foreground ${plan.key}.`
        : `Scrolled window ${direction} via foreground ${plan.key} × ${sentCount} (background scroll unavailable).`
    return {
      sentCount,
      res: { success: true, content },
    }
  }
  return {
    sentCount: 0,
    res: {
      success: false,
      content: lastKeyRes.content || '',
      error: lastKeyRes.error || '键盘滚动兜底失败',
    },
  }
}

/**
 * 校验发往指定窗口或桌面作用域的像素坐标是否越界。
 * cua-driver 收到超范围窗口坐标时会静默换算到屏幕其他区域导致误点，
 * 此处依据缓存的最近一次窗口（或桌面）截图宽高提前拦截。
 */
export function validateWindowCoordinateBounds(
  toolName: string,
  args: Record<string, unknown>,
  meta?: WindowMeta
): string | null {
  if (
    toolName !== 'cua_click' &&
    toolName !== 'cua_type_text' &&
    toolName !== 'cua_scroll' &&
    toolName !== 'cua_drag'
  ) {
    return null
  }
  const isDesktopScope = args.scope === 'desktop'
  if (!isDesktopScope && (typeof args.window_id !== 'number' || !Number.isFinite(args.window_id))) {
    return null
  }
  if (typeof args.element_token === 'string' && args.element_token.trim().length > 0) {
    return null
  }

  const points: Array<{ label: string; x: number; y: number }> = []
  if (toolName === 'cua_click' || toolName === 'cua_type_text' || toolName === 'cua_scroll') {
    if (typeof args.x === 'number' && typeof args.y === 'number') {
      points.push({ label: '坐标', x: args.x, y: args.y })
    }
  } else if (toolName === 'cua_drag') {
    if (typeof args.from_x === 'number' && typeof args.from_y === 'number') {
      points.push({ label: '起点坐标', x: args.from_x, y: args.from_y })
    }
    if (typeof args.to_x === 'number' && typeof args.to_y === 'number') {
      points.push({ label: '终点坐标', x: args.to_x, y: args.to_y })
    }
  }

  if (points.length === 0) return null

  const isFromZoom = args.from_zoom === true
  const targetMeta = isDesktopScope ? lastDesktopScreenshotMeta ?? undefined : meta
  const scopeName = isDesktopScope ? '桌面截图' : '目标窗口截图'
  const hasScreenshotSize =
    !isFromZoom &&
    typeof targetMeta?.screenshotWidth === 'number' &&
    targetMeta.screenshotWidth > 0 &&
    typeof targetMeta?.screenshotHeight === 'number' &&
    targetMeta.screenshotHeight > 0

  for (const pt of points) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return `${pt.label} (${String(pt.x)}, ${String(pt.y)}) 不是有效数字，已拦截。`
    }
    if (hasScreenshotSize) {
      const w = targetMeta!.screenshotWidth!
      const h = targetMeta!.screenshotHeight!
      if (pt.x < 0 || pt.x > w || pt.y < 0 || pt.y > h) {
        return `${pt.label} (${pt.x}, ${pt.y}) 超出${scopeName}范围（宽 ${w} × 高 ${h}，有效范围 x: 0..${w}, y: 0..${h}），已拦截以防误操作其他窗口。请核对最新截图尺寸后重试。`
      }
    } else if (pt.x < 0 || pt.y < 0) {
      return `${pt.label} (${pt.x}, ${pt.y}) 为负数，超出${isDesktopScope ? '桌面' : '目标窗口'}范围，已拦截以防误操作其他窗口。`
    }
  }
  return null
}

function lookupWindowMeta(pid: unknown, windowId: unknown): WindowMeta | undefined {
  if (typeof windowId !== 'number' || !Number.isFinite(windowId)) return undefined
  if (typeof pid === 'number' && Number.isFinite(pid)) {
    const exact = windowMetaCache.get(`${pid}:${windowId}`)
    if (exact) return exact
  }
  const suffix = `:${windowId}`
  for (const [k, v] of windowMetaCache.entries()) {
    if (k.endsWith(suffix)) return v
  }
  return undefined
}

/**
 * 当调用方仅传入 window_id 而漏传 pid 时，尝试从已观测窗口元数据缓存中反查唯一 pid，
 * 避免因缺少 pid 导致后台投递判断误降级为桌面级前台点击（抢占物理鼠标）。
 */
function resolveCachedPidForWindowId(windowId: unknown): number | undefined {
  if (typeof windowId !== 'number' || !Number.isFinite(windowId) || windowId <= 0) return undefined
  const suffix = `:${windowId}`
  let matchedPid: number | undefined
  for (const key of windowMetaCache.keys()) {
    if (!key.endsWith(suffix)) continue
    const pidPart = Number(key.slice(0, key.length - suffix.length))
    if (!Number.isFinite(pidPart) || pidPart <= 0) continue
    if (matchedPid !== undefined && matchedPid !== pidPart) {
      return undefined
    }
    matchedPid = pidPart
  }
  return matchedPid
}

function shouldKeepSnapshotWindow(
  pid: number,
  appName: string,
  bounds?: WindowBounds
): boolean {
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return false
  if (appName && IGNORED_SHELL_APPS.has(appName.trim().toLowerCase())) return false
  if (bounds && (bounds.width < MIN_DIFF_WINDOW_WIDTH || bounds.height < MIN_DIFF_WINDOW_HEIGHT)) {
    return false
  }
  return true
}

function extractSnapshotItem(rec: Record<string, unknown>, index: number): WindowSnapshotItem | null {
  const pid = typeof rec.pid === 'number' ? rec.pid : undefined
  const wid = typeof rec.window_id === 'number' ? rec.window_id : typeof rec.id === 'number' ? rec.id : undefined
  if (pid === undefined || wid === undefined || !Number.isFinite(pid) || !Number.isFinite(wid)) {
    return null
  }
  const appName =
    (typeof rec.app === 'string' && rec.app.trim()) ||
    (typeof rec.app_name === 'string' && rec.app_name.trim()) ||
    (typeof rec.owner_name === 'string' && rec.owner_name.trim()) ||
    (typeof rec.process_name === 'string' && rec.process_name.trim()) ||
    ''
  const title =
    (typeof rec.title === 'string' && rec.title.trim()) ||
    (typeof rec.window_title === 'string' && rec.window_title.trim()) ||
    (typeof rec.name === 'string' && rec.name.trim()) ||
    ''
  const bounds = parseBounds(rec.window_bounds ?? rec.bounds)
  if (!shouldKeepSnapshotWindow(pid, appName, bounds)) return null
  return {
    pid,
    windowId: wid,
    appName: appName || `pid:${pid}`,
    title,
    ...(bounds ? { bounds } : {}),
    index,
  }
}

export function parseWindowListSnapshot(
  content: string | undefined,
  structuredContent?: Record<string, unknown>
): WindowSnapshotItem[] {
  const result: WindowSnapshotItem[] = []
  const seen = new Set<string>()
  const pushItem = (item: WindowSnapshotItem | null): void => {
    if (!item) return
    const key = `${item.pid}:${item.windowId}`
    if (seen.has(key)) return
    seen.add(key)
    result.push({ ...item, index: result.length })
  }

  // 1. 优先读取 structuredContent.windows
  if (structuredContent && typeof structuredContent === 'object' && Array.isArray(structuredContent.windows)) {
    for (const raw of structuredContent.windows) {
      if (raw && typeof raw === 'object') {
        pushItem(extractSnapshotItem(raw as Record<string, unknown>, result.length))
      }
    }
    if (result.length > 0) return result
  }

  if (!content || !content.trim()) return result

  // 2. 兼容 JSON 字符串
  try {
    const parsed = JSON.parse(content) as unknown
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).windows)
        ? ((parsed as Record<string, unknown>).windows as unknown[])
        : []
    for (const raw of list) {
      if (raw && typeof raw === 'object') {
        pushItem(extractSnapshotItem(raw as Record<string, unknown>, result.length))
      }
    }
    if (result.length > 0) return result
  } catch {
    // 非 JSON 文本继续走文本行解析
  }

  // 3. 兼容 cua-driver list_windows 人类可读文本行：
  //    - Firefox (pid 73930) "标题" [window_id: 61811]
  const lineRe = /^-\s+(.+?)\s+\(pid\s+(\d+)\)(?:\s+"([^"]*)")?.*?\[window_id:\s*(\d+)\]/gm
  let match: RegExpExecArray | null
  while ((match = lineRe.exec(content)) !== null) {
    const appName = match[1].trim()
    const pid = Number(match[2])
    const title = (match[3] || '').trim()
    const wid = Number(match[4])
    if (!shouldKeepSnapshotWindow(pid, appName)) continue
    pushItem({
      pid,
      windowId: wid,
      appName: appName || `pid:${pid}`,
      title,
      index: result.length,
    })
  }

  return result
}

export function diffWindowSnapshots(
  before: WindowSnapshotItem[] | null | undefined,
  after: WindowSnapshotItem[] | null | undefined,
  targetPid?: number,
  targetWindowId?: number
): WindowChangeDiff | null {
  if (!before || !after || after.length === 0) return null
  const isTarget = (w: WindowSnapshotItem): boolean =>
    targetPid !== undefined && targetWindowId !== undefined && w.pid === targetPid && w.windowId === targetWindowId

  const beforeKeys = new Set(before.map((w) => `${w.pid}:${w.windowId}`))
  const added = after.filter((w) => !beforeKeys.has(`${w.pid}:${w.windowId}`) && !isTarget(w)).slice(0, 3)
  const addedKeys = new Set(added.map((w) => `${w.pid}:${w.windowId}`))

  const afterTop = after[0]
  const beforeTop = before[0]
  let promoted: WindowSnapshotItem | undefined
  if (
    afterTop &&
    !isTarget(afterTop) &&
    !addedKeys.has(`${afterTop.pid}:${afterTop.windowId}`) &&
    (!beforeTop || beforeTop.pid !== afterTop.pid || beforeTop.windowId !== afterTop.windowId)
  ) {
    promoted = afterTop
  }

  if (added.length === 0 && !promoted) return null
  return { added, ...(promoted ? { promoted } : {}) }
}

function formatSnapshotWindowLabel(w: WindowSnapshotItem): string {
  const shortTitle =
    w.title.length > 40 ? `${w.title.slice(0, 39)}…` : w.title
  const namePart = shortTitle ? `${w.appName}「${shortTitle}」` : w.appName
  return `${namePart} (pid ${w.pid}, window_id ${w.windowId})`
}

export function selectSameAppFollowUpWindow(
  diff: WindowChangeDiff,
  targetPid?: number,
  targetWindowId?: number
): Pick<ExtraFollowUpWindow, 'window' | 'kind'> | null {
  if (targetPid === undefined || !Number.isFinite(targetPid)) return null
  const addedSamePid = diff.added.find(
    (w) => w.pid === targetPid && (targetWindowId === undefined || w.windowId !== targetWindowId)
  )
  if (addedSamePid) {
    return { window: addedSamePid, kind: 'added' }
  }
  if (
    diff.promoted &&
    diff.promoted.pid === targetPid &&
    (targetWindowId === undefined || diff.promoted.windowId !== targetWindowId)
  ) {
    return { window: diff.promoted, kind: 'promoted' }
  }
  return null
}

export function formatWindowChangeNotice(
  diff: WindowChangeDiff,
  targetWindowId?: number,
  hasFollowUpScreenshot = false,
  extraWindow?: ExtraFollowUpWindow
): string {
  const parts: string[] = []
  if (diff.added.length > 0) {
    parts.push(`操作后新出现可见窗口 ${diff.added.map(formatSnapshotWindowLabel).join('、')}`)
  }
  if (diff.promoted) {
    parts.push(`操作后可见最前窗口切换为 ${formatSnapshotWindowLabel(diff.promoted)}`)
  }
  if (hasFollowUpScreenshot && targetWindowId !== undefined) {
    if (extraWindow) {
      const extraLabel = extraWindow.kind === 'added' ? '同应用新窗口' : '同应用置前窗口'
      const extraDimPart =
        extraWindow.width && extraWindow.height
          ? `，${Math.round(extraWindow.width)}×${Math.round(extraWindow.height)} px`
          : ''
      parts.push(
        `图 1 为原目标窗口 #${targetWindowId}；图 2 为${extraLabel} #${extraWindow.window.windowId}${extraDimPart}（图 2 像素坐标对应 window_id: ${extraWindow.window.windowId}）`
      )
    } else {
      parts.push(`当前附带的跟进截图仍为原目标窗口 #${targetWindowId}`)
    }
  }
  return `[窗口变化：${parts.join('；')}]`
}

function shouldDetectWindowChanges(toolName: string, args: Record<string, unknown>): boolean {
  if (typeof args.pid !== 'number' || typeof args.window_id !== 'number') return false
  if (toolName === 'cua_click' || toolName === 'cua_press_key') return true
  if (toolName === 'cua_window_action' && args.action === 'invoke_menu') return true
  return false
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
  getShowSubtitle: () => getCuaShowSubtitle(getConfigService()),
  getShowThinkingSubtitle: () => getCuaShowThinkingSubtitle(getConfigService()),
  getBannerOpacity: () => getCuaBannerOpacity(getConfigService()),
  applyScreenshotRuler: applyCoordinateRulerToDataUrl,
  compareScreenshots: computeScreenshotMeanDiff,
  listVisibleWindows: async (signal?: AbortSignal) => {
    const res = await cuaMcpClient.callTool(
      'list_windows',
      { on_screen_only: true },
      { signal, timeoutMs: WINDOW_DIFF_TIMEOUT_MS }
    )
    if (!res.success) return null
    cacheWindowAppNames(res.content, undefined, res.structuredContent)
    return parseWindowListSnapshot(res.content, res.structuredContent)
  },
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
  'intent',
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

const HOTKEY_MODIFIER_NAMES = new Set([
  'cmd',
  'command',
  'meta',
  'ctrl',
  'control',
  'alt',
  'option',
  'shift',
  'fn',
  'win',
  'super',
])

interface ZoomContext {
  windowId: number
  originX: number
  originY: number
  cropWidth: number
  cropHeight: number
  imageWidth: number
  imageHeight: number
}

const zoomContextCache = new Map<string, ZoomContext>()
const MAX_ZOOM_CONTEXT_CACHE = 20

function zoomCacheKey(pid: unknown, windowId: unknown): string | null {
  if (typeof windowId !== 'number' || !Number.isFinite(windowId) || windowId <= 0) return null
  if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) return `${pid}:${windowId}`
  return `:${windowId}`
}

function rememberZoomContext(pid: unknown, windowId: unknown, ctx: ZoomContext): void {
  const key = zoomCacheKey(pid, windowId) ?? `:${ctx.windowId}`
  if (zoomContextCache.size >= MAX_ZOOM_CONTEXT_CACHE && !zoomContextCache.has(key)) {
    const firstKey = zoomContextCache.keys().next().value
    if (firstKey !== undefined) zoomContextCache.delete(firstKey)
  }
  zoomContextCache.delete(key)
  zoomContextCache.set(key, ctx)
}

function lookupZoomContext(pid: unknown, windowId: unknown): ZoomContext | undefined {
  const exact = zoomCacheKey(pid, windowId)
  if (exact && zoomContextCache.has(exact)) return zoomContextCache.get(exact)
  if (typeof windowId === 'number' && Number.isFinite(windowId)) {
    const suffix = `:${windowId}`
    for (const [k, v] of zoomContextCache.entries()) {
      if (k.endsWith(suffix)) return v
    }
  }
  return undefined
}

export function splitHotkeyKeys(
  keys: unknown[]
): { key: string; modifiers: string[] } | { error: string } {
  const parts = keys.map((k) => String(k).trim()).filter(Boolean)
  if (parts.length === 0) return { error: 'cua_press_key 的 keys 不能为空' }
  const modifiers: string[] = []
  let key: string | undefined
  for (const part of parts) {
    if (HOTKEY_MODIFIER_NAMES.has(part.toLowerCase())) {
      modifiers.push(part)
    } else if (!key) {
      key = part
    } else {
      return { error: `cua_press_key 的 keys 只能包含一个非修饰键，收到 ${parts.join('+')}` }
    }
  }
  if (!key) {
    key = modifiers.pop()
  }
  if (!key) return { error: 'cua_press_key 的 keys 需要提供按键名' }
  return { key, modifiers }
}

export function remapFromZoomCoordinates(
  args: Record<string, unknown>
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (args.from_zoom !== true) {
    const { from_zoom: _fz, ...rest } = args
    return { ok: true, args: rest }
  }
  const ctx = lookupZoomContext(args.pid, args.window_id)
  if (!ctx) {
    return { ok: false, error: 'from_zoom: true 需要先对同一窗口调用 cua_zoom，再用放大图上的坐标点击或输入。' }
  }
  const scaleX = ctx.imageWidth > 0 ? ctx.cropWidth / ctx.imageWidth : 1
  const scaleY = ctx.imageHeight > 0 ? ctx.cropHeight / ctx.imageHeight : 1
  const next: Record<string, unknown> = { ...args, from_zoom: true }
  if (typeof args.x === 'number' && Number.isFinite(args.x)) {
    next.x = ctx.originX + args.x * scaleX
  }
  if (typeof args.y === 'number' && Number.isFinite(args.y)) {
    next.y = ctx.originY + args.y * scaleY
  }
  return { ok: true, args: next }
}

function normalizeZoomRegion(args: Record<string, unknown>):
  | { x: number; y: number; width: number; height: number }
  | { error: string } {
  const x1 = args.x1
  const y1 = args.y1
  const x2 = args.x2
  const y2 = args.y2
  if (
    typeof x1 !== 'number' || !Number.isFinite(x1) ||
    typeof y1 !== 'number' || !Number.isFinite(y1) ||
    typeof x2 !== 'number' || !Number.isFinite(x2) ||
    typeof y2 !== 'number' || !Number.isFinite(y2)
  ) {
    return { error: 'cua_zoom 需要数字类型的 x1、y1、x2、y2' }
  }
  const x = Math.min(x1, x2)
  const y = Math.min(y1, y2)
  const width = Math.abs(x2 - x1)
  const height = Math.abs(y2 - y1)
  if (width <= 0 || height <= 0) {
    return { error: 'cua_zoom 的矩形区域宽高必须大于 0' }
  }
  if (x < 0 || y < 0) {
    return { error: 'cua_zoom 的矩形区域不能超出窗口截图左上角' }
  }
  return { x, y, width, height }
}

const MCP_TOOLS_NEEDING_PID = new Set([
  'click',
  'type_text',
  'press_key',
  'scroll',
  'drag',
  'set_value',
  'get_window_state',
  'bring_to_front',
  'invoke_menu',
])

const MCP_TOOLS_ALLOWING_TOKEN_WITHOUT_PID = new Set([
  'click',
  'type_text',
  'press_key',
  'scroll',
  'drag',
  'set_value',
])

const MCP_TOOLS_ALLOWING_DESKTOP_SCOPE = new Set([
  'click',
  'scroll',
  'drag',
])

function missingDriverPidError(
  mcpTool: string,
  mcpArgs: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!MCP_TOOLS_NEEDING_PID.has(mcpTool)) return null
  if (
    platform !== 'darwin' &&
    mcpArgs.scope === 'desktop' &&
    MCP_TOOLS_ALLOWING_DESKTOP_SCOPE.has(mcpTool)
  ) {
    if (mcpTool === 'drag') {
      const hasDragPts =
        typeof mcpArgs.from_x === 'number' && Number.isFinite(mcpArgs.from_x) &&
        typeof mcpArgs.from_y === 'number' && Number.isFinite(mcpArgs.from_y) &&
        typeof mcpArgs.to_x === 'number' && Number.isFinite(mcpArgs.to_x) &&
        typeof mcpArgs.to_y === 'number' && Number.isFinite(mcpArgs.to_y)
      return hasDragPts ? null : 'scope: "desktop" 的拖拽需要提供数字类型的 from_x、from_y、to_x、to_y 坐标。'
    }
    const hasXY =
      typeof mcpArgs.x === 'number' && Number.isFinite(mcpArgs.x) &&
      typeof mcpArgs.y === 'number' && Number.isFinite(mcpArgs.y)
    return hasXY ? null : 'scope: "desktop" 需要提供基于最近一次 cua_desktop_state 截图的数字类型 x、y 坐标。'
  }
  if (typeof mcpArgs.pid === 'number' && Number.isFinite(mcpArgs.pid) && mcpArgs.pid > 0) return null
  const token = typeof mcpArgs.element_token === 'string' ? mcpArgs.element_token.trim() : ''
  if (token && MCP_TOOLS_ALLOWING_TOKEN_WITHOUT_PID.has(mcpTool)) return null
  if (platform !== 'darwin' && MCP_TOOLS_ALLOWING_DESKTOP_SCOPE.has(mcpTool)) {
    return '需要提供目标窗口 pid（可从 cua_list_windows 或 cua_window_state 获取）；若按最近一次 cua_desktop_state 整屏坐标操作，需显式传 scope: "desktop" 并省略 pid/window_id。'
  }
  return '需要提供目标窗口 pid。请先调用 cua_list_windows 或 cua_window_state 取得 pid 与 window_id 后再操作。'
}

/**
 * 格式化 clipboard_read 返回：从 structuredContent 中提取可用类型列表与纯文本正文。
 */
export function formatClipboardReadOutput(
  content: string,
  structuredContent?: Record<string, unknown>
): string {
  if (!structuredContent || typeof structuredContent !== 'object') {
    return content
  }
  const rawTypes = Array.isArray(structuredContent.types)
    ? structuredContent.types
    : Array.isArray(structuredContent.available_types)
      ? structuredContent.available_types
      : null
  const types = rawTypes ? rawTypes.filter((t): t is string => typeof t === 'string' && t.trim().length > 0) : null
  const hasTextField = 'text' in structuredContent
  if (!types && !hasTextField) {
    return content
  }

  const lines: string[] = []
  if (content.trim()) {
    lines.push(content.trim())
  }
  if (types) {
    lines.push(types.length > 0 ? `可用剪贴板格式（${types.length}）：${types.join(', ')}` : '可用剪贴板格式：无')
  }
  if (hasTextField) {
    const rawText = structuredContent.text
    if (typeof rawText === 'string') {
      if (rawText.length === 0) {
        lines.push('剪贴板文本：（空字符串）')
      } else if (rawText.length > MAX_CLIPBOARD_TEXT_CHARS) {
        lines.push(
          `剪贴板文本（共 ${rawText.length} 字符，已截断至前 ${MAX_CLIPBOARD_TEXT_CHARS} 字符）：\n${rawText.slice(0, MAX_CLIPBOARD_TEXT_CHARS)}`
        )
      } else {
        lines.push(`剪贴板文本：\n${rawText}`)
      }
    } else {
      lines.push('剪贴板文本：（当前剪贴板无纯文本内容）')
    }
  }
  return lines.join('\n')
}

/**
 * 判定驱动返回是否属于「动作已发送，但前台窗口发生切换/原窗口可能已关闭」的非错误结果。
 * 例如点击关闭对话框或应用窗口后，系统将下一层窗口（常见为宿主旗鱼）切到前台，
 * 驱动可能返回 isError: true + "the click was sent, and ... is in front now. It may have taken effect..."。
 */
export function isSentWithFocusChangeOutcome(res: {
  success: boolean
  aborted?: boolean
  content?: string
  error?: string
  structuredContent?: Record<string, unknown>
}): boolean {
  if (res.aborted || res.success) return false
  const sc = res.structuredContent
  if (sc && typeof sc === 'object' && sc.effect === 'refused') return false
  const msg = `${res.error || ''}\n${res.content || ''}`
  if (/\bnothing was done\b/i.test(msg)) return false
  return /\bwas sent\b/i.test(msg) && (/\bis in front now\b/i.test(msg) || /\bmay have taken effect\b/i.test(msg))
}

/**
 * 格式化跟进截图失败说明：区分目标窗口已关闭（window_not_found）与其他原因，
 * 并剔除驱动原文尾部带误导性的 "Nothing was done."。
 */
export function formatFollowUpScreenshotFailureNote(
  error: string | undefined,
  targetWindowId?: number
): { note: string; windowClosed: boolean } {
  const raw = (error || '').trim()
  if (/window_not_found|has no window_id|window\s+.*\s+not found/i.test(raw)) {
    const widLabel = targetWindowId !== undefined ? ` #${targetWindowId}` : ''
    return {
      windowClosed: true,
      note: `（动作已完成，跟进截图未获取：原目标窗口${widLabel} 已关闭或不再存在）`,
    }
  }
  const cleaned = raw.replace(/\.?\s*Nothing was done\.?\s*$/i, '').trim()
  return {
    windowClosed: false,
    note: `（动作已完成，跟进截图未获取：${cleaned || '窗口可能已关闭或切换'}）`,
  }
}

export function isOutsideScreenshotRegionError(res: {
  success: boolean
  aborted?: boolean
  content?: string
  error?: string
}): boolean {
  if (res.success || res.aborted) return false
  const msg = `${res.error || ''}\n${res.content || ''}`
  return /point lies outside the screenshot region/i.test(msg)
}

/**
 * 判定 launch_app 是否需要进一步比对可见窗口列表追踪托管窗口
 * （如 Win11 UWP 应用经由 calc.exe stub 启动后原进程立即退出，窗口交由 ApplicationFrameHost 托管）。
 */
export function shouldTrackLaunchedWindow(res: {
  success: boolean
  content?: string
  structuredContent?: Record<string, unknown>
}): boolean {
  if (!res.success) return false
  const content = res.content || ''
  if (/\bhas already exited\b|\balready exited\b|\bmay have failed to start\b/i.test(content)) {
    return true
  }
  const sc = res.structuredContent
  if (sc && typeof sc === 'object' && Array.isArray(sc.windows) && sc.windows.length === 0) {
    return true
  }
  return false
}

/**
 * 对特定高频易误解的驱动错误补充客观成因说明，避免模型误判窗口不可交互。
 */
export function enhanceCuaDriverError(
  toolName: string,
  rawErr: string,
  structuredContent?: Record<string, unknown>
): string {
  if (!rawErr) return rawErr
  if (toolName === 'cua_type_text') {
    const code =
      structuredContent && typeof structuredContent === 'object'
        ? String(structuredContent.code ?? (structuredContent.error as Record<string, unknown> | undefined)?.code ?? '')
        : ''
    const isInputQueueError =
      (/foreground_unavailable/i.test(rawErr) || code === 'foreground_unavailable') &&
      /input queue|pace the text|attach to the window/i.test(rawErr)
    if (isInputQueueError) {
      return `${rawErr}\n（说明：仅无法挂接该窗口的输入队列做文本节拍，常见于 UWP 或托管窗口，不代表窗口不可交互；可改用 cua_press_key 逐键输入，或通过 cua_clipboard 写入文本后发送粘贴快捷键）`
    }
  }
  return rawErr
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
  if (args.scope === 'desktop') return false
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

function extractScreenshotDimensions(
  structuredContent?: Record<string, unknown>,
  content?: string
): { width?: number; height?: number } {
  let w = typeof structuredContent?.screenshot_width === 'number' ? structuredContent.screenshot_width : undefined
  let h = typeof structuredContent?.screenshot_height === 'number' ? structuredContent.screenshot_height : undefined
  if ((!w || !h) && content) {
    const wm = content.match(/screenshot_width["']?\s*[:=]\s*(\d+)/i)
    const hm = content.match(/screenshot_height["']?\s*[:=]\s*(\d+)/i)
    if (wm && hm) {
      w = Number(wm[1])
      h = Number(hm[1])
    } else {
      const dm = content.match(/(\d{2,5})\s*[x×]\s*(\d{2,5})\s*px/i)
      if (dm) {
        w = Number(dm[1])
        h = Number(dm[2])
      }
    }
  }
  if (w && h && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: Math.round(w), height: Math.round(h) }
  }
  return {}
}

function formatScaleDetail(
  width: number,
  height: number,
  kind: 'window' | 'follow_up' | 'desktop',
  structuredContent?: Record<string, unknown>
): string {
  let origW: number | undefined
  let origH: number | undefined
  if (kind === 'desktop') {
    if (typeof structuredContent?.screen_width === 'number' && structuredContent.screen_width > 0) {
      origW = Math.round(structuredContent.screen_width)
    } else if (
      typeof structuredContent?.screenshot_original_width === 'number' &&
      structuredContent.screenshot_original_width > 0
    ) {
      origW = Math.round(structuredContent.screenshot_original_width)
    }
    if (typeof structuredContent?.screen_height === 'number' && structuredContent.screen_height > 0) {
      origH = Math.round(structuredContent.screen_height)
    } else if (
      typeof structuredContent?.screenshot_original_height === 'number' &&
      structuredContent.screenshot_original_height > 0
    ) {
      origH = Math.round(structuredContent.screenshot_original_height)
    }
  } else {
    if (
      typeof structuredContent?.screenshot_original_width === 'number' &&
      structuredContent.screenshot_original_width > 0 &&
      typeof structuredContent?.screenshot_original_height === 'number' &&
      structuredContent.screenshot_original_height > 0
    ) {
      origW = Math.round(structuredContent.screenshot_original_width)
      origH = Math.round(structuredContent.screenshot_original_height)
    } else {
      const bounds = parseBounds(structuredContent?.window_bounds ?? structuredContent?.bounds)
      if (bounds) {
        origW = Math.round(bounds.width)
        origH = Math.round(bounds.height)
      }
    }
  }

  const ratio = origW && origW > 0 ? origW / width : undefined
  if (origW && origH && ratio && ratio > 1.03) {
    const originLabel = kind === 'desktop' ? '原屏' : '原窗口'
    return `（${originLabel} ${origW}×${origH} px，缩放 ${ratio.toFixed(2)}×）`
  }
  return ''
}

export function formatScreenshotScaleMeta(
  kind: 'window' | 'follow_up' | 'desktop',
  structuredContent?: Record<string, unknown>,
  content?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const { width, height } = extractScreenshotDimensions(structuredContent, content)
  if (!width || !height) return ''
  const scaleDetail = formatScaleDetail(width, height, kind, structuredContent)
  if (kind === 'desktop') {
    const coordHint =
      platform === 'darwin'
        ? '仅用于画面定位，macOS 不支持 scope: "desktop" 指针点击'
        : 'scope: "desktop" 像素坐标以此截图尺寸为基准'
    return `[桌面截图：${width}×${height} px${scaleDetail}，${coordHint}]`
  }
  if (kind === 'window') {
    return `[窗口截图：${width}×${height} px${scaleDetail}，窗口内像素坐标以此截图尺寸为基准]`
  }
  return `[操作后窗口截图：${width}×${height} px${scaleDetail}，窗口内像素坐标以此截图尺寸为基准]`
}

export function formatFollowUpScreenshotMeta(
  structuredContent?: Record<string, unknown>,
  content?: string
): string {
  return formatScreenshotScaleMeta('follow_up', structuredContent, content)
}

const BACKGROUND_REFUSAL_CODES = new Set([
  'background_unavailable',
  'select_menu_would_raise_window',
  'target_focus_unconfirmed',
  'drag_and_drop_session',
])

/**
 * 判断底层 MCP 动作是否属于指针类操作（在 macOS 上走 foreground 会移动用户真实物理鼠标）。
 * 纯键盘（press_key/hotkey、无坐标 type_text）与纯无障碍（invoke_menu/set_value）不属于指针操作。
 */
export function isPointerMcpAction(mcpTool: string, args: Record<string, unknown>): boolean {
  if (
    mcpTool === 'click' ||
    mcpTool === 'double_click' ||
    mcpTool === 'right_click' ||
    mcpTool === 'drag' ||
    mcpTool === 'scroll'
  ) {
    return true
  }
  if (mcpTool === 'type_text') {
    const hasX = typeof args.x === 'number' && Number.isFinite(args.x)
    const hasY = typeof args.y === 'number' && Number.isFinite(args.y)
    return hasX || hasY
  }
  return false
}

/**
 * 判断底层 MCP 动作是否属于纯键盘操作（press_key、hotkey，以及无 x/y 坐标的 type_text）。
 * 纯键盘操作在 macOS 上即使走 foreground 也不会移动用户真实物理鼠标。
 */
export function isPureKeyboardMcpAction(mcpTool: string, args: Record<string, unknown>): boolean {
  if (mcpTool === 'press_key' || mcpTool === 'hotkey') {
    return true
  }
  if (mcpTool === 'type_text') {
    return !isPointerMcpAction('type_text', args)
  }
  return false
}

/**
 * 校验 macOS 指针类操作是否具备安全的后台窗口/元素目标上下文。
 * 拦截 scope:"desktop"、带修饰键点击，以及缺少 pid/window_id 且无 element_token 的指针调用，
 * 防止驱动退回桌面物理指针而移动用户真实鼠标。非 macOS 平台不拦截。
 */
export function validateMacosPointerTarget(
  mcpTool: string,
  args: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'darwin') return null
  if (!isPointerMcpAction(mcpTool, args)) return null

  if (args.scope === 'desktop') {
    return 'macOS 下不执行桌面级（scope: "desktop"）指针操作，以免移动真实鼠标。请先用 cua_list_windows / cua_window_state 获取目标窗口的 pid 与 window_id，或改用 element_token 与键盘操作。'
  }
  if (typeof args.modifier === 'string' && args.modifier.trim().length > 0) {
    return 'macOS 下不支持带修饰键的指针操作，以免移动真实鼠标。请改用无修饰键的窗口点击、element_token 或键盘快捷键。'
  }

  const hasPid = typeof args.pid === 'number' && Number.isFinite(args.pid) && args.pid > 0
  const hasWindowId = typeof args.window_id === 'number' && Number.isFinite(args.window_id) && args.window_id > 0
  const hasElementToken = typeof args.element_token === 'string' && args.element_token.trim().length > 0

  if (mcpTool === 'drag') {
    if (!hasPid || !hasWindowId) {
      return 'macOS 下拖拽需要同时提供目标窗口的 pid 与 window_id，以免移动真实鼠标。请先用 cua_list_windows / cua_window_state 定位目标窗口。'
    }
    return null
  }

  if (!hasElementToken && (!hasPid || !hasWindowId)) {
    return 'macOS 下指针操作需要提供目标窗口的 pid 与 window_id，或提供 element_token，以免落回桌面移动真实鼠标。请先用 cua_list_windows / cua_window_state 定位目标窗口，或改用键盘/无障碍操作。'
  }
  return null
}

/**
 * 判断当前交互调用是否具备 cua-driver 后台 PID/AX 投递条件（不移动真实物理鼠标）。
 * 仅 macOS（darwin）内置 SkyLight SLEventPostToPid 后台投递机制；
 * 桌面级无目标窗口调用（scope:"desktop"）以及带 modifier 的点击不走后台。
 */
export function canUseBackgroundDelivery(
  mcpTool: string,
  args: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin') return false
  if (args.scope === 'desktop') return false
  if (typeof args.modifier === 'string' && args.modifier.trim().length > 0) return false

  const hasPid = typeof args.pid === 'number' && Number.isFinite(args.pid) && args.pid > 0
  const hasWindowId = typeof args.window_id === 'number' && Number.isFinite(args.window_id) && args.window_id > 0
  const hasElementToken = typeof args.element_token === 'string' && args.element_token.trim().length > 0

  if (mcpTool === 'drag') {
    return hasPid && hasWindowId
  }
  if (isPointerMcpAction(mcpTool, args)) {
    return (hasPid && hasWindowId) || hasElementToken
  }
  return hasPid || hasElementToken
}

/**
 * 判断一次后台投递拒绝是否由旗鱼自身浮层/胶囊窗口遮挡同进程目标引起（macOS target_occluded）。
 * 命中时应临时将自身浮层设为透明并继续走 background 投递，而非降级到 foreground 抢物理鼠标。
 */
export function isSelfOverlayOcclusion(
  res: {
    success: boolean
    aborted?: boolean
    structuredContent?: Record<string, unknown>
  },
  ownPid: number = process.pid
): boolean {
  if (res.aborted || res.success) return false
  const sc = res.structuredContent
  if (!sc || typeof sc !== 'object') return false
  return sc.code === 'target_occluded' && sc.covering_pid === ownPid
}

/**
 * 判断一次后台投递调用是否应自动单步降级（非指针动作降级回 foreground，macOS 滚轮切换纯键盘兜底）。
 * 仅在明确失败（非取消）或驱动返回结构化拒绝（effect:"refused" / 后台不可用错误码）时触发，
 * 避免对已投递但无 read-back（effect:"unverifiable"）的动作重复触发副作用。
 */
export function shouldFallbackToForeground(res: {
  success: boolean
  aborted?: boolean
  structuredContent?: Record<string, unknown>
}): boolean {
  if (res.aborted) return false
  if (!res.success) return true
  const sc = res.structuredContent
  if (!sc || typeof sc !== 'object') return false
  if (sc.effect === 'refused') return true
  const codeCandidates = [sc.error, sc.code, sc.status, sc.reason]
  for (const c of codeCandidates) {
    if (typeof c === 'string' && BACKGROUND_REFUSAL_CODES.has(c)) {
      return true
    }
  }
  return false
}

/**
 * 清理 cua-driver 后台投递回执中自带的 `retry/re-call with delivery_mode:"foreground"` 模板提示语，
 * 避免模型误以为需要切到 foreground 抢物理鼠标。
 */
export function sanitizeBackgroundDeliveryHint(content: string): string {
  if (!content) return content
  return content
    .replace(/;\s*retry with delivery_mode:\s*"foreground"\s+if nothing changed/gi, '')
    .replace(/,?\s*and\s+retry with delivery_mode:\s*"foreground"\s+if nothing changed\.?/gi, '')
    .replace(/\s*If the window shows no change,\s*retry with delivery_mode:\s*"foreground"[^.]*\.?/gi, '')
    .replace(/\s*retry with delivery_mode:\s*"foreground"\s+if nothing changed\.?/gi, '')
    .replace(/,?\s*and\s+re-call with delivery_mode:\s*"foreground"\s+if it didn't\.?/gi, '')
    .replace(/\s*re-call with delivery_mode:\s*"foreground"\s+if it didn't\.?/gi, '')
    .trim()
}

interface ResolvedDelivery {
  args: Record<string, unknown>
  effectiveDeliveryMode: CuaDeliveryMode
  /** 是否主动优先使用后台投递（仅非指针动作在失败/拒绝时允许单步降级回 foreground） */
  canFallbackToForeground: boolean
}

function withResolvedDeliveryMode(
  mcpTool: string,
  args: Record<string, unknown>,
  platform: NodeJS.Platform
): ResolvedDelivery {
  const cleaned = stripFollowUpOptions(args)

  // macOS 指针类动作严禁走 foreground（即使模型显式传 delivery_mode:"foreground" 也强制走 background，
  // 且禁止自动单步降级到 foreground），确保绝不移动用户真实物理鼠标。
  if (platform === 'darwin' && isPointerMcpAction(mcpTool, cleaned)) {
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'background',
      }),
      effectiveDeliveryMode: 'background',
      canFallbackToForeground: false,
    }
  }

  // 非指针动作（纯键盘 press_key/hotkey、无坐标 type_text、纯 AX invoke_menu）或非 macOS 平台：
  if (cleaned.delivery_mode === 'background') {
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'background',
      }),
      effectiveDeliveryMode: 'background',
      canFallbackToForeground: false,
    }
  }
  if (cleaned.delivery_mode === 'foreground') {
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'foreground',
      }),
      effectiveDeliveryMode: 'foreground',
      canFallbackToForeground: false,
    }
  }
  // macOS 下具备 window_id 的纯键盘操作默认走 foreground（不移动真实物理鼠标，且可直达系统 XPC 面板与 Electron 窗口）；
  // 不具备 window_id（如仅传 element_token 或仅传 pid）时保留 background + 降级逻辑，避免触发驱动 Requires window_id 拒绝。
  if (platform === 'darwin' && isPureKeyboardMcpAction(mcpTool, cleaned)) {
    const hasWindowId =
      typeof cleaned.window_id === 'number' && Number.isFinite(cleaned.window_id) && cleaned.window_id > 0
    if (hasWindowId) {
      return {
        args: stripUndefined({
          ...cleaned,
          delivery_mode: 'foreground',
        }),
        effectiveDeliveryMode: 'foreground',
        canFallbackToForeground: false,
      }
    }
  }
  if (canUseBackgroundDelivery(mcpTool, cleaned, platform)) {
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'background',
      }),
      effectiveDeliveryMode: 'background',
      canFallbackToForeground: true,
    }
  }
  return {
    args: stripUndefined({
      ...cleaned,
      delivery_mode: 'foreground',
    }),
    effectiveDeliveryMode: 'foreground',
    canFallbackToForeground: false,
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

function bannerKeyBrief(key: string): string {
  const trimmed = key.trim()
  const lower = trimmed.toLowerCase()
  const brief: Record<string, string> = {
    return: '回车',
    enter: '回车',
    escape: 'Esc',
    esc: 'Esc',
    space: '空格',
    tab: 'Tab',
    backspace: '退格',
    delete: '删除',
    pagedown: '下翻',
    page_down: '下翻',
    pageup: '上翻',
    page_up: '上翻',
  }
  return brief[lower] ?? trimmed.slice(0, 4)
}

function bannerHotkeyBrief(keys: unknown[]): string {
  return keys
    .map((k) => {
      const s = String(k).trim()
      const lower = s.toLowerCase()
      return MODIFIER_LABEL_MAP[lower] ?? bannerKeyBrief(s)
    })
    .join('+')
    .slice(0, 8)
}

const MAX_BANNER_INTENT_LEN = 18

function normalizeBannerIntent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > MAX_BANNER_INTENT_LEN
    ? `${cleaned.slice(0, MAX_BANNER_INTENT_LEN - 1)}…`
    : cleaned
}

/** 生成胶囊主文案：优先展示模型提供的简短操作意图，未提供时退回默认短语 */
export function buildToolBannerStatus(
  toolName: string,
  args: Record<string, unknown>,
  kind: 'view' | 'operate' | 'background' = 'operate'
): string {
  const customIntent = normalizeBannerIntent(args.intent)
  if (customIntent) return customIntent
  switch (toolName) {
    case 'cua_list_windows':
      return '列出窗口'
    case 'cua_window_state':
      return '查看画面'
    case 'cua_desktop_state':
      return '查看桌面'
    case 'cua_zoom':
      return '放大查看'
    case 'cua_click': {
      const clickType = args.click_type
      if (clickType === 'double') return '双击目标'
      if (clickType === 'right') return '右键点击'
      return '点击目标'
    }
    case 'cua_type_text':
      return '输入文字'
    case 'cua_set_value':
      return '填写内容'
    case 'cua_press_key': {
      if (Array.isArray(args.keys) && args.keys.length > 0) {
        return `快捷键 ${bannerHotkeyBrief(args.keys)}`
      }
      if (typeof args.key === 'string' && args.key.trim()) {
        return `按键 ${bannerKeyBrief(args.key)}`
      }
      return '发送按键'
    }
    case 'cua_scroll':
      return '滚动页面'
    case 'cua_drag':
      return '拖拽目标'
    case 'cua_batch':
      return '连续操作'
    case 'cua_window_action': {
      const action = args.action
      if (action === 'launch') return '启动应用'
      if (action === 'bring_to_front') return '窗口置前'
      if (action === 'invoke_menu') return '触发菜单'
      if (action === 'verify_state') return '验证窗口'
      return '窗口操作'
    }
    case 'cua_clipboard':
      return args.action === 'read' ? '读取剪贴板' : '写入剪贴板'
    case 'cua_annotate':
      return args.action === 'clear' ? '清除指路' : '绘制指路'
    default:
      return kind === 'view' ? '正在查看' : kind === 'background' ? '后台操作' : '正在操作'
  }
}

function formatThinkingBanner(elapsedSec: number): string {
  return elapsedSec > 0 ? `思考中 (${elapsedSec}s)…` : '思考中…'
}

function formatWaitingBanner(elapsedSec: number): string {
  return elapsedSec > 0 ? `识别画面 (${elapsedSec}s)…` : '准备下一步…'
}

interface MappedMcpCall {
  mcpTool: string
  mcpArgs: Record<string, unknown>
  stepLabel: string
  effectiveDeliveryMode?: CuaDeliveryMode
  canFallbackToForeground?: boolean
}

function mapToolToMcp(
  toolName: string,
  args: Record<string, unknown>,
  platform: NodeJS.Platform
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

    case 'cua_zoom': {
      if (typeof args.pid !== 'number' || !Number.isFinite(args.pid) || args.pid <= 0) {
        return { error: 'cua_zoom 需要数字类型的 pid' }
      }
      if (typeof args.window_id !== 'number' || !Number.isFinite(args.window_id)) {
        return { error: 'cua_zoom 需要数字类型的 window_id' }
      }
      const region = normalizeZoomRegion(args)
      if ('error' in region) return region
      const meta = lookupWindowMeta(args.pid, args.window_id)
      const coordinateSpace =
        typeof meta?.screenshotWidth === 'number' &&
        meta.screenshotWidth > 0 &&
        typeof meta?.screenshotHeight === 'number' &&
        meta.screenshotHeight > 0
          ? { width: meta.screenshotWidth, height: meta.screenshotHeight }
          : undefined
      if (
        coordinateSpace &&
        (region.x + region.width > coordinateSpace.width || region.y + region.height > coordinateSpace.height)
      ) {
        return {
          error: `cua_zoom 区域超出最近一次窗口截图范围（宽 ${coordinateSpace.width} × 高 ${coordinateSpace.height}）`,
        }
      }
      return {
        mcpTool: 'get_window_state',
        mcpArgs: stripUndefined({
          pid: args.pid,
          window_id: args.window_id,
          include_screenshot: true,
          include_accessibility_tree: false,
          region,
          coordinate_space: coordinateSpace,
          max_image_dimension: 0,
        }),
        stepLabel: targetLabel ? `放大查看${targetLabel}区域` : `放大截取窗口 #${args.window_id} 区域`,
      }
    }

    case 'cua_click': {
      const clickType = args.click_type === 'double' || args.click_type === 'right' ? args.click_type : 'single'
      const mcpTool = 'click'
      const { click_type: _ct, from_zoom: _fz, ...rest } = args
      const pointerErr = validateMacosPointerTarget(mcpTool, rest, platform)
      if (pointerErr) return { error: pointerErr }
      const normalizedRest =
        platform !== 'darwin' && rest.scope === 'desktop'
          ? (() => {
              const { pid: _p, window_id: _w, ...desktopRest } = rest
              return desktopRest
            })()
          : rest
      const resolved = withResolvedDeliveryMode(mcpTool, normalizedRest, platform)
      const actionVerb = clickType === 'double' ? '双击' : clickType === 'right' ? '右键点击' : '点击'
      return {
        mcpTool,
        mcpArgs: stripUndefined({
          ...resolved.args,
          ...(clickType === 'double' ? { count: 2 } : {}),
          ...(clickType === 'right' ? { button: 'right' } : {}),
        }),
        stepLabel: targetLabel ? `${actionVerb}${targetLabel}元素` : `${actionVerb}桌面元素`,
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        canFallbackToForeground: resolved.canFallbackToForeground,
      }
    }

    case 'cua_type_text': {
      if (typeof args.text !== 'string') {
        return { error: 'cua_type_text 需要提供 text 参数' }
      }
      const { from_zoom: _fz, ...typeArgs } = args
      const pointerErr = validateMacosPointerTarget('type_text', typeArgs, platform)
      if (pointerErr) return { error: pointerErr }
      const resolved = withResolvedDeliveryMode('type_text', typeArgs, platform)
      return {
        mcpTool: 'type_text',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `向${targetLabel}输入文本` : '向桌面窗口输入文本',
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        canFallbackToForeground: resolved.canFallbackToForeground,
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
        const split = splitHotkeyKeys(args.keys)
        if ('error' in split) return split
        const { key: _k, keys: _ks, ...rest } = args
        const resolved = withResolvedDeliveryMode(
          'press_key',
          { ...rest, key: split.key, ...(split.modifiers.length > 0 ? { modifiers: split.modifiers } : {}) },
          platform
        )
        return {
          mcpTool: 'press_key',
          mcpArgs: resolved.args,
          stepLabel: targetLabel
            ? `在${targetLabel}发送快捷键 ${formatHotkeyLabel(args.keys)}`
            : `发送快捷键 ${formatHotkeyLabel(args.keys)}`,
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          canFallbackToForeground: resolved.canFallbackToForeground,
        }
      }
      if (typeof args.key === 'string' && args.key.trim()) {
        const { keys: _ks, ...rest } = args
        const resolved = withResolvedDeliveryMode('press_key', rest, platform)
        return {
          mcpTool: 'press_key',
          mcpArgs: resolved.args,
          stepLabel: targetLabel
            ? `在${targetLabel}按下${formatSingleKeyLabel(args.key)}`
            : `按下${formatSingleKeyLabel(args.key)}`,
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          canFallbackToForeground: resolved.canFallbackToForeground,
        }
      }
      return { error: 'cua_press_key 需要提供 key 或 keys 参数' }
    }

    case 'cua_scroll': {
      const pointerErr = validateMacosPointerTarget('scroll', args, platform)
      if (pointerErr) return { error: pointerErr }
      const normalizedScroll =
        platform !== 'darwin' && args.scope === 'desktop'
          ? (() => {
              const { pid: _p, window_id: _w, ...desktopRest } = args
              return desktopRest
            })()
          : args
      const resolved = withResolvedDeliveryMode('scroll', normalizedScroll, platform)
      const dirMap: Record<string, string> = { up: '上', down: '下', left: '左', right: '右' }
      const dirLabel = dirMap[String(args.direction || '')] ?? String(args.direction || '')
      return {
        mcpTool: 'scroll',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `向${dirLabel}滚动${targetLabel}` : `向${dirLabel}滚动窗口`,
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        canFallbackToForeground: resolved.canFallbackToForeground,
      }
    }

    case 'cua_drag': {
      const pointerErr = validateMacosPointerTarget('drag', args, platform)
      if (pointerErr) return { error: pointerErr }
      const normalizedDrag =
        platform !== 'darwin' && args.scope === 'desktop'
          ? (() => {
              const { pid: _p, window_id: _w, ...desktopRest } = args
              return desktopRest
            })()
          : args
      const resolved = withResolvedDeliveryMode('drag', normalizedDrag, platform)
      return {
        mcpTool: 'drag',
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `在${targetLabel}拖拽` : '在桌面窗口拖拽',
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        canFallbackToForeground: resolved.canFallbackToForeground,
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
        }
      }
      if (action === 'invoke_menu') {
        const resolved = withResolvedDeliveryMode(
          'invoke_menu',
          { pid: args.pid, window_id: args.window_id, path: args.path, delivery_mode: args.delivery_mode },
          platform
        )
        return {
          mcpTool: 'invoke_menu',
          mcpArgs: resolved.args,
          stepLabel: '触发应用菜单',
          effectiveDeliveryMode: resolved.effectiveDeliveryMode,
          canFallbackToForeground: resolved.canFallbackToForeground,
        }
      }
      if (action === 'verify_state') {
        return { error: 'verify_state 由执行器本地轮询窗口状态，不应映射到底层驱动' }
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

function normalizeScrollHighlightDirection(raw: unknown): CuaOverlayScrollDirection | undefined {
  return raw === 'up' || raw === 'down' || raw === 'left' || raw === 'right' ? raw : undefined
}

function buildActionHighlightItems(
  toolName: string,
  args: Record<string, unknown>,
  color: 'accent' | 'blue' = 'accent'
): CuaOverlayAnnotationItem[] {
  // from_zoom 传入的是 cua_zoom 放大图自身像素坐标（含驱动自动留白），不能直接按整窗坐标换算屏幕落点
  if (args.from_zoom === true) {
    return []
  }
  if (toolName === 'cua_scroll') {
    const scrollDirection = normalizeScrollHighlightDirection(args.direction)
    if (
      typeof args.x === 'number' &&
      Number.isFinite(args.x) &&
      typeof args.y === 'number' &&
      Number.isFinite(args.y)
    ) {
      const pt = resolveScreenPoint(args.x, args.y, args)
      return [
        {
          type: 'circle',
          x: pt.x,
          y: pt.y,
          radius: 38,
          color,
          ...(scrollDirection ? { scrollDirection } : {}),
        },
      ]
    }
    const pid = typeof args.pid === 'number' ? args.pid : undefined
    const wid = typeof args.window_id === 'number' ? args.window_id : undefined
    const bounds = pid !== undefined && wid !== undefined ? windowMetaCache.get(`${pid}:${wid}`)?.bounds : undefined
    if (bounds) {
      return [
        {
          type: 'circle',
          x: Math.round(bounds.x + bounds.width / 2),
          y: Math.round(bounds.y + bounds.height / 2),
          radius: 38,
          color,
          ...(scrollDirection ? { scrollDirection } : {}),
        },
      ]
    }
    return []
  }
  if (
    (toolName === 'cua_click' || toolName === 'cua_type_text') &&
    typeof args.x === 'number' &&
    typeof args.y === 'number'
  ) {
    const pt = resolveScreenPoint(args.x, args.y, args)
    return [{ type: 'circle', x: pt.x, y: pt.y, radius: 38, color }]
  }
  if (
    toolName === 'cua_drag' &&
    typeof args.from_x === 'number' &&
    typeof args.from_y === 'number' &&
    typeof args.to_x === 'number' &&
    typeof args.to_y === 'number'
  ) {
    const fromPt = resolveScreenPoint(args.from_x, args.from_y, args)
    const toPt = resolveScreenPoint(args.to_x, args.to_y, args)
    return [
      {
        type: 'arrow',
        from_x: fromPt.x,
        from_y: fromPt.y,
        to_x: toPt.x,
        to_y: toPt.y,
        color,
      },
    ]
  }
  return []
}

/**
 * 为有明确屏幕目标坐标的交互动作规划独立虚拟鼠标的移动步骤。
 * 后台纯 AX（带 element_token）或 from_zoom / 无目标坐标动作返回空数组，不乱动虚拟光标。
 */
export function buildCursorMovesForTool(
  toolName: string,
  args: Record<string, unknown>,
  color: 'accent' | 'blue' = 'accent'
): CuaCursorMoveOptions[] {
  if (args.from_zoom === true) {
    return []
  }
  const hasElementToken = typeof args.element_token === 'string' && args.element_token.trim().length > 0
  if (hasElementToken) {
    return []
  }

  if (toolName === 'cua_drag') {
    if (
      typeof args.from_x === 'number' && Number.isFinite(args.from_x) &&
      typeof args.from_y === 'number' && Number.isFinite(args.from_y) &&
      typeof args.to_x === 'number' && Number.isFinite(args.to_x) &&
      typeof args.to_y === 'number' && Number.isFinite(args.to_y)
    ) {
      const fromPt = resolveScreenPoint(args.from_x, args.from_y, args)
      const toPt = resolveScreenPoint(args.to_x, args.to_y, args)
      // 拖拽两段：先滑到起点，再握持并沿直线拖到终点（时长由 DSH 开方距离公式自动计算）
      return [
        { x: fromPt.x, y: fromPt.y, action: 'move', color },
        { x: toPt.x, y: toPt.y, fromX: fromPt.x, fromY: fromPt.y, action: 'drag', color },
      ]
    }
    return []
  }

  if (toolName === 'cua_click' || toolName === 'cua_type_text') {
    if (
      typeof args.x === 'number' && Number.isFinite(args.x) &&
      typeof args.y === 'number' && Number.isFinite(args.y)
    ) {
      const pt = resolveScreenPoint(args.x, args.y, args)
      const action =
        toolName === 'cua_click'
          ? args.click_type === 'double'
            ? 'double_click'
            : args.click_type === 'right'
              ? 'right_click'
              : 'click'
          : 'click'
      return [{ x: pt.x, y: pt.y, action, color }]
    }
    return []
  }

  if (toolName === 'cua_scroll') {
    const scrollDirection = normalizeScrollHighlightDirection(args.direction)
    if (
      typeof args.x === 'number' && Number.isFinite(args.x) &&
      typeof args.y === 'number' && Number.isFinite(args.y)
    ) {
      const pt = resolveScreenPoint(args.x, args.y, args)
      return [
        {
          x: pt.x,
          y: pt.y,
          action: 'scroll',
          color,
          ...(scrollDirection ? { scrollDirection } : {}),
        },
      ]
    }
    const pid = typeof args.pid === 'number' ? args.pid : undefined
    const wid = typeof args.window_id === 'number' ? args.window_id : undefined
    const bounds = pid !== undefined && wid !== undefined ? windowMetaCache.get(`${pid}:${wid}`)?.bounds : undefined
    if (bounds) {
      return [
        {
          x: Math.round(bounds.x + bounds.width / 2),
          y: Math.round(bounds.y + bounds.height / 2),
          action: 'scroll',
          color,
          ...(scrollDirection ? { scrollDirection } : {}),
        },
      ]
    }
    return []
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
  const displayLabel = normalizeBannerIntent(args.intent) ?? stepLabel

  executor.addStep({
    type: 'tool_call',
    content: displayLabel,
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
    overlay.setCurrentAppTarget?.(null)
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

function ensureCuaSessionState(
  executor: ToolExecutorConfig,
  deps: CuaExecutorDeps
): { sessionState: CuaSessionState; usePersistentSession: boolean } {
  const usePersistentSession = Boolean(deps.overlay && executor.onRunFinished)
  let sessionState = sessionStates.get(executor)
  if (!sessionState) {
    sessionState = {
      activeCalls: 0,
      waitingForUserCount: 0,
      shownCaptionText: '',
      lastThinkingCaptionAt: 0,
      lastSpeakingCaptionAt: 0,
      speakingText: '',
      speakingUpdatedAt: 0,
      speakingHoldUntil: 0,
    }
    sessionStates.set(executor, sessionState)
    deps.overlay?.setCurrentAppTarget?.(null)
    deps.overlay?.setActiveTargetBounds?.(null)
  }
  if (deps.overlay && deps.getBannerOpacity) {
    deps.overlay.setBannerOpacity?.(deps.getBannerOpacity())
  }
  if (deps.overlay && executor.requestAbort) {
    deps.overlay.setSessionStopHandler?.(() => {
      executor.requestAbort?.()
    })
  }
  if (deps.overlay && executor.submitUserReply) {
    deps.overlay.setAskReplyHandler?.((text) => {
      executor.submitUserReply?.(text)
    })
  }
  if (deps.overlay) {
    const stateForHost = sessionState
    const overlayForHost = deps.overlay
    deps.overlay.setAskOpenHostHandler?.(() => {
      stateForHost.lastFrontedKey = undefined
      overlayForHost.restoreHostWindow?.()
    })
  }
  if (usePersistentSession && deps.overlay && executor.onRunFinished && !sessionState.unsubStream) {
    const overlayRef = deps.overlay
    const stateRef = sessionState
    const isShowSubtitle = () => Boolean(deps.getShowSubtitle?.())
    const isShowThinkingSubtitle = () => Boolean(deps.getShowThinkingSubtitle?.())
    if (executor.onUserWaitChange) {
      stateRef.unsubUserWait = executor.onUserWaitChange((event) => {
        if (event.waiting) {
          stateRef.waitingForUserCount++
          clearSpeakingTimer(stateRef)
          if (event.reason === 'asking') {
            overlayRef.setPersistentStatus({
              banner: '等待你回复',
              hint: '请在下方回复',
              tone: 'accent',
              pulse: true,
              canStop: false,
              suspendEscShortcut: true,
            })
            if (event.ask?.question) {
              overlayRef.showAskCard?.(event.ask)
            }
          } else {
            const isConfirm = event.reason === 'confirming'
            overlayRef.setPersistentStatus({
              banner: isConfirm ? '等待你确认' : '等待你输入',
              hint: isConfirm ? '请回旗鱼确认' : '请回旗鱼输入',
              tone: 'accent',
              pulse: true,
              canStop: false,
              suspendEscShortcut: true,
            })
            if (stateRef.lastFrontedKey) {
              stateRef.lastFrontedKey = undefined
              overlayRef.restoreHostWindow?.()
            }
          }
          return
        }
        stateRef.waitingForUserCount = Math.max(0, stateRef.waitingForUserCount - 1)
        if (event.reason === 'asking') {
          overlayRef.hideAskCard?.()
        }
        if (stateRef.waitingForUserCount === 0 && stateRef.activeCalls === 0) {
          overlayRef.setPersistentStatus({
            banner: '准备下一步…',
            tone: 'blue',
            pulse: true,
            canStop: true,
            suspendEscShortcut: false,
          })
        }
      })
    }
    if (executor.onStreamUpdate) {
      stateRef.unsubStream = executor.onStreamUpdate((update) => {
        if (stateRef.waitingForUserCount > 0) return
        const now = Date.now()
        const showSubtitle = isShowSubtitle()
        const showThinkingSubtitle = isShowThinkingSubtitle()
        if (update.phase === 'speaking' && update.text) {
          if (!showSubtitle) {
            return
          }
          stateRef.speakingText = update.text
          stateRef.speakingUpdatedAt = now
          stateRef.speakingHoldUntil = now + computeSpeakingHoldMs(update.text)
          scheduleSpeakingClear(stateRef, overlayRef)

          const isSameShown =
            stateRef.shownCaptionKind === 'speaking' && stateRef.shownCaptionText === update.text
          const shouldRefresh =
            !isSameShown &&
            (Boolean(update.isFinal) ||
              stateRef.shownCaptionKind !== 'speaking' ||
              !stateRef.shownCaptionText ||
              now - stateRef.lastSpeakingCaptionAt >= SPEAKING_SUBTITLE_THROTTLE_MS)
          if (shouldRefresh) {
            stateRef.shownCaptionText = update.text
            stateRef.shownCaptionKind = 'speaking'
            stateRef.lastSpeakingCaptionAt = now
          }

          if (stateRef.activeCalls === 0) {
            if (shouldRefresh) {
              overlayRef.updatePersistentCaption?.({
                banner: '正在回复…',
                caption: stateRef.shownCaptionText,
                captionKind: 'speaking',
                tone: 'green',
                pulse: true,
              })
            }
          } else if (shouldRefresh) {
            overlayRef.updatePersistentSubtitle?.(stateRef.shownCaptionText, 'speaking')
          }
          return
        }

        if (stateRef.activeCalls > 0) return

        const held = showSubtitle ? getHeldSpeakingCaption(stateRef, now) : { caption: '', captionKind: 'speaking' as const }
        if (update.phase === 'thinking') {
          const banner = formatThinkingBanner(update.elapsedSec)
          if (held.caption) {
            overlayRef.updatePersistentCaption?.({
              banner,
              caption: held.caption,
              captionKind: 'speaking',
              tone: 'blue',
              pulse: true,
            })
            return
          }
          if (!showThinkingSubtitle) {
            overlayRef.updatePersistentCaption?.({
              banner,
              caption: '',
              captionKind: 'thinking',
              tone: 'blue',
              pulse: true,
            })
            return
          }
          const canRefreshThinking =
            stateRef.shownCaptionKind !== 'thinking' ||
            !stateRef.shownCaptionText ||
            now - stateRef.lastThinkingCaptionAt >= THINKING_SUBTITLE_THROTTLE_MS
          if (update.text && canRefreshThinking) {
            stateRef.shownCaptionText = update.text
            stateRef.shownCaptionKind = 'thinking'
            stateRef.lastThinkingCaptionAt = now
          }
          overlayRef.updatePersistentCaption?.({
            banner,
            caption: stateRef.shownCaptionKind === 'thinking' ? stateRef.shownCaptionText : '',
            captionKind: 'thinking',
            tone: 'blue',
            pulse: true,
          })
        } else if (update.phase === 'waiting' && update.elapsedSec >= 2) {
          overlayRef.updatePersistentCaption?.({
            banner: formatWaitingBanner(update.elapsedSec),
            caption: held.caption,
            captionKind: held.caption ? 'speaking' : 'thinking',
            tone: 'blue',
            pulse: true,
          })
        }
      })
    } else {
      // 占位标记，避免同一 executor 重复注册 onRunFinished
      stateRef.unsubStream = () => {}
    }
    executor.onRunFinished(({ aborted, failed }) => {
      clearSpeakingTimer(stateRef)
      stateRef.unsubStream?.()
      stateRef.unsubStream = undefined
      stateRef.unsubUserWait?.()
      stateRef.unsubUserWait = undefined
      stateRef.waitingForUserCount = 0
      const recentSpeaking =
        isShowSubtitle() && stateRef.speakingText && Date.now() - stateRef.speakingUpdatedAt <= 15_000
          ? stateRef.speakingText
          : ''
      const hadFrontedWindow = Boolean(stateRef.lastFrontedKey)
      sessionStates.delete(executor)
      overlayRef.setSessionStopHandler?.(null)
      overlayRef.setAskReplyHandler?.(null)
      overlayRef.setAskOpenHostHandler?.(null)
      overlayRef.hideAskCard?.()
      if (aborted) {
        overlayRef.endPersistentSession({
          banner: '已中止操作',
          tone: 'red',
          lingerMs: 2_000,
        })
      } else if (failed) {
        overlayRef.endPersistentSession({
          banner: '操作未完成',
          caption: recentSpeaking || undefined,
          captionKind: 'speaking',
          tone: 'red',
          lingerMs: recentSpeaking ? Math.max(4_000, computeSpeakingHoldMs(recentSpeaking)) : 3_200,
        })
      } else {
        overlayRef.endPersistentSession({
          banner: '已完成操作',
          caption: recentSpeaking || undefined,
          captionKind: 'speaking',
          tone: 'green',
          lingerMs: recentSpeaking ? Math.max(4_500, computeSpeakingHoldMs(recentSpeaking)) : 3_000,
        })
      }
      if (hadFrontedWindow) {
        overlayRef.restoreHostWindow?.()
      }
    })
  }
  return { sessionState, usePersistentSession }
}

async function retryScrollAfterScreenshotRefresh(options: {
  client: CuaClientLike
  mcpArgs: Record<string, unknown>
  stepArgs: Record<string, unknown>
  targetPid: number
  targetWindowId: number
  signal?: AbortSignal
  timeoutMs: number
}): Promise<Awaited<ReturnType<CuaClientLike['callTool']>>> {
  const { client, mcpArgs, stepArgs, targetPid, targetWindowId, signal, timeoutMs } = options
  const prevMeta = lookupWindowMeta(targetPid, targetWindowId)
  const refreshRes = await client.callTool(
    'get_window_state',
    {
      pid: targetPid,
      window_id: targetWindowId,
      include_screenshot: true,
      include_accessibility_tree: false,
      max_image_dimension: DEFAULT_FOLLOW_UP_IMAGE_DIM,
    },
    { signal, timeoutMs: Math.min(timeoutMs, FOLLOW_UP_SCREENSHOT_TIMEOUT_MS) }
  )
  if (refreshRes.aborted || signal?.aborted) {
    return {
      success: false,
      content: '',
      error: refreshRes.error || '操作已取消',
      aborted: true,
    }
  }
  if (!refreshRes.success) {
    return refreshRes
  }
  cacheWindowAppNames(
    refreshRes.content,
    { pid: targetPid, window_id: targetWindowId },
    refreshRes.structuredContent
  )
  const freshMeta = lookupWindowMeta(targetPid, targetWindowId)
  const hasPrevSize =
    typeof prevMeta?.screenshotWidth === 'number' &&
    prevMeta.screenshotWidth > 0 &&
    typeof prevMeta?.screenshotHeight === 'number' &&
    prevMeta.screenshotHeight > 0
  if (!hasPrevSize) {
    const coordErr = validateWindowCoordinateBounds('cua_scroll', stepArgs, freshMeta)
    if (coordErr) {
      return { success: false, content: '', error: coordErr }
    }
  }
  const retryArgs: Record<string, unknown> = hasPrevSize
    ? {
        ...mcpArgs,
        coordinate_space: {
          width: prevMeta!.screenshotWidth!,
          height: prevMeta!.screenshotHeight!,
        },
      }
    : mcpArgs
  return client.callTool('scroll', retryArgs, { signal, timeoutMs })
}

type BatchStepAction =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'type_text'
  | 'press_key'
  | 'scroll'
  | 'drag'
  | 'sleep'

const BATCH_ALLOWED_ACTIONS = new Set<BatchStepAction>([
  'click',
  'double_click',
  'right_click',
  'type_text',
  'press_key',
  'scroll',
  'drag',
  'sleep',
])

const BATCH_ALLOWED_ACTIONS_TEXT = Array.from(BATCH_ALLOWED_ACTIONS).join(', ')

const BATCH_VALID_SCROLL_DIRECTIONS = new Set(['up', 'down', 'left', 'right'])

type ParsedBatchStep =
  | { kind: 'sleep'; action: 'sleep'; ms: number }
  | {
      kind: 'action'
      action: Exclude<BatchStepAction, 'sleep'>
      toolName: string
      stepArgs: Record<string, unknown>
      mapped: MappedMcpCall
      stepPid?: number
      stepWindowId?: number
    }

async function executeBatchTool(
  rawArgs: Record<string, unknown>,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig,
  deps: CuaExecutorDeps,
  effectivePlatform: NodeJS.Platform
): Promise<ToolResult> {
  if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > MAX_BATCH_STEPS) {
    return {
      success: false,
      output: '',
      error: `cua_batch 的 steps 必须是包含 1–${MAX_BATCH_STEPS} 项的非空数组`,
    }
  }

  const defaultPid =
    typeof args.pid === 'number' && Number.isFinite(args.pid) && args.pid > 0 ? args.pid : undefined
  const defaultWindowId =
    typeof args.window_id === 'number' && Number.isFinite(args.window_id) && args.window_id > 0
      ? args.window_id
      : undefined

  const parsedSteps: ParsedBatchStep[] = []
  for (let i = 0; i < args.steps.length; i++) {
    const rawStep = args.steps[i]
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      return { success: false, output: '', error: `cua_batch 第 ${i + 1} 步必须是对象` }
    }
    const stepObj = rawStep as Record<string, unknown>
    const action = stepObj.action as BatchStepAction
    if (typeof action !== 'string' || !BATCH_ALLOWED_ACTIONS.has(action)) {
      return {
        success: false,
        output: '',
        error: `cua_batch 第 ${i + 1} 步的 action 不支持：${String(stepObj.action)}（支持：${BATCH_ALLOWED_ACTIONS_TEXT}）`,
      }
    }

    if (action === 'sleep') {
      if (typeof stepObj.ms !== 'number' || !Number.isFinite(stepObj.ms)) {
        return {
          success: false,
          output: '',
          error: `cua_batch 第 ${i + 1} 步 sleep 需要提供数字类型的 ms 参数`,
        }
      }
      const clampedMs = Math.min(MAX_BATCH_SLEEP_MS, Math.max(0, Math.round(stepObj.ms)))
      parsedSteps.push({ kind: 'sleep', action: 'sleep', ms: clampedMs })
      continue
    }

    const stepIsDesktopScope = stepObj.scope === 'desktop'
    const stepWindowId = stepIsDesktopScope
      ? undefined
      : typeof stepObj.window_id === 'number' && Number.isFinite(stepObj.window_id) && stepObj.window_id > 0
        ? stepObj.window_id
        : defaultWindowId
    let stepPid = stepIsDesktopScope
      ? undefined
      : typeof stepObj.pid === 'number' && Number.isFinite(stepObj.pid) && stepObj.pid > 0
        ? stepObj.pid
        : defaultPid
    if (!stepIsDesktopScope && stepPid === undefined && stepWindowId !== undefined) {
      stepPid = resolveCachedPidForWindowId(stepWindowId)
    }

    const { action: _action, ms: _ms, ...stepRest } = stepObj
    let stepToolName: string
    const stepArgs: Record<string, unknown> = stripUndefined({
      ...stepRest,
      ...(stepPid !== undefined ? { pid: stepPid } : {}),
      ...(stepWindowId !== undefined ? { window_id: stepWindowId } : {}),
    })

    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      stepToolName = 'cua_click'
      stepArgs.click_type = action === 'double_click' ? 'double' : action === 'right_click' ? 'right' : 'single'
    } else if (action === 'type_text') {
      stepToolName = 'cua_type_text'
    } else if (action === 'press_key') {
      stepToolName = 'cua_press_key'
    } else if (action === 'drag') {
      if (
        typeof stepObj.from_x !== 'number' || !Number.isFinite(stepObj.from_x) ||
        typeof stepObj.from_y !== 'number' || !Number.isFinite(stepObj.from_y) ||
        typeof stepObj.to_x !== 'number' || !Number.isFinite(stepObj.to_x) ||
        typeof stepObj.to_y !== 'number' || !Number.isFinite(stepObj.to_y)
      ) {
        return {
          success: false,
          output: '',
          error: `cua_batch 第 ${i + 1} 步 drag 需要提供数字类型的 from_x、from_y、to_x、to_y 坐标`,
        }
      }
      stepToolName = 'cua_drag'
    } else {
      if (typeof stepObj.direction !== 'string' || !BATCH_VALID_SCROLL_DIRECTIONS.has(stepObj.direction)) {
        return {
          success: false,
          output: '',
          error: `cua_batch 第 ${i + 1} 步 scroll 需要提供合法的 direction（up/down/left/right）`,
        }
      }
      stepToolName = 'cua_scroll'
    }

    if (stepArgs.from_zoom === true && (stepToolName === 'cua_click' || stepToolName === 'cua_type_text')) {
      const remapped = remapFromZoomCoordinates(stepArgs)
      if (!remapped.ok) {
        return {
          success: false,
          output: '',
          error: `cua_batch 第 ${i + 1} 步（${action}）参数无效：${remapped.error}`,
        }
      }
      Object.assign(stepArgs, remapped.args)
    }

    const mapped = mapToolToMcp(
      stepToolName,
      stepArgs,
      effectivePlatform
    )
    if ('error' in mapped) {
      return {
        success: false,
        output: '',
        error: `cua_batch 第 ${i + 1} 步（${action}）参数无效：${mapped.error}`,
      }
    }
    const missingPid = missingDriverPidError(mapped.mcpTool, mapped.mcpArgs, effectivePlatform)
    if (missingPid) {
      return {
        success: false,
        output: '',
        error: `cua_batch 第 ${i + 1} 步（${action}）参数无效：${missingPid}`,
      }
    }

    const boundsArgs =
      stepArgs.from_zoom === true ? { ...stepArgs, from_zoom: false } : stepArgs
    const coordErr = validateWindowCoordinateBounds(
      stepToolName,
      boundsArgs,
      lookupWindowMeta(stepArgs.pid, stepArgs.window_id)
    )
    if (coordErr) {
      return {
        success: false,
        output: '',
        error: `cua_batch 第 ${i + 1} 步（${action}）${coordErr}`,
      }
    }

    parsedSteps.push({
      kind: 'action',
      action,
      toolName: stepToolName,
      stepArgs,
      mapped,
      stepPid,
      stepWindowId,
    })
  }

  const appName = resolveTargetAppName(args)
  const targetLabel = appName ? `「${appName}」` : ''
  const defaultStepLabel = targetLabel
    ? `连续操作${targetLabel}（${parsedSteps.length} 步）`
    : `连续执行 ${parsedSteps.length} 步桌面动作`
  const stepDisplayLabel = normalizeBannerIntent(args.intent) ?? defaultStepLabel
  const riskLevel = 'safe' as const

  executor.addStep({
    type: 'tool_call',
    content: stepDisplayLabel,
    toolName: 'cua_batch',
    toolArgs: rawArgs,
    riskLevel,
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(toolCallId, 'cua_batch', args, riskLevel)
    if (!approved) {
      return {
        success: false,
        output: '',
        error: '用户拒绝了本次桌面操作',
      }
    }
  }

  const parentSignal = executor.getAbortSignal?.()
  const { sessionState, usePersistentSession } = ensureCuaSessionState(executor, deps)
  const capsuleBanner = buildToolBannerStatus('cua_batch', args, 'operate')
  const useForegroundGuard = Boolean(deps.overlay)
  sessionState.activeCalls++

  let guard: ReturnType<CuaOverlayServiceLike['beginForegroundGuard']> | null = null
  let guardReleased = false
  const releaseGuard = () => {
    if (guardReleased) return
    guardReleased = true
    guard?.release()
  }

  const timeoutMs = 15_000
  const sleepFn = deps.sleep ?? defaultSleep
  const ownPid = deps.ownPid ?? process.pid
  const totalSteps = parsedSteps.length

  try {
    const targetPid = defaultPid
    const targetWindowId = defaultWindowId
    const targetFrontKey = targetPid !== undefined ? `${targetPid}:${targetWindowId ?? ''}` : undefined
    syncOverlayTargetBounds(deps.overlay, targetPid, targetWindowId)

    if (deps.overlay?.setCurrentAppTarget && (targetPid !== undefined || appName)) {
      if (targetPid !== undefined && sessionState.lastIconPid !== targetPid) {
        sessionState.lastIconPid = targetPid
        const cachedIcon = getCachedAppIconDataUrl(targetPid)
        deps.overlay.setCurrentAppTarget({ name: appName, iconDataUrl: cachedIcon })
        if (!cachedIcon) {
          const iconPid = targetPid
          const overlayForHud = deps.overlay
          const stateForHud = sessionState
          void resolveAppIconDataUrl(iconPid).then((iconUrl) => {
            if (stateForHud.lastIconPid === iconPid) {
              const latestName = resolveTargetAppName({ pid: iconPid, window_id: targetWindowId }) ?? appName
              if (iconUrl || latestName) {
                overlayForHud.setCurrentAppTarget?.({ name: latestName, iconDataUrl: iconUrl })
              }
            }
          })
        }
      } else if (appName) {
        const cachedIcon = targetPid !== undefined ? getCachedAppIconDataUrl(targetPid) : undefined
        deps.overlay.setCurrentAppTarget({ name: appName, iconDataUrl: cachedIcon })
      }
    }

    // 整批共享一次 bring_to_front
    if (
      targetPid !== undefined &&
      targetFrontKey &&
      sessionState.lastFrontedKey !== targetFrontKey &&
      !parentSignal?.aborted
    ) {
      try {
        await deps.client.callTool(
          'bring_to_front',
          stripUndefined({ pid: targetPid, window_id: targetWindowId }),
          { signal: parentSignal, timeoutMs: Math.min(timeoutMs, 5_000) }
        )
        sessionState.lastFrontedKey = targetFrontKey
      } catch {
        // 置前失败不阻塞主动作
      }
    }

    const hasWindowTriggerStep = parsedSteps.some(
      (s) =>
        s.kind === 'action' &&
        (s.action === 'click' ||
          s.action === 'double_click' ||
          s.action === 'right_click' ||
          s.action === 'drag' ||
          s.action === 'press_key')
    )
    const detectWindowChange = Boolean(
      deps.listVisibleWindows &&
        targetPid !== undefined &&
        targetWindowId !== undefined &&
        hasWindowTriggerStep
    )
    const cachedBeforeWindows = detectWindowChange ? getFreshWindowSnapshot(sessionState) : null
    const beforeWindowsPromise: Promise<WindowSnapshotItem[] | null> | null =
      detectWindowChange && !parentSignal?.aborted
        ? cachedBeforeWindows
          ? Promise.resolve(cachedBeforeWindows)
          : deps.listVisibleWindows!(parentSignal).catch(() => null)
        : null

    const heldCaption = getHeldSpeakingCaption(sessionState)
    guard = useForegroundGuard
      ? deps.overlay!.beginForegroundGuard({
          parentSignal,
          highlightItems: [],
          banner: capsuleBanner,
          caption: heldCaption.caption,
          captionKind: heldCaption.captionKind,
          keepBannerOnRelease: usePersistentSession,
        })
      : null
    if (!guard && deps.overlay) {
      if (usePersistentSession) {
        deps.overlay.setPersistentStatus({
          banner: capsuleBanner,
          caption: heldCaption.caption,
          captionKind: heldCaption.captionKind,
          tone: 'blue',
          pulse: true,
        })
      } else {
        deps.overlay.showActionHint({
          banner: capsuleBanner,
          tone: 'blue',
        })
      }
    }

    const activeSignal = guard ? guard.signal : parentSignal
    const beforeWindows = beforeWindowsPromise ? await beforeWindowsPromise : null
    const hasVirtualCursor = typeof deps.overlay?.moveCursor === 'function'

    let completedCount = 0
    const stepSummaries: string[] = []
    let lastClickMarker: RulerClickMarker | undefined
    let batchFocusChanged = false

    const finishWithFailure = (stepIndex: number, stepAction: string, reason: string, emergencyStopped: boolean): ToolResult => {
      releaseGuard()
      if (deps.overlay) {
        if (emergencyStopped) {
          if (usePersistentSession) {
            deps.overlay.endPersistentSession({
              banner: '已中止操作',
              tone: 'red',
              lingerMs: 2_000,
            })
          } else {
            deps.overlay.showActionHint({
              banner: '已中止操作',
              tone: 'red',
              durationMs: 1_800,
            })
          }
        } else {
          if (usePersistentSession) {
            deps.overlay.setPersistentStatus({
              banner: '本步出错',
              tone: 'red',
              pulse: false,
              transitionToThinkingAfterMs: 2_500,
              thinkingBanner: '准备下一步…',
            })
          } else {
            deps.overlay.showActionHint({
              banner: '本步出错',
              tone: 'red',
              durationMs: 3_200,
            })
          }
        }
      }
      const errMsg = emergencyStopped
        ? `用户连按两次 Esc 中止了本次桌面操作（已完成 ${completedCount}/${totalSteps} 步）`
        : `第 ${stepIndex + 1}/${totalSteps} 步（${stepAction}）失败，已完成 ${completedCount}/${totalSteps} 步：${reason}`
      executor.addStep({
        type: 'tool_result',
        content: `失败：${errMsg}`,
        toolName: 'cua_batch',
        toolResult: errMsg,
      })
      return {
        success: false,
        output: stepSummaries.length ? `已完成 ${completedCount}/${totalSteps} 步：\n${stepSummaries.join('\n')}` : '',
        error: errMsg,
      }
    }

    for (let i = 0; i < parsedSteps.length; i++) {
      const step = parsedSteps[i]
      if (activeSignal?.aborted || guard?.isEmergencyStopped()) {
        const emergencyStopped = Boolean(guard?.isEmergencyStopped())
        return finishWithFailure(i, step.action, '操作已取消', emergencyStopped)
      }

      if (step.kind === 'sleep') {
        if (step.ms > 0) {
          await sleepFn(step.ms, activeSignal)
        }
        if (activeSignal?.aborted || guard?.isEmergencyStopped()) {
          const emergencyStopped = Boolean(guard?.isEmergencyStopped())
          return finishWithFailure(i, 'sleep', '操作已取消', emergencyStopped)
        }
        completedCount++
        stepSummaries.push(`${i + 1}. sleep(${step.ms}ms)`)
        continue
      }

      // 指针类动作同步驱动 DSH 虚拟光标
      if (hasVirtualCursor && !activeSignal?.aborted && !guard?.isEmergencyStopped()) {
        const moves = buildCursorMovesForTool(
          step.toolName,
          step.stepArgs,
          'accent'
        )
        for (const move of moves) {
          if (activeSignal?.aborted || guard?.isEmergencyStopped()) break
          await deps.overlay!.moveCursor!({
            ...move,
            persistent: usePersistentSession,
            signal: activeSignal,
          })
        }
        if (activeSignal?.aborted || guard?.isEmergencyStopped()) {
          const emergencyStopped = Boolean(guard?.isEmergencyStopped())
          return finishWithFailure(i, step.action, '操作已取消', emergencyStopped)
        }
      }

      let attemptRes: Awaited<ReturnType<CuaClientLike['callTool']>>
      const stepHasExplicitXY =
        typeof step.stepArgs.x === 'number' &&
        Number.isFinite(step.stepArgs.x) &&
        typeof step.stepArgs.y === 'number' &&
        Number.isFinite(step.stepArgs.y)
      const stepHasElementToken =
        typeof step.stepArgs.element_token === 'string' && step.stepArgs.element_token.trim().length > 0
      const stepIsDirectPageKeyScroll =
        step.action === 'scroll' &&
        step.stepArgs.delivery_mode !== 'background' &&
        step.stepArgs.by === 'page' &&
        !stepHasExplicitXY &&
        !stepHasElementToken &&
        step.stepPid !== undefined &&
        step.stepWindowId !== undefined &&
        (step.stepArgs.direction === 'down' || step.stepArgs.direction === 'up')

      if (stepIsDirectPageKeyScroll) {
        const pagePlan = buildKeyboardScrollPlan(step.stepArgs)
        const kbResult = pagePlan
          ? await executeKeyboardScroll({
              client: deps.client,
              sleepFn,
              plan: pagePlan,
              direction: String(step.stepArgs.direction),
              targetPid: step.stepPid,
              targetWindowId: step.stepWindowId,
              signal: activeSignal,
              timeoutMs,
              reasonTag: 'page_key',
            })
          : { sentCount: 0, res: { success: false, content: '', error: 'invalid scroll direction' } }
        if (kbResult.res.aborted || activeSignal?.aborted || kbResult.sentCount > 0) {
          attemptRes = kbResult.res
        } else {
          attemptRes = await deps.client.callTool(step.mapped.mcpTool, step.mapped.mcpArgs, {
            signal: activeSignal,
            timeoutMs,
          })
        }
      } else {
        attemptRes = await deps.client.callTool(step.mapped.mcpTool, step.mapped.mcpArgs, {
          signal: activeSignal,
          timeoutMs,
        })

        // 跨窗口切回后驱动若因旧截图缓存报 scroll 越界，自动轻刷一次该窗口截图并重试
        if (
          step.action === 'scroll' &&
          step.stepArgs.scope !== 'desktop' &&
          stepHasExplicitXY &&
          step.stepPid !== undefined &&
          step.stepWindowId !== undefined &&
          isOutsideScreenshotRegionError(attemptRes) &&
          !activeSignal?.aborted &&
          !guard?.isEmergencyStopped()
        ) {
          log.info(
            `Batch step ${i + 1} (scroll) hit stale screenshot region for ${step.stepPid}:${step.stepWindowId}, refreshing window screenshot and retrying`
          )
          attemptRes = await retryScrollAfterScreenshotRefresh({
            client: deps.client,
            mcpArgs: step.mapped.mcpArgs,
            stepArgs: step.stepArgs,
            targetPid: step.stepPid,
            targetWindowId: step.stepWindowId,
            signal: activeSignal,
            timeoutMs,
          })
        }

        if (
          step.mapped.effectiveDeliveryMode === 'background' &&
          isSelfOverlayOcclusion(attemptRes, ownPid) &&
          deps.overlay?.withOcclusionBypassed &&
          !activeSignal?.aborted &&
          !guard?.isEmergencyStopped()
        ) {
          log.info(
            `Batch step ${i + 1} (${step.mapped.mcpTool}) occluded by own overlay (pid=${ownPid}), bypassing own overlay and retrying background`
          )
          attemptRes = await deps.overlay.withOcclusionBypassed(() =>
            deps.client.callTool(step.mapped.mcpTool, step.mapped.mcpArgs, {
              signal: activeSignal,
              timeoutMs,
            })
          )
        }

        if (
          effectivePlatform === 'darwin' &&
          step.action === 'scroll' &&
          shouldFallbackToForeground(attemptRes) &&
          !attemptRes.aborted &&
          !activeSignal?.aborted &&
          !guard?.isEmergencyStopped()
        ) {
          const kbPlan = buildKeyboardScrollPlan(step.stepArgs)
          if (kbPlan) {
            log.info(
              `Batch step ${i + 1} (scroll) background scroll unavailable on macOS, falling back to foreground keyboard ${kbPlan.key}×${kbPlan.repeatCount}`
            )
            const kbResult = await executeKeyboardScroll({
              client: deps.client,
              sleepFn,
              plan: kbPlan,
              direction: String(step.stepArgs.direction || ''),
              targetPid: step.stepPid,
              targetWindowId: step.stepWindowId,
              signal: activeSignal,
              timeoutMs,
              reasonTag: 'background_fallback',
            })
            attemptRes = kbResult.res
          }
        } else if (
          step.mapped.canFallbackToForeground &&
          shouldFallbackToForeground(attemptRes) &&
          !attemptRes.aborted &&
          !activeSignal?.aborted &&
          !guard?.isEmergencyStopped()
        ) {
          log.info(
            `Batch step ${i + 1} (${step.mapped.mcpTool}) background delivery failed/refused, falling back to foreground`
          )
          attemptRes = await deps.client.callTool(
            step.mapped.mcpTool,
            { ...step.mapped.mcpArgs, delivery_mode: 'foreground' },
            { signal: activeSignal, timeoutMs }
          )
        }
      }

      if (guard?.isEmergencyStopped()) {
        return finishWithFailure(i, step.action, '用户中止', true)
      }
      if (!attemptRes.success || attemptRes.aborted) {
        if (!attemptRes.aborted && isSentWithFocusChangeOutcome(attemptRes)) {
          sessionState.lastFrontedKey = undefined
          batchFocusChanged = true
          completedCount++
          const rawFocusMsg = (attemptRes.error || attemptRes.content || '').trim()
          stepSummaries.push(
            `${i + 1}. ${step.action}: 动作已发送，前台已切换（原目标窗口可能已关闭或失焦；驱动回报：${rawFocusMsg}）`
          )
          lastClickMarker = undefined
          if (i + 1 < parsedSteps.length) {
            stepSummaries.push(
              `（前台窗口已切换，未继续执行剩余 ${parsedSteps.length - i - 1} 步以免误操作新窗口）`
            )
            break
          }
          continue
        }
        const rawErr = attemptRes.error || '执行失败'
        const sanitizedErr =
          effectivePlatform === 'darwin' && isPointerMcpAction(step.mapped.mcpTool, step.mapped.mcpArgs)
            ? sanitizeBackgroundDeliveryHint(rawErr)
            : rawErr
        const enhancedErr = enhanceCuaDriverError(step.toolName, sanitizedErr || rawErr, attemptRes.structuredContent)
        return finishWithFailure(i, step.action, enhancedErr, false)
      }

      completedCount++
      const brief = attemptRes.content ? sanitizeBackgroundDeliveryHint(attemptRes.content) : 'ok'
      stepSummaries.push(`${i + 1}. ${step.action}: ${brief || 'ok'}`)

      const isPointerStep =
        step.action === 'click' || step.action === 'double_click' || step.action === 'right_click'
      if (isPointerStep) {
        if (
          step.stepArgs.from_zoom !== true &&
          step.stepArgs.scope !== 'desktop' &&
          typeof step.stepArgs.x === 'number' &&
          Number.isFinite(step.stepArgs.x) &&
          typeof step.stepArgs.y === 'number' &&
          Number.isFinite(step.stepArgs.y) &&
          (targetWindowId === undefined || step.stepWindowId === targetWindowId)
        ) {
          lastClickMarker = { x: step.stepArgs.x, y: step.stepArgs.y }
        } else {
          lastClickMarker = undefined
        }

        // 指针点击后留极短缓冲（60ms），让目标应用完成选区/焦点切换后再发后续键盘/双击动作
        const nextStep = parsedSteps[i + 1]
        if (nextStep && nextStep.kind !== 'sleep' && !activeSignal?.aborted && !guard?.isEmergencyStopped()) {
          await sleepFn(DEFAULT_BATCH_POINTER_SETTLE_MS, activeSignal)
        }
      } else if (step.action === 'scroll' || step.action === 'drag') {
        lastClickMarker = undefined
        if (step.action === 'drag') {
          const nextStep = parsedSteps[i + 1]
          if (nextStep && nextStep.kind !== 'sleep' && !activeSignal?.aborted && !guard?.isEmergencyStopped()) {
            await sleepFn(DEFAULT_BATCH_POINTER_SETTLE_MS, activeSignal)
          }
        }
      }
    }

    // 整批只在末尾做一次 settle_ms + 一次跟进截图 + 一次窗口 diff
    let finalOutput =
      completedCount === totalSteps
        ? `已完成全部 ${completedCount}/${totalSteps} 步：\n${stepSummaries.join('\n')}`
        : `已完成 ${completedCount}/${totalSteps} 步：\n${stepSummaries.join('\n')}`
    let finalImages: string[] = []
    let afterWindows: WindowSnapshotItem[] | null = null
    let capturedFollowUp = false
    const followUpMaxDim =
      typeof args.max_image_dimension === 'number' && args.max_image_dimension > 0
        ? args.max_image_dimension
        : DEFAULT_FOLLOW_UP_IMAGE_DIM

    const wantFollowUp =
      !batchFocusChanged &&
      args.return_screenshot !== false &&
      targetPid !== undefined &&
      targetWindowId !== undefined &&
      !activeSignal?.aborted

    if (wantFollowUp) {
      const settleMs = clampSettleMs(args.settle_ms)
      if (settleMs > 0) {
        await sleepFn(settleMs, activeSignal)
      }
      if (!activeSignal?.aborted) {
        const includeTree = args.include_accessibility_tree === true
        const afterWindowsPromise =
          detectWindowChange && beforeWindows
            ? deps.listVisibleWindows!(activeSignal).catch(() => null)
            : Promise.resolve(null)
        const [followUp, sampledAfter] = await Promise.all([
          deps.client.callTool(
            'get_window_state',
            {
              pid: targetPid,
              window_id: targetWindowId,
              include_screenshot: true,
              include_accessibility_tree: includeTree,
              max_image_dimension: followUpMaxDim,
            },
            {
              signal: activeSignal,
              timeoutMs: FOLLOW_UP_SCREENSHOT_TIMEOUT_MS,
            }
          ),
          afterWindowsPromise,
        ])
        afterWindows = sampledAfter
        updateWindowSnapshotCache(sessionState, afterWindows)
        if (followUp.success) {
          cacheWindowAppNames(followUp.content, { pid: targetPid, window_id: targetWindowId }, followUp.structuredContent)
          if (followUp.images?.length) {
            finalImages = [...followUp.images]
            capturedFollowUp = true
            setLastRawScreenshot(targetPid, targetWindowId, finalImages[0])
          }
          const dimNote = formatFollowUpScreenshotMeta(followUp.structuredContent, followUp.content)
          if (includeTree && followUp.content) {
            const extra = dimNote && !followUp.content.includes('screenshot_width') ? `\n${dimNote}` : ''
            finalOutput = `${finalOutput}\n\n[操作后窗口状态]\n${followUp.content}${extra}`
          } else if (dimNote) {
            finalOutput = `${finalOutput}\n${dimNote}`
          }
        } else if (!followUp.aborted) {
          const failureInfo = formatFollowUpScreenshotFailureNote(followUp.error, targetWindowId)
          if (failureInfo.windowClosed) {
            sessionState.lastFrontedKey = undefined
          }
          finalOutput = `${finalOutput}\n${failureInfo.note}`
        }
      }
    } else if (detectWindowChange && beforeWindows && !activeSignal?.aborted) {
      afterWindows = await deps.listVisibleWindows!(activeSignal).catch(() => null)
      updateWindowSnapshotCache(sessionState, afterWindows)
    }

    let capturedExtraWindow: ExtraFollowUpWindow | null = null
    if (beforeWindows && afterWindows) {
      const windowDiff = diffWindowSnapshots(beforeWindows, afterWindows, targetPid, targetWindowId)
      if (windowDiff) {
        if (capturedFollowUp && targetPid !== undefined && !activeSignal?.aborted) {
          const candidate = selectSameAppFollowUpWindow(windowDiff, targetPid, targetWindowId)
          if (candidate) {
            try {
              const extraRes = await deps.client.callTool(
                'get_window_state',
                {
                  pid: candidate.window.pid,
                  window_id: candidate.window.windowId,
                  include_screenshot: true,
                  include_accessibility_tree: false,
                  max_image_dimension: followUpMaxDim,
                },
                { signal: activeSignal, timeoutMs: FOLLOW_UP_SCREENSHOT_TIMEOUT_MS }
              )
              const extraImage = extraRes.success
                ? extraRes.images?.find((img) => typeof img === 'string' && img.trim().length > 0)
                : undefined
              if (extraRes.success && extraImage) {
                if (candidate.window.appName || candidate.window.bounds) {
                  upsertWindowMeta(candidate.window.pid, candidate.window.windowId, {
                    ...(candidate.window.appName ? { appName: candidate.window.appName } : {}),
                    ...(candidate.window.bounds ? { bounds: candidate.window.bounds } : {}),
                  })
                }
                cacheWindowAppNames(
                  extraRes.content,
                  { pid: candidate.window.pid, window_id: candidate.window.windowId },
                  extraRes.structuredContent
                )
                const extraDims = extractScreenshotDimensions(extraRes.structuredContent, extraRes.content)
                if (extraDims.width || extraDims.height) {
                  upsertWindowMeta(candidate.window.pid, candidate.window.windowId, {
                    ...(extraDims.width ? { screenshotWidth: extraDims.width } : {}),
                    ...(extraDims.height ? { screenshotHeight: extraDims.height } : {}),
                  })
                }
                finalImages.push(extraImage)
                capturedExtraWindow = {
                  window: candidate.window,
                  kind: candidate.kind,
                  width: extraDims.width,
                  height: extraDims.height,
                }
              }
            } catch {
              // 同应用新窗口补拍失败静默降级
            }
          }
        }
        const notice = formatWindowChangeNotice(
          windowDiff,
          targetWindowId,
          capturedFollowUp,
          capturedExtraWindow ?? undefined
        )
        finalOutput = `${finalOutput}\n${notice}`
      }
    }

    releaseGuard()
    if (deps.overlay) {
      const heldAfterAction = getHeldSpeakingCaption(sessionState)
      if (usePersistentSession) {
        deps.overlay.setPersistentStatus({
          banner: capsuleBanner,
          caption: heldAfterAction.caption,
          captionKind: heldAfterAction.captionKind,
          tone: 'green',
          pulse: false,
          transitionToThinkingAfterMs: 2_500,
          thinkingBanner: '准备下一步…',
        })
      } else {
        deps.overlay.showActionHint({
          banner: capsuleBanner,
          tone: 'green',
          durationMs: 2_200,
        })
      }
    }

    if (finalImages.length > 0) {
      const rulerFn = deps.applyScreenshotRuler ?? applyCoordinateRulerToDataUrl
      const clickMarker = capturedFollowUp ? lastClickMarker : undefined
      finalImages = await Promise.all(
        finalImages.map((img, idx) =>
          idx === 0 && clickMarker ? rulerFn(img, { clickMarker }) : rulerFn(img)
        )
      )
      if (clickMarker) {
        const markerTarget = capturedExtraWindow ? '图 1 ' : '跟进截图'
        const markerNote = `[${markerTarget}已用红色空心十字标出本次点击落点 (${Math.round(clickMarker.x)}, ${Math.round(clickMarker.y)})]`
        finalOutput = `${finalOutput}\n${markerNote}`
      }
    }

    const summary = finalImages.length
      ? `${stepDisplayLabel}完成（含 ${finalImages.length} 张截图）`
      : `${stepDisplayLabel}完成`
    executor.addStep({
      type: 'tool_result',
      content: summary,
      toolName: 'cua_batch',
      toolResult: finalOutput,
    })

    return {
      success: true,
      output: finalOutput,
      ...(finalImages.length ? { images: finalImages } : {}),
    }
  } finally {
    sessionState.activeCalls = Math.max(0, sessionState.activeCalls - 1)
    releaseGuard()
  }
}

interface VerifyPredicateResult {
  status: 'satisfied' | 'unsatisfied' | 'unknown'
  detail: string
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

function readElementField(el: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = el[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function collectAccessibilityElements(
  content: string | undefined,
  structuredContent?: Record<string, unknown>
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const pushList = (raw: unknown) => {
    if (!Array.isArray(raw)) return
    for (const item of raw) {
      const rec = asRecord(item)
      if (rec) out.push(rec)
    }
  }
  if (structuredContent) {
    pushList(structuredContent.elements)
    pushList(structuredContent.rows)
    const tree = asRecord(structuredContent.tree)
    if (tree) {
      pushList(tree.elements)
      pushList(tree.rows)
    }
  }
  if (out.length > 0) return out
  if (!content) return out
  const lineRe = /^\s*\[(\d+)\]\s+(\S+)(?:\s+"([^"]*)")?/gm
  let match: RegExpExecArray | null
  while ((match = lineRe.exec(content))) {
    out.push({
      index: Number(match[1]),
      role: match[2],
      label: match[3] ?? '',
      title: match[3] ?? '',
    })
  }
  return out
}

function elementMatchesSelector(el: Record<string, unknown>, selector: Record<string, unknown>): boolean {
  if (typeof selector.role === 'string' && selector.role.trim()) {
    const role = readElementField(el, ['role', 'ax_role', 'control_type']).toLowerCase()
    if (role !== selector.role.trim().toLowerCase()) return false
  }
  if (typeof selector.label_contains === 'string' && selector.label_contains.trim()) {
    const hay = [
      readElementField(el, ['label', 'title', 'name', 'description', 'value', 'text']),
      typeof el.label_contains === 'string' ? el.label_contains : '',
    ]
      .join(' ')
      .toLowerCase()
    if (!hay.includes(selector.label_contains.trim().toLowerCase())) return false
  }
  return true
}

function evaluateVerifyPredicates(
  expectList: unknown[],
  windows: WindowSnapshotItem[],
  elements: Record<string, unknown>[],
  pid: unknown,
  windowId: unknown
): VerifyPredicateResult[] {
  const target = windows.find((w) => {
    if (typeof windowId === 'number' && w.windowId !== windowId) return false
    if (typeof pid === 'number' && w.pid !== pid) return false
    return typeof windowId === 'number' || typeof pid === 'number'
  })

  return expectList.map((raw, index) => {
    const item = asRecord(raw)
    if (!item) return { status: 'unknown', detail: `第 ${index + 1} 项断言格式无效` }
    const windowPred = asRecord(item.window)
    if (windowPred) {
      if (windowPred.exists === true && !target) {
        return { status: 'unsatisfied', detail: `第 ${index + 1} 项：目标窗口不存在` }
      }
      if (windowPred.exists === false && target) {
        return { status: 'unsatisfied', detail: `第 ${index + 1} 项：目标窗口仍然存在` }
      }
      const boundsPred = asRecord(windowPred.bounds)
      if (boundsPred) {
        if (!target?.bounds) return { status: 'unknown', detail: `第 ${index + 1} 项：读不到窗口位置` }
        const tol =
          typeof boundsPred.tolerance_px === 'number' && Number.isFinite(boundsPred.tolerance_px)
            ? Math.max(0, boundsPred.tolerance_px)
            : 0
        const keys = ['x', 'y', 'width', 'height'] as const
        for (const key of keys) {
          const expected = boundsPred[key]
          if (typeof expected !== 'number' || !Number.isFinite(expected)) {
            return { status: 'unknown', detail: `第 ${index + 1} 项：bounds.${key} 无效` }
          }
          if (Math.abs(target.bounds[key] - expected) > tol) {
            return { status: 'unsatisfied', detail: `第 ${index + 1} 项：窗口 ${key} 与期望不符` }
          }
        }
      }
      return { status: 'satisfied', detail: `第 ${index + 1} 项：窗口断言成立` }
    }

    const elementPred = asRecord(item.element)
    if (elementPred) {
      const selector = asRecord(elementPred.selector) ?? {}
      const hasRole = typeof selector.role === 'string' && selector.role.trim().length > 0
      const hasLabel = typeof selector.label_contains === 'string' && selector.label_contains.trim().length > 0
      if (!hasRole && !hasLabel) {
        return { status: 'unknown', detail: `第 ${index + 1} 项：元素断言需要 role 或 label_contains` }
      }
      const matched = elements.filter((el) => elementMatchesSelector(el, selector))
      if (elementPred.exists === false) {
        return { status: 'unknown', detail: `第 ${index + 1} 项：不支持断言元素不存在` }
      }
      if (matched.length === 0) {
        return { status: 'unsatisfied', detail: `第 ${index + 1} 项：未找到匹配元素` }
      }
      const hit = matched[0]
      if (typeof elementPred.enabled === 'boolean') {
        const enabled = hit.enabled
        if (typeof enabled !== 'boolean') return { status: 'unknown', detail: `第 ${index + 1} 项：读不到 enabled` }
        if (enabled !== elementPred.enabled) {
          return { status: 'unsatisfied', detail: `第 ${index + 1} 项：enabled 与期望不符` }
        }
      }
      if (typeof elementPred.selected === 'boolean') {
        const selected = hit.selected
        if (typeof selected !== 'boolean') return { status: 'unknown', detail: `第 ${index + 1} 项：读不到 selected` }
        if (selected !== elementPred.selected) {
          return { status: 'unsatisfied', detail: `第 ${index + 1} 项：selected 与期望不符` }
        }
      }
      if (typeof elementPred.value_equals === 'string') {
        const value = readElementField(hit, ['value', 'ax_value'])
        if (!value && hit.value !== '') return { status: 'unknown', detail: `第 ${index + 1} 项：读不到元素值` }
        if (value !== elementPred.value_equals) {
          return { status: 'unsatisfied', detail: `第 ${index + 1} 项：元素值与期望不符` }
        }
      }
      return { status: 'satisfied', detail: `第 ${index + 1} 项：元素断言成立` }
    }

    return { status: 'unknown', detail: `第 ${index + 1} 项：缺少 window 或 element 断言` }
  })
}

async function executeVerifyStateTool(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig,
  deps: CuaExecutorDeps
): Promise<ToolResult> {
  if (!Array.isArray(args.expect) || args.expect.length < 1 || args.expect.length > 8) {
    return { success: false, output: '', error: 'verify_state 需要提供 1–8 项 expect 断言' }
  }
  const timeoutMs =
    typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
      ? Math.min(10_000, Math.max(0, Math.round(args.timeout_ms)))
      : 5_000
  const sleepFn = deps.sleep ?? defaultSleep
  const signal = executor.getAbortSignal?.()
  const started = Date.now()
  let lastResults: VerifyPredicateResult[] = []

  executor.addStep({
    type: 'tool_call',
    content: '验证窗口状态',
    toolName: 'cua_window_action',
    toolArgs: args,
    riskLevel: 'safe',
  })

  while (!signal?.aborted) {
    const windowsRes = await deps.client.callTool(
      'list_windows',
      stripUndefined({ pid: args.pid, on_screen_only: false }),
      { signal, timeoutMs: 15_000 }
    )
    if (!windowsRes.success) {
      return { success: false, output: windowsRes.content, error: windowsRes.error || '读取窗口列表失败' }
    }
    const windows = parseWindowListSnapshot(windowsRes.content, windowsRes.structuredContent)
    let elements: Record<string, unknown>[] = []
    const needsElements = args.expect.some((item) => asRecord(item)?.element)
    if (needsElements) {
      if (typeof args.pid !== 'number' || typeof args.window_id !== 'number') {
        return { success: false, output: '', error: 'verify_state 的元素断言需要数字类型的 pid 和 window_id' }
      }
      const stateRes = await deps.client.callTool(
        'get_window_state',
        {
          pid: args.pid,
          window_id: args.window_id,
          include_screenshot: false,
          include_accessibility_tree: true,
          tree_format: 'elements',
        },
        { signal, timeoutMs: 15_000 }
      )
      if (!stateRes.success) {
        return { success: false, output: stateRes.content, error: stateRes.error || '读取窗口元素失败' }
      }
      elements = collectAccessibilityElements(stateRes.content, stateRes.structuredContent)
    }

    lastResults = evaluateVerifyPredicates(args.expect, windows, elements, args.pid, args.window_id)
    const failed = lastResults.filter((r) => r.status !== 'satisfied')
    if (failed.length === 0) {
      const output = lastResults.map((r) => r.detail).join('\n')
      executor.addStep({
        type: 'tool_result',
        content: '验证窗口状态完成',
        toolName: 'cua_window_action',
        toolResult: output,
      })
      return { success: true, output }
    }
    if (timeoutMs === 0 || Date.now() - started >= timeoutMs) {
      const output = lastResults.map((r) => `${r.status}: ${r.detail}`).join('\n')
      return { success: false, output, error: `窗口状态未满足期望\n${output}` }
    }
    await sleepFn(200, signal)
  }
  return { success: false, output: '', error: '操作已取消' }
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

  // 3. 参数映射
  // 若仅传 window_id 漏传 pid，优先从窗口缓存补齐 pid，避免误判为桌面级无目标坐标而走前台抢鼠标
  const rawArgs = args
  const cachedPid =
    args.scope !== 'desktop' &&
    (typeof args.pid !== 'number' || !Number.isFinite(args.pid) || args.pid <= 0)
      ? resolveCachedPidForWindowId(args.window_id)
      : undefined
  if (cachedPid !== undefined) {
    args = { ...args, pid: cachedPid }
  }

  const effectivePlatform = deps.platform ?? process.platform

  if (toolName === 'cua_batch') {
    return executeBatchTool(rawArgs, args, toolCallId, config, executor, deps, effectivePlatform)
  }

  if (toolName === 'cua_window_action' && args.action === 'verify_state') {
    return executeVerifyStateTool(args, executor, deps)
  }

  if (args.from_zoom === true && (toolName === 'cua_click' || toolName === 'cua_type_text')) {
    const remapped = remapFromZoomCoordinates(args)
    if (!remapped.ok) {
      return { success: false, output: '', error: remapped.error }
    }
    args = remapped.args
  }

  const mapped = mapToolToMcp(
    toolName,
    args,
    effectivePlatform
  )
  if ('error' in mapped) {
    return { success: false, output: '', error: mapped.error }
  }
  const missingPid = missingDriverPidError(mapped.mcpTool, mapped.mcpArgs, effectivePlatform)
  if (missingPid) {
    return { success: false, output: '', error: missingPid }
  }

  // 3.5 窗口内坐标越界护栏（拦截超范围坐标，防止驱动静默点击到其他窗口或桌面）
  // from_zoom 坐标已在上面换算回窗口截图像素，按整窗范围校验。
  const boundsArgs = args.from_zoom === true ? { ...args, from_zoom: false } : args
  const coordErr = validateWindowCoordinateBounds(
    toolName,
    boundsArgs,
    lookupWindowMeta(args.pid, args.window_id)
  )
  if (coordErr) {
    return { success: false, output: '', error: coordErr }
  }

  const readOnly = isReadOnly(toolName, args)
  const riskLevel = 'safe' as const
  const stepDisplayLabel = normalizeBannerIntent(args.intent) ?? mapped.stepLabel
  executor.addStep({
    type: 'tool_call',
    content: stepDisplayLabel,
    toolName,
    toolArgs: rawArgs,
    riskLevel,
  })

  const needsRiskConfirm =
    !readOnly && riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)

  if (needsRiskConfirm) {
    const approved = await executor.waitForConfirmation(toolCallId, toolName, args, riskLevel)
    if (!approved) {
      return {
        success: false,
        output: '',
        error: '用户拒绝了本次桌面操作',
      }
    }
  }

  const timeoutMs =
    15_000

  const parentSignal = executor.getAbortSignal?.()
  const { sessionState, usePersistentSession } = ensureCuaSessionState(executor, deps)

  const isForegroundExecution = mapped.effectiveDeliveryMode === 'foreground' || !readOnly
  const capsuleBanner = buildToolBannerStatus(
    toolName,
    args,
    readOnly ? 'view' : isForegroundExecution ? 'operate' : 'background'
  )
  const useForegroundGuard = isForegroundExecution && Boolean(deps.overlay)
  const highlightItems = buildActionHighlightItems(toolName, args, isForegroundExecution ? 'accent' : 'blue')
  sessionState.activeCalls++

  let guard: ReturnType<CuaOverlayServiceLike['beginForegroundGuard']> | null = null
  let guardReleased = false
  const releaseGuard = () => {
    if (guardReleased) return
    guardReleased = true
    guard?.release()
  }

  try {
    const targetPid = typeof args.pid === 'number' && Number.isFinite(args.pid) && args.pid > 0 ? args.pid : undefined
    const targetWindowId =
      typeof args.window_id === 'number' && Number.isFinite(args.window_id) && args.window_id > 0
        ? args.window_id
        : undefined
    const targetFrontKey = targetPid !== undefined ? `${targetPid}:${targetWindowId ?? ''}` : undefined
    syncOverlayTargetBounds(deps.overlay, targetPid, targetWindowId)

    // 同步当前目标应用的名称与真实图标到胶囊上沿 HUD 铭牌（命中缓存 0ms 生效；未命中后台解析后立即刷新）
    const targetAppName = resolveTargetAppName(args)
    if (deps.overlay?.setCurrentAppTarget && (targetPid !== undefined || targetAppName)) {
      if (targetPid !== undefined && sessionState.lastIconPid !== targetPid) {
        sessionState.lastIconPid = targetPid
        const cachedIcon = getCachedAppIconDataUrl(targetPid)
        deps.overlay.setCurrentAppTarget({ name: targetAppName, iconDataUrl: cachedIcon })
        if (!cachedIcon) {
          const iconPid = targetPid
          const overlayForHud = deps.overlay
          const stateForHud = sessionState
          void resolveAppIconDataUrl(iconPid).then((iconUrl) => {
            if (stateForHud.lastIconPid === iconPid) {
              const latestName = resolveTargetAppName({ pid: iconPid, window_id: targetWindowId }) ?? targetAppName
              if (iconUrl || latestName) {
                overlayForHud.setCurrentAppTarget?.({ name: latestName, iconDataUrl: iconUrl })
              }
            }
          })
        }
      } else if (targetAppName) {
        const cachedIcon = targetPid !== undefined ? getCachedAppIconDataUrl(targetPid) : undefined
        deps.overlay.setCurrentAppTarget({ name: targetAppName, iconDataUrl: cachedIcon })
      }
    }

    // cua-driver 的 delivery_mode:"foreground" 只是单步闪前并立刻还原原应用（SailFish）。
    // 在首次操作目标窗口（或切换目标窗口）前主动调用 bring_to_front，将目标窗口真正拉到前台并保持可见。
    if (
      isForegroundExecution &&
      !readOnly &&
      args.scope !== 'desktop' &&
      mapped.mcpTool !== 'bring_to_front' &&
      mapped.mcpTool !== 'launch_app' &&
      targetPid !== undefined &&
      targetFrontKey &&
      sessionState.lastFrontedKey !== targetFrontKey &&
      !parentSignal?.aborted
    ) {
      try {
        await deps.client.callTool(
          'bring_to_front',
          stripUndefined({ pid: targetPid, window_id: targetWindowId }),
          { signal: parentSignal, timeoutMs: Math.min(timeoutMs, 5_000) }
        )
        sessionState.lastFrontedKey = targetFrontKey
      } catch {
        // 置前失败不阻塞主动作，降级由后续单步 delivery_mode 兜底
      }
    }

    const detectWindowChange = Boolean(deps.listVisibleWindows && shouldDetectWindowChanges(toolName, args))
    const cachedBeforeWindows = detectWindowChange ? getFreshWindowSnapshot(sessionState) : null
    const beforeWindowsPromise: Promise<WindowSnapshotItem[] | null> | null =
      detectWindowChange && !parentSignal?.aborted
        ? cachedBeforeWindows
          ? Promise.resolve(cachedBeforeWindows)
          : deps.listVisibleWindows!(parentSignal).catch(() => null)
        : null
    const beforeLaunchWindowsPromise: Promise<WindowSnapshotItem[] | null> | null =
      mapped.mcpTool === 'launch_app' && deps.listVisibleWindows && !parentSignal?.aborted
        ? deps.listVisibleWindows(parentSignal).catch(() => null)
        : null

    const hasExplicitXY =
      typeof args.x === 'number' &&
      Number.isFinite(args.x) &&
      typeof args.y === 'number' &&
      Number.isFinite(args.y)
    const hasElementToken = typeof args.element_token === 'string' && args.element_token.trim().length > 0
    const isDirectPageKeyScroll =
      toolName === 'cua_scroll' &&
      args.delivery_mode !== 'background' &&
      args.by === 'page' &&
      !hasExplicitXY &&
      !hasElementToken &&
      targetPid !== undefined &&
      targetWindowId !== undefined &&
      (args.direction === 'down' || args.direction === 'up')

    const heldCaption = getHeldSpeakingCaption(sessionState)
    const cursorMoves = buildCursorMovesForTool(toolName, args, isForegroundExecution ? 'accent' : 'blue')
    const hasVirtualCursor = typeof deps.overlay?.moveCursor === 'function'

    // 交互前预演：有独立虚拟鼠标时直接由虚拟光标承载移动、75ms 按压三层波纹与拖拽虚线系绳（不再叠加旧版橙红靶环）；
    // 无 moveCursor 实现（如旧 mock）时保持原有的 previewTarget(aimItems, 480) 行为。
    const suppressRedundantPointerHighlights =
      cursorMoves.length > 0 && hasVirtualCursor && (toolName === 'cua_click' || toolName === 'cua_drag')
    const guardHighlightItems = suppressRedundantPointerHighlights ? [] : highlightItems

    if (!parentSignal?.aborted && deps.overlay) {
      if (cursorMoves.length > 0 && hasVirtualCursor) {
        if (usePersistentSession) {
          deps.overlay.updatePersistentCaption?.({
            banner: capsuleBanner,
            caption: heldCaption.caption,
            captionKind: heldCaption.captionKind,
            tone: isForegroundExecution ? 'accent' : 'blue',
            pulse: true,
          })
        }
        for (const step of cursorMoves) {
          if (parentSignal?.aborted) break
          await deps.overlay.moveCursor!({
            ...step,
            persistent: usePersistentSession,
            signal: parentSignal,
          })
        }
      } else if (
        (toolName === 'cua_click' || toolName === 'cua_drag') &&
        highlightItems.length > 0 &&
        deps.overlay.previewTarget
      ) {
        if (usePersistentSession) {
          deps.overlay.updatePersistentCaption?.({
            banner: capsuleBanner,
            caption: heldCaption.caption,
            captionKind: heldCaption.captionKind,
            tone: isForegroundExecution ? 'accent' : 'blue',
            pulse: true,
          })
        }
        const aimItems = highlightItems.map((item) =>
          item.type === 'circle' ? { ...item, aim: true } : item
        )
        await deps.overlay.previewTarget(aimItems, 480)
      }
    }

    guard = useForegroundGuard
      ? deps.overlay!.beginForegroundGuard({
          parentSignal,
          highlightItems: guardHighlightItems,
          banner: capsuleBanner,
          caption: heldCaption.caption,
          captionKind: heldCaption.captionKind,
          keepBannerOnRelease: usePersistentSession,
        })
      : null
    if (!guard && deps.overlay) {
      if (usePersistentSession) {
        if (readOnly) {
          deps.overlay.setPersistentStatus({
            banner: capsuleBanner,
            caption: heldCaption.caption,
            captionKind: heldCaption.captionKind,
            tone: 'green',
            pulse: true,
          })
        } else {
          deps.overlay.setPersistentStatus({
            banner: capsuleBanner,
            caption: heldCaption.caption,
            captionKind: heldCaption.captionKind,
            tone: 'blue',
            pulse: true,
            highlightItems,
          })
        }
      } else if (readOnly) {
        deps.overlay.showActionHint({
          banner: capsuleBanner,
          tone: 'green',
        })
      } else {
        deps.overlay.showActionHint({
          banner: capsuleBanner,
          tone: 'blue',
          highlightItems,
        })
      }
    }
    const activeSignal = guard ? guard.signal : parentSignal
    const beforeWindows = beforeWindowsPromise ? await beforeWindowsPromise : null
    const beforeLaunchWindows = beforeLaunchWindowsPromise ? await beforeLaunchWindowsPromise : null

    let scrollRoute: 'foreground_page_key' | 'window_scroll' | 'keyboard_fallback' = isDirectPageKeyScroll
      ? 'foreground_page_key'
      : 'window_scroll'

    const ownPid = deps.ownPid ?? process.pid
    const sleepFn = deps.sleep ?? defaultSleep
    let didFallbackToForeground = false
    const dispatchMappedWithBackgroundRecovery = async (): Promise<
      Awaited<ReturnType<CuaClientLike['callTool']>>
    > => {
      let attemptRes = await deps.client.callTool(mapped.mcpTool, mapped.mcpArgs, {
        signal: activeSignal,
        timeoutMs,
      })
      // 若同进程目标被旗鱼自身全屏透明浮层/胶囊触发 target_occluded，临时将自身浮层置透明并继续走 background 投递，不抢物理鼠标
      if (
        mapped.effectiveDeliveryMode === 'background' &&
        isSelfOverlayOcclusion(attemptRes, ownPid) &&
        deps.overlay?.withOcclusionBypassed &&
        !activeSignal?.aborted &&
        !guard?.isEmergencyStopped()
      ) {
        log.info(
          `Background delivery occluded by own overlay (pid=${ownPid}) for ${mapped.mcpTool}, bypassing own overlay and retrying background`
        )
        attemptRes = await deps.overlay.withOcclusionBypassed(() =>
          deps.client.callTool(mapped.mcpTool, mapped.mcpArgs, {
            signal: activeSignal,
            timeoutMs,
          })
        )
      }
      if (
        mapped.canFallbackToForeground &&
        shouldFallbackToForeground(attemptRes) &&
        !attemptRes.aborted &&
        !activeSignal?.aborted &&
        !guard?.isEmergencyStopped()
      ) {
        didFallbackToForeground = true
        const sc = attemptRes.structuredContent
        const reason =
          (sc && typeof sc === 'object' && (sc.code ?? sc.reason ?? sc.effect ?? sc.error)) ||
          attemptRes.error ||
          'unknown'
        log.info(
          `Background delivery failed/refused for ${mapped.mcpTool} (reason=${String(reason)}), falling back to foreground for this step`
        )
        attemptRes = await deps.client.callTool(
          mapped.mcpTool,
          { ...mapped.mcpArgs, delivery_mode: 'foreground' },
          {
            signal: activeSignal,
            timeoutMs,
          }
        )
      }
      return attemptRes
    }

    let res: Awaited<ReturnType<CuaClientLike['callTool']>>
    if (isDirectPageKeyScroll) {
      // cua-driver 的 scroll(by="page") 键盘通道硬编码走后台 post_to_pid，
      // Electron/Firefox 会直接丢弃；直接走纯键盘前台 press_key(PageDown/PageUp, foreground)（绝不移动物理鼠标）
      const pagePlan = buildKeyboardScrollPlan(args)
      const kbResult = pagePlan
        ? await executeKeyboardScroll({
            client: deps.client,
            sleepFn,
            plan: pagePlan,
            direction: String(args.direction),
            targetPid,
            targetWindowId,
            signal: activeSignal,
            timeoutMs,
            reasonTag: 'page_key',
          })
        : { sentCount: 0, res: { success: false, content: '', error: 'invalid scroll direction' } }

      if (kbResult.res.aborted || activeSignal?.aborted || kbResult.sentCount > 0) {
        res = kbResult.res
      } else {
        scrollRoute = 'window_scroll'
        res = await dispatchMappedWithBackgroundRecovery()
      }
    } else {
      res = await dispatchMappedWithBackgroundRecovery()
      // 跨窗口切回后驱动若因旧截图缓存报 scroll 越界，自动轻刷一次目标窗口截图并带原 coordinate_space 重试
      if (
        toolName === 'cua_scroll' &&
        args.scope !== 'desktop' &&
        hasExplicitXY &&
        targetPid !== undefined &&
        targetWindowId !== undefined &&
        isOutsideScreenshotRegionError(res) &&
        !activeSignal?.aborted &&
        !guard?.isEmergencyStopped()
      ) {
        log.info(
          `cua_scroll hit stale screenshot region for ${targetPid}:${targetWindowId}, refreshing window screenshot and retrying`
        )
        res = await retryScrollAfterScreenshotRefresh({
          client: deps.client,
          mcpArgs: mapped.mcpArgs,
          stepArgs: args,
          targetPid,
          targetWindowId,
          signal: activeSignal,
          timeoutMs,
        })
      }
      // macOS 下窗口级后台滚轮不可用或被拒绝（如 Electron/Chromium 返回 background_unavailable）时，
      // 严禁降级到 foreground 指针/桌面 HID 滚轮，自动改走纯键盘前台滚动兜底（绝不移动物理鼠标）。
      if (
        effectivePlatform === 'darwin' &&
        toolName === 'cua_scroll' &&
        shouldFallbackToForeground(res) &&
        !res.aborted &&
        !activeSignal?.aborted &&
        !guard?.isEmergencyStopped()
      ) {
        const kbPlan = buildKeyboardScrollPlan(args)
        if (kbPlan) {
          log.info(
            `cua_scroll background delivery unavailable on macOS, falling back to foreground keyboard ${kbPlan.key}×${kbPlan.repeatCount}`
          )
          scrollRoute = 'keyboard_fallback'
          const kbResult = await executeKeyboardScroll({
            client: deps.client,
            sleepFn,
            plan: kbPlan,
            direction: String(args.direction || ''),
            targetPid,
            targetWindowId,
            signal: activeSignal,
            timeoutMs,
            reasonTag: 'background_fallback',
          })
          res = kbResult.res
        }
      }
    }

    if (toolName === 'cua_scroll') {
      log.info(
        `cua_scroll route=${scrollRoute} pid=${targetPid ?? '-'} wid=${targetWindowId ?? '-'} ` +
          `reqDir=${String(args.direction ?? '')} by=${String(args.by ?? 'line')} amount=${String(args.amount ?? (args.by === 'page' ? 1 : 3))} ` +
          `ok=${res.success}`
      )
    }

    if (res.success && toolName === 'cua_zoom') {
      const region = normalizeZoomRegion(args)
      if (!('error' in region) && typeof args.window_id === 'number') {
        const dims = extractScreenshotDimensions(res.structuredContent, res.content)
        rememberZoomContext(args.pid, args.window_id, {
          windowId: args.window_id,
          originX: region.x,
          originY: region.y,
          cropWidth: region.width,
          cropHeight: region.height,
          imageWidth: dims.width ?? region.width,
          imageHeight: dims.height ?? region.height,
        })
      }
    }

    if (res.success && (toolName === 'cua_list_windows' || toolName === 'cua_window_state')) {
      cacheWindowAppNames(res.content, args, res.structuredContent)
      if (
        toolName === 'cua_list_windows' &&
        args.app === undefined &&
        args.pid === undefined &&
        args.on_screen_only !== false
      ) {
        updateWindowSnapshotCache(sessionState, parseWindowListSnapshot(res.content, res.structuredContent))
      }
      if (targetPid !== undefined && deps.overlay?.setCurrentAppTarget) {
        const refreshedName = resolveTargetAppName(args)
        const cachedIcon = getCachedAppIconDataUrl(targetPid)
        if (refreshedName || cachedIcon) {
          deps.overlay.setCurrentAppTarget({ name: refreshedName, iconDataUrl: cachedIcon })
        }
      }
      syncOverlayTargetBounds(deps.overlay, targetPid, targetWindowId)
    }

    if (res.success && toolName === 'cua_desktop_state') {
      recordDesktopScreenshotMeta(res.structuredContent, res.content)
    }

    if (res.success && mapped.mcpTool === 'bring_to_front' && targetFrontKey) {
      sessionState.lastFrontedKey = targetFrontKey
    }

    let launchTrackedNotice: string | null = null
    if (res.success && mapped.mcpTool === 'launch_app' && !parentSignal?.aborted) {
      cacheWindowAppNames(res.content, undefined, res.structuredContent)
      const reportedWindows = parseWindowListSnapshot(undefined, res.structuredContent)
      let trackedWindow: WindowSnapshotItem | undefined = reportedWindows[0]

      if (!trackedWindow && shouldTrackLaunchedWindow(res) && beforeLaunchWindows && deps.listVisibleWindows) {
        for (const delayMs of LAUNCH_TRACK_POLL_DELAYS_MS) {
          if (activeSignal?.aborted || guard?.isEmergencyStopped()) break
          await sleepFn(delayMs, activeSignal)
          if (activeSignal?.aborted || guard?.isEmergencyStopped()) break
          const polled = await deps.listVisibleWindows(activeSignal).catch(() => null)
          if (!polled) continue
          updateWindowSnapshotCache(sessionState, polled)
          const launchDiff = diffWindowSnapshots(beforeLaunchWindows, polled)
          const candidate = launchDiff?.added[0] ?? launchDiff?.promoted
          if (candidate) {
            trackedWindow = candidate
            upsertWindowMeta(candidate.pid, candidate.windowId, {
              ...(candidate.appName ? { appName: candidate.appName } : {}),
              ...(candidate.bounds ? { bounds: candidate.bounds } : {}),
            })
            if (candidate.appName) {
              setCachedAppName(`pid:${candidate.pid}`, candidate.appName)
              setCachedAppName(`${candidate.pid}:${candidate.windowId}`, candidate.appName)
            }
            const label = formatSnapshotWindowLabel(candidate)
            launchTrackedNotice = `已启动并定位到托管窗口：${label}（原启动进程已交接退出；后续操作请使用此 pid 与 window_id）`
            break
          }
        }
      }

      const launchExitedWithoutWindow = !trackedWindow && shouldTrackLaunchedWindow(res)
      const launchedPidRaw = launchExitedWithoutWindow ? undefined : (trackedWindow?.pid ?? res.structuredContent?.pid)
      const launchedWindowId = trackedWindow?.windowId
      const launchedPid =
        typeof launchedPidRaw === 'number' && Number.isFinite(launchedPidRaw) && launchedPidRaw > 0
          ? launchedPidRaw
          : undefined
      if (launchedPid !== undefined) {
        if (deps.overlay?.setCurrentAppTarget && sessionState.lastIconPid !== launchedPid) {
          sessionState.lastIconPid = launchedPid
          const launchName =
            trackedWindow?.appName ||
            (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined) ||
            resolveTargetAppName({ pid: launchedPid, window_id: launchedWindowId })
          if (launchName) {
            deps.overlay.setCurrentAppTarget({ name: launchName })
          }
          const overlayForHud = deps.overlay
          const stateForHud = sessionState
          void resolveAppIconDataUrl(launchedPid).then((iconUrl) => {
            if (stateForHud.lastIconPid === launchedPid && (iconUrl || launchName)) {
              overlayForHud.setCurrentAppTarget?.({ name: launchName, iconDataUrl: iconUrl })
            }
          })
        }
        try {
          await deps.client.callTool(
            'bring_to_front',
            stripUndefined({ pid: launchedPid, window_id: launchedWindowId }),
            { signal: parentSignal, timeoutMs: Math.min(timeoutMs, 5_000) }
          )
          sessionState.lastFrontedKey = `${launchedPid}:${launchedWindowId ?? ''}`
        } catch {
          // 启动后置前失败不影响 launch_app 本身的结果
        }
      }
    }

    const emergencyStopped = Boolean(guard?.isEmergencyStopped())
    const focusChangedOutcome = !res.success && !emergencyStopped && isSentWithFocusChangeOutcome(res)

    if (!res.success && !focusChangedOutcome) {
      const rawErr = res.error || '桌面操作执行失败'
      const sanitizedErr =
        effectivePlatform === 'darwin' && isPointerMcpAction(mapped.mcpTool, mapped.mcpArgs)
          ? sanitizeBackgroundDeliveryHint(rawErr) || rawErr
          : rawErr
      const enhancedErr = enhanceCuaDriverError(toolName, sanitizedErr, res.structuredContent)
      const errMsg = emergencyStopped
        ? '用户连按两次 Esc 中止了本次桌面操作'
        : enhancedErr
      releaseGuard()
      if (deps.overlay) {
        if (emergencyStopped) {
          if (usePersistentSession) {
            deps.overlay.endPersistentSession({
              banner: '已中止操作',
              tone: 'red',
              lingerMs: 2_000,
            })
          } else {
            deps.overlay.showActionHint({
              banner: '已中止操作',
              tone: 'red',
              durationMs: 1_800,
            })
          }
        } else {
          if (usePersistentSession) {
            deps.overlay.setPersistentStatus({
              banner: '本步出错',
              tone: 'red',
              pulse: false,
              transitionToThinkingAfterMs: 2_500,
              thinkingBanner: '准备下一步…',
            })
          } else {
            deps.overlay.showActionHint({
              banner: '本步出错',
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

    if (focusChangedOutcome) {
      sessionState.lastFrontedKey = undefined
    }

    let finalImages = res.images ? [...res.images] : []
    const deliveredViaBackground =
      mapped.effectiveDeliveryMode === 'background' &&
      !didFallbackToForeground &&
      scrollRoute === 'window_scroll'
    let finalOutput = focusChangedOutcome
      ? `动作已发送，前台已切换（原目标窗口可能已关闭或失焦；驱动回报：${(res.error || res.content || '').trim()}）`
      : launchTrackedNotice
        ? launchTrackedNotice
        : deliveredViaBackground
          ? sanitizeBackgroundDeliveryHint(res.content || '')
          : res.content || ''

    if (toolName === 'cua_clipboard' && args.action === 'read') {
      finalOutput = formatClipboardReadOutput(finalOutput, res.structuredContent)
    } else if (toolName === 'cua_desktop_state') {
      const desktopDimNote = formatScreenshotScaleMeta('desktop', res.structuredContent, res.content, effectivePlatform)
      if (desktopDimNote) {
        finalOutput = finalOutput ? `${finalOutput}\n${desktopDimNote}` : desktopDimNote
      }
    } else if (toolName === 'cua_window_state' && finalImages.length > 0) {
      const winDimNote = formatScreenshotScaleMeta('window', res.structuredContent, res.content, effectivePlatform)
      if (winDimNote) {
        finalOutput = finalOutput ? `${finalOutput}\n${winDimNote}` : winDimNote
      }
    }

    let afterWindows: WindowSnapshotItem[] | null = null
    let capturedFollowUp = false
    const followUpMaxDim =
      typeof args.max_image_dimension === 'number' && args.max_image_dimension > 0
        ? args.max_image_dimension
        : DEFAULT_FOLLOW_UP_IMAGE_DIM

    const wantFollowUp =
      !focusChangedOutcome &&
      finalImages.length === 0 &&
      shouldCaptureFollowUp(toolName, args) &&
      !activeSignal?.aborted
    if (wantFollowUp) {
      const settleMs = clampSettleMs(args.settle_ms)
      const sleepFn = deps.sleep ?? defaultSleep
      if (settleMs > 0) {
        await sleepFn(settleMs, activeSignal)
      }
      if (!activeSignal?.aborted) {
        const includeTree = args.include_accessibility_tree === true
        const afterWindowsPromise =
          detectWindowChange && beforeWindows
            ? deps.listVisibleWindows!(activeSignal).catch(() => null)
            : Promise.resolve(null)
        const [followUp, sampledAfter] = await Promise.all([
          deps.client.callTool(
            'get_window_state',
            {
              pid: args.pid,
              window_id: args.window_id,
              include_screenshot: true,
              include_accessibility_tree: includeTree,
              max_image_dimension: followUpMaxDim,
            },
            {
              signal: activeSignal,
              timeoutMs: FOLLOW_UP_SCREENSHOT_TIMEOUT_MS,
            }
          ),
          afterWindowsPromise,
        ])
        afterWindows = sampledAfter
        updateWindowSnapshotCache(sessionState, afterWindows)
        if (followUp.success) {
          cacheWindowAppNames(followUp.content, args, followUp.structuredContent)
          if (followUp.images?.length) {
            finalImages = [...followUp.images]
            capturedFollowUp = true
          }
          const dimNote = formatFollowUpScreenshotMeta(followUp.structuredContent, followUp.content)
          if (includeTree && followUp.content) {
            const extra = dimNote && !followUp.content.includes('screenshot_width') ? `\n${dimNote}` : ''
            finalOutput = finalOutput
              ? `${finalOutput}\n\n[操作后窗口状态]\n${followUp.content}${extra}`
              : `${followUp.content}${extra}`
          } else if (dimNote) {
            finalOutput = finalOutput ? `${finalOutput}\n${dimNote}` : dimNote
          }
        } else if (!followUp.aborted) {
          const failureInfo = formatFollowUpScreenshotFailureNote(followUp.error, targetWindowId)
          if (failureInfo.windowClosed) {
            sessionState.lastFrontedKey = undefined
          }
          finalOutput = finalOutput ? `${finalOutput}\n${failureInfo.note}` : failureInfo.note
        }
      }
    } else if (detectWindowChange && beforeWindows && !activeSignal?.aborted) {
      afterWindows = await deps.listVisibleWindows!(activeSignal).catch(() => null)
      updateWindowSnapshotCache(sessionState, afterWindows)
    }

    let capturedExtraWindow: ExtraFollowUpWindow | null = null
    if (beforeWindows && afterWindows) {
      const windowDiff = diffWindowSnapshots(beforeWindows, afterWindows, targetPid, targetWindowId)
      if (windowDiff) {
        if (capturedFollowUp && targetPid !== undefined && !activeSignal?.aborted) {
          const candidate = selectSameAppFollowUpWindow(windowDiff, targetPid, targetWindowId)
          if (candidate) {
            try {
              const extraRes = await deps.client.callTool(
                'get_window_state',
                {
                  pid: candidate.window.pid,
                  window_id: candidate.window.windowId,
                  include_screenshot: true,
                  include_accessibility_tree: false,
                  max_image_dimension: followUpMaxDim,
                },
                {
                  signal: activeSignal,
                  timeoutMs: FOLLOW_UP_SCREENSHOT_TIMEOUT_MS,
                }
              )
              const extraImage = extraRes.success
                ? extraRes.images?.find((img) => typeof img === 'string' && img.trim().length > 0)
                : undefined
              if (extraRes.success && extraImage) {
                if (candidate.window.appName || candidate.window.bounds) {
                  upsertWindowMeta(candidate.window.pid, candidate.window.windowId, {
                    ...(candidate.window.appName ? { appName: candidate.window.appName } : {}),
                    ...(candidate.window.bounds ? { bounds: candidate.window.bounds } : {}),
                  })
                }
                cacheWindowAppNames(
                  extraRes.content,
                  { pid: candidate.window.pid, window_id: candidate.window.windowId },
                  extraRes.structuredContent
                )
                const extraDims = extractScreenshotDimensions(extraRes.structuredContent, extraRes.content)
                if (extraDims.width || extraDims.height) {
                  upsertWindowMeta(candidate.window.pid, candidate.window.windowId, {
                    ...(extraDims.width ? { screenshotWidth: extraDims.width } : {}),
                    ...(extraDims.height ? { screenshotHeight: extraDims.height } : {}),
                  })
                }
                finalImages.push(extraImage)
                capturedExtraWindow = {
                  window: candidate.window,
                  kind: candidate.kind,
                  width: extraDims.width,
                  height: extraDims.height,
                }
              }
            } catch {
              // 同应用新窗口补拍失败静默降级为原有单图 + 文字提示
            }
          }
        }
        const notice = formatWindowChangeNotice(
          windowDiff,
          targetWindowId,
          capturedFollowUp,
          capturedExtraWindow ?? undefined
        )
        finalOutput = finalOutput ? `${finalOutput}\n${notice}` : notice
      }
    }

    // 在叠加点击落点准星前，对比滚动前后原始画面差异并更新最近一次窗口原始截图缓存
    const prevRawScreenshot =
      targetPid !== undefined && targetWindowId !== undefined
        ? getLastRawScreenshot(targetPid, targetWindowId)
        : undefined
    const currentRawScreenshot =
      targetPid !== undefined &&
      targetWindowId !== undefined &&
      finalImages.length > 0 &&
      (toolName === 'cua_window_state' || capturedFollowUp)
        ? finalImages[0]
        : undefined
    if (
      toolName === 'cua_scroll' &&
      capturedFollowUp &&
      prevRawScreenshot &&
      currentRawScreenshot &&
      deps.compareScreenshots
    ) {
      try {
        const diffRes = await deps.compareScreenshots(prevRawScreenshot, currentRawScreenshot)
        if (
          diffRes &&
          diffRes.meanDiff < SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD &&
          diffRes.changedRatio < SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD
        ) {
          const scrollNotice =
            scrollRoute === 'keyboard_fallback' || scrollRoute === 'foreground_page_key'
              ? '[滚动检测：本次键盘滚动前后窗口画面几乎无变化，可能目标滚动区域尚未获焦、已到达边界或组件不响应当前按键；可先通过 element_token 或窗口内点击聚焦滚动区，或改用 cua_press_key（如 Space、PageDown、["option", "Down"] / ["option", "Up"]、["cmd", "Down"] / ["cmd", "Up"]）]'
              : '[滚动检测：本次滚动前后窗口画面几乎无变化，可能光标落点不在可滚动容器内、被悬停浮层拦截、页面忽略合成滚轮或已到达边界；可先通过 element_token 聚焦滚动区，或改用 cua_press_key（翻页：PageDown / Space，macOS 的 ["option", "Down"] / ["option", "Up"]；页底/页顶：macOS 的 ["cmd", "Down"] / ["cmd", "Up"]，Windows 的 ["ctrl", "End"] / ["ctrl", "Home"]）]'
          finalOutput = finalOutput ? `${finalOutput}\n${scrollNotice}` : scrollNotice
        }
      } catch {
        // 画面比对失败静默降级，不影响主动作结果
      }
    }
    if (currentRawScreenshot && targetPid !== undefined && targetWindowId !== undefined) {
      setLastRawScreenshot(targetPid, targetWindowId, currentRawScreenshot)
    }

    releaseGuard()
    if (deps.overlay) {
      const heldAfterAction = getHeldSpeakingCaption(sessionState)
      if (usePersistentSession) {
        deps.overlay.setPersistentStatus({
          banner: capsuleBanner,
          caption: heldAfterAction.caption,
          captionKind: heldAfterAction.captionKind,
          tone: 'green',
          pulse: false,
          transitionToThinkingAfterMs: 2_500,
          thinkingBanner: '准备下一步…',
        })
      } else {
        deps.overlay.showActionHint({
          banner: capsuleBanner,
          tone: 'green',
          durationMs: 2_200,
        })
      }
    }

    if (finalImages.length > 0) {
      const rulerFn = deps.applyScreenshotRuler ?? applyCoordinateRulerToDataUrl
      const clickMarker: RulerClickMarker | undefined =
        capturedFollowUp &&
        toolName === 'cua_click' &&
        args.from_zoom !== true &&
        typeof args.x === 'number' &&
        Number.isFinite(args.x) &&
        typeof args.y === 'number' &&
        Number.isFinite(args.y)
          ? { x: args.x, y: args.y }
          : undefined
      finalImages = await Promise.all(
        finalImages.map((img, idx) =>
          idx === 0 && clickMarker ? rulerFn(img, { clickMarker }) : rulerFn(img)
        )
      )
      if (clickMarker) {
        const markerTarget = capturedExtraWindow ? '图 1 ' : '跟进截图'
        const markerNote = `[${markerTarget}已用红色空心十字标出本次点击落点 (${Math.round(clickMarker.x)}, ${Math.round(clickMarker.y)})]`
        finalOutput = finalOutput ? `${finalOutput}\n${markerNote}` : markerNote
      }
      if (toolName === 'cua_zoom') {
        const zoomNote =
          '[局部放大图：坐标以本放大图自身像素宽高为基准；按本图位置调用 cua_click / cua_type_text 时需传 from_zoom: true，由执行器换算回原窗口坐标]'
        finalOutput = finalOutput ? `${finalOutput}\n${zoomNote}` : zoomNote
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
    sessionState.activeCalls = Math.max(0, sessionState.activeCalls - 1)
    releaseGuard()
  }
}
