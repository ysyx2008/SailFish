/**
 * 工具执行超时赛跑
 *
 * 工具执行层此前没有统一超时：单个工具的 Promise 不 settle，回合就永不
 * 结束，「中止」也打不断（见 Web 回合挂死定位报告卡点 1、2）。
 * 本模块给每次工具执行包一层赛跑：等待超过上限、或回合中止信号触发，
 * 就先产出结果让回合收尾。
 *
 * 语义必须说清：超时只代表「不再等待」，不代表工具已被取消——底层工具
 * 可能仍在后台运行，其迟到结果一律丢弃，不写回已收尾的回合。超时结果
 * 按此定性告知模型：结果未知，重试同一操作前先核查当前状态。
 */

import type { ToolResult } from './types'
import { createLogger } from '../../utils/logger'
import { t } from './i18n'

const log = createLogger('ToolTimeout')

/**
 * 单次工具执行的等待上限（毫秒），默认 10 分钟（定位报告小修建议值）。
 * 合法的超长工具（大文件传输等）如需放宽，在调用点传 timeoutMs 覆盖。
 */
export const TOOL_EXECUTION_TIMEOUT_MS = 600_000

/**
 * 工具在 `_meta.executionTimeoutMs` 里声明放宽时的硬上限：4 小时。
 * 声明值（固定数或按参数估算的函数）在 tool-metadata 的解析处统一截断到此值，
 * 任何工具都不能把单次执行的等待上限抬过它。
 */
export const MAX_TOOL_EXECUTION_TIMEOUT_MS = 4 * 60 * 60 * 1000

/**
 * 用户插话触发外层转后台前的宽限期（毫秒）。
 * 自带精细等待逻辑的工具（监听同一 userSpeechSignal）可在微任务/几毫秒内自行收口，
 * 保留中间进度与既有 BackgroundWatch；宽限期满仍未返回的工具由外层统一接管转后台。
 */
export const TOOL_USER_INTERRUPT_GRACE_MS = 50

export type ToolExecutionRace<T> =
  | { status: 'completed'; value: T }
  | { status: 'timeout' }
  | { status: 'aborted' }
  | { status: 'user_interrupted' }

export interface ToolExecutionRaceOptions {
  /** 等待上限（毫秒），默认 TOOL_EXECUTION_TIMEOUT_MS */
  timeoutMs?: number
  /** 任一信号触发即按中止收口（与超时同等对待：停止等待，产出结果） */
  signals?: Array<AbortSignal | undefined>
  /** 用户亲口插话信号：触发后给短暂宽限，若工具未自行收口则返回 user_interrupted */
  userSpeechSignal?: AbortSignal
  /** 工具侧已感知用户插话并自行收口的确认信号：触发后取消宽限定时器，不走外层转后台 */
  userSpeechAckSignal?: AbortSignal
  /** 用户插话后的宽限期（毫秒），默认 TOOL_USER_INTERRUPT_GRACE_MS */
  userSpeechGraceMs?: number
  /** 日志用的工具名 */
  toolName?: string
}

/**
 * 让工具执行 Promise 与「超时 + 中止信号 + 用户插话信号」赛跑。
 *
 * - 工具先完成 → { status: 'completed', value }
 * - 超时先到 → { status: 'timeout' }；工具 Promise 仍在后台跑，
 *   其迟到 resolve 被忽略、迟到 reject 已挂处理函数，不会变成未处理异常
 * - 中止信号先到（或调用时已中止）→ { status: 'aborted' }
 * - 用户插话信号触发且工具未声明自收口、宽限期满仍未完成 → { status: 'user_interrupted' }；
 *   工具本身不被取消，交由调用方包装为后台监视器继续等待并在完成后送回执
 * - 工具先 reject → 本函数随之 reject，沿用调用方既有异常路径
 */
export function raceToolExecution<T>(
  promise: Promise<T>,
  options: ToolExecutionRaceOptions = {}
): Promise<ToolExecutionRace<T>> {
  const timeoutMs = options.timeoutMs ?? TOOL_EXECUTION_TIMEOUT_MS
  const signals = (options.signals ?? []).filter(
    (s): s is AbortSignal => !!s
  )
  const userSpeechSignal = options.userSpeechSignal
  const userSpeechAckSignal = options.userSpeechAckSignal
  const userSpeechGraceMs = Math.max(0, options.userSpeechGraceMs ?? TOOL_USER_INTERRUPT_GRACE_MS)

  return new Promise<ToolExecutionRace<T>>((resolve, reject) => {
    let settled = false
    let graceTimer: NodeJS.Timeout | undefined

    const onAbort = () => finish({ status: 'aborted' })

    const onUserSpeechAck = () => {
      if (graceTimer) {
        clearTimeout(graceTimer)
        graceTimer = undefined
      }
      userSpeechSignal?.removeEventListener('abort', onUserSpeech)
    }

    const onUserSpeech = () => {
      if (settled || graceTimer || userSpeechAckSignal?.aborted) return
      if (userSpeechGraceMs === 0) {
        finish({ status: 'user_interrupted' })
        return
      }
      graceTimer = setTimeout(() => {
        if (userSpeechAckSignal?.aborted) return
        finish({ status: 'user_interrupted' })
      }, userSpeechGraceMs)
      if (typeof graceTimer.unref === 'function') {
        graceTimer.unref()
      }
    }

    const timer = setTimeout(() => {
      log.warn(
        `Tool execution timed out after ${timeoutMs}ms (tool=${options.toolName ?? 'unknown'}); ` +
        'stopping the wait — the tool itself was not confirmed stopped'
      )
      finish({ status: 'timeout' })
    }, timeoutMs)
    // 主进程里不让这颗定时器单独吊住进程退出
    if (typeof (timer as NodeJS.Timeout).unref === 'function') {
      ;(timer as NodeJS.Timeout).unref()
    }

    const cleanup = () => {
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      for (const s of signals) s.removeEventListener('abort', onAbort)
      userSpeechSignal?.removeEventListener('abort', onUserSpeech)
      userSpeechAckSignal?.removeEventListener('abort', onUserSpeechAck)
    }

    function finish(outcome: ToolExecutionRace<T>): void {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }

    // 必须先挂 promise.then，确保即使下方 signals.some(aborted) 立刻早退，
    // 工具 Promise 后续 reject 也不会变成未处理异常（unhandledRejection）。
    promise.then(
      value => finish({ status: 'completed', value }),
      err => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
    )

    if (signals.some(s => s.aborted)) {
      finish({ status: 'aborted' })
      return
    }
    for (const s of signals) s.addEventListener('abort', onAbort, { once: true })

    if (userSpeechAckSignal && !userSpeechAckSignal.aborted) {
      userSpeechAckSignal.addEventListener('abort', onUserSpeechAck, { once: true })
    }

    if (userSpeechSignal && !userSpeechAckSignal?.aborted) {
      if (userSpeechSignal.aborted) {
        onUserSpeech()
      } else {
        userSpeechSignal.addEventListener('abort', onUserSpeech, { once: true })
      }
    }
  })
}

/**
 * 工具超时时产出给模型的结果。按「结果未知」定性：只陈述事实——
 * 等待已停止、工具未确认停止、最终结果未知；重试前先核查状态。
 */
export function buildToolTimeoutResult(
  toolName: string,
  timeoutMs: number = TOOL_EXECUTION_TIMEOUT_MS
): ToolResult {
  return {
    success: false,
    output: '',
    error: t('error.tool_execution_timeout', {
      name: toolName,
      seconds: Math.round(timeoutMs / 1000)
    })
  }
}
