import { describe, expect, it } from 'vitest'
import { SelectionTracker } from '../screenshot-selection'
import type { DipPoint } from '../screenshot-geometry'

/** 模拟一次完整的按下→移动→抬起拖拽 */
function drag(t: SelectionTracker, from: DipPoint, to: DipPoint) {
  t.pointerDown(from)
  t.pointerMove(to)
  t.pointerUp(to)
}

/** 模拟一次带轻微手抖的点击（按下与抬起相差 1px） */
function click(t: SelectionTracker, at: DipPoint) {
  t.pointerDown(at)
  t.pointerUp({ x: at.x + 1, y: at.y + 1 })
}

/** 模拟双击：两次点击（第二次落在已有选区内）后触发 dblclick 确认 */
function doubleClick(t: SelectionTracker, at: DipPoint) {
  click(t, at)
  click(t, at)
  return t.confirmRect()
}

const RECT = { x: 100, y: 80, width: 200, height: 160 }

describe('SelectionTracker', () => {
  it('正常拖拽产生选区，确认（回车路径）返回该选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    expect(t.displayRect()).toEqual(RECT)
    expect(t.confirmRect()).toEqual(RECT)
  })

  it('已有选区后双击确认（选区内双击）返回选区，不是整屏', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    // 双击点落在选区内部
    expect(doubleClick(t, { x: 200, y: 160 })).toEqual(RECT)
  })

  it('已有选区后在选区外双击确认仍返回原选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    expect(doubleClick(t, { x: 600, y: 500 })).toEqual(RECT)
  })

  it('双击的第二次按下期间，已有选区不被冲掉（显示与确认都不变）', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    click(t, { x: 200, y: 160 })
    // 第二次按下刚发生、还没抬起的瞬间
    t.pointerDown({ x: 200, y: 160 })
    expect(t.displayRect()).toEqual(RECT)
    expect(t.confirmRect()).toEqual(RECT)
    t.pointerUp({ x: 200, y: 160 })
    expect(t.confirmRect()).toEqual(RECT)
  })

  it('回车与双击走同一判定：同状态下结果一致', () => {
    const a = new SelectionTracker()
    drag(a, { x: 100, y: 80 }, { x: 300, y: 240 })
    const viaEnter = a.confirmRect()

    const b = new SelectionTracker()
    drag(b, { x: 100, y: 80 }, { x: 300, y: 240 })
    const viaDoubleClick = doubleClick(b, { x: 200, y: 160 })

    expect(viaDoubleClick).toEqual(viaEnter)
  })

  it('从未框选过直接确认返回 null（=整屏，既定口径）', () => {
    const t = new SelectionTracker()
    expect(t.confirmRect()).toBeNull()
    // 单击、双击都不产生选区
    expect(doubleClick(t, { x: 400, y: 300 })).toBeNull()
  })

  it('小位移拖拽（小于最小边长）不算选区，确认仍是整屏', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 100 }, { x: 102, y: 150 })
    expect(t.confirmRect()).toBeNull()
  })

  it('已有选区后一次普通点击不清除选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    click(t, { x: 700, y: 600 })
    expect(t.confirmRect()).toEqual(RECT)
  })

  it('新的有效拖拽替换已有选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    drag(t, { x: 400, y: 300 }, { x: 500, y: 420 })
    expect(t.confirmRect()).toEqual({ x: 400, y: 300, width: 100, height: 120 })
  })

  it('反向拖拽（右下→左上）与正向结果一致', () => {
    const t = new SelectionTracker()
    drag(t, { x: 300, y: 240 }, { x: 100, y: 80 })
    expect(t.confirmRect()).toEqual(RECT)
  })

  it('拖拽进行中显示成形中的矩形；成形前仍显示已有选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    t.pointerDown({ x: 500, y: 400 })
    // 刚按下、位移未成形：显示旧选区，不闪烁消失
    expect(t.displayRect()).toEqual(RECT)
    t.pointerMove({ x: 502, y: 401 })
    expect(t.displayRect()).toEqual(RECT)
    // 位移成形后切换为新矩形
    t.pointerMove({ x: 700, y: 560 })
    expect(t.displayRect()).toEqual({ x: 500, y: 400, width: 200, height: 160 })
    t.pointerUp({ x: 700, y: 560 })
    expect(t.confirmRect()).toEqual({ x: 500, y: 400, width: 200, height: 160 })
  })

  it('没有按下时的移动/抬起是无操作', () => {
    const t = new SelectionTracker()
    expect(t.pointerMove({ x: 10, y: 10 })).toBe(false)
    expect(t.pointerUp({ x: 10, y: 10 })).toBe(false)
    expect(t.confirmRect()).toBeNull()
  })
})
