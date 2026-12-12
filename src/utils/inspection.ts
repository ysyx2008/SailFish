/**
 * 巡检模板与差异对比（纯函数，不依赖 Electron / Pinia，可单测）
 *
 * 一条巡检 = 一个模板（名称 + 一组检查项）在一个主机组上跑一轮。
 * 每轮结果按模板 + 主机 + 检查项存快照；跑完把本次与上一轮逐项对比，
 * 只把变化顶出来，用户每天只看“今天哪里不一样”。
 *
 * 输出治理沿用 Agent 工具的口径：单条 exec 输出上限 16KB（exec.ts
 * OUTPUT_TRUNCATE），这里存快照时再收紧到 4000 字，只留判断所需的
 * 摘要，不把全文堆进配置存储和 DOM。
 */

import type {
  InspectionCheck,
  InspectionTemplate,
  InspectionStatus,
  InspectionCheckResult,
  InspectionHostResult,
  InspectionRun,
} from '@shared/types'

export type {
  InspectionCheck,
  InspectionTemplate,
  InspectionStatus,
  InspectionCheckResult,
  InspectionHostResult,
  InspectionRun,
}

export type InspectionDiffKind =
  | 'added' // 本轮新增的主机 / 检查项
  | 'removed' // 上轮有、本轮没了的主机 / 检查项
  | 'status-changed' // 通过 ↔ 异常 翻转
  | 'output-changed' // 状态没变，但输出变了
  | 'unchanged' // 完全一致（默认不展示，只供计数）

export interface InspectionDiffItem {
  sessionId: string
  sessionName: string
  host: string
  checkId: string
  checkName: string
  kind: InspectionDiffKind
  prevStatus?: InspectionStatus
  nextStatus?: InspectionStatus
  prevExcerpt?: string
  nextExcerpt?: string
}

/** 单条检查结果存快照时截断到的长度（Agent exec 上限 16KB，这里再收紧） */
export const INSPECTION_OUTPUT_MAX_CHARS = 4000
/** 每个模板最多保留的轮次数（防配置存储无限膨胀） */
export const INSPECTION_RUNS_KEEP_PER_TEMPLATE = 10
/** 单条检查命令超时（毫秒），与 pty executeInTerminal 默认 30s 对齐 */
export const INSPECTION_CHECK_TIMEOUT_MS = 30_000
/** 同时跑的主机数上限（16 台巡检不至于同时建 16 条 SSH 连接） */
export const INSPECTION_HOST_PARALLEL = 4

export function truncateInspectionOutput(output: string): string {
  const text = (output || '').replace(/\r\n/g, '\n')
  if (text.length <= INSPECTION_OUTPUT_MAX_CHARS) return text
  return text.slice(0, INSPECTION_OUTPUT_MAX_CHARS) + `\n…（输出过长，已截断，共 ${text.length} 字）`
}

/** 摘要行：取输出首个非空行，供列表里一眼看结果 */
export function inspectionOutputExcerpt(output: string, maxLen = 120): string {
  const line = (output || '').split('\n').map(l => l.trim()).find(l => l.length > 0) || ''
  return line.length > maxLen ? line.slice(0, maxLen) + '…' : line
}

/** 按检查项的判定规则给一条输出打分：error 由执行层直接写，不走这里 */
export function evaluateInspectionCheck(check: InspectionCheck, output: string): InspectionStatus {
  const text = output || ''
  if (check.expectNonEmpty && text.trim().length === 0) return 'fail'
  if (check.expectContains && !text.includes(check.expectContains)) return 'fail'
  if (check.expectNotContains && text.includes(check.expectNotContains)) return 'fail'
  return 'pass'
}

/** 一轮里某主机某检查项的取键 */
function diffKey(sessionId: string, checkId: string): string {
  return `${sessionId}\u0000${checkId}`
}

/**
 * 两轮结果逐项对比。上一轮为 null 表示首次跑（基线），返回空数组，
 * 调用方用“首次基线”单独提示，不把全部项标成新增。
 */
export function diffInspectionRuns(
  prev: InspectionRun | null,
  next: InspectionRun
): InspectionDiffItem[] {
  if (!prev) return []
  const prevMap = new Map<string, { host: InspectionHostResult; result: InspectionCheckResult }>()
  for (const host of prev.hosts) {
    for (const result of host.results) {
      prevMap.set(diffKey(host.sessionId, result.checkId), { host, result })
    }
  }
  const nextKeys = new Set<string>()
  const items: InspectionDiffItem[] = []
  for (const host of next.hosts) {
    for (const result of host.results) {
      const key = diffKey(host.sessionId, result.checkId)
      nextKeys.add(key)
      const old = prevMap.get(key)
      const base = {
        sessionId: host.sessionId,
        sessionName: host.sessionName,
        host: host.host,
        checkId: result.checkId,
        checkName: result.checkName,
      }
      if (!old) {
        items.push({ ...base, kind: 'added', nextStatus: result.status, nextExcerpt: inspectionOutputExcerpt(result.output) })
        continue
      }
      if (old.result.status !== result.status) {
        items.push({
          ...base,
          kind: 'status-changed',
          prevStatus: old.result.status,
          nextStatus: result.status,
          prevExcerpt: inspectionOutputExcerpt(old.result.output),
          nextExcerpt: inspectionOutputExcerpt(result.output),
        })
        continue
      }
      if (old.result.output !== result.output) {
        items.push({
          ...base,
          kind: 'output-changed',
          prevStatus: old.result.status,
          nextStatus: result.status,
          prevExcerpt: inspectionOutputExcerpt(old.result.output),
          nextExcerpt: inspectionOutputExcerpt(result.output),
        })
      }
    }
  }
  for (const [key, old] of prevMap) {
    if (nextKeys.has(key)) continue
    items.push({
      sessionId: old.host.sessionId,
      sessionName: old.host.sessionName,
      host: old.host.host,
      checkId: old.result.checkId,
      checkName: old.result.checkName,
      kind: 'removed',
      prevStatus: old.result.status,
      prevExcerpt: inspectionOutputExcerpt(old.result.output),
    })
  }
  return items
}

/** 差异项排序：状态翻转最先，其次新增/消失，再次输出变化；同类内按主机、检查名排 */
const DIFF_KIND_ORDER: Record<InspectionDiffKind, number> = {
  'status-changed': 0,
  added: 1,
  removed: 2,
  'output-changed': 3,
  unchanged: 4,
}

export function sortInspectionDiff(items: InspectionDiffItem[]): InspectionDiffItem[] {
  return [...items].sort((a, b) => {
    const byKind = DIFF_KIND_ORDER[a.kind] - DIFF_KIND_ORDER[b.kind]
    if (byKind !== 0) return byKind
    const byHost = a.sessionName.localeCompare(b.sessionName, 'zh-CN')
    if (byHost !== 0) return byHost
    return a.checkName.localeCompare(b.checkName, 'zh-CN')
  })
}

export interface InspectionRunSummary {
  total: number
  pass: number
  fail: number
  error: number
  hostCount: number
  changedCount: number
}

export function summarizeInspectionRun(run: InspectionRun, changedCount = 0): InspectionRunSummary {
  let total = 0
  let pass = 0
  let fail = 0
  let error = 0
  for (const host of run.hosts) {
    for (const result of host.results) {
      total += 1
      if (result.status === 'pass') pass += 1
      else if (result.status === 'fail') fail += 1
      else if (result.status === 'error') error += 1
    }
  }
  return { total, pass, fail, error, hostCount: run.hosts.length, changedCount }
}
