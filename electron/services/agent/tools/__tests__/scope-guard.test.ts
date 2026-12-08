/**
 * 作用域守卫：工具执行前按工具自己的 `_meta` 声明核对目标。
 * 未锁定零干预；锁定后文件路径、窗格连接、派出名单、本机命令逐个核对，越界给结构化拒绝。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('../../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

vi.mock('../../../user-skill.service', () => ({
  getUserSkillService: () => ({ getEnabledSkills: () => [] })
}))

const SESSIONS = [
  { id: 's1', name: '生产一号', host: '10.0.0.1', port: 22, username: 'ops' },
  { id: 's2', name: '生产二号', host: '10.0.0.2', port: 2222, username: 'ops' }
]

vi.mock('../../../config.service', () => ({
  getConfigService: () => ({
    get: () => undefined,
    getSshSessions: () => SESSIONS
  })
}))

import { checkToolScope, formatScopeDenial } from '../scope-guard'
import { getAgentTools } from '../../tools'
import { getAllTerminalTools } from '../../skills/terminal/tools'
import type { ToolExecutorConfig } from '../types'
import type { SessionScope } from '@shared/types'

const HOST_A: SessionScope['hosts'][number] = { id: 's1', name: '生产一号', address: 'ops@10.0.0.1:22' }

function makeExecutor(scope: SessionScope | undefined, panes: Record<string, { type: string; ssh?: { host: string; port: number; username: string } }> = {}): ToolExecutorConfig {
  return {
    getSessionScope: () => scope,
    getToolCatalog: () => [...getAgentTools(), ...getAllTerminalTools()],
    terminalService: {
      getTerminalType: (ptyId: string) => panes[ptyId]?.type ?? null
    },
    getSshConfig: (ptyId: string) => panes[ptyId]?.ssh,
    getAgentContext: () => undefined
  } as unknown as ToolExecutorConfig
}

describe('checkToolScope', () => {
  let root: string
  let inside: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-guard-'))
    inside = path.join(root, 'proj')
    fs.mkdirSync(inside)
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('未锁定：任何工具都不拦（行为与现状一致）', () => {
    const exec = makeExecutor(undefined)
    expect(checkToolScope('read_file', { path: '/etc/passwd' }, 'p1', exec)).toBeUndefined()
    expect(checkToolScope('exec', { command: 'ls' }, 'p1', exec)).toBeUndefined()
    expect(checkToolScope('dispatch_agents', { tasks: [{ hosts: ['sX'] }] }, 'p1', exec)).toBeUndefined()
  })

  it('锁了目录：目录内文件放行，目录外读写拒绝', () => {
    const exec = makeExecutor({ hosts: [], directories: [inside] })
    expect(checkToolScope('read_file', { path: path.join(inside, 'a.txt') }, 'p1', exec)).toBeUndefined()
    const denied = checkToolScope('write_text_file', { path: path.join(root, 'a.txt'), content: 'x' }, 'p1', exec)
    expect(denied?.success).toBe(false)
    expect(denied?.error).toContain(path.join(root, 'a.txt'))
    expect(checkToolScope('edit_file', { path: '/etc/hosts', old_text: 'a', new_text: 'b' }, 'p1', exec)?.success).toBe(false)
    expect(checkToolScope('file_search', { path: root, query: 'x' }, 'p1', exec)?.success).toBe(false)
    expect(checkToolScope('file_search', { path: inside, query: 'x' }, 'p1', exec)).toBeUndefined()
    // file_search 不写 path = 全盘搜索，目录锁定后同样拒绝
    expect(checkToolScope('file_search', { query: 'x' }, 'p1', exec)?.success).toBe(false)
  })

  it('锁了目录：本机命令 cwd 在目录外拒绝、在目录内放行；没写 cwd 按宣称目录（无则不拦 cwd）', () => {
    const exec = makeExecutor({ hosts: [], directories: [inside] })
    expect(checkToolScope('exec', { command: 'ls', cwd: inside }, 'p1', exec)).toBeUndefined()
    expect(checkToolScope('exec', { command: 'ls', cwd: root }, 'p1', exec)?.success).toBe(false)
    expect(checkToolScope('exec', { command: 'ls' }, 'p1', exec)).toBeUndefined()
  })

  it('锁了机器：SSH 窗格连名单内放行、名单外拒绝；本机窗格默认放行', () => {
    const exec = makeExecutor({ hosts: [HOST_A], directories: [] }, {
      pIn: { type: 'ssh', ssh: { host: '10.0.0.1', port: 22, username: 'ops' } },
      pOut: { type: 'ssh', ssh: { host: '10.0.0.2', port: 2222, username: 'ops' } },
      pLocal: { type: 'local' }
    })
    expect(checkToolScope('execute_command', { command: 'ls' }, 'pIn', exec)).toBeUndefined()
    const denied = checkToolScope('execute_command', { command: 'ls' }, 'pOut', exec)
    expect(denied?.success).toBe(false)
    expect(denied?.error).toContain('ops@10.0.0.2:2222')
    expect(checkToolScope('execute_command', { command: 'ls' }, 'pLocal', exec)).toBeUndefined()
  })

  it('本机被移出范围：本机窗格与本机命令都拒绝', () => {
    const exec = makeExecutor({ hosts: [HOST_A], directories: [], localAllowed: false }, {
      pLocal: { type: 'local' }
    })
    expect(checkToolScope('execute_command', { command: 'ls' }, 'pLocal', exec)?.success).toBe(false)
    expect(checkToolScope('exec', { command: 'ls' }, 'pLocal', exec)?.success).toBe(false)
  })

  it('开窗格：ssh 目标在名单内放行、名单外拒绝；local 目标在本机被移出时拒绝', () => {
    const exec = makeExecutor({ hosts: [HOST_A], directories: [] })
    expect(checkToolScope('manage_pane', { action: 'open', target: 'ssh:s1' }, 'p1', exec)).toBeUndefined()
    expect(checkToolScope('manage_pane', { action: 'open', target: 'ssh:s2' }, 'p1', exec)?.success).toBe(false)
    expect(checkToolScope('manage_pane', { action: 'split', target: { kind: 'ssh', sessionId: 's2' } }, 'p1', exec)?.success).toBe(false)
    expect(checkToolScope('manage_pane', { action: 'list' }, 'p1', exec)).toBeUndefined()

    const noLocal = makeExecutor({ hosts: [HOST_A], directories: [], localAllowed: false })
    expect(checkToolScope('manage_pane', { action: 'open', target: 'local' }, 'p1', noLocal)?.success).toBe(false)
  })

  it('派伙计：名单里混了范围外的机器，整批拒绝；全在范围内放行', () => {
    const exec = makeExecutor({ hosts: [HOST_A], directories: [] })
    expect(checkToolScope('dispatch_agents', { tasks: [{ hosts: ['s1'] }] }, 'p1', exec)).toBeUndefined()
    const denied = checkToolScope('dispatch_agents', { tasks: [{ hosts: ['s1'] }, { hosts: ['s2'] }] }, 'p1', exec)
    expect(denied?.success).toBe(false)
    expect(denied?.error).toContain('ops@10.0.0.2:2222')
    expect(checkToolScope('dispatch_agents', { batch: { items: [{ hosts: ['s2'] }] } }, 'p1', exec)?.success).toBe(false)
  })

  it('sftp 的本机侧路径也按目录核对', () => {
    const exec = makeExecutor({ hosts: [], directories: [inside] }, {
      pIn: { type: 'ssh', ssh: { host: '10.0.0.1', port: 22, username: 'ops' } }
    })
    expect(checkToolScope('sftp_get', { remote_path: '/tmp/a', local_path: path.join(inside, 'a') }, 'pIn', exec)).toBeUndefined()
    expect(checkToolScope('sftp_get', { remote_path: '/tmp/a', local_path: path.join(root, 'a') }, 'pIn', exec)?.success).toBe(false)
  })

  it('没声明作用域元数据的工具（技能/MCP/插件）不拦', () => {
    const exec = makeExecutor({ hosts: [HOST_A], directories: [inside] })
    expect(checkToolScope('some_mcp_tool', { path: '/etc/passwd' }, 'p1', exec)).toBeUndefined()
    expect(checkToolScope('ask_user', { question: '?' }, 'p1', exec)).toBeUndefined()
  })

  it('拒绝文案：被拒目标、当前作用域清单、加白/解锁办法都在', () => {
    const scope: SessionScope = { hosts: [HOST_A], directories: [inside] }
    const text = formatScopeDenial(scope, { kind: 'host', target: 'ops@10.0.0.2:2222' })
    expect(text).toContain('ops@10.0.0.2:2222')
    expect(text).toContain('生产一号')
    expect(text).toContain('ops@10.0.0.1:22')
    expect(text).toContain(inside)
    expect(text).toContain('@主机')
    expect(text).toContain('@目录')
  })
})
