import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const electronMock = vi.hoisted(() => {
  const instances: FakeWin[] = []
  let activeDisplay: { id: number; bounds: { x: number; y: number; width: number; height: number }; workArea: { x: number; y: number; width: number; height: number } } = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  }
  class FakeWin {
    bounds: { x: number; y: number; width: number; height: number }
    destroyed = false
    visible = false
    executeJavaScript = vi.fn().mockResolvedValue(undefined)
    setContentProtection = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    setOpacity = vi.fn()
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
    constructor(opts: { x: number; y: number; width: number; height: number }) {
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      instances.push(this)
    }
  }
  return {
    FakeWin,
    instances,
    setActiveDisplay(d: typeof activeDisplay) {
      activeDisplay = d
    },
    getActiveDisplay() {
      return activeDisplay
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
    },
    screen: {
      getDisplayNearestPoint: vi.fn(() => activeDisplay),
      getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 })),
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
  BANNER_PILL_MAX_WIDTH,
  BANNER_PILL_HEIGHT,
  BANNER_PILL_BOTTOM_PADDING,
  BANNER_ASK_CARD_MAX_WIDTH,
  BANNER_ASK_CARD_GAP,
  easeOutCubic,
  easeNaturalMove,
  evalQuadraticBezier,
  computeCursorDurationMs,
  computeQuadraticControlPoint,
  computeCursorScrollOffset,
  planCursorMotion,
  offsetCursorPlanForDisplay,
  CURSOR_MIN_MOVE_DURATION_MS,
  CURSOR_MAX_MOVE_DURATION_MS,
  CURSOR_MIN_DRAG_DURATION_MS,
  CURSOR_MAX_DRAG_DURATION_MS,
  CURSOR_MOVE_TRAIL_HOLD_MS,
  CURSOR_MOVE_TRAIL_FADE_MS,
  CURSOR_DRAG_TRAIL_HOLD_MS,
  CURSOR_DRAG_TRAIL_FADE_MS,
  CURSOR_RIPPLE_DURATION_MS,
  CURSOR_DOUBLE_RIPPLE_DELAY_MS,
  CURSOR_PRESS_BOUNCE_MS,
  CURSOR_IDLE_HIDE_MS,
  CURSOR_FAR_DISTANCE_PX,
  CURSOR_SCROLL_AVOID_OFFSET_PX,
  CURSOR_SCROLL_REVEAL_FALLBACK_MS,
  CuaOverlayService,
} from '../overlay'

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

  it('computes draggable banner window bounds inside workArea and clamps saved position', () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 800 }
    // 默认居中悬于 workArea 底部上方 20px（天然避开 Dock）
    expect(computeBannerWindowBounds(workArea)).toEqual({
      x: Math.round((1440 - BANNER_WIN_WIDTH) / 2),
      y: 25 + 800 - BANNER_WIN_HEIGHT - 20,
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

  it('computes interactive banner pill rect excluding upper subtitle area and side transparent padding', () => {
    const winBounds = { x: 360, y: 657, width: BANNER_WIN_WIDTH, height: BANNER_WIN_HEIGHT }
    const pillRect = computeBannerPillScreenRect(winBounds)
    expect(pillRect).toEqual({
      x: 360 + (BANNER_WIN_WIDTH - BANNER_PILL_MAX_WIDTH) / 2,
      y: 657 + BANNER_WIN_HEIGHT - BANNER_PILL_BOTTOM_PADDING - BANNER_PILL_HEIGHT,
      width: BANNER_PILL_MAX_WIDTH,
      height: BANNER_PILL_HEIGHT,
    })
    // 字幕区（窗口上半部）和左右透明留白均不在胶囊交互区内
    expect(isPointInRect({ x: 360 + 360, y: 657 + 30 }, pillRect)).toBe(false)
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
    expect(html).toContain('width: min(368px, calc(100vw - 24px))')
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

  it('keeps bottom pill anchored when expanding banner window height for ask card', () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 800 }
    const compact = computeBannerWindowBounds(workArea, { x: 200, y: 500 }, BANNER_WIN_HEIGHT)
    const expanded = computeBannerWindowBounds(workArea, { x: 200, y: 500 }, BANNER_ASK_WIN_HEIGHT)
    expect(compact.y + compact.height).toBe(expanded.y + expanded.height)
    expect(expanded.height).toBe(BANNER_ASK_WIN_HEIGHT)

    const pillRect = computeBannerPillScreenRect(expanded)
    const askRect = computeBannerAskCardScreenRect(expanded, 180)
    expect(askRect.width).toBe(BANNER_ASK_CARD_MAX_WIDTH)
    expect(askRect.y + askRect.height).toBe(pillRect.y - BANNER_ASK_CARD_GAP)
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
  it('evaluates easeNaturalMove asymmetric S-curve, easeOutCubic, and quadratic bezier accurately', () => {
    expect(easeOutCubic(-0.2)).toBe(0)
    expect(easeOutCubic(0)).toBe(0)
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 5)
    expect(easeOutCubic(1)).toBe(1)
    expect(easeOutCubic(1.5)).toBe(1)

    // 非对称 S 型加减速：两端柔和起步/收尾，中前段轻快推进，末段拉长平滑减速
    expect(easeNaturalMove(-0.2)).toBe(0)
    expect(easeNaturalMove(0)).toBe(0)
    expect(easeNaturalMove(1)).toBe(1)
    expect(easeNaturalMove(1.5)).toBe(1)
    const s05 = easeNaturalMove(0.05)
    const s15 = easeNaturalMove(0.15)
    const s35 = easeNaturalMove(0.35)
    const s50 = easeNaturalMove(0.5)
    const s80 = easeNaturalMove(0.8)
    const s95 = easeNaturalMove(0.95)
    expect(s05).toBeLessThan(0.05)
    expect(s35).toBeGreaterThan(0.35)
    expect(s50).toBeGreaterThan(0.5)
    expect(s50).toBeLessThan(0.75)
    // 末段明显减速对准（最后 5% 时间位移小于 5%）
    expect(1 - s95).toBeLessThan(0.03)
    // 单调递增
    expect(s05).toBeLessThan(s15)
    expect(s15).toBeLessThan(s35)
    expect(s35).toBeLessThan(s50)
    expect(s50).toBeLessThan(s80)
    expect(s80).toBeLessThan(s95)

    const p0 = { x: 0, y: 0 }
    const p1 = { x: 50, y: 100 }
    const p2 = { x: 100, y: 0 }
    expect(evalQuadraticBezier(p0, p1, p2, 0)).toEqual({ x: 0, y: 0 })
    expect(evalQuadraticBezier(p0, p1, p2, 0.5)).toEqual({ x: 50, y: 50 })
    expect(evalQuadraticBezier(p0, p1, p2, 1)).toEqual({ x: 100, y: 0 })
  })

  it('caps move and drag durations within configured budgets', () => {
    expect(computeCursorDurationMs(0, 'move')).toBe(CURSOR_MIN_MOVE_DURATION_MS)
    expect(computeCursorDurationMs(5000, 'move')).toBe(CURSOR_MAX_MOVE_DURATION_MS)
    expect(computeCursorDurationMs(0, 'drag')).toBe(CURSOR_MIN_DRAG_DURATION_MS)
    expect(computeCursorDurationMs(5000, 'drag')).toBe(CURSOR_MAX_DRAG_DURATION_MS)
    expect(computeCursorDurationMs(400, 'idle')).toBe(0)
    expect(computeCursorDurationMs(400, 'move', 9999)).toBe(600)
    expect(computeCursorDurationMs(400, 'move', -20)).toBe(0)
  })

  it('uses exact straight midpoint control point for both move and drag paths', () => {
    const from = { x: 100, y: 200 }
    const to = { x: 500, y: 200 }
    const moveCtrl = computeQuadraticControlPoint(from, to, false)
    const dragCtrl = computeQuadraticControlPoint(from, to, true)
    expect(moveCtrl).toEqual({ x: 300, y: 200 })
    expect(dragCtrl).toEqual({ x: 300, y: 200 })
    expect(computeQuadraticControlPoint({ x: 10, y: 10 }, { x: 13, y: 12 }, false)).toEqual({ x: 11.5, y: 11 })
  })

  it('plans fade-in short entry on first appearance, cross-display, stale, and ultra-long distance', () => {
    const display1 = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }
    const display2 = { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 } }
    const now = 100_000

    // 首次出现
    const first = planCursorMotion({ x: 500, y: 400, action: 'click' }, null, display1, now)!
    expect(first.entryMode).toBe('fade_in_short')
    expect(first.distancePx).toBeGreaterThan(60)
    expect(first.distancePx).toBeLessThan(150)
    expect(first.durationMs).toBeGreaterThanOrEqual(CURSOR_MIN_MOVE_DURATION_MS)
    expect(first.durationMs).toBeLessThanOrEqual(CURSOR_MAX_MOVE_DURATION_MS)
    expect(first.trailHoldMs).toBe(CURSOR_MOVE_TRAIL_HOLD_MS)
    expect(first.trailFadeMs).toBe(CURSOR_MOVE_TRAIL_FADE_MS)
    expect(CURSOR_MIN_MOVE_DURATION_MS).toBe(260)
    expect(CURSOR_MAX_MOVE_DURATION_MS).toBe(460)
    expect(CURSOR_MOVE_TRAIL_HOLD_MS).toBe(120)
    expect(CURSOR_MOVE_TRAIL_FADE_MS - CURSOR_MOVE_TRAIL_HOLD_MS).toBe(750)
    expect(CURSOR_IDLE_HIDE_MS).toBe(18_000)

    // 连续移动
    const prev = { x: 500, y: 400, displayId: 1, updatedAt: now - 500 }
    const continuous = planCursorMotion({ x: 760, y: 460, action: 'move' }, prev, display1, now)!
    expect(continuous.entryMode).toBe('continuous')
    expect(continuous.from).toEqual({ x: 500, y: 400 })
    expect(continuous.to).toEqual({ x: 760, y: 460 })

    // 跨显示器
    const cross = planCursorMotion({ x: 1800, y: 300, action: 'click' }, prev, display2, now)!
    expect(cross.entryMode).toBe('cross_display')
    expect(cross.from.x).toBeGreaterThanOrEqual(display2.bounds.x)
    expect(cross.distancePx).toBeLessThan(150)

    // 同屏超长距离
    const far = planCursorMotion({ x: 500 + CURSOR_FAR_DISTANCE_PX + 200, y: 400 }, prev, display1, now)!
    expect(far.entryMode).toBe('fade_in_short')
    expect(far.distancePx).toBeLessThan(150)

    // 非持续会话超过空闲淡出时间
    const stalePrev = { x: 500, y: 400, displayId: 1, updatedAt: now - CURSOR_IDLE_HIDE_MS - 100 }
    const stale = planCursorMotion({ x: 600, y: 450 }, stalePrev, display1, now)!
    expect(stale.entryMode).toBe('fade_in_short')

    // 持续会话常驻光标即使空闲很久也从原停靠点连续滑出
    const keptAlive = planCursorMotion({ x: 600, y: 450 }, stalePrev, display1, now, true)!
    expect(keptAlive.entryMode).toBe('continuous')
    expect(keptAlive.from).toEqual({ x: 500, y: 400 })

    // 显式起点拖拽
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
    expect(drag.color).toBe('blue')
    expect(drag.trailHoldMs).toBe(CURSOR_DRAG_TRAIL_HOLD_MS)
    expect(drag.trailFadeMs).toBe(CURSOR_DRAG_TRAIL_FADE_MS)
    expect(drag.durationMs).toBeGreaterThanOrEqual(CURSOR_MIN_DRAG_DURATION_MS)
    expect(drag.durationMs).toBeLessThanOrEqual(CURSOR_MAX_DRAG_DURATION_MS)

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

  it('includes layered virtual cursor SVG, straight trails, natural easing, scroll temp-hide/reveal hooks, and reduced motion in overlay html without innerHTML', () => {
    const html = buildOverlayHtml()
    expect(html).toContain('id="annotations-layer"')
    expect(html).toContain('id="cursor-layer"')
    expect(html).toContain('id="cursor-drop-shadow"')
    expect(html).toContain('window.__cuaCursorMove')
    expect(html).toContain('window.__cuaCursorReveal')
    expect(html).toContain('window.__cuaCursorFade')
    expect(html).toContain('window.__cuaCursorClear')
    expect(html).toContain('window.__cuaOverlayClearAnnotations')
    expect(html).toContain('easeNaturalMove')
    expect(html).toContain('scroll-hidden')
    expect(html).toContain(" ' L ' + targetPos.x + ' ' + targetPos.y")
    expect(html).not.toContain('CURSOR_SCROLL_AVOID_OFFSET')
    expect(html).not.toContain(" ' Q ' + ctrlPos.x")
    expect(html).toContain('cursorRipple')
    expect(html).toContain(`cursorRipple ${CURSOR_RIPPLE_DURATION_MS}ms`)
    expect(html).toContain(`animation-delay: ${CURSOR_DOUBLE_RIPPLE_DELAY_MS}ms`)
    expect(html).toContain(`cursorPressBounce ${CURSOR_PRESS_BOUNCE_MS}ms`)
    expect(html).toContain('cursorIdleBreath')
    expect(html).toContain('cursor-idle-halo')
    expect(html).toContain('cursorPressBounce')
    expect(html).toContain('cursorHoverBreath')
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

  it('sets content protection & pass-through, retains non-persistent cursor for 18s, and resets cleanly on clear/endPersistentSession', async () => {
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

    // 6s 内绝不会淡出或隐藏
    vi.advanceTimersByTime(6_500)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()

    // 非持续单次动作在满 18s 后自动淡出并清空隐藏窗口
    vi.advanceTimersByTime(CURSOR_IDLE_HIDE_MS - 6_500 - 100)
    expect(
      win.executeJavaScript.mock.calls.some(([code]) => String(code).includes('__cuaCursorFade'))
    ).toBe(true)
    vi.advanceTimersByTime(150)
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

    // 推进到虚拟光标满 6s 空闲，窗口此时才应隐藏
    vi.advanceTimersByTime(CURSOR_IDLE_HIDE_MS)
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
})
