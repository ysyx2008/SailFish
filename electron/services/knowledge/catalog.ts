/**
 * 知识库目录与「目录印象」召回的纯逻辑。
 * 不碰向量库，也不改主机记忆 / 过往对话那条融合。
 */

import type { CardStatus } from './types'
import type { RecallTime } from './recall-time'

export class FolderPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FolderPathError'
  }
}

/** 每轮自动带到对话里的字数上限（印象 + 摘录一起算） */
export const RECALL_CHAR_BUDGET = 4000

/** 卡片向量命中的余弦下限。正文片段那条路的 0.6 不动，这是另一条路自己的数 */
export const CARD_SIMILARITY = 0.5

/** 目录名、文件名的余弦下限。短文本，和正文 0.6、说明 0.5 都分开 */
export const NAME_SIMILARITY = 0.45

/** 一轮里最多带几个对上的目录。只带目录本身，不带它下面的文件 */
export const MAX_FOLDER_IMPRESSIONS = 8

export const MAX_IMPRESSIONS = 30
export const MAX_KEYWORD_DOCS = 5
export const MIN_KEYWORD_SCORE = 1.2
export const MAX_EXCERPTS = 2
export const EXCERPT_CHARS = 800

const RRF_K = 60

export function isLibraryFileType(fileType: string | undefined): boolean {
  return fileType !== 'host-memory' && fileType !== 'conversation'
}

/** 人写的目录。空字符串表示放在根上。 */
export function normalizeFolder(raw: string): string {
  const parts = raw.split(/[/\\]+/).map(part => part.trim()).filter(Boolean)
  if (parts.some(part => part === '.' || part === '..')) {
    throw new FolderPathError('目录不能包含 . 或 ..')
  }
  if (parts.some(part => part.length > 80)) {
    throw new FolderPathError('每一级目录名不能超过 80 个字')
  }
  if (parts.length > 8) {
    throw new FolderPathError('目录最多 8 级')
  }
  return parts.join('/')
}

/** 老数据里写坏的目录当成根，不让加载失败 */
export function normalizeFolderSafe(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  try {
    return normalizeFolder(raw)
  } catch {
    return ''
  }
}

export function inFolder(folder: string, prefix: string): boolean {
  if (!prefix) return true
  return folder === prefix || folder.startsWith(`${prefix}/`)
}

/**
 * 这场对话显式给了范围就用它（含空字符串 = 全库）；
 * 没给过，才用设置里的范围。
 */
export function resolveRecallFolder(explicit: string | undefined, configured: string | undefined): string {
  if (explicit !== undefined) return explicit
  return configured || ''
}

export function displayPath(folder: string, filename: string): string {
  return folder ? `${folder}/${filename}` : filename
}

export interface KeywordChunk {
  docId: string
  score: number
  excerpt: string
}

export function bestKeywordPerDoc(chunks: KeywordChunk[], minScore: number, limit: number): KeywordChunk[] {
  const best = new Map<string, KeywordChunk>()
  for (const chunk of chunks) {
    const prev = best.get(chunk.docId)
    if (!prev || chunk.score > prev.score) best.set(chunk.docId, chunk)
  }
  return [...best.values()]
    .filter(chunk => chunk.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

export interface FusedDoc {
  docId: string
  score: number
  fromCard: boolean
  fromKeyword: boolean
  excerpt?: string
}

/** 只在档案召回这条路上按文档合并。公共的片段融合不走这里。 */
export function fuseByDocument(cardDocIds: string[], keyword: KeywordChunk[]): FusedDoc[] {
  const map = new Map<string, FusedDoc>()
  cardDocIds.forEach((docId, rank) => {
    const row = map.get(docId) ?? { docId, score: 0, fromCard: false, fromKeyword: false }
    row.score += 1 / (RRF_K + rank + 1)
    row.fromCard = true
    map.set(docId, row)
  })
  keyword.forEach((hit, rank) => {
    const row = map.get(hit.docId) ?? { docId: hit.docId, score: 0, fromCard: false, fromKeyword: false }
    row.score += 1 / (RRF_K + rank + 1)
    row.fromKeyword = true
    if (!row.excerpt) row.excerpt = hit.excerpt
    map.set(hit.docId, row)
  })
  return [...map.values()].sort((a, b) => b.score - a.score)
}

export interface ImpressionDoc {
  id: string
  filename: string
  folder: string
  cardStatus?: CardStatus
  cardSummary?: string
}

export interface CatalogNameHit {
  kind: 'file' | 'folder'
  score: number
  folder: string
  docId?: string
}

/**
 * 对上的目录只留下目录本身。文件只留下自己标题对上的那几份。
 * 范围外的不进这一个池子；当前范围自己那一级目录不再重复带出来。
 */
export interface NameIdentity {
  id: string
  text: string
  folder: string
}

/** 标题没变、目录变了，向量可以留用，但必须改记它所在的目录。 */
export function planNameVectorUpdates(
  desired: NameIdentity[],
  have: Map<string, { text: string; folder: string }>,
): { embed: string[]; reuse: string[]; stale: string[] } {
  const keep = new Set(desired.map(row => row.id))
  const embed: string[] = []
  const reuse: string[] = []
  for (const row of desired) {
    const prev = have.get(row.id)
    if (!prev || prev.text !== row.text) embed.push(row.id)
    else if (prev.folder !== row.folder) reuse.push(row.id)
  }
  const stale = [...have.keys()].filter(id => !keep.has(id))
  return { embed, reuse, stale }
}

export function pickCatalogNameHits(
  hits: CatalogNameHit[],
  scope: string,
  time?: RecallTime,
): { folders: string[]; fileIds: string[] } {
  const folders: string[] = []
  const fileIds: string[] = []
  const sorted = [...hits].sort((a, b) => b.score - a.score)
  for (const hit of time ? time.order(sorted) : sorted) {
    if (hit.kind === 'folder') {
      if (!hit.folder || hit.folder === scope) continue
      if (!inFolder(hit.folder, scope)) continue
      if (folders.length >= MAX_FOLDER_IMPRESSIONS) continue
      if (!folders.includes(hit.folder)) folders.push(hit.folder)
      continue
    }
    if (!hit.docId) continue
    if (!inFolder(hit.folder, scope)) continue
    if (fileIds.length >= MAX_IMPRESSIONS) continue
    if (!fileIds.includes(hit.docId)) fileIds.push(hit.docId)
  }
  return { folders, fileIds }
}

export function renderLibraryRecall(args: {
  fused: FusedDoc[]
  docs: Map<string, ImpressionDoc>
  excerpts: { docId: string; text: string }[]
  folders?: string[]
  charBudget?: number
  time?: RecallTime
}): string {
  const budget = args.charBudget ?? RECALL_CHAR_BUDGET
  function heading(doc: ImpressionDoc): string {
    const label = args.time?.label(doc.id)
    return `${displayPath(doc.folder, doc.filename)}（doc_id: ${doc.id}）${label ? ` · ${label}` : ''}`
  }
  const lines: string[] = [
    '按相关度从知识库翻到的线索。不是用户刚说的话。线索和下面的摘录不是全文。',
    '',
  ]
  let used = lines.join('\n').length
  let shown = 0

  for (const folder of args.folders ?? []) {
    if (shown >= MAX_FOLDER_IMPRESSIONS) break
    const block = `- 目录：${folder}`
    if (used + block.length + 1 > budget) break
    lines.push(block)
    used += block.length + 1
    shown++
  }

  for (const hit of args.fused) {
    if (shown >= MAX_IMPRESSIONS) break
    const doc = args.docs.get(hit.docId)
    if (!doc) continue
    const head = `- ${heading(doc)}`
    const bits = [head]
    if (doc.cardSummary) bits.push(`  ${doc.cardSummary}`)
    if (doc.cardStatus === 'stale') bits.push('  （说明还停在旧版，原文已更新）')
    const block = bits.join('\n')
    if (used + block.length + 1 > budget) break
    lines.push(block)
    used += block.length + 1
    shown++
  }

  if (shown === 0) return ''

  const excerpts: string[] = []
  const excerptHeading = '原文摘录：'
  used += excerptHeading.length + 3
  for (const excerpt of args.excerpts) {
    if (excerpts.length >= MAX_EXCERPTS) break
    const doc = args.docs.get(excerpt.docId)
    if (!doc) continue
    const room = budget - used - (excerpts.length ? 2 : 0)
    if (room < 80) break
    const text = excerpt.text.length > EXCERPT_CHARS ? `${excerpt.text.slice(0, EXCERPT_CHARS)}…` : excerpt.text
    const block = `### ${heading(doc)}\n${text}`
    if (block.length + 2 > room) {
      const sliced = block.slice(0, room)
      if (sliced.length < 80) break
      excerpts.push(sliced)
      used += sliced.length
      break
    }
    excerpts.push(block)
    used += block.length + (excerpts.length > 1 ? 2 : 0)
  }

  if (excerpts.length > 0) {
    lines.push('')
    lines.push(excerptHeading)
    lines.push(excerpts.join('\n\n'))
  }

  return lines.join('\n').trim()
}

export function folderPrefixes(folder: string): string[] {
  if (!folder) return []
  const parts = folder.split('/')
  const prefixes: string[] = []
  let acc = ''
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part
    prefixes.push(acc)
  }
  return prefixes
}

/** 显式记下的目录，加上文件所在位置，展开成能看见的整棵树 */
export function visibleFolders(explicit: string[], docFolders: string[]): string[] {
  const set = new Set<string>()
  for (const folder of [...explicit, ...docFolders]) {
    for (const prefix of folderPrefixes(folder)) set.add(prefix)
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh'))
}

/** 目录里还有文件就要先问。空目录没有可误删的文件。 */
export function folderDeleteNeedsConfirm(
  docs: { folder: string }[],
  folder: string,
): boolean {
  return docs.some(doc => inFolder(doc.folder || '', folder))
}

export interface FolderDocRef {
  id: string
  filename: string
  folder: string
}

export interface FolderRenamePlan {
  explicit: string[]
  updates: { id: string; folder: string }[]
}

/** 给目录改名。目标处已经有东西，或改完会有两份同名文件，就不改。 */
export function planFolderRename(
  explicit: string[],
  docs: FolderDocRef[],
  from: string,
  to: string,
): FolderRenamePlan {
  const source = normalizeFolder(from)
  const dest = normalizeFolder(to)
  if (!source) throw new FolderPathError('不能给根目录改名')
  if (!dest) throw new FolderPathError('目标目录不能是根')
  if (dest === source || dest.startsWith(`${source}/`)) {
    throw new FolderPathError('不能把目录挪到它自己里面')
  }
  const outside = [...explicit, ...docs.map(doc => doc.folder)].filter(folder => folder && !inFolder(folder, source))
  if (outside.some(folder => folder === dest || folder.startsWith(`${dest}/`))) {
    throw new FolderPathError('目标目录已经有东西')
  }
  const nextDocs = docs.map(doc => {
    if (doc.folder === source) return { ...doc, folder: dest }
    if (doc.folder.startsWith(`${source}/`)) {
      return { ...doc, folder: dest + doc.folder.slice(source.length) }
    }
    return doc
  })
  const seen = new Set<string>()
  for (let index = 0; index < nextDocs.length; index++) {
    const before = docs[index].folder
    if (before !== source && !before.startsWith(`${source}/`)) continue
    const doc = nextDocs[index]
    const key = `${doc.folder}\0${doc.filename}`
    if (seen.has(key)) throw new FolderPathError('改名后会有两份同名文件在同一目录')
    seen.add(key)
  }
  const updates = nextDocs
    .filter((doc, index) => doc.folder !== docs[index].folder)
    .map(doc => ({ id: doc.id, folder: doc.folder }))
  const nextExplicit = explicit.map(folder => {
    if (folder === source) return dest
    if (folder.startsWith(`${source}/`)) return dest + folder.slice(source.length)
    return folder
  })
  if (!nextExplicit.includes(dest)) nextExplicit.push(dest)
  return { explicit: [...new Set(nextExplicit)], updates }
}

export interface LiteralDoc {
  id: string
  filename: string
  folder: string
  summary?: string
}

export interface LiteralBodyHit {
  docId: string
  content: string
  score: number
}

export type LiteralRow =
  | { kind: 'folder'; folder: string }
  | { kind: 'file'; id: string; filename: string; folder: string; summary?: string; excerpt?: string }
  | { kind: 'excerpt'; id: string; filename: string; folder: string; excerpt: string }

function containsEveryToken(haystack: string, tokens: string[]): boolean {
  const text = haystack.toLowerCase()
  return tokens.every(token => text.includes(token))
}

/**
 * 字面查找：目录、文件名、正文片段合成一份有上限的结果。
 * 目录只留目录本身。文件名对上的不因为正文没对上就丢掉；正文也对上时，摘录附在这一条上。
 */
export function assembleLiteralSearch(input: {
  tokens: string[]
  folders: string[]
  docs: LiteralDoc[]
  body: LiteralBodyHit[]
  limit: number
}): LiteralRow[] {
  const tokens = input.tokens.map(token => token.trim().toLowerCase()).filter(Boolean)
  if (tokens.length === 0) return []
  const limit = Math.max(1, input.limit)
  const rows: LiteralRow[] = []

  for (const folder of input.folders) {
    if (!folder || !containsEveryToken(folder, tokens)) continue
    rows.push({ kind: 'folder', folder })
    if (rows.length >= limit) return rows
  }

  const bodyByDoc = new Map<string, LiteralBodyHit>()
  for (const hit of input.body) {
    const prev = bodyByDoc.get(hit.docId)
    if (!prev || hit.score > prev.score) bodyByDoc.set(hit.docId, hit)
  }

  const named = new Set<string>()
  for (const doc of input.docs) {
    if (!containsEveryToken(doc.filename, tokens)) continue
    named.add(doc.id)
    const body = bodyByDoc.get(doc.id)
    rows.push({
      kind: 'file',
      id: doc.id,
      filename: doc.filename,
      folder: doc.folder,
      summary: doc.summary,
      excerpt: body?.content,
    })
    if (rows.length >= limit) return rows
  }

  const docById = new Map(input.docs.map(doc => [doc.id, doc]))
  const excerpts = [...bodyByDoc.values()]
    .filter(hit => !named.has(hit.docId) && docById.has(hit.docId))
    .sort((a, b) => b.score - a.score)
  for (const hit of excerpts) {
    const doc = docById.get(hit.docId)!
    rows.push({
      kind: 'excerpt',
      id: doc.id,
      filename: doc.filename,
      folder: doc.folder,
      excerpt: hit.content,
    })
    if (rows.length >= limit) return rows
  }
  return rows
}

/** prefix 的直属下级目录（folders 是整棵树上所有看得见的目录） */
function childFolders(folders: string[], prefix: string): string[] {
  const head = prefix ? `${prefix}/` : ''
  return folders
    .filter(folder => folder.startsWith(head) && folder.length > head.length && !folder.slice(head.length).includes('/'))
    .sort((a, b) => a.localeCompare(b, 'zh'))
}

/**
 * 列一个目录，只给这一层：直属下级目录（写明里面一共多少份文件）+ 直属文件。
 * docs 是这个目录及其下级里的全部档案。目录不存在由调用方先拦住。
 */
export function formatCatalog(
  docs: ImpressionDoc[],
  prefix: string,
  folders: string[],
  limit = 200,
): string {
  const subfolders = childFolders(folders, prefix)
  const files = docs
    .filter(doc => doc.folder === prefix)
    .sort((a, b) => a.filename.localeCompare(b.filename, 'zh'))
  const where = prefix ? `「${prefix}」` : '知识库'
  if (subfolders.length === 0 && files.length === 0) {
    return prefix ? `${where}是空目录，里面还没有文件。` : '知识库里还没有文档。'
  }

  const sections: string[] = []
  if (subfolders.length > 0) {
    const lines = subfolders.map(folder => {
      const count = docs.filter(doc => inFolder(doc.folder, folder)).length
      return `- ${folder}/（${count > 0 ? `一共 ${count} 份文件` : '还没有文件'}）`
    })
    sections.push(`下级目录：\n${lines.join('\n')}`)
  }
  if (files.length > 0) {
    const visible = files.slice(0, limit)
    const lines = visible.map(doc => {
      const summary = doc.cardSummary ? `\n  ${doc.cardSummary}` : ''
      const stale = doc.cardStatus === 'stale' ? '\n  （说明还停在旧版）' : ''
      return `- ${displayPath(doc.folder, doc.filename)}（doc_id: ${doc.id}）${summary}${stale}`
    })
    const more = files.length > limit ? `\n\n还有 ${files.length - limit} 份没有列出。` : ''
    sections.push(`${where}里直属的文件：\n${lines.join('\n')}${more}`)
  } else {
    sections.push(`${where}里没有直属的文件。`)
  }
  return sections.join('\n\n')
}

export const FOLDER_TREE_LIMIT = 1000

/**
 * 把 prefix 下所有层级的目录列出来，只列目录，每个写里面一共多少份文件。
 * 目录不存在由调用方先拦住。
 */
export function formatFolderTree(
  docs: { folder: string }[],
  prefix: string,
  folders: string[],
  limit = FOLDER_TREE_LIMIT,
): string {
  const head = prefix ? `${prefix}/` : ''
  const inside = folders
    .filter(folder => folder.startsWith(head) && folder.length > head.length)
    .sort((a, b) => a.localeCompare(b, 'zh'))
  const where = prefix ? `「${prefix}」` : '知识库'
  if (inside.length === 0) return `${where}下面没有目录。`

  const counts = new Map<string, number>()
  for (const doc of docs) {
    for (const path of folderPrefixes(doc.folder || '')) {
      counts.set(path, (counts.get(path) ?? 0) + 1)
    }
  }
  const lines = inside.slice(0, limit).map(folder => {
    const count = counts.get(folder) ?? 0
    return `- ${folder}/（${count > 0 ? `一共 ${count} 份文件` : '还没有文件'}）`
  })
  const more = inside.length > limit ? `\n\n还有 ${inside.length - limit} 个目录没有列出。` : ''
  return `${where}下面共 ${inside.length} 个目录：\n${lines.join('\n')}${more}`
}

export function capChunkText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}
