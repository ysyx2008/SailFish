import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/mock/user/data'), getName: vi.fn(), getVersion: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))
vi.mock('../../im/im.service', () => ({ getIMService: vi.fn().mockReturnValue(null) }))
vi.mock('../proactive-deliver', () => ({ deliverProactiveMessage: vi.fn() }))

import { messageUser } from '../tools/misc'
import { deliverProactiveMessage } from '../proactive-deliver'
import type { ToolExecutorConfig } from '../tools/types'

const deliver = vi.mocked(deliverProactiveMessage)

function executor(inReceiptTurn: boolean) {
  const addStep = vi.fn((step: Record<string, unknown>) => ({ id: 'x', timestamp: 0, content: '', ...step }))
  return { addStep, config: { agentId: '__companion__', inReceiptTurn, addStep } as unknown as ToolExecutorConfig }
}

describe('talk_to_user：用户不在对话里的那一轮', () => {
  beforeEach(() => {
    deliver.mockReset()
  })

  it('送到了：记一条对用户说的话', async () => {
    deliver.mockResolvedValue({ deliveredVia: ['wechat', 'app'], failedChannels: [] })
    const { addStep, config } = executor(true)

    await messageUser({ message: '算好了：391' }, config)

    expect(addStep).toHaveBeenCalledWith({ type: 'proactive_notice', content: '算好了：391' })
    expect(addStep.mock.calls.at(-1)?.[0].type).toBe('proactive_notice')
  })

  it('没送到：不记', async () => {
    deliver.mockResolvedValue({ deliveredVia: [], failedChannels: [] })
    const { addStep, config } = executor(true)

    await messageUser({ message: '算好了：391' }, config)

    expect(addStep.mock.calls.some(([s]) => s.type === 'proactive_notice')).toBe(false)
  })

  it('平时聊天的那一轮：照旧只有工具记录', async () => {
    deliver.mockResolvedValue({ deliveredVia: ['app'], failedChannels: [] })
    const { addStep, config } = executor(false)

    await messageUser({ message: '算好了：391' }, config)

    expect(addStep.mock.calls.some(([s]) => s.type === 'proactive_notice')).toBe(false)
  })

  it('关切和任务的话交给联络，不自己投递', async () => {
    const { addStep, config } = executor(false)
    const relayToCompanion = vi.fn()

    const result = await messageUser({ message: '来信了', title: '邮件' }, { ...config, agentId: '__watch__:w1', relayToCompanion })

    expect(relayToCompanion).toHaveBeenCalledWith('来信了', '邮件')
    expect(deliver).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: true, output: expect.stringContaining('已交给联络') })
    expect(addStep.mock.calls.map(([s]) => s.type)).toEqual(['tool_call', 'tool_result'])
  })

  it('模型把 NO_ACTION 哨兵传给 talk_to_user 时直接拦截，不转交联络也不投递', async () => {
    for (const sentinel of ['NO_ACTION', ' NO_ACTION. ', '"NO_ACTION"', '`no_action`']) {
      const { addStep, config } = executor(false)
      const relayToCompanion = vi.fn()

      const result = await messageUser(
        { message: sentinel, title: '通道' },
        { ...config, agentId: '__watch__:__wakeup__', relayToCompanion },
      )

      expect(result.success).toBe(true)
      expect(relayToCompanion).not.toHaveBeenCalled()
      expect(deliver).not.toHaveBeenCalled()
      expect(addStep).not.toHaveBeenCalled()
    }
  })

  it('正文中只是提到 NO_ACTION 字样时照常投递，不误拦', async () => {
    const { config } = executor(false)
    const relayToCompanion = vi.fn()

    await messageUser(
      { message: '巡检脚本返回了 NO_ACTION，已按预期跳过。' },
      { ...config, agentId: '__watch__:w1', relayToCompanion },
    )

    expect(relayToCompanion).toHaveBeenCalledWith('巡检脚本返回了 NO_ACTION，已按预期跳过。', undefined)
  })
})
