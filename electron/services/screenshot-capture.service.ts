/**
 * 聊天输入框「截图」服务（微信式全屏框选 + 多显示器全覆盖 + 无损标注合成）。
 *
 * 流程：渲染层 invoke captureInteractive → 检查权限 → 默认保留主窗口可见（便于截取软件自身界面，
 * 并在框选页顶部提供一键「隐藏/显示旗鱼」随时重抓背后画面）→ desktopCapturer 抓取所有显示器的冻结帧 →
 * 每块屏各开一个无边框置顶框选页（screenshot-overlay.html）→ 等框选页解码首帧并通知就绪再显示 →
 * 用户在任意屏拖拽框选、8 手柄微调/平移、红框/箭头/画笔/马赛克标注 →
 * 回车/双击/点✓确认或右键/Esc/点×取消 → 按活动屏选区裁剪并无损叠加标注 →
 * PNG data URL 回给渲染层，由渲染层走既有图片附件通道（addImageDataUrl）进入输入框。
 */
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  systemPreferences,
  type NativeImage,
} from 'electron'
import { join } from 'path'
import { createLogger } from '../utils/logger'
import { selectionToNativeCrop, type DipPoint, type DipRect, type PixelSize } from '@shared/screenshot-geometry'
import { projectWindowsToDisplay, type DetectedWindowRect } from '@shared/screenshot-window-hit'
import { detectVisibleWindows } from './screenshot-window-detector'

const log = createLogger('ScreenshotCapture')

export type ScreenshotErrorCode = 'busy' | 'permission' | 'no-source' | 'unknown'

export interface ScreenshotCaptureResult {
  success: boolean
  /** 用户取消（Esc / 右键 / × / 关掉框选页）：不是失败，渲染层安静收尾即可 */
  cancelled?: boolean
  dataUrl?: string
  width?: number
  height?: number
  errorCode?: ScreenshotErrorCode
  error?: string
}

export interface PendingFrame {
  displayId: number
  dataUrl: string
  dipWidth: number
  dipHeight: number
  imageWidth: number
  imageHeight: number
  scaleFactor: number
  locale: string
  isPrimaryTarget: boolean
  /** 当前显示器本地 DIP 坐标系下按 Z-order 从顶到底排列的可见软件窗口矩形 */
  windowRects: DetectedWindowRect[]
  /** 截图瞬间鼠标落在当前显示器的本地 DIP 坐标（非光标所在屏为 null） */
  initialCursorPoint: DipPoint | null
}

export interface OverlaySubmitPayload {
  cancelled?: boolean
  rect?: DipRect | null
  viewportSize?: PixelSize | null
  annotationPngDataUrl?: string | null
}

export interface ScreenshotDisplay {
  id: number
  bounds: Electron.Rectangle
  size: PixelSize
  scaleFactor: number
}

export interface ScreenshotSource {
  display_id: string
  thumbnail: NativeImage
}

export interface OverlayWindowLike {
  readonly webContents: {
    on: (event: string, listener: (...args: unknown[]) => void) => void
    send?: (channel: string, ...args: unknown[]) => void
    focus?: () => void
  }
  isDestroyed: () => boolean
  isVisible?: () => boolean
  show: () => void
  hide: () => void
  focus: () => void
  close: () => void
  setBounds: (bounds: Electron.Rectangle) => void
  setAlwaysOnTop: (flag: boolean, level?: 'screen-saver') => void
  setVisibleOnAllWorkspaces?: (visible: boolean, options?: { visibleOnFullScreen?: boolean }) => void
  once: (event: string, listener: (...args: unknown[]) => void) => void
  on: (event: string, listener: (...args: unknown[]) => void) => void
  loadURL: (url: string) => Promise<void>
  loadFile: (filePath: string) => Promise<void>
}

export interface MainWindowLike {
  isDestroyed: () => boolean
  isVisible: () => boolean
  isFocused?: () => boolean
  isMinimized?: () => boolean
  restore?: () => void
  hide: () => void
  show: () => void
  focus: () => void
  getBounds: () => Electron.Rectangle
  webContents?: {
    focus?: () => void
    send?: (channel: string, ...args: unknown[]) => void
  }
}

export interface GlobalShortcutLike {
  register: (accelerator: string, callback: () => void) => boolean
  unregister: (accelerator: string) => void
}

export interface ScreenshotCaptureDeps {
  platform: NodeJS.Platform
  getMainWindow: () => MainWindowLike | null
  getLocale: () => string
  getMediaAccessStatus: (mediaType: 'screen') => string
  getDisplayMatching: (rect: Electron.Rectangle) => ScreenshotDisplay
  getCursorDisplay: () => ScreenshotDisplay | null
  getCursorScreenPoint?: () => DipPoint | null
  getAllDisplays: () => ScreenshotDisplay[]
  getSources: (options: Electron.SourcesOptions) => Promise<ScreenshotSource[]>
  detectVisibleWindows?: () => Promise<DetectedWindowRect[]>
  createOverlayWindow: (bounds: Electron.Rectangle) => OverlayWindowLike
  compositeAnnotationPng: (basePng: Buffer, annotationPng: Buffer) => Promise<Buffer>
  /** 截图确认后将成品无损 PNG 同步写入系统剪贴板（取消或失败时不写入） */
  writeClipboardImage?: (pngBuffer: Buffer) => void | Promise<void>
  getDevServerUrl: () => string | undefined
  getProdHtmlPath: () => string
  /** 点加号菜单触发截图时，等待菜单 DOM 卸载并重绘一拍，避免菜单残留在冻结帧中 */
  menuSettleMs?: number
  hideSettleMs: number
  /** 抓屏完成后最多额外等待窗口列表多久再打开框选页；超时则立即开页、窗口列表就绪后异步推送 */
  windowDetectWaitBudgetMs?: number
  overlayShowFallbackMs: number
  overlayBootTimeoutMs: number
  globalShortcut?: GlobalShortcutLike
  focusApp?: () => void
  /** macOS 后台全局触发截图后取消时，在关闭框选页前先退回后台，防止系统顺带把主窗口弹到前台 */
  hideApp?: () => void
  /** 打开系统「屏幕录制」权限设置页（macOS） */
  openScreenPermissionSettings?: () => Promise<boolean> | boolean
  onGlobalCaptureResult?: (result: ScreenshotCaptureResult) => void
}

interface OverlaySession {
  display: ScreenshotDisplay
  win: OverlayWindowLike
  frozenImage: NativeImage
  pendingFrame: PendingFrame
  shown: boolean
  shouldFocusOnShow: boolean
  showFallbackTimer: ReturnType<typeof setTimeout> | null
  bootTimeoutTimer: ReturnType<typeof setTimeout> | null
}

interface OverlayOutcome {
  cancelled: boolean
  rect: DipRect | null
  viewportSize: PixelSize | null
  annotationPngDataUrl: string | null
}

/** 点加号菜单触发截图时等一拍再抓屏，确保已关闭的弹出菜单不在冻结帧中 */
const DEFAULT_MENU_SETTLE_MS = 50
/** 隐藏主窗口后等一拍再抓屏，确保系统窗口过渡完成 */
const DEFAULT_HIDE_SETTLE_MS = 160
/** 抓屏完成后给窗口检测留的极短收尾预算（macOS 并行时通常已就绪，Windows 慢启动则异步补发不阻塞） */
const DEFAULT_WINDOW_DETECT_WAIT_BUDGET_MS = 180
/** ready-to-show 后等待框选页首帧解码的兜底显示超时 */
const DEFAULT_OVERLAY_SHOW_FALLBACK_MS = 1200
/** 框选页完全未能就绪时的死锁保护超时（强制恢复主窗口） */
const DEFAULT_OVERLAY_BOOT_TIMEOUT_MS = 6000
/** 允许的标注 PNG data URL 最大字符数（防止异常超大载荷） */
const MAX_ANNOTATION_DATA_URL_LENGTH = 25 * 1024 * 1024

function isValidRect(rect: unknown): rect is DipRect {
  if (!rect || typeof rect !== 'object') return false
  const candidate = rect as Record<string, unknown>
  return (
    typeof candidate.x === 'number' && Number.isFinite(candidate.x)
    && typeof candidate.y === 'number' && Number.isFinite(candidate.y)
    && typeof candidate.width === 'number' && Number.isFinite(candidate.width)
    && typeof candidate.height === 'number' && Number.isFinite(candidate.height)
  )
}

function isValidSize(size: unknown): size is PixelSize {
  if (!size || typeof size !== 'object') return false
  const candidate = size as Record<string, unknown>
  return (
    typeof candidate.width === 'number' && Number.isFinite(candidate.width) && candidate.width >= 1
    && typeof candidate.height === 'number' && Number.isFinite(candidate.height) && candidate.height >= 1
  )
}

function parsePngDataUrl(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== 'string') return null
  if (dataUrl.length > MAX_ANNOTATION_DATA_URL_LENGTH) return null
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) return null
  const base64 = dataUrl.slice(prefix.length)
  if (!base64) return null
  return Buffer.from(base64, 'base64')
}

function encodePreviewDataUrl(image: NativeImage): string {
  if (typeof image.toJPEG === 'function') {
    try {
      const jpeg = image.toJPEG(92)
      if (jpeg && jpeg.length > 0) {
        return `data:image/jpeg;base64,${jpeg.toString('base64')}`
      }
    } catch {
      // 回退 PNG
    }
  }
  return `data:image/png;base64,${image.toPNG().toString('base64')}`
}

async function defaultCompositeAnnotationPng(basePng: Buffer, annotationPng: Buffer): Promise<Buffer> {
  const sharpMod = await import('sharp')
  const sharp = sharpMod.default
  return sharp(basePng)
    .composite([{ input: annotationPng, top: 0, left: 0 }])
    .png()
    .toBuffer()
}

export class ScreenshotCaptureService {
  private readonly deps: ScreenshotCaptureDeps
  private readonly overlays = new Map<number, OverlaySession>()
  private readonly senderToDisplayId = new Map<unknown, number>()
  private pendingCapture: {
    resolve: (result: ScreenshotCaptureResult) => void
    source: 'renderer' | 'global'
    wasMainVisible: boolean
    wasMainFocused: boolean
    mainHidden: boolean
    openedOverlays: boolean
  } | null = null
  private finishing = false
  private desiredShortcut = ''
  private registeredShortcut: string | null = null
  private shortcutSuspended = false
  /** macOS 下 getMediaAccessStatus('screen') 未授权时直接返回 denied；每进程仅主动探测一次触发系统授权注册 */
  private macPermissionProbed = false

  constructor(deps: ScreenshotCaptureDeps) {
    this.deps = deps
  }

  private clearSessionTimers(session: OverlaySession): void {
    if (session.showFallbackTimer) {
      clearTimeout(session.showFallbackTimer)
      session.showFallbackTimer = null
    }
    if (session.bootTimeoutTimer) {
      clearTimeout(session.bootTimeoutTimer)
      session.bootTimeoutTimer = null
    }
  }

  private restoreMainWindow(
    pending: NonNullable<ScreenshotCaptureService['pendingCapture']>,
    result: ScreenshotCaptureResult,
  ): void {
    const main = this.deps.getMainWindow()
    if (!main || main.isDestroyed()) return

    // 全局快捷键截到图并确认：无论旗鱼原本在后台、最小化还是隐藏，都唤起主窗口到前台承接图片
    if (pending.source === 'global' && result.success) {
      if (main.isMinimized?.()) {
        main.restore?.()
      }
      if (!main.isVisible()) {
        main.show()
      }
      this.deps.focusApp?.()
      main.focus()
      if (this.deps.platform === 'win32') {
        main.webContents?.focus?.()
      }
      return
    }

    // 中途点过「隐藏旗鱼」按钮：无论确认还是取消，都把被藏起的主窗口恢复显示
    if (pending.mainHidden && !main.isVisible()) {
      main.show()
    }

    // 从后台其他应用触发但取消（或未打开框选页即权限失败）时，绝不把旗鱼强行拉到前台打断用户
    const shouldFocus = pending.source === 'renderer'
      ? (pending.mainHidden || pending.openedOverlays)
      : (pending.wasMainFocused && (pending.mainHidden || pending.openedOverlays))
    if (shouldFocus && pending.wasMainVisible && main.isVisible()) {
      main.focus()
      if (this.deps.platform === 'win32') {
        main.webContents?.focus?.()
      }
    }
  }

  private closeAllOverlays(): void {
    const sessions = Array.from(this.overlays.values())
    this.overlays.clear()
    this.senderToDisplayId.clear()
    for (const session of sessions) {
      this.clearSessionTimers(session)
      if (!session.win.isDestroyed()) {
        session.win.close()
      }
    }
  }

  /** 是否正处于交互式截图或收尾阶段（供主进程拦截 macOS activate 误弹主窗口） */
  isCapturing(): boolean {
    return this.pendingCapture !== null || this.finishing
  }

  /** 统一收尾：清所有框选页与定时器、恢复主窗口、兑现等待中的 captureInteractive */
  private finishCapture(result: ScreenshotCaptureResult): void {
    if (this.finishing) return
    this.finishing = true
    try {
      const pending = this.pendingCapture
      this.pendingCapture = null
      const shouldHideAppInBackground = Boolean(
        pending
        && pending.source === 'global'
        && !pending.wasMainFocused
        && pending.openedOverlays
        && !result.success,
      )
      if (shouldHideAppInBackground) {
        // 先于关闭全屏框选页执行 app.hide()，防止 macOS 在框选页关闭瞬间把同进程主窗口弹到前台，
        // 同时将前台焦点自然交还给截图前用户正在使用的其他应用
        this.deps.hideApp?.()
        const main = this.deps.getMainWindow()
        if (main && !main.isDestroyed() && pending && !pending.wasMainVisible && main.isVisible()) {
          main.hide()
        }
      }
      this.closeAllOverlays()
      if (pending) {
        this.restoreMainWindow(pending, result)
        pending.resolve(result)
      }
    } finally {
      this.finishing = false
    }
  }

  private revealOverlay(session: OverlaySession): void {
    if (session.shown || !this.overlays.has(session.display.id) || session.win.isDestroyed()) return
    session.shown = true
    this.clearSessionTimers(session)
    session.win.show()
    session.win.setBounds(session.display.bounds)
    if (session.shouldFocusOnShow) {
      session.win.focus()
    }
  }

  private removeFailedOverlay(session: OverlaySession, reason: string): void {
    if (!this.overlays.has(session.display.id)) return
    this.clearSessionTimers(session)
    this.overlays.delete(session.display.id)
    this.senderToDisplayId.delete(session.win.webContents)
    if (!session.win.isDestroyed()) {
      session.win.close()
    }
    // 只有当所有显示器的框选窗口全部失效时才中止整次截图并恢复主窗口
    if (this.overlays.size === 0 && this.pendingCapture) {
      this.finishCapture({ success: false, errorCode: 'unknown', error: reason })
    }
  }

  private async checkMacScreenPermission(): Promise<boolean> {
    if (this.deps.platform !== 'darwin') return true
    const status = this.deps.getMediaAccessStatus('screen')
    if (status === 'granted') return true
    // macOS 上 Electron 底层调用 CGPreflightScreenCaptureAccess()，从未授权的应用也会返回 'denied' 而非 'not-determined'；
    // 每个进程生命周期首次未授权时主动做一次 1x1 轻量探测，触发系统授权引导并把应用注册进「屏幕与系统音频录制」列表
    if (status === 'not-determined' || !this.macPermissionProbed) {
      this.macPermissionProbed = true
      try {
        await this.deps.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 },
          fetchWindowIcons: false,
        })
      } catch {
        // 忽略探测异常，由后续状态检查统一返回 permission
      }
      return this.deps.getMediaAccessStatus('screen') === 'granted'
    }
    return false
  }

  async openScreenPermissionSettings(): Promise<boolean> {
    if (!this.deps.openScreenPermissionSettings) return false
    try {
      return Boolean(await this.deps.openScreenPermissionSettings())
    } catch (error) {
      log.warn('open screen permission settings failed', error)
      return false
    }
  }

  private resolveDisplaySources(
    displays: ScreenshotDisplay[],
    targetDisplay: ScreenshotDisplay,
    sources: ScreenshotSource[],
  ): { pairs: Array<{ display: ScreenshotDisplay; source: ScreenshotSource }>; hasEmptySource: boolean } {
    const pairs: Array<{ display: ScreenshotDisplay; source: ScreenshotSource }> = []
    let hasEmptySource = false

    const orderedDisplays = [
      targetDisplay,
      ...displays.filter((d) => d.id !== targetDisplay.id),
    ]

    for (const display of orderedDisplays) {
      const exact = sources.find((s) => s.display_id === String(display.id))
      if (!exact) continue
      if (exact.thumbnail.isEmpty()) {
        hasEmptySource = true
        continue
      }
      pairs.push({ display, source: exact })
    }

    // 单屏环境兜底：部分平台上 display_id 可能为空或格式不匹配
    if (pairs.length === 0 && sources.length === 1) {
      if (sources[0].thumbnail.isEmpty()) {
        hasEmptySource = true
      } else {
        pairs.push({ display: targetDisplay, source: sources[0] })
      }
    }

    return { pairs, hasEmptySource }
  }

  private buildPendingFrame(
    display: ScreenshotDisplay,
    frozenImage: NativeImage,
    locale: string,
    isPrimaryTarget: boolean,
    windowRects: DetectedWindowRect[],
    initialCursorPoint: DipPoint | null,
  ): PendingFrame {
    const imageSize = frozenImage.getSize()
    return {
      displayId: display.id,
      dataUrl: encodePreviewDataUrl(frozenImage),
      dipWidth: display.size.width,
      dipHeight: display.size.height,
      imageWidth: imageSize.width,
      imageHeight: imageSize.height,
      scaleFactor: imageSize.width / Math.max(1, display.size.width),
      locale,
      isPrimaryTarget,
      windowRects,
      initialCursorPoint,
    }
  }

  private async detectWindowsSafely(): Promise<DetectedWindowRect[]> {
    const detector = this.deps.detectVisibleWindows
    if (!detector) return []
    try {
      const list = await detector()
      return Array.isArray(list) ? list : []
    } catch (error) {
      log.warn('detect visible windows failed', error)
      return []
    }
  }

  private computeLocalCursorPoint(
    display: ScreenshotDisplay,
    cursorPoint: DipPoint | null,
  ): DipPoint | null {
    if (!cursorPoint) return null
    const localX = cursorPoint.x - display.bounds.x
    const localY = cursorPoint.y - display.bounds.y
    if (localX < 0 || localY < 0 || localX > display.bounds.width || localY > display.bounds.height) {
      return null
    }
    return { x: localX, y: localY }
  }

  private async captureDisplaySources(
    displays: ScreenshotDisplay[],
  ): Promise<ScreenshotSource[]> {
    // 取所有显示器的最大物理宽高，保证高分外接屏不被降采样
    const maxPhysicalWidth = Math.max(
      1,
      ...displays.map((d) => Math.round(d.size.width * d.scaleFactor)),
    )
    const maxPhysicalHeight = Math.max(
      1,
      ...displays.map((d) => Math.round(d.size.height * d.scaleFactor)),
    )
    return this.deps.getSources({
      types: ['screen'],
      thumbnailSize: { width: maxPhysicalWidth, height: maxPhysicalHeight },
      fetchWindowIcons: false,
    })
  }

  private attachOverlaySession(
    display: ScreenshotDisplay,
    frozenImage: NativeImage,
    locale: string,
    isPrimaryTarget: boolean,
    shouldFocusOnShow: boolean,
    windowRects: DetectedWindowRect[],
    initialCursorPoint: DipPoint | null,
  ): OverlaySession {
    const pendingFrame = this.buildPendingFrame(
      display,
      frozenImage,
      locale,
      isPrimaryTarget,
      windowRects,
      initialCursorPoint,
    )

    const win = this.deps.createOverlayWindow(display.bounds)
    const session: OverlaySession = {
      display,
      win,
      frozenImage,
      pendingFrame,
      shown: false,
      shouldFocusOnShow,
      showFallbackTimer: null,
      bootTimeoutTimer: null,
    }

    this.overlays.set(display.id, session)
    this.senderToDisplayId.set(win.webContents, display.id)

    win.setAlwaysOnTop(true, 'screen-saver')
    if (this.deps.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true })
    }
    // 校正 Windows 异 DPI 多屏 / macOS 菜单栏偏移
    win.setBounds(display.bounds)

    session.bootTimeoutTimer = setTimeout(() => {
      if (this.overlays.get(display.id) === session && !session.shown && this.pendingCapture) {
        log.warn('screenshot overlay boot timed out', { displayId: display.id })
        this.removeFailedOverlay(session, 'overlay load timeout')
      }
    }, this.deps.overlayBootTimeoutMs)

    win.once('ready-to-show', () => {
      if (this.overlays.get(display.id) !== session || session.shown || win.isDestroyed()) return
      // 优先等待框选页解码首帧后通过 overlayReady 显示（避免闪黑）；超时则兜底显示
      session.showFallbackTimer = setTimeout(() => {
        this.revealOverlay(session)
      }, this.deps.overlayShowFallbackMs)
    })

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      // ERR_ABORTED (-3) 常见于正常取消关闭，子资源失败不影响主文档
      if (isMainFrame === false || errorCode === -3) return
      if (this.overlays.get(display.id) === session && this.pendingCapture) {
        log.warn('screenshot overlay did-fail-load', display.id, errorCode, errorDescription)
        this.removeFailedOverlay(
          session,
          typeof errorDescription === 'string' ? errorDescription : 'overlay load failed',
        )
      }
    })

    win.webContents.on('render-process-gone', (_event, details) => {
      if (this.overlays.get(display.id) === session && this.pendingCapture) {
        log.warn('screenshot overlay render-process-gone', display.id, details)
        this.removeFailedOverlay(session, 'overlay process gone')
      }
    })

    win.on('closed', () => {
      this.clearSessionTimers(session)
      const wasTracked = this.overlays.get(display.id) === session
      if (wasTracked) {
        this.overlays.delete(display.id)
        this.senderToDisplayId.delete(win.webContents)
      }
      // 任一框选页被用户非正常关掉（Alt+F4 等）：按取消收尾，关闭全部框选页并恢复主窗口
      if (wasTracked && !this.finishing && this.pendingCapture) {
        this.finishCapture({ success: false, cancelled: true })
      }
    })

    const devUrl = this.deps.getDevServerUrl()
    const loadPromise = devUrl
      ? win.loadURL(`${devUrl}screenshot-overlay.html`)
      : win.loadFile(this.deps.getProdHtmlPath())
    loadPromise.catch((error) => {
      if (this.overlays.get(display.id) === session && this.pendingCapture) {
        log.warn('screenshot overlay load failed', display.id, error)
        this.removeFailedOverlay(
          session,
          error instanceof Error ? error.message : 'overlay load failed',
        )
      }
    })

    return session
  }

  private async onOverlayOutcome(session: OverlaySession, outcome: OverlayOutcome): Promise<void> {
    if (!this.pendingCapture || this.finishing) return
    if (outcome.cancelled) {
      this.finishCapture({ success: false, cancelled: true })
      return
    }
    try {
      const imageSize = session.frozenImage.getSize()
      const dipSize = outcome.viewportSize ?? {
        width: session.pendingFrame.dipWidth,
        height: session.pendingFrame.dipHeight,
      }
      const crop = selectionToNativeCrop(outcome.rect, dipSize, imageSize)
      const cropped = session.frozenImage.crop(crop)
      let pngBuffer = cropped.toPNG()
      const size = cropped.getSize()

      // 若用户画了红框/箭头/画笔，将原生分辨率透明标注 PNG 无损叠加到原图上
      const annotationPng = parsePngDataUrl(outcome.annotationPngDataUrl)
      if (annotationPng) {
        try {
          pngBuffer = await this.deps.compositeAnnotationPng(pngBuffer, annotationPng)
        } catch (compositeError) {
          log.warn('composite screenshot annotation failed, falling back to base image', compositeError)
        }
      }

      // 截图确认后同步写入系统剪贴板（方便用户在其他应用随手粘贴）；写入异常不阻断主流程
      if (this.deps.writeClipboardImage) {
        try {
          await this.deps.writeClipboardImage(pngBuffer)
        } catch (clipboardError) {
          log.warn('write screenshot image to clipboard failed', clipboardError)
        }
      }

      this.finishCapture({
        success: true,
        dataUrl: `data:image/png;base64,${pngBuffer.toString('base64')}`,
        width: size.width,
        height: size.height,
      })
    } catch (error) {
      log.warn('crop captured screen failed', error)
      this.finishCapture({
        success: false,
        errorCode: 'unknown',
        error: error instanceof Error ? error.message : 'crop failed',
      })
    }
  }

  private getSessionBySender(sender: unknown): OverlaySession | null {
    const displayId = this.senderToDisplayId.get(sender)
    if (displayId === undefined) return null
    const session = this.overlays.get(displayId)
    if (!session || session.win.isDestroyed()) return null
    return session
  }

  isOverlaySender(sender: unknown): boolean {
    return this.getSessionBySender(sender) !== null
  }

  getPendingFrameForSender(sender: unknown): PendingFrame | null {
    return this.getSessionBySender(sender)?.pendingFrame ?? null
  }

  handleOverlayReadyFromSender(sender: unknown): void {
    const session = this.getSessionBySender(sender)
    if (!session) return
    this.revealOverlay(session)
  }

  /** 某块屏开始框选时通知其他屏幕清空选区，避免多块屏同时出现多个活动选框 */
  handleOverlayActivateFromSender(sender: unknown): void {
    const active = this.getSessionBySender(sender)
    if (!active) return
    for (const [displayId, other] of this.overlays.entries()) {
      if (displayId === active.display.id) continue
      if (!other.win.isDestroyed()) {
        other.win.webContents.send?.('screenshot:deactivate')
      }
    }
  }

  handleSubmitResultFromSender(sender: unknown, payload: OverlaySubmitPayload | null | undefined): void {
    const session = this.getSessionBySender(sender)
    if (!session) return
    if (!payload || typeof payload !== 'object') return
    const cancelled = payload.cancelled === true
    const rect = isValidRect(payload.rect) ? payload.rect : null
    const viewportSize = isValidSize(payload.viewportSize) ? payload.viewportSize : null
    const annotationPngDataUrl =
      typeof payload.annotationPngDataUrl === 'string' ? payload.annotationPngDataUrl : null
    void this.onOverlayOutcome(session, { cancelled, rect, viewportSize, annotationPngDataUrl })
  }

  private async waitForWindowDetect(
    promise: Promise<DetectedWindowRect[]>,
    budgetMs: number,
  ): Promise<{ settled: true; windows: DetectedWindowRect[] } | { settled: false }> {
    const pendingToken = Symbol('window-detect-pending')
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const waiter = budgetMs > 0
        ? new Promise<typeof pendingToken>((resolve) => {
            timer = setTimeout(() => resolve(pendingToken), budgetMs)
          })
        : Promise.resolve(pendingToken)
      const outcome = await Promise.race([promise, waiter])
      if (outcome === pendingToken) {
        return { settled: false }
      }
      return { settled: true, windows: outcome }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private syncGlobalShortcutRegistration(): boolean {
    const gs = this.deps.globalShortcut
    if (!gs) return false
    if (this.registeredShortcut) {
      try {
        gs.unregister(this.registeredShortcut)
      } catch (error) {
        log.warn('unregister screenshot global shortcut failed', this.registeredShortcut, error)
      }
      this.registeredShortcut = null
    }
    if (this.shortcutSuspended || !this.desiredShortcut) {
      return true
    }
    try {
      const ok = gs.register(this.desiredShortcut, () => {
        void this.triggerGlobalCapture()
      })
      if (ok) {
        this.registeredShortcut = this.desiredShortcut
      } else {
        log.warn('register screenshot global shortcut rejected (maybe taken by another app):', this.desiredShortcut)
      }
      return ok
    } catch (error) {
      log.warn('register screenshot global shortcut threw:', this.desiredShortcut, error)
      return false
    }
  }

  /** 注册或热更新系统级全局截图快捷键（空字符串表示注销） */
  updateGlobalShortcut(accelerator: string): boolean {
    this.desiredShortcut = typeof accelerator === 'string' ? accelerator.trim() : ''
    return this.syncGlobalShortcutRegistration()
  }

  /** 快捷键录制期间临时暂挂全局热键，防止录键时被 OS 抢先触发截图 */
  setGlobalShortcutSuspended(suspended: boolean): void {
    if (this.shortcutSuspended === suspended) return
    this.shortcutSuspended = suspended
    this.syncGlobalShortcutRegistration()
  }

  /** 应用退出前彻底释放已注册的全局热键 */
  unregisterGlobalShortcut(): void {
    this.desiredShortcut = ''
    this.shortcutSuspended = false
    this.syncGlobalShortcutRegistration()
  }

  /** 由全局快捷键触发：直接按当前桌面状态截图，确认后唤起主窗口并将结果推送给渲染层 */
  async triggerGlobalCapture(): Promise<ScreenshotCaptureResult> {
    const result = await this.captureInteractive({ source: 'global' })
    if (result.errorCode !== 'busy') {
      this.deps.onGlobalCaptureResult?.(result)
    }
    return result
  }

  async captureInteractive(
    options?: { source?: 'renderer' | 'global'; hideMainWindow?: boolean },
  ): Promise<ScreenshotCaptureResult> {
    if (this.pendingCapture) return { success: false, errorCode: 'busy' }
    const main = this.deps.getMainWindow()
    if (!main || main.isDestroyed()) {
      return { success: false, errorCode: 'unknown', error: 'no main window' }
    }

    const source = options?.source ?? 'renderer'
    const shouldHideMain = options?.hideMainWindow === true
    const wasMainVisible = main.isVisible() && !(main.isMinimized?.() ?? false)
    const wasMainFocused = typeof main.isFocused === 'function' ? main.isFocused() : wasMainVisible
    return new Promise<ScreenshotCaptureResult>((resolve) => {
      const captureToken = {
        resolve,
        source,
        wasMainVisible,
        wasMainFocused,
        mainHidden: false,
        openedOverlays: false,
      }
      this.pendingCapture = captureToken
      void (async () => {
        try {
          // macOS 未授屏幕录制权限时直接返回 permission，不隐藏也不抢系统授权弹窗焦点
          const hasPermission = await this.checkMacScreenPermission()
          if (!hasPermission) {
            this.finishCapture({ success: false, errorCode: 'permission' })
            return
          }

          if (main.isDestroyed()) {
            this.finishCapture({ success: false, errorCode: 'unknown', error: 'main window destroyed' })
            return
          }

          const mainDisplay = this.deps.getDisplayMatching(main.getBounds())
          const allDisplays = this.deps.getAllDisplays()
          const displays = allDisplays.length > 0 ? allDisplays : [mainDisplay]
          const cursorDisplay = this.deps.getCursorDisplay()
          const focusDisplayId = cursorDisplay && displays.some((d) => d.id === cursorDisplay.id)
            ? cursorDisplay.id
            : mainDisplay.id

          if (shouldHideMain && wasMainVisible) {
            main.hide()
            if (this.pendingCapture === captureToken) captureToken.mainHidden = true
            if (this.deps.hideSettleMs > 0) {
              await new Promise((r) => setTimeout(r, this.deps.hideSettleMs))
            }
          } else {
            // 应用内通过加号菜单点击时留极短一拍等菜单消失；全局快捷键直接 0ms 瞬时冻结当前状态
            const menuSettleMs = source === 'renderer'
              ? (this.deps.menuSettleMs ?? DEFAULT_MENU_SETTLE_MS)
              : 0
            if (menuSettleMs > 0) {
              await new Promise((r) => setTimeout(r, menuSettleMs))
            }
          }

          if (main.isDestroyed() || this.pendingCapture !== captureToken) {
            this.finishCapture({ success: false, cancelled: true })
            return
          }

          // 与冻结抓屏并行枚举可见软件窗口（按 Z-order），不阻塞或拖慢框选页打开
          const windowDetectPromise = this.detectWindowsSafely()
          const cursorScreenPoint = this.deps.getCursorScreenPoint?.() ?? null
          const sources = await this.captureDisplaySources(displays)

          if (main.isDestroyed() || this.pendingCapture !== captureToken) {
            this.finishCapture({ success: false, cancelled: true })
            return
          }

          const { pairs, hasEmptySource } = this.resolveDisplaySources(displays, mainDisplay, sources)
          if (pairs.length === 0) {
            this.finishCapture({
              success: false,
              errorCode: hasEmptySource ? 'permission' : 'no-source',
            })
            return
          }

          const waitBudgetMs = this.deps.windowDetectWaitBudgetMs ?? DEFAULT_WINDOW_DETECT_WAIT_BUDGET_MS
          const detectWait = await this.waitForWindowDetect(windowDetectPromise, waitBudgetMs)
          if (main.isDestroyed() || this.pendingCapture !== captureToken) {
            this.finishCapture({ success: false, cancelled: true })
            return
          }
          const initialGlobalWindows = detectWait.settled ? detectWait.windows : []

          const locale = this.deps.getLocale()
          const focusExists = pairs.some((p) => p.display.id === focusDisplayId)
          const actualFocusId = focusExists ? focusDisplayId : pairs[0].display.id

          captureToken.openedOverlays = true
          for (const { display, source: displaySource } of pairs) {
            const isFocusTarget = display.id === actualFocusId
            const localWindows = projectWindowsToDisplay(initialGlobalWindows, display.bounds)
            const initialCursorPoint = isFocusTarget
              ? this.computeLocalCursorPoint(display, cursorScreenPoint)
              : null
            this.attachOverlaySession(
              display,
              displaySource.thumbnail,
              locale,
              isFocusTarget,
              isFocusTarget,
              localWindows,
              initialCursorPoint,
            )
          }

          // 若慢平台上窗口列表在首帧打开后才就绪，则静默异步补发给仍在活跃中的框选页
          if (!detectWait.settled) {
            void windowDetectPromise.then((lateWindows) => {
              if (this.finishing || this.pendingCapture !== captureToken || lateWindows.length === 0) return
              for (const session of this.overlays.values()) {
                if (session.win.isDestroyed()) continue
                const localRects = projectWindowsToDisplay(lateWindows, session.display.bounds)
                session.pendingFrame = { ...session.pendingFrame, windowRects: localRects }
                session.win.webContents.send?.('screenshot:windowRectsUpdated', localRects)
              }
            })
          }
        } catch (error) {
          log.warn('capture screen failed', error)
          this.finishCapture({
            success: false,
            errorCode: 'unknown',
            error: error instanceof Error ? error.message : 'capture failed',
          })
        }
      })()
    })
  }
}

let serviceInstance: ScreenshotCaptureService | null = null

function createElectronOverlayWindow(bounds: Electron.Rectangle): OverlayWindowLike {
  return new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    backgroundColor: '#000000',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  }) as unknown as OverlayWindowLike
}

export function initScreenshotCaptureService(
  resolveMainWindow: () => BrowserWindow | null,
  resolveLocale: () => string = () => 'zh-CN',
  initialGlobalShortcut = '',
): void {
  if (serviceInstance) return

  const service = new ScreenshotCaptureService({
    platform: process.platform,
    getMainWindow: resolveMainWindow,
    getLocale: resolveLocale,
    getMediaAccessStatus: (type) => systemPreferences.getMediaAccessStatus(type),
    getDisplayMatching: (rect) => screen.getDisplayMatching(rect),
    getCursorDisplay: () => {
      try {
        return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      } catch {
        return null
      }
    },
    getCursorScreenPoint: () => {
      try {
        return screen.getCursorScreenPoint()
      } catch {
        return null
      }
    },
    getAllDisplays: () => screen.getAllDisplays(),
    getSources: (options) => desktopCapturer.getSources(options),
    detectVisibleWindows: () => detectVisibleWindows({
      screenToDipRect: process.platform === 'win32'
        ? (rect) => screen.screenToDipRect(null, rect)
        : undefined,
    }),
    createOverlayWindow: createElectronOverlayWindow,
    compositeAnnotationPng: defaultCompositeAnnotationPng,
    writeClipboardImage: async (pngBuffer) => {
      if (!pngBuffer || pngBuffer.byteLength === 0) return
      const bytes = new Uint8Array(pngBuffer.byteLength)
      bytes.set(pngBuffer)
      await clipboard.write([
        new ClipboardItem({
          'image/png': new Blob([bytes], { type: 'image/png' }),
        }),
      ])
    },
    getDevServerUrl: () => process.env.VITE_DEV_SERVER_URL,
    getProdHtmlPath: () => join(__dirname, '../dist/screenshot-overlay.html'),
    menuSettleMs: DEFAULT_MENU_SETTLE_MS,
    hideSettleMs: DEFAULT_HIDE_SETTLE_MS,
    windowDetectWaitBudgetMs: DEFAULT_WINDOW_DETECT_WAIT_BUDGET_MS,
    overlayShowFallbackMs: DEFAULT_OVERLAY_SHOW_FALLBACK_MS,
    overlayBootTimeoutMs: DEFAULT_OVERLAY_BOOT_TIMEOUT_MS,
    globalShortcut: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
    },
    focusApp: () => {
      if (process.platform === 'darwin') {
        app.dock?.show()
        app.focus({ steal: true })
      }
    },
    hideApp: () => {
      if (process.platform === 'darwin') {
        app.hide()
      }
    },
    openScreenPermissionSettings: async () => {
      if (process.platform !== 'darwin') return false
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
      return true
    },
    onGlobalCaptureResult: (result) => {
      const main = resolveMainWindow()
      if (!main || main.isDestroyed()) return
      if (result.success && result.dataUrl) {
        main.webContents.send('screenshot:globalCaptured', {
          dataUrl: result.dataUrl,
          width: result.width ?? 0,
          height: result.height ?? 0,
        })
      } else if (!result.cancelled && result.errorCode && result.errorCode !== 'busy') {
        main.webContents.send('screenshot:globalError', {
          errorCode: result.errorCode,
          error: result.error,
        })
      }
    },
  })
  serviceInstance = service

  if (initialGlobalShortcut) {
    service.updateGlobalShortcut(initialGlobalShortcut)
  }

  ipcMain.handle(
    'screenshot:captureInteractive',
    async (_event, options?: { hideMainWindow?: boolean }): Promise<ScreenshotCaptureResult> => {
      return service.captureInteractive({
        source: 'renderer',
        hideMainWindow: options?.hideMainWindow === true,
      })
    },
  )

  ipcMain.handle('screenshot:openPermissionSettings', async (): Promise<boolean> => {
    return service.openScreenPermissionSettings()
  })

  ipcMain.on('screenshot:setGlobalShortcutSuspended', (_event, suspended: unknown) => {
    service.setGlobalShortcutSuspended(Boolean(suspended))
  })

  // 框选页拉取各自对应显示器的冻结帧；只发给注册过的框选页
  ipcMain.handle('screenshot:getPendingFrame', async (event): Promise<PendingFrame | null> => {
    return service.getPendingFrameForSender(event.sender)
  })

  // 框选页首帧图片解码与绘制完成后通知显示，消除先黑屏再出图
  ipcMain.on('screenshot:overlayReady', (event) => {
    service.handleOverlayReadyFromSender(event.sender)
  })

  // 多屏下某块屏开始框选时广播停用其他屏的旧选区
  ipcMain.on('screenshot:overlayActivate', (event) => {
    service.handleOverlayActivateFromSender(event.sender)
  })

  // 框选页回传结果：rect 为 DIP 选区；rect=null 且 cancelled=false 表示整屏
  ipcMain.on('screenshot:submitResult', (event, payload: OverlaySubmitPayload) => {
    service.handleSubmitResultFromSender(event.sender, payload)
  })
}

export function updateScreenshotGlobalShortcut(accelerator: string): boolean {
  return serviceInstance?.updateGlobalShortcut(accelerator) ?? false
}

export function setScreenshotGlobalShortcutSuspended(suspended: boolean): void {
  serviceInstance?.setGlobalShortcutSuspended(suspended)
}

export function unregisterScreenshotGlobalShortcut(): void {
  serviceInstance?.unregisterGlobalShortcut()
}

export function isScreenshotCapturing(): boolean {
  return serviceInstance?.isCapturing() ?? false
}
