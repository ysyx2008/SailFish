/**
 * Gateway Token 持久化服务级测试
 *
 * 直接驱动 GatewayService 实例 + 真实 HTTP 请求，覆盖：
 * - 哈希模式启动（模拟重启后复用同一 Token，明文不可见）；
 * - 无 Token / 哈希损坏时的兜底：生成新 Token 且鉴权不降级（红线）；
 * - 重新生成 Token 后旧 Token 立即失效、已建立的 SSE 连接一并断开。
 */

import * as http from 'http'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

vi.mock('../web-chat.service', () => ({
  WebChatService: class {},
  VISIBLE_STEP_TYPES: new Set()
}))
vi.mock('../watch/store', () => ({ getWatchStore: () => ({}) }))
vi.mock('../sensor/event-bus', () => ({ getEventBus: () => ({ emit: vi.fn() }) }))

import { GatewayService } from '../gateway.service'
import { hashGatewayToken, isGatewayTokenHash, verifyGatewayToken } from '../gateway-token'

const TOKEN_A = 'a'.repeat(64)
const TOKEN_B = 'b'.repeat(64)

const chatStub = {
  isRunning: false,
  pendingConfirm: null,
  executionMode: 'relaxed',
  getAgentStatus: () => ({ state: 'idle' }),
  getState: () => ({ isRunning: false, history: [] as unknown[] }),
  subscribe: () => () => {},
  getConfigValue: () => 'zh-CN'
}

describe('Gateway Token 持久化', () => {
  let service: GatewayService | null = null
  let baseUrl = ''

  afterEach(async () => {
    if (service) {
      await service.stop()
      service = null
    }
  })

  async function startService(config: { apiToken: string; apiTokenHash?: string }): Promise<GatewayService> {
    service = new GatewayService()
    service.setDependencies({ webChatService: chatStub as never, mainWindow: null })
    const result = await service.start({
      enabled: true,
      port: 0,
      host: '127.0.0.1',
      ...config
    })
    expect(result.success).toBe(true)
    const address = (service as unknown as { server: { address(): { port: number } } }).server.address()
    baseUrl = `http://127.0.0.1:${address.port}`
    return service
  }

  async function validate(token: string): Promise<boolean> {
    const res = await fetch(`${baseUrl}/api/auth/validate`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    const body = (await res.json()) as { valid: boolean }
    return body.valid
  }

  async function statusCode(headers?: Record<string, string>): Promise<number> {
    const res = await fetch(`${baseUrl}/api/chat/status`, { headers })
    await res.text()
    return res.status
  }

  it('哈希模式启动：重启后复用同一 Token，明文不可见', async () => {
    const hash = hashGatewayToken(TOKEN_A)
    const svc = await startService({ apiToken: '', apiTokenHash: hash })

    expect(await validate(TOKEN_A)).toBe(true)
    expect(await validate(TOKEN_B)).toBe(false)
    expect(await statusCode()).toBe(401)
    expect(await statusCode({ Authorization: `Bearer ${TOKEN_A}` })).toBe(200)
    // 哈希模式下主进程拿不到明文，落盘哈希保持不变
    expect(svc.getApiTokenPlaintext()).toBeNull()
    expect(svc.getApiTokenHash()).toBe(hash)
  })

  it('无 Token 启动：现场生成新 Token，鉴权不降级（红线）', async () => {
    const svc = await startService({ apiToken: '' })

    // 没有任何凭据时受保护端点仍然 401，不存在无鉴权放行路径
    expect(await statusCode()).toBe(401)
    expect(await statusCode({ Authorization: 'Bearer ' })).toBe(401)

    const generated = svc.getApiTokenPlaintext()
    expect(generated).toMatch(/^[0-9a-f]{64}$/)
    expect(await validate(generated!)).toBe(true)
    // 生成的同时产出可落盘的哈希
    expect(isGatewayTokenHash(svc.getApiTokenHash())).toBe(true)
    expect(verifyGatewayToken(generated!, svc.getApiTokenHash())).toBe(true)
  })

  it('落盘哈希损坏：按缺失处理生成新 Token，鉴权不降级（红线）', async () => {
    const svc = await startService({ apiToken: '', apiTokenHash: 'corrupted-not-a-hash' })

    expect(await statusCode()).toBe(401)
    const generated = svc.getApiTokenPlaintext()
    expect(generated).toMatch(/^[0-9a-f]{64}$/)
    expect(await validate(generated!)).toBe(true)
    // 损坏值已被新哈希覆盖
    expect(isGatewayTokenHash(svc.getApiTokenHash())).toBe(true)
  })

  it('重新生成：旧 Token 立即失效，已建立的 SSE 连接一并断开', async () => {
    const svc = await startService({ apiToken: '', apiTokenHash: hashGatewayToken(TOKEN_A) })

    // 先校验两次：第一次走 scrypt，第二次走已验证摘要缓存
    expect(await validate(TOKEN_A)).toBe(true)
    expect(await validate(TOKEN_A)).toBe(true)

    // 用旧 Token 建立一条 SSE 长连接（全局事件旁听）
    const address = (svc as unknown as { server: { address(): { port: number } } }).server.address()
    const sseClosed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE 连接未被服务端断开')), 2000)
      const req = http.get(
        {
          host: '127.0.0.1',
          port: address.port,
          path: '/api/chat/events',
          headers: { Authorization: `Bearer ${TOKEN_A}` }
        },
        (res) => {
          res.on('data', () => {})
          res.on('close', () => {
            clearTimeout(timer)
            resolve()
          })
          res.on('error', () => {
            clearTimeout(timer)
            resolve()
          })
        }
      )
      req.on('error', () => {})
    })
    // 等 init 帧到达，确认连接已建立
    await new Promise((resolve) => setTimeout(resolve, 100))

    svc.setApiToken(TOKEN_B)

    // 旧 Token 立即失效（连已验证摘要缓存也已清空），新 Token 可用
    expect(await validate(TOKEN_A)).toBe(false)
    expect(await validate(TOKEN_B)).toBe(true)
    expect(await statusCode({ Authorization: `Bearer ${TOKEN_A}` })).toBe(401)
    // 已建立的长连接被服务端断开，必须用新 Token 重新进入
    await sseClosed
    expect(svc.getApiTokenPlaintext()).toBe(TOKEN_B)
    expect(verifyGatewayToken(TOKEN_B, svc.getApiTokenHash())).toBe(true)
  })

  it('明文注入启动（既有调用方）：以注入 Token 为准并产出哈希', async () => {
    const svc = await startService({ apiToken: TOKEN_A })

    expect(await validate(TOKEN_A)).toBe(true)
    expect(svc.getApiTokenPlaintext()).toBe(TOKEN_A)
    expect(verifyGatewayToken(TOKEN_A, svc.getApiTokenHash())).toBe(true)
  })

  it('停服状态下重新生成后再用落盘哈希启动，仍保留刚生成的明文展示', async () => {
    const svc = await startService({ apiToken: TOKEN_A })
    await svc.stop()

    svc.setApiToken(TOKEN_B)
    const savedHash = svc.getApiTokenHash()!
    expect(svc.getApiTokenPlaintext()).toBe(TOKEN_B)

    // 模拟 main.ts gateway:start 仅传入空明文 + 落盘哈希
    const res = await svc.start({
      enabled: true,
      port: 0,
      host: '127.0.0.1',
      apiToken: '',
      apiTokenHash: savedHash
    })
    expect(res.success).toBe(true)
    const addr = (svc as unknown as { server: { address(): { port: number } } }).server.address()
    baseUrl = `http://127.0.0.1:${addr.port}`
    expect(svc.getApiTokenPlaintext()).toBe(TOKEN_B)
    expect(await validate(TOKEN_B)).toBe(true)
  })

  it('哈希模式下连续多次错误 Token 触发按 IP 限流（429），防止 scrypt 阻塞', async () => {
    await startService({ apiToken: '', apiTokenHash: hashGatewayToken(TOKEN_A) })

    for (let i = 0; i < 30; i++) {
      expect(await statusCode({ Authorization: `Bearer wrong-token-${i}` })).toBe(401)
    }
    expect(await statusCode({ Authorization: 'Bearer wrong-token-overflow' })).toBe(429)
  })

  it('/chat 页面内嵌脚本语法合法且在 401 时统一触发重新认证并恢复事件流', async () => {
    await startService({ apiToken: TOKEN_A })

    const res = await fetch(`${baseUrl}/chat`)
    expect(res.status).toBe(200)
    const html = await res.text()
    const match = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(match).not.toBeNull()
    const scriptBody = match![1]

    // 确认内嵌 JS 无语法错误
    expect(() => new Function(scriptBody)).not.toThrow()
    // 确认 401 统一清 Token、停重连、弹登录遮罩，并在重新登录后全量刷新历史与重建事件流
    expect(scriptBody).toContain('function handleUnauthorized(')
    expect(scriptBody).toContain('if (r.status === 401)')
    expect(scriptBody).toContain('loadHistory(true);')
    expect(scriptBody).toContain('connectEventStream();')
  })
})
