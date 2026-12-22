import { isLibraryFileType } from './catalog'
import { MIN_RRF_SCORE } from './recall-params'
import type { KnowledgeDocument, SearchResult } from './types'
import type { KeywordHit } from './keyword-index'

// 保留原来的精度。2025 年能对上「去年」，不能据此说它是 2025 年 3 月的文件。
interface FileTime {
  period?: string
  label: string
  versionTitle?: string
}

function two(n: number): string {
  return String(n).padStart(2, '0')
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

const calendarDate = /(?<![a-zA-Z0-9])((?:19|20)\d{2})(?:\s*年(?:\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?)?|[-./](\d{1,2})(?:[-./](\d{1,2}))?|(\d{2})(\d{2}))?(?!\d)/g
const dateLine = /^(?:(?:日期|date)\s*[:：]\s*)?[\d年月日号./\s-]+$/i
const NEAR_SCORE_RATIO = 0.95

// undefined：没写日期；null：日期无效或有多种可能，不选其中一个。
function periodOf(text: string): string | null | undefined {
  let period: string | undefined
  for (const [, year, cnMonth, cnDay, month, day, compactMonth, compactDay] of text.matchAll(calendarDate)) {
    const m = cnMonth ?? month ?? compactMonth
    const d = cnDay ?? day ?? compactDay
    if (m && (+m < 1 || +m > 12)) return null
    if (d && (+d < 1 || +d > new Date(+year, +m, 0).getDate())) return null
    const value = year + (m ? `-${two(+m)}` : '') + (d ? `-${two(+d)}` : '')
    if (period && period !== value) return null
    period = value
  }
  // 「2025 年 3 月和 5 月」「2025 年 3 月 1 日至 3 日」后半段省略了年份。
  if (period && /\d\s*[月日号]/.test(text.replace(calendarDate, ''))) return null
  return period
}

function queryPeriod(query: string, now: Date): string | null | undefined {
  // 只展开日历表达式，不改交给向量和全文检索的原话。用每月 1 日计算，避免 31 日回退溢月。
  const year = now.getFullYear()
  const normalized = query
    .replace(/前年|去年|今年|明年|\b(?:last|this|next) year\b/gi, part => {
      const delta = part === '前年' ? -2 : /^(去|last)/i.test(part) ? -1 : /^(明|next)/i.test(part) ? 1 : 0
      return `${year + delta}年`
    })
    .replace(/上个?月|本月|这个月|下个?月|\b(?:last|this|next) month\b/gi, part => {
      const delta = /^(上|last)/i.test(part) ? -1 : /^(下|next)/i.test(part) ? 1 : 0
      const date = new Date(year, now.getMonth() + delta, 1)
      return `${date.getFullYear()}年${date.getMonth() + 1}月`
    })
  return periodOf(normalized)
}

function fileTime(doc: KnowledgeDocument): FileTime {
  const name = periodOf(doc.filename)
  if (name !== null) {
    const header = (doc.content ?? '').slice(0, 512).trimStart().split(/\r?\n/, 2)
      .filter(line => /^#{1,6}\s+/.test(line) || dateLine.test(line))
    const headerPeriod = periodOf(header.join('\n'))
    const period = name ?? headerPeriod
    if (period) {
      // 文首与文件名冲突时仍以文件名为准，不用这个标题关联其他文件。
      const heading = header.find(line => line.startsWith('#'))?.replace(/^#{1,6}\s+/, '').trim()
      const title = heading && !dateLine.test(heading) ? heading.replace(calendarDate, '').trim() : ''
      const versionTitle = headerPeriod === period && /\p{L}/u.test(title) ? title : undefined
      return { period, label: name ? `文件名标注：${period}` : `文首标注：${period}`, versionTitle }
    }
  }
  const added = new Date(doc.createdAt)
  return { label: doc.createdAt > 0 && Number.isFinite(added.getTime()) ? `入库：${localDay(added)}` : '' }
}

export function recallTimeLabel(doc?: KnowledgeDocument): string {
  if (!doc || !isLibraryFileType(doc.fileType)) return ''
  return fileTime(doc).label
}

/** 每次检索一份，只给已经过门槛的文档排先后。分数不变，非知识库条目不换位置。 */
export class RecallTime {
  private readonly target: string | null | undefined
  private readonly today: string
  private readonly cache = new Map<string, FileTime>()

  constructor(private readonly query: string, private readonly docs: ReadonlyMap<string, KnowledgeDocument>, now = new Date()) {
    this.target = queryPeriod(query, now)
    this.today = localDay(now)
  }

  private lookup(id: string): FileTime | undefined {
    const doc = this.docs.get(id)
    if (!doc || !isLibraryFileType(doc.fileType)) return undefined
    let time = this.cache.get(id)
    if (!time) {
      time = fileTime(doc)
      this.cache.set(id, time)
    }
    return time
  }

  label(id: string): string {
    return this.lookup(id)?.label ?? ''
  }

  /**
   * 小库里全文索引有时只返回先入库的版本。仅核对已过向量门槛、同目录且文件名或文首标题相同的不同版本。
   * 与命中版本对查询词的覆盖完全一致，才补到字面命中队尾；不靠日期本身补分。
   */
  async versionKeywords(
    vectors: SearchResult[], keywords: KeywordHit[], tokenize: (text: string) => Promise<string[]>,
  ): Promise<KeywordHit[]> {
    const versionKeys = (id: string) => {
      const doc = this.docs.get(id)
      const time = this.lookup(id)
      if (!doc || !time?.period) return []
      const folder = doc.folder ?? ''
      const keys = [JSON.stringify([folder, 'file', doc.filename.replace(calendarDate, '')])]
      if (time.versionTitle) keys.push(JSON.stringify([folder, 'title', time.versionTitle]))
      return keys
    }
    const seen = new Set<string>()
    const matched = new Map<string, KeywordHit[]>()
    const result = keywords.filter(hit => {
      const keys = versionKeys(hit.docId)
      if (!keys.length) return true
      if (seen.has(hit.id)) return false
      seen.add(hit.id)
      for (const key of keys) {
        const peers = matched.get(key)
        if (peers) peers.push(hit)
        else matched.set(key, [hit])
      }
      return true
    })
    if (!matched.size) return keywords
    const originalCount = result.length
    let terms: Promise<string[]> | undefined
    const coverageCache = new Map<string, string>()
    const coverage = async (hit: KeywordHit | SearchResult) => {
      const cached = coverageCache.get(hit.id)
      if (cached !== undefined) return cached
      terms ??= tokenize(this.query)
      const [query, tokens] = await Promise.all([terms, tokenize(hit.content)])
      const words = new Set(tokens)
      const matchedWords = query.filter(word => words.has(word)).join(' ')
      coverageCache.set(hit.id, matchedWords)
      return matchedWords
    }
    const matchesVersion = async (hit: SearchResult) => {
      for (const key of versionKeys(hit.docId)) {
        for (const peer of matched.get(key) ?? []) {
          if (this.lookup(peer.docId)?.period === this.lookup(hit.docId)?.period) continue
          const [words, peerWords] = await Promise.all([coverage(hit), coverage(peer)])
          if (words && words === peerWords) return true
        }
      }
      return false
    }
    for (const hit of vectors) {
      if (seen.has(hit.id) || !await matchesVersion(hit)) continue
      seen.add(hit.id)
      result.push({
        id: hit.id, docId: hit.docId, content: hit.content, score: 0,
        filename: hit.metadata.filename, hostId: hit.metadata.hostId ?? '', tags: hit.metadata.tags.join(','),
      })
    }
    return result.length === originalCount && originalCount === keywords.length ? keywords : result
  }

  /** 版本补全和扩大候选池只影响文件。其它类型保留原来入选的条目和位置。 */
  orderChunks(original: SearchResult[], candidates: SearchResult[], vectors: SearchResult[], limit: number): SearchResult[] {
    const slots = original.filter(hit => hit.score >= MIN_RRF_SCORE).slice(0, limit)
    const files = candidates.filter(hit => hit.score >= MIN_RRF_SCORE && this.lookup(hit.docId))
    const similarity = new Map(vectors.map(hit => [hit.id, hit.score]))
    const ranked = this.order(files, hit => similarity.get(hit.id) ?? 0)
    const result: SearchResult[] = []
    let next = 0
    for (const hit of slots) {
      if (!this.lookup(hit.docId)) result.push(hit)
      else if (next < ranked.length) result.push(ranked[next++])
    }
    return result.concat(ranked.slice(next, next + limit - result.length))
  }

  /** 用组首划界，避免相邻分差虽小、一路比较却把弱相关项推到最前。融合分近时原始语义分也要近。 */
  order<T extends { docId?: string; score: number }>(hits: T[], similarity?: (hit: T) => number): T[] {
    const target = this.target
    if (target === null || hits.length < 2) return hits
    const ordered = hits.slice()
    for (let start = 0; start < hits.length;) {
      let end = target ? hits.length : start + 1
      let low = similarity?.(hits[start]) ?? 0
      let high = low
      while (end < hits.length && hits[end].score >= hits[start].score * NEAR_SCORE_RATIO) {
        const value = similarity?.(hits[end]) ?? 0
        low = Math.min(low, value)
        high = Math.max(high, value)
        if (low < high * NEAR_SCORE_RATIO) break
        end++
      }
      const slots: number[] = []
      const choices: { hit: T; key: string }[] = []
      for (let i = start; i < end; i++) {
        const hit = hits[i]
        const time = hit.docId && this.lookup(hit.docId)
        if (!time) continue
        const period = time.period
        if (!target && !period) continue
        const recency = period && period <= this.today ? period : ''
        slots.push(i)
        choices.push({ hit, key: target ? (period?.startsWith(target) ? '1' : '0') : recency })
      }
      choices.sort((a, b) => a.key === b.key ? 0 : a.key > b.key ? -1 : 1)
      slots.forEach((slot, i) => { ordered[slot] = choices[i].hit })
      start = end
    }
    return ordered
  }

  /** 各路已按原始分数做过近分排序，融合后的名次分不能再当原始相似度用。 */
  preferTarget<T extends { docId: string; score: number }>(hits: T[]): T[] {
    return this.target ? this.order(hits) : hits
  }
}
