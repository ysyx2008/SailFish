import { beforeEach, describe, expect, it, vi } from 'vitest'

const showConfirmMock = vi.fn()

vi.mock('../useConfirm', () => ({
  showConfirm: (...args: unknown[]) => showConfirmMock(...args),
}))

import {
  CUA_RISK_ACK_STORAGE_KEY,
  confirmCuaRiskIfNeeded,
  isCuaRiskAcknowledged,
  resetCuaRiskAcknowledged,
} from '../useCuaRiskConfirm'

const memoryStorage = new Map<string, string>()

const storageMock = {
  getItem: (key: string) => memoryStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memoryStorage.set(key, String(value))
  },
  removeItem: (key: string) => {
    memoryStorage.delete(key)
  },
  clear: () => {
    memoryStorage.clear()
  },
}

const fakeT = (key: string) => key

describe('useCuaRiskConfirm', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', storageMock)
    memoryStorage.clear()
    showConfirmMock.mockReset()
  })

  it('首次开启且用户取消时，返回 false 且不记录已确认状态', async () => {
    showConfirmMock.mockResolvedValueOnce(false)

    const result = await confirmCuaRiskIfNeeded(fakeT)

    expect(result).toBe(false)
    expect(showConfirmMock).toHaveBeenCalledTimes(1)
    expect(showConfirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        title: 'computerUse.riskConfirmTitle',
        message: 'computerUse.riskConfirmMessage',
        detail: 'computerUse.riskConfirmDetail',
        confirmText: 'computerUse.riskConfirmOk',
      }),
    )
    expect(isCuaRiskAcknowledged()).toBe(false)
    expect(memoryStorage.get(CUA_RISK_ACK_STORAGE_KEY)).toBeUndefined()
  })

  it('首次开启且用户确认时，记录状态且后续不再重复弹窗', async () => {
    showConfirmMock.mockResolvedValueOnce(true)

    const first = await confirmCuaRiskIfNeeded(fakeT)
    const second = await confirmCuaRiskIfNeeded(fakeT)

    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(showConfirmMock).toHaveBeenCalledTimes(1)
    expect(isCuaRiskAcknowledged()).toBe(true)
    expect(memoryStorage.get(CUA_RISK_ACK_STORAGE_KEY)).toBe('1')
  })

  it('重置确认状态后会再次触发确认弹窗', async () => {
    showConfirmMock.mockResolvedValue(true)

    await confirmCuaRiskIfNeeded(fakeT)
    resetCuaRiskAcknowledged()
    expect(isCuaRiskAcknowledged()).toBe(false)

    await confirmCuaRiskIfNeeded(fakeT)
    expect(showConfirmMock).toHaveBeenCalledTimes(2)
  })
})
