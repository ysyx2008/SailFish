import { describe, it, expect } from 'vitest'
import { runUntilIdle } from '../run-until-idle'
import { MAX_LIVE_CHILDREN, SubAgentRoster, allocateChildName, summarizeArgs, type ChildAgentHandle } from '../sub-agent-roster'
import type { AgentContext, AgentStep } from '../types'
import type { AiMessage } from '../../ai.service'
import { sanitizeParentMessages } from '../sanitize-parent-messages'

const context: AgentContext = {
  terminalOutput: [],
  systemInfo: { os: 'darwin', shell: 'zsh' },
  terminalType: 'assistant',
  cwd: '/tmp',
}

function stubChild(opts: {
  delayMs: number
  result?: string
  fail?: string
}): ChildAgentHandle & { messages: string[]; seeded: unknown[] } {
  let running = false
  let aborted = false
  const messages: string[] = []
  const seeded: unknown[] = []
  return {
    messages,
    seeded,
    isRunning: () => running,
    abort: () => {
      aborted = true
      running = false
      return true
    },
    addUserMessage: (message: string) => {
      messages.push(message)
      return true
    },
    seedOpeningMessages: (messages) => {
      seeded.splice(0, seeded.length, ...messages)
    },
    async run(message: string) {
      running = true
      messages.push(message)
      await new Promise(resolve => setTimeout(resolve, opts.delayMs))
      running = false
      if (aborted) throw new Error('aborted')
      if (opts.fail) throw new Error(opts.fail)
      return opts.result ?? 'done'
    }
  }
}

describe('runUntilIdle', () => {
  it('派出后模型不再调工具、伙计稍后完成——主人必须接到结果再收工', async () => {
    const knocks: string[] = []
    const roster = new SubAgentRoster()
    let pending = false
    let loops = 0

    const child = stubChild({ delayMs: 40, result: '配置在 /etc/nginx' })
    const names = roster.spawn(
      [{ description: '读配置', prompt: '去读 nginx 配置' }],
      {
        createChild: () => child,
        getParentMessages: () => [
          { role: 'user', content: '查 nginx' },
          { role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'dispatch_agents', arguments: '{}' } }] },
        ],
        getParentContext: () => context,
        knock: (message) => {
          knocks.push(message)
          pending = true
        },
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: (messages) => messages.filter(m => m.role === 'user' || (m.role === 'assistant' && !m.tool_calls)),
        formatKnock: (snap) => `knock:${snap.name}:${snap.result}`,
      }
    )

    expect(names).toHaveLength(1)
    expect(roster.hasLive()).toBe(true)

    const result = await runUntilIdle({
      executeLoop: async () => {
        loops++
        if (loops === 1) return '我先派人'
        return `收到 ${knocks[0]}`
      },
      hasPendingMessages: () => pending && loops === 1 ? (pending = false, true) : pending,
      hasLiveChildren: () => roster.hasLive(),
      waitForChildrenOrKnock: () => roster.waitForKnock(new AbortController().signal),
      isAborted: () => false,
    })

    expect(loops).toBe(2)
    expect(result).toContain('配置在 /etc/nginx')
    expect(roster.hasLive()).toBe(false)
    expect(child.messages[0]).toBe('去读 nginx 配置')
  })

  it('用户停止会级联打断活着的伙计', async () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 5000, result: 'too late' })
    roster.spawn(
      [{ description: '慢任务', prompt: '慢慢做' }],
      {
        createChild: () => child,
        getParentMessages: () => [] as AiMessage[],
        getParentContext: () => context,
        knock: () => {},
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: () => [] as AiMessage[],
        formatKnock: () => 'knock',
      }
    )
    expect(roster.hasLive()).toBe(true)
    roster.abortAll()
    expect(roster.hasLive()).toBe(false)
    expect(roster.list()[0].status).toBe('interrupted')
    expect(child.isRunning()).toBe(false)
  })
})

describe('interrupt', () => {
  it('打断进行中的伙计时仍算活着，直到它收干净再敲门', async () => {
    const knocks: string[] = []
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 80, result: 'too late' })
    roster.spawn(
      [{ name: 'alice', description: '慢任务', prompt: '慢慢做' }],
      {
        createChild: () => child,
        getParentMessages: () => [] as AiMessage[],
        getParentContext: () => context,
        knock: (message) => knocks.push(message),
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: () => [] as AiMessage[],
        formatKnock: (snap) => `knock:${snap.name}:${snap.status}`,
      }
    )
    expect(roster.interrupt('alice').ok).toBe(true)
    expect(roster.hasLive()).toBe(true)
    await roster.waitUntil(['alice'], new AbortController().signal)
    expect(roster.hasLive()).toBe(false)
    expect(roster.get('alice')?.status).toBe('interrupted')
    expect(knocks).toEqual(['knock:alice:interrupted'])
  })

  it('打断后伙计照常返回（不抛错）也记成已打断', async () => {
    const knocks: string[] = []
    const roster = new SubAgentRoster()
    let stop: () => void = () => {}
    const child: ChildAgentHandle = {
      isRunning: () => true,
      abort: () => { stop(); return true },
      addUserMessage: () => true,
      run: () => new Promise<string>(resolve => { stop = () => resolve('操作已中止') }),
    }
    roster.spawn(
      [{ name: 'alice', description: '慢任务', prompt: '慢慢做' }],
      {
        createChild: () => child,
        getParentMessages: () => [] as AiMessage[],
        getParentContext: () => context,
        knock: (message) => knocks.push(message),
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: () => [] as AiMessage[],
        formatKnock: (snap) => `knock:${snap.name}:${snap.status}`,
      }
    )
    expect(roster.interrupt('alice').ok).toBe(true)
    await roster.waitUntil(['alice'], new AbortController().signal)
    expect(roster.get('alice')?.status).toBe('interrupted')
    expect(roster.get('alice')?.result).toBeUndefined()
    expect(knocks).toEqual(['knock:alice:interrupted'])
  })
})

describe('waitUntil', () => {
  function spawnDeps(roster: SubAgentRoster, createChild: () => ChildAgentHandle) {
    return {
      createChild,
      getParentMessages: () => [] as AiMessage[],
      getParentContext: () => context,
      knock: () => {},
      onProgress: () => {},
      isParentAborted: () => false,
      sanitize: () => [] as AiMessage[],
      formatKnock: () => 'knock',
    }
  }

  it('两个伙计先后完成时，等齐两个人才返回——不能听完第一声就不听了', async () => {
    const roster = new SubAgentRoster()
    const fast = stubChild({ delayMs: 20, result: '快的做完了' })
    const slow = stubChild({ delayMs: 80, result: '慢的做完了' })
    const kids = [fast, slow]
    roster.spawn(
      [
        { name: '读包', description: '读包', prompt: '读 package.json' },
        { name: '读说明', description: '读说明', prompt: '读 README' },
      ],
      spawnDeps(roster, () => kids.shift()!)
    )

    const started = Date.now()
    const done = await roster.waitUntil(['读包', '读说明'], new AbortController().signal)
    expect(Date.now() - started).toBeGreaterThanOrEqual(70)
    expect(done.map(c => c.status)).toEqual(['completed', 'completed'])
    expect(roster.hasLive()).toBe(false)
  })

  it('waitForNews 第一个人回来就返回，不等齐', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 0 })
    const fast = stubChild({ delayMs: 20, result: '快的做完了' })
    const slow = stubChild({ delayMs: 80, result: '慢的做完了' })
    const kids = [fast, slow]
    roster.spawn(
      [
        { name: '读包', description: '读包', prompt: '读 package.json' },
        { name: '读说明', description: '读说明', prompt: '读 README' },
      ],
      spawnDeps(roster, () => kids.shift()!)
    )

    const started = Date.now()
    const news = await roster.waitForNews(['读包', '读说明'], new AbortController().signal)
    expect(Date.now() - started).toBeLessThan(150)
    expect(news.arrived.map(c => c.name)).toEqual(['读包'])
    expect(news.targets).toHaveLength(2)
    expect(roster.hasLive()).toBe(true)
  })

  it('第二次等的是下一条敲门，不会因为第一个人已经做完立刻返回', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 0 })
    const fast = stubChild({ delayMs: 20, result: '快的做完了' })
    const slow = stubChild({ delayMs: 90, result: '慢的做完了' })
    const kids = [fast, slow]
    roster.spawn(
      [
        { name: '读包', description: '读包', prompt: '读 package.json' },
        { name: '读说明', description: '读说明', prompt: '读 README' },
      ],
      spawnDeps(roster, () => kids.shift()!)
    )

    await roster.waitForNews(['读包', '读说明'], new AbortController().signal)
    const started = Date.now()
    const second = await roster.waitForNews(['读包', '读说明'], new AbortController().signal)
    expect(Date.now() - started).toBeGreaterThanOrEqual(50)
    expect(second.arrived.map(c => c.name)).toEqual(['读说明'])
    expect(second.targets.every(c => c.status === 'completed')).toBe(true)
    expect(roster.hasLive()).toBe(false)
  })

  it('派出的伙计全部立刻开工，不排队', () => {
    const roster = new SubAgentRoster()
    const tasks = Array.from({ length: 30 }, (_, i) => ({ name: `w${i}`, description: `第 ${i} 个`, prompt: '干活' }))
    roster.spawn(tasks, spawnDeps(roster, () => stubChild({ delayMs: 1000 })))
    expect(roster.list().every(c => c.status === 'running')).toBe(true)
    expect(roster.liveCount()).toBe(30)
    expect(roster.room()).toBe(MAX_LIVE_CHILDREN - 30)
    roster.abortAll()
  })

  it('超过保险丝时整批不收，已经在干的不受影响', () => {
    const roster = new SubAgentRoster()
    const deps = spawnDeps(roster, () => stubChild({ delayMs: 1000 }))
    const first = Array.from({ length: MAX_LIVE_CHILDREN - 5 }, (_, i) => ({ name: `a${i}`, description: 'a', prompt: '干活' }))
    roster.spawn(first, deps)
    const tooMany = Array.from({ length: 6 }, (_, i) => ({ name: `b${i}`, description: 'b', prompt: '干活' }))
    expect(() => roster.spawn(tooMany, deps)).toThrow(RangeError)
    expect(roster.liveCount()).toBe(MAX_LIVE_CHILDREN - 5)
    expect(roster.get('b0')).toBeUndefined()
    roster.spawn(tooMany.slice(0, 5), deps)
    expect(roster.room()).toBe(0)
    roster.abortAll()
  })

  it('敲门已经在队列里时立刻返回，不重等', async () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 10, result: '好了' })
    roster.spawn(
      [{ name: 'alice', description: '读', prompt: '读' }],
      spawnDeps(roster, () => child)
    )
    await roster.waitUntil(['alice'], new AbortController().signal)
    const started = Date.now()
    const news = await roster.waitForNews(['alice'], new AbortController().signal)
    expect(Date.now() - started).toBeLessThan(40)
    expect(news.arrived[0]?.status).toBe('completed')
  })

  it('第一声敲门后稍等一会儿，陆续做完的一次领走', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 200 })
    const kids = [20, 50, 80, 5000].map(delayMs => stubChild({ delayMs }))
    roster.spawn(
      ['a', 'b', 'c', 'slow'].map(name => ({ name, description: name, prompt: name })),
      spawnDeps(roster, () => kids.shift()!)
    )
    const started = Date.now()
    const news = await roster.waitForNews(undefined, new AbortController().signal)
    expect(Date.now() - started).toBeLessThan(600)
    expect(news.arrived.map(c => c.name).sort()).toEqual(['a', 'b', 'c'])
    expect(roster.hasLive()).toBe(true)
    roster.abortAll()
  })

  it('要等的都做完了就不再多等', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 5000 })
    const kids = [20, 40].map(delayMs => stubChild({ delayMs }))
    roster.spawn(
      ['a', 'b'].map(name => ({ name, description: name, prompt: name })),
      spawnDeps(roster, () => kids.shift()!)
    )
    const started = Date.now()
    const news = await roster.waitForNews(undefined, new AbortController().signal)
    expect(Date.now() - started).toBeLessThan(500)
    expect(news.arrived).toHaveLength(2)
  })

  it('主人闲着等时，第一声敲门就醒（稍等留给接着跑之前那一步，不等两遍）', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 5000 })
    const kids = [20, 10_000].map(delayMs => stubChild({ delayMs }))
    roster.spawn(
      ['a', 'slow'].map(name => ({ name, description: name, prompt: name })),
      spawnDeps(roster, () => kids.shift()!)
    )
    const started = Date.now()
    await roster.waitForKnock(new AbortController().signal)
    expect(Date.now() - started).toBeLessThan(500)
    expect(roster.hasLive()).toBe(true)
    roster.abortAll()
  })

  it('闲着等时按停立刻醒', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 5000 })
    roster.spawn(
      [{ name: 'slow', description: 'slow', prompt: 'slow' }],
      spawnDeps(roster, () => stubChild({ delayMs: 10_000 }))
    )
    const hold = new AbortController()
    let woke = false
    const waiting = roster.waitForKnock(hold.signal).then(() => { woke = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(woke).toBe(false)
    hold.abort()
    await waiting
    expect(woke).toBe(true)
    roster.abortAll()
  })

  it('追问已经收工的伙计也算进保险丝', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 0 })
    const deps = spawnDeps(roster, () => stubChild({ delayMs: 5 }))
    roster.spawn([{ name: 'done', description: 'done', prompt: 'done' }], deps)
    await roster.waitUntil(['done'], new AbortController().signal)
    roster.spawn(
      Array.from({ length: MAX_LIVE_CHILDREN }, (_, i) => ({ name: `busy${i}`, description: 'busy', prompt: 'busy' })),
      spawnDeps(roster, () => stubChild({ delayMs: 10_000 }))
    )
    const result = roster.followup('done', '再看一眼', deps)
    expect(result.ok).toBe(false)
    expect(roster.liveCount()).toBe(MAX_LIVE_CHILDREN)
    roster.abortAll()
  })

  it('主人接着跑前稍等敲门：情况变了（比如用户说话）一叫醒就不再等', async () => {
    const roster = new SubAgentRoster({ knockSettleMs: 5000 })
    roster.spawn(
      [{ name: 'slow', description: 'slow', prompt: 'slow' }],
      spawnDeps(roster, () => stubChild({ delayMs: 10_000 }))
    )
    let onlyKnocks = true
    let settled = false
    const waiting = roster.settleKnocks(new AbortController().signal, () => onlyKnocks).then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(settled).toBe(false)
    onlyKnocks = false
    roster.wake()
    await waiting
    expect(settled).toBe(true)
    roster.abortAll()
  })
})

describe('开局带多少对话', () => {
  function spawnDeps(
    createChild: () => ChildAgentHandle,
    extras?: { sanitize?: (messages: import('../../ai.service').AiMessage[]) => import('../../ai.service').AiMessage[] }
  ) {
    return {
      createChild,
      getParentMessages: () => [
        { role: 'user' as const, content: '第一轮：先读包' },
        { role: 'assistant' as const, content: '好' },
        { role: 'user' as const, content: '第二轮：回头再列 test 脚本' },
        { role: 'assistant' as const, content: '我先派人' },
      ],
      getParentContext: () => context,
      knock: () => {},
      onProgress: () => {},
      isParentAborted: () => false,
      sanitize: extras?.sanitize ?? ((messages: import('../../ai.service').AiMessage[]) => messages),
      formatKnock: () => 'knock',
    }
  }

  it('默认按任务挑：父对话只有两轮时全带清洗后的对话', async () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 1, result: 'ok' })
    roster.spawn(
      [{ name: '读包', description: '读包', prompt: '只报 name' }],
      spawnDeps(() => child)
    )
    await roster.waitUntil(['读包'], new AbortController().signal)
    expect(child.seeded).toHaveLength(1)
    expect(sanitizeParentMessages(child.seeded as AiMessage[])).toEqual([
      { role: 'user', content: '第一轮：先读包' },
      { role: 'assistant', content: '好' },
      { role: 'user', content: '第二轮：回头再列 test 脚本' },
      { role: 'assistant', content: '我先派人' },
    ])
    expect(child.messages[0]).toBe('只报 name')
  })

  it('none 时开局只有任务说明', async () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 1, result: 'ok' })
    roster.spawn(
      [{ name: '读包', description: '读包', prompt: '只报 name', forkTurns: { kind: 'none' } }],
      spawnDeps(() => child)
    )
    await roster.waitUntil(['读包'], new AbortController().signal)
    expect(child.seeded).toEqual([])
    expect(child.messages[0]).toBe('只报 name')
  })

  it('最近 1 轮不带更早的用户原话', async () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 1, result: 'ok' })
    roster.spawn(
      [{ name: '读包', description: '读包', prompt: '只报 name', forkTurns: { kind: 'last', n: 1 } }],
      spawnDeps(() => child)
    )
    await roster.waitUntil(['读包'], new AbortController().signal)
    expect(sanitizeParentMessages(child.seeded as AiMessage[])).toEqual([
      { role: 'user', content: '第二轮：回头再列 test 脚本' },
      { role: 'assistant', content: '我先派人' },
    ])
  })

  it('默认按任务挑：两个成员任务不同，开局包不同且各自相关轮次都在', async () => {
    const roster = new SubAgentRoster()
    const childA = stubChild({ delayMs: 1, result: 'ok' })
    const childB = stubChild({ delayMs: 1, result: 'ok' })
    const byName = new Map([['查库', childA], ['查网关', childB]])
    const parent: AiMessage[] = [
      { role: 'user', content: '总交代：巡检两套系统，全程只读' },
      { role: 'assistant', content: '好' },
      { role: 'user', content: '数据库在 10.2.10.180，查 MogDB 复制' },
      { role: 'assistant', content: '复制正常' },
      { role: 'user', content: '网关 hq-gateway 配置在 /etc/hq/gateway.conf' },
      { role: 'assistant', content: '已确认' },
      { role: 'user', content: '顺手整理会议纪要' },
      { role: 'assistant', content: '整理好了' },
      { role: 'user', content: '茶水间空调坏了报修一下' },
      { role: 'assistant', content: '已报修' },
      { role: 'user', content: '现在开始正式巡检' },
      { role: 'assistant', content: '开始派人' },
    ]
    roster.spawn(
      [
        { name: '查库', description: '查数据库', prompt: '核对 10.2.10.180 的 MogDB 复制状态' },
        { name: '查网关', description: '查网关', prompt: '核对 hq-gateway 的 /etc/hq/gateway.conf' },
      ],
      {
        createChild: (name) => byName.get(name)!,
        getParentMessages: () => parent,
        getParentContext: () => context,
        knock: () => {},
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: (messages) => [...messages],
        formatKnock: () => 'knock',
      }
    )
    await roster.waitUntil(['查库', '查网关'], new AbortController().signal)
    const seedA = sanitizeParentMessages(childA.seeded as AiMessage[]).map(m => m.content).join('\n')
    const seedB = sanitizeParentMessages(childB.seeded as AiMessage[]).map(m => m.content).join('\n')
    expect(seedA).not.toBe(seedB)
    expect(seedA).toContain('10.2.10.180')
    expect(seedA).not.toContain('hq-gateway')
    expect(seedB).toContain('hq-gateway')
    expect(seedB).not.toContain('10.2.10.180')
    expect(seedA).toContain('全程只读') // 总交代两个包都在
    expect(seedB).toContain('全程只读')
    expect(seedA).not.toContain('会议纪要')
    expect(seedB).not.toContain('空调')
  })
})

describe('summarizeArgs', () => {
  it('技能调用记下技能名，命令和搜索词仍优先', () => {
    expect(summarizeArgs({ action: 'load', skill_id: 'browser' })).toBe('browser')
    expect(summarizeArgs({ command: 'ls', skill_id: 'browser' })).toBe('ls')
    expect(summarizeArgs({ query: '第九条' })).toBe('第九条')
    expect(summarizeArgs({ selector: '@e1', text: '登录' })).toBe('@e1 登录')
    expect(summarizeArgs({ selector: '@e1' })).toBe('@e1')
  })
})

describe('recordStep', () => {
  it('同一条调用中途改名仍是一行，并带上调用对象', () => {
    const roster = new SubAgentRoster()
    const child = stubChild({ delayMs: 30, result: 'ok' })
    roster.spawn(
      [{ name: '查规章', description: '查规章', prompt: '去查' }],
      {
        createChild: () => child,
        getParentMessages: () => [],
        getParentContext: () => context,
        knock: () => {},
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: (messages) => messages,
        formatKnock: () => 'knock',
      }
    )
    const step = (patch: Partial<AgentStep>): AgentStep => ({
      id: 's1',
      type: 'tool_call',
      content: '',
      timestamp: 1,
      toolName: 'skill',
      ...patch,
    })
    roster.recordStep('查规章', step({
      toolArgs: { action: 'load', skill_id: 'browser' },
    }), () => {})
    roster.recordStep('查规章', step({
      toolName: 'load_skill',
      toolArgs: { action: 'load', skill_id: 'browser' },
      success: true,
    }), () => {})

    const steps = roster.list().find(c => c.name === '查规章')?.steps
    expect(steps).toEqual([
      expect.objectContaining({
        id: 's1',
        tool: 'load_skill',
        args: 'browser',
        status: 'completed',
      }),
    ])
  })
})

describe('allocateChildName', () => {
  it('从描述生成不重复的名字', () => {
    const used = new Set<string>()
    const a = allocateChildName('读 nginx 配置', used)
    used.add(a)
    const b = allocateChildName('读 nginx 配置', used)
    expect(a).toBe('读-nginx-配置')
    expect(b).toBe('读-nginx-配置(2)')
    used.add(b)
    expect(allocateChildName('读 nginx 配置', used)).toBe('读-nginx-配置(3)')
  })

  it('去重后缀不增加任务编号的连字符段，也不占用旧后缀成员的名字', () => {
    const requested = '1-2-1-1'
    const used = new Set([requested, `${requested}-2`])
    expect(allocateChildName('核对', used, requested)).toBe(`${requested}(2)`)
    expect(allocateChildName('核对', used, `${requested}-2`)).toBe(`${requested}-2(2)`)
  })
})

describe('成员模型', () => {
  it('派出时指定了 profileId 就在开工前交给这位成员；没指定不调', async () => {
    const roster = new SubAgentRoster()
    const usedProfiles: string[] = []
    const plain = stubChild({ delayMs: 1, result: 'ok' })
    const pinned = {
      ...stubChild({ delayMs: 1, result: 'ok' }),
      useProfile: (profileId: string) => { usedProfiles.push(profileId) },
    }
    const byName = new Map([['甲', pinned], ['乙', plain]])
    roster.spawn(
      [
        { name: '甲', description: '任务甲', prompt: '做甲', profileId: 'fast' },
        { name: '乙', description: '任务乙', prompt: '做乙' },
      ],
      {
        createChild: (name) => byName.get(name)!,
        getParentMessages: () => [],
        getParentContext: () => context,
        knock: () => {},
        onProgress: () => {},
        isParentAborted: () => false,
        sanitize: (messages) => [...messages],
        formatKnock: () => 'knock',
      }
    )
    await roster.waitUntil(['甲', '乙'], new AbortController().signal)
    expect(usedProfiles).toEqual(['fast'])
  })
})

describe('开工上限（maxConcurrent）', () => {
  const capDeps = (created: string[], delays: Record<string, number>) => ({
    createChild: (name: string) => {
      created.push(name)
      return stubChild({ delayMs: delays[name] ?? 10, result: `${name} 做完了` })
    },
    getParentMessages: () => [] as import('../../ai.service').AiMessage[],
    getParentContext: () => context,
    knock: () => {},
    onProgress: () => {},
    isParentAborted: () => false,
    sanitize: (messages: import('../../ai.service').AiMessage[]) => [...messages],
    formatKnock: () => 'knock',
  })
  const task = (name: string) => ({ name, description: `任务${name}`, prompt: `做${name}` })

  it('超上限的成员先排队（pending、无 handle），有人收工按派出顺序补位', async () => {
    const roster = new SubAgentRoster({ maxConcurrent: () => 2 })
    const created: string[] = []
    roster.spawn([task('甲'), task('乙'), task('丙'), task('丁')], capDeps(created, { 甲: 30, 乙: 60, 丙: 10, 丁: 10 }))
    expect(created).toEqual(['甲', '乙'])
    expect(roster.get('丙')?.status).toBe('pending')
    expect(roster.get('丁')?.status).toBe('pending')
    await roster.waitUntil(['甲', '乙', '丙', '丁'], new AbortController().signal)
    expect(created).toEqual(['甲', '乙', '丙', '丁'])
    expect(roster.list().every(c => c.status === 'completed')).toBe(true)
  })

  it('排队中的成员被打断后不再补位开工', async () => {
    const roster = new SubAgentRoster({ maxConcurrent: () => 1 })
    const created: string[] = []
    roster.spawn([task('甲'), task('乙')], capDeps(created, { 甲: 30, 乙: 10 }))
    const outcome = roster.interrupt('乙')
    expect(outcome).toMatchObject({ ok: true, finalized: true })
    await roster.waitUntil(['甲'], new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(created).toEqual(['甲'])
    expect(roster.get('乙')?.status).toBe('interrupted')
  })

  it('abortAll 后排队成员不再开工', async () => {
    const roster = new SubAgentRoster({ maxConcurrent: () => 1 })
    const created: string[] = []
    roster.spawn([task('甲'), task('乙'), task('丙')], capDeps(created, { 甲: 1000, 乙: 10, 丙: 10 }))
    roster.abortAll()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(created).toEqual(['甲'])
    expect(roster.get('乙')?.status).toBe('interrupted')
    expect(roster.get('丙')?.status).toBe('interrupted')
  })

  it('settled 等到排队成员也收工才兑现', async () => {
    const roster = new SubAgentRoster({ maxConcurrent: () => 1 })
    const created: string[] = []
    roster.spawn([task('甲'), task('乙')], capDeps(created, { 甲: 20, 乙: 20 }))
    await roster.settled()
    expect(created).toEqual(['甲', '乙'])
    expect(roster.list().every(c => c.status === 'completed')).toBe(true)
  })

  it('上限为 0 表示不封顶；专家团不受上限约束', async () => {
    const open = new SubAgentRoster({ maxConcurrent: () => 0 })
    const createdOpen: string[] = []
    open.spawn([task('甲'), task('乙'), task('丙')], capDeps(createdOpen, {}))
    expect(createdOpen).toEqual(['甲', '乙', '丙'])
    await open.waitUntil(['甲', '乙', '丙'], new AbortController().signal)

    const teamRoster = new SubAgentRoster({ maxConcurrent: () => 1 })
    const createdTeam: string[] = []
    teamRoster.spawn(
      [
        { name: '甲', description: '任务甲', prompt: '做甲', role: '检查专家' },
        { name: '乙', description: '任务乙', prompt: '做乙', role: '复核专家' },
      ],
      {
        ...capDeps(createdTeam, { 甲: 1000, 乙: 1000 }),
        teamTexts: { wake: () => 'w', leaderMention: () => 'l', secretaryMention: () => 's', checkpoint: () => 'c', stopped: () => 'x' },
      },
      { team: '核查团' },
    )
    expect(createdTeam).toEqual(['甲', '乙'])
    teamRoster.abortAll()
  })
})
