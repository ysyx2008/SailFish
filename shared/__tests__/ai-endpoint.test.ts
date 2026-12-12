import { describe, expect, it } from 'vitest'
import type { AiEndpoint, AiProfile } from '@shared/types'
import {
  applyAiEndpoint,
  emptyAiEndpointSyncBook,
  endpointProfileFingerprint,
  isEndpointProfileDetached,
  normalizeAiEndpointSyncBook,
  profileIdForEndpointModel,
  removeAiEndpoint,
  sanitizeAiEndpoints,
} from '../ai-endpoint'

function endpoint(overrides: Partial<AiEndpoint> = {}): AiEndpoint {
  return {
    id: 'ep-1',
    name: '公司网关',
    apiUrl: 'https://gw.example/v1/chat/completions',
    apiKey: 'sk-old',
    models: [
      { model: 'qwen-plus', contextLength: 131072, maxOutputTokens: 8192 },
      { model: 'qwen-vl', supportsVision: true },
    ],
    ...overrides,
  }
}

function personalProfile(): AiProfile {
  return {
    id: 'user-1',
    name: '我自己的',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'sk-mine',
    model: 'gpt-4o',
  }
}

function synced(ep: AiEndpoint = endpoint(), profiles: AiProfile[] = [personalProfile()], activeId = 'user-1') {
  return applyAiEndpoint(profiles, activeId, ep, emptyAiEndpointSyncBook())
}

describe('profileIdForEndpointModel', () => {
  it('同一个端点同一个模型永远算出同一个 id，不同模型不同 id', () => {
    expect(profileIdForEndpointModel('ep-1', 'qwen-plus')).toBe(profileIdForEndpointModel('ep-1', 'qwen-plus'))
    expect(profileIdForEndpointModel('ep-1', 'qwen-plus')).not.toBe(profileIdForEndpointModel('ep-1', 'qwen-max'))
    expect(profileIdForEndpointModel('ep-1', 'qwen-plus')).not.toBe(profileIdForEndpointModel('ep-2', 'qwen-plus'))
  })

  it('模型名带斜杠、冒号、空格也算得出稳定 id', () => {
    const id = profileIdForEndpointModel('ep-1', 'openai/gpt-4o: latest')
    expect(id).toBe(profileIdForEndpointModel('ep-1', 'openai/gpt-4o: latest'))
    expect(id).not.toContain(' ')
  })
})

describe('applyAiEndpoint 首次同步', () => {
  it('每个勾选模型生成一条配置：带端点标记、共用凭据、名字是「端点名 · 模型名」', () => {
    const result = synced()
    const generated = result.profiles.filter(p => p.endpointId === 'ep-1')
    expect(generated).toHaveLength(2)
    const plus = generated.find(p => p.model === 'qwen-plus')!
    expect(plus.id).toBe(profileIdForEndpointModel('ep-1', 'qwen-plus'))
    expect(plus.name).toBe('公司网关 · qwen-plus')
    expect(plus.apiUrl).toBe('https://gw.example/v1/chat/completions')
    expect(plus.apiKey).toBe('sk-old')
    expect(plus.contextLength).toBe(131072)
    expect(plus.maxOutputTokens).toBe(8192)
    expect(plus.modelType).toBe('general')
    const vl = generated.find(p => p.model === 'qwen-vl')!
    expect(vl.modelType).toBe('vision')
    // 手填配置原样不动，当前默认不被抢
    expect(result.profiles.find(p => p.id === 'user-1')).toEqual(personalProfile())
    expect(result.activeId).toBe('user-1')
    expect(result.changed).toBe(true)
    // 账本记下了每条的摘要
    expect(Object.keys(result.book.fingerprints['ep-1'])).toHaveLength(2)
  })

  it('手动添加的模型（没有能力信息）参数留空走默认', () => {
    const ep = endpoint({ models: [{ model: 'manual-only' }] })
    const result = synced(ep)
    const generated = result.profiles.find(p => p.endpointId === 'ep-1')!
    expect(generated.model).toBe('manual-only')
    expect(generated.contextLength).toBeUndefined()
    expect(generated.maxOutputTokens).toBeUndefined()
    expect(generated.modelType).toBe('general')
  })

  it('重复同步同一端点是幂等的：第二次 changed 为 false', () => {
    const first = synced()
    const second = applyAiEndpoint(first.profiles, first.activeId, endpoint(), first.book)
    expect(second.changed).toBe(false)
    expect(second.profiles).toEqual(first.profiles)
  })

  it('端点里同一个模型写了两遍，只生成一条', () => {
    const ep = endpoint({ models: [{ model: 'dup' }, { model: 'dup' }] })
    const result = synced(ep)
    expect(result.profiles.filter(p => p.endpointId === 'ep-1')).toHaveLength(1)
  })
})

describe('applyAiEndpoint 改凭据', () => {
  it('改 key：组内每条一起换新 key，别的字段和手填配置不动，不产生脱组', () => {
    const first = synced()
    const moved = endpoint({ apiKey: 'sk-new', apiUrl: 'https://gw2.example/v1/chat/completions' })
    const second = applyAiEndpoint(first.profiles, first.activeId, moved, first.book)
    const generated = second.profiles.filter(p => p.endpointId === 'ep-1')
    expect(generated).toHaveLength(2)
    for (const profile of generated) {
      expect(profile.apiKey).toBe('sk-new')
      expect(profile.apiUrl).toBe('https://gw2.example/v1/chat/completions')
      expect(profile.endpointDetached).toBeUndefined()
      expect(isEndpointProfileDetached(profile, second.book)).toBe(false)
    }
    expect(second.profiles.find(p => p.id === 'user-1')).toEqual(personalProfile())
  })

  it('重新拉清单后参数变了，组内跟着刷新', () => {
    const first = synced()
    const refreshed = endpoint({
      models: [
        { model: 'qwen-plus', contextLength: 262144 },
        { model: 'qwen-vl', supportsVision: true },
      ],
    })
    const second = applyAiEndpoint(first.profiles, first.activeId, refreshed, first.book)
    const plus = second.profiles.find(p => p.model === 'qwen-plus')!
    expect(plus.contextLength).toBe(262144)
    expect(plus.maxOutputTokens).toBeUndefined()
  })
})

describe('applyAiEndpoint 取消勾选', () => {
  it('取消勾选的模型配置被删掉，再同步也不会自己回来', () => {
    const first = synced()
    const fewer = endpoint({ models: [{ model: 'qwen-plus', contextLength: 131072, maxOutputTokens: 8192 }] })
    const second = applyAiEndpoint(first.profiles, first.activeId, fewer, first.book)
    expect(second.profiles.some(p => p.model === 'qwen-vl')).toBe(false)
    expect(second.book.fingerprints['ep-1'][profileIdForEndpointModel('ep-1', 'qwen-vl')]).toBeUndefined()
    const third = applyAiEndpoint(second.profiles, second.activeId, fewer, second.book)
    expect(third.profiles.some(p => p.model === 'qwen-vl')).toBe(false)
    expect(third.changed).toBe(false)
  })

  it('删掉的正好是当前默认时，默认修复到还剩的第一条文本配置', () => {
    const first = synced(endpoint(), [personalProfile()], 'user-1')
    const generatedId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const fewer = endpoint({ models: [{ model: 'qwen-vl', supportsVision: true }] })
    const second = applyAiEndpoint(first.profiles, generatedId, fewer, first.book)
    expect(second.profiles.some(p => p.id === generatedId)).toBe(false)
    // user-1 是文本配置，排在视觉模型前面被选作默认
    expect(second.activeId).toBe('user-1')
  })
})

describe('applyAiEndpoint 单独改参脱组', () => {
  it('用户单独改了温度：下次同步标脱组、原样保留，之后改 key 也不碰它', () => {
    const first = synced()
    const targetId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const edited = first.profiles.map(p => (p.id === targetId ? { ...p, temperature: 0.2 } : p))
    // 标记还没落盘前，靠摘要也能认出已脱组（界面显示用）
    const editedProfile = edited.find(p => p.id === targetId)!
    expect(isEndpointProfileDetached(editedProfile, first.book)).toBe(true)

    const second = applyAiEndpoint(edited, first.activeId, endpoint(), first.book)
    const detached = second.profiles.find(p => p.id === targetId)!
    expect(detached.endpointDetached).toBe(true)
    expect(detached.temperature).toBe(0.2)
    expect(second.book.fingerprints['ep-1'][targetId]).toBeUndefined()

    const third = applyAiEndpoint(second.profiles, second.activeId, endpoint({ apiKey: 'sk-newer' }), second.book)
    const stillDetached = third.profiles.find(p => p.id === targetId)!
    expect(stillDetached.apiKey).toBe('sk-old')
    expect(stillDetached.temperature).toBe(0.2)
    // 没脱组的那条照常换新 key
    const vl = third.profiles.find(p => p.model === 'qwen-vl')!
    expect(vl.apiKey).toBe('sk-newer')
  })

  it('已脱组的模型取消勾选也不删：它已经是用户自己的了', () => {
    const first = synced()
    const targetId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const edited = first.profiles.map(p => (p.id === targetId ? { ...p, temperature: 0.2 } : p))
    const detachedState = applyAiEndpoint(edited, first.activeId, endpoint(), first.book)
    const fewer = endpoint({ models: [{ model: 'qwen-vl', supportsVision: true }] })
    const after = applyAiEndpoint(detachedState.profiles, detachedState.activeId, fewer, detachedState.book)
    const kept = after.profiles.find(p => p.id === targetId)
    expect(kept).toBeDefined()
    expect(kept!.endpointDetached).toBe(true)
  })

  it('已脱组的占着位置：同模型不会再生成第二条', () => {
    const first = synced()
    const targetId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const edited = first.profiles.map(p => (p.id === targetId ? { ...p, temperature: 0.2 } : p))
    const detachedState = applyAiEndpoint(edited, first.activeId, endpoint(), first.book)
    const again = applyAiEndpoint(detachedState.profiles, detachedState.activeId, endpoint(), detachedState.book)
    expect(again.profiles.filter(p => p.model === 'qwen-plus')).toHaveLength(1)
  })

  it('只在表单里打开又原样保存（代理空串与未填等价）不算改过，不脱组', () => {
    const first = synced()
    const targetId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const roundTripped = first.profiles.map(p => (p.id === targetId ? { ...p, proxy: '' } : p))
    const target = roundTripped.find(p => p.id === targetId)!
    expect(endpointProfileFingerprint(target)).toBe(endpointProfileFingerprint(first.profiles.find(p => p.id === targetId)!))
    const second = applyAiEndpoint(roundTripped, first.activeId, endpoint({ apiKey: 'sk-new' }), first.book)
    expect(second.profiles.find(p => p.id === targetId)!.apiKey).toBe('sk-new')
  })
})

describe('removeAiEndpoint', () => {
  it('删端点：跟随的配置一并删，已脱组的留下并摘掉端点标记', () => {
    const first = synced()
    const targetId = profileIdForEndpointModel('ep-1', 'qwen-plus')
    const edited = first.profiles.map(p => (p.id === targetId ? { ...p, temperature: 0.2 } : p))
    const detachedState = applyAiEndpoint(edited, first.activeId, endpoint(), first.book)
    const removed = removeAiEndpoint(detachedState.profiles, detachedState.activeId, 'ep-1', detachedState.book)
    expect(removed.profiles.some(p => p.model === 'qwen-vl')).toBe(false)
    const kept = removed.profiles.find(p => p.id === targetId)!
    expect(kept).toBeDefined()
    expect(kept.endpointId).toBeUndefined()
    expect(kept.endpointDetached).toBeUndefined()
    expect(kept.temperature).toBe(0.2)
    expect(removed.book.fingerprints['ep-1']).toBeUndefined()
    expect(removed.profiles.find(p => p.id === 'user-1')).toEqual(personalProfile())
  })

  it('删端点时默认正指着被删的配置，修复到还剩的第一条文本配置', () => {
    const first = synced()
    const vlId = profileIdForEndpointModel('ep-1', 'qwen-vl')
    const removed = removeAiEndpoint(first.profiles, vlId, 'ep-1', first.book)
    expect(removed.activeId).toBe('user-1')
  })
})

describe('sanitizeAiEndpoints / normalizeAiEndpointSyncBook', () => {
  it('坏条目丢掉、重复 id 只留第一条、模型去重', () => {
    const clean = sanitizeAiEndpoints([
      endpoint(),
      endpoint(),
      { id: 'bad', name: '', apiUrl: 'https://x', models: [] },
      'nonsense',
      { id: 'ep-2', name: '手写', apiUrl: 'https://y', apiKey: 42, models: [{ model: 'a' }, { model: 'a' }, { model: '' }, null] },
    ])
    expect(clean.map(e => e.id)).toEqual(['ep-1', 'ep-2'])
    expect(clean[1].apiKey).toBe('')
    expect(clean[1].models).toEqual([{ model: 'a' }])
  })

  it('账本规范化：非字符串摘要丢掉，空账本回落为空', () => {
    expect(normalizeAiEndpointSyncBook(null)).toEqual({ fingerprints: {} })
    expect(normalizeAiEndpointSyncBook({ fingerprints: { 'ep-1': { p1: 'abc', p2: 7 } } }))
      .toEqual({ fingerprints: { 'ep-1': { p1: 'abc' } } })
    expect(emptyAiEndpointSyncBook()).toEqual({ fingerprints: {} })
  })
})
