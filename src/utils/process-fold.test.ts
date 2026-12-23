import { describe, expect, it } from 'vitest'
import {
  countActions,
  describeLiveProcess,
  extractProgressLine,
  foldProcessSteps,
  isPinnedProcessStep,
  lastProgressLine,
  type ProcessSegment,
  type ProcessStepLike,
} from './process-fold'

let clock = 0
function step(partial: Partial<ProcessStepLike> & Pick<ProcessStepLike, 'id' | 'type'>): ProcessStepLike {
  clock += 1000
  return { success: true, timestamp: clock, ...partial }
}

function thinkingMessage(id: string, reasoning: string, body = '', timestamp?: number): ProcessStepLike {
  return step({
    id,
    type: 'message',
    ...(timestamp === undefined ? {} : { timestamp }),
    content:
      `<details>\n<summary>🤔 Thinking</summary>\n<blockquote>\n\n${reasoning}\n\n</blockquote>\n</details>` +
      (body ? `\n\n${body}` : ''),
  })
}

/** 思考还在一个字一个字地写 */
function streamingThinking(id: string, reasoning: string): ProcessStepLike {
  return step({
    id,
    type: 'message',
    isStreaming: true,
    content: `<details open>\n<summary>🤔 Thinking</summary>\n<blockquote>\n\n${reasoning}`,
  })
}

/** 展开后（或未折叠时）用户读到的步骤顺序。一条步骤拆成两半时仍只算一次 */
function readingOrder(segments: ProcessSegment[]): string[] {
  const ids = segments.flatMap(seg => seg.steps.map(ref => ref.step.id))
  return ids.filter((id, i) => id !== ids[i - 1])
}

function longRun(): ProcessStepLike[] {
  return [
    thinkingMessage('m1', '先看负载\n负载不高'),
    step({ id: 't1', type: 'tool_call', toolName: 'read_file' }),
    step({ id: 't2', type: 'tool_call', toolName: 'read_file' }),
    step({ id: 't3', type: 'tool_call', toolName: 'execute_command' }),
    step({ id: 't4', type: 'tool_call', toolName: 'execute_command' }),
  ]
}

describe('isPinnedProcessStep', () => {
  it('keeps out what needs you, and what it hands you', () => {
    expect(isPinnedProcessStep(step({ id: 'a', type: 'asking' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'b', type: 'waiting_password' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'c', type: 'error' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'd', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'e', type: 'tool_call', toolName: 'talk_to_user' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'f', type: 'tool_call', toolName: 'x', echartsOption: {} }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'g', type: 'tool_call', toolName: 'send_file_to_chat' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'h', type: 'tool_call', toolName: 'send_image_to_chat' }))).toBe(true)
    expect(isPinnedProcessStep(step({ id: 'i', type: 'tool_call', toolName: 'send_to_chat' }))).toBe(true)
  })

  it('keeps out anything it says to you, so fold rows stay in place', () => {
    expect(isPinnedProcessStep(thinkingMessage('m', '只是在想', '我先跑几条命令'))).toBe(true)
    expect(isPinnedProcessStep(thinkingMessage('m2', '只是在想'))).toBe(false)
  })

  it('takes auto-review inside — already approved is process, not something you need to act on', () => {
    expect(isPinnedProcessStep(step({
      id: 'r1',
      type: 'auto_review',
      toolName: 'exec',
      riskLevel: 'dangerous',
    }))).toBe(false)
    expect(isPinnedProcessStep(step({
      id: 'r2',
      type: 'auto_review',
      toolName: 'write_text_file',
      riskLevel: 'moderate',
    }))).toBe(false)
    expect(isPinnedProcessStep(step({
      id: 'r3',
      type: 'auto_review',
      toolName: 'exec',
      autoReview: { outcome: 'approved' },
    }))).toBe(false)
    expect(isPinnedProcessStep(step({
      id: 'r4',
      type: 'auto_review',
      toolName: 'exec',
      autoReview: { outcome: 'handed_over' },
    }))).toBe(true)
  })

  it('takes a mid-task tool failure inside — trying three times and succeeding is still success', () => {
    expect(isPinnedProcessStep(step({ id: 'a', type: 'tool_call', toolName: 'read_file', success: false }))).toBe(false)
  })

  it('takes the step in flight inside — the fold row speaks for it while it runs', () => {
    expect(isPinnedProcessStep(step({ id: 'a', type: 'tool_call', toolName: 'read_file', success: undefined }))).toBe(false)
    expect(isPinnedProcessStep(step({ id: 'b', type: 'thinking', isStreaming: true }))).toBe(false)
  })

  it('takes search results inside — those are process, not something it hands you', () => {
    expect(isPinnedProcessStep(step({
      id: 's',
      type: 'tool_result',
      toolName: 'web_search',
      webSearchResults: [{ title: 'x' }],
    }))).toBe(false)
  })

  it('leaves colleagues outside, including the act of sending them', () => {
    expect(isPinnedProcessStep(step({
      id: 'd',
      type: 'tool_call',
      toolName: 'dispatch_agents',
      subAgents: [{ id: 'sa1', status: 'running' }],
    }))).toBe(true)
    expect(isPinnedProcessStep(step({
      id: 'd0',
      type: 'tool_call',
      toolName: 'dispatch_agents',
    }))).toBe(true)
    expect(isPinnedProcessStep(step({
      id: 'f',
      type: 'tool_call',
      toolName: 'followup_agent',
    }))).toBe(true)
    expect(isPinnedProcessStep(step({
      id: 'r',
      type: 'tool_result',
      toolName: 'dispatch_agents',
    }))).toBe(true)
  })
})

describe('countActions / extractProgressLine', () => {
  it('counts tool_call buckets', () => {
    expect(countActions(longRun())).toEqual({ read: 2, command: 2 })
  })

  it('takes the last line of the most recent thinking', () => {
    expect(extractProgressLine(longRun())).toBe('负载不高')
    expect(lastProgressLine('- 先看\n- 磁盘在排队')).toBe('磁盘在排队')
  })

  it('takes the last finished sentence out of a run-on paragraph', () => {
    expect(lastProgressLine('先看负载。磁盘在排队。')).toBe('磁盘在排队')
    expect(lastProgressLine('Checked load. Disk is queueing.')).toBe('Disk is queueing')
  })

  it('does not shout half a sentence while it is still being written', () => {
    const steps = [streamingThinking('m1', '负载不高。等等，也许 192.168.31.2 是旁路由。而跑监')]
    expect(extractProgressLine(steps)).toBe('等等，也许 192.168.31.2 是旁路由')
  })

  it('uses the startup waiting label even while that thinking step is still spinning', () => {
    for (const phrase of ['深潜中', '灵感加载中']) {
      const steps = [step({ id: 'prep', type: 'thinking', content: phrase, isStreaming: true })]
      expect(extractProgressLine(steps)).toBe(phrase)
      const segs = foldProcessSteps(steps, { enabled: true })
      expect(segs[0].kind === 'fold' && segs[0].fold.live).toBe(true)
      expect(segs[0].kind === 'fold' && segs[0].fold.thinkingOnly).toBe(true)
      expect(segs[0].kind === 'fold' && segs[0].fold.liveText).toBe(phrase)
      expect(segs[0].kind === 'fold' && segs[0].fold.waitingHint).toBe(true)
    }
  })

  it('drops the waiting hint once it starts writing real thoughts', () => {
    const steps = [
      step({ id: 'prep', type: 'thinking', content: '深潜中', isStreaming: true }),
      streamingThinking('m1', '先看负载。磁盘在排队。'),
    ]
    expect(extractProgressLine(steps)).toBe('磁盘在排队')
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs[0].kind === 'fold' && segs[0].fold.liveText).toBe('磁盘在排队')
    expect(segs[0].kind === 'fold' && segs[0].fold.waitingHint).toBe(false)
  })

  it('stays on the previous line until the new thought finishes a sentence', () => {
    const steps = [
      thinkingMessage('m1', '先看负载。负载不高。'),
      step({ id: 't1', type: 'tool_call', toolName: 'exec' }),
      streamingThinking('m2', '接下来我'),
    ]
    expect(extractProgressLine(steps)).toBe('负载不高')
  })
})

describe('foldProcessSteps', () => {
  it('folds auto-review into the process — the confirm card is what stays out if it did not approve', () => {
    const steps = [
      thinkingMessage('m1', '先对一下你刚说的'),
      step({ id: 'r1', type: 'auto_review', toolName: 'exec', riskLevel: 'dangerous' }),
      step({ id: 't1', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous' }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.stepIds).toEqual(['m1', 'r1'])
    expect(segs[1].kind === 'open' && segs[1].steps.map(ref => ref.step.id)).toEqual(['t1'])
  })

  it('folds the action itself once auto-review has let it through', () => {
    const steps = [
      thinkingMessage('m1', '按你说的覆盖那份稿'),
      step({
        id: 't1',
        type: 'tool_call',
        toolName: 'word_from_markdown',
        riskLevel: 'dangerous',
        toolCallId: 'c1',
      }),
      step({
        id: 'r1',
        type: 'auto_review',
        toolName: 'word_from_markdown',
        toolCallId: 'c1',
        autoReview: { outcome: 'approved' },
      }),
      step({ id: 't2', type: 'tool_call', toolName: 'read_file' }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.stepIds).toEqual(['m1', 't1', 'r1', 't2'])
    expect(segs[0].fold.counts).toEqual({ write: 1, read: 1 })
  })

  it('folds an approved command even when the old record has no call id', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous' }),
      step({
        id: 'r1',
        type: 'auto_review',
        toolName: 'exec',
        autoReview: { outcome: 'approved' },
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
    expect(readingOrder(segs)).toEqual(['t1', 'r1'])
  })

  it('keeps the action outside while it is still waiting on you', () => {
    const steps = [
      step({
        id: 't1',
        type: 'tool_call',
        toolName: 'exec',
        riskLevel: 'dangerous',
        toolCallId: 'c1',
      }),
      step({
        id: 'r1',
        type: 'auto_review',
        toolName: 'exec',
        toolCallId: 'c1',
        autoReview: { outcome: 'handed_over' },
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['open'])
    expect(segs[0].kind === 'open' && segs[0].steps.map(ref => ref.step.id)).toEqual(['t1', 'r1'])
  })

  it('keeps a dangerous action outside when you allowed it yourself', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous' }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['open'])
  })

  it('holds the action inside while auto-review is still looking', () => {
    const steps = [
      step({
        id: 't1',
        type: 'tool_call',
        toolName: 'exec',
        riskLevel: 'dangerous',
        toolCallId: 'c1',
        success: undefined,
      }),
      step({
        id: 'r1',
        type: 'auto_review',
        toolName: 'exec',
        toolCallId: 'c1',
        isStreaming: true,
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
    expect(segs[0].kind === 'fold' && segs[0].fold.live).toBe(true)
  })

  it('pairs two risky calls with the review that actually covered each one', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous', toolCallId: 'c1' }),
      step({ id: 't2', type: 'tool_call', toolName: 'exec', riskLevel: 'dangerous', toolCallId: 'c2' }),
      step({
        id: 'r2',
        type: 'auto_review',
        toolName: 'exec',
        toolCallId: 'c2',
        autoReview: { outcome: 'handed_over' },
      }),
      step({
        id: 'r1',
        type: 'auto_review',
        toolName: 'exec',
        toolCallId: 'c1',
        autoReview: { outcome: 'approved' },
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open', 'fold'])
    expect(segs[0].kind === 'fold' && segs[0].fold.stepIds).toEqual(['t1'])
    expect(segs[1].kind === 'open' && segs[1].steps.map(ref => ref.step.id)).toEqual(['t2', 'r2'])
    expect(segs[2].kind === 'fold' && segs[2].fold.stepIds).toEqual(['r1'])
  })

  it('folds even a one-step task — the shape never changes', () => {
    const steps = [step({ id: 't1', type: 'tool_call', toolName: 'execute_command' })]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
  })

  it('folds a finished run into action counts + elapsed', () => {
    const steps = longRun()
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs).toHaveLength(1)
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.counts).toEqual({ read: 2, command: 2 })
    expect(segs[0].fold.live).toBe(false)
    expect(segs[0].fold.durationMs).toBe(4000)
  })

  it('counts the opening wait from when the user sent', () => {
    const steps = [
      step({ id: 'prep', type: 'thinking', content: '深潜中', isStreaming: true, timestamp: 1800 }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true, askedAt: 1000 })
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.startedAt).toBe(1000)
    expect(segs[0].fold.live).toBe(true)
  })

  it('keeps a later stretch on its own clock', () => {
    const steps = [
      thinkingMessage('m1', '先看', '看完了', 3000),
      step({ id: 't1', type: 'tool_call', toolName: 'read_file', timestamp: 8000, success: undefined, isStreaming: true }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true, askedAt: 1000 })
    const later = segs.find(seg => seg.kind === 'fold' && seg.fold.stepIds.includes('t1'))
    if (!later || later.kind !== 'fold') throw new Error('expected a later fold')
    expect(later.fold.startedAt).toBe(8000)
  })

  it('keeps the finished opening duration on the same send-time clock', () => {
    const steps = [
      step({ id: 'prep', type: 'thinking', content: '深潜中', timestamp: 1800 }),
      thinkingMessage('m1', '想完了', '这是结果', 5000),
    ]
    const segs = foldProcessSteps(steps, { enabled: true, askedAt: 1000 })
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.startedAt).toBe(1000)
    expect(segs[0].fold.live).toBe(false)
    expect(segs[0].fold.durationMs).toBe(4000)
  })

  it('leaves elapsed off when the stretch took under a second', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'read_file', timestamp: 1000 }),
      step({ id: 't2', type: 'tool_call', toolName: 'read_file', timestamp: 1200 }),
    ]
    expect(foldProcessSteps(steps, { enabled: true })[0].kind === 'fold').toBe(true)
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs[0].kind === 'fold' && segs[0].fold.durationMs).toBeUndefined()
  })

  it('stops the live clock once the task has ended, even if a command never reported back', () => {
    const steps = [
      step({
        id: 'c1',
        type: 'tool_call',
        toolName: 'exec',
        success: undefined,
        timestamp: 1_000,
      }),
    ]
    const running = foldProcessSteps(steps, { enabled: true })
    expect(running[0].kind === 'fold' && running[0].fold.live).toBe(true)

    const ended = foldProcessSteps(steps, { enabled: true, endedAt: 71_000 })
    if (ended[0].kind !== 'fold') throw new Error('expected fold')
    expect(ended[0].fold.live).toBe(false)
    expect(ended[0].fold.durationMs).toBe(70_000)
  })

  it('stops the live clock when the user interrupts a write still in flight', () => {
    const steps = [
      step({
        id: 'w1',
        type: 'tool_call',
        toolName: 'write_text_file',
        success: undefined,
        isStreaming: true,
        timestamp: 1000,
      }),
      step({ id: 'u1', type: 'user_supplement', content: '改一下图', timestamp: 5000 }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.live).toBe(false)
    expect(segs[0].fold.counts).toEqual({ write: 1 })
    expect(segs[0].fold.durationMs).toBe(4000)
  })

  it('times a stretch up to the moment the next thing happened', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'read_file', timestamp: 1000 }),
      step({ id: 't2', type: 'tool_call', toolName: 'read_file', timestamp: 4000 }),
      thinkingMessage('m1', '想想', '看完了', 12000),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs[0].kind === 'fold' && segs[0].fold.durationMs).toBe(11000)
  })

  it('keeps out the prompt asking you to type something', () => {
    expect(isPinnedProcessStep(step({ id: 'w', type: 'waiting_input' }))).toBe(true)
  })

  it('keeps every remark in place and folds each stretch of work where it happened', () => {
    const steps = [
      thinkingMessage('m1', '先看时间', '我先跑几条命令'),
      step({ id: 't1', type: 'tool_call', toolName: 'execute_command' }),
      step({ id: 't2', type: 'tool_call', toolName: 'execute_command' }),
      thinkingMessage('m2', '再看进程', '接着看进程'),
      step({ id: 't3', type: 'tool_call', toolName: 'execute_command' }),
      thinkingMessage('m3', '汇总', '测试结果汇总'),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    // 每句话的"想"跟着前面那截活收进折叠行，说出口的那句留在外面
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open', 'fold', 'open', 'fold', 'open'])
    expect(readingOrder(segs)).toEqual(steps.map(s => s.id))
  })

  it('folds the thinking half of a remark and leaves only what it said out loud', () => {
    const steps = [
      step({ id: 't1', type: 'tool_call', toolName: 'execute_command' }),
      thinkingMessage('m1', '看起来是磁盘满了', '磁盘满了，我清一下缓存'),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].steps.map(ref => [ref.step.id, ref.part])).toEqual([
      ['t1', 'full'],
      ['m1', 'thinking'],
    ])
    expect(segs[1].steps.map(ref => [ref.step.id, ref.part])).toEqual([['m1', 'body']])
    // 只进来半截的不算收在里面：点历史来源要落到外面那句话上
    expect(segs[0].fold.stepIds).toEqual(['t1'])
  })

  it('says it merely thought when a remark came with no work before it', () => {
    const steps = [thinkingMessage('m1', '这个我知道', '不用查，答案是 42')]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(segs[0].kind === 'fold' && segs[0].fold.thinkingOnly).toBe(true)
    expect(segs[0].kind === 'fold' && segs[0].fold.live).toBe(false)
  })

  it('keeps a remark whole when it also hands you something', () => {
    const steps = [
      { ...thinkingMessage('m1', '画好了', '图在这儿'), echartsOption: {} },
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['open'])
    expect(segs[0].steps.map(ref => ref.part)).toEqual(['full'])
  })

  it('folds search results, and leaves the dispatch itself outside with the people', () => {
    const steps = [
      thinkingMessage('m1', '先搜再分派'),
      step({ id: 't1', type: 'tool_call', toolName: 'web_search' }),
      step({
        id: 'r1',
        type: 'tool_result',
        toolName: 'web_search',
        webSearchResults: [{ title: 'a' }, { title: 'b' }],
      }),
      step({
        id: 'd1',
        type: 'tool_call',
        toolName: 'dispatch_agents',
        subAgents: [{ id: 'sa1', status: 'running' }],
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(segs[1].kind === 'open' && segs[1].steps.map(ref => ref.step.id)).toEqual(['d1'])
    expect(readingOrder(segs)).toEqual(steps.map(s => s.id))
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.liveColleagueCount).toBeUndefined()
  })

  it('does not leave a colleague count inside the fold once the people are outside', () => {
    const steps = [
      thinkingMessage('m1', '先派人'),
      step({
        id: 'd1',
        type: 'tool_call',
        toolName: 'dispatch_agents',
        success: true,
        subAgents: [
          { id: 'alice', status: 'running' },
          { id: 'bob', status: 'pending' },
        ],
      }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(segs[0].kind === 'fold' && segs[0].fold.live).toBe(false)
    expect(segs[0].kind === 'fold' && segs[0].fold.liveColleagueCount).toBeUndefined()
    expect(segs[1].kind === 'open' && segs[1].steps[0].step.id).toBe('d1')
  })

  it('marks the stretch in flight as live and says what it is busy with', () => {
    const steps = [
      ...longRun(),
      thinkingMessage('m2', '现在去查上个月的账'),
      step({ id: 'live', type: 'tool_call', toolName: 'execute_command', success: undefined }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
    if (segs[0].kind !== 'fold') throw new Error('expected fold')
    expect(segs[0].fold.live).toBe(true)
    expect(segs[0].fold.liveText).toBe('现在去查上个月的账')
    expect(segs[0].fold.durationMs).toBeUndefined()
  })

  it('falls back to the action kind when it has not written anything down', () => {
    const steps = [step({ id: 'live', type: 'tool_call', toolName: 'read_file', success: undefined })]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs[0].kind === 'fold' && segs[0].fold.liveAction).toBe('read')
  })

  it('takes a mid-task failure inside the fold, not out', () => {
    const steps = [
      ...longRun(),
      step({ id: 'fail', type: 'tool_call', toolName: 'exec', success: false }),
      step({ id: 't5', type: 'tool_call', toolName: 'read_file' }),
    ]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold'])
    expect(readingOrder(segs)).toEqual(steps.map(s => s.id))
  })

  it('still shows a task-level error outside', () => {
    const steps = [...longRun(), step({ id: 'err', type: 'error', content: '任务失败' })]
    const segs = foldProcessSteps(steps, { enabled: true })
    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(segs[1].kind === 'open' && segs[1].steps[0].step.id).toBe('err')
  })

  it('keeps the fold id stable as the stretch grows, so an opened drawer stays open', () => {
    const steps = longRun()
    const before = foldProcessSteps(steps, { enabled: true })
    const after = foldProcessSteps(
      [...steps, step({ id: 't5', type: 'tool_call', toolName: 'read_file' })],
      { enabled: true },
    )
    expect(before[0].kind === 'fold' && before[0].fold.id).toBe(
      after[0].kind === 'fold' ? after[0].fold.id : '',
    )
  })

  it('does not fold when turned off', () => {
    const steps = longRun()
    expect(foldProcessSteps(steps, { enabled: false })).toEqual([
      { kind: 'open', steps: steps.map(step => ({ step, part: 'full' })) },
    ])
  })

  it('at the desk the whole turn folds into one leading row; what it said to the user follows', () => {
    const steps = [
      step({ id: 'r', type: 'task_receipt', content: '任务回执' }),
      thinkingMessage('m1', '看看结果', '任务做完了，我去告诉用户'),
      step({ id: 'say', type: 'tool_call', toolName: 'talk_to_user' }),
      step({ id: 'said', type: 'proactive_notice', content: '算好了：391' }),
      step({ id: 'sent', type: 'tool_result', toolName: 'talk_to_user' }),
      step({ id: 'm2', type: 'message', content: '已转告' }),
    ]

    const segments = foldProcessSteps(steps, { enabled: true, desk: true })

    expect(segments.map(seg => seg.kind)).toEqual(['fold', 'open'])
    expect(segments[0].kind === 'fold' && segments[0].fold.desk).toBe(true)
    expect(segments[0].steps.map(ref => ref.step.id)).toEqual(['r', 'm1', 'say', 'sent', 'm2'])
    expect(segments[0].steps.every(ref => ref.part === 'full')).toBe(true)
    expect(segments[1].steps.map(ref => ref.step.id)).toEqual(['said'])
  })

  it('at the desk the row knows which tasks came back; the same task keeps only its latest result', () => {
    const receipt = (id: string, receiptEvents?: ProcessStepLike['receiptEvents']) =>
      step({ id, type: 'task_receipt', content: '任务回执', receiptEvents })
    const eventsOf = (steps: ProcessStepLike[]) => {
      const [first] = foldProcessSteps(steps, { enabled: true, desk: true })
      return first.kind === 'fold' ? first.fold.receiptEvents : undefined
    }

    expect(eventsOf([
      receipt('r1', [{ taskId: 'a', title: '甲', status: 'confirm' }, { taskId: 'b', title: '乙', status: 'completed' }]),
      receipt('r2', [{ taskId: 'a', title: '甲', status: 'failed' }]),
    ])).toEqual([
      { taskId: 'a', title: '甲', status: 'failed' },
      { taskId: 'b', title: '乙', status: 'completed' },
    ])
    expect(eventsOf([receipt('old')])).toBeUndefined()

    // 那一行已经说了是哪个任务，展开后不再重复；旧记录没有，原文照留
    const childIds = (steps: ProcessStepLike[]) =>
      foldProcessSteps(steps, { enabled: true, desk: true })[0].steps.map(ref => ref.step.id)
    const look = step({ id: 'look', type: 'tool_call', toolName: 'dispatch' })
    expect(childIds([receipt('r', [{ taskId: 'a', title: '甲', status: 'completed' }]), look])).toEqual(['look'])
    expect(childIds([receipt('old'), look])).toEqual(['old', 'look'])
  })

  it('at the desk the row stays live between steps until the turn ends', () => {
    const steps = [
      step({ id: 'r', type: 'task_receipt', content: '任务回执', timestamp: 1000 }),
      step({ id: 'look', type: 'tool_result', toolName: 'dispatch', timestamp: 5000 }),
    ]
    const foldOf = (opts: { running: boolean; endedAt?: number }) => {
      const [first] = foldProcessSteps(steps, { enabled: true, desk: true, ...opts })
      return first.kind === 'fold' ? first.fold : undefined
    }

    expect(foldOf({ running: true })).toMatchObject({ live: true, durationMs: undefined })
    expect(foldOf({ running: true, endedAt: 9000 })).toMatchObject({ live: false, durationMs: 8000 })
    expect(foldOf({ running: false })).toMatchObject({ live: false, durationMs: 4000 })
  })

  it('at the desk what needs the user still stays open', () => {
    const segments = foldProcessSteps([
      step({ id: 'r', type: 'task_receipt', content: '任务回执' }),
      step({ id: 'ask', type: 'asking', content: '要批准吗？' }),
    ], { enabled: true, desk: true })

    expect(segments.map(seg => seg.kind)).toEqual(['fold', 'open'])
    expect(segments[1].steps.map(ref => ref.step.id)).toEqual(['ask'])
  })

  it('at the desk splits around asking so post-answer steps fold directly below asking instead of leaking to the top', () => {
    const events = [{ taskId: 'a', title: '查日志', status: 'completed' as const }]
    const baseSteps = [
      step({ id: 'r', type: 'task_receipt', content: '任务回执', receiptEvents: events, timestamp: 1000 }),
      step({ id: 't0', type: 'tool_call', toolName: 'read_file', timestamp: 2000 }),
      step({ id: 'ask', type: 'asking', content: '要清理吗？', askingStatus: 'waiting', timestamp: 3000 }),
    ]

    // 1. 刚点选（0ms）：asking 下方立刻出现占位折叠行，顶部回执行已定格
    const placeholderSegs = foldProcessSteps(baseSteps, {
      enabled: true,
      desk: true,
      running: true,
      answeredAskStepId: 'ask',
      answeredAskAt: 5000,
      continuingText: '继续处理中…',
    })
    expect(placeholderSegs.map(s => s.kind)).toEqual(['fold', 'open', 'fold'])
    if (placeholderSegs[0].kind !== 'fold' || placeholderSegs[2].kind !== 'fold') throw new Error('expected folds')
    expect(placeholderSegs[0].fold.live).toBe(false)
    expect(placeholderSegs[0].fold.receiptEvents).toEqual(events)
    expect(placeholderSegs[0].steps.map(r => r.step.id)).toEqual(['t0'])
    expect(placeholderSegs[2].fold).toMatchObject({
      id: 'fold_after_ask',
      desk: true,
      deskContinue: true,
      live: true,
      waitingHint: true,
      liveText: '继续处理中…',
      startedAt: 5000,
    })

    // 2. 真实后续步骤到达：共用同一个稳定 fold.id，且不倒灌进顶部回执行
    const runningSegs = foldProcessSteps([
      ...baseSteps.slice(0, 2),
      step({ id: 'ask', type: 'asking', content: '要清理吗？', askingStatus: 'received', timestamp: 3000 }),
      step({ id: 't1', type: 'tool_call', toolName: 'execute_command', timestamp: 5600, success: undefined }),
    ], {
      enabled: true,
      desk: true,
      running: true,
      answeredAskStepId: 'ask',
      answeredAskAt: 5000,
      continuingText: '继续处理中…',
    })
    expect(runningSegs.map(s => s.kind)).toEqual(['fold', 'open', 'fold'])
    if (runningSegs[0].kind !== 'fold' || runningSegs[2].kind !== 'fold') throw new Error('expected folds')
    expect(runningSegs[0].steps.map(r => r.step.id)).toEqual(['t0'])
    expect(runningSegs[2].fold.id).toBe(placeholderSegs[2].fold.id)
    expect(runningSegs[2].fold).toMatchObject({
      desk: true,
      deskContinue: true,
      live: true,
      waitingHint: false,
      startedAt: 5000,
    })
    expect(runningSegs[2].steps.map(r => r.step.id)).toEqual(['t1'])

    // 3. 整轮结束：原地定格，proactive_notice 跟在后面
    const doneSegs = foldProcessSteps([
      ...baseSteps.slice(0, 2),
      step({ id: 'ask', type: 'asking', content: '要清理吗？', askingStatus: 'received', timestamp: 3000 }),
      step({ id: 't1', type: 'tool_call', toolName: 'execute_command', timestamp: 5600, success: true }),
      step({ id: 'said', type: 'proactive_notice', content: '已经清理好了', timestamp: 8000 }),
    ], {
      enabled: true,
      desk: true,
      running: false,
      endedAt: 8500,
      answeredAskStepId: 'ask',
      answeredAskAt: 5000,
    })
    expect(doneSegs.map(s => s.kind)).toEqual(['fold', 'open', 'fold', 'open'])
    if (doneSegs[2].kind !== 'fold') throw new Error('expected fold')
    expect(doneSegs[2].fold.id).toBe('fold_after_ask')
    expect(doneSegs[2].fold.live).toBe(false)
    expect(doneSegs[2].fold.durationMs).toBe(3500)
    expect(doneSegs[3].steps.map(r => r.step.id)).toEqual(['said'])
  })

  it('at the desk does not leave an empty fold shell when asking is followed directly by a reply', () => {
    const segs = foldProcessSteps([
      step({ id: 'r', type: 'task_receipt', content: '任务回执', timestamp: 1000 }),
      step({ id: 'ask', type: 'asking', content: '要继续吗？', askingStatus: 'received', timestamp: 2000 }),
      step({ id: 'said', type: 'proactive_notice', content: '好的，不继续了', timestamp: 3000 }),
    ], { enabled: true, desk: true, running: false, endedAt: 3500 })

    expect(segs.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(segs[1].steps.map(r => r.step.id)).toEqual(['ask', 'said'])
  })

  it('in a normal task renders a 0ms placeholder below asking with a stable fold id until real steps arrive', () => {
    const askWaiting = step({ id: 'ask1', type: 'asking', content: '选哪个？', askingStatus: 'waiting', timestamp: 2000 })
    const askReceived = step({ id: 'ask1', type: 'asking', content: '选哪个？', askingStatus: 'received', timestamp: 2000 })
    const t0 = step({ id: 't0', type: 'tool_call', toolName: 'read_file', timestamp: 1000 })

    // 未作答时不显示占位行
    const beforeAnswer = foldProcessSteps([t0, askWaiting], {
      enabled: true,
      running: true,
      continuingText: '继续处理中…',
    })
    expect(beforeAnswer.map(s => s.kind)).toEqual(['fold', 'open'])

    // 前端刚点选（0ms）立刻出现占位行
    const placeholder = foldProcessSteps([t0, askWaiting], {
      enabled: true,
      running: true,
      answeredAskStepId: 'ask1',
      answeredAskAt: 4000,
      continuingText: '继续处理中…',
    })
    expect(placeholder.map(s => s.kind)).toEqual(['fold', 'open', 'fold'])
    if (placeholder[2].kind !== 'fold') throw new Error('expected fold')
    expect(placeholder[2].fold).toMatchObject({
      id: 'fold_after_ask1',
      live: true,
      waitingHint: true,
      liveText: '继续处理中…',
      startedAt: 4000,
    })

    // 真实步骤到达后共用同一个 fold.id 且计时起点连续
    const withRealStep = foldProcessSteps([
      t0,
      askReceived,
      step({ id: 't1', type: 'tool_call', toolName: 'execute_command', timestamp: 4600, success: undefined }),
    ], {
      enabled: true,
      running: true,
      answeredAskStepId: 'ask1',
      answeredAskAt: 4000,
      continuingText: '继续处理中…',
    })
    expect(withRealStep.map(s => s.kind)).toEqual(['fold', 'open', 'fold'])
    if (withRealStep[2].kind !== 'fold') throw new Error('expected fold')
    expect(withRealStep[2].fold.id).toBe('fold_after_ask1')
    expect(withRealStep[2].fold.startedAt).toBe(4000)
    expect(withRealStep[2].fold.live).toBe(true)

    // 直接出最终回复而不产生过程步骤时，不留空壳折叠行
    const directReply = foldProcessSteps([
      t0,
      askReceived,
      step({ id: 'm1', type: 'message', content: '明白了，马上处理', timestamp: 5000 }),
    ], {
      enabled: true,
      running: false,
      endedAt: 5200,
      answeredAskStepId: 'ask1',
      answeredAskAt: 4000,
    })
    expect(directReply.map(s => s.kind)).toEqual(['fold', 'open'])
    expect(directReply[1].steps.map(r => r.step.id)).toEqual(['ask1', 'm1'])
  })
})

describe('describeLiveProcess', () => {
  it('uses the last settled thinking line', () => {
    const view = describeLiveProcess([
      thinkingMessage('m1', '先列提纲。\n再改第三章。'),
    ])
    expect(view.liveText).toBe('再改第三章')
    expect(view.thinkingOnly).toBe(true)
  })

  it('falls back to the current tool kind when there is no thinking yet', () => {
    const view = describeLiveProcess([
      step({ id: 't1', type: 'tool_call', toolName: 'read_file', success: undefined }),
    ])
    expect(view.liveText).toBeUndefined()
    expect(view.liveAction).toBe('read')
    expect(view.counts.read).toBe(1)
  })
})
