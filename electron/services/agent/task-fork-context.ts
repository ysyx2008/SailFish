/**
 * 按任务挑上级对话：默认分派时，每个成员只带与自己任务相关的轮次。
 *
 * 包的构成（规则判定，不调模型，选择本身不烧 token）：
 * - 第一轮：通常是这场对话的总交代（目标与全局约束）；
 * - 最近一轮：离当下最近的上下文；
 * - 命中轮次：任务文本里抽出的实体（IP、路径、主机名、标识符、版本号、
 *   引号内专名、中文短语）在某轮出现过，那一轮就带上。
 * 任务文本抽不出实体时退化为第一轮 + 最近三轮。
 * 两个成员任务文本相同，挑出的包就相同——区分依据是任务，不是成员身份。
 */
import type { AiMessage } from '../ai.service'

/** 抽实体时忽略的通用英文词（太泛，命中不说明相关） */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'then', 'than', 'into',
  'onto', 'user', 'users', 'task', 'tasks', 'file', 'files', 'check', 'show',
  'list', 'get', 'set', 'run', 'all', 'any', 'per', 'via', 'one', 'two',
  'host', 'hosts', 'server', 'servers', 'port', 'ports', 'name', 'names',
  'please', 'about', 'should', 'would', 'could', 'there', 'their', 'they',
  'what', 'when', 'where', 'which', 'while', 'after', 'before', 'need',
  'needs', 'want', 'make', 'take', 'give', 'help', 'work', 'using', 'used',
  'your', 'have', 'has', 'not', 'but', 'can', 'will', 'just', 'also',
  'more', 'most', 'other', 'each', 'both', 'same', 'only', 'much', 'many',
  'such', 'like', 'find', 'report', 'reports', 'now', 'new', 'way',
])

interface EntityHit {
  text: string
  /** true 时按标识符边界匹配（两侧不能是字母/数字/下划线/连字符），避免短词误命中长词内部 */
  bounded: boolean
}

function pushEntity(out: EntityHit[], seen: Set<string>, text: string, bounded: boolean): void {
  const trimmed = text.trim()
  if (trimmed.length < 2) return
  const key = `${bounded ? 'b' : 's'}:${trimmed.toLowerCase()}`
  if (seen.has(key)) return
  seen.add(key)
  out.push({ text: trimmed, bounded })
}

/**
 * 从任务文本抽实体，返回原文形态（匹配时不分大小写）。
 * 顺序即在任务里出现的先后；同一实体只留一份。
 */
export function extractTaskEntities(taskText: string): string[] {
  return extractEntityHits(taskText).map(e => e.text)
}

function extractEntityHits(taskText: string): EntityHit[] {
  const out: EntityHit[] = []
  const seen = new Set<string>()
  const text = taskText ?? ''

  // IP 地址
  for (const m of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) pushEntity(out, seen, m[0], false)
  // URL（整体）及其主机名
  for (const m of text.matchAll(/https?:\/\/[^\s，。；、）)"'」』]+/g)) {
    pushEntity(out, seen, m[0], false)
    const host = m[0].replace(/^https?:\/\//, '').split(/[/:?#]/)[0]
    if (host && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) pushEntity(out, seen, host, false)
  }
  // 文件路径：Windows 盘符路径、POSIX 绝对路径、带目录层级的相对路径
  for (const m of text.matchAll(/[A-Za-z]:\\[^\s，。；、"'」』]+/g)) pushEntity(out, seen, m[0], false)
  for (const m of text.matchAll(/(?<![\w/])\/[\w.~-]+(?:\/[\w.~-]+)+\/?/g)) pushEntity(out, seen, m[0], false)
  for (const m of text.matchAll(/\b[\w~-]+(?:\/[\w.~-]+)+\b/g)) pushEntity(out, seen, m[0], false)
  // 引号里的专名（中英文引号与反引号）
  for (const m of text.matchAll(/["'「『`]([^"'」』`]{2,40})["'」』`]/g)) pushEntity(out, seen, m[1], false)
  // 版本号与带小数的数字串（如 5.0.8、98.3）
  for (const m of text.matchAll(/\b\d+\.\d+(?:\.\d+)?\b/g)) pushEntity(out, seen, m[0], false)
  // 标识符与英文专名：长度 ≥3 的英文词（标识符、驼峰、全大写缩写、产品名等），去掉通用词后按边界匹配
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_-]*/g)) {
    const token = m[0]
    if (token.length < 3) continue
    if (STOPWORDS.has(token.toLowerCase())) continue
    pushEntity(out, seen, token, true)
  }
  // 中文短语：连续中文片段，≤8 字整段用；更长的切 4 字窗（步长 3）
  for (const m of text.matchAll(/[一-鿿]{2,}/g)) {
    const run = m[0]
    if (run.length <= 8) {
      pushEntity(out, seen, run, false)
    } else {
      for (let i = 0; i + 4 <= run.length; i += 3) pushEntity(out, seen, run.slice(i, i + 4), false)
    }
  }
  return out
}

function entityHits(entity: EntityHit, haystack: string, haystackLower: string): boolean {
  if (!entity.bounded) return haystack.includes(entity.text) || haystackLower.includes(entity.text.toLowerCase())
  const needle = entity.text.toLowerCase()
  let from = 0
  for (;;) {
    const at = haystackLower.indexOf(needle, from)
    if (at < 0) return false
    const before = at > 0 ? haystackLower[at - 1] : ''
    const after = at + needle.length < haystackLower.length ? haystackLower[at + needle.length] : ''
    if (!/[a-z0-9_-]/.test(before) && !/[a-z0-9_-]/.test(after)) return true
    from = at + 1
  }
}

/** 一轮 = 一条用户原话及其后的助手答复（与 applyForkTurns 的轮次口径一致）。用户原话之前的内容自成一段。 */
export function splitForkTurns(cleaned: readonly AiMessage[]): AiMessage[][] {
  const turns: AiMessage[][] = []
  let current: AiMessage[] = []
  for (const msg of cleaned) {
    if (msg.role === 'user' && current.length > 0) {
      turns.push(current)
      current = []
    }
    current.push(msg)
  }
  if (current.length > 0) turns.push(current)
  return turns
}

/**
 * 按任务挑轮次。轮次太少（≤3）时全带——挑不出多少、还容易把总交代弄丢。
 * 返回挑中的消息（保持原顺序）；挑中哪些轮次的判定见文件头。
 */
export function buildTaskForkContext(cleaned: readonly AiMessage[], taskText: string): AiMessage[] {
  const turns = splitForkTurns(cleaned)
  if (turns.length <= 3) return [...cleaned]
  const entities = extractEntityHits(taskText ?? '')
  const picked = new Set<number>([0, turns.length - 1])
  if (entities.length === 0) {
    for (let i = Math.max(0, turns.length - 3); i < turns.length; i++) picked.add(i)
  } else {
    turns.forEach((turn, i) => {
      if (picked.has(i)) return
      const text = turn.map(m => m.content || '').join('\n')
      const lower = text.toLowerCase()
      if (entities.some(e => entityHits(e, text, lower))) picked.add(i)
    })
  }
  return turns.filter((_, i) => picked.has(i)).flat()
}
