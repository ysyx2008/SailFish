/**
 * 聊天输入框「截图」服务（微信式全屏框选 + 多显示器全覆盖 + 无损标注合成）。
 *
 * 流程：渲染层 invoke captureInteractive → 检查权限 → 隐藏主窗口 →
 * desktopCapturer 抓取所有显示器的冻结帧 → 每块屏各开一个无边框置顶框选页
 * （screenshot-overlay.html）→ 等框选页解码首帧并通知就绪再显示 →
 * 用户在任意屏拖拽框选、8 手柄微调/平移、红框/箭头/画笔标注 →
 * 回车/双击/点✓确认或右键/Esc/点×取消 → 按活动屏选区裁剪并无损叠加标注 →
 * PNG data URL 回给渲染层，由渲染层走既有图片附件通道（addImageDataUrl）进入输入框。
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
  getCursorDisplay: () => ScreenshotDisplay | null
  getAllDisplays: () => ScreenshotDisplay[]
  getSources: (options: Electron.SourcesOptions) => Promise<ScreenshotSource[]>
  createOverlayWindow: (bounds: Electron.Rectangle) => OverlayWindowLike
  compositeAnnotationPng: (basePng: Buffer, annotationPng: Buffer) => Promise<Buffer>
  getDevServerUrl: () => string | undefined
  getProdHtmlPath: () => string
  hideSettleMs: number
  overlayShowFallbackMs: number
  overlayBootTimeoutMs: number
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

/** 主窗口隐藏后等一拍再抓屏，确保冻结帧里没有应用自己 */
const DEFAULT_HIDE_SETTLE_MS = 150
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
    didHideMain: boolean
  } | null = null
  private finishing = false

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

  /** 统一收尾：清所有框选页与定时器、恢复主窗口、兑现等待中的 captureInteractive */
  private finishCapture(result: ScreenshotCaptureResult): void {
    if (this.finishing) return
    this.finishing = true
    try {
      const pending = this.pendingCapture
      this.pendingCapture = null
      this.closeAllOverlays()
      if (pending) {
        this.restoreMainWindow(pending.didHideMain)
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

  private attachOverlaySession(
    display: ScreenshotDisplay,
    frozenImage: NativeImage,
    locale: string,
    isPrimaryTarget: boolean,
    shouldFocusOnShow: boolean,
  ): OverlaySession {
    const imageSize = frozenImage.getSize()
    const pendingFrame: PendingFrame = {
      displayId: display.id,
      dataUrl: encodePreviewDataUrl(frozenImage),
      dipWidth: display.size.width,
      dipHeight: display.size.height,
      imageWidth: imageSize.width,
      imageHeight: imageSize.height,
      scaleFactor: imageSize.width / Math.max(1, display.size.width),
      locale,
      isPrimaryTarget,
    }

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

          const mainDisplay = this.deps.getDisplayMatching(main.getBounds())
          const allDisplays = this.deps.getAllDisplays()
          const displays = allDisplays.length > 0 ? allDisplays : [mainDisplay]
          const cursorDisplay = this.deps.getCursorDisplay()
          const focusDisplayId = cursorDisplay && displays.some((d) => d.id === cursorDisplay.id)
            ? cursorDisplay.id
            : mainDisplay.id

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

          // 取所有显示器的最大物理宽高，保证高分外接屏不被降采样
          const maxPhysicalWidth = Math.max(
            1,
            ...displays.map((d) => Math.round(d.size.width * d.scaleFactor)),
          )
          const maxPhysicalHeight = Math.max(
            1,
            ...displays.map((d) => Math.round(d.size.height * d.scaleFactor)),
          )

          const sources = await this.deps.getSources({
            types: ['screen'],
            thumbnailSize: { width: maxPhysicalWidth, height: maxPhysicalHeight },
            fetchWindowIcons: false,
          })

          if (main.isDestroyed()) {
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

          const locale = this.deps.getLocale()
          const focusExists = pairs.some((p) => p.display.id === focusDisplayId)
          const actualFocusId = focusExists ? focusDisplayId : pairs[0].display.id

          for (const { display, source } of pairs) {
            const isFocusTarget = display.id === actualFocusId
            this.attachOverlaySession(
              display,
              source.thumbnail,
              locale,
              isFocusTarget,
              isFocusTarget,
            )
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
    getCursorDisplay: () => {
      try {
        return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      } catch {
        return null
      }
    },
    getAllDisplays: () => screen.getAllDisplays(),
    getSources: (options) => desktopCapturer.getSources(options),
    createOverlayWindow: createElectronOverlayWindow,
    compositeAnnotationPng: defaultCompositeAnnotationPng,
    getDevServerUrl: () => process.env.VITE_DEV_SERVER_URL,
    getProdHtmlPath: () => join(__dirname, '../dist/screenshot-overlay.html'),
    hideSettleMs: DEFAULT_HIDE_SETTLE_MS,
    overlayShowFallbackMs: DEFAULT_OVERLAY_SHOW_FALLBACK_MS,
    overlayBootTimeoutMs: DEFAULT_OVERLAY_BOOT_TIMEOUT_MS,
  })

  ipcMain.handle('screenshot:captureInteractive', async (): Promise<ScreenshotCaptureResult> => {
    return service.captureInteractive()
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
