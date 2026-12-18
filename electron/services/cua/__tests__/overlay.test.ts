import { describe, it, expect } from 'vitest'
import {
  normalizeAnnotations,
  clampDurationMs,
  computeBannerBottomPx,
  computeBannerWindowBounds,
  buildOverlayHtml,
  buildBannerHtml,
  DEFAULT_ANNOTATION_DURATION_MS,
  BANNER_WIN_WIDTH,
  BANNER_WIN_HEIGHT,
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

  it('builds compact single-line draggable banner html with drag/stop signals, render/fade hooks and no innerHTML', () => {
    const html = buildBannerHtml()
    expect(html).toContain('drag-start')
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
    expect(html).not.toContain('innerHTML')
  })
})
