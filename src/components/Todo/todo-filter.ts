import type { TodoItem } from '@sailfish/shared-types'

/** 「全部」视图下已完成分区默认显示条数 */
export const DONE_INITIAL_IN_ALL = 20

/** 「已完成」视图下默认显示条数 */
export const DONE_INITIAL_IN_COMPLETED = 30

/** 每次点击「显示更多」追加的条数 */
export const DONE_PAGE_SIZE = 30

/**
 * 判断一条待办是否命中搜索关键词。
 * 空格分隔的多个词按 AND 匹配（忽略大小写），覆盖标题、备注、标签、进展日志与出处。
 */
export function matchesTodoQuery(item: TodoItem, rawQuery: string): boolean {
  const trimmed = rawQuery.trim().toLowerCase()
  if (!trimmed) return true

  const terms = trimmed.split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true

  const parts: string[] = [item.title]
  if (item.description) parts.push(item.description)
  if (item.tags?.length) parts.push(item.tags.join(' '))
  if (item.journal?.length) {
    for (const entry of item.journal) {
      if (entry.kind === 'progress' && entry.note) {
        parts.push(entry.note)
      }
    }
  }
  if (item.sources?.length) {
    for (const source of item.sources) {
      if (source.label) parts.push(source.label)
      if (source.subject) parts.push(source.subject)
      if (source.from) parts.push(source.from)
      if (source.path) parts.push(source.path)
      if (source.url) parts.push(source.url)
    }
  }

  const haystack = parts.join('\n').toLowerCase()
  return terms.every(term => haystack.includes(term))
}

export interface SlicedDoneItems {
  visible: TodoItem[]
  remaining: number
  hasMore: boolean
}

/** 按当前可见条数裁剪已完成列表 */
export function sliceDoneItems(items: TodoItem[], visibleCount: number): SlicedDoneItems {
  const limit = Math.max(0, visibleCount)
  if (items.length <= limit) {
    return {
      visible: items,
      remaining: 0,
      hasMore: false,
    }
  }
  return {
    visible: items.slice(0, limit),
    remaining: items.length - limit,
    hasMore: true,
  }
}
