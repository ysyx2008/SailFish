import { describe, it, expect, beforeEach, vi } from 'vitest'

const mockSendNotification = vi.fn()
const mockGetLastContact = vi.fn()

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/mock/user/data'), getName: vi.fn(), getVersion: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
  Notification: { isSupported: vi.fn().mockReturnValue(false) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))
vi.mock('../../im/im.service', () => ({
  getIMService: () => ({
    getLastContact: mockGetLastContact,
    sendNotification: mockSendNotification,
  }),
}))

import { deliverProactiveMessage } from '../proactive-deliver'

describe('deliverProactiveMessage：imTarget 渠道路由', () => {
  beforeEach(() => {
    mockSendNotification.mockReset()
    mockGetLastContact.mockReset()
  })

  it('imTarget=none 时不走 IM（即使存在最近联系人）', async () => {
    mockGetLastContact.mockReturnValue({ platform: 'wechat' })

    const res = await deliverProactiveMessage('桌面回执', { fromCompanion: true, imTarget: 'none' })

    expect(mockSendNotification).not.toHaveBeenCalled()
    expect(res.deliveredVia).toEqual([])
  })

  it('imTarget={ platform } 只送指定平台，不依赖 lastContact', async () => {
    mockGetLastContact.mockReturnValue(null)
    mockSendNotification.mockResolvedValue({ success: true, platform: 'feishu' })

    const res = await deliverProactiveMessage('飞书回执', {
      fromCompanion: true,
      imTarget: { platform: 'feishu' },
    })

    expect(mockSendNotification).toHaveBeenCalledTimes(1)
    expect(mockSendNotification).toHaveBeenCalledWith('飞书回执', {
      markdown: false,
      title: undefined,
      platform: 'feishu',
    })
    expect(res.deliveredVia).toEqual(['feishu'])
  })

  it('不传 imTarget 时保持默认行为（有 lastContact 才发，不指定 platform）', async () => {
    mockGetLastContact.mockReturnValue({ platform: 'wechat' })
    mockSendNotification.mockResolvedValue({ success: true, platform: 'wechat' })

    const res = await deliverProactiveMessage('默认主动消息')

    expect(mockSendNotification).toHaveBeenCalledWith('默认主动消息', {
      markdown: false,
      title: undefined,
    })
    expect(res.deliveredVia).toEqual(['wechat'])
  })
})
