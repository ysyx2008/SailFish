/**
 * 聊天输入框「截图」服务（对标微信截图）。
 *
 * 流程：渲染层 invoke captureInteractive → 检查权限 → 隐藏主窗口 →
 * desktopCapturer 抓主窗口所在显示器的冻结帧 → 打开无边框置顶框选页
 * （screenshot-overlay.html）→ 等框选页解码首帧并通知就绪再显示 →
 * 用户拖拽框选、回车/双击确认或右键/Esc 取消 → 按选区裁剪 → PNG data URL
 * 回给渲染层，由渲染层走既有图片附件通道（addImageDataUrl）进入输入框。
 *
 * 本期只处理主窗口所在的那块屏；多显示器下其他屏不在冻结帧内。
 * 抓屏失败（典型是 macOS 未授予屏幕录制权限）返回结构化 errorCode，
 * 文案由渲染层按语言给出，不把原始异常抛给用户。
 */
import {
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  screen,
  systemPreferences,
  type NativeImage,
} from 'electron'
import { join } from 'path'
import { createLogger } from '../utils/logger'
import { selectionToNativeCrop, type DipRect, type PixelSize } from '@shared/screenshot-geometry'

const log = createLogger('ScreenshotCapture')

export type ScreenshotErrorCode = 'busy' | 'permission' | 'no-source' | 'unknown'

export interface ScreenshotCaptureResult {
  success: boolean
  /** 用户取消（Esc / 右键 / 关掉框选页）：不是失败，渲染层安静收尾即可 */
  cancelled?: boolean
  dataUrl?: string
  width?: number
  height?: number
  errorCode?: ScreenshotErrorCode
  error?: string
}

export interface PendingFrame {
  dataUrl: string
  dipWidth: number
  dipHeight: number
  imageWidth: number
  imageHeight: number
  scaleFactor: number
  locale: string
}

export interface OverlaySubmitPayload {
  cancelled?: boolean
  rect?: DipRect | null
  viewportSize?: PixelSize | null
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
    focus?: () => void
  }
  isDestroyed: () => boolean
  isVisible?: () => boolean
  show: () => void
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
  hide: () => void
  show: () => void
  focus: () => void
  getBounds: () => Electron.Rectangle
  webContents?: { focus?: () => void }
}

export interface ScreenshotCaptureDeps {
  platform: NodeJS.Platform
  getMainWindow: () => MainWindowLike | null
  getLocale: () => string
  getMediaAccessStatus: (mediaType: 'screen') => string
  getDisplayMatching: (rect: Electron.Rectangle) => ScreenshotDisplay
  getAllDisplays: () => ScreenshotDisplay[]
  getSources: (options: Electron.SourcesOptions) => Promise<ScreenshotSource[]>
  createOverlayWindow: (bounds: Electron.Rectangle) => OverlayWindowLike
  getDevServerUrl: () => string | undefined
  getProdHtmlPath: () => string
  hideSettleMs: number
  overlayShowFallbackMs: number
  overlayBootTimeoutMs: number
}

interface OverlayOutcome {
  cancelled: boolean
  rect: DipRect | null
  viewportSize: PixelSize | null
}

/** 主窗口隐藏后等一拍再抓屏，确保冻结帧里没有应用自己 */
const DEFAULT_HIDE_SETTLE_MS = 150
/** ready-to-show 后等待框选页首帧解码的兜底显示超时 */
const DEFAULT_OVERLAY_SHOW_FALLBACK_MS = 1200
/** 框选页完全未能就绪时的死锁保护超时（强制恢复主窗口） */
const DEFAULT_OVERLAY_BOOT_TIMEOUT_MS = 6000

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

export class ScreenshotCaptureService {
  private readonly deps: ScreenshotCaptureDeps
  private overlayWindow: OverlayWindowLike | null = null
  private overlayBounds: Electron.Rectangle | null = null
  private frozenImage: NativeImage | null = null
  private pendingFrame: PendingFrame | null = null
  private pendingCapture: {
    resolve: (result: ScreenshotCaptureResult) => void
    didHideMain: boolean
  } | null = null
  private overlayShown = false
  private showFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private bootTimeoutTimer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: ScreenshotCaptureDeps) {
    this.deps = deps
  }

  private clearTimers(): void {
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer)
      this.showFallbackTimer = null
    }
    if (this.bootTimeoutTimer) {
      clearTimeout(this.bootTimeoutTimer)
      this.bootTimeoutTimer = null
    }
  }

  private restoreMainWindow(didHideMain: boolean): void {
    if (!didHideMain) return
    const main = this.deps.getMainWindow()
    if (!main || main.isDestroyed()) return
    if (!main.isVisible()) {
      main.show()
    }
    if (main.isVisible()) {
      main.focus()
      if (this.deps.platform === 'win32') {
        main.webContents?.focus?.()
      }
    }
  }

  private closeOverlay(): void {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      const win = this.overlayWindow
      this.overlayWindow = null
      win.close()
    } else {
      this.overlayWindow = null
    }
  }

  /** 统一收尾：清定时器、关框选页、恢复主窗口、兑现等待中的 captureInteractive */
  private finishCapture(result: ScreenshotCaptureResult): void {
    this.clearTimers()
    const pending = this.pendingCapture
    this.pendingCapture = null
    this.frozenImage = null
    this.pendingFrame = null
    this.overlayBounds = null
    this.overlayShown = false
    this.closeOverlay()
    if (pending) {
      this.restoreMainWindow(pending.didHideMain)
      pending.resolve(result)
    }
  }

  private revealOverlay(win: OverlayWindowLike): void {
    if (this.overlayShown || this.overlayWindow !== win || win.isDestroyed()) return
    this.overlayShown = true
    this.clearTimers()
    win.show()
    if (this.overlayBounds) {
      win.setBounds(this.overlayBounds)
    }
    win.focus()
  }

  private async checkMacScreenPermission(): Promise<boolean> {
    if (this.deps.platform !== 'darwin') return true
    const status = this.deps.getMediaAccessStatus('screen')
    if (status === 'granted') return true
    if (status === 'not-determined') {
      // 首次触发一次轻量屏幕探测，让 macOS 将应用注册到「屏幕录制」权限列表并弹出系统引导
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

  private resolveTargetSource(
    targetDisplay: ScreenshotDisplay,
    sources: ScreenshotSource[],
  ): { display: ScreenshotDisplay; source: ScreenshotSource } | null {
    const exact = sources.find((s) => s.display_id === String(targetDisplay.id))
    if (exact) return { display: targetDisplay, source: exact }

    // 仅单屏时允许直接回退到唯一 source，避免多屏把 A 屏图贴到 B 屏坐标系上拉伸错位
    if (sources.length === 1) {
      return { display: targetDisplay, source: sources[0] }
    }

    const displays = this.deps.getAllDisplays()
    for (const candidate of sources) {
      if (candidate.thumbnail.isEmpty()) continue
      const matched = displays.find((d) => String(d.id) === candidate.display_id)
      if (matched) return { display: matched, source: candidate }
    }
    return null
  }

  private attachOverlayWindow(bounds: Electron.Rectangle): OverlayWindowLike {
    const win = this.deps.createOverlayWindow(bounds)
    this.overlayBounds = bounds
    this.overlayShown = false

    win.setAlwaysOnTop(true, 'screen-saver')
    if (this.deps.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true })
    }
    // 校正 Windows 异 DPI 多屏 / macOS 菜单栏偏移
    win.setBounds(bounds)

    this.bootTimeoutTimer = setTimeout(() => {
      if (this.overlayWindow === win && !this.overlayShown && this.pendingCapture) {
        log.warn('screenshot overlay boot timed out')
        this.finishCapture({ success: false, errorCode: 'unknown', error: 'overlay load timeout' })
      }
    }, this.deps.overlayBootTimeoutMs)

    win.once('ready-to-show', () => {
      if (this.overlayWindow !== win || this.overlayShown || win.isDestroyed()) return
      // 优先等待框选页解码首帧后通过 overlayReady 显示（避免闪黑）；超时则兜底显示
      this.showFallbackTimer = setTimeout(() => {
        this.revealOverlay(win)
      }, this.deps.overlayShowFallbackMs)
    })

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      // ERR_ABORTED (-3) 常见于正常取消关闭，子资源失败不影响主文档
      if (isMainFrame === false || errorCode === -3) return
      if (this.overlayWindow === win && this.pendingCapture) {
        log.warn('screenshot overlay did-fail-load', errorCode, errorDescription)
        this.finishCapture({
          success: false,
          errorCode: 'unknown',
          error: typeof errorDescription === 'string' ? errorDescription : 'overlay load failed',
        })
      }
    })

    win.webContents.on('render-process-gone', (_event, details) => {
      if (this.overlayWindow === win && this.pendingCapture) {
        log.warn('screenshot overlay render-process-gone', details)
        this.finishCapture({ success: false, errorCode: 'unknown', error: 'overlay process gone' })
      }
    })

    win.on('closed', () => {
      if (this.overlayWindow === win) this.overlayWindow = null
      // 框选页被非正常关掉（Alt+F4 等）：按取消收尾，别把主窗口一直藏着
      if (this.pendingCapture) {
        this.finishCapture({ success: false, cancelled: true })
      }
    })

    const devUrl = this.deps.getDevServerUrl()
    const loadPromise = devUrl
      ? win.loadURL(`${devUrl}screenshot-overlay.html`)
      : win.loadFile(this.deps.getProdHtmlPath())
    loadPromise.catch((error) => {
      if (this.overlayWindow === win && this.pendingCapture) {
        log.warn('screenshot overlay load failed', error)
        this.finishCapture({
          success: false,
          errorCode: 'unknown',
          error: error instanceof Error ? error.message : 'overlay load failed',
        })
      }
    })

    return win
  }

  private onOverlayOutcome(outcome: OverlayOutcome): void {
    if (!this.pendingCapture) return
    if (outcome.cancelled || !this.frozenImage || !this.pendingFrame) {
      this.finishCapture({ success: false, cancelled: true })
      return
    }
    try {
      const imageSize = this.frozenImage.getSize()
      const dipSize = outcome.viewportSize ?? {
        width: this.pendingFrame.dipWidth,
        height: this.pendingFrame.dipHeight,
      }
      const crop = selectionToNativeCrop(outcome.rect, dipSize, imageSize)
      const cropped = this.frozenImage.crop(crop)
      const png = cropped.toPNG()
      const size = cropped.getSize()
      this.finishCapture({
        success: true,
        dataUrl: `data:image/png;base64,${png.toString('base64')}`,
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

  isOverlaySender(sender: unknown): boolean {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) return false
    return sender === this.overlayWindow.webContents
  }

  getPendingFrameForSender(sender: unknown): PendingFrame | null {
    if (!this.isOverlaySender(sender)) return null
    return this.pendingFrame
  }

  handleOverlayReadyFromSender(sender: unknown): void {
    if (!this.isOverlaySender(sender) || !this.overlayWindow) return
    this.revealOverlay(this.overlayWindow)
  }

  handleSubmitResultFromSender(sender: unknown, payload: OverlaySubmitPayload | null | undefined): void {
    if (!this.isOverlaySender(sender)) return
    if (!payload || typeof payload !== 'object') return
    const cancelled = payload.cancelled === true
    const rect = isValidRect(payload.rect) ? payload.rect : null
    const viewportSize = isValidSize(payload.viewportSize) ? payload.viewportSize : null
    this.onOverlayOutcome({ cancelled, rect, viewportSize })
  }

  async captureInteractive(): Promise<ScreenshotCaptureResult> {
    if (this.pendingCapture) return { success: false, errorCode: 'busy' }
    const main = this.deps.getMainWindow()
    if (!main || main.isDestroyed()) {
      return { success: false, errorCode: 'unknown', error: 'no main window' }
    }

    const wasMainVisible = main.isVisible()
    return new Promise<ScreenshotCaptureResult>((resolve) => {
      this.pendingCapture = { resolve, didHideMain: false }
      void (async () => {
        try {
          // macOS 未授屏幕录制权限时直接返回 permission，不隐藏主窗口避免无意义闪烁与抢系统授权弹窗焦点
          const hasPermission = await this.checkMacScreenPermission()
          if (!hasPermission) {
            this.finishCapture({ success: false, errorCode: 'permission' })
            return
          }

          if (main.isDestroyed()) {
            this.finishCapture({ success: false, errorCode: 'unknown', error: 'main window destroyed' })
            return
          }

          const targetDisplay = this.deps.getDisplayMatching(main.getBounds())
          if (wasMainVisible) {
            main.hide()
            if (this.pendingCapture) this.pendingCapture.didHideMain = true
          }
          if (this.deps.hideSettleMs > 0) {
            await new Promise((r) => setTimeout(r, this.deps.hideSettleMs))
          }

          if (main.isDestroyed()) {
            this.finishCapture({ success: false, cancelled: true })
            return
          }

          const sources = await this.deps.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: Math.max(1, Math.round(targetDisplay.size.width * targetDisplay.scaleFactor)),
              height: Math.max(1, Math.round(targetDisplay.size.height * targetDisplay.scaleFactor)),
            },
            fetchWindowIcons: false,
          })

          if (main.isDestroyed()) {
            this.finishCapture({ success: false, cancelled: true })
            return
          }

          const resolved = this.resolveTargetSource(targetDisplay, sources)
          if (!resolved) {
            this.finishCapture({ success: false, errorCode: 'no-source' })
            return
          }
          if (resolved.source.thumbnail.isEmpty()) {
            this.finishCapture({ success: false, errorCode: 'permission' })
            return
          }

          const { display, source } = resolved
          this.frozenImage = source.thumbnail
          const imageSize = this.frozenImage.getSize()
          this.pendingFrame = {
            dataUrl: encodePreviewDataUrl(this.frozenImage),
            dipWidth: display.size.width,
            dipHeight: display.size.height,
            imageWidth: imageSize.width,
            imageHeight: imageSize.height,
            scaleFactor: imageSize.width / Math.max(1, display.size.width),
            locale: this.deps.getLocale(),
          }
          this.overlayWindow = this.attachOverlayWindow(display.bounds)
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

let initialized = false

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
): void {
  if (initialized) return
  initialized = true

  const service = new ScreenshotCaptureService({
    platform: process.platform,
    getMainWindow: resolveMainWindow,
    getLocale: resolveLocale,
    getMediaAccessStatus: (type) => systemPreferences.getMediaAccessStatus(type),
    getDisplayMatching: (rect) => screen.getDisplayMatching(rect),
    getAllDisplays: () => screen.getAllDisplays(),
    getSources: (options) => desktopCapturer.getSources(options),
    createOverlayWindow: createElectronOverlayWindow,
    getDevServerUrl: () => process.env.VITE_DEV_SERVER_URL,
    getProdHtmlPath: () => join(__dirname, '../dist/screenshot-overlay.html'),
    hideSettleMs: DEFAULT_HIDE_SETTLE_MS,
    overlayShowFallbackMs: DEFAULT_OVERLAY_SHOW_FALLBACK_MS,
    overlayBootTimeoutMs: DEFAULT_OVERLAY_BOOT_TIMEOUT_MS,
  })

  ipcMain.handle('screenshot:captureInteractive', async (): Promise<ScreenshotCaptureResult> => {
    return service.captureInteractive()
  })

  // 框选页拉取冻结帧；只发给框选页自己
  ipcMain.handle('screenshot:getPendingFrame', async (event): Promise<PendingFrame | null> => {
    return service.getPendingFrameForSender(event.sender)
  })

  // 框选页首帧图片解码与绘制完成后通知显示，消除先黑屏再出图
  ipcMain.on('screenshot:overlayReady', (event) => {
    service.handleOverlayReadyFromSender(event.sender)
  })

  // 框选页回传结果：rect 为 DIP 选区；rect=null 且 cancelled=false 表示整屏
  ipcMain.on('screenshot:submitResult', (event, payload: OverlaySubmitPayload) => {
    service.handleSubmitResultFromSender(event.sender, payload)
  })
}
