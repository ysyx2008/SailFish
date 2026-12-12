/**
 * 持有等待检查点测试（卡点 4）：
 * waitWhileHeld 此前只在有后台工作待办时才设检查点，只等伙计时
 * waitForKnock 没有任何超时——伙计挂死不敲门，父回合无限期静默持有。
 * 修复后检查点恒设，本测试钉住它依赖的两条机制语义：
 * - waitForWake 带 checkpointMs 时，到点必以 'checkpoint' 返回；
 * - 不带 checkpointMs 时只被叫醒/中止唤醒（旧行为，供对照）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BackgroundWatchList } from '../background-watch'

describe('BackgroundWatchList.waitForWake checkpoint', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('resolves with checkpoint when the checkpoint elapses without any wake', async () => {
    const list = new BackgroundWatchList()
    const signal = new AbortController().signal
    const pending = list.waitForWake(signal, 180_000)
    let settled: string | null = null
    void pending.then(v => { settled = v })

    await vi.advanceTimersByTimeAsync(179_000)
    expect(settled).toBeNull()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settled).toBe('checkpoint')
  })

  it('a wake before the checkpoint still wins', async () => {
    const list = new BackgroundWatchList()
    const signal = new AbortController().signal
    const pending = list.waitForWake(signal, 180_000)
    list.wake()
    await expect(pending).resolves.toBe('woken')
  })

  it('without a checkpoint it waits indefinitely until woken (pre-fix sub-agent-only behavior)', async () => {
    const list = new BackgroundWatchList()
    const signal = new AbortController().signal
    const pending = list.waitForWake(signal, undefined)
    let settled: string | null = null
    void pending.then(v => { settled = v })

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(settled).toBeNull()
    list.wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe('woken')
  })
})
