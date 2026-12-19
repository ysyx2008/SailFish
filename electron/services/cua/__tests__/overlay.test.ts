import { describe, it, expect } from 'vitest'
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
