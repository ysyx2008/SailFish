import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { SplitPane, TerminalTab } from '../terminal'

const sshConnect = vi.fn()
const sshDisconnect = vi.fn().mockResolvedValue(undefined)

// store 的传递依赖会拉进 AiPanel.vue，它 import 的 Vite 虚拟模块
// virtual:oem-app-logo 在 vitest 里不存在，直接给虚拟模块打桩
vi.mock('virtual:oem-app-logo', () => ({ default: 'logo-stub' }))

vi.mock('@sailfish/workbench-assistant/artifact/store', () => ({
  useAssistantArtifactStore: () => ({})
}))

vi.mock('../workbench/registry', () => ({
  isWorkbenchAvailable: () => true
}))

vi.mock('../config', () => ({
  useConfigStore: () => ({
    sshSessions: [
      { id: 'sess-1', name: 'prod', host: '10.0.0.1', port: 22, username: 'root', password: 'x', encoding: 'utf-8' }
    ],
    terminalSettings: { localEncoding: 'auto' },
    getEffectiveJumpHost: () => undefined
  })
}))

;(globalThis as { window?: unknown }).window = {
  electronAPI: {
    ssh: { connect: sshConnect, disconnect: sshDisconnect },
    agent: { remapPtyId: vi.fn().mockResolvedValue(undefined) },
    pty: { create: vi.fn(), dispose: vi.fn().mockResolvedValue(undefined) }
  }
}

// store 的传递依赖里有 xterm 的 UMD 包，导入前先垫上 self
let useTerminalStore: (typeof import('../terminal'))['useTerminalStore']
beforeAll(async () => {
  ;(globalThis as { self?: unknown }).self = globalThis
  ;({ useTerminalStore } = await import('../terminal'))
})

function makeTab(paneOverrides: Partial<SplitPane> = {}): TerminalTab {
  const paneA: SplitPane = {
    id: 'pane-a',
    type: 'terminal',
    ptyId: 'pty-a',
    terminalType: 'ssh',
    sshSessionId: 'sess-1',
    sshConfig: { host: '10.0.0.1', port: 22, username: 'root' },
    label: '主窗格',
    isActive: false,
    size: 50,
    ...paneOverrides
  }
  const paneB: SplitPane = {
    id: 'pane-b',
    type: 'terminal',
    ptyId: 'pty-b',
    terminalType: 'local',
    label: '右侧',
    isActive: true,
    size: 50
  }
  return {
    id: 'tab-1',
    title: 'ssh',
    type: 'ssh',
    isConnected: true,
    isLoading: false,
    ptyId: 'pty-a',
    sshSessionId: 'sess-1',
    sshConfig: { host: '10.0.0.1', port: 22, username: 'root' },
    splitLayout: {
      id: 'root',
      type: 'split',
      direction: 'horizontal',
      children: [paneA, paneB]
    }
  }
}

function paneAOf(store: ReturnType<typeof useTerminalStore>): SplitPane {
  const layout = store.tabs[0].splitLayout!
  return (layout.children as SplitPane[])[0]
}

function paneCount(store: ReturnType<typeof useTerminalStore>): number {
  const layout = store.tabs[0].splitLayout!
  const walk = (node: SplitPane): number =>
    node.type === 'terminal' ? 1 : (node.children ?? []).reduce((sum, c) => sum + walk(c), 0)
  return walk(layout)
}

describe('openTerminalOnTab SSH idempotency', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    sshConnect.mockReset()
    sshDisconnect.mockClear()
  })

  it('connecting pane: returns its ptyId immediately, no new connection, no new pane', async () => {
    const store = useTerminalStore()
    store.tabs.push(makeTab({ isConnecting: true }))
    const result = await store.openTerminalOnTab('tab-1', { kind: 'ssh', sessionId: 'sess-1' })
    expect(result).toBe('pty-a')
    expect(store.getLastOpenExistingPane()).toEqual({ ptyId: 'pty-a', state: 'connecting' })
    expect(sshConnect).not.toHaveBeenCalled()
    expect(paneCount(store)).toBe(2)
  })

  it('connected pane: focuses it and returns its ptyId without connecting', async () => {
    const store = useTerminalStore()
    store.tabs.push(makeTab())
    const result = await store.openTerminalOnTab('tab-1', { kind: 'ssh', sessionId: 'sess-1' })
    expect(result).toBe('pty-a')
    expect(store.getLastOpenExistingPane()).toEqual({ ptyId: 'pty-a', state: 'connected' })
    expect(paneAOf(store).isActive).toBe(true)
    expect(sshConnect).not.toHaveBeenCalled()
    expect(paneCount(store)).toBe(2)
  })

  it('connectionError pane: reconnects in place (same ptyId) instead of opening a new pane', async () => {
    sshConnect.mockResolvedValue('pty-a')
    const store = useTerminalStore()
    store.tabs.push(makeTab({ connectionError: 'boom' }))
    const result = await store.openTerminalOnTab('tab-1', { kind: 'ssh', sessionId: 'sess-1' })
    expect(result).toBe('pty-a')
    expect(store.getLastOpenExistingPane()).toEqual({ ptyId: 'pty-a', state: 'reconnected' })
    expect(sshConnect).toHaveBeenCalledTimes(1)
    expect(paneAOf(store).connectionError).toBeUndefined()
    expect(paneCount(store)).toBe(2)
  })

  it('different session: no hit, falls through to opening a new pane', async () => {
    sshConnect.mockResolvedValue('pty-new')
    const store = useTerminalStore()
    const tab = makeTab()
    ;(tab.splitLayout!.children as SplitPane[])[0].sshSessionId = 'sess-9'
    store.tabs.push(tab)
    const result = await store.openTerminalOnTab('tab-1', { kind: 'ssh', sessionId: 'sess-1' })
    expect(result).toBe('pty-new')
    expect(store.getLastOpenExistingPane()).toBeNull()
    expect(paneCount(store)).toBe(3)
  })

  it('first SSH open on empty tab: concurrent calls share a single ssh.connect', async () => {
    let resolveConnect!: (id: string) => void
    sshConnect.mockImplementation(() => new Promise<string>(resolve => { resolveConnect = resolve }))

    const store = useTerminalStore()
    const emptyTab: TerminalTab = {
      id: 'tab-empty',
      title: 'Assistant',
      type: 'assistant',
      ptyId: '',
      isConnected: false,
      isLoading: false,
    } as TerminalTab
    store.tabs.push(emptyTab)

    const p1 = store.openTerminalOnTab('tab-empty', { kind: 'ssh', sessionId: 'sess-1' })
    const p2 = store.openTerminalOnTab('tab-empty', { kind: 'ssh', sessionId: 'sess-1' })
    await Promise.resolve()
    await Promise.resolve()
    resolveConnect('pty-first')

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe('pty-first')
    expect(r2).toBe('pty-first')
    expect(sshConnect).toHaveBeenCalledTimes(1)
  })
})
