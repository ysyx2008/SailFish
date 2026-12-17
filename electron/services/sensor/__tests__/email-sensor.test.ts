import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'events'

const mockLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../utils/logger', () => ({
  createLogger: () => mockLog,
}))

class FakeImapClient extends EventEmitter {
  usable = true
  private resolveIdle: (() => void) | null = null
  private idleStartedResolve: (() => void) | null = null
  idleStarted: Promise<void>

  fetchMock = vi.fn()
  logoutMock = vi.fn()
  connectMock = vi.fn()

  constructor() {
    super()
    this.idleStarted = new Promise<void>(resolve => {
      this.idleStartedResolve = resolve
    })
  }

  async connect() {
    this.connectMock()
    this.usable = true
  }

  async getMailboxLock() {
    return { release: vi.fn() }
  }

  async status() {
    return { uidNext: 10 }
  }

  async idle() {
    this.idleStartedResolve?.()
    await new Promise<void>(resolve => {
      this.resolveIdle = resolve
    })
  }

  fetch(...args: any[]): AsyncIterable<any> {
    this.fetchMock(...args)
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const err: any = new Error('Connection not available')
            err.code = 'NoConnection'
            throw err
          },
        }
      },
    }
  }

  async logout() {
    this.logoutMock()
    // 模拟 imapflow: logout() 先唤醒挂起的 idle()，然后关闭连接
    this.resolveIdle?.()
    this.resolveIdle = null
    this.usable = false
    this.emit('close')
  }
}

let currentClient: FakeImapClient

vi.mock('imapflow', () => ({
  ImapFlow: class {
    constructor() {
      return currentClient
    }
  },
}))

import { EmailSensor } from '../email-sensor'
import type { EventBus } from '../types'

function createEventBus(): EventBus {
  return {
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as EventBus
}

const TEST_ACCOUNT = {
  accountId: 'acc-1',
  email: 'user@example.com',
  provider: 'imap',
  imapHost: 'imap.example.com',
  imapPort: 993,
}

describe('EmailSensor shutdown race handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentClient = new FakeImapClient()
  })

  it('stop() 退出时 logout() 唤醒 idle() 不应触发 fetch 或记录报错', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted

    await sensor.stop()
    // 等待微任务排空
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(currentClient.logoutMock).toHaveBeenCalledTimes(1)
    expect(currentClient.fetchMock).not.toHaveBeenCalled()
    expect(mockLog.error).not.toHaveBeenCalled()
  })

  it('热移除单个账户时 logout() 唤醒 idle() 不应触发 fetch 或记录报错', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted

    await sensor.configureAccounts([], async () => 'secret')
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(currentClient.logoutMock).toHaveBeenCalledTimes(1)
    expect(currentClient.fetchMock).not.toHaveBeenCalled()
    expect(mockLog.error).not.toHaveBeenCalled()

    await sensor.stop()
  })

  it('正在 checkNewMail 的 fetch 中途退出时应静默忽略断开报错', async () => {
    let releaseFetch!: () => void
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve
    })

    currentClient.fetch = (...args: any[]): AsyncIterable<any> => {
      currentClient.fetchMock(...args)
      markFetchStarted()
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              await new Promise<void>(resolve => {
                releaseFetch = resolve
              })
              const err: any = new Error('Connection not available')
              err.code = 'NoConnection'
              throw err
            },
          }
        },
      }
    }

    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted

    // 正常唤醒一次 idle 进入 checkNewMail -> fetch
    ;(currentClient as any).resolveIdle?.()
    await fetchStarted

    // fetch 进行中调用 stop()
    const stopPromise = sensor.stop()
    releaseFetch()
    await stopPromise
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(currentClient.fetchMock).toHaveBeenCalledTimes(1)
    expect(mockLog.error).not.toHaveBeenCalled()
  })

  it('正常运行时 fetch 异常仍应记录 Check new mail error', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted

    // 运行中正常唤醒 idle，触发 fetch 并抛出异常
    ;(currentClient as any).resolveIdle?.()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(currentClient.fetchMock).toHaveBeenCalledTimes(1)
    expect(mockLog.error).toHaveBeenCalledWith(
      'user@example.com: Check new mail error:',
      expect.objectContaining({ message: 'Connection not available' })
    )

    await sensor.stop()
  })

  it('编辑已有账户配置时应热重连对应账户', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted
    expect(currentClient.connectMock).toHaveBeenCalledTimes(1)

    await sensor.configureAccounts(
      [{ ...TEST_ACCOUNT, imapHost: 'imap2.example.com' }],
      async () => 'secret'
    )

    expect(currentClient.logoutMock).toHaveBeenCalledTimes(1)
    expect(currentClient.connectMock).toHaveBeenCalledTimes(2)
    await sensor.stop()
  })

  it('reconnectAccount 应热重连单个账户以应用新密码', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret-old')
    await sensor.start()
    await currentClient.idleStarted
    expect(currentClient.connectMock).toHaveBeenCalledTimes(1)

    await sensor.reconnectAccount(TEST_ACCOUNT.accountId)

    expect(currentClient.logoutMock).toHaveBeenCalledTimes(1)
    expect(currentClient.connectMock).toHaveBeenCalledTimes(2)
    await sensor.stop()
  })

  it('reconnectAccount 热重连后应保留内存 lastSeenUid 水位', async () => {
    const sensor = new EmailSensor(createEventBus())
    await sensor.configureAccounts([TEST_ACCOUNT], async () => 'secret')
    await sensor.start()
    await currentClient.idleStarted

    // 首次连接 status 返回 uidNext=10，所以 lastSeenUid=9；重连后应走 checkNewMail(10:*) 而非重新从 0 开始
    await sensor.reconnectAccount(TEST_ACCOUNT.accountId)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(currentClient.fetchMock).toHaveBeenCalledWith(
      { uid: '10:*' },
      { envelope: true, uid: true }
    )
    await sensor.stop()
  })
})
