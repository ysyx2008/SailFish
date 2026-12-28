/**
 * 长会话前端增量分组与虚拟列表缓存测试：
 * - 验证增量缓存与全量计算逐字段完全等价
 * - 验证流式更新尾部步骤时，前缀历史组与虚拟列表项引用直接复用（不重算）
 * - 验证开启新轮次、切换选项、早期步骤变动时缓存正确推进或失效
 */
import { describe, it, expect } from 'vitest'
import type { AgentStep } from '@shared/types'
import { IncrementalAgentListCache, findSafeGroupSplitIndex } from './agent-virtual-items'

function makeInspectionTurn(turnIndex: number, opts?: { failed?: boolean; finished?: boolean; streaming?: boolean }): AgentStep[] {
  const baseTs = 1_700_000_000_000 + turnIndex * 600_000
  const steps: AgentStep[] = [
    { id: `t${turnIndex}_user`, type: 'user_task', content: `给我巡检 #${turnIndex}`, timestamp: baseTs },
    { id: `t${turnIndex}_think`, type: 'thinking', content: `分析主机 #${turnIndex}`, timestamp: baseTs + 10 },
    {
      id: `t${turnIndex}_call`,
      type: 'tool_call',
      content: 'df -h && free -m',
      toolName: 'execute_command',
      toolArgs: { command: 'df -h && free -m' },
      timestamp: baseTs + 20,
    },
    {
      id: `t${turnIndex}_res`,
      type: 'tool_result',
      content: 'Filesystem Size Used Avail',
      toolName: 'execute_command',
      toolResult: 'Filesystem Size Used Avail',
      success: true,
      timestamp: baseTs + 30,
    },
    {
      id: `t${turnIndex}_msg`,
      type: 'message',
      content: `主机 #${turnIndex} 巡检结果正常`,
      isStreaming: opts?.streaming ?? false,
      timestamp: baseTs + 40,
    },
  ]
  if (opts?.finished !== false) {
    steps.push({
      id: `t${turnIndex}_final`,
      type: 'final_result',
      content: opts?.failed ? '❌ 连接超时' : `主机 #${turnIndex} 巡检完成`,
      timestamp: baseTs + 50,
    })
  }
  return steps
}

function runFullReference(
  steps: readonly AgentStep[],
  opts: {
    debugMode?: boolean
    foldProcessByUser?: boolean
    isAgentRunning?: boolean
    expandedFoldIds?: Set<string>
    pendingConfirm?: boolean
    pendingSecureInput?: boolean
    isCompanion?: boolean
  } = {},
) {
  const fresh = new IncrementalAgentListCache()
  const groupsResult = fresh.computeTaskGroups(steps)
  const items = fresh.computeVirtualItems({
    allSteps: steps,
    groupsResult,
    debugMode: opts.debugMode ?? false,
    foldProcessByUser: opts.foldProcessByUser ?? true,
    isAgentRunning: opts.isAgentRunning ?? false,
    preparingText: '正在准备...',
    expandedFoldIds: opts.expandedFoldIds ?? new Set<string>(),
    pendingConfirm: opts.pendingConfirm ?? false,
    pendingSecureInput: opts.pendingSecureInput ?? false,
    isCompanion: opts.isCompanion ?? false,
  })
  return { groups: groupsResult.groups, items }
}

describe('IncrementalAgentListCache', () => {
  it('流式更新最后一轮巡检时复用全部历史前缀引用，且结果与全量计算完全等价', () => {
    const cache = new IncrementalAgentListCache()
    const historySteps = [
      ...makeInspectionTurn(0),
      ...makeInspectionTurn(1, { failed: true }),
      ...makeInspectionTurn(2),
    ]
    const activeTurn = makeInspectionTurn(3, { finished: false, streaming: true })
    const steps1 = [...historySteps, ...activeTurn]

    const g1 = cache.computeTaskGroups(steps1)
    const items1 = cache.computeVirtualItems({
      allSteps: steps1,
      groupsResult: g1,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })

    const ref1 = runFullReference(steps1, { isAgentRunning: true })
    expect(g1.groups).toEqual(ref1.groups)
    expect(items1).toEqual(ref1.items)
    expect(g1.prefixGroupCount).toBe(3)

    // 模拟流式 chunk 更新最后一条 message step
    const steps2 = steps1.slice()
    steps2[steps2.length - 1] = {
      ...steps2[steps2.length - 1],
      content: '主机 #3 巡检结果正常，正在汇总磁盘指标...',
    }

    const g2 = cache.computeTaskGroups(steps2)
    const items2 = cache.computeVirtualItems({
      allSteps: steps2,
      groupsResult: g2,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })

    const ref2 = runFullReference(steps2, { isAgentRunning: true })
    expect(g2.groups).toEqual(ref2.groups)
    expect(items2).toEqual(ref2.items)

    // 前缀任务组和虚拟列表项直接复用原引用
    expect(g2.prefixVersion).toBe(g1.prefixVersion)
    expect(g2.groups[0]).toBe(g1.groups[0])
    expect(g2.groups[1]).toBe(g1.groups[1])
    expect(g2.groups[2]).toBe(g1.groups[2])
    expect(items2[0]).toBe(items1[0])
    expect(items2[1]).toBe(items1[1])
  })

  it('开启新一轮巡检时增量推进前缀缓存，既有前缀组仍保持引用不变', () => {
    const cache = new IncrementalAgentListCache()
    const base = [...makeInspectionTurn(0), ...makeInspectionTurn(1)]
    const g1 = cache.computeTaskGroups(base)
    const items1 = cache.computeVirtualItems({
      allSteps: base,
      groupsResult: g1,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: false,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })

    const next = [...base, ...makeInspectionTurn(2, { finished: false, streaming: true })]
    const g2 = cache.computeTaskGroups(next)
    const items2 = cache.computeVirtualItems({
      allSteps: next,
      groupsResult: g2,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })

    const ref2 = runFullReference(next, { isAgentRunning: true })
    expect(g2.groups).toEqual(ref2.groups)
    expect(items2).toEqual(ref2.items)
    // 第 0 组保持原对象引用
    expect(g2.groups[0]).toBe(g1.groups[0])
    expect(items2[0]).toBe(items1[0])
    expect(g2.prefixGroupCount).toBe(2)
  })

  it('展开折叠行、切换 debugMode、或修改早期步骤时缓存正确失效，结果与全量一致', () => {
    const cache = new IncrementalAgentListCache()
    const steps = [...makeInspectionTurn(0), ...makeInspectionTurn(1), ...makeInspectionTurn(2)]

    const g1 = cache.computeTaskGroups(steps)
    const items1 = cache.computeVirtualItems({
      allSteps: steps,
      groupsResult: g1,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: false,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })

    // 1. 展开历史组的一个折叠行
    const foldedItem = items1.find(i => i.type === 'folded_turn')!
    expect(foldedItem).toBeDefined()
    const expanded = new Set([foldedItem.id])
    const itemsExpanded = cache.computeVirtualItems({
      allSteps: steps,
      groupsResult: g1,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: false,
      preparingText: '正在准备...',
      expandedFoldIds: expanded,
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })
    expect(itemsExpanded).toEqual(runFullReference(steps, { expandedFoldIds: expanded }).items)
    expect(itemsExpanded.find(i => i.id === foldedItem.id)?.expanded).toBe(true)

    // 2. 切换 debugMode
    const itemsDebug = cache.computeVirtualItems({
      allSteps: steps,
      groupsResult: g1,
      debugMode: true,
      foldProcessByUser: true,
      isAgentRunning: false,
      preparingText: '正在准备...',
      expandedFoldIds: expanded,
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })
    expect(itemsDebug).toEqual(runFullReference(steps, { debugMode: true, expandedFoldIds: expanded }).items)

    // 3. 原地修改早期步骤
    const mutated = steps.slice()
    mutated[0] = { ...mutated[0], content: '修改后的首句' }
    const gMut = cache.computeTaskGroups(mutated)
    const itemsMut = cache.computeVirtualItems({
      allSteps: mutated,
      groupsResult: gMut,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: false,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: false,
    })
    expect(gMut.groups[0].userTask).toBe('修改后的首句')
    expect(itemsMut).toEqual(runFullReference(mutated).items)
  })

  it('存在 leading user_supplement、afterEndSteps、companion 时间标记与确认卡时与全量完全一致', () => {
    const cache = new IncrementalAgentListCache()
    const steps: AgentStep[] = [
      ...makeInspectionTurn(0),
      // 收场后的手动压缩过程
      { id: 'compact_after', type: 'tool_call', content: '压缩上下文', toolName: 'compress_context', timestamp: 1_700_000_000_100 },
      // 下一轮前的补充消息（leadingSupplement）：不能在紧随其后的 user_task 处切分
      { id: 'lead_sup', type: 'user_supplement', content: '顺便看下日志', timestamp: 1_700_000_500_000 },
      ...makeInspectionTurn(1, { finished: false, streaming: true }),
    ]

    // lead_sup 紧跟的 t1_user 有 leadingSupplements，不应被误当安全切分点
    const t1UserIdx = steps.findIndex(s => s.id === 't1_user')
    expect(findSafeGroupSplitIndex(steps)).not.toBe(t1UserIdx)

    const g = cache.computeTaskGroups(steps)
    const items = cache.computeVirtualItems({
      allSteps: steps,
      groupsResult: g,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      expandedFoldIds: new Set(),
      pendingConfirm: true,
      pendingSecureInput: false,
      isCompanion: true,
    })
    const ref = runFullReference(steps, {
      isAgentRunning: true,
      pendingConfirm: true,
      isCompanion: true,
    })
    expect(g.groups).toEqual(ref.groups)
    expect(items).toEqual(ref.items)
  })

  it('处理回执那一行作为起头带头像，后面的回话或提问不再重复占头像', () => {
    const receipt = (id: string, last: AgentStep): AgentStep[] => [
      { id, type: 'task_receipt', content: '任务回执', timestamp: 1 },
      { id: `${id}_think`, type: 'thinking', content: '看看结果', timestamp: 2 },
      last,
    ]
    const said = runFullReference(receipt('r1', { id: 'said', type: 'proactive_notice', content: '查好了', timestamp: 3 })).items
    expect(said.map(i => [i.type, !!i.isFirstStep])).toEqual([['folded_turn', true], ['proactive_notice', false]])

    const ask = runFullReference(receipt('r2', { id: 'ask', type: 'asking', content: '要批准吗？', timestamp: 3 })).items
    expect(ask.map(i => [i.type, !!i.isFirstStep])).toEqual([['folded_turn', true], ['step', false]])
  })

  it('纯关切消息：进行中保留头行，说完后隐藏头行并将来源挂到回话气泡上', () => {
    const mail = { id: 'm1', source: 'watch' as const, name: '唤醒', text: '今天有两场会', sentAt: 1 }
    const liveSteps: AgentStep[] = [
      { id: 'w1', type: 'task_receipt', content: '关切', relayedMessages: [mail], timestamp: 1 },
    ]
    const liveItems = runFullReference(liveSteps, { isAgentRunning: true }).items
    expect(liveItems.map(i => i.type)).toEqual(['folded_turn'])

    const doneSteps: AgentStep[] = [
      ...liveSteps,
      { id: 'p1', type: 'proactive_notice', content: '申哥，今天有两场会', timestamp: 2 },
      { id: 'f1', type: 'final_result', content: '已处理', timestamp: 3 },
    ]
    const doneItems = runFullReference(doneSteps, { isAgentRunning: false }).items
    expect(doneItems.map(i => i.type)).toEqual(['proactive_notice'])
    expect(doneItems[0].relayedSources).toEqual([mail])
    expect(doneItems[0].showTaskCompleteFooter).toBeFalsy()

    const silentSteps: AgentStep[] = [
      ...liveSteps,
      { id: 'f2', type: 'final_result', content: '无需打扰', timestamp: 3 },
    ]
    expect(runFullReference(silentSteps, { isAgentRunning: false }).items).toEqual([])
  })

  it('有任务回执且成功收场时，完成尾注挂在最后一条回话气泡上', () => {
    const steps: AgentStep[] = [
      {
        id: 'r1',
        type: 'task_receipt',
        content: '任务回执',
        receiptEvents: [{ taskId: 't1', title: '查航班', status: 'completed' }],
        timestamp: 1,
      },
      { id: 'p1', type: 'proactive_notice', content: '查到了', timestamp: 2 },
      { id: 'f1', type: 'final_result', content: '已处理', timestamp: 3 },
    ]
    const items = runFullReference(steps).items
    expect(items.map(i => [i.type, !!i.showTaskCompleteFooter])).toEqual([
      ['folded_turn', false],
      ['proactive_notice', true],
    ])
  })

  it('asking 作答后 0ms 渲染稳定 fold.id 占位行，后续步骤到达时复用同一折叠行并保持展开态', () => {
    const cache = new IncrementalAgentListCache()
    const baseSteps: AgentStep[] = [
      { id: 'r1', type: 'task_receipt', content: '任务回执', timestamp: 1000 },
      { id: 'ask1', type: 'asking', content: '要执行吗？', askingStatus: 'waiting', timestamp: 2000 },
    ]
    const g1 = cache.computeTaskGroups(baseSteps)
    const items1 = cache.computeVirtualItems({
      allSteps: baseSteps,
      groupsResult: g1,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      continuingText: '继续处理中…',
      answeredAskStepId: 'ask1',
      answeredAskAt: 3000,
      expandedFoldIds: new Set(['fold_after_ask1']),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: true,
    })

    const folds1 = items1.filter(i => i.type === 'folded_turn')
    expect(folds1).toHaveLength(2)
    expect(folds1[1].id).toBe('fold_after_ask1')
    expect(folds1[1].expanded).toBe(true)
    expect(folds1[1].fold?.deskContinue).toBe(true)
    expect(folds1[1].fold?.waitingHint).toBe(true)

    const nextSteps: AgentStep[] = [
      baseSteps[0],
      { ...baseSteps[1], askingStatus: 'received' },
      { id: 't1', type: 'tool_call', content: 'ls', toolName: 'execute_command', timestamp: 3500 },
    ]
    const g2 = cache.computeTaskGroups(nextSteps)
    const items2 = cache.computeVirtualItems({
      allSteps: nextSteps,
      groupsResult: g2,
      debugMode: false,
      foldProcessByUser: true,
      isAgentRunning: true,
      preparingText: '正在准备...',
      continuingText: '继续处理中…',
      answeredAskStepId: 'ask1',
      answeredAskAt: 3000,
      expandedFoldIds: new Set(['fold_after_ask1']),
      pendingConfirm: false,
      pendingSecureInput: false,
      isCompanion: true,
    })

    const folds2 = items2.filter(i => i.type === 'folded_turn')
    expect(folds2).toHaveLength(2)
    expect(folds2[1].id).toBe('fold_after_ask1')
    expect(folds2[1].expanded).toBe(true)
    expect(folds2[1].fold?.waitingHint).toBe(false)
    expect(folds2[1].children?.map(c => c.id)).toEqual(['t1'])
  })
})
