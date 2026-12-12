/**
 * 截图框选的选区状态机（纯逻辑，无 DOM）：框选页把鼠标/指针事件喂进来，
 * 这里决定「当前应显示的选区」「命中哪一个手柄/区域」与「确认时提交哪个矩形」。
 *
 * 关键规则：
 * - 一次按下→抬起若位移小到不构成有效拖拽（普通点击、双击的第二次点击、
 *   手抖），不算开始新选区，已有选区原样保留——双击的第二次按下不会把
 *   已有选区冲成零面积矩形；
 * - 已有选区支持 8 个角/边手柄微调大小（支持拖过对边自然翻转）与选区内部
 *   整体平移，且始终夹在视口边界内；
 * - 确认（回车 / 双击 / 工具条 ✓ 共用同一出口 confirmRect）只认已成形选区；
 *   从未产生过选区时返回 null，调用方按「整屏」处理。
 */
import {
  isEmptySelection,
  normalizeSelection,
  type DipPoint,
  type DipRect,
  type PixelSize,
} from './screenshot-geometry'

export type SelectionHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
export type SelectionHit = SelectionHandle | 'move' | 'outside'

export interface HandlePosition {
  handle: SelectionHandle
  x: number
  y: number
}

type InteractionState =
  | { kind: 'new-drag'; start: DipPoint; current: DipPoint }
  | { kind: 'move'; start: DipPoint; current: DipPoint; origin: DipRect }
  | { kind: 'resize'; handle: SelectionHandle; start: DipPoint; current: DipPoint; origin: DipRect }

const DEFAULT_HANDLE_TOLERANCE = 8
const MOVE_THRESHOLD = 2

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/** 计算选区 8 个微调手柄的中心点（DIP 坐标） */
export function getSelectionHandles(rect: DipRect): HandlePosition[] {
  const x0 = rect.x
  const y0 = rect.y
  const x1 = rect.x + rect.width
  const y1 = rect.y + rect.height
  const mx = x0 + rect.width / 2
  const my = y0 + rect.height / 2
  return [
    { handle: 'nw', x: x0, y: y0 },
    { handle: 'ne', x: x1, y: y0 },
    { handle: 'se', x: x1, y: y1 },
    { handle: 'sw', x: x0, y: y1 },
    { handle: 'n', x: mx, y: y0 },
    { handle: 'e', x: x1, y: my },
    { handle: 's', x: mx, y: y1 },
    { handle: 'w', x: x0, y: my },
  ]
}

export function cursorForSelectionHit(hit: SelectionHit): string {
  switch (hit) {
    case 'nw':
    case 'se':
      return 'nwse-resize'
    case 'ne':
    case 'sw':
      return 'nesw-resize'
    case 'n':
    case 's':
      return 'ns-resize'
    case 'e':
    case 'w':
      return 'ew-resize'
    case 'move':
      return 'move'
    default:
      return 'crosshair'
  }
}

export class SelectionTracker {
  private interaction: InteractionState | null = null
  /** 已成形的选区（最近一次有效拖拽/微调的结果） */
  private committed: DipRect | null = null
  /** 可选视口边界：设置后平移/缩放不会超出视口 */
  private bounds: PixelSize | null = null

  setBounds(bounds: PixelSize | null): void {
    this.bounds = bounds && bounds.width >= 1 && bounds.height >= 1 ? bounds : null
  }

  hasSelection(): boolean {
    return this.displayRect() !== null
  }

  isInteracting(): boolean {
    return this.interaction !== null
  }

  /** 清空当前选区与进行中的交互（右键取消选区、多屏失活时使用） */
  clear(): void {
    this.interaction = null
    this.committed = null
  }

  /** 直接锁定一个外部给定的选区（如微信式单击自动识别到的软件窗口） */
  setSelection(rect: DipRect): boolean {
    if (isEmptySelection(rect)) return false
    let next: DipRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    if (this.bounds) {
      const x0 = clamp(next.x, 0, this.bounds.width)
      const y0 = clamp(next.y, 0, this.bounds.height)
      const x1 = clamp(next.x + next.width, 0, this.bounds.width)
      const y1 = clamp(next.y + next.height, 0, this.bounds.height)
      next = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
      if (isEmptySelection(next)) return false
    }
    this.interaction = null
    this.committed = next
    return true
  }

  /** 命中测试：四角手柄优先于四边，再其次选区内部 */
  hitTest(point: DipPoint, tolerance = DEFAULT_HANDLE_TOLERANCE): SelectionHit {
    const rect = this.committed
    if (!rect || isEmptySelection(rect)) return 'outside'

    const x0 = rect.x
    const y0 = rect.y
    const x1 = rect.x + rect.width
    const y1 = rect.y + rect.height

    // 四角优先，避免小选区时边抢占角
    const corners: Array<{ handle: SelectionHandle; x: number; y: number }> = [
      { handle: 'nw', x: x0, y: y0 },
      { handle: 'ne', x: x1, y: y0 },
      { handle: 'se', x: x1, y: y1 },
      { handle: 'sw', x: x0, y: y1 },
    ]
    for (const c of corners) {
      if (Math.abs(point.x - c.x) <= tolerance && Math.abs(point.y - c.y) <= tolerance) {
        return c.handle
      }
    }

    // 四边（整条边都可拖，比只点中点顺手得多）
    const withinX = point.x >= x0 - tolerance && point.x <= x1 + tolerance
    const withinY = point.y >= y0 - tolerance && point.y <= y1 + tolerance
    if (withinX && Math.abs(point.y - y0) <= tolerance) return 'n'
    if (withinX && Math.abs(point.y - y1) <= tolerance) return 's'
    if (withinY && Math.abs(point.x - x0) <= tolerance) return 'w'
    if (withinY && Math.abs(point.x - x1) <= tolerance) return 'e'

    if (point.x > x0 && point.x < x1 && point.y > y0 && point.y < y1) {
      return 'move'
    }
    return 'outside'
  }

  private clampPoint(point: DipPoint): DipPoint {
    if (!this.bounds) return point
    return {
      x: clamp(point.x, 0, this.bounds.width),
      y: clamp(point.y, 0, this.bounds.height),
    }
  }

  private computeMovedRect(origin: DipRect, start: DipPoint, current: DipPoint): DipRect {
    const dx = current.x - start.x
    const dy = current.y - start.y
    if (Math.abs(dx) < MOVE_THRESHOLD && Math.abs(dy) < MOVE_THRESHOLD) {
      return origin
    }
    let nextX = origin.x + dx
    let nextY = origin.y + dy
    if (this.bounds) {
      nextX = clamp(nextX, 0, Math.max(0, this.bounds.width - origin.width))
      nextY = clamp(nextY, 0, Math.max(0, this.bounds.height - origin.height))
    }
    return { x: nextX, y: nextY, width: origin.width, height: origin.height }
  }

  private computeResizedRect(
    origin: DipRect,
    handle: SelectionHandle,
    currentRaw: DipPoint,
  ): DipRect {
    const current = this.clampPoint(currentRaw)
    let x0 = origin.x
    let y0 = origin.y
    let x1 = origin.x + origin.width
    let y1 = origin.y + origin.height

    if (handle.includes('w')) x0 = current.x
    if (handle.includes('e')) x1 = current.x
    if (handle.includes('n')) y0 = current.y
    if (handle.includes('s')) y1 = current.y

    return normalizeSelection({ x: x0, y: y0 }, { x: x1, y: y1 })
  }

  /**
   * 完整交互入口：自动按落点判断是 8 手柄缩放、选区平移还是重新框选。
   * 返回本次开始的交互类型，方便调用方决定是否屏蔽内部平移（如标注模式下）。
   */
  beginInteraction(
    point: DipPoint,
    options?: { allowMove?: boolean; tolerance?: number },
  ): SelectionHit {
    const allowMove = options?.allowMove !== false
    const hit = this.hitTest(point, options?.tolerance)
    const clamped = this.clampPoint(point)

    if (this.committed && hit !== 'outside' && hit !== 'move') {
      this.interaction = {
        kind: 'resize',
        handle: hit,
        start: clamped,
        current: clamped,
        origin: this.committed,
      }
      return hit
    }

    if (this.committed && hit === 'move' && allowMove) {
      this.interaction = {
        kind: 'move',
        start: clamped,
        current: clamped,
        origin: this.committed,
      }
      return 'move'
    }

    this.interaction = { kind: 'new-drag', start: clamped, current: clamped }
    return 'outside'
  }

  /** 兼容基础拖拽入口：按下只记拖拽起点，绝不动已有选区 */
  pointerDown(point: DipPoint): void {
    const clamped = this.clampPoint(point)
    this.interaction = { kind: 'new-drag', start: clamped, current: clamped }
  }

  /** 移动：拖拽/微调中更新当前点；不在交互中返回 false */
  pointerMove(point: DipPoint): boolean {
    if (!this.interaction) return false
    this.interaction.current = this.clampPoint(point)
    return true
  }

  /**
   * 抬起：结束当前交互。
   * - 新拖拽：矩形成形（达到最小边长）才替换已有选区；小位移点击保留原选区。
   * - 平移 / 缩放：结果有效则写回已成形选区。
   * 不在交互中返回 false。
   */
  pointerUp(point: DipPoint): boolean {
    if (!this.interaction) return false
    this.interaction.current = this.clampPoint(point)
    const active = this.activeRect()
    if (active && !isEmptySelection(active)) {
      this.committed = active
    }
    this.interaction = null
    return true
  }

  private activeRect(): DipRect | null {
    const state = this.interaction
    if (!state) return null
    if (state.kind === 'new-drag') {
      const rect = normalizeSelection(state.start, state.current)
      return isEmptySelection(rect) ? null : rect
    }
    if (state.kind === 'move') {
      return this.computeMovedRect(state.origin, state.start, state.current)
    }
    const resized = this.computeResizedRect(state.origin, state.handle, state.current)
    return isEmptySelection(resized) ? state.origin : resized
  }

  /** 当前应显示的选区：进行中的交互矩形优先，否则已确认的选区 */
  displayRect(): DipRect | null {
    return this.activeRect() ?? this.committed
  }

  /**
   * 确认时提交的矩形（回车 / 双击 / 工具条 ✓ 共用，保证结果一致）：
   * 有成形选区返回它；从未产生过选区返回 null（= 整屏）。
   */
  confirmRect(): DipRect | null {
    return this.displayRect()
  }
}
