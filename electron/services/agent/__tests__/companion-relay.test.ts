/** 关切和任务的消息排队交给联络来说：谁先谁后、说成没有、没说成时发原文 */
import { createRequire } from 'module'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSendNotification = vi.fn()
const mockGetLastContact = vi.fn()
const sentToApp = vi.fn()
const invalidate = vi.fn()

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/mock/user/data'), getName: vi.fn(), getVersion: vi.fn().mockReturnValue('1.0.0') },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
  Notification: { isSupported: vi.fn().mockReturnValue(false) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))
vi.mock('../../im/im.service', () => ({
  getIMService: () => ({ getLastContact: mockGetLastContact, sendNotification: mockSendNotification }),
}))
vi.mock('../../watch/watch.service', () => ({
  getWatchService: () => ({ getAll: () => [], get: () => ({ name: '邮件盯梢' }), invalidateCompanionContextCache: invalidate }),
}))

import { Agent } from '../agent'
import { CompanionRelay } from '../companion-relay'
import type { CompanionAskPrompt, CompanionDeliveryOptions, CompanionMessage, CompanionReplyTarget } from '../companion-delivery'
import type { AgentContext, AgentServices, AgentStep, TaskReceiptText } from '../types'
import type { AiMessage, ToolDefinition } from '../../ai.service'
import type { AgentRecord } from '@shared/types'

class Companion extends Agent {
  getAvailableTools(): ToolDefinition[] { return [] }
  protected buildSystemPrompt(): string { return '系统提示' }
  protected getAgentId(): string { return '__companion__' }
  emitStep(step: Partial<AgentStep>): AgentStep { return this.addStep(step) }
  patchStep(stepId: string, updates: Partial<AgentStep>): void { this.updateStep(stepId, updates) }
}

const context = (overrides?: Partial<AgentContext>): AgentContext => ({
  terminalOutput: [], systemInfo: { os: 'darwin', shell: '/bin/zsh' }, terminalType: 'assistant', remoteChannel: 'desktop', ...overrides,
})

/** 按顺序答话的模型；每次调用可以先做点别的（比如趁它说话时送来新消息） */
type Turn = { say?: string; fail?: string; during?: () => void }

function setup(turns: Turn[], unseenLimitMs?: number) {
  const heard: string[] = []
  const chatWithToolsStream = vi.fn((messages: AiMessage[], _tools, onChunk, _onToolCall, onDone, onError) => {
    heard.push(String(messages.at(-1)?.content))
    const turn = turns.shift() ?? { say: '（没有更多台词）' }
    turn.during?.()
    if (turn.fail) onError(turn.fail)
    else {
      if (turn.say) onChunk(turn.say)
      onDone({ content: turn.say ?? '', tool_calls: undefined })
    }
    return Promise.resolve()
  })
  const services = {
    aiService: { chatWithToolsStream, abort: vi.fn() },
    ptyService: { onData: vi.fn(() => () => {}), write: vi.fn() },
    configService: {
      get: vi.fn(), getAgentMbti: vi.fn(() => null), getAiRules: vi.fn(() => ''), getAgentPersonalityText: vi.fn(() => ''),
      getAgentName: vi.fn(() => ''), getLanguage: vi.fn(() => 'zh-CN'), getAiProfiles: vi.fn(() => [{ id: 'test', contextLength: 128000 }]),
      getActiveAiProfile: vi.fn(() => 'test'), getAgentOnboardingCompleted: vi.fn(() => true), hasVisionCapability: vi.fn(() => true),
    },
  } as unknown as AgentServices
  const companion = new Companion(services)
  const steps: AgentStep[] = []
  const replies: Array<[string, string | undefined]> = []
  const asks: Array<[CompanionAskPrompt, CompanionReplyTarget | undefined]> = []
  const options: CompanionDeliveryOptions = {
    callbacks: { onStep: (_id, step) => { if (!steps.some(s => s.id === step.id)) steps.push(step) } },
    fallbackContext: context(),
    reply: (text, target) => { replies.push([text, target]) },
    ask: (prompt, target) => { asks.push([prompt, target]) },
  }
  const records = new Map<string, AgentRecord>()
  const history = {
    saveAgentRecord: (r: AgentRecord) => { records.set(r.id, r) },
    getAgentRecordById: (id: string) => records.get(id),
    deleteAgentRecord: (id: string) => records.delete(id),
  }
  const relay = new CompanionRelay({
    getHistoryService: () => history as never,
    deliverCompanionMessage: item => companion.deliverCompanionMessage(item, options),
    withdrawCompanionMessage: id => companion.withdrawCompanionMessage(id),
  }, unseenLimitMs)
  const settled = () => vi.waitFor(() => {
    expect(companion.isRunning()).toBe(false)
    expect((companion as unknown as { _flushingNotices: boolean })._flushingNotices).toBe(false)
  })
  return { companion, options, relay, steps, replies, asks, records, heard, chatWithToolsStream, settled }
}

const mail = { text: '房东来信：周五前交租', source: 'watch' as const, name: '邮件盯梢' }
const receipt: TaskReceiptText = {
  body: '任务回执：日志查完了', footerWhenPresent: '【在场】', footerWhenAway: '【不在场】', footerBesideMessages: '【转答复】',
  display: '「查日志」已完成', events: [{ taskId: 't1', title: '查日志', status: 'completed' }],
}
const imTexts = () => mockSendNotification.mock.calls.map(c => c[0])

// 投递管道在用到时才 require('electron')，不走 vi.mock，直接换掉缓存里的那份
const nodeRequire = createRequire(import.meta.url)
const electronPath = nodeRequire.resolve('electron')
const realElectron = nodeRequire.cache[electronPath]
afterAll(() => {
  if (realElectron) nodeRequire.cache[electronPath] = realElectron
  else delete nodeRequire.cache[electronPath]
})

beforeEach(() => {
  mockSendNotification.mockReset().mockResolvedValue({ success: true, platform: 'wechat' })
  mockGetLastContact.mockReset().mockReturnValue({ platform: 'wechat' })
  sentToApp.mockReset()
  invalidate.mockReset()
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send: sentToApp } }
  nodeRequire.cache[electronPath] = { exports: { BrowserWindow: { getAllWindows: () => [window] } } } as never
})
afterEach(() => { vi.useRealTimers() })

describe('联络闲着', () => {
  it('另起一轮说给用户：上墙来由和原文，说的话送桌面和最近联系人，单独存的那条删掉', async () => {
    const t = setup([{ say: '房东催租了，周五前要交。' }])
    t.relay.submit(mail)
    expect(t.records.size).toBe(1)
    await t.settled()

    expect(t.heard[0]).toContain('关切「邮件盯梢」')
    expect(t.heard[0]).toContain('房东来信：周五前交租')
    expect(t.steps[0]).toMatchObject({ type: 'task_receipt', relayedMessages: [{ name: '邮件盯梢', text: mail.text }] })
    expect(t.steps.filter(s => s.type === 'proactive_notice').map(s => s.content)).toEqual(['房东催租了，周五前要交。'])
    expect(t.replies).toEqual([['房东催租了，周五前要交。', 'last']])
    await vi.waitFor(() => expect(t.records.size).toBe(0))
    expect(imTexts()).toEqual([])
  })

  it('模型出错：原文直接发给用户，存着的那条保留', async () => {
    const t = setup([{ fail: '模型不可用' }])
    t.relay.submit(mail)
    await t.settled()

    await vi.waitFor(() => expect(imTexts()).toEqual([mail.text]))
    expect(t.replies).toEqual([])
    expect([...t.records.values()].map(r => r.finalResult)).toEqual([mail.text])
  })

  it('提醒只在到达时弹一次；没说成时原文只进对话，不再弹', async () => {
    const t = setup([{ fail: '模型不可用' }])
    t.relay.submit(mail)
    expect(sentToApp.mock.calls).toEqual([['watch:proactive-message', expect.objectContaining({ mirrorOnly: true })]])
    await t.settled()
    await vi.waitFor(() => expect(sentToApp).toHaveBeenCalledTimes(2))
    expect(sentToApp.mock.calls[1][1]).toMatchObject({ alreadyAlerted: true, message: mail.text })
    expect(sentToApp.mock.calls[1][1].mirrorOnly).toBeUndefined()
  })

  it('说话时又来一件：先前那段先送出，后来的接着说，两段都送到', async () => {
    const t = setup([
      { say: '房东催租了。', during: () => t.relay.submit({ ...mail, text: '快递到了', name: '快递' }) },
      { say: '另外快递到了。' },
    ])
    t.relay.submit(mail)
    await t.settled()
    expect(t.replies.map(r => r[0])).toEqual(['房东催租了。', '另外快递到了。'])
    await vi.waitFor(() => expect(t.records.size).toBe(0))
  })
})

describe('用户正在和联络聊', () => {
  it('不打断：说完手上的话再读到；桌面和聊天渠道都收到联络说的话，不再发原文', async () => {
    const t = setup([
      { say: '答完你的问题。', during: () => t.relay.submit(mail) },
      { say: '对了，房东催租。' },
    ])
    await t.companion.run('问个事', context(), { callbacks: t.options.callbacks })
    await t.settled()

    expect((t.companion as unknown as { services: { aiService: { abort: ReturnType<typeof vi.fn> } } }).services.aiService.abort).not.toHaveBeenCalled()
    expect(t.steps.map(s => s.type)).not.toContain('proactive_notice')
    expect(t.heard[1]).toContain('你这一轮还开着')
    expect(t.replies).toEqual([['对了，房东催租。', 'last']])
    await vi.waitFor(() => expect(t.records.size).toBe(0))
    expect(imTexts()).toEqual([])
  })

  it('在场的一轮里只有任务回执（没有后台消息）：不打断正在说的话，说完再读，且不转去聊天渠道', async () => {
    const t = setup([
      { say: '答完你的问题。', during: () => t.companion.deliverTaskReceipt(receipt, t.options) },
      { say: '顺带说下，日志查完了。' },
    ])
    await t.companion.run('问个事', context(), { callbacks: t.options.callbacks })
    await t.settled()
    expect((t.companion as unknown as { services: { aiService: { abort: ReturnType<typeof vi.fn> } } }).services.aiService.abort).not.toHaveBeenCalled()
    expect(t.replies).toEqual([])
    expect(imTexts()).toEqual([])
  })

  it('用户就在聊天渠道里：它的回复已经送到那里，不再发原文', async () => {
    const t = setup([
      { say: '答完了。', during: () => t.relay.submit(mail) },
      { say: '对了，房东催租。' },
    ])
    await t.companion.run('问个事', context({ remoteChannel: 'wechat' }), { callbacks: t.options.callbacks })
    await vi.waitFor(() => expect(t.records.size).toBe(0))
    expect(imTexts()).toEqual([])
  })

  it('读到之后出错：发原文', async () => {
    const t = setup([{ say: '答完了。', during: () => t.relay.submit(mail) }, { fail: '断网' }])
    await expect(t.companion.run('问个事', context(), { callbacks: t.options.callbacks })).rejects.toThrow('断网')
    await vi.waitFor(() => expect(imTexts()).toEqual([mail.text]))
    expect(t.records.size).toBe(1)
  })

  it('等太久没读到：撤回来直接发原文，联络之后不会再说一遍', async () => {
    const t = setup([])
    const run = { id: 'r', isRunning: true, steps: [], messages: [], taskMessageLog: [], pendingUserMessages: [] as unknown[], context: context() }
    Object.assign(t.companion as object, { currentRun: run, _loopOpen: true })
    vi.useFakeTimers()
    t.relay.submit(mail)
    expect(run.pendingUserMessages).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(run.pendingUserMessages).toHaveLength(0)
    expect(imTexts()).toEqual([mail.text])
  })
})

describe('一次取齐', () => {
  it('消息和回执合成一段：用户的话在前，处境只说一次，上墙一条来由', () => {
    const t = setup([])
    const run = { id: 'r', isRunning: true, steps: [] as AgentStep[], messages: [] as AiMessage[], taskMessageLog: [], pendingUserMessages: [] as unknown[], context: context() }
    Object.assign(t.companion as object, { currentRun: run, _loopOpen: true })
    const item = (id: string, text: string): CompanionMessage => ({ message: { id, source: 'watch', name: id, text, sentAt: 0 }, settle: vi.fn() })
    t.companion.deliverCompanionMessage(item('邮件', '来信'), t.options)
    t.companion.deliverTaskReceipt(receipt, t.options)
    t.companion.deliverCompanionMessage(item('快递', '到货'), t.options)
    run.pendingUserMessages.push({ message: '先回答我', userInput: true })
    ;(t.companion as unknown as { processPendingUserMessages(r: unknown): void }).processPendingUserMessages(run)

    const text = String(run.messages[0].content)
    expect(text.indexOf('先回答我')).toBeLessThan(text.indexOf('任务回执：日志查完了'))
    expect(text.match(/你这一轮还开着/g)).toHaveLength(1)
    expect(text).toContain('【转答复】')
    expect(text).not.toContain('【在场】')
    expect(run.steps).toHaveLength(1)
    expect(run.steps[0]).toMatchObject({ type: 'task_receipt', receiptEvents: receipt.events, relayedMessages: [{ name: '邮件' }, { name: '快递' }] })
  })

  it('不在场的一轮里用户中途开口：之后的话只回他所在的地方，不转去最近联系人', async () => {
    const t = setup([
      { say: '房东催租了。', during: () => { t.companion.addUserMessage('租金多少？') } },
      { say: '三千五。' },
    ])
    t.relay.submit(mail)
    await t.settled()
    expect(t.replies).toEqual([['房东催租了。', 'last'], ['三千五。', 'desktop']])
  })

  it('上一场在微信、中途在桌面开口：回在桌面；反过来就回微信', async () => {
    for (const [before, from] of [['wechat', 'desktop'], ['desktop', 'wechat']] as const) {
      const t = setup([
        { say: '在。' },
        { say: '房东催租了。', during: () => { t.companion.addUserMessage('租金多少？', undefined, undefined, undefined, undefined, undefined, { channel: from }) } },
        { say: '三千五。' },
      ])
      await t.companion.run('在吗', context({ remoteChannel: before }))
      t.relay.submit(mail)
      await vi.waitFor(() => expect(t.replies).toHaveLength(2))
      await t.settled()
      expect(t.replies[1]).toEqual(['三千五。', from])
    }
  })

  it('用户按了停：还没读到的消息直接发原文，不再另起一轮', async () => {
    const t = setup([{ say: '周末去爬山。', during: () => { t.relay.submit(mail); t.companion.abort() } }])
    await t.companion.run('周末去哪', context()).catch(() => {})
    await vi.waitFor(() => expect(imTexts()).toEqual([mail.text]))
    await t.settled()
    expect(t.chatWithToolsStream).toHaveBeenCalledTimes(1)
    expect(t.records.size).toBe(1)
  })
})

describe('内部来件轮向用户提问同步发 IM', () => {
  const askStep = {
    type: 'asking' as const,
    content: '要立刻重启服务吗？',
    askingStatus: 'waiting' as const,
    toolArgs: { question: '要立刻重启服务吗？', options: ['立即重启', '稍后再说'], allow_multiple: false },
  }

  it('IM 发起任务后的回执轮调 asking → 发到该 IM 平台', async () => {
    const t = setup([
      { say: '好的，我安排任务去查。' },
      { say: '', during: () => { t.companion.emitStep(askStep) } },
    ])
    await t.companion.run('帮我查下日志', context({ remoteChannel: 'wechat' }))
    t.companion.deliverTaskReceipt(receipt, t.options)
    await t.settled()

    expect(t.asks).toEqual([
      [{ question: '要立刻重启服务吗？', options: ['立即重启', '稍后再说'] }, 'wechat'],
    ])
  })

  it('桌面发起任务后的回执轮调 asking → 不发 IM', async () => {
    const t = setup([
      { say: '好的，我安排任务去查。' },
      { say: '', during: () => { t.companion.emitStep(askStep) } },
    ])
    await t.companion.run('帮我查下日志', context({ remoteChannel: 'desktop' }))
    t.companion.deliverTaskReceipt(receipt, t.options)
    await t.settled()

    expect(t.asks).toEqual([])
  })

  it('关切转述轮调 asking → 发到最近联系人 last', async () => {
    const t = setup([
      { say: '', during: () => { t.companion.emitStep(askStep) } },
    ])
    t.relay.submit(mail)
    await t.settled()

    expect(t.asks).toEqual([
      [{ question: '要立刻重启服务吗？', options: ['立即重启', '稍后再说'] }, 'last'],
    ])
  })

  it('倒计时 updateStep 刷新不重复发 IM', async () => {
    const t = setup([
      { say: '好的。' },
      {
        say: '',
        during: () => {
          const created = t.companion.emitStep(askStep)
          t.companion.patchStep(created.id, { toolResult: '剩余 58 秒' })
          t.companion.patchStep(created.id, { toolResult: '剩余 56 秒' })
        },
      },
    ])
    await t.companion.run('帮我查下日志', context({ remoteChannel: 'feishu' }))
    t.companion.deliverTaskReceipt(receipt, t.options)
    await t.settled()

    expect(t.asks).toHaveLength(1)
    expect(t.asks[0][1]).toBe('feishu')
  })

  it('桌面主动发起的联络对话调 asking → 不发 IM', async () => {
    const t = setup([
      { say: '', during: () => { t.companion.emitStep(askStep) } },
    ])
    await t.companion.run('帮我处理一下', context({ remoteChannel: 'desktop' }))
    await t.settled()

    expect(t.asks).toEqual([])
  })
})
