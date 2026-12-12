/**
 * 截图框选页（独立小页面，无 Vue）：显示主进程冻结的整屏画面，支持：
 * - 微信式自动识别软件窗口：未选区时悬停高亮最顶层窗口，单击锁定、双击秒截、按住拖拽无缝切回自由框选
 * - 拖拽框选、8 手柄缩放微调、选区内部平移（shared/screenshot-selection）
 * - 微信式浮动工具条：矩形 / 箭头 / 画笔 / 马赛克标注 + 3 色/3 档笔宽 + 撤销 + 取消(×) / 完成(✓)
 * - 快捷键：Enter 确认、Esc 取消、Cmd/Ctrl+Z 撤销标注、[ / ] 调马赛克笔宽
 * - 鼠标：未选标注工具时双击确认；有选区时右键清除选区、无选区时右键退出
 * - 多显示器互斥：某块屏开始框选时自动通知其他屏清空旧选区
 */
import {
  isEmptySelection,
  selectionSizeLabel,
  selectionToNativeCrop,
  type DipPoint,
  type DipRect,
  type PixelSize,
} from '@shared/screenshot-geometry'
import {
  cursorForSelectionHit,
  getSelectionHandles,
  SelectionTracker,
} from '@shared/screenshot-selection'
import {
  hitTestDetectedWindow,
  type DetectedWindowRect,
} from '@shared/screenshot-window-hit'
import {
  ANNOTATION_COLORS,
  AnnotationStore,
  clampMosaicStrokeWidth,
  MOSAIC_BLOCK_DIP,
  MOSAIC_STROKE_WIDTH,
  renderAnnotations,
  type AnnotationColor,
  type AnnotationTool,
  type MosaicAnnotation,
  type RenderTransformHelpers,
} from '@shared/screenshot-annotations'

interface PendingFrame {
  displayId: number
  dataUrl: string
  dipWidth: number
  dipHeight: number
  imageWidth: number
  imageHeight: number
  scaleFactor: number
  locale: string
  isPrimaryTarget: boolean
  windowRects: DetectedWindowRect[]
  initialCursorPoint: DipPoint | null
}

const frameImg = document.getElementById('frame') as HTMLImageElement
const shade = document.getElementById('shade') as HTMLCanvasElement
const sizeLabel = document.getElementById('size-label') as HTMLDivElement
const hint = document.getElementById('hint') as HTMLDivElement
const hintText = document.getElementById('hint-text') as HTMLSpanElement
const toolbar = document.getElementById('toolbar') as HTMLDivElement
const colorGroup = document.getElementById('color-group') as HTMLDivElement
const mosaicSizeGroup = document.getElementById('mosaic-size-group') as HTMLDivElement
const confirmText = document.getElementById('confirm-text') as HTMLSpanElement
const undoBtn = toolbar.querySelector<HTMLButtonElement>('[data-action="undo"]')!
const cancelBtn = toolbar.querySelector<HTMLButtonElement>('[data-action="cancel"]')!
const confirmBtn = toolbar.querySelector<HTMLButtonElement>('[data-action="confirm"]')!
const toolButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('[data-tool]'))
const colorButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('[data-color]'))
const mosaicSizeButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('[data-mosaic-size]'))

let frame: PendingFrame | null = null
const tracker = new SelectionTracker()
const annotations = new AnnotationStore()
let windowRects: DetectedWindowRect[] = []
let hoverWindowRect: DipRect | null = null
let pendingWindowClickRect: DipRect | null = null
let activeTool: AnnotationTool | null = null
let activeColor: AnnotationColor = ANNOTATION_COLORS[0]
let mosaicStrokeWidth: number = MOSAIC_STROKE_WIDTH
let hoverPoint: DipPoint | null = null
let submitted = false
let activePointerId: number | null = null
let pointerMode: 'none' | 'selection' | 'annotation' = 'none'
let viewportWidth = Math.max(1, window.innerWidth)
let viewportHeight = Math.max(1, window.innerHeight)
let isZh = (navigator.language || '').toLowerCase().startsWith('zh')
let showHintBar = true
/** 整屏降采样像素块缓存（极小离屏 canvas，供实时预览与导出共用） */
let mosaicTinyCanvas: HTMLCanvasElement | null = null
/** 预览阶段复用的单笔马赛克合成画布，避免拖拽涂抹时反复分配内存 */
let previewMosaicScratch: HTMLCanvasElement | null = null

function rebuildMosaicSource(): void {
  if (!frameImg.complete || frameImg.naturalWidth < 1 || frameImg.naturalHeight < 1) {
    mosaicTinyCanvas = null
    return
  }
  const tinyW = Math.max(1, Math.round(viewportWidth / MOSAIC_BLOCK_DIP))
  const tinyH = Math.max(1, Math.round(viewportHeight / MOSAIC_BLOCK_DIP))
  const canvas = document.createElement('canvas')
  canvas.width = tinyW
  canvas.height = tinyH
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    mosaicTinyCanvas = null
    return
  }
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(frameImg, 0, 0, tinyW, tinyH)
  mosaicTinyCanvas = canvas
}

/**
 * 将单条马赛克笔迹合成到目标画布：
 * 1) 在临时画布上绘制不透明粗笔迹作为蒙版；
 * 2) 用 source-in + 关闭平滑贴入降采样马赛克块（只在笔迹区域显色，笔迹外全透明）；
 * 3) 把结果叠加到目标画布（与原屏坐标/选区裁剪坐标系像素级对齐）。
 */
function renderMosaicStroke(
  targetCtx: CanvasRenderingContext2D,
  item: MosaicAnnotation,
  helpers: RenderTransformHelpers,
  canvasWidth: number,
  canvasHeight: number,
  mosaicOriginX: number,
  mosaicOriginY: number,
  mosaicDrawWidth: number,
  mosaicDrawHeight: number,
  reuseScratch: boolean,
): void {
  if (!mosaicTinyCanvas || item.points.length === 0) return

  let scratch: HTMLCanvasElement
  if (reuseScratch) {
    if (!previewMosaicScratch) previewMosaicScratch = document.createElement('canvas')
    scratch = previewMosaicScratch
  } else {
    scratch = document.createElement('canvas')
  }
  if (scratch.width !== canvasWidth || scratch.height !== canvasHeight) {
    scratch.width = canvasWidth
    scratch.height = canvasHeight
  }
  const sctx = scratch.getContext('2d')
  if (!sctx) return

  sctx.save()
  sctx.globalCompositeOperation = 'source-over'
  sctx.clearRect(0, 0, canvasWidth, canvasHeight)

  const lineWidth = Math.max(4, item.strokeWidth * helpers.strokeScale)
  sctx.fillStyle = '#000'
  sctx.strokeStyle = '#000'
  sctx.lineWidth = lineWidth
  sctx.lineCap = 'round'
  sctx.lineJoin = 'round'

  if (item.points.length === 1) {
    sctx.beginPath()
    sctx.arc(helpers.tx(item.points[0].x), helpers.ty(item.points[0].y), lineWidth / 2, 0, Math.PI * 2)
    sctx.fill()
  } else {
    sctx.beginPath()
    sctx.moveTo(helpers.tx(item.points[0].x), helpers.ty(item.points[0].y))
    for (let i = 1; i < item.points.length; i++) {
      sctx.lineTo(helpers.tx(item.points[i].x), helpers.ty(item.points[i].y))
    }
    sctx.stroke()
  }

  sctx.globalCompositeOperation = 'source-in'
  sctx.imageSmoothingEnabled = false
  sctx.drawImage(
    mosaicTinyCanvas,
    mosaicOriginX,
    mosaicOriginY,
    mosaicDrawWidth,
    mosaicDrawHeight,
  )
  sctx.restore()

  targetCtx.save()
  targetCtx.setTransform(1, 0, 0, 1, 0, 0)
  targetCtx.drawImage(scratch, 0, 0)
  targetCtx.restore()
}

function applyLocale(locale?: string): void {
  const effective = (locale || navigator.language || '').toLowerCase()
  isZh = effective.startsWith('zh')

  const labels = isZh
    ? {
        rect: '矩形框',
        arrow: '箭头',
        pen: '画笔',
        mosaic: '打码（马赛克）',
        mosaicSizes: { 14: '细画笔 (14px)', 28: '中画笔 (28px)', 56: '粗画笔 (56px)' } as Record<number, string>,
        undo: '撤销 (⌘/Ctrl+Z)',
        cancel: '取消 (Esc)',
        confirm: '完成',
        confirmTitle: '完成截图 (Enter)',
      }
    : {
        rect: 'Rectangle',
        arrow: 'Arrow',
        pen: 'Pen',
        mosaic: 'Mosaic',
        mosaicSizes: { 14: 'Small brush (14px)', 28: 'Medium brush (28px)', 56: 'Large brush (56px)' } as Record<number, string>,
        undo: 'Undo (Cmd/Ctrl+Z)',
        cancel: 'Cancel (Esc)',
        confirm: 'Done',
        confirmTitle: 'Finish Screenshot (Enter)',
      }

  for (const btn of toolButtons) {
    const tool = btn.dataset.tool as AnnotationTool
    btn.title = labels[tool]
    btn.setAttribute('aria-label', labels[tool])
  }
  for (const btn of mosaicSizeButtons) {
    const size = Number(btn.dataset.mosaicSize)
    const text = labels.mosaicSizes[size] ?? `${size}px`
    btn.title = text
    btn.setAttribute('aria-label', text)
  }
  undoBtn.title = labels.undo
  undoBtn.setAttribute('aria-label', labels.undo)
  cancelBtn.title = labels.cancel
  cancelBtn.setAttribute('aria-label', labels.cancel)
  confirmBtn.title = labels.confirmTitle
  confirmText.textContent = labels.confirm
  updateHintText()
}

function rectsEqual(a: DipRect | null, b: DipRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function refreshHoverWindow(point: DipPoint | null): boolean {
  const next = tracker.hasSelection()
    ? null
    : hitTestDetectedWindow(point, windowRects, currentViewportSize())
  if (rectsEqual(hoverWindowRect, next)) return false
  hoverWindowRect = next
  return true
}

function updateHintText(): void {
  if (!showHintBar) {
    hint.style.display = 'none'
    return
  }
  hint.style.display = 'inline-flex'
  if (tracker.hasSelection()) {
    if (activeTool === 'mosaic') {
      hintText.textContent = isZh
        ? '在选区内涂抹打码 · 滚轮或 [ ] 调画笔大小 · ⌘/Ctrl+Z 撤销 · 回车完成'
        : 'Drag to blur · Scroll or [ ] to resize brush · Cmd/Ctrl+Z undo · Enter to finish'
    } else {
      hintText.textContent = isZh
        ? '拖动边框可微调 · 工具条可标注或打码 · 回车或双击完成 · 右键重选 · Esc 退出'
        : 'Drag edges to adjust · Annotate or blur with toolbar · Enter/double-click to finish · Right-click to reselect · Esc to exit'
    }
  } else if (windowRects.length > 0) {
    hintText.textContent = isZh
      ? '单击选中窗口 · 拖拽自由框选 · 直接回车截整屏 · 右键或 Esc 退出'
      : 'Click to select window · Drag to select area · Enter for full screen · Right-click or Esc to exit'
  } else {
    hintText.textContent = isZh
      ? '拖拽框选截图区域 · 直接回车截整屏 · 右键或 Esc 退出'
      : 'Drag to select · Enter for full screen · Right-click or Esc to exit'
  }
}

applyLocale()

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
  tracker.setBounds({ width: viewportWidth, height: viewportHeight })
  const dpr = Math.max(1, window.devicePixelRatio || 1)
  const targetW = Math.round(viewportWidth * dpr)
  const targetH = Math.round(viewportHeight * dpr)
  if (shade.width !== targetW || shade.height !== targetH) {
    shade.width = targetW
    shade.height = targetH
  }
}

function exportAnnotationPng(selection: DipRect | null): string | null {
  if (!annotations.hasAnnotations() || !frame) return null
  const viewport = currentViewportSize()
  const imgSize = nativeSize()
  const crop = selectionToNativeCrop(selection, viewport, imgSize)
  const effectiveSel: DipRect = selection && !isEmptySelection(selection)
    ? selection
    : { x: 0, y: 0, width: viewport.width, height: viewport.height }

  const offscreen = document.createElement('canvas')
  offscreen.width = crop.width
  offscreen.height = crop.height
  const ctx = offscreen.getContext('2d')
  if (!ctx) return null

  const scaleX = crop.width / Math.max(1, effectiveSel.width)
  const scaleY = crop.height / Math.max(1, effectiveSel.height)
  const fullMosaicW = viewport.width * scaleX
  const fullMosaicH = viewport.height * scaleY
  const mosaicOriginX = -effectiveSel.x * scaleX
  const mosaicOriginY = -effectiveSel.y * scaleY

  renderAnnotations(ctx, annotations.committed(), {
    offsetX: effectiveSel.x,
    offsetY: effectiveSel.y,
    scaleX,
    scaleY,
    drawMosaic: (item, helpers) => {
      renderMosaicStroke(
        ctx,
        item,
        helpers,
        crop.width,
        crop.height,
        mosaicOriginX,
        mosaicOriginY,
        fullMosaicW,
        fullMosaicH,
        false,
      )
    },
  })
  return offscreen.toDataURL('image/png')
}

function submit(cancelled: boolean, rect: DipRect | null): void {
  if (submitted) return
  submitted = true
  const annotationPngDataUrl = cancelled ? null : exportAnnotationPng(rect)
  window.electronAPI?.screenshot?.submitResult({
    cancelled,
    rect,
    viewportSize: currentViewportSize(),
    annotationPngDataUrl,
  })
}

function updateToolbarState(): void {
  for (const btn of toolButtons) {
    const tool = btn.dataset.tool as AnnotationTool
    btn.classList.toggle('is-active', activeTool === tool)
  }
  colorGroup.classList.toggle('is-open', activeTool !== null && activeTool !== 'mosaic')
  mosaicSizeGroup.classList.toggle('is-open', activeTool === 'mosaic')
  for (const btn of colorButtons) {
    btn.classList.toggle('is-active', btn.dataset.color === activeColor)
  }
  // 高亮最接近当前粗细的预设档位
  let closestBtn: HTMLButtonElement | null = null
  let minDiff = Infinity
  for (const btn of mosaicSizeButtons) {
    const diff = Math.abs(Number(btn.dataset.mosaicSize) - mosaicStrokeWidth)
    if (diff < minDiff) {
      minDiff = diff
      closestBtn = btn
    }
  }
  for (const btn of mosaicSizeButtons) {
    btn.classList.toggle('is-active', btn === closestBtn)
  }
  undoBtn.disabled = !annotations.hasAnnotations()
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
    labelY = selection.y - labelH - 6
  } else if (selection.y + selection.height + labelH + margin + 6 <= viewportHeight) {
    labelY = selection.y + selection.height + 6
  } else {
    labelY = Math.min(Math.max(margin, selection.y + margin), maxY)
  }

  sizeLabel.style.left = `${Math.round(labelX)}px`
  sizeLabel.style.top = `${Math.round(labelY)}px`
}

function placeToolbar(selection: DipRect): void {
  const margin = 8
  const gap = 8
  toolbar.style.display = 'inline-flex'
  const tbW = toolbar.offsetWidth || 260
  const tbH = toolbar.offsetHeight || 38

  const preferredX = selection.x + selection.width - tbW
  const tbX = Math.min(Math.max(margin, preferredX), Math.max(margin, viewportWidth - tbW - margin))

  let tbY: number
  if (selection.y + selection.height + gap + tbH + margin <= viewportHeight) {
    // 优先贴在选区右下角下方（微信截图默认位置）
    tbY = selection.y + selection.height + gap
  } else if (selection.y - gap - tbH >= margin) {
    // 下方放不下时翻到选区右上角上方
    tbY = selection.y - gap - tbH
  } else {
    // 上下都放不下（如近整屏选区）则停在选区内部右下角
    tbY = Math.min(
      Math.max(margin, selection.y + selection.height - tbH - 10),
      Math.max(margin, viewportHeight - tbH - margin),
    )
  }

  toolbar.style.left = `${Math.round(tbX)}px`
  toolbar.style.top = `${Math.round(tbY)}px`
}

function shouldShowMosaicBrushCursor(selection: DipRect | null): boolean {
  if (activeTool !== 'mosaic' || !hoverPoint || !selection || isEmptySelection(selection)) return false
  if (pointerMode === 'selection') return false
  if (pointerMode === 'annotation') return true
  return tracker.hitTest(hoverPoint) === 'move'
}

/** 在鼠标位置绘制与当前马赛克笔宽 1:1 等大的双层圆环，让用户落笔前直观看到打码范围 */
function drawMosaicBrushCursor(ctx: CanvasRenderingContext2D, point: DipPoint): void {
  const radius = Math.max(3, mosaicStrokeWidth / 2)
  ctx.save()
  // 外圈深色半透明描边 + 内圈亮白描边，深浅底色下都一目了然
  ctx.beginPath()
  ctx.arc(point.x, point.y, radius, 0, Math.PI * 2)
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.58)'
  ctx.lineWidth = 2.6
  ctx.stroke()

  ctx.beginPath()
  ctx.arc(point.x, point.y, radius, 0, Math.PI * 2)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)'
  ctx.lineWidth = 1.25
  ctx.stroke()

  // 中心微弱瞄准点
  ctx.beginPath()
  ctx.arc(point.x, point.y, 1.2, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
  ctx.fill()
  ctx.restore()
}

function drawHandles(ctx: CanvasRenderingContext2D, selection: DipRect): void {
  const handles = getSelectionHandles(selection)
  ctx.save()
  ctx.fillStyle = '#ffffff'
  ctx.strokeStyle = '#4c9aff'
  ctx.lineWidth = 1.5
  for (const h of handles) {
    ctx.beginPath()
    ctx.arc(h.x, h.y, 4, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }
  ctx.restore()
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

    // 标注与打码限定在选区内部显示，与最终裁剪效果 100% 一致
    const items = annotations.allForRender()
    if (items.length > 0) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(selection.x, selection.y, selection.width, selection.height)
      ctx.clip()
      renderAnnotations(ctx, items, {
        drawMosaic: (item, helpers) => {
          // 预览画布已套用 dpr 缩放，scratch 画布使用物理像素尺寸保证马赛克边缘与高分导出对齐
          const physHelpers: RenderTransformHelpers = {
            tx: (x) => helpers.tx(x) * dpr,
            ty: (y) => helpers.ty(y) * dpr,
            scaleX: helpers.scaleX * dpr,
            scaleY: helpers.scaleY * dpr,
            strokeScale: helpers.strokeScale * dpr,
          }
          renderMosaicStroke(
            ctx,
            item,
            physHelpers,
            shade.width,
            shade.height,
            0,
            0,
            shade.width,
            shade.height,
            true,
          )
        },
      })
      ctx.restore()
    }

    ctx.strokeStyle = '#4c9aff'
    ctx.lineWidth = 1.5
    ctx.strokeRect(selection.x, selection.y, selection.width, selection.height)

    if (!tracker.isInteracting() && !annotations.isDrawing()) {
      drawHandles(ctx, selection)
    }

    if (hoverPoint && shouldShowMosaicBrushCursor(selection)) {
      drawMosaicBrushCursor(ctx, hoverPoint)
    }

    sizeLabel.style.display = 'block'
    sizeLabel.textContent = frame
      ? selectionSizeLabel(selection, currentViewportSize(), nativeSize())
      : ''
    placeSizeLabel(selection)

    // 拖拽/绘图过程中收起工具条，不挡视线；松手立刻贴选区右下角出现
    if (tracker.isInteracting() || annotations.isDrawing()) {
      toolbar.style.display = 'none'
    } else {
      updateToolbarState()
      placeToolbar(selection)
    }
  } else {
    const candidate = pendingWindowClickRect ?? hoverWindowRect
    if (candidate && !isEmptySelection(candidate)) {
      ctx.clearRect(candidate.x, candidate.y, candidate.width, candidate.height)
      // 内缩 1px 画 2px 亮框，确保贴边/最大化窗口和整屏的四条边都完整可见
      ctx.strokeStyle = '#4c9aff'
      ctx.lineWidth = 2
      ctx.strokeRect(
        candidate.x + 1,
        candidate.y + 1,
        Math.max(0, candidate.width - 2),
        Math.max(0, candidate.height - 2),
      )

      sizeLabel.style.display = 'block'
      sizeLabel.textContent = frame
        ? selectionSizeLabel(candidate, currentViewportSize(), nativeSize())
        : ''
      placeSizeLabel(candidate)
    } else {
      sizeLabel.style.display = 'none'
    }
    toolbar.style.display = 'none'
  }

  updateHintText()
}

function pointOf(event: MouseEvent): DipPoint {
  return { x: event.clientX, y: event.clientY }
}

function confirm(): void {
  // 从未框选过直接确认 = 整屏：rect 传 null、cancelled=false（既定口径）。
  submit(false, tracker.confirmRect())
}

function clearSelectionAndReset(keepHover = false): void {
  tracker.clear()
  annotations.clear()
  activeTool = null
  pendingWindowClickRect = null
  if (!keepHover) {
    hoverPoint = null
    hoverWindowRect = null
  } else {
    refreshHoverWindow(hoverPoint)
  }
  pointerMode = 'none'
  activePointerId = null
  shade.style.cursor = 'crosshair'
  updateToolbarState()
  draw()
}

function updateHoverCursor(point: DipPoint): void {
  const hit = tracker.hitTest(point)
  if (activeTool === 'mosaic') {
    if (hit !== 'outside' && hit !== 'move') {
      shade.style.cursor = cursorForSelectionHit(hit)
    } else if (hit === 'move') {
      // 选区内使用 1:1 实时圆形笔刷光环替代系统光标
      shade.style.cursor = 'none'
    } else {
      shade.style.cursor = 'crosshair'
    }
  } else if (activeTool !== null) {
    // 标注模式下手柄仍可拖，其余区域用十字准星方便落笔
    shade.style.cursor = hit !== 'outside' && hit !== 'move'
      ? cursorForSelectionHit(hit)
      : 'crosshair'
  } else {
    shade.style.cursor = cursorForSelectionHit(hit)
  }
}

function setMosaicStrokeWidth(nextWidth: number): void {
  const clamped = clampMosaicStrokeWidth(nextWidth)
  if (clamped === mosaicStrokeWidth) return
  mosaicStrokeWidth = clamped
  updateToolbarState()
  draw()
}

// 工具条点击与悬停不透传给背后画布
toolbar.addEventListener('pointerdown', (event) => {
  event.stopPropagation()
})
toolbar.addEventListener('pointerenter', () => {
  if (hoverPoint) {
    hoverPoint = null
    draw()
  }
})
toolbar.addEventListener('dblclick', (event) => {
  event.stopPropagation()
})

for (const btn of toolButtons) {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool as AnnotationTool
    activeTool = activeTool === tool ? null : tool
    updateToolbarState()
    const sel = tracker.displayRect()
    if (sel && !isEmptySelection(sel)) placeToolbar(sel)
    if (hoverPoint) {
      updateHoverCursor(hoverPoint)
    } else {
      shade.style.cursor = 'crosshair'
    }
    draw()
  })
}

for (const btn of colorButtons) {
  btn.addEventListener('click', () => {
    const color = btn.dataset.color as AnnotationColor
    activeColor = color
    updateToolbarState()
  })
}

for (const btn of mosaicSizeButtons) {
  btn.addEventListener('click', () => {
    setMosaicStrokeWidth(Number(btn.dataset.mosaicSize))
  })
}

undoBtn.addEventListener('click', () => {
  if (annotations.undo()) {
    updateToolbarState()
    draw()
  }
})

cancelBtn.addEventListener('click', () => {
  submit(true, null)
})

confirmBtn.addEventListener('click', () => {
  confirm()
})

shade.addEventListener('pointerdown', (event) => {
  if (event.button === 2) {
    event.preventDefault()
    // 微信式右键逻辑：正在画则取消当前一笔；已有选区则清除重选（立刻恢复窗口识别）；无选区则退出截图
    if (annotations.isDrawing()) {
      annotations.cancelDraft()
      pointerMode = 'none'
      activePointerId = null
      draw()
    } else if (tracker.hasSelection()) {
      hoverPoint = pointOf(event)
      clearSelectionAndReset(true)
    } else {
      submit(true, null)
    }
    return
  }
  if (event.button !== 0) return

  // 任一屏开始交互即通知主进程清空其他屏的旧选区，且本屏显示提示语
  showHintBar = true
  window.electronAPI?.screenshot?.notifyActivate?.()

  const point = pointOf(event)
  activePointerId = event.pointerId
  try {
    shade.setPointerCapture(event.pointerId)
  } catch {
    // 忽略不支持 pointer capture 的环境
  }

  const hit = tracker.hitTest(point)
  hoverPoint = point
  // 选中标注/打码工具且落在选区内部 → 绘制（8 个手柄仍保留微调选区能力）
  if (activeTool !== null && hit === 'move') {
    pendingWindowClickRect = null
    pointerMode = 'annotation'
    const strokeWidth = activeTool === 'mosaic' ? mosaicStrokeWidth : undefined
    annotations.begin(activeTool, activeColor, point, strokeWidth)
    draw()
    return
  }

  if (!tracker.hasSelection()) {
    refreshHoverWindow(point)
    pendingWindowClickRect = hoverWindowRect
  } else {
    pendingWindowClickRect = null
  }

  pointerMode = 'selection'
  // 在已有选区外重新拖新选区时，若最终替换了选区需要让后续绘图干净；
  // 先走 beginInteraction，允许非标注模式下选区内部平移 + 任何模式下 8 手柄微调
  tracker.beginInteraction(point, { allowMove: activeTool === null })
  draw()
})

shade.addEventListener('pointermove', (event) => {
  const point = pointOf(event)
  hoverPoint = point
  if (activePointerId === null) {
    updateHoverCursor(point)
    if (!tracker.hasSelection()) {
      if (refreshHoverWindow(point)) draw()
    } else if (activeTool === 'mosaic') {
      draw()
    }
    return
  }
  if (activePointerId !== event.pointerId) return

  if (pointerMode === 'annotation') {
    if (annotations.update(point)) draw()
  } else if (pointerMode === 'selection') {
    if (tracker.pointerMove(point)) {
      // 一旦拖出有效自由选区，立刻放弃窗口单击吸附，无缝切回自由框选
      if (tracker.displayRect()) {
        pendingWindowClickRect = null
        hoverWindowRect = null
      }
      draw()
    }
  }
})

shade.addEventListener('pointerleave', () => {
  if (activePointerId !== null) return
  const hadHoverWindow = hoverWindowRect !== null
  hoverWindowRect = null
  if (hoverPoint) {
    hoverPoint = null
    if (activeTool === 'mosaic' || hadHoverWindow) draw()
  } else if (hadHoverWindow) {
    draw()
  }
})

window.addEventListener('wheel', (event) => {
  if (activeTool !== 'mosaic' || !tracker.hasSelection()) return
  if (event.deltaY === 0) return
  event.preventDefault()
  const delta = event.deltaY < 0 ? 6 : -6
  setMosaicStrokeWidth(mosaicStrokeWidth + delta)
}, { passive: false })

function finishPointer(event: PointerEvent): void {
  if (activePointerId !== event.pointerId) return
  const mode = pointerMode
  const clickWindow = pendingWindowClickRect
  pendingWindowClickRect = null
  activePointerId = null
  pointerMode = 'none'
  try {
    if (shade.hasPointerCapture(event.pointerId)) {
      shade.releasePointerCapture(event.pointerId)
    }
  } catch {
    // 忽略释放失败
  }

  const point = pointOf(event)
  if (mode === 'annotation') {
    annotations.commit(point)
    updateToolbarState()
    draw()
  } else if (mode === 'selection') {
    const changed = tracker.pointerUp(point)
    // 无选区状态下单击候选窗口（未拖超过最小框选阈值）→ 立即锁定该软件窗口为正式选区
    if (!tracker.hasSelection() && clickWindow && event.type !== 'pointercancel') {
      if (tracker.setSelection(clickWindow)) {
        hoverWindowRect = null
        draw()
      } else if (changed) {
        draw()
      }
    } else if (changed) {
      draw()
    }
  }
  updateHoverCursor(point)
}

shade.addEventListener('pointerup', finishPointer)
shade.addEventListener('pointercancel', finishPointer)

window.addEventListener('contextmenu', (event) => {
  event.preventDefault()
})

window.addEventListener('dblclick', (event) => {
  if (event.button !== 0) return
  // 标注模式下双击不误提交，避免连续落笔意外结束截图
  if (activeTool !== null) return
  confirm()
})

window.addEventListener('resize', () => {
  syncCanvasSize()
  rebuildMosaicSource()
  if (!tracker.hasSelection()) refreshHoverWindow(hoverPoint)
  draw()
})

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault()
    submit(true, null)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    confirm()
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    if (annotations.undo()) {
      updateToolbarState()
      draw()
    }
  } else if (activeTool === 'mosaic' && event.key === '[') {
    event.preventDefault()
    setMosaicStrokeWidth(mosaicStrokeWidth - 6)
  } else if (activeTool === 'mosaic' && event.key === ']') {
    event.preventDefault()
    setMosaicStrokeWidth(mosaicStrokeWidth + 6)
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

  api.onDeactivate?.(() => {
    showHintBar = false
    clearSelectionAndReset(false)
  })

  api.onWindowRectsUpdated?.((nextRects) => {
    windowRects = Array.isArray(nextRects) ? nextRects : []
    if (!tracker.hasSelection()) {
      refreshHoverWindow(hoverPoint)
      draw()
    }
  })

  const pending = await api.getPendingFrame()
  if (!pending) {
    submit(true, null)
    return
  }
  frame = pending
  windowRects = Array.isArray(pending.windowRects) ? pending.windowRects : []
  showHintBar = pending.isPrimaryTarget
  applyLocale(pending.locale)
  await loadFrameImage(pending.dataUrl)
  syncCanvasSize()
  rebuildMosaicSource()
  if (pending.initialCursorPoint) {
    hoverPoint = pending.initialCursorPoint
    refreshHoverWindow(hoverPoint)
  }
  draw()
  requestAnimationFrame(() => {
    api.notifyReady?.()
  })
}

void boot()
