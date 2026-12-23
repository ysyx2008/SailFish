import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/tmp/sf-im-test'), getName: vi.fn(), getVersion: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))

import { IMService } from '../im.service'

function makeServiceWithAdapters() {
  const service = new IMService()
  const wechatSend = vi.fn().mockResolvedValue(undefined)
  const feishuSend = vi.fn().mockResolvedValue(undefined)
  const adapters: Record<string, unknown> = {
    wechat: { isConnected: () => true, sendText: wechatSend, sendMarkdown: wechatSend },
    feishu: { isConnected: () => true, sendText: feishuSend, sendMarkdown: feishuSend },
  }
  vi.spyOn(service as unknown as { getAdapter: (p: string) => unknown }, 'getAdapter')
    .mockImplementation(p => adapters[p] ?? null)
  const now = Date.now()
  ;(service as unknown as { contactsByPlatform: Record<string, unknown> }).contactsByPlatform = {
    wechat: { platform: 'wechat', userId: 'u-wx', replyContext: { wx: 1 }, updatedAt: now - 1000 },
    feishu: { platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now },
  }
  ;(service as unknown as { lastContact: unknown }).lastContact = {
    platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now,
  }
  return { service, wechatSend, feishuSend }
}

describe('IMService.sendNotification：按平台发送', () => {
  it('指定 platform 时只发该平台，即使 lastContact 是别的平台', async () => {
    const { service, wechatSend, feishuSend } = makeServiceWithAdapters()

    const res = await service.sendNotification('任务好了', { platform: 'wechat' })

    expect(res).toEqual({ success: true, platform: 'wechat', failedPlatforms: undefined })
    expect(wechatSend).toHaveBeenCalledTimes(1)
    expect(feishuSend).not.toHaveBeenCalled()
  })

  it('指定 platform 没有有效联系人时失败，不回退到别的平台', async () => {
    const { service, wechatSend, feishuSend } = makeServiceWithAdapters()

    const res = await service.sendNotification('任务好了', { platform: 'dingtalk' })

    expect(res.success).toBe(false)
    expect(wechatSend).not.toHaveBeenCalled()
    expect(feishuSend).not.toHaveBeenCalled()
  })

  it('不指定 platform 时沿用 lastContact 优先逻辑', async () => {
    const { service, wechatSend, feishuSend } = makeServiceWithAdapters()

    const res = await service.sendNotification('默认通知')

    expect(res.success).toBe(true)
    expect(res.platform).toBe('feishu')
    expect(feishuSend).toHaveBeenCalledTimes(1)
    expect(wechatSend).not.toHaveBeenCalled()
  })

  it('适配器声明 handlesLongText 时透传全文，不提前截断', async () => {
    const service = new IMService()
    const wechatSend = vi.fn().mockResolvedValue(undefined)
    const feishuSend = vi.fn().mockResolvedValue(undefined)
    const adapters: Record<string, unknown> = {
      wechat: { isConnected: () => true, handlesLongText: true, sendText: wechatSend, sendMarkdown: wechatSend },
      feishu: { isConnected: () => true, sendText: feishuSend, sendMarkdown: feishuSend },
    }
    vi.spyOn(service as unknown as { getAdapter: (p: string) => unknown }, 'getAdapter')
      .mockImplementation(p => adapters[p] ?? null)
    const now = Date.now()
    ;(service as unknown as { contactsByPlatform: Record<string, unknown> }).contactsByPlatform = {
      wechat: { platform: 'wechat', userId: 'u-wx', replyContext: { wx: 1 }, updatedAt: now },
      feishu: { platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now - 1000 },
    }

    const longText = '长'.repeat(6500)
    await service.sendNotification(longText, { platform: 'wechat' })
    expect(wechatSend).toHaveBeenCalledTimes(1)
    expect(wechatSend.mock.calls[0][1]).toBe(longText)

    await service.sendNotification(longText, { platform: 'feishu' })
    expect(feishuSend).toHaveBeenCalledTimes(1)
    expect(feishuSend.mock.calls[0][1].length).toBeLessThanOrEqual(4000)
    expect(feishuSend.mock.calls[0][1]).not.toBe(longText)
  })
})

describe('IMService.sendAskPrompt：主动发提问', () => {
  it('有选项且适配器支持 sendAskCard 时调用卡片', async () => {
    const service = new IMService()
    const sendAskCard = vi.fn().mockResolvedValue(undefined)
    const sendMarkdown = vi.fn().mockResolvedValue(undefined)
    const adapters: Record<string, unknown> = {
      feishu: { isConnected: () => true, sendAskCard, sendMarkdown, sendText: vi.fn() },
    }
    vi.spyOn(service as unknown as { getAdapter: (p: string) => unknown }, 'getAdapter')
      .mockImplementation(p => adapters[p] ?? null)
    const now = Date.now()
    ;(service as unknown as { contactsByPlatform: Record<string, unknown> }).contactsByPlatform = {
      feishu: { platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now },
    }
    ;(service as unknown as { lastContact: unknown }).lastContact = {
      platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now,
    }

    const res = await service.sendAskPrompt({
      question: '选哪个方案？',
      options: ['方案 A', '方案 B'],
      allowMultiple: true,
    })

    expect(res).toEqual({ success: true, platform: 'feishu', failedPlatforms: undefined })
    expect(sendAskCard).toHaveBeenCalledWith({ fs: 1 }, '选哪个方案？', ['方案 A', '方案 B'], true)
    expect(sendMarkdown).not.toHaveBeenCalled()
  })

  it('适配器无 sendAskCard 时降级发送编号列表', async () => {
    const { service, wechatSend, feishuSend } = makeServiceWithAdapters()

    const res = await service.sendAskPrompt(
      { question: '要继续吗？', options: ['继续', '取消'] },
      { platform: 'wechat' },
    )

    expect(res).toEqual({ success: true, platform: 'wechat', failedPlatforms: undefined })
    expect(wechatSend).toHaveBeenCalledTimes(1)
    expect(feishuSend).not.toHaveBeenCalled()
    const content = wechatSend.mock.calls[0][2] as string
    expect(content).toContain('要继续吗？')
    expect(content).toContain('1. 继续')
    expect(content).toContain('2. 取消')
  })

  it('指定 platform 无有效联系人时不回退到其他平台', async () => {
    const { service, wechatSend, feishuSend } = makeServiceWithAdapters()

    const res = await service.sendAskPrompt(
      { question: '选哪个？', options: ['A', 'B'] },
      { platform: 'dingtalk' },
    )

    expect(res.success).toBe(false)
    expect(wechatSend).not.toHaveBeenCalled()
    expect(feishuSend).not.toHaveBeenCalled()
  })
})
