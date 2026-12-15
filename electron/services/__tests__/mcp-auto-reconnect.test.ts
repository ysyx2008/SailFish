import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { McpServerConfig } from '@shared/types'
import type { McpServerStatus } from '../mcp.service'
import { McpAutoReconnectCoordinator } from '../mcp-auto-reconnect'

function makeServer(id: string, name: string, enabled = true): McpServerConfig {
  return {
    id,
    name,
    enabled,
    transport: 'http',
    url: `https://${id}.example.com/mcp`,
  }
}

describe('McpAutoReconnectCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('只对已启用且因网络类原因失败的连接器重连，跳过 auth / refused / 已连接 / 禁用项', async () => {
    const servers = [
      makeServer('net-1', '盈米基金', true),
      makeServer('dns-1', '企查查', true),
      makeServer('timeout-1', '妙想MCP', true),
      makeServer('auth-1', '需授权服务', true),
      makeServer('refused-1', '本地拒绝服务', true),
      makeServer('ok-1', '已连上服务', true),
    ]
    const connected = new Set<string>(['ok-1'])
    const statuses: McpServerStatus[] = [
      { id: 'net-1', name: '盈米基金', connected: false, error: '网络不通', errorKind: 'network', toolCount: 0, resourceCount: 0, promptCount: 0 },
      { id: 'dns-1', name: '企查查', connected: false, error: '无法解析', errorKind: 'dns', toolCount: 0, resourceCount: 0, promptCount: 0 },
      { id: 'timeout-1', name: '妙想MCP', connected: false, error: '超时', errorKind: 'timeout', toolCount: 0, resourceCount: 0, promptCount: 0 },
      { id: 'auth-1', name: '需授权服务', connected: false, error: '需要授权', errorKind: 'auth', toolCount: 0, resourceCount: 0, promptCount: 0 },
      { id: 'refused-1', name: '本地拒绝服务', connected: false, error: '连接被拒绝', errorKind: 'refused', toolCount: 0, resourceCount: 0, promptCount: 0 },
      { id: 'ok-1', name: '已连上服务', connected: true, toolCount: 3, resourceCount: 0, promptCount: 0 },
    ]

    const connectSilent = vi.fn(async (s: McpServerConfig) => {
      connected.add(s.id)
      const st = statuses.find(item => item.id === s.id)
      if (st) {
        st.connected = true
        st.error = undefined
        st.errorKind = undefined
      }
    })
    const onRecovered = vi.fn()

    const coordinator = new McpAutoReconnectCoordinator({
      getEnabledServers: () => servers,
      getServerStatuses: () => statuses,
      isConnected: id => connected.has(id),
      connectSilent,
      isOnline: () => true,
      onRecovered,
      debounceMs: 1000,
    })

    // 连续触发两次（模拟 online + resume 并发），应防抖合并成一次
    coordinator.notifyNetworkOnline()
    coordinator.notifyNetworkOnline()

    expect(connectSilent).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)

    expect(connectSilent).toHaveBeenCalledTimes(3)
    expect(connectSilent.mock.calls.map(c => c[0].id).sort()).toEqual(['dns-1', 'net-1', 'timeout-1'])
    expect(onRecovered).toHaveBeenCalledTimes(1)
    expect(onRecovered.mock.calls[0][0].map((r: { id: string }) => r.id).sort()).toEqual(['dns-1', 'net-1', 'timeout-1'])

    coordinator.dispose()
  })

  it('离线期间退避定时不发请求，网络恢复通知到达后立刻防抖重连', async () => {
    const servers = [makeServer('s1', '企查查')]
    const connected = new Set<string>()
    let online = false
    const statuses: McpServerStatus[] = [
      { id: 's1', name: '企查查', connected: false, error: '网络不通', errorKind: 'network', toolCount: 0, resourceCount: 0, promptCount: 0 },
    ]
    const connectSilent = vi.fn(async (s: McpServerConfig) => {
      connected.add(s.id)
      statuses[0].connected = true
      statuses[0].error = undefined
      statuses[0].errorKind = undefined
    })
    const onRecovered = vi.fn()

    const coordinator = new McpAutoReconnectCoordinator({
      getEnabledServers: () => servers,
      getServerStatuses: () => statuses,
      isConnected: id => connected.has(id),
      connectSilent,
      isOnline: () => online,
      onRecovered,
      debounceMs: 500,
      initialBackoffMs: 10_000,
      maxBackoffMs: 40_000,
    })

    coordinator.scheduleIfNeeded()
    await vi.advanceTimersByTimeAsync(35_000)
    // 离线态不触发任何无效连接
    expect(connectSilent).not.toHaveBeenCalled()

    // 联网恢复
    online = true
    coordinator.notifyNetworkOnline()
    await vi.advanceTimersByTimeAsync(500)

    expect(connectSilent).toHaveBeenCalledTimes(1)
    expect(onRecovered).toHaveBeenCalledWith([{ id: 's1', name: '企查查' }])

    coordinator.dispose()
  })

  it('系统显示在线但外网稍后才通时，走指数退避兜底并在连上后停止调度', async () => {
    const servers = [makeServer('s1', '烯牛数据')]
    const connected = new Set<string>()
    const statuses: McpServerStatus[] = [
      { id: 's1', name: '烯牛数据', connected: false, error: '连接超时', errorKind: 'timeout', toolCount: 0, resourceCount: 0, promptCount: 0 },
    ]

    let attempts = 0
    const connectSilent = vi.fn(async (s: McpServerConfig) => {
      attempts++
      if (attempts === 1) {
        throw new Error('still down')
      }
      connected.add(s.id)
      statuses[0].connected = true
      statuses[0].error = undefined
      statuses[0].errorKind = undefined
    })
    const onRecovered = vi.fn()

    const coordinator = new McpAutoReconnectCoordinator({
      getEnabledServers: () => servers,
      getServerStatuses: () => statuses,
      isConnected: id => connected.has(id),
      connectSilent,
      isOnline: () => true,
      onRecovered,
      initialBackoffMs: 10_000,
      maxBackoffMs: 40_000,
    })

    coordinator.scheduleIfNeeded()

    // 第 1 次在 10s 后尝试并失败
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connectSilent).toHaveBeenCalledTimes(1)
    expect(onRecovered).not.toHaveBeenCalled()

    // 第 2 次退避到 20s：10s 时还没触发
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connectSilent).toHaveBeenCalledTimes(1)

    // 再过 10s（共 20s）触发第 2 次并成功
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connectSilent).toHaveBeenCalledTimes(2)
    expect(onRecovered).toHaveBeenCalledWith([{ id: 's1', name: '烯牛数据' }])

    // 全部连上后不再继续重试
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connectSilent).toHaveBeenCalledTimes(2)

    coordinator.dispose()
  })

  it('dispose 后取消所有待执行定时器', async () => {
    const servers = [makeServer('s1', '盈米基金')]
    const statuses: McpServerStatus[] = [
      { id: 's1', name: '盈米基金', connected: false, error: '网络不通', errorKind: 'network', toolCount: 0, resourceCount: 0, promptCount: 0 },
    ]
    const connectSilent = vi.fn(async () => {})

    const coordinator = new McpAutoReconnectCoordinator({
      getEnabledServers: () => servers,
      getServerStatuses: () => statuses,
      isConnected: () => false,
      connectSilent,
      isOnline: () => true,
      debounceMs: 1000,
      initialBackoffMs: 5000,
    })

    coordinator.scheduleIfNeeded()
    coordinator.notifyNetworkOnline()
    coordinator.dispose()

    await vi.advanceTimersByTimeAsync(20_000)
    expect(connectSilent).not.toHaveBeenCalled()
  })
})
