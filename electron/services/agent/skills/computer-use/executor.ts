/**
 * 操作电脑（Computer Use）技能 — 工具执行器
 */
import { execFile } from 'node:child_process'
import type { AgentConfig } from '../../types'
import type { ToolExecutorConfig, ToolResult } from '../../tools/types'
import { riskNeedsConfirm } from '../../command-audit'
import {
  cuaMcpClient,
  cuaOverlayService,
  resolveInstalledBinaryPath,
  checkCuaPermissions,
  getCuaWorkMode,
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
import type { CuaPermissionsStatus, CuaWorkMode } from '@shared/types/cua'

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
  getWorkMode?: () => CuaWorkMode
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
  /** 检测 macOS 是否有第三方滚轮工具（如 Mos）开启了全局方向反转 */
  isMacosScrollInverted?: () => Promise<boolean>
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
  lastBackgroundPointerTarget?: {
    pid?: number
    windowId?: number
    x?: number
    y?: number
    elementToken?: string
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

export interface DesktopScreenshotCoordSpace {
  desktopWidth: number
  desktopHeight: number
  screenWidth: number
  screenHeight: number
  generation: number
}

export type DesktopCoordSpaceDims = Omit<DesktopScreenshotCoordSpace, 'generation'>

let cachedMainDisplayScaleFactor: number | null = null
let cachedDesktopCoordSpace: DesktopScreenshotCoordSpace | null = null
let cachedMacosScrollInverted: { value: boolean; fetchedAt: number } | null = null
const MACOS_SCROLL_INVERT_TTL_MS = 30_000
const DESKTOP_SCROLL_DRIFT_WARN_PT = 3

export function clearDesktopCoordSpaceCache(): void {
  cachedDesktopCoordSpace = null
}

export function clearWindowAppNameCache(): void {
  windowAppNameCache.clear()
  windowMetaCache.clear()
  windowLastRawScreenshotCache.clear()
  cachedMainDisplayScaleFactor = null
  cachedDesktopCoordSpace = null
  cachedMacosScrollInverted = null
}

/**
 * 检测本机是否正在运行开启了全局方向反转的 Mos.app（com.caldis.Mos reverse=1）。
 * 纯 macOS 下，CGEventCreateScrollWheelEvent2 发往 kCGHIDEventTap 不受系统自然滚动
 * （com.apple.swipescrolldirection）影响，direction="down" 原生即向下滚；
 * 但若用户运行了 Mos 且开启 reverse=1，Mos 的全局 CGEventTap 会把合成滚轮事件方向翻转，
 * 此时需预先取反以抵消，未运行 Mos 时直接返回 false。
 */
function defaultIsMacosScrollInverted(): Promise<boolean> {
  const now = Date.now()
  if (cachedMacosScrollInverted && now - cachedMacosScrollInverted.fetchedAt < MACOS_SCROLL_INVERT_TTL_MS) {
    return Promise.resolve(cachedMacosScrollInverted.value)
  }
  return new Promise((resolve) => {
    execFile('pgrep', ['-x', 'Mos'], { timeout: 1_000 }, (pgrepErr) => {
      if (pgrepErr) {
        cachedMacosScrollInverted = { value: false, fetchedAt: Date.now() }
        resolve(false)
        return
      }
      execFile(
        'defaults',
        ['read', 'com.caldis.Mos', 'reverse'],
        { timeout: 1_500 },
        (defErr, stdout) => {
          let inverted = false
          if (!defErr && typeof stdout === 'string') {
            const val = stdout.trim().toLowerCase()
            if (val === '1' || val === 'true' || val === 'yes') {
              inverted = true
            }
          }
          cachedMacosScrollInverted = { value: inverted, fetchedAt: Date.now() }
          resolve(inverted)
        }
      )
    })
  })
}

const INVERTED_SCROLL_DIRECTION: Record<string, string> = {
  down: 'up',
  up: 'down',
  left: 'right',
  right: 'left',
}

export function invertScrollDirection(direction: string): string {
  return INVERTED_SCROLL_DIRECTION[direction] ?? direction
}

function parseMainDisplayScaleFactor(
  content: string,
  structuredContent?: Record<string, unknown>
): number | null {
  const raw = structuredContent?.scale_factor
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  const m = content.match(/@\s*([\d.]+)x/i)
  if (m) {
    const parsed = Number(m[1])
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

async function resolveMainDisplayScaleFactor(
  client: CuaClientLike,
  signal?: AbortSignal
): Promise<number | null> {
  if (cachedMainDisplayScaleFactor !== null) {
    return cachedMainDisplayScaleFactor
  }
  try {
    const res = await client.callTool('get_screen_size', {}, { signal, timeoutMs: 3_000 })
    if (!res.success) return null
    const scale = parseMainDisplayScaleFactor(res.content, res.structuredContent)
    if (scale !== null) {
      cachedMainDisplayScaleFactor = scale
    }
    return scale
  } catch {
    return null
  }
}

function toPositiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 解析 get_desktop_state 返回的桌面截图像素尺寸与屏幕逻辑尺寸。
 * 优先读取 structuredContent，缺失字段时从文本（如
 * `desktop screenshot 1280x831 px (screen 1512x982 pts @ 2x)`）正则兜底解析。
 */
export function parseDesktopScreenshotCoordSpace(
  content: string,
  structuredContent?: Record<string, unknown>
): DesktopCoordSpaceDims | null {
  let desktopWidth: number | undefined
  let desktopHeight: number | undefined
  let screenWidth: number | undefined
  let screenHeight: number | undefined

  if (structuredContent && typeof structuredContent === 'object') {
    desktopWidth =
      toPositiveFiniteNumber(structuredContent.screenshot_width) ??
      toPositiveFiniteNumber(structuredContent.desktop_width) ??
      toPositiveFiniteNumber(structuredContent.image_width) ??
      toPositiveFiniteNumber(structuredContent.width)
    desktopHeight =
      toPositiveFiniteNumber(structuredContent.screenshot_height) ??
      toPositiveFiniteNumber(structuredContent.desktop_height) ??
      toPositiveFiniteNumber(structuredContent.image_height) ??
      toPositiveFiniteNumber(structuredContent.height)

    const nestedScreen =
      structuredContent.screen && typeof structuredContent.screen === 'object'
        ? (structuredContent.screen as Record<string, unknown>)
        : undefined
    screenWidth =
      toPositiveFiniteNumber(structuredContent.screen_width) ??
      toPositiveFiniteNumber(structuredContent.display_width) ??
      toPositiveFiniteNumber(nestedScreen?.width)
    screenHeight =
      toPositiveFiniteNumber(structuredContent.screen_height) ??
      toPositiveFiniteNumber(structuredContent.display_height) ??
      toPositiveFiniteNumber(nestedScreen?.height)
  }

  if (content) {
    if (!desktopWidth || !desktopHeight) {
      const desktopMatch = content.match(
        /desktop\s+screenshot\s+(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:px)?/i
      )
      if (desktopMatch) {
        desktopWidth = toPositiveFiniteNumber(Number(desktopMatch[1]))
        desktopHeight = toPositiveFiniteNumber(Number(desktopMatch[2]))
      } else {
        const sw = content.match(/screenshot_width["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)
        const sh = content.match(/screenshot_height["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)
        if (sw && sh) {
          desktopWidth = toPositiveFiniteNumber(Number(sw[1]))
          desktopHeight = toPositiveFiniteNumber(Number(sh[1]))
        } else {
          const pxMatch = content.match(/(\d{2,5})\s*[x×]\s*(\d{2,5})\s*px/i)
          if (pxMatch) {
            desktopWidth = toPositiveFiniteNumber(Number(pxMatch[1]))
            desktopHeight = toPositiveFiniteNumber(Number(pxMatch[2]))
          }
        }
      }
    }

    if (!screenWidth || !screenHeight) {
      const screenMatch = content.match(
        /screen\s+(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:pts?|points?)?/i
      )
      if (screenMatch) {
        screenWidth = toPositiveFiniteNumber(Number(screenMatch[1]))
        screenHeight = toPositiveFiniteNumber(Number(screenMatch[2]))
      } else {
        const rw = content.match(/screen_width["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)
        const rh = content.match(/screen_height["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)
        if (rw && rh) {
          screenWidth = toPositiveFiniteNumber(Number(rw[1]))
          screenHeight = toPositiveFiniteNumber(Number(rh[1]))
        }
      }
    }
  }

  if (desktopWidth && desktopHeight && screenWidth && screenHeight) {
    return { desktopWidth, desktopHeight, screenWidth, screenHeight }
  }
  return null
}

function parseDesktopScrollActualPoint(content: string): { x: number; y: number } | null {
  const match = content.match(/\bat\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/i)
  if (!match) return null
  const x = Number(match[1])
  const y = Number(match[2])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y }
}

function clampInsideBounds(value: number, origin: number, size: number): number {
  if (size <= 2) return origin + size / 2
  return Math.min(origin + size - 1, Math.max(origin + 1, value))
}

function resolveMacosDesktopScrollTargetPoint(
  args: Record<string, unknown>,
  meta: WindowMeta | undefined
): { x: number; y: number } | null {
  if (!meta?.bounds || meta.bounds.width <= 0 || meta.bounds.height <= 0) return null
  const { bounds } = meta
  const hasXY =
    typeof args.x === 'number' &&
    Number.isFinite(args.x) &&
    typeof args.y === 'number' &&
    Number.isFinite(args.y)

  if (hasXY) {
    const scaleX =
      meta.screenshotWidth && meta.screenshotWidth > 0
        ? bounds.width / meta.screenshotWidth
        : 1
    const scaleY =
      meta.screenshotHeight && meta.screenshotHeight > 0
        ? bounds.height / meta.screenshotHeight
        : 1
    return {
      x: clampInsideBounds(bounds.x + (args.x as number) * scaleX, bounds.x, bounds.width),
      y: clampInsideBounds(bounds.y + (args.y as number) * scaleY, bounds.y, bounds.height),
    }
  }
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  }
}

/**
 * 构造 macOS 前台桌面 HID 滚轮（scope:"desktop"）参数：
 * cua-driver-rs 的窗口级 scroll_wheel_at_xy 使用 post_to_pid + LINE 单位，
 * macOS 上的 Electron/Chromium 会静默丢弃此类事件；而 scope:"desktop" 使用
 * 真实光标 + ScrollEventUnit::PIXEL + 全局 HID 队列（与触摸板同一通道）。
 * 1. 驱动默认将传入坐标除以主屏 scale_factor，故未调用过 get_desktop_state 时乘以 scaleFactor 抵消；
 *    一旦同一 cua-driver 进程内成功调用过 get_desktop_state，驱动会切换为按桌面截图像素
 *    乘以 (screenW / desktopW, screenH / desktopH) 换算，此时需传入 desktopCoordSpace 反向折算。
 * 2. 驱动向 kCGHIDEventTap 注入合成滚动增量，纯 macOS 下原生方向即符合语义；
 *    若本机运行了开启全局反转的第三方工具（如 Mos reverse=1），再预先取反 direction 抵消。
 */
export function buildMacosDesktopScrollArgs(
  args: Record<string, unknown>,
  meta: WindowMeta | undefined,
  scaleFactor: number,
  invertDirection = false,
  desktopCoordSpace?: DesktopCoordSpaceDims | null
): Record<string, unknown> | null {
  const targetPoint = resolveMacosDesktopScrollTargetPoint(args, meta)
  if (!targetPoint) return null
  const hasValidDesktopCoordSpace = Boolean(
    desktopCoordSpace &&
      Number.isFinite(desktopCoordSpace.desktopWidth) &&
      desktopCoordSpace.desktopWidth > 0 &&
      Number.isFinite(desktopCoordSpace.desktopHeight) &&
      desktopCoordSpace.desktopHeight > 0 &&
      Number.isFinite(desktopCoordSpace.screenWidth) &&
      desktopCoordSpace.screenWidth > 0 &&
      Number.isFinite(desktopCoordSpace.screenHeight) &&
      desktopCoordSpace.screenHeight > 0
  )
  if (!hasValidDesktopCoordSpace && (!Number.isFinite(scaleFactor) || scaleFactor <= 0)) return null
  const direction = typeof args.direction === 'string' ? args.direction : ''
  if (!direction) return null

  const { x: screenX, y: screenY } = targetPoint

  // scroll_wheel_desktop 在 Excel 等应用下对 by="page" 响应不稳定，
  // 统一发送 by="line" 并按语义粒度折算步长（line 3×、page 8×），限幅在 [1, 50]。
  const requestedBy = args.by === 'page' ? 'page' : 'line'
  const requestedAmount =
    typeof args.amount === 'number' && Number.isFinite(args.amount) && args.amount >= 1
      ? args.amount
      : 3
  const multiplier = requestedBy === 'page' ? 8 : 3
  const desktopAmount = Math.max(1, Math.min(50, Math.round(requestedAmount * multiplier)))

  const mappedX = hasValidDesktopCoordSpace
    ? Number((screenX * (desktopCoordSpace!.desktopWidth / desktopCoordSpace!.screenWidth)).toFixed(1))
    : Number((screenX * scaleFactor).toFixed(1))
  const mappedY = hasValidDesktopCoordSpace
    ? Number((screenY * (desktopCoordSpace!.desktopHeight / desktopCoordSpace!.screenHeight)).toFixed(1))
    : Number((screenY * scaleFactor).toFixed(1))

  return {
    scope: 'desktop',
    x: mappedX,
    y: mappedY,
    direction: invertDirection ? invertScrollDirection(direction) : direction,
    by: 'line',
    amount: desktopAmount,
    delivery_mode: 'foreground',
  }
}

/**
 * 校验发往指定窗口的像素坐标是否越界。
 * cua-driver 收到超范围窗口坐标时会静默换算到屏幕其他区域导致误点，
 * 此处依据缓存的最近一次窗口截图宽高提前拦截。
 */
export function validateWindowCoordinateBounds(
  toolName: string,
  args: Record<string, unknown>,
  meta?: WindowMeta
): string | null {
  if (toolName !== 'cua_click' && toolName !== 'cua_type_text' && toolName !== 'cua_drag') {
    return null
  }
  if (typeof args.window_id !== 'number' || !Number.isFinite(args.window_id)) {
    return null
  }
  if (typeof args.element_token === 'string' && args.element_token.trim().length > 0) {
    return null
  }

  const points: Array<{ label: string; x: number; y: number }> = []
  if (toolName === 'cua_click' || toolName === 'cua_type_text') {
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
  const hasScreenshotSize =
    !isFromZoom &&
    typeof meta?.screenshotWidth === 'number' &&
    meta.screenshotWidth > 0 &&
    typeof meta?.screenshotHeight === 'number' &&
    meta.screenshotHeight > 0

  for (const pt of points) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return `${pt.label} (${String(pt.x)}, ${String(pt.y)}) 不是有效数字，已拦截。`
    }
    if (hasScreenshotSize) {
      const w = meta!.screenshotWidth!
      const h = meta!.screenshotHeight!
      if (pt.x < 0 || pt.x > w || pt.y < 0 || pt.y > h) {
        return `${pt.label} (${pt.x}, ${pt.y}) 超出目标窗口截图范围（宽 ${w} × 高 ${h}，有效范围 x: 0..${w}, y: 0..${h}），已拦截以防误操作其他窗口。请核对最新截图尺寸后重试。`
      }
    } else if (pt.x < 0 || pt.y < 0) {
      return `${pt.label} (${pt.x}, ${pt.y}) 为负数，超出目标窗口范围，已拦截以防误操作其他窗口。`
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
  getWorkMode: () => getCuaWorkMode(getConfigService()),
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

export function formatFollowUpScreenshotMeta(
  structuredContent?: Record<string, unknown>,
  content?: string
): string {
  const { width, height } = extractScreenshotDimensions(structuredContent, content)
  if (width && height) {
    return `[操作后窗口截图：${width}×${height} px，窗口内像素坐标以此截图尺寸为基准]`
  }
  return ''
}

const BACKGROUND_REFUSAL_CODES = new Set([
  'background_unavailable',
  'select_menu_would_raise_window',
  'target_focus_unconfirmed',
  'drag_and_drop_session',
])

/**
 * 判断当前交互调用是否具备 cua-driver 后台 PID/AX 投递条件（不移动真实物理鼠标）。
 * 仅 macOS（darwin）内置 SkyLight SLEventPostToPid 后台投递机制；
 * 桌面级无目标窗口调用（scope:"desktop" 或缺少 pid/element_token）以及带 modifier 的点击不走后台。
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
 * 判断一次后台投递调用是否应自动单步降级回 delivery_mode: 'foreground'。
 * 仅在明确失败（非取消）或驱动返回结构化拒绝（effect:"refused" / 后台不可用错误码）时降级，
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

const SAME_SPOT_FOREGROUND_RETRY_RADIUS_PX = 24
const SAME_SPOT_DRAG_RETRY_RADIUS_PX = 48
const SAME_SPOT_FOREGROUND_RETRY_WINDOW_MS = 30_000

function extractPointerTargetCoords(
  args: Record<string, unknown>
): { x?: number; y?: number; isDrag: boolean } {
  const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined
  const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined
  if (x !== undefined && y !== undefined) {
    return { x, y, isDrag: false }
  }
  const fromX = typeof args.from_x === 'number' && Number.isFinite(args.from_x) ? args.from_x : undefined
  const fromY = typeof args.from_y === 'number' && Number.isFinite(args.from_y) ? args.from_y : undefined
  if (fromX !== undefined && fromY !== undefined) {
    return { x: fromX, y: fromY, isDrag: true }
  }
  return { isDrag: false }
}

/**
 * 判断一次显式 delivery_mode:'foreground' 调用是否为紧接在同落点后台点击/拖拽后的真实重试。
 * 只有同窗口、同元素或半径内（点击 24px / 拖拽起点 48px）的同落点在 30 秒内重试，才放行显式 foreground；
 * 其余新落点或跨应用点击（例如模型受驱动提示语影响惯性续传 delivery_mode:'foreground'）一律恢复后台优先，不抢物理鼠标。
 */
export function isSameSpotBackgroundRetry(
  prev: CuaSessionState['lastBackgroundPointerTarget'] | undefined,
  args: Record<string, unknown>,
  now = Date.now()
): boolean {
  if (!prev || now - prev.at > SAME_SPOT_FOREGROUND_RETRY_WINDOW_MS) return false
  const pid = typeof args.pid === 'number' && Number.isFinite(args.pid) && args.pid > 0 ? args.pid : undefined
  const wid = typeof args.window_id === 'number' && Number.isFinite(args.window_id) && args.window_id > 0 ? args.window_id : undefined
  if (prev.pid !== undefined && pid !== prev.pid) return false
  if (prev.windowId !== undefined && wid !== prev.windowId) return false
  const token = typeof args.element_token === 'string' && args.element_token.trim() ? args.element_token.trim() : undefined
  if (prev.elementToken && token) {
    return prev.elementToken === token
  }
  const { x, y, isDrag } = extractPointerTargetCoords(args)
  if (prev.x !== undefined && prev.y !== undefined && x !== undefined && y !== undefined) {
    const radius = isDrag ? SAME_SPOT_DRAG_RETRY_RADIUS_PX : SAME_SPOT_FOREGROUND_RETRY_RADIUS_PX
    return Math.hypot(x - prev.x, y - prev.y) <= radius
  }
  return false
}

/**
 * 清理 cua-driver 后台投递成功回执中自带的 `retry/re-call with delivery_mode:"foreground"` 模板提示语，
 * 避免模型在默认前台可见模式下误以为点击或输入失败而主动切到 foreground 抢物理鼠标。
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
  effectiveDeliveryMode: CuaWorkMode
  /** 是否在 foreground 工作模式下主动优先使用后台投递（失败/拒绝时允许单步降级回 foreground） */
  canFallbackToForeground: boolean
}

function withResolvedDeliveryMode(
  mcpTool: string,
  args: Record<string, unknown>,
  workMode: CuaWorkMode,
  platform: NodeJS.Platform,
  allowExplicitForegroundRetry = false
): ResolvedDelivery {
  const cleaned = stripFollowUpOptions(args)
  if (workMode === 'background') {
    const deliveryMode: CuaWorkMode = cleaned.delivery_mode === 'foreground' ? 'foreground' : 'background'
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: deliveryMode,
      }),
      effectiveDeliveryMode: deliveryMode,
      canFallbackToForeground: false,
    }
  }
  // foreground 工作模式：
  // 1) 显式要求 background 时直接走 background；
  // 2) 在支持后台投递的平台与目标上下文下，默认优先走 background（窗口已置前可见、不抢物理鼠标）；
  //    仅当紧接在同落点后台点击后重试（allowExplicitForegroundRetry）时，才放行模型显式传入的 delivery_mode:'foreground'，
  //    防止模型惯性携带 delivery_mode:'foreground' 导致后续新位置/新应用持续抢物理鼠标。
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
  if (cleaned.delivery_mode === 'foreground' && allowExplicitForegroundRetry) {
    return {
      args: stripUndefined({
        ...cleaned,
        delivery_mode: 'foreground',
      }),
      effectiveDeliveryMode: 'foreground',
      canFallbackToForeground: false,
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
  effectiveDeliveryMode?: CuaWorkMode
  canFallbackToForeground?: boolean
}

function mapToolToMcp(
  toolName: string,
  args: Record<string, unknown>,
  workMode: CuaWorkMode,
  platform: NodeJS.Platform,
  allowExplicitForegroundRetry = false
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
      const resolved = withResolvedDeliveryMode(mcpTool, rest, workMode, platform, allowExplicitForegroundRetry)
      const actionVerb = clickType === 'double' ? '双击' : clickType === 'right' ? '右键点击' : '点击'
      return {
        mcpTool,
        mcpArgs: resolved.args,
        stepLabel: targetLabel ? `${actionVerb}${targetLabel}元素` : `${actionVerb}桌面元素`,
        effectiveDeliveryMode: resolved.effectiveDeliveryMode,
        canFallbackToForeground: resolved.canFallbackToForeground,
      }
    }

    case 'cua_type_text': {
      if (typeof args.text !== 'string') {
        return { error: 'cua_type_text 需要提供 text 参数' }
      }
      const resolved = withResolvedDeliveryMode('type_text', args, workMode, platform, allowExplicitForegroundRetry)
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
        const { key: _k, ...rest } = args
        const resolved = withResolvedDeliveryMode('hotkey', rest, workMode, platform, allowExplicitForegroundRetry)
        return {
          mcpTool: 'hotkey',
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
        const resolved = withResolvedDeliveryMode('press_key', rest, workMode, platform, allowExplicitForegroundRetry)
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
      const resolved = withResolvedDeliveryMode('scroll', args, workMode, platform, allowExplicitForegroundRetry)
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
      const resolved = withResolvedDeliveryMode('drag', args, workMode, platform, allowExplicitForegroundRetry)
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
          workMode,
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
    // 浮层始终展示用户/语义方向（args.direction），绝不使用为抵消 Mos 反转而取反后的驱动方向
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
              hint: '请在上方回复',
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

type BatchStepAction = 'click' | 'double_click' | 'right_click' | 'type_text' | 'press_key' | 'scroll' | 'sleep'

const BATCH_ALLOWED_ACTIONS = new Set<BatchStepAction>([
  'click',
  'double_click',
  'right_click',
  'type_text',
  'press_key',
  'scroll',
  'sleep',
])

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
  workMode: CuaWorkMode,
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

  const existingSessionState = sessionStates.get(executor)
  let batchForegroundRetryUnlocked = false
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
        error: `cua_batch 第 ${i + 1} 步的 action 不支持：${String(stepObj.action)}`,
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

    const stepWindowId =
      typeof stepObj.window_id === 'number' && Number.isFinite(stepObj.window_id) && stepObj.window_id > 0
        ? stepObj.window_id
        : defaultWindowId
    let stepPid =
      typeof stepObj.pid === 'number' && Number.isFinite(stepObj.pid) && stepObj.pid > 0
        ? stepObj.pid
        : defaultPid
    if (stepPid === undefined && stepWindowId !== undefined) {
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

    const stepMatchesRetry = isSameSpotBackgroundRetry(
      existingSessionState?.lastBackgroundPointerTarget,
      stepArgs
    )
    if (stepMatchesRetry && stepArgs.delivery_mode === 'foreground') {
      batchForegroundRetryUnlocked = true
    }
    const allowStepForegroundRetry = stepMatchesRetry || batchForegroundRetryUnlocked
    const mapped = mapToolToMcp(
      stepToolName,
      stepArgs,
      workMode,
      effectivePlatform,
      allowStepForegroundRetry
    )
    if ('error' in mapped) {
      return {
        success: false,
        output: '',
        error: `cua_batch 第 ${i + 1} 步（${action}）参数无效：${mapped.error}`,
      }
    }

    const coordErr = validateWindowCoordinateBounds(
      stepToolName,
      stepArgs,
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
  const isForegroundExecution =
    workMode === 'foreground' ||
    parsedSteps.some((s) => s.kind === 'action' && s.mapped.effectiveDeliveryMode === 'foreground')
  const capsuleBanner = buildToolBannerStatus(
    'cua_batch',
    args,
    isForegroundExecution ? 'operate' : 'background'
  )
  const useForegroundGuard = isForegroundExecution && Boolean(deps.overlay)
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
      isForegroundExecution &&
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
        (s.action === 'click' || s.action === 'double_click' || s.action === 'right_click' || s.action === 'press_key')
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
          isForegroundExecution ? 'accent' : 'blue'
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

      let attemptRes = await deps.client.callTool(step.mapped.mcpTool, step.mapped.mcpArgs, {
        signal: activeSignal,
        timeoutMs,
      })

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

      let stepDidFallbackToForeground = false
      if (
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
        stepDidFallbackToForeground = true
      }

      if (guard?.isEmergencyStopped()) {
        return finishWithFailure(i, step.action, '用户中止', true)
      }
      if (!attemptRes.success || attemptRes.aborted) {
        return finishWithFailure(i, step.action, attemptRes.error || '执行失败', false)
      }

      completedCount++
      const brief = attemptRes.content ? sanitizeBackgroundDeliveryHint(attemptRes.content) : 'ok'
      stepSummaries.push(`${i + 1}. ${step.action}: ${brief || 'ok'}`)

      const isPointerStep =
        step.action === 'click' || step.action === 'double_click' || step.action === 'right_click'
      if (isPointerStep) {
        const deliveredViaBackground =
          step.mapped.effectiveDeliveryMode === 'background' && !stepDidFallbackToForeground
        if (deliveredViaBackground) {
          const token =
            typeof step.stepArgs.element_token === 'string' && step.stepArgs.element_token.trim()
              ? step.stepArgs.element_token.trim()
              : undefined
          const { x: px, y: py } = extractPointerTargetCoords(step.stepArgs)
          sessionState.lastBackgroundPointerTarget = {
            pid: step.stepPid,
            windowId: step.stepWindowId,
            x: px,
            y: py,
            elementToken: token,
            at: Date.now(),
          }
        } else {
          sessionState.lastBackgroundPointerTarget = undefined
        }

        if (
          step.stepArgs.from_zoom !== true &&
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
      } else if (step.action === 'scroll') {
        lastClickMarker = undefined
      }
    }

    // 整批只在末尾做一次 settle_ms + 一次跟进截图 + 一次窗口 diff
    let finalOutput = `已完成全部 ${completedCount}/${totalSteps} 步：\n${stepSummaries.join('\n')}`
    let finalImages: string[] = []
    let afterWindows: WindowSnapshotItem[] | null = null
    let capturedFollowUp = false
    const followUpMaxDim =
      typeof args.max_image_dimension === 'number' && args.max_image_dimension > 0
        ? args.max_image_dimension
        : DEFAULT_FOLLOW_UP_IMAGE_DIM

    const wantFollowUp =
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
          finalOutput = `${finalOutput}\n（动作已完成，跟进截图未获取：${followUp.error || '窗口可能已关闭或切换'}）`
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
  // 若仅传 window_id 漏传 pid，优先从窗口缓存补齐 pid，避免误判为桌面级无目标坐标而走前台抢鼠标
  const rawArgs = args
  const cachedPid =
    typeof args.pid !== 'number' || !Number.isFinite(args.pid) || args.pid <= 0
      ? resolveCachedPidForWindowId(args.window_id)
      : undefined
  if (cachedPid !== undefined) {
    args = { ...args, pid: cachedPid }
  }

  const workMode: CuaWorkMode = deps.getWorkMode ? deps.getWorkMode() : 'foreground'
  const effectivePlatform = deps.platform ?? process.platform

  if (toolName === 'cua_batch') {
    return executeBatchTool(rawArgs, args, toolCallId, config, executor, deps, workMode, effectivePlatform)
  }

  const existingSessionState = sessionStates.get(executor)
  const allowExplicitForegroundRetry = isSameSpotBackgroundRetry(
    existingSessionState?.lastBackgroundPointerTarget,
    args
  )
  const mapped = mapToolToMcp(
    toolName,
    args,
    workMode,
    effectivePlatform,
    allowExplicitForegroundRetry
  )
  if ('error' in mapped) {
    return { success: false, output: '', error: mapped.error }
  }

  // 3.5 窗口内坐标越界护栏（拦截超范围坐标，防止驱动静默点击到其他窗口或桌面）
  const coordErr = validateWindowCoordinateBounds(
    toolName,
    args,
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
    mapped.mcpTool === 'verify_state' && typeof args.timeout_ms === 'number'
      ? Math.min(60_000, Math.max(15_000, args.timeout_ms + 5_000))
      : 15_000

  const parentSignal = executor.getAbortSignal?.()
  const { sessionState, usePersistentSession } = ensureCuaSessionState(executor, deps)

  const isForegroundExecution =
    mapped.effectiveDeliveryMode === 'foreground' || (workMode === 'foreground' && !readOnly)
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

    // 前台工作模式下，cua-driver 的 delivery_mode:"foreground" 只是单步闪前并立刻还原原应用（SailFish）。
    // 在首次操作目标窗口（或切换目标窗口）前主动调用 bring_to_front，将目标窗口真正拉到前台并保持可见。
    if (
      isForegroundExecution &&
      !readOnly &&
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

    const hasExplicitXY =
      typeof args.x === 'number' &&
      Number.isFinite(args.x) &&
      typeof args.y === 'number' &&
      Number.isFinite(args.y)
    const hasElementToken = typeof args.element_token === 'string' && args.element_token.trim().length > 0
    const isForegroundPageKeyScroll =
      toolName === 'cua_scroll' &&
      isForegroundExecution &&
      args.by === 'page' &&
      !hasExplicitXY &&
      !hasElementToken &&
      targetPid !== undefined &&
      targetWindowId !== undefined &&
      (args.direction === 'down' || args.direction === 'up')

    let desktopScrollArgs: Record<string, unknown> | null = null
    let desktopScrollDirectionInverted = false
    let activeDesktopCoordSpace: DesktopScreenshotCoordSpace | null = null
    let desktopScrollScaleFactor: number | null = null
    let expectedDesktopScrollPoint: { x: number; y: number } | null = null
    if (
      effectivePlatform === 'darwin' &&
      toolName === 'cua_scroll' &&
      isForegroundExecution &&
      targetPid !== undefined &&
      targetWindowId !== undefined &&
      !hasElementToken &&
      !(args.by === 'page' && !hasExplicitXY) &&
      !parentSignal?.aborted
    ) {
      const targetMeta = windowMetaCache.get(`${targetPid}:${targetWindowId}`)
      if (targetMeta?.bounds) {
        const currentGeneration = deps.client.getSessionGeneration?.() ?? 0
        if (cachedDesktopCoordSpace) {
          if (cachedDesktopCoordSpace.generation === currentGeneration) {
            activeDesktopCoordSpace = cachedDesktopCoordSpace
          } else {
            cachedDesktopCoordSpace = null
          }
        }
        const scrollInvertFn = deps.isMacosScrollInverted ?? defaultIsMacosScrollInverted
        const [scaleFactor, scrollInverted] = await Promise.all([
          activeDesktopCoordSpace
            ? Promise.resolve(cachedMainDisplayScaleFactor ?? 1)
            : resolveMainDisplayScaleFactor(deps.client, parentSignal),
          scrollInvertFn().catch(() => false),
        ])
        if (activeDesktopCoordSpace || scaleFactor !== null) {
          desktopScrollScaleFactor = scaleFactor
          desktopScrollDirectionInverted = scrollInverted
          expectedDesktopScrollPoint = resolveMacosDesktopScrollTargetPoint(args, targetMeta)
          desktopScrollArgs = buildMacosDesktopScrollArgs(
            args,
            targetMeta,
            scaleFactor ?? 1,
            scrollInverted,
            activeDesktopCoordSpace
          )
        }
      }
    }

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

    let usedDesktopScroll = Boolean(desktopScrollArgs)
    let scrollRoute: 'desktop_hid' | 'foreground_page_key' | 'window_scroll' = desktopScrollArgs
      ? 'desktop_hid'
      : isForegroundPageKeyScroll
        ? 'foreground_page_key'
        : 'window_scroll'

    const ownPid = deps.ownPid ?? process.pid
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
    if (isForegroundPageKeyScroll) {
      // cua-driver 的 scroll(by="page") 键盘通道硬编码走后台 post_to_pid，
      // Electron/Firefox 会直接丢弃；前台模式下改走真正的 press_key(PageDown/PageUp, foreground)
      const pageKey = args.direction === 'down' ? 'PageDown' : 'PageUp'
      const repeatCount =
        typeof args.amount === 'number' && Number.isFinite(args.amount) && args.amount >= 1
          ? Math.max(1, Math.min(20, Math.round(args.amount)))
          : 1
      const sleepFn = deps.sleep ?? defaultSleep
      let lastKeyRes: Awaited<ReturnType<CuaClientLike['callTool']>> = {
        success: false,
        content: '',
        error: 'foreground page key scroll skipped',
      }
      let sentCount = 0
      for (let i = 0; i < repeatCount; i++) {
        if (activeSignal?.aborted) break
        lastKeyRes = await deps.client.callTool(
          'press_key',
          {
            pid: targetPid,
            window_id: targetWindowId,
            key: pageKey,
            delivery_mode: 'foreground',
          },
          { signal: activeSignal, timeoutMs }
        )
        if (!lastKeyRes.success) break
        sentCount++
        if (i + 1 < repeatCount && !activeSignal?.aborted) {
          await sleepFn(50, activeSignal)
        }
      }
      if (activeSignal?.aborted || lastKeyRes.aborted) {
        res = {
          success: false,
          content: '',
          error: lastKeyRes.aborted && lastKeyRes.error ? lastKeyRes.error : '操作已取消',
          aborted: true,
        }
      } else if (sentCount > 0) {
        res = {
          success: true,
          content: `Scrolled window ${args.direction} by page × ${sentCount} via foreground ${pageKey}.`,
        }
      } else {
        scrollRoute = 'window_scroll'
        res = await deps.client.callTool(mapped.mcpTool, mapped.mcpArgs, {
          signal: activeSignal,
          timeoutMs,
        })
      }
    } else if (desktopScrollArgs) {
      res = await deps.client.callTool('scroll', desktopScrollArgs, {
        signal: activeSignal,
        timeoutMs,
      })
    } else {
      res = await dispatchMappedWithBackgroundRecovery()
    }

    if (desktopScrollArgs && !res.success && !res.aborted && !activeSignal?.aborted) {
      usedDesktopScroll = false
      scrollRoute = 'window_scroll'
      res = await dispatchMappedWithBackgroundRecovery()
    }

    if (toolName === 'cua_scroll') {
      log.info(
        `cua_scroll route=${scrollRoute} pid=${targetPid ?? '-'} wid=${targetWindowId ?? '-'} ` +
          `reqDir=${String(args.direction ?? '')} by=${String(args.by ?? 'line')} amount=${String(args.amount ?? (args.by === 'page' ? 1 : 3))} ` +
          `inverted=${desktopScrollDirectionInverted} ` +
          `desktopXY=${desktopScrollArgs ? `(${String(desktopScrollArgs.x)},${String(desktopScrollArgs.y)})` : '-'} ` +
          `ok=${res.success}`
      )
      if (usedDesktopScroll && res.success && expectedDesktopScrollPoint && res.content) {
        const actualPt = parseDesktopScrollActualPoint(res.content)
        if (actualPt) {
          const dx = Math.abs(actualPt.x - expectedDesktopScrollPoint.x)
          const dy = Math.abs(actualPt.y - expectedDesktopScrollPoint.y)
          if (dx > DESKTOP_SCROLL_DRIFT_WARN_PT || dy > DESKTOP_SCROLL_DRIFT_WARN_PT) {
            const mode = activeDesktopCoordSpace
              ? `desktop_screenshot(${activeDesktopCoordSpace.desktopWidth}x${activeDesktopCoordSpace.desktopHeight}->${activeDesktopCoordSpace.screenWidth}x${activeDesktopCoordSpace.screenHeight},gen=${activeDesktopCoordSpace.generation})`
              : `scale_factor(${desktopScrollScaleFactor ?? 'unknown'})`
            log.warn(
              `cua_scroll desktop_hid coordinate drift detected: expected=(${expectedDesktopScrollPoint.x.toFixed(1)}, ${expectedDesktopScrollPoint.y.toFixed(1)}) ` +
                `actual=(${actualPt.x.toFixed(1)}, ${actualPt.y.toFixed(1)}) delta=(${dx.toFixed(1)}, ${dy.toFixed(1)}) mode=${mode}`
            )
          }
        }
      }
    }

    if (res.success && toolName === 'cua_desktop_state') {
      const parsedDesktopSpace = parseDesktopScreenshotCoordSpace(res.content, res.structuredContent)
      if (parsedDesktopSpace) {
        cachedDesktopCoordSpace = {
          ...parsedDesktopSpace,
          generation: deps.client.getSessionGeneration?.() ?? 0,
        }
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
    }

    if (res.success && mapped.mcpTool === 'bring_to_front' && targetFrontKey) {
      sessionState.lastFrontedKey = targetFrontKey
    }

    if (res.success && mapped.mcpTool === 'launch_app' && workMode === 'foreground' && !parentSignal?.aborted) {
      const launchedPidRaw = res.structuredContent?.pid
      const launchedPid =
        typeof launchedPidRaw === 'number' && Number.isFinite(launchedPidRaw) && launchedPidRaw > 0
          ? launchedPidRaw
          : undefined
      if (launchedPid !== undefined) {
        if (deps.overlay?.setCurrentAppTarget && sessionState.lastIconPid !== launchedPid) {
          sessionState.lastIconPid = launchedPid
          const launchName =
            typeof args.name === 'string' && args.name.trim()
              ? args.name.trim()
              : resolveTargetAppName({ pid: launchedPid })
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
            { pid: launchedPid },
            { signal: parentSignal, timeoutMs: Math.min(timeoutMs, 5_000) }
          )
          sessionState.lastFrontedKey = `${launchedPid}:`
        } catch {
          // 启动后置前失败不影响 launch_app 本身的结果
        }
      }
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

    let finalImages = res.images ? [...res.images] : []
    const deliveredViaBackground =
      mapped.effectiveDeliveryMode === 'background' && !didFallbackToForeground && !usedDesktopScroll && !isForegroundPageKeyScroll
    let finalOutput =
      workMode === 'foreground' && deliveredViaBackground
        ? sanitizeBackgroundDeliveryHint(res.content || '')
        : res.content || ''

    // 记录最近一次后台指针落点，仅允许同落点紧接重试时放行模型显式传入的 delivery_mode:'foreground'
    if (toolName === 'cua_click' || toolName === 'cua_drag') {
      if (deliveredViaBackground) {
        const token = typeof args.element_token === 'string' && args.element_token.trim() ? args.element_token.trim() : undefined
        const { x: px, y: py } = extractPointerTargetCoords(args)
        sessionState.lastBackgroundPointerTarget = {
          pid: targetPid,
          windowId: targetWindowId,
          x: px,
          y: py,
          elementToken: token,
          at: Date.now(),
        }
      } else {
        sessionState.lastBackgroundPointerTarget = undefined
      }
    }
    if (
      usedDesktopScroll &&
      desktopScrollDirectionInverted &&
      typeof args.direction === 'string' &&
      typeof desktopScrollArgs?.direction === 'string' &&
      desktopScrollArgs.direction !== args.direction &&
      finalOutput.includes(`Scrolled desktop ${desktopScrollArgs.direction} `)
    ) {
      finalOutput = finalOutput.replace(
        `Scrolled desktop ${desktopScrollArgs.direction} `,
        `Scrolled desktop ${args.direction} `
      )
    }
    let afterWindows: WindowSnapshotItem[] | null = null
    let capturedFollowUp = false
    const followUpMaxDim =
      typeof args.max_image_dimension === 'number' && args.max_image_dimension > 0
        ? args.max_image_dimension
        : DEFAULT_FOLLOW_UP_IMAGE_DIM

    const wantFollowUp = finalImages.length === 0 && shouldCaptureFollowUp(toolName, args) && !activeSignal?.aborted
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
          const note = `（动作已完成，跟进截图未获取：${followUp.error || '窗口可能已关闭或切换'}）`
          finalOutput = finalOutput ? `${finalOutput}\n${note}` : note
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
            '[滚动检测：本次滚动前后窗口画面几乎无变化，可能光标落点不在可滚动容器内、被悬停浮层拦截、页面忽略合成滚轮或已到达边界；键盘滚动（翻页：PageDown / Space，macOS 的 ["option", "Down"] / ["option", "Up"]；页底/页顶：macOS 的 ["cmd", "Down"] / ["cmd", "Up"]，Windows 的 ["ctrl", "End"] / ["ctrl", "Home"]）走独立事件通道]'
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
          '[局部放大图：坐标以本放大图自身像素宽高为基准；按本图位置调用 cua_click / cua_type_text 时需传 from_zoom: true，由驱动换算回原窗口坐标]'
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
