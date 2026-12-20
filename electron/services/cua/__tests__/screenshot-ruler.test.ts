import { describe, it, expect } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import {
  applyCoordinateRulerToDataUrl,
  computeScreenshotMeanDiff,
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

  it('returns original screenshot unchanged without ruler margins when clickMarker is omitted', async () => {
    const raw = await makeSolidPngDataUrl(640, 400, '#ffffff')
    const result = await applyCoordinateRulerToDataUrl(raw)
    expect(result).toBe(raw)

    const zoomResult = await applyCoordinateRulerToDataUrl(raw, {
      coordBox: { x1: 420, y1: 60, x2: 740, y2: 260 },
    })
    expect(zoomResult).toBe(raw)
  })

  it('returns raw image unchanged for tiny images or invalid data URLs', async () => {
    const tiny = await makeSolidPngDataUrl(60, 40)
    expect(await applyCoordinateRulerToDataUrl(tiny, { clickMarker: { x: 10, y: 10 } })).toBe(tiny)
    expect(await applyCoordinateRulerToDataUrl('invalid', { clickMarker: { x: 10, y: 10 } })).toBe('invalid')
  })

  it('draws hollow red crosshair clickMarker on exact W×H original image without shifting origin', async () => {
    const raw = await makeSolidPngDataUrl(640, 400, '#ffffff')
    const marked = await applyCoordinateRulerToDataUrl(raw, {
      clickMarker: { x: 240, y: 180 },
    })

    expect(marked).not.toBe(raw)
    const parsed = parseImageDataUrl(marked)
    expect(parsed).not.toBeNull()
    expect(parsed?.mimeType).toBe('image/jpeg')
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(640)
    expect(img.height).toBe(400)

    const canvas = createCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)

    // 顶部标签栏区域 (100, 15) 保持纯白零遮挡（允许 JPEG 有损压缩极轻微误差）
    const tabArea = ctx.getImageData(100, 15, 1, 1).data
    expect(tabArea[0]).toBeGreaterThanOrEqual(250)
    expect(tabArea[1]).toBeGreaterThanOrEqual(250)
    expect(tabArea[2]).toBeGreaterThanOrEqual(250)

    // 落点正中心 (240, 180) 保持留空近白未遮挡（紧邻红十字细线，允许 JPEG 8×8 DCT 块轻微振铃）
    const center = ctx.getImageData(240, 180, 1, 1).data
    expect(center[0]).toBeGreaterThanOrEqual(230)
    expect(center[1]).toBeGreaterThanOrEqual(230)
    expect(center[2]).toBeGreaterThanOrEqual(230)
    expect(Math.abs(center[0] - center[1])).toBeLessThan(15)

    // 准星横臂 (250, 180) 处应呈现亮红色
    const arm = ctx.getImageData(250, 180, 1, 1).data
    expect(arm[0]).toBeGreaterThan(180)
    expect(arm[0] - arm[1]).toBeGreaterThan(80)
    expect(arm[0] - arm[2]).toBeGreaterThan(80)

    // 越界坐标不会抛错，原样返回
    const outOfBounds = await applyCoordinateRulerToDataUrl(raw, {
      clickMarker: { x: 9999, y: -20 },
    })
    expect(outOfBounds).toBe(raw)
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
