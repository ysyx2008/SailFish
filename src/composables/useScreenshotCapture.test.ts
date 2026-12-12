/**
 * @vitest-environment jsdom
 *
 * 微信式截图的共用抓屏流程（AiPanel 与欢迎页共用同一份）：
 * 确认后把图片交给加图通道；取消安静收尾；失败按原因提示、不加图。
 */
import { createApp, defineComponent, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zhCN from '../i18n/locales/zh-CN'
import {
  useScreenshotCapture,
  registerGlobalScreenshotFallback,
  type ScreenshotCapturedImage,
  type UseScreenshotCaptureOptions,
} from './useScreenshotCapture'
import { toast } from './useToast'

const captureInteractive = vi.fn()

let app: App | null = null
let host: HTMLElement | null = null

function mountCapture(
  addImage: (image: ScreenshotCapturedImage) => void,
  options?: UseScreenshotCaptureOptions,
) {
  let api!: ReturnType<typeof useScreenshotCapture>
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(
    defineComponent({
      setup() {
        api = useScreenshotCapture(addImage, options)
        return () => null
      },
    })
  )
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
  app.mount(host)
  return api
}

beforeEach(() => {
  captureInteractive.mockReset()
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    screenshot: { captureInteractive },
  }
  vi.spyOn(toast, 'error').mockImplementation(() => '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  vi.restoreAllMocks()
})

describe('useScreenshotCapture', () => {
  it('确认后把截图交给加图通道：dataUrl、文件名、宽高都对', async () => {
    captureInteractive.mockResolvedValue({
      success: true,
      dataUrl: 'data:image/png;base64,AAA',
      width: 800,
      height: 600,
    })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(captureInteractive).toHaveBeenCalledTimes(1)
    expect(added).toHaveLength(1)
    expect(added[0].dataUrl).toBe('data:image/png;base64,AAA')
    expect(added[0].name).toMatch(/^screenshot-\d{8}-\d{6}\.png$/)
    expect(added[0].width).toBe(800)
    expect(added[0].height).toBe(600)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('用户取消（ESC）安静收尾：不加图、不报错', async () => {
    captureInteractive.mockResolvedValue({ success: false, cancelled: true })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('没有屏幕录制权限时提示去系统设置，不加图', async () => {
    captureInteractive.mockResolvedValue({ success: false, errorCode: 'permission' })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(toast.error).toHaveBeenCalledWith(zhCN.ai.screenshotPermissionDenied)
  })

  it('没有屏幕录制权限且支持打开系统设置时，Toast 带「打开系统设置」按钮并可点击跳转', async () => {
    const openPermissionSettings = vi.fn().mockResolvedValue(true)
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      screenshot: { captureInteractive, openPermissionSettings },
    }
    const showSpy = vi.spyOn(toast, 'show').mockImplementation(() => '')
    captureInteractive.mockResolvedValue({ success: false, errorCode: 'permission' })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(showSpy).toHaveBeenCalledWith(
      zhCN.ai.screenshotPermissionDenied,
      'error',
      8000,
      true,
      expect.objectContaining({
        action: zhCN.ai.screenshotOpenSystemSettings,
        onClick: expect.any(Function),
      }),
    )
    const options = showSpy.mock.calls[0][4]
    options?.onClick?.()
    expect(openPermissionSettings).toHaveBeenCalledTimes(1)
  })

  it('其它失败提示重试，不加图', async () => {
    captureInteractive.mockResolvedValue({ success: false, errorCode: 'unknown' })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(toast.error).toHaveBeenCalledWith(zhCN.ai.screenshotFailed)
  })

  it('抓屏调用抛错也只提示重试，不加图', async () => {
    captureInteractive.mockRejectedValue(new Error('ipc down'))
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(toast.error).toHaveBeenCalledWith(zhCN.ai.screenshotFailed)
  })

  it('主进程返回 busy 时静默忽略，不弹失败提示也不加图', async () => {
    captureInteractive.mockResolvedValue({ success: false, errorCode: 'busy' })
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(added).toHaveLength(0)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('上一次抓屏未结束时再次触发直接忽略，不并发调用主进程', async () => {
    let resolveFirst!: (value: { success: boolean; cancelled?: boolean }) => void
    captureInteractive.mockImplementation(
      () => new Promise((resolve) => { resolveFirst = resolve }),
    )
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    const first = captureScreenshot()
    const second = captureScreenshot()
    await second
    expect(captureInteractive).toHaveBeenCalledTimes(1)
    resolveFirst({ success: false, cancelled: true })
    await first
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('活跃状态下按下配置的截图快捷键立即触发抓屏，非活跃状态不触发', async () => {
    captureInteractive.mockResolvedValue({ success: false, cancelled: true })
    let active = true
    mountCapture(() => {}, {
      isActive: () => active,
      getShortcut: () => 'CmdOrCtrl+Shift+X',
    })

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', metaKey: true, shiftKey: true, bubbles: true }))
    await Promise.resolve()
    expect(captureInteractive).toHaveBeenCalledTimes(1)

    active = false
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', metaKey: true, shiftKey: true, bubbles: true }))
    await Promise.resolve()
    expect(captureInteractive).toHaveBeenCalledTimes(1)
  })

  it('没有抓屏接口时静默返回', async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    const added: ScreenshotCapturedImage[] = []
    const { captureScreenshot } = mountCapture((image) => {
      added.push(image)
    })
    await captureScreenshot()
    expect(captureInteractive).not.toHaveBeenCalled()
    expect(added).toHaveLength(0)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('传 hideMainWindow 时透传给主进程（对应微信式「隐藏窗口截图」）', async () => {
    captureInteractive.mockResolvedValue({ success: false, cancelled: true })
    const { captureScreenshot } = mountCapture(() => {})
    await captureScreenshot({ hideMainWindow: true })
    expect(captureInteractive).toHaveBeenCalledWith({ hideMainWindow: true })
  })

  it('收到全局快捷键截图推送时自动投给活跃输入框；无活跃输入框时先通过兜底唤醒器展开再投图', async () => {
    let globalCb: ((payload: { dataUrl: string; width: number; height: number }) => void) | null = null
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      screenshot: {
        captureInteractive,
        onGlobalCaptured: (cb: (payload: { dataUrl: string; width: number; height: number }) => void) => {
          globalCb = cb
          return () => { globalCb = null }
        },
        onGlobalError: () => () => {},
      },
    }

    let active = false
    const added: ScreenshotCapturedImage[] = []
    mountCapture((img) => { added.push(img) }, { isActive: () => active })

    const disposeFallback = registerGlobalScreenshotFallback(() => {
      active = true
    })
    try {
      expect(globalCb).not.toBeNull()
      globalCb!({ dataUrl: 'data:image/png;base64,GLOBAL', width: 640, height: 480 })
      await new Promise((r) => setTimeout(r, 0))
      expect(active).toBe(true)
      expect(added).toHaveLength(1)
      expect(added[0].dataUrl).toBe('data:image/png;base64,GLOBAL')
      expect(added[0].width).toBe(640)
    } finally {
      disposeFallback()
    }
  })
})
