/**
 * 关切、唤醒和普通任务要告诉用户的话，都先交给联络，由它看着当前对话来说。
 *
 * 这里管三件事：消息一到先落盘并提醒用户；排队交给联络；联络没说成时把原文直接发出去。
 * 要不要打扰用户，发消息的那一方已经判断过了，联络只决定什么时候说、怎么说。
 */
import { randomUUID } from 'crypto'
import { COMPANION_AGENT_KEY, type RelayedMessage } from '@shared/types'
import { createLogger } from '../../utils/logger'
import type { HistoryService } from '../history.service'
import type { CompanionMessage, RelayOutcome } from './companion-delivery'
import {
  alertProactiveMessage,
  deliverProactiveMessage,
  dropProactiveNotice,
  saveProactiveNotice,
  sendProactiveToIm,
} from './proactive-deliver'
import { appendProactiveContext } from './proactive-store'

const log = createLogger('CompanionRelay')

/** 联络这么久还没看到（比如一直停在一个问题上等用户回答），就不等了 */
export const RELAY_UNSEEN_LIMIT_MS = 5 * 60_000

export interface CompanionRelayHost {
  getHistoryService(): HistoryService | undefined
  /** 排进联络正在进行的这一轮；它闲着就另起一轮 */
  deliverCompanionMessage(item: CompanionMessage): void
  /** 联络还没看到时撤回；已经看到了返回 false */
  withdrawCompanionMessage(id: string): boolean
}

export interface RelayInput {
  text: string
  title?: string
  source: RelayedMessage['source']
  name?: string
}

export class CompanionRelay {
  constructor(
    private readonly host: CompanionRelayHost,
    private readonly unseenLimitMs = RELAY_UNSEEN_LIMIT_MS,
  ) {}

  submit(input: RelayInput): void {
    const { text, title, source, name } = input
    // 先落盘：应用中途退出，下次打开时按原文显示
    const recordId = this.save(text)
    alertProactiveMessage(text, title)

    const message: RelayedMessage = {
      id: randomUUID(),
      source,
      ...(name ? { name } : {}),
      text: title ? `${title}\n\n${text}` : text,
      sentAt: Date.now(),
    }
    let settled = false
    const settle = (outcome: RelayOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void this.finish(input, recordId, outcome).catch(err => log.warn('消息收尾失败:', err))
    }
    const timer = setTimeout(() => {
      if (this.host.withdrawCompanionMessage(message.id)) settle({ told: false })
    }, this.unseenLimitMs)
    timer.unref?.()

    try {
      this.host.deliverCompanionMessage({ message, recordId, settle })
    } catch (err) {
      log.warn('交给联络失败，直接发原文:', err)
      settle({ told: false })
    }
  }

  private async finish({ text, title }: RelayInput, recordId: string | undefined, outcome: RelayOutcome): Promise<void> {
    const history = this.host.getHistoryService()
    if (outcome.told) {
      // 联络自己的记录里已经有来由、原文和它说的话
      if (recordId && history) dropProactiveNotice(history, recordId)
      if (!outcome.reachedIm) await sendProactiveToIm(text, { title })
      return
    }
    log.info('联络没有说成，把原文直接发给用户')
    // 按发出的时刻重新落盘，重新打开后仍排在没说成的那一轮后面。先存新的再删旧的
    if (this.save(text) && recordId && history) dropProactiveNotice(history, recordId)
    appendProactiveContext(COMPANION_AGENT_KEY, text, title)
    await deliverProactiveMessage(text, { title, alreadyAlerted: true })
  }

  private save(text: string): string | undefined {
    const history = this.host.getHistoryService()
    return history ? saveProactiveNotice(history, text) : undefined
  }
}
