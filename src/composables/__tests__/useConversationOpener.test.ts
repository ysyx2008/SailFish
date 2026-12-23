/** 联络回执里的任务名：任务关掉再打开后编号会换，仍要打开原来那场 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  tabs: [] as Array<Record<string, unknown>>,
  findTabByHistoryId: vi.fn(),
  focusHubConversation: vi.fn(),
  setActiveTab: vi.fn(),
  requestTerminalAiPanelReveal: vi.fn(),
  hydrateConversationSkills: vi.fn(),
  hydrateConversationSkillsFromSession: vi.fn(),
  openHistoryConversation: vi.fn(),
}))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('../../stores/terminal', () => ({ useTerminalStore: () => store }))
vi.mock('../useToast', () => ({ toast: { error: toastError } }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

import { useConversationOpener } from '../useConversationOpener'

const history = { getAgentRecordById: vi.fn(), listAgentSummaries: vi.fn() }

beforeEach(() => {
  vi.resetAllMocks()
  store.tabs = []
  vi.stubGlobal('window', { electronAPI: { history } })
})

describe('openReceiptTask', () => {
  it('记录上的任务编号已经换了：按会话编号打开原来那场', async () => {
    const record = { id: 's1', agentKey: 'assistant-new', terminalType: 'assistant' }
    history.getAgentRecordById.mockResolvedValue(record)
    await useConversationOpener().openReceiptTask({ taskId: 'assistant-old', sessionId: 's1' })
    expect(store.openHistoryConversation).toHaveBeenCalledWith(record)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('原来那个页面已经换成别的对话：不跳过去，打开回执里那场', async () => {
    store.tabs = [{ id: 't1', agentId: 'assistant-old', type: 'assistant', agentState: { sessionId: 's-other' } }]
    history.getAgentRecordById.mockResolvedValue({ id: 's1', terminalType: 'assistant' })
    await useConversationOpener().openReceiptTask({ taskId: 'assistant-old', sessionId: 's1' })
    expect(store.focusHubConversation).not.toHaveBeenCalled()
    expect(store.openHistoryConversation).toHaveBeenCalled()
  })

  it('旧回执没记会话编号：按任务编号打开最近那份；都没有就提示', async () => {
    history.listAgentSummaries.mockResolvedValue([
      { id: 's1', agentKey: 'assistant-a', timestamp: 1 },
      { id: 's2', agentKey: 'assistant-a', timestamp: 2 },
    ])
    history.getAgentRecordById.mockImplementation(async (id: string) => ({ id, terminalType: 'assistant' }))
    const { openReceiptTask } = useConversationOpener()
    await openReceiptTask({ taskId: 'assistant-a' })
    expect(store.openHistoryConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' }))
    await openReceiptTask({ taskId: 'assistant-gone' })
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})
