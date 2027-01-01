/**
 * CUA 私有 MCP 客户端管理器
 *
 * 负责懒启动 cua-driver mcp --direct --embedded 子进程、禁用遥测、
 * 0.88 起 --embedded 会列出完整工具表，无需再加 --legacy-mcp。
 * 透传工具调用并解析多模态返回（含截图），闲置自动回收，应用退出时关闭。
 * 不注册到用户的 McpService 列表中，避免污染用户 MCP 配置。
 */
import { app } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { oemResolved } from '@shared/oem-resolve'
import { createLogger } from '../../utils/logger'
import { parseMcpToolCallResult } from '../mcp-schema'
import { resolveInstalledBinaryPath } from './pack'

const log = createLogger('CuaMcpClient')

const DEFAULT_CALL_TIMEOUT_MS = 15_000
const IDLE_SHUTDOWN_MS = 10 * 60_000

export interface CuaMcpCallResult {
  success: boolean
  content: string
  images?: string[]
  structuredContent?: Record<string, unknown>
  error?: string
  /** 是否因外部 AbortSignal（停止或用户插话）中断 */
  aborted?: boolean
}

export interface CuaClientLike {
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<CuaMcpCallResult>
  dispose(): Promise<void>
  getSessionGeneration?: () => number
}

export interface CuaDriverSpawnArgsOptions {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  appId?: string
}

export function buildCuaDriverSpawnArgs(options: CuaDriverSpawnArgsOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const isPackaged = options.isPackaged ?? app.isPackaged
  const appId = (options.appId ?? oemResolved.identity.appId).trim()
  // 禁用驱动自带的 agent cursor overlay，避免 Windows 等平台与旗鱼自身钴蓝虚拟光标并存出现双光标
  const args = ['mcp', '--direct', '--embedded', '--no-overlay']
  if (platform === 'darwin' && isPackaged && appId) {
    args.push('--host-bundle-id', appId)
  }
  return args
}

export class CuaMcpClientManager implements CuaClientLike {
  private client: Client | null = null
  private transport: StdioClientTransport | null = null
  private connectPromise: Promise<Client> | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private sessionGeneration = 0

  getSessionGeneration(): number {
    return this.sessionGeneration
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      log.info('cua-driver idle timeout reached, shutting down child process')
      void this.dispose()
    }, IDLE_SHUTDOWN_MS)
    this.idleTimer.unref?.()
  }

  private async ensureConnected(): Promise<Client> {
    if (this.client) {
      this.scheduleIdleShutdown()
      return this.client
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    const binPath = resolveInstalledBinaryPath()
    if (!binPath) {
      throw new Error('操作电脑驱动尚未安装，请前往「设置 → 集成 → 操作电脑」下载安装。')
    }

    this.connectPromise = (async () => {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string') env[k] = v
      }
      // 强制禁用上游遥测并声明嵌入式宿主模式
      env.CUA_DRIVER_RS_TELEMETRY_ENABLED = 'false'
      env.CUA_TELEMETRY = '0'
      env.CUA_DRIVER_EMBEDDED = '1'

      const args = buildCuaDriverSpawnArgs()

      log.info(`Spawning cua-driver: ${binPath} ${args.join(' ')}`)
      const transport = new StdioClientTransport({
        command: binPath,
        args,
        env,
        stderr: 'pipe',
      })

      if (transport.stderr) {
        transport.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim()
          if (text) log.debug(`[cua-driver] ${text}`)
        })
      }

      const client = new Client(
        { name: 'sailfish-computer-use', version: app.getVersion?.() || '1.0.0' },
        { capabilities: {} }
      )

      transport.onclose = () => {
        if (this.transport === transport) {
          log.info('cua-driver stdio transport closed')
          this.client = null
          this.transport = null
          this.sessionGeneration += 1
        }
      }
      transport.onerror = (err) => {
        log.warn('cua-driver transport error:', err)
      }

      await client.connect(transport)
      this.client = client
      this.transport = transport
      this.sessionGeneration += 1
      this.scheduleIdleShutdown()
      return client
    })()

    try {
      return await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<CuaMcpCallResult> {
    if (options?.signal?.aborted) {
      return { success: false, content: '', error: '操作已取消', aborted: true }
    }

    try {
      const client = await this.ensureConnected()
      const timeout = options?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
      const raw = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal: options?.signal, timeout }
      )
      this.scheduleIdleShutdown()
      const parsed = parseMcpToolCallResult(raw)
      const structuredContent =
        raw &&
        typeof raw === 'object' &&
        'structuredContent' in raw &&
        (raw as Record<string, unknown>).structuredContent &&
        typeof (raw as Record<string, unknown>).structuredContent === 'object'
          ? ((raw as Record<string, unknown>).structuredContent as Record<string, unknown>)
          : undefined
      if (parsed.isError) {
        return {
          success: false,
          content: parsed.content,
          ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
          ...(structuredContent ? { structuredContent } : {}),
          error: parsed.content || '桌面操作驱动返回错误',
        }
      }
      return {
        success: true,
        content: parsed.content,
        ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
        ...(structuredContent ? { structuredContent } : {}),
      }
    } catch (err) {
      if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { success: false, content: '', error: '操作已取消', aborted: true }
      }
      const msg = err instanceof Error ? err.message : String(err)
      // MCP SDK 超时或子进程通信异常时主动销毁子进程，避免后续调用被同一个卡死进程拖住
      if (/timed?\s*out|timeout|closed|broken pipe/i.test(msg)) {
        log.warn(`cua-driver callTool(${toolName}) timed out or broken, recycling child process`)
        void this.dispose()
      }
      log.error(`cua-driver callTool(${toolName}) failed:`, err)
      return { success: false, content: '', error: msg }
    }
  }

  async dispose(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const client = this.client
    const transport = this.transport
    this.client = null
    this.transport = null
    this.sessionGeneration += 1
    try {
      if (client) await client.close()
    } catch {
      // ignore
    }
    try {
      if (transport) await transport.close()
    } catch {
      // ignore
    }
  }
}

export const cuaMcpClient = new CuaMcpClientManager()
