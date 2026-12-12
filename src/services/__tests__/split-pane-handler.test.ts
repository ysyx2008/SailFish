import { describe, expect, it, vi } from 'vitest'

vi.mock('../../stores/terminal', () => ({
  useTerminalStore: vi.fn()
}))

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}))

import { handlerTimeoutMs } from '../split-pane-handler'

describe('split-pane handler timeout alignment', () => {
  it('open / split / list / reconnect share the long 50s budget', () => {
    expect(handlerTimeoutMs({ type: 'open' })).toBe(50000)
    expect(handlerTimeoutMs({ type: 'split', direction: 'vertical' })).toBe(50000)
    expect(handlerTimeoutMs({ type: 'list' })).toBe(50000)
    expect(handlerTimeoutMs({ type: 'reconnect' })).toBe(50000)
  })

  it('close / focus keep the default 8s budget', () => {
    expect(handlerTimeoutMs({ type: 'close', ptyId: 'pty-1' })).toBe(8000)
    expect(handlerTimeoutMs({ type: 'focus', ptyId: 'pty-1' })).toBe(8000)
  })
})
