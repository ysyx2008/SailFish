import { describe, expect, it, vi } from 'vitest'

vi.mock('../config.service', () => ({
  getConfigService: () => ({
    get: () => undefined,
    set: () => {}
  }),
  ConfigService: class {}
}))

vi.mock('../ai-debug.service', () => ({
  getAiDebugService: () => ({
    logRequestStart: () => {},
    logResponseChunk: () => {},
    logResponseDone: () => {},
    logResponseError: () => {}
  })
}))

vi.mock('../agent/i18n', () => ({
  t: (key: string) => key
}))

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  })
}))

import { isNoRetryBusinessCode, isRetryableHttpStatus, parseApiError } from '../ai.service'

describe('parseApiError', () => {
  it('提取 OpenAI 包裹的 code，并转成小写', () => {
    const parsed = parseApiError(JSON.stringify({
      error: { message: 'account overdue', code: 'ArrearsError' }
    }))
    expect(parsed.code).toBe('arrearserror')
    expect(parsed.message).toBe('account overdue')
  })

  it('code 为空时回退到 type', () => {
    const parsed = parseApiError(JSON.stringify({
      error: { message: 'no quota', type: 'insufficient_quota', code: null }
    }))
    expect(parsed.code).toBe('insufficient_quota')
  })

  it('数字 code（如 OpenRouter 402）转成字符串', () => {
    const parsed = parseApiError(JSON.stringify({
      error: { message: 'Insufficient credits', code: 402 }
    }))
    expect(parsed.code).toBe('402')
  })

  it('识别顶层 code/message（DashScope 等）', () => {
    const parsed = parseApiError(JSON.stringify({
      code: 'ArrearsError',
      message: 'Access denied, please make sure your account is in good standing.'
    }))
    expect(parsed.code).toBe('arrearserror')
    expect(parsed.message).toContain('Access denied')
  })

  it('HTTP 5xx 空响应体或 HTML 错误页返回上游服务端异常提示', () => {
    expect(parseApiError('', 522).message).toBe('error.api_server_error')
    expect(parseApiError('   ', 504).message).toBe('error.api_server_error')
    expect(parseApiError('<!DOCTYPE html><html><body>522 Connection timed out</body></html>', 522).message)
      .toBe('error.api_server_error')
  })

  it('非 5xx 或未传状态码时保持原有空响应/HTML 提示', () => {
    expect(parseApiError('').message).toBe('error.ai_empty_response')
    expect(parseApiError('', 400).message).toBe('error.ai_empty_response')
    expect(parseApiError('<html>bad gateway</html>', 403).message).toBe('error.ai_invalid_response')
  })
})

describe('isRetryableHttpStatus', () => {
  it('覆盖标准 5xx 与 Cloudflare 520-524、529', () => {
    for (const status of [500, 502, 503, 504, 520, 521, 522, 523, 524, 529]) {
      expect(isRetryableHttpStatus(status)).toBe(true)
    }
  })

  it('4xx、2xx 及缺失状态码不进入服务端重试表', () => {
    for (const status of [undefined, 200, 400, 401, 402, 403, 404, 429, 501]) {
      expect(isRetryableHttpStatus(status)).toBe(false)
    }
  })
})

describe('isNoRetryBusinessCode', () => {
  it('欠费、鉴权码不重试，大小写无关', () => {
    expect(isNoRetryBusinessCode('ArrearsError')).toBe(true)
    expect(isNoRetryBusinessCode('invalid_api_key')).toBe(true)
    expect(isNoRetryBusinessCode('rate_limit_exceeded')).toBe(false)
    expect(isNoRetryBusinessCode('overloaded_error')).toBe(false)
  })
})
