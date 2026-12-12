/**
 * 截图框选的坐标换算（纯函数，主进程裁剪与框选页共用）。
 *
 * 坐标系约定：
 * - 选区在「显示器逻辑像素（DIP）」坐标系里给出，原点在显示器左上角，
 *   尺寸就是框选页视口的 CSS 像素尺寸（显示器 DIP 宽高）。
 * - 冻结帧是 desktopCapturer 按原生分辨率抓的位图，像素尺寸通常等于
 *   DIP 尺寸 × scaleFactor，但不保证整除，所以换算一律用
 *   「位图实际尺寸 / DIP 尺寸」的真实比值，不用名义 scaleFactor。
 */

export interface DipPoint {
  x: number
  y: number
}

export interface DipRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PixelSize {
  width: number
  height: number
}

export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** 小于这个边长（DIP）的选区视为「没框选」，按整屏处理 */
export const MIN_SELECTION_EDGE = 4

/** 拖拽的起止两点 → 规范矩形（任意方向拖拽结果一致） */
export function normalizeSelection(start: DipPoint, end: DipPoint): DipRect {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

/** 选区是否可忽略：没选、或小到只是手抖的一下点击 */
export function isEmptySelection(rect: DipRect | null | undefined): boolean {
  if (!rect) return true
  return rect.width < MIN_SELECTION_EDGE || rect.height < MIN_SELECTION_EDGE
}

/**
 * DIP 选区 → 位图原生像素裁剪矩形。
 * 选区为空（null / 过小）返回整幅位图；越界部分夹回位图边界内；
 * 结果保证整数、宽高至少 1、完整落在位图内，可直接喂给 nativeImage.crop。
 */
export function selectionToNativeCrop(
  rect: DipRect | null | undefined,
  dipSize: PixelSize,
  imageSize: PixelSize,
): PixelRect {
  const full: PixelRect = { x: 0, y: 0, width: Math.max(1, imageSize.width), height: Math.max(1, imageSize.height) }
  if (isEmptySelection(rect) || dipSize.width < 1 || dipSize.height < 1) return full

  const ratioX = imageSize.width / dipSize.width
  const ratioY = imageSize.height / dipSize.height
  const sel = rect as DipRect
  const x0 = Math.min(Math.max(0, Math.floor(sel.x * ratioX)), imageSize.width - 1)
  const y0 = Math.min(Math.max(0, Math.floor(sel.y * ratioY)), imageSize.height - 1)
  const x1 = Math.min(Math.max(x0 + 1, Math.ceil((sel.x + sel.width) * ratioX)), imageSize.width)
  const y1 = Math.min(Math.max(y0 + 1, Math.ceil((sel.y + sel.height) * ratioY)), imageSize.height)
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

/** 选区尺寸标签：显示裁剪后的原生像素尺寸，如「1280 × 720」 */
export function selectionSizeLabel(rect: DipRect | null | undefined, dipSize: PixelSize, imageSize: PixelSize): string {
  const crop = selectionToNativeCrop(rect, dipSize, imageSize)
  return `${crop.width} × ${crop.height}`
}
