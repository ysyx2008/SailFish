import type { AgentHistorySummary } from '@shared/types'

/**
 * 「最近对话」按天分组，并把联络当天派出的任务收成一行。
 *
 * 联络会把大部分活派成独立任务，逐条列出来会把用户自己的对话挤下去。
 * 收起只影响怎么排，不影响数据：要用户处理的、正在看的、用户亲自接手的都照常单独一行。
 */
export interface DispatchedFoldRules {
  /** 用户在里面亲自说过话：已经是他自己的对话了 */
  userSpoke: (summary: AgentHistorySummary) => boolean
  /** 等用户确认、回答，或失败了还没看过 */
  needsUser: (summary: AgentHistorySummary) => boolean
  /** 正在眼前：点开一条单独列着的任务，它不能当场从列表里消失 */
  isViewing: (summary: AgentHistorySummary) => boolean
  isRunning: (summary: AgentHistorySummary) => boolean
  isExpanded: (dayKey: string) => boolean
}

export interface ConversationDay {
  key: string
  /** 这一天最靠前那条的最后活跃时间，用来写日期 */
  activeAt: number
  rows: AgentHistorySummary[]
  /** 收在一行里的任务，排在当天最下面 */
  dispatched?: { items: AgentHistorySummary[]; running: number; expanded: boolean }
}

/** 只派了一个时，收起来也省不了地方，直接列出 */
const MIN_FOLD_COUNT = 2

function splitDay(key: string, items: AgentHistorySummary[], fold?: DispatchedFoldRules): ConversationDay {
  const day: ConversationDay = { key, activeAt: items[0].timestamp + items[0].duration, rows: items }
  if (!fold) return day
  const isDispatched = (s: AgentHistorySummary) => !!s.assignedBy && !fold.userSpoke(s)
  if (items.filter(isDispatched).length < MIN_FOLD_COUNT) return day

  // 点开以后全部待在原处，查看或处理其中一条时行不会跳来跳去
  const expanded = fold.isExpanded(key)
  const folded = (s: AgentHistorySummary) =>
    isDispatched(s) && (expanded || (!fold.needsUser(s) && !fold.isViewing(s)))
  const hidden = items.filter(folded)
  if (hidden.length === 0) return day
  return {
    ...day,
    rows: items.filter(s => !folded(s)),
    dispatched: { items: hidden, running: hidden.filter(fold.isRunning).length, expanded },
  }
}

/**
 * `items` 已按时间从新到旧排好。`limit` 按画出来的行数算，收起的一组只占一行，
 * 派出去再多任务也不会挤掉用户自己的对话。
 */
export function buildConversationDays(
  items: ReadonlyArray<AgentHistorySummary>,
  opts: { limit: number; dayKeyOf: (timestamp: number) => string; fold?: DispatchedFoldRules },
): { days: ConversationDay[]; hasMore: boolean } {
  const days: ConversationDay[] = []
  let room = opts.limit
  let start = 0
  while (start < items.length) {
    if (room <= 0) return { days, hasMore: true }
    const key = opts.dayKeyOf(items[start].timestamp + items[start].duration)
    let end = start + 1
    while (end < items.length && opts.dayKeyOf(items[end].timestamp + items[end].duration) === key) end++

    const day = splitDay(key, items.slice(start, end), opts.fold)
    if (day.rows.length > room) {
      days.push({ ...day, rows: day.rows.slice(0, room) })
      return { days, hasMore: true }
    }
    days.push(day)
    room -= day.rows.length + (day.dispatched ? 1 : 0)
    start = end
  }
  return { days, hasMore: false }
}
