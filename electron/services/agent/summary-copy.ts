/**
 * 送压副本瘦身：只动「发去写交接小结的那一份副本」，会话真实历史一个字不改。
 *
 * 巡检型长会话里，待归档段的体积绝大部分是工具输出原文，而小结真正需要的是
 * 结论与异常行。组装摘要请求时把待归档段内的长工具输出换成「工具名/命令要点
 * + 原始长度 + 首尾摘录」，活动段（压后仍保留的消息）逐字不动。完整原文会随
 * 本次压缩归档，摘要漏掉的细节可凭归档 recall 取回。
 *
 * 代价：副本与原对话前缀不一致，这一次摘要调用吃不到 provider 前缀缓存；
 * 走网关聚合时缓存本就常不命中，输入量降 70%+ 的收益远大于缓存损失。
 * 依据：上下文压缩慢诊断与优化方案 B2。
 */
import type { AiMessage } from '../ai.service'

/** 工具输出超过这个字符数才瘦身；短输出原样保留，不为省几十字丢信息。 */
export const SUMMARY_SLIM_MIN_CHARS = 1000
/** 瘦身后摘录的总字符预算（首 + 尾各半）。 */
export const SUMMARY_SLIM_EXCERPT_CHARS = 400
/** 命令要点（工具参数里最能说明「干了什么」的字段值）最多留这么多字。 */
const SUMMARY_SLIM_HINT_CHARS = 80

/** 从工具参数里挑「命令要点」的字段名，按优先级排。 */
const HINT_KEYS = ['command', 'cmd', 'filePath', 'file_path', 'path', 'pattern', 'query', 'url']

export interface ToolCallInfo {
  name: string
  hint?: string
}

/** 在整段对话里按 tool_call_id 反查工具名与命令要点（结果消息本身不带工具名）。 */
export function collectToolCallInfos(conversation: AiMessage[]): Map<string, ToolCallInfo> {
  const infos = new Map<string, ToolCallInfo>()
  for (const msg of conversation) {
    if (msg.role !== 'assistant' || !msg.tool_calls) continue
    for (const call of msg.tool_calls) {
      if (!call?.id || !call.function?.name) continue
      infos.set(call.id, { name: call.function.name, hint: extractHint(call.function.arguments) })
    }
  }
  return infos
}

function extractHint(rawArguments: string | undefined): string | undefined {
  if (!rawArguments) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  for (const key of HINT_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) {
      const flat = value.replace(/\s+/g, ' ').trim()
      return flat.length > SUMMARY_SLIM_HINT_CHARS
        ? `${flat.slice(0, SUMMARY_SLIM_HINT_CHARS)}…`
        : flat
    }
  }
  return undefined
}

/** 瘦身指针的口径：summary = 送压副本（B2）；aging = 日常请求的提前老化（S5）。 */
export type SlimPointerVariant = 'summary' | 'aging'

/**
 * 一条长工具输出的瘦身文本：指针行（工具名/命令要点/原始字数）+ 首尾摘录。
 * 报错类输出的要紧信息通常在首（失败原因）尾（最终报错行），首尾各半正好都留住。
 * 指针行只陈述事实（原文在哪、留了多少），不替模型决定接下来怎么做。
 */
export function slimToolOutputText(output: string, info?: ToolCallInfo, variant: SlimPointerVariant = 'summary'): string {
  const total = output.length.toLocaleString()
  const label = info?.name
    ? info.hint
      ? `${info.name}（${info.hint}）`
      : info.name
    : '工具'
  const half = Math.floor(SUMMARY_SLIM_EXCERPT_CHARS / 2)
  const head = output.slice(0, half)
  const tail = output.slice(output.length - half)
  const omitted = (output.length - head.length - tail.length).toLocaleString()
  const pointer =
    variant === 'aging'
      ? `[${label}的输出已提前老化：原文共 ${total} 字，此处只留首尾摘录；完整原文仍保存在本会话记录中]`
      : `[${label}的输出已为写小结瘦身：原文共 ${total} 字，此处只留首尾摘录；完整原文会随本次压缩归档，可用 recall 取回]`
  return [
    pointer,
    head,
    `……（中间省略 ${omitted} 字）……`,
    tail
  ].join('\n')
}

/**
 * 返回送去写小结的副本：[fromIndex, toIndex) 内的长工具输出被瘦身，其余消息
 * （含范围外的全部消息与范围内的非工具消息）保持原引用、逐字不动。
 * 没有任何一条需要瘦身时返回原数组本身。
 *
 * 范围内的消息若带图片（如工具读图注入的占位消息），副本里去掉图片数据并在
 * 正文后标注张数——base64 对写小结没有用，留着纯占输入。
 */
export function slimConversationForSummary(
  conversation: AiMessage[],
  range: { fromIndex: number; toIndex: number }
): AiMessage[] {
  const from = Math.max(0, Math.min(range.fromIndex, conversation.length))
  const to = Math.max(from, Math.min(range.toIndex, conversation.length))
  if (from >= to) return conversation

  const infos = collectToolCallInfos(conversation)
  let changed = false
  const copy = conversation.map((msg, i) => {
    if (i < from || i >= to) return msg
    let next = msg
    if (next.role === 'tool' && typeof next.content === 'string' && next.content.length > SUMMARY_SLIM_MIN_CHARS) {
      next = {
        ...next,
        content: slimToolOutputText(next.content, next.tool_call_id ? infos.get(next.tool_call_id) : undefined)
      }
      changed = true
    }
    if (next.images && next.images.length > 0) {
      next = {
        ...next,
        content: `${next.content}\n[含 ${next.images.length} 张图片，已在小结副本中略去]`,
        images: undefined
      }
      changed = true
    }
    return next
  })
  return changed ? copy : conversation
}
