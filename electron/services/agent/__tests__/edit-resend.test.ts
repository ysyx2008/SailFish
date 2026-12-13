/**
 * 编辑历史消息并重新发送 —— AgentService + HistoryService 持久化集成测试
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const state = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userDataDir,
    isPackaged: false,
  },
}))

import { AgentService } from '../index'
import { HistoryService } from '../../history.service'
import type { AgentRecord } from '@shared/types'

function makeMultiTurnRecord(sessionId: string, agentKey: string): AgentRecord {
  const now = Date.now()
  return {
    id: sessionId,
    kind: 'task',
    timestamp: now,
    terminalId: '',
    agentKey,
    terminalType: 'assistant',
    userTask: '第一轮问题',
    title: '第一轮问题',
    status: 'completed',
    duration: 500,
    steps: [
      { id: 'u1', type: 'user_task', content: '第一轮问题', timestamp: now },
      { id: 'm1', type: 'message', content: '第一轮回答', timestamp: now + 10 },
      { id: 'f1', type: 'final_result', content: '第一轮回答', timestamp: now + 20 },
      { id: 'u2', type: 'user_task', content: '第二轮问题', timestamp: now + 100 },
      { id: 'm2a', type: 'message', content: '正在查资料', timestamp: now + 110 },
      { id: 's2', type: 'user_supplement', content: '改成英文回复', timestamp: now + 120 },
      { id: 'm2b', type: 'message', content: 'Done in English', timestamp: now + 130 },
      { id: 'f2', type: 'final_result', content: 'Done in English', timestamp: now + 140 },
    ],
    messages: [
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮问题' },
      { role: 'assistant', content: '正在查资料' },
      {
        role: 'user',
        content: '改成英文回复',
        _systemInjected: true,
        _userContextParts: [{ start: 0, end: 6 }],
      },
      { role: 'assistant', content: 'Done in English' },
    ],
  }
}

describe('AgentService.truncateBeforeStep（持久化与 lazy 恢复）', () => {
  let tmpDir: string
  let historyService: HistoryService
  let agentService: AgentService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-edit-resend-'))
    state.userDataDir = tmpDir
    historyService = new HistoryService()
    agentService = new AgentService(
      {} as never,
      {} as never,
    )
    agentService.setHistoryService(historyService)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('从磁盘恢复 lazy Agent 并截断到 user_supplement，强制重写落盘后重读一致', async () => {
    const sessionId = 'sess_edit_1'
    const agentKey = 'assistant_tab_1'
    historyService.saveAgentRecord(makeMultiTurnRecord(sessionId, agentKey))

    const res = await agentService.truncateBeforeStep({
      agentKey,
      sessionId,
      stepId: 's2',
      surface: 'assistant',
    })

    expect(res).toMatchObject({ success: true })
    if (!res.success) return
    expect(res.sessionId).toBe(sessionId)
    expect(res.steps.map(s => s.id)).toEqual(['u1', 'm1', 'f1', 'u2', 'm2a'])

    // 从磁盘重新读取，确认 jsonl 已全量重写而非残留旧行
    const reloaded = historyService.getAgentRecordById(sessionId)
    expect(reloaded).toBeDefined()
    expect(reloaded!.steps.map(s => s.id)).toEqual(['u1', 'm1', 'f1', 'u2', 'm2a'])
    expect(reloaded!.messages?.map(m => m.content)).toEqual([
      '第一轮问题',
      '第一轮回答',
      '第二轮问题',
      '正在查资料',
    ])
  })

  it('截断到第 2 轮 user_task，仅保留第 1 轮', async () => {
    const sessionId = 'sess_edit_2'
    const agentKey = 'assistant_tab_2'
    historyService.saveAgentRecord(makeMultiTurnRecord(sessionId, agentKey))

    const res = await agentService.truncateBeforeStep({
      agentKey,
      sessionId,
      stepId: 'u2',
      surface: 'assistant',
    })

    expect(res).toMatchObject({ success: true })
    if (!res.success) return
    expect(res.steps.map(s => s.id)).toEqual(['u1', 'm1', 'f1'])

    const reloaded = historyService.getAgentRecordById(sessionId)
    expect(reloaded!.steps.map(s => s.id)).toEqual(['u1', 'm1', 'f1'])
    expect(reloaded!.messages?.map(m => m.content)).toEqual(['第一轮问题', '第一轮回答'])
  })

  it('拒绝联络会话（__companion__）编辑历史消息', async () => {
    const res = await agentService.truncateBeforeStep({
      agentKey: '__companion__',
      stepId: 'u1',
      surface: 'assistant',
    })
    expect(res.success).toBe(false)
  })
})
