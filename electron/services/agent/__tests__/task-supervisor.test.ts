/**
 * task-supervisor.ts 单元测试
 * 覆盖交办—回执闭环：查询（list/inspect）、操作（confirm/stop/create/instruct）、
 * 联络开头的那一轮回执只交给联络、用户开头的什么都不送、事件源 kind 过滤（防循环）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
  TaskSupervisor,
  RECEIPT_INLINE_BUDGET,
  RECEIPT_INLINE_MAX,
  RECEIPT_INLINE_MIN,
  type TaskSupervisorHost,
} from '../task-supervisor'
import type { SailFish } from '../sailfish'
import { t } from '../i18n'

const COMPANION = '__companion__'

interface MockAgentOptions {
  isRunning?: boolean
  phase?: string
  stepCount?: number
  title?: string
  firstUserTask?: string
  /** 正在跑的这一轮里已经做过、还没并进会话的步骤 */
  inFlightSteps?: Array<{ id: string; type: string; content: string; timestamp: number }>
  /** 这场对话眼下的结局（没收过工、没被停过的不给） */
  outcome?: 'completed' | 'failed' | 'aborted'
  abortSource?: 'user' | 'system'
  sessionId?: string
  terminalType?: 'local' | 'ssh' | 'assistant'
  /** 当前这一轮是谁开的头 */
  ledBy?: 'companion'
  pendingConfirmation?: {
    toolCallId: string
    toolName: string
    riskLevel: 'dangerous'
    displayName?: string
    argsPreview: string
  }
}

function makeMockAgent(opts: MockAgentOptions = {}): SailFish {
  const committed = opts.firstUserTask
    ? [{ id: 's1', type: 'user_task', content: opts.firstUserTask, timestamp: Date.now() }]
    : []
  return {
    getRunStatus: vi.fn().mockReturnValue({
      isRunning: opts.isRunning ?? false,
      phase: opts.phase,
      currentToolName: undefined,
      stepCount: opts.stepCount ?? 0,
      ...(opts.ledBy ? { ledBy: opts.ledBy } : {})
    }),
    getTerminalType: vi.fn().mockReturnValue(opts.terminalType ?? 'assistant'),
    getSessionId: vi.fn().mockReturnValue(opts.sessionId),
    getPendingConfirmationInfo: vi.fn().mockReturnValue(opts.pendingConfirmation),
    getConversationTitle: vi.fn().mockReturnValue(opts.title),
    getSessionStepsSnapshot: vi.fn().mockReturnValue(committed),
    getLiveStepsSnapshot: vi.fn().mockReturnValue([...committed, ...(opts.inFlightSteps ?? [])]),
    getOutcome: vi.fn().mockReturnValue(opts.outcome),
    getAbortSource: vi.fn().mockReturnValue(opts.abortSource),
  } as unknown as SailFish
}

function makeHost(entries: Array<[string, SailFish]>, overrides: Partial<TaskSupervisorHost> = {}): TaskSupervisorHost & {
  confirmToolCall: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  say: ReturnType<typeof vi.fn>
  prepareAssignedTask: ReturnType<typeof vi.fn>
  deliverCompanionReceipt: ReturnType<typeof vi.fn>
  wakeCompanionWait: ReturnType<typeof vi.fn>
  assignedByOf: ReturnType<typeof vi.fn>
  forgetAssignedTask: ReturnType<typeof vi.fn>
} {
  const map = new Map(entries)
  return {
    getAllAgentEntries: vi.fn(() => Array.from(map.entries()).map(([agentKey, agent]) => ({ agentKey, agent }))),
    getAgent: vi.fn((key: string) => map.get(key)),
    confirmToolCall: vi.fn().mockReturnValue(true),
    abort: vi.fn().mockReturnValue(true),
    say: vi.fn().mockResolvedValue({ outcome: 'ran', result: 'done' }),
    prepareAssignedTask: vi.fn(),
    deliverCompanionReceipt: vi.fn(),
    wakeCompanionWait: vi.fn(),
    getHistoryService: vi.fn().mockReturnValue(undefined),
    getConfigService: vi.fn().mockReturnValue(undefined),
    assignedByOf: vi.fn().mockReturnValue(undefined),
    forgetAssignedTask: vi.fn().mockReturnValue([]),
    ...overrides
  } as TaskSupervisorHost & {
    confirmToolCall: ReturnType<typeof vi.fn>
    abort: ReturnType<typeof vi.fn>
    say: ReturnType<typeof vi.fn>
    prepareAssignedTask: ReturnType<typeof vi.fn>
    deliverCompanionReceipt: ReturnType<typeof vi.fn>
    wakeCompanionWait: ReturnType<typeof vi.fn>
    assignedByOf: ReturnType<typeof vi.fn>
    forgetAssignedTask: ReturnType<typeof vi.fn>
  }
}

/** 第 n 次交给联络的回执正文 */
function receiptBody(host: { deliverCompanionReceipt: ReturnType<typeof vi.fn> }, n = 0): string {
  return (host.deliverCompanionReceipt.mock.calls[n][0] as { body: string }).body
}

describe('TaskSupervisor', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // ==================== 查询 ====================

  describe('listLiveTasks', () => {
    it('仅枚举 kind=task 的会话，排除 companion/watch/wakeup 和任务的帮手', () => {
      const host = makeHost([
        ['tab-aaa', makeMockAgent({ title: '任务A' })],
        [COMPANION, makeMockAgent({ title: '联络' })],
        ['__watch__:w1', makeMockAgent({ title: '关切' })],
        ['__wakeup__', makeMockAgent({ title: '唤醒' })],
        ['tab-aaa:sub:explore', makeMockAgent({ title: '帮手' })]
      ])
      const supervisor = new TaskSupervisor(host)
      const list = supervisor.listLiveTasks()
      expect(list.map(t => t.agentKey)).toEqual(['tab-aaa'])
    })

    it('待确认 > 运行中 > 空闲 排序', () => {
      const host = makeHost([
        ['tab-idle', makeMockAgent({ title: '空闲' })],
        ['tab-running', makeMockAgent({ title: '运行', isRunning: true })],
        ['tab-confirm', makeMockAgent({
          title: '确认',
          pendingConfirmation: { toolCallId: 'c1', toolName: 'exec', riskLevel: 'dangerous', argsPreview: '{}' }
        })]
      ])
      const supervisor = new TaskSupervisor(host)
      const list = supervisor.listLiveTasks()
      expect(list.map(t => t.agentKey)).toEqual(['tab-confirm', 'tab-running', 'tab-idle'])
    })

    it('单个任务状态异常不拖垮整个列表（跳过并继续）', () => {
      const broken = {
        getRunStatus: vi.fn(() => { throw new Error('agent disposing') }),
        getPendingConfirmationInfo: vi.fn(),
        getConversationTitle: vi.fn(),
        getSessionStepsSnapshot: vi.fn().mockReturnValue([]),
        getLiveStepsSnapshot: vi.fn().mockReturnValue([]),
        getOutcome: vi.fn(),
        getTerminalType: vi.fn()
      } as unknown as SailFish
      const host = makeHost([
        ['tab-broken', broken],
        ['tab-ok', makeMockAgent({ title: '正常任务' })]
      ])
      const supervisor = new TaskSupervisor(host)
      const list = supervisor.listLiveTasks()
      expect(list.map(t => t.agentKey)).toEqual(['tab-ok'])
    })
  })

  describe('inspectTask', () => {
    it('非 task 会话返回 undefined', () => {
      const host = makeHost([[COMPANION, makeMockAgent({ title: '联络' })]])
      const supervisor = new TaskSupervisor(host)
      expect(supervisor.inspectTask(COMPANION)).toBeUndefined()
    })

    it('返回近况摘要，标题取自定义标题优先', () => {
      const host = makeHost([['tab-x', makeMockAgent({ title: '写周报', firstUserTask: '帮我写一份很长很长的周报' })]])
      const supervisor = new TaskSupervisor(host)
      const detail = supervisor.inspectTask('tab-x')
      expect(detail?.title).toBe('写周报')
      expect(detail?.recentSteps).toHaveLength(1)
    })

    it('正在跑的任务：连这一轮已经做过的步骤一起看，步数和明细是同一个数', () => {
      const inFlight = Array.from({ length: 12 }, (_, i) => ({
        id: `run-${i}`, type: 'tool_call', content: `第 ${i + 1} 步`, timestamp: Date.now(),
      }))
      const host = makeHost([['tab-x', makeMockAgent({
        title: '长跑', isRunning: true, stepCount: 12, firstUserTask: '跑一阵', inFlightSteps: inFlight,
      })]])

      const detail = new TaskSupervisor(host).inspectTask('tab-x')

      expect(detail?.stepCount).toBe(13)
      expect(detail?.recentSteps).toHaveLength(8)
      expect(detail?.recentSteps.at(-1)).toContain('第 12 步')
    })

    it('第一次开跑还没收工时，标题也能取到用户交代的话', () => {
      const host = makeHost([['tab-x', makeMockAgent({
        isRunning: true,
        inFlightSteps: [{ id: 'u1', type: 'user_task', content: '帮我查一下日志', timestamp: Date.now() }],
      })]])

      expect(new TaskSupervisor(host).inspectTask('tab-x')?.title).toBe('帮我查一下日志')
    })
  })

  describe('结局：眼前的和历史里的说一样的话', () => {
    it('停下、做完、失败的任务在眼前时各报各的结局，不再统统是空闲', () => {
      const host = makeHost([
        ['tab-stopped', makeMockAgent({ title: '被停的', outcome: 'aborted' })],
        ['tab-done', makeMockAgent({ title: '做完的', outcome: 'completed' })],
        ['tab-failed', makeMockAgent({ title: '失败的', outcome: 'failed' })],
      ])

      const byKey = new Map(new TaskSupervisor(host).listLiveTasks().map(t => [t.agentKey, t.settled]))

      expect(byKey.get('tab-stopped')).toBe('aborted')
      expect(byKey.get('tab-done')).toBe('completed')
      expect(byKey.get('tab-failed')).toBe('failed')
    })

    it('正在跑、等确认的，以及还没做过任何事的，没有结局', () => {
      const host = makeHost([
        ['tab-running', makeMockAgent({ title: '跑着', isRunning: true, outcome: 'aborted' })],
        ['tab-waiting', makeMockAgent({
          title: '等着', outcome: 'completed',
          pendingConfirmation: { toolCallId: 'c1', toolName: 'exec', riskLevel: 'dangerous', argsPreview: '{}' },
        })],
        ['tab-new', makeMockAgent({ title: '新的' })],
      ])

      const list = new TaskSupervisor(host).listLiveTasks()

      expect(list.map(t => t.settled)).toEqual([undefined, undefined, undefined])
    })

    it('查看近况也带结局', () => {
      const host = makeHost([['tab-x', makeMockAgent({ title: '被停的', outcome: 'aborted' })]])
      expect(new TaskSupervisor(host).inspectTask('tab-x')?.settled).toBe('aborted')
    })
  })

  describe('历史找回', () => {
    const summary = {
      id: 'session_old',
      timestamp: 1,
      duration: 10,
      userTask: '查昨天的错误日志，写一份摘要',
      title: '查日志',
      terminalType: 'assistant' as const,
      agentKey: 'assistant-old',
      status: 'completed' as const,
    }

    function historyHost(extraEntries: Array<[string, SailFish]> = []) {
      return makeHost(extraEntries, {
        getHistoryService: vi.fn().mockReturnValue({
          listAgentHistorySummaries: vi.fn().mockReturnValue([
            summary,
            { ...summary, id: 'session_older', timestamp: 0 },
            { ...summary, id: 'session_sub', agentKey: 'assistant-old:sub:explore', title: '帮手' },
            { ...summary, id: 'session_live', agentKey: 'tab-live', title: '还在' },
          ]),
          getLatestRecordByAgentKey: vi.fn((key: string) => {
            if (key !== 'assistant-old') return undefined
            return {
              ...summary,
              steps: [
                { id: 's1', type: 'user_task', content: '查昨天的错误日志', timestamp: 1 },
                { id: 's2', type: 'final_result', content: '没有新的错误', timestamp: 2 },
              ],
            }
          }),
        }),
      })
    }

    it('内存里没有的任务从历史补进列表，同一任务不重复，帮手不进，不报步数', async () => {
      const host = historyHost([['tab-live', makeMockAgent({ title: '还在内存里' })]])
      const { tasks, total } = await new TaskSupervisor(host).listTasks()
      expect(tasks.map(t => t.agentKey)).toEqual(['tab-live', 'assistant-old'])
      expect(total).toBe(2)
      expect(tasks[1]?.settled).toBe('completed')
      expect(tasks[1]?.title).toBe('查日志')
      expect(tasks[1]?.stepCount).toBeUndefined()
    })

    it('分页：每页 20 条，内存里的排最前', async () => {
      const many = Array.from({ length: 25 }, (_, i) => ({ ...summary, id: `s${i}`, agentKey: `assistant-${i}` }))
      const host = makeHost([['tab-live', makeMockAgent({ title: '还在' })]], {
        getHistoryService: vi.fn().mockReturnValue({ listAgentHistorySummaries: vi.fn().mockReturnValue(many) }),
      })
      const supervisor = new TaskSupervisor(host)
      const first = await supervisor.listTasks()
      expect(first.tasks).toHaveLength(20)
      expect(first.tasks[0]?.agentKey).toBe('tab-live')
      expect(first).toMatchObject({ total: 26, page: 1, pageCount: 2, pageSize: 20 })
      const second = await supervisor.listTasks({ page: 2 })
      expect(second.tasks.map(t => t.agentKey)).toEqual(['assistant-19', 'assistant-20', 'assistant-21', 'assistant-22', 'assistant-23', 'assistant-24'])
      expect((await supervisor.listTasks({ page: 3 })).tasks).toEqual([])
    })

    it('按关键字或日期找：走历史搜索、日期按最后活跃算，内存里的只留命中的', async () => {
      const searchAgentHistorySummaries = vi.fn().mockResolvedValue([
        { ...summary, id: 'hit-live', agentKey: 'tab-live' },
        summary,
      ])
      const host = makeHost([
        ['tab-live', makeMockAgent({ title: '命中' })],
        ['tab-other', makeMockAgent({ title: '没命中', isRunning: true })],
      ], {
        getHistoryService: vi.fn().mockReturnValue({ searchAgentHistorySummaries }),
      })
      const { tasks } = await new TaskSupervisor(host).listTasks({ keyword: ' 日志 ', startDate: '2026-10-08' })
      expect(tasks.map(t => t.agentKey)).toEqual(['tab-live', 'assistant-old'])
      expect(searchAgentHistorySummaries).toHaveBeenCalledWith(expect.objectContaining({
        keyword: '日志', startDate: '2026-10-08', dateBy: 'lastActive',
      }))
    })

    it('内存里没有时，inspect 从历史读近况', () => {
      const detail = new TaskSupervisor(historyHost()).inspectTask('assistant-old')
      expect(detail?.title).toBe('查日志')
      expect(detail?.settled).toBe('completed')
      expect(detail?.stepCount).toBe(2)
      expect(detail?.recentSteps.some(line => line.includes('没有新的错误'))).toBe(true)
    })

    it('已经结束的任务不能再批准或停止', () => {
      const host = historyHost()
      const supervisor = new TaskSupervisor(host)
      expect(supervisor.confirmTask('assistant-old', 'call-1', true)).toMatchObject({
        ok: false, reason: 'settled', title: '查日志',
      })
      expect(host.confirmToolCall).not.toHaveBeenCalled()
      expect(supervisor.stopTask('assistant-old')).toMatchObject({
        ok: false, reason: 'settled', title: '查日志',
      })
      expect(host.abort).not.toHaveBeenCalled()
    })
  })

  // ==================== 回执：联络开头的那一轮只交给联络 ====================

  describe('确认', () => {
    const confirmEvent = {
      toolCallId: 'call-123',
      toolName: 'exec',
      riskLevel: 'dangerous' as const,
      displayName: '执行命令',
      argsPreview: '{"command":"rm -rf /tmp/x"}',
      ledBy: 'companion' as const,
    }

    it('联络开头的那一轮挂起确认 → 立刻交给联络，带上 task_id 和 tool_call_id', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '部署服务' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleNeedsConfirmation('tab-t1', confirmEvent)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = receiptBody(host)
      expect(receipt).toContain('call-123')
      expect(receipt).toContain('tab-t1')
      expect(receipt).toContain('部署服务')
    })

    it('回执带两段尾巴：这一轮还开着（用户在场）/ 闲下来被叫醒（只有 talk_to_user 用户才看得到）', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '部署服务' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleNeedsConfirmation('tab-t1', confirmEvent)

      const receipt = host.deliverCompanionReceipt.mock.calls[0][0] as { footerWhenPresent: string; footerWhenAway: string }
      expect(receipt.footerWhenPresent).toContain('用户在对话里')
      expect(receipt.footerWhenPresent).toContain('manage_tasks')
      expect(receipt.footerWhenAway).toContain('talk_to_user')
      expect(receipt.footerWhenAway).toContain('manage_tasks')
    })

    it('界面上给用户看的那段：讲任务本身，不带给联络的说明和编号', async () => {
      vi.useFakeTimers()
      const host = makeHost([
        ['tab-t1', makeMockAgent({ title: '部署服务' })],
        ['tab-t2', makeMockAgent({ title: '整理日志', sessionId: 'session-2' })],
      ])
      const supervisor = new TaskSupervisor(host)
      const done = { agentKey: 'tab-t2' }
      supervisor.handleRunFinished(done.agentKey, { status: 'success', summary: '整理好了', ledBy: 'companion' })
      supervisor.handleNeedsConfirmation('tab-t1', confirmEvent)

      const { display, body, events } = host.deliverCompanionReceipt.mock.calls[0][0] as { display: string; body: string; events: unknown }
      expect(events).toEqual([
        { taskId: 'tab-t2', sessionId: 'session-2', title: '整理日志', status: 'completed' },
        { taskId: 'tab-t1', title: '部署服务', status: 'confirm' },
      ])
      expect(display.split('\n')).toHaveLength(2)
      expect(display).toContain('「整理日志」')
      expect(display).toContain('整理好了')
      expect(display).toContain('「部署服务」在等你确认：执行命令')
      expect(display).toContain('rm -rf /tmp/x')
      for (const hidden of [t('taskmgr.receipt.header'), done.agentKey, 'tab-t1', 'call-123', 'manage_tasks', 'talk_to_user']) {
        expect(display).not.toContain(hidden)
      }
      // 联络读到的原文不变
      expect(body).toContain('call-123')
      expect(body).toContain(done.agentKey)
    })

    it('向用户提问：界面上写「在问」和选项', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '订会议室' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleAsking('tab-t1', { question: '订哪一间？', options: ['A', 'B'], ledBy: 'companion' })

      const { display, events } = host.deliverCompanionReceipt.mock.calls[0][0] as { display: string; events: unknown }
      expect(events).toEqual([{ taskId: 'tab-t1', title: '订会议室', status: 'asking' }])
      expect(display).toContain('「订会议室」在问：订哪一间？')
      expect(display).toContain('A / B')
      expect(display).not.toContain('tab-t1')
    })

    it('用户开头的那一轮挂起确认 → 不送联络', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '部署服务' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleNeedsConfirmation('tab-t1', { ...confirmEvent, ledBy: undefined })

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })

    it('联络 confirm → 传达给任务的 confirmToolCall', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '部署服务' })]])
      const supervisor = new TaskSupervisor(host)

      const result = supervisor.confirmTask('tab-t1', 'call-123', true)

      expect(result).toEqual({ ok: true, title: '部署服务' })
      expect(host.confirmToolCall).toHaveBeenCalledWith('tab-t1', 'call-123', true)
    })

    it('迟到的 confirm（任务侧已处理）→ 返回「已处理」', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '部署服务' })],])
      host.confirmToolCall.mockReturnValue(false)
      const supervisor = new TaskSupervisor(host)

      const result = supervisor.confirmTask('tab-t1', 'call-123', false)

      expect(result.ok).toBe(false)
      expect(result.reason).toBe('confirmation_stale')
    })

    it('confirm 目标不是 task 会话 → 拒绝且不触达 host', () => {
      const host = makeHost([[COMPANION, makeMockAgent({ title: '联络' })]])
      const supervisor = new TaskSupervisor(host)

      const result = supervisor.confirmTask(COMPANION, 'call-x', true)

      expect(result).toEqual({ ok: false, reason: 'task_not_found' })
      expect(host.confirmToolCall).not.toHaveBeenCalled()
    })

    it('联络/watch/wakeup/帮手自身的确认请求不回流（防循环）', () => {
      const host = makeHost([
        [COMPANION, makeMockAgent({ title: '联络' })],
        ['__watch__:w1', makeMockAgent({ title: '关切' })]
      ])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleNeedsConfirmation(COMPANION, confirmEvent)
      supervisor.handleNeedsConfirmation('__watch__:w1', confirmEvent)
      supervisor.handleNeedsConfirmation(undefined, confirmEvent)
      supervisor.handleNeedsConfirmation('tab-t1:sub:explore', confirmEvent)

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })

    it('确认不等防抖，防抖窗口里攒着的完成事件一并带上', () => {
      vi.useFakeTimers()
      const host = makeHost([
        ['tab-t1', makeMockAgent({ title: '任务一' })],
        ['tab-t2', makeMockAgent({ title: '任务二' })]
      ])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('tab-t1', { status: 'success', summary: '完成一', ledBy: 'companion' })
      supervisor.handleNeedsConfirmation('tab-t2', confirmEvent)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = receiptBody(host)
      expect(receipt).toContain('完成一')
      expect(receipt).toContain('call-123')

      vi.advanceTimersByTime(10000)
      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
    })
  })

  describe('提问', () => {
    it('联络开头的那一轮向用户提问 → 立刻交给联络，带上问题和选项', () => {
      const host = makeHost([['assistant-a', makeMockAgent({ title: '订会议室' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleAsking('assistant-a', { question: '订哪一间？', options: ['A101', 'B202'], ledBy: 'companion' })

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = receiptBody(host)
      expect(receipt).toContain('订会议室')
      expect(receipt).toContain('assistant-a')
      expect(receipt).toContain('订哪一间？')
      expect(receipt).toContain('A101 / B202')
    })

    it('用户开头的那一轮提问 → 不送联络', () => {
      const host = makeHost([['assistant-a', makeMockAgent({ title: '订会议室' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleAsking('assistant-a', { question: '订哪一间？', options: [] })

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })
  })

  describe('完成', () => {
    it('联络开头的那一轮做完 → 防抖后交给联络', () => {
      vi.useFakeTimers()
      const host = makeHost([['tab-t1', makeMockAgent({ title: '整理日志' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('tab-t1', { status: 'success', summary: '整理完成，共 3 个文件', ledBy: 'companion' })
      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()

      vi.advanceTimersByTime(5000)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = receiptBody(host)
      expect(receipt).toContain('整理日志')
      expect(receipt).toContain('整理完成')
      expect(receipt).toContain('tab-t1')
    })

    it('短时间多条完成/失败合并成一份回执', () => {
      vi.useFakeTimers()
      const host = makeHost([
        ['tab-t1', makeMockAgent({ title: '任务一' })],
        ['tab-t2', makeMockAgent({ title: '任务二' })]
      ])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('tab-t1', { status: 'success', summary: '完成一', ledBy: 'companion' })
      vi.advanceTimersByTime(1000)
      supervisor.handleRunFinished('tab-t2', { status: 'failed', summary: '失败二', ledBy: 'companion' })
      vi.advanceTimersByTime(5000)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = receiptBody(host)
      expect(receipt).toContain('任务一')
      expect(receipt).toContain('任务二')
    })

    it('用户开头的那一轮做完 → 什么都不送', () => {
      vi.useFakeTimers()
      const host = makeHost([['tab-t1', makeMockAgent({ title: '整理日志' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('tab-t1', { status: 'success', summary: '整理完成' })
      vi.advanceTimersByTime(10000)

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })

    it('联络自身完成不冒泡；watch/wakeup/帮手不冒泡', () => {
      vi.useFakeTimers()
      const host = makeHost([[COMPANION, makeMockAgent({ title: '联络' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished(COMPANION, { status: 'success', summary: '联络回复完毕', ledBy: 'companion' })
      supervisor.handleRunFinished('__wakeup__', { status: 'success', summary: '心跳', ledBy: 'companion' })
      supervisor.handleRunFinished(undefined, { status: 'success', summary: '无属主', ledBy: 'companion' })
      supervisor.handleRunFinished('tab-t1:sub:explore', { status: 'success', summary: '帮手做完了', ledBy: 'companion' })
      vi.advanceTimersByTime(10000)

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })
  })

  // ==================== 操作 ====================

  describe('stopTask', () => {
    it('停止执行中的任务 → 调用 host.abort', () => {
      const host = makeHost([['tab-t1', makeMockAgent({ title: '长跑任务', isRunning: true })]])
      const supervisor = new TaskSupervisor(host)

      const result = supervisor.stopTask('tab-t1')

      expect(result).toEqual({ ok: true, title: '长跑任务' })
      expect(host.abort).toHaveBeenCalledWith('tab-t1')
    })

    it('任务不存在 → task_not_found', () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      expect(supervisor.stopTask('nope').reason).toBe('task_not_found')
    })
  })

  describe('createTask', () => {
    it('新开一场助手对话，把简报作为第一句说进去（与界面同一入口）', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)

      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查一下昨天的错误日志', fullAuto: true })

      expect(agentKey).toMatch(/^assistant-/)
      // 出身（联络派的）在开跑前就记下，会话建好时交给它
      expect(host.prepareAssignedTask).toHaveBeenCalledWith(agentKey, '查日志', 'free', 'companion')
      expect(host.say).toHaveBeenCalledTimes(1)
      const [agentId, message, context, opts] = host.say.mock.calls[0]
      expect(agentId).toBe(agentKey)
      expect(message).toBe('查一下昨天的错误日志')
      expect(context.terminalType).toBe('assistant')
      expect(opts.surface).toBe('assistant')
      expect(opts.ledBy).toBe('companion')
      // 审批方式记在那场对话上，不随每一轮传执行档
      expect(opts.config.executionMode).toBeUndefined()
    })

    it('没说全自动：那场的审批方式是替我审批', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)

      await supervisor.createTask({ title: '问个问题', brief: '简述项目结构' })

      expect(host.prepareAssignedTask).toHaveBeenCalledWith(expect.stringMatching(/^assistant-/), '问个问题', 'autoReview', 'companion')
    })

    it('宿主整体全自动时，交办的任务也全自动', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setFullAutoForAssignedTasks(true)

      const created = await supervisor.createTask({ title: '问个问题', brief: '简述项目结构' })

      expect(created.fullAuto).toBe(true)
      expect(host.prepareAssignedTask).toHaveBeenCalledWith(created.agentKey, '问个问题', 'free', 'companion')
    })
  })

  describe('flushPendingEvents', () => {
    it('立即冲刷防抖窗口里的回执', async () => {
      vi.useFakeTimers()
      const host = makeHost([['tab-t1', makeMockAgent({ title: '整理日志' })]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('tab-t1', { status: 'success', summary: '整理完成', ledBy: 'companion' })
      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()

      const flush = supervisor.flushPendingEvents()
      await vi.advanceTimersByTimeAsync(100)
      await flush

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      expect(receiptBody(host)).toContain('整理日志')
    })

    it('空缓冲冲刷不投递', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)

      const flush = supervisor.flushPendingEvents()
      await vi.advanceTimersByTimeAsync(100)
      await flush

      expect(host.deliverCompanionReceipt).not.toHaveBeenCalled()
    })
  })

  describe('再交代', () => {
    function record(overrides: Record<string, unknown> = {}) {
      return {
        id: 'session_old',
        timestamp: 10,
        duration: 5,
        userTask: '原来的要求',
        title: '查日志',
        terminalType: 'assistant' as const,
        agentKey: 'assistant-old',
        status: 'completed' as const,
        ...overrides,
      }
    }

    it('正在跑的任务：说进那场，回报当场听见；不改它的运行设置', async () => {
      const host = makeHost([['tab-live', makeMockAgent({ title: '查日志', isRunning: true, sessionId: 'session_live', terminalType: 'local' })]])
      const result = await new TaskSupervisor(host).instructTask('tab-live', '  再看一下今天的 ')
      expect(result).toEqual({ ok: true, title: '查日志', delivered: 'now' })
      expect(host.say).toHaveBeenCalledWith(
        'tab-live',
        '再看一下今天的',
        expect.objectContaining({ terminalType: 'local', sessionId: 'session_live' }),
        { surface: 'terminal', config: undefined, ledBy: 'companion' }
      )
    })

    it('还在内存里但已经停了，接着原来那场', async () => {
      const host = makeHost([['tab-idle', makeMockAgent({ title: '查日志', sessionId: 'session_idle', terminalType: 'local' })]])
      const result = await new TaskSupervisor(host).instructTask('tab-idle', '把结论写短一点')
      expect(result.ok).toBe(true)
      expect(result.delivered).toBe('next')
      expect(host.say).toHaveBeenCalledWith(
        'tab-idle',
        '把结论写短一点',
        expect.objectContaining({ terminalType: 'local', sessionId: 'session_idle' }),
        { surface: 'terminal', config: undefined, ledBy: 'companion' }
      )
    })

    it('只在历史里的助手任务，用原来的会话接着做', async () => {
      const saved = record()
      const host = makeHost([], {
        getHistoryService: vi.fn().mockReturnValue({
          getLatestRecordByAgentKey: vi.fn((key: string) => key === 'assistant-old' ? saved : undefined),
        }),
      })
      const result = await new TaskSupervisor(host).instructTask('assistant-old', '再补一段')
      expect(result).toMatchObject({ ok: true, title: '查日志', delivered: 'next' })
      expect(host.say).toHaveBeenCalledWith(
        'assistant-old',
        '再补一段',
        expect.objectContaining({ terminalType: 'assistant', sessionId: 'session_old', sessionStartTime: 10 }),
        expect.objectContaining({ surface: 'assistant', config: expect.objectContaining({ enabled: true }) })
      )
    })

    it('只在历史里的本机终端，同样接着原来那场', async () => {
      const saved = record({ agentKey: 'tab-local', terminalType: 'local', title: '本机排查' })
      const host = makeHost([], {
        getHistoryService: vi.fn().mockReturnValue({
          getLatestRecordByAgentKey: vi.fn((key: string) => key === 'tab-local' ? saved : undefined),
        }),
      })
      const result = await new TaskSupervisor(host).instructTask('tab-local', '再跑一次')
      expect(result.ok).toBe(true)
      expect(host.say).toHaveBeenCalledWith(
        'tab-local',
        '再跑一次',
        expect.objectContaining({ terminalType: 'local', sessionId: 'session_old' }),
        expect.objectContaining({ surface: 'terminal' })
      )
    })

    it('远程终端窗口已经不在，不重新连上', async () => {
      const saved = record({ agentKey: 'tab-ssh', terminalType: 'ssh', title: '远端', sshHost: 'a@b' })
      const host = makeHost([], {
        getHistoryService: vi.fn().mockReturnValue({
          getLatestRecordByAgentKey: vi.fn((key: string) => key === 'tab-ssh' ? saved : undefined),
        }),
      })
      const result = await new TaskSupervisor(host).instructTask('tab-ssh', '再看一眼')
      expect(result).toEqual({ ok: false, reason: 'terminal_closed', title: '远端' })
      expect(host.say).not.toHaveBeenCalled()
    })

    it('帮手和空话不送', async () => {
      const host = makeHost([['tab-live:sub:explore', makeMockAgent({ title: '帮手', isRunning: true })]])
      expect(await new TaskSupervisor(host).instructTask('tab-live:sub:explore', '去做')).toEqual({ ok: false, reason: 'task_not_found' })
      expect(await new TaskSupervisor(host).instructTask('tab-live', '   ')).toEqual({ ok: false, reason: 'task_not_found' })
      expect(host.say).not.toHaveBeenCalled()
    })
  })

  // ==================== 欠回执：联络这一轮为哪些任务等着 ====================

  describe('欠回执（联络这一轮等任务）', () => {
    it('默认不等任务回执：派完就收工，isOwed 直接返回 false', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      expect(supervisor.isOwed(agentKey)).toBe(false)
    })

    it('开启等待上限后：派出去的任务欠回执；没派过的不欠', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      expect(supervisor.isOwed(agentKey)).toBe(true)
      expect(supervisor.isOwed('assistant-other')).toBe(false)
    })

    it('头一阵（任务还没来得及开跑）不算没了', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      vi.advanceTimersByTime(20_000)

      expect(supervisor.isOwed(agentKey)).toBe(true)
    })

    it('头一阵之后既没在跑也没有排着的完成事件：不再欠（比如重启过、开跑失败）', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      vi.advanceTimersByTime(31_000)

      expect(supervisor.isOwed(agentKey)).toBe(false)
    })

    it('头一阵之后还在跑：接着欠；等满一小时：不再欠', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })
      const running = makeMockAgent({ title: '查日志', isRunning: true, ledBy: 'companion' })
      ;(host.getAgent as ReturnType<typeof vi.fn>).mockImplementation((key: string) => key === agentKey ? running : undefined)

      vi.advanceTimersByTime(10 * 60_000)
      expect(supervisor.isOwed(agentKey)).toBe(true)

      vi.advanceTimersByTime(51 * 60_000)
      expect(supervisor.isOwed(agentKey)).toBe(false)
    })

    it('开跑失败：当场销账', async () => {
      const host = makeHost([], { say: vi.fn().mockRejectedValue(new Error('没有可用的模型')) })
      const supervisor = new TaskSupervisor(host)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      await Promise.resolve()
      await Promise.resolve()

      expect(supervisor.isOwed(agentKey)).toBe(false)
    })

    it('开跑失败销账的同时叫醒联络在等的那一轮：不让它守着一张空等的卡', async () => {
      const host = makeHost([], { say: vi.fn().mockRejectedValue(new Error('没有可用的模型')) })
      const supervisor = new TaskSupervisor(host)
      await supervisor.createTask({ title: '查日志', brief: '查' })

      await Promise.resolve()
      await Promise.resolve()

      expect(host.wakeCompanionWait).toHaveBeenCalledTimes(1)
    })

    it('回执没投出去：照样销账并叫醒联络；投出去了就不额外叫醒', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      host.deliverCompanionReceipt.mockImplementationOnce(() => { throw new Error('投递管道坏了') })
      const supervisor = new TaskSupervisor(host)
      const lost = await supervisor.createTask({ title: '甲', brief: '甲' })
      const fine = await supervisor.createTask({ title: '乙', brief: '乙' })

      supervisor.handleRunFinished(lost.agentKey, { status: 'success', summary: '甲好了', ledBy: 'companion' })
      vi.advanceTimersByTime(5000)
      expect(supervisor.isOwed(lost.agentKey)).toBe(false)
      expect(host.wakeCompanionWait).toHaveBeenCalledTimes(1)

      supervisor.handleRunFinished(fine.agentKey, { status: 'success', summary: '乙好了', ledBy: 'companion' })
      vi.advanceTimersByTime(5000)
      expect(supervisor.isOwed(fine.agentKey)).toBe(false)
      expect(host.wakeCompanionWait).toHaveBeenCalledTimes(1)
    })

    it('完成事件排在防抖窗口里时仍欠；回执交出去之后销账', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '查日志', brief: '查' })

      vi.advanceTimersByTime(60_000)
      supervisor.handleRunFinished(agentKey, { status: 'success', summary: '好了', ledBy: 'companion' })
      expect(supervisor.isOwed(agentKey)).toBe(true)

      vi.advanceTimersByTime(5000)
      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      expect(supervisor.isOwed(agentKey)).toBe(false)
    })

    it('向用户提问 / 要确认的回执交出去之后，任务还没做完，仍然欠', async () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const { agentKey } = await supervisor.createTask({ title: '订会议室', brief: '订' })

      supervisor.handleAsking(agentKey, { question: '订哪一间？', options: [], ledBy: 'companion' })

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      expect(supervisor.isOwed(agentKey)).toBe(true)
    })

    it('确认连同攒着的完成事件一起交出：完成的那场销账，没做完的不销', async () => {
      vi.useFakeTimers()
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)
      const done = await supervisor.createTask({ title: '甲', brief: '甲' })
      const waiting = await supervisor.createTask({ title: '乙', brief: '乙' })

      supervisor.handleRunFinished(done.agentKey, { status: 'success', summary: '甲好了', ledBy: 'companion' })
      supervisor.handleNeedsConfirmation(waiting.agentKey, {
        toolCallId: 'c1', toolName: 'exec', riskLevel: 'dangerous', argsPreview: '{}', ledBy: 'companion',
      })

      expect(supervisor.isOwed(done.agentKey)).toBe(false)
      expect(supervisor.isOwed(waiting.agentKey)).toBe(true)
    })

    it('再交代一场已经停了的任务：重新欠回执', async () => {
      const host = makeHost([['tab-idle', makeMockAgent({ title: '查日志', terminalType: 'local' })]])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)

      await supervisor.instructTask('tab-idle', '再跑一次')

      expect(supervisor.isOwed('tab-idle')).toBe(true)
    })

    it('再交代一场联络开头、正在跑的任务：仍欠', async () => {
      const host = makeHost([['tab-live', makeMockAgent({ title: '查日志', isRunning: true, ledBy: 'companion', terminalType: 'local' })]])
      const supervisor = new TaskSupervisor(host)
      supervisor.setReceiptWaitLimit(60 * 60_000)

      await supervisor.instructTask('tab-live', '顺便看看今天的')

      expect(supervisor.isOwed('tab-live')).toBe(true)
    })

    it('再交代一场用户开头、正在跑的任务：补一句不改归属，不欠', async () => {
      const host = makeHost([['tab-live', makeMockAgent({ title: '查日志', isRunning: true, terminalType: 'local' })]])
      const supervisor = new TaskSupervisor(host)

      await supervisor.instructTask('tab-live', '顺便看看今天的')

      expect(supervisor.isOwed('tab-live')).toBe(false)
    })
  })

  describe('deleteTask', () => {
    it('删掉自己派出的，交给宿主把记录和窗口清掉', () => {
      const host = makeHost([['assistant-1', makeMockAgent({ title: '查日志', isRunning: true })]], {
        assignedByOf: vi.fn().mockReturnValue('companion'),
      })
      const supervisor = new TaskSupervisor(host)

      expect(supervisor.deleteTask('assistant-1')).toEqual({ ok: true, title: '查日志' })
      expect(host.forgetAssignedTask).toHaveBeenCalledWith('assistant-1')
      expect(supervisor.isOwed('assistant-1')).toBe(false)
    })

    it('只在历史里的自己派出的也能删', () => {
      const host = makeHost([], {
        getHistoryService: vi.fn().mockReturnValue({
          getLatestRecordByAgentKey: () => ({
            id: 'session-1',
            agentKey: 'assistant-old',
            title: '旧测试',
            userTask: '做点事',
            assignedBy: 'companion',
            terminalType: 'assistant',
          }),
        }),
      })
      const supervisor = new TaskSupervisor(host)

      expect(supervisor.deleteTask('assistant-old')).toMatchObject({ ok: true, title: '旧测试' })
      expect(host.forgetAssignedTask).toHaveBeenCalledWith('assistant-old')
    })

    it('用户自己开的删不掉', () => {
      const host = makeHost([['tab-1', makeMockAgent({ title: '我的任务' })]])
      const supervisor = new TaskSupervisor(host)

      expect(supervisor.deleteTask('tab-1')).toMatchObject({ ok: false, reason: 'not_owned', title: '我的任务' })
      expect(host.forgetAssignedTask).not.toHaveBeenCalled()
    })

    it('没有这场任务', () => {
      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)

      expect(supervisor.deleteTask('assistant-missing').reason).toBe('task_not_found')
      expect(host.forgetAssignedTask).not.toHaveBeenCalled()
    })
  })

  // ==================== 回执预算、超长落盘与分段只读 ====================

  describe('回执预算、超长落盘、产出物与失败摘要', () => {
    const tmpDirs: string[] = []
    const makeTmpDir = (prefix: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
      tmpDirs.push(dir)
      return dir
    }

    afterEach(() => {
      for (const dir of tmpDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('常规长度（3000 字）回执完整送达、不被截断，界面 display 保持紧凑', () => {
      vi.useFakeTimers()
      const resultsDir = makeTmpDir('sft-task-results-')
      const host = makeHost([['assistant-1', makeMockAgent({ title: '周报汇总' })]])
      const supervisor = new TaskSupervisor(host, { resultsDir })
      const summary = `【开头】${'A'.repeat(2980)}【结尾结论】`

      supervisor.handleRunFinished('assistant-1', { status: 'success', summary, ledBy: 'companion' })
      vi.advanceTimersByTime(5000)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const receipt = host.deliverCompanionReceipt.mock.calls[0][0] as { body: string; display: string }
      expect(receipt.body).toContain(summary)
      expect(receipt.body).not.toContain('已保存至')
      expect(receipt.display.length).toBeLessThan(500)
      expect(fs.readdirSync(resultsDir)).toEqual([])
    })

    it('多任务防抖合并按总预算 24000 动态均分，超单条份额才落盘，极端多任务保底 1500 字', () => {
      expect(TaskSupervisor.inlineReceiptLimit(1)).toBe(RECEIPT_INLINE_MAX)
      expect(TaskSupervisor.inlineReceiptLimit(4)).toBe(Math.floor(RECEIPT_INLINE_BUDGET / 4))
      expect(TaskSupervisor.inlineReceiptLimit(30)).toBe(RECEIPT_INLINE_MIN)

      vi.useFakeTimers()
      const resultsDir = makeTmpDir('sft-task-batch-')
      const entries: Array<[string, SailFish]> = [1, 2, 3, 4].map(i => [
        `assistant-b${i}`,
        makeMockAgent({ title: `批次任务${i}` }),
      ])
      const host = makeHost(entries)
      const supervisor = new TaskSupervisor(host, { resultsDir })

      // 4 条合并，每条预算 6000：前 3 条 5500 字不截断，第 4 条 7000 字落盘截断
      for (let i = 1; i <= 3; i++) {
        supervisor.handleRunFinished(`assistant-b${i}`, {
          status: 'success',
          summary: `任务${i}开始-${'x'.repeat(5480)}-任务${i}结束`,
          ledBy: 'companion',
        })
      }
      const long4 = `任务4开头-${'y'.repeat(6980)}-任务4结论`
      supervisor.handleRunFinished('assistant-b4', {
        status: 'success',
        summary: long4,
        ledBy: 'companion',
      })
      vi.advanceTimersByTime(5000)

      const body = receiptBody(host)
      expect(body).toContain('任务1结束')
      expect(body).toContain('任务2结束')
      expect(body).toContain('任务3结束')
      expect(body).toContain('任务4开头')
      expect(body).toContain('任务4结论')
      expect(body).toContain(`原文共 ${long4.length} 字`)
      expect(body).toContain('include_result=true')
      expect(fs.existsSync(path.join(resultsDir, 'assistant-b4.md'))).toBe(true)
      expect(fs.existsSync(path.join(resultsDir, 'assistant-b1.md'))).toBe(false)
    })

    it('超长答复（12000 字）落盘完整内容，回执给头尾预览、路径与 inspect 指引，display 紧凑', () => {
      vi.useFakeTimers()
      const resultsDir = makeTmpDir('sft-task-long-')
      const fullText = `第一行主题\n${'内容段\n'.repeat(2990)}最后一行总结结论`
      expect(fullText.length).toBeGreaterThan(10000)

      const agent = makeMockAgent({
        title: '深度调研',
        inFlightSteps: [
          { id: 's-res', type: 'final_result', content: fullText, timestamp: Date.now() },
        ],
      })
      const host = makeHost([['assistant-long', agent]])
      const supervisor = new TaskSupervisor(host, { resultsDir })

      supervisor.handleRunFinished('assistant-long', { status: 'success', summary: fullText, ledBy: 'companion' })
      vi.advanceTimersByTime(5000)

      const receipt = host.deliverCompanionReceipt.mock.calls[0][0] as { body: string; display: string }
      const expectedFile = path.join(resultsDir, 'assistant-long.md')
      expect(fs.existsSync(expectedFile)).toBe(true)
      expect(fs.readFileSync(expectedFile, 'utf-8')).toBe(fullText)

      expect(receipt.body).toContain(`原文共 ${fullText.length} 字`)
      expect(receipt.body).toContain(expectedFile)
      expect(receipt.body).toContain('manage_tasks(action="inspect", task_id="assistant-long", include_result=true')
      expect(receipt.body).toContain('第一行主题')
      expect(receipt.body).toContain('最后一行总结结论')
      expect(receipt.display.length).toBeLessThan(500)

      // 通过 inspect 分段读完内存态全文
      let offset = 0
      let reassembled = ''
      let sawFilePath = ''
      let hasMore = true
      while (hasMore) {
        const detail = supervisor.inspectTask('assistant-long', {
          includeResult: true,
          resultOffset: offset,
          resultLimit: 4000,
        })
        expect(detail?.result).toBeDefined()
        if (detail?.result?.filePath) sawFilePath = detail.result.filePath
        reassembled += detail!.result!.content
        hasMore = detail!.result!.hasMore
        if (hasMore) offset = detail!.result!.nextOffset!
      }
      expect(reassembled).toBe(fullText)
      expect(sawFilePath).toBe(expectedFile)
    })

    it('inspect 分段读取历史态任务的 AgentRecord.finalResult，缺失时兜底读落盘文件', () => {
      const resultsDir = makeTmpDir('sft-task-hist-')
      const historyResult = `历史开头-${'H'.repeat(9000)}-历史结尾`
      const fallbackResult = '仅存在于落盘文件的完整结果'
      fs.writeFileSync(path.join(resultsDir, 'assistant-disk.md'), fallbackResult, 'utf-8')

      const host = makeHost([], {
        getHistoryService: vi.fn().mockReturnValue({
          getLatestRecordByAgentKey: (key: string) => {
            if (key === 'assistant-hist') {
              return {
                id: 'rec-1',
                agentKey: 'assistant-hist',
                title: '历史报告',
                userTask: '写报告',
                terminalType: 'assistant',
                status: 'completed',
                steps: [],
                finalResult: historyResult,
                artifacts: [
                  { id: 'a1', renderer: 'markdown', title: '研究报告.md', content: '', filePath: '/tmp/report.md', origin: 'agent', editable: true, createdAt: 1, updatedAt: 1 },
                ],
              }
            }
            if (key === 'assistant-disk') {
              return {
                id: 'rec-2',
                agentKey: 'assistant-disk',
                title: '落盘兜底',
                userTask: '跑任务',
                terminalType: 'assistant',
                status: 'completed',
                steps: [],
              }
            }
            return undefined
          },
        }),
      })
      const supervisor = new TaskSupervisor(host, { resultsDir })

      const p1 = supervisor.inspectTask('assistant-hist', { includeResult: true, resultOffset: 0, resultLimit: 5000 })
      expect(p1?.artifacts).toEqual([{ title: '研究报告.md', filePath: '/tmp/report.md', renderer: 'markdown' }])
      expect(p1?.result?.hasMore).toBe(true)
      const p2 = supervisor.inspectTask('assistant-hist', { includeResult: true, resultOffset: p1!.result!.nextOffset!, resultLimit: 5000 })
      expect(p2?.result?.hasMore).toBe(false)
      expect((p1!.result!.content) + (p2!.result!.content)).toBe(historyResult)

      const diskDetail = supervisor.inspectTask('assistant-disk', { includeResult: true })
      expect(diskDetail?.result?.content).toBe(fallbackResult)
      expect(diskDetail?.result?.filePath).toBe(path.join(resultsDir, 'assistant-disk.md'))
    })

    it('回执与 inspect 聚合内存 canvasData 产出物（支持 close，最多列前 10 个并标总数）', () => {
      vi.useFakeTimers()
      const now = Date.now()
      const steps: Array<{ id: string; type: string; content: string; timestamp: number; canvasData?: Record<string, unknown> }> = []
      for (let i = 1; i <= 12; i++) {
        steps.push({
          id: `art-${i}`,
          type: 'tool_result',
          content: `生成产物 ${i}`,
          timestamp: now + i,
          canvasData: { action: 'open', renderer: 'markdown', title: `产物${i}`, filePath: `/tmp/out-${i}.md` },
        })
      }
      // 关掉产物 12，剩 11 个
      steps.push({
        id: 'art-close',
        type: 'tool_result',
        content: '关闭产物 12',
        timestamp: now + 99,
        canvasData: { action: 'close', renderer: 'markdown', filePath: '/tmp/out-12.md' },
      })

      const agent = makeMockAgent({ title: '批量生成', inFlightSteps: steps })
      const host = makeHost([['assistant-art', agent]])
      const supervisor = new TaskSupervisor(host)

      const detail = supervisor.inspectTask('assistant-art')
      expect(detail?.artifactTotal).toBe(11)
      expect(detail?.artifacts).toHaveLength(10)
      expect(detail?.artifacts[0]).toMatchObject({ title: '产物1', filePath: '/tmp/out-1.md' })

      supervisor.handleRunFinished('assistant-art', { status: 'success', summary: '全部生成完毕', ledBy: 'companion' })
      vi.advanceTimersByTime(5000)

      const body = receiptBody(host)
      expect(body).toContain('产出物（共 11 个）')
      expect(body).toContain('产物1（/tmp/out-1.md）')
      expect(body).toContain('另有 1 个产出物未展开')
      expect(body).not.toContain('产物12')
    })

    it('失败和被停回执附带步数与最后 1–2 步实质进展摘要', () => {
      vi.useFakeTimers()
      const now = Date.now()
      const agent = makeMockAgent({
        title: '构建服务',
        firstUserTask: '跑构建',
        inFlightSteps: [
          { id: 's2', type: 'tool_call', content: '执行 npm install', timestamp: now + 1 },
          { id: 's3', type: 'tool_result', content: '依赖安装完成', timestamp: now + 2 },
          { id: 's4', type: 'tool_call', content: '执行 npm run build', timestamp: now + 3 },
          { id: 's5', type: 'error', content: 'TS2307 找不到模块', timestamp: now + 4 },
        ],
      })
      const host = makeHost([['assistant-fail', agent]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('assistant-fail', { status: 'failed', summary: '构建失败：TS2307', ledBy: 'companion' })
      vi.advanceTimersByTime(5000)

      const body = receiptBody(host)
      expect(body).toContain('已执行 5 步')
      expect(body).toContain('最后进展')
      expect(body).toContain('依赖安装完成')
      expect(body).toContain('执行 npm run build')
      expect(body).not.toContain('执行 npm install')
    })

    it('用户手动停止回执：标明「已被用户手动停止」、省略重复默认中止句，事件带 abortSource=user', () => {
      vi.useFakeTimers()
      const now = Date.now()
      const agent = makeMockAgent({
        title: 'ERP待办评估',
        firstUserTask: '看ERP待办',
        outcome: 'aborted',
        abortSource: 'user',
        inFlightSteps: [
          { id: 's2', type: 'tool_call', content: '打开立项评估待办详情', timestamp: now + 1 },
        ],
      })
      const host = makeHost([['assistant-user-stop', agent]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('assistant-user-stop', {
        status: 'aborted',
        abortSource: 'user',
        summary: '用户手动停止了本次执行',
        ledBy: 'companion',
      })
      vi.advanceTimersByTime(5000)

      expect(host.deliverCompanionReceipt).toHaveBeenCalledTimes(1)
      const payload = host.deliverCompanionReceipt.mock.calls[0][0]
      expect(payload.body).toContain('- 「ERP待办评估」（task_id=assistant-user-stop）已被用户手动停止')
      expect(payload.body).not.toContain('：用户手动停止了本次执行')
      expect(payload.body).toContain('打开立项评估待办详情')
      expect(payload.display).toBe('「ERP待办评估」已被用户手动停止')
      expect(payload.events).toEqual([
        expect.objectContaining({
          taskId: 'assistant-user-stop',
          title: 'ERP待办评估',
          status: 'aborted',
          abortSource: 'user',
        }),
      ])

      const listed = supervisor.listLiveTasks()
      expect(listed[0].settled).toBe('aborted')
      expect(listed[0].abortSource).toBe('user')
    })

    it('普通中止回执（非用户手动）保持「已停止」且不带 abortSource=user；有实质异常时保留摘要', () => {
      vi.useFakeTimers()
      const agent = makeMockAgent({ title: '后台同步', outcome: 'aborted' })
      const host = makeHost([['assistant-sys-stop', agent]])
      const supervisor = new TaskSupervisor(host)

      supervisor.handleRunFinished('assistant-sys-stop', {
        status: 'aborted',
        summary: '连接超时中断',
        ledBy: 'companion',
      })
      vi.advanceTimersByTime(5000)

      const payload = host.deliverCompanionReceipt.mock.calls[0][0]
      expect(payload.body).toContain('- 「后台同步」（task_id=assistant-sys-stop）已停止：连接超时中断')
      expect(payload.events[0].abortSource).toBeUndefined()
    })
  })

  // ==================== create cwd 与附件透传 ====================

  describe('create cwd 与 create/instruct 附件透传', () => {
    const tmpDirs: string[] = []
    const makeTmpDir = (prefix: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
      tmpDirs.push(dir)
      return dir
    }

    afterEach(() => {
      for (const dir of tmpDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('createTask 传合法 cwd 透传进 AgentContext.cwd；非法 cwd 报错且不创建任务', async () => {
      const dir = makeTmpDir('sft-cwd-')
      const file = path.join(dir, 'not-a-dir.txt')
      fs.writeFileSync(file, 'hello', 'utf-8')

      const host = makeHost([])
      const supervisor = new TaskSupervisor(host)

      const ok = await supervisor.createTask({ title: '修项目', brief: '查一下状态', cwd: dir })
      expect(ok.cwd).toBe(path.resolve(dir))
      expect(host.say).toHaveBeenCalledTimes(1)
      expect(host.say.mock.calls[0][2]).toMatchObject({ cwd: path.resolve(dir) })

      await expect(
        supervisor.createTask({ title: '坏路径', brief: '测试', cwd: path.join(dir, 'missing-dir') })
      ).rejects.toThrow(/不存在/)
      await expect(
        supervisor.createTask({ title: '文件当目录', brief: '测试', cwd: file })
      ).rejects.toThrow(/不是目录/)
      expect(host.prepareAssignedTask).toHaveBeenCalledTimes(1)
      expect(host.say).toHaveBeenCalledTimes(1)
    })

    it('createTask 与 instructTask 透传文档、图片和普通文件附件到 AgentService.say', async () => {
      const dir = makeTmpDir('sft-attach-')
      const txtFile = path.join(dir, 'notes.txt')
      fs.writeFileSync(txtFile, '这是一份会议纪要正文', 'utf-8')
      const pngFile = path.join(dir, 'shot.png')
      fs.writeFileSync(
        pngFile,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
      )
      const binFile = path.join(dir, 'archive.bin')
      fs.writeFileSync(binFile, Buffer.from([1, 2, 3, 4]))

      const liveAgent = makeMockAgent({ title: '分析资料', isRunning: true, ledBy: 'companion' })
      const host = makeHost([['assistant-live', liveAgent]])
      const supervisor = new TaskSupervisor(host)

      await supervisor.createTask({
        title: '整理材料',
        brief: '请分析这些附件',
        attachments: [txtFile, pngFile, binFile],
      })

      const [createdKey, createdMsg, createdCtx] = host.say.mock.calls[0]
      expect(createdKey).toMatch(/^assistant-/)
      expect(createdMsg).toContain('请分析这些附件')
      expect(createdMsg).toContain(binFile)
      expect(createdCtx.documentContext).toContain('这是一份会议纪要正文')
      expect(createdCtx.images).toHaveLength(1)
      expect(createdCtx.images[0]).toMatch(/^data:image\/png;base64,/)
      expect(createdCtx.previewImages).toEqual(createdCtx.images)
      expect(createdCtx.attachments).toHaveLength(3)

      const res = await supervisor.instructTask('assistant-live', '再补充看看这张图', {
        attachments: [pngFile],
      })
      expect(res.ok).toBe(true)
      const [, instMsg, instCtx] = host.say.mock.calls[1]
      expect(instMsg).toBe('再补充看看这张图')
      expect(instCtx.images).toHaveLength(1)
      expect(instCtx.attachments?.[0]?.filePath).toBe(pngFile)

      await expect(
        supervisor.createTask({ title: '缺文件', brief: '测试', attachments: [path.join(dir, 'nope.txt')] })
      ).rejects.toThrow(/不存在/)
    })
  })
})
