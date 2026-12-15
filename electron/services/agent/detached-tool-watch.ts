/**
 * 通用后台工具监视器（DetachedToolWatch）
 *
 * 当任意工具在执行期间因用户插话而让出对话权时，外层把仍在运行的工具 Promise
 * 包装成本监视器并登记到 BackgroundWatchList：
 * - 仍在跑时：这一轮回复完用户后不会丢掉结果（继续 hold / 检查点汇报）
 * - 跑完或出错时：通过 deliverBackgroundNotice 自动把结果送回对话
 * - 用户按「停止」时：触发该次工具专属的 AbortController，并留下交代给下一轮
 * - 对话销毁时（release）：不再送回执，也不强杀底层操作
 */

import type { BackgroundWatch } from './background-watch'
import type { ToolResult } from './types'
import { t } from './i18n'

const DETACHED_NOTICE_MAX_CHARS = 4000

function formatElapsed(startedAt: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m${rem}s` : `${min}m`
}

function truncateText(text: string, maxChars: number = DETACHED_NOTICE_MAX_CHARS): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  const omitted = trimmed.length - maxChars
  return `${trimmed.slice(0, maxChars)}\n…(已截断 ${omitted} 字符)`
}

export interface DetachedToolWatchOptions {
  toolCallId: string
  toolName: string
  promise: Promise<{ result: ToolResult; toolArgs: Record<string, unknown> }>
  abortController: AbortController
  deliverNotice: (text: string) => void
  startedAt?: number
}

export class DetachedToolWatch implements BackgroundWatch {
  readonly key: string
  private readonly toolName: string
  private readonly abortController: AbortController
  private readonly deliverNotice: (text: string) => void
  private readonly startedAt: number
  private settled = false
  private stopped = false
  private released = false

  constructor(options: DetachedToolWatchOptions) {
    this.key = `detached-tool-${options.toolCallId}`
    this.toolName = options.toolName
    this.abortController = options.abortController
    this.deliverNotice = options.deliverNotice
    this.startedAt = options.startedAt ?? Date.now()

    options.promise.then(
      ({ result }) => {
        this.settled = true
        if (this.stopped || this.released) return
        const body = this.formatCompletedNotice(result)
        if (body) this.deliverNotice(body)
      },
      (err) => {
        this.settled = true
        if (this.stopped || this.released) return
        const msg = err instanceof Error ? err.message : String(err)
        const header = t('agent.detached_tool_failed', { name: this.toolName })
        this.deliverNotice(`${header}\n${truncateText(msg)}`)
      }
    )
  }

  isPending(): boolean {
    return !this.settled && !this.stopped && !this.released
  }

  holdStarted(): void {
    // 复用外层 hold 状态，不重复插入占位步骤
  }

  holdEnded(_checkpoint: boolean): void {
    // no-op
  }

  checkpoint(): string | undefined {
    if (!this.isPending()) return undefined
    return t('agent.detached_tool_checkpoint', {
      name: this.toolName,
      elapsed: formatElapsed(this.startedAt),
    })
  }

  release(): void {
    this.released = true
  }

  stop(): (() => string) | undefined {
    if (!this.isPending()) return undefined
    this.stopped = true
    this.abortController.abort()
    const elapsed = formatElapsed(this.startedAt)
    const name = this.toolName
    return () => t('agent.detached_tool_stopped', { name, elapsed })
  }

  private formatCompletedNotice(result: ToolResult): string {
    // 若底层工具自身返回 isRunning=true，说明它已自行转后台并登记独立监视器，不再发出误导性的「已完成」回执
    if (result.isRunning) return ''
    if (result.success) {
      const header = t('agent.detached_tool_finished', { name: this.toolName })
      const output = truncateText(result.output || '')
      return output ? `${header}\n${output}` : header
    }
    const header = t('agent.detached_tool_failed', { name: this.toolName })
    const detail = [result.output, result.error].filter(Boolean).join('\n')
    const truncated = truncateText(detail)
    return truncated ? `${header}\n${truncated}` : header
  }
}
