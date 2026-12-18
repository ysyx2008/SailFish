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

/** 外置深色标尺边栏尺寸（像素）：左侧放垂直刻度与数字，顶部放水平刻度与数字，原图完整绘制在 (LEFT, TOP) 处零遮挡 */
export const OUTSIDE_RULER_LEFT = 32
export const OUTSIDE_RULER_TOP = 20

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

function normalizeCoordBox(
  imgWidth: number,
  imgHeight: number,
  coordBox?: RulerCoordBox
): RulerCoordBox {
  if (
    coordBox &&
    Number.isFinite(coordBox.x1) &&
    Number.isFinite(coordBox.y1) &&
    Number.isFinite(coordBox.x2) &&
    Number.isFinite(coordBox.y2) &&
    coordBox.x2 > coordBox.x1 &&
    coordBox.y2 > coordBox.y1
  ) {
    return {
      x1: coordBox.x1,
      y1: coordBox.y1,
      x2: coordBox.x2,
      y2: coordBox.y2,
    }
  }
  return { x1: 0, y1: 0, x2: imgWidth, y2: imgHeight }
}

function drawOutsideTickLine(
  ctx: ReturnType<NapiCanvasModule['createCanvas']>['getContext'] extends (...args: any[]) => infer R ? R : any,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  major: boolean
): void {
  ctx.save()
  ctx.lineCap = 'butt'
  ctx.strokeStyle = major ? 'rgba(248, 250, 252, 0.92)' : 'rgba(148, 163, 184, 0.65)'
  ctx.lineWidth = major ? 1.2 : 0.9
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()
  ctx.restore()
}

function drawClickCrosshairMarker(
  ctx: ReturnType<NapiCanvasModule['createCanvas']>['getContext'] extends (...args: any[]) => infer R ? R : any,
  marker: RulerClickMarker,
  imgWidth: number,
  imgHeight: number,
  offsetX = 0,
  offsetY = 0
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
  const absX = offsetX + marker.x
  const absY = offsetY + marker.y
  const cx = Math.round(absX) + 0.5
  const cy = Math.round(absY) + 0.5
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
  const relBoxX = Math.max(4, Math.min(imgWidth - boxW - 4, Math.round(placeLeft ? marker.x - offset - boxW : marker.x + offset)))
  const relBoxY = Math.max(4, Math.min(imgHeight - boxH - 4, Math.round(placeTop ? marker.y - offset - boxH : marker.y + offset)))
  const boxX = offsetX + relBoxX
  const boxY = offsetY + relBoxY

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
 * 在原图外部（顶部与左侧）拼接高对比度深色像素坐标标尺条，原图完整绘制在 (OUTSIDE_RULER_LEFT, OUTSIDE_RULER_TOP) 处实现 0 遮挡。
 * - 顶部外侧条：水平主/次刻度线 + 像素坐标数字（0 刻度对齐原图左边界）。
 * - 左侧外侧条：垂直主/次刻度线 + 像素坐标数字（0 刻度对齐原图顶边界）。
 * - 局部放大图（cua_zoom）传入 coordBox 后，刻度直接标出原窗口坐标系数值。
 * - 点击跟进截图传入 clickMarker 后，在原图落点处叠加空心细十字准星与坐标标签（中心留空不遮挡文字）。
 */
export async function applyCoordinateRulerToDataUrl(
  dataUrl: string,
  options?: { coordBox?: RulerCoordBox; clickMarker?: RulerClickMarker }
): Promise<string> {
  const parsed = parseImageDataUrl(dataUrl)
  if (!parsed) return dataUrl

  const canvasMod = await loadCanvasModule()
  if (!canvasMod) return dataUrl

  try {
    const img = await canvasMod.loadImage(parsed.buffer)
    const width = img.width
    const height = img.height
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 120 || height < 80) {
      return dataUrl
    }

    const leftBar = OUTSIDE_RULER_LEFT
    const topBar = OUTSIDE_RULER_TOP
    const outWidth = width + leftBar
    const outHeight = height + topBar

    const canvas = canvasMod.createCanvas(outWidth, outHeight)
    const ctx = canvas.getContext('2d')

    // 深色外置标尺底色 + 原图无遮挡绘制
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(0, 0, outWidth, outHeight)
    ctx.drawImage(img, leftBar, topBar, width, height)

    // 原图边界细分割线（标明 0 刻度原点界线）
    ctx.save()
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(leftBar - 0.5, 0)
    ctx.lineTo(leftBar - 0.5, outHeight)
    ctx.moveTo(0, topBar - 0.5)
    ctx.lineTo(outWidth, topBar - 0.5)
    ctx.stroke()

    // 左上角原点区单位标识
    ctx.font = '600 9px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    ctx.fillStyle = 'rgba(148, 163, 184, 0.85)'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('px', leftBar / 2, topBar / 2 + 0.5)
    ctx.restore()

    const box = normalizeCoordBox(width, height, options?.coordBox)
    const spanX = box.x2 - box.x1
    const spanY = box.y2 - box.y1
    const stepX = pickRulerTickStep(spanX)
    const stepY = pickRulerTickStep(spanY)

    const majorLen = 6
    const minorLen = 3.5

    // 水平标尺（顶部外侧深色条）
    ctx.save()
    ctx.font = '600 9.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    ctx.fillStyle = 'rgba(248, 250, 252, 0.94)'
    ctx.textBaseline = 'middle'
    const firstX = Math.ceil(box.x1 / stepX.minor) * stepX.minor
    for (let val = firstX; val <= box.x2; val += stepX.minor) {
      const px = ((val - box.x1) / spanX) * width
      if (px < -0.5 || px > width + 0.5) continue
      const isMajor = Math.abs(val % stepX.major) < 1e-6
      const xDraw = leftBar + Math.min(width - 0.5, Math.max(0.5, Math.round(px) + 0.5))
      drawOutsideTickLine(ctx, xDraw, topBar - (isMajor ? majorLen : minorLen), xDraw, topBar, isMajor)
      if (isMajor && px <= width - 14) {
        const label = String(Math.round(val))
        if (px < 12) {
          ctx.textAlign = 'left'
          ctx.fillText(label, leftBar + 2, (topBar - majorLen) / 2 + 0.5)
        } else {
          ctx.textAlign = 'center'
          ctx.fillText(label, leftBar + px, (topBar - majorLen) / 2 + 0.5)
        }
      }
    }
    ctx.restore()

    // 垂直标尺（左侧外侧深色条）
    ctx.save()
    ctx.font = '600 9.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    ctx.fillStyle = 'rgba(248, 250, 252, 0.94)'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    const firstY = Math.ceil(box.y1 / stepY.minor) * stepY.minor
    for (let val = firstY; val <= box.y2; val += stepY.minor) {
      const py = ((val - box.y1) / spanY) * height
      if (py < -0.5 || py > height + 0.5) continue
      const isMajor = Math.abs(val % stepY.major) < 1e-6
      const yDraw = topBar + Math.min(height - 0.5, Math.max(0.5, Math.round(py) + 0.5))
      drawOutsideTickLine(ctx, leftBar - (isMajor ? majorLen : minorLen), yDraw, leftBar, yDraw, isMajor)
      if (isMajor && py <= height - 8) {
        const labelY = py < 6 ? topBar + 6 : topBar + py
        ctx.fillText(String(Math.round(val)), leftBar - majorLen - 2, labelY)
      }
    }
    ctx.restore()

    if (options?.clickMarker) {
      drawClickCrosshairMarker(ctx, options.clickMarker, width, height, leftBar, topBar)
    }

    const isJpeg = parsed.mimeType === 'image/jpeg' || parsed.mimeType === 'image/jpg'
    const encoded = isJpeg ? await canvas.encode('jpeg', 88) : await canvas.encode('png')
    const outMime = isJpeg ? 'image/jpeg' : 'image/png'
    return `data:${outMime};base64,${encoded.toString('base64')}`
  } catch (err) {
    log.debug('Failed to apply coordinate ruler to screenshot:', err)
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
