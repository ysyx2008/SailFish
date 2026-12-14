import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type IpcHandler = (event: unknown, payload: { id: string; result: unknown }) => void
const ipcHandlers = new Map<string, IpcHandler>()

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: {
    on: vi.fn((channel: string, fn: IpcHandler) => {
      ipcHandlers.set(channel, fn)
    })
  }
}))

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}))

import { splitPaneBridge, type SplitPaneOp, type SplitPaneResult } from '../split-pane-bridge.service'

const send = vi.fn()
const fakeWindow = {
  isDestroyed: () => false,
  webContents: { send }
}

function track(p: Promise<SplitPaneResult>) {
  const state: { settled: boolean; value?: SplitPaneResult } = { settled: false }
  void p.then(v => {
    state.settled = true
    state.value = v
  })
  return state
}

function lastSentId(): string {
  const calls = send.mock.calls
  const payload = calls[calls.length - 1]?.[1] as { id: string }
  return payload.id
}

function deliverResult(id: string, result: SplitPaneResult): void {
  ipcHandlers.get('split-pane:result')?.(null, { id, result })
}

beforeAll(() => {
  splitPaneBridge.init(fakeWindow as never)
})

beforeEach(() => {
  vi.useFakeTimers()
  send.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('splitPaneBridge timeout alignment', () => {
  it('open waits 45s (not 5s) and then fails with the outcome-unknown wording', async () => {
    const state = track(splitPaneBridge.exec({ type: 'open', target: { kind: 'ssh', sessionId: 's1' } }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(39999)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.settled).toBe(true)
    expect(state.value?.ok).toBe(false)
    expect(state.value?.error).toContain('outcome unknown')
    expect(state.value?.error).toContain('manage_pane(action=list)')
  })

  it('open resolves with the renderer result when it arrives before 45s', async () => {
    const p = splitPaneBridge.exec({ type: 'open', target: { kind: 'local' } })
    const state = track(p)
    await vi.advanceTimersByTimeAsync(10000)
    expect(state.settled).toBe(false)
    deliverResult(lastSentId(), { ok: true, data: { ptyId: 'pty-1' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(state.settled).toBe(true)
    expect(state.value).toEqual({ ok: true, data: { ptyId: 'pty-1' } })
  })

  it('list (the pre-retry check) also gets 45s and the outcome-unknown wording', async () => {
    const state = track(splitPaneBridge.exec({ type: 'list' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(40000)
    expect(state.settled).toBe(true)
    expect(state.value?.error).toContain('outcome unknown')
  })

  it('split gets 45s and the outcome-unknown wording', async () => {
    const state = track(splitPaneBridge.exec({ type: 'split', direction: 'vertical' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(40000)
    expect(state.settled).toBe(true)
    expect(state.value?.error).toContain('outcome unknown')
  })

  it('close keeps the 5s timeout and the plain wording', async () => {
    const state = track(splitPaneBridge.exec({ type: 'close', ptyId: 'pty-1' }))
    await vi.advanceTimersByTimeAsync(4999)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.settled).toBe(true)
    expect(state.value?.error).toBe('split-pane operation timed out')
  })

  it('reconnect keeps the 45s timeout with the plain wording', async () => {
    const state = track(splitPaneBridge.exec({ type: 'reconnect', ptyId: 'pty-1' }))
    await vi.advanceTimersByTimeAsync(44999)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.settled).toBe(true)
    expect(state.value?.error).toBe('split-pane operation timed out')
  })

  it('focus keeps the default 5s timeout', async () => {
    const op: SplitPaneOp = { type: 'focus', ptyId: 'pty-1' }
    const state = track(splitPaneBridge.exec(op))
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.settled).toBe(true)
    expect(state.value?.ok).toBe(false)
  })
})
