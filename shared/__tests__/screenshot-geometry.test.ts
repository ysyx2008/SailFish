import { describe, expect, it } from 'vitest'
import {
  isEmptySelection,
  normalizeSelection,
  selectionSizeLabel,
  selectionToNativeCrop,
} from '../screenshot-geometry'

describe('normalizeSelection', () => {
  it('任意方向拖拽得到同一个矩形', () => {
    const a = normalizeSelection({ x: 100, y: 80 }, { x: 300, y: 240 })
    const b = normalizeSelection({ x: 300, y: 240 }, { x: 100, y: 80 })
    const c = normalizeSelection({ x: 300, y: 80 }, { x: 100, y: 240 })
    expect(a).toEqual({ x: 100, y: 80, width: 200, height: 160 })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('原地点击是零尺寸矩形', () => {
    expect(normalizeSelection({ x: 5, y: 5 }, { x: 5, y: 5 })).toEqual({ x: 5, y: 5, width: 0, height: 0 })
  })
})

describe('isEmptySelection', () => {
  it('null / undefined / 过小都算空', () => {
    expect(isEmptySelection(null)).toBe(true)
    expect(isEmptySelection(undefined)).toBe(true)
    expect(isEmptySelection({ x: 0, y: 0, width: 3, height: 100 })).toBe(true)
    expect(isEmptySelection({ x: 0, y: 0, width: 100, height: 3 })).toBe(true)
    expect(isEmptySelection({ x: 0, y: 0, width: 100, height: 100 })).toBe(false)
  })
})

describe('selectionToNativeCrop', () => {
  it('无选区或空选区 → 整幅位图', () => {
    const dip = { width: 1920, height: 1080 }
    const img = { width: 1920, height: 1080 }
    expect(selectionToNativeCrop(null, dip, img)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
    expect(selectionToNativeCrop({ x: 10, y: 10, width: 1, height: 1 }, dip, img)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })

  it('scaleFactor=1 时 1:1 对应', () => {
    const crop = selectionToNativeCrop(
      { x: 100, y: 50, width: 400, height: 300 },
      { width: 1920, height: 1080 },
      { width: 1920, height: 1080 },
    )
    expect(crop).toEqual({ x: 100, y: 50, width: 400, height: 300 })
  })

  it('scaleFactor=2（Retina）时坐标与尺寸翻倍', () => {
    const crop = selectionToNativeCrop(
      { x: 100, y: 50, width: 400, height: 300 },
      { width: 1440, height: 900 },
      { width: 2880, height: 1800 },
    )
    expect(crop).toEqual({ x: 200, y: 100, width: 800, height: 600 })
  })

  it('scaleFactor=1.5 时按真实比值换算并取整到像素', () => {
    const crop = selectionToNativeCrop(
      { x: 101, y: 51, width: 200, height: 100 },
      { width: 1920, height: 1080 },
      { width: 2880, height: 1620 },
    )
    // x0=floor(101*1.5)=151, x1=ceil(301*1.5)=452 → 301；y0=floor(76.5)=76, y1=ceil(151*1.5)=227 → 151
    expect(crop).toEqual({ x: 151, y: 76, width: 301, height: 151 })
  })

  it('选区越出显示器边界时夹回位图内', () => {
    const crop = selectionToNativeCrop(
      { x: -20, y: 1000, width: 200, height: 200 },
      { width: 1920, height: 1080 },
      { width: 1920, height: 1080 },
    )
    expect(crop.x).toBe(0)
    expect(crop.y).toBe(1000)
    expect(crop.height).toBe(80)
    expect(crop.x + crop.width).toBeLessThanOrEqual(1920)
    expect(crop.y + crop.height).toBeLessThanOrEqual(1080)
  })

  it('位图实际尺寸与 DIP×名义倍率对不齐时以实际尺寸为准', () => {
    // 如 125% 缩放：DIP 1536×864，位图 1920×1080（比值 1.25）
    const crop = selectionToNativeCrop(
      { x: 768, y: 432, width: 768, height: 432 },
      { width: 1536, height: 864 },
      { width: 1920, height: 1080 },
    )
    expect(crop).toEqual({ x: 960, y: 540, width: 960, height: 540 })
  })
})

describe('selectionSizeLabel', () => {
  it('显示原生像素尺寸', () => {
    expect(
      selectionSizeLabel({ x: 0, y: 0, width: 640, height: 360 }, { width: 1440, height: 900 }, { width: 2880, height: 1800 }),
    ).toBe('1280 × 720')
  })
})
