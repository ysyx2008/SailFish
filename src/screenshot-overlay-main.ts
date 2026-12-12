/**
 * 截图框选页（独立小页面，无 Vue）：显示主进程冻结的整屏画面，
 * 拖拽框选、回车/双击确认、右键或 Esc 取消。坐标一律用 CSS 像素（DIP），
 * 换算到原生像素由主进程按位图实际尺寸做（shared/screenshot-geometry）。
 * 选区状态（哪次拖拽算数、确认提交哪个矩形）由
 * shared/screenshot-selection 的 SelectionTracker 判定，本页只管喂事件与绘制。
 */
import {
  isEmptySelection,
  selectionSizeLabel,
  type DipPoint,
  type DipRect,
  type PixelSize,
} from '@shared/screenshot-geometry'
import { SelectionTracker } from '@shared/screenshot-selection'

interface PendingFrame {
  dataUrl: string
  dipWidth: number
  dipHeight: number
  imageWidth: number
  imageHeight: number
  scaleFactor: number
  locale: string
}

const frameImg = document.getElementById('frame') as HTMLImageElement
const shade = document.getElementById('shade') as HTMLCanvasElement
const sizeLabel = document.getElementById('size-label') as HTMLDivElement
const hint = document.getElementById('hint') as HTMLDivElement

let frame: PendingFrame | null = null
const tracker = new SelectionTracker()
let submitted = false
let activePointerId: number | null = null
let viewportWidth = Math.max(1, window.innerWidth)
let viewportHeight = Math.max(1, window.innerHeight)

function applyHintLocale(locale?: string): void {
  const effective = (locale || navigator.language || '').toLowerCase()
  const zh = effective.startsWith('zh')
  hint.textContent = zh
    ? '拖拽框选截图区域 · 回车或双击确认 · 右键或 Esc 取消'
    : 'Drag to select · Enter or double-click to confirm · Right-click or Esc to cancel'
}

applyHintLocale()

function currentViewportSize(): PixelSize {
  return { width: viewportWidth, height: viewportHeight }
}

function nativeSize(): PixelSize {
  if (!frame) return { width: 0, height: 0 }
  if (frame.imageWidth > 0 && frame.imageHeight > 0) {
    return { width: frame.imageWidth, height: frame.imageHeight }
  }
  return {
    width: Math.round(frame.dipWidth * frame.scaleFactor),
    height: Math.round(frame.dipHeight * frame.scaleFactor),
  }
}

function syncCanvasSize(): void {
  viewportWidth = Math.max(1, window.innerWidth)
  viewportHeight = Math.max(1, window.innerHeight)
  const dpr = Math.max(1, window.devicePixelRatio || 1)
  const targetW = Math.round(viewportWidth * dpr)
  const targetH = Math.round(viewportHeight * dpr)
  if (shade.width !== targetW || shade.height !== targetH) {
    shade.width = targetW
    shade.height = targetH
  }
}

function submit(cancelled: boolean, rect: DipRect | null): void {
  if (submitted) return
  submitted = true
  window.electronAPI?.screenshot?.submitResult({
    cancelled,
    rect,
    viewportSize: currentViewportSize(),
  })
}

function placeSizeLabel(selection: DipRect): void {
  const margin = 8
  const labelW = sizeLabel.offsetWidth || 96
  const labelH = sizeLabel.offsetHeight || 22
  const maxX = Math.max(margin, viewportWidth - labelW - margin)
  const maxY = Math.max(margin, viewportHeight - labelH - margin)

  const labelX = Math.min(Math.max(margin, selection.x), maxX)
  let labelY: number
  if (selection.y >= labelH + margin + 6) {
    // 优先放在选区上方
    labelY = selection.y - labelH - 6
  } else if (selection.y + selection.height + labelH + margin + 6 <= viewportHeight) {
    // 顶部空间不足时放在选区下方
    labelY = selection.y + selection.height + 6
  } else {
    // 接近整屏选区时放在选区内部左上角，避免掉出视口
    labelY = Math.min(Math.max(margin, selection.y + margin), maxY)
  }

  sizeLabel.style.left = `${Math.round(labelX)}px`
  sizeLabel.style.top = `${Math.round(labelY)}px`
}

function draw(): void {
  const ctx = shade.getContext('2d')
  if (!ctx) return
  const dpr = Math.max(1, window.devicePixelRatio || 1)
  const w = viewportWidth
  const h = viewportHeight
  const selection = tracker.displayRect()

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'
  ctx.fillRect(0, 0, w, h)

  if (selection && !isEmptySelection(selection)) {
    ctx.clearRect(selection.x, selection.y, selection.width, selection.height)
    ctx.strokeStyle = '#4c9aff'
    ctx.lineWidth = 1.5
    ctx.strokeRect(selection.x, selection.y, selection.width, selection.height)

    sizeLabel.style.display = 'block'
    sizeLabel.textContent = frame
      ? selectionSizeLabel(selection, currentViewportSize(), nativeSize())
      : ''
    placeSizeLabel(selection)
  } else {
    sizeLabel.style.display = 'none'
  }
}

function pointOf(event: MouseEvent): DipPoint {
  return { x: event.clientX, y: event.clientY }
}

function confirm(): void {
  // 从未框选过直接确认 = 整屏：rect 传 null、cancelled=false（既定口径）。
  // 回车与双击共用此出口，提交的矩形只由 SelectionTracker 的状态决定，两者结果一致。
  submit(false, tracker.confirmRect())
}

shade.addEventListener('pointerdown', (event) => {
  if (event.button === 2) {
    event.preventDefault()
    submit(true, null)
    return
  }
  if (event.button !== 0) return
  activePointerId = event.pointerId
  try {
    shade.setPointerCapture(event.pointerId)
  } catch {
    // 某些环境可能不支持 pointer capture，仍继续追踪事件
  }
  tracker.pointerDown(pointOf(event))
  draw()
})

shade.addEventListener('pointermove', (event) => {
  if (activePointerId !== event.pointerId) return
  if (tracker.pointerMove(pointOf(event))) draw()
})

function finishPointer(event: PointerEvent): void {
  if (activePointerId !== event.pointerId) return
  activePointerId = null
  try {
    if (shade.hasPointerCapture(event.pointerId)) {
      shade.releasePointerCapture(event.pointerId)
    }
  } catch {
    // 忽略释放失败
  }
  if (tracker.pointerUp(pointOf(event))) draw()
}

shade.addEventListener('pointerup', finishPointer)
shade.addEventListener('pointercancel', finishPointer)

window.addEventListener('contextmenu', (event) => {
  event.preventDefault()
})

window.addEventListener('dblclick', (event) => {
  if (event.button !== 0) return
  confirm()
})

window.addEventListener('resize', () => {
  syncCanvasSize()
  draw()
})

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault()
    submit(true, null)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    confirm()
  }
})

function loadFrameImage(dataUrl: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      if (typeof frameImg.decode === 'function') {
        void frameImg.decode().catch(() => {}).finally(() => resolve())
      } else {
        resolve()
      }
    }
    frameImg.onload = done
    frameImg.onerror = () => {
      if (settled) return
      settled = true
      resolve()
    }
    frameImg.src = dataUrl
    if (frameImg.complete && frameImg.naturalWidth > 0) done()
  })
}

async function boot(): Promise<void> {
  const api = window.electronAPI?.screenshot
  if (!api) {
    submit(true, null)
    return
  }
  const pending = await api.getPendingFrame()
  if (!pending) {
    submit(true, null)
    return
  }
  frame = pending
  applyHintLocale(pending.locale)
  await loadFrameImage(pending.dataUrl)
  syncCanvasSize()
  draw()
  requestAnimationFrame(() => {
    api.notifyReady?.()
  })
}

void boot()
