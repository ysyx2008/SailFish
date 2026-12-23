import { describe, expect, it } from 'vitest'
import type { AgentHistorySummary } from '@shared/types'
import { buildConversationDays, type DispatchedFoldRules } from './dispatched-task-fold'

const DAY = 100
const at = (id: string, timestamp: number, extra: Partial<AgentHistorySummary> = {}): AgentHistorySummary => ({
  id, timestamp, duration: 0, userTask: id, terminalType: 'assistant', status: 'completed', ...extra,
})
const sent = (id: string, timestamp: number, extra: Partial<AgentHistorySummary> = {}) =>
  at(id, timestamp, { assignedBy: 'companion', ...extra })

const rules = (over: Partial<DispatchedFoldRules> = {}): DispatchedFoldRules => ({
  userSpoke: s => !!s.userSpoke,
  needsUser: () => false,
  isViewing: () => false,
  isRunning: () => false,
  isExpanded: () => false,
  ...over,
})
const build = (items: AgentHistorySummary[], fold?: DispatchedFoldRules, limit = Infinity) =>
  buildConversationDays(items, { limit, dayKeyOf: ts => String(Math.floor(ts / DAY)), fold })
const shape = (result: ReturnType<typeof build>) => result.days.map(day => ({
  rows: day.rows.map(s => s.id),
  sent: day.dispatched?.items.map(s => s.id),
}))

describe('buildConversationDays', () => {
  it('按天各收一行，用户自己的照常列出', () => {
    const items = [sent('a', 230), at('me', 220), sent('b', 210), sent('c', 130), sent('d', 120)]
    expect(shape(build(items, rules()))).toEqual([
      { rows: ['me'], sent: ['a', 'b'] },
      { rows: [], sent: ['c', 'd'] },
    ])
  })

  it('一天只派了一个：不收', () => {
    expect(shape(build([sent('a', 20), at('me', 10)], rules()))).toEqual([{ rows: ['a', 'me'], sent: undefined }])
  })

  it('等用户处理的、正在看的、用户接手的单独列出，其余仍收起', () => {
    const items = [sent('ask', 50), sent('view', 40), sent('mine', 30, { userSpoke: true }), sent('x', 20), sent('y', 10)]
    const fold = rules({ needsUser: s => s.id === 'ask', isViewing: s => s.id === 'view' })
    expect(shape(build(items, fold))).toEqual([{ rows: ['ask', 'view', 'mine'], sent: ['x', 'y'] }])
  })

  it('全都要用户处理时，不留一个空的收起行', () => {
    expect(shape(build([sent('a', 20), sent('b', 10)], rules({ needsUser: () => true }))))
      .toEqual([{ rows: ['a', 'b'], sent: undefined }])
  })

  it('点开后全部待在原处，查看或处理其中一条不会跳走；用户接手的仍在外面', () => {
    const items = [sent('a', 30), sent('b', 20), sent('mine', 10, { userSpoke: true })]
    const fold = rules({ isExpanded: () => true, needsUser: s => s.id === 'a', isViewing: s => s.id === 'b' })
    const [day] = build(items, fold).days
    expect(day.rows.map(s => s.id)).toEqual(['mine'])
    expect(day.dispatched).toMatchObject({ expanded: true, items: [{ id: 'a' }, { id: 'b' }] })
  })

  it('进行中的数量只数收在里面的', () => {
    const items = [sent('a', 30), sent('b', 20), sent('c', 10)]
    const fold = rules({ isRunning: s => s.id !== 'c', isViewing: s => s.id === 'a' })
    expect(build(items, fold).days[0].dispatched?.running).toBe(1)
  })

  it('不给收起规则（搜索时）逐条列出', () => {
    expect(shape(build([sent('a', 20), sent('b', 10)]))).toEqual([{ rows: ['a', 'b'], sent: undefined }])
  })

  it('收起的任务不占首屏名额', () => {
    const items = [...Array.from({ length: 50 }, (_, i) => sent(`t${i}`, 299 - i)), at('m1', 210), at('m2', 120)]
    const result = build(items, rules(), 3)
    expect(result.days.map(d => d.rows.map(s => s.id))).toEqual([['m1'], ['m2']])
    expect(result.hasMore).toBe(false)
  })

  it('名额用完就停：同一天没列完、或后面还有别的天，都有「更多」', () => {
    const mine = [at('a', 230), at('b', 220), at('c', 110)]
    expect(build(mine, rules(), 1)).toMatchObject({ days: [{ rows: [{ id: 'a' }] }], hasMore: true })
    expect(build(mine, rules(), 2)).toMatchObject({ days: [{ rows: [{ id: 'a' }, { id: 'b' }] }], hasMore: true })
    expect(build(mine, rules(), 3).hasMore).toBe(false)
  })
})
