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

  it('命中测试准确区分四角、四边、内部平移与外部', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    expect(t.hitTest({ x: 100, y: 80 })).toBe('nw')
    expect(t.hitTest({ x: 300, y: 80 })).toBe('ne')
    expect(t.hitTest({ x: 300, y: 240 })).toBe('se')
    expect(t.hitTest({ x: 100, y: 240 })).toBe('sw')
    expect(t.hitTest({ x: 200, y: 80 })).toBe('n')
    expect(t.hitTest({ x: 300, y: 160 })).toBe('e')
    expect(t.hitTest({ x: 200, y: 240 })).toBe('s')
    expect(t.hitTest({ x: 100, y: 160 })).toBe('w')
    expect(t.hitTest({ x: 200, y: 160 })).toBe('move')
    expect(t.hitTest({ x: 500, y: 500 })).toBe('outside')
  })

  it('拖动内部可整体平移选区，并自动夹在视口边界内', () => {
    const t = new SelectionTracker()
    t.setBounds({ width: 800, height: 600 })
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })

    // 向右下平移 (+50, +40)
    expect(t.beginInteraction({ x: 200, y: 160 })).toBe('move')
    t.pointerMove({ x: 250, y: 200 })
    t.pointerUp({ x: 250, y: 200 })
    expect(t.confirmRect()).toEqual({ x: 150, y: 120, width: 200, height: 160 })

    // 继续大幅拖出右下边界：宽高不变，位置被夹在视口内
    t.beginInteraction({ x: 250, y: 200 })
    t.pointerMove({ x: 1200, y: 900 })
    t.pointerUp({ x: 1200, y: 900 })
    expect(t.confirmRect()).toEqual({ x: 600, y: 440, width: 200, height: 160 })
  })

  it('拖动 8 个手柄可微调选区大小，拖过对边自然翻转', () => {
    const t = new SelectionTracker()
    t.setBounds({ width: 800, height: 600 })
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })

    // 拖东南角往右下拉大
    expect(t.beginInteraction({ x: 300, y: 240 })).toBe('se')
    t.pointerMove({ x: 400, y: 300 })
    t.pointerUp({ x: 400, y: 300 })
    expect(t.confirmRect()).toEqual({ x: 100, y: 80, width: 300, height: 220 })

    // 拖西边越过东边 (x=400 → 500)，自然翻转
    expect(t.beginInteraction({ x: 100, y: 180 })).toBe('w')
    t.pointerMove({ x: 500, y: 180 })
    t.pointerUp({ x: 500, y: 180 })
    expect(t.confirmRect()).toEqual({ x: 400, y: 80, width: 100, height: 220 })
  })

  it('标注模式下禁用内部平移（allowMove=false），选区外重框与 8 手柄缩放仍正常', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    // 手柄仍可缩放
    expect(t.beginInteraction({ x: 300, y: 240 }, { allowMove: false })).toBe('se')
    t.pointerUp({ x: 320, y: 260 })
    expect(t.confirmRect()).toEqual({ x: 100, y: 80, width: 220, height: 180 })
  })

  it('选区内双击确认在 beginInteraction 模式下依然保留原选区', () => {
    const t = new SelectionTracker()
    drag(t, { x: 100, y: 80 }, { x: 300, y: 240 })
    t.beginInteraction({ x: 200, y: 160 })
    t.pointerUp({ x: 201, y: 161 })
    t.beginInteraction({ x: 200, y: 160 })
    t.pointerUp({ x: 200, y: 160 })
    expect(t.confirmRect()).toEqual(RECT)
  })

  it('setSelection：直接锁定窗口矩形并自动夹紧到视口内，紧接第二次点击双击确认仍提交该窗口', () => {
    const t = new SelectionTracker()
    t.setBounds({ width: 800, height: 600 })
    // 越界矩形被夹紧回视口
    expect(t.setSelection({ x: -20, y: 40, width: 520, height: 600 })).toBe(true)
    expect(t.confirmRect()).toEqual({ x: 0, y: 40, width: 500, height: 560 })
    // 过小矩形拒绝
    expect(t.setSelection({ x: 10, y: 10, width: 2, height: 2 })).toBe(false)
    // 模拟双击的第二下点击在窗口内部，仍保留原窗口选区
    t.beginInteraction({ x: 200, y: 200 })
    t.pointerUp({ x: 201, y: 200 })
    expect(t.confirmRect()).toEqual({ x: 0, y: 40, width: 500, height: 560 })
  })
})
