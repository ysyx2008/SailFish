import { describe, it, expect } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import {
  applyCoordinateRulerToDataUrl,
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

  it('overlays ruler without changing image dimensions (zero coordinate offset)', async () => {
    const raw = await makeSolidPngDataUrl(640, 400, '#ffffff')
    const ruled = await applyCoordinateRulerToDataUrl(raw)

    expect(ruled).not.toBe(raw)
    expect(ruled.startsWith('data:image/png;base64,')).toBe(true)

    const parsed = parseImageDataUrl(ruled)
    expect(parsed).not.toBeNull()
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(640)
    expect(img.height).toBe(400)
  })

  it('supports custom coordBox for cua_zoom regions while preserving dimensions', async () => {
    const raw = await makeSolidPngDataUrl(480, 300, '#0f172a')
    const ruled = await applyCoordinateRulerToDataUrl(raw, {
      coordBox: { x1: 420, y1: 60, x2: 740, y2: 260 },
    })

    expect(ruled).not.toBe(raw)
    const parsed = parseImageDataUrl(ruled)
    const img = await loadImage(parsed!.buffer)
    expect(img.width).toBe(480)
    expect(img.height).toBe(300)
  })

  it('returns raw image unchanged for tiny images or invalid data URLs', async () => {
    const tiny = await makeSolidPngDataUrl(60, 40)
    expect(await applyCoordinateRulerToDataUrl(tiny)).toBe(tiny)
    expect(await applyCoordinateRulerToDataUrl('invalid')).toBe('invalid')
  })
})
