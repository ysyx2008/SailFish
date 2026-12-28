/**
 * 长会话任务分组与虚拟列表项的增量构建缓存。
 *
 * 设计目标：流式输出每 100ms 刷新尾部步骤时，前面已完结的历史任务组及其
 * VirtualItem[] 直接复用缓存，只重算最后一个活跃任务组，将单次刷新复杂度
 * 从 O(全会话步数) 降为 O(当前一轮步数)，同时保证输出与全量计算逐字段完全等价。
 */
import type { AgentStep, RelayedMessage } from '@shared/types'
import { shouldShowToolResultStep } from './tool-display'
import { foldProcessSteps, type ProcessFoldView, type ProcessStepRef } from './process-fold'
import {
  findTaskCompleteFooterIndex,
  groupAgentSteps,
  groupNeedsProcessCompleteFooter,
  type AgentTaskGroupDraft,
} from './agent-task-groups'
import { estimateMessageStepVirtualSize } from './thinking-block'
import { withChatTimeMarkers } from './chat-time-marker'
import type { AgentTaskGroup, VirtualItem } from '../composables/useAgentMode'

export interface IncrementalTaskGroupsResult {
  groups: AgentTaskGroup[]
  orphanedStepCount: number
  /** 前缀已完结组的数量（0..prefixGroupCount-1 可被虚拟列表缓存直接复用） */
  prefixGroupCount: number
  /** 前缀组缓存版本：前缀变动时递增，用于虚拟列表缓存 O(1) 判定命中 */
  prefixVersion: number
}

export interface BuildVirtualItemsOptions {
  allSteps: readonly AgentStep[]
  groupsResult: IncrementalTaskGroupsResult
  debugMode: boolean
  foldProcessByUser: boolean
  isAgentRunning: boolean
  preparingText: string
  continuingText?: string
  answeredAskStepId?: string | null
  answeredAskAt?: number
  expandedFoldIds: ReadonlySet<string>
  pendingConfirm: boolean
  pendingSecureInput: boolean
  isCompanion: boolean
}

/**
 * 在 allSteps 中定位最后一个可安全切分前缀的 user_task 下标：
 * 要求其之前至少已存在一个分组，且该下标之前没有未消费的 leadingSupplements。
 * 在此下标处切分后，allSteps[0..splitIdx-1] 的分组结果不受 allSteps[splitIdx..] 任何变动影响。
 */
export function findSafeGroupSplitIndex(allSteps: readonly AgentStep[]): number {
  let hasGroup = false
  let inGroup = false
  let hasLeadingSupplements = false
  let lastSafeSplit = -1

  for (let i = 0; i < allSteps.length; i++) {
    const step = allSteps[i]
    if (step.type === 'user_task') {
      if (hasGroup && !hasLeadingSupplements) {
        lastSafeSplit = i
      }
      hasGroup = true
      inGroup = true
      hasLeadingSupplements = false
    } else if (step.type === 'final_result') {
      if (inGroup) inGroup = false
    } else if (step.type === 'user_supplement' && !inGroup) {
      hasLeadingSupplements = true
    } else if (step.type === 'task_receipt' && !inGroup) {
      hasGroup = true
      inGroup = true
      hasLeadingSupplements = false
    } else if (step.type === 'proactive_notice' && !inGroup) {
      hasGroup = true
    }
  }

  return lastSafeSplit
}

function prefixStepsUnchanged(
  prev: readonly AgentStep[],
  next: readonly AgentStep[],
  splitIdx: number,
): boolean {
  if (prev.length < splitIdx || next.length < splitIdx) return false
  for (let i = 0; i < splitIdx; i++) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

function draftsToGroups(drafts: AgentTaskGroupDraft[], baseIndex: number): AgentTaskGroup[] {
  return drafts.map((draft, offset) => ({
    ...draft,
    index: baseIndex + offset,
    isCurrentTask: false,
  }))
}

/** 仅由关切触发、不带任务回执的折叠行：跑着时短暂露面，说完后隐藏，避免像系统日志一样重复挂在正文上方 */
function isPureWatchFold(fold: ProcessFoldView): boolean {
  if (!fold.desk || fold.deskContinue) return false
  if (fold.receiptEvents?.length) return false
  const relayed = fold.relayedMessages
  if (!relayed?.length) return false
  return relayed.every(m => m.source === 'watch')
}

function shouldInjectPreparingStep(group: AgentTaskGroup, isAgentRunning: boolean): boolean {
  if (!group.isCurrentTask || group.finalResult || !isAgentRunning) return false
  return !group.steps.some(s =>
    s.type === 'thinking' || s.type === 'message' || s.type === 'tool_call' ||
    s.type === 'waiting' || s.type === 'asking' || s.type === 'waiting_password' ||
    s.type === 'error'
  )
}

/** 将单个任务组展开为 VirtualItem[]（纯函数，前缀与尾部共用同一份实现）。 */
export function buildItemsForGroup(
  group: AgentTaskGroup,
  ctx: {
    allSteps: readonly AgentStep[]
    debugMode: boolean
    foldProcessByUser: boolean
    isAgentRunning: boolean
    preparingText: string
    continuingText?: string
    answeredAskStepId?: string | null
    answeredAskAt?: number
    expandedFoldIds: ReadonlySet<string>
  },
): VirtualItem[] {
  const items: VirtualItem[] = []

  if (group.isProactive) {
    if (group.finalResult) {
      items.push({ id: `proactive_${group.id}`, type: 'proactive_message', group, size: 80 })
    }
    return items
  }

  if (!group.isOnboarding && !group.isReceipt && !group.isSystemInjected) {
    items.push({ id: `user_${group.id}`, type: 'user_task', group, size: 60 })
  }

  const foldEnabled = !ctx.debugMode && (group.isReceipt || ctx.foldProcessByUser)
  const emitProcessSteps = (processSteps: AgentStep[], fromAsk = false) => {
    if (processSteps.length === 0) return
    const visibleSteps = processSteps.filter(s => shouldShowToolResultStep(s, ctx.debugMode))
    const segments = foldProcessSteps(visibleSteps, {
      enabled: foldEnabled,
      desk: group.isReceipt,
      running: group.isCurrentTask && ctx.isAgentRunning,
      endedAt: group.endedAt,
      askedAt: fromAsk ? group.askedAt : undefined,
      answeredAskStepId: group.isCurrentTask ? ctx.answeredAskStepId : undefined,
      answeredAskAt: group.isCurrentTask ? ctx.answeredAskAt : undefined,
      continuingText: ctx.continuingText,
    })

    let emittedFirst = false
    let hiddenWatchSources: RelayedMessage[] | undefined
    const toStepItem = (ref: ProcessStepRef<AgentStep>, isFirst: boolean): VirtualItem => {
      const { step, part } = ref
      if (step.type === 'proactive_notice') {
        if (step.systemInjected) {
          return { id: step.id, type: 'goal_notice', step, group, size: 36 }
        }
        return {
          id: step.id,
          type: 'proactive_notice',
          step,
          group,
          size: 80,
          ...(hiddenWatchSources?.length ? { relayedSources: hiddenWatchSources } : {}),
        }
      }
      const size = step.type === 'message'
        ? estimateMessageStepVirtualSize(step)
        : step.type === 'user_supplement' ? 60
        : step.type === 'asking' ? 120 : isFirst ? 46 : 40
      const id = part === 'thinking' ? `${step.id}#thinking` : step.id
      return { id, type: 'step', step, part, group, size, isFirstStep: isFirst }
    }
    const pushStepItem = (ref: ProcessStepRef<AgentStep>) => {
      const isFirst = !emittedFirst && ref.step.type !== 'proactive_notice'
      emittedFirst = true
      items.push(toStepItem(ref, isFirst))
    }

    for (const seg of segments) {
      if (seg.kind === 'open') {
        for (const ref of seg.steps) pushStepItem(ref)
        continue
      }
      // 关切消息处理完成后不再常驻回执头：把头像留给回话气泡自己，来源收进悬停提示里
      if (isPureWatchFold(seg.fold) && !seg.fold.live) {
        hiddenWatchSources = seg.fold.relayedMessages
        continue
      }
      // 关起门处理回执/关切转述的开头那一行就是这一轮的起头：头像提到它左边，下面的回话或提问不再重复画头像
      const isDeskHeader = Boolean(seg.fold.desk && !seg.fold.deskContinue)
      const isFirst = !emittedFirst && (!seg.fold.desk || isDeskHeader)
      if (isFirst) emittedFirst = true
      items.push({
        id: seg.fold.id,
        type: 'folded_turn',
        group,
        fold: seg.fold,
        expanded: ctx.expandedFoldIds.has(seg.fold.id),
        children: seg.steps.map(ref => toStepItem(ref, false)),
        size: 30,
        isFirstStep: isFirst,
      })
    }
  }

  const injectPreparing = shouldInjectPreparingStep(group, ctx.isAgentRunning)
  const makePreparingStep = (): AgentStep => {
    const userTaskStep = ctx.allSteps.find(s => s.id === group.id)
    return {
      id: `__preparing_${group.id}`,
      type: 'thinking',
      content: ctx.preparingText,
      isStreaming: true,
      timestamp: userTaskStep?.timestamp ?? Date.now(),
    }
  }

  emitProcessSteps(group.isReceipt && injectPreparing ? [...group.steps, makePreparingStep()] : group.steps, true)

  if (injectPreparing && !group.isReceipt) {
    const preparingStep = makePreparingStep()
    const hasPriorAgentStep = group.steps.some(s => s.type !== 'user_supplement')
    items.push({
      id: preparingStep.id,
      type: 'step',
      step: preparingStep,
      group,
      size: 46,
      isFirstStep: !hasPriorAgentStep,
    })
  }

  if (group.finalResult) {
    const isFailureFinal = group.finalResult.startsWith('❌') || group.finalResult.startsWith('⚠️')
    if (isFailureFinal) {
      items.push({ id: `final_${group.id}`, type: 'final_result', group, size: 80, isFirstStep: group.steps.length === 0 })
    }
  }

  emitProcessSteps(group.afterEndSteps)

  const hasVisibleReceiptEvent = group.isReceipt && group.steps.some(s => (s.receiptEvents?.length ?? 0) > 0)
  if ((!group.isReceipt || hasVisibleReceiptEvent) && groupNeedsProcessCompleteFooter(group)) {
    const footerIndex = findTaskCompleteFooterIndex(items, group.id, hasVisibleReceiptEvent)
    if (footerIndex >= 0) {
      const item = items[footerIndex]
      item.showTaskCompleteFooter = true
      item.size += 28
    }
  }

  return items
}

function sameExpandedSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

/**
 * 单面板（AiPanel）专用的增量计算缓存。
 * 每次 steps 更新时，若历史前缀步骤未变，则只重算最后一个安全切分点之后的任务组与虚拟列表项。
 */
export class IncrementalAgentListCache {
  private cachedSplitIdx = -1
  private cachedPrefixSteps: readonly AgentStep[] = []
  private cachedPrefixGroups: AgentTaskGroup[] = []
  private cachedPrefixOrphaned = 0
  private prefixVersion = 0

  private cachedItemsPrefixVersion = -1
  private cachedItemsDebugMode = false
  private cachedItemsFoldProcessByUser = false
  private cachedItemsExpandedFolds: Set<string> = new Set()
  private cachedItemsGroups: AgentTaskGroup[] = []
  private cachedPrefixItems: VirtualItem[] = []

  reset(): void {
    this.cachedSplitIdx = -1
    this.cachedPrefixSteps = []
    this.cachedPrefixGroups = []
    this.cachedPrefixOrphaned = 0
    this.prefixVersion++
    this.cachedItemsPrefixVersion = -1
    this.cachedItemsGroups = []
    this.cachedPrefixItems = []
  }

  computeTaskGroups(allSteps: readonly AgentStep[]): IncrementalTaskGroupsResult {
    const splitIdx = findSafeGroupSplitIndex(allSteps)

    if (splitIdx <= 0) {
      if (this.cachedSplitIdx > 0) this.reset()
      const { groups: drafts, orphanedStepCount } = groupAgentSteps(allSteps)
      const groups = draftsToGroups(drafts, 0)
      if (groups.length > 0 && !groups[groups.length - 1].finalResult) {
        groups[groups.length - 1].isCurrentTask = true
      }
      return { groups, orphanedStepCount, prefixGroupCount: 0, prefixVersion: this.prefixVersion }
    }

    const hitPrefix =
      splitIdx === this.cachedSplitIdx
      && prefixStepsUnchanged(this.cachedPrefixSteps, allSteps, splitIdx)

    if (!hitPrefix) {
      // 如果只是向前推进了切分点（开启了新一轮巡检），且旧前缀部分仍完全一致，则只需把旧切分点到新切分点之间的那一段追加进前缀缓存
      const canAdvance =
        this.cachedSplitIdx > 0
        && splitIdx > this.cachedSplitIdx
        && prefixStepsUnchanged(this.cachedPrefixSteps, allSteps, this.cachedSplitIdx)

      if (canAdvance) {
        const delta = groupAgentSteps(allSteps.slice(this.cachedSplitIdx, splitIdx))
        const deltaGroups = draftsToGroups(delta.groups, this.cachedPrefixGroups.length)
        this.cachedPrefixGroups = [...this.cachedPrefixGroups, ...deltaGroups]
        this.cachedPrefixOrphaned += delta.orphanedStepCount
      } else {
        const fullPrefix = groupAgentSteps(allSteps.slice(0, splitIdx))
        this.cachedPrefixGroups = draftsToGroups(fullPrefix.groups, 0)
        this.cachedPrefixOrphaned = fullPrefix.orphanedStepCount
      }
      this.cachedSplitIdx = splitIdx
      this.cachedPrefixSteps = allSteps.slice(0, splitIdx)
      this.prefixVersion++
    }

    const tail = groupAgentSteps(allSteps.slice(splitIdx))
    const tailGroups = draftsToGroups(tail.groups, this.cachedPrefixGroups.length)
    if (tailGroups.length > 0 && !tailGroups[tailGroups.length - 1].finalResult) {
      tailGroups[tailGroups.length - 1].isCurrentTask = true
    }

    return {
      groups: [...this.cachedPrefixGroups, ...tailGroups],
      orphanedStepCount: this.cachedPrefixOrphaned + tail.orphanedStepCount,
      prefixGroupCount: this.cachedPrefixGroups.length,
      prefixVersion: this.prefixVersion,
    }
  }

  computeVirtualItems(opts: BuildVirtualItemsOptions): VirtualItem[] {
    const {
      allSteps,
      groupsResult,
      debugMode,
      foldProcessByUser,
      isAgentRunning,
      preparingText,
      continuingText,
      answeredAskStepId,
      answeredAskAt,
      expandedFoldIds,
      pendingConfirm,
      pendingSecureInput,
      isCompanion,
    } = opts
    const { groups, prefixGroupCount, prefixVersion } = groupsResult

    const optionsMatch =
      this.cachedItemsDebugMode === debugMode
      && this.cachedItemsFoldProcessByUser === foldProcessByUser
      && sameExpandedSet(this.cachedItemsExpandedFolds, expandedFoldIds)

    const prefixCacheHit =
      prefixGroupCount > 0
      && this.cachedItemsPrefixVersion === prefixVersion
      && optionsMatch

    let prefixItems: VirtualItem[]
    if (prefixGroupCount === 0) {
      prefixItems = []
    } else if (prefixCacheHit) {
      prefixItems = this.cachedPrefixItems
    } else {
      const prevCount = this.cachedItemsGroups.length
      let canAdvanceItems = optionsMatch && prevCount > 0 && prefixGroupCount > prevCount
      if (canAdvanceItems) {
        for (let i = 0; i < prevCount; i++) {
          if (groups[i] !== this.cachedItemsGroups[i]) {
            canAdvanceItems = false
            break
          }
        }
      }

      const prefixCtx = {
        allSteps,
        debugMode,
        foldProcessByUser,
        isAgentRunning: false,
        preparingText,
        expandedFoldIds,
      }

      if (canAdvanceItems) {
        prefixItems = this.cachedPrefixItems.slice()
        for (let i = prevCount; i < prefixGroupCount; i++) {
          prefixItems.push(...buildItemsForGroup(groups[i], prefixCtx))
        }
      } else {
        prefixItems = []
        for (let i = 0; i < prefixGroupCount; i++) {
          prefixItems.push(...buildItemsForGroup(groups[i], prefixCtx))
        }
      }

      this.cachedPrefixItems = prefixItems
      this.cachedItemsGroups = groups.slice(0, prefixGroupCount)
      this.cachedItemsPrefixVersion = prefixVersion
      this.cachedItemsDebugMode = debugMode
      this.cachedItemsFoldProcessByUser = foldProcessByUser
      this.cachedItemsExpandedFolds = new Set(expandedFoldIds)
    }

    const items: VirtualItem[] = prefixItems.length > 0 ? prefixItems.slice() : []
    const tailCtx = {
      allSteps,
      debugMode,
      foldProcessByUser,
      isAgentRunning,
      preparingText,
      continuingText,
      answeredAskStepId,
      answeredAskAt,
      expandedFoldIds,
    }
    for (let i = prefixGroupCount; i < groups.length; i++) {
      items.push(...buildItemsForGroup(groups[i], tailCtx))
    }

    if (pendingConfirm) {
      items.push({ id: '__confirm__', type: 'confirm', size: 280 })
    }

    if (pendingSecureInput) {
      items.push({ id: '__secure_input__', type: 'waiting_input', size: 220 })
    }

    if (!isCompanion) return items
    return withChatTimeMarkers(items, allSteps) as VirtualItem[]
  }
}
