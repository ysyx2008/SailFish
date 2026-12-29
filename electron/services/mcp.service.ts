/**
 * MCP (Model Context Protocol) 客户端服务
 * 管理与外部 MCP 服务器的连接，聚合工具、资源和提示模板
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  ListRootsRequestSchema,
  ElicitRequestSchema,
  ErrorCode
} from '@modelcontextprotocol/sdk/types.js'
import type { ToolDefinition } from './ai.service'
import type { ToolDefinitionWithMeta } from './agent/tools'
import { formatMcpToolCallContent, resolveMcpToolDisplayLabel } from './mcp-tool-display'
import { toMcpSkillId, parseMcpSkillId } from './mcp-progressive-constants'
import { classifyMcpConnectError, type McpConnectErrorKind } from './mcp-connect-error'
import { describeMcpEndpointForLog, scrubMcpEndpoint } from './mcp-endpoint-label'
import { sanitizeMcpInputSchema, parseMcpToolCallResult } from './mcp-schema'
import {
  parseElicitationRequest,
  buildElicitationResult,
  isSafeElicitationUrl
} from './mcp-elicitation'
import type {
  McpServerConfig,
  McpElicitationRequest,
  McpElicitationResponse
} from '@shared/types'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  McpOAuthProvider,
  tokensCredentialKey,
  clientCredentialKey,
  type McpOAuthSecretStore
} from './mcp-oauth'
import { randomUUID } from 'crypto'
import { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { app } from 'electron'
import { createLogger } from '../utils/logger'

const log = createLogger('MCP')

/** 单次 MCP 工具调用默认超时：2 分钟（SDK 默认 60s 对长任务偏短） */
export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 120_000
/** 单次 MCP 工具调用最大允许超时：10 分钟（覆盖 CUA 等长程操作） */
export const MAX_MCP_TOOL_TIMEOUT_MS = 600_000
/** MCP 列表分页安全上限，防止异常服务端无限返回 cursor */
const MAX_MCP_PAGINATION_PAGES = 20

export interface McpToolProgress {
  progress: number
  total?: number
  message?: string
}

export type McpElicitationHandler = (
  request: McpElicitationRequest,
  signal?: AbortSignal
) => Promise<McpElicitationResponse>

export interface McpToolCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
  onProgress?: (progress: McpToolProgress) => void
  /** 覆盖本次调用的 Elicitation 处理器（例如后台无人值守场景自动拒绝） */
  elicitationHandler?: McpElicitationHandler
}

/** 合成的内置 MCP 资源/提示元工具名（仅当对应 Server 暴露了 resources / prompts 时注入） */
export const MCP_SYNTHETIC_READ_RESOURCE = '__read_resource'
export const MCP_SYNTHETIC_GET_PROMPT = '__get_prompt'

export interface McpToolCallResult {
  success: boolean
  content?: string
  images?: string[]
  error?: string
}

export interface McpRootEntry {
  uri: string
  name?: string
}

export type McpRootsProvider = () => McpRootEntry[] | Promise<McpRootEntry[]>

/**
 * 构造 SSE/Streamable-HTTP transport 的初始化选项
 *
 * SDK 内部的 `_commonHeaders()` 会从 `requestInit.headers` 提取自定义请求头，
 * 自动合并到所有 GET (SSE)、POST、DELETE 请求中，因此只需把 headers 放进
 * `requestInit` 即可同时覆盖两种传输方式（SSE 和 Streamable HTTP）。
 */
function hasExplicitAuthorizationHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false
  return Object.keys(headers).some(k => k.toLowerCase() === 'authorization' && Boolean(headers[k]?.trim()))
}

function buildHttpTransportOptions(
  headers?: Record<string, string>,
  authProvider?: OAuthClientProvider
): { requestInit?: RequestInit; authProvider?: OAuthClientProvider } | undefined {
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0)
  if (!hasHeaders && !authProvider) return undefined
  return {
    ...(hasHeaders ? { requestInit: { headers } } : {}),
    ...(authProvider ? { authProvider } : {})
  }
}

// MCP 服务器配置（顶部已 import）
export type { McpServerConfig, McpElicitationRequest, McpElicitationResponse }

// MCP 工具信息
export interface McpTool {
  serverId: string
  serverName: string
  name: string
  /** MCP 规范可选字段，人类可读标题（常为中文） */
  title?: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

/** @deprecated 检索已改为按 server 整包 load；保留类型以免外部引用断裂 */
export interface McpToolSearchHit {
  tool: McpTool
  fullName: string
  score: number
}

// MCP 资源信息
export interface McpResource {
  serverId: string
  serverName: string
  uri: string
  name: string
  description?: string
  mimeType?: string
}

// MCP 动态资源模板信息
export interface McpResourceTemplate {
  serverId: string
  serverName: string
  uriTemplate: string
  name: string
  description?: string
  mimeType?: string
}

// MCP 提示模板信息
export interface McpPrompt {
  serverId: string
  serverName: string
  name: string
  description?: string
  arguments?: Array<{
    name: string
    description?: string
    required?: boolean
  }>
}

// 服务器连接状态
export interface McpServerStatus {
  id: string
  name: string
  connected: boolean
  error?: string
  errorKind?: McpConnectErrorKind
  toolCount: number
  resourceCount: number
  promptCount: number
}

// 内部连接管理
interface McpConnection {
  config: McpServerConfig
  client: Client
  transport: Transport
  process?: ChildProcess
  tools: McpTool[]
  resources: McpResource[]
  resourceTemplates?: McpResourceTemplate[]
  prompts: McpPrompt[]
}

export class McpService extends EventEmitter {
  private connections: Map<string, McpConnection> = new Map()
  // 存储工具名称映射：生成的名称 -> { serverId, toolName }
  private toolNameMap: Map<string, { serverId: string; toolName: string }> = new Map()
  /** ensureConnected 进行中的 Promise，按 serverId 去重 */
  private connecting: Map<string, Promise<void>> = new Map()
  /** 最近一次连接失败（已连接成功或主动断开后清除） */
  private lastErrors: Map<string, { name: string; error: string; errorKind?: McpConnectErrorKind }> = new Map()
  /** 主动调用 disconnect 的 serverId，避免 onclose 误判为意外断线 */
  private intentionalDisconnects: Set<string> = new Set()
  /** 工作区 Roots 提供者（供 MCP Server 感知当前目录） */
  private rootsProvider?: McpRootsProvider
  /** 全局默认 Elicitation 处理器（桌面端由 main.ts 注册弹窗） */
  private elicitationHandler?: McpElicitationHandler
  /** 单次工具调用覆盖的 Elicitation 处理器栈（按 serverId） */
  private activeElicitationHandlers: Map<string, McpElicitationHandler[]> = new Map()
  /** OAuth 凭据存储与外部浏览器打开器（桌面端由 main.ts 注入） */
  private oauthConfig?: {
    store: McpOAuthSecretStore
    openExternal: (url: string) => Promise<void>
  }

  constructor() {
    super()
  }

  /** 注入 OAuth 凭据加密存储与浏览器打开能力 */
  configureOAuth(options: {
    store: McpOAuthSecretStore
    openExternal: (url: string) => Promise<void>
  }): void {
    this.oauthConfig = options
  }

  /** 查询某个服务器是否已保存 OAuth Token */
  async hasOAuthTokens(serverId: string): Promise<boolean> {
    if (!this.oauthConfig) return false
    const raw = await this.oauthConfig.store.getCredential(tokensCredentialKey(serverId))
    return Boolean(raw)
  }

  /** 清除某个服务器的 OAuth 凭据（tokens + 动态注册 clientInfo） */
  async clearOAuthCredentials(serverId: string): Promise<void> {
    if (this.connections.has(serverId)) {
      await this.disconnect(serverId)
    }
    if (!this.oauthConfig) return
    await this.oauthConfig.store.deleteCredential(tokensCredentialKey(serverId))
    await this.oauthConfig.store.deleteCredential(clientCredentialKey(serverId))
  }

  /** 注册全局 Elicitation 处理器（用于响应 MCP Server 的用户提问/授权请求） */
  setElicitationHandler(handler?: McpElicitationHandler): void {
    this.elicitationHandler = handler
  }

  /** 触发一次 Elicitation 请求（供内部 handler 及单测调用） */
  async handleElicitationRequest(
    serverId: string,
    serverName: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{
    action: 'accept' | 'decline' | 'cancel'
    content?: Record<string, string | number | boolean | string[]>
  }> {
    if (signal?.aborted) {
      return { action: 'cancel' }
    }
    const request = parseElicitationRequest(params, serverId, serverName, randomUUID())
    if (request.mode === 'url' && (!request.url || !isSafeElicitationUrl(request.url))) {
      log.warn(`Rejected unsafe elicitation URL from ${serverName}`)
      return { action: 'decline' }
    }

    const stack = this.activeElicitationHandlers.get(serverId)
    const handler = (stack && stack.length > 0 ? stack[stack.length - 1] : undefined) ?? this.elicitationHandler
    if (!handler) {
      log.info(`No elicitation handler available for ${serverName}, declining safely`)
      return { action: 'decline' }
    }

    try {
      const response = await handler(request, signal)
      return buildElicitationResult(response)
    } catch (err) {
      if (signal?.aborted) return { action: 'cancel' }
      log.error(`Elicitation handler error for ${serverName}:`, err)
      return { action: 'cancel' }
    }
  }

  /** 注册工作区 Roots 提供者 */
  setRootsProvider(provider?: McpRootsProvider): void {
    this.rootsProvider = provider
  }

  /** 通知所有已连接服务器工作区 Roots 已变化 */
  async notifyRootsListChanged(): Promise<void> {
    for (const [serverId, conn] of this.connections) {
      try {
        await conn.client.sendRootsListChanged()
      } catch (err) {
        log.debug(`sendRootsListChanged skipped for ${serverId}:`, err instanceof Error ? err.message : err)
      }
    }
  }

  /**
   * 连接到 MCP 服务器
   * @param options.interactiveAuth 遇到 401 且支持 OAuth 时是否拉起浏览器登录（默认 true；启动静默重连时传 false）
   */
  async connect(config: McpServerConfig, options?: { interactiveAuth?: boolean }): Promise<void> {
    // 如果已连接，先断开
    if (this.connections.has(config.id)) {
      await this.disconnect(config.id)
    }

    log.info(`Connecting to server: ${config.name} (${config.id})`)

    const interactiveAuth = options?.interactiveAuth ?? true
    let authProvider: McpOAuthProvider | undefined
    const canUseOAuth =
      (config.transport === 'http' || config.transport === 'sse') &&
      Boolean(this.oauthConfig) &&
      !hasExplicitAuthorizationHeader(config.headers)

    if (canUseOAuth && this.oauthConfig) {
      authProvider = new McpOAuthProvider({
        serverId: config.id,
        serverName: config.name,
        clientName: app.getName(),
        store: this.oauthConfig.store,
        interactive: interactiveAuth,
        openExternal: this.oauthConfig.openExternal
      })
      if (interactiveAuth) {
        await authProvider.prepareCallbackServer()
      }
    }

    const createTransport = (): Transport => {
      if (config.transport === 'stdio') {
        if (!config.command) {
          throw new Error('stdio 模式需要指定 command')
        }
        const mergedEnv: Record<string, string> = {}
        for (const [key, value] of Object.entries({ ...process.env, ...config.env })) {
          if (typeof value === 'string') mergedEnv[key] = value
        }
        log.info(`Starting ${config.name} with command: ${config.command}`)
        log.info(`Args: ${config.args?.length ?? 0} (values not logged)`)
        log.info(`Custom env keys: ${Object.keys(config.env || {}).join(', ') || 'none'}`)
        return new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: mergedEnv,
          cwd: config.cwd
        })
      }
      if (config.transport === 'sse') {
        if (!config.url) throw new Error('sse 模式需要指定 url')
        log.info(`Connecting ${config.name} via SSE: ${describeMcpEndpointForLog(config.url)} (custom headers: ${Object.keys(config.headers || {}).join(', ') || 'none'})`)
        return new SSEClientTransport(new URL(config.url), buildHttpTransportOptions(config.headers, authProvider))
      }
      if (config.transport === 'http') {
        if (!config.url) throw new Error('http 模式需要指定 url')
        log.info(`Connecting ${config.name} via Streamable HTTP: ${describeMcpEndpointForLog(config.url)} (custom headers: ${Object.keys(config.headers || {}).join(', ') || 'none'})`)
        return new StreamableHTTPClientTransport(new URL(config.url), buildHttpTransportOptions(config.headers, authProvider))
      }
      throw new Error(`不支持的传输类型: ${config.transport}`)
    }

    let transport: Transport | undefined
    try {
      transport = createTransport()

      // 创建 MCP 客户端：声明 Roots 与 Elicitation 能力，并订阅 listChanged 动态刷新
      const createClient = (): Client => {
        const c = new Client(
          {
            name: app.getName(),
            version: app.getVersion()
          },
          {
            capabilities: {
              roots: { listChanged: true },
              elicitation: { form: {}, url: {} }
            },
            listChanged: {
              tools: {
                onChanged: (err, updatedTools) => {
                  if (err) {
                    log.warn(`tools/list_changed refresh failed for ${config.name}:`, err.message)
                    return
                  }
                  const conn = this.connections.get(config.id)
                  if (!conn || !updatedTools) return
                  conn.tools = this.mapRawTools(updatedTools, conn.config)
                  this.rebuildToolNameMap()
                  log.info(`Dynamic tools/list_changed for ${conn.config.name}: ${conn.tools.length} tools`)
                  this.emit('refreshed', config.id)
                }
              },
              resources: {
                onChanged: (err, updatedResources) => {
                  if (err) {
                    log.warn(`resources/list_changed refresh failed for ${config.name}:`, err.message)
                    return
                  }
                  const conn = this.connections.get(config.id)
                  if (!conn || !updatedResources) return
                  conn.resources = updatedResources.map(resource => ({
                    serverId: conn.config.id,
                    serverName: conn.config.name,
                    uri: resource.uri,
                    name: resource.name,
                    description: resource.description,
                    mimeType: resource.mimeType
                  }))
                  void this.fetchResourceTemplates(conn.client, conn.config).then(tpls => {
                    if (this.connections.get(config.id) === conn) {
                      conn.resourceTemplates = tpls
                      this.rebuildToolNameMap()
                    }
                  })
                  this.rebuildToolNameMap()
                  this.emit('refreshed', config.id)
                }
              },
              prompts: {
                onChanged: (err, updatedPrompts) => {
                  if (err) {
                    log.warn(`prompts/list_changed refresh failed for ${config.name}:`, err.message)
                    return
                  }
                  const conn = this.connections.get(config.id)
                  if (!conn || !updatedPrompts) return
                  conn.prompts = updatedPrompts.map(prompt => ({
                    serverId: conn.config.id,
                    serverName: conn.config.name,
                    name: prompt.name,
                    description: prompt.description,
                    arguments: prompt.arguments
                  }))
                  this.rebuildToolNameMap()
                  this.emit('refreshed', config.id)
                }
              }
            }
          }
        )

        // 响应 Server 的 roots/list 请求
        c.setRequestHandler(ListRootsRequestSchema, async () => {
          if (!this.rootsProvider) return { roots: [] }
          try {
            const roots = await this.rootsProvider()
            return { roots: Array.isArray(roots) ? roots : [] }
          } catch (err) {
            log.warn(`rootsProvider failed for ${config.name}:`, err instanceof Error ? err.message : err)
            return { roots: [] }
          }
        })

        // 响应 Server 的 elicitation/create 请求（应用授权 / 表单询问 / URL 登录）
        c.setRequestHandler(ElicitRequestSchema, async (req, extra) => {
          return this.handleElicitationRequest(
            config.id,
            config.name,
            (req.params ?? {}) as Record<string, unknown>,
            extra?.signal
          )
        })

        return c
      }

      let client = createClient()

      // 连接到服务器（若触发 OAuth 浏览器授权，等回调后 finishAuth 再重连一次）
      try {
        await client.connect(transport)
      } catch (connectErr) {
        if (
          interactiveAuth &&
          connectErr instanceof UnauthorizedError &&
          authProvider?.hasPendingAuthorization() &&
          (transport instanceof StreamableHTTPClientTransport || transport instanceof SSEClientTransport)
        ) {
          log.info(`Waiting for OAuth callback for ${config.name}...`)
          const authCode = await authProvider.waitForAuthorizationCode()
          await transport.finishAuth(authCode)
          try { await transport.close() } catch { /* ignore */ }
          // 用新拿到的 OAuth token 重新建 transport 与 client 完成握手
          transport = createTransport()
          client = createClient()
          await client.connect(transport)
        } else {
          throw connectErr
        }
      } finally {
        // 握手结束即释放临时 loopback 回调端口（authProvider 实例仍保留用于 refresh_token）
        authProvider?.close()
      }

      // 获取服务器能力
      const tools = await this.fetchTools(client, config)
      const resources = await this.fetchResources(client, config)
      const resourceTemplates = await this.fetchResourceTemplates(client, config)
      const prompts = await this.fetchPrompts(client, config)

      // 保存连接
      const connection: McpConnection = {
        config,
        client,
        transport,
        tools,
        resources,
        resourceTemplates,
        prompts
      }
      this.connections.set(config.id, connection)
      this.lastErrors.delete(config.id)
      this.rebuildToolNameMap()

      // 监听意外断开（子进程崩溃、远端连接中断等）
      client.onclose = () => {
        if (this.intentionalDisconnects.has(config.id)) return
        // 仅当连接表中仍是本次建立的 client 时才处理（避免重连竞态）
        if (this.connections.get(config.id)?.client !== client) return
        log.warn(`MCP server ${config.name} (${config.id}) disconnected unexpectedly`)
        this.handleDisconnect(config.id, '连接已意外断开')
      }

      log.info(`Connected to ${config.name}: ${tools.length} tools, ${resources.length} resources, ${prompts.length} prompts`)
      
      this.emit('connected', config.id)
    } catch (error) {
      authProvider?.close()
      if (transport) {
        try { await transport.close() } catch { /* 连接失败时尽力关掉已拉起的 transport */ }
      }
      const classified = classifyMcpConnectError(error)
      // 底层报错可能把整条地址（含密钥）原样写进文字：日志和界面上都只留简称
      const message = scrubMcpEndpoint(classified.message, config.url)
      this.lastErrors.set(config.id, {
        name: config.name,
        error: message,
        errorKind: classified.kind
      })
      this.emit('error', { serverId: config.id, error: message })
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      log.error(`Failed to connect to ${config.name}: ${scrubMcpEndpoint(detail, config.url)}`)
      const wrapped = new Error(`连接 MCP 连接器 ${config.name} 失败: ${message}`)
      ;(wrapped as Error & { cause?: unknown }).cause = error
      throw wrapped
    }
  }

  /**
   * 断开 MCP 服务器连接
   */
  async disconnect(serverId: string): Promise<void> {
    const connection = this.connections.get(serverId)
    if (!connection) return

    log.info(`Disconnecting from server: ${connection.config.name}`)
    this.intentionalDisconnects.add(serverId)
    try {
      await connection.client.close()
    } catch (error) {
      log.error(`Error closing client:`, error)
    } finally {
      this.intentionalDisconnects.delete(serverId)
    }

    // 终止子进程
    if (connection.process) {
      connection.process.kill()
    }

    this.connections.delete(serverId)
    this.lastErrors.delete(serverId)
    this.rebuildToolNameMap()
    this.emit('disconnected', serverId)
  }

  /**
   * 断开所有连接
   */
  async disconnectAll(): Promise<void> {
    const serverIds = Array.from(this.connections.keys())
    for (const serverId of serverIds) {
      await this.disconnect(serverId)
    }
  }

  /**
   * 处理意外断开
   */
  private handleDisconnect(serverId: string, error?: string): void {
    const connection = this.connections.get(serverId)
    if (connection) {
      this.connections.delete(serverId)
      this.rebuildToolNameMap()
      if (error) {
        const errorKind = connection.config.transport !== 'stdio' ? 'network' : undefined
        this.lastErrors.set(serverId, { name: connection.config.name, error, errorKind })
      }
      this.emit('disconnected', serverId)
      this.emit('error', { serverId, error })
    }
  }

  private mapRawTools(rawTools: readonly unknown[], config: McpServerConfig): McpTool[] {
    return rawTools.map(tool => {
      const raw = tool as { title?: string; description?: string; name: string; inputSchema: unknown }
      return {
        serverId: config.id,
        serverName: config.name,
        name: raw.name,
        title: typeof raw.title === 'string' ? raw.title : undefined,
        description: raw.description || '',
        inputSchema: raw.inputSchema as McpTool['inputSchema']
      }
    })
  }

  /**
   * 获取工具列表（支持 nextCursor 分页）
   */
  private async fetchTools(client: Client, config: McpServerConfig): Promise<McpTool[]> {
    try {
      const all: McpTool[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_MCP_PAGINATION_PAGES; page++) {
        const result = await client.listTools(cursor ? { cursor } : undefined)
        all.push(...this.mapRawTools(result.tools || [], config))
        if (!result.nextCursor || result.nextCursor === cursor) break
        cursor = result.nextCursor
      }
      return all
    } catch (error) {
      log.error(`Failed to fetch tools from ${config.name}:`, error)
      return []
    }
  }

  /**
   * 获取资源列表（支持 nextCursor 分页）
   */
  private async fetchResources(client: Client, config: McpServerConfig): Promise<McpResource[]> {
    try {
      const all: McpResource[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_MCP_PAGINATION_PAGES; page++) {
        const result = await client.listResources(cursor ? { cursor } : undefined)
        for (const resource of result.resources || []) {
          all.push({
            serverId: config.id,
            serverName: config.name,
            uri: resource.uri,
            name: resource.name,
            description: resource.description,
            mimeType: resource.mimeType
          })
        }
        if (!result.nextCursor || result.nextCursor === cursor) break
        cursor = result.nextCursor
      }
      return all
    } catch (error: unknown) {
      // MCP error -32601 表示服务器不支持此方法，静默处理
      if (error && typeof error === 'object' && 'code' in error && error.code === -32601) {
        log.info(`${config.name} 不支持 resources/list 方法`)
      } else {
        log.warn(`从 ${config.name} 获取资源列表失败:`, error instanceof Error ? error.message : error)
      }
      return []
    }
  }

  /**
   * 获取动态资源模板列表（支持 nextCursor 分页）
   */
  private async fetchResourceTemplates(
    client: Client,
    config: McpServerConfig
  ): Promise<McpResourceTemplate[]> {
    try {
      const all: McpResourceTemplate[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_MCP_PAGINATION_PAGES; page++) {
        const result = await client.listResourceTemplates(cursor ? { cursor } : undefined)
        for (const tpl of result.resourceTemplates || []) {
          all.push({
            serverId: config.id,
            serverName: config.name,
            uriTemplate: tpl.uriTemplate,
            name: tpl.name,
            description: tpl.description,
            mimeType: tpl.mimeType
          })
        }
        if (!result.nextCursor || result.nextCursor === cursor) break
        cursor = result.nextCursor
      }
      return all
    } catch (error: unknown) {
      if (error && typeof error === 'object' && 'code' in error && error.code === -32601) {
        log.info(`${config.name} 不支持 resources/templates/list 方法`)
      } else {
        log.warn(`从 ${config.name} 获取资源模板列表失败:`, error instanceof Error ? error.message : error)
      }
      return []
    }
  }

  /**
   * 获取提示模板列表（支持 nextCursor 分页）
   */
  private async fetchPrompts(client: Client, config: McpServerConfig): Promise<McpPrompt[]> {
    try {
      const all: McpPrompt[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_MCP_PAGINATION_PAGES; page++) {
        const result = await client.listPrompts(cursor ? { cursor } : undefined)
        for (const prompt of result.prompts || []) {
          all.push({
            serverId: config.id,
            serverName: config.name,
            name: prompt.name,
            description: prompt.description,
            arguments: prompt.arguments
          })
        }
        if (!result.nextCursor || result.nextCursor === cursor) break
        cursor = result.nextCursor
      }
      return all
    } catch (error: unknown) {
      // MCP error -32601 表示服务器不支持此方法，静默处理
      if (error && typeof error === 'object' && 'code' in error && error.code === -32601) {
        log.info(`${config.name} 不支持 prompts/list 方法`)
      } else {
        log.warn(`从 ${config.name} 获取提示模板失败:`, error instanceof Error ? error.message : error)
      }
      return []
    }
  }

  /**
   * 已连接 + 最近连接失败的健康状态（失败项 connected=false 且带 error）。
   */
  getServerStatuses(): McpServerStatus[] {
    const live = Array.from(this.connections.values()).map(conn => ({
      id: conn.config.id,
      name: conn.config.name,
      connected: true,
      toolCount: conn.tools.length,
      resourceCount: conn.resources.length,
      promptCount: conn.prompts.length
    }))
    const failed: McpServerStatus[] = []
    for (const [id, rec] of this.lastErrors) {
      if (this.connections.has(id)) continue
      failed.push({
        id,
        name: rec.name,
        connected: false,
        error: rec.error,
        errorKind: rec.errorKind,
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0
      })
    }
    return [...live, ...failed]
  }

  /**
   * 获取所有可用工具（聚合所有服务器）
   */
  getAllTools(): McpTool[] {
    const tools: McpTool[] = []
    for (const connection of this.connections.values()) {
      tools.push(...connection.tools)
    }
    return tools
  }

  /** 已连接 MCP 工具总数 */
  getConnectedToolCount(): number {
    return this.getAllTools().length
  }

  /** 有已连接 MCP → 渐进披露（不把全量 schema 注入上下文；经 skill load mcp:…） */
  shouldDeferTools(): boolean {
    return this.connections.size > 0
  }

  /**
   * server 目录（defer 时注入 system prompt / skill 纠错）。
   * 优先 whenToUse；否则 name + 工具名清单（title 优先）。行首 skill_id = mcp:<id>。
   */
  getServerCatalogText(): string {
    const connections = Array.from(this.connections.values())
    if (connections.length === 0) return '（当前无已连接 MCP 连接器）'
    return connections
      .map(conn => {
        const { id, name, whenToUse } = conn.config
        const skillId = toMcpSkillId(id)
        const when = typeof whenToUse === 'string' ? whenToUse.trim() : ''
        if (when) {
          return `- ${skillId}（${name}）：${when}`
        }
        const toolNames = conn.tools.map(t => t.title || t.name)
        if (toolNames.length === 0) {
          return `- ${skillId}（${name}）：（无工具）`
        }
        return `- ${skillId}（${name}）：${toolNames.join('、')}`
      })
      .join('\n')
  }

  /**
   * 供协调者角色（如联络）只读感知后台任务 MCP 能力的三态摘要：
   * - 已禁用（configuredServers 中 enabled === false）的不列入；
   * - 已连通的返回 name / whenToUse / toolCount；
   * - 已启用但未连通的（连接失败在 lastErrors，或已启用但尚未建立连接）单独列出并附原因。
   */
  getDelegatedCatalogItems(configuredServers?: McpServerConfig[]): {
    connected: Array<{ id: string; name: string; whenToUse?: string; toolCount: number }>
    disconnected: Array<{ id: string; name: string; error?: string }>
  } {
    const disabledIds = new Set<string>()
    const configuredById = new Map<string, McpServerConfig>()
    if (configuredServers) {
      for (const cfg of configuredServers) {
        configuredById.set(cfg.id, cfg)
        if (cfg.enabled === false) disabledIds.add(cfg.id)
      }
    }

    const connected: Array<{ id: string; name: string; whenToUse?: string; toolCount: number }> = []
    const disconnected: Array<{ id: string; name: string; error?: string }> = []
    const seenIds = new Set<string>()

    for (const status of this.getServerStatuses()) {
      if (disabledIds.has(status.id)) continue
      seenIds.add(status.id)
      if (status.connected) {
        const conn = this.connections.get(status.id)
        const when = (conn?.config.whenToUse ?? configuredById.get(status.id)?.whenToUse)?.trim() || undefined
        connected.push({
          id: status.id,
          name: status.name,
          whenToUse: when,
          toolCount: status.toolCount,
        })
      } else {
        disconnected.push({
          id: status.id,
          name: status.name,
          error: status.error,
        })
      }
    }

    if (configuredServers) {
      for (const cfg of configuredServers) {
        if (cfg.enabled === false || seenIds.has(cfg.id)) continue
        disconnected.push({
          id: cfg.id,
          name: cfg.name,
        })
      }
    }

    return { connected, disconnected }
  }

  /**
   * 用 id、`mcp:id` 或显示名解析已连接 server（精确匹配 id / name，忽略大小写）。
   */
  resolveServerRef(ref: string): { serverId: string; name: string; toolCount: number } | null {
    let key = ref.trim()
    if (!key) return null
    const fromSkill = parseMcpSkillId(key)
    if (fromSkill) key = fromSkill
    const statuses = this.getServerStatuses().filter(s => s.connected)
    const byId = statuses.find(s => s.id === key)
    if (byId) {
      return { serverId: byId.id, name: byId.name, toolCount: byId.toolCount }
    }
    const lower = key.toLowerCase()
    const byName = statuses.find(s => s.name.toLowerCase() === lower)
    if (byName) {
      return { serverId: byName.id, name: byName.name, toolCount: byName.toolCount }
    }
    return null
  }

  /**
   * 从已保存的配置里解析连接器（不要求已连接）。
   * 匹配规则与 resolveServerRef 相同：id、`mcp:id`、显示名（忽略大小写）。
   */
  findConfiguredServer(ref: string, configs: McpServerConfig[]): McpServerConfig | null {
    let key = ref.trim()
    if (!key) return null
    const fromSkill = parseMcpSkillId(key)
    if (fromSkill) key = fromSkill
    const byId = configs.find(s => s.id === key)
    if (byId) return byId
    const lower = key.toLowerCase()
    return configs.find(s => s.name.toLowerCase() === lower) ?? null
  }

  /**
   * 已连接则直接返回；否则按配置连接。
   * 同一 id 的并发 ensureConnected 共用一次 connect，避免 stdio 双开再互杀。
   */
  async ensureConnected(
    config: McpServerConfig,
    options?: { interactiveAuth?: boolean }
  ): Promise<void> {
    if (this.isConnected(config.id)) return
    let inflight = this.connecting.get(config.id)
    if (!inflight) {
      inflight = (options ? this.connect(config, options) : this.connect(config)).finally(() => {
        this.connecting.delete(config.id)
      })
      this.connecting.set(config.id, inflight)
    }
    await inflight
  }

  /** 公开：生成 LLM 可见的完整工具名 */
  getFullToolName(tool: Pick<McpTool, 'serverId' | 'name'>): string {
    return this.generateToolName(tool.serverId, tool.name)
  }

  /**
   * 为暴露了 resources / resourceTemplates / prompts 的服务器按需合成元工具（无资源/提示时不注入，零上下文浪费）
   */
  private getSyntheticToolsForConnection(conn: McpConnection): McpTool[] {
    const out: McpTool[] = []
    const templates = conn.resourceTemplates ?? []
    if (conn.resources.length > 0 || templates.length > 0) {
      const sections: string[] = []
      if (conn.resources.length > 0) {
        const listing = conn.resources
          .slice(0, 20)
          .map(r => `- ${r.uri}${r.name ? ` (${r.name})` : ''}${r.description ? `：${r.description}` : ''}`)
          .join('\n')
        const more = conn.resources.length > 20 ? `\n（共 ${conn.resources.length} 项资源）` : ''
        sections.push(`可用资源：\n${listing}${more}`)
      }
      if (templates.length > 0) {
        const tplListing = templates
          .slice(0, 20)
          .map(t => `- ${t.uriTemplate}${t.name ? ` (${t.name})` : ''}${t.description ? `：${t.description}` : ''}`)
          .join('\n')
        const more = templates.length > 20 ? `\n（共 ${templates.length} 个资源模板）` : ''
        sections.push(`动态资源模板（按模板填充参数构造 URI）：\n${tplListing}${more}`)
      }
      out.push({
        serverId: conn.config.id,
        serverName: conn.config.name,
        name: MCP_SYNTHETIC_READ_RESOURCE,
        title: `读取 ${conn.config.name} 资源`,
        description: `读取该 MCP 连接器提供的资源内容（文本或图片）。\n${sections.join('\n')}`,
        inputSchema: {
          type: 'object',
          properties: {
            uri: {
              type: 'string',
              description: '要读取的资源 URI（从可用资源列表或按动态资源模板构造）'
            }
          },
          required: ['uri']
        }
      })
    }
    if (conn.prompts.length > 0) {
      const listing = conn.prompts
        .slice(0, 20)
        .map(p => {
          const argNames = p.arguments?.map(a => (a.required ? `${a.name}*` : a.name)).join(', ')
          return `- ${p.name}${argNames ? `(${argNames})` : ''}${p.description ? `：${p.description}` : ''}`
        })
        .join('\n')
      const more = conn.prompts.length > 20 ? `\n（共 ${conn.prompts.length} 个提示模板）` : ''
      out.push({
        serverId: conn.config.id,
        serverName: conn.config.name,
        name: MCP_SYNTHETIC_GET_PROMPT,
        title: `获取 ${conn.config.name} 提示模板`,
        description: `展开该 MCP 连接器提供的提示模板。可用模板：\n${listing}${more}`,
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: '提示模板名称'
            },
            arguments: {
              type: 'object',
              description: '模板参数键值对（字符串）'
            }
          },
          required: ['name']
        }
      })
    }
    return out
  }

  /** 获取所有暴露给模型的工具（含按需合成的 resources/prompts 元工具） */
  private getAllExposedTools(): McpTool[] {
    const tools: McpTool[] = []
    for (const connection of this.connections.values()) {
      tools.push(...connection.tools)
      tools.push(...this.getSyntheticToolsForConnection(connection))
    }
    return tools
  }

  /**
   * 重建全量名称映射。defer 模式下未注入上下文的工具仍须可 parse/call。
   */
  rebuildToolNameMap(): void {
    this.toolNameMap.clear()
    for (const tool of this.getAllExposedTools()) {
      const generatedName = this.getFullToolName(tool)
      this.toolNameMap.set(generatedName, {
        serverId: tool.serverId,
        toolName: tool.name
      })
    }
  }

  private toolToDefinition(tool: McpTool): ToolDefinitionWithMeta {
    const generatedName = this.getFullToolName(tool)
    const displayLabel = resolveMcpToolDisplayLabel(tool)

    return {
      type: 'function' as const,
      function: {
        name: generatedName,
        description: `[MCP: ${tool.serverName}] ${tool.description}`,
        parameters: sanitizeMcpInputSchema(tool.inputSchema)
      },
      _meta: {
        streamDisplay: {
          customRender: () => formatMcpToolCallContent(displayLabel)
        }
      }
    }
  }

  /**
   * 获取所有可用资源（聚合所有服务器）
   */
  getAllResources(): McpResource[] {
    const resources: McpResource[] = []
    for (const connection of this.connections.values()) {
      resources.push(...connection.resources)
    }
    return resources
  }

  /**
   * 获取所有可用提示模板（聚合所有服务器）
   */
  getAllPrompts(): McpPrompt[] {
    const prompts: McpPrompt[] = []
    for (const connection of this.connections.values()) {
      prompts.push(...connection.prompts)
    }
    return prompts
  }

  /**
   * 生成符合长度限制的工具名称（OpenAI 限制 64 字符）
   * 工具名称只能包含字母、数字、下划线和连字符
   */
  private generateToolName(serverId: string, toolName: string): string {
    const MAX_LENGTH = 64
    const prefix = 'mcp_'
    const separator = '_'
    
    // 清理 serverId 和 toolName，只保留合法字符（字母、数字、下划线、连字符）
    const cleanServerId = serverId.replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 12)
    const cleanToolName = toolName.replace(/[^a-zA-Z0-9_-]/g, '')
    
    // 计算可用长度
    const availableForToolName = MAX_LENGTH - prefix.length - cleanServerId.length - separator.length
    const truncatedToolName = cleanToolName.substring(0, availableForToolName)
    
    const result = `${prefix}${cleanServerId}${separator}${truncatedToolName}`
    
    // 最终安全检查
    if (result.length > MAX_LENGTH) {
      log.warn(`工具名称截断: ${result.length} -> ${MAX_LENGTH}`)
      return result.substring(0, MAX_LENGTH)
    }
    
    return result
  }

  /**
   * 将 MCP 工具转换为 AI 工具定义格式（全量）
   */
  getToolDefinitions(): ToolDefinition[] {
    this.rebuildToolNameMap()
    return this.getAllExposedTools().map(tool => this.toolToDefinition(tool))
  }

  /**
   * 按已 load 的 serverId 列表取该服全部工具 schema（defer sticky）。
   */
  getToolDefinitionsByServerIds(serverIds: string[]): ToolDefinition[] {
    this.rebuildToolNameMap()
    if (serverIds.length === 0) return []
    const wanted = new Set(serverIds)
    const result: ToolDefinition[] = []
    for (const tool of this.getAllExposedTools()) {
      if (wanted.has(tool.serverId)) {
        result.push(this.toolToDefinition(tool))
      }
    }
    return result
  }

  /**
   * 按完整工具名取 schema。
   */
  getToolDefinitionsByNames(names: string[]): ToolDefinition[] {
    this.rebuildToolNameMap()
    if (names.length === 0) return []

    const byName = new Map<string, McpTool>()
    for (const tool of this.getAllExposedTools()) {
      byName.set(this.getFullToolName(tool), tool)
    }

    const result: ToolDefinition[] = []
    for (const name of new Set(names)) {
      const tool = byName.get(name)
      if (tool) result.push(this.toolToDefinition(tool))
    }
    return result
  }

  /**
   * 调用 MCP 工具（支持多模态图片透传、isError 识别、超时配置、AbortSignal 取消、进度通知、Elicitation 与合成资源/提示工具）
   */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: McpToolCallOptions
  ): Promise<McpToolCallResult> {
    const connection = this.connections.get(serverId)
    if (!connection) {
      return { success: false, error: `服务器 ${serverId} 未连接` }
    }

    if (options?.signal?.aborted) {
      return { success: false, error: '工具调用已取消' }
    }

    // 合成元工具：读取资源
    if (toolName === MCP_SYNTHETIC_READ_RESOURCE) {
      const uri = typeof args.uri === 'string' ? args.uri : ''
      if (!uri) return { success: false, error: '缺少必填参数 uri' }
      const res = await this.readResource(serverId, uri)
      if (!res.success) return { success: false, error: res.error }
      const images = res.images && res.images.length > 0 ? res.images : undefined
      if (images) {
        return {
          success: true,
          content: res.textSummary || `[图片资源: ${uri}]`,
          images
        }
      }
      return { success: true, content: res.textSummary ?? res.content ?? '' }
    }

    // 合成元工具：展开提示模板
    if (toolName === MCP_SYNTHETIC_GET_PROMPT) {
      const promptName = typeof args.name === 'string' ? args.name : ''
      if (!promptName) return { success: false, error: '缺少必填参数 name' }
      const rawArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
        ? Object.fromEntries(
            Object.entries(args.arguments as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')])
          )
        : undefined
      const res = await this.getPrompt(serverId, promptName, rawArgs)
      if (!res.success) return { success: false, error: res.error }
      const text = (res.messages || [])
        .map(m => `[${m.role}]\n${m.content}`)
        .join('\n\n')
      return {
        success: true,
        content: text,
        ...(res.images && res.images.length > 0 ? { images: res.images } : {})
      }
    }

    const rawTimeout = options?.timeoutMs ?? connection.config.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS
    const effectiveTimeout = Math.max(
      1000,
      Math.min(MAX_MCP_TOOL_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_MCP_TOOL_TIMEOUT_MS)
    )

    // 登记本次调用专属的 Elicitation 处理器（如有）
    if (options?.elicitationHandler) {
      const stack = this.activeElicitationHandlers.get(serverId) ?? []
      stack.push(options.elicitationHandler)
      this.activeElicitationHandlers.set(serverId, stack)
    }

    const invokeOnce = () =>
      connection.client.callTool(
        {
          name: toolName,
          arguments: args
        },
        undefined,
        {
          signal: options?.signal,
          timeout: effectiveTimeout,
          resetTimeoutOnProgress: true,
          ...(options?.onProgress
            ? {
                onprogress: (p: { progress: number; total?: number; message?: string }) => {
                  options.onProgress?.({
                    progress: p.progress,
                    total: p.total,
                    message: p.message
                  })
                }
              }
            : {})
        }
      )

    try {
      log.info(`Calling tool ${toolName} on ${connection.config.name} (timeout=${effectiveTimeout}ms)`)
      let result: Awaited<ReturnType<typeof invokeOnce>>
      try {
        result = await invokeOnce()
      } catch (firstErr) {
        // MCP 2025-11-25 错误路径 URL Elicitation（-32042）：弹窗完成授权后重试一次
        const urlElicitations = this.extractUrlElicitationsFromError(firstErr)
        if (!urlElicitations || urlElicitations.length === 0) {
          throw firstErr
        }
        log.info(`Tool ${toolName} on ${connection.config.name} requested URL elicitation via -32042 (${urlElicitations.length} item(s))`)
        for (const elicit of urlElicitations) {
          const outcome = await this.handleElicitationRequest(
            serverId,
            connection.config.name,
            elicit,
            options?.signal
          )
          if (outcome.action !== 'accept') {
            return {
              success: false,
              error: outcome.action === 'cancel' ? '用户取消了外部授权' : '用户拒绝了外部授权'
            }
          }
        }
        result = await invokeOnce()
      }

      const parsed = parseMcpToolCallResult(result)
      if (parsed.isError) {
        return {
          success: false,
          content: parsed.content,
          ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
          error: parsed.content || 'MCP 工具返回执行错误'
        }
      }

      return {
        success: true,
        content: parsed.content,
        ...(parsed.images.length > 0 ? { images: parsed.images } : {})
      }
    } catch (error) {
      if (options?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        log.info(`Tool call ${toolName} on ${connection.config.name} aborted`)
        return { success: false, error: '工具调用已取消' }
      }
      const errorMsg = error instanceof Error ? error.message : '工具调用失败'
      log.error(`Tool call failed:`, error)
      return { success: false, error: errorMsg }
    } finally {
      if (options?.elicitationHandler) {
        const stack = this.activeElicitationHandlers.get(serverId)
        if (stack) {
          const idx = stack.lastIndexOf(options.elicitationHandler)
          if (idx >= 0) stack.splice(idx, 1)
          if (stack.length === 0) this.activeElicitationHandlers.delete(serverId)
        }
      }
    }
  }

  /**
   * 从 MCP 错误对象提取 -32042 (UrlElicitationRequiredError) 携带的 URL Elicitation 列表
   */
  private extractUrlElicitationsFromError(error: unknown): Array<Record<string, unknown>> | null {
    if (!error || typeof error !== 'object') return null
    const err = error as { code?: unknown; data?: unknown }
    if (err.code !== ErrorCode.UrlElicitationRequired) return null
    const data = err.data
    if (!data || typeof data !== 'object') return null
    const list = (data as { elicitations?: unknown }).elicitations
    if (!Array.isArray(list) || list.length === 0) return null
    const out: Array<Record<string, unknown>> = []
    for (const item of list) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        if (rec.mode === 'url' && typeof rec.url === 'string') {
          out.push(rec)
        }
      }
    }
    return out.length > 0 ? out : null
  }

  /**
   * 读取 MCP 资源（支持多内容块、图片提取与非图片二进制摘要）
   */
  async readResource(serverId: string, uri: string): Promise<{
    success: boolean
    content?: string
    textSummary?: string
    images?: string[]
    mimeType?: string
    error?: string
  }> {
    const connection = this.connections.get(serverId)
    if (!connection) {
      return { success: false, error: `服务器 ${serverId} 未连接` }
    }

    try {
      log.info(`Reading resource ${uri} from ${connection.config.name}`)
      const result = await connection.client.readResource({ uri })

      let content = ''
      let mimeType: string | undefined
      const textParts: string[] = []
      const images: string[] = []

      if (result.contents && result.contents.length > 0) {
        const firstContent = result.contents[0]
        mimeType = firstContent.mimeType
        if ('text' in firstContent && typeof firstContent.text === 'string') {
          content = firstContent.text
        } else if ('blob' in firstContent && typeof firstContent.blob === 'string') {
          content = firstContent.blob
        }

        for (const item of result.contents) {
          const itemUri = ('uri' in item && typeof item.uri === 'string' && item.uri) || uri
          const itemMime = item.mimeType || ''
          if ('text' in item && typeof item.text === 'string') {
            textParts.push(item.text)
          } else if ('blob' in item && typeof item.blob === 'string') {
            if (itemMime.startsWith('image/')) {
              const dataUrl = item.blob.startsWith('data:image/')
                ? item.blob
                : `data:${itemMime};base64,${item.blob}`
              images.push(dataUrl)
            } else {
              const approxBytes = Math.floor((item.blob.replace(/=+$/, '').length * 3) / 4)
              textParts.push(
                `[二进制资源: ${itemUri}${itemMime ? ` (${itemMime})` : ''}, 约 ${approxBytes} 字节]`
              )
            }
          }
        }
      }

      const textSummary = textParts.join('\n')
      return {
        success: true,
        content,
        textSummary,
        ...(images.length > 0 ? { images } : {}),
        mimeType
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '资源读取失败'
      log.error(`Resource read failed:`, error)
      return { success: false, error: errorMsg }
    }
  }

  /**
   * 获取 MCP 提示模板（支持 text / resource / image / audio 多模态内容块）
   */
  async getPrompt(serverId: string, promptName: string, args?: Record<string, string>): Promise<{
    success: boolean
    messages?: Array<{ role: string; content: string }>
    images?: string[]
    error?: string
  }> {
    const connection = this.connections.get(serverId)
    if (!connection) {
      return { success: false, error: `服务器 ${serverId} 未连接` }
    }

    try {
      log.info(`Getting prompt ${promptName} from ${connection.config.name}`)
      const result = await connection.client.getPrompt({
        name: promptName,
        arguments: args
      })

      const images: string[] = []
      const messages = result.messages?.map(msg => {
        const c = msg.content as unknown
        if (typeof c === 'string') {
          return { role: msg.role, content: c }
        }
        if (c && typeof c === 'object') {
          const block = c as Record<string, unknown>
          if (block.type === 'text' && typeof block.text === 'string') {
            return { role: msg.role, content: block.text }
          }
          if (block.type === 'image' && typeof block.data === 'string') {
            const mime = typeof block.mimeType === 'string' && block.mimeType.startsWith('image/')
              ? block.mimeType
              : 'image/png'
            const dataUrl = block.data.startsWith('data:image/')
              ? block.data
              : `data:${mime};base64,${block.data}`
            images.push(dataUrl)
            return { role: msg.role, content: `[图片 (${mime})]` }
          }
          if (block.type === 'audio') {
            const mime = typeof block.mimeType === 'string' ? block.mimeType : 'audio'
            return { role: msg.role, content: `[音频内容 (${mime})]` }
          }
          if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
            const r = block.resource as Record<string, unknown>
            const rUri = typeof r.uri === 'string' ? r.uri : ''
            const rMime = typeof r.mimeType === 'string' ? r.mimeType : ''
            if (typeof r.text === 'string') {
              return {
                role: msg.role,
                content: rUri ? `[资源: ${rUri}]\n${r.text}` : r.text
              }
            }
            if (typeof r.blob === 'string') {
              if (rMime.startsWith('image/')) {
                const dataUrl = r.blob.startsWith('data:image/')
                  ? r.blob
                  : `data:${rMime};base64,${r.blob}`
                images.push(dataUrl)
                return { role: msg.role, content: `[图片资源: ${rUri || 'embedded'}]` }
              }
              const approxBytes = Math.floor((r.blob.replace(/=+$/, '').length * 3) / 4)
              return {
                role: msg.role,
                content: `[二进制资源: ${rUri || 'unknown'}${rMime ? ` (${rMime})` : ''}, 约 ${approxBytes} 字节]`
              }
            }
          }
        }
        return { role: msg.role, content: '' }
      })

      return {
        success: true,
        messages,
        ...(images.length > 0 ? { images } : {})
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '获取提示模板失败'
      log.error(`Get prompt failed:`, error)
      return { success: false, error: errorMsg }
    }
  }

  /**
   * 测试服务器连接（返回工具摘要供 whenToUse 草稿生成）
   */
  async testConnection(config: McpServerConfig): Promise<{
    success: boolean
    toolCount?: number
    resourceCount?: number
    promptCount?: number
    tools?: Array<{ name: string; title?: string; description: string }>
    error?: string
    errorKind?: McpConnectErrorKind
  }> {
    try {
      await this.connect(config)
      const connection = this.connections.get(config.id)
      
      if (connection) {
        const tools = connection.tools.map(t => ({
          name: t.name,
          title: t.title,
          description: (t.description || '').slice(0, 120)
        }))
        const result = {
          success: true as const,
          toolCount: connection.tools.length,
          resourceCount: connection.resources.length,
          promptCount: connection.prompts.length,
          tools
        }
        
        // 测试完成后断开
        await this.disconnect(config.id)
        
        return result
      }
      
      return { success: false, error: '连接建立但无法获取信息' }
    } catch (error) {
      const classified = classifyMcpConnectError(error)
      return {
        success: false,
        error: classified.message,
        errorKind: classified.kind
      }
    }
  }

  /** 已连接时同步配置字段（如 whenToUse），供目录即时生效 */
  patchConnectedConfig(config: McpServerConfig): void {
    const connection = this.connections.get(config.id)
    if (!connection) return
    connection.config = { ...connection.config, ...config }
  }

  /**
   * 刷新服务器的工具/资源/提示列表
   */
  async refreshServer(serverId: string): Promise<void> {
    const connection = this.connections.get(serverId)
    if (!connection) {
      throw new Error(`服务器 ${serverId} 未连接`)
    }

    connection.tools = await this.fetchTools(connection.client, connection.config)
    connection.resources = await this.fetchResources(connection.client, connection.config)
    connection.resourceTemplates = await this.fetchResourceTemplates(connection.client, connection.config)
    connection.prompts = await this.fetchPrompts(connection.client, connection.config)

    log.info(`Refreshed ${connection.config.name}: ${connection.tools.length} tools, ${connection.resources.length} resources, ${connection.prompts.length} prompts`)
    
    this.emit('refreshed', serverId)
  }

  /**
   * 检查服务器是否已连接
   */
  isConnected(serverId: string): boolean {
    return this.connections.has(serverId)
  }

  /**
   * 解析 MCP 工具的人类可读展示名（用于步骤卡片、确认框等）
   */
  getToolDisplayLabel(fullName: string): string | null {
    const parsed = this.parseToolCallName(fullName)
    if (!parsed) return null

    const tool = this.getAllExposedTools().find(
      t => t.serverId === parsed.serverId && t.name === parsed.toolName
    )
    if (tool) return resolveMcpToolDisplayLabel(tool)
    return resolveMcpToolDisplayLabel({ name: parsed.toolName })
  }

  /**
   * 解析 MCP 工具调用名称
   * 优先从映射表查找，支持截断后的名称
   */
  parseToolCallName(fullName: string): { serverId: string; toolName: string } | null {
    if (!fullName.startsWith('mcp_')) {
      return null
    }

    // 优先从映射表查找（支持截断后的名称）
    const mapped = this.toolNameMap.get(fullName)
    if (mapped) {
      return mapped
    }

    // 回退到原有的解析逻辑（兼容未截断的情况）
    const parts = fullName.substring(4).split('_')
    if (parts.length < 2) {
      return null
    }

    const serverId = parts[0]
    const toolName = parts.slice(1).join('_')

    return { serverId, toolName }
  }
}
