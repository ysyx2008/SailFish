/**
 * MCP OAuth 2.1 客户端凭据提供者（实现 @modelcontextprotocol/sdk 的 OAuthClientProvider）
 *
 * 特点：
 * - 凭据（tokens / 动态注册的 clientInformation）经 CredentialService AES-256-GCM 加密落盘；
 * - 需交互授权时按需起本机 127.0.0.1 随机空闲端口回调服务，校验 state 防 CSRF，唤起系统浏览器；
 * - 支持自动 refresh_token 续期与清除授权（invalidateCredentials）。
 */
import * as http from 'http'
import { randomBytes } from 'crypto'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { createLogger } from '../utils/logger'

const log = createLogger('MCP:OAuth')

const CALLBACK_PATH = '/oauth/callback'
const DEFAULT_AUTH_WAIT_TIMEOUT_MS = 3 * 60 * 1000 // 3 分钟

export interface McpOAuthSecretStore {
  getCredential(key: string): Promise<string | null>
  setCredential(key: string, secret: string): Promise<void>
  deleteCredential(key: string): Promise<boolean>
}

export interface McpOAuthProviderOptions {
  serverId: string
  serverName: string
  clientName?: string
  store: McpOAuthSecretStore
  openExternal: (url: string) => Promise<void>
  /** 是否允许拉起系统浏览器进行交互式授权（启动静默连接时传 false，默认 true） */
  interactive?: boolean
  /** 授权回调等待超时（毫秒，默认 3 分钟） */
  authTimeoutMs?: number
}

export function tokensCredentialKey(serverId: string): string {
  return `mcp-oauth-tokens:${serverId}`
}

export function clientCredentialKey(serverId: string): string {
  return `mcp-oauth-client:${serverId}`
}

const CALLBACK_SUCCESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>SailFish MCP 授权成功</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#111318;color:#e5e7eb}
.card{text-align:center;padding:32px 40px;border-radius:12px;background:#1b1f27;border:1px solid #2b313c}
h2{margin:0 0 8px;font-size:18px;color:#34d399}p{margin:0;font-size:14px;color:#9ca3af}</style></head>
<body><div class="card"><h2>授权成功</h2><p>可以关闭此页面并返回旗鱼（SailFish）。</p></div></body></html>`

const CALLBACK_ERROR_HTML = (reason: string) => `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>SailFish MCP 授权失败</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#111318;color:#e5e7eb}
.card{text-align:center;padding:32px 40px;border-radius:12px;background:#1b1f27;border:1px solid #2b313c}
h2{margin:0 0 8px;font-size:18px;color:#f87171}p{margin:0;font-size:14px;color:#9ca3af}</style></head>
<body><div class="card"><h2>授权未完成</h2><p>${reason.replace(/[<>&"]/g, '')}</p></div></body></html>`

export class McpOAuthProvider implements OAuthClientProvider {
  private readonly serverId: string
  private readonly serverName: string
  private readonly clientName: string
  private readonly store: McpOAuthSecretStore
  private readonly openExternal: (url: string) => Promise<void>
  private readonly interactive: boolean
  private readonly authTimeoutMs: number

  private callbackServer: http.Server | null = null
  private callbackPort: number | null = null
  private expectedState: string | null = null
  private savedCodeVerifier: string | null = null
  private pendingCodePromise: Promise<string> | null = null
  private resolveCode: ((code: string) => void) | null = null
  private rejectCode: ((err: Error) => void) | null = null
  private waitTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: McpOAuthProviderOptions) {
    this.serverId = options.serverId
    this.serverName = options.serverName
    this.clientName = options.clientName || 'SailFish'
    this.store = options.store
    this.openExternal = options.openExternal
    this.interactive = options.interactive ?? true
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_WAIT_TIMEOUT_MS
  }

  /**
   * 预分配本机 127.0.0.1 回调端口（必须在 connect/DCR 之前调用，确保 redirectUrl 固定）。
   */
  async prepareCallbackServer(): Promise<string> {
    if (this.callbackServer && this.callbackPort) {
      return this.redirectUrl
    }
    const server = http.createServer((req, res) => {
      this.handleCallbackHttp(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('无法分配本地 OAuth 回调端口')
    }
    this.callbackServer = server
    this.callbackPort = addr.port
    return this.redirectUrl
  }

  private handleCallbackHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${this.callbackPort}`)
    if (reqUrl.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    const error = reqUrl.searchParams.get('error')
    const errorDesc = reqUrl.searchParams.get('error_description')
    if (error) {
      const msg = errorDesc ? `${error}: ${errorDesc}` : error
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_ERROR_HTML(msg))
      this.settleCode(undefined, new Error(`OAuth 授权被拒绝: ${msg}`))
      return
    }

    const returnedState = reqUrl.searchParams.get('state')
    if (this.expectedState && returnedState !== this.expectedState) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_ERROR_HTML('state 校验失败'))
      this.settleCode(undefined, new Error('OAuth state 校验失败'))
      return
    }

    const code = reqUrl.searchParams.get('code')
    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_ERROR_HTML('缺少授权码'))
      this.settleCode(undefined, new Error('OAuth 回调缺少授权码'))
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(CALLBACK_SUCCESS_HTML)
    this.settleCode(code)
  }

  private settleCode(code?: string, err?: Error): void {
    if (this.waitTimer) {
      clearTimeout(this.waitTimer)
      this.waitTimer = null
    }
    const resolve = this.resolveCode
    const reject = this.rejectCode
    this.resolveCode = null
    this.rejectCode = null
    if (err) {
      reject?.(err)
    } else if (code) {
      resolve?.(code)
    }
  }

  get redirectUrl(): string {
    const port = this.callbackPort ?? 0
    return `http://127.0.0.1:${port}${CALLBACK_PATH}`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.clientName,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    }
  }

  state(): string {
    const token = randomBytes(24).toString('base64url')
    this.expectedState = token
    return token
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const raw = await this.store.getCredential(clientCredentialKey(this.serverId))
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as OAuthClientInformationMixed
    } catch {
      return undefined
    }
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.store.setCredential(clientCredentialKey(this.serverId), JSON.stringify(clientInformation))
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const raw = await this.store.getCredential(tokensCredentialKey(this.serverId))
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as OAuthTokens
    } catch {
      return undefined
    }
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.store.setCredential(tokensCredentialKey(this.serverId), JSON.stringify(tokens))
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.savedCodeVerifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this.savedCodeVerifier) {
      throw new Error('缺少 OAuth PKCE code_verifier')
    }
    return this.savedCodeVerifier
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.interactive) {
      throw new UnauthorizedError('需要手动点击连接以完成浏览器 OAuth 授权')
    }
    if (authorizationUrl.protocol !== 'https:' && authorizationUrl.protocol !== 'http:') {
      throw new Error(`拒绝打开非 HTTP(S) 的 OAuth 授权地址: ${authorizationUrl.protocol}`)
    }
    if (!this.callbackServer) {
      await this.prepareCallbackServer()
    }
    this.pendingCodePromise = new Promise<string>((resolve, reject) => {
      this.resolveCode = resolve
      this.rejectCode = reject
      this.waitTimer = setTimeout(() => {
        this.settleCode(undefined, new Error(`等待 ${this.serverName} OAuth 授权超时`))
      }, this.authTimeoutMs)
    })

    log.info(`Opening browser for MCP OAuth authorization (${this.serverName})`)
    try {
      await this.openExternal(authorizationUrl.toString())
    } catch (err) {
      if (this.waitTimer) {
        clearTimeout(this.waitTimer)
        this.waitTimer = null
      }
      this.pendingCodePromise = null
      this.resolveCode = null
      this.rejectCode = null
      throw err
    }
  }

  hasPendingAuthorization(): boolean {
    return this.pendingCodePromise !== null
  }

  async waitForAuthorizationCode(): Promise<string> {
    if (!this.pendingCodePromise) {
      throw new Error('没有进行中的 OAuth 授权流程')
    }
    try {
      return await this.pendingCodePromise
    } finally {
      this.pendingCodePromise = null
    }
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'
  ): Promise<void> {
    if (scope === 'all' || scope === 'tokens') {
      await this.store.deleteCredential(tokensCredentialKey(this.serverId))
    }
    if (scope === 'all' || scope === 'client') {
      await this.store.deleteCredential(clientCredentialKey(this.serverId))
    }
    if (scope === 'all' || scope === 'verifier') {
      this.savedCodeVerifier = null
    }
  }

  /** 关闭临时 loopback 回调服务，释放端口 */
  close(): void {
    if (this.waitTimer) {
      clearTimeout(this.waitTimer)
      this.waitTimer = null
    }
    if (this.rejectCode) {
      this.rejectCode(new Error('OAuth 授权已取消'))
      this.resolveCode = null
      this.rejectCode = null
    }
    if (this.callbackServer) {
      try {
        this.callbackServer.close()
      } catch {
        // ignore
      }
      this.callbackServer = null
      this.callbackPort = null
    }
  }
}
