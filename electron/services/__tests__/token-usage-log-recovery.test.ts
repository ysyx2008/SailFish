import { beforeEach, afterEach, it, expect } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { TokenUsageLedger } from '../token-usage-ledger'

let dir: string
const cutoff = new Date(2026, 10, 3, 2, 3, 48).getTime()
const now = new Date(2026, 10, 3, 3).getTime()
const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cache_hit_tokens: 80, cache_miss_tokens: 20, requestCount: 0 }
const line = (time: string, tokens = '100+10=110', suffix = ', cache=80/20(80%hit)') => `[${time}] [info]  (AI)   Request done: model=fixture, duration=1s, tokens=${tokens}${suffix}\n`
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-log-recovery-'))
  await fs.mkdir(path.join(dir, 'token-usage'))
  await fs.mkdir(path.join(dir, 'logs'))
  await fs.writeFile(path.join(dir, 'token-usage/baseline.json'), JSON.stringify({ version: 1, preciseSince: cutoff, historical: { ...usage, prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } }))
})
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }) })

it('已启用 v1 账本也恢复历史近期，不重置基线；切换点之后的日志不重复入账', async () => {
  await fs.writeFile(path.join(dir, 'logs/2026-11-02.log'), line('23:59:59.999'))
  await fs.writeFile(path.join(dir, 'logs/2026-11-03.log'), line('01:00:00.000') + line('02:03:48.000') + line('02:05:00.000'))
  const ledger = new TokenUsageLedger(dir)
  await ledger.record(usage, new Date(2026, 10, 3, 2, 5).getTime())
  const stats = await ledger.getStats(now)
  expect(stats.today).toMatchObject({ total_tokens: 220, requestCount: 2 })
  expect(stats.last7Days.total_tokens).toBe(330)
  expect(stats.last30Days.total_tokens).toBe(330)
  expect(stats.total.total_tokens).toBe(1210) // 1100 基线 + 新请求110，历史220不再叠加
  expect(stats.recoveredDays).toBe(2)
  expect(stats.daily.map(d => d.date)).toEqual(['2026-11-03', '2026-11-02'])
})
it('首次升级、有旧历史但无新请求，近7/30天仍有历史数值与每日明细', async () => {
  await fs.writeFile(path.join(dir, 'logs/2026-11-02.log'), line('12:00:00.000'))
  const stats = await new TokenUsageLedger(dir).getStats(now)
  expect(stats.today.total_tokens).toBe(0)
  expect(stats.last7Days.total_tokens).toBe(110)
  expect(stats.daily[0].date).toBe('2026-11-02')
})
it('恢复快照不受日志过期清理影响，重复读取或两个实例并发均不翻倍', async () => {
  await fs.writeFile(path.join(dir, 'logs/2026-11-02.log'), line('12:00:00.000'))
  const [a, b] = await Promise.all([new TokenUsageLedger(dir).getStats(now), new TokenUsageLedger(dir).getStats(now)])
  expect(a.last7Days.total_tokens).toBe(110)
  expect(b.last7Days.total_tokens).toBe(110)
  await fs.rm(path.join(dir, 'logs'), { recursive: true })
  expect((await new TokenUsageLedger(dir).getStats(now)).last7Days.total_tokens).toBe(110)
})
it('日志汇总比旧基线更大时累计至少覆盖已知请求，不把两个重叠来源相加', async () => {
  await fs.writeFile(path.join(dir, 'logs/2026-11-02.log'), line('12:00:00.000', '2000+200=2200'))
  const stats = await new TokenUsageLedger(dir).getStats(now)
  expect(stats.total.total_tokens).toBe(2200)
  expect(stats.last7Days.total_tokens).toBe(2200)
})
it('跳过超长工具输出、嵌入日志和缺 usage；后续完整 API 行仍可恢复', async () => {
  await fs.writeFile(path.join(dir, 'logs/2026-11-02.log'), 'x'.repeat(1024 * 1024) + line('12:00:00.000') + 'quoted: ' + line('12:00:01.000') + '[12:00:02.000] [info]  (AI) Request done: model=fixture\n' + line('12:00:03.000'))
  const stats = await new TokenUsageLedger(dir).getStats(now)
  expect(stats.last7Days).toMatchObject({ total_tokens: 110, cache_hit_tokens: 80, requestCount: 1 })
  expect(stats.missingHistoricalUsage).toBe(1)
})
it('近7/30天按本地自然日纳入恢复数据，边界外的历史只留累计', async () => {
  for (const date of ['2026-10-04', '2026-10-05', '2026-10-27', '2026-10-28']) await fs.writeFile(path.join(dir, `logs/${date}.log`), line('00:00:00.000'))
  const stats = await new TokenUsageLedger(dir).getStats(now)
  expect(stats.last7Days.total_tokens).toBe(110)
  expect(stats.last30Days.total_tokens).toBe(330)
})

it('没有可恢复日志时区分未知历史和真实零用量', async () => {
  const stats = await new TokenUsageLedger(dir).getStats(now)
  expect(stats.unavailablePeriods).toEqual(['today', 'last7Days', 'last30Days'])
  const nextMonth = await new TokenUsageLedger(dir).getStats(new Date(2026, 11, 10).getTime())
  expect(nextMonth.unavailablePeriods).toEqual([])
})
