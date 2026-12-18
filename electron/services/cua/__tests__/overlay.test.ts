import { describe, it, expect } from 'vitest'
import {
  normalizeAnnotations,
  clampDurationMs,
  computeBannerBottomPx,
  buildOverlayHtml,
  DEFAULT_ANNOTATION_DURATION_MS,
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

  it('builds self-contained overlay html with render, fade, and banner tone hooks and no innerHTML', () => {
    const html = buildOverlayHtml()
    expect(html).toContain('window.__cuaOverlayRender')
    expect(html).toContain('window.__cuaOverlayFade')
    expect(html).toContain('bannerTone')
    expect(html).toContain('bannerBottomPx')
    expect(html).not.toContain('innerHTML')
  })
})
