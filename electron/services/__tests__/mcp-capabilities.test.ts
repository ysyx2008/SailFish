/**
 * MCP 核心能力测试：多模态返回透传、isError、完整 Schema 保留、超时/取消、进度通知、断线感知
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/tmp/sft-mcp-cap-test'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  }
}))

import { sanitizeMcpInputSchema, parseMcpToolCallResult } from '../mcp-schema'
import {
  parseElicitationRequest,
  buildElicitationResult,
  isSafeElicitationUrl
} from '../mcp-elicitation'
import { McpOAuthProvider, type McpOAuthSecretStore } from '../mcp-oauth'
import { classifyMcpConnectError } from '../mcp-connect-error'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  McpService,
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  MAX_MCP_TOOL_TIMEOUT_MS,
  MCP_SYNTHETIC_READ_RESOURCE,
  MCP_SYNTHETIC_GET_PROMPT
} from '../mcp.service'
import { executeMcpTool } from '../agent/tools/misc'
import type { ToolExecutorConfig } from '../agent/tools/types'

describe('sanitizeMcpInputSchema', () => {
  it('保留 enum、数组 items、嵌套对象 properties、数值约束与组合关键字', () => {
    const raw = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'type', 'scroll'],
          description: '操作类型'
        },
        coords: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 4096 },
          minItems: 2,
          maxItems: 2
        },
        target: {
          type: 'object',
          properties: {
            windowId: { type: 'string' },
            retries: { type: 'integer', default: 1 }
          },
          required: ['windowId']
        },
        value: {
          anyOf: [{ type: 'string' }, { type: 'number' }]
        }
      },
      required: ['action']
    }

    const clean = sanitizeMcpInputSchema(raw)
    expect(clean.type).toBe('object')
    expect(clean.required).toEqual(['action'])
    expect(clean.properties.action.enum).toEqual(['click', 'type', 'scroll'])
    expect(clean.properties.coords.type).toBe('array')
    expect(clean.properties.coords.items).toEqual({ type: 'integer', minimum: 0, maximum: 4096 })
    expect(clean.properties.target.properties?.windowId).toEqual({ type: 'string' })
    expect(clean.properties.target.properties?.retries).toEqual({ type: 'integer', default: 1 })
    expect(clean.properties.target.required).toEqual(['windowId'])
    expect(clean.properties.value.anyOf).toEqual([{ type: 'string' }, { type: 'number' }])
    expect('$schema' in clean).toBe(false)
  })

  it('遇到循环引用不爆栈', () => {
    const cyclic: Record<string, unknown> = { type: 'object', properties: {} }
    ;(cyclic.properties as Record<string, unknown>).self = cyclic
    const clean = sanitizeMcpInputSchema(cyclic)
    expect(clean.type).toBe('object')
    expect(clean.properties.self).toBeDefined()
  })
})

describe('parseMcpToolCallResult', () => {
  it('同时提取文本、image 块与内嵌图片 resource', () => {
    const parsed = parseMcpToolCallResult({
      content: [
        { type: 'text', text: '截图完成' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/a.jpg', mimeType: 'image/jpeg', blob: '/9j/4AAQ' }
        },
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/note.txt', mimeType: 'text/plain', text: 'hello' }
        },
        {
          type: 'resource_link',
          uri: 'https://example.com/doc',
          title: '文档'
        },
        { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }
      ]
    })

    expect(parsed.isError).toBe(false)
    expect(parsed.images).toEqual([
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/jpeg;base64,/9j/4AAQ'
    ])
    expect(parsed.content).toContain('截图完成')
    expect(parsed.content).toContain('[资源: file:///tmp/note.txt]\nhello')
    expect(parsed.content).toContain('[资源链接: 文档 (https://example.com/doc)]')
    expect(parsed.content).toContain('[音频内容 (audio/wav)]')
  })

  it('识别 isError === true', () => {
    const parsed = parseMcpToolCallResult({
      isError: true,
      content: [{ type: 'text', text: '权限被拒绝' }]
    })
    expect(parsed.isError).toBe(true)
    expect(parsed.content).toBe('权限被拒绝')
  })

  it('无文本时回退序列化 structuredContent', () => {
    const parsed = parseMcpToolCallResult({
      content: [],
      structuredContent: { ok: true, count: 3 }
    })
    expect(parsed.isError).toBe(false)
    expect(JSON.parse(parsed.content)).toEqual({ ok: true, count: 3 })
  })
})

describe('McpService callTool & executeMcpTool', () => {
  function createServiceWithMockClient(mockCallTool: ReturnType<typeof vi.fn>, timeoutMs?: number) {
    const mcp = new McpService()
    const conn = {
      config: { id: 'cua', name: 'DSH CUA', enabled: true, transport: 'stdio' as const, timeoutMs },
      client: { callTool: mockCallTool, close: vi.fn().mockResolvedValue(undefined) },
      transport: {},
      tools: [
        {
          serverId: 'cua',
          serverName: 'DSH CUA',
          name: 'cua_run_code',
          description: '运行桌面操作',
          inputSchema: {
            type: 'object' as const,
            properties: {
              code: { type: 'string', description: 'TS 代码' },
              steps: { type: 'array', items: { type: 'string' } }
            },
            required: ['code']
          }
        }
      ],
      resources: [],
      prompts: []
    }
    ;(mcp as unknown as { connections: Map<string, unknown> }).connections = new Map([['cua', conn]])
    mcp.rebuildToolNameMap()
    return mcp
  }

  it('callTool 透传图片、超时、signal 与进度通知，并正确处理 isError', async () => {
    const mockCall = vi.fn().mockImplementation(async (_params, _schema, opts) => {
      opts?.onprogress?.({ progress: 1, total: 2, message: '截屏中' })
      return {
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', mimeType: 'image/png', data: 'QUJD' }
        ]
      }
    })
    const mcp = createServiceWithMockClient(mockCall, 600_000)
    const ac = new AbortController()
    const progresses: Array<{ progress: number; total?: number; message?: string }> = []

    const res = await mcp.callTool('cua', 'cua_run_code', { code: '1' }, {
      signal: ac.signal,
      onProgress: p => progresses.push(p)
    })

    expect(res.success).toBe(true)
    expect(res.content).toBe('done')
    expect(res.images).toEqual(['data:image/png;base64,QUJD'])
    expect(progresses).toEqual([{ progress: 1, total: 2, message: '截屏中' }])

    const callOpts = mockCall.mock.calls[0][2]
    expect(callOpts.signal).toBe(ac.signal)
    expect(callOpts.timeout).toBe(MAX_MCP_TOOL_TIMEOUT_MS)
    expect(callOpts.resetTimeoutOnProgress).toBe(true)

    // isError 返回失败
    mockCall.mockResolvedValueOnce({
      isError: true,
      content: [{ type: 'text', text: '窗口不存在' }]
    })
    const errRes = await mcp.callTool('cua', 'cua_run_code', { code: '2' })
    expect(errRes.success).toBe(false)
    expect(errRes.error).toBe('窗口不存在')
  })

  it('未配 timeoutMs 时使用默认 120s；已中止的 signal 直接返回取消', async () => {
    const mockCall = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    const mcp = createServiceWithMockClient(mockCall)
    await mcp.callTool('cua', 'cua_run_code', { code: '1' })
    expect(mockCall.mock.calls[0][2].timeout).toBe(DEFAULT_MCP_TOOL_TIMEOUT_MS)

    const ac = new AbortController()
    ac.abort()
    const aborted = await mcp.callTool('cua', 'cua_run_code', { code: '1' }, { signal: ac.signal })
    expect(aborted.success).toBe(false)
    expect(aborted.error).toContain('取消')
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it('executeMcpTool 把图片透传给 ToolResult 与 step，并传递 AbortSignal', async () => {
    const mockCall = vi.fn().mockResolvedValue({
      content: [{ type: 'image', mimeType: 'image/png', data: 'R0lG' }]
    })
    const mcp = createServiceWithMockClient(mockCall)
    const ac = new AbortController()
    const steps: Array<Record<string, unknown>> = []

    const executor = {
      mcpService: mcp,
      getAbortSignal: () => ac.signal,
      addStep: (s: Record<string, unknown>) => {
        const step = { id: `step_${steps.length}`, timestamp: Date.now(), ...s }
        steps.push(step)
        return step
      },
      updateStep: vi.fn()
    } as unknown as ToolExecutorConfig

    const result = await executeMcpTool('mcp_cua_cua_run_code', { code: 'screenshot()' }, 'tc_1', executor)
    expect(result.success).toBe(true)
    expect(result.images).toEqual(['data:image/png;base64,R0lG'])
    expect(result.output).toContain('1 张图片')
    expect(steps[1].images).toEqual(['data:image/png;base64,R0lG'])
    expect(mockCall.mock.calls[0][2].signal).toBe(ac.signal)
  })

  it('getToolDefinitions 保留数组 items 而不是拍扁成 string', () => {
    const mcp = createServiceWithMockClient(vi.fn())
    const defs = mcp.getToolDefinitions()
    expect(defs).toHaveLength(1)
    expect(defs[0].function.parameters.properties.steps).toEqual({
      type: 'array',
      items: { type: 'string' }
    })
  })
})

describe('MCP Elicitation', () => {
  it('解析 Form 模式各类字段与 URL 模式，并拒绝非 http(s) 协议', () => {
    const formReq = parseElicitationRequest(
      {
        mode: 'form',
        message: '允许操作应用 Safari 吗？',
        requestedSchema: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['once', 'session'], enumNames: ['仅一次', '本次会话'], default: 'once' },
            retries: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
            allowBackground: { type: 'boolean', default: true },
            tags: { type: 'array', items: { type: 'string', enum: ['read', 'write'] } }
          },
          required: ['scope']
        }
      },
      'dsh',
      'DSH CUA',
      'req_1'
    )
    expect(formReq.mode).toBe('form')
    expect(formReq.fields).toHaveLength(4)
    expect(formReq.fields?.[0]).toMatchObject({
      name: 'scope',
      type: 'enum',
      required: true,
      options: [
        { value: 'once', label: '仅一次' },
        { value: 'session', label: '本次会话' }
      ]
    })
    expect(formReq.fields?.[1]).toMatchObject({ name: 'retries', type: 'integer', defaultValue: 2 })
    expect(formReq.fields?.[2]).toMatchObject({ name: 'allowBackground', type: 'boolean', defaultValue: true })
    expect(formReq.fields?.[3]).toMatchObject({ name: 'tags', type: 'multi_enum' })

    expect(isSafeElicitationUrl('https://auth.example.com/login')).toBe(true)
    expect(isSafeElicitationUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeElicitationUrl('javascript:alert(1)')).toBe(false)

    expect(buildElicitationResult({ action: 'accept', content: { scope: 'once' } })).toEqual({
      action: 'accept',
      content: { scope: 'once' }
    })
    expect(buildElicitationResult({ action: 'decline', content: { scope: 'once' } })).toEqual({
      action: 'decline'
    })
  })

  it('无 handler 时安全 decline；局部 handler 优先于全局 handler；不安全 URL 直接拒绝', async () => {
    const mcp = new McpService()
    const declined = await mcp.handleElicitationRequest('s1', 'Srv', { message: 'hi' })
    expect(declined).toEqual({ action: 'decline' })

    const unsafe = await mcp.handleElicitationRequest('s1', 'Srv', {
      mode: 'url',
      message: 'bad',
      url: 'file:///tmp/evil'
    })
    expect(unsafe).toEqual({ action: 'decline' })

    mcp.setElicitationHandler(async () => ({ action: 'accept', content: { ok: true } }))
    const accepted = await mcp.handleElicitationRequest('s1', 'Srv', { message: 'allow?' })
    expect(accepted).toEqual({ action: 'accept', content: { ok: true } })
  })
})

describe('MCP Resources & Prompts 合成元工具', () => {
  it('仅在服务器提供 resources / prompts 时注入元工具，并支持读取图片资源与展开提示模板', async () => {
    const mcp = new McpService()
    const mockReadResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'mem://shot.png', mimeType: 'image/png', blob: 'QUJD' }]
    })
    const mockGetPrompt = vi.fn().mockResolvedValue({
      messages: [{ role: 'user', content: { type: 'text', text: '请总结这份报告' } }]
    })
    const conn = {
      config: { id: 'docs', name: '文档服务', enabled: true, transport: 'http' as const },
      client: {
        callTool: vi.fn(),
        readResource: mockReadResource,
        getPrompt: mockGetPrompt,
        close: vi.fn()
      },
      transport: {},
      tools: [],
      resources: [{ serverId: 'docs', serverName: '文档服务', uri: 'mem://shot.png', name: '截图' }],
      prompts: [{ serverId: 'docs', serverName: '文档服务', name: 'summarize', description: '总结' }]
    }
    ;(mcp as unknown as { connections: Map<string, unknown> }).connections = new Map([['docs', conn]])

    const defs = mcp.getToolDefinitionsByServerIds(['docs'])
    expect(defs.map(d => d.function.name)).toEqual([
      `mcp_docs_${MCP_SYNTHETIC_READ_RESOURCE}`,
      `mcp_docs_${MCP_SYNTHETIC_GET_PROMPT}`
    ])

    const imgRes = await mcp.callTool('docs', MCP_SYNTHETIC_READ_RESOURCE, { uri: 'mem://shot.png' })
    expect(imgRes.success).toBe(true)
    expect(imgRes.images).toEqual(['data:image/png;base64,QUJD'])

    const promptRes = await mcp.callTool('docs', MCP_SYNTHETIC_GET_PROMPT, { name: 'summarize' })
    expect(promptRes.success).toBe(true)
    expect(promptRes.content).toContain('[user]\n请总结这份报告')
  })
})

describe('MCP OAuth2 (McpOAuthProvider)', () => {
  function createMemoryStore(): McpOAuthSecretStore {
    const map = new Map<string, string>()
    return {
      async getCredential(key) { return map.get(key) ?? null },
      async setCredential(key, secret) { map.set(key, secret) },
      async deleteCredential(key) { return map.delete(key) }
    }
  }

  it('完成本机 loopback 回调、state 校验、凭据加密存取与清除', async () => {
    const store = createMemoryStore()
    let openedUrl = ''
    const provider = new McpOAuthProvider({
      serverId: 'notion',
      serverName: 'Notion MCP',
      store,
      openExternal: async (url) => { openedUrl = url },
      authTimeoutMs: 5000
    })

    try {
      const redirectUrl = await provider.prepareCallbackServer()
      expect(redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)

      const state = provider.state()
      await provider.redirectToAuthorization(new URL('https://auth.notion.so/authorize?client_id=test'))
      expect(openedUrl).toBe('https://auth.notion.so/authorize?client_id=test')
      expect(provider.hasPendingAuthorization()).toBe(true)

      const waitPromise = provider.waitForAuthorizationCode()
      const resp = await fetch(`${redirectUrl}?code=auth_code_123&state=${encodeURIComponent(state)}`)
      expect(resp.status).toBe(200)
      const code = await waitPromise
      expect(code).toBe('auth_code_123')

      await provider.saveTokens({ access_token: 'tok_1', token_type: 'Bearer' })
      expect(await provider.tokens()).toEqual({ access_token: 'tok_1', token_type: 'Bearer' })

      await provider.invalidateCredentials('all')
      expect(await provider.tokens()).toBeUndefined()
    } finally {
      provider.close()
    }
  })

  it('非交互模式（interactive: false）与 openExternal 失败时不进入等待挂起', async () => {
    const store = createMemoryStore()
    let opened = false
    const nonInteractive = new McpOAuthProvider({
      serverId: 'notion',
      serverName: 'Notion MCP',
      store,
      interactive: false,
      openExternal: async () => { opened = true }
    })
    await expect(
      nonInteractive.redirectToAuthorization(new URL('https://auth.notion.so/authorize'))
    ).rejects.toThrow(UnauthorizedError)
    expect(opened).toBe(false)
    expect(nonInteractive.hasPendingAuthorization()).toBe(false)
    nonInteractive.close()

    const failingOpen = new McpOAuthProvider({
      serverId: 'linear',
      serverName: 'Linear MCP',
      store,
      openExternal: async () => { throw new Error('browser open failed') }
    })
    await expect(
      failingOpen.redirectToAuthorization(new URL('https://linear.app/oauth/authorize'))
    ).rejects.toThrow('browser open failed')
    expect(failingOpen.hasPendingAuthorization()).toBe(false)
    failingOpen.close()
  })

  it('UnauthorizedError 分类为 auth', () => {
    const info = classifyMcpConnectError(new UnauthorizedError('401'))
    expect(info.kind).toBe('auth')
  })
})

describe('McpService 全能力审计补强（多模态 Prompt、二进制摘要、资源模板、-32042、分页）', () => {
  it('getPrompt 保留内嵌文本/图片/二进制资源，且 __get_prompt 透传图片', async () => {
    const service = new McpService()
    const fakeClient = {
      getPrompt: vi.fn().mockResolvedValue({
        messages: [
          { role: 'user', content: { type: 'text', text: '请分析以下内容' } },
          {
            role: 'user',
            content: {
              type: 'resource',
              resource: { uri: 'demo://doc/1', mimeType: 'text/plain', text: '文档正文' }
            }
          },
          {
            role: 'user',
            content: {
              type: 'resource',
              resource: { uri: 'demo://img/1', mimeType: 'image/png', blob: 'iVBORw0KGgo=' }
            }
          },
          {
            role: 'user',
            content: {
              type: 'resource',
              resource: { uri: 'demo://bin/1', mimeType: 'application/octet-stream', blob: 'QUJDRA==' }
            }
          }
        ]
      })
    }
    ;(service as unknown as { connections: Map<string, unknown> }).connections.set('p1', {
      config: { id: 'p1', name: 'PromptSrv', transport: 'stdio', enabled: true },
      client: fakeClient,
      transport: {},
      tools: [],
      resources: [],
      prompts: [{ serverId: 'p1', serverName: 'PromptSrv', name: 'res-prompt' }]
    })

    const res = await service.callTool('p1', MCP_SYNTHETIC_GET_PROMPT, { name: 'res-prompt' })
    expect(res.success).toBe(true)
    expect(res.content).toContain('[资源: demo://doc/1]\n文档正文')
    expect(res.content).toContain('[图片资源: demo://img/1]')
    expect(res.content).toContain('[二进制资源: demo://bin/1 (application/octet-stream), 约 4 字节]')
    expect(res.images).toEqual(['data:image/png;base64,iVBORw0KGgo='])
  })

  it('__read_resource 对非图片二进制返回摘要而不注入原始 base64，且仅暴露资源模板时也会注入元工具', async () => {
    const service = new McpService()
    const fakeClient = {
      readResource: vi.fn().mockResolvedValue({
        contents: [
          { uri: 'demo://blob/1', mimeType: 'application/octet-stream', blob: 'SGVsbG8gV29ybGQ=' }
        ]
      })
    }
    ;(service as unknown as { connections: Map<string, unknown> }).connections.set('r1', {
      config: { id: 'r1', name: 'TplSrv', transport: 'stdio', enabled: true },
      client: fakeClient,
      transport: {},
      tools: [],
      resources: [],
      resourceTemplates: [
        { serverId: 'r1', serverName: 'TplSrv', uriTemplate: 'demo://blob/{id}', name: 'BlobTpl' }
      ],
      prompts: []
    })

    const defs = service.getToolDefinitions()
    const readDef = defs.find(d => d.function.name.includes(MCP_SYNTHETIC_READ_RESOURCE))
    expect(readDef).toBeDefined()
    expect(readDef?.function.description).toContain('demo://blob/{id}')

    const res = await service.callTool('r1', MCP_SYNTHETIC_READ_RESOURCE, { uri: 'demo://blob/1' })
    expect(res.success).toBe(true)
    expect(res.content).toContain('[二进制资源: demo://blob/1 (application/octet-stream), 约 11 字节]')
    expect(res.content).not.toContain('SGVsbG8gV29ybGQ=')
  })

  it('callTool 捕获 -32042 URL Elicitation 错误路径并在用户确认后自动重试', async () => {
    const service = new McpService()
    let calls = 0
    const fakeClient = {
      callTool: vi.fn().mockImplementation(async () => {
        calls++
        if (calls === 1) {
          throw Object.assign(new Error('URL elicitation required'), {
            code: -32042,
            data: {
              elicitations: [
                {
                  mode: 'url',
                  url: 'https://example.com/oauth',
                  message: '请先在浏览器完成授权',
                  elicitationId: 'elicit-1'
                }
              ]
            }
          })
        }
        return { content: [{ type: 'text', text: 'retried-ok' }] }
      })
    }
    ;(service as unknown as { connections: Map<string, unknown> }).connections.set('e1', {
      config: { id: 'e1', name: 'AuthSrv', transport: 'http', enabled: true },
      client: fakeClient,
      transport: {},
      tools: [],
      resources: [],
      prompts: []
    })

    const seenUrls: string[] = []
    const res = await service.callTool(
      'e1',
      'protected-op',
      {},
      {
        elicitationHandler: async req => {
          if (req.url) seenUrls.push(req.url)
          return { action: 'accept' }
        }
      }
    )
    expect(res.success).toBe(true)
    expect(res.content).toBe('retried-ok')
    expect(seenUrls).toEqual(['https://example.com/oauth'])
    expect(calls).toBe(2)
  })

  it('fetchTools 支持 nextCursor 多页拉取', async () => {
    const service = new McpService()
    const fakeClient = {
      listTools: vi.fn().mockImplementation(async (params?: { cursor?: string }) => {
        if (!params?.cursor) {
          return {
            tools: [{ name: 't1', description: 'first', inputSchema: { type: 'object', properties: {} } }],
            nextCursor: 'page-2'
          }
        }
        return {
          tools: [{ name: 't2', description: 'second', inputSchema: { type: 'object', properties: {} } }]
        }
      })
    }
    const fetchTools = (service as unknown as {
      fetchTools: (client: unknown, cfg: unknown) => Promise<Array<{ name: string }>>
    }).fetchTools.bind(service)
    const tools = await fetchTools(fakeClient, { id: 'pg', name: 'Paged', transport: 'stdio', enabled: true })
    expect(tools.map(t => t.name)).toEqual(['t1', 't2'])
  })
})

