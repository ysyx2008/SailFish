/**
 * 微信式窗口识别的纯几何计算（无 DOM / 无 Electron 依赖，主进程与框选页共用）。
 *
 * 约定：
 * - 系统枚举出的可见窗口列表按 Z-order 从最顶层到底层排序，坐标为全局逻辑像素（DIP）；
 * - 主进程将全局窗口投影到每块显示器的本地 DIP 坐标系（0..display.width, 0..display.height）；
 * - 框选页根据鼠标当前位置按 Z-order 命中第一个包含鼠标点的窗口；未命中任何窗口时回退为整屏。
 */
import type { DipPoint, DipRect, PixelSize } from './screenshot-geometry'

/** 过滤过小的工具栏/幽灵窗口，避免鼠标划过时误吸附 */
export const MIN_DETECTED_WINDOW_EDGE = 20

export interface DetectedWindowRect extends DipRect {
  title?: string
  owner?: string
}

function isFiniteRect(rect: DetectedWindowRect | null | undefined): rect is DetectedWindowRect {
  if (!rect) return false
  return (
    Number.isFinite(rect.x)
    && Number.isFinite(rect.y)
    && Number.isFinite(rect.width)
    && Number.isFinite(rect.height)
    && rect.width > 0
    && rect.height > 0
  )
}

/**
 * 将全局屏幕 DIP 坐标的窗口列表裁切并平移到目标显示器的本地 DIP 坐标系，
 * 保持原有 Z-order，跳过无交集、过小或与前项几何完全重复的窗口。
 */
export function projectWindowsToDisplay(
  globalWindows: readonly DetectedWindowRect[],
  displayBounds: DipRect,
): DetectedWindowRect[] {
  if (displayBounds.width < MIN_DETECTED_WINDOW_EDGE || displayBounds.height < MIN_DETECTED_WINDOW_EDGE) {
    return []
  }
  const dispX0 = displayBounds.x
  const dispY0 = displayBounds.y
  const dispX1 = displayBounds.x + displayBounds.width
  const dispY1 = displayBounds.y + displayBounds.height

  const projected: DetectedWindowRect[] = []
  const seen = new Set<string>()

  for (const win of globalWindows) {
    if (!isFiniteRect(win)) continue
    const ix0 = Math.max(dispX0, win.x)
    const iy0 = Math.max(dispY0, win.y)
    const ix1 = Math.min(dispX1, win.x + win.width)
    const iy1 = Math.min(dispY1, win.y + win.height)
    const width = Math.round(ix1 - ix0)
    const height = Math.round(iy1 - iy0)
    if (width < MIN_DETECTED_WINDOW_EDGE || height < MIN_DETECTED_WINDOW_EDGE) continue

    const x = Math.round(ix0 - dispX0)
    const y = Math.round(iy0 - dispY0)
    const key = `${x},${y},${width},${height}`
    if (seen.has(key)) continue
    seen.add(key)

    const item: DetectedWindowRect = { x, y, width, height }
    if (win.title) item.title = win.title
    if (win.owner) item.owner = win.owner
    projected.push(item)
  }

  return projected
}

/**
 * 按 Z-order 查找鼠标下方最顶层的可见窗口（本地 DIP 坐标）。
 * - 鼠标不在视口内或当前屏无任何已检测窗口时返回 null；
 * - 命中窗口返回该窗口矩形；
 * - 当前屏存在已检测窗口、鼠标落在桌面空白处（无窗口命中）时返回整块视口矩形，对齐微信截图手感。
 */
export function hitTestDetectedWindow(
  point: DipPoint | null | undefined,
  localWindows: readonly DetectedWindowRect[],
  viewport: PixelSize,
): DipRect | null {
  if (!point || localWindows.length === 0 || viewport.width < 1 || viewport.height < 1) return null
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
  if (point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
    return null
  }

  for (const win of localWindows) {
    if (!isFiniteRect(win)) continue
    if (
      point.x >= win.x
      && point.x <= win.x + win.width
      && point.y >= win.y
      && point.y <= win.y + win.height
    ) {
      return { x: win.x, y: win.y, width: win.width, height: win.height }
    }
  }

  return { x: 0, y: 0, width: viewport.width, height: viewport.height }
}
