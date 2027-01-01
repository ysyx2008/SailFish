import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const electronMock = vi.hoisted(() => {
  const instances: FakeWin[] = []
  let activeDisplay: { id: number; bounds: { x: number; y: number; width: number; height: number }; workArea: { x: number; y: number; width: number; height: number } } = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  }
  let allDisplays: Array<typeof activeDisplay> | null = null
  const screenListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  class FakeWin {
    bounds: { x: number; y: number; width: number; height: number }
    destroyed = false
    visible = false
    executeJavaScript = vi.fn().mockResolvedValue(undefined)
    setContentProtection = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    opacity = 1
    setOpacity = vi.fn((v: number) => { this.opacity = v })
    getOpacity = vi.fn(() => this.opacity)
    setFocusable = vi.fn()
    focus = vi.fn()
    moveTop = vi.fn()
    show = vi.fn(() => { this.visible = true })
    showInactive = vi.fn(() => { this.visible = true })
    hide = vi.fn(() => { this.visible = false })
    destroy = vi.fn(() => { this.destroyed = true; this.visible = false })
    isDestroyed = vi.fn(() => this.destroyed)
    isVisible = vi.fn(() => this.visible)
    getBounds = vi.fn(() => ({ ...this.bounds }))
    getPosition = vi.fn(() => [this.bounds.x, this.bounds.y])
    setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => { this.bounds = { ...b } })
    setPosition = vi.fn((x: number, y: number) => { this.bounds.x = x; this.bounds.y = y })
    on = vi.fn()
    loadURL = vi.fn().mockResolvedValue(undefined)
    webContents = {
      executeJavaScript: this.executeJavaScript,
      on: vi.fn(),
    }
    initOpts: Record<string, unknown>
    constructor(opts: { x: number; y: number; width: number; height: number; [k: string]: unknown }) {
      this.initOpts = { ...opts }
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      instances.push(this)
    }
  }
  return {
    FakeWin,
    instances,
    setActiveDisplay(d: typeof activeDisplay) {
      activeDisplay = d
      allDisplays = null
    },
    setAllDisplays(list: Array<typeof activeDisplay> | null) {
      allDisplays = list
      if (list && list.length > 0) {
        activeDisplay = list[0]
      }
    },
    emitScreenEvent(event: string, ...args: unknown[]) {
      const set = screenListeners.get(event)
      if (!set) return
      for (const fn of Array.from(set)) {
        fn(...args)
      }
    },
    getActiveDisplay() {
      return activeDisplay
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
    },
    screen: {
      getAllDisplays: vi.fn(() => (allDisplays ? [...allDisplays] : [activeDisplay])),
      getPrimaryDisplay: vi.fn(() => (allDisplays && allDisplays.length > 0 ? allDisplays[0] : activeDisplay)),
      getDisplayNearestPoint: vi.fn(() => activeDisplay),
      getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 })),
      on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        if (!screenListeners.has(event)) screenListeners.set(event, new Set())
        screenListeners.get(event)!.add(fn)
      }),
      removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        screenListeners.get(event)?.delete(fn)
      }),
    },
    app: {
      focus: vi.fn(),
    },
  }
})

vi.mock('electron', () => ({
  app: electronMock.app,
  BrowserWindow: Object.assign(electronMock.FakeWin, {
    getAllWindows: vi.fn(() => electronMock.instances),
  }),
  globalShortcut: electronMock.globalShortcut,
  screen: electronMock.screen,
}))

import {
  normalizeAnnotations,
  clampDurationMs,
  computeBannerBottomPx,
  computeBannerWindowBounds,
  computeBannerPillScreenRect,
  computeBannerAskCardScreenRect,
  isPointInRect,
  shouldBannerBeInteractive,
  parseBannerSignalFromTitle,
  parseBannerActionFromTitle,
  buildOverlayHtml,
  buildBannerHtml,
  DEFAULT_ANNOTATION_DURATION_MS,
  BANNER_WIN_WIDTH,
  BANNER_WIN_HEIGHT,
  BANNER_ASK_WIN_HEIGHT,
  BANNER_TOP_EDGE_MARGIN,
  BANNER_PILL_MAX_WIDTH,
  BANNER_PILL_HEIGHT,
  BANNER_PILL_TOP_PADDING,
  BANNER_ASK_CARD_MAX_WIDTH,
  BANNER_ASK_CARD_GAP,
  DEFAULT_OPERATING_IDENTITY_TEXT,
  DEFAULT_WAITING_IDENTITY_TEXT,
  DEFAULT_STOPPED_IDENTITY_TEXT,
  DEFAULT_FINISHED_IDENTITY_TEXT,
  resolveDisplayForBounds,
  resolveBannerDisplayAndPosition,
  computeBorderAssignments,
  computeInitialSessionCursorPoint,
  easeOutCubic,
  sampleCubicBezier,
  easeDshMove,
  stepCursorPhysics,
  evalQuadraticBezier,
  computeCursorDurationMs,
  computeCursorPressSyncMs,
  computeCursorSyncWaitMs,
  computeQuadraticControlPoint,
  computeCursorScrollOffset,
  planCursorMotion,
  offsetCursorPlanForDisplay,
  CURSOR_MIN_MOVE_DURATION_MS,
  CURSOR_MAX_MOVE_DURATION_MS,
  CURSOR_MIN_DRAG_DURATION_MS,
  CURSOR_MAX_DRAG_DURATION_MS,
  CURSOR_DRAG_HOLD_MS,
  CURSOR_DRAG_REDUCED_TETHER_MS,
  CURSOR_PRESS_DOWN_MS,
  CURSOR_PRESS_RELEASE_MS,
  CURSOR_DOUBLE_LIFT_MS,
  CURSOR_DOUBLE_SECOND_DOWN_MS,
  CURSOR_RIPPLE_DURATION_MS,
  CURSOR_AURA_BREATH_MS,
  CURSOR_IDLE_HIDE_MS,
  CURSOR_IDLE_FADE_MS,
  CURSOR_SCROLL_AVOID_OFFSET_PX,
  CURSOR_SCROLL_REVEAL_FALLBACK_MS,
  shouldAvoidNativeWindowOpacity,
  CuaOverlayService,
} from '../overlay'

async function withMockedPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T> | T): Promise<T> {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

describe('cua overlay helpers', () => {
  it('normalizes circle, rect, arrow and label annotations with origin offsets', () => {
    const items = normalizeAnnotations(
      [
        { type: 'circle', x: 100, y: 200, radius: 5, label: '点这里', color: 'blue' },
        { type: 'rect', x: 10, y: 20, width: 80, height: 40, color: 'green' },
        { type: 'arrow', from_x: 0, from_y: 0, to_x: 50, to_y: 60, label: '下一步' },
        { type: 'label', x: 30, y: 40, text: '说明文字' },
        // 非法项应被安全忽略
        { type: 'rect', x: 0, y: 0, width: -10, height: 20 },
        { type: 'label', x: 10, y: 10, text: '   ' },
        null,
      ],
      100,
      50
    )

    expect(items).toEqual([
      { type: 'circle', x: 200, y: 250, radius: 12, label: '点这里', color: 'blue' },
      { type: 'rect', x: 110, y: 70, width: 80, height: 40, label: undefined, color: 'green' },
      { type: 'arrow', from_x: 100, from_y: 50, to_x: 150, to_y: 110, label: '下一步', color: 'accent' },
      { type: 'label', x: 130, y: 90, text: '说明文字', color: 'accent' },
    ])
  })

  it('clamps annotation duration between 1s and 30s with 8s default', () => {
    expect(clampDurationMs(undefined)).toBe(DEFAULT_ANNOTATION_DURATION_MS)
    expect(clampDurationMs(200)).toBe(1_000)
    expect(clampDurationMs(99_000)).toBe(30_000)
    expect(clampDurationMs(5_500)).toBe(5_500)
  })

  it('computes banner bottom offset above system dock/taskbar using workArea', () => {
    // 底部有 84px 高的 macOS Dock -> 84 + 28 = 112px
    expect(
      computeBannerBottomPx({ y: 0, height: 1080 }, { y: 25, height: 971 })
    ).toBe(112)
    // 自动隐藏 Dock（workArea 贴底）-> 保底 48px
    expect(
      computeBannerBottomPx({ y: 0, height: 1080 }, { y: 25, height: 1055 })
    ).toBe(48)
  })

  it('computes draggable banner window bounds centered near top of workArea and clamps saved position', () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 800 }
    // 默认居中悬于 workArea 顶部下方 BANNER_TOP_EDGE_MARGIN（天然避开 macOS 顶部菜单栏）
    expect(computeBannerWindowBounds(workArea)).toEqual({
      x: Math.round((1440 - BANNER_WIN_WIDTH) / 2),
      y: 25 + BANNER_TOP_EDGE_MARGIN,
      width: BANNER_WIN_WIDTH,
      height: BANNER_WIN_HEIGHT,
    })
    // 用户拖到自定义位置时保留；超出屏幕边界时自动钳制回可见区
    expect(computeBannerWindowBounds(workArea, { x: 120, y: 200 })).toEqual({
      x: 120,
      y: 200,
      width: BANNER_WIN_WIDTH,
      height: BANNER_WIN_HEIGHT,
    })
    expect(computeBannerWindowBounds(workArea, { x: 9999, y: -50 })).toEqual({
      x: 1440 - BANNER_WIN_WIDTH,
      y: 25,
      width: BANNER_WIN_WIDTH,
      height: BANNER_WIN_HEIGHT,
    })
  })

  it('parses banner title signals reliably and ignores unrelated titles', () => {
    expect(parseBannerSignalFromTitle('__cua_sig__:drag-start:1')).toBe('drag-start')
    expect(parseBannerSignalFromTitle('__cua_sig__:drag-end:2')).toBe('drag-end')
    expect(parseBannerSignalFromTitle('__cua_sig__:stop:3')).toBe('stop')
    expect(parseBannerSignalFromTitle('__cua_sig__:hit-enter:4')).toBe('hit-enter')
    expect(parseBannerSignalFromTitle('__cua_sig__:hit-leave:5')).toBe('hit-leave')
    expect(parseBannerSignalFromTitle('__cua_sig__:unknown:6')).toBeNull()
    expect(parseBannerSignalFromTitle('SailFish')).toBeNull()
    expect(parseBannerSignalFromTitle('')).toBeNull()
  })

  it('computes interactive banner pill rect at top of window excluding lower subtitle area and side transparent padding', () => {
    const winBounds = { x: 360, y: 37, width: BANNER_WIN_WIDTH, height: BANNER_WIN_HEIGHT }
    const pillRect = computeBannerPillScreenRect(winBounds)
    expect(pillRect).toEqual({
      x: 360 + (BANNER_WIN_WIDTH - BANNER_PILL_MAX_WIDTH) / 2,
      y: 37 + BANNER_PILL_TOP_PADDING,
      width: BANNER_PILL_MAX_WIDTH,
      height: BANNER_PILL_HEIGHT,
    })
    // 字幕区（窗口下半部）和左右透明留白均不在胶囊交互区内
    expect(isPointInRect({ x: 360 + 360, y: 37 + BANNER_WIN_HEIGHT - 30 }, pillRect)).toBe(false)
    expect(isPointInRect({ x: 360 + 50, y: pillRect.y + 20 }, pillRect)).toBe(false)
    // 胶囊中心点在交互区内
    expect(isPointInRect({ x: pillRect.x + pillRect.width / 2, y: pillRect.y + 20 }, pillRect)).toBe(true)
  })

  it('forces banner pass-through during AI foreground actions while preserving user drag and idle pill interaction', () => {
    // 窗口不可见时始终穿透
    expect(
      shouldBannerBeInteractive({ visible: false, dragging: true, foregroundActionActive: false, cursorInPill: true })
    ).toBe(false)
    // AI 正在执行前台点击/滚动/拖拽瞬间，即使光标落在胶囊内也强制硬穿透
    expect(
      shouldBannerBeInteractive({ visible: true, dragging: false, foregroundActionActive: true, cursorInPill: true })
    ).toBe(false)
    // 用户正在手动拖动胶囊时保持可交互，不被中途打断
    expect(
      shouldBannerBeInteractive({ visible: true, dragging: true, foregroundActionActive: true, cursorInPill: false })
    ).toBe(true)
    // 思考/间隙期间：仅光标在胶囊本体内可交互，字幕区/留白始终穿透
    expect(
      shouldBannerBeInteractive({ visible: true, dragging: false, foregroundActionActive: false, cursorInPill: true })
    ).toBe(true)
    expect(
      shouldBannerBeInteractive({ visible: true, dragging: false, foregroundActionActive: false, cursorInPill: false })
    ).toBe(false)
  })

  it('builds compact single-line draggable banner html with title-based drag/hit/stop signals, render/fade hooks and no innerHTML', () => {
    const html = buildBannerHtml()
    expect(html).toContain('__cua_sig__:')
    expect(html).toContain('document.title')
    expect(html).toContain('drag-start')
    expect(html).toContain('drag-end')
    expect(html).toContain('hit-enter')
    expect(html).toContain('hit-leave')
    expect(html).toContain('banner-stop')
    expect(html).toContain('双击 Esc 停止')
    expect(html).toContain('id="subtitle"')
    expect(html).toContain('pointer-events: none')
    expect(html).toContain('window.__cuaBannerRender')
    expect(html).toContain('window.__cuaBannerFade')
    expect(html).toContain(`width: min(${BANNER_PILL_MAX_WIDTH}px, calc(100vw - 24px))`)
    expect(html).toContain('data-tone="cobalt"')
    expect(html).not.toContain('#banner[data-tone="red"]')
    expect(html).not.toContain('#banner[data-tone="green"]')
    expect(html).not.toContain('#banner[data-tone="accent"]')
    expect(html).not.toContain('#banner-identity[data-tone="red"]')
    expect(html).toContain('border: 1px solid rgba(191, 219, 254, 0.22);')
    expect(html).toContain('#banner-stop:hover')
    expect(html).toContain('@keyframes bannerSweep')
    expect(html).toContain('window.__cuaBannerResetEntrance')
    expect(html).toContain('id="hud-badge"')
    expect(html).toContain('id="hud-icon"')
    expect(html).toContain('id="hud-name"')
    expect(html).toContain('window.__cuaBannerSetTarget')
    expect(html).toContain('flex: 1;')
    expect(html).not.toContain('location.hash')
    expect(html).not.toContain('dblclick')
    expect(html).not.toContain('banner-sub')
    expect(html).not.toContain('innerHTML')
  })

  it('builds self-contained overlay html with render, fade, and banner tone hooks and no innerHTML', () => {
    const html = buildOverlayHtml()
    expect(html).toContain('window.__cuaOverlayRender')
    expect(html).toContain('window.__cuaOverlayFade')
    expect(html).toContain('bannerTone')
    expect(html).toContain('bannerBottomPx')
    expect(html).toContain('pointer-events: none')
    expect(html).toContain('scrollFlow')
    expect(html).toContain('scroll-chevron')
    expect(html).toContain('向下滚动')
    expect(html).toContain('向上滚动')
    expect(html).toContain('向左滚动')
    expect(html).toContain('向右滚动')
    expect(html).toContain('prefers-reduced-motion: reduce')
    expect(html).not.toContain('innerHTML')
  })

  it('normalizes circle scrollDirection and ignores invalid directions', () => {
    const items = normalizeAnnotations([
      { type: 'circle', x: 100, y: 200, radius: 38, color: 'accent', scrollDirection: 'down' },
      { type: 'circle', x: 120, y: 220, radius: 38, color: 'blue', scrollDirection: 'up' },
      { type: 'circle', x: 140, y: 240, radius: 38, color: 'accent', scrollDirection: 'left' },
      { type: 'circle', x: 160, y: 260, radius: 38, color: 'accent', scrollDirection: 'right' },
      { type: 'circle', x: 180, y: 280, radius: 38, color: 'accent', scrollDirection: 'diagonal' },
    ])
    expect(items).toEqual([
      { type: 'circle', x: 100, y: 200, radius: 38, label: undefined, color: 'accent', scrollDirection: 'down' },
      { type: 'circle', x: 120, y: 220, radius: 38, label: undefined, color: 'blue', scrollDirection: 'up' },
      { type: 'circle', x: 140, y: 240, radius: 38, label: undefined, color: 'accent', scrollDirection: 'left' },
      { type: 'circle', x: 160, y: 260, radius: 38, label: undefined, color: 'accent', scrollDirection: 'right' },
      { type: 'circle', x: 180, y: 280, radius: 38, label: undefined, color: 'accent' },
    ])
  })

  it('parses ask card title actions including encoded reply text and card height', () => {
    expect(parseBannerActionFromTitle(`__cua_sig__:ask-reply:${encodeURIComponent('已登录，继续巡检')}:12`)).toEqual({
      type: 'ask-reply',
      text: '已登录，继续巡检',
    })
    expect(parseBannerActionFromTitle(`__cua_sig__:ask-reply:${encodeURIComponent('["方案 A","方案 B"]')}:13`)).toEqual({
      type: 'ask-reply',
      text: '["方案 A","方案 B"]',
    })
    expect(parseBannerActionFromTitle('__cua_sig__:ask-open-host:14')).toEqual({ type: 'ask-open-host' })
    expect(parseBannerActionFromTitle('__cua_sig__:ask-focus:15')).toEqual({ type: 'ask-focus' })
    expect(parseBannerActionFromTitle('__cua_sig__:ask-blur:16')).toEqual({ type: 'ask-blur' })
    expect(parseBannerActionFromTitle('__cua_sig__:ask-height:210:17')).toEqual({ type: 'ask-height', height: 210 })
  })

  it('keeps top pill anchored when expanding banner window height downward for ask card', () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 800 }
    const compact = computeBannerWindowBounds(workArea, { x: 200, y: 60 }, BANNER_WIN_HEIGHT)
    const expanded = computeBannerWindowBounds(workArea, { x: 200, y: 60 }, BANNER_ASK_WIN_HEIGHT)
    expect(expanded.y).toBe(compact.y)
    expect(expanded.height).toBe(BANNER_ASK_WIN_HEIGHT)

    const pillRect = computeBannerPillScreenRect(expanded)
    const askRect = computeBannerAskCardScreenRect(expanded, 180)
    expect(askRect.width).toBe(BANNER_ASK_CARD_MAX_WIDTH)
    expect(askRect.y).toBe(pillRect.y + pillRect.height + BANNER_ASK_CARD_GAP)

    // 若用户把胶囊拖到了靠近屏幕底部，展开 ask_user 时自动向上钳制保底避免卡片掉出屏幕
    const nearBottomExpanded = computeBannerWindowBounds(workArea, { x: 200, y: 620 }, BANNER_ASK_WIN_HEIGHT)
    expect(nearBottomExpanded.y + nearBottomExpanded.height).toBeLessThanOrEqual(workArea.y + workArea.height)
  })

  it('includes ask card hooks, vertical option layout and inline reply input in banner html', () => {
    const html = buildBannerHtml()
    expect(html).toContain('id="ask-card"')
    expect(html).toContain('id="ask-input"')
    expect(html).toContain('id="ask-open-host"')
    expect(html).toContain('window.__cuaBannerAsk')
    expect(html).toContain('window.__cuaBannerAskFocusInput')
    expect(html).toContain('flex-direction: column;')
    expect(html).toContain('ask-opt-label')
    expect(html).toContain('ask-opt-text')
    expect(html).toContain('ask-opt-rec')
    expect(html).not.toContain('innerHTML')
  })
})

describe('cua virtual cursor motion planning', () => {
  it('evaluates exact cubic-bezier(0.2, 0, 0.2, 1) progress/velocity/acceleration, easeOutCubic, and quadratic bezier accurately', () => {
    expect(easeOutCubic(-0.2)).toBe(0)
    expect(easeOutCubic(0)).toBe(0)
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 5)
    expect(easeOutCubic(1)).toBe(1)
    expect(easeOutCubic(1.5)).toBe(1)

    // DSH 缓动 cubic-bezier(0.2, 0, 0.2, 1)：快速起步切入、超长柔顺收尾
    expect(easeDshMove(-0.2)).toBe(0)
    expect(easeDshMove(0)).toBe(0)
    expect(easeDshMove(1)).toBe(1)
    expect(easeDshMove(1.5)).toBe(1)
    const s05 = sampleCubicBezier(0.05)
    const s20 = sampleCubicBezier(0.2)
    const s50 = sampleCubicBezier(0.5)
    const s80 = sampleCubicBezier(0.8)
    const s95 = sampleCubicBezier(0.95)
    expect(s05.progress).toBeGreaterThan(0)
    expect(s50.progress).toBeGreaterThan(0.72)
    expect(s50.progress).toBeLessThan(0.82)
    expect(s05.progress).toBeLessThan(s20.progress)
    expect(s20.progress).toBeLessThan(s50.progress)
    expect(s50.progress).toBeLessThan(s80.progress)
    expect(s80.progress).toBeLessThan(s95.progress)
    // 一阶导数速度恒正，二阶导数前段正加速、后段负减速
    expect(s20.velocity).toBeGreaterThan(1)
    expect(s95.velocity).toBeGreaterThan(0)
    expect(s95.velocity).toBeLessThan(s20.velocity)
    expect(s05.acceleration).toBeGreaterThan(0)
    expect(s80.acceleration).toBeLessThan(0)
    // 数值微分验证一阶速度精度
    const eps = 1e-4
    const numVel = (easeDshMove(0.35 + eps) - easeDshMove(0.35 - eps)) / (2 * eps)
    expect(sampleCubicBezier(0.35).velocity).toBeCloseTo(numVel, 3)

    const p0 = { x: 0, y: 0 }
    const p1 = { x: 50, y: 100 }
    const p2 = { x: 100, y: 0 }
    expect(evalQuadraticBezier(p0, p1, p2, 0)).toEqual({ x: 0, y: 0 })
    expect(evalQuadraticBezier(p0, p1, p2, 0.5)).toEqual({ x: 50, y: 50 })
    expect(evalQuadraticBezier(p0, p1, p2, 1)).toEqual({ x: 100, y: 0 })
  })

  it('computes DSH sqrt-distance duration in [160ms, 660ms] with <0.5px instant snap', () => {
    expect(CURSOR_MIN_MOVE_DURATION_MS).toBe(160)
    expect(CURSOR_MAX_MOVE_DURATION_MS).toBe(660)
    expect(CURSOR_MIN_DRAG_DURATION_MS).toBe(160)
    expect(CURSOR_MAX_DRAG_DURATION_MS).toBe(660)
    expect(computeCursorDurationMs(0, 'move')).toBe(0)
    expect(computeCursorDurationMs(0.49, 'move')).toBe(0)
    expect(computeCursorDurationMs(1, 'move')).toBeGreaterThanOrEqual(160)
    expect(computeCursorDurationMs(320, 'move')).toBe(400)
    expect(computeCursorDurationMs(5000, 'move')).toBe(660)
    expect(computeCursorDurationMs(320, 'drag')).toBe(400)
    expect(computeCursorDurationMs(5000, 'drag')).toBe(660)
    expect(computeCursorDurationMs(400, 'idle')).toBe(0)
    expect(computeCursorDurationMs(400, 'move', 9999)).toBe(800)
    expect(computeCursorDurationMs(400, 'move', -20)).toBe(0)
  })

  it('simulates physical tail tilt, axial stretch along 45deg axis, soft clamp, and smooth settle', () => {
    // 垂直于 45° 对称轴方向高速移动应驱动明显摆尾角
    let state = { angle: 0, spin: 0, axial: 0 }
    for (let i = 0; i < 8; i++) {
      state = stepCursorPhysics(state, -900, 900, -1200, 1200, 0.016)
    }
    expect(Math.abs(state.angle)).toBeGreaterThan(2)
    expect(Math.abs(state.angle)).toBeLessThanOrEqual(16)

    // 沿 45° 对称轴移动应产生轻微 tanh 轴向拉伸
    let axialState = { angle: 0, spin: 0, axial: 0 }
    for (let i = 0; i < 8; i++) {
      axialState = stepCursorPhysics(axialState, 1200, 1200, 0, 0, 0.016)
    }
    expect(axialState.axial).toBeGreaterThan(0.03)
    expect(axialState.axial).toBeLessThan(0.07)

    // 停止外力后应平稳回正到接近 0
    for (let i = 0; i < 40; i++) {
      state = stepCursorPhysics(state, 0, 0, 0, 0, 0.016)
    }
    expect(Math.abs(state.angle)).toBeLessThan(0.2)
    expect(Math.abs(state.axial)).toBeLessThan(0.002)
  })

  it('uses exact straight midpoint control point for both move and drag paths', () => {
    const from = { x: 100, y: 200 }
    const to = { x: 500, y: 200 }
    expect(computeQuadraticControlPoint(from, to, false)).toEqual({ x: 300, y: 200 })
    expect(computeQuadraticControlPoint(from, to, true)).toEqual({ x: 300, y: 200 })
    expect(computeQuadraticControlPoint({ x: 10, y: 10 }, { x: 13, y: 12 }, false)).toEqual({ x: 11.5, y: 11 })
  })

  it('plans instant appear on first/cross-display/stale, continuous DSH glide on same display, and press/drag sync timings', () => {
    const display1 = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }
    const display2 = { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 } }
    const now = 100_000

    // 首次出现直接落位（0ms 瞬移），单击携带 75ms 触底同步时长
    const first = planCursorMotion({ x: 500, y: 400, action: 'click' }, null, display1, now)!
    expect(first.entryMode).toBe('appear')
    expect(first.from).toEqual({ x: 500, y: 400 })
    expect(first.distancePx).toBe(0)
    expect(first.durationMs).toBe(0)
    expect(first.pressSyncMs).toBe(CURSOR_PRESS_DOWN_MS)
    expect(CURSOR_PRESS_DOWN_MS).toBe(75)
    expect(CURSOR_PRESS_RELEASE_MS).toBe(170)
    expect(CURSOR_DOUBLE_LIFT_MS).toBe(60)
    expect(CURSOR_DOUBLE_SECOND_DOWN_MS).toBe(58.5)
    expect(CURSOR_RIPPLE_DURATION_MS).toBe(680)
    expect(CURSOR_AURA_BREATH_MS).toBe(2_700)
    expect(CURSOR_IDLE_HIDE_MS).toBe(30_000)
    expect(CURSOR_IDLE_FADE_MS).toBe(1_000)

    // 同屏连续移动（距离 320px 精确 400ms）
    const prev = { x: 500, y: 400, displayId: 1, updatedAt: now - 500 }
    const continuous = planCursorMotion({ x: 820, y: 400, action: 'move' }, prev, display1, now)!
    expect(continuous.entryMode).toBe('continuous')
    expect(continuous.from).toEqual({ x: 500, y: 400 })
    expect(continuous.to).toEqual({ x: 820, y: 400 })
    expect(continuous.durationMs).toBe(400)
    expect(continuous.pressSyncMs).toBe(0)

    // 双击触底同步 = 75 + 60 + 58.5 = 193.5ms -> ceil 为 194ms
    const dbl = planCursorMotion({ x: 820, y: 400, action: 'double_click' }, prev, display1, now)!
    expect(dbl.pressSyncMs).toBeCloseTo(193.5, 4)
    expect(computeCursorPressSyncMs('double_click')).toBeCloseTo(193.5, 4)
    expect(computeCursorSyncWaitMs(dbl)).toBe(594)

    // 跨显示器直接落位
    const cross = planCursorMotion({ x: 1800, y: 300, action: 'click' }, prev, display2, now)!
    expect(cross.entryMode).toBe('cross_display')
    expect(cross.from).toEqual({ x: 1800, y: 300 })
    expect(cross.durationMs).toBe(0)

    // 非持续淡出中途（30.5s）仍视为未过期，可从原位连续滑出
    const fadingPrev = { x: 500, y: 400, displayId: 1, updatedAt: now - CURSOR_IDLE_HIDE_MS - 500 }
    const resumed = planCursorMotion({ x: 600, y: 450 }, fadingPrev, display1, now)!
    expect(resumed.entryMode).toBe('continuous')
    expect(resumed.from).toEqual({ x: 500, y: 400 })

    // 非持续彻底淡出后（> 31s）重新 appear
    const stalePrev = { x: 500, y: 400, displayId: 1, updatedAt: now - CURSOR_IDLE_HIDE_MS - CURSOR_IDLE_FADE_MS - 100 }
    const stale = planCursorMotion({ x: 600, y: 450 }, stalePrev, display1, now)!
    expect(stale.entryMode).toBe('appear')

    // 持续会话常驻光标即使空闲很久也从原停靠点连续滑出
    const keptAlive = planCursorMotion({ x: 600, y: 450 }, stalePrev, display1, now, true)!
    expect(keptAlive.entryMode).toBe('continuous')
    expect(keptAlive.from).toEqual({ x: 500, y: 400 })

    // 显式起点拖拽：携带 190ms 握持时长与 DSH 滑行时长
    const drag = planCursorMotion(
      { x: 900, y: 500, fromX: 200, fromY: 300, action: 'drag', color: 'blue' },
      prev,
      display1,
      now
    )!
    expect(drag.entryMode).toBe('continuous')
    expect(drag.isDrag).toBe(true)
    expect(drag.from).toEqual({ x: 200, y: 300 })
    expect(drag.to).toEqual({ x: 900, y: 500 })
    expect(drag.dragHoldMs).toBe(CURSOR_DRAG_HOLD_MS)
    expect(drag.durationMs).toBeGreaterThanOrEqual(CURSOR_MIN_DRAG_DURATION_MS)
    expect(drag.durationMs).toBeLessThanOrEqual(CURSOR_MAX_DRAG_DURATION_MS)
    expect(computeCursorSyncWaitMs(drag)).toBe(drag.durationMs + CURSOR_DRAG_HOLD_MS)

    // 非法坐标返回 null
    expect(planCursorMotion({ x: Number.NaN, y: 100 }, null, display1, now)).toBeNull()
  })

  it('offsets cursor motion plan by actual window origin and keeps scroll target unshifted', () => {
    const display = { id: 2, bounds: { x: 1440, y: 25, width: 1920, height: 1055 } }
    const plan = planCursorMotion({ x: 1800, y: 425, fromX: 1600, fromY: 225, action: 'drag' }, null, display)!
    const local = offsetCursorPlanForDisplay(plan, 1440, 25)
    expect(local.from).toEqual({ x: 160, y: 200 })
    expect(local.to).toEqual({ x: 360, y: 400 })
    expect(local.control.x).toBeCloseTo(plan.control.x - 1440, 5)
    expect(local.control.y).toBeCloseTo(plan.control.y - 25, 5)

    expect(CURSOR_SCROLL_AVOID_OFFSET_PX).toBe(0)
    expect(computeCursorScrollOffset()).toEqual({ x: 0, y: 0 })
    expect(computeCursorScrollOffset('down')).toEqual({ x: 0, y: 0 })

    const scrollPlan = planCursorMotion({ x: 500, y: 360, action: 'scroll', scrollDirection: 'down' }, null, display)!
    expect(scrollPlan.to).toEqual({ x: 500, y: 360 })
    expect(scrollPlan.scrollRevealMs).toBe(CURSOR_SCROLL_REVEAL_FALLBACK_MS)
  })

  it('builds DSH cobalt waterdrop virtual cursor SVG without dot badge or normal trails, with aura, physics, 3-layer ripple, drag tether, and reduced motion', () => {
    const html = buildOverlayHtml()
    expect(html).toContain('id="annotations-layer"')
    expect(html).toContain('id="cursor-layer"')
    expect(html).toContain('id="cursor-drop-shadow"')
    expect(html).toContain('id="cursor-cobalt-grad"')
    expect(html).toContain('#2855a1')
    expect(html).toContain('#3972cb')
    expect(html).toContain('#6096e4')
    expect(html).toContain('#f0f6ff')
    expect(html).toContain('paint-order: stroke;')
    expect(html).toContain('flood-color="rgb(5, 14, 35)" flood-opacity="0.16"')
    expect(html).toContain('id="cursor-aura-grad"')
    expect(html).toContain('cursorAuraBreath')
    expect(html).toContain('scale(0.965)')
    expect(html).toContain('scale(1.035)')
    expect(html).toContain('id="cursor-sheen-grad"')
    expect(html).toContain('id="cursor-ripple-fill-grad"')
    // 彻底去掉右下角圆点徽标与普通移动拖尾
    expect(html).not.toContain('badgeGlow')
    expect(html).not.toContain('badgeCore')
    expect(html).not.toContain('cursor-trail-group')
    // 拖拽虚线系绳与物理/缓动/三层波纹
    expect(html).toContain('cursor-tether-group')
    expect(html).toContain('rgba(106, 163, 233, 0.68)')
    expect(html).toContain("'stroke-dasharray': '5 4'")
    expect(html).toContain(`}, ${CURSOR_DRAG_REDUCED_TETHER_MS})`)
    expect(html).toContain('sampleCubicBezier')
    expect(html).toContain('stepPhysics')
    expect(html).toContain('spawnThreeLayerRipple')
    expect(html).toContain('Math.pow(1 - u, 3.2)')
    expect(html).toContain('easeOutBackOvershoot')
    expect(html).toContain('window.__cuaCursorMove')
    expect(html).toContain('window.__cuaCursorReveal')
    expect(html).toContain('window.__cuaCursorFade')
    expect(html).toContain('window.__cuaCursorClear')
    expect(html).toContain('window.__cuaOverlayClearAnnotations')
    expect(html).toContain('scroll-hidden')
    expect(html).toContain('requestAnimationFrame')
    expect(html).toContain('cancelAnimationFrame')
    expect(html).toContain('prefers-reduced-motion: reduce')
    expect(html).toContain('pointer-events: none')
    expect(html).not.toContain('innerHTML')
  })
})

describe('CuaOverlayService virtual cursor lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    electronMock.instances.length = 0
    electronMock.setActiveDisplay({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('safely ignores clearCursor and clear when overlay window has not been created', () => {
    const svc = new CuaOverlayService()
    expect(() => svc.clearCursor()).not.toThrow()
    expect(() => svc.clear()).not.toThrow()
    expect(electronMock.instances.length).toBe(0)
  })

  it('sets content protection & pass-through, retains non-persistent cursor for 30s + 1s fade, seamlessly resumes mid-fade, and resets cleanly on clear/endPersistentSession', async () => {
    const svc = new CuaOverlayService()
    await svc.moveCursor({ x: 500, y: 360, action: 'click', durationMs: 0 })

    expect(electronMock.instances.length).toBe(1)
    const win = electronMock.instances[0]
    expect(win.setContentProtection).toHaveBeenCalledWith(true)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: false })
    expect(win.showInactive).toHaveBeenCalled()
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorMove'))
    ).toBe(true)

    // 29.5s 内绝不会淡出或隐藏
    vi.advanceTimersByTime(29_500)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 满 30s 触发 1.0s 淡出，但尚未 clear/hide
    vi.advanceTimersByTime(600)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(true)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 淡出中途（30.4s）来新动作：立刻取消淡出并从原位 (500, 360) continuous 连续滑出
    win.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 760, y: 420, action: 'move', durationMs: 0 })
    const resumeCall = win.executeJavaScript.mock.calls.find(([c]) => String(c).includes('__cuaCursorMove'))
    expect(String(resumeCall![0])).toContain('"from":{"x":500,"y":360}')
    expect(String(resumeCall![0])).toContain('"entryMode":"continuous"')
    // 原先的 1s 淡出清理已被取消，过 1s 不会误清
    vi.advanceTimersByTime(1_500)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 重新静置满 30s + 1s 淡出完毕后才清空并隐藏窗口
    vi.advanceTimersByTime(CURSOR_IDLE_HIDE_MS + CURSOR_IDLE_FADE_MS)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(true)
    expect(win.hide).toHaveBeenCalled()

    // 再次移动后通过 endPersistentSession 立即收起
    win.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 640, y: 420, action: 'move', durationMs: 0 })
    svc.endPersistentSession()
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(true)

    // clear() 也应立即重置
    win.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 700, y: 480, action: 'click', durationMs: 0 })
    svc.clear()
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(true)

    svc.dispose()
  })

  it('resolves click/double_click moveCursor at exact bottom-of-press moment (75ms / 194ms) without blocking release/ripple', async () => {
    const svc = new CuaOverlayService()
    // 首次落位 (500, 360)
    await svc.moveCursor({ x: 500, y: 360, action: 'move', durationMs: 0, persistent: true })

    // 单击：滑行 320px (400ms) + 75ms 按压触底 = 475ms 瞬间 resolve
    let clickDone = false
    const clickPromise = svc.moveCursor({ x: 820, y: 360, action: 'click', persistent: true }).then(() => {
      clickDone = true
    })
    await vi.advanceTimersByTimeAsync(400)
    expect(clickDone).toBe(false)
    await vi.advanceTimersByTimeAsync(74)
    expect(clickDone).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await clickPromise
    expect(clickDone).toBe(true)

    // 双击：滑行 320px (400ms) + 75ms + 60ms + 58.5ms = 594ms 二次触底瞬间 resolve
    let dblDone = false
    const dblPromise = svc.moveCursor({ x: 500, y: 360, action: 'double_click', persistent: true }).then(() => {
      dblDone = true
    })
    await vi.advanceTimersByTimeAsync(590)
    expect(dblDone).toBe(false)
    await vi.advanceTimersByTimeAsync(5)
    await dblPromise
    expect(dblDone).toBe(true)

    svc.dispose()
  })

  it('keeps virtual cursor parked throughout persistent session despite canvas fade, guard.release, showActionHint, and setPersistentStatus', async () => {
    const svc = new CuaOverlayService()
    await svc.moveCursor({ x: 520, y: 380, action: 'click', durationMs: 0, persistent: true })
    const win = electronMock.instances[0]
    win.hide.mockClear()
    win.executeJavaScript.mockClear()

    const guard = svc.beginForegroundGuard({
      banner: '点击目标',
      highlightItems: [{ type: 'circle', x: 520, y: 380, radius: 38, color: 'accent' }],
      keepBannerOnRelease: true,
      lingerMs: 1_000,
    })
    await Promise.resolve()
    guard.release()

    // 标注画布淡出、showActionHint、setPersistentStatus（无图元 + 自动切思考态）均不能清掉或隐藏虚拟光标
    vi.advanceTimersByTime(1_200)
    svc.setPersistentStatus({
      banner: '点击目标',
      tone: 'green',
      pulse: false,
      transitionToThinkingAfterMs: 1_200,
      thinkingBanner: '思考下一步…',
    })
    svc.showActionHint({ banner: '已完成一步', tone: 'green', durationMs: 1_000 })
    vi.advanceTimersByTime(60_000)

    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(false)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 仅在会话结束时才收起光标并隐藏浮层窗口
    svc.endPersistentSession({ banner: '已完成操作', tone: 'green', lingerMs: 2_000 })
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(true)
    expect(win.hide).toHaveBeenCalled()

    svc.dispose()
  })

  it('cancels pending idle hide when session turns persistent and prevents hiding window while moveCursor is in flight', async () => {
    const svc = new CuaOverlayService()
    await svc.moveCursor({ x: 320, y: 240, action: 'move', durationMs: 0 })
    const win = electronMock.instances[0]
    win.hide.mockClear()
    win.executeJavaScript.mockClear()

    // 先按非持续触发，随后进入持续会话，待机隐藏定时器应被取消
    svc.setPersistentStatus({ banner: '思考下一步…', tone: 'blue', pulse: true })
    vi.advanceTimersByTime(30_000)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(false)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorClear'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 清除后再测试 moveCursor 尚未 resolve 时触发 setPersistentStatus([]) 不会提前 hide 窗口
    svc.clear()
    win.hide.mockClear()
    let resolveMove!: () => void
    const origExec = win.executeJavaScript
    win.executeJavaScript = vi.fn((code: string) => {
      if (code.includes('__cuaCursorMove') && code.includes('"x":410')) {
        return new Promise<void>((r) => {
          resolveMove = r
        })
      }
      return origExec(code)
    })
    win.webContents.executeJavaScript = win.executeJavaScript

    const movePromise = svc.moveCursor({ x: 410, y: 260, action: 'click', durationMs: 0, persistent: true })
    await Promise.resolve()
    svc.setPersistentStatus({ banner: '思考中…', tone: 'blue', pulse: true })
    await Promise.resolve()
    expect(win.hide).not.toHaveBeenCalled()
    resolveMove()
    await movePromise
    expect(win.hide).not.toHaveBeenCalled()

    svc.dispose()
  })

  it('uses actual window bounds origin when rendering cursor on a display with menu bar offset', async () => {
    const svc = new CuaOverlayService()
    electronMock.setActiveDisplay({
      id: 2,
      bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
    })
    // 模拟 macOS 菜单栏将窗口实际原点钳制到 y=25
    await svc.moveCursor({ x: 1800, y: 425, fromX: 1600, fromY: 225, action: 'drag', durationMs: 0 })
    const win = electronMock.instances[0]
    win.getBounds.mockReturnValue({ x: 1440, y: 25, width: 1920, height: 1055 })
    win.executeJavaScript.mockClear()

    await svc.moveCursor({ x: 1900, y: 525, fromX: 1700, fromY: 325, action: 'drag', durationMs: 0 })
    const moveCall = win.executeJavaScript.mock.calls.find(([code]) => String(code).includes('__cuaCursorMove'))
    expect(moveCall).toBeDefined()
    expect(String(moveCall![0])).toContain('"to":{"x":460,"y":500}')
    expect(String(moveCall![0])).toContain('"from":{"x":260,"y":300}')
    svc.dispose()
  })

  it('drops stale overlapping moveCursor calls and avoids hiding window while cursor is still visible', async () => {
    const svc = new CuaOverlayService()
    await svc.moveCursor({ x: 400, y: 300, action: 'move', durationMs: 0 })
    const win = electronMock.instances[0]
    win.hide.mockClear()

    // 触发标注后 1000ms 自动隐藏标注层，此时虚拟光标未到 6s 空闲时间，窗口不应被 hide
    await svc.showAnnotations({
      items: [{ type: 'circle', x: 400, y: 300, radius: 28 }],
      durationMs: 1_000,
    })
    vi.advanceTimersByTime(1_050)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaOverlayClearAnnotations'))
    ).toBe(true)
    expect(win.hide).not.toHaveBeenCalled()

    // 推进到虚拟光标满 30s + 1s 淡出完毕，窗口此时才应隐藏
    vi.advanceTimersByTime(CURSOR_IDLE_HIDE_MS + CURSOR_IDLE_FADE_MS)
    expect(win.hide).toHaveBeenCalledTimes(1)

    // 并发触发两次 moveCursor，第一次延迟解析时不应覆盖第二次
    let resolveFirst!: () => void
    const origExec = win.executeJavaScript
    win.executeJavaScript = vi.fn((code: string) => {
      if (code.includes('__cuaCursorMove') && code.includes('"x":222')) {
        return new Promise<void>((r) => {
          resolveFirst = r
        })
      }
      return origExec(code)
    })
    win.webContents.executeJavaScript = win.executeJavaScript
    const p1 = svc.moveCursor({ x: 222, y: 333, action: 'move', durationMs: 0 })
    const p2 = svc.moveCursor({ x: 888, y: 444, action: 'click', durationMs: 0 })
    await p2
    resolveFirst?.()
    await p1
    // 第二次坐标 (888, 444) 应保持为最终已渲染状态
    const calls = win.executeJavaScript.mock.calls.filter(([c]) => String(c).includes('__cuaCursorMove'))
    expect(String(calls[calls.length - 1][0])).toContain('"to":{"x":888,"y":444}')
    svc.dispose()
  })

  it('temporarily hides cursor on scroll and reveals it on annotation clear, fallback timeout, or cancels cleanly on next moveCursor', async () => {
    const svc = new CuaOverlayService()

    // 1. 滚动结束后波流清除时立即在原位浮现
    await svc.moveCursor({ x: 500, y: 360, action: 'scroll', scrollDirection: 'down', durationMs: 0, persistent: true })
    const win = electronMock.instances[0]
    win.executeJavaScript.mockClear()

    svc.setPersistentStatus({ banner: '滚动页面', tone: 'blue', pulse: true })
    expect(
      win.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorReveal'))
    ).toBe(true)
    expect(win.hide).not.toHaveBeenCalled()

    // 2. 独立滚动无后续清画布时，按 fallback 时长在原位浮现
    win.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 520, y: 380, action: 'scroll', scrollDirection: 'up', durationMs: 0, persistent: true })
    vi.advanceTimersByTime(CURSOR_SCROLL_REVEAL_FALLBACK_MS - 100)
    expect(
      win.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorReveal'))
    ).toBe(false)
    vi.advanceTimersByTime(150)
    expect(
      win.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorReveal'))
    ).toBe(true)

    // 3. 暂隐期间触发新的 moveCursor：立刻取消暂隐定时并从原位 (520, 380) 连续滑出
    win.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 520, y: 380, action: 'scroll', scrollDirection: 'down', durationMs: 0, persistent: true })
    await svc.moveCursor({ x: 700, y: 420, action: 'click', durationMs: 0, persistent: true })
    const clickCall = win.executeJavaScript.mock.calls.find(([c]) => String(c).includes('__cuaCursorMove') && String(c).includes('"x":700'))
    expect(String(clickCall![0])).toContain('"from":{"x":520,"y":380}')
    expect(String(clickCall![0])).toContain('"entryMode":"continuous"')
    win.executeJavaScript.mockClear()
    vi.advanceTimersByTime(CURSOR_SCROLL_REVEAL_FALLBACK_MS + 500)
    expect(
      win.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorReveal'))
    ).toBe(false)

    svc.dispose()
  })

  it('withOcclusionBypassed temporarily zeroes overlay and banner opacity on darwin, supports nesting, and restores even on error', async () => {
    await withMockedPlatform('darwin', async () => {
      const svc = new CuaOverlayService()
      svc.setBannerOpacity(85)
      await svc.moveCursor({ x: 300, y: 260, action: 'click', durationMs: 0, persistent: true })
      svc.setPersistentStatus({ banner: '点击目标', tone: 'accent', pulse: true })
      await Promise.resolve()

      const overlayWin = electronMock.instances[0]
      const bannerWin = electronMock.instances[1]
      expect(overlayWin.getOpacity()).toBe(1)
      expect(bannerWin.getOpacity()).toBeCloseTo(0.85, 5)

      // 正常执行 + 嵌套调用：执行期间均保持 0，最外层退出时恢复原不透明度
      const observedDuring: number[] = []
      await svc.withOcclusionBypassed(async () => {
        observedDuring.push(overlayWin.getOpacity(), bannerWin.getOpacity())
        await svc.withOcclusionBypassed(async () => {
          observedDuring.push(overlayWin.getOpacity(), bannerWin.getOpacity())
        })
        // 内层退出但外层仍在执行，应仍保持 0
        observedDuring.push(overlayWin.getOpacity(), bannerWin.getOpacity())
      })
      expect(observedDuring).toEqual([0, 0, 0, 0, 0, 0])
      expect(overlayWin.getOpacity()).toBe(1)
      expect(bannerWin.getOpacity()).toBeCloseTo(0.85, 5)

      // 回调抛错时也必须恢复原不透明度
      await expect(
        svc.withOcclusionBypassed(async () => {
          expect(overlayWin.getOpacity()).toBe(0)
          expect(bannerWin.getOpacity()).toBe(0)
          throw new Error('boom')
        })
      ).rejects.toThrow('boom')
      expect(overlayWin.getOpacity()).toBe(1)
      expect(bannerWin.getOpacity()).toBeCloseTo(0.85, 5)

      svc.dispose()
    })
  })

  it('withOcclusionBypassed hides and restores windows on win32 without calling native setOpacity', async () => {
    await withMockedPlatform('win32', async () => {
      expect(shouldAvoidNativeWindowOpacity('win32')).toBe(true)
      expect(shouldAvoidNativeWindowOpacity('darwin')).toBe(false)

      const svc = new CuaOverlayService()
      svc.setBannerOpacity(85)
      await svc.moveCursor({ x: 300, y: 260, action: 'click', durationMs: 0, persistent: true })
      svc.setPersistentStatus({ banner: '点击目标', tone: 'accent', pulse: true })
      await flushMicrotasks()

      const overlayWin = electronMock.instances[0]
      const bannerWin = electronMock.instances[1]
      expect(overlayWin.setOpacity).not.toHaveBeenCalled()
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()
      expect(overlayWin.isVisible()).toBe(true)
      expect(bannerWin.isVisible()).toBe(true)
      expect(bannerWin.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
      expect(bannerWin.moveTop).toHaveBeenCalled()

      // 正常执行 + 嵌套调用：执行期间隐藏且绝不调用 setOpacity，退出时恢复显示与置顶
      const observedDuring: boolean[] = []
      await svc.withOcclusionBypassed(async () => {
        observedDuring.push(overlayWin.isVisible(), bannerWin.isVisible())
        await svc.withOcclusionBypassed(async () => {
          observedDuring.push(overlayWin.isVisible(), bannerWin.isVisible())
        })
        observedDuring.push(overlayWin.isVisible(), bannerWin.isVisible())
      })
      expect(observedDuring).toEqual([false, false, false, false, false, false])
      expect(overlayWin.isVisible()).toBe(true)
      expect(bannerWin.isVisible()).toBe(true)
      expect(overlayWin.setOpacity).not.toHaveBeenCalled()
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()

      // 回调抛错时也必须恢复显示
      await expect(
        svc.withOcclusionBypassed(async () => {
          expect(overlayWin.isVisible()).toBe(false)
          expect(bannerWin.isVisible()).toBe(false)
          throw new Error('boom')
        })
      ).rejects.toThrow('boom')
      expect(overlayWin.isVisible()).toBe(true)
      expect(bannerWin.isVisible()).toBe(true)
      expect(overlayWin.setOpacity).not.toHaveBeenCalled()
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()

      svc.dispose()
    })
  })
})

describe('CUA screen border effects, banner identity sublabel, and multi-display support', () => {
  const displayPrimary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  }
  const displayRight = {
    id: 2,
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
  }
  const displayLeftNegative = {
    id: 3,
    bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: -1920, y: 25, width: 1920, height: 1055 },
  }

  beforeEach(() => {
    vi.useFakeTimers()
    electronMock.instances.length = 0
    electronMock.setAllDisplays([displayPrimary, displayRight])
  })

  afterEach(() => {
    electronMock.setAllDisplays(null)
    vi.useRealTimers()
  })

  it('includes DSH WebGL2 screen border shader, 4 semantic tones, 2s intro + steady state, CSS fallback in overlay html and identity sublabel in banner html', () => {
    const overlayHtml = buildOverlayHtml()
    expect(overlayHtml).toContain('id="screen-border"')
    expect(overlayHtml).toContain('id="screen-border-canvas"')
    expect(overlayHtml).toContain("getContext('webgl2'")
    expect(overlayHtml).toContain('premultipliedAlpha: true')
    expect(overlayHtml).toContain('preserveDrawingBuffer: true')
    expect(overlayHtml).toContain('#version 300 es')
    expect(overlayHtml).toContain('border_shadow')
    expect(overlayHtml).toContain('border_glow')
    expect(overlayHtml).toContain('border_light')
    expect(overlayHtml).toContain('border_arrival')
    expect(overlayHtml).toContain('border_pixel')
    expect(overlayHtml).toContain('computeBorderProgress')
    expect(overlayHtml).toContain('transition: opacity 1000ms ease-out')
    expect(overlayHtml).toContain('BORDER_TONES')
    expect(overlayHtml).toContain('css-fallback')
    expect(overlayHtml).toContain('border-fallback-bloom')
    expect(overlayHtml).toContain('border-fallback-sheen')
    expect(overlayHtml).toContain('border-fallback-rim')
    expect(overlayHtml).toContain('data-intensity="subtle"')
    expect(overlayHtml).toContain('window.__cuaBorderSet')
    expect(overlayHtml).not.toContain('border-glow')
    expect(overlayHtml).not.toContain('border-flow-mask')
    expect(overlayHtml).not.toContain('border-flow-rotor')
    expect(overlayHtml).not.toContain('screenBorderBreath')
    expect(overlayHtml).not.toContain('screenBorderFlow')
    expect(overlayHtml).not.toContain('innerHTML')
    // 校验内联 <script> 语法合法（防止模板字符串转义错误）
    const scriptMatch = overlayHtml.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    expect(() => new Function(scriptMatch![1])).not.toThrow()

    const bannerHtml = buildBannerHtml()
    expect(bannerHtml).toContain('id="banner-identity"')
    expect(bannerHtml).toContain('identityText')
    expect(bannerHtml).not.toContain('innerHTML')
  })

  it('resolves display for negative-coordinate and cross-display window bounds accurately', () => {
    const displays = [displayPrimary, displayRight, displayLeftNegative]
    // 位于左侧负坐标副屏的窗口
    expect(resolveDisplayForBounds({ x: -1600, y: 120, width: 900, height: 600 }, displays)?.id).toBe(3)
    // 跨越主屏与右屏，大部分面积在右屏
    expect(resolveDisplayForBounds({ x: 1300, y: 100, width: 800, height: 600 }, displays)?.id).toBe(2)
    // 位于主屏
    expect(resolveDisplayForBounds({ x: 100, y: 100, width: 800, height: 600 }, displays)?.id).toBe(1)
  })

  it('computes primary vs subtle border assignments across displays', () => {
    const displays = [displayPrimary, displayRight, displayLeftNegative]
    expect(computeBorderAssignments(displays, 2, true, 'cobalt')).toEqual([
      { displayId: 1, active: true, intensity: 'subtle', tone: 'cobalt' },
      { displayId: 2, active: true, intensity: 'primary', tone: 'cobalt' },
      { displayId: 3, active: true, intensity: 'subtle', tone: 'cobalt' },
    ])
    // primaryDisplayId 失效时默认第一块屏
    expect(computeBorderAssignments(displays, 999, true, 'accent')[0].intensity).toBe('primary')
  })

  it('follows active target display by default, locks on user drag, and falls back when dragged display disconnects', () => {
    const displays = [displayPrimary, displayRight]
    // 未拖动：优先跟随目标窗口所在屏
    const followTarget = resolveBannerDisplayAndPosition({
      displays,
      activeTargetDisplayId: 2,
      anchorPoint: null,
      customBannerPosition: null,
      cursorPoint: { x: 200, y: 200 },
      fallbackDisplay: displayPrimary,
    })
    expect(followTarget.display.id).toBe(2)
    expect(followTarget.savedPosition).toBeNull()

    // 手动拖到主屏后：即使目标窗口在右屏，仍锁定在主屏拖放位置
    const locked = resolveBannerDisplayAndPosition({
      displays,
      activeTargetDisplayId: 2,
      anchorPoint: { x: 2000, y: 400 },
      customBannerPosition: { x: 180, y: 520, displayId: 1 },
      cursorPoint: { x: 2000, y: 400 },
      fallbackDisplay: displayPrimary,
    })
    expect(locked.display.id).toBe(1)
    expect(locked.savedPosition).toEqual({ x: 180, y: 520, displayId: 1 })
    expect(locked.clearedStaleCustomPosition).toBe(false)

    // 拖放屏断开后：自动清除旧坐标并回退到当前操作屏底部居中
    const disconnected = resolveBannerDisplayAndPosition({
      displays: [displayRight],
      activeTargetDisplayId: 2,
      anchorPoint: null,
      customBannerPosition: { x: 180, y: 520, displayId: 1 },
      cursorPoint: { x: 2000, y: 400 },
      fallbackDisplay: displayRight,
    })
    expect(disconnected.display.id).toBe(2)
    expect(disconnected.savedPosition).toBeNull()
    expect(disconnected.clearedStaleCustomPosition).toBe(true)
  })

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
    }
  }

  it('renders primary border on target display, subtle border on secondary display, switches cleanly on target move, and shows operating/waiting/finished identity sublabel', async () => {
    const svc = new CuaOverlayService()
    // 目标窗口在右侧扩展屏（display 2）
    svc.setActiveTargetBounds({ x: 1600, y: 120, width: 1000, height: 700 })
    svc.setPersistentStatus({ banner: '点击提交', tone: 'accent', pulse: true })
    await flushMicrotasks()

    // 应创建 2 个全屏浮层（屏 1 + 屏 2）和 1 个胶囊窗
    const overlay1 = electronMock.instances.find((w) => w.bounds.x === 0 && w.bounds.width === 1440)!
    const overlay2 = electronMock.instances.find((w) => w.bounds.x === 1440 && w.bounds.width === 1920)!
    const bannerWin = electronMock.instances.find((w) => w.bounds.width === BANNER_WIN_WIDTH)!
    expect(overlay1).toBeDefined()
    expect(overlay2).toBeDefined()
    expect(bannerWin).toBeDefined()

    // 屏 2 亮 primary 主特效，屏 1 亮 subtle 弱提示边
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"intensity":"primary"') && String(c).includes('"tone":"cobalt"')
      )
    ).toBe(true)
    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"intensity":"subtle"')
      )
    ).toBe(true)

    // 胶囊落在屏 2 workArea 底部居中，并展示「旗鱼正在操作计算机」
    expect(bannerWin.bounds.x).toBe(Math.round(1440 + (1920 - BANNER_WIN_WIDTH) / 2))
    expect(
      bannerWin.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBannerRender') && String(c).includes(DEFAULT_OPERATING_IDENTITY_TEXT)
      )
    ).toBe(true)

    // 切目标窗口回主屏（display 1）：主/弱特效互换，胶囊跟随回到主屏
    overlay1.executeJavaScript.mockClear()
    overlay2.executeJavaScript.mockClear()
    svc.setActiveTargetBounds({ x: 120, y: 120, width: 900, height: 600 })
    await flushMicrotasks()

    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"intensity":"primary"')
      )
    ).toBe(true)
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"intensity":"subtle"')
      )
    ).toBe(true)
    expect(bannerWin.bounds.x).toBe(Math.round((1440 - BANNER_WIN_WIDTH) / 2))

    // 进入等待用户回复态与单步出错态：全屏边框与胶囊外框全程保持统一钴蓝（不整屏换橙或染红），仅说明行与小圆点轻度区分
    overlay1.executeJavaScript.mockClear()
    bannerWin.executeJavaScript.mockClear()
    svc.setPersistentStatus({
      banner: '等待你回复',
      hint: '请在下方回复',
      tone: 'accent',
      pulse: true,
      canStop: false,
      suspendEscShortcut: true,
    })
    await flushMicrotasks()

    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && !String(c).includes('"tone":"cobalt"')
      )
    ).toBe(false)
    expect(
      bannerWin.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes(DEFAULT_WAITING_IDENTITY_TEXT) &&
        String(c).includes('"borderTone":"cobalt"') &&
        String(c).includes('"bannerTone":"accent"')
      )
    ).toBe(true)

    // 单步出错：全屏边框与胶囊外框仍保持钴蓝（绝不把整圈屏幕边框换成红色吓人），仅圆点传 red
    overlay1.executeJavaScript.mockClear()
    bannerWin.executeJavaScript.mockClear()
    svc.setPersistentStatus({
      banner: '本步出错',
      tone: 'red',
      pulse: false,
    })
    await flushMicrotasks()
    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"tone":"red"')
      )
    ).toBe(false)
    expect(
      bannerWin.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('"borderTone":"cobalt"') && String(c).includes('"bannerTone":"red"')
      )
    ).toBe(true)

    // 多屏 withOcclusionBypassed 应按平台策略临时避让两块屏浮层与胶囊并在退出后恢复
    if (shouldAvoidNativeWindowOpacity()) {
      await svc.withOcclusionBypassed(async () => {
        expect(overlay1.isVisible()).toBe(false)
        expect(overlay2.isVisible()).toBe(false)
        expect(bannerWin.isVisible()).toBe(false)
      })
      expect(overlay1.isVisible()).toBe(true)
      expect(overlay2.isVisible()).toBe(true)
      expect(bannerWin.isVisible()).toBe(true)
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()
    } else {
      await svc.withOcclusionBypassed(async () => {
        expect(overlay1.getOpacity()).toBe(0)
        expect(overlay2.getOpacity()).toBe(0)
        expect(bannerWin.getOpacity()).toBe(0)
      })
      expect(overlay1.getOpacity()).toBe(1)
      expect(overlay2.getOpacity()).toBe(1)
      expect(bannerWin.getOpacity()).toBeCloseTo(0.9, 5)
    }

    // 会话结束：两块屏边框全部关闭并隐藏，胶囊切「旗鱼操作已完成」
    overlay1.executeJavaScript.mockClear()
    overlay2.executeJavaScript.mockClear()
    bannerWin.executeJavaScript.mockClear()
    svc.endPersistentSession({ banner: '已完成操作', tone: 'green', lingerMs: 2_000 })
    await Promise.resolve()

    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) => String(c).includes('"active":false'))
    ).toBe(true)
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) => String(c).includes('"active":false'))
    ).toBe(true)
    expect(overlay1.hide).toHaveBeenCalled()
    expect(overlay2.hide).toHaveBeenCalled()
    expect(
      bannerWin.executeJavaScript.mock.calls.some(([c]) => String(c).includes(DEFAULT_FINISHED_IDENTITY_TEXT))
    ).toBe(true)

    svc.dispose()
  })

  it('clears virtual cursor on previous display when moving across displays and handles display hot-plug events', async () => {
    const svc = new CuaOverlayService()
    await svc.moveCursor({ x: 400, y: 300, action: 'click', durationMs: 0, persistent: true })
    const overlay1 = electronMock.instances.find((w) => w.bounds.x === 0 && w.bounds.width === 1440)!
    overlay1.executeJavaScript.mockClear()

    // 跨到右屏移动光标：屏 1 必须立刻清理旧光标
    await svc.moveCursor({ x: 2000, y: 400, action: 'click', durationMs: 0, persistent: true })
    const overlay2 = electronMock.instances.find((w) => w.bounds.x === 1440 && w.bounds.width === 1920)!
    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorClear'))
    ).toBe(true)
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorMove'))
    ).toBe(true)

    // 操作中拔出右屏：销毁右屏浮层窗口
    svc.setPersistentStatus({ banner: '继续处理', tone: 'blue', pulse: true })
    await Promise.resolve()
    electronMock.setAllDisplays([displayPrimary])
    electronMock.emitScreenEvent('display-removed', {}, displayRight)
    expect(overlay2.destroy).toHaveBeenCalled()

    // 新接入左侧负坐标副屏：自动为其创建浮层并亮起弱提示边
    electronMock.setAllDisplays([displayPrimary, displayLeftNegative])
    electronMock.emitScreenEvent('display-added', {}, displayLeftNegative)
    await flushMicrotasks()
    const overlay3 = electronMock.instances.find((w) => w.bounds.x === -1920 && w.bounds.width === 1920)!
    expect(overlay3).toBeDefined()
    expect(
      overlay3.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"intensity":"subtle"')
      )
    ).toBe(true)

    svc.dispose()
  })

  it('deduplicates unchanged border updates, destroys in-flight windows if disposed during loadURL, and fades out cobalt border cleanly on emergency stop without flashing red', async () => {
    // 1. 连续同状态更新不重复下发 __cuaBorderSet
    const svc = new CuaOverlayService()
    svc.setActiveTargetBounds({ x: 1600, y: 120, width: 1000, height: 700 })
    svc.setPersistentStatus({ banner: '第 1 步', tone: 'blue', pulse: true })
    await flushMicrotasks()

    const overlay1 = electronMock.instances.find((w) => w.bounds.x === 0 && w.bounds.width === 1440)!
    const overlay2 = electronMock.instances.find((w) => w.bounds.x === 1440 && w.bounds.width === 1920)!
    // macOS 全屏覆盖层必须启用 enableLargerThanScreen，避免 showInactive 时被顶部菜单栏下推
    expect(overlay1.initOpts.enableLargerThanScreen).toBe(true)
    expect(overlay2.initOpts.enableLargerThanScreen).toBe(true)
    overlay1.executeJavaScript.mockClear()
    overlay2.executeJavaScript.mockClear()

    svc.setPersistentStatus({ banner: '第 2 步', tone: 'blue', pulse: true })
    await flushMicrotasks()
    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBorderSet'))
    ).toBe(false)
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBorderSet'))
    ).toBe(false)

    // 2. 急停触发：直接柔和关闭并隐藏全屏钴蓝边框（不再闪红边吓人）
    const escCall = electronMock.globalShortcut.register.mock.calls.at(-1)
    const onEsc = escCall?.[1] as (() => void) | undefined
    expect(onEsc).toBeTypeOf('function')
    overlay2.executeJavaScript.mockClear()
    overlay2.hide.mockClear()
    onEsc!()
    onEsc!()
    await flushMicrotasks()
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"tone":"red"')
      )
    ).toBe(false)
    expect(
      overlay2.executeJavaScript.mock.calls.some(([c]) =>
        String(c).includes('__cuaBorderSet') && String(c).includes('"active":false')
      )
    ).toBe(true)
    expect(overlay2.hide).toHaveBeenCalled()
    svc.dispose()

    // 3. loadURL 异步期间 dispose()：新建窗口立即销毁不泄漏
    electronMock.instances.length = 0
    const svc2 = new CuaOverlayService()
    let resolveLoad!: () => void
    const origLoad = electronMock.FakeWin.prototype
    void origLoad
    svc2.setPersistentStatus({ banner: '初始化', tone: 'blue', pulse: true })
    // 拦截刚创建的窗口 loadURL（模拟慢加载）
    const createdWin = electronMock.instances[0]
    createdWin.loadURL.mockImplementationOnce(() => new Promise<void>((r) => { resolveLoad = r }))
    svc2.dispose()
    resolveLoad?.()
    await flushMicrotasks()
    expect(createdWin.destroy).toHaveBeenCalled()
  })

  it('keeps ask_user card completely opaque and restores banner opacity after hiding (darwin native opacity + win32 CSS opacity)', async () => {
    const bannerHtml = buildBannerHtml()
    expect(bannerHtml).toMatch(/#ask-card\s*\{[^}]*background:\s*#12161e;/)
    expect(bannerHtml).not.toMatch(/#ask-card\s*\{[^}]*backdrop-filter/)
    expect(bannerHtml).toMatch(/#ask-input\s*\{[^}]*background:\s*#090d14;/)
    expect(bannerHtml).toContain('window.__cuaBannerSetOpacity')

    // 1. macOS：使用原生窗口级 setOpacity
    await withMockedPlatform('darwin', async () => {
      const svc = new CuaOverlayService()
      svc.setBannerOpacity(55)
      svc.setPersistentStatus({ banner: '执行中', tone: 'blue', pulse: true })
      await flushMicrotasks()

      const bannerWin = electronMock.instances.find((w) => w.bounds.width < 1000)!
      expect(bannerWin).toBeDefined()
      expect(bannerWin.setOpacity).toHaveBeenLastCalledWith(0.55)

      svc.showAskCard({ question: '确认继续执行吗？', options: [{ label: '继续' }] })
      await flushMicrotasks()
      expect(bannerWin.setOpacity).toHaveBeenLastCalledWith(1)

      svc.setBannerOpacity(40)
      expect(bannerWin.setOpacity).toHaveBeenLastCalledWith(1)

      svc.hideAskCard()
      expect(bannerWin.setOpacity).toHaveBeenLastCalledWith(0.4)

      svc.dispose()
    })

    // 2. Windows：严禁调用原生 setOpacity（避免软件渲染下 SetLayeredWindowAttributes 破坏 UpdateLayeredWindow），改为窗内 CSS opacity
    electronMock.instances.length = 0
    await withMockedPlatform('win32', async () => {
      const svc = new CuaOverlayService()
      svc.setBannerOpacity(55)
      svc.setPersistentStatus({ banner: '执行中', tone: 'blue', pulse: true })
      await flushMicrotasks()

      const bannerWin = electronMock.instances.find((w) => w.bounds.width < 1000)!
      expect(bannerWin).toBeDefined()
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()
      expect(
        bannerWin.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBannerSetOpacity(0.55)'))
      ).toBe(true)

      bannerWin.executeJavaScript.mockClear()
      svc.showAskCard({ question: '确认继续执行吗？', options: [{ label: '继续' }] })
      await flushMicrotasks()
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()
      expect(
        bannerWin.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBannerSetOpacity(1)'))
      ).toBe(true)

      bannerWin.executeJavaScript.mockClear()
      svc.setBannerOpacity(40)
      expect(
        bannerWin.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBannerSetOpacity(1)'))
      ).toBe(true)

      bannerWin.executeJavaScript.mockClear()
      svc.hideAskCard()
      expect(
        bannerWin.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaBannerSetOpacity(0.4)'))
      ).toBe(true)
      expect(bannerWin.setOpacity).not.toHaveBeenCalled()

      svc.dispose()
    })
  })

  it('shows cobalt virtual cursor immediately when persistent session starts even before any pointer action', async () => {
    // 1. 纯函数：有目标窗口取窗口中心，无目标窗口取主操作屏工作区中心
    expect(
      computeInitialSessionCursorPoint(
        { x: 1600, y: 120, width: 1000, height: 700 },
        displayRight.bounds,
        displayRight.workArea
      )
    ).toEqual({ x: 2100, y: 470 })
    expect(
      computeInitialSessionCursorPoint(null, displayPrimary.bounds, displayPrimary.workArea)
    ).toEqual({ x: 720, y: 463 })

    // 2. 启动操作会话仅查看画面（未调用 moveCursor）：蓝色虚拟光标立即在主屏工作区中心亮相
    const svc = new CuaOverlayService()
    svc.setPersistentStatus({ banner: '查看画面', tone: 'blue', pulse: true })
    await flushMicrotasks()

    const overlay1 = electronMock.instances.find((w) => w.bounds.x === 0 && w.bounds.width === 1440)!
    expect(overlay1).toBeDefined()
    const initialMove = overlay1.executeJavaScript.mock.calls.find(([c]) =>
      String(c).includes('__cuaCursorMove')
    )
    expect(initialMove).toBeDefined()
    expect(String(initialMove![0])).toContain('"action":"idle"')
    expect(String(initialMove![0])).toContain('"to":{"x":720,"y":463}')

    // 3. 后续真正点击时，直接从该初始位置 (720, 463) 连续平滑滑向点击目标（而非再次瞬移）
    overlay1.executeJavaScript.mockClear()
    await svc.moveCursor({ x: 400, y: 300, action: 'click', durationMs: 0, persistent: true })
    const clickMove = overlay1.executeJavaScript.mock.calls.find(([c]) =>
      String(c).includes('__cuaCursorMove')
    )
    expect(clickMove).toBeDefined()
    expect(String(clickMove![0])).toContain('"entryMode":"continuous"')
    expect(String(clickMove![0])).toContain('"from":{"x":720,"y":463}')
    expect(String(clickMove![0])).toContain('"to":{"x":400,"y":300}')

    // 4. 光标已经可见后，再次更新状态不得把光标拉回中心
    overlay1.executeJavaScript.mockClear()
    svc.setPersistentStatus({ banner: '思考下一步…', tone: 'blue', pulse: true })
    await flushMicrotasks()
    expect(
      overlay1.executeJavaScript.mock.calls.some(([c]) => String(c).includes('__cuaCursorMove'))
    ).toBe(false)

    svc.dispose()
  })
})
