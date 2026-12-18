import { createLogger } from '../../utils/logger'

const log = createLogger('CuaScreenshotRuler')

export interface RulerCoordBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface RulerClickMarker {
  x: number
  y: number
  label?: string
}

export interface ScreenshotDiffResult {
  /** 缩略采样图 RGB 通道平均绝对差（0–255） */
  meanDiff: number
  /** 明显变化像素（单像素 RGB 平均差 > 12）占比（0–1） */
  changedRatio: number
}

export const SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD = 0.6
export const SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD = 0.005

export interface RulerTickStep {
  major: number
  minor: number
}

type NapiCanvasModule = typeof import('@napi-rs/canvas')

let canvasModulePromise: Promise<NapiCanvasModule | null> | null = null

async function loadCanvasModule(): Promise<NapiCanvasModule | null> {
  if (!canvasModulePromise) {
    canvasModulePromise = import('@napi-rs/canvas').catch((err) => {
      log.warn('Failed to load @napi-rs/canvas for screenshot ruler, falling back to raw image:', err)
      return null
    })
  }
  return canvasModulePromise
}

/**
 * 根据坐标跨度选择合适的刻度间隔，保证整窗截图与局部放大图都清爽易读。
 */
export function pickRulerTickStep(span: number): RulerTickStep {
  if (!Number.isFinite(span) || span <= 0) return { major: 100, minor: 50 }
  if (span <= 140) return { major: 20, minor: 10 }
  if (span <= 360) return { major: 50, minor: 25 }
  return { major: 100, minor: 50 }
}

/**
 * 解析 data:image/...;base64,... 结构。
 */
export function parseImageDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  if (typeof dataUrl !== 'string') return null
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim())
  if (!match) return null
  const mimeType = match[1].toLowerCase()
  const base64 = match[2].replace(/\s+/g, '')
  if (!base64) return null
  try {
    return { mimeType, buffer: Buffer.from(base64, 'base64') }
  } catch {
    return null
  }
}

function drawClickCrosshairMarker(
  ctx: ReturnType<NapiCanvasModule['createCanvas']>['getContext'] extends (...args: any[]) => infer R ? R : any,
  marker: RulerClickMarker,
  imgWidth: number,
  imgHeight: number
): void {
  if (
    !Number.isFinite(marker.x) ||
    !Number.isFinite(marker.y) ||
    marker.x < 0 ||
    marker.y < 0 ||
    marker.x > imgWidth ||
    marker.y > imgHeight
  ) {
    return
  }
  const cx = Math.round(marker.x) + 0.5
  const cy = Math.round(marker.y) + 0.5
  const rInner = 5
  const rCircle = 11
  const rOuter = 17

  ctx.save()
  ctx.lineCap = 'round'

  const drawStrokePass = (strokeStyle: string, lineWidth: number): void => {
    ctx.strokeStyle = strokeStyle
    ctx.lineWidth = lineWidth
    ctx.beginPath()
    ctx.arc(cx, cy, rCircle, 0, Math.PI * 2)
    ctx.moveTo(cx - rOuter, cy)
    ctx.lineTo(cx - rInner, cy)
    ctx.moveTo(cx + rInner, cy)
    ctx.lineTo(cx + rOuter, cy)
    ctx.moveTo(cx, cy - rOuter)
    ctx.lineTo(cx, cy - rInner)
    ctx.moveTo(cx, cy + rInner)
    ctx.lineTo(cx, cy + rOuter)
    ctx.stroke()
  }

  // 深色柔底 + 亮红细准星，中心留空不遮挡落点文字
  drawStrokePass('rgba(15, 23, 42, 0.72)', 2.8)
  drawStrokePass('rgba(239, 68, 68, 0.96)', 1.4)

  const labelText = marker.label?.trim() || `(${Math.round(marker.x)}, ${Math.round(marker.y)})`
  ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
  const textW = Math.ceil(ctx.measureText(labelText).width)
  const padX = 4
  const boxW = textW + padX * 2
  const boxH = 14
  const offset = rOuter + 4
  const placeLeft = marker.x + offset + boxW > imgWidth - 6
  const placeTop = marker.y + offset + boxH > imgHeight - 6
  const boxX = Math.max(4, Math.min(imgWidth - boxW - 4, Math.round(placeLeft ? marker.x - offset - boxW : marker.x + offset)))
  const boxY = Math.max(4, Math.min(imgHeight - boxH - 4, Math.round(placeTop ? marker.y - offset - boxH : marker.y + offset)))

  ctx.fillStyle = 'rgba(15, 23, 42, 0.78)'
  ctx.strokeStyle = 'rgba(239, 68, 68, 0.88)'
  ctx.lineWidth = 1
  ctx.beginPath()
  const r = 3
  ctx.moveTo(boxX + r, boxY)
  ctx.lineTo(boxX + boxW - r, boxY)
  ctx.quadraticCurveTo(boxX + boxW, boxY, boxX + boxW, boxY + r)
  ctx.lineTo(boxX + boxW, boxY + boxH - r)
  ctx.quadraticCurveTo(boxX + boxW, boxY + boxH, boxX + boxW - r, boxY + boxH)
  ctx.lineTo(boxX + r, boxY + boxH)
  ctx.quadraticCurveTo(boxX, boxY + boxH, boxX, boxY + boxH - r)
  ctx.lineTo(boxX, boxY + r)
  ctx.quadraticCurveTo(boxX, boxY, boxX + r, boxY)
  ctx.closePath()
  ctx.fill()
  ctx.stroke()

  ctx.fillStyle = 'rgba(254, 242, 242, 0.96)'
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(labelText, boxX + padX, boxY + boxH / 2 + 0.3)
  ctx.restore()
}

/**
 * 保持原图像素尺寸 W×H 与 (0, 0) 原点不变（不叠加外置或内嵌标尺，避免平移原点引发 VLM 视觉定位偏移或遮挡顶栏）：
 * - 未传入 clickMarker 时零开销直接返回原图 dataUrl。
 * - 点击跟进截图传入有效 clickMarker 时，在原图落点处叠加中心留空的红色细十字准星与坐标标签。
 */
export async function applyCoordinateRulerToDataUrl(
  dataUrl: string,
  options?: { coordBox?: RulerCoordBox; clickMarker?: RulerClickMarker }
): Promise<string> {
  const marker = options?.clickMarker
  if (!marker || !Number.isFinite(marker.x) || !Number.isFinite(marker.y)) {
    return dataUrl
  }

  const parsed = parseImageDataUrl(dataUrl)
  if (!parsed) return dataUrl

  const canvasMod = await loadCanvasModule()
  if (!canvasMod) return dataUrl

  try {
    const img = await canvasMod.loadImage(parsed.buffer)
    const width = img.width
    const height = img.height
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 120 ||
      height < 80 ||
      marker.x < 0 ||
      marker.y < 0 ||
      marker.x > width ||
      marker.y > height
    ) {
      return dataUrl
    }

    const canvas = canvasMod.createCanvas(width, height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0, width, height)
    drawClickCrosshairMarker(ctx, marker, width, height)

    const isJpeg = parsed.mimeType === 'image/jpeg' || parsed.mimeType === 'image/jpg'
    const encoded = isJpeg ? await canvas.encode('jpeg', 88) : await canvas.encode('png')
    const outMime = isJpeg ? 'image/jpeg' : 'image/png'
    return `data:${outMime};base64,${encoded.toString('base64')}`
  } catch (err) {
    log.debug('Failed to apply click marker to screenshot:', err)
    return dataUrl
  }
}

/**
 * 极轻量比较两张截图的画面差异（各自缩放到 64×64 后计算 RGB 平均绝对差与变化像素占比）。
 * 用于检测滚动等操作前后画面是否几乎无变化，解析失败时返回 null。
 */
export async function computeScreenshotMeanDiff(
  beforeDataUrl: string,
  afterDataUrl: string
): Promise<ScreenshotDiffResult | null> {
  if (!beforeDataUrl || !afterDataUrl) return null
  if (beforeDataUrl === afterDataUrl) {
    return { meanDiff: 0, changedRatio: 0 }
  }
  const parsedBefore = parseImageDataUrl(beforeDataUrl)
  const parsedAfter = parseImageDataUrl(afterDataUrl)
  if (!parsedBefore || !parsedAfter) return null

  const canvasMod = await loadCanvasModule()
  if (!canvasMod) return null

  try {
    const [imgA, imgB] = await Promise.all([
      canvasMod.loadImage(parsedBefore.buffer),
      canvasMod.loadImage(parsedAfter.buffer),
    ])
    const sampleSize = 64
    const canvasA = canvasMod.createCanvas(sampleSize, sampleSize)
    const ctxA = canvasA.getContext('2d')
    ctxA.drawImage(imgA, 0, 0, sampleSize, sampleSize)
    const dataA = ctxA.getImageData(0, 0, sampleSize, sampleSize).data

    const canvasB = canvasMod.createCanvas(sampleSize, sampleSize)
    const ctxB = canvasB.getContext('2d')
    ctxB.drawImage(imgB, 0, 0, sampleSize, sampleSize)
    const dataB = ctxB.getImageData(0, 0, sampleSize, sampleSize).data

    const totalPixels = sampleSize * sampleSize
    let sumDiff = 0
    let changedPixels = 0
    for (let i = 0; i < dataA.length; i += 4) {
      const dr = Math.abs(dataA[i] - dataB[i])
      const dg = Math.abs(dataA[i + 1] - dataB[i + 1])
      const db = Math.abs(dataA[i + 2] - dataB[i + 2])
      const pxDiff = (dr + dg + db) / 3
      sumDiff += pxDiff
      if (pxDiff > 12) changedPixels++
    }
    return {
      meanDiff: sumDiff / totalPixels,
      changedRatio: changedPixels / totalPixels,
    }
  } catch (err) {
    log.debug('Failed to compute screenshot diff:', err)
    return null
  }
}
