import { describe, it, expect } from 'vitest'
import { buildBatchAiProfiles, findSmallestSmallContext } from '../ai-batch-profiles'
import type { FetchedAiModel } from '@shared/types'

describe('buildBatchAiProfiles', () => {
  it('按前缀和模型 ID 命名，未填前缀时直接使用模型 ID', () => {
    const models: FetchedAiModel[] = [
      { id: 'doubao-pro', supportsVision: false },
      { id: 'doubao-vision', supportsVision: true },
    ]
    let seq = 0
    const withPrefix = buildBatchAiProfiles(
      {
        name: '公司豆包',
        apiUrl: 'https://ark.example.com/v3/chat/completions',
        apiKey: 'sk-test',
        contextLength: 128000,
      },
      models,
      () => `id-${++seq}`,
    )

    expect(withPrefix.map(p => ({ id: p.id, name: p.name, model: p.model }))).toEqual([
      { id: 'id-1', name: '公司豆包 · doubao-pro', model: 'doubao-pro' },
      { id: 'id-2', name: '公司豆包 · doubao-vision', model: 'doubao-vision' },
    ])

    const withoutPrefix = buildBatchAiProfiles(
      {
        name: '   ',
        apiUrl: 'https://ark.example.com/v3/chat/completions',
        apiKey: 'sk-test',
      },
      models,
      () => `id-${++seq}`,
    )
    expect(withoutPrefix.map(p => p.name)).toEqual(['doubao-pro', 'doubao-vision'])
  })

  it('每个模型独立保留接口返回的视觉能力、上下文长度与最大输出长度', () => {
    const models: FetchedAiModel[] = [
      { id: 'model-text', supportsVision: false, contextLength: 256000, maxOutputTokens: 16384 },
      { id: 'model-vision', supportsVision: true, contextLength: 64000 },
      { id: 'model-fallback', supportsVision: false },
    ]
    const extraBody = { enable_thinking: false }
    const result = buildBatchAiProfiles(
      {
        name: 'Gateway',
        apiUrl: 'https://gw.example.com/v1/chat/completions',
        apiKey: 'sk-gw',
        proxy: 'http://127.0.0.1:7890',
        contextLength: 128000,
        maxOutputTokens: 32768,
        temperature: 0.5,
        thinkingMode: 'high',
        extraBody,
        modelType: 'general',
        visionProfileId: 'existing-vision-id',
        apiFormat: 'openai',
      },
      models,
      () => 'uid',
    )

    // 第一条：纯文本，继承关联视觉模型，采用接口返回的窗口与输出上限
    expect(result[0].modelType).toBe('general')
    expect(result[0].visionProfileId).toBe('existing-vision-id')
    expect(result[0].contextLength).toBe(256000)
    expect(result[0].maxOutputTokens).toBe(16384)
    expect(result[0].thinkingMode).toBe('high')
    expect(result[0].proxy).toBe('http://127.0.0.1:7890')
    expect(result[0].apiFormat).toBe('openai')

    // 第二条：视觉模型，自动清空 visionProfileId，输出上限回退到表单值
    expect(result[1].modelType).toBe('vision')
    expect(result[1].visionProfileId).toBeUndefined()
    expect(result[1].contextLength).toBe(64000)
    expect(result[1].maxOutputTokens).toBe(32768)

    // 第三条：接口未返回窗口/输出上限时回退到表单值
    expect(result[2].contextLength).toBe(128000)
    expect(result[2].maxOutputTokens).toBe(32768)

    // extraBody 相互独立，不共享引用
    expect(result[0].extraBody).toEqual({ enable_thinking: false })
    expect(result[0].extraBody).not.toBe(result[1].extraBody)
  })

  it('过滤 default 思考模式与 NaN 温度', () => {
    const result = buildBatchAiProfiles(
      {
        apiUrl: 'https://api.example.com/v1/chat/completions',
        apiKey: '',
        temperature: Number.NaN,
        thinkingMode: 'default',
      },
      [{ id: 'm1', supportsVision: false }],
      () => 'id-1',
    )
    expect(result[0].temperature).toBeUndefined()
    expect(result[0].thinkingMode).toBeUndefined()
  })
})

describe('findSmallestSmallContext', () => {
  it('找出小于推荐阈值的最小上下文长度', () => {
    expect(findSmallestSmallContext([{ contextLength: 128000 }, { contextLength: 200000 }], 128000)).toBeNull()
    expect(findSmallestSmallContext([{ contextLength: 64000 }, { contextLength: 32000 }, { contextLength: 128000 }], 128000)).toBe(32000)
    expect(findSmallestSmallContext([{ contextLength: undefined }, { contextLength: 0 }], 128000)).toBeNull()
  })
})
