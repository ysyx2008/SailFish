import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as http from 'http'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}))

import { WebChatService, VISIBLE_STEP_TYPES } from '../web-chat.service'
import { GatewayService } from '../gateway.service'
import { SailFish } from '../agent/sailfish'
import {
  AttachmentValidationError,
  MAX_WEB_ATTACHMENT_BYTES,
  sanitizeFilename,
  saveUploadedAttachment,
} from '../web-chat-attachments'

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sf-web-chat-test-'))
}

function makeWebChat(opts?: {
  executionMode?: 'strict' | 'relaxed' | 'free'
  autoApprovalReview?: boolean
  activeProfileId?: string
  profiles?: any[]
}) {
  const svc = new WebChatService()
  const agentService = {
    runAssistant: vi.fn().mockImplementation(async (_id: string, _msg: string, _ctx: any, _cfg: any, _pid: any, cbs: any) => {
      cbs?.onComplete?.('r1', 'done')
      return 'done'
    }),
    abort: vi.fn().mockReturnValue(true),
    confirmToolCall: vi.fn().mockReturnValue(true),
    getRunStatus: vi.fn().mockReturnValue({ isRunning: false }),
    cleanupAgent: vi.fn(),
    addUserMessage: vi.fn().mockReturnValue(true),
    updateConfig: vi.fn(),
  }
  const store: Record<string, any> = {
    language: 'zh-CN',
    executionMode: opts?.executionMode ?? 'relaxed',
    autoApprovalReview: opts?.autoApprovalReview ?? false,
  }
  const profiles = opts?.profiles ?? [
    {
      id: 'p-default',
      name: 'Claude Sonnet',
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      modelType: 'vision',
      apiKey: 'sk-secret-key-1',
      baseUrl: 'https://api.example.com',
      headers: { 'X-Secret': 'top-secret' },
    },
    {
      id: 'p-fast',
      name: 'DeepSeek Chat',
      model: 'deepseek-chat',
      provider: 'deepseek',
      modelType: 'chat',
      apiKey: 'sk-secret-key-2',
    },
  ]
  const configService = {
    getActiveAiProfile: vi.fn().mockReturnValue(opts?.activeProfileId ?? 'p-default'),
    getAiProfiles: vi.fn().mockReturnValue(profiles),
    hasVisionCapability: vi.fn().mockReturnValue(true),
    getAgentDebugMode: vi.fn().mockReturnValue(false),
    get: vi.fn((k: string) => store[k]),
    set: vi.fn((k: string, v: any) => { store[k] = v }),
  }
  svc.setDependencies({
    agentService,
    configService,
    mainWindow: null,
  })
  return { svc, agentService, configService }
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('WebChatService approvalMode / model selection / attachments', () => {
  it('defaults approvalMode from desktop settings (new-conversation starting mode)', () => {
    const { svc } = makeWebChat({ executionMode: 'relaxed', autoApprovalReview: true })
    expect(svc.approvalMode).toBe('autoReview')
    expect(svc.executionMode).toBe('relaxed')
  })

  it('persists and restores webChatApprovalMode, webChatProfileId and webChatThinkingMode across restarts', () => {
    const { svc, configService } = makeWebChat({ executionMode: 'relaxed', autoApprovalReview: false })
    svc.approvalMode = 'autoReview'
    expect(svc.setProfileId('p-fast')).toBe(true)
    expect(svc.setThinkingMode('high')).toBe(true)
    expect(svc.setThinkingMode('invalid' as any)).toBe(false)

    expect(configService.set).toHaveBeenCalledWith('webChatApprovalMode', 'autoReview')
    expect(configService.set).toHaveBeenCalledWith('webChatProfileId', 'p-fast')
    expect(configService.set).toHaveBeenCalledWith('webChatThinkingMode', 'high')

    // 模拟重启后新建 WebChatService 实例，复用同一份持久化配置
    const restarted = new WebChatService()
    restarted.setDependencies({
      agentService: {
        runAssistant: vi.fn(),
        abort: vi.fn(),
        confirmToolCall: vi.fn(),
        getRunStatus: vi.fn(),
        cleanupAgent: vi.fn(),
        addUserMessage: vi.fn(),
      },
      configService,
      mainWindow: null,
    })
    expect(restarted.approvalMode).toBe('autoReview')
    expect(restarted.getEffectiveProfileId()).toBe('p-fast')
    expect(restarted.getThinkingMode()).toBe('high')

    // 恢复跟随模型
    expect(restarted.setThinkingMode(null)).toBe(true)
    expect(restarted.getThinkingMode()).toBeUndefined()
    expect(configService.set).toHaveBeenCalledWith('webChatThinkingMode', '')
  })

  it('passes autoApprovalReview=true to runAssistant and syncs updateConfig when switching to autoReview', async () => {
    const { svc, agentService } = makeWebChat({ executionMode: 'relaxed', autoApprovalReview: false })
    svc.approvalMode = 'autoReview'

    expect(agentService.updateConfig).toHaveBeenCalledWith(svc.getAgentId(), {
      executionMode: 'relaxed',
      autoApprovalReview: true,
    })

    await svc.sendMessage('帮我检查日志', undefined, 'web')
    expect(agentService.runAssistant).toHaveBeenCalledTimes(1)
    const [, , , config] = agentService.runAssistant.mock.calls[0]
    expect(config.executionMode).toBe('relaxed')
    expect(config.autoApprovalReview).toBe(true)
  })

  it('broadcasts auto_review steps via SSE and records them in history', async () => {
    expect(VISIBLE_STEP_TYPES.has('auto_review')).toBe(true)
    const { svc, agentService } = makeWebChat({ executionMode: 'relaxed', autoApprovalReview: true })
    const events: any[] = []
    svc.subscribe(evt => events.push(evt))

    agentService.runAssistant.mockImplementation(async (_id, _msg, _ctx, _cfg, _pid, cbs) => {
      cbs.onStep('r1', { id: 'ar-1', type: 'auto_review', content: '正在替你看：执行命令', isStreaming: true })
      cbs.onStep('r1', { id: 'ar-1', type: 'auto_review', content: '替你放行：执行命令\n风险低', isStreaming: false })
      cbs.onComplete('r1', '完成')
      return '完成'
    })

    await svc.sendMessage('删掉临时缓存', undefined, 'web')
    expect(events.some(e => e.type === 'step' && e.step.type === 'auto_review')).toBe(true)
    expect(events.some(e => e.type === 'step_update' && e.step.content.includes('替你放行'))).toBe(true)
    const assistantMsg = svc.getHistory().find(m => m.role === 'assistant')
    expect(assistantMsg?.steps?.some((s: any) => s.type === 'auto_review')).toBe(true)
  })

  it('sanitizes model list (no apiKey/baseUrl/headers) and scopes model selection to Web session only', async () => {
    const { svc, agentService, configService } = makeWebChat()
    const models = svc.getAvailableModels()
    expect(models).toHaveLength(2)
    expect(models[0]).toEqual({
      id: 'p-default',
      name: 'Claude Sonnet',
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      modelType: 'vision',
      isDefault: true,
    })
    expect(JSON.stringify(models)).not.toContain('sk-secret-key')
    expect(JSON.stringify(models)).not.toContain('api.example.com')
    expect(JSON.stringify(models)).not.toContain('top-secret')

    expect(svc.setProfileId('non-existent')).toBe(false)
    expect(svc.setProfileId('p-fast')).toBe(true)
    expect(svc.getEffectiveProfileId()).toBe('p-fast')
    expect(agentService.updateConfig).toHaveBeenCalledWith(svc.getAgentId(), { profileId: 'p-fast' })

    await svc.sendMessage('你好', undefined, 'web')
    const [, , , , profileId] = agentService.runAssistant.mock.calls[0]
    expect(profileId).toBe('p-fast')
    // 桌面默认激活模型未被改写
    expect(configService.getActiveAiProfile()).toBe('p-default')
  })

  it('supports image, text document, and binary attachments in sendMessage and supplement', async () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const { svc, agentService } = makeWebChat()

    // 1x1 透明 PNG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
    const img = await svc.uploadAttachment({
      filename: '../../evil/screen.png',
      mimeType: 'image/png',
      dataBase64: `data:image/png;base64,${pngBase64}`,
    }, dir)
    expect(img.filename).toBe('screen.png')
    expect(img.isImage).toBe(true)

    const txt = await svc.uploadAttachment({
      filename: 'notes.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('hello attachment doc', 'utf-8').toString('base64'),
    }, dir)
    expect(txt.isImage).toBe(false)

    const bin = await svc.uploadAttachment({
      filename: 'data.bin',
      mimeType: 'application/octet-stream',
      dataBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
    }, dir)

    // 纯附件发送（无正文）
    await svc.sendMessage('', undefined, 'web', { attachmentIds: [img.id, txt.id, bin.id] })
    const [, promptText, context] = agentService.runAssistant.mock.calls[0]
    expect(context.images).toHaveLength(1)
    expect(context.images[0]).toMatch(/^data:image\/png;base64,/)
    expect(context.previewImages).toHaveLength(1)
    expect(context.documentContext).toContain('hello attachment doc')
    expect(context.attachments).toHaveLength(3)
    expect(promptText).toContain(bin.filePath)

    // 已消费的附件 ID 不允许重复提交
    await expect(svc.sendMessage('again', undefined, 'web', { attachmentIds: [img.id] }))
      .rejects.toThrow(AttachmentValidationError)

    // 运行中补充消息携带附件
    const supFile = await svc.uploadAttachment({
      filename: 'extra.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('supplement doc', 'utf-8').toString('base64'),
    }, dir)
    ;(svc as any)._isRunning = true
    const ok = await svc.supplement('', [supFile.id])
    expect(ok).toBe(true)
    expect(agentService.addUserMessage).toHaveBeenCalledTimes(1)
    const [, , supAtts, supDocCtx] = agentService.addUserMessage.mock.calls[0]
    expect(supAtts).toHaveLength(1)
    expect(supDocCtx).toContain('supplement doc')
  })

  it('sanitizes filenames and rejects oversized uploads with 413', async () => {
    expect(sanitizeFilename('../../../etc/passwd')).toBe('passwd')
    expect(sanitizeFilename('a/b\\c:d*?.txt')).toBe('c_d__.txt')

    const dir = makeTempDir()
    tempDirs.push(dir)
    const oversizedBase64 = 'A'.repeat(Math.ceil(((MAX_WEB_ATTACHMENT_BYTES + 1024) * 4) / 3))
    await expect(
      saveUploadedAttachment({ filename: 'huge.bin', dataBase64: oversizedBase64 }, dir)
    ).rejects.toMatchObject({ statusCode: 413 })
  })
})

function requestJson(
  port: number,
  method: string,
  reqPath: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; body: any; raw: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      let raw = ''
      res.on('data', chunk => { raw += chunk.toString('utf-8') })
      res.on('end', () => {
        let parsed: any = null
        try { parsed = JSON.parse(raw) } catch { /* non-json */ }
        resolve({ status: res.statusCode || 0, body: parsed, raw, headers: res.headers })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('GatewayService new Web endpoints (auth, models, settings, upload, chat)', () => {
  let gateway: GatewayService | null = null
  afterEach(async () => {
    if (gateway) {
      await gateway.stop()
      gateway = null
    }
  })

  it('enforces Bearer auth and handles models, settings, upload, and chat with approvalMode + profileId + attachmentIds', async () => {
    const { svc, agentService } = makeWebChat()
    gateway = new GatewayService()
    gateway.setDependencies({ webChatService: svc, mainWindow: null })

    const token = 'test-token-web-parity-123456'
    const started = await gateway.start({ enabled: true, port: 0, host: '127.0.0.1', apiToken: token })
    expect(started.success).toBe(true)
    const port = (gateway as any).server.address().port as number

    // 未鉴权必须返回 401
    expect((await requestJson(port, 'GET', '/api/chat/models')).status).toBe(401)
    expect((await requestJson(port, 'POST', '/api/chat/settings', undefined, { approvalMode: 'autoReview' })).status).toBe(401)
    expect((await requestJson(port, 'POST', '/api/chat/upload', undefined, { filename: 'a.txt', dataBase64: 'QQ==' })).status).toBe(401)

    // GET /api/chat/models
    const modelsRes = await requestJson(port, 'GET', '/api/chat/models', token)
    expect(modelsRes.status).toBe(200)
    expect(modelsRes.body.models).toHaveLength(2)
    expect(modelsRes.body.activeProfileId).toBe('p-default')
    expect(modelsRes.raw).not.toContain('sk-secret-key')

    // POST /api/chat/settings
    const setRes = await requestJson(port, 'POST', '/api/chat/settings', token, {
      approvalMode: 'autoReview',
      profileId: 'p-fast',
      thinkingMode: 'high',
    })
    expect(setRes.status).toBe(200)
    expect(setRes.body).toEqual({
      approvalMode: 'autoReview',
      executionMode: 'relaxed',
      profileId: 'p-fast',
      thinkingMode: 'high',
    })

    // 重置思考模式回跟随模型（null）
    const resetThinkingRes = await requestJson(port, 'POST', '/api/chat/settings', token, {
      thinkingMode: null,
    })
    expect(resetThinkingRes.status).toBe(200)
    expect(resetThinkingRes.body.thinkingMode).toBeNull()

    // 非法 approvalMode / profileId / thinkingMode 返回 400
    expect((await requestJson(port, 'POST', '/api/chat/settings', token, { approvalMode: 'bogus' })).status).toBe(400)
    expect((await requestJson(port, 'POST', '/api/chat/settings', token, { profileId: 'missing' })).status).toBe(400)
    expect((await requestJson(port, 'POST', '/api/chat/settings', token, { thinkingMode: 'ultra' })).status).toBe(400)

    // POST /api/chat/upload
    const uploadRes = await requestJson(port, 'POST', '/api/chat/upload', token, {
      filename: 'hello.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('gateway upload content', 'utf-8').toString('base64'),
    })
    expect(uploadRes.status).toBe(200)
    expect(uploadRes.body.id).toBeTruthy()
    expect(uploadRes.body.filename).toBe('hello.txt')

    // 无效 attachmentIds 在开启 SSE 前返回 400 JSON
    const badChat = await requestJson(port, 'POST', '/api/chat', token, {
      message: 'test',
      attachmentIds: ['unknown-id'],
    })
    expect(badChat.status).toBe(400)

    // POST /api/chat 携带全部新字段
    const chatRes = await requestJson(port, 'POST', '/api/chat', token, {
      message: '',
      approvalMode: 'autoReview',
      profileId: 'p-fast',
      thinkingMode: 'xhigh',
      attachmentIds: [uploadRes.body.id],
    })
    expect(chatRes.status).toBe(200)
    expect(chatRes.headers['content-type']).toContain('text/event-stream')
    expect(chatRes.raw).toContain('"type":"complete"')

    expect(agentService.runAssistant).toHaveBeenCalledTimes(1)
    const [, , ctx, cfg, pid] = agentService.runAssistant.mock.calls[0]
    expect(cfg.autoApprovalReview).toBe(true)
    expect(cfg.executionMode).toBe('relaxed')
    expect(cfg.thinkingMode).toBe('xhigh')
    expect(pid).toBe('p-fast')
    expect(ctx.documentContext).toContain('gateway upload content')
  })

  it('never emits duplicate text_new when the same message step updates after tool_call / auto_review', async () => {
    const { svc, agentService } = makeWebChat({ executionMode: 'relaxed', autoApprovalReview: true })
    const busEvents: any[] = []
    svc.subscribe(evt => busEvents.push(evt))

    agentService.runAssistant.mockImplementation(async (_id, _msg, _ctx, _cfg, _pid, cbs) => {
      cbs.onStep('r1', { id: 'm1', type: 'message', content: '先造临时文件再删', isStreaming: true })
      cbs.onStep('r1', { id: 't1', type: 'tool_call', toolName: 'exec', toolArgs: { command: 'rm /tmp/a' } })
      cbs.onStep('r1', { id: 'm1', type: 'message', content: '先造临时文件再删', isStreaming: false })
      cbs.onStep('r1', { id: 'ar1', type: 'auto_review', content: '替你放行：exec', isStreaming: false })
      cbs.onStep('r1', { id: 'm1', type: 'message', content: '先造临时文件再删', isStreaming: false })
      cbs.onComplete('r1', '完成')
      return '完成'
    })

    gateway = new GatewayService()
    gateway.setDependencies({ webChatService: svc, mainWindow: null })
    const token = 'test-token-dedup-123456'
    await gateway.start({ enabled: true, port: 0, host: '127.0.0.1', apiToken: token })
    const port = (gateway as any).server.address().port as number

    const chatRes = await requestJson(port, 'POST', '/api/chat', token, {
      message: '测试一次rm命令',
      approvalMode: 'autoReview',
    })
    expect(chatRes.status).toBe(200)

    const sseEvents = chatRes.raw
      .split('\n')
      .filter(l => l.startsWith('data: '))
      .map(l => JSON.parse(l.slice(6)))

    expect(sseEvents.filter(e => e.type === 'text_new' && e.stepId === 'm1')).toHaveLength(1)
    expect(sseEvents.filter(e => e.type === 'text_replace' && e.stepId === 'm1').length).toBeGreaterThanOrEqual(2)
    expect(busEvents.filter(e => e.type === 'text_new' && e.stepId === 'm1')).toHaveLength(1)
  })
})

describe('SailFish remoteChannel=web surface boundaries', () => {
  it('hides artifact panel and terminal seat tools when remoteChannel is web', () => {
    const agent = new SailFish({ hostHasUi: true } as any, undefined, 'remote-agent-test-web')
    ;(agent as any)._lastContext = {
      terminalOutput: [],
      systemInfo: { os: 'darwin', shell: '/bin/zsh' },
      terminalType: 'assistant',
      remoteChannel: 'web',
    }
    expect(agent.hasArtifactPanel()).toBe(false)
    expect(agent.hasTerminalSeat()).toBe(false)

    const toolNames = (agent as any).getAvailableTools().map((t: any) => t.function.name)
    expect(toolNames).not.toContain('manage_workbench_artifacts')
    expect(toolNames).not.toContain('list_workbench_artifacts')
    expect(toolNames).not.toContain('manage_pane')
  })
})
