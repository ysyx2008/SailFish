import { describe, it, expect } from 'vitest'
import { resolveDispatchProfileIds } from '../sub-agent-profile'
import { parseDispatchTasks } from '../tools/sub-agent'
import type { AiProfile } from '@shared/types'

const profiles = [{ id: 'fast' }, { id: 'main' }] as AiProfile[]

describe('resolveDispatchProfileIds', () => {
  it('任务里写的优先于设置默认；都没写时跟随派出者（undefined）', () => {
    expect(resolveDispatchProfileIds([{ profileId: 'fast' }, {}], 'main', profiles))
      .toEqual({ profileIds: ['fast', 'main'] })
    expect(resolveDispatchProfileIds([{}, {}], undefined, profiles))
      .toEqual({ profileIds: [undefined, undefined] })
    expect(resolveDispatchProfileIds([{}], '', profiles))
      .toEqual({ profileIds: [undefined] })
  })

  it('任务里写了不存在的 id：整批报错，指明第几个和哪个 id', () => {
    const resolved = resolveDispatchProfileIds([{}, { profileId: 'ghost' }], undefined, profiles)
    expect(resolved).toHaveProperty('error')
    if ('error' in resolved) {
      expect(resolved.error).toContain('子任务 2')
      expect(resolved.error).toContain('ghost')
    }
  })

  it('设置默认指向不存在的 profile：不声张，跟随派出者', () => {
    expect(resolveDispatchProfileIds([{}], 'deleted-one', profiles))
      .toEqual({ profileIds: [undefined] })
  })
})

describe('parseDispatchTasks 的 profile_id', () => {
  it('tasks 每项各自带，batch 整体共用', () => {
    const parsed = parseDispatchTasks({
      tasks: [{ description: 'a', prompt: 'a', profile_id: 'fast' }, { description: 'b', prompt: 'b' }],
      batch: { instruction: '做', profile_id: 'main', items: [{ description: 'c', input: 'c' }] },
    })
    if ('error' in parsed) throw new Error(parsed.error)
    expect(parsed.tasks.map(t => t.profileId)).toEqual(['fast', undefined, 'main'])
  })

  it('顶层、batch 条目内写 profile_id 都在派出前拒绝；非字符串也拒绝', () => {
    expect(parseDispatchTasks({ profile_id: 'fast', tasks: [{ description: 'a', prompt: 'a' }] }))
      .toHaveProperty('error')
    expect(parseDispatchTasks({ batch: { instruction: '做', items: [{ description: 'a', input: 'a', profile_id: 'fast' }] } }))
      .toHaveProperty('error')
    expect(parseDispatchTasks({ tasks: [{ description: 'a', prompt: 'a', profile_id: 42 }] }))
      .toHaveProperty('error')
  })

  it('空字符串等于不指定', () => {
    const parsed = parseDispatchTasks({ tasks: [{ description: 'a', prompt: 'a', profile_id: '  ' }] })
    if ('error' in parsed) throw new Error(parsed.error)
    expect(parsed.tasks[0].profileId).toBeUndefined()
  })
})
