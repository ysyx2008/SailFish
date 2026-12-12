import { describe, expect, it, vi } from 'vitest'
import {
  detectVisibleWindows,
  parseDetectedWindowListJson,
} from '../screenshot-window-detector'

describe('screenshot-window-detector', () => {
  it('parseDetectedWindowListJson：正确解析数组、容忍 PowerShell 单对象、过滤非法/过小项并应用坐标换算', () => {
    const singleObj = JSON.stringify({ x: 200, y: 100, width: 800, height: 600, title: 'Editor' })
    expect(parseDetectedWindowListJson(singleObj)).toEqual([
      { x: 200, y: 100, width: 800, height: 600, title: 'Editor' },
    ])

    const mixed = JSON.stringify([
      { x: 200, y: 100, width: 1600, height: 1200, title: 'HighDpi' },
      { x: 0, y: 0, width: 10, height: 10, title: 'TooSmall' },
      { x: 'bad', y: 0, width: 100, height: 100 },
    ])
    // 模拟 Windows 200% DPI 物理像素 → DIP 换算
    const scaled = parseDetectedWindowListJson(mixed, (r) => ({
      x: r.x / 2,
      y: r.y / 2,
      width: r.width / 2,
      height: r.height / 2,
    }))
    expect(scaled).toEqual([
      { x: 100, y: 50, width: 800, height: 600, title: 'HighDpi' },
    ])

    expect(parseDetectedWindowListJson('not json')).toEqual([])
    expect(parseDetectedWindowListJson('   ')).toEqual([])
  })

  it('macOS：调用 osascript -l JavaScript 并返回全局 DIP 窗口列表', async () => {
    const execCommand = vi.fn(async () => JSON.stringify([
      { x: 100, y: 50, width: 1200, height: 800, owner: 'Electron', title: '旗鱼' },
    ]))
    const res = await detectVisibleWindows({ platform: 'darwin', execCommand })
    expect(execCommand).toHaveBeenCalledWith(
      'osascript',
      ['-l', 'JavaScript', '-e', expect.stringContaining('CGWindowListCopyWindowInfo')],
      expect.any(Number),
    )
    expect(res).toEqual([
      { x: 100, y: 50, width: 1200, height: 800, owner: 'Electron', title: '旗鱼' },
    ])
  })

  it('Windows：调用 powershell.exe 并经 screenToDipRect 转成 DIP 坐标', async () => {
    const execCommand = vi.fn(async () => JSON.stringify([
      { x: 300, y: 150, width: 1500, height: 900, title: 'Notepad' },
    ]))
    const screenToDipRect = vi.fn((r) => ({
      x: r.x / 1.5,
      y: r.y / 1.5,
      width: r.width / 1.5,
      height: r.height / 1.5,
    }))
    const res = await detectVisibleWindows({
      platform: 'win32',
      execCommand,
      screenToDipRect,
    })
    expect(execCommand).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-Command']),
      expect.any(Number),
    )
    expect(screenToDipRect).toHaveBeenCalledTimes(1)
    expect(res).toEqual([
      { x: 200, y: 100, width: 1000, height: 600, title: 'Notepad' },
    ])
  })

  it('Linux 优雅降级返回空数组，子进程报错时安全兜底不抛异常', async () => {
    const execCommand = vi.fn(async () => {
      throw new Error('command failed')
    })
    expect(await detectVisibleWindows({ platform: 'linux', execCommand })).toEqual([])
    expect(execCommand).not.toHaveBeenCalled()

    expect(await detectVisibleWindows({ platform: 'darwin', execCommand })).toEqual([])
    expect(execCommand).toHaveBeenCalledTimes(1)
  })
})
