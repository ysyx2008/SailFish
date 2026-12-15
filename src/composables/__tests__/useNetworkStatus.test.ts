import { describe, it, expect, afterEach, vi } from 'vitest'
import { attachNetworkStatusListeners, getNetworkOnlineRef } from '../useNetworkStatus'

describe('useNetworkStatus', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('读取初始在线态，响应 online / offline 事件，并在最后一个订阅释放后解绑监听', () => {
    const listeners = new Map<string, Set<() => void>>()
    const mockWindow = {
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn)
      }),
    }
    vi.stubGlobal('window', mockWindow)
    vi.stubGlobal('navigator', { onLine: false })

    const isOnline = getNetworkOnlineRef()
    const releaseA = attachNetworkStatusListeners()
    const releaseB = attachNetworkStatusListeners()

    expect(isOnline.value).toBe(false)
    expect(mockWindow.addEventListener).toHaveBeenCalledTimes(2)

    for (const fn of listeners.get('online') ?? []) fn()
    expect(isOnline.value).toBe(true)

    // 释放一个订阅者仍保持监听
    releaseA()
    expect(mockWindow.removeEventListener).not.toHaveBeenCalled()

    for (const fn of listeners.get('offline') ?? []) fn()
    expect(isOnline.value).toBe(false)

    // 释放最后一个订阅者后解绑
    releaseB()
    expect(mockWindow.removeEventListener).toHaveBeenCalledTimes(2)
  })
})
