/**
 * 工具输出提前老化（S5）单元测试：
 * - 只动发给模型的副本：最近 3 个工具轮次完整、更早的大块输出换成指针+首尾摘录；
 * - 原消息数组与落盘历史逐字不动；调用/结果配对结构保持合法；
 * - Agent 侧开关：关掉（或配置未提供该开关）时零变化。
 */
import { describe, it, expect, vi } from 'vitest'

// Mock Electron 模块（必须在导入 Agent 之前，与 agent.test.ts 同款）
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    readdirSync: vi.fn().mockReturnValue([])
  }
})

vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

import {
  ageToolOutputsForRequest,
  TOOL_OUTPUT_AGING_KEEP_TURNS,
  TOOL_OUTPUT_AGING_MIN_CHARS
} from '../tool-output-aging'
import { Agent } from '../agent'
import type { AiMessage } from '../../ai.service'

/** 造一段长输出：首行 headMark、尾行 tailMark，中间用 filler 填到 length 字 */
function longOutput(length: number, headMark = 'HEAD', tailMark = 'TAIL'): string {
  const head = `${headMark}\n`
  const tail = `\n${tailMark}`
  const filler = 'x'.repeat(Math.max(0, length - head.length - tail.length))
  return head + filler + tail
}

function toolMsg(id: string, content: string): AiMessage {
  return { role: 'tool', tool_call_id: id, content }
}

function assistantWithCalls(calls: Array<{ id: string; command: string }>): AiMessage {
  return {
    role: 'assistant',
    content: '',
    tool_calls: calls.map(c => ({
      id: c.id,
      type: 'function' as const,
      function: { name: 'execute_command', arguments: JSON.stringify({ command: c.command }) }
    }))
  }
}

/** 造 n 个工具轮次（每轮一次调用+一条长输出），前面带一条 user 消息 */
function buildTurns(turns: number, outputLen: number): AiMessage[] {
  const messages: AiMessage[] = [{ role: 'user', content: '逐台巡检' }]
  for (let i = 1; i <= turns; i++) {
    messages.push(assistantWithCalls([{ id: `c${i}`, command: `check host-${i}` }]))
    messages.push(toolMsg(`c${i}`, longOutput(outputLen, `HOST${i}-HEAD`, `HOST${i}-TAIL`)))
  }
  return messages
}

describe('ageToolOutputsForRequest', () => {
  it('超过保护轮次的旧工具输出被老化：含工具名、命令要点、原始字数与首尾摘录', () => {
    const messages = buildTurns(6, 8000)
    const result = ageToolOutputsForRequest(messages)

    expect(result.agedCount).toBe(6 - TOOL_OUTPUT_AGING_KEEP_TURNS)
    expect(result.messages).not.toBe(messages)
    // 第 1 轮（最旧）被老化
    const aged = result.messages[2].content as string
    expect(aged).toContain('execute_command')
    expect(aged).toContain('check host-1')
    expect(aged).toContain('8,000')
    expect(aged).toContain('提前老化')
    expect(aged).toContain('HOST1-HEAD')
    expect(aged).toContain('HOST1-TAIL')
    expect(aged.length).toBeLessThan(1200)
    // 原数组里的消息逐字未动（历史不改）
    expect(messages[2].content).toBe(longOutput(8000, 'HOST1-HEAD', 'HOST1-TAIL'))
  })

  it('最近 3 个工具轮次的输出保持完整原文', () => {
    const messages = buildTurns(6, 8000)
    const result = ageToolOutputsForRequest(messages)
    // 第 4、5、6 轮的工具消息在副本里仍是原对象、原文
    for (const idx of [8, 10, 12]) {
      expect(result.messages[idx]).toBe(messages[idx])
      expect(result.messages[idx].content).toBe(messages[idx].content)
    }
  })

  it('工具轮次不超过保护数时不老化，返回原数组', () => {
    const messages = buildTurns(TOOL_OUTPUT_AGING_KEEP_TURNS, 8000)
    const result = ageToolOutputsForRequest(messages)
    expect(result.agedCount).toBe(0)
    expect(result.messages).toBe(messages)
  })

  it('阈值边界：恰好 1000 字不动，1001 字老化', () => {
    const atThreshold = buildTurns(5, TOOL_OUTPUT_AGING_MIN_CHARS)
    expect(ageToolOutputsForRequest(atThreshold).agedCount).toBe(0)

    const overThreshold = buildTurns(5, TOOL_OUTPUT_AGING_MIN_CHARS + 1)
    const result = ageToolOutputsForRequest(overThreshold)
    expect(result.agedCount).toBe(5 - TOOL_OUTPUT_AGING_KEEP_TURNS)
  })

  it('老化后消息结构合法：条数、角色序列、调用/结果配对都不变', () => {
    const messages = buildTurns(7, 6000)
    const result = ageToolOutputsForRequest(messages)

    expect(result.messages).toHaveLength(messages.length)
    expect(result.messages.map(m => m.role)).toEqual(messages.map(m => m.role))
    const callIds = new Set<string>()
    for (const msg of result.messages) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const call of msg.tool_calls) callIds.add(call.id)
        // assistant 消息本身不被替换（同一对象）
        expect(msg).toBe(messages[result.messages.indexOf(msg)])
      }
      if (msg.role === 'tool') {
        expect(msg.tool_call_id).toBeTruthy()
        expect(callIds.has(msg.tool_call_id as string)).toBe(true)
      }
    }
  })

  it('摘录口径：首 200 + 尾 200，中间以省略行标明字数', () => {
    const output = `HEAD\n${'H'.repeat(500)}${'M'.repeat(4000)}${'T'.repeat(500)}\nTAIL`
    const messages: AiMessage[] = [
      { role: 'user', content: 'x' },
      assistantWithCalls([{ id: 'c1', command: 'big' }]),
      toolMsg('c1', output),
      assistantWithCalls([{ id: 'c2', command: 'a' }]),
      toolMsg('c2', 'ok'),
      assistantWithCalls([{ id: 'c3', command: 'b' }]),
      toolMsg('c3', 'ok'),
      assistantWithCalls([{ id: 'c4', command: 'c' }]),
      toolMsg('c4', 'ok')
    ]
    const result = ageToolOutputsForRequest(messages)
    const aged = result.messages[2].content as string
    expect((aged.match(/H/g) ?? []).length).toBeLessThanOrEqual(200)
    expect((aged.match(/T/g) ?? []).length).toBeLessThanOrEqual(200)
    expect(aged).not.toContain('M')
    expect(aged).toContain('中间省略')
  })

  it('同一轮的多个并行工具输出都在旧区时一并老化', () => {
    const messages: AiMessage[] = [
      { role: 'user', content: '并行查' },
      assistantWithCalls([
        { id: 'p1', command: 'df -h' },
        { id: 'p2', command: 'free -m' }
      ]),
      toolMsg('p1', longOutput(5000, 'P1-HEAD', 'P1-TAIL')),
      toolMsg('p2', longOutput(5000, 'P2-HEAD', 'P2-TAIL')),
      ...buildTurns(3, 3000).slice(1)
    ]
    const result = ageToolOutputsForRequest(messages)
    expect(result.agedCount).toBe(2)
    expect(result.messages[2].content).toContain('P1-HEAD')
    expect(result.messages[3].content).toContain('P2-HEAD')
  })

  it('系统/用户/助手文本消息从不被替换', () => {
    const longText = '说'.repeat(5000)
    const messages: AiMessage[] = [
      { role: 'system', content: longText },
      { role: 'user', content: longText },
      { role: 'assistant', content: longText },
      ...buildTurns(5, 5000)
    ]
    const result = ageToolOutputsForRequest(messages)
    expect(result.messages[0]).toBe(messages[0])
    expect(result.messages[1]).toBe(messages[1])
    expect(result.messages[2]).toBe(messages[2])
  })

  it('巡检型长会话样本：组装体积显著瘦身，最近一轮输出完整可读', () => {
    // 16 台主机，每台一轮、每轮 3 条巡检命令，每条输出约 6000 字
    const messages: AiMessage[] = [{ role: 'user', content: '做市商系统逐台巡检' }]
    const perCommand: string[] = []
    for (let host = 1; host <= 16; host++) {
      const ip = `10.2.10.${179 + host}`
      messages.push(
        assistantWithCalls([
          { id: `h${host}a`, command: `ssh ${ip} df -h` },
          { id: `h${host}b`, command: `ssh ${ip} free -m` },
          { id: `h${host}c`, command: `ssh ${ip} ps aux` }
        ])
      )
      for (const suffix of ['a', 'b', 'c']) {
        const output = longOutput(6000, `${ip} ${suffix} 首行`, `${ip} ${suffix} 尾行`)
        perCommand.push(output)
        messages.push(toolMsg(`h${host}${suffix}`, output))
      }
      messages.push({ role: 'assistant', content: `第 ${host} 台检查完毕，无异常。` })
    }
    const totalChars = (list: AiMessage[]) =>
      list.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0)

    const before = totalChars(messages)
    const result = ageToolOutputsForRequest(messages)
    const after = totalChars(result.messages)
    const toolBefore = result.beforeChars
    const toolAfter = result.afterChars
    // eslint-disable-next-line no-console
    console.log(
      `巡检样本：消息总长 ${before} → ${after} 字（-${Math.round((1 - after / before) * 100)}%），` +
        `工具输出 ${toolBefore} → ${toolAfter} 字（-${Math.round((1 - toolAfter / toolBefore) * 100)}%），老化 ${result.agedCount} 条`
    )
    // 16 轮里前 13 轮的 39 条被老化
    expect(result.agedCount).toBe(39)
    expect(toolAfter).toBeLessThan(toolBefore * 0.4)
    // 最近一轮（第 16 台）的 3 条输出逐字完整
    const lastTurnOutputs = result.messages.slice(-4, -1)
    for (const msg of lastTurnOutputs) {
      expect(perCommand).toContain(msg.content)
    }
    // 原历史未被改动
    expect(totalChars(messages)).toBe(before)
  })
})

describe('Agent 侧开关（applyToolOutputAging）', () => {
  function agentWithConfig(configService: unknown): { apply: (m: AiMessage[]) => AiMessage[] } {
    const agent = Object.create(Agent.prototype) as Record<string, unknown>
    agent.services = { configService }
    return { apply: (m: AiMessage[]) => (agent as any).applyToolOutputAging(m) }
  }

  it('开关明确关闭时零变化（返回原数组）', () => {
    const messages = buildTurns(6, 8000)
    const { apply } = agentWithConfig({ isToolOutputAgingEnabled: () => false })
    expect(apply(messages)).toBe(messages)
  })

  it('配置服务缺失或未提供该开关时按不开处理（零变化）', () => {
    const messages = buildTurns(6, 8000)
    expect(agentWithConfig(undefined).apply(messages)).toBe(messages)
    expect(agentWithConfig({}).apply(messages)).toBe(messages)
  })

  it('开关打开时老化生效且不改原数组', () => {
    const messages = buildTurns(6, 8000)
    const { apply } = agentWithConfig({ isToolOutputAgingEnabled: () => true })
    const out = apply(messages)
    expect(out).not.toBe(messages)
    expect(out[2].content).toContain('提前老化')
    expect(messages[2].content).toContain('HOST1-HEAD')
    expect(messages[2].content).not.toContain('提前老化')
  })
})
