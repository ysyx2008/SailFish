import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { TokenUsageLedger } from '../token-usage-ledger'

let dir: string
const u = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cache_hit_tokens: 80, cache_miss_tokens: 20 }
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-token-ledger-')) })
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }) })

describe('独立 Token 账本', () => {
  it('新请求立即入账，缓存不重复相加，重建实例仍可读', async () => {
    const ledger = new TokenUsageLedger(dir)
    await ledger.record(u)
    const stats = await new TokenUsageLedger(dir).getStats()
    expect(stats.total).toMatchObject({ total_tokens: 110, cache_hit_tokens: 80, requestCount: 1 })
    expect(stats.today.total_tokens).toBe(110)
  })

  it('主/watch 同 id 多次 checkpoint 仅迁入最终值；删除历史不会减账，重开不会重迁入', async () => {
    await fs.mkdir(path.join(dir, 'history'), { recursive: true })
    await fs.writeFile(path.join(dir, 'history/agent-index.jsonl'), [
      { op: 'put', e: { id: 'a', tokenUsage: u } },
      { op: 'put', e: { id: 'a', tokenUsage: { ...u, prompt_tokens: 200 } } },
      { op: 'put', e: { id: 'deleted', tokenUsage: u } }, { op: 'del', id: 'deleted' },
    ].map(o => JSON.stringify(o)).join('\n'))
    await fs.writeFile(path.join(dir, 'history/watch-index.jsonl'), JSON.stringify({ op: 'put', e: { id: 'watch', tokenUsage: u } }) + '\n')
    const ledger = new TokenUsageLedger(dir)
    await ledger.prepare()
    await ledger.record(u)
    await fs.rm(path.join(dir, 'history'), { recursive: true })
    const stats = await new TokenUsageLedger(dir).getStats()
    expect(stats.historical.total_tokens).toBe(320)
    expect(stats.total.total_tokens).toBe(430)
    expect(stats.today.total_tokens).toBe(110)
    expect(stats.total.requestCount).toBe(1)
  })

  it('本地午夜切日，旧会话今天的请求算今天，近7/30天含今天且按自然日', async () => {
    const ledger = new TokenUsageLedger(dir)
    const now = new Date(2026, 10, 3, 0, 30).getTime()
    for (const date of [new Date(2026, 10, 3, 0, 10), new Date(2026, 10, 2, 23, 59), new Date(2026, 9, 28, 0, 0), new Date(2026, 9, 27, 23, 59), new Date(2026, 9, 5, 0, 0), new Date(2026, 9, 4, 23, 59)]) await ledger.record(u, date.getTime())
    const stats = await ledger.getStats(now)
    expect(stats.today.total_tokens).toBe(110)
    expect(stats.last7Days.total_tokens).toBe(330)
    expect(stats.last30Days.total_tokens).toBe(550)
    expect(stats.daily.map(d => d.date)).toEqual(['2026-11-03', '2026-11-02', '2026-10-28', '2026-10-27', '2026-10-05'])
  })

  it('两个实例同时首启、交错追加，不覆盖基线或丢掉对方请求', async () => {
    const a = new TokenUsageLedger(dir), b = new TokenUsageLedger(dir)
    await Promise.all([a.prepare(), b.prepare()])
    await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).record(u)))
    expect((await a.getStats()).total).toMatchObject({ total_tokens: 3300, requestCount: 30 })
    expect((await b.getStats()).total.total_tokens).toBe(3300)
  })

  it('不凭空估算缺失用量；负数/非数不会污染统计', async () => {
    const ledger = new TokenUsageLedger(dir)
    await ledger.record({ prompt_tokens: -3, completion_tokens: NaN, total_tokens: 999, cache_hit_tokens: Infinity })
    expect((await ledger.getStats()).total).toMatchObject({ total_tokens: 0, cache_hit_tokens: 0 })
  })

  it('旧 JSON 索引兼容；启用后的旧数据修改不再次加总', async () => {
    await fs.mkdir(path.join(dir, 'history'), { recursive: true })
    const file = path.join(dir, 'history/agent-index.json')
    await fs.writeFile(file, JSON.stringify([{ id: 'a', tokenUsage: u }]))
    const ledger = new TokenUsageLedger(dir)
    await ledger.prepare()
    await fs.writeFile(file, JSON.stringify([{ id: 'a', tokenUsage: { ...u, prompt_tokens: 999 } }]))
    const stats = await new TokenUsageLedger(dir).getStats()
    expect(stats.total.total_tokens).toBe(110)
    expect(stats.today.total_tokens).toBe(0)
  })

  it('历史索引含 NUL 空洞坏行或畸形记录时跳过坏行，仍正常生成基线并记账', async () => {
    await fs.mkdir(path.join(dir, 'history'), { recursive: true })
    await fs.writeFile(path.join(dir, 'history/agent-index.jsonl'), [
      JSON.stringify({ op: 'head', g: 'g1' }),
      JSON.stringify({ op: 'put', e: { id: 'ok-agent', tokenUsage: u } }),
      'null',
      JSON.stringify({ op: 'put', e: null }),
    ].join('\n') + '\n')
    await fs.writeFile(path.join(dir, 'history/watch-index.jsonl'), [
      JSON.stringify({ op: 'head', g: 'g2' }),
      '\0'.repeat(64) + JSON.stringify({ op: 'put', e: { id: 'corrupt-joined' } }),
      JSON.stringify({ op: 'put', e: { id: 'ok-watch', tokenUsage: u } }),
      '{bad json',
      JSON.stringify({ op: 'del', id: 123 }),
    ].join('\n') + '\n')
    const ledger = new TokenUsageLedger(dir)
    await ledger.prepare()
    await ledger.record(u)
    const stats = await new TokenUsageLedger(dir).getStats()
    expect(stats.recordingError).toBe(false)
    expect(stats.historical.total_tokens).toBe(220)
    expect(stats.total.total_tokens).toBe(330)
    expect(stats.today.total_tokens).toBe(110)
    expect(stats.total.requestCount).toBe(1)
  })

  it('坏行可见，正常记录仍统计；写入失败不拒绝模型调用', async () => {
    const ledger = new TokenUsageLedger(dir)
    await ledger.record(u)
    const file = path.join(dir, 'token-usage', `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}.jsonl`)
    await fs.appendFile(file, 'bad row\n')
    expect(await ledger.getStats()).toMatchObject({ recordingError: true, total: { total_tokens: 110 } })
    await fs.rm(file)
    await fs.mkdir(file)
    await expect(ledger.record(u)).resolves.toBeUndefined()
    expect((await ledger.getStats().catch(() => ({ recordingError: true }))).recordingError).toBe(true)
  })
})
