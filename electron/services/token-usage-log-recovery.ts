import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { TokenUsagePeriodStats } from '@shared/types'

export interface HistoricalDailyUsage {
  version: 1
  cutoff: number
  daily: Array<{ date: string } & TokenUsagePeriodStats>
  missingUsageCount: number
}

const empty = (): TokenUsagePeriodStats => ({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0, requestCount: 0 })
const completion = /^\[(\d{2}):(\d{2}):(\d{2})\.(\d{3})\] \[info\]\s+\(AI\)\s+Request done:[^\r\n]*?tokens=(\d+)\+(\d+)=(\d+)(?:, cache=(\d+)\/(\d+|\?))?/
const prefix = /^\[(\d{2}):(\d{2}):(\d{2})\.(\d{3})\] \[info\]\s+\(AI\)\s+Request done:/

/** 恢复的只是旧 API 日志中可核验的请求；不将会话创建时间当作消耗时间。 */
export class TokenUsageLogRecovery {
  constructor(private readonly dataDir: string) {}

  async load(cutoff: number): Promise<HistoricalDailyUsage> {
    const dir = path.join(this.dataDir, 'token-usage')
    const file = path.join(dir, 'historical-daily-v1.json')
    try {
      const saved = JSON.parse(await fs.promises.readFile(file, 'utf8')) as HistoricalDailyUsage
      if (saved.version !== 1 || saved.cutoff !== cutoff || !Array.isArray(saved.daily)) throw new Error('Invalid historical token snapshot')
      return saved
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const result = await this.scan(cutoff)
    const temp = path.join(dir, `historical-${randomUUID()}.tmp`)
    await fs.promises.writeFile(temp, JSON.stringify(result), 'utf8')
    try { await fs.promises.link(temp, file) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    finally { await fs.promises.unlink(temp) }
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as HistoricalDailyUsage
  }

  /** 只读扫描；独立核验可以使用此入口，不产生恢复快照。 */
  async scan(cutoff: number): Promise<HistoricalDailyUsage> {
    const dir = path.join(this.dataDir, 'logs')
    let files: string[]
    try { files = await fs.promises.readdir(dir) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') files = []; else throw error }
    const daily = new Map<string, TokenUsagePeriodStats>()
    let missingUsageCount = 0
    for (const file of files.sort()) {
      const match = /^(\d{4})-(\d{2})-(\d{2})\.log$/.exec(file)
      if (!match) continue
      const [year, month, day] = match.slice(1).map(Number)
      if (new Date(year, month - 1, day).getTime() >= cutoff) continue
      const date = file.slice(0, 10)
      await this.readLines(path.join(dir, file), line => {
        const header = prefix.exec(line)
        if (!header) return
        const timestamp = new Date(year, month - 1, day, ...header.slice(1).map(Number) as [number, number, number, number]).getTime()
        if (timestamp >= cutoff) return
        const parsed = completion.exec(line)
        if (!parsed) { missingUsageCount++; return }
        const [input, output, total, hit, miss] = parsed.slice(5).map(value => value === undefined || value === '?' ? 0 : Number(value))
        if (![input, output, total, hit, miss].every(n => Number.isSafeInteger(n) && n >= 0) || input + output !== total) { missingUsageCount++; return }
        if (!daily.has(date)) daily.set(date, empty())
        const stats = daily.get(date)!
        stats.prompt_tokens += input
        stats.completion_tokens += output
        stats.total_tokens += total
        stats.cache_hit_tokens += Math.min(hit, input)
        stats.cache_miss_tokens += miss
        stats.requestCount++
      })
    }
    return { version: 1, cutoff, missingUsageCount, daily: [...daily].map(([date, stats]) => ({ date, ...stats })).sort((a, b) => a.date.localeCompare(b.date)) }
  }

  /** 日志可能含 GB 级工具输出；按块读取，跳过超长行，绝不整份/整行装进内存。 */
  private async readLines(file: string, visit: (line: string) => void): Promise<void> {
    let pending: Buffer = Buffer.alloc(0)
    let discarding = false
    const marker = Buffer.from('Request done:')
    const stream = fs.createReadStream(file, { highWaterMark: 256 * 1024 })
    try {
      for await (const chunk of stream) {
        const buffer = chunk as Buffer
        let start = 0
        while (start < buffer.length) {
          const end = buffer.indexOf(10, start)
          const fragment = buffer.subarray(start, end < 0 ? buffer.length : end)
          if (!discarding) {
            if (pending.length + fragment.length > 8192) { pending = Buffer.alloc(0); discarding = true }
            else pending = pending.length ? Buffer.concat([pending, fragment]) : fragment
          }
          if (end < 0) break
          if (!discarding && pending.includes(marker)) visit(pending.toString('utf8'))
          pending = Buffer.alloc(0)
          discarding = false
          start = end + 1
        }
      }
      // 只读完整日志行，避免把仍在追加的半条记录导入。
    } finally { stream.destroy() }
  }
}
