import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sft-todo-store-${Date.now()}`)

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return mockUserData
      throw new Error(`unexpected getPath: ${name}`)
    },
  },
}))

import {
  applyTodoUpdate,
  createTodoItem,
  emptyStore,
  getTodoStorePath,
  hasLegacyTodoMd,
  loadStore,
  normalizeStore,
  resetWriteQueueForTest,
  saveStore,
} from '../store'
import { ensureAgentWorkspaceDirs } from '../../../tools/file'

describe('todo store', () => {
  beforeEach(() => {
    fs.rmSync(mockUserData, { recursive: true, force: true })
    fs.mkdirSync(mockUserData, { recursive: true })
    ensureAgentWorkspaceDirs()
    resetWriteQueueForTest()
  })

  afterEach(() => {
    fs.rmSync(mockUserData, { recursive: true, force: true })
  })

  it('loadStore returns empty when file missing', () => {
    const store = loadStore()
    expect(store.version).toBe(1)
    expect(store.todos).toEqual([])
  })

  it('saveStore then loadStore roundtrips', async () => {
    const item = createTodoItem({ title: '写周报', dueDate: '2026-07-20', priority: 'high' })
    const store = emptyStore()
    store.todos.push(item)
    await saveStore(store)

    expect(fs.existsSync(getTodoStorePath())).toBe(true)
    const loaded = loadStore()
    expect(loaded.todos).toHaveLength(1)
    expect(loaded.todos[0].title).toBe('写周报')
    expect(loaded.todos[0].priority).toBe('high')
    expect(loaded.todos[0].createdAt).toBeTruthy()
  })

  it('normalizeStore recovers bad status and missing ids', () => {
    const normalized = normalizeStore({
      todos: [
        { title: 'a', status: 'bogus' },
        { id: 'x', title: '  ', status: 'pending' },
        { id: 'ok', title: 'b', status: 'completed', createdAt: '2026-01-01T00:00:00.000Z' },
      ],
    })
    expect(normalized.todos).toHaveLength(2)
    expect(normalized.todos[0].status).toBe('pending')
    expect(normalized.todos[0].id).toBeTruthy()
    expect(normalized.todos[1].completedAt).toBeTruthy()
  })

  it('bad JSON falls back to empty store', () => {
    fs.writeFileSync(getTodoStorePath(), '{not-json', 'utf-8')
    const store = loadStore()
    expect(store.todos).toEqual([])
  })

  it('applyTodoUpdate sets and clears completedAt', () => {
    const item = createTodoItem({ title: 't' })
    const done = applyTodoUpdate(item, { status: 'completed' })
    expect(done.status).toBe('completed')
    expect(done.completedAt).toBeTruthy()
    const reopen = applyTodoUpdate(done, { status: 'pending' })
    expect(reopen.status).toBe('pending')
    expect(reopen.completedAt).toBeUndefined()
  })

  it('hasLegacyTodoMd detects TODO.md', () => {
    expect(hasLegacyTodoMd()).toBe(false)
    fs.writeFileSync(path.join(mockUserData, 'agent-workspace', 'TODO.md'), '- [ ] old', 'utf-8')
    expect(hasLegacyTodoMd()).toBe(true)
  })

  it('normalizeStore keeps journal and sources, drops invalid', () => {
    const normalized = normalizeStore({
      todos: [{
        id: 'ok',
        title: '有出处',
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
        journal: [
          { kind: 'scheduled', start: '2026-08-18T14:00:00.000Z', end: '2026-08-18T15:00:00.000Z' },
          { kind: 'progress' },
          { kind: 'bogus', note: 'x' },
        ],
        sources: [
          { kind: 'conversation', sessionId: 'sess-1' },
          { kind: 'file' },
          { kind: 'url', url: 'https://example.com' },
        ],
      }],
    })
    expect(normalized.todos[0].journal).toHaveLength(1)
    expect(normalized.todos[0].journal?.[0].kind).toBe('scheduled')
    expect(normalized.todos[0].sources).toHaveLength(2)
    expect(normalized.todos[0].sources?.map(s => s.kind).sort()).toEqual(['conversation', 'url'])
  })

  it('serializes concurrent saves', async () => {
    const a = emptyStore()
    a.todos.push(createTodoItem({ title: 'one' }))
    const b = emptyStore()
    b.todos.push(createTodoItem({ title: 'two' }))
    b.todos.push(createTodoItem({ title: 'three' }))
    await Promise.all([saveStore(a), saveStore(b)])
    const loaded = loadStore()
    expect(loaded.todos.length).toBeGreaterThanOrEqual(1)
    expect(loaded.todos.every(t => t.title)).toBe(true)
  })

  it('supports updating and removing scheduled journal entries without affecting progress entries', async () => {
    const { getTodoService } = await import('../store')
    const svc = getTodoService()
    const item = await svc.create({ title: '写季度总结' })

    const withSlot1 = await svc.appendJournal(item.id, {
      kind: 'scheduled',
      start: '2026-12-15T09:00:00.000Z',
      end: '2026-12-15T10:00:00.000Z',
    })
    const withSlot2 = await svc.appendJournal(item.id, {
      kind: 'scheduled',
      start: '2026-12-16T14:00:00.000Z',
      end: '2026-12-16T15:30:00.000Z',
    })
    const withProgress = await svc.appendJournal(item.id, {
      kind: 'progress',
      note: '已起草大纲',
    })

    const slot1Id = withSlot1!.journal![0].id
    const slot2Id = withSlot2!.journal![1].id
    const progressId = withProgress!.journal![2].id

    // 更新 slot1 的时间并绑定日历出处
    const updated = await svc.updateJournal(item.id, slot1Id, {
      start: '2026-12-15T10:30:00.000Z',
      end: '2026-12-15T12:00:00.000Z',
      calendarId: 'https://cal.example/work/',
      eventId: 'ev-999',
    })
    expect(updated?.journal?.find(j => j.id === slot1Id)).toMatchObject({
      start: '2026-12-15T10:30:00.000Z',
      end: '2026-12-15T12:00:00.000Z',
      calendarId: 'https://cal.example/work/',
      eventId: 'ev-999',
    })

    // 非 scheduled 条目不允许通过 updateJournal / removeJournal 改动
    expect(await svc.updateJournal(item.id, progressId, { start: '2026-12-15T10:00:00.000Z' })).toBeNull()
    expect(await svc.removeJournal(item.id, progressId)).toBeNull()

    // 删除 slot2 后，slot1 和 progress 完好保留
    const afterRemove = await svc.removeJournal(item.id, slot2Id)
    expect(afterRemove?.journal?.map(j => j.id)).toEqual([slot1Id, progressId])
  })
})
