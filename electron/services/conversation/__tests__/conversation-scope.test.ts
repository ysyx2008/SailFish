/**
 * 作用域是会话自己的（与审批方式同范式）：随记录往返、接回时已定的不被覆盖、
 * 改动才算变化、解除锁定后记录上不再有这一项。
 */
import { describe, it, expect } from 'vitest'
import { Conversation } from '../conversation'
import type { AgentRecord, AgentStep, SessionScope } from '@shared/types'

const userStep = (content: string): AgentStep =>
  ({ id: `u_${content}`, type: 'user_task', content, timestamp: Date.now() } as AgentStep)

const SCOPE: SessionScope = {
  hosts: [{ id: 's1', name: '生产一号', address: 'ops@10.0.0.1:22' }],
  directories: ['/data/proj']
}

function baseRecord(extra: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'sess_scope', timestamp: Date.now(), terminalId: '', agentKey: 'tab-1',
    terminalType: 'assistant', userTask: 'hi', steps: [],
    messages: [{ role: 'user', content: 'hi' }], duration: 0, status: 'completed',
    ...extra
  } as AgentRecord
}

describe('Conversation 作用域', () => {
  it('老记录没有作用域就是没有', () => {
    expect(Conversation.fromRecord(baseRecord()).scope).toBeUndefined()
  })

  it('随记录往返：fromRecord 读回，toCheckpointRecord 写出', () => {
    const conv = Conversation.fromRecord(baseRecord({ scope: SCOPE }))
    expect(conv.scope).toEqual(SCOPE)
    const saved = conv.toCheckpointRecord({ steps: [userStep('hi')], taskMessageLog: [] })
    expect(saved?.scope).toEqual(SCOPE)
  })

  it('记录里的脏形状先收成规范形（去重、丢无地址条目）', () => {
    const conv = Conversation.fromRecord(baseRecord({
      scope: {
        hosts: [SCOPE.hosts[0], SCOPE.hosts[0], { id: 'sx', name: 'x', address: '' }],
        directories: ['/data/proj', '/data/proj', ' ']
      } as SessionScope
    }))
    expect(conv.scope).toEqual(SCOPE)
  })

  it('setScope：没变的返回 false 不写盘，变了返回 true；解除后记录上没有这一项', () => {
    const conv = Conversation.fromRecord(baseRecord({ scope: SCOPE }))
    expect(conv.setScope(SCOPE)).toBe(false)
    expect(conv.setScope({ hosts: [], directories: ['/data/other'] })).toBe(true)
    expect(conv.scope).toEqual({ hosts: [], directories: ['/data/other'] })
    expect(conv.setScope(undefined)).toBe(true)
    expect(conv.scope).toBeUndefined()
    const saved = conv.toCheckpointRecord({ steps: [userStep('hi')], taskMessageLog: [] })
    expect(saved && 'scope' in saved).toBe(false)
    // 空范围同样等于解除
    expect(conv.setScope({ hosts: [], directories: [] })).toBe(false)
  })

  it('adoptScope：已定的不被覆盖，没定的才接', () => {
    const conv = Conversation.fromRecord(baseRecord({ scope: SCOPE }))
    conv.adoptScope({ hosts: [], directories: ['/elsewhere'] })
    expect(conv.scope).toEqual(SCOPE)

    const fresh = Conversation.fromRecord(baseRecord())
    fresh.adoptScope(SCOPE)
    expect(fresh.scope).toEqual(SCOPE)
    fresh.adoptScope(undefined)
    expect(fresh.scope).toEqual(SCOPE)
  })
})
