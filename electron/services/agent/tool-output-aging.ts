/**
 * 工具输出提前老化（S5）：只动「每一轮发给模型的那一份副本」，会话真实历史
 * （run.messages 与落盘记录）一个字不改。
 *
 * 巡检型长会话的体积绝大部分是早期工具输出原文：单条有写入上限，但几十上百条
 * 累积起来，每轮请求都原样重发，直到窗口快满才靠压缩一次性处理。老化在每轮
 * 组装请求时先行一步：最近若干轮的工具输出保持完整（模型正在用的细节都在这），
 * 更早的大块工具输出换成与 B2 同口径的「指针 + 首尾摘录」（复用 summary-copy 的
 * 瘦身函数）。原文仍在会话记录里，之后真触发压缩时照常归档、可用 recall 取回。
 *
 * 代价与 B2 相同：被老化的前缀与上一轮不一致，这部分吃不到 provider 前缀缓存；
 * 走网关聚合时缓存本就常不命中，输入量下降的收益为正。
 * 依据：《长会话卡顿诊断》S5、《上下文压缩慢诊断与优化方案》C3。
 */
import type { AiMessage } from '../ai.service'
import { collectToolCallInfos, slimToolOutputText, SUMMARY_SLIM_MIN_CHARS } from './summary-copy'

/** 最近多少轮（带工具调用的 assistant 轮次）的工具输出保持完整，不老化。 */
export const TOOL_OUTPUT_AGING_KEEP_TURNS = 3
/** 工具输出超过这个字符数才老化；与 B2 送压瘦身共用同一阈值。 */
export const TOOL_OUTPUT_AGING_MIN_CHARS = SUMMARY_SLIM_MIN_CHARS

export interface ToolOutputAgingResult {
  /** 发给模型的副本；没有任何一条被老化时就是原数组本身。 */
  messages: AiMessage[]
  /** 本轮被老化的工具输出条数。 */
  agedCount: number
  /** 老化前全部工具输出的总字符数。 */
  beforeChars: number
  /** 老化后全部工具输出的总字符数。 */
  afterChars: number
}

/**
 * 返回本轮请求的副本：最近 keepTurns 个工具轮次的输出逐字不动，更早的工具输出
 * 若超过 minChars 就换成指针 + 首尾摘录。
 *
 * 只替换 tool 消息的 content 文本，tool_call_id 与 assistant 的 tool_calls 都不动，
 * 调用/结果配对关系保持完整。系统、用户、助手文本消息一律不碰。原数组与原消息
 * 对象不被修改；无可老化时返回原数组本身。
 */
export function ageToolOutputsForRequest(
  messages: AiMessage[],
  opts?: { keepTurns?: number; minChars?: number }
): ToolOutputAgingResult {
  const keepTurns = Math.max(0, opts?.keepTurns ?? TOOL_OUTPUT_AGING_KEEP_TURNS)
  const minChars = opts?.minChars ?? TOOL_OUTPUT_AGING_MIN_CHARS

  // 工具轮次 = 带 tool_calls 的 assistant 消息。保护区从倒数第 keepTurns 个工具
  // 轮次的 assistant 消息起算：它及其之后的所有工具输出都不老化。
  const toolTurnIndexes: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      toolTurnIndexes.push(i)
    }
  }

  let beforeChars = 0
  for (const msg of messages) {
    if (msg.role === 'tool' && typeof msg.content === 'string') beforeChars += msg.content.length
  }
  const unchanged: ToolOutputAgingResult = { messages, agedCount: 0, beforeChars, afterChars: beforeChars }
  if (toolTurnIndexes.length <= keepTurns) return unchanged
  const cutoff = toolTurnIndexes[toolTurnIndexes.length - keepTurns]

  const infos = collectToolCallInfos(messages)
  let agedCount = 0
  let afterChars = beforeChars
  const copy = messages.map((msg, i) => {
    if (i >= cutoff || msg.role !== 'tool' || typeof msg.content !== 'string') return msg
    if (msg.content.length <= minChars) return msg
    const slimmed = slimToolOutputText(
      msg.content,
      msg.tool_call_id ? infos.get(msg.tool_call_id) : undefined,
      'aging'
    )
    agedCount++
    afterChars -= msg.content.length - slimmed.length
    return { ...msg, content: slimmed }
  })
  if (agedCount === 0) return unchanged
  return { messages: copy, agedCount, beforeChars, afterChars }
}
