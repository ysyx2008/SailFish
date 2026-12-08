/**
 * 截图框选的选区状态机（纯逻辑，无 DOM）：框选页把鼠标事件喂进来，
 * 这里决定「当前应显示的选区」与「确认时提交哪个矩形」。
 *
 * 关键规则（修双击确认截到整屏的 bug）：
 * - 一次按下→抬起若位移小到不构成选区（普通点击、双击的第二次点击、
 *   手抖），不算开始新选区，已有选区原样保留——双击的第二次按下
 *   因此不会再把第一次拖出的选区冲成零面积矩形；
 * - 确认（回车 / 双击共用同一出口 confirmRect）只认已成形的选区；
 *   从未产生过选区时返回 null，调用方按「整屏」处理（既定口径不变）。
 */
import {
  isEmptySelection,
  normalizeSelection,
  type DipPoint,
  type DipRect,
} from './screenshot-geometry'

export class SelectionTracker {
  /** 拖拽起点（按下后、抬起前非空） */
  private dragStart: DipPoint | null = null
  /** 拖拽当前点 */
  private dragCurrent: DipPoint | null = null
  /** 已成形的选区（最近一次有效拖拽的结果） */
  private committed: DipRect | null = null

  /** 按下：只记拖拽起点，绝不动已有选区 */
  pointerDown(point: DipPoint): void {
    this.dragStart = point
    this.dragCurrent = point
  }

  /** 移动：拖拽中更新当前点；不在拖拽中返回 false */
  pointerMove(point: DipPoint): boolean {
    if (!this.dragStart) return false
    this.dragCurrent = point
    return true
  }

  /**
   * 抬起：拖拽矩形成形（达到最小边长）才替换已有选区；
   * 只是点击（矩形过小）则丢弃本次拖拽、已有选区保留。
   * 不在拖拽中返回 false。
   */
  pointerUp(point: DipPoint): boolean {
    if (!this.dragStart) return false
    const rect = normalizeSelection(this.dragStart, point)
    if (!isEmptySelection(rect)) this.committed = rect
    this.dragStart = null
    this.dragCurrent = null
    return true
  }

  /** 拖拽进行中的矩形（尚未成形时为 null） */
  private dragRect(): DipRect | null {
    if (!this.dragStart || !this.dragCurrent) return null
    const rect = normalizeSelection(this.dragStart, this.dragCurrent)
    return isEmptySelection(rect) ? null : rect
  }

  /** 当前应显示的选区：成形中的拖拽矩形优先，否则已确认的选区 */
  displayRect(): DipRect | null {
    return this.dragRect() ?? this.committed
  }

  /**
   * 确认时提交的矩形（回车与双击共用，保证两者结果一致）：
   * 有成形选区返回它；从未产生过选区返回 null（= 整屏）。
   */
  confirmRect(): DipRect | null {
    return this.displayRect()
  }
}
