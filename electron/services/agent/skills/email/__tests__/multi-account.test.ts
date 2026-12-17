import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetCredential } = vi.hoisted(() => ({
  mockGetCredential: vi.fn(),
}))

vi.mock('../../../../credential.service', () => ({
  getEmailCredential: mockGetCredential,
}))

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true
    connect = vi.fn(async () => {})
    logout = vi.fn(async () => { this.usable = false })
    list = vi.fn(async () => [{ path: 'INBOX', flags: new Set() }])
    constructor(public options: any) {}
  }
}))

vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => ({
    verify: vi.fn(async () => true),
    sendMail: vi.fn(async (opts: any) => ({ messageId: `<sent-${opts.from}@test>` })),
    close: vi.fn(),
  })),
}))

import {
  closeAllSessions,
  createSession,
  getActiveAccountId,
  getActiveSession,
  isSessionOpen,
  setActiveAccountId,
} from '../session'
import { executeEmailTool, setEmailAccounts } from '../executor'
import type { AgentConfig } from '../../types'
import type { ToolExecutorConfig } from '../../tool-executor'

function makeImapMock(email: string, folders: string[]) {
  return {
    usable: true,
    logout: vi.fn(async () => {}),
    list: vi.fn(async () => folders.map(p => ({ path: p, flags: new Set() }))),
    _email: email,
  } as any
}

function makeSmtpMock() {
  return {
    sendMail: vi.fn(async (opts: any) => ({ messageId: `<id-${opts.from}>` })),
    close: vi.fn(),
  } as any
}

function makeExecutor(): ToolExecutorConfig {
  return {
    addStep: vi.fn(),
    waitForConfirmation: vi.fn(async () => true),
    terminalService: { getTerminalType: () => 'assistant' },
  } as any
}

const freeConfig: AgentConfig = {
  executionMode: 'free',
} as AgentConfig

describe('email multi-account routing', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await closeAllSessions()
    setEmailAccounts([
      { id: 'acc-1', name: '工作邮箱', email: 'work@example.com', provider: 'gmail', authType: 'password' },
      { id: 'acc-2', name: '个人邮箱', email: 'home@example.com', provider: 'qq', authType: 'password' },
    ])
    mockGetCredential.mockImplementation(async (id: string) => `pass-${id}`)
  })

  afterEach(async () => {
    await closeAllSessions()
    setEmailAccounts([])
  })

  it('switches active session when connecting a second account instead of staying stuck on the first', async () => {
    const imap1 = makeImapMock('work@example.com', ['INBOX', 'WorkFolder'])
    const imap2 = makeImapMock('home@example.com', ['INBOX', 'HomeFolder'])
    createSession('acc-1', 'work@example.com', imap1, makeSmtpMock())
    createSession('acc-2', 'home@example.com', imap2, makeSmtpMock())

    expect(getActiveAccountId()).toBe('acc-2')
    expect(getActiveSession()?.email).toBe('home@example.com')

    // 显式切回 acc-1
    const exec = makeExecutor()
    const conn1 = await executeEmailTool('email_connect', 'tab-1', { account_id: 'acc-1' }, 'c1', freeConfig, exec)
    expect(conn1.success).toBe(true)
    expect(getActiveAccountId()).toBe('acc-1')

    const list1 = await executeEmailTool('email_list', 'tab-1', {}, 'c2', freeConfig, exec)
    expect(list1.success).toBe(true)
    expect(list1.output).toContain('WorkFolder')
    expect(list1.output).toContain('work@example.com')

    // 通过 account_id 参数直接操作 acc-2，无需断开 acc-1
    const list2 = await executeEmailTool('email_list', 'tab-1', { account_id: 'acc-2' }, 'c3', freeConfig, exec)
    expect(list2.success).toBe(true)
    expect(list2.output).toContain('HomeFolder')
    expect(list2.output).toContain('home@example.com')
    expect(getActiveAccountId()).toBe('acc-2')
  })

  it('sends email from the specified account_id and includes sender in confirmation', async () => {
    const smtp1 = makeSmtpMock()
    const smtp2 = makeSmtpMock()
    createSession('acc-1', 'work@example.com', makeImapMock('work@example.com', ['INBOX']), smtp1)
    createSession('acc-2', 'home@example.com', makeImapMock('home@example.com', ['INBOX']), smtp2)
    setActiveAccountId('acc-1')

    const exec = makeExecutor()
    const res = await executeEmailTool(
      'email_send',
      'tab-1',
      { account_id: 'acc-2', to: 'friend@example.com', subject: 'Hi', body: 'Hello' },
      'c4',
      freeConfig,
      exec
    )

    expect(res.success).toBe(true)
    expect(smtp2.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'home@example.com', to: 'friend@example.com' }))
    expect(smtp1.sendMail).not.toHaveBeenCalled()
    expect(exec.addStep).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'email_send',
        content: expect.stringContaining('home@example.com'),
        toolArgs: expect.objectContaining({ from: 'home@example.com' }),
      })
    )
  })

  it('closes stale sessions when an account is removed or its connection config changes', async () => {
    createSession('acc-1', 'work@example.com', makeImapMock('work@example.com', ['INBOX']), makeSmtpMock())
    createSession('acc-2', 'home@example.com', makeImapMock('home@example.com', ['INBOX']), makeSmtpMock())

    // 移除 acc-2，并修改 acc-1 的邮箱地址
    setEmailAccounts([
      { id: 'acc-1', name: '工作邮箱', email: 'new-work@example.com', provider: 'gmail', authType: 'password' },
    ])

    await new Promise(resolve => setTimeout(resolve, 10))
    expect(isSessionOpen('acc-1')).toBe(false)
    expect(isSessionOpen('acc-2')).toBe(false)
  })
})
