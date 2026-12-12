/**
 * 截图框选页的极简标注引擎（纯逻辑 + Canvas 2D 矢量绘制）。
 *
 * 设计聚焦 AI 秘书场景：只做最常用的四种操作（矩形框 / 箭头 / 自由画笔 / 马赛克打码）
 * + 3 个高对比配色 + 撤销，不做重型图片编辑器的复杂滤镜与排版。
 *
 * 所有坐标均使用屏幕绝对 DIP 坐标：
 * - 用户画完标注/打码后再拖 8 个手柄微调选区边界时，已画的内容纹丝不动地
 *   钉在原屏幕内容上，不会跟着选区边缘漂移；
 * - 框选页实时预览与导出原生分辨率透明 PNG 共用同一套 renderAnnotations，
 *   严格按操作先后顺序绘制（先打码再画红框、或先画红框再打码，层级一致）。
 */
import { normalizeSelection, type DipPoint } from './screenshot-geometry'

export type AnnotationTool = 'rect' | 'arrow' | 'pen' | 'mosaic'

export const ANNOTATION_COLORS = ['#ff3b30', '#ff9f0a', '#0a84ff'] as const
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number]

/** 马赛克方块边长（DIP），在 2x Retina 上对应 20×20 物理像素，足以彻底模糊敏感信息 */
export const MOSAIC_BLOCK_DIP = 10
/** 马赛克三档预设画笔直径（DIP）：小 / 中 / 大 */
export const MOSAIC_STROKE_PRESETS = [12, 22, 36] as const
/** 马赛克默认涂抹笔宽（DIP） */
export const MOSAIC_STROKE_WIDTH = MOSAIC_STROKE_PRESETS[1]
/** 马赛克滚轮 / 键盘微调允许的最小与最大笔宽（DIP） */
export const MOSAIC_STROKE_MIN = 8
export const MOSAIC_STROKE_MAX = 64

export function clampMosaicStrokeWidth(width: number): number {
  if (!Number.isFinite(width)) return MOSAIC_STROKE_WIDTH
  return Math.min(MOSAIC_STROKE_MAX, Math.max(MOSAIC_STROKE_MIN, Math.round(width)))
}

export interface RectAnnotation {
  kind: 'rect'
  color: AnnotationColor
  strokeWidth: number
  start: DipPoint
  end: DipPoint
}

export interface ArrowAnnotation {
  kind: 'arrow'
  color: AnnotationColor
  strokeWidth: number
  start: DipPoint
  end: DipPoint
}

export interface PenAnnotation {
  kind: 'pen'
  color: AnnotationColor
  strokeWidth: number
  points: DipPoint[]
}

export interface MosaicAnnotation {
  kind: 'mosaic'
  strokeWidth: number
  points: DipPoint[]
}

export type ScreenshotAnnotation =
  | RectAnnotation
  | ArrowAnnotation
  | PenAnnotation
  | MosaicAnnotation

export interface RenderTransformHelpers {
  tx: (x: number) => number
  ty: (y: number) => number
  scaleX: number
  scaleY: number
  strokeScale: number
}

export interface RenderAnnotationsOptions {
  /** 绘制坐标系原点在屏幕 DIP 中的偏移（预览传 0；裁剪导出传 selection.x / y） */
  offsetX?: number
  offsetY?: number
  /** DIP → 目标画布像素缩放比（预览传 1；裁剪导出传 crop.width / selection.width） */
  scaleX?: number
  scaleY?: number
  /** 马赛克像素块渲染钩子（由调用方基于冻结帧马赛克缓存实现，保持本模块零 DOM 依赖） */
  drawMosaic?: (item: MosaicAnnotation, helpers: RenderTransformHelpers) => void
}

const DEFAULT_STROKE_WIDTH = 3
const MIN_SHAPE_DRAG = 3
const MIN_PEN_STEP = 1.5

function distance(a: DipPoint, b: DipPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

function isEffectiveAnnotation(item: ScreenshotAnnotation): boolean {
  if (item.kind === 'mosaic') {
    // 打码支持原地轻点一下直接盖住小范围隐私（如单个数字/小图标）
    return item.points.length >= 1
  }
  if (item.kind === 'pen') {
    if (item.points.length < 2) return false
    const first = item.points[0]
    return item.points.some((p) => distance(first, p) >= MIN_PEN_STEP)
  }
  return distance(item.start, item.end) >= MIN_SHAPE_DRAG
}

export class AnnotationStore {
  private items: ScreenshotAnnotation[] = []
  private draft: ScreenshotAnnotation | null = null

  get count(): number {
    return this.items.length
  }

  hasAnnotations(): boolean {
    return this.items.length > 0
  }

  isDrawing(): boolean {
    return this.draft !== null
  }

  allForRender(): readonly ScreenshotAnnotation[] {
    return this.draft ? [...this.items, this.draft] : this.items
  }

  committed(): readonly ScreenshotAnnotation[] {
    return this.items
  }

  begin(
    tool: AnnotationTool,
    color: AnnotationColor,
    point: DipPoint,
    strokeWidth?: number,
  ): void {
    if (tool === 'mosaic') {
      this.draft = {
        kind: 'mosaic',
        strokeWidth: strokeWidth ?? MOSAIC_STROKE_WIDTH,
        points: [point],
      }
    } else if (tool === 'pen') {
      this.draft = {
        kind: 'pen',
        color,
        strokeWidth: strokeWidth ?? DEFAULT_STROKE_WIDTH,
        points: [point],
      }
    } else {
      this.draft = {
        kind: tool,
        color,
        strokeWidth: strokeWidth ?? DEFAULT_STROKE_WIDTH,
        start: point,
        end: point,
      }
    }
  }

  update(point: DipPoint): boolean {
    if (!this.draft) return false
    if (this.draft.kind === 'pen' || this.draft.kind === 'mosaic') {
      const last = this.draft.points[this.draft.points.length - 1]
      if (!last || distance(last, point) >= MIN_PEN_STEP) {
        this.draft.points.push(point)
      }
    } else {
      this.draft.end = point
    }
    return true
  }

  commit(point?: DipPoint): boolean {
    if (!this.draft) return false
    if (point) this.update(point)
    const finished = this.draft
    this.draft = null
    if (isEffectiveAnnotation(finished)) {
      this.items.push(finished)
      return true
    }
    return false
  }

  cancelDraft(): void {
    this.draft = null
  }

  undo(): boolean {
    if (this.draft) {
      this.draft = null
      return true
    }
    if (this.items.length === 0) return false
    this.items.pop()
    return true
  }

  clear(): void {
    this.draft = null
    this.items = []
  }
}

export interface Canvas2DLike {
  save: () => void
  restore: () => void
  beginPath: () => void
  moveTo: (x: number, y: number) => void
  lineTo: (x: number, y: number) => void
  closePath: () => void
  stroke: () => void
  fill: () => void
  strokeRect: (x: number, y: number, w: number, h: number) => void
  strokeStyle: string | CanvasGradient | CanvasPattern
  fillStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  lineCap: CanvasLineCap
  lineJoin: CanvasLineJoin
}

function drawArrow(
  ctx: Canvas2DLike,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  lineWidth: number,
): void {
  const dx = x1 - x0
  const dy = y1 - y0
  const len = Math.hypot(dx, dy)
  if (len < 1) return

  const angle = Math.atan2(dy, dx)
  const headLength = Math.min(Math.max(lineWidth * 4.5, 12), len * 0.48)
  const headHalfAngle = Math.PI / 6.5

  // 杆身在箭头底座前收一点，避免圆头从尖端露出来
  const shaftEndX = x1 - Math.cos(angle) * (headLength * 0.65)
  const shaftEndY = y1 - Math.sin(angle) * (headLength * 0.65)

  ctx.beginPath()
  ctx.moveTo(x0, y0)
  ctx.lineTo(shaftEndX, shaftEndY)
  ctx.stroke()

  const leftX = x1 - headLength * Math.cos(angle - headHalfAngle)
  const leftY = y1 - headLength * Math.sin(angle - headHalfAngle)
  const rightX = x1 - headLength * Math.cos(angle + headHalfAngle)
  const rightY = y1 - headLength * Math.sin(angle + headHalfAngle)

  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(leftX, leftY)
  ctx.lineTo(rightX, rightY)
  ctx.closePath()
  ctx.fill()
}

/** 渲染标注列表到目标 2D 画布（预览与高分裁剪导出共用） */
export function renderAnnotations(
  ctx: Canvas2DLike,
  annotations: readonly ScreenshotAnnotation[],
  options: RenderAnnotationsOptions = {},
): void {
  if (annotations.length === 0) return
  const offsetX = options.offsetX ?? 0
  const offsetY = options.offsetY ?? 0
  const scaleX = options.scaleX ?? 1
  const scaleY = options.scaleY ?? 1
  const strokeScale = (scaleX + scaleY) / 2

  const tx = (x: number) => (x - offsetX) * scaleX
  const ty = (y: number) => (y - offsetY) * scaleY
  const helpers: RenderTransformHelpers = { tx, ty, scaleX, scaleY, strokeScale }

  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  for (const item of annotations) {
    if (item.kind === 'mosaic') {
      options.drawMosaic?.(item, helpers)
      continue
    }

    const lineWidth = Math.max(1.5, item.strokeWidth * strokeScale)
    ctx.strokeStyle = item.color
    ctx.fillStyle = item.color
    ctx.lineWidth = lineWidth

    if (item.kind === 'rect') {
      const rect = normalizeSelection(item.start, item.end)
      ctx.strokeRect(
        tx(rect.x),
        ty(rect.y),
        rect.width * scaleX,
        rect.height * scaleY,
      )
    } else if (item.kind === 'arrow') {
      drawArrow(ctx, tx(item.start.x), ty(item.start.y), tx(item.end.x), ty(item.end.y), lineWidth)
    } else if (item.kind === 'pen' && item.points.length >= 2) {
      ctx.beginPath()
      ctx.moveTo(tx(item.points[0].x), ty(item.points[0].y))
      for (let i = 1; i < item.points.length; i++) {
        ctx.lineTo(tx(item.points[i].x), ty(item.points[i].y))
      }
      ctx.stroke()
    }
  }

  ctx.restore()
}
