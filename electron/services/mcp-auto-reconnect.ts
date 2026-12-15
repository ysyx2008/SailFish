/**
 * MCP 连接器网络恢复自动重连协调器。
 *
 * 只针对「已启用、当前未连接、且最近失败属于网络类（network / timeout / dns）」的连接器：
 * 1. 收到网络恢复（renderer online 事件）或系统休眠唤醒（powerMonitor resume）信号时，
 *    短防抖后立即静默重连（等 DHCP/DNS 稳定，并合并突发信号）；
 * 2. 同时维护轻量指数退避兜底，覆盖「网卡一直在线但外网/代理稍后才通」这类不触发 online 事件的场景；
 * 3. 本机仍处于离线态（!isOnline()）时跳过退避探测，避免离线期间反复刷日志或让界面闪动。
 */

import type { McpServerConfig } from '@shared/types'
import type { McpServerStatus } from './mcp.service'
import { isMcpNetworkOutageKind } from './mcp-connect-error'
import { createLogger } from '../utils/logger'

const log = createLogger('McpAutoReconnect')

export interface McpAutoReconnectDeps {
  getEnabledServers: () => McpServerConfig[]
  getServerStatuses: () => McpServerStatus[]
  isConnected: (serverId: string) => boolean
  connectSilent: (server: McpServerConfig) => Promise<void>
  isOnline: () => boolean
  onRecovered?: (recovered: Array<{ id: string; name: string }>) => void
  debounceMs?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
}

const DEFAULT_DEBOUNCE_MS = 1500
const DEFAULT_INITIAL_BACKOFF_MS = 15_000
const DEFAULT_MAX_BACKOFF_MS = 120_000

export class McpAutoReconnectCoordinator {
  private readonly deps: McpAutoReconnectDeps
  private readonly debounceMs: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number

  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private currentBackoffMs: number
  private running = false
  private rerunRequested = false
  private disposed = false

  constructor(deps: McpAutoReconnectDeps) {
    this.deps = deps
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.initialBackoffMs = deps.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS
    this.maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    this.currentBackoffMs = this.initialBackoffMs
  }

  /** 查找当前需要自动重连的已启用连接器（仅限网络类失败） */
  getEligibleServers(): McpServerConfig[] {
    const enabled = this.deps.getEnabledServers()
    if (enabled.length === 0) return []

    const statusById = new Map(this.deps.getServerStatuses().map(s => [s.id, s]))
    return enabled.filter((server) => {
      if (this.deps.isConnected(server.id)) return false
      const status = statusById.get(server.id)
      return !!status && !status.connected && isMcpNetworkOutageKind(status.errorKind)
    })
  }

  /** 若存在因网络问题未连上的已启用连接器，启动退避兜底调度；否则清理定时器 */
  scheduleIfNeeded(): void {
    if (this.disposed) return
    if (this.getEligibleServers().length === 0) {
      this.clearTimersAndReset()
      return
    }
    if (this.running || this.debounceTimer || this.backoffTimer) return
    this.scheduleBackoffTimer()
  }

  /** 当某个连接器连上或被移除/禁用时同步清理不再需要的定时任务 */
  syncPendingState(): void {
    if (this.disposed) return
    if (this.getEligibleServers().length === 0) {
      this.clearTimersAndReset()
    }
  }

  /** 收到网络恢复或系统唤醒信号：重置退避并在短防抖后立即尝试重连 */
  notifyNetworkOnline(): void {
    if (this.disposed) return
    if (this.getEligibleServers().length === 0) {
      this.clearTimersAndReset()
      return
    }

    this.currentBackoffMs = this.initialBackoffMs
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.runPass()
    }, this.debounceMs)
  }

  dispose(): void {
    this.disposed = true
    this.clearTimersAndReset()
  }

  private scheduleBackoffTimer(): void {
    if (this.disposed || this.backoffTimer) return
    const delay = this.currentBackoffMs
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (this.disposed) return
      if (this.getEligibleServers().length === 0) {
        this.clearTimersAndReset()
        return
      }
      if (!this.deps.isOnline()) {
        // 明确处于离线状态时不发请求，仅保留低频兜底，主要靠 notifyNetworkOnline 立刻唤醒
        this.scheduleBackoffTimer()
        return
      }
      void this.runPass()
    }, delay)
  }

  private async runPass(): Promise<void> {
    if (this.disposed) return
    if (this.running) {
      this.rerunRequested = true
      return
    }

    const targets = this.getEligibleServers()
    if (targets.length === 0) {
      this.clearTimersAndReset()
      return
    }

    this.running = true
    const recovered: Array<{ id: string; name: string }> = []

    try {
      log.info(`尝试自动重连 ${targets.length} 个因网络中断的 MCP 连接器`)
      const settled = await Promise.allSettled(
        targets.map(async (server) => {
          await this.deps.connectSilent(server)
          return server
        })
      )
      for (const item of settled) {
        if (item.status === 'fulfilled') {
          recovered.push({ id: item.value.id, name: item.value.name })
        }
      }
    } finally {
      this.running = false
    }

    if (this.disposed) return

    if (recovered.length > 0) {
      log.info(`已自动重连 ${recovered.length} 个 MCP 连接器: ${recovered.map(s => s.name).join(', ')}`)
      this.deps.onRecovered?.(recovered)
    }

    if (this.rerunRequested) {
      this.rerunRequested = false
      if (this.getEligibleServers().length > 0) {
        await this.runPass()
        return
      }
    }

    if (this.getEligibleServers().length > 0) {
      this.currentBackoffMs = Math.min(this.currentBackoffMs * 2, this.maxBackoffMs)
      this.scheduleBackoffTimer()
    } else {
      this.clearTimersAndReset()
    }
  }

  private clearTimersAndReset(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    this.currentBackoffMs = this.initialBackoffMs
    this.rerunRequested = false
  }
}
