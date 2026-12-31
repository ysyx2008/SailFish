import { afterEach, describe, expect, it } from 'vitest'
import {
  applyOpenAiMaxTokens,
  clearMaxTokensParamPreference,
  detectMaxTokensParamMismatch,
  setMaxTokensParamPreference,
  shouldUseMaxCompletionTokens,
} from '../ai.service'

describe('OpenAI max_completion_tokens 适配', () => {
  afterEach(() => {
    clearMaxTokensParamPreference()
  })

  it('主动识别 OpenAI o1/o3/o4 与 gpt-5+ 模型', () => {
    expect(shouldUseMaxCompletionTokens('gpt-6.3-astra')).toBe(true)
    expect(shouldUseMaxCompletionTokens('openai/gpt-6.3-astra')).toBe(true)
    expect(shouldUseMaxCompletionTokens('gpt-5')).toBe(true)
    expect(shouldUseMaxCompletionTokens('gpt-5.6-mini')).toBe(true)
    expect(shouldUseMaxCompletionTokens('gpt-10-preview')).toBe(true)
    expect(shouldUseMaxCompletionTokens('o1')).toBe(true)
    expect(shouldUseMaxCompletionTokens('o1-mini')).toBe(true)
    expect(shouldUseMaxCompletionTokens('o3-mini')).toBe(true)
    expect(shouldUseMaxCompletionTokens('o4-mini')).toBe(true)

    expect(shouldUseMaxCompletionTokens('gpt-4o')).toBe(false)
    expect(shouldUseMaxCompletionTokens('gpt-4.1')).toBe(false)
    expect(shouldUseMaxCompletionTokens('deepseek-chat')).toBe(false)
    expect(shouldUseMaxCompletionTokens('claude-sonnet-4-6')).toBe(false)
    expect(shouldUseMaxCompletionTokens('qwen3.7-plus')).toBe(false)
  })

  it('识别接口返回的 max_tokens / max_completion_tokens 参数不兼容错误', () => {
    expect(
      detectMaxTokensParamMismatch(
        "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
      )
    ).toBe('max_completion_tokens')

    expect(
      detectMaxTokensParamMismatch(
        "Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead."
      )
    ).toBe('max_tokens')

    expect(detectMaxTokensParamMismatch('Invalid API key')).toBeNull()
    expect(detectMaxTokensParamMismatch("max_tokens must be <= 4096")).toBeNull()
  })

  it('applyOpenAiMaxTokens 按模型规则与缓存偏好转换字段', () => {
    const gpt6Body: Record<string, unknown> = { model: 'gpt-6.3-astra', max_tokens: 4096 }
    applyOpenAiMaxTokens(gpt6Body, { apiUrl: 'https://api.openai.com/v1/chat/completions', model: 'gpt-6.3-astra' })
    expect(gpt6Body.max_completion_tokens).toBe(4096)
    expect(gpt6Body.max_tokens).toBeUndefined()

    const deepseekBody: Record<string, unknown> = { model: 'deepseek-chat', max_tokens: 4096 }
    applyOpenAiMaxTokens(deepseekBody, { apiUrl: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat' })
    expect(deepseekBody.max_tokens).toBe(4096)
    expect(deepseekBody.max_completion_tokens).toBeUndefined()

    // 运行时缓存覆盖：自定义模型名在遇到 400 后切换为 max_completion_tokens
    const customProfile = { apiUrl: 'https://proxy.example.com/v1/chat/completions', model: 'my-custom-alias' }
    setMaxTokensParamPreference(customProfile, 'max_completion_tokens')
    const customBody: Record<string, unknown> = { model: 'my-custom-alias', max_tokens: 1024 }
    applyOpenAiMaxTokens(customBody, customProfile)
    expect(customBody.max_completion_tokens).toBe(1024)
    expect(customBody.max_tokens).toBeUndefined()

    // 反向缓存覆盖：第三方代理对 gpt-6 别名只认 max_tokens
    const legacyProxy = { apiUrl: 'https://legacy-proxy.example.com/v1/chat/completions', model: 'gpt-6.3-astra' }
    setMaxTokensParamPreference(legacyProxy, 'max_tokens')
    const legacyBody: Record<string, unknown> = { model: 'gpt-6.3-astra', max_completion_tokens: 2048 }
    applyOpenAiMaxTokens(legacyBody, legacyProxy)
    expect(legacyBody.max_tokens).toBe(2048)
    expect(legacyBody.max_completion_tokens).toBeUndefined()
  })
})
