import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApp = vi.hoisted(() => ({
  isPackaged: false,
  getVersion: () => '1.0.0',
}))

const mockResolveInstalledBinaryPath = vi.hoisted(() => vi.fn(() => '/fake/cua-driver'))
const mockClientConnect = vi.hoisted(() => vi.fn(async () => {}))
const mockClientClose = vi.hoisted(() => vi.fn(async () => {}))
const mockClientCallTool = vi.hoisted(() =>
  vi.fn(async () => ({
    content: [{ type: 'text', text: 'ok' }],
  }))
)
const mockTransportInstances = vi.hoisted(
  () =>
    [] as Array<{
      stderr: null
      onclose?: () => void
      onerror?: (err: unknown) => void
      close: ReturnType<typeof vi.fn>
    }>
)

vi.mock('electron', () => ({
  app: mockApp,
}))

vi.mock('../pack', () => ({
  resolveInstalledBinaryPath: mockResolveInstalledBinaryPath,
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class MockClient {
    connect = mockClientConnect
    close = mockClientClose
    callTool = mockClientCallTool
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class MockStdioClientTransport {
    stderr = null
    onclose?: () => void
    onerror?: (err: unknown) => void
    close = vi.fn(async () => {
      this.onclose?.()
    })
    constructor() {
      mockTransportInstances.push(this)
    }
  },
}))

import { oemResolved, SAILFISH_APP_ID } from '@shared/oem-resolve'
import { buildCuaDriverSpawnArgs, CuaMcpClientManager } from '../client'

describe('buildCuaDriverSpawnArgs', () => {
  beforeEach(() => {
    mockApp.isPackaged = false
  })

  it('passes real oemResolved appId via --host-bundle-id and disables upstream cursor overlay via --no-overlay on packaged macOS builds', () => {
    mockApp.isPackaged = true
    const args = buildCuaDriverSpawnArgs({ platform: 'darwin' })
    expect(args).toEqual([
      'mcp',
      '--direct',
      '--embedded',
      '--no-overlay',
      '--host-bundle-id',
      oemResolved.identity.appId,
    ])
    expect(oemResolved.identity.appId).toBe(SAILFISH_APP_ID)
    expect(args).not.toContain('com.sailfish.terminal')
  })

  it('uses custom OEM appId when provided on packaged macOS builds', () => {
    const args = buildCuaDriverSpawnArgs({
      platform: 'darwin',
      isPackaged: true,
      appId: 'com.acme.desktop',
    })
    expect(args).toEqual([
      'mcp',
      '--direct',
      '--embedded',
      '--no-overlay',
      '--host-bundle-id',
      'com.acme.desktop',
    ])
  })

  it('omits --host-bundle-id in unpackaged dev mode on macOS while keeping --no-overlay', () => {
    mockApp.isPackaged = false
    const args = buildCuaDriverSpawnArgs({ platform: 'darwin' })
    expect(args).toEqual(['mcp', '--direct', '--embedded', '--no-overlay'])
  })

  it('omits --host-bundle-id on non-macOS platforms even when packaged while keeping --no-overlay', () => {
    const args = buildCuaDriverSpawnArgs({ platform: 'win32', isPackaged: true })
    expect(args).toEqual(['mcp', '--direct', '--embedded', '--no-overlay'])
  })
})

describe('CuaMcpClientManager session generation', () => {
  beforeEach(() => {
    mockTransportInstances.length = 0
    mockClientConnect.mockClear()
    mockClientClose.mockClear()
    mockClientCallTool.mockClear()
    mockResolveInstalledBinaryPath.mockReturnValue('/fake/cua-driver')
  })

  it('increments getSessionGeneration on new connection, dispose, and unexpected transport close', async () => {
    const manager = new CuaMcpClientManager()
    expect(manager.getSessionGeneration()).toBe(0)

    const res1 = await manager.callTool('list_windows', {})
    expect(res1.success).toBe(true)
    const genAfterConnect1 = manager.getSessionGeneration()
    expect(genAfterConnect1).toBe(1)

    // 复用同一进程连接时，代际保持不变
    const res2 = await manager.callTool('list_windows', {})
    expect(res2.success).toBe(true)
    expect(manager.getSessionGeneration()).toBe(genAfterConnect1)

    // dispose() 后代际递增（且不因 transport.close() 回调重复叠加）
    await manager.dispose()
    const genAfterDispose = manager.getSessionGeneration()
    expect(genAfterDispose).toBe(genAfterConnect1 + 1)

    // 重新建立连接后代际再次递增
    await manager.callTool('list_windows', {})
    const genAfterReconnect = manager.getSessionGeneration()
    expect(genAfterReconnect).toBe(genAfterDispose + 1)

    // 模拟子进程意外退出触发 transport.onclose
    const activeTransport = mockTransportInstances[mockTransportInstances.length - 1]
    activeTransport?.onclose?.()
    expect(manager.getSessionGeneration()).toBe(genAfterReconnect + 1)

    await manager.dispose()
  })
})
