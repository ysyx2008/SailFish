import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { app } from 'electron'
import type { TokenUsage, TokenUsagePeriodStats, TokenUsageStatsResult } from '@shared/types'
import { createLogger } from '../utils/logger'
import { TokenUsageLogRecovery, type HistoricalDailyUsage } from './token-usage-log-recovery'

const log = createLogger('TokenUsage')
const fields = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_hit_tokens', 'cache_miss_tokens'] as const
const empty = (): TokenUsagePeriodStats => ({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0, requestCount: 0 })
const localDate = (timestamp: number): string => {
  const d = new Date(timestamp)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function normalized(raw: Partial<TokenUsage>): TokenUsage {
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  const prompt_tokens = number(raw.prompt_tokens)
  const completion_tokens = number(raw.completion_tokens)
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens,
    cache_hit_tokens: Math.min(prompt_tokens, number(raw.cache_hit_tokens)), cache_miss_tokens: number(raw.cache_miss_tokens) }
}
function add(target: TokenUsagePeriodStats, usage: Partial<TokenUsage>, count = 0): void {
  for (const key of fields) target[key] += usage[key] ?? 0
  target.requestCount += count
}
interface Baseline { version: 1; preciseSince: number; historical: TokenUsagePeriodStats }
interface UsageEntry { id: string; timestamp: number; usage: TokenUsage }

/** 独立于历史的追加账：异步 IO；进程间单行 O_APPEND，不改写其他进程的记录。 */
export class TokenUsageLedger {
  private readonly dir: string
  private initialization?: Promise<Baseline>
  private pending: Promise<void> = Promise.resolve()
  private recordingError = false
  private recovered?: Promise<HistoricalDailyUsage>

  constructor(private readonly dataDir: string) { this.dir = path.join(dataDir, 'token-usage') }

  private async lines(file: string, visit: (line: string) => void): Promise<void> {
    const stream = fs.createReadStream(file, { encoding: 'utf8' })
    try {
      const reader = createInterface({ input: stream, crlfDelay: Infinity })
      for await (const line of reader) if (line.trim()) visit(line)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    } finally { stream.destroy() }
  }

  private initialize(): Promise<Baseline> {
    if (!this.initialization) {
      this.initialization = this.loadBaseline().catch(error => { this.initialization = undefined; throw error })
    }
    return this.initialization
  }

  /** 旧索引曾达百 MB：整段 JSON 解码放到 worker，只把记账字段送回主进程。 */
  private async legacyEntries(file: string): Promise<Array<{ id: string; tokenUsage?: TokenUsage }>> {
    try { await fs.promises.stat(file) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    return new Promise((resolve, reject) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads')
        const entries = JSON.parse(require('node:fs').readFileSync(workerData, 'utf8'))
        parentPort.postMessage(entries.map(({ id, tokenUsage }) => ({ id, tokenUsage })))
      `, { eval: true, workerData: file })
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => { if (code !== 0) reject(new Error('Legacy token index worker exited: ' + code)) })
    })
  }

  private async loadBaseline(): Promise<Baseline> {
    await fs.promises.mkdir(this.dir, { recursive: true })
    const file = path.join(this.dir, 'baseline.json')
    try { return JSON.parse(await fs.promises.readFile(file, 'utf8')) as Baseline }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const baseline: Baseline = { version: 1, preciseSince: Date.now(), historical: empty() }
    for (const tree of ['agent', 'watch']) {
      const entries = new Map<string, { tokenUsage?: TokenUsage }>()
      const index = path.join(this.dataDir, 'history', `${tree}-index.jsonl`)
      if (fs.existsSync(index)) {
        let skipped = 0
        await this.lines(index, line => {
          let op: { op?: unknown; id?: unknown; e?: { id?: unknown; tokenUsage?: TokenUsage } } | null
          try { op = JSON.parse(line) }
          catch { skipped++; return }
          if (op?.op === 'put' && op.e && typeof op.e.id === 'string') entries.set(op.e.id, op.e)
          else if (op?.op === 'del' && typeof op.id === 'string') entries.delete(op.id)
          else if (op?.op !== 'head') skipped++
        })
        if (skipped > 0) log.warn(`迁移历史用量基线时跳过 ${skipped} 行损坏或无效记录 (${path.basename(index)})`)
      } else {
        // 兼容尚未转换成追加索引的旧版本，原文件保持不变。
        for (const entry of await this.legacyEntries(index.replace(/jsonl$/, 'json'))) entries.set(entry.id, entry)
      }
      for (const entry of entries.values()) if (entry.tokenUsage) add(baseline.historical, normalized(entry.tokenUsage))
    }
    // 写临时完整文件再原子 link；并发首启只有一个基线获胜，不覆盖已落账请求。
    const temp = path.join(this.dir, `baseline-${randomUUID()}.tmp`)
    await fs.promises.writeFile(temp, JSON.stringify(baseline), 'utf8')
    try { await fs.promises.link(temp, file) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    finally { await fs.promises.unlink(temp) }
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as Baseline
  }

  async prepare(): Promise<void> { await this.initialize() }

  record(usage: Partial<TokenUsage>, timestamp = Date.now()): Promise<void> {
    const entry: UsageEntry = { id: randomUUID(), timestamp, usage: normalized(usage) }
    const operation = this.pending.then(async () => {
      await this.initialize()
      await fs.promises.appendFile(path.join(this.dir, `${localDate(timestamp)}.jsonl`), JSON.stringify(entry) + '\n', 'utf8')
    })
    this.pending = operation.catch(error => { this.recordingError = true; log.error('Token 用量写入失败', error) })
    return this.pending
  }

  async getStats(now = Date.now()): Promise<TokenUsageStatsResult> {
    await this.pending
    const baseline = await this.initialize()
    this.recovered ??= new TokenUsageLogRecovery(this.dataDir).load(baseline.preciseSince).catch(error => {
      this.recovered = undefined
      throw error
    })
    const recovered = await this.recovered
    const recoveredTotal = empty()
    for (const stats of recovered.daily) add(recoveredTotal, stats, stats.requestCount)
    // 历史每日是累计基线的一部分，不能再加一遍；已知日志比旧基线更多时保留较大者。
    const historical = recoveredTotal.total_tokens > baseline.historical.total_tokens ? recoveredTotal : baseline.historical
    const total = { ...historical }
    const today = empty(), last7Days = empty(), last30Days = empty()
    const day = new Date(now); day.setHours(0, 0, 0, 0)
    const start7 = new Date(day); start7.setDate(start7.getDate() - 6)
    const start30 = new Date(day); start30.setDate(start30.getDate() - 29)
    const daily = new Map<string, TokenUsagePeriodStats>()
    for (const stats of recovered.daily) {
      if (stats.date === localDate(now)) add(today, stats, stats.requestCount)
      if (stats.date >= localDate(start7.getTime()) && stats.date <= localDate(now)) add(last7Days, stats, stats.requestCount)
      if (stats.date >= localDate(start30.getTime()) && stats.date <= localDate(now)) {
        add(last30Days, stats, stats.requestCount)
        daily.set(stats.date, { ...stats })
      }
    }
    for (const file of await fs.promises.readdir(this.dir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file)) continue
      await this.lines(path.join(this.dir, file), line => {
        let entry: UsageEntry
        try { entry = JSON.parse(line) }
        catch { this.recordingError = true; return }
        if (!entry.usage || !Number.isFinite(entry.timestamp)) { this.recordingError = true; return }
        if (entry.timestamp > now) return
        const usage = normalized(entry.usage)
        add(total, usage, 1)
        if (entry.timestamp >= day.getTime()) add(today, usage, 1)
        if (entry.timestamp >= start7.getTime()) add(last7Days, usage, 1)
        if (entry.timestamp >= start30.getTime()) {
          add(last30Days, usage, 1)
          const date = localDate(entry.timestamp)
          if (!daily.has(date)) daily.set(date, empty())
          add(daily.get(date)!, usage, 1)
        }
      })
    }
    const unavailablePeriods: TokenUsageStatsResult['unavailablePeriods'] = []
    if (historical.total_tokens > 0) {
      if (today.total_tokens === 0 && day.getTime() < baseline.preciseSince) unavailablePeriods.push('today')
      if (last7Days.total_tokens === 0 && start7.getTime() < baseline.preciseSince) unavailablePeriods.push('last7Days')
      if (last30Days.total_tokens === 0 && start30.getTime() < baseline.preciseSince) unavailablePeriods.push('last30Days')
    }
    return { unavailablePeriods, total, today, last7Days, last30Days, historical: { ...historical }, recoveredDays: recovered.daily.length, missingHistoricalUsage: recovered.missingUsageCount, preciseSince: baseline.preciseSince,
      recordingError: this.recordingError, daily: [...daily].map(([date, stats]) => ({ date, ...stats })).sort((a, b) => b.date.localeCompare(a.date)) }
  }
}

let singleton: TokenUsageLedger | undefined
let singletonDir: string | undefined
export function getTokenUsageLedger(): TokenUsageLedger {
  const dir = app.getPath('userData')
  if (!singleton || singletonDir !== dir) { singleton = new TokenUsageLedger(dir); singletonDir = dir }
  return singleton
}

/** 统计失败不能使已完成的模型回复失败。 */
export function recordApiTokenUsage(usage: Partial<TokenUsage> | undefined): void {
  if (!usage) return
  try { void getTokenUsageLedger().record(usage) }
  catch (error) { log.error('Token 用量账不可用', error) }
}

/** 请求发送前固定历史基线，避免首次请求的会话 checkpoint 被重复迁入。 */
export async function prepareApiTokenUsage(): Promise<void> {
  try { await getTokenUsageLedger().prepare() }
  catch (error) { log.error('Token 用量账初始化失败', error) }
}
