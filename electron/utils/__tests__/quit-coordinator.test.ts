import { describe, it, expect, vi, afterEach } from 'vitest'
import { QuitCoordinator } from '../quit-coordinator'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('QuitCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('立即更新（quitAndInstall）：必须先等清理完成，再拉起安装器', async () => {
    const order: string[] = []
    const gate = deferred<void>()
    const coordinator = new QuitCoordinator({
      cleanup: async () => {
        order.push('cleanup:start')
        await gate.promise
        order.push('cleanup:done')
      },
      tryInstallPendingUpdate: () => false,
      quit: vi.fn(),
    })

    const task = coordinator.prepareQuitAndInstall(() => {
      order.push('quitAndInstall')
    })

    await Promise.resolve()
    expect(order).toEqual(['cleanup:start'])

    gate.resolve()
    await task

    expect(order).toEqual(['cleanup:start', 'cleanup:done', 'quitAndInstall'])
    expect(coordinator.isCleanedUp).toBe(true)

    // 之后 autoUpdater.quitAndInstall 触发的 before-quit 应直接放行
    const preventDefault = vi.fn()
    coordinator.handleBeforeQuitWhenForced({ preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('退出时安装：拦截首次 before-quit，清理完成后拉起安装器，第二次 before-quit 直接放行', async () => {
    const order: string[] = []
    const gate = deferred<void>()
    const quit = vi.fn()
    const coordinator = new QuitCoordinator({
      cleanup: async () => {
        order.push('cleanup:start')
        await gate.promise
        order.push('cleanup:done')
      },
      tryInstallPendingUpdate: () => {
        order.push('installPending')
        return true
      },
      quit,
    })

    const firstEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(firstEvent)
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['cleanup:start'])

    gate.resolve()
    await vi.waitFor(() => {
      expect(order).toEqual(['cleanup:start', 'cleanup:done', 'installPending'])
    })
    expect(quit).not.toHaveBeenCalled()

    // 安装器触发的第二次 before-quit 放行
    const secondEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(secondEvent)
    expect(secondEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('普通退出（无待装更新）：拦截首次 before-quit，清理完成后再次调用 quit()', async () => {
    const gate = deferred<void>()
    const quit = vi.fn()
    const coordinator = new QuitCoordinator({
      cleanup: () => gate.promise,
      tryInstallPendingUpdate: () => false,
      quit,
    })

    const firstEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(firstEvent)
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()

    gate.resolve()
    await vi.waitFor(() => {
      expect(quit).toHaveBeenCalledTimes(1)
    })

    const secondEvent = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(secondEvent)
    expect(secondEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('并发重复进入 before-quit：只跑一次 cleanup，只触发一次后续退出', async () => {
    const gate = deferred<void>()
    const cleanup = vi.fn(() => gate.promise)
    const quit = vi.fn()
    const coordinator = new QuitCoordinator({
      cleanup,
      tryInstallPendingUpdate: () => false,
      quit,
    })

    const e1 = { preventDefault: vi.fn() }
    const e2 = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(e1)
    coordinator.handleBeforeQuitWhenForced(e2)

    expect(e1.preventDefault).toHaveBeenCalledTimes(1)
    expect(e2.preventDefault).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)

    gate.resolve()
    await vi.waitFor(() => {
      expect(quit).toHaveBeenCalledTimes(1)
    })
  })

  it('清理卡死超时时仍放行退出，避免应用无法关闭', async () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const quit = vi.fn()
    const coordinator = new QuitCoordinator({
      cleanup: () => new Promise(() => { /* 永不 resolve */ }),
      tryInstallPendingUpdate: () => false,
      quit,
      timeoutMs: 3000,
      onTimeout,
    })

    const event = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3000)

    expect(onTimeout).toHaveBeenCalledWith(3000)
    expect(coordinator.isCleanedUp).toBe(true)
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('清理抛出异常时仍放行退出', async () => {
    const quit = vi.fn()
    const coordinator = new QuitCoordinator({
      cleanup: async () => {
        throw new Error('boom')
      },
      tryInstallPendingUpdate: () => false,
      quit,
    })

    const event = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(event)

    await vi.waitFor(() => {
      expect(quit).toHaveBeenCalledTimes(1)
    })
    expect(coordinator.isCleanedUp).toBe(true)
  })

  it('外部已标记清理完成（如 SIGTERM 路径）：before-quit 直接放行', () => {
    const cleanup = vi.fn(async () => {})
    const tryInstallPendingUpdate = vi.fn(() => true)
    const coordinator = new QuitCoordinator({
      cleanup,
      tryInstallPendingUpdate,
      quit: vi.fn(),
    })

    coordinator.markCleanedUp()
    const event = { preventDefault: vi.fn() }
    coordinator.handleBeforeQuitWhenForced(event)

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
    expect(tryInstallPendingUpdate).not.toHaveBeenCalled()
  })

  it('onBeforeCleanup 在清理开始前立刻同步触发且只触发一次（用于即刻隐藏窗口）', async () => {
    const order: string[] = []
    const gate = deferred<void>()
    const onBeforeCleanup = vi.fn(() => order.push('hideWindow'))
    const coordinator = new QuitCoordinator({
      onBeforeCleanup,
      cleanup: async () => {
        order.push('cleanup:start')
        await gate.promise
        order.push('cleanup:done')
      },
      tryInstallPendingUpdate: () => false,
      quit: vi.fn(),
    })

    coordinator.handleBeforeQuitWhenForced({ preventDefault: vi.fn() })
    coordinator.handleBeforeQuitWhenForced({ preventDefault: vi.fn() })

    expect(onBeforeCleanup).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['hideWindow', 'cleanup:start'])

    gate.resolve()
    await vi.waitFor(() => {
      expect(order).toEqual(['hideWindow', 'cleanup:start', 'cleanup:done'])
    })
  })
})
