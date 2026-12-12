import http from 'http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiProfile, ThinkingMode } from '@shared/types'

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

vi.mock('../ai-debug.service', () => ({
  getAiDebugService: () => new Proxy({}, { get: () => () => {} }),
}))

import {
  applyAnthropicThinking,
  applyExtraBody,
  applyOpenAiThinking,
  resolveEffectiveThinkingMode,
  sanitizeExtraBody,
} from '../ai-thinking'
import { AiService, convertToAnthropicBody } from '../ai.service'
import { ModelSelection } from '../model-selection'

describe('ai-thinking pure helpers', () => {
  it('resolves effective thinkingMode with override > profile > default', () => {
    expect(resolveEffectiveThinkingMode({})).toBe('default')
    expect(resolveEffectiveThinkingMode({ thinkingMode: 'high' })).toBe('high')
    expect(resolveEffectiveThinkingMode({ thinkingMode: 'high' }, 'off')).toBe('off')
    expect(resolveEffectiveThinkingMode({ thinkingMode: 'high' }, 'default')).toBe('default')
  })

  it('maps OpenAI thinking modes accurately', () => {
    const run = (mode: ThinkingMode) => {
      const body: Record<string, unknown> = { model: 'm', temperature: 0.7 }
      applyOpenAiThinking(body, mode)
      return body
    }
    expect(run('default')).toEqual({ model: 'm', temperature: 0.7 })
    expect(run('off')).toEqual({ model: 'm', temperature: 0.7, reasoning_effort: 'none' })
    expect(run('on')).toEqual({ model: 'm', temperature: 0.7, thinking: { type: 'enabled' } })
    expect(run('low')).toEqual({ model: 'm', temperature: 0.7, reasoning_effort: 'low' })
    expect(run('medium')).toEqual({ model: 'm', temperature: 0.7, reasoning_effort: 'medium' })
    expect(run('high')).toEqual({ model: 'm', temperature: 0.7, reasoning_effort: 'high' })
    expect(run('xhigh')).toEqual({ model: 'm', temperature: 0.7, reasoning_effort: 'xhigh' })
  })

  it('maps Anthropic thinking modes and omits temperature when thinking is enabled', () => {
    const run = (mode: ThinkingMode) => {
      const body: Record<string, unknown> = { model: 'claude', temperature: 0.7 }
      applyAnthropicThinking(body, mode)
      return body
    }
    expect(run('default')).toEqual({ model: 'claude', temperature: 0.7 })
    expect(run('off')).toEqual({ model: 'claude', temperature: 0.7, thinking: { type: 'disabled' } })
    expect(run('on')).toEqual({ model: 'claude', thinking: { type: 'adaptive' } })
    expect(run('low')).toEqual({ model: 'claude', thinking: { type: 'adaptive' }, output_config: { effort: 'low' } })
    expect(run('medium')).toEqual({ model: 'claude', thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } })
    expect(run('high')).toEqual({ model: 'claude', thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })
    expect(run('xhigh')).toEqual({ model: 'claude', thinking: { type: 'adaptive' }, output_config: { effort: 'max' } })
  })

  it('merges extraBody, overrides mapped fields, and protects core protocol keys', () => {
    const body: Record<string, unknown> = {
      model: 'real-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 't' } }],
      tool_choice: 'auto',
      stream: true,
      stream_options: { include_usage: true },
      system: 'sys',
      reasoning_effort: 'high',
    }
    applyExtraBody(body, {
      model: 'evil-model',
      messages: [],
      tools: [],
      tool_choice: 'none',
      stream: false,
      stream_options: {},
      system: 'hack',
      enable_thinking: false,
      reasoning_effort: 'low',
    })
    expect(body.model).toBe('real-model')
    expect(body.messages).toHaveLength(1)
    expect(body.tools).toHaveLength(1)
    expect(body.tool_choice).toBe('auto')
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
    expect(body.system).toBe('sys')
    expect(body.enable_thinking).toBe(false)
    expect(body.reasoning_effort).toBe('low')
  })

  it('omits Anthropic temperature when extraBody enables thinking without explicit temperature', () => {
    const body = convertToAnthropicBody(
      {
        model: 'claude-3-7',
        messages: [{ role: 'user', content: 'hello' }],
        temperature: 0.7,
        max_tokens: 16000,
      },
      {
        thinkingMode: 'default',
        extraBody: { thinking: { type: 'enabled', budget_tokens: 4096 } },
      },
    )
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 })
    expect('temperature' in body).toBe(false)
  })

  it('sanitizes extraBody cleanly', () => {
    expect(sanitizeExtraBody(undefined)).toBeUndefined()
    expect(sanitizeExtraBody(null)).toBeUndefined()
    expect(sanitizeExtraBody([])).toBeUndefined()
    expect(sanitizeExtraBody({})).toBeUndefined()
    expect(sanitizeExtraBody({ enable_thinking: true })).toEqual({ enable_thinking: true })
  })
})

describe('AiService HTTP body wiring for thinkingMode and extraBody', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>(resolve => s.close(() => resolve()))
    }
  })

  async function startCaptureServer(mode: 'openai-sse' | 'anthropic-sse' | 'openai-json') {
    const captured: Array<Record<string, unknown>> = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => { raw += chunk.toString('utf8') })
      req.on('end', () => {
        captured.push(JSON.parse(raw) as Record<string, unknown>)
        if (mode === 'openai-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }))
          return
        }
        if (mode === 'anthropic-sse') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n')
          res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n')
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n')
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n')
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const addr = server.address() as { port: number }
    return { url: `http://127.0.0.1:${addr.port}/v1/chat/completions`, captured }
  }

  function makeService(profiles: AiProfile[]) {
    const configService = {
      getAiProfiles: () => profiles,
      getActiveAiProfile: () => profiles[0]?.id ?? '',
      get: (key: string) => (key === 'autoFailoverModel' ? false : undefined),
      getProxy: () => undefined,
    }
    return new AiService(configService as never)
  }

  it('sends reasoning_effort and extraBody in OpenAI chatWithToolsStream and honors ModelSelection override', async () => {
    const { url, captured } = await startCaptureServer('openai-sse')
    const profile: AiProfile = {
      id: 'p1',
      name: 'OpenAI',
      apiUrl: url,
      apiKey: 'sk-test',
      model: 'gpt-5',
      apiFormat: 'openai',
      thinkingMode: 'high',
      extraBody: { enable_thinking: true, model: 'should-not-override' },
    }
    const ai = makeService([profile])
    const selection = new ModelSelection()
    selection.select('p1')

    const runStream = () => new Promise<void>((resolve, reject) => {
      void ai.chatWithToolsStream(
        [{ role: 'user', content: 'hi' }],
        [],
        () => {},
        () => {},
        () => resolve(),
        err => reject(new Error(err)),
        'p1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          disableRetry: true,
          disableFailover: true,
          getModelSelection: () => ({
            profileId: selection.profileId,
            thinkingMode: selection.thinkingMode,
            signal: selection.signal,
          }),
        },
      )
    })

    await runStream()
    expect(captured[0].reasoning_effort).toBe('high')
    expect(captured[0].enable_thinking).toBe(true)
    expect(captured[0].model).toBe('gpt-5')

    selection.setThinkingMode('low')
    await runStream()
    expect(captured[1].reasoning_effort).toBe('low')

    selection.setThinkingMode('default')
    await runStream()
    expect('reasoning_effort' in captured[2]).toBe(false)
    expect(captured[2].enable_thinking).toBe(true)

    ai.dispose()
  })

  it('sends Anthropic thinking + output_config.effort and omits temperature', async () => {
    const { url, captured } = await startCaptureServer('anthropic-sse')
    const profile: AiProfile = {
      id: 'c1',
      name: 'Claude',
      apiUrl: url,
      apiKey: 'sk-ant-test',
      model: 'claude-opus-4-6',
      apiFormat: 'anthropic',
      thinkingMode: 'xhigh',
    }
    const ai = makeService([profile])

    await new Promise<void>((resolve, reject) => {
      void ai.chatWithToolsStream(
        [{ role: 'user', content: 'hi' }],
        [],
        () => {},
        () => {},
        () => resolve(),
        err => reject(new Error(err)),
        'c1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { disableRetry: true, disableFailover: true },
      )
    })

    expect(captured[0].thinking).toEqual({ type: 'adaptive' })
    expect(captured[0].output_config).toEqual({ effort: 'max' })
    expect('temperature' in captured[0]).toBe(false)
    ai.dispose()
  })

  it('exempts background chat() from thinkingMode while preserving extraBody, and omits both in testApiKey()', async () => {
    const { url, captured } = await startCaptureServer('openai-json')
    const profile: AiProfile = {
      id: 'p1',
      name: 'OpenAI',
      apiUrl: url,
      apiKey: 'sk-test',
      model: 'gpt-5',
      apiFormat: 'openai',
      thinkingMode: 'high',
      extraBody: { custom_flag: 1 },
    }
    const ai = makeService([profile])

    await ai.chat([{ role: 'user', content: 'title?' }], 'p1')
    expect('reasoning_effort' in captured[0]).toBe(false)
    expect(captured[0].custom_flag).toBe(1)

    const testRes = await ai.testApiKey(profile)
    expect(testRes.success).toBe(true)
    expect('reasoning_effort' in captured[1]).toBe(false)
    expect('custom_flag' in captured[1]).toBe(false)

    // Avoid unused warning if vi is imported
    expect(typeof vi.fn).toBe('function')
    ai.dispose()
  })
})
