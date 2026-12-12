/**
 * 作用域落盘：跟会话记录走（meta.json），轻量更新只改 meta；
 * 解除锁定后重读也没有；整份重写不沿用旧作用域。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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

import { AgentRecordStore } from '../agent-record-store'
import type { AgentRecord, SessionScope } from '@shared/types'

const SCOPE: SessionScope = {
  hosts: [{ id: 's1', name: '生产一号', address: 'ops@10.0.0.1:22' }],
  directories: ['/data/proj']
}

function makeRecord(id: string, extra: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    timestamp: Date.now(),
    terminalId: '',
    agentKey: `assistant-${id}`,
    terminalType: 'assistant',
    userTask: '整理一下日志',
    steps: [
      { id: `${id}-u`, type: 'user_task', content: '整理一下日志', timestamp: Date.now() },
      { id: `${id}-f`, type: 'final_result', content: '好了', timestamp: Date.now() },
    ],
    duration: 1,
    status: 'completed',
    ...extra,
  }
}

describe('AgentRecordStore 作用域落盘', () => {
  let dir: string
  let store: AgentRecordStore

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-record-scope-'))
    store = new AgentRecordStore(dir)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('保存时带作用域，读回还在；没锁的记录读回没有', () => {
    store.saveAgentRecord(makeRecord('locked', { scope: SCOPE }))
    store.saveAgentRecord(makeRecord('plain'))
    expect(store.getAgentRecordById('locked')?.scope).toEqual(SCOPE)
    expect(store.getAgentRecordById('plain')?.scope).toBeUndefined()
  })

  it('updateScope 轻量更新：改范围、解除锁定都落盘', () => {
    store.saveAgentRecord(makeRecord('r1'))
    expect(store.updateScope('r1', SCOPE)).toBe(true)
    expect(store.getAgentRecordById('r1')?.scope).toEqual(SCOPE)

    const next: SessionScope = { hosts: [], directories: ['/data/other'], localAllowed: false }
    expect(store.updateScope('r1', next)).toBe(true)
    expect(store.getAgentRecordById('r1')?.scope).toEqual(next)

    expect(store.updateScope('r1', undefined)).toBe(true)
    expect(store.getAgentRecordById('r1')?.scope).toBeUndefined()
  })

  it('updateScope 对不存在的记录返回 false', () => {
    expect(store.updateScope('missing', SCOPE)).toBe(false)
  })

  it('整份重写（不带作用域的记录）不沿用旧作用域', () => {
    store.saveAgentRecord(makeRecord('r2', { scope: SCOPE }))
    expect(store.getAgentRecordById('r2')?.scope).toEqual(SCOPE)
    store.saveAgentRecord(makeRecord('r2'))
    expect(store.getAgentRecordById('r2')?.scope).toBeUndefined()
  })
})
