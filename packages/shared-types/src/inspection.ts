/**
 * 巡检模板与轮次快照（主进程配置存储与渲染进程共用）
 *
 * 一条巡检 = 一个模板（名称 + 一组检查项）在一个主机组上跑一轮。
 * 每轮结果按模板 + 主机 + 检查项存快照；跑完与上一轮逐项对比。
 * 输出存快照时截断到 4000 字（见 utils/inspection），不把全文堆进配置。
 */

/** 单条检查：要执行的命令 + 通过判定 */
export interface InspectionCheck {
  id: string
  name: string
  command: string
  /** 输出里必须出现（为空表示不判定） */
  expectContains?: string
  /** 输出里不能出现（为空表示不判定） */
  expectNotContains?: string
  /** 输出不能为空 */
  expectNonEmpty?: boolean
}

export interface InspectionTemplate {
  id: string
  name: string
  /** 模板默认绑定的主机分组 id（可为空，执行时再选） */
  hostGroupId?: string
  checks: InspectionCheck[]
  createdAt: number
  updatedAt: number
}

export type InspectionStatus = 'pass' | 'fail' | 'error' | 'skipped'

export interface InspectionCheckResult {
  checkId: string
  checkName: string
  status: InspectionStatus
  /** 已截断的输出摘要 */
  output: string
  /** 该项耗时（毫秒） */
  durationMs: number
  /** 超时 / 连接失败等执行层错误说明 */
  error?: string
}

export interface InspectionHostResult {
  sessionId: string
  sessionName: string
  host: string
  results: InspectionCheckResult[]
}

export interface InspectionRun {
  id: string
  templateId: string
  templateName: string
  startedAt: number
  finishedAt: number
  hosts: InspectionHostResult[]
}
