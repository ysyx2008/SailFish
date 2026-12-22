import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MAX_IMPRESSIONS, pickCatalogNameHits, renderLibraryRecall } from '../catalog'
import { RecallTime, recallTimeLabel } from '../recall-time'
import type { KnowledgeDocument, SearchResult } from '../types'

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn() } }))

const now = new Date(2026, 0, 31, 0, 15)
function file(filename: string, content = '', fileType = 'md'): KnowledgeDocument {
  return {
    id: filename, filename, content, fileType, fileSize: content.length, tags: [], chunkCount: 1,
    createdAt: new Date(2024, 11, 15, 23, 59).getTime(), updatedAt: now.getTime(),
  }
}

function rank(query: string, files: KnowledgeDocument[], scores?: number[]) {
  const time = new RecallTime(query, new Map(files.map(doc => [doc.id, doc])), now)
  const hits = files.map((doc, i) => ({ docId: doc.id, score: scores?.[i] ?? 0.8 }))
  return time.order(hits).map(hit => hit.docId)
}

describe('资料时间不等于整理知识库的时间', () => {
  it.each([
    ['2024 年销售办法.md', '文件名标注：2024'],
    ['月报_2025-12.pdf', '文件名标注：2025-12'],
    ['2024年2月29日纪要.md', '文件名标注：2024-02-29'],
    ['纪要_20241231.docx', '文件名标注：2024-12-31'],
    ['规划2024-2026.md', '入库：2024-12-15'],
    ['2025年3月至5月汇总.md', '入库：2024-12-15'],
    ['2025-02-29.pdf', '入库：2024-12-15'],
    ['设备ID2025123456.md', '入库：2024-12-15'],
  ])('%s → %s', (name, label) => {
    expect(recallTimeLabel(file(name))).toBe(label)
  })

  it('可用文首标题与日期行，不拿普通正文、更新时间或其他类型的时间猜版本', () => {
    expect(recallTimeLabel(file('办法.md', '# 2025 年销售办法'))).toBe('文首标注：2025')
    expect(recallTimeLabel(file('会议.md', '会议纪要\n日期：2025/12/3'))).toBe('文首标注：2025-12-03')
    expect(recallTimeLabel(file('办法.md', '本办法替代 2020 年的规定'))).toBe('入库：2024-12-15')
    expect(recallTimeLabel(file('2026.md', '', 'host-memory'))).toBe('')
    expect(recallTimeLabel(file('2026.md', '', 'conversation'))).toBe('')
  })
})

describe('时间只在已有候选内起作用', () => {
  const files = ['2024年办法', '2026年办法', '2025-12办法'].map(name => file(name))
  it('近分优先新版本，不跨越明显的相关度差距或把未来版本提上来', () => {
    expect(rank('销售', files, [1, 0.97, 0.94])).toEqual(['2026年办法', '2024年办法', '2025-12办法'])
    expect(rank('销售', files, [1, 0.7, 0.69])[0]).toBe('2024年办法')
    expect(rank('销售', [...files, file('2027年办法')])[0]).toBe('2026年办法')
    expect(rank('销售', [file('2027年办法'), ...files])[0]).toBe('2026年办法')
  })

  it.each(['去年', '上个月', '去年12月', '2025 年 12 月', '2025-12', 'last month'])(
    '跨年查询「%s」先给对应时期，保留其他结果', when => {
      expect(rank(`${when}销售`, files, [1, 0.94, 0.65])).toEqual(['2025-12办法', '2024年办法', '2026年办法'])
    })

  it('多个时期、无匹配或文件粒度不足不专挑新版', () => {
    for (const query of ['对比去年和今年', '对比2025年12月和3月', '2020 年', '2026 年 1 月']) {
      expect(rank(query, files)).toEqual(files.map(doc => doc.id))
    }
  })

  it('不挪动主机记忆和对话，也不按入库先后给无日期的文件排序', () => {
    const mixed = [files[0], file('对话', '', 'conversation'), file('记忆', '', 'host-memory'), files[1]]
    expect(rank('今年', mixed)).toEqual(['2026年办法', '对话', '记忆', '2024年办法'])
    expect(rank('资料', [file('旧'), { ...file('新'), createdAt: now.getTime() }])).toEqual(['旧', '新'])
  })

  it('增量全文索引漏掉同系列的版本时，只补同目录、同名且命中相同查询词的片段', async () => {
    const docs = [file('2024年办法'), file('2025年办法'), file('2026年办法'), file('2025年通知'),
      { ...file('2023年办法'), folder: '其他' }]
    const time = new RecallTime('销售 提成', new Map(docs.map(doc => [doc.id, doc])), now)
    const vectors = docs.map((doc, i): SearchResult => ({
      docId: doc.id, id: String(i), content: i === 2 ? '销售' : '销售 提成', source: 'local', score: 0.8,
      metadata: { filename: doc.filename, tags: [], startOffset: 0, endOffset: 5 },
    }))
    const first = { ...vectors[0], filename: docs[0].filename, hostId: '', tags: '' }
    const results = await time.versionKeywords(vectors, [first, first], async text => text.split(' '))
    expect(results.map(r => r.id)).toEqual(['0', '1'])
  })

  it('按文首标题补回异名版本，不把同词、跨目录、日期冲突或只有日期的文件串起来', async () => {
    const docs = [
      file('旧.md', '# 2024 年销售办法'),
      file('中.md', '## 2025年销售办法'),
      file('新.md', '# 销售办法\n日期：2026'),
      file('另一份.md', '# 2025 年销售通知'),
      { ...file('副本.md', '# 2025 年销售办法'), folder: '其他' },
      file('2026年通知.md', '# 2025 年销售办法'),
      file('缺词.md', '# 2025 年销售办法'),
      file('同期.md', '# 2024 年销售办法'),
      file('甲.md', '# 2024 年'),
      file('乙.md', '# 2025 年'),
      file('门店.md', '# 日期：2024 年'),
      file('电商.md', '# 日期：2025 年'),
    ]
    const time = new RecallTime('销售 提成', new Map(docs.map(doc => [doc.id, doc])), now)
    const vectors = docs.map((doc): SearchResult => ({
      docId: doc.id, id: doc.id, content: doc.filename === '缺词.md' ? '销售' : '销售 提成', source: 'local', score: 0.8,
      metadata: { filename: doc.filename, tags: [], startOffset: 0, endOffset: 5 },
    }))
    const keywords = [vectors[0], vectors[8], vectors[10]].map(hit => ({ ...hit, filename: hit.id, hostId: '', tags: '' }))
    const results = await time.versionKeywords(vectors, keywords, async text => text.split(' '))
    expect(results.map(r => r.id)).toEqual(['旧.md', '甲.md', '门店.md', '中.md', '新.md'])
  })

  it('只取一条也能选到第十个文件；按主机过滤不能让扩池带入额外记忆', async () => {
    const { app } = await import('electron')
    const { VectorStorage } = await import('../storage')
    const dir = mkdtempSync(join(tmpdir(), 'recall-pool-'))
    try {
      vi.mocked(app.getPath).mockReturnValue(dir)
      const storage = new VectorStorage()
      const docs = Array.from({ length: 10 }, (_, i) => file(`${2017 + i}年办法.md`))
      docs.push(file('主机记忆', '', 'host-memory'))
      const rows = docs.map((doc, i) => ({
        id: doc.id, docId: doc.id, filename: doc.filename, hostId: i < 10 ? 'B' : 'A',
        content: '销售', tags: '', _distance: 0.2, score: 1,
      }))
      // 只替换底层查询，保留实际筛选、融合、排序和截断。
      const table = {
        vectorSearch: () => table, distanceType: () => table,
        limit: (n: number) => ({ toArray: async () => rows.slice(0, n) }),
      }
      Object.assign(storage, { table })
      vi.spyOn(storage, 'keywordSearch').mockImplementation(async (_, n, options) =>
        rows.filter(row => row.hostId === options?.hostId).slice(0, n))
      const query = '今年销售'
      const time = new RecallTime(query, new Map(docs.map(doc => [doc.id, doc])), now)
      const search = (hostId: string) => storage.hybridSearch(query, [1], { hostId, limit: 1 }, time)
      expect((await search('B')).map(hit => hit.docId)).toEqual(['2026年办法.md'])
      expect(await search('A')).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('融合名次接近但语义相差大不换序；指定时期补回的版本不能挤走主机记忆', () => {
    const docs = [...files, file('主机', '', 'host-memory')]
    const index = new Map(docs.map(doc => [doc.id, doc]))
    const [old, fresh, , host] = docs.map((doc, i): SearchResult => ({
      docId: doc.id, id: String(i), content: '', source: 'local', score: 0.032,
      metadata: { filename: doc.filename, tags: [], startOffset: 0, endOffset: 0 },
    }))
    const vectors = [{ ...old, score: 0.95 }, { ...fresh, score: 0.5 }]
    const ordinary = new RecallTime('销售', index, now)
    expect(ordinary.orderChunks([old, fresh], [old, fresh], vectors, 1)).toEqual([old])
    const targeted = new RecallTime('今年销售', index, now)
    expect(targeted.orderChunks([old, host], [old, fresh, host], vectors, 2)).toEqual([fresh, host])
  })

  it('先选时间再截断文件名单；日期和两段摘录一起算预算', () => {
    const docs = Array.from({ length: MAX_IMPRESSIONS }, (_, i) => file(`普通资料-${i}`)).concat(files)
    const time = new RecallTime('去年销售', new Map(docs.map(doc => [doc.id, doc])), now)
    const hits = docs.map(doc => ({ kind: 'file' as const, folder: '', docId: doc.id, score: 0.8 }))
    const { fileIds } = pickCatalogNameHits(hits, '', time)
    expect(fileIds[0]).toBe('2025-12办法')
    const docId = fileIds[0]
    const body = renderLibraryRecall({
      time, charBudget: 320,
      docs: new Map([[docId, { id: docId, filename: docId, folder: '' }]]),
      fused: [{ docId, score: 1, fromCard: true, fromKeyword: false }],
      excerpts: [{ docId, text: '短' }, { docId, text: '长'.repeat(500) }],
    })
    expect(body).toContain('文件名标注：2025-12')
    expect(body).toContain('长')
    expect(body.length).toBeLessThanOrEqual(320)
  })
})
