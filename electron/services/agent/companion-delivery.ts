/**
 * 排队交给联络的后台来件：任务回执，以及关切和任务要告诉用户的消息。
 *
 * 联络一次取齐当时排着的全部来件，这里负责把它们拼成给模型看的一段话。
 * 处境说明（用户在不在场、写的话会到哪）整段只出现一次，不随件数重复。
 */
import type { AgentStep, RelayedMessage, RemoteChannel } from '@shared/types'
import { t } from './i18n'
import type { AgentCallbacks, AgentContext, TaskReceiptText } from './types'

/** 一条消息的下场。没说成时由转述方把原文直接发给用户 */
export type RelayOutcome =
  | { told: false }
  /** `reachedIm`：联络的话已经送到聊天渠道；为假时只在桌面对话里说了 */
  | { told: true; reachedIm: boolean }

/** 等联络转述的一条消息。settle 只认第一次 */
export interface CompanionMessage {
  message: RelayedMessage
  /** 单独存的那条原文的记录编号。冷启动翻历史时跳过它，否则联络会以为已经说过 */
  recordId?: string
  settle: (outcome: RelayOutcome) => void
}

export type CompanionDelivery =
  | { kind: 'receipt'; receipt: TaskReceiptText }
  | { kind: 'message'; item: CompanionMessage }

/** 用户不在场时联络的话送到哪：他上次说话的渠道，或最近联系人 */
export type CompanionReplyTarget = RemoteChannel | 'last'

/** 联络向用户发出的提问内容 */
export interface CompanionAskPrompt {
  question: string
  options?: string[]
  allowMultiple?: boolean
}

/** 为来件另起一轮时用的回调、从没跑过时的兜底环境、把话和提问送到聊天渠道的办法 */
export interface CompanionDeliveryOptions {
  callbacks?: AgentCallbacks
  fallbackContext: AgentContext
  reply?: (text: string, target?: CompanionReplyTarget) => Promise<void> | void
  ask?: (prompt: CompanionAskPrompt, target?: CompanionReplyTarget) => Promise<void> | void
}

/** 联络读到来件时用户在不在这一轮里 */
export type CompanionPresence = 'present' | 'away'

export function receiptsOf(deliveries: readonly CompanionDelivery[]): TaskReceiptText[] {
  return deliveries.flatMap(d => d.kind === 'receipt' ? [d.receipt] : [])
}

export function messagesOf(deliveries: readonly CompanionDelivery[]): CompanionMessage[] {
  return deliveries.flatMap(d => d.kind === 'message' ? [d.item] : [])
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
}

function messageLine({ source, name, text, sentAt }: RelayedMessage): string {
  const from = name
    ? t(source === 'watch' ? 'companion.message.from_watch' : 'companion.message.from_task', { name })
    : t(source === 'watch' ? 'companion.message.from_unnamed_watch' : 'companion.message.from_unnamed_task')
  return t('companion.message.line', { from, time: clock(sentAt), text })
}

/** 给联络读的全文 */
export function composeCompanionDeliveries(deliveries: readonly CompanionDelivery[], presence: CompanionPresence): string {
  const receipts = receiptsOf(deliveries)
  const messages = messagesOf(deliveries)
  const parts = receipts.map(r => r.body.trim())
  if (messages.length > 0) {
    parts.push([t('companion.message.header'), ...messages.map(m => `- ${messageLine(m.message)}`)].join('\n'))
    parts.push(t(presence === 'present' ? 'companion.message.footer_present' : 'companion.message.footer_away'))
    if (receipts.length > 0) parts.push(receipts[0].footerBesideMessages)
  } else if (receipts.length > 0) {
    const footer = presence === 'present' ? receipts[0].footerWhenPresent : receipts[0].footerWhenAway
    parts[parts.length - 1] = `${parts[parts.length - 1]}\n${footer}`
  }
  return parts.join('\n\n').trim()
}

/** 来件步骤的文字：不认识来由字段的旧界面和命令行直接显示它 */
export function displayCompanionDeliveries(deliveries: readonly CompanionDelivery[]): string {
  return deliveries
    .map(d => d.kind === 'receipt' ? d.receipt.display.trim() || d.receipt.body.trim() : messageLine(d.item.message))
    .join('\n')
}

/** 联络主动说给用户的一句（程序自己插的说明不算） */
export function isSpokenNotice(step: AgentStep): boolean {
  return step.type === 'proactive_notice' && !step.systemInjected
}
