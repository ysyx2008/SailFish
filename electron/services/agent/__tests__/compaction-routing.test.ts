/**
 * resolveCompactionProfileId 单元测试（C1 压缩专用模型）
 *
 * 核心口径：未配置与配置失效都必须回到「跟随会话模型」（undefined），
 * 不能因为一个设置项让写小结这条路断掉。
 */
import { describe, it, expect } from 'vitest'
import type { AiProfile } from '@shared/types'
import { resolveCompactionProfileId } from '../compaction-routing'

const main = { id: 'main', contextLength: 1_000_000 } as AiProfile
const fast = { id: 'fast', contextLength: 128_000 } as AiProfile

describe('resolveCompactionProfileId', () => {
  it('未配置（undefined / 空串 / 纯空白）→ 跟随会话模型', () => {
    expect(resolveCompactionProfileId({ profiles: [main, fast] })).toBeUndefined()
    expect(resolveCompactionProfileId({ configuredId: '', profiles: [main, fast] })).toBeUndefined()
    expect(resolveCompactionProfileId({ configuredId: '   ', profiles: [main, fast] })).toBeUndefined()
  })

  it('配置了存在的 profile → 用它写小结', () => {
    expect(resolveCompactionProfileId({ configuredId: 'fast', profiles: [main, fast] })).toBe('fast')
  })

  it('配置指向已被删除的 profile → 回退跟随会话模型', () => {
    expect(resolveCompactionProfileId({ configuredId: 'gone', profiles: [main, fast] })).toBeUndefined()
  })

  it('没有任何 profile → 跟随会话模型', () => {
    expect(resolveCompactionProfileId({ configuredId: 'fast', profiles: [] })).toBeUndefined()
  })
})
