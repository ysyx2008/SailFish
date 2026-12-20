import { beforeEach, describe, expect, it, vi } from 'vitest'

const showConfirmMock = vi.fn()

vi.mock('../useConfirm', () => ({
  showConfirm: (...args: unknown[]) => showConfirmMock(...args),
}))

import { confirmCuaRisk } from '../useCuaRiskConfirm'

const fakeT = (key: string) => key

describe('useCuaRiskConfirm', () => {
  beforeEach(() => {
    showConfirmMock.mockReset()
  })

  it('用户取消时弹出风险提示并返回 false', async () => {
    showConfirmMock.mockResolvedValueOnce(false)

    const result = await confirmCuaRisk(fakeT)

    expect(result).toBe(false)
    expect(showConfirmMock).toHaveBeenCalledTimes(1)
    expect(showConfirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        title: 'computerUse.riskConfirmTitle',
        message: 'computerUse.riskConfirmMessage',
        detail: 'computerUse.riskConfirmDetail',
        confirmText: 'computerUse.riskConfirmOk',
        cancelText: 'common.cancel',
      }),
    )
  })

  it('每次调用都会弹出风险提示，确认后后续再次开启仍会提示', async () => {
    showConfirmMock
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)

    expect(await confirmCuaRisk(fakeT)).toBe(true)
    expect(await confirmCuaRisk(fakeT)).toBe(false)
    expect(await confirmCuaRisk(fakeT)).toBe(true)
    expect(showConfirmMock).toHaveBeenCalledTimes(3)
  })
})
