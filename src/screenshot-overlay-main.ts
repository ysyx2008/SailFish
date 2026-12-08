/**
 * 截图框选页（独立小页面，无 Vue）：显示主进程冻结的整屏画面，
 * 拖拽框选、回车/双击确认、Esc 取消。坐标一律用 CSS 像素（DIP），
 * 换算到原生像素由主进程按位图实际尺寸做（shared/screenshot-geometry）。
 * 选区状态（哪次拖拽算数、确认提交哪个矩形）由
 * shared/screenshot-selection 的 SelectionTracker 判定，本页只管喂事件与绘制。
 */
import {
  isEmptySelection,
  selectionSizeLabel,
  type DipPoint,
  type DipRect,
} from '@shared/screenshot-geometry'
import { SelectionTracker } from '@shared/screenshot-selection'

interface PendingFrame {
  dataUrl: string
  dipWidth: number
  dipHeight: number
  scaleFactor: number
}

const frameImg = document.getElementById('frame') as HTMLImageElement
const shade = document.getElementById('shade') as HTMLCanvasElement
const sizeLabel = document.getElementById('size-label') as HTMLDivElement
const hint = document.getElementById('hint') as HTMLDivElement

const zh = (navigator.language || '').toLowerCase().startsWith('zh')
hint.textContent = zh
  ? '拖拽框选截图区域 · 回车或双击确认 · Esc 取消'
  : 'Drag to select · Enter or double-click to confirm · Esc to cancel'

let frame: PendingFrame | null = null
const tracker = new SelectionTracker()
let submitted = false

function submit(cancelled: boolean, rect: DipRect | null) {
  if (submitted) return
  submitted = true
  window.electronAPI?.screenshot?.submitResult({ cancelled, rect })
}

function draw() {
  const ctx = shade.getContext('2d')
  if (!ctx) return
  const w = shade.width
  const h = shade.height
  const selection = tracker.displayRect()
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
      ? selectionSizeLabel(selection, { width: frame.dipWidth, height: frame.dipHeight }, nativeSize())
      : ''
    const labelX = Math.min(selection.x, Math.max(0, w - 110))
    const labelY = selection.y > 30 ? selection.y - 26 : selection.y + selection.height + 6
    sizeLabel.style.left = `${labelX}px`
    sizeLabel.style.top = `${labelY}px`
  } else {
    sizeLabel.style.display = 'none'
  }
}

function nativeSize() {
  if (!frame) return { width: 0, height: 0 }
  return {
    width: Math.round(frame.dipWidth * frame.scaleFactor),
    height: Math.round(frame.dipHeight * frame.scaleFactor),
  }
}

function pointOf(event: MouseEvent): DipPoint {
  return { x: event.clientX, y: event.clientY }
}

function confirm() {
  // 从未框选过直接确认 = 整屏：rect 传 null、cancelled=false（既定口径）。
  // 回车与双击共用此出口，提交的矩形只由 SelectionTracker 的状态决定，两者结果一致。
  submit(false, tracker.confirmRect())
}

window.addEventListener('mousedown', (event) => {
  tracker.pointerDown(pointOf(event))
  draw()
})

window.addEventListener('mousemove', (event) => {
  if (tracker.pointerMove(pointOf(event))) draw()
})

window.addEventListener('mouseup', (event) => {
  if (tracker.pointerUp(pointOf(event))) draw()
})

window.addEventListener('dblclick', () => confirm())

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault()
    submit(true, null)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    confirm()
  }
})

async function boot() {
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
  shade.width = window.innerWidth
  shade.height = window.innerHeight
  frameImg.src = pending.dataUrl
  draw()
}

void boot()
