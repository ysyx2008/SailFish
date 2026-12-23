import type { AgentHistorySummary, AgentRecord, TaskReceiptEvent } from '@shared/types'
import { useI18n } from 'vue-i18n'
import { useTerminalStore, type TerminalTab } from '../stores/terminal'
import { createLogger } from '../utils/logger'
import { toast } from './useToast'

const log = createLogger('ConversationOpener')

/** 认一条会话来自哪种形态所需的最小信息，摘要与完整记录都满足 */
type ConversationOrigin = Partial<Pick<AgentHistorySummary, 'terminalType' | 'agentKey'>>

const isTerminalOrigin = (origin: ConversationOrigin): boolean =>
  origin.terminalType === 'local' || origin.terminalType === 'ssh'

/**
 * 点开一条会话：侧栏的行和联络回执里的任务名共用，落点规则只此一处。
 */
export function useConversationOpener(opts: {
  /** 这条正在预热时给出它的完成信号 */
  waitIfWarming?: (sessionId: string) => Promise<unknown> | null
} = {}) {
  const { t } = useI18n()
  const terminalStore = useTerminalStore()

  /**
   * 终端会话的 agentKey 就是当初那个终端 tab 的 id。
   * 会话状态被清掉后 sessionId 对不上，仍能靠它认回原 tab，而不是错落到助手区。
   */
  const findTerminalTabByOrigin = (origin: ConversationOrigin): TerminalTab | undefined => {
    if (!isTerminalOrigin(origin) || !origin.agentKey) return undefined
    return terminalStore.tabs.find(
      tab => tab.id === origin.agentKey && (tab.type === 'local' || tab.type === 'ssh')
    )
  }

  /**
   * 命中已有 tab 时的落点：
   * 本地未提升助手走 Hub 主区聚焦（停留首页视图，侧栏保留）；
   * 终端 tab 切到终端并掀开 AI 侧栏——对话在那儿，面板收着就等于没跳过去；
   * 其余（已提升独立 tab / 远程助手）直接激活。
   */
  const activateExistingTab = (tab: TerminalTab) => {
    const isHubAssistant = tab.type === 'assistant' && !tab.isPromoted && !tab.isRemote
    if (isHubAssistant) {
      terminalStore.focusHubConversation(tab.id)
    } else {
      terminalStore.setActiveTab(tab.id)
      if (tab.type === 'local' || tab.type === 'ssh') {
        terminalStore.requestTerminalAiPanelReveal(tab.id)
      }
    }
    terminalStore.hydrateConversationSkillsFromSession(tab.id, tab.agentState?.sessionId)
  }

  const open = async (summary: Pick<AgentHistorySummary, 'id'> & ConversationOrigin): Promise<void> => {
    const existingTab = terminalStore.findTabByHistoryId(summary.id) ?? findTerminalTabByOrigin(summary)
    if (existingTab) {
      activateExistingTab(existingTab)
      return
    }

    try {
      const warming = opts.waitIfWarming?.(summary.id)
      if (warming) await warming

      const warmed = terminalStore.findTabByHistoryId(summary.id)
      if (warmed) {
        activateExistingTab(warmed)
        return
      }

      const record = (await window.electronAPI.history.getAgentRecordById(summary.id)) as AgentRecord | undefined
      if (!record) {
        toast.error(t('ai.agentWelcome.historyRecordMissing'))
        return
      }
      // 完整记录的形态信息比摘要可靠，落到助手 tab 前再兜一次原终端 tab
      const originTab = findTerminalTabByOrigin(record)
      if (originTab) {
        activateExistingTab(originTab)
        terminalStore.hydrateConversationSkills(originTab.id, record)
        return
      }
      terminalStore.openHistoryConversation(record)
    } catch (e) {
      log.error('Failed to open conversation:', e)
      toast.error(t('ai.agentWelcome.historyRecordMissing'))
    }
  }

  /** 点开回执里的那个任务。旧回执没记会话编号，退回按任务编号找：窗口还在就切过去，否则打开它最近那份记录 */
  const openReceiptTask = async ({ taskId: agentKey, sessionId }: Pick<TaskReceiptEvent, 'taskId' | 'sessionId'>): Promise<void> => {
    if (sessionId) {
      await open({ id: sessionId })
      return
    }
    const tab = terminalStore.tabs.find(item => item.id === agentKey || item.agentId === agentKey)
    if (tab) {
      activateExistingTab(tab)
      return
    }
    try {
      const summaries = await window.electronAPI.history.listAgentSummaries(true)
      const latest = summaries
        .filter(item => item.agentKey === agentKey)
        .sort((a, b) => b.timestamp - a.timestamp)[0]
      if (latest) await open(latest)
      else toast.error(t('ai.agentWelcome.historyRecordMissing'))
    } catch (e) {
      log.error('Failed to locate task conversation:', e)
      toast.error(t('ai.agentWelcome.historyRecordMissing'))
    }
  }

  return { open, openReceiptTask, findTerminalTabByOrigin }
}
