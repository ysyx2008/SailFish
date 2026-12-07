/**
 * 聊天输入框「截图」服务（对标微信截图）。
 *
 * 流程：渲染层 invoke captureInteractive → 隐藏主窗口 → desktopCapturer 抓
 * 主窗口所在显示器的冻结帧 → 打开无边框置顶框选页（screenshot-overlay.html）
 * → 用户拖拽框选、回车/双击确认或 Esc 取消 → 按选区裁剪 → PNG data URL
 * 回给渲染层，由渲染层走既有图片附件通道（addImageDataUrl）进入输入框。
 *
 * 本期只处理主窗口所在的那块屏；多显示器下其他屏不在冻结帧内。
 * 抓屏失败（典型是 macOS 未授予屏幕录制权限，缩略图为空）返回结构化
 * errorCode，文案由渲染层按语言给出，不把原始异常抛给用户。
 */
import { BrowserWindow, desktopCapturer, ipcMain, screen, type NativeImage } from 'electron'
import { join } from 'path'
import { createLogger } from '../utils/logger'
import { selectionToNativeCrop, type DipRect } from '@shared/screenshot-geometry'

const log = createLogger('ScreenshotCapture')

export type ScreenshotErrorCode = 'busy' | 'permission' | 'no-source' | 'unknown'

export interface ScreenshotCaptureResult {
  success: boolean
  /** 用户取消（Esc / 关掉框选页）：不是失败，渲染层安静收尾即可 */
  cancelled?: boolean
  dataUrl?: string
  width?: number
  height?: number
  errorCode?: ScreenshotErrorCode
  error?: string
}

interface PendingFrame {
  dataUrl: string
  dipWidth: number
  dipHeight: number
  scaleFactor: number
}

interface OverlayOutcome {
  cancelled: boolean
  rect: DipRect | null
}

let getMainWindow: () => BrowserWindow | null = () => null
let initialized = false

let overlayWindow: BrowserWindow | null = null
let frozenImage: NativeImage | null = null
let pendingFrame: PendingFrame | null = null
let pendingCapture: {
  resolve: (result: ScreenshotCaptureResult) => void
  wasMainVisible: boolean
} | null = null

/** 主窗口隐藏后等一拍再抓屏，确保冻结帧里没有应用自己 */
const HIDE_SETTLE_MS = 150

function restoreMainWindow(wasMainVisible: boolean) {
  const main = getMainWindow()
  if (!main || main.isDestroyed()) return
  if (wasMainVisible && !main.isVisible()) {
    main.show()
  }
  if (main.isVisible()) main.focus()
}

function closeOverlay() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    const win = overlayWindow
    overlayWindow = null
    win.close()
  } else {
    overlayWindow = null
  }
}

/** 统一收尾：关框选页、恢复主窗口、兑现等待中的 captureInteractive */
function finishCapture(result: ScreenshotCaptureResult) {
  const pending = pendingCapture
  pendingCapture = null
  frozenImage = null
  pendingFrame = null
  closeOverlay()
  if (pending) {
    restoreMainWindow(pending.wasMainVisible)
    pending.resolve(result)
  }
}

function onOverlayOutcome(outcome: OverlayOutcome) {
  if (!pendingCapture) return
  if (outcome.cancelled || !frozenImage || !pendingFrame) {
    finishCapture({ success: false, cancelled: true })
    return
  }
  try {
    const imageSize = frozenImage.getSize()
    const crop = selectionToNativeCrop(
      outcome.rect,
      { width: pendingFrame.dipWidth, height: pendingFrame.dipHeight },
      imageSize,
    )
    const cropped = frozenImage.crop(crop)
    const png = cropped.toPNG()
    const size = cropped.getSize()
    finishCapture({
      success: true,
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      width: size.width,
      height: size.height,
    })
  } catch (error) {
    log.warn('crop captured screen failed', error)
    finishCapture({
      success: false,
      errorCode: 'unknown',
      error: error instanceof Error ? error.message : 'crop failed',
    })
  }
}

function createOverlayWindow(bounds: Electron.Rectangle): BrowserWindow {
  const win = new BrowserWindow({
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
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })
  win.on('closed', () => {
    if (overlayWindow === win) overlayWindow = null
    // 框选页被非正常关掉（Alt+F4 等）：按取消收尾，别把主窗口一直藏着
    if (pendingCapture) {
      finishCapture({ success: false, cancelled: true })
    }
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(`${process.env.VITE_DEV_SERVER_URL}screenshot-overlay.html`)
  } else {
    void win.loadFile(join(__dirname, '../dist/screenshot-overlay.html'))
  }
  return win
}

async function captureInteractive(): Promise<ScreenshotCaptureResult> {
  if (pendingCapture) return { success: false, errorCode: 'busy' }
  const main = getMainWindow()
  if (!main || main.isDestroyed()) return { success: false, errorCode: 'unknown', error: 'no main window' }

  const wasMainVisible = main.isVisible()
  return new Promise<ScreenshotCaptureResult>((resolve) => {
    pendingCapture = { resolve, wasMainVisible }
    void (async () => {
      try {
        const display = screen.getDisplayMatching(main.getBounds())
        const dipSize = display.size
        const scaleFactor = display.scaleFactor

        if (wasMainVisible) main.hide()
        await new Promise((r) => setTimeout(r, HIDE_SETTLE_MS))

        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: {
            width: Math.max(1, Math.round(dipSize.width * scaleFactor)),
            height: Math.max(1, Math.round(dipSize.height * scaleFactor)),
          },
          fetchWindowIcons: false,
        })
        const source = sources.find((s) => s.display_id === String(display.id))
          ?? sources.find((s) => !s.thumbnail.isEmpty())
        if (!source) {
          finishCapture({ success: false, errorCode: 'no-source' })
          return
        }
        if (source.thumbnail.isEmpty()) {
          // macOS 未授予「屏幕录制」权限时缩略图为空；其他平台同理按权限问题提示
          finishCapture({ success: false, errorCode: 'permission' })
          return
        }

        frozenImage = source.thumbnail
        const imageSize = frozenImage.getSize()
        pendingFrame = {
          dataUrl: `data:image/png;base64,${frozenImage.toPNG().toString('base64')}`,
          dipWidth: dipSize.width,
          dipHeight: dipSize.height,
          scaleFactor: imageSize.width / Math.max(1, dipSize.width),
        }
        overlayWindow = createOverlayWindow(display.bounds)
      } catch (error) {
        log.warn('capture screen failed', error)
        finishCapture({
          success: false,
          errorCode: 'unknown',
          error: error instanceof Error ? error.message : 'capture failed',
        })
      }
    })()
  })
}

export function initScreenshotCaptureService(resolveMainWindow: () => BrowserWindow | null): void {
  if (initialized) return
  initialized = true
  getMainWindow = resolveMainWindow

  ipcMain.handle('screenshot:captureInteractive', async (): Promise<ScreenshotCaptureResult> => {
    return captureInteractive()
  })

  // 框选页拉取冻结帧；只发给框选页自己
  ipcMain.handle('screenshot:getPendingFrame', async (event): Promise<PendingFrame | null> => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return null
    if (event.sender !== overlayWindow.webContents) return null
    return pendingFrame
  })

  // 框选页回传结果：rect 为 DIP 选区；rect=null 且 cancelled=false 表示整屏
  ipcMain.on('screenshot:submitResult', (event, payload: { cancelled?: boolean; rect?: DipRect | null }) => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return
    if (event.sender !== overlayWindow.webContents) return
    if (!payload || typeof payload !== 'object') return
    onOverlayOutcome({
      cancelled: payload.cancelled === true,
      rect: payload.rect ?? null,
    })
  })
}
