/**
 * 微信断线/不可发期间的主动消息内存缓存。
 *
 * 只保留最近 N 条（默认 5 条）、且在有效期（默认 24 小时）内的消息；
 * 恢复可发状态后合并成一条带时间戳的汇总消息统一发出，避免重连瞬间高频连发触发微信 -2 限流。
 */

export const WECHAT_OFFLINE_BUFFER_MAX_ITEMS = 5
export const WECHAT_OFFLINE_BUFFER_TTL_MS = 24 * 60 * 60 * 1000

export interface WechatBufferedMessage {
  text: string
  timestamp: number
}

export interface WechatOfflineBufferSnapshot {
  entries: WechatBufferedMessage[]
  droppedCount: number
  /** 快照生成时的缓冲区代际号；clear() 会递增代际，阻止清空前的旧快照被 restore 写回 */
  generation: number
}

export interface WechatOfflineDigestLabels {
  header: (count: number) => string
  headerWithDropped: (count: number, dropped: number) => string
}

export interface WechatOfflineBufferOptions {
  maxItems?: number
  ttlMs?: number
}

export class WechatOfflineBuffer {
  private readonly maxItems: number
  private readonly ttlMs: number
  private entries: WechatBufferedMessage[] = []
  private droppedCount = 0
  private generation = 0

  constructor(options?: WechatOfflineBufferOptions) {
    this.maxItems = Math.max(1, options?.maxItems ?? WECHAT_OFFLINE_BUFFER_MAX_ITEMS)
    this.ttlMs = Math.max(0, options?.ttlMs ?? WECHAT_OFFLINE_BUFFER_TTL_MS)
  }

  private pruneExpired(now: number): void {
    if (this.entries.length === 0) return
    const cutoff = now - this.ttlMs
    const kept = this.entries.filter((entry) => entry.timestamp >= cutoff)
    if (kept.length !== this.entries.length) {
      this.entries = kept
      if (this.entries.length === 0) {
        this.droppedCount = 0
      }
    }
  }

  private trimToLimit(): void {
    while (this.entries.length > this.maxItems) {
      this.entries.shift()
      this.droppedCount++
    }
  }

  enqueue(text: string, now: number = Date.now()): boolean {
    const trimmed = text.trim()
    if (!trimmed) return false
    this.pruneExpired(now)
    this.entries.push({ text: trimmed, timestamp: now })
    this.trimToLimit()
    return true
  }

  hasPending(now: number = Date.now()): boolean {
    this.pruneExpired(now)
    return this.entries.length > 0
  }

  size(now: number = Date.now()): number {
    this.pruneExpired(now)
    return this.entries.length
  }

  take(now: number = Date.now()): WechatOfflineBufferSnapshot | null {
    this.pruneExpired(now)
    if (this.entries.length === 0) return null
    const snapshot: WechatOfflineBufferSnapshot = {
      entries: this.entries.slice(),
      droppedCount: this.droppedCount,
      generation: this.generation,
    }
    this.entries = []
    this.droppedCount = 0
    return snapshot
  }

  /**
   * 补发失败时将已取出的快照放回队头，并与补发期间新入队的消息合并后重新按 TTL / 上限裁剪。
   * 若期间发生过 clear()（代际变化），则拒绝写回。
   */
  restore(snapshot: WechatOfflineBufferSnapshot, now: number = Date.now()): void {
    if (!snapshot.entries.length) return
    if (snapshot.generation !== this.generation) return
    this.pruneExpired(now)
    this.entries = [...snapshot.entries, ...this.entries]
    this.droppedCount += snapshot.droppedCount
    this.pruneExpired(now)
    this.trimToLimit()
  }

  clear(): void {
    this.entries = []
    this.droppedCount = 0
    this.generation++
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

function formatEntryTime(timestamp: number, now: number): string {
  const d = new Date(timestamp)
  const ref = new Date(now)
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === ref.getFullYear()
    && d.getMonth() === ref.getMonth()
    && d.getDate() === ref.getDate()
  if (sameDay) return hhmm
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`
}

/**
 * 将缓存的多条消息按时间顺序合并成一条汇总消息。
 */
export function formatWechatOfflineDigest(
  snapshot: WechatOfflineBufferSnapshot,
  labels: WechatOfflineDigestLabels,
  now: number = Date.now(),
): string {
  const count = snapshot.entries.length
  const header = snapshot.droppedCount > 0
    ? labels.headerWithDropped(count, snapshot.droppedCount)
    : labels.header(count)
  const body = snapshot.entries
    .map((entry) => `[${formatEntryTime(entry.timestamp, now)}] ${entry.text}`)
    .join('\n\n')
  return `${header}\n\n${body}`
}
