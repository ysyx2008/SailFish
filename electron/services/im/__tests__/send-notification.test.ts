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

describe('IMService 微信断线期间缓存与重连补发', () => {
  function makeWechatService(opts?: {
    connected?: boolean
    softFailed?: boolean
    withFeishu?: boolean
  }) {
    const service = new IMService() as any
    let connected = opts?.connected ?? true
    const sendOutcome = vi.fn().mockResolvedValue({ softFailed: opts?.softFailed ?? false })
    const wechatAdapter = {
      platform: 'wechat',
      handlesLongText: true,
      isConnected: () => connected,
      sendText: vi.fn().mockResolvedValue(undefined),
      sendMarkdown: vi.fn().mockResolvedValue(undefined),
      sendTextWithOutcome: sendOutcome,
      stop: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
    }
    const feishuSend = vi.fn().mockResolvedValue(undefined)
    const feishuAdapter = opts?.withFeishu
      ? {
          platform: 'feishu',
          isConnected: () => true,
          sendText: feishuSend,
          sendMarkdown: feishuSend,
        }
      : null

    service.wechatAdapter = wechatAdapter
    service.config.wechat.enabled = true
    if (feishuAdapter) service.feishuAdapter = feishuAdapter

    const now = Date.now()
    const wechatContact = {
      platform: 'wechat',
      userId: 'u-wx',
      replyContext: { userId: 'u-wx', contextToken: 'ctx-1' },
      updatedAt: now,
    }
    service.contactsByPlatform = {
      wechat: wechatContact,
      ...(feishuAdapter
        ? { feishu: { platform: 'feishu', userId: 'u-fs', replyContext: { fs: 1 }, updatedAt: now - 1000 } }
        : {}),
    }
    service.lastContact = wechatContact
    service.handleConnectionChange('wechat', connected)

    return {
      service,
      wechatAdapter,
      sendOutcome,
      feishuSend,
      setConnected: (value: boolean) => {
        connected = value
        service.handleConnectionChange('wechat', value)
      },
    }
  }

  it('微信断开期间缓存最新 5 条，重连后合并成一条统一补发', async () => {
    const { service, sendOutcome, setConnected } = makeWechatService({ connected: true })

    // 模拟意外断线
    setConnected(false)

    for (let i = 1; i <= 6; i++) {
      const res = await service.sendNotification(`断线消息 ${i}`)
      expect(res.success).toBe(false)
      expect(res.buffered).toBe(true)
      expect(res.platform).toBe('wechat')
    }
    expect(sendOutcome).not.toHaveBeenCalled()

    // 重连成功，触发补发
    setConnected(true)
    await service.wechatFlushInFlight

    expect(sendOutcome).toHaveBeenCalledTimes(1)
    const digest = sendOutcome.mock.calls[0][1] as string
    expect(digest).toContain('5')
    expect(digest).toContain('1')
    expect(digest).not.toContain('断线消息 1')
    expect(digest).toContain('断线消息 2')
    expect(digest).toContain('断线消息 6')
  })

  it('微信遇 -2 软失败（黄灯）时缓存消息，待用户在微信发新消息恢复绿灯后补发', async () => {
    const { service, sendOutcome } = makeWechatService({ connected: true, softFailed: true })

    // 第一条触发 -2 软失败（同时模拟适配器回调 notifyWechatSoftSendFailure）
    sendOutcome.mockImplementationOnce(async () => {
      service.notifyWechatSoftSendFailure('u-wx')
      return { softFailed: true }
    })

    const res1 = await service.sendNotification('踩中软失败的第一条')
    expect(res1.success).toBe(false)
    expect(res1.buffered).toBe(true)
    expect(service.getLastContact()).toBeNull()
    expect(service.canBufferOfflineNotification()).toBe(true)

    // 黄灯期间继续推送第二条
    const res2 = await service.sendNotification('黄灯期间的第二条')
    expect(res2.success).toBe(false)
    expect(res2.buffered).toBe(true)

    // 用户在手机微信发来一条新消息恢复会话
    sendOutcome.mockResolvedValueOnce({ softFailed: false })
    service.deps = null // 只需触发入站更新联系人并补发
    // 直接模拟 processIncomingMessage 前半段或给最小 deps
    const runAssistant = vi.fn()
    service.setDependencies({
      agentService: {
        createAssistantAgent: () => ({
          hasPendingConfirmation: () => false,
          isRunning: () => false,
        }),
        runAssistant,
      } as any,
    })
    await service.handleIncomingMessage({
      platform: 'wechat',
      userId: 'u-wx',
      userName: '用户',
      chatId: 'u-wx',
      chatType: 'p2p',
      text: '/help',
      replyContext: { userId: 'u-wx', contextToken: 'ctx-new' },
      timestamp: Date.now(),
    })
    await service.wechatFlushInFlight

    expect(sendOutcome).toHaveBeenCalledTimes(2)
    const digest = sendOutcome.mock.calls[1][1] as string
    expect(digest).toContain('踩中软失败的第一条')
    expect(digest).toContain('黄灯期间的第二条')
  })

  it('补发时若再次遇到 -2 软失败，快照放回队列不丢失，下次可继续补发', async () => {
    const { service, sendOutcome, setConnected } = makeWechatService({ connected: true })

    setConnected(false)
    await service.sendNotification('待补发消息')

    // 第一次重连补发遇 -2
    sendOutcome.mockResolvedValueOnce({ softFailed: true })
    setConnected(true)
    await service.wechatFlushInFlight
    expect(sendOutcome).toHaveBeenCalledTimes(1)

    // 下次补发恢复成功
    sendOutcome.mockResolvedValueOnce({ softFailed: false })
    await service.flushWechatOfflineBuffer()
    expect(sendOutcome).toHaveBeenCalledTimes(2)
    expect(sendOutcome.mock.calls[1][1]).toContain('待补发消息')
  })

  it('用户主动 stopWeChat 会清空缓存且不再继续缓存（含 adapter 为空时）', async () => {
    const { service, setConnected } = makeWechatService({ connected: true })

    setConnected(false)
    const res1 = await service.sendNotification('断线时暂存')
    expect(res1.buffered).toBe(true)

    // 即使 adapter 已被清空，stopWeChat 也必须关掉 enabled 与缓存资格
    service.wechatAdapter = null
    await service.stopWeChat()
    expect(service.config.wechat.enabled).toBe(false)
    expect(service.canBufferOfflineNotification()).toBe(false)

    const res2 = await service.sendNotification('手动断开后不再缓存')
    expect(res2.success).toBe(false)
    expect(res2.buffered).toBeUndefined()
  })

  it('补发在途时用户主动 stopWeChat，发送失败也不会把旧快照写回缓存', async () => {
    const { service, sendOutcome, setConnected } = makeWechatService({ connected: true })

    setConnected(false)
    await service.sendNotification('旧消息')

    let rejectSend!: (err: Error) => void
    sendOutcome.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectSend = reject }),
    )

    setConnected(true)
    const inflight = service.wechatFlushInFlight
    await service.stopWeChat()
    rejectSend(new Error('aborted by stop'))
    await inflight

    expect(service.wechatOfflineBuffer.hasPending()).toBe(false)
  })

  it('微信断开但其他平台（飞书）在线并兜底送达时，不重复缓存到微信', async () => {
    const { service, feishuSend, sendOutcome, setConnected } = makeWechatService({
      connected: true,
      withFeishu: true,
    })

    setConnected(false)
    const res = await service.sendNotification('已由飞书兜底送达')
    expect(res.success).toBe(true)
    expect(res.platform).toBe('feishu')
    expect(feishuSend).toHaveBeenCalledTimes(1)

    // 微信重连后不应重复补发
    setConnected(true)
    await service.wechatFlushInFlight
    expect(sendOutcome).not.toHaveBeenCalled()
  })
})
