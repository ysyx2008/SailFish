/**
 * Web 回合进展看门狗（纯判定逻辑，不含定时器与副作用）
 *
 * 小修堵住了「单个工具不 settle」之后，回合层仍缺最后一道防线：
 * 只要再出现一条不 settle 的路径，回合就会无限期挂着、页面一直显示
 * 生成中（见 Web 回合挂死定位报告中修方案）。本模块维护回合的进展
 * 信号并给出判定，WebChatService 负责按判定执行（先提醒、再收尾）。
 *
 * 三层信号：
 * 1. 静默：最后一次进展（任意步骤事件）距今超过阈值 → 判挂死。
 *    阈值默认 15 分钟，必须大于单工具执行上限（600 秒赛跑）——工具
 *    在飞时另有宽限：工具自己的赛跑到点必产出结果事件，宽限只防
 *    「阈值被配得比工具上限还小」时误杀合法长工具。
 * 2. 等用户不算挂死：工具确认待决、ask_user 等待回复期间，回合是
 *    在等人，不是在挂——冻结静默计时。
 * 3. 假进展（借鉴 OpenHands StuckDetector）：回合一直在动也可能是
 *    原地打转——同一工具、相同参数、相同结果（或相同报错）连续
 *    重复，达到提醒阈值先给模型注入一条纠正提示，再犯到收尾阈值
 *    才判挂死。各模式阈值分开给：报错重复的信号更强，阈值更低。
 *
 * 静默层不做「先提醒」：回合卡在永不 settle 的等待里时，注入的
 * 消息根本到不了模型（只能在回合边界被消费），提醒没有意义，
 * 直接收尾。假进展层模型还在正常运转，提醒能被消费，故先提醒。
 */

import { isAskingSettled } from '@shared/types/agent'
import { TOOL_EXECUTION_TIMEOUT_MS } from './agent/tool-timeout'

/** 静默判挂死的默认阈值：15 分钟（大于单工具 600 秒上限 + 一轮模型往返） */
export const DEFAULT_WEB_TURN_WATCHDOG_TIMEOUT_MS = 900_000

/** 配置里允许的最小阈值：再小会把正常的慢回合误判 */
export const MIN_WEB_TURN_WATCHDOG_TIMEOUT_MS = 60_000

/**
 * 工具在飞宽限：工具开始后 TOOL_EXECUTION_TIMEOUT_MS 内必有结果事件
 * （赛跑保证），再留 60 秒给结果事件与后续步骤落地。
 */
export const TOOL_IN_FLIGHT_GRACE_MS = 60_000

/** 假进展·同动作同结果：连续 4 次先提醒，6 次收尾 */
export const STUCK_REPEAT_NUDGE_THRESHOLD = 4
export const STUCK_REPEAT_WRAPUP_THRESHOLD = 6

/** 假进展·同动作同报错：连续 3 次先提醒，5 次收尾（报错重复信号更强） */
export const STUCK_ERROR_NUDGE_THRESHOLD = 3
export const STUCK_ERROR_WRAPUP_THRESHOLD = 5

export type TurnStallReason = 'silence' | 'stuck_repeat' | 'stuck_error'

export type WatchdogVerdict =
  | { action: 'none' }
  | { action: 'nudge'; reason: TurnStallReason; toolName: string }
  | { action: 'wrapup'; reason: TurnStallReason }

const NONE: WatchdogVerdict = { action: 'none' }

/** 稳定序列化（键排序）后做 djb2 哈希：参数/结果指纹只比同异，不存原文 */
function fingerprint(value: unknown): string {
  let text: string
  try {
    text = stableStringify(value) ?? ''
  } catch {
    text = String(value ?? '')
  }
  let hash = 5381
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`
}

function stableStringify(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item) ?? 'null').join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const parts = keys.map(k => `${JSON.stringify(k)}:${stableStringify(record[k]) ?? 'null'}`)
  return `{${parts.join(',')}}`
}

interface ToolRun {
  /** 动作+结果的合并指纹 */
  key: string
  isError: boolean
  /** 连续重复次数 */
  count: number
}

export class TurnProgressWatchdog {
  private active = false
  private _lastProgressAt = 0
  /** 在飞工具：stepId → { 开始时间, 合法等待窗口 }。结果事件到达即移除 */
  private inFlightTools = new Map<string, { startedAt: number; legitWindowMs: number }>()
  /** 已计过账的工具步 id（同一步的后续更新不重复计数） */
  private countedToolSteps = new Set<string>()
  /** 尚未答复的 asking 步 id 集合 */
  private pendingAsking = new Set<string>()
  private confirmPending = false
  /** 假进展：当前连续重复段 */
  private toolRun: ToolRun | null = null
  /** 已对哪个指纹发过提醒（同一段重复只提醒一次） */
  private nudgedKey: string | null = null

  get lastProgressAt(): number {
    return this._lastProgressAt
  }

  /** 是否在等用户（确认待决或 ask_user 未答） */
  get awaitingUser(): boolean {
    return this.confirmPending || this.pendingAsking.size > 0
  }

  startTurn(now: number): void {
    this.active = true
    this._lastProgressAt = now
    this.inFlightTools.clear()
    this.countedToolSteps.clear()
    this.pendingAsking.clear()
    this.confirmPending = false
    this.toolRun = null
    this.nudgedKey = null
  }

  endTurn(): void {
    this.active = false
    this.inFlightTools.clear()
    this.countedToolSteps.clear()
    this.pendingAsking.clear()
    this.confirmPending = false
    this.toolRun = null
    this.nudgedKey = null
  }

  noteProgress(now: number): void {
    if (!this.active) return
    this._lastProgressAt = now
  }

  /** 工具确认待决状态变化（确认在等用户，不算静默） */
  setConfirmPending(pending: boolean, now: number): void {
    this.confirmPending = pending
    if (!pending) this.noteProgress(now)
  }

  /**
   * 喂一个步骤事件：刷新进展时间、维护在飞工具与等用户状态，
   * 工具步落终态时做假进展计数并返回判定（提醒/收尾）。
   */
  observeStep(step: any, now: number, toolTimeoutMs?: number): WatchdogVerdict {
    if (!this.active || !step) return NONE
    this._lastProgressAt = now

    if (step.type === 'asking' && step.id) {
      if (isAskingSettled(step.askingStatus)) {
        this.pendingAsking.delete(step.id)
      } else {
        this.pendingAsking.add(step.id)
      }
      return NONE
    }

    if (step.type !== 'tool_call' || !step.id) return NONE

    const finished = !step.isStreaming && (step.toolResult != null || step.success !== undefined)
    if (!finished) {
      if (!this.inFlightTools.has(step.id) && !this.countedToolSteps.has(step.id)) {
        const baseTimeout =
          typeof toolTimeoutMs === 'number' && Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0
            ? toolTimeoutMs
            : TOOL_EXECUTION_TIMEOUT_MS
        this.inFlightTools.set(step.id, {
          startedAt: now,
          legitWindowMs: baseTimeout + TOOL_IN_FLIGHT_GRACE_MS
        })
      }
      return NONE
    }

    this.inFlightTools.delete(step.id)
    if (this.countedToolSteps.has(step.id)) return NONE
    this.countedToolSteps.add(step.id)
    return this.accountToolFinish(step)
  }

  /** 假进展计数：同动作同结果（或同报错）连续重复 */
  private accountToolFinish(step: any): WatchdogVerdict {
    const isError = step.success === false || !!step.error
    const actionPart = `${step.toolName ?? ''}|${fingerprint(step.toolArgs ?? {})}`
    const outcomePart = fingerprint(step.error ?? step.toolResult ?? step.content ?? '')
    const key = `${actionPart}|${outcomePart}`

    if (this.toolRun && this.toolRun.key === key) {
      this.toolRun.count++
    } else {
      this.toolRun = { key, isError, count: 1 }
      this.nudgedKey = null
    }

    const nudgeAt = isError ? STUCK_ERROR_NUDGE_THRESHOLD : STUCK_REPEAT_NUDGE_THRESHOLD
    const wrapupAt = isError ? STUCK_ERROR_WRAPUP_THRESHOLD : STUCK_REPEAT_WRAPUP_THRESHOLD
    const reason: TurnStallReason = isError ? 'stuck_error' : 'stuck_repeat'

    if (this.toolRun.count >= wrapupAt) {
      return { action: 'wrapup', reason }
    }
    if (this.toolRun.count >= nudgeAt && this.nudgedKey !== key) {
      this.nudgedKey = key
      return { action: 'nudge', reason, toolName: step.toolName ?? '' }
    }
    return NONE
  }

  /**
   * 静默判定（由回合服务的定时器周期调用）：
   * 等用户期间冻结计时；在飞工具在其赛跑上限+宽限内不判挂死。
   */
  checkSilence(now: number, timeoutMs: number): WatchdogVerdict {
    if (!this.active) return NONE
    if (this.awaitingUser) {
      // 在等人：这段时间不计入静默，时钟随检查点一起往前推
      this._lastProgressAt = now
      return NONE
    }

    // 在飞工具超过「赛跑上限+宽限」还没结果事件，说明结果事件本身丢了，
    // 不再受宽限保护——清掉，回到纯静默判定
    for (const [id, info] of this.inFlightTools) {
      if (now - info.startedAt > info.legitWindowMs) this.inFlightTools.delete(id)
    }

    if (now - this._lastProgressAt <= timeoutMs) return NONE

    if (this.inFlightTools.size > 0) {
      // 阈值被配得比工具上限还小时的防误杀：工具还在合法窗口内，先不判
      let deadline = 0
      for (const info of this.inFlightTools.values()) {
        deadline = Math.max(deadline, info.startedAt + info.legitWindowMs)
      }
      if (now <= deadline) return NONE
    }

    return { action: 'wrapup', reason: 'silence' }
  }
}
