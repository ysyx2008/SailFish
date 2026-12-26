/**
 * 送压副本瘦身（B2）单元测试：只瘦身待归档段内的长工具输出，
 * 活动段与真实历史逐字不动，摘录保留工具名/命令要点/首尾内容。
 */
import { describe, it, expect } from 'vitest'
import {
  slimConversationForSummary,
  slimToolOutputText,
  SUMMARY_SLIM_MIN_CHARS,
  SUMMARY_SLIM_EXCERPT_CHARS
} from '../summary-copy'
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

function assistantWithCall(id: string, name: string, args: Record<string, unknown>): AiMessage {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  }
}

describe('slimConversationForSummary', () => {
  it('范围内的长工具输出被瘦身：含工具名、命令要点、原始字数与首尾摘录', () => {
    const output = longOutput(5000, 'df 结果首行', 'df 结果尾行')
    const conversation: AiMessage[] = [
      { role: 'user', content: '巡检一下' },
      assistantWithCall('c1', 'execute_command', { command: 'df -h' }),
      toolMsg('c1', output),
      { role: 'assistant', content: '最近一轮原文' }
    ]
    const copy = slimConversationForSummary(conversation, { fromIndex: 1, toIndex: 3 })
    const slimmed = copy[2].content
    expect(slimmed).toContain('execute_command')
    expect(slimmed).toContain('df -h')
    expect(slimmed).toContain('5,000')
    expect(slimmed).toContain('df 结果首行')
    expect(slimmed).toContain('df 结果尾行')
    // 摘录之外的正文被省掉：瘦身后远短于原文
    expect(slimmed.length).toBeLessThan(1200)
    // 原消息对象未被改动
    expect(conversation[2].content).toBe(output)
    expect(copy[2]).not.toBe(conversation[2])
  })

  it('摘录总量不超过摘录预算（首尾各半）', () => {
    const text = slimToolOutputText(longOutput(10_000), { name: 'execute_command' })
    // 指针行 + 首 200 + 省略行 + 尾 200：正文摘录部分恰为预算
    expect(text).toContain('x'.repeat(SUMMARY_SLIM_EXCERPT_CHARS / 2 - 10))
    const excerptChars = (text.match(/x/g) ?? []).length
    expect(excerptChars).toBeLessThanOrEqual(SUMMARY_SLIM_EXCERPT_CHARS)
  })

  it('短输出（阈值以下）原样保留，返回原数组', () => {
    const conversation: AiMessage[] = [
      assistantWithCall('c1', 'execute_command', { command: 'echo ok' }),
      toolMsg('c1', longOutput(SUMMARY_SLIM_MIN_CHARS))
    ]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 2 })
    expect(copy).toBe(conversation)
    expect(copy[1].content).toHaveLength(SUMMARY_SLIM_MIN_CHARS)
  })

  it('刚过阈值的输出被瘦身', () => {
    const conversation: AiMessage[] = [toolMsg('c1', longOutput(SUMMARY_SLIM_MIN_CHARS + 1))]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 1 })
    expect(copy).not.toBe(conversation)
    expect(copy[0].content.length).toBeLessThan(SUMMARY_SLIM_MIN_CHARS)
  })

  it('范围外的长工具输出逐字不动（活动段不受影响）', () => {
    const output = longOutput(8000)
    const conversation: AiMessage[] = [
      toolMsg('old', longOutput(8000, 'OLDHEAD', 'OLDTAIL')),
      { role: 'user', content: '新任务' },
      assistantWithCall('c1', 'execute_command', { command: 'uptime' }),
      toolMsg('c1', output)
    ]
    // 只瘦身下标 0..1（待归档段），下标 3 是活动段
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 1 })
    expect(copy[0].content).not.toBe(conversation[0].content)
    expect(copy[3]).toBe(conversation[3])
    expect(copy[3].content).toBe(output)
  })

  it('报错类输出：失败原因（首部）与最终报错行（尾部）都保留', () => {
    const output = [
      '命令执行失败（exit code 1）',
      'y'.repeat(4000),
      'Error: connect ECONNREFUSED 10.0.10.15:22'
    ].join('\n')
    const conversation: AiMessage[] = [
      assistantWithCall('c1', 'execute_command', { command: 'ssh 10.0.10.15 uptime' }),
      toolMsg('c1', output)
    ]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 2 })
    expect(copy[1].content).toContain('命令执行失败（exit code 1）')
    expect(copy[1].content).toContain('Error: connect ECONNREFUSED 10.0.10.15:22')
  })

  it('空输出与纯空白输出不处理', () => {
    const conversation: AiMessage[] = [toolMsg('c1', ''), toolMsg('c2', '   ')]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 2 })
    expect(copy).toBe(conversation)
  })

  it('带图片的消息：副本去掉图片数据并标注张数，原文不动', () => {
    const withImages: AiMessage = {
      role: 'user',
      content: '工具读取的图片',
      images: ['data:image/png;base64,AAA', 'data:image/png;base64,BBB'],
      _systemInjected: true
    }
    const conversation: AiMessage[] = [withImages]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 1 })
    expect(copy[0].images).toBeUndefined()
    expect(copy[0].content).toContain('2 张图片')
    expect(conversation[0].images).toHaveLength(2)
  })

  it('找不到对应工具调用时退化为通用标注，不报错', () => {
    const conversation: AiMessage[] = [toolMsg('orphan', longOutput(3000))]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 1 })
    expect(copy[0].content).toContain('3,000')
    expect(copy[0].content).toContain('HEAD')
    expect(copy[0].content).toContain('TAIL')
  })

  it('非工具消息（assistant 正文再长）不瘦身', () => {
    const conversation: AiMessage[] = [{ role: 'assistant', content: longOutput(9000) }]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 1 })
    expect(copy).toBe(conversation)
  })

  it('范围越界时按边界收敛，空范围返回原数组', () => {
    const conversation: AiMessage[] = [toolMsg('c1', longOutput(3000))]
    expect(slimConversationForSummary(conversation, { fromIndex: 5, toIndex: 9 })).toBe(conversation)
    const copy = slimConversationForSummary(conversation, { fromIndex: -3, toIndex: 99 })
    expect(copy[0].content.length).toBeLessThan(3000)
  })

  it('命令要点过长时截断到 80 字', () => {
    const longCmd = `grep -rn ${'a'.repeat(200)} /var/log`
    const conversation: AiMessage[] = [
      assistantWithCall('c1', 'execute_command', { command: longCmd }),
      toolMsg('c1', longOutput(3000))
    ]
    const copy = slimConversationForSummary(conversation, { fromIndex: 0, toIndex: 2 })
    expect(copy[1].content).toContain('…')
    expect(copy[1].content).not.toContain('a'.repeat(120))
  })

  it('巡检型样本：多步长输出的历史，副本体积降到原来的两成以下', () => {
    // 模拟巡检：20 步工具调用，每步约 8,000 字输出，待归档段全在范围内
    const conversation: AiMessage[] = [{ role: 'user', content: '对 16 台主机做盘前巡检' }]
    for (let i = 0; i < 20; i++) {
      conversation.push(assistantWithCall(`c${i}`, 'execute_command', { command: `ssh host${i} df -h` }))
      conversation.push(toolMsg(`c${i}`, longOutput(8000, `host${i} 首行`, `host${i} 尾行`)))
    }
    conversation.push({ role: 'assistant', content: '最近一轮：全部正常' })
    const before = conversation.reduce((n, m) => n + m.content.length, 0)
    const copy = slimConversationForSummary(conversation, {
      fromIndex: 1,
      toIndex: conversation.length - 1
    })
    const after = copy.reduce((n, m) => n + m.content.length, 0)
    expect(after / before).toBeLessThan(0.2)
    // 每台主机的首尾关键行仍在
    expect(copy[2].content).toContain('host0 首行')
    expect(copy[40].content).toContain('host19 尾行')
  })
})
