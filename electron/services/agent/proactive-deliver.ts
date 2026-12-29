/**
 * 主动消息投递管道
 *
 * 从 talk_to_user 提取的投递核心：IM 触达（如有最近联系人）→ 桌面联络线 IPC →
 * 窗口无焦点时让程序坞/任务栏提醒，并试一次系统通知 → 持久化到联络历史（proactive_notice，重启后可恢复）。
 * 联络自己找人、联络没说成时的原文、系统的一次性通知共用此管道，「联络线」是唯一的人机汇合点。
 * 关切和任务的消息先交给联络来说，见 companion-relay。
 *
 * 本模块只管"送达"，不管"联络是否知情"——暂存上下文（proactive-store）由调用方
 * 按语义自行决定写入内容与时机。
 */
import { randomUUID } from 'crypto'
import { COMPANION_AGENT_KEY, PROACTIVE_RECORD_TASK } from '@shared/types'
import { createLogger } from '../../utils/logger'
import { getIMService } from '../im/im.service'
import type { IMAskPrompt, IMPlatform } from '../im/types'
import type { HistoryService } from '../history.service'

const log = createLogger('ProactiveDeliver')

const COMPANION_AGENT_ID = COMPANION_AGENT_KEY

/** IM 投递目标：默认沿用最近联系人；'none' 不走 IM；{ platform } 只走指定平台不回退 */
export type ProactiveImTarget = 'last' | 'none' | { platform: IMPlatform }

export interface ProactiveDeliveryResult {
  deliveredVia: string[]
  failedChannels: { platform: string; error: string }[]
  /** IM 整体投递失败且无法按平台细分时的原始错误（供调用方反馈） */
  imError?: string
}

/** 只送聊天渠道：默认最近联系人，{ platform } 只送指定平台不回退。不抛异常 */
export async function sendProactiveToIm(
  message: string,
  opts?: { title?: string; imTarget?: ProactiveImTarget }
): Promise<ProactiveDeliveryResult> {
  const title = opts?.title
  const imTarget: ProactiveImTarget = opts?.imTarget ?? 'last'
  const result: ProactiveDeliveryResult = { deliveredVia: [], failedChannels: [] }
  if (imTarget === 'none') return result
  try {
    const imService = getIMService()
    const explicitPlatform = typeof imTarget === 'object' ? imTarget.platform : undefined
    if (!explicitPlatform && !imService.getLastContact() && !imService.canBufferOfflineNotification?.()) return result
    const sent = await imService.sendNotification(message, {
      markdown: !!title,
      title,
      ...(explicitPlatform ? { platform: explicitPlatform } : {}),
    })
    if (sent.failedPlatforms?.length) {
      result.failedChannels.push(...sent.failedPlatforms)
    }
    if (sent.success) {
      result.deliveredVia.push(sent.platform || 'IM')
    } else if (sent.error) {
      result.imError = sent.failedPlatforms?.length
        ? sent.failedPlatforms.map(f => `${f.platform}: ${f.error}`).join('; ')
        : sent.error
    }
  } catch (e) {
    log.debug('IM delivery unavailable:', e)
  }
  return result
}

/** 只送聊天渠道（提问）：默认最近联系人，{ platform } 只送指定平台不回退。不抛异常 */
export async function sendProactiveAskToIm(
  prompt: IMAskPrompt,
  opts?: { imTarget?: ProactiveImTarget }
): Promise<ProactiveDeliveryResult> {
  const imTarget: ProactiveImTarget = opts?.imTarget ?? 'last'
  const result: ProactiveDeliveryResult = { deliveredVia: [], failedChannels: [] }
  if (imTarget === 'none') return result
  try {
    const imService = getIMService()
    const explicitPlatform = typeof imTarget === 'object' ? imTarget.platform : undefined
    if (!explicitPlatform && !imService.getLastContact()) return result
    const sent = await imService.sendAskPrompt(prompt, {
      ...(explicitPlatform ? { platform: explicitPlatform } : {}),
    })
    if (sent.failedPlatforms?.length) {
      result.failedChannels.push(...sent.failedPlatforms)
    }
    if (sent.success) {
      result.deliveredVia.push(sent.platform || 'IM')
    } else if (sent.error) {
      result.imError = sent.failedPlatforms?.length
        ? sent.failedPlatforms.map(f => `${f.platform}: ${f.error}`).join('; ')
        : sent.error
    }
  } catch (e) {
    log.debug('IM ask delivery unavailable:', e)
  }
  return result
}

/**
 * 推给界面。`toast` 只弹右上角提示，`line` 只把消息放进对话，`both` 两样都做。
 * 没有窗口时返回 undefined。
 */
function pushToApp(message: string, title: string | undefined, mode: 'toast' | 'line' | 'both'): { focused: boolean } | undefined {
  try {
    const electron = require('electron')
    const mainWindow = electron.BrowserWindow?.getAllWindows?.()[0]
    if (!mainWindow || mainWindow.isDestroyed()) return undefined
    mainWindow.webContents.send('watch:proactive-message', {
      agentId: COMPANION_AGENT_ID,
      message,
      watchName: title || '',
      ...(mode === 'toast' ? { mirrorOnly: true } : {}),
      ...(mode === 'line' ? { alreadyAlerted: true } : {}),
    })
    return { focused: mainWindow.isFocused() }
  } catch (e) {
    log.debug('app delivery failed:', e)
    return undefined
  }
}

/** 窗口不在前面：程序坞/任务栏跳一下（没证书也能看见），并试一次系统通知，点了激活应用并展开对话 */
function callAttention(message: string, title: string | undefined): void {
  void import('../attention.service')
    .then(({ attentionService }) => attentionService.request())
    .catch(e => log.debug('dock/taskbar attention failed:', e))
  try {
    const electron = require('electron')
    const { Notification } = electron
    if (!Notification?.isSupported?.()) return
    const notification = new Notification({
      title: title || 'SailFish',
      body: message.length > 200 ? message.substring(0, 200) + '...' : message
    })
    notification.on('click', () => {
      const win = electron.BrowserWindow?.getAllWindows?.()[0]
      if (!win || win.isDestroyed()) return
      win.show()
      win.focus()
      if (process.platform === 'win32') {
        win.webContents.focus()
      }
      win.webContents.send('watch:activate-message', { agentId: COMPANION_AGENT_ID })
    })
    notification.show()
  } catch (e) {
    log.debug('system notification failed:', e)
  }
}

/** 只提醒，不把消息放进对话：右上角提示；窗口不在前面时再加程序坞和系统通知 */
export function alertProactiveMessage(message: string, title?: string): void {
  if (!pushToApp(message, title, 'toast')?.focused) callAttention(message, title)
}

/**
 * 存成联络历史里的一条主动消息，重启后可见。
 * 不依赖 companion Agent 是否正在运行，直接写一条最小 AgentRecord。返回记录编号，没存成返回 undefined。
 */
export function saveProactiveNotice(historyService: HistoryService, message: string): string | undefined {
  try {
    const ts = Date.now()
    const uid = `proactive-${ts}-${randomUUID()}`
    const id = `${uid}-session`
    historyService.saveAgentRecord({
      id,
      timestamp: ts,
      terminalId: '',
      agentKey: COMPANION_AGENT_ID,
      terminalType: 'assistant',
      userTask: PROACTIVE_RECORD_TASK,
      steps: [
        { id: `${uid}-notice`, type: 'proactive_notice', content: message, timestamp: ts },
      ],
      finalResult: message,
      duration: 0,
      status: 'completed',
    })
    forgetWatchCompanionContext()
    return id
  } catch (e) {
    log.debug('保存主动消息历史失败:', e)
    return undefined
  }
}

/**
 * 联络已经替它说了：删掉单独存的那条。
 * 只删原样的那条：万一已经被当成会话接着写过，它就是一场对话，删了会丢内容。
 */
export function dropProactiveNotice(historyService: HistoryService, recordId: string): void {
  try {
    const record = historyService.getAgentRecordById(recordId)
    if (!record || record.userTask !== PROACTIVE_RECORD_TASK || (record.steps?.length ?? 0) > 1) return
    historyService.deleteAgentRecord(recordId)
    forgetWatchCompanionContext()
  } catch (e) {
    log.debug('删除已转述的主动消息失败:', e)
  }
}

/** 关切缓存的联络摘要作废，否则连触发会按旧摘要重复提醒 */
function forgetWatchCompanionContext(): void {
  void import('../watch/watch.service')
    .then(({ getWatchService }) => getWatchService().invalidateCompanionContextCache())
    .catch(e => log.debug('关切联络摘要缓存未失效:', e))
}

/**
 * 投递一条主动消息到联络线（桌面 + IM + 系统通知），送达后持久化到联络历史。
 * 所有渠道均为 best-effort，不抛异常；全失败仅体现在返回值 deliveredVia 为空。
 *
 * `fromCompanion`：调用方是联络自己（companion 主动调 talk_to_user）时置 true——
 * 消息已以工具卡片形式落在联络会话里（IM 来源的运行也会实时镜像进联络 tab），
 * 应用内再注入一条 proactive 步骤、历史里再存一份 proactive 记录都是回声重复。
 * 因此应用内只弹提示、不注入步骤，并跳过历史另存；IM 触达与系统通知不受影响。
 *
 * `alreadyAlerted`：消息到达时已经提醒过，这次只把它放进对话和聊天渠道。
 */
export async function deliverProactiveMessage(
  message: string,
  opts?: {
    title?: string
    historyService?: HistoryService
    fromCompanion?: boolean
    alwaysPersist?: boolean
    imTarget?: ProactiveImTarget
    alreadyAlerted?: boolean
  }
): Promise<ProactiveDeliveryResult> {
  const title = opts?.title
  const fromCompanion = opts?.fromCompanion === true
  const result = await sendProactiveToIm(message, { title, imTarget: opts?.imTarget })

  const mode = fromCompanion ? 'toast' : opts?.alreadyAlerted ? 'line' : 'both'
  const app = pushToApp(message, title, mode)
  if (app) result.deliveredVia.push('app')
  if (!app?.focused && !opts?.alreadyAlerted) callAttention(message, title)

  // 联络自身的消息不另存——其 talk_to_user 工具步骤已随联络会话落盘，再存一份会在重启后的合并视图里重复。
  // alwaysPersist：即使所有实时渠道都没送达（CLI 无窗口/IM）也落盘——历史记录是事件唯一留下的痕迹。
  if ((result.deliveredVia.length > 0 || opts?.alwaysPersist) && opts?.historyService && !fromCompanion) {
    saveProactiveNotice(opts.historyService, message)
  }
  return result
}
