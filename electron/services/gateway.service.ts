/**
 * Gateway Service - 远程 Agent 交互服务
 * 
 * 提供一个轻量级 HTTP 服务器，允许通过浏览器远程与 Agent 交互。
 * 
 * 架构：
 * - Express HTTP 服务器 + API Token 鉴权
 * - SSE (Server-Sent Events) 用于流式输出
 * - 内嵌 HTML 聊天页面（自包含，无外部依赖）
 * - 服务端持久化 PTY 终端
 * 
 * API 端点：
 * - GET  /chat               → 聊天页面
 * - POST /api/chat           → 发送消息（Agent 空闲时返回 SSE 流；运行中自动降级为补充信息，返回 JSON）
 * - GET  /api/chat/events    → 实时事件 SSE 流（旁听所有通道的 Agent 事件）
 * - GET  /api/chat/history   → 获取历史
 * - POST /api/chat/abort     → 中止执行
 * - POST /api/chat/confirm   → 确认工具调用
 * - GET  /api/chat/status    → 获取状态
 * - POST /api/chat/clear     → 清空历史
 * - GET  /api/health         → 健康检查
 */

import * as http from 'http'
import * as crypto from 'crypto'
import { THINKING_MODES, isApprovalMode, type ApprovalMode, type ExecutionMode, type ThinkingMode } from '@shared/types'
import { WebChatService, VISIBLE_STEP_TYPES } from './web-chat.service'
import { AttachmentValidationError } from './web-chat-attachments'
import {
  generateGatewayToken,
  hashGatewayToken,
  isGatewayTokenHash,
  verifyGatewayTokenAsync
} from './gateway-token'
import { createLogger } from '../utils/logger'
import { ChunkTextDecoder } from '../utils/encoding'
import { getWatchStore } from './watch/store'
import { getEventBus } from './sensor/event-bus'
import type { HttpRouteEntry } from './plugin/types'
import { PLUGIN_ROUTE_PREFIX, isCanonicalPluginRouteEntry } from './plugin/loader'
import { resolvePluginRouteConflicts } from './plugin/registry'
import { oemConfig } from '@shared/oem-runtime'

/** 钩子正文超过上限时抛出。调用方先回 413，再断开，避免整段堆进内存。 */
class WebhookBodyTooLarge extends Error {
  constructor() {
    super('webhook body too large')
    this.name = 'WebhookBodyTooLarge'
  }
}

const log = createLogger('Gateway')

// 类型定义 ---------------------------------------------------------------

export interface GatewayConfig {
  enabled: boolean
  port: number
  /** Token 明文：仅本进程生成 / 注入时持有；持久化恢复时为空，走 apiTokenHash 校验 */
  apiToken: string
  /** Token 的 scrypt 哈希（落盘形式）；与 apiToken 二选一，明文优先 */
  apiTokenHash?: string
  host: string  // 监听地址，默认 '0.0.0.0'
}

export interface GatewayDependencies {
  webChatService: WebChatService
  mainWindow: {
    webContents: {
      send: (channel: string, ...args: any[]) => void
      isDestroyed: () => boolean
    }
  } | null
}

// 审计日志
interface AuditLogEntry {
  id: string
  timestamp: number
  type: 'connection' | 'task_start' | 'tool_call' | 'task_complete' | 'task_error' | 'confirm' | 'supplement'
  clientIp?: string
  summary: string
  details?: Record<string, unknown>
}

// GatewayService 实现 ----------------------------------------------------

export class GatewayService {
  private server: http.Server | null = null
  private deps: GatewayDependencies | null = null
  private config: GatewayConfig = {
    enabled: false,
    port: 3721,
    apiToken: '',
    host: '0.0.0.0'
  }
  private auditLog: AuditLogEntry[] = []
  private static readonly MAX_AUDIT_LOG = 500  // 最多保留 500 条记录
  private pluginRoutes: HttpRouteEntry[] = []
  /** Token 的 scrypt 哈希（落盘形式）；校验基准始终存在，无基准即不启动鉴权之外的任何状态 */
  private apiTokenHash = ''
  /** 哈希模式下已通过 scrypt 校验的候选 Token 摘要，避免每个请求都跑一遍 scrypt */
  private verifiedTokenDigests = new Set<string>()
  /** 已建立的客户端长连接（SSE），Token 更换时一并断开 */
  private clientConnections = new Set<http.ServerResponse>()

  /** 便捷访问 Web Chat 服务 */
  private get chat(): WebChatService {
    return this.deps!.webChatService
  }

  /**
   * 注入依赖（在 main.ts 中调用）
   */
  setDependencies(deps: GatewayDependencies) {
    this.deps = deps
  }

  /**
   * 更新 mainWindow 引用（窗口创建/重建后调用）
   */
  setMainWindow(win: GatewayDependencies['mainWindow']) {
    if (this.deps) {
      this.deps.mainWindow = win
    }
  }

  /**
   * 注册插件 HTTP 路由（整体替换语义）。
   * Gateway 是安全边界的最终执行点，不信任上游输入：
   * 1. 逐条做 canonical entry 校验（规则唯一来源是 plugin loader 的
   *    isCanonicalPluginRouteEntry，含完整运行时类型检查），非法 entry 拒绝并记录错误；
   * 2. 再做 method+path 冲突检测：同一 path 只能有一个 owner，冲突时拒绝后注册者。
   */
  registerPluginRoutes(routes: HttpRouteEntry[]): void {
    if (!Array.isArray(routes)) {
      log.error('registerPluginRoutes called with non-array payload, ignoring')
      return
    }
    const valid = routes.filter(r => this.guardPluginRouteEntry(r))
    this.pluginRoutes = resolvePluginRouteConflicts(valid)
    if (this.pluginRoutes.length > 0) {
      log.info(`Registered ${this.pluginRoutes.length} plugin HTTP route(s)`)
    }
  }

  /** 校验单条插件路由 entry，非法时记录错误日志。规则实现见 plugin loader。 */
  private guardPluginRouteEntry(route: unknown): boolean {
    if (isCanonicalPluginRouteEntry(route)) return true
    const desc = route && typeof route === 'object'
      ? ['method', 'path', 'pluginId']
          .map(k => `${k}: ${String((route as Record<string, unknown>)[k])}`)
          .join(' ')
      : String(route)
    log.error(`Rejected illegal plugin route entry: ${desc} — path must stay under ${PLUGIN_ROUTE_PREFIX}/{pluginId}/`)
    return false
  }

  /**
   * 启动 Gateway 服务
   */
  async start(config: GatewayConfig): Promise<{ success: boolean; error?: string }> {
    if (this.server) {
      return { success: false, error: 'Gateway already running' }
    }
    if (!this.deps) {
      return { success: false, error: 'Dependencies not set' }
    }

    // 先留住本进程已有的校验基准（如停止状态下重新生成过的 Token），
    // 再被本次启动配置覆盖
    const previousToken = this.config.apiToken
    const previousHash = this.apiTokenHash
    this.config = { ...config }

    // 解析 Token 校验基准（任何情况都不允许无鉴权启动）：
    // 1. 本次给了明文 Token → 以它为准并算出哈希；
    // 2. 本次给了落盘哈希 → 哈希模式（明文不可知，重启恢复即此模式）；
    // 3. 本进程已有基准（重新生成后未重启服务）→ 保留；
    // 4. 什么都没有 / 哈希已损坏 → 现场生成新 Token，明文仅本进程持有。
    if (this.config.apiToken) {
      this.apiTokenHash = hashGatewayToken(this.config.apiToken)
    } else if (isGatewayTokenHash(config.apiTokenHash)) {
      this.apiTokenHash = config.apiTokenHash
      // 停服状态下刚重新生成过 Token 再启动：落盘哈希与本进程刚生成的哈希一致，保留明文供设置页继续展示
      if (config.apiTokenHash === previousHash && previousToken) {
        this.config.apiToken = previousToken
      }
    } else if (isGatewayTokenHash(previousHash)) {
      this.apiTokenHash = previousHash
      this.config.apiToken = previousToken
    } else {
      this.config.apiToken = generateGatewayToken()
      this.apiTokenHash = hashGatewayToken(this.config.apiToken)
    }
    this.verifiedTokenDigests.clear()
    this.authFailRateLimit.clear()

    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch(err => {
          log.error('Unhandled request error:', err)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Internal error' }))
          }
        })
      })

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          resolve({ success: false, error: `Port ${this.config.port} is already in use` })
        } else {
          resolve({ success: false, error: err.message })
        }
        this.server = null
      })

      this.server.listen(this.config.port, this.config.host, () => {
        log.info(`Server started on ${this.config.host}:${this.config.port}`)
        log.info(`Chat page: http://localhost:${this.config.port}/chat`)
        resolve({ success: true })
      })
    })
  }

  /**
   * 停止 Gateway 服务
   * 注意：不销毁 PTY，因为 PTY 由 WebChatService 统一管理，IM 等通道可能仍在使用
   */
  async stop(): Promise<void> {
    this.closeAllClientConnections()
    if (this.server) {
      return new Promise((resolve) => {
        this.server!.close(() => {
          log.info('Server stopped')
          this.server = null
          resolve()
        })
      })
    }
  }

  /**
   * 获取当前配置（apiToken 仅在本进程持有明文时有值，哈希模式下为空）
   */
  getConfig(): GatewayConfig {
    return { ...this.config }
  }

  /** 当前 Token 的落盘哈希（供主进程持久化）；尚无校验基准时为空串 */
  getApiTokenHash(): string {
    return this.apiTokenHash
  }

  /** 本进程持有的 Token 明文；哈希模式（重启后）下为 null，明文不可恢复 */
  getApiTokenPlaintext(): string | null {
    return this.config.apiToken || null
  }

  /**
   * 更换 Token（设置页「重新生成」调用点）：
   * 旧 Token 立即失效，已建立的客户端长连接一并断开——只换令牌不杀会话
   * 等于换锁不防旧钥匙，旧连接必须用新 Token 重新进入。
   */
  setApiToken(token: string): void {
    this.config.apiToken = token
    this.apiTokenHash = hashGatewayToken(token)
    this.verifiedTokenDigests.clear()
    this.closeAllClientConnections()
    this.addAuditLog({
      type: 'connection',
      summary: 'API Token 已重新生成，旧 Token 与已建立的连接已失效'
    })
  }

  /** 登记一个已建立的客户端长连接，连接关闭时自动注销（仅监听 res，req 在请求读完后即会 close） */
  private trackClientConnection(res: http.ServerResponse): void {
    this.clientConnections.add(res)
    res.on('close', () => this.clientConnections.delete(res))
  }

  /** 断开全部已建立的客户端长连接（Token 更换时调用） */
  private closeAllClientConnections(): void {
    for (const res of this.clientConnections) {
      try { res.end() } catch { /* already closed */ }
      try { res.destroy() } catch { /* already closed */ }
    }
    this.clientConnections.clear()
  }

  /**
   * 是否正在运行
   */
  isRunning(): boolean {
    return this.server !== null && this.server.listening
  }

  // ==================== HTTP 请求处理 ====================

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname

    // 公开端点（无需鉴权）
    if (path === '/api/health') {
      return this.handleHealth(req, res)
    }
    if (path === '/chat') {
      return this.serveChatPage(req, res)
    }
    if (path === '/api/auth/validate') {
      return this.handleAuthValidate(req, res)
    }

    // Webhook 端点（token 嵌在 URL 中，无需 Bearer 鉴权）
    const webhookMatch = path.match(/^\/hooks\/([^/]+)$/)
    if (webhookMatch && req.method === 'POST') {
      return this.handleWebhook(req, res, webhookMatch[1])
    }

    // 鉴权
    const authResult = await this.authenticate(req)
    if (authResult === 'rate_limited') {
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Too many authentication failures' }))
      return
    }
    if (authResult !== 'ok') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    // 插件路由（在固定路由之前检查）
    const pluginRoute = this.pluginRoutes.find(
      r => r.method === req.method && r.path === path
    )
    if (pluginRoute) {
      try {
        Promise.resolve(pluginRoute.handler(req, res)).catch(err => {
          log.error(`Plugin route error: ${path}`, err)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Plugin route error' }))
          }
        })
      } catch (err) {
        log.error(`Plugin route error: ${path}`, err)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Plugin route error' }))
        }
      }
      return
    }

    // API 路由
    switch (path) {
      case '/api/chat':
        return req.method === 'POST' ? this.handleChatMessage(req, res) : this.methodNotAllowed(res)
      case '/api/chat/models':
        return req.method === 'GET' ? this.handleChatModels(req, res) : this.methodNotAllowed(res)
      case '/api/chat/settings':
        return req.method === 'POST' ? this.handleChatSettings(req, res) : this.methodNotAllowed(res)
      case '/api/chat/upload':
        return req.method === 'POST' ? this.handleChatUpload(req, res) : this.methodNotAllowed(res)
      case '/api/chat/history':
        return req.method === 'GET' ? this.handleChatHistory(req, res) : this.methodNotAllowed(res)
      case '/api/chat/abort':
        return req.method === 'POST' ? this.handleChatAbort(req, res) : this.methodNotAllowed(res)
      case '/api/chat/confirm':
        return req.method === 'POST' ? this.handleChatConfirm(req, res) : this.methodNotAllowed(res)
      case '/api/chat/status':
        return req.method === 'GET' ? this.handleChatStatus(req, res) : this.methodNotAllowed(res)
      case '/api/chat/clear':
        return req.method === 'POST' ? this.handleChatClear(req, res) : this.methodNotAllowed(res)
      case '/api/chat/events':
        return req.method === 'GET' ? this.handleChatEvents(req, res) : this.methodNotAllowed(res)
      default:
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not Found' }))
    }
  }

  // ==================== 鉴权 ====================

  private authFailRateLimit: Map<string, number[]> = new Map()
  private static readonly AUTH_FAIL_WINDOW_MS = 60_000
  private static readonly AUTH_FAIL_MAX_PER_WINDOW = 30

  private isAuthRateLimited(clientIp: string): boolean {
    const now = Date.now()
    const cutoff = now - GatewayService.AUTH_FAIL_WINDOW_MS
    const list = this.authFailRateLimit.get(clientIp)
    if (!list) return false
    const recent = list.filter(ts => ts > cutoff)
    if (recent.length === 0) {
      this.authFailRateLimit.delete(clientIp)
      return false
    }
    this.authFailRateLimit.set(clientIp, recent)
    return recent.length >= GatewayService.AUTH_FAIL_MAX_PER_WINDOW
  }

  private recordAuthFailure(clientIp: string): void {
    const now = Date.now()
    const cutoff = now - GatewayService.AUTH_FAIL_WINDOW_MS
    const list = (this.authFailRateLimit.get(clientIp) ?? []).filter(ts => ts > cutoff)
    list.push(now)
    this.authFailRateLimit.set(clientIp, list)
  }

  private async authenticate(req: http.IncomingMessage): Promise<'ok' | 'unauthorized' | 'rate_limited'> {
    const auth = req.headers.authorization
    if (!auth) return 'unauthorized'
    const token = auth.replace(/^Bearer\s+/i, '')
    if (!token) return 'unauthorized'

    // 本进程持有明文时直接定长比对（刚生成 / 重新生成 / 显式注入）
    if (this.config.apiToken) {
      const candidate = Buffer.from(token)
      const expected = Buffer.from(this.config.apiToken)
      return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)
        ? 'ok'
        : 'unauthorized'
    }

    // 哈希模式（重启后）：先查已验证摘要缓存，避免每个请求都跑 scrypt；
    // 哈希缺失 / 损坏时 verifyGatewayTokenAsync 一律返回 false，绝不放行。
    const digest = crypto.createHash('sha256').update(token).digest('hex')
    if (this.verifiedTokenDigests.has(digest)) return 'ok'

    const clientIp = (req.socket.remoteAddress || 'unknown').trim()
    if (this.isAuthRateLimited(clientIp)) return 'rate_limited'

    if (await verifyGatewayTokenAsync(token, this.apiTokenHash)) {
      this.verifiedTokenDigests.add(digest)
      return 'ok'
    }
    this.recordAuthFailure(clientIp)
    return 'unauthorized'
  }

  private async handleAuthValidate(req: http.IncomingMessage, res: http.ServerResponse) {
    const authResult = await this.authenticate(req)
    if (authResult === 'rate_limited') {
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ valid: false, error: 'Too many authentication failures' }))
      return
    }
    const valid = authResult === 'ok'
    const clientIp = (req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || '').split(',')[0].trim()
    if (valid) {
      this.addAuditLog({
        type: 'connection',
        clientIp,
        summary: `客户端认证成功: ${clientIp}`
      })
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ valid }))
  }

  private handleHealth(_req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', version: '1.0.0' }))
  }

  private webhookRateLimit: Map<string, number[]> = new Map()
  private static readonly WEBHOOK_RATE_LIMIT = 30  // max requests per minute per token
  /** 钩子正文上限。正常触发远小于此；再大就停，不把整段读进内存。 */
  private static readonly MAX_WEBHOOK_BODY_BYTES = 1024 * 1024
  /** Web 附件上传 JSON 请求体上限（≈ 20MB 原始文件经 base64 编码 + JSON 包装） */
  private static readonly MAX_UPLOAD_BODY_BYTES = 28 * 1024 * 1024

  /**
   * POST /hooks/:token - Webhook 触发器
   * 外部系统通过此端点唤醒匹配 token 的 Watch
   */
  private async handleWebhook(req: http.IncomingMessage, res: http.ServerResponse, token: string) {
    // 速率限制
    const now = Date.now()
    const windowMs = 60 * 1000
    const hits = this.webhookRateLimit.get(token) || []
    const recent = hits.filter(t => t > now - windowMs)
    if (recent.length >= GatewayService.WEBHOOK_RATE_LIMIT) {
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Rate limit exceeded' }))
      return
    }
    recent.push(now)
    this.webhookRateLimit.set(token, recent)

    let body: unknown
    try {
      body = await this.readBody(req, GatewayService.MAX_WEBHOOK_BODY_BYTES)
    } catch (err) {
      if (err instanceof WebhookBodyTooLarge) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Payload too large' }))
        }
        req.destroy()
        return
      }
      throw err
    }
    const clientIp = (req.socket.remoteAddress || '').split(',')[0].trim()

    try {
      const store = getWatchStore()
      const watch = store.getWebhookWatch(token)

      if (!watch) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unknown webhook token' }))
        return
      }

      // 产生事件投入事件总线
      const eventBus = getEventBus()

      eventBus.emit({
        id: `wh-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
        type: 'webhook',
        source: `webhook:${token}`,
        timestamp: Date.now(),
        watchId: watch.id,
        payload: (body || {}) as Record<string, unknown>,
        priority: watch.priority
      })

      this.addAuditLog({
        type: 'task_start',
        clientIp,
        summary: `Webhook triggered: ${watch.name}`,
        details: { watchId: watch.id }
      })

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        watchId: watch.id,
        watchName: watch.name,
        message: 'Event queued'
      }))

    } catch (err) {
      log.error('Webhook error:', err)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Internal error' }))
    }
  }

  // ==================== Chat API ====================

  /**
   * GET /api/chat/models - 返回脱敏后的可用模型列表及当前 Web 会话选中的模型
   */
  private handleChatModels(_req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      models: this.chat.getAvailableModels(),
      activeProfileId: this.chat.getEffectiveProfileId() ?? null,
      thinkingMode: this.chat.getThinkingMode?.() ?? null,
    }))
  }

  /**
   * POST /api/chat/settings - 更新当前 Web 会话的审批模式、模型选择或思考模式（仅影响 Web 会话）
   */
  private async handleChatSettings(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await this.readBody(req)
    if (!body || typeof body !== 'object') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid JSON body' }))
      return
    }

    const { approvalMode, executionMode, profileId, thinkingMode } = body as {
      approvalMode?: unknown
      executionMode?: unknown
      profileId?: unknown
      thinkingMode?: unknown
    }

    if (approvalMode !== undefined) {
      if (!isApprovalMode(approvalMode)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid approvalMode' }))
        return
      }
      this.chat.approvalMode = approvalMode
    } else if (executionMode !== undefined) {
      if (isApprovalMode(executionMode)) {
        this.chat.approvalMode = executionMode
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid executionMode' }))
        return
      }
    }

    if (profileId !== undefined) {
      if (profileId !== null && typeof profileId !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid profileId' }))
        return
      }
      const ok = this.chat.setProfileId(profileId || undefined)
      if (!ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unknown model profileId' }))
        return
      }
    }

    if (thinkingMode !== undefined) {
      if (thinkingMode !== null && thinkingMode !== '' && (typeof thinkingMode !== 'string' || !(THINKING_MODES as readonly string[]).includes(thinkingMode))) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid thinkingMode' }))
        return
      }
      this.chat.setThinkingMode?.((thinkingMode || null) as ThinkingMode | null)
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      approvalMode: this.chat.approvalMode,
      executionMode: this.chat.executionMode,
      profileId: this.chat.getEffectiveProfileId() ?? null,
      thinkingMode: this.chat.getThinkingMode?.() ?? null,
    }))
  }

  /**
   * POST /api/chat/upload - 上传单个附件（base64 JSON），落盘后返回附件 ID
   */
  private async handleChatUpload(req: http.IncomingMessage, res: http.ServerResponse) {
    let body: any
    try {
      body = await this.readBody(req, GatewayService.MAX_UPLOAD_BODY_BYTES)
    } catch (err) {
      if (err instanceof WebhookBodyTooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Attachment payload too large' }))
        req.destroy()
        return
      }
      throw err
    }

    if (!body || typeof body !== 'object') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid JSON body' }))
      return
    }

    try {
      const saved = await this.chat.uploadAttachment({
        filename: typeof body.filename === 'string' ? body.filename : undefined,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        dataBase64: typeof body.dataBase64 === 'string' ? body.dataBase64 : undefined,
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: saved.id,
        filename: saved.filename,
        fileSize: saved.fileSize,
        mimeType: saved.mimeType,
        isImage: saved.isImage,
      }))
    } catch (err: any) {
      const status = err instanceof AttachmentValidationError ? err.statusCode : 500
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err?.message || 'Upload failed' }))
    }
  }

  /**
   * POST /api/chat - 发送消息并获取流式响应
   */
  private async handleChatMessage(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await this.readBody(req)
    if (!body) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid JSON body' }))
      return
    }

    const { message, approvalMode, executionMode, profileId, thinkingMode, attachmentIds } = body as {
      message?: unknown
      approvalMode?: unknown
      executionMode?: unknown
      profileId?: unknown
      thinkingMode?: unknown
      attachmentIds?: unknown
    }
    const text = typeof message === 'string' ? message.trim() : ''
    const validAttachmentIds = Array.isArray(attachmentIds)
      ? attachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : []

    if (!text && validAttachmentIds.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Message or attachments required' }))
      return
    }

    // 更新审批模式（支持四档 approvalMode，兼容旧 executionMode）
    if (isApprovalMode(approvalMode)) {
      this.chat.approvalMode = approvalMode as ApprovalMode
    } else if (isApprovalMode(executionMode)) {
      this.chat.approvalMode = executionMode as ApprovalMode
    }

    // 更新当前 Web 会话选用的模型
    if (typeof profileId === 'string' && profileId.trim()) {
      const ok = this.chat.setProfileId(profileId.trim())
      if (!ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unknown model profileId' }))
        return
      }
    }

    // 更新当前 Web 会话选用的思考模式
    if (thinkingMode !== undefined) {
      if (thinkingMode !== null && thinkingMode !== '' && (typeof thinkingMode !== 'string' || !(THINKING_MODES as readonly string[]).includes(thinkingMode))) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid thinkingMode' }))
        return
      }
      this.chat.setThinkingMode?.((thinkingMode || null) as ThinkingMode | null)
    }

    // 在进入 SSE 流或补充前先校验附件 ID，非法 ID 直接返回 400 JSON
    if (validAttachmentIds.length > 0) {
      try {
        this.chat.resolveAttachmentIds(validAttachmentIds)
      } catch (err: any) {
        const status = err instanceof AttachmentValidationError ? err.statusCode : 400
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err?.message || 'Invalid attachment' }))
        return
      }
    }

    // Agent 运行中：自动降级为补充信息，不再返回 409 让客户端处理
    if (this.chat.isRunning) {
      const result = await this.chat.supplement(text, validAttachmentIds)
      const clientIp = (req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || '').split(',')[0].trim()
      this.addAuditLog({
        type: 'supplement',
        clientIp,
        summary: `补充信息（自动降级）: ${(text || `[${validAttachmentIds.length} 个附件]`).substring(0, 80)}`,
        details: { message: text, attachmentCount: validAttachmentIds.length }
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: result, action: 'supplement' }))
      return
    }

    // SSE 响应
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    })
    this.trackClientConnection(res)

    const sendEvent = (type: string, data: any) => {
      try {
        res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`)
      } catch { /* connection closed */ }
    }

    // 心跳保活（每 15 秒）：长回合静默期（工具长时间执行、无步骤事件下发）也
    // 要有字节流动，连接才不被中间层判死，页面才能区分「还活着」与「真断了」。
    // 用 SSE 注释帧，与 GET /api/chat/events 的既有约定一致，不进事件协议。
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n') } catch { /* connection closed */ }
    }, 15_000)
    heartbeat.unref?.()
    const stopHeartbeat = () => clearInterval(heartbeat)
    res.on('close', stopHeartbeat)

    const clientIp = (req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || '').split(',')[0].trim()

    // 审计日志：任务开始
    this.addAuditLog({
      type: 'task_start',
      clientIp,
      summary: `远程任务开始: ${(text || `[${validAttachmentIds.length} 个附件]`).substring(0, 80)}`,
      details: {
        message: text,
        approvalMode: this.chat.approvalMode ?? this.chat.executionMode,
        executionMode: this.chat.executionMode,
        profileId: this.chat.getEffectiveProfileId?.() ?? null,
        attachmentCount: validAttachmentIds.length,
      }
    })

    // 注：gateway:remoteTaskStarted 已统一在 WebChatService.sendMessage 中发送

    // ---- SSE 专用的流式渲染状态 ----
    const sentStepIds = new Set<string>()
    let currentMessageStepId: string | null = null
    let pendingTextContent: string | null = null
    let pendingTextTimer: ReturnType<typeof setTimeout> | null = null
    const TEXT_THROTTLE_MS = 150

    const flushPendingText = () => {
      if (pendingTextContent !== null && currentMessageStepId) {
        sendEvent('text_replace', { content: pendingTextContent, stepId: currentMessageStepId })
        pendingTextContent = null
      }
      pendingTextTimer = null
    }

    try {
      await this.chat.sendMessage(text, {
        onStep: (_agentId: string, step: any) => {
          // ---- SSE 流式输出逻辑（仅处理远程 Chat 页面渲染） ----
          if (step.type === 'thinking') {
            if (!sentStepIds.has(step.id)) {
              sentStepIds.add(step.id)
              sendEvent('thinking', { content: step.content })
            }
          } else if (step.type === 'message' && step.content) {
            if (sentStepIds.has(step.id)) {
              if (currentMessageStepId === step.id) {
                pendingTextContent = step.content
                if (!pendingTextTimer) {
                  pendingTextTimer = setTimeout(flushPendingText, TEXT_THROTTLE_MS)
                }
                if (!step.isStreaming && pendingTextTimer) {
                  clearTimeout(pendingTextTimer)
                  pendingTextContent = step.content
                  flushPendingText()
                }
              } else {
                // 已创建过该 message 块（中间穿插了 tool_call / auto_review 等步骤），原地更新而非重复追加
                sendEvent('text_replace', { content: step.content, stepId: step.id })
              }
            } else {
              if (pendingTextTimer) { clearTimeout(pendingTextTimer); flushPendingText() }
              currentMessageStepId = step.id
              pendingTextContent = null
              sentStepIds.add(step.id)
              sendEvent('text_new', { content: step.content, stepId: step.id })
            }
          } else if (VISIBLE_STEP_TYPES.has(step.type)) {
            if (!sentStepIds.has(step.id)) {
              sentStepIds.add(step.id)
              sendEvent('step', { step: JSON.parse(JSON.stringify(step)) })
            } else {
              sendEvent('step_update', { step: JSON.parse(JSON.stringify(step)) })
            }
            if (step.type === 'tool_call') {
              if (pendingTextTimer) { clearTimeout(pendingTextTimer); flushPendingText() }
              currentMessageStepId = null
            }
          }

          // 审计日志：工具调用
          if (step.type === 'tool_call') {
            this.addAuditLog({
              type: 'tool_call',
              clientIp,
              summary: `工具调用: ${step.toolName || 'unknown'}`,
              details: { toolName: step.toolName, args: step.args }
            })
          }
        },

        onNeedConfirm: (confirmation: any) => {
          sendEvent('need_confirm', { confirmation: this.chat.pendingConfirm })
          this.addAuditLog({
            type: 'confirm',
            clientIp,
            summary: `需要确认: ${confirmation.toolName} (${confirmation.riskLevel})`,
            details: { toolName: confirmation.toolName, riskLevel: confirmation.riskLevel, toolArgs: confirmation.toolArgs }
          })
        },

        onConfirmDismissed: () => {
          sendEvent('confirm_dismissed', {})
        },

        onComplete: (_agentId: string, result: string) => {
          if (pendingTextTimer) { clearTimeout(pendingTextTimer); flushPendingText() }
          sendEvent('complete', { content: result })
          res.end()
          this.addAuditLog({
            type: 'task_complete',
            clientIp,
            summary: `远程任务完成: ${result.substring(0, 80)}`,
            details: {}
          })
        },

        onError: (_agentId: string, error: string) => {
          if (pendingTextTimer) { clearTimeout(pendingTextTimer); flushPendingText() }
          sendEvent('error', { error })
          res.end()
          this.addAuditLog({
            type: 'task_error',
            clientIp,
            summary: `远程任务出错: ${error.substring(0, 80)}`,
            details: { error }
          })
        }
      }, 'web', { attachmentIds: validAttachmentIds })
    } catch (err: any) {
      // sendMessage 抛异常（如依赖未注入、PTY 创建失败）
      sendEvent('error', { error: err.message || 'Unknown error' })
      res.end()
    } finally {
      stopHeartbeat()
    }
  }

  /**
   * GET /api/chat/history
   */
  private handleChatHistory(_req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      history: this.chat.getHistory(),
      isRunning: this.chat.isRunning,
      approvalMode: this.chat.approvalMode ?? this.chat.executionMode,
      executionMode: this.chat.executionMode,
      profileId: this.chat.getEffectiveProfileId?.() ?? null,
      thinkingMode: this.chat.getThinkingMode?.() ?? null,
    }))
  }

  /**
   * POST /api/chat/abort
   */
  private async handleChatAbort(_req: http.IncomingMessage, res: http.ServerResponse) {
    if (!this.chat.isRunning) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'No running task' }))
      return
    }
    const result = this.chat.abort()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: result }))
  }

  /**
   * POST /api/chat/confirm
   */
  private async handleChatConfirm(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await this.readBody(req)
    if (!body) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid JSON body' }))
      return
    }

    const { toolCallId, approved, modifiedArgs, alwaysAllow } = body as any
    if (!this.chat.pendingConfirm) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'No pending confirmation' }))
      return
    }

    const result = this.chat.confirmToolCall(
      toolCallId,
      approved !== false,
      modifiedArgs,
      alwaysAllow
    )
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: result }))
  }

  /**
   * GET /api/chat/status
   */
  private handleChatStatus(_req: http.IncomingMessage, res: http.ServerResponse) {
    const agentStatus = this.chat.getAgentStatus()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      isRunning: this.chat.isRunning,
      pendingConfirm: this.chat.pendingConfirm,
      approvalMode: this.chat.approvalMode ?? this.chat.executionMode,
      executionMode: this.chat.executionMode,
      profileId: this.chat.getEffectiveProfileId?.() ?? null,
      thinkingMode: this.chat.getThinkingMode?.() ?? null,
      agentStatus,
      // 回合对账：当前/最近一回合的状态（running/completed/error/aborted/
      // watchdog_timeout/watchdog_stuck）与起止、最后进展时间；最终结果看 history
      turn: this.chat.getTurnStatus?.() ?? null
    }))
  }

  /**
   * POST /api/chat/clear
   */
  private handleChatClear(_req: http.IncomingMessage, res: http.ServerResponse) {
    this.chat.clearHistory()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: true }))
  }

  /**
   * GET /api/chat/events - 实时事件 SSE 流
   *
   * 客户端连接后会收到所有通道（Web / IM）触发的 Agent 事件。
   * 事件格式与 POST /api/chat 的 SSE 响应完全一致，
   * 客户端可复用同一套 handleSSEEvent 逻辑渲染。
   */
  private handleChatEvents(_req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    })
    this.trackClientConnection(res)

    // 发送当前状态，便于断线重连后同步：带回合对账信息与进行中助手消息
    // 快照，页面据此重建运行态气泡（已产生的步骤不必等回合结束才看得见）
    const state = this.chat.getState()
    res.write(`data: ${JSON.stringify({
      type: 'init',
      isRunning: state.isRunning,
      historyCount: state.history.length,
      pendingConfirm: state.pendingConfirm,
      turn: state.turn,
      currentAssistant: state.currentAssistant
    })}\n\n`)

    // 订阅 WebChatService 的实时事件
    const unsubscribe = this.chat.subscribe((event: any) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      } catch { /* connection closed */ }
    })

    // 心跳保活（每 30 秒）
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n') } catch { /* ignore */ }
    }, 30_000)

    const cleanup = () => {
      clearInterval(heartbeat)
      unsubscribe()
    }
    _req.on('close', cleanup)
    res.on('close', cleanup)
  }

  /**
   * 安全地推送事件到桌面端 mainWindow
   */
  private sendToDesktop(channel: string, ...args: any[]) {
    try {
      const mw = this.deps?.mainWindow
      if (mw && !mw.webContents.isDestroyed()) {
        mw.webContents.send(channel, ...args)
      }
    } catch { /* window destroyed */ }
  }

  /**
   * 记录审计日志
   */
  private addAuditLog(entry: Omit<AuditLogEntry, 'id' | 'timestamp'>) {
    const logEntry: AuditLogEntry = {
      id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      ...entry
    }
    this.auditLog.push(logEntry)
    // 限制日志数量
    if (this.auditLog.length > GatewayService.MAX_AUDIT_LOG) {
      this.auditLog = this.auditLog.slice(-GatewayService.MAX_AUDIT_LOG)
    }
    // 推送到桌面端
    this.sendToDesktop('gateway:auditLog', logEntry)
  }

  /**
   * 获取审计日志（IPC 接口）
   */
  getAuditLog(limit = 100): AuditLogEntry[] {
    return this.auditLog.slice(-limit)
  }

  // ==================== 工具方法 ====================

  private methodNotAllowed(res: http.ServerResponse) {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Method Not Allowed' }))
  }

  private readBody(req: http.IncomingMessage, maxBytes?: number): Promise<any | null> {
    return new Promise((resolve, reject) => {
      let received = 0
      let body = ''
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      const text = new ChunkTextDecoder('utf-8')
      req.on('data', (chunk: Buffer) => {
        if (settled) return
        received += chunk.length
        if (maxBytes !== undefined && received > maxBytes) {
          req.pause()
          finish(() => reject(new WebhookBodyTooLarge()))
          return
        }
        body += text.push(chunk)
      })
      req.on('end', () => {
        body += text.end()
        try {
          finish(() => resolve(body ? JSON.parse(body) : null))
        } catch {
          finish(() => resolve(null))
        }
      })
      req.on('error', () => finish(() => resolve(null)))
    })
  }

  // ==================== Chat Page HTML ====================

  private serveChatPage(_req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(this.getChatPageHtml())
  }

  private getChatPageHtml(): string {
    // 从 configService 读取语言设置
    const lang = this.chat.getConfigValue('language') || 'zh-CN'
    const isZh = lang.startsWith('zh')

    // 双语文本
    const i18n = isZh ? {
      title: `${oemConfig.brand.name.zh} - 远程助手`,
      brand: oemConfig.brand.name.zh,
      authTitle: oemConfig.brand.name.zh,
      authSubtitle: '远程 Agent 访问',
      tokenPlaceholder: '请输入 API Token',
      connect: '连接',
      tokenEmpty: '请输入 API Token',
      tokenInvalid: 'Token 无效',
      tokenExpired: 'Token 已失效或已重新生成，请重新输入',
      connFailed: '连接失败: ',
      modeStrict: '严格',
      modeNormal: '宽松',
      modeAutoReview: '替我审批',
      modeYolo: '自由',
      modeTitle: '审批模式',
      modelTitle: '切换模型',
      modelDefault: '默认模型',
      thinkingModeTitle: '思考模式',
      thinkingModeFollow: '思考：跟随模型',
      thinkingModeLevel: '档位',
      thinkingModeDefaultOption: '默认（跟随模型）',
      thinkingModeGroupToggle: '思考开关',
      thinkingModeGroupEffort: '努力程度',
      thinkingModeDefault: '默认',
      thinkingModeOff: '关闭',
      thinkingModeOn: '开启',
      thinkingModeLow: '低',
      thinkingModeMedium: '中',
      thinkingModeHigh: '高',
      thinkingModeXhigh: '极高',
      attachTitle: '添加附件（支持图片、文档或任意文件，也可拖拽或粘贴图片）',
      attachTooLarge: '文件超过 20MB 上限',
      attachUploading: '上传中...',
      attachUploadFailed: '上传失败: ',
      attachRemove: '移除附件',
      autoReview: '替我审批',
      clear: '清空',
      abort: '中止',
      emptyHint: '输入消息开始与 AI 助手交互。<br>助手可以在远程机器上执行命令、编辑文件等操作。',
      confirmLabel: '需要确认: ',
      reject: '拒绝',
      approve: '允许',
      inputPlaceholder: '让助手帮你做点什么...',
      send: '发送',
      thinking: '💭 思考中',
      clearRunning: '助手正在运行中，无法清空',
      stepTool: '工具',
      stepArgs: '参数',
      stepResult: '结果',
      stepContent: '内容',
      noDetails: '无详情',
      executeCommand: '执行命令',
      writeFile: '写入文件',
      editFile: '编辑文件',
      readFile: '读取文件',
      listDir: '查看目录',
      search: '搜索',
      searchCode: '搜索代码',
      webSearch: '网页搜索',
      webFetch: '抓取网页',
      think: '思考',
      plan: '计划',
      statusOnline: '在线',
      statusBusy: '运行中',
      emptyTitle: '有什么可以帮你？',
      switchToDark: '切换到暗色模式',
      switchToLight: '切换到浅色模式',
      thinkingTitle: '思考中...',
      thinkingProcess: '思考过程',
      message: '消息',
      error: '错误',
      planCreated: '计划已创建',
      planUpdated: '计划已更新',
      supplementPlaceholder: '输入补充信息（将在下一步生效）...',
      supplement: '补充',
      supplementSent: '💡 补充信息（等待处理）',
      askUser: '等待回复',
      waiting: '等待中'
    } : {
      title: `${oemConfig.brand.name.en} - Remote Agent`,
      brand: oemConfig.brand.name.en,
      authTitle: oemConfig.brand.name.en,
      authSubtitle: 'Remote Agent Access',
      tokenPlaceholder: 'Enter API Token',
      connect: 'Connect',
      tokenEmpty: 'Please enter API Token',
      tokenInvalid: 'Invalid Token',
      tokenExpired: 'Token expired or regenerated, please re-enter',
      connFailed: 'Connection failed: ',
      modeStrict: 'Strict',
      modeNormal: 'Relaxed',
      modeAutoReview: 'Auto-review',
      modeYolo: 'Free',
      modeTitle: 'Approval Mode',
      modelTitle: 'Switch Model',
      modelDefault: 'Default Model',
      thinkingModeTitle: 'Thinking Mode',
      thinkingModeFollow: 'Thinking: Auto',
      thinkingModeLevel: 'Level',
      thinkingModeDefaultOption: 'Default (Model)',
      thinkingModeGroupToggle: 'Thinking',
      thinkingModeGroupEffort: 'Effort',
      thinkingModeDefault: 'Default',
      thinkingModeOff: 'Off',
      thinkingModeOn: 'On',
      thinkingModeLow: 'Low',
      thinkingModeMedium: 'Medium',
      thinkingModeHigh: 'High',
      thinkingModeXhigh: 'Extra High',
      attachTitle: 'Attach files (images, documents, or files — drag & drop or paste images supported)',
      attachTooLarge: 'File exceeds 20MB limit',
      attachUploading: 'Uploading...',
      attachUploadFailed: 'Upload failed: ',
      attachRemove: 'Remove attachment',
      autoReview: 'Auto-review',
      clear: 'Clear',
      abort: 'Abort',
      emptyHint: 'Enter a message to start interacting with the AI Agent.<br>The agent can execute commands, edit files, and more on the remote machine.',
      confirmLabel: 'Requires confirmation: ',
      reject: 'Reject',
      approve: 'Approve',
      inputPlaceholder: 'Ask the agent to do something...',
      send: 'Send',
      thinking: '💭 Thinking',
      clearRunning: 'Cannot clear while agent is running',
      stepTool: 'Tool',
      stepArgs: 'Arguments',
      stepResult: 'Result',
      stepContent: 'Content',
      noDetails: 'No details',
      executeCommand: 'Run Command',
      writeFile: 'Write File',
      editFile: 'Edit File',
      readFile: 'Read File',
      listDir: 'List Directory',
      search: 'Search',
      searchCode: 'Search Code',
      webSearch: 'Web Search',
      webFetch: 'Fetch Page',
      think: 'Think',
      plan: 'Plan',
      statusOnline: 'Online',
      statusBusy: 'Running',
      emptyTitle: 'How can I help?',
      switchToDark: 'Switch to dark mode',
      switchToLight: 'Switch to light mode',
      thinkingTitle: 'Thinking...',
      thinkingProcess: 'Thinking process',
      message: 'Message',
      error: 'Error',
      planCreated: 'Plan Created',
      planUpdated: 'Plan Updated',
      supplementPlaceholder: 'Add info for the agent (takes effect next step)...',
      supplement: 'Add',
      supplementSent: '💡 Supplement (pending)',
      askUser: 'Waiting for reply',
      waiting: 'Waiting'
    }

    // 序列化 i18n 对象注入到 JS 中
    const i18nJson = JSON.stringify(i18n)

    return `<!DOCTYPE html>
<html lang="${isZh ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${i18n.title}</title>
<style>
  :root {
    /* 旗鱼桌面端同源令牌 — 深色（Cursor 中性深灰） */
    --bg-primary: #181818;
    --bg-secondary: #1f1f1f;
    --bg-tertiary: #242424;
    --bg-surface: #2a2a2a;
    --bg-hover: #333333;
    --border-color: #323232;
    --text-primary: #e8e8e8;
    --text-secondary: #a0a0a0;
    --text-tertiary: rgba(160, 160, 160, 0.78);
    --text-muted: #6b6b6b;
    --accent-primary: #4d9eff;
    --accent-contrast: #ffffff;
    --chat-user-bubble-bg: #363636;
    --chat-user-supplement-bg: #2c2c2c;
    --color-success: #5aa371;
    --color-warning: #d4a862;
    --color-error: #d16c6c;
    --brand-vital: #10b981;
    --brand-caution: #f59e0b;
    --brand-alert: #ef4444;
    --brand-assistant: #8b5cf6;
    --shadow-composer: 0 2px 10px rgba(0, 0, 0, 0.22);
    --shadow-modal: 0 20px 40px rgba(0, 0, 0, 0.36);
    --font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', Helvetica, Arial, sans-serif;
    --font-mono: 'SF Mono', 'Cascadia Code', 'JetBrains Mono', Monaco, Consolas, monospace;
    --content-max-width: 820px;
  }

  :root[data-theme="light"] {
    /* 旗鱼桌面端同源令牌 — 浅色（Cursor Light） */
    --bg-primary: #fcfcfc;
    --bg-secondary: #f3f3f3;
    --bg-tertiary: #f3f3f3;
    --bg-surface: #ffffff;
    --bg-hover: #ececec;
    --border-color: #e5e5e5;
    --text-primary: #232323;
    --text-secondary: #616161;
    --text-tertiary: rgba(97, 97, 97, 0.78);
    --text-muted: #8e8e8e;
    --accent-primary: #3c7cab;
    --accent-contrast: #ffffff;
    --chat-user-bubble-bg: #eaecef;
    --chat-user-supplement-bg: #f1f3f5;
    --color-success: #2f855a;
    --color-warning: #b7791f;
    --color-error: #c53030;
    --shadow-composer: 0 2px 10px rgba(0, 0, 0, 0.06);
    --shadow-modal: 0 20px 40px rgba(0, 0, 0, 0.14);
  }

  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg-primary: #fcfcfc;
      --bg-secondary: #f3f3f3;
      --bg-tertiary: #f3f3f3;
      --bg-surface: #ffffff;
      --bg-hover: #ececec;
      --border-color: #e5e5e5;
      --text-primary: #232323;
      --text-secondary: #616161;
      --text-tertiary: rgba(97, 97, 97, 0.78);
      --text-muted: #8e8e8e;
      --accent-primary: #3c7cab;
      --accent-contrast: #ffffff;
      --chat-user-bubble-bg: #eaecef;
      --chat-user-supplement-bg: #f1f3f5;
      --color-success: #2f855a;
      --color-warning: #b7791f;
      --color-error: #c53030;
      --shadow-composer: 0 2px 10px rgba(0, 0, 0, 0.06);
      --shadow-modal: 0 20px 40px rgba(0, 0, 0, 0.14);
    }
  }

  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: var(--font-sans);
    background: var(--bg-primary);
    color: var(--text-primary);
    height: 100vh;
    display: flex;
    flex-direction: column;
    -webkit-font-smoothing: antialiased;
  }

  /* Auth overlay */
  #auth-overlay {
    position: fixed; inset: 0; background: var(--bg-primary); z-index: 100;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .auth-box {
    background: var(--bg-secondary); border: 1px solid var(--border-color);
    border-radius: 14px; padding: 32px; width: 100%; max-width: 380px;
    text-align: center; box-shadow: var(--shadow-modal);
  }
  .auth-badge {
    width: 44px; height: 44px; border-radius: 11px; margin: 0 auto 14px;
    display: flex; align-items: center; justify-content: center;
    color: var(--brand-assistant);
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.24);
  }
  .auth-box h2 { margin-bottom: 6px; font-size: 18px; font-weight: 600; color: var(--text-primary); }
  .auth-box p { color: var(--text-secondary); font-size: 13px; margin-bottom: 20px; }
  .auth-box input {
    width: 100%; padding: 9px 12px; background: var(--bg-tertiary);
    border: 1px solid var(--border-color); border-radius: 6px;
    color: var(--text-primary); font-size: 13px; outline: none; margin-bottom: 12px;
    transition: border-color 0.15s ease;
  }
  .auth-box input:focus { border-color: var(--accent-primary); }
  .auth-box button {
    width: 100%; padding: 9px 14px; background: var(--accent-primary); color: var(--accent-contrast);
    border: 1px solid var(--accent-primary); border-radius: 6px;
    font-size: 13px; cursor: pointer; font-weight: 500;
    transition: filter 0.15s ease;
  }
  .auth-box button:hover { filter: brightness(1.08); }
  .auth-error { color: var(--color-error); font-size: 12px; margin-top: 10px; min-height: 16px; }

  /* Header — 安静、轻量、仅放品牌、状态和低频会话操作 */
  .header {
    height: 44px; padding: 0 20px;
    background: var(--bg-primary); border-bottom: 1px solid var(--border-color);
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; flex-shrink: 0;
  }
  .header-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .header h1 {
    font-size: 14px; font-weight: 600; color: var(--text-primary);
    display: flex; align-items: center; gap: 8px; white-space: nowrap;
  }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; color: var(--text-secondary); font-weight: 400;
  }
  .status-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; background: var(--text-muted); }
  .status-dot.online { background: var(--brand-vital); }
  .status-dot.busy { background: var(--brand-caution); animation: pulse 1.5s infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  @media (prefers-reduced-motion: reduce) { .status-dot.busy { animation: none; } }

  .header-actions { display: flex; gap: 8px; align-items: center; }
  .btn-icon-header {
    width: 28px; height: 28px; border-radius: 6px;
    background: transparent; border: none; color: var(--text-secondary);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .btn-icon-header:hover { background: var(--bg-hover); color: var(--text-primary); }
  .btn-sm {
    padding: 5px 11px; background: transparent;
    border: 1px solid var(--border-color); color: var(--text-secondary);
    border-radius: 6px; font-size: 12px; font-weight: 500; cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .btn-sm:hover { background: var(--bg-hover); color: var(--text-primary); }
  .btn-danger { border-color: rgba(239, 68, 68, 0.42); color: var(--brand-alert); }
  .btn-danger:hover { background: rgba(239, 68, 68, 0.1); border-color: var(--brand-alert); color: var(--brand-alert); }

  /* Messages area — 居中阅读列，舒展透亮 */
  .messages {
    flex: 1; overflow-y: auto; padding: 24px 20px 20px;
    display: flex; flex-direction: column; gap: 22px;
  }
  .messages > .msg,
  .messages > .empty-state {
    width: 100%; max-width: var(--content-max-width); margin-left: auto; margin-right: auto;
  }
  .msg { line-height: 1.65; font-size: 14px; word-break: break-word; }

  /* 用户消息：中性深灰气泡，右下收尖，不过度抢色 */
  .msg-user-row {
    width: 100%; max-width: var(--content-max-width); margin: 0 auto;
    display: flex; justify-content: flex-end;
  }
  .msg-user {
    max-width: 80%; padding: 10px 14px;
    background: var(--chat-user-bubble-bg); color: var(--text-primary);
    border-radius: 14px 14px 4px 14px;
    font-size: 14px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
  }
  .msg-images { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
  .msg-img-thumb {
    max-width: 200px; max-height: 150px; border-radius: 8px; object-fit: cover;
    border: 1px solid var(--border-color); display: block;
  }
  .msg-attachments { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .msg-attach-chip {
    display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px;
    background: var(--bg-secondary); border: 1px solid var(--border-color);
    border-radius: 6px; font-size: 12px; color: var(--text-secondary);
  }

  /* 助手消息：无多余外层大盒子，直接融入阅读列，正文为主角 */
  .msg-assistant {
    background: transparent; border: none; padding: 0;
    display: flex; flex-direction: column; gap: 6px;
  }
  .msg-assistant .msg-steps { display: flex; flex-direction: column; gap: 6px; }
  .msg-assistant .msg-content { min-height: 4px; }

  /* 过程步骤条（工具调用 / 替我审批 / 提问 / 计划）— 紧凑、层次分明、易扫读 */
  .step-card {
    border: 1px solid var(--border-color);
    border-radius: 8px;
    background: var(--bg-secondary);
    overflow: hidden;
    transition: border-color 0.15s ease;
  }
  .step-card:hover { border-color: var(--bg-hover); }
  .step-card.step-auto-review {
    border-color: rgba(77, 158, 255, 0.28);
    background: rgba(77, 158, 255, 0.04);
  }
  .step-card.step-error {
    border-color: rgba(239, 68, 68, 0.32);
    background: rgba(239, 68, 68, 0.04);
  }
  .step-header {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 8px 11px; cursor: pointer; font-size: 12px; user-select: none;
    color: var(--text-secondary); line-height: 1.5;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .step-header:hover { background: var(--bg-hover); color: var(--text-primary); }
  .step-icon {
    width: 15px; height: 15px; margin-top: 2px;
    display: inline-flex; align-items: center; justify-content: center;
    flex-shrink: 0; color: var(--text-muted);
  }
  .step-card.step-auto-review .step-icon { color: var(--accent-primary); }
  .step-card.step-error .step-icon { color: var(--color-error); }
  .step-action {
    font-weight: 500; color: var(--text-primary); flex-shrink: 0; font-size: 12px;
    max-width: 45%; white-space: pre-wrap; word-break: break-word;
  }
  .step-summary {
    flex: 1; min-width: 0;
    color: var(--text-secondary); font-family: var(--font-mono); font-size: 11.5px;
    line-height: 1.5; white-space: pre-wrap; word-break: break-word;
    max-height: 7.5em; overflow: hidden;
  }
  .step-card.step-auto-review .step-summary { font-family: var(--font-sans); font-size: 12px; }
  .step-status {
    flex-shrink: 0; margin-top: 2px;
    display: inline-flex; align-items: center; font-size: 11px; color: var(--text-muted);
  }
  .step-status.ok { color: var(--color-success); }
  .step-status.err { color: var(--color-error); }
  .step-arrow {
    color: var(--text-muted); font-size: 10px; flex-shrink: 0; margin-top: 3px;
    transition: transform 0.15s ease; display: inline-flex; align-items: center;
  }
  .step-arrow.expanded { transform: rotate(90deg); }
  .step-body {
    padding: 10px 12px; font-size: 12px; color: var(--text-secondary); display: none;
    background: var(--bg-tertiary); border-top: 1px solid var(--border-color); overflow-x: auto;
  }
  .step-body.show { display: block; }
  .step-body pre {
    white-space: pre-wrap; word-break: break-word;
    font-family: var(--font-mono); font-size: 12px; line-height: 1.5;
    color: var(--text-primary); background: var(--bg-primary);
    border: 1px solid var(--border-color); border-radius: 6px; padding: 8px 10px;
    margin-bottom: 8px;
  }
  .step-body pre:last-child { margin-bottom: 0; }
  .step-body .step-label {
    color: var(--text-tertiary); font-size: 11px; margin-bottom: 4px; font-weight: 600;
  }

  /* 正文文本块 */
  .msg-text-block { padding: 4px 0; font-size: 14px; line-height: 1.65; color: var(--text-primary); }
  .msg-text-block code, .msg-final code {
    background: var(--bg-tertiary); border: 1px solid var(--border-color);
    padding: 1px 5px; border-radius: 4px; font-size: 12px; font-family: var(--font-mono);
  }
  .msg-text-block pre code, .msg-final pre code {
    display: block; padding: 12px 14px; border: none; background: transparent;
    font-size: 12px; line-height: 1.55; overflow-x: auto; white-space: pre;
  }
  .msg-steps:not(:empty) + .msg-content .msg-final {
    margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--border-color);
  }

  /* 思考过程折叠块 — 按设计规范：去框、无底色、左边缘与正文对齐，箭头紧跟文字 */
  .msg-final details.md-thinking,
  .msg-text-block details.md-thinking {
    margin: 2px 0 8px; border: none; background: transparent;
  }
  .msg-final details.md-thinking summary,
  .msg-text-block details.md-thinking summary {
    list-style: none; display: inline-flex; align-items: center; gap: 5px;
    padding: 2px 0; font-size: 12px; font-weight: 500;
    color: var(--text-muted); cursor: pointer; user-select: none;
    transition: color 0.12s ease;
  }
  .msg-final details.md-thinking summary::-webkit-details-marker,
  .msg-text-block details.md-thinking summary::-webkit-details-marker { display: none; }
  .msg-final details.md-thinking summary::after,
  .msg-text-block details.md-thinking summary::after {
    content: '▸'; font-size: 11px; color: var(--text-muted); transition: transform 0.12s ease;
  }
  .msg-final details.md-thinking[open] summary::after,
  .msg-text-block details.md-thinking[open] summary::after { content: '▾'; }
  .msg-final details.md-thinking summary:hover,
  .msg-text-block details.md-thinking summary:hover { color: var(--text-secondary); }
  .md-thinking-body {
    margin: 6px 0 4px 2px; padding: 2px 0 2px 12px;
    border-left: 2px solid var(--border-color);
    font-size: 12px; line-height: 1.6; color: var(--text-secondary);
  }
  .md-thinking-body > blockquote {
    margin: 0; padding: 0; border-left: none; color: var(--text-secondary);
  }

  /* Thinking indicator */
  .thinking {
    display: inline-flex; align-items: center; gap: 6px;
    color: var(--text-muted); font-size: 12px; padding: 4px 0;
  }
  .thinking-dots span { display: inline-block; animation: blink 1.4s infinite both; }
  .thinking-dots span:nth-child(2) { animation-delay: 0.2s; }
  .thinking-dots span:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%, 80%, 100% { opacity: 0; } 40% { opacity: 1; } }

  /* Markdown 正文 */
  .msg-final, .msg-text-block { white-space: normal; }
  .msg-final p, .msg-text-block p { margin: 8px 0; }
  .msg-final > :first-child, .msg-text-block > :first-child { margin-top: 0; }
  .msg-final > :last-child, .msg-text-block > :last-child { margin-bottom: 0; }
  .msg-final h1, .msg-final h2, .msg-final h3, .msg-final h4, .msg-final h5, .msg-final h6,
  .msg-text-block h1, .msg-text-block h2, .msg-text-block h3, .msg-text-block h4,
  .msg-text-block h5, .msg-text-block h6 {
    margin: 16px 0 8px; line-height: 1.35; font-weight: 600; color: var(--text-primary);
  }
  .msg-final h1, .msg-text-block h1 { font-size: 18px; }
  .msg-final h2, .msg-text-block h2 { font-size: 16px; }
  .msg-final h3, .msg-text-block h3 { font-size: 14px; }
  .msg-final h4, .msg-final h5, .msg-final h6,
  .msg-text-block h4, .msg-text-block h5, .msg-text-block h6 { font-size: 13px; }
  .msg-final a, .msg-text-block a { color: var(--accent-primary); text-decoration: none; word-break: break-all; }
  .msg-final a:hover, .msg-text-block a:hover { text-decoration: underline; }
  .msg-final ul, .msg-final ol, .msg-text-block ul, .msg-text-block ol { margin: 8px 0; padding-left: 20px; }
  .msg-final li, .msg-text-block li { margin: 3px 0; }
  .msg-final li > ul, .msg-final li > ol, .msg-text-block li > ul, .msg-text-block li > ol { margin: 3px 0; }
  .msg-final blockquote, .msg-text-block blockquote {
    margin: 10px 0; padding: 2px 12px;
    border-left: 2px solid var(--border-color); color: var(--text-secondary);
  }
  .msg-final blockquote p, .msg-text-block blockquote p { margin: 4px 0; }
  .msg-final hr, .msg-text-block hr { border: none; border-top: 1px solid var(--border-color); margin: 14px 0; }
  .msg-final pre, .msg-text-block pre {
    background: var(--bg-tertiary); border: 1px solid var(--border-color);
    border-radius: 8px; overflow-x: auto; margin: 10px 0; max-width: 100%;
  }
  .md-code { margin: 10px 0; }
  .md-code pre { margin: 0; }
  .md-code-lang {
    padding: 5px 12px; font-size: 11px; color: var(--text-muted); background: var(--bg-secondary);
    border: 1px solid var(--border-color); border-bottom: none; border-radius: 8px 8px 0 0;
    font-family: var(--font-mono); letter-spacing: 0.4px;
  }
  .md-code-lang + pre { border-radius: 0 0 8px 8px; }
  .md-table-wrap { overflow-x: auto; max-width: 100%; margin: 10px 0; }
  .md-table-wrap table {
    border-collapse: collapse; font-size: 13px; line-height: 1.5; width: auto;
    border: 1px solid var(--border-color); border-radius: 8px; overflow: hidden;
  }
  .md-table-wrap th, .md-table-wrap td {
    border: 1px solid var(--border-color); padding: 7px 12px; text-align: left;
  }
  .md-table-wrap th { background: var(--bg-secondary); font-weight: 600; color: var(--text-primary); }
  .md-img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--border-color); }
  .md-task-box { margin-right: 6px; vertical-align: middle; }
  .md-task-item { list-style-type: none; }

  /* Confirm bar — 居中扁平卡片，警示橙左侧指示 */
  .confirm-bar-wrap { padding: 0 20px 10px; flex-shrink: 0; }
  .confirm-bar {
    width: 100%; max-width: var(--content-max-width); margin: 0 auto;
    padding: 12px 14px; background: var(--bg-surface);
    border: 1px solid rgba(245, 158, 11, 0.35);
    border-left: 3px solid var(--brand-caution);
    border-radius: 10px;
    display: flex; align-items: center; gap: 14px;
  }
  .confirm-bar .confirm-info { flex: 1; min-width: 0; font-size: 13px; }
  .confirm-bar .confirm-tool { font-weight: 600; color: var(--brand-caution); }
  .confirm-bar .confirm-args {
    color: var(--text-secondary); font-size: 12px; margin-top: 4px;
    max-height: 72px; overflow: auto; font-family: var(--font-mono);
    white-space: pre-wrap; word-break: break-word;
  }
  .confirm-actions { display: flex; gap: 8px; flex-shrink: 0; }
  .btn-approve {
    padding: 6px 14px; background: var(--accent-primary); color: var(--accent-contrast);
    border: 1px solid var(--accent-primary); border-radius: 6px;
    cursor: pointer; font-size: 12px; font-weight: 500;
    transition: filter 0.15s ease;
  }
  .btn-approve:hover { filter: brightness(1.08); }
  .btn-reject {
    padding: 6px 14px; background: transparent; color: var(--text-secondary);
    border: 1px solid var(--border-color); border-radius: 6px;
    cursor: pointer; font-size: 12px; font-weight: 500;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .btn-reject:hover { background: var(--bg-hover); color: var(--text-primary); }

  /* Composer — 居中浮起胶囊，对齐桌面端 AiPanel 输入框 */
  .composer-dock { padding: 8px 20px 18px; background: var(--bg-primary); flex-shrink: 0; }
  .input-wrap {
    width: 100%; max-width: var(--content-max-width); margin: 0 auto;
    background: var(--bg-surface); border: 1px solid var(--border-color);
    border-radius: 16px; box-shadow: var(--shadow-composer);
    display: flex; flex-direction: column;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .input-wrap:focus-within { border-color: var(--accent-primary); }
  .input-wrap.drag-over { border-color: var(--accent-primary); background: var(--bg-hover); }

  .pending-attachments {
    display: flex; flex-wrap: wrap; gap: 8px;
    padding: 10px 14px 8px; border-bottom: 1px solid var(--border-color);
  }
  .pending-chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px;
    background: var(--bg-secondary); border: 1px solid var(--border-color);
    border-radius: 6px; font-size: 12px; max-width: 240px; color: var(--text-primary);
  }
  .pending-chip.has-error { border-color: var(--color-error); color: var(--color-error); }
  .pending-thumb { width: 26px; height: 26px; object-fit: cover; border-radius: 4px; flex-shrink: 0; }
  .pending-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pending-meta { color: var(--text-muted); font-size: 11px; flex-shrink: 0; }
  .pending-remove {
    background: transparent; border: none; color: var(--text-muted); cursor: pointer;
    font-size: 14px; line-height: 1; padding: 0 2px;
  }
  .pending-remove:hover { color: var(--color-error); }

  .input-editor { padding: 12px 14px 4px; }
  .input-editor textarea {
    width: 100%; background: transparent; border: none; outline: none; resize: none;
    color: var(--text-primary); font-size: 14px; font-family: inherit;
    min-height: 28px; max-height: 160px; line-height: 1.55;
  }
  .input-editor textarea::placeholder { color: var(--text-muted); }

  .composer-toolbar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 10px 10px 10px; flex-wrap: wrap;
  }
  .composer-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }

  .btn-attach {
    width: 28px; height: 28px; border-radius: 6px;
    background: transparent; border: none; color: var(--text-secondary);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; flex-shrink: 0;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .btn-attach:hover { background: var(--bg-hover); color: var(--text-primary); }

  .composer-select {
    background: transparent; border: 1px solid transparent; color: var(--text-secondary);
    padding: 4px 8px; border-radius: 6px; font-size: 12px; font-weight: 500;
    outline: none; cursor: pointer; max-width: 220px; text-overflow: ellipsis;
    transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
  }
  .composer-select:hover, .composer-select:focus {
    background: var(--bg-hover); color: var(--text-primary); border-color: var(--border-color);
  }
  .composer-select.mode-danger { color: var(--brand-alert); }
  .composer-select option { background: var(--bg-secondary); color: var(--text-primary); }

  /* Model & Thinking Cascading Picker — 对齐桌面端 AiProfileSelect */
  .model-picker-trigger {
    display: inline-flex; align-items: center; gap: 6px;
    background: transparent; border: 1px solid transparent; color: var(--text-secondary);
    padding: 4px 8px; border-radius: 6px; font-size: 12px; font-weight: 500;
    cursor: pointer; max-width: 260px; font-family: inherit;
    transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
  }
  .model-picker-trigger:hover, .model-picker-trigger.open {
    background: var(--bg-hover); color: var(--text-primary); border-color: var(--border-color);
  }
  .model-picker-trigger:disabled { opacity: 0.5; cursor: not-allowed; }
  .model-picker-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .model-picker-vision {
    display: inline-flex; align-items: center; flex-shrink: 0; color: var(--accent-primary);
  }
  .model-picker-effort {
    display: inline-flex; align-items: center; flex-shrink: 0;
    padding: 1px 6px; border-radius: 999px; font-size: 11px; font-weight: 500; line-height: 1.4;
    background: rgba(77, 158, 255, 0.14); color: var(--accent-primary);
  }
  .model-picker-chevron {
    flex-shrink: 0; color: var(--text-muted); transition: transform 0.15s ease;
  }
  .model-picker-trigger.open .model-picker-chevron { transform: rotate(180deg); }

  .model-picker-menu, .model-picker-submenu {
    position: fixed; z-index: 200; display: none;
    background: var(--bg-secondary); border: 1px solid var(--border-color);
    border-radius: 10px; padding: 6px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32);
    overflow-y: auto;
  }
  .model-picker-menu.open, .model-picker-submenu.open { display: block; }
  .model-picker-menu { min-width: 280px; max-width: min(420px, calc(100vw - 16px)); max-height: 320px; }
  .model-picker-submenu { min-width: 186px; max-width: 230px; max-height: 340px; }

  .model-picker-item {
    display: flex; align-items: center; gap: 8px;
    padding: 7px 10px; border-radius: 7px; cursor: pointer;
    font-size: 13px; color: var(--text-primary); user-select: none;
    transition: background-color 0.1s ease, color 0.1s ease;
  }
  .model-picker-item:hover, .model-picker-item.submenu-active { background: var(--bg-hover); }
  .model-picker-item.selected {
    background: rgba(77, 158, 255, 0.14); color: var(--accent-primary);
  }
  .model-picker-item.selected:hover { background: rgba(77, 158, 255, 0.2); }
  .model-picker-check {
    width: 14px; height: 14px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
    color: var(--accent-primary);
  }
  .model-picker-item-main {
    flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px;
  }
  .model-picker-item-name {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .model-picker-level-btn {
    display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0;
    padding: 2px 5px; border-radius: 5px; font-size: 11.5px; color: var(--text-muted);
    opacity: 0; transition: opacity 0.1s ease, color 0.1s ease, background-color 0.1s ease;
  }
  .model-picker-item:hover .model-picker-level-btn,
  .model-picker-item.selected .model-picker-level-btn,
  .model-picker-item.submenu-active .model-picker-level-btn { opacity: 1; }
  .model-picker-level-btn:hover { color: var(--text-primary); background: var(--bg-tertiary); }

  .model-picker-group-label {
    padding: 6px 10px 4px; font-size: 11px; font-weight: 500;
    color: var(--text-muted); user-select: none;
  }
  .model-picker-group-label + .model-picker-subitem { margin-top: 1px; }
  .model-picker-divider { height: 1px; background: var(--border-color); margin: 4px 6px; }
  .model-picker-subitem {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 7px 10px; border-radius: 7px; cursor: pointer;
    font-size: 13px; color: var(--text-primary); user-select: none;
    transition: background-color 0.1s ease, color 0.1s ease;
  }
  .model-picker-subitem:hover { background: var(--bg-hover); }
  .model-picker-subitem.active { color: var(--accent-primary); font-weight: 500; }
  @media (max-width: 640px) {
    .model-picker-level-btn { opacity: 1; }
  }

  button#send-btn {
    height: 30px; padding: 0 14px; border-radius: 999px;
    background: var(--accent-primary); color: var(--accent-contrast);
    border: none; font-size: 12px; font-weight: 500; cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
    transition: filter 0.15s ease, opacity 0.15s ease;
  }
  button#send-btn:hover:not(:disabled) { filter: brightness(1.08); }
  button#send-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  button#send-btn.supplement-mode { background: var(--brand-caution); color: #181818; }

  /* Supplement bubble */
  .supplement-bubble {
    display: flex; flex-direction: column; gap: 3px; padding: 8px 12px;
    margin: 4px 0; background: var(--chat-user-supplement-bg);
    border: 1px dashed rgba(245, 158, 11, 0.45);
    border-radius: 10px; align-self: flex-end; max-width: 80%;
  }
  .supplement-label { font-size: 11px; color: var(--brand-caution); font-weight: 500; }
  .supplement-text { font-size: 13px; color: var(--text-primary); line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
  .supplement-bubble.processed { border-style: solid; border-color: var(--border-color); opacity: 0.78; }
  .supplement-bubble.processed .supplement-label { color: var(--text-muted); }

  /* Ask user */
  .ask-question { font-size: 13px; color: var(--text-primary); line-height: 1.6; white-space: pre-wrap; padding: 4px 0 8px; }
  .ask-options { display: flex; flex-wrap: wrap; gap: 8px; padding: 4px 0; }
  .ask-option {
    padding: 5px 12px; border-radius: 6px; border: 1px solid var(--border-color);
    background: var(--bg-surface); color: var(--text-primary); font-size: 12px; font-weight: 500;
    cursor: pointer; transition: border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease;
  }
  .ask-option:hover:not(:disabled) { border-color: var(--accent-primary); color: var(--accent-primary); }
  .ask-option:disabled { opacity: 0.5; cursor: not-allowed; }
  .ask-status { font-size: 12px; color: var(--text-secondary); padding-top: 6px; }

  /* Scrollbar */
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border-color); border-radius: 3px; }
  ::-webkit-scrollbar-thumb:hover { background: var(--text-muted); }

  /* Empty state */
  .empty-state {
    flex: 1; display: flex; align-items: center; justify-content: center;
    text-align: center; padding: 40px 16px;
  }
  .empty-inner { max-width: 420px; }
  .empty-icon {
    width: 48px; height: 48px; border-radius: 12px; margin: 0 auto 16px;
    display: flex; align-items: center; justify-content: center;
    color: var(--brand-assistant);
    background: rgba(139, 92, 246, 0.12);
    border: 1px solid rgba(139, 92, 246, 0.24);
  }
  .empty-state h2 { font-size: 20px; font-weight: 600; color: var(--text-primary); margin-bottom: 8px; letter-spacing: -0.2px; }
  .empty-state p { color: var(--text-secondary); font-size: 13px; line-height: 1.6; }

  @media (max-width: 640px) {
    .header { padding: 0 12px; }
    .messages { padding: 16px 12px; }
    .composer-dock { padding: 6px 12px 12px; }
    .composer-select { max-width: 145px; }
  }
</style>
</head>
<body>

<div id="auth-overlay">
  <div class="auth-box">
    <div class="auth-badge">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
    </div>
    <h2>${i18n.authTitle}</h2>
    <p>${i18n.authSubtitle}</p>
    <input id="token-input" type="password" placeholder="${i18n.tokenPlaceholder}" autocomplete="off" />
    <button onclick="doLogin()">${i18n.connect}</button>
    <div id="auth-error" class="auth-error"></div>
  </div>
</div>

<div class="header">
  <div class="header-brand">
    <h1>${i18n.brand}</h1>
    <span class="status-pill"><span class="status-dot" id="status-dot"></span><span id="status-text">${i18n.statusOnline}</span></span>
  </div>
  <div class="header-actions">
    <button class="btn-sm btn-danger" id="abort-btn" style="display:none" onclick="abortTask()">${i18n.abort}</button>
    <button type="button" class="btn-icon-header" id="theme-btn" title="${i18n.switchToDark}" aria-label="${i18n.switchToDark}" onclick="toggleTheme()"></button>
    <button class="btn-sm" onclick="clearChat()">${i18n.clear}</button>
  </div>
</div>

<div class="messages" id="messages">
  <div class="empty-state" id="empty-state">
    <div class="empty-inner">
      <div class="empty-icon">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      </div>
      <h2>${i18n.emptyTitle}</h2>
      <p>${i18n.emptyHint}</p>
    </div>
  </div>
</div>

<div class="confirm-bar-wrap" id="confirm-bar-wrap" style="display:none">
  <div class="confirm-bar" id="confirm-bar" style="display:none">
    <div class="confirm-info">
      <div>${i18n.confirmLabel}<span class="confirm-tool" id="confirm-tool"></span></div>
      <div class="confirm-args" id="confirm-args"></div>
    </div>
    <div class="confirm-actions">
      <button class="btn-reject" onclick="confirmAction(false)">${i18n.reject}</button>
      <button class="btn-approve" onclick="confirmAction(true)">${i18n.approve}</button>
    </div>
  </div>
</div>

<div class="composer-dock">
  <div class="input-wrap" id="input-wrap">
    <div class="pending-attachments" id="pending-attachments" style="display:none"></div>
    <div class="input-editor">
      <textarea id="msg-input" placeholder="${i18n.inputPlaceholder}" rows="1"
        onkeydown="handleKey(event)" oninput="autoResize(this)" onpaste="handlePaste(event)"></textarea>
    </div>
    <div class="composer-toolbar">
      <div class="composer-controls">
        <input type="file" id="file-input" multiple style="display:none" onchange="onFilesSelected(this.files)" />
        <button type="button" class="btn-attach" id="attach-btn" title="${i18n.attachTitle}" onclick="triggerFilePick()">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        </button>
        <button type="button" class="model-picker-trigger" id="model-picker-trigger" title="${i18n.modelTitle}" onclick="toggleModelPicker(event)">
          <span class="model-picker-label" id="model-picker-label">${i18n.modelDefault}</span>
          <span class="model-picker-vision" id="model-picker-vision" style="display:none"></span>
          <span class="model-picker-effort" id="model-picker-effort" style="display:none"></span>
          <svg class="model-picker-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <select class="composer-select" id="mode-select" title="${i18n.modeTitle}" onchange="onSettingsChange()">
          <option value="strict">${i18n.modeStrict}</option>
          <option value="relaxed" selected>${i18n.modeNormal}</option>
          <option value="autoReview">${i18n.modeAutoReview}</option>
          <option value="free">${i18n.modeYolo}</option>
        </select>
      </div>
      <button id="send-btn" onclick="sendMessage()">${i18n.send}</button>
    </div>
  </div>
</div>

<div class="model-picker-menu" id="model-picker-menu" role="listbox"></div>
<div class="model-picker-submenu" id="model-picker-submenu" role="menu"></div>

<script>
const T = ${i18nJson};
const API_BASE = location.origin;
let TOKEN = localStorage.getItem('sfterm_token') || '';
let isRunning = false;
let currentAssistantEl = null;
let ownTaskActive = false; // 自己发起的任务正在进行时跳过 SSE 事件
let evtController = null;  // AbortController for /api/chat/events
let evtReconnectTimer = null; // timer for /api/chat/events reconnect
let pendingAttachments = []; // [{ tempId, id, filename, fileSize, isImage, previewUrl, uploading, error }]
let attachSeq = 0;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function headers() {
  return { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
}

// ==================== Auth ====================

function handleUnauthorized(reason) {
  localStorage.removeItem('sfterm_token');
  TOKEN = '';
  ownTaskActive = false;
  if (evtReconnectTimer) {
    clearTimeout(evtReconnectTimer);
    evtReconnectTimer = null;
  }
  if (evtController) {
    evtController.abort();
    evtController = null;
  }
  hideConfirmBar();
  pendingAttachments = [];
  renderPendingAttachments();
  var dot = document.getElementById('status-dot');
  if (dot) dot.className = 'status-dot';
  var err = document.getElementById('auth-error');
  if (err) err.textContent = reason || T.tokenExpired;
  var input = document.getElementById('token-input');
  if (input) input.value = '';
  document.getElementById('auth-overlay').style.display = 'flex';
  if (input) input.focus();
}

async function doLogin() {
  const input = document.getElementById('token-input');
  const err = document.getElementById('auth-error');
  const t = input.value.trim();
  if (!t) { err.textContent = T.tokenEmpty; return; }

  try {
    const r = await fetch(API_BASE + '/api/auth/validate', { headers: { 'Authorization': 'Bearer ' + t } });
    const d = await r.json();
    if (d.valid) {
      TOKEN = t;
      localStorage.setItem('sfterm_token', t);
      err.textContent = '';
      input.value = '';
      document.getElementById('auth-overlay').style.display = 'none';
      loadModels();
      loadHistory(true);
      connectEventStream();
    } else {
      err.textContent = T.tokenInvalid;
    }
  } catch (e) {
    err.textContent = T.connFailed + e.message;
  }
}

async function init() {
  if (!TOKEN) return;
  try {
    const r = await fetch(API_BASE + '/api/auth/validate', { headers: { 'Authorization': 'Bearer ' + TOKEN } });
    const d = await r.json();
    if (d.valid) {
      document.getElementById('auth-overlay').style.display = 'none';
      loadModels();
      loadHistory(true);
      connectEventStream();
    } else {
      handleUnauthorized(T.tokenExpired);
    }
  } catch {
    localStorage.removeItem('sfterm_token');
    TOKEN = '';
  }
}

// ==================== Models & Settings ====================

var availableModels = [];
var selectedProfileId = '';
var selectedThinkingMode = null;
var modelPickerOpen = false;
var submenuProfileId = null;
var submenuCloseTimer = null;

var VISION_BADGE_SVG = '<svg width="15" height="13" viewBox="0 0 18 15" fill="none">' +
  '<rect x="0.75" y="0.75" width="16.5" height="13.5" rx="3" fill="rgba(77,158,255,0.16)" stroke="currentColor" stroke-width="1.3"/>' +
  '<circle cx="13.1" cy="4.5" r="1.5" fill="currentColor"/>' +
  '<path d="M1.6 13.5L6.5 7.3C6.9 6.8 7.6 6.8 8 7.3L12.6 13.5H1.6Z" fill="currentColor" opacity="0.75"/>' +
  '<path d="M9 13.5L12.1 9.5C12.4 9.1 13 9.1 13.3 9.5L16.4 13.5H9Z" fill="currentColor"/>' +
  '</svg>';
var CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
var CHEVRON_RIGHT_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';

function getThinkingModeLabel(mode) {
  var map = {
    default: T.thinkingModeDefault,
    off: T.thinkingModeOff,
    on: T.thinkingModeOn,
    low: T.thinkingModeLow,
    medium: T.thinkingModeMedium,
    high: T.thinkingModeHigh,
    xhigh: T.thinkingModeXhigh
  };
  return map[mode] || '';
}

function getActiveModel() {
  if (!availableModels.length) return null;
  var found = availableModels.find(function(m) { return m.id === selectedProfileId; });
  return found || availableModels[0];
}

function getEffectiveThinkingFor(model) {
  if (!model) return 'default';
  if (model.id === selectedProfileId && selectedThinkingMode) {
    return selectedThinkingMode;
  }
  return model.thinkingMode || 'default';
}

function renderModelPickerTrigger() {
  var trigger = document.getElementById('model-picker-trigger');
  var labelEl = document.getElementById('model-picker-label');
  var visionEl = document.getElementById('model-picker-vision');
  var effortEl = document.getElementById('model-picker-effort');
  if (!trigger || !labelEl) return;
  var active = getActiveModel();
  if (!active) {
    labelEl.textContent = T.modelDefault;
    if (visionEl) visionEl.style.display = 'none';
    if (effortEl) effortEl.style.display = 'none';
    trigger.title = T.modelTitle;
    return;
  }
  labelEl.textContent = active.name || active.model || active.id;
  if (visionEl) {
    if (active.modelType === 'vision') {
      visionEl.innerHTML = VISION_BADGE_SVG;
      visionEl.style.display = 'inline-flex';
    } else {
      visionEl.style.display = 'none';
    }
  }
  var eff = getEffectiveThinkingFor(active);
  if (effortEl) {
    if (eff && eff !== 'default') {
      effortEl.textContent = getThinkingModeLabel(eff);
      effortEl.style.display = 'inline-flex';
    } else {
      effortEl.style.display = 'none';
    }
  }
  var fullLabel = active.name || active.model || active.id;
  if (active.model && active.name && active.name !== active.model) fullLabel += ' (' + active.model + ')';
  if (eff && eff !== 'default') fullLabel += ' · ' + T.thinkingModeTitle + ': ' + getThinkingModeLabel(eff);
  trigger.title = fullLabel;
}

function renderModelPickerMenu() {
  var menu = document.getElementById('model-picker-menu');
  if (!menu) return;
  menu.innerHTML = '';
  if (!availableModels.length) return;
  var active = getActiveModel();
  var activeId = active ? active.id : '';

  availableModels.forEach(function(m) {
    var row = document.createElement('div');
    row.className = 'model-picker-item' + (m.id === activeId ? ' selected' : '') + (m.id === submenuProfileId ? ' submenu-active' : '');
    row.setAttribute('data-profile-id', m.id);

    var displayLabel = m.name || m.model || m.id;
    if (m.model && m.name && m.name !== m.model) displayLabel += ' (' + m.model + ')';

    row.innerHTML =
      '<span class="model-picker-check">' + (m.id === activeId ? CHECK_SVG : '') + '</span>' +
      '<span class="model-picker-item-main">' +
        '<span class="model-picker-item-name">' + escapeHtml(displayLabel) + '</span>' +
        (m.modelType === 'vision' ? '<span class="model-picker-vision">' + VISION_BADGE_SVG + '</span>' : '') +
      '</span>' +
      '<span class="model-picker-level-btn" data-level-trigger="1">' + escapeHtml(T.thinkingModeLevel) + CHEVRON_RIGHT_SVG + '</span>';

    row.addEventListener('mouseenter', function() {
      openThinkingSubmenu(m.id, row);
    });
    row.addEventListener('mouseleave', function() {
      scheduleCloseThinkingSubmenu();
    });
    row.addEventListener('click', function(ev) {
      var target = ev.target;
      if (target && target.closest && target.closest('[data-level-trigger]')) {
        ev.stopPropagation();
        openThinkingSubmenu(m.id, row);
        return;
      }
      selectModelProfile(m.id);
    });
    menu.appendChild(row);
  });
}

function renderThinkingSubmenu(profile) {
  var sub = document.getElementById('model-picker-submenu');
  if (!sub || !profile) return;
  sub.innerHTML = '';
  var effective = getEffectiveThinkingFor(profile);

  var groups = [
    {
      label: T.thinkingModeGroupToggle,
      items: [
        { value: 'default', label: T.thinkingModeDefaultOption },
        { value: 'off', label: T.thinkingModeOff },
        { value: 'on', label: T.thinkingModeOn }
      ]
    },
    {
      label: T.thinkingModeGroupEffort,
      items: [
        { value: 'low', label: T.thinkingModeLow },
        { value: 'medium', label: T.thinkingModeMedium },
        { value: 'high', label: T.thinkingModeHigh },
        { value: 'xhigh', label: T.thinkingModeXhigh }
      ]
    }
  ];

  groups.forEach(function(group, gIdx) {
    if (gIdx > 0) {
      var div = document.createElement('div');
      div.className = 'model-picker-divider';
      sub.appendChild(div);
    }
    var gl = document.createElement('div');
    gl.className = 'model-picker-group-label';
    gl.textContent = group.label;
    sub.appendChild(gl);

    group.items.forEach(function(item) {
      var isActive = effective === item.value;
      var el = document.createElement('div');
      el.className = 'model-picker-subitem' + (isActive ? ' active' : '');
      el.innerHTML = '<span>' + escapeHtml(item.label) + '</span>' +
        '<span class="model-picker-check">' + (isActive ? CHECK_SVG : '') + '</span>';
      el.addEventListener('click', function(ev) {
        ev.stopPropagation();
        selectModelWithThinking(profile, item.value);
      });
      sub.appendChild(el);
    });
  });
}

function clearSubmenuTimer() {
  if (submenuCloseTimer) {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
  }
}

function scheduleCloseThinkingSubmenu() {
  clearSubmenuTimer();
  submenuCloseTimer = setTimeout(function() {
    submenuProfileId = null;
    var sub = document.getElementById('model-picker-submenu');
    if (sub) sub.classList.remove('open');
    var rows = document.querySelectorAll('#model-picker-menu .model-picker-item.submenu-active');
    for (var i = 0; i < rows.length; i++) rows[i].classList.remove('submenu-active');
  }, 150);
}

function positionModelPickerMenu() {
  var trigger = document.getElementById('model-picker-trigger');
  var menu = document.getElementById('model-picker-menu');
  if (!trigger || !menu || !modelPickerOpen) return;
  var rect = trigger.getBoundingClientRect();
  var menuW = Math.max(menu.offsetWidth, 280);
  var menuH = menu.offsetHeight;
  var spaceAbove = rect.top - 8;
  var spaceBelow = window.innerHeight - rect.bottom - 8;
  var openUp = spaceAbove >= Math.min(menuH, 240) || spaceAbove > spaceBelow;
  var maxH = Math.max(140, Math.min(320, openUp ? spaceAbove : spaceBelow));
  var actualH = Math.min(menuH, maxH);
  var top = openUp ? Math.max(8, rect.top - actualH - 6) : Math.min(window.innerHeight - actualH - 8, rect.bottom + 6);
  var left = Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8));
  menu.style.top = top + 'px';
  menu.style.left = left + 'px';
  menu.style.maxHeight = maxH + 'px';
}

function openThinkingSubmenu(profileId, rowEl) {
  clearSubmenuTimer();
  var profile = availableModels.find(function(m) { return m.id === profileId; });
  var menu = document.getElementById('model-picker-menu');
  var sub = document.getElementById('model-picker-submenu');
  if (!profile || !menu || !sub || !rowEl) return;

  submenuProfileId = profileId;
  var rows = menu.querySelectorAll('.model-picker-item');
  for (var i = 0; i < rows.length; i++) {
    rows[i].classList.toggle('submenu-active', rows[i].getAttribute('data-profile-id') === profileId);
  }
  renderThinkingSubmenu(profile);
  sub.classList.add('open');

  var menuRect = menu.getBoundingClientRect();
  var rowRect = rowEl.getBoundingClientRect();
  var subW = Math.max(sub.offsetWidth, 186);
  var subH = sub.offsetHeight;
  var spaceRight = window.innerWidth - menuRect.right - 8;
  var spaceLeft = menuRect.left - 8;
  var left;
  if (spaceRight >= subW + 6) {
    left = menuRect.right + 6;
  } else if (spaceLeft >= subW + 6) {
    left = menuRect.left - subW - 6;
  } else {
    left = Math.max(8, window.innerWidth - subW - 8);
  }
  var top = Math.max(8, Math.min(rowRect.top - 4, window.innerHeight - subH - 8));
  sub.style.left = left + 'px';
  sub.style.top = top + 'px';
}

function openModelPicker() {
  if (!availableModels.length) return;
  modelPickerOpen = true;
  submenuProfileId = null;
  var trigger = document.getElementById('model-picker-trigger');
  var menu = document.getElementById('model-picker-menu');
  var sub = document.getElementById('model-picker-submenu');
  if (trigger) trigger.classList.add('open');
  if (sub) sub.classList.remove('open');
  renderModelPickerMenu();
  if (menu) {
    menu.classList.add('open');
    positionModelPickerMenu();
  }
}

function closeModelPicker() {
  clearSubmenuTimer();
  modelPickerOpen = false;
  submenuProfileId = null;
  var trigger = document.getElementById('model-picker-trigger');
  var menu = document.getElementById('model-picker-menu');
  var sub = document.getElementById('model-picker-submenu');
  if (trigger) trigger.classList.remove('open');
  if (menu) menu.classList.remove('open');
  if (sub) sub.classList.remove('open');
}

function toggleModelPicker(ev) {
  if (ev) ev.stopPropagation();
  if (modelPickerOpen) closeModelPicker();
  else openModelPicker();
}

function selectModelProfile(profileId) {
  if (profileId !== selectedProfileId) {
    selectedProfileId = profileId;
    selectedThinkingMode = null;
    renderModelPickerTrigger();
    onSettingsChange();
  }
  closeModelPicker();
}

function selectModelWithThinking(profile, mode) {
  var profileDefault = profile.thinkingMode || 'default';
  var nextOverride = mode === profileDefault ? null : mode;
  selectedProfileId = profile.id;
  selectedThinkingMode = nextOverride;
  renderModelPickerTrigger();
  onSettingsChange();
  closeModelPicker();
}

(function bindModelPickerGlobalEvents() {
  var sub = document.getElementById('model-picker-submenu');
  if (sub) {
    sub.addEventListener('mouseenter', clearSubmenuTimer);
    sub.addEventListener('mouseleave', scheduleCloseThinkingSubmenu);
  }
  document.addEventListener('mousedown', function(ev) {
    if (!modelPickerOpen) return;
    var t = ev.target;
    var trigger = document.getElementById('model-picker-trigger');
    var menu = document.getElementById('model-picker-menu');
    var submenu = document.getElementById('model-picker-submenu');
    if ((trigger && trigger.contains(t)) || (menu && menu.contains(t)) || (submenu && submenu.contains(t))) {
      return;
    }
    closeModelPicker();
  });
  document.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape' && modelPickerOpen) closeModelPicker();
  });
  window.addEventListener('resize', function() {
    if (modelPickerOpen) closeModelPicker();
  });
})();

async function loadModels() {
  try {
    const r = await fetch(API_BASE + '/api/chat/models', { headers: headers() });
    if (r.status === 401) { handleUnauthorized(T.tokenExpired); return; }
    if (!r.ok) return;
    const d = await r.json();
    availableModels = Array.isArray(d.models) ? d.models : [];
    if (d.activeProfileId) {
      selectedProfileId = d.activeProfileId;
    } else if (availableModels.length > 0 && !selectedProfileId) {
      selectedProfileId = availableModels[0].id;
    }
    selectedThinkingMode = d.thinkingMode || null;
    renderModelPickerTrigger();
  } catch (e) {
    console.error('Load models failed:', e);
  }
}

function updateModeTone() {
  var modeSel = document.getElementById('mode-select');
  if (!modeSel) return;
  if (modeSel.value === 'free') modeSel.classList.add('mode-danger');
  else modeSel.classList.remove('mode-danger');
}

async function onSettingsChange() {
  updateModeTone();
  if (!TOKEN) return;
  var modeSel = document.getElementById('mode-select');
  var payload = {
    approvalMode: modeSel ? modeSel.value : undefined,
    profileId: selectedProfileId || undefined,
    thinkingMode: selectedThinkingMode || null
  };
  try {
    const r = await fetch(API_BASE + '/api/chat/settings', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload)
    });
    if (r.status === 401) { handleUnauthorized(T.tokenExpired); return; }
  } catch (e) {
    console.error('Update settings failed:', e);
  }
}

// ==================== Attachments ====================

function formatBytes(n) {
  if (!n || n < 1024) return (n || 0) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function triggerFilePick() {
  var inp = document.getElementById('file-input');
  if (inp) { inp.value = ''; inp.click(); }
}

function onFilesSelected(fileList) {
  if (!fileList || fileList.length === 0) return;
  for (var i = 0; i < fileList.length; i++) {
    queueUploadFile(fileList[i]);
  }
}

function handlePaste(e) {
  if (!e.clipboardData || !e.clipboardData.items) return;
  var items = e.clipboardData.items;
  var files = [];
  for (var i = 0; i < items.length; i++) {
    if (items[i].kind === 'file') {
      var f = items[i].getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length > 0) {
    e.preventDefault();
    files.forEach(queueUploadFile);
  }
}

function queueUploadFile(file) {
  var tempId = 'att-' + (++attachSeq);
  var isImage = !!(file.type && file.type.indexOf('image/') === 0);
  var entry = {
    tempId: tempId,
    id: null,
    filename: file.name || ('pasted-' + Date.now() + '.png'),
    fileSize: file.size || 0,
    isImage: isImage,
    previewUrl: null,
    uploading: true,
    error: null
  };
  pendingAttachments.push(entry);

  if (file.size > MAX_UPLOAD_BYTES) {
    entry.uploading = false;
    entry.error = T.attachTooLarge;
    renderPendingAttachments();
    return;
  }

  renderPendingAttachments();

  var reader = new FileReader();
  reader.onload = async function() {
    var dataUrl = typeof reader.result === 'string' ? reader.result : '';
    if (isImage) entry.previewUrl = dataUrl;
    renderPendingAttachments();
    try {
      var r = await fetch(API_BASE + '/api/chat/upload', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          filename: entry.filename,
          mimeType: file.type || 'application/octet-stream',
          dataBase64: dataUrl
        })
      });
      if (r.status === 401) {
        entry.uploading = false;
        entry.error = T.tokenExpired;
        renderPendingAttachments();
        handleUnauthorized(T.tokenExpired);
        return;
      }
      var d = await r.json().catch(function() { return { error: 'Upload failed' }; });
      if (!r.ok || !d.id) {
        entry.uploading = false;
        entry.error = T.attachUploadFailed + (d.error || r.status);
      } else {
        entry.id = d.id;
        entry.filename = d.filename || entry.filename;
        entry.fileSize = d.fileSize || entry.fileSize;
        entry.isImage = !!d.isImage;
        entry.uploading = false;
        entry.error = null;
      }
    } catch (err) {
      entry.uploading = false;
      entry.error = T.attachUploadFailed + err.message;
    }
    renderPendingAttachments();
  };
  reader.onerror = function() {
    entry.uploading = false;
    entry.error = T.attachUploadFailed + 'read error';
    renderPendingAttachments();
  };
  reader.readAsDataURL(file);
}

function removePendingAttachment(tempId) {
  pendingAttachments = pendingAttachments.filter(function(item) { return item.tempId !== tempId; });
  renderPendingAttachments();
}

function isSafeImageDataUrl(src) {
  return typeof src === 'string' && /^data:image\\/(png|gif|jpe?g|webp|bmp);base64,[A-Za-z0-9+\\/=]+$/i.test(src);
}

function renderPendingAttachments() {
  var bar = document.getElementById('pending-attachments');
  var sendBtn = document.getElementById('send-btn');
  if (!bar) return;
  if (pendingAttachments.length === 0) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    if (sendBtn) sendBtn.disabled = false;
    return;
  }
  bar.style.display = 'flex';
  var html = '';
  var anyUploading = false;
  pendingAttachments.forEach(function(item) {
    if (item.uploading) anyUploading = true;
    html += '<div class="pending-chip' + (item.error ? ' has-error' : '') + '">';
    if (item.isImage && isSafeImageDataUrl(item.previewUrl)) {
      html += '<img class="pending-thumb" src="' + item.previewUrl + '" alt="" />';
    } else {
      html += '<span>📎</span>';
    }
    html += '<span class="pending-name" title="' + escapeHtml(item.filename) + '">' + escapeHtml(item.filename) + '</span>';
    if (item.uploading) {
      html += '<span class="pending-meta">' + T.attachUploading + '</span>';
    } else if (item.error) {
      html += '<span class="pending-meta">' + escapeHtml(item.error) + '</span>';
    } else {
      html += '<span class="pending-meta">' + formatBytes(item.fileSize) + '</span>';
    }
    html += '<button type="button" class="pending-remove" title="' + T.attachRemove + '" onclick="removePendingAttachment(\\'' + item.tempId + '\\')">×</button>';
    html += '</div>';
  });
  bar.innerHTML = html;
  if (sendBtn) sendBtn.disabled = anyUploading;
}

// ==================== History ====================

async function loadHistory(isRefresh) {
  try {
    const r = await fetch(API_BASE + '/api/chat/history', { headers: headers() });
    if (r.status === 401) {
      handleUnauthorized(T.tokenExpired);
      return;
    }
    const d = await r.json();
    var modeVal = d.approvalMode || d.executionMode;
    if (modeVal) {
      document.getElementById('mode-select').value = modeVal;
      updateModeTone();
    }
    if (d.profileId) {
      selectedProfileId = d.profileId;
    }
    if (d.thinkingMode !== undefined) {
      selectedThinkingMode = d.thinkingMode || null;
    }
    renderModelPickerTrigger();
    if (d.history && d.history.length > 0) {
      if (isRefresh) {
        // 外部触发刷新或重新登录：清除旧内容重新渲染，避免重复追加
        var msgsEl = document.getElementById('messages');
        msgsEl.innerHTML = '';
        currentAssistantEl = null;
      }
      const emptyEl = document.getElementById('empty-state');
      if (emptyEl) emptyEl.style.display = 'none';
      d.history.forEach(function(msg) {
        if (msg.role === 'user') {
          addUserBubble(msg.content, msg.attachments, msg.previewImages);
        } else {
          addAssistantBubble(msg.content, msg.steps);
        }
      });
      scrollToBottom();
    } else if (isRefresh) {
      document.getElementById('messages').innerHTML = renderEmptyStateHtml();
      currentAssistantEl = null;
    }
    updateStatus(d.isRunning);
  } catch (e) {
    console.error('Load history failed:', e);
  }
}

// ==================== Reconnect Reconciliation ====================
// POST 流断开或页面重连时不靠猜：查后端回合状态——还在跑就切到
// /api/chat/events 旁听续看同一回合；已收尾就以 history 为准渲染
// 最终结果。状态查不到（网络仍断等）返回 false，由调用方按旧行为兜底。

async function fetchTurnStatus() {
  try {
    var r = await fetch(API_BASE + '/api/chat/status', { headers: headers() });
    if (r.status === 401) {
      handleUnauthorized(T.tokenExpired);
      return null;
    }
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  }
}

async function reconcileAfterStreamLoss() {
  var st = await fetchTurnStatus();
  if (!st) return false;
  if (st.isRunning) {
    ownTaskActive = false;
    if (!currentAssistantEl) {
      var emptyEl = document.getElementById('empty-state');
      if (emptyEl) emptyEl.style.display = 'none';
      currentAssistantEl = createAssistantBubble();
    }
    updateStatus(true);
    return true;
  }
  await loadHistory(true);
  currentAssistantEl = null;
  updateStatus(false);
  return true;
}

// 用进行中助手消息快照给（重连后新建的）气泡补上已产生的步骤；
// 半截正文不补，后续 text_replace / complete 会把全文补齐
function seedBubbleSteps(snapshot) {
  if (!currentAssistantEl || !snapshot || !snapshot.steps) return;
  var stepsEl = currentAssistantEl.querySelector('.msg-steps');
  if (!stepsEl || stepsEl.children.length > 0) return;
  snapshot.steps.forEach(function(step) { addStepCard(currentAssistantEl, step); });
}

// ==================== Send Message ====================

async function sendMessage() {
  var input = document.getElementById('msg-input');
  var message = input.value.trim();

  // 若仍有附件在上传中，不发送
  if (pendingAttachments.some(function(a) { return a.uploading; })) return;
  var readyAttachments = pendingAttachments.filter(function(a) { return !!a.id && !a.error; });
  if (!message && readyAttachments.length === 0) return;

  var savedAttachments = readyAttachments.slice();
  var attachmentIds = readyAttachments.map(function(a) { return a.id; });
  var previewImages = readyAttachments
    .filter(function(a) { return a.isImage && a.previewUrl; })
    .map(function(a) { return a.previewUrl; });
  var attachSummaries = readyAttachments.map(function(a) {
    return { filename: a.filename, fileSize: a.fileSize, isImage: a.isImage };
  });

  input.value = '';
  autoResize(input);
  pendingAttachments = pendingAttachments.filter(function(a) { return !!a.error; });
  renderPendingAttachments();

  var approvalMode = document.getElementById('mode-select').value;
  var profileId = selectedProfileId || undefined;
  var thinkingMode = selectedThinkingMode || null;

  // 在 fetch 之前设置，防止事件流在等待响应期间重复处理 task_started
  ownTaskActive = true;

  try {
    var payload = {
      message: message,
      approvalMode: approvalMode,
      executionMode: approvalMode === 'autoReview' ? 'relaxed' : approvalMode
    };
    if (profileId) payload.profileId = profileId;
    if (thinkingMode !== undefined) payload.thinkingMode = thinkingMode;
    if (attachmentIds.length > 0) payload.attachmentIds = attachmentIds;

    var r = await fetch(API_BASE + '/api/chat', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload)
    });

    if (!r.ok) {
      ownTaskActive = false;
      if (savedAttachments.length > 0) {
        pendingAttachments = savedAttachments.concat(pendingAttachments);
        renderPendingAttachments();
      }
      if (r.status === 401) {
        if (!input.value && message) {
          input.value = message;
          autoResize(input);
        }
        handleUnauthorized(T.tokenExpired);
        return;
      }
      var errData = await r.json().catch(function() { return { error: 'Request failed' }; });
      console.warn('[RemoteDebug][Web] sendMessage: 请求失败', r.status, errData);
      if (!input.value && message) {
        input.value = message;
        autoResize(input);
      }
      return;
    }

    var contentType = (r.headers.get('content-type') || '').toLowerCase();
    var isSSE = contentType.indexOf('text/event-stream') !== -1;

    // 服务端自动降级为补充信息（Agent 运行中，返回 JSON 而非 SSE 流）
    if (!isSSE) {
      ownTaskActive = false;
      try {
        var data = await r.json();
        if (data.action === 'supplement') {
          if (currentAssistantEl) {
            var stepsEl = currentAssistantEl.querySelector('.msg-steps');
            if (stepsEl) {
              var supEl = document.createElement('div');
              supEl.className = 'supplement-bubble';
              var supDisplay = message || attachSummaries.map(function(a) { return '📎 ' + a.filename; }).join(', ');
              supEl.innerHTML = '<span class="supplement-label">' + T.supplementSent + '</span><span class="supplement-text">' + escapeHtml(supDisplay) + '</span>';
              stepsEl.appendChild(supEl);
              scrollToBottom();
            }
          }
        }
      } catch (e) {
        console.error('[RemoteDebug][Web] sendMessage: JSON 解析失败', e);
      }
      return;
    }

    // 新任务：SSE 流式响应
    var emptyEl = document.getElementById('empty-state');
    if (emptyEl) emptyEl.style.display = 'none';

    addUserBubble(message, attachSummaries, previewImages);
    currentAssistantEl = createAssistantBubble();
    updateStatus(true);

    var sseEventCount = 0;
    var reader = r.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';

    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;

      buffer += decoder.decode(chunk.value, { stream: true });
      var lines = buffer.split('\\n');
      buffer = lines.pop() || '';

      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line.startsWith('data: ')) continue;
        try {
          var event = JSON.parse(line.substring(6));
          sseEventCount++;
          handleSSEEvent(event);
        } catch (ex) { /* skip malformed */ }
      }
    }

    // 流结束却没等到 complete/error：连接可能中途断了，别猜——先对账
    if (isRunning && currentAssistantEl) {
      var reconciled = await reconcileAfterStreamLoss();
      if (!reconciled) {
        finishAssistant('');
        updateStatus(false);
      }
    }
  } catch (e) {
    console.error('[RemoteDebug][Web] sendMessage: 异常', e.message);
    // 同样先对账：后端可能还在跑（切旁听续看），也可能已经收尾
    var reconciledOnError = await reconcileAfterStreamLoss();
    if (!reconciledOnError) {
      updateStatus(false);
      if (currentAssistantEl) {
        finishAssistant(T.error + ': ' + e.message);
      }
    }
  }
  ownTaskActive = false;
}

function handleSSEEvent(event) {
  if (!currentAssistantEl) {
    console.warn('[RemoteDebug][Web] handleSSEEvent: currentAssistantEl 为 null，丢弃事件:', event.type, event);
    return;
  }

  switch (event.type) {
    case 'thinking':
      showThinking(currentAssistantEl);
      break;
    case 'step':
      addStepCard(currentAssistantEl, event.step);
      break;
    case 'step_update':
      updateStepCard(currentAssistantEl, event.step);
      break;
    case 'text_new':
      appendTextBlock(currentAssistantEl, event.content, event.stepId);
      break;
    case 'text_replace':
      replaceTextBlock(currentAssistantEl, event.content, event.stepId);
      break;
    case 'text':
      appendTextBlock(currentAssistantEl, event.content, null);
      break;
    case 'need_confirm':
      showConfirmBar(event.confirmation);
      break;
    case 'confirm_dismissed':
      hideConfirmBar();
      break;
    case 'complete':
      console.log('[RemoteDebug][Web] handleSSEEvent: complete');
      hideConfirmBar();
      finishAssistant(event.content);
      updateStatus(false);
      break;
    case 'error':
      console.warn('[RemoteDebug][Web] handleSSEEvent: error:', event.error);
      hideConfirmBar();
      finishAssistant(T.error + ': ' + event.error);
      updateStatus(false);
      break;
  }
  scrollToBottom();
}

// ==================== UI Helpers ====================

function addUserBubble(content, attachments, previewImages) {
  var row = document.createElement('div');
  row.className = 'msg-user-row';
  var el = document.createElement('div');
  el.className = 'msg msg-user';
  var html = '';
  if (previewImages && previewImages.length > 0) {
    html += '<div class="msg-images">';
    previewImages.forEach(function(src) {
      if (isSafeImageDataUrl(src)) {
        html += '<img class="msg-img-thumb" src="' + src + '" alt="" />';
      }
    });
    html += '</div>';
  }
  if (content) {
    html += '<div>' + escapeHtml(content) + '</div>';
  }
  if (attachments && attachments.length > 0) {
    html += '<div class="msg-attachments">';
    attachments.forEach(function(a) {
      var sizeText = a.fileSize ? ' (' + formatBytes(a.fileSize) + ')' : '';
      html += '<span class="msg-attach-chip">' + escapeHtml(a.filename || '') + sizeText + '</span>';
    });
    html += '</div>';
  }
  el.innerHTML = html;
  row.appendChild(el);
  document.getElementById('messages').appendChild(row);
  scrollToBottom();
}

function createAssistantBubble() {
  var el = document.createElement('div');
  el.className = 'msg msg-assistant';
  el.innerHTML = '<div class="msg-steps"></div><div class="msg-content"></div>';
  document.getElementById('messages').appendChild(el);
  return el;
}

function addAssistantBubble(content, steps) {
  var el = createAssistantBubble();
  if (steps && steps.length > 0) {
    steps.forEach(function(step) { addStepCard(el, step); });
  }
  if (content) {
    el.querySelector('.msg-content').innerHTML = '<div class="msg-final">' + formatContent(content) + '</div>';
  }
}

function showThinking(el) {
  var thinkEl = el.querySelector('.thinking');
  if (!thinkEl) {
    thinkEl = document.createElement('div');
    thinkEl.className = 'thinking';
    el.querySelector('.msg-steps').appendChild(thinkEl);
  }
  thinkEl.innerHTML = T.thinking + '<span class="thinking-dots"><span>.</span><span>.</span><span>.</span></span>';
}

function setTextBlockHtml(block, content) {
  var prevDetails = block.querySelectorAll('details');
  var openStates = [];
  for (var i = 0; i < prevDetails.length; i++) {
    openStates.push(prevDetails[i].open);
  }
  block.innerHTML = formatContent(content);
  if (openStates.length > 0) {
    var nextDetails = block.querySelectorAll('details');
    for (var j = 0; j < nextDetails.length && j < openStates.length; j++) {
      nextDetails[j].open = openStates[j];
    }
  }
}

function appendTextBlock(el, content, stepId) {
  if (!content) return;
  // 移除思考指示器
  var thinkEl = el.querySelector('.thinking');
  if (thinkEl) thinkEl.remove();
  // 在步骤区域创建新文本块（若同 stepId 已存在则原地更新，防止重复渲染）
  var stepsContainer = el.querySelector('.msg-steps');
  if (stepId) {
    var existing = stepsContainer.querySelector('.msg-text-block[data-step-id="' + stepId + '"]');
    if (existing) {
      setTextBlockHtml(existing, content);
      return;
    }
  }
  var textBlock = document.createElement('div');
  textBlock.className = 'msg-text-block';
  if (stepId) textBlock.setAttribute('data-step-id', stepId);
  textBlock.innerHTML = formatContent(content);
  stepsContainer.appendChild(textBlock);
}

function replaceTextBlock(el, content, stepId) {
  if (!content) return;
  // 移除思考指示器
  var thinkEl = el.querySelector('.thinking');
  if (thinkEl) thinkEl.remove();
  // 找到同 stepId 的文本块并替换内容
  var stepsContainer = el.querySelector('.msg-steps');
  var existing = stepId ? stepsContainer.querySelector('.msg-text-block[data-step-id="' + stepId + '"]') : null;
  if (existing) {
    setTextBlockHtml(existing, content);
  } else {
    // 降级：找不到就追加新块
    appendTextBlock(el, content, stepId);
  }
}

function addStepCard(el, step) {
  var thinkEl = el.querySelector('.thinking');
  if (thinkEl) thinkEl.remove();

  var stepsContainer = el.querySelector('.msg-steps');
  var card = document.createElement('div');
  var cls = 'step-card';
  if (step.type === 'auto_review') cls += ' step-auto-review';
  if (step.type === 'error') cls += ' step-error';
  card.className = cls;
  if (step.id) card.setAttribute('data-step-id', step.id);

  var icon = getStepIcon(step.type, step.toolName);
  var parts = getStepParts(step);
  var statusHtml = getStepStatusHtml(step);
  var id = 'step-' + Math.random().toString(36).substr(2, 9);

  // asking 类型默认展开（用户需要看到问题和选项）
  var isOpen = (step.type === 'asking');
  card.innerHTML =
    '<div class="step-header" onclick="toggleStep(\\'' + id + '\\')">' +
      '<span class="step-icon">' + icon + '</span>' +
      '<span class="step-action">' + escapeHtml(parts.action) + '</span>' +
      (parts.summary ? '<span class="step-summary">' + escapeHtml(parts.summary) + '</span>' : '<span class="step-summary"></span>') +
      '<span class="step-status-slot">' + statusHtml + '</span>' +
      '<span class="step-arrow' + (isOpen ? ' expanded' : '') + '" id="' + id + '-arrow">' +
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>' +
      '</span>' +
    '</div>' +
    '<div class="step-body' + (isOpen ? ' show' : '') + '" id="' + id + '">' +
      buildStepBody(step) +
    '</div>';

  stepsContainer.appendChild(card);
}

function updateStepCard(el, step) {
  if (!step.id) return;
  var stepsContainer = el.querySelector('.msg-steps');
  var existingCard = stepsContainer.querySelector('.step-card[data-step-id="' + step.id + '"]');
  if (existingCard) {
    // 更新 body 内容（如 tool_result 回填）
    var bodyEl = existingCard.querySelector('.step-body');
    if (bodyEl) bodyEl.innerHTML = buildStepBody(step);
    // 更新动作、摘要与状态
    var parts = getStepParts(step);
    var actionEl = existingCard.querySelector('.step-action');
    if (actionEl) actionEl.textContent = parts.action;
    var summaryEl = existingCard.querySelector('.step-summary');
    if (summaryEl) summaryEl.textContent = parts.summary;
    var statusSlot = existingCard.querySelector('.step-status-slot');
    if (statusSlot) statusSlot.innerHTML = getStepStatusHtml(step);
  }
}

function buildStepBody(step) {
  var html = '';

  // asking 类型特殊渲染：显示问题 + 可点击选项
  if (step.type === 'asking' || (step.toolName === 'ask_user')) {
    var question = (step.toolArgs && step.toolArgs.question) || step.content || '';
    html += '<div class="ask-question">' + escapeHtml(question) + '</div>';
    if (step.toolArgs && step.toolArgs.options && step.toolArgs.options.length > 0) {
      var askClosed = step.askingStatus && step.askingStatus !== 'waiting';
      html += '<div class="ask-options">';
      for (var oi = 0; oi < step.toolArgs.options.length; oi++) {
        var optText = step.toolArgs.options[oi];
        html += '<button class="ask-option"' + (askClosed ? ' disabled' : '') + ' data-option="' + escapeHtml(optText) + '">' +
          escapeHtml(optText) + '</button>';
      }
      html += '</div>';
    }
    if (step.toolResult) {
      html += '<div class="ask-status">' + escapeHtml(step.toolResult) + '</div>';
    }
    return html;
  }

  if (step.toolName) {
    html += '<div class="step-label">' + T.stepTool + '</div><pre>' + escapeHtml(step.toolName) + '</pre>';
  }
  if (step.toolArgs && Object.keys(step.toolArgs).length > 0) {
    html += '<div class="step-label">' + T.stepArgs + '</div><pre>' + escapeHtml(JSON.stringify(step.toolArgs, null, 2)) + '</pre>';
  }
  if (step.toolResult) {
    html += '<div class="step-label">' + T.stepResult + '</div><pre>' + escapeHtml(truncate(step.toolResult, 2000)) + '</pre>';
  }
  if (step.content && step.type !== 'thinking') {
    html += '<div class="step-label">' + T.stepContent + '</div><pre>' + escapeHtml(truncate(step.content, 2000)) + '</pre>';
  }
  return html || '<pre>' + T.noDetails + '</pre>';
}

function finishAssistant(content) {
  if (!currentAssistantEl) return;
  var thinkEl = currentAssistantEl.querySelector('.thinking');
  if (thinkEl) thinkEl.remove();
  // 标记补充气泡为已处理（去掉虚线边框）
  var supBubbles = currentAssistantEl.querySelectorAll('.supplement-bubble');
  for (var j = 0; j < supBubbles.length; j++) supBubbles[j].classList.add('processed');
  // 保留流式文本块（它们就是执行过程中的实际对话内容）
  // 只在没有流式文本时，才用最终结果作为兜底内容
  var textBlocks = currentAssistantEl.querySelectorAll('.msg-text-block');
  if (textBlocks.length === 0 && content) {
    currentAssistantEl.querySelector('.msg-content').innerHTML =
      '<div class="msg-final">' + formatContent(content) + '</div>';
  }
  currentAssistantEl = null;
  hideConfirmBar();
}

function toggleStep(id) {
  var body = document.getElementById(id);
  var arrow = document.getElementById(id + '-arrow');
  if (!body || !arrow) return;
  if (body.classList.contains('show')) {
    body.classList.remove('show');
    arrow.classList.remove('expanded');
  } else {
    body.classList.add('show');
    arrow.classList.add('expanded');
  }
}

function getStepIcon(type, toolName) {
  var svg = function(inner) {
    return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  };
  if (type === 'auto_review') {
    return svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>');
  }
  if (type === 'error') {
    return svg('<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>');
  }
  if (type === 'asking' || toolName === 'ask_user') {
    return svg('<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>');
  }
  if (type === 'plan_created' || type === 'plan_updated' || toolName === 'plan') {
    return svg('<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>');
  }
  if (toolName === 'exec' || toolName === 'execute_command' || toolName === 'executeCommand') {
    return svg('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>');
  }
  if (toolName === 'read_file' || toolName === 'readFile' || toolName === 'write_file' || toolName === 'writeFile' || toolName === 'write_text_file' || toolName === 'edit_file') {
    return svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>');
  }
  if (toolName === 'search_files' || toolName === 'searchFiles' || toolName === 'searchCode' || toolName === 'grep' || toolName === 'glob' || toolName === 'web_search') {
    return svg('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>');
  }
  return svg('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>');
}

function summarizePath(p) {
  if (!p) return '';
  var s = String(p).trim();
  var parts = s.replace(/\\\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return s;
  return '…/' + parts.slice(-2).join('/');
}

function splitStepContent(raw) {
  var text = String(raw || '').trim();
  if (!text) return null;
  var nlIdx = text.indexOf('\\n');
  var firstLine = nlIdx === -1 ? text : text.slice(0, nlIdx);
  var sepIdx = -1;
  for (var i = 0; i < firstLine.length; i++) {
    var ch = firstLine.charAt(i);
    if (ch === '：' || ch === ':') {
      // 跳过 http:// / https:// 协议冒号
      if (ch === ':' && firstLine.slice(i, i + 3) === '://') continue;
      sepIdx = i;
      break;
    }
  }
  if (sepIdx > 0) {
    var action = firstLine.slice(0, sepIdx).trim();
    var summary = text.slice(sepIdx + 1).trim();
    return { action: action, summary: summary };
  }
  return { action: firstLine, summary: nlIdx === -1 ? '' : text.slice(nlIdx + 1).trim() };
}

function getStepParts(step) {
  if (step.type === 'auto_review') {
    var arParts = splitStepContent(step.content);
    if (arParts) {
      return { action: arParts.action || T.autoReview, summary: arParts.summary };
    }
    return { action: T.autoReview, summary: '' };
  }
  if (step.type === 'tool_call' || step.toolName) {
    // 优先使用后端生成的 step.content（已包含 exec.description 命令意图与完整命令，与桌面端一致）
    var contentParts = splitStepContent(step.content);
    if (contentParts && contentParts.action) {
      return contentParts;
    }
    var names = {
      'exec': T.executeCommand, 'execute_command': T.executeCommand, 'executeCommand': T.executeCommand,
      'write_file': T.writeFile, 'writeFile': T.writeFile, 'write_text_file': T.writeFile,
      'edit_file': T.editFile, 'read_file': T.readFile, 'readFile': T.readFile,
      'list_dir': T.listDir, 'search_files': T.search, 'searchFiles': T.search,
      'searchCode': T.searchCode, 'grep': T.searchCode, 'glob': T.search,
      'web_search': T.webSearch, 'web_fetch': T.webFetch,
      'think': T.think, 'plan': T.plan
    };
    var action = names[step.toolName] || step.toolName || T.stepTool;
    var summary = '';
    if (step.toolArgs) {
      if (step.toolArgs.command) {
        summary = String(step.toolArgs.command).trim();
      } else if (step.toolArgs.path) {
        summary = String(step.toolArgs.path).trim();
      } else if (step.toolArgs.filePath) {
        summary = String(step.toolArgs.filePath).trim();
      } else if (step.toolArgs.query) {
        summary = String(step.toolArgs.query).trim();
      } else if (step.toolArgs.url) {
        summary = String(step.toolArgs.url).trim();
      } else if (step.toolArgs.pattern) {
        summary = String(step.toolArgs.pattern).trim();
      }
    }
    return { action: action, summary: summary };
  }
  var titles = {
    'thinking': T.thinkingTitle, 'message': T.message,
    'error': T.error, 'plan_created': T.planCreated, 'plan_updated': T.planUpdated,
    'asking': T.askUser, 'waiting': T.waiting
  };
  return { action: titles[step.type] || step.type, summary: '' };
}

function getStepStatusHtml(step) {
  if (step.type === 'error' || step.toolSuccess === false) {
    return '<span class="step-status err">✕</span>';
  }
  if (step.toolResult !== undefined && step.toolResult !== null) {
    return '<span class="step-status ok">✓</span>';
  }
  return '';
}

function getStepTitle(step) {
  var p = getStepParts(step);
  return p.summary ? (p.action + ': ' + p.summary) : p.action;
}

function renderEmptyStateHtml() {
  return '<div class="empty-state" id="empty-state"><div class="empty-inner">' +
    '<div class="empty-icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div>' +
    '<h2>' + T.emptyTitle + '</h2><p>' + T.emptyHint + '</p></div></div>';
}

// ==================== Confirm ====================

function showConfirmBar(confirmation) {
  var wrap = document.getElementById('confirm-bar-wrap');
  if (wrap) wrap.style.display = 'block';
  document.getElementById('confirm-bar').style.display = 'flex';
  document.getElementById('confirm-tool').textContent = confirmation.toolName;
  document.getElementById('confirm-args').textContent = JSON.stringify(confirmation.toolArgs, null, 2);
}

function hideConfirmBar() {
  var wrap = document.getElementById('confirm-bar-wrap');
  if (wrap) wrap.style.display = 'none';
  document.getElementById('confirm-bar').style.display = 'none';
}

async function confirmAction(approved) {
  try {
    var r = await fetch(API_BASE + '/api/chat/confirm', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ approved: approved })
    });
    if (r.status === 401) { handleUnauthorized(T.tokenExpired); return; }
    hideConfirmBar();
  } catch (e) {
    console.error('Confirm failed:', e);
  }
}

// ==================== Abort / Clear ====================

async function abortTask() {
  try {
    var r = await fetch(API_BASE + '/api/chat/abort', { method: 'POST', headers: headers() });
    if (r.status === 401) { handleUnauthorized(T.tokenExpired); return; }
  } catch (e) {
    console.error('Abort failed:', e);
  }
}

async function clearChat() {
  if (isRunning) { alert(T.clearRunning); return; }
  try {
    var r = await fetch(API_BASE + '/api/chat/clear', { method: 'POST', headers: headers() });
    if (r.status === 401) { handleUnauthorized(T.tokenExpired); return; }
    if (!r.ok) return;
    document.getElementById('messages').innerHTML = renderEmptyStateHtml();
    currentAssistantEl = null;
    pendingAttachments = [];
    renderPendingAttachments();
  } catch (e) {
    console.error('Clear failed:', e);
  }
}

// ==================== Status ====================

function updateStatus(running) {
  isRunning = running;
  var dot = document.getElementById('status-dot');
  var statusText = document.getElementById('status-text');
  var abortBtn = document.getElementById('abort-btn');
  var sendBtn = document.getElementById('send-btn');
  var input = document.getElementById('msg-input');
  dot.className = 'status-dot ' + (running ? 'busy' : 'online');
  if (statusText) statusText.textContent = running ? T.statusBusy : T.statusOnline;
  abortBtn.style.display = running ? 'inline-block' : 'none';
  // 运行中：切换为补充模式（按钮可用，placeholder 和按钮文案切换）
  sendBtn.disabled = false;
  if (running) {
    sendBtn.textContent = T.supplement;
    sendBtn.classList.add('supplement-mode');
    input.placeholder = T.supplementPlaceholder;
  } else {
    sendBtn.textContent = T.send;
    sendBtn.classList.remove('supplement-mode');
    input.placeholder = T.inputPlaceholder;
  }
}

// ==================== Utils ====================

function escapeHtml(s) {
  if (!s) return '';
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ==================== Markdown 渲染 ====================
// 与桌面端口径对齐：桌面端用 marked（GFM + breaks:true）渲染，原始 HTML 转义不透传、
// 链接新窗口打开（见 src/composables/useMarkdown.ts）。marked 18 为纯 ESM 包、无 UMD
// 构建，而 GATEWAY_SPEC 要求本页自包含、无外部 JS/CSS 依赖，故此处实现等价子集的
// 轻量渲染器：先整体转义、再按语法生成受控标签；链接仅放行 http/https/mailto，图片
// 仅放行 http/https 与非 SVG 的 base64 data:image，消息内容无法注入脚本。流式输出时
// 未闭合的代码围栏按到文末处理，未完成内容也能先显示。
// 唯一例外：后端把思考过程包成的块级 <details><summary>…</summary>…</details> 结构
// 由 mdExtractDetails 专门识别，转换成本页生成的原生折叠块（见下方思考块处理一节）。

function mdIsSafeUrl(url) {
  return /^(https?:\\/\\/|mailto:)/i.test(String(url || '').trim());
}

function mdUniqueToken(text, tag) {
  var prefix = '\\u0001' + tag;
  while (text.indexOf(prefix) !== -1) prefix += '_';
  return prefix + ':';
}

function mdFenceOpen(line) {
  var m = /^ {0,3}(\`{3,})\\s*([^\\s\`]*)\\s*$/.exec(line);
  return m ? { ticks: m[1].length, lang: m[2] } : null;
}

function mdFenceClose(line, ticks) {
  var m = /^ {0,3}(\`{3,})\\s*$/.exec(line);
  return !!(m && m[1].length >= ticks);
}

function mdEmphasis(text) {
  text = text.replace(/\\*\\*([\\s\\S]+?)\\*\\*/g, '<strong>$1</strong>');
  text = text.replace(/__([\\s\\S]+?)__/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~\\n]+)~~/g, '<del>$1</del>');
  text = text.replace(/\\*([^*\\n]+)\\*/g, '<em>$1</em>');
  text = text.replace(/(^|[^A-Za-z0-9])_([^_\\n]+)_(?![A-Za-z0-9])/g, '$1<em>$2</em>');
  return text;
}

function mdRenderInline(raw) {
  var text = String(raw);
  var tok = mdUniqueToken(text, 'I');
  var stash = [];
  function keep(html) { stash.push(html); return tok + (stash.length - 1) + '\\u0002'; }
  // 1) 行内代码先摘出：支持多反引号定界，内容只转义、不再解析内部语法
  text = text.replace(/(\`+)(?!\`)([^\\n]*?)\\1(?!\`)/g, function(m, ticks, code) {
    if (!code) return m;
    if (code.length >= 2 && code.charAt(0) === ' ' && code.charAt(code.length - 1) === ' ' && /[^ ]/.test(code)) {
      code = code.slice(1, -1);
    }
    return keep('<code>' + escapeHtml(code) + '</code>');
  });
  // 2) 整体转义：原文里的 HTML 标签到此全部失效
  text = escapeHtml(text);
  // 3) 图片 / 链接摘出（URL 在转义后的文本上校验协议，属性值均来自转义文本）
  text = text.replace(/!\\[([^\\]]*)\\]\\(\\s*([^\\s)]+)(?:\\s+&quot;([\\s\\S]*?)&quot;)?\\s*\\)/g, function(m, alt, url) {
    if (/^(https?:\\/\\/|data:image\\/(png|gif|jpe?g|webp);base64,)/i.test(url)) {
      return keep('<img class="md-img" src="' + url + '" alt="' + alt + '">');
    }
    return keep(alt);
  });
  text = text.replace(/\\[([^\\]]+)\\]\\(\\s*([^\\s)]+)(?:\\s+&quot;([\\s\\S]*?)&quot;)?\\s*\\)/g, function(m, label, url, title) {
    if (!mdIsSafeUrl(url)) return keep(mdEmphasis(label));
    var t = title ? ' title="' + title + '"' : '';
    return keep('<a href="' + url + '"' + t + ' target="_blank" rel="noopener noreferrer">' + mdEmphasis(label) + '</a>');
  });
  // 4) 强调类语法
  text = mdEmphasis(text);
  // 5) 裸 URL 自动链接（遇到转义后的引号/尖括号截断；剥尾部标点时保留 HTML 实体与配对括号）
  text = text.replace(/https?:\\/\\/(?:(?!&(?:quot|lt|gt);)[^\\s<\\u0001\\u0002])+/g, function(m) {
    var url = m, suffix = '';
    while (url.length > 0) {
      var ch = url.charAt(url.length - 1);
      if (ch === ';') {
        if (/&(?:amp|quot|lt|gt|#\\d+|#x[0-9a-f]+);$/i.test(url)) break;
        suffix = ch + suffix;
        url = url.slice(0, -1);
      } else if (ch === ')') {
        var openCount = (url.match(/\\(/g) || []).length;
        var closeCount = (url.match(/\\)/g) || []).length;
        if (closeCount <= openCount) break;
        suffix = ch + suffix;
        url = url.slice(0, -1);
      } else if (/[.,:!?。，；：！？、\\]】』」》]/.test(ch)) {
        suffix = ch + suffix;
        url = url.slice(0, -1);
      } else {
        break;
      }
    }
    if (!mdIsSafeUrl(url)) return m;
    return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>' + suffix;
  });
  // 6) 循环还原摘出的片段（兼容链接内嵌图片等嵌套占位）
  var restoreRe = new RegExp(tok + '(\\\\d+)\\u0002', 'g');
  for (var pass = 0; pass < 5 && text.indexOf(tok) !== -1; pass++) {
    text = text.replace(restoreRe, function(m, idx) { return stash[Number(idx)] || ''; });
  }
  return text;
}

function mdSplitTableRow(line) {
  var cells = [];
  var cur = '';
  var s = String(line).trim();
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === '\\\\' && s.charAt(i + 1) === '|') { cur += '|'; i++; continue; }
    if (ch === '|') { cells.push(cur); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map(function(c) { return c.trim(); });
}

// 分隔行（如 | --- | :-: | ---: |）合法时返回对齐数组，否则返回 null
function mdTableAlign(line) {
  if (!/^\\s*\\|?[\\s:|-]+\\|?\\s*$/.test(line) || line.indexOf('-') === -1) return null;
  var cells = mdSplitTableRow(line);
  if (!cells.length) return null;
  for (var i = 0; i < cells.length; i++) {
    if (!/^:?-+:?$/.test(cells[i])) return null;
  }
  return cells.map(function(c) {
    var l = c.charAt(0) === ':', r = c.charAt(c.length - 1) === ':';
    return l && r ? 'center' : (r ? 'right' : 'left');
  });
}

function mdRenderList(items) {
  var html = '';
  var levels = []; // { indent, tag, liOpen }
  function closeLevel() {
    var lv = levels.pop();
    if (lv.liOpen) html += '</li>';
    html += '</' + lv.tag + '>';
  }
  items.forEach(function(it) {
    while (levels.length && it.indent < levels[levels.length - 1].indent) closeLevel();
    var top = levels[levels.length - 1];
    var tag = it.ordered ? 'ol' : 'ul';
    var openTag = '<' + tag + (it.ordered && it.num !== 1 ? ' start="' + it.num + '"' : '') + '>';
    if (!top || it.indent > top.indent) {
      html += openTag;
      levels.push({ indent: it.indent, tag: tag, liOpen: false });
      top = levels[levels.length - 1];
    } else if (tag !== top.tag) {
      closeLevel();
      html += openTag;
      levels.push({ indent: it.indent, tag: tag, liOpen: false });
      top = levels[levels.length - 1];
    }
    if (top.liOpen) { html += '</li>'; top.liOpen = false; }
    var body = it.text;
    var box = '';
    var task = body.match(/^\\[([ xX])\\]\\s+([\\s\\S]*)$/);
    if (task) {
      box = '<input class="md-task-box" type="checkbox" disabled' + (task[1] !== ' ' ? ' checked' : '') + '>';
      body = task[2];
    }
    html += (task ? '<li class="md-task-item">' : '<li>') + box + mdRenderInline(body).replace(/\\n/g, '<br>');
    top.liOpen = true;
  });
  while (levels.length) closeLevel();
  return html;
}

// ==================== 思考块（<details>）处理 ====================
// 后端 ai.service.ts 把 reasoning 包成固定结构发出（桌面端抽离成 ThinkingBlock 呈现）：
//   流式中：details 带 open，summary 后接 blockquote 包住已到达部分（未闭合）
//   完成后：details/summary/blockquote 全部闭合
// 本页其余 HTML 一律转义，唯独这组结构标签在此识别：渲染前先抽出占位，正文按
// Markdown 渲染后装进本页生成的原生 <details>，标签文本不再露出。

// 标题渲染：已知行内格式标签先翻成 Markdown 语法，再由 mdRenderInline 统一生成
// 受控标签；其余标签一律剥除（既不透传也不露出），只保留文本。缺失时用默认标题。
function mdDetailsSummaryHtml(raw) {
  var t = String(raw == null ? '' : raw);
  t = t.replace(/<strong\\b[^>]*>([\\s\\S]*?)<\\/strong\\s*>/gi, '**$1**')
    .replace(/<b\\b[^>]*>([\\s\\S]*?)<\\/b\\s*>/gi, '**$1**')
    .replace(/<em\\b[^>]*>([\\s\\S]*?)<\\/em\\s*>/gi, '*$1*')
    .replace(/<i\\b[^>]*>([\\s\\S]*?)<\\/i\\s*>/gi, '*$1*')
    .replace(/<code\\b[^>]*>([\\s\\S]*?)<\\/code\\s*>/gi, '\`$1\`')
    .replace(/<[^>]*>/g, '')
    .replace(/\\s+/g, ' ')
    .trim();
  if (!t) t = T.thinkingProcess;
  return mdRenderInline(t);
}

// 正文里的 <blockquote> 翻成 Markdown 引用行，交给 formatContent 渲染成引用块；
// 流式未闭合时到文末都算引用内容。其余标签原样保留，后续整体转义为纯文本。
function mdThinkingBodyToMarkdown(raw) {
  var lines = String(raw == null ? '' : raw).split('\\n');
  var out = [];
  var inQuote = false;
  lines.forEach(function(line) {
    var rest = line;
    while (true) {
      if (!inQuote) {
        var open = /<blockquote\\b[^>]*>/i.exec(rest);
        if (!open) { out.push(rest); break; }
        var before = rest.slice(0, open.index);
        if (before.trim()) out.push(before);
        rest = rest.slice(open.index + open[0].length);
        inQuote = true;
      } else {
        var close = /<\\/blockquote\\s*>/i.exec(rest);
        if (!close) { out.push(rest.trim() ? '> ' + rest : '>'); break; }
        var seg = rest.slice(0, close.index);
        out.push(seg.trim() ? '> ' + seg : '>');
        rest = rest.slice(close.index + close[0].length);
        inQuote = false;
      }
    }
  });
  return out.join('\\n');
}

// 抽出块级思考块 <details>：
// 1) 代码围栏（支持 3+ 反引号）内的同名文本视为示例，按原文保留；
// 2) 只识别行首的 <details>，行内代码与正文行中提到的 <details> 不抽取；
// 3) 未闭合的 <details> 仅在消息开头（此前无非空正文）且紧跟 <summary> 或处于开头标签时抽取，
//    避免正文中段出现未闭合标签时误吞后续正文。
function mdExtractDetails(text, stash, tok) {
  var src = String(text);
  var out = '';
  var pos = 0;
  var fenceTicks = 0;
  var hasBodyBefore = false;

  while (pos < src.length) {
    var nl = src.indexOf('\\n', pos);
    var line = nl === -1 ? src.slice(pos) : src.slice(pos, nl);
    var nextPos = nl === -1 ? src.length : nl + 1;

    if (fenceTicks > 0) {
      out += line + (nl === -1 ? '' : '\\n');
      if (mdFenceClose(line, fenceTicks)) fenceTicks = 0;
      pos = nextPos;
      continue;
    }

    var fOpen = mdFenceOpen(line);
    if (fOpen) {
      hasBodyBefore = true;
      fenceTicks = fOpen.ticks;
      out += line + (nl === -1 ? '' : '\\n');
      pos = nextPos;
      continue;
    }

    var dOpen = /^ {0,3}<details\\b[^>]*>/i.exec(line);
    if (dOpen) {
      var after = src.slice(pos + dOpen[0].length);
      var summary = null;
      var bodySrc = after;
      var hasSummaryTag = false;
      var sm = /^\\s*<summary\\b[^>]*>([\\s\\S]*?)<\\/summary\\s*>/i.exec(after);
      if (sm) {
        hasSummaryTag = true;
        summary = sm[1];
        bodySrc = after.slice(sm[0].length);
      } else {
        // 流式中 summary 尚未闭合：已到达的部分按标题处理
        var smOpen = /^\\s*<summary\\b[^>]*>([\\s\\S]*)$/i.exec(after);
        if (smOpen) {
          hasSummaryTag = true;
          summary = smOpen[1];
          bodySrc = '';
        }
      }
      var closeMatch = /<\\/details\\s*>/i.exec(bodySrc);
      var closed = !!closeMatch;
      var allowUnclosed = !hasBodyBefore && (hasSummaryTag || /^\\s*$/.test(after));
      if (closed || allowUnclosed) {
        var body = closed ? bodySrc.slice(0, closeMatch.index) : bodySrc;
        stash.push({ summary: summary, body: body, closed: closed });
        out += '\\n' + tok + (stash.length - 1) + '\\u0002\\n';
        if (closed) {
          var consumed = dOpen[0].length + (after.length - bodySrc.length) + closeMatch.index + closeMatch[0].length;
          pos = pos + consumed;
          if (src.charAt(pos) === '\\n') pos++;
        } else {
          pos = src.length;
        }
        continue;
      }
    }

    if (line.trim()) hasBodyBefore = true;
    out += line + (nl === -1 ? '' : '\\n');
    pos = nextPos;
  }

  return out;
}

// 占位块的最终 HTML：未闭合（流式中）带 open 保持展开、与桌面端口径一致；
// 定稿闭合后默认收起。正文递归走 formatContent（不再二次抽思考块），内部 HTML 仍全部转义。
function mdRenderThinking(det) {
  var bodyMd = mdThinkingBodyToMarkdown(det.body);
  var bodyHtml = bodyMd.trim() ? formatContent(bodyMd, true) : '';
  return '<details class="md-thinking"><summary>' +
    mdDetailsSummaryHtml(det.summary) + '</summary>' +
    '<div class="md-thinking-body">' + bodyHtml + '</div></details>';
}

function formatContent(s, noDetails) {
  if (!s) return '';
  var normalized = String(s).replace(/\\r\\n?/g, '\\n');
  var detStash = [];
  var detTok = noDetails ? '' : mdUniqueToken(normalized, 'DET');
  var srcText = noDetails ? normalized : mdExtractDetails(normalized, detStash, detTok);
  var lines = srcText.split('\\n');
  var out = [];
  var para = [];
  var i = 0;

  function flushPara() {
    if (!para.length) return;
    out.push('<p>' + para.map(mdRenderInline).join('<br>') + '</p>');
    para = [];
  }
  function isTableStart(idx) {
    if (idx + 1 >= lines.length || lines[idx].indexOf('|') === -1) return false;
    var aligns = mdTableAlign(lines[idx + 1]);
    return aligns !== null && mdSplitTableRow(lines[idx]).length === aligns.length;
  }
  function startsBlock(idx) {
    var l = lines[idx];
    return mdFenceOpen(l) !== null || /^#{1,6}\\s/.test(l)
      || /^\\s{0,3}([-*_])(\\s*\\1){2,}\\s*$/.test(l) || /^\\s*>/.test(l)
      || /^(\\s*)([-*+]|\\d{1,9}[.)])\\s+/.test(l) || isTableStart(idx);
  }

  while (i < lines.length) {
    var line = lines[i];

    // 代码围栏（支持 3+ 反引号；未闭合时取到文末，流式中途也能显示）
    var fence = mdFenceOpen(line);
    if (fence) {
      flushPara();
      var buf = [];
      i++;
      while (i < lines.length && !mdFenceClose(lines[i], fence.ticks)) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      var lang = fence.lang.replace(/[^\\w-]/g, '');
      out.push('<div class="md-code">' + (lang ? '<div class="md-code-lang">' + escapeHtml(lang) + '</div>' : '') +
        '<pre><code>' + escapeHtml(buf.join('\\n')) + '</code></pre></div>');
      continue;
    }

    if (!line.trim()) { flushPara(); i++; continue; }

    var heading = line.match(/^(#{1,6})\\s+(.*?)\\s*#*\\s*$/);
    if (heading) {
      flushPara();
      var lv = heading[1].length;
      out.push('<h' + lv + '>' + mdRenderInline(heading[2]) + '</h' + lv + '>');
      i++;
      continue;
    }

    if (/^\\s{0,3}([-*_])(\\s*\\1){2,}\\s*$/.test(line)) { flushPara(); out.push('<hr>'); i++; continue; }

    if (/^\\s*>/.test(line)) {
      flushPara();
      var quote = [];
      while (i < lines.length && /^\\s*>/.test(lines[i])) { quote.push(lines[i].replace(/^\\s*>\\s?/, '')); i++; }
      out.push('<blockquote>' + formatContent(quote.join('\\n'), true) + '</blockquote>');
      continue;
    }

    if (isTableStart(i)) {
      flushPara();
      var head = mdSplitTableRow(line);
      var aligns = mdTableAlign(lines[i + 1]);
      i += 2;
      var rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) { rows.push(mdSplitTableRow(lines[i])); i++; }
      var th = '', tb = '', ci;
      for (ci = 0; ci < head.length; ci++) {
        th += '<th style="text-align:' + (aligns[ci] || 'left') + '">' + mdRenderInline(head[ci]) + '</th>';
      }
      rows.forEach(function(r) {
        tb += '<tr>';
        for (var c = 0; c < head.length; c++) {
          tb += '<td style="text-align:' + (aligns[c] || 'left') + '">' + mdRenderInline(r[c] || '') + '</td>';
        }
        tb += '</tr>';
      });
      out.push('<div class="md-table-wrap"><table><thead><tr>' + th + '</tr></thead><tbody>' + tb + '</tbody></table></div>');
      continue;
    }

    if (/^(\\s*)([-*+]|\\d{1,9}[.)])\\s+/.test(line)) {
      flushPara();
      var items = [];
      while (i < lines.length) {
        var m = lines[i].match(/^(\\s*)([-*+]|\\d{1,9}[.)])\\s+([\\s\\S]*)$/);
        if (m) {
          items.push({
            indent: m[1].replace(/\\t/g, '  ').length,
            ordered: /\\d/.test(m[2].charAt(0)),
            num: parseInt(m[2], 10) || 1,
            text: m[3]
          });
          i++;
          continue;
        }
        // 列表项的缩进续行并入上一项
        if (items.length && /^\\s{2,}\\S/.test(lines[i]) && !startsBlock(i)) {
          items[items.length - 1].text += '\\n' + lines[i].trim();
          i++;
          continue;
        }
        break;
      }
      out.push(mdRenderList(items));
      continue;
    }

    para.push(line);
    i++;
  }
  flushPara();
  var html = out.join('');
  if (detStash.length) {
    // 还原思考块占位：整段成行时替换掉外层 <p>，混在段落中时只替换占位符本身
    var detParaRe = new RegExp('<p>' + detTok + '(\\\\d+)\\u0002<[/]p>', 'g');
    var detInlineRe = new RegExp(detTok + '(\\\\d+)\\u0002', 'g');
    html = html.replace(detParaRe, function(m, idx) {
      return mdRenderThinking(detStash[Number(idx)]);
    }).replace(detInlineRe, function(m, idx) {
      return mdRenderThinking(detStash[Number(idx)]);
    });
  }
  return html;
}
function truncate(s, max) {
  if (!s || s.length <= max) return s;
  return s.substring(0, max) + '... (' + s.length + ' chars)';
}

function scrollToBottom() {
  var el = document.getElementById('messages');
  requestAnimationFrame(function() { el.scrollTop = el.scrollHeight; });
}

function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

function handleKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
}

// Init
document.getElementById('token-input').addEventListener('keydown', function(e) {
  if (e.key === 'Enter') doLogin();
});

// 事件委托：ask_user 选项按钮点击（统一走 sendMessage，服务端自动降级为 supplement）
document.getElementById('messages').addEventListener('click', function(e) {
  var btn = e.target.closest('.ask-option');
  if (btn && !btn.disabled && btn.dataset.option) {
    var input = document.getElementById('msg-input');
    input.value = btn.dataset.option;
    sendMessage();
  }
});

// ==================== SSE 实时事件流 ====================
// 连接 /api/chat/events，实时接收所有通道（IM / 其他 Web 客户端）触发的 Agent 事件
// 自己发起的任务通过 POST /api/chat 的 SSE 响应处理，此流仅处理外部任务

function scheduleEventReconnect(delayMs) {
  if (!TOKEN) return;
  if (evtReconnectTimer) clearTimeout(evtReconnectTimer);
  evtReconnectTimer = setTimeout(function() {
    evtReconnectTimer = null;
    connectEventStream();
  }, delayMs);
}

async function connectEventStream() {
  if (!TOKEN) return;
  if (evtReconnectTimer) {
    clearTimeout(evtReconnectTimer);
    evtReconnectTimer = null;
  }
  if (evtController) evtController.abort();
  evtController = new AbortController();

  try {
    var r = await fetch(API_BASE + '/api/chat/events', {
      headers: headers(),
      signal: evtController.signal
    });
    if (r.status === 401) {
      handleUnauthorized(T.tokenExpired);
      return;
    }
    if (!r.ok) { scheduleEventReconnect(5000); return; }

    var reader = r.body.getReader();
    var decoder = new TextDecoder();
    var buf = '';

    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      var lines = buf.split('\\n');
      buf = lines.pop() || '';
      for (var i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('data: ')) continue;
        try {
          var evt = JSON.parse(lines[i].substring(6));
          handleExternalEvent(evt);
        } catch {}
      }
    }
    // 连接正常关闭（服务器重启或 Token 重新生成踢断），快速重连以感知新状态/401
    scheduleEventReconnect(2000);
  } catch (e) {
    if (e.name !== 'AbortError') {
      scheduleEventReconnect(5000);
    }
  }
}

function handleExternalEvent(evt) {
  // 自己发起的任务由 sendMessage 的 SSE 响应处理，跳过
  if (ownTaskActive) {
    if (evt.type === 'task_started' || evt.type === 'complete' || evt.type === 'error') {
      console.log('[RemoteDebug][Web] handleExternalEvent: ownTaskActive=true，跳过外部事件:', evt.type);
    }
    return;
  }

  console.log('[RemoteDebug][Web] handleExternalEvent:', evt.type, 'currentAssistantEl=' + !!currentAssistantEl, 'isRunning=' + isRunning);

  switch (evt.type) {
    case 'init':
      // 连接/重连对账：以后端状态为准重建界面运行态，不靠页面自己猜
      console.log('[RemoteDebug][Web] init: isRunning=' + evt.isRunning + ', hasAssistantEl=' + !!currentAssistantEl);
      if (evt.isRunning && !currentAssistantEl) {
        loadHistory(true).then(function() {
          // 历史只包含已完成的消息，为正在进行的任务创建新气泡，
          // 并用 init 快照补上断线期间已产生、页面错过的步骤
          if (!currentAssistantEl) {
            console.log('[RemoteDebug][Web] init: 历史加载后创建 assistantBubble');
            currentAssistantEl = createAssistantBubble();
            seedBubbleSteps(evt.currentAssistant);
          }
          updateStatus(true);
        });
      } else if (!evt.isRunning && isRunning && !ownTaskActive) {
        // 页面以为还在跑、后端其实已经收尾：以历史为准渲染最终结果
        loadHistory(true).then(function() {
          currentAssistantEl = null;
          updateStatus(false);
        });
      }
      if (evt.pendingConfirm) {
        showConfirmBar(evt.pendingConfirm);
      } else {
        hideConfirmBar();
      }
      break;
    case 'task_started':
      // 外部通道（IM / 其他 Web 客户端）发来新任务
      console.log('[RemoteDebug][Web] task_started: message="' + (evt.message || '').substring(0, 60) + '"');
      var emptyEl = document.getElementById('empty-state');
      if (emptyEl) emptyEl.style.display = 'none';
      addUserBubble(evt.message, evt.attachments, evt.previewImages);
      currentAssistantEl = createAssistantBubble();
      updateStatus(true);
      scrollToBottom();
      break;
    case 'history_cleared':
      // 外部清空了历史
      hideConfirmBar();
      document.getElementById('messages').innerHTML = renderEmptyStateHtml();
      currentAssistantEl = null;
      updateStatus(false);
      break;
    case 'thinking':
    case 'step':
    case 'step_update':
    case 'text_new':
    case 'text_replace':
    case 'text':
    case 'need_confirm':
    case 'confirm_dismissed':
    case 'complete':
    case 'error':
      // 直接复用已有的 SSE 事件处理逻辑
      handleSSEEvent(evt);
      break;
  }
}

// ==================== Drag & Drop Upload ====================

(function initDragAndDrop() {
  var wrap = document.getElementById('input-wrap');
  var dragDepth = 0;
  document.addEventListener('dragenter', function(e) {
    if (!TOKEN) return;
    if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.indexOf('Files') !== -1) {
      dragDepth++;
      if (wrap) wrap.classList.add('drag-over');
    }
  });
  document.addEventListener('dragover', function(e) {
    if (!TOKEN) return;
    if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.indexOf('Files') !== -1) {
      e.preventDefault();
    }
  });
  document.addEventListener('dragleave', function() {
    if (dragDepth > 0) dragDepth--;
    if (dragDepth === 0 && wrap) wrap.classList.remove('drag-over');
  });
  document.addEventListener('drop', function(e) {
    dragDepth = 0;
    if (wrap) wrap.classList.remove('drag-over');
    if (!TOKEN) return;
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      onFilesSelected(e.dataTransfer.files);
    }
  });
})();

// ==================== Theme ====================

function getCurrentTheme() {
  var saved = localStorage.getItem('sfterm_theme');
  if (saved === 'dark' || saved === 'light') return saved;
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
  return 'dark';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  var btn = document.getElementById('theme-btn');
  if (!btn) return;
  var isDark = theme === 'dark';
  var tip = isDark ? T.switchToLight : T.switchToDark;
  btn.title = tip;
  btn.setAttribute('aria-label', tip);
  btn.innerHTML = isDark
    ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
    : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
}

function toggleTheme() {
  var next = getCurrentTheme() === 'dark' ? 'light' : 'dark';
  localStorage.setItem('sfterm_theme', next);
  applyTheme(next);
}

applyTheme(getCurrentTheme());

init();
</script>
</body>
</html>`
  }
}

// 单例管理 ----------------------------------------------------------------

let gatewayServiceInstance: GatewayService | null = null

export function getGatewayService(): GatewayService {
  if (!gatewayServiceInstance) {
    gatewayServiceInstance = new GatewayService()
  }
  return gatewayServiceInstance
}
