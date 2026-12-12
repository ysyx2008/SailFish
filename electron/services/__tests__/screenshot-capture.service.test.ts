import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeImage } from 'electron'
import {
  ScreenshotCaptureService,
  type MainWindowLike,
  type OverlayWindowLike,
  type ScreenshotCaptureDeps,
  type ScreenshotDisplay,
  type ScreenshotSource,
} from '../screenshot-capture.service'

interface FakeNativeImageOptions {
  width: number
  height: number
  empty?: boolean
  jpegBytes?: Buffer | null
  pngBytes?: Buffer
}

function createFakeNativeImage(opts: FakeNativeImageOptions): NativeImage & {
  cropCalls: Electron.Rectangle[]
} {
  const cropCalls: Electron.Rectangle[] = []
  const img = {
    cropCalls,
    isEmpty: () => opts.empty === true,
    getSize: () => ({ width: opts.width, height: opts.height }),
    toJPEG: vi.fn(() => opts.jpegBytes ?? Buffer.from('FAKE_JPEG')),
    toPNG: vi.fn(() => opts.pngBytes ?? Buffer.from('FAKE_PNG')),
    crop: vi.fn((rect: Electron.Rectangle) => {
      cropCalls.push(rect)
      return createFakeNativeImage({
        width: rect.width,
        height: rect.height,
        pngBytes: Buffer.from(`CROPPED:${rect.x},${rect.y},${rect.width}x${rect.height}`),
      })
    }),
  }
  return img as unknown as NativeImage & { cropCalls: Electron.Rectangle[] }
}

interface FakeOverlayWindow extends OverlayWindowLike {
  emitWindow: (event: string, ...args: unknown[]) => void
  emitWebContents: (event: string, ...args: unknown[]) => void
  showMock: ReturnType<typeof vi.fn>
  hideMock: ReturnType<typeof vi.fn>
  focusMock: ReturnType<typeof vi.fn>
  closeMock: ReturnType<typeof vi.fn>
  setBoundsMock: ReturnType<typeof vi.fn>
  sendMock: ReturnType<typeof vi.fn>
  loadURLMock: ReturnType<typeof vi.fn>
  loadFileMock: ReturnType<typeof vi.fn>
}

function createFakeOverlayWindow(loadReject?: Error): FakeOverlayWindow {
  let destroyed = false
  const winListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const emit = (map: Map<string, Array<(...args: unknown[]) => void>>, event: string, args: unknown[]) => {
    const list = map.get(event) ?? []
    for (const fn of [...list]) fn(...args)
  }

  const sendMock = vi.fn()
  const webContents = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = wcListeners.get(event) ?? []
      list.push(listener)
      wcListeners.set(event, list)
    },
    send: sendMock,
    focus: vi.fn(),
  }

  const showMock = vi.fn()
  const hideMock = vi.fn()
  const focusMock = vi.fn()
  const setBoundsMock = vi.fn()
  const loadURLMock = vi.fn(() => (loadReject ? Promise.reject(loadReject) : Promise.resolve()))
  const loadFileMock = vi.fn(() => (loadReject ? Promise.reject(loadReject) : Promise.resolve()))
  const closeMock = vi.fn(() => {
    if (destroyed) return
    destroyed = true
    emit(winListeners, 'closed', [])
  })

  return {
    webContents,
    isDestroyed: () => destroyed,
    show: showMock,
    hide: hideMock,
    focus: focusMock,
    close: closeMock,
    setBounds: setBoundsMock,
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    once: (event, listener) => {
      const wrapped = (...args: unknown[]) => {
        const list = winListeners.get(event) ?? []
        winListeners.set(event, list.filter((fn) => fn !== wrapped))
        listener(...args)
      }
      const list = winListeners.get(event) ?? []
      list.push(wrapped)
      winListeners.set(event, list)
    },
    on: (event, listener) => {
      const list = winListeners.get(event) ?? []
      list.push(listener)
      winListeners.set(event, list)
    },
    loadURL: loadURLMock,
    loadFile: loadFileMock,
    emitWindow: (event, ...args) => emit(winListeners, event, args),
    emitWebContents: (event, ...args) => emit(wcListeners, event, args),
    showMock,
    hideMock,
    focusMock,
    closeMock,
    setBoundsMock,
    sendMock,
    loadURLMock,
    loadFileMock,
  }
}

interface FakeMainWindow extends MainWindowLike {
  hideMock: ReturnType<typeof vi.fn>
  showMock: ReturnType<typeof vi.fn>
  focusMock: ReturnType<typeof vi.fn>
  webContentsFocusMock: ReturnType<typeof vi.fn>
}

function createFakeMainWindow(): FakeMainWindow {
  let visible = true
  const hideMock = vi.fn(() => { visible = false })
  const showMock = vi.fn(() => { visible = true })
  const focusMock = vi.fn()
  const webContentsFocusMock = vi.fn()
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    hide: hideMock,
    show: showMock,
    focus: focusMock,
    getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
    webContents: { focus: webContentsFocusMock },
    hideMock,
    showMock,
    focusMock,
    webContentsFocusMock,
  }
}

const DISPLAY_1: ScreenshotDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  size: { width: 1440, height: 900 },
  scaleFactor: 2,
}

const DISPLAY_2: ScreenshotDisplay = {
  id: 2,
  bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
  size: { width: 1920, height: 1080 },
  scaleFactor: 1,
}

function createHarness(overrides: Partial<ScreenshotCaptureDeps> = {}, loadReject?: Error) {
  const main = createFakeMainWindow()
  const createdOverlays: FakeOverlayWindow[] = []
  const image = createFakeNativeImage({ width: 2880, height: 1800 })
  const getSources = vi.fn(async (): Promise<ScreenshotSource[]> => [
    { display_id: '1', thumbnail: image },
  ])
  const getMediaAccessStatus = vi.fn(() => 'granted')
  const compositeAnnotationPng = vi.fn(async (base: Buffer, ann: Buffer) => Buffer.concat([base, Buffer.from('+'), ann]))

  const createOverlayWindow = vi.fn(() => {
    const win = createFakeOverlayWindow(loadReject)
    createdOverlays.push(win)
    return win
  })

  const deps: ScreenshotCaptureDeps = {
    platform: 'darwin',
    getMainWindow: () => main,
    getLocale: () => 'zh-CN',
    getMediaAccessStatus,
    getDisplayMatching: () => DISPLAY_1,
    getCursorDisplay: () => DISPLAY_1,
    getAllDisplays: () => [DISPLAY_1],
    getSources,
    createOverlayWindow,
    compositeAnnotationPng,
    getDevServerUrl: () => undefined,
    getProdHtmlPath: () => '/app/dist/screenshot-overlay.html',
    menuSettleMs: 0,
    hideSettleMs: 0,
    overlayShowFallbackMs: 50,
    overlayBootTimeoutMs: 200,
    ...overrides,
  }

  return {
    service: new ScreenshotCaptureService(deps),
    main,
    get overlay() { return createdOverlays[0] },
    createdOverlays,
    image,
    getSources,
    getMediaAccessStatus,
    compositeAnnotationPng,
    deps,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve()
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ScreenshotCaptureService', () => {
  it('macOS 屏幕录制权限返回 denied 时首次做一次 1x1 探测触发系统授权注册，后续重复调用不再重复探测且直接返回 permission', async () => {
    const getSources = vi.fn(async (): Promise<ScreenshotSource[]> => [])
    const h = createHarness({
      platform: 'darwin',
      getMediaAccessStatus: vi.fn(() => 'denied'),
      getSources,
    })
    const first = await h.service.captureInteractive()
    expect(first).toEqual({ success: false, errorCode: 'permission' })
    expect(getSources).toHaveBeenCalledTimes(1)
    expect(getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
      fetchWindowIcons: false,
    })
    expect(h.main.hideMock).not.toHaveBeenCalled()
    expect(h.main.focusMock).not.toHaveBeenCalled()

    const second = await h.service.captureInteractive()
    expect(second).toEqual({ success: false, errorCode: 'permission' })
    expect(getSources).toHaveBeenCalledTimes(1)
  })

  it('openScreenPermissionSettings 转发系统设置跳转并兜底异常', async () => {
    const openSettings = vi.fn(async () => true)
    const h = createHarness({
      platform: 'darwin',
      openScreenPermissionSettings: openSettings,
    })
    expect(await h.service.openScreenPermissionSettings()).toBe(true)
    expect(openSettings).toHaveBeenCalledTimes(1)

    const hThrow = createHarness({
      platform: 'darwin',
      openScreenPermissionSettings: async () => {
        throw new Error('open failed')
      },
    })
    expect(await hThrow.service.openScreenPermissionSettings()).toBe(false)
  })

  it('macOS 权限未决定（not-determined）时先做 1x1 探测注册系统列表，未授权则返回 permission 且不隐藏主窗口', async () => {
    const getSources = vi.fn(async (): Promise<ScreenshotSource[]> => [])
    const h = createHarness({
      platform: 'darwin',
      getMediaAccessStatus: vi.fn(() => 'not-determined'),
      getSources,
    })
    const res = await h.service.captureInteractive()
    expect(res).toEqual({ success: false, errorCode: 'permission' })
    expect(getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
      fetchWindowIcons: false,
    })
    expect(h.main.hideMock).not.toHaveBeenCalled()
    expect(h.main.focusMock).not.toHaveBeenCalled()
  })

  it('正常框选确认：默认不隐藏主窗口（可截软件本身），JPEG 预览带 locale/真实宽高，overlayReady 后显示，裁剪出 PNG 并回焦主窗口', async () => {
    const h = createHarness({ getLocale: () => 'en-US' })
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    expect(h.main.hideMock).not.toHaveBeenCalled()
    expect(h.overlay.showMock).not.toHaveBeenCalled()

    // 伪造发送方拿不到冻结帧、也不能触发 ready
    const fakeSender = {}
    expect(h.service.getPendingFrameForSender(fakeSender)).toBeNull()
    h.service.handleOverlayReadyFromSender(fakeSender)
    expect(h.overlay.showMock).not.toHaveBeenCalled()

    const frame = h.service.getPendingFrameForSender(h.overlay.webContents)
    expect(frame).toEqual({
      displayId: 1,
      dataUrl: `data:image/jpeg;base64,${Buffer.from('FAKE_JPEG').toString('base64')}`,
      dipWidth: 1440,
      dipHeight: 900,
      imageWidth: 2880,
      imageHeight: 1800,
      scaleFactor: 2,
      locale: 'en-US',
      isPrimaryTarget: true,
      windowRects: [],
      initialCursorPoint: null,
    })

    h.service.handleOverlayReadyFromSender(h.overlay.webContents)
    expect(h.overlay.showMock).toHaveBeenCalledTimes(1)
    expect(h.overlay.focusMock).toHaveBeenCalledTimes(1)

    h.service.handleSubmitResultFromSender(h.overlay.webContents, {
      cancelled: false,
      rect: { x: 100, y: 50, width: 400, height: 300 },
    })
    const res = await promise

    expect(res.success).toBe(true)
    expect(res.width).toBe(800)
    expect(res.height).toBe(600)
    expect(h.image.cropCalls).toEqual([{ x: 200, y: 100, width: 800, height: 600 }])
    expect(res.dataUrl).toBe(
      `data:image/png;base64,${Buffer.from('CROPPED:200,100,800x600').toString('base64')}`,
    )
    expect(h.compositeAnnotationPng).not.toHaveBeenCalled()
    expect(h.overlay.closeMock).toHaveBeenCalledTimes(1)
    // 默认未隐藏主窗口时，不触发多余的 main.show()，只交回焦点
    expect(h.main.showMock).not.toHaveBeenCalled()
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('微信式窗口识别：并行采集可见窗口按显示器投影下发首帧，并带入光标初始坐标；慢平台超时后不阻塞首帧且异步补发', async () => {
    const primary: ScreenshotDisplay = {
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      size: { width: 1440, height: 900 },
      scaleFactor: 2,
    }
    const secondary: ScreenshotDisplay = {
      id: 2,
      bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
      size: { width: 1920, height: 1080 },
      scaleFactor: 1,
    }
    const primaryImg = createFakeNativeImage({ width: 2880, height: 1800 })
    const secondaryImg = createFakeNativeImage({ width: 1920, height: 1080 })

    // 1) 快速就绪（如 macOS）：首帧直接携带投影后的各屏窗口列表 + 光标所在屏初始坐标
    const hFast = createHarness({
      getAllDisplays: () => [primary, secondary],
      getDisplayMatching: () => primary,
      getCursorDisplay: () => secondary,
      getCursorScreenPoint: () => ({ x: 1800, y: 300 }),
      getSources: vi.fn(async () => [
        { display_id: '1', thumbnail: primaryImg },
        { display_id: '2', thumbnail: secondaryImg },
      ]),
      detectVisibleWindows: vi.fn(async () => [
        { x: 1600, y: 100, width: 800, height: 600, owner: 'WeChat' },
        { x: 100, y: 80, width: 900, height: 700, owner: 'SailFish' },
      ]),
      windowDetectWaitBudgetMs: 100,
    })

    const pFast = hFast.service.captureInteractive()
    await flushMicrotasks()

    expect(hFast.createdOverlays).toHaveLength(2)
    const primaryFrame = hFast.service.getPendingFrameForSender(hFast.createdOverlays[0].webContents)
    const secondaryFrame = hFast.service.getPendingFrameForSender(hFast.createdOverlays[1].webContents)
    expect(primaryFrame?.windowRects).toEqual([{ x: 100, y: 80, width: 900, height: 700, owner: 'SailFish' }])
    expect(primaryFrame?.initialCursorPoint).toBeNull()
    expect(secondaryFrame?.windowRects).toEqual([{ x: 160, y: 100, width: 800, height: 600, owner: 'WeChat' }])
    expect(secondaryFrame?.initialCursorPoint).toEqual({ x: 360, y: 300 })

    hFast.service.handleSubmitResultFromSender(hFast.createdOverlays[1].webContents, {
      cancelled: true,
      rect: null,
    })
    expect(await pFast).toEqual({ success: false, cancelled: true })

    // 2) 慢返回（如 Windows 冷启动）：超过等待预算后立刻打开框选页，检测完成后异步推送给框选页
    let resolveLate!: (list: Array<{ x: number; y: number; width: number; height: number }>) => void
    const latePromise = new Promise<Array<{ x: number; y: number; width: number; height: number }>>((r) => {
      resolveLate = r
    })
    const hSlow = createHarness({
      detectVisibleWindows: vi.fn(() => latePromise),
      windowDetectWaitBudgetMs: 0,
    })

    const pSlow = hSlow.service.captureInteractive()
    await flushMicrotasks()

    expect(hSlow.service.getPendingFrameForSender(hSlow.overlay.webContents)?.windowRects).toEqual([])
    expect(hSlow.overlay.sendMock).not.toHaveBeenCalledWith('screenshot:windowRectsUpdated', expect.anything())

    resolveLate([{ x: 200, y: 120, width: 700, height: 500 }])
    await flushMicrotasks()

    expect(hSlow.overlay.sendMock).toHaveBeenCalledWith('screenshot:windowRectsUpdated', [
      { x: 200, y: 120, width: 700, height: 500 },
    ])
    expect(hSlow.service.getPendingFrameForSender(hSlow.overlay.webContents)?.windowRects).toEqual([
      { x: 200, y: 120, width: 700, height: 500 },
    ])

    hSlow.service.handleSubmitResultFromSender(hSlow.overlay.webContents, { cancelled: true, rect: null })
    expect(await pSlow).toEqual({ success: false, cancelled: true })
  })

  it('带标注透明 PNG 时无损叠加合成，合成异常时自动回退原裁剪图', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    const annDataUrl = `data:image/png;base64,${Buffer.from('ANN_LAYER').toString('base64')}`
    h.service.handleSubmitResultFromSender(h.overlay.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      annotationPngDataUrl: annDataUrl,
    })
    const res = await promise
    expect(res.success).toBe(true)
    expect(h.compositeAnnotationPng).toHaveBeenCalledTimes(1)
    expect(res.dataUrl).toBe(
      `data:image/png;base64,${Buffer.from('CROPPED:0,0,200x200+ANN_LAYER').toString('base64')}`,
    )

    // 合成器抛错时回退无损原裁剪图，不阻塞截屏
    const hFallback = createHarness({
      compositeAnnotationPng: vi.fn(async () => { throw new Error('sharp unavailable') }),
    })
    const p2 = hFallback.service.captureInteractive()
    await flushMicrotasks()
    hFallback.service.handleSubmitResultFromSender(hFallback.overlay.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      annotationPngDataUrl: annDataUrl,
    })
    const r2 = await p2
    expect(r2.success).toBe(true)
    expect(r2.dataUrl).toBe(
      `data:image/png;base64,${Buffer.from('CROPPED:0,0,200x200').toString('base64')}`,
    )
  })

  it('多显示器全覆盖：每块屏各开一个框选窗口、活动互斥、在副屏截完关闭全部窗口', async () => {
    const img1 = createFakeNativeImage({ width: 2880, height: 1800 })
    const img2 = createFakeNativeImage({ width: 1920, height: 1080 })
    const h = createHarness({
      getAllDisplays: () => [DISPLAY_1, DISPLAY_2],
      getCursorDisplay: () => DISPLAY_2,
      getSources: vi.fn(async (): Promise<ScreenshotSource[]> => [
        { display_id: '1', thumbnail: img1 },
        { display_id: '2', thumbnail: img2 },
      ]),
    })
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    expect(h.createdOverlays).toHaveLength(2)
    const [ov1, ov2] = h.createdOverlays

    // 屏 1 为非焦点屏，屏 2（光标所在屏）为焦点屏
    const f1 = h.service.getPendingFrameForSender(ov1.webContents)
    const f2 = h.service.getPendingFrameForSender(ov2.webContents)
    expect(f1?.displayId).toBe(1)
    expect(f1?.isPrimaryTarget).toBe(false)
    expect(f2?.displayId).toBe(2)
    expect(f2?.isPrimaryTarget).toBe(true)

    h.service.handleOverlayReadyFromSender(ov1.webContents)
    h.service.handleOverlayReadyFromSender(ov2.webContents)
    expect(ov1.focusMock).not.toHaveBeenCalled()
    expect(ov2.focusMock).toHaveBeenCalledTimes(1)

    // 在副屏（屏 2）开始框选：主进程广播通知屏 1 清空旧选区
    h.service.handleOverlayActivateFromSender(ov2.webContents)
    expect(ov1.sendMock).toHaveBeenCalledWith('screenshot:deactivate')
    expect(ov2.sendMock).not.toHaveBeenCalled()

    // 在副屏确认：裁剪 img2，两个窗口都关闭并恢复主窗口
    h.service.handleSubmitResultFromSender(ov2.webContents, {
      cancelled: false,
      rect: { x: 10, y: 20, width: 300, height: 200 },
    })
    const res = await promise
    expect(res.success).toBe(true)
    expect(img2.cropCalls).toEqual([{ x: 10, y: 20, width: 300, height: 200 }])
    expect(img1.cropCalls).toEqual([])
    expect(ov1.closeMock).toHaveBeenCalledTimes(1)
    expect(ov2.closeMock).toHaveBeenCalledTimes(1)
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('多屏下仅一块屏加载失败不连累另一块正常屏', async () => {
    const img1 = createFakeNativeImage({ width: 2880, height: 1800 })
    const img2 = createFakeNativeImage({ width: 1920, height: 1080 })
    const h = createHarness({
      getAllDisplays: () => [DISPLAY_1, DISPLAY_2],
      getSources: vi.fn(async (): Promise<ScreenshotSource[]> => [
        { display_id: '1', thumbnail: img1 },
        { display_id: '2', thumbnail: img2 },
      ]),
    })
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    const [ov1, ov2] = h.createdOverlays
    ov1.emitWebContents('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', '', true)
    // 屏 2 仍然健康，不提前回焦主窗口
    expect(h.main.focusMock).not.toHaveBeenCalled()

    h.service.handleSubmitResultFromSender(ov2.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 100, height: 100 },
    })
    const res = await promise
    expect(res.success).toBe(true)
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('窗口实际视口尺寸与显示器名义 DIP 不一致时，按 viewportSize 精确裁剪', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.service.handleSubmitResultFromSender(h.overlay.webContents, {
      cancelled: false,
      rect: { x: 0, y: 430, width: 720, height: 430 },
      viewportSize: { width: 1440, height: 860 },
    })
    const res = await promise
    expect(res.success).toBe(true)
    expect(h.image.cropCalls).toEqual([{ x: 0, y: 900, width: 1440, height: 900 }])
  })

  it('未产生选区（rect=null）直接确认返回整屏截图', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.service.handleSubmitResultFromSender(h.overlay.webContents, {
      cancelled: false,
      rect: null,
    })
    const res = await promise
    expect(res.success).toBe(true)
    expect(res.width).toBe(2880)
    expect(res.height).toBe(1800)
  })

  it('取消或框选页异常关闭都安静收尾并回焦主窗口', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.overlay.emitWindow('closed')
    const res = await promise
    expect(res).toEqual({ success: false, cancelled: true })
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('并发调用返回 busy，不干扰进行中的截图', async () => {
    const h = createHarness()
    const first = h.service.captureInteractive()
    await flushMicrotasks()

    const second = await h.service.captureInteractive()
    expect(second).toEqual({ success: false, errorCode: 'busy' })

    h.service.handleSubmitResultFromSender(h.overlay.webContents, { cancelled: true, rect: null })
    expect(await first).toEqual({ success: false, cancelled: true })
  })

  it('多屏下所有 source 的 display_id 都不匹配时返回 no-source，不张冠李戴', async () => {
    const h = createHarness({
      getAllDisplays: () => [DISPLAY_1, DISPLAY_2],
      getSources: vi.fn(async (): Promise<ScreenshotSource[]> => [
        { display_id: '999', thumbnail: createFakeNativeImage({ width: 1920, height: 1080 }) },
        { display_id: '888', thumbnail: createFakeNativeImage({ width: 1920, height: 1080 }) },
      ]),
    })
    const res = await h.service.captureInteractive()
    expect(res).toEqual({ success: false, errorCode: 'no-source' })
    expect(h.main.hideMock).not.toHaveBeenCalled()
  })

  it('框选页加载失败（did-fail-load）时立刻回焦主窗口并返回 unknown，不死锁', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.overlay.emitWebContents('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', '', false)
    h.overlay.emitWebContents('did-fail-load', {}, -3, 'ERR_ABORTED', '', true)
    expect(h.main.focusMock).not.toHaveBeenCalled()

    h.overlay.emitWebContents('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', '', true)
    const res = await promise
    expect(res).toEqual({ success: false, errorCode: 'unknown', error: 'ERR_FILE_NOT_FOUND' })
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('框选页 loadFile 抛错时立刻回焦主窗口并返回 unknown', async () => {
    const h = createHarness({}, new Error('missing html'))
    const res = await h.service.captureInteractive()
    expect(res).toEqual({ success: false, errorCode: 'unknown', error: 'missing html' })
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('框选页渲染进程崩溃（render-process-gone）时立刻回焦主窗口', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.overlay.emitWebContents('render-process-gone', {}, { reason: 'crashed' })
    const res = await promise
    expect(res).toEqual({ success: false, errorCode: 'unknown', error: 'overlay process gone' })
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('框选页迟迟不就绪时触发启动超时兜底，自动回焦主窗口避免假死', async () => {
    vi.useFakeTimers()
    const h = createHarness({ overlayBootTimeoutMs: 500 })
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(500)
    const res = await promise
    expect(res).toEqual({ success: false, errorCode: 'unknown', error: 'overlay load timeout' })
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('ready-to-show 后若渲染层未及时发 overlayReady，兜底超时后仍显示窗口', async () => {
    vi.useFakeTimers()
    const h = createHarness({ overlayShowFallbackMs: 100, overlayBootTimeoutMs: 1000 })
    const promise = h.service.captureInteractive()
    await flushMicrotasks()

    h.overlay.emitWindow('ready-to-show')
    expect(h.overlay.showMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    expect(h.overlay.showMock).toHaveBeenCalledTimes(1)

    h.service.handleSubmitResultFromSender(h.overlay.webContents, { cancelled: true, rect: null })
    expect(await promise).toEqual({ success: false, cancelled: true })
  })

  it('hideMainWindow=true（隐藏窗口截图）：先隐藏主窗口再抓屏，结束后自动恢复显示', async () => {
    const h = createHarness()
    const promise = h.service.captureInteractive({ hideMainWindow: true })
    await flushMicrotasks()

    expect(h.main.hideMock).toHaveBeenCalledTimes(1)
    expect(h.service.getPendingFrameForSender(h.overlay.webContents)?.displayId).toBe(1)

    h.service.handleSubmitResultFromSender(h.overlay.webContents, { cancelled: true, rect: null })
    expect(await promise).toEqual({ success: false, cancelled: true })
    expect(h.main.showMock).toHaveBeenCalledTimes(1)
    expect(h.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('全局快捷键注册、热更新、录制期暂挂恢复与退出注销', () => {
    const registered = new Map<string, () => void>()
    const register = vi.fn((accel: string, cb: () => void) => {
      registered.set(accel, cb)
      return true
    })
    const unregister = vi.fn((accel: string) => {
      registered.delete(accel)
    })

    const h = createHarness({ globalShortcut: { register, unregister } })
    expect(h.service.updateGlobalShortcut('CmdOrCtrl+Shift+X')).toBe(true)
    expect(registered.has('CmdOrCtrl+Shift+X')).toBe(true)

    // 热更新为新快捷键：自动注销旧键、注册新键
    expect(h.service.updateGlobalShortcut('Alt+A')).toBe(true)
    expect(unregister).toHaveBeenCalledWith('CmdOrCtrl+Shift+X')
    expect(registered.has('Alt+A')).toBe(true)

    // 快捷键录制期间暂挂，录完自动恢复注册
    h.service.setGlobalShortcutSuspended(true)
    expect(registered.size).toBe(0)
    h.service.setGlobalShortcutSuspended(false)
    expect(registered.has('Alt+A')).toBe(true)

    // 退出清理彻底注销
    h.service.unregisterGlobalShortcut()
    expect(registered.size).toBe(0)
  })

  it('后台按全局快捷键：取消时先 hideApp 再关闭框选页绝不弹出旗鱼，确认时自动唤起主窗口并回调结果', async () => {
    const onGlobalCaptureResult = vi.fn()
    const order: string[] = []
    const focusApp = vi.fn(() => { order.push('focusApp') })
    const hideApp = vi.fn(() => { order.push('hideApp') })
    const restoreMock = vi.fn()
    const hideMock = vi.fn()
    const showMock = vi.fn()
    const focusMock = vi.fn()
    let visible = false
    let minimized = true

    const h = createHarness({
      focusApp,
      hideApp,
      onGlobalCaptureResult,
      getMainWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => visible,
        isFocused: () => false,
        isMinimized: () => minimized,
        restore: () => {
          minimized = false
          visible = true
          restoreMock()
        },
        hide: () => {
          visible = false
          hideMock()
        },
        show: () => {
          visible = true
          showMock()
        },
        focus: () => { focusMock() },
        getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
      }),
    })

    // 1) 后台触发后按 Esc 取消：先 hideApp() 再 close() 框选页，不 restore/show/focusApp/focus
    expect(h.service.isCapturing()).toBe(false)
    const cancelPromise = h.service.triggerGlobalCapture()
    expect(h.service.isCapturing()).toBe(true)
    await flushMicrotasks()
    const origClose = h.overlay.close
    h.overlay.close = () => {
      order.push('overlay.close')
      origClose()
    }
    // 模拟系统因激活 overlay 意外将原本隐藏的主窗口置为可见
    visible = true
    h.service.handleSubmitResultFromSender(h.overlay.webContents, { cancelled: true, rect: null })
    const cancelRes = await cancelPromise
    expect(h.service.isCapturing()).toBe(false)
    expect(cancelRes).toEqual({ success: false, cancelled: true })
    expect(order).toEqual(['hideApp', 'overlay.close'])
    expect(hideMock).toHaveBeenCalledTimes(1)
    expect(restoreMock).not.toHaveBeenCalled()
    expect(showMock).not.toHaveBeenCalled()
    expect(focusApp).not.toHaveBeenCalled()
    expect(focusMock).not.toHaveBeenCalled()

    // 2) 后台触发并确认截图：不调用 hideApp，自动 restore + focusApp + focus 唤起旗鱼并推图
    visible = false
    minimized = true
    hideApp.mockClear()
    const confirmPromise = h.service.triggerGlobalCapture()
    await flushMicrotasks()
    const latestOverlay = h.createdOverlays[h.createdOverlays.length - 1]
    h.service.handleSubmitResultFromSender(latestOverlay.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 200, height: 100 },
    })
    const confirmRes = await confirmPromise
    expect(confirmRes.success).toBe(true)
    expect(hideApp).not.toHaveBeenCalled()
    expect(restoreMock).toHaveBeenCalledTimes(1)
    expect(focusApp).toHaveBeenCalledTimes(1)
    expect(focusMock).toHaveBeenCalledTimes(1)
    expect(onGlobalCaptureResult).toHaveBeenCalledWith(expect.objectContaining({ success: true }))

    // 3) 前台已聚焦旗鱼时按全局快捷键再取消：绝不误调用 hideApp，保持旗鱼在前台
    const hideAppFront = vi.fn()
    const hFront = createHarness({ hideApp: hideAppFront })
    const pFront = hFront.service.triggerGlobalCapture()
    await flushMicrotasks()
    hFront.service.handleSubmitResultFromSender(hFront.overlay.webContents, { cancelled: true, rect: null })
    expect(await pFront).toEqual({ success: false, cancelled: true })
    expect(hideAppFront).not.toHaveBeenCalled()
    expect(hFront.main.focusMock).toHaveBeenCalledTimes(1)
  })

  it('截图确认后将成品 PNG（含标注合成）写入系统剪贴板；取消不改动剪贴板，剪贴板异常不阻断截图返回', async () => {
    const writeClipboardImage = vi.fn()
    const h = createHarness({ writeClipboardImage })

    // 1) 取消不写剪贴板
    const pCancel = h.service.captureInteractive()
    await flushMicrotasks()
    h.service.handleSubmitResultFromSender(h.overlay.webContents, { cancelled: true, rect: null })
    expect(await pCancel).toEqual({ success: false, cancelled: true })
    expect(writeClipboardImage).not.toHaveBeenCalled()

    // 2) 确认（带标注）写入的是叠加标注后的最终 PNG
    const annDataUrl = `data:image/png;base64,${Buffer.from('ANN').toString('base64')}`
    const pConfirm = h.service.captureInteractive()
    await flushMicrotasks()
    const overlay2 = h.createdOverlays[h.createdOverlays.length - 1]
    h.service.handleSubmitResultFromSender(overlay2.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      annotationPngDataUrl: annDataUrl,
    })
    const resConfirm = await pConfirm
    expect(resConfirm.success).toBe(true)
    expect(writeClipboardImage).toHaveBeenCalledTimes(1)
    expect(writeClipboardImage).toHaveBeenCalledWith(Buffer.from('CROPPED:0,0,200x200+ANN'))

    // 3) 剪贴板写入抛错/异步拒绝时不影响截图成功返回
    const hErr = createHarness({
      writeClipboardImage: vi.fn(async () => {
        throw new Error('clipboard locked')
      }),
    })
    const pErr = hErr.service.captureInteractive()
    await flushMicrotasks()
    hErr.service.handleSubmitResultFromSender(hErr.overlay.webContents, {
      cancelled: false,
      rect: { x: 0, y: 0, width: 50, height: 50 },
    })
    const resErr = await pErr
    expect(resErr.success).toBe(true)
  })
})
