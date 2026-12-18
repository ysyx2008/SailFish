import { describe, it, expect } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import {
  applyCoordinateRulerToDataUrl,
  computeScreenshotMeanDiff,
  OUTSIDE_RULER_LEFT,
  OUTSIDE_RULER_TOP,
  SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD,
  SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD,
  parseImageDataUrl,
  pickRulerTickStep,
} from '../screenshot-ruler'

async function makeSolidPngDataUrl(width: number, height: number, fill = '#1e293b'): Promise<string> {
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = fill
  ctx.fillRect(0, 0, width, height)
  const buf = await canvas.encode('png')
  return `data:image/png;base64,${buf.toString('base64')}`
}

describe('screenshot-ruler', () => {
  it('picks readable tick intervals by coordinate span', () => {
    expect(pickRulerTickStep(100)).toEqual({ major: 20, minor: 10 })
    expect(pickRulerTickStep(300)).toEqual({ major: 50, minor: 25 })
    expect(pickRulerTickStep(1280)).toEqual({ major: 100, minor: 50 })
  })

  it('parses valid image data URLs and rejects invalid input', () => {
    const parsed = parseImageDataUrl('data:image/png;base64,iVBORw0KGgo=')
    expect(parsed?.mimeType).toBe('image/png')
    expect(parsed?.buffer.length).toBeGreaterThan(0)
    expect(parseImageDataUrl('not-a-data-url')).toBeNull()
  })

  it('adds outside dark ruler bars without occluding original image pixels', async () => {
    const raw = await makeSolidPngDataUrl(640, 400, '#ffffff')
    const ruled = await applyCoordinateRulerToDataUrl(raw)

    expect(ruled).not.toBe(raw)
    expect(ruled.startsWith('data:image/png;base64,')).toBe(true)

    const parsed = parseImageDataUrl(ruled)
    expect(parsed).not.toBeNull()
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(640 + OUTSIDE_RULER_LEFT)
    expect(img.height).toBe(400 + OUTSIDE_RULER_TOP)

    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)

    // 原图顶部标签栏位置 (100, 15) 保持纯白无任何刻度遮挡
    const tabArea = ctx.getImageData(OUTSIDE_RULER_LEFT + 100, OUTSIDE_RULER_TOP + 15, 1, 1).data
    expect(tabArea[0]).toBe(255)
    expect(tabArea[1]).toBe(255)
    expect(tabArea[2]).toBe(255)
  })

  it('supports custom coordBox for cua_zoom regions with outside ruler margins', async () => {
    const raw = await makeSolidPngDataUrl(480, 300, '#0f172a')
    const ruled = await applyCoordinateRulerToDataUrl(raw, {
      coordBox: { x1: 420, y1: 60, x2: 740, y2: 260 },
    })

    expect(ruled).not.toBe(raw)
    const parsed = parseImageDataUrl(ruled)
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(480 + OUTSIDE_RULER_LEFT)
    expect(img.height).toBe(300 + OUTSIDE_RULER_TOP)
  })

  it('returns raw image unchanged for tiny images or invalid data URLs', async () => {
    const tiny = await makeSolidPngDataUrl(60, 40)
    expect(await applyCoordinateRulerToDataUrl(tiny)).toBe(tiny)
    expect(await applyCoordinateRulerToDataUrl('invalid')).toBe('invalid')
  })

  it('draws hollow red crosshair clickMarker aligned with original image coordinates inside outside ruler', async () => {
    const raw = await makeSolidPngDataUrl(640, 400, '#ffffff')
    const marked = await applyCoordinateRulerToDataUrl(raw, {
      clickMarker: { x: 240, y: 180 },
    })

    const parsed = parseImageDataUrl(marked)
    expect(parsed).not.toBeNull()
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(640 + OUTSIDE_RULER_LEFT)
    expect(img.height).toBe(400 + OUTSIDE_RULER_TOP)

    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)

    // 落点正中心 (OUTSIDE_RULER_LEFT + 240, OUTSIDE_RULER_TOP + 180) 保持纯白未遮挡
    const center = ctx.getImageData(OUTSIDE_RULER_LEFT + 240, OUTSIDE_RULER_TOP + 180, 1, 1).data
    expect(center[0]).toBe(255)
    expect(center[1]).toBe(255)
    expect(center[2]).toBe(255)

    // 准星横臂 (OUTSIDE_RULER_LEFT + 250, OUTSIDE_RULER_TOP + 180) 处应呈现亮红色
    const arm = ctx.getImageData(OUTSIDE_RULER_LEFT + 250, OUTSIDE_RULER_TOP + 180, 1, 1).data
    expect(arm[0]).toBeGreaterThan(180)
    expect(arm[0] - arm[1]).toBeGreaterThan(80)
    expect(arm[0] - arm[2]).toBeGreaterThan(80)

    // 越界坐标不会抛错，保持输出尺寸不变
    const outOfBounds = await applyCoordinateRulerToDataUrl(raw, {
      clickMarker: { x: 9999, y: -20 },
    })
    const parsedOob = parseImageDataUrl(outOfBounds)
    expect(parsedOob).not.toBeNull()
  })

  it('computes near-zero diff for identical screenshots and clear diff when a narrow sidebar changes', async () => {
    const imgA = await makeSolidPngDataUrl(640, 400, '#f8fafc')
    const sameDiff = await computeScreenshotMeanDiff(imgA, imgA)
    expect(sameDiff).toEqual({ meanDiff: 0, changedRatio: 0 })

    // 模拟仅左侧窄菜单栏（约 15% 宽度）发生滚动文字变化
    const canvas = createCanvas(640, 400)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#f8fafc'
    ctx.fillRect(0, 0, 640, 400)
    ctx.fillStyle = '#1e293b'
    ctx.fillRect(20, 40, 96, 300)
    const imgB = `data:image/png;base64,${(await canvas.encode('png')).toString('base64')}`

    const sidebarDiff = await computeScreenshotMeanDiff(imgA, imgB)
    expect(sidebarDiff).not.toBeNull()
    expect(sidebarDiff!.meanDiff).toBeGreaterThan(SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD)
    expect(sidebarDiff!.changedRatio).toBeGreaterThan(SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD)

    expect(await computeScreenshotMeanDiff('invalid', imgA)).toBeNull()
  })
})
