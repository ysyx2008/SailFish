/**
 * 执行方式（会话控制权 B）纯判定与清单过滤单测：
 * - 通道分类只认三个内置命令工具
 * - 四档 × 两通道的放行/拒绝/先问矩阵
 * - getAgentTools 按档位过滤清单；默认档（auto）与无此设置时清单逐名一致
 * - Conversation 落盘 round-trip：commandChannel 随记录写回、读回，adopt 不覆盖已定值
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

vi.mock('../../user-skill.service', () => ({
  getUserSkillService: () => ({ getEnabledSkills: () => [] })
}))

vi.mock('../../config.service', () => ({
  getConfigService: () => ({ get: () => undefined })
}))

import {
  classifyCommandChannel,
  commandChannelGate,
  filterToolsByCommandChannel
} from '../command-channel'
import { getAgentTools } from '../tools'
import { Conversation } from '../../conversation'
import type { AgentRecord } from '@shared/types'

describe('classifyCommandChannel', () => {
  it('可见通道只有 execute_command', () => {
    expect(classifyCommandChannel('execute_command')).toBe('visible')
  })

  it('后台通道：exec / await_exec / remote_exec', () => {
    expect(classifyCommandChannel('exec')).toBe('background')
    expect(classifyCommandChannel('await_exec')).toBe('background')
    expect(classifyCommandChannel('remote_exec')).toBe('background')
  })

  it('非命令工具不受约束', () => {
    expect(classifyCommandChannel('read_file')).toBeNull()
    expect(classifyCommandChannel('manage_pane')).toBeNull()
    expect(classifyCommandChannel('list_ssh_sessions')).toBeNull()
  })
})

describe('commandChannelGate 四档矩阵', () => {
  it('auto：全部放行（与没有这个设置时一致）', () => {
    for (const name of ['execute_command', 'exec', 'await_exec', 'remote_exec', 'read_file']) {
      expect(commandChannelGate('auto', name)).toEqual({ kind: 'allow' })
    }
  })

  it('visibleOnly：后台通道拒绝且文案指明改走 execute_command', () => {
    for (const name of ['exec', 'await_exec', 'remote_exec']) {
      const gate = commandChannelGate('visibleOnly', name)
      expect(gate.kind).toBe('block')
      if (gate.kind === 'block') {
        expect(gate.error).toContain('只走可见终端')
        expect(gate.error).toContain('execute_command')
        expect(gate.error).toContain(name)
      }
    }
    expect(commandChannelGate('visibleOnly', 'execute_command')).toEqual({ kind: 'allow' })
    expect(commandChannelGate('visibleOnly', 'read_file')).toEqual({ kind: 'allow' })
  })

  it('backgroundOnly：可见通道拒绝，后台放行', () => {
    const gate = commandChannelGate('backgroundOnly', 'execute_command')
    expect(gate.kind).toBe('block')
    if (gate.kind === 'block') {
      expect(gate.error).toContain('只走后台')
      expect(gate.error).toContain('execute_command')
    }
    expect(commandChannelGate('backgroundOnly', 'exec')).toEqual({ kind: 'allow' })
    expect(commandChannelGate('backgroundOnly', 'remote_exec')).toEqual({ kind: 'allow' })
  })

  it('askBackground：后台先问，可见与非命令工具直接放行', () => {
    expect(commandChannelGate('askBackground', 'exec')).toEqual({ kind: 'ask' })
    expect(commandChannelGate('askBackground', 'remote_exec')).toEqual({ kind: 'ask' })
    expect(commandChannelGate('askBackground', 'execute_command')).toEqual({ kind: 'allow' })
    expect(commandChannelGate('askBackground', 'read_file')).toEqual({ kind: 'allow' })
  })
})

describe('filterToolsByCommandChannel', () => {
  const fakeTools = (names: string[]) =>
    names.map(name => ({ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } } })) as any[]

  it('auto / askBackground 不动清单', () => {
    const tools = fakeTools(['exec', 'execute_command', 'read_file'])
    expect(filterToolsByCommandChannel(tools, 'auto').map(t => t.function.name)).toEqual(['exec', 'execute_command', 'read_file'])
    expect(filterToolsByCommandChannel(tools, 'askBackground').map(t => t.function.name)).toEqual(['exec', 'execute_command', 'read_file'])
  })

  it('visibleOnly 去掉后台工具，backgroundOnly 去掉可见工具', () => {
    const tools = fakeTools(['exec', 'await_exec', 'execute_command', 'read_file'])
    expect(filterToolsByCommandChannel(tools, 'visibleOnly').map(t => t.function.name)).toEqual(['execute_command', 'read_file'])
    expect(filterToolsByCommandChannel(tools, 'backgroundOnly').map(t => t.function.name)).toEqual(['exec', 'await_exec', 'read_file'])
  })
})

describe('getAgentTools 按执行方式过滤', () => {
  const names = (mode: 'ssh' | 'assistant', commandChannel?: any) =>
    (getAgentTools(undefined, { mode, commandChannel }) as any[]).map(t => t.function.name)

  it('ssh 形态：默认（不传 / auto）清单与现状逐名一致', () => {
    const baseline = names('ssh')
    expect(baseline).toContain('exec')
    expect(baseline).toContain('execute_command')
    expect(names('ssh', 'auto')).toEqual(baseline)
    expect(names('ssh', 'askBackground')).toEqual(baseline)
  })

  it('ssh 形态：visibleOnly 去掉 exec/await_exec，保留 execute_command', () => {
    const filtered = names('ssh', 'visibleOnly')
    expect(filtered).not.toContain('exec')
    expect(filtered).not.toContain('await_exec')
    expect(filtered).toContain('execute_command')
  })

  it('ssh 形态：backgroundOnly 去掉 execute_command，保留 exec', () => {
    const filtered = names('ssh', 'backgroundOnly')
    expect(filtered).not.toContain('execute_command')
    expect(filtered).toContain('exec')
  })

  it('assistant 形态：visibleOnly 去掉 exec', () => {
    expect(names('assistant')).toContain('exec')
    expect(names('assistant', 'visibleOnly')).not.toContain('exec')
  })
})

describe('Conversation 执行方式落盘', () => {
  const baseRecord = (extra: Partial<AgentRecord>): AgentRecord => ({
    id: 'sess_cc', timestamp: Date.now(), terminalId: '', agentKey: 'tab-1',
    terminalType: 'assistant', userTask: '干活',
    steps: [{ id: 'u1', type: 'user_task', content: '干活', timestamp: 1 } as any],
    messages: [{ role: 'user', content: '干活' }],
    duration: 0, status: 'completed',
    ...extra
  } as AgentRecord)

  it('fromRecord 读回 commandChannel，toRecord 原样写回', () => {
    const conv = Conversation.fromRecord(baseRecord({ commandChannel: 'visibleOnly' }))
    expect(conv.commandChannel).toBe('visibleOnly')
    expect(conv.toRecord()!.commandChannel).toBe('visibleOnly')
  })

  it('老记录没有 commandChannel 时为 undefined（读作 auto）', () => {
    const conv = Conversation.fromRecord(baseRecord({}))
    expect(conv.commandChannel).toBeUndefined()
    expect(conv.toRecord()!.commandChannel).toBeUndefined()
  })

  it('setCommandChannel 改值并落盘；同值返回 false', () => {
    const conv = Conversation.fromRecord(baseRecord({}))
    expect(conv.setCommandChannel('backgroundOnly')).toBe(true)
    expect(conv.setCommandChannel('backgroundOnly')).toBe(false)
    expect(conv.toRecord()!.commandChannel).toBe('backgroundOnly')
  })

  it('adoptCommandChannel 不覆盖已定值，非法值不采纳', () => {
    const conv = Conversation.fromRecord(baseRecord({ commandChannel: 'askBackground' }))
    conv.adoptCommandChannel('visibleOnly')
    expect(conv.commandChannel).toBe('askBackground')
    const fresh = Conversation.fromRecord(baseRecord({}))
    fresh.adoptCommandChannel('nonsense' as any)
    expect(fresh.commandChannel).toBeUndefined()
  })
})
