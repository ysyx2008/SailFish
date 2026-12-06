import { describe, expect, it, vi } from 'vitest'
import { FlattenGroupCache, flattenGroupKeysEqual } from './flatten-group-cache'

interface FakeStep { id: string; content: string }
interface FakeGroup { id: string; steps: FakeStep[]; finalResult?: string }
interface FakeItem { id: string; size: number }

/** 按 useAgentMode 的用法模拟：指纹 = 组标量 + 步骤对象引用序列 */
function keyOf(group: FakeGroup, foldEnabled: boolean): unknown[] {
  return [group.finalResult, foldEnabled, group.steps.length, ...group.steps]
}

function makeEmitSpy() {
  return vi.fn((group: FakeGroup): FakeItem[] =>
    group.steps.map(s => ({ id: s.id, size: s.content.length })),
  )
}

function flattenWithCache(
  groups: FakeGroup[],
  cache: FlattenGroupCache<FakeItem>,
  emit: (g: FakeGroup) => FakeItem[],
  foldEnabled = true,
): FakeItem[] {
  const out: FakeItem[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    seen.add(group.id)
    const key = keyOf(group, foldEnabled)
    const hit = cache.get(group.id, key)
    if (hit) {
      out.push(...hit)
      continue
    }
    const items = emit(group)
    cache.set(group.id, key, items)
    out.push(...items)
  }
  cache.prune(seen)
  return out
}

function flattenWithoutCache(groups: FakeGroup[], emit: (g: FakeGroup) => FakeItem[]): FakeItem[] {
  return groups.flatMap(g => emit(g))
}

const step = (id: string, content: string): FakeStep => ({ id, content })

describe('flattenGroupKeysEqual', () => {
  it('长度或任一项不同都不相等', () => {
    const s = step('a', 'x')
    expect(flattenGroupKeysEqual([1, s], [1, s])).toBe(true)
    expect(flattenGroupKeysEqual([1, s], [1, step('a', 'x')])).toBe(false)
    expect(flattenGroupKeysEqual([1], [1, 2])).toBe(false)
  })
})

describe('FlattenGroupCache（按 useAgentMode 的用法）', () => {
  it('未变的组第二次直接命中，不再重算', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emit = makeEmitSpy()
    const groups = [
      { id: 'g1', steps: [step('s1', 'aaa')] },
      { id: 'g2', steps: [step('s2', 'b')] },
    ]
    flattenWithCache(groups, cache, emit)
    expect(emit).toHaveBeenCalledTimes(2)
    flattenWithCache(groups, cache, emit)
    expect(emit).toHaveBeenCalledTimes(2)
  })

  it('只有被替换步骤的组重算，其余组复用', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emit = makeEmitSpy()
    const g1 = { id: 'g1', steps: [step('s1', 'aaa')] }
    const g2 = { id: 'g2', steps: [step('s2', 'b')] }
    flattenWithCache([g1, g2], cache, emit)
    emit.mockClear()
    // 流式更新：g2 的步骤被不可变替换成新对象（内容变长），g1 不动
    const g2Next = { id: 'g2', steps: [step('s2', 'bbbb')] }
    const out = flattenWithCache([g1, g2Next], cache, emit)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0].id).toBe('g2')
    expect(out).toEqual([{ id: 's1', size: 3 }, { id: 's2', size: 4 }])
  })

  it('组标量（finalResult）变化时该组重算', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emit = makeEmitSpy()
    const g = { id: 'g1', steps: [step('s1', 'x')] }
    flattenWithCache([g], cache, emit)
    emit.mockClear()
    flattenWithCache([{ ...g, finalResult: 'done' }], cache, emit)
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('开关量（折叠开关）变化时全组重算', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emit = makeEmitSpy()
    const groups = [{ id: 'g1', steps: [step('s1', 'x')] }]
    flattenWithCache(groups, cache, emit, true)
    emit.mockClear()
    flattenWithCache(groups, cache, emit, false)
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('缓存结果与无缓存全量计算完全一致（多轮流式更新后）', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emitCached = makeEmitSpy()
    const emitPlain = makeEmitSpy()
    // 模拟 3 个组、最后一组流式生长 5 轮
    let groups: FakeGroup[] = [
      { id: 'g1', steps: [step('s1', '历史一')] },
      { id: 'g2', steps: [step('s2', '历史二')] },
      { id: 'g3', steps: [step('s3', '')] },
    ]
    for (let round = 0; round < 5; round++) {
      const cached = flattenWithCache(groups, cache, emitCached)
      const plain = flattenWithoutCache(groups, emitPlain)
      expect(cached).toEqual(plain)
      groups = [
        groups[0],
        groups[1],
        { id: 'g3', steps: [step('s3', '长'.repeat(round + 1))] },
      ]
    }
    // 无缓存每轮全算 3 组 ×5 轮 = 15 次；有缓存只有 g3 每轮重算 + 首轮 3 次
    expect(emitPlain).toHaveBeenCalledTimes(15)
    expect(emitCached).toHaveBeenCalledTimes(3 + 4)
  })

  it('prune 后消失的组不再占位', () => {
    const cache = new FlattenGroupCache<FakeItem>()
    const emit = makeEmitSpy()
    const g1 = { id: 'g1', steps: [step('s1', 'x')] }
    const g2 = { id: 'g2', steps: [step('s2', 'y')] }
    flattenWithCache([g1, g2], cache, emit)
    expect(cache.size).toBe(2)
    flattenWithCache([g1], cache, emit)
    expect(cache.size).toBe(1)
  })
})
