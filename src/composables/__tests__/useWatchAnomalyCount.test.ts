// @vitest-environment jsdom
import { createApp, defineComponent } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WatchDefinition } from '@shared/types'
import { countWatchAnomalies, useWatchAnomalyCount } from '../useWatchAnomalyCount'

function makeWatch(overrides: Partial<WatchDefinition> = {}): WatchDefinition {
  return {
    id: 'w-1',
    name: '测试关切',
    enabled: true,
    triggers: [{ type: 'manual' }],
    prompt: 'check',
    execution: { type: 'assistant' },
    output: { type: 'log' },
    priority: 5,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

function mountComposable() {
  let state!: ReturnType<typeof useWatchAnomalyCount>
  const Comp = defineComponent({
    setup() {
      state = useWatchAnomalyCount()
      return () => null
    },
  })
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp(Comp)
  app.mount(root)
  return {
    state,
    unmount: () => {
      app.unmount()
      root.remove()
    },
  }
}

describe('countWatchAnomalies', () => {
  it('只统计启用中且上次失败或超时的用户关切，忽略暂停与内置心跳', () => {
    const watches: WatchDefinition[] = [
      makeWatch({ id: 'a', enabled: true, lastRun: { at: 1, status: 'failed', duration: 10, triggerType: 'cron' } }),
      makeWatch({ id: 'b', enabled: true, lastRun: { at: 2, status: 'timeout', duration: 10, triggerType: 'cron' } }),
      makeWatch({ id: 'c', enabled: false, lastRun: { at: 3, status: 'failed', duration: 10, triggerType: 'cron' } }),
      makeWatch({ id: 'd', enabled: true, lastRun: { at: 4, status: 'completed', duration: 10, triggerType: 'cron' } }),
      makeWatch({ id: 'e', enabled: true, lastRun: { at: 5, status: 'running', duration: 0, triggerType: 'manual' } }),
      makeWatch({ id: '__wakeup__', enabled: true, lastRun: { at: 6, status: 'failed', duration: 10, triggerType: 'heartbeat' } }),
      makeWatch({ id: '__daily_patrol__', enabled: true, lastRun: { at: 7, status: 'timeout', duration: 10, triggerType: 'cron' } }),
    ]
    expect(countWatchAnomalies(watches)).toBe(2)
  })
})

describe('useWatchAnomalyCount', () => {
  let watches: WatchDefinition[]
  let changedCb: ((data?: { watchId?: string; action?: string }) => void) | null
  let startedCb: ((data: { watchId: string }) => void) | null
  let completedCb: ((data: { watchId: string }) => void) | null
  let unsubChanged: ReturnType<typeof vi.fn>
  let unsubStarted: ReturnType<typeof vi.fn>
  let unsubCompleted: ReturnType<typeof vi.fn>
  let getAllMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    watches = [
      makeWatch({ id: 'w-1', enabled: true, lastRun: { at: 1, status: 'failed', duration: 10, triggerType: 'cron' } }),
      makeWatch({ id: 'w-2', enabled: true, lastRun: { at: 2, status: 'timeout', duration: 10, triggerType: 'cron' } }),
    ]
    changedCb = null
    startedCb = null
    completedCb = null
    unsubChanged = vi.fn()
    unsubStarted = vi.fn()
    unsubCompleted = vi.fn()
    getAllMock = vi.fn(async () => watches.map(w => ({ ...w, lastRun: w.lastRun ? { ...w.lastRun } : undefined })))

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        watch: {
          getAll: getAllMock,
          onChanged: vi.fn((cb: (data?: { watchId?: string; action?: string }) => void) => {
            changedCb = cb
            return unsubChanged
          }),
          onTaskStarted: vi.fn((cb: (data: { watchId: string }) => void) => {
            startedCb = cb
            return unsubStarted
          }),
          onTaskCompleted: vi.fn((cb: (data: { watchId: string }) => void) => {
            completedCb = cb
            return unsubCompleted
          }),
        },
      },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('暂停报错关切后通过 watch:changed 立即递减并归零', async () => {
    const { state, unmount } = mountComposable()
    await flushPromises()
    expect(state.anomalyCount.value).toBe(2)

    // 暂停第一个报错关切
    watches[0].enabled = false
    changedCb?.({ watchId: 'w-1', action: 'toggled' })
    await flushPromises()
    expect(state.anomalyCount.value).toBe(1)

    // 暂停第二个报错关切
    watches[1].enabled = false
    changedCb?.({ watchId: 'w-2', action: 'toggled' })
    await flushPromises()
    expect(state.anomalyCount.value).toBe(0)

    unmount()
    expect(unsubChanged).toHaveBeenCalledTimes(1)
    expect(unsubStarted).toHaveBeenCalledTimes(1)
    expect(unsubCompleted).toHaveBeenCalledTimes(1)
  })

  it('开始重试（task-started）与执行结束（task-completed）都会同步异常数', async () => {
    const { state, unmount } = mountComposable()
    await flushPromises()
    expect(state.anomalyCount.value).toBe(2)

    // 点击重试：状态先进入 running
    watches[0].lastRun = { at: 3, status: 'running', duration: 0, triggerType: 'manual' }
    startedCb?.({ watchId: 'w-1' })
    await flushPromises()
    expect(state.anomalyCount.value).toBe(1)

    // 重试失败：异常数回到 2
    watches[0].lastRun = { at: 4, status: 'failed', duration: 20, triggerType: 'manual' }
    completedCb?.({ watchId: 'w-1' })
    await flushPromises()
    expect(state.anomalyCount.value).toBe(2)

    unmount()
  })

  it('并发刷新乱序返回时，旧响应不会覆盖最新结果', async () => {
    const resolvers: Array<(list: WatchDefinition[]) => void> = []
    getAllMock.mockImplementation(
      () => new Promise<WatchDefinition[]>(resolve => { resolvers.push(resolve) }),
    )

    const { state, unmount } = mountComposable()
    expect(resolvers).toHaveLength(1)

    // 第一次请求尚未返回时，触发了暂停导致的第二次刷新
    changedCb?.({ watchId: 'w-1', action: 'toggled' })
    expect(resolvers).toHaveLength(2)

    // 第二次（最新）先返回：异常数为 0
    resolvers[1]([makeWatch({ id: 'w-1', enabled: false, lastRun: { at: 1, status: 'failed', duration: 10, triggerType: 'cron' } })])
    await flushPromises()
    expect(state.anomalyCount.value).toBe(0)

    // 第一次（过期）后返回：不应把 0 覆盖回 2
    resolvers[0](watches)
    await flushPromises()
    expect(state.anomalyCount.value).toBe(0)

    unmount()
  })
})
