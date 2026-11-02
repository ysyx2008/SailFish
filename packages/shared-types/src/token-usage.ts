/** 数据管理的逐请求用量统计；缓存已包含在输入中。 */
export interface TokenUsagePeriodStats {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cache_hit_tokens: number
  cache_miss_tokens: number
  requestCount: number
}

export interface TokenUsageStatsResult {
  total: TokenUsagePeriodStats
  today: TokenUsagePeriodStats
  last7Days: TokenUsagePeriodStats
  last30Days: TokenUsagePeriodStats
  daily: Array<{ date: string } & TokenUsagePeriodStats>
  /** 只有累计值、不能可靠分摊到日期的旧数据。 */
  historical: TokenUsagePeriodStats
  /** 旧期间无可恢复记录时不能把未知用量显示为 0。 */
  unavailablePeriods: Array<'today' | 'last7Days' | 'last30Days'>
  recoveredDays: number
  missingHistoricalUsage: number
  preciseSince: number
  recordingError: boolean
}
