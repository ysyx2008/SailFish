import { describe, expect, it, vi } from 'vitest'
import {
  ANNOTATION_COLORS,
  AnnotationStore,
  clampMosaicStrokeWidth,
  MOSAIC_STROKE_MAX,
  MOSAIC_STROKE_MIN,
  MOSAIC_STROKE_WIDTH,
  renderAnnotations,
  type Canvas2DLike,
} from '../screenshot-annotations'

function createFakeCanvasContext(): Canvas2DLike & {
  strokeRectCalls: Array<[number, number, number, number]>
  strokeCount: number
  fillCount: number
} {
  const strokeRectCalls: Array<[number, number, number, number]> = []
  const ctx = {
    strokeRectCalls,
    strokeCount: 0,
    fillCount: 0,
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(() => { ctx.strokeCount += 1 }),
    fill: vi.fn(() => { ctx.fillCount += 1 }),
    strokeRect: vi.fn((x: number, y: number, w: number, h: number) => {
      strokeRectCalls.push([x, y, w, h])
    }),
  }
  return ctx
}

describe('AnnotationStore', () => {
  it('绘制矩形、箭头、画笔并支持撤销与清空', () => {
    const store = new AnnotationStore()
    expect(store.hasAnnotations()).toBe(false)

    // 矩形
    store.begin('rect', ANNOTATION_COLORS[0], { x: 100, y: 100 })
    expect(store.isDrawing()).toBe(true)
    store.update({ x: 200, y: 160 })
    expect(store.allForRender()).toHaveLength(1)
    expect(store.commit({ x: 200, y: 160 })).toBe(true)
    expect(store.count).toBe(1)

    // 箭头
    store.begin('arrow', ANNOTATION_COLORS[1], { x: 120, y: 120 })
    store.commit({ x: 240, y: 200 })
    expect(store.count).toBe(2)

    // 自由画笔
    store.begin('pen', ANNOTATION_COLORS[2], { x: 10, y: 10 })
    store.update({ x: 20, y: 20 })
    store.update({ x: 35, y: 30 })
    expect(store.commit()).toBe(true)
    expect(store.count).toBe(3)

    // 撤销逐条回退
    expect(store.undo()).toBe(true)
    expect(store.count).toBe(2)
    expect(store.committed().map((i) => i.kind)).toEqual(['rect', 'arrow'])

    store.clear()
    expect(store.count).toBe(0)
    expect(store.undo()).toBe(false)
  })

  it('过短的误点不入栈，但马赛克打码支持单点盖住小范围隐私', () => {
    const store = new AnnotationStore()
    store.begin('rect', ANNOTATION_COLORS[0], { x: 50, y: 50 })
    expect(store.commit({ x: 51, y: 51 })).toBe(false)
    expect(store.count).toBe(0)

    store.begin('pen', ANNOTATION_COLORS[0], { x: 50, y: 50 })
    expect(store.commit({ x: 50, y: 50 })).toBe(false)
    expect(store.count).toBe(0)

    // 马赛克原地轻点也有效，且保留指定画笔大小
    store.begin('mosaic', ANNOTATION_COLORS[0], { x: 80, y: 80 }, 36)
    expect(store.commit({ x: 80, y: 80 })).toBe(true)
    expect(store.count).toBe(1)
    expect(store.committed()[0].kind).toBe('mosaic')
    expect(store.committed()[0].strokeWidth).toBe(36)
  })

  it('clampMosaicStrokeWidth 限制画笔直径在合理范围内', () => {
    expect(clampMosaicStrokeWidth(2)).toBe(MOSAIC_STROKE_MIN)
    expect(clampMosaicStrokeWidth(160)).toBe(MOSAIC_STROKE_MAX)
    expect(clampMosaicStrokeWidth(56.4)).toBe(56)
    expect(clampMosaicStrokeWidth(Number.NaN)).toBe(MOSAIC_STROKE_WIDTH)
  })
})

describe('renderAnnotations', () => {
  it('按操作先后顺序穿插调用马赛克钩子与矢量绘制', () => {
    const store = new AnnotationStore()
    store.begin('mosaic', '#ff3b30', { x: 110, y: 110 })
    store.update({ x: 180, y: 110 })
    store.commit()
    store.begin('rect', '#ff3b30', { x: 120, y: 105 })
    store.commit({ x: 190, y: 135 })

    const order: string[] = []
    const ctx = createFakeCanvasContext()
    const origStrokeRect = ctx.strokeRect
    ctx.strokeRect = vi.fn((x: number, y: number, w: number, h: number) => {
      order.push('rect')
      origStrokeRect(x, y, w, h)
    })

    renderAnnotations(ctx, store.committed(), {
      offsetX: 100,
      offsetY: 100,
      scaleX: 2,
      scaleY: 2,
      drawMosaic: (item, helpers) => {
        order.push(`mosaic:${helpers.tx(item.points[0].x)},${helpers.ty(item.points[0].y)}`)
      },
    })

    expect(order).toEqual(['mosaic:20,20', 'rect'])
  })
  it('按偏移与缩放比精确映射到原生裁剪画布坐标', () => {
    const store = new AnnotationStore()
    store.begin('rect', '#ff3b30', { x: 150, y: 120 })
    store.commit({ x: 250, y: 180 })
    store.begin('arrow', '#0a84ff', { x: 120, y: 110 })
    store.commit({ x: 200, y: 160 })

    const ctx = createFakeCanvasContext()
    // 选区从 (100, 100) 开始，2x Retina
    renderAnnotations(ctx, store.committed(), {
      offsetX: 100,
      offsetY: 100,
      scaleX: 2,
      scaleY: 2,
    })

    // 矩形 (150-100)*2=100, (120-100)*2=40, 100*2=200, 60*2=120
    expect(ctx.strokeRectCalls).toEqual([[100, 40, 200, 120]])
    // 箭头由 1 次杆身 stroke + 1 次实心三角 fill 组成
    expect(ctx.strokeCount).toBe(1)
    expect(ctx.fillCount).toBe(1)
  })
})
