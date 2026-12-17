import { describe, expect, it } from 'vitest'
import type { TodoItem } from '@sailfish/shared-types'
import {
  DONE_INITIAL_IN_ALL,
  DONE_INITIAL_IN_COMPLETED,
  DONE_PAGE_SIZE,
  matchesTodoQuery,
  parseDueDateForDisplay,
  sliceDoneItems,
} from '../todo-filter'

function makeTodo(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 'todo-1',
    title: '整理季度财务周报',
    status: 'pending',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...overrides,
  }
}

describe('matchesTodoQuery', () => {
  it('matches everything when query is empty or whitespace', () => {
    const item = makeTodo()
    expect(matchesTodoQuery(item, '')).toBe(true)
    expect(matchesTodoQuery(item, '   ')).toBe(true)
  })

  it('matches title, description, and tags case-insensitively', () => {
    const item = makeTodo({
      title: 'Fix Login Bug',
      description: 'Investigate OAuth token refresh',
      tags: ['Backend', 'Auth'],
    })
    expect(matchesTodoQuery(item, 'login')).toBe(true)
    expect(matchesTodoQuery(item, 'oauth')).toBe(true)
    expect(matchesTodoQuery(item, 'backend')).toBe(true)
    expect(matchesTodoQuery(item, 'frontend')).toBe(false)
  })

  it('requires all whitespace-separated terms to match (AND)', () => {
    const item = makeTodo({
      title: '整理季度财务周报',
      tags: ['财务', 'Q4'],
    })
    expect(matchesTodoQuery(item, '周报 q4')).toBe(true)
    expect(matchesTodoQuery(item, '周报 Q3')).toBe(false)
  })

  it('matches progress journal notes and source metadata', () => {
    const item = makeTodo({
      journal: [
        {
          id: 'j1',
          kind: 'progress',
          note: '已找法务确认合同条款',
          createdAt: '2026-12-02T08:00:00.000Z',
        },
      ],
      sources: [
        {
          id: 's1',
          kind: 'email',
          from: 'alice@example.com',
          subject: '采购审批单',
          createdAt: '2026-12-01T08:00:00.000Z',
        },
      ],
    })
    expect(matchesTodoQuery(item, '法务')).toBe(true)
    expect(matchesTodoQuery(item, 'alice@example.com')).toBe(true)
    expect(matchesTodoQuery(item, '采购审批')).toBe(true)
  })
})

describe('sliceDoneItems', () => {
  it('returns all items when length is within limit', () => {
    const items = Array.from({ length: 5 }, (_, i) => makeTodo({ id: `id-${i}` }))
    const res = sliceDoneItems(items, 20)
    expect(res.visible).toHaveLength(5)
    expect(res.remaining).toBe(0)
    expect(res.hasMore).toBe(false)
  })

  it('slices items and computes remaining count when exceeding limit', () => {
    const items = Array.from({ length: 80 }, (_, i) => makeTodo({ id: `id-${i}` }))
    const first = sliceDoneItems(items, DONE_INITIAL_IN_ALL)
    expect(first.visible).toHaveLength(DONE_INITIAL_IN_ALL)
    expect(first.remaining).toBe(80 - DONE_INITIAL_IN_ALL)
    expect(first.hasMore).toBe(true)

    const next = sliceDoneItems(items, DONE_INITIAL_IN_ALL + DONE_PAGE_SIZE)
    expect(next.visible).toHaveLength(DONE_INITIAL_IN_ALL + DONE_PAGE_SIZE)
    expect(next.remaining).toBe(80 - DONE_INITIAL_IN_ALL - DONE_PAGE_SIZE)
    expect(next.hasMore).toBe(true)

    const all = sliceDoneItems(items, DONE_INITIAL_IN_COMPLETED + DONE_PAGE_SIZE * 2)
    expect(all.visible).toHaveLength(80)
    expect(all.remaining).toBe(0)
    expect(all.hasMore).toBe(false)
  })
})

describe('parseDueDateForDisplay', () => {
  it('parses YYYY-MM-DD as local calendar date without UTC shift', () => {
    const d = parseDueDateForDisplay('2026-12-18')
    expect(d).not.toBeNull()
    expect(d!.getFullYear()).toBe(2026)
    expect(d!.getMonth()).toBe(11)
    expect(d!.getDate()).toBe(18)
  })

  it('rejects invalid calendar dates and parses ISO timestamps', () => {
    expect(parseDueDateForDisplay('2026-02-31')).toBeNull()
    expect(parseDueDateForDisplay('not-a-date')).toBeNull()
    const iso = parseDueDateForDisplay('2026-12-18T10:30:00.000Z')
    expect(iso).not.toBeNull()
    expect(iso!.toISOString()).toBe('2026-12-18T10:30:00.000Z')
  })
})
