import { describe, expect, it } from 'vitest'
import {
  hitTestDetectedWindow,
  projectWindowsToDisplay,
  type DetectedWindowRect,
} from '../screenshot-window-hit'

describe('screenshot-window-hit', () => {
  it('projectWindowsToDisplay：按多屏边界裁切、平移到本地坐标，保持 Z-order 并去重与过滤过小窗口', () => {
    const globals: DetectedWindowRect[] = [
      // 完整落在副屏 (x=1440..3360)
      { x: 1600, y: 100, width: 800, height: 600, owner: 'WeChat', title: '微信' },
      // 跨主副屏的窗口：主屏占 240px，副屏占 360px
      { x: 1200, y: 50, width: 600, height: 400, owner: 'Browser' },
      // 与上一项在主屏裁切后几何完全一致的重复壳窗口（应去重）
      { x: 1200, y: 50, width: 500, height: 400, owner: 'BrowserHelper' },
      // 过小窗口（高仅 10px，应过滤）
      { x: 100, y: 100, width: 200, height: 10 },
      // 完全落在主屏
      { x: 80, y: 60, width: 1000, height: 700, owner: 'SailFish' },
    ]

    const primaryLocal = projectWindowsToDisplay(globals, { x: 0, y: 0, width: 1440, height: 900 })
    expect(primaryLocal).toEqual([
      { x: 1200, y: 50, width: 240, height: 400, owner: 'Browser' },
      { x: 80, y: 60, width: 1000, height: 700, owner: 'SailFish' },
    ])

    const secondaryLocal = projectWindowsToDisplay(globals, { x: 1440, y: 0, width: 1920, height: 1080 })
    expect(secondaryLocal).toEqual([
      { x: 160, y: 100, width: 800, height: 600, owner: 'WeChat', title: '微信' },
      { x: 0, y: 50, width: 360, height: 400, owner: 'Browser' },
      { x: 0, y: 50, width: 260, height: 400, owner: 'BrowserHelper' },
    ])
  })

  it('hitTestDetectedWindow：严格按 Z-order 命中顶层窗口，桌面空白处回退为整屏', () => {
    const locals: DetectedWindowRect[] = [
      // 顶层小窗口
      { x: 200, y: 200, width: 300, height: 200 },
      // 底层大窗口（被上面盖住一块）
      { x: 100, y: 100, width: 800, height: 600 },
    ]
    const viewport = { width: 1440, height: 900 }

    // 重叠区域命中顶层小窗口
    expect(hitTestDetectedWindow({ x: 250, y: 250 }, locals, viewport)).toEqual({
      x: 200,
      y: 200,
      width: 300,
      height: 200,
    })

    // 非重叠区域命中底层大窗口
    expect(hitTestDetectedWindow({ x: 150, y: 150 }, locals, viewport)).toEqual({
      x: 100,
      y: 100,
      width: 800,
      height: 600,
    })

    // 窗口外桌面空白处回退为整屏
    expect(hitTestDetectedWindow({ x: 1200, y: 800 }, locals, viewport)).toEqual({
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    })
  })

  it('hitTestDetectedWindow：无窗口列表或点在视口外时返回 null', () => {
    const viewport = { width: 1440, height: 900 }
    expect(hitTestDetectedWindow({ x: 100, y: 100 }, [], viewport)).toBeNull()
    expect(hitTestDetectedWindow(null, [{ x: 0, y: 0, width: 400, height: 300 }], viewport)).toBeNull()
    expect(hitTestDetectedWindow({ x: -1, y: 100 }, [{ x: 0, y: 0, width: 400, height: 300 }], viewport)).toBeNull()
    expect(hitTestDetectedWindow({ x: 1500, y: 100 }, [{ x: 0, y: 0, width: 400, height: 300 }], viewport)).toBeNull()
  })
})
