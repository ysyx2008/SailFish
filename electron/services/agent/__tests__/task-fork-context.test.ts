import { describe, it, expect } from 'vitest'
import { buildTaskForkContext, extractTaskEntities, splitForkTurns } from '../task-fork-context'
import type { AiMessage } from '../../ai.service'

function turn(user: string, assistant: string): AiMessage[] {
  return [
    { role: 'user', content: user },
    { role: 'assistant', content: assistant },
  ]
}

const history: AiMessage[] = [
  ...turn('今天巡检做市商系统和行情系统，约束：全程只读，只记录不处置', '好的，按只读口径来'),
  ...turn('做市商数据库在 10.2.10.180 和 10.2.10.181，查 MogDB 复制状态', 'MogDB 主备复制正常'),
  ...turn('行情网关 hq-gateway 的配置在 /etc/hq/gateway.conf', '已确认配置文件'),
  ...turn('顺手整理一下上周的会议纪要', '纪要整理好了'),
  ...turn('再看做市商的 trans_last_sno 表膨胀', 'trans_last_sno 膨胀 98.3%'),
  ...turn('现在开始今天的正式巡检，分头做', '好，开始派人'),
]

describe('extractTaskEntities', () => {
  it('抽 IP、路径、标识符、版本号、引号专名；通用词不进', () => {
    const entities = extractTaskEntities('核对 10.2.10.180 的 MogDB 状态，看 /etc/hq/gateway.conf 和 trans_last_sno，版本 5.0.8，「做市商」优先')
    expect(entities).toContain('10.2.10.180')
    expect(entities).toContain('/etc/hq/gateway.conf')
    expect(entities).toContain('MogDB')
    expect(entities).toContain('trans_last_sno')
    expect(entities).toContain('5.0.8')
    expect(entities).toContain('做市商')
    expect(entities.map(e => e.toLowerCase())).not.toContain('the')
  })

  it('短标识符按边界匹配：mog 不会命中 MogDB 内部', () => {
    const cleaned: AiMessage[] = [
      ...turn('总交代：巡检两套系统', '好'),
      ...turn('看看 MogDB 的状态', '正常'),
      ...turn('别的杂事一堆', '嗯'),
      ...turn('还有别的杂事', '嗯'),
      ...turn('开始派人', '好'),
    ]
    const picked = buildTaskForkContext(cleaned, '看一下 mog 工具')
    const text = picked.map(m => m.content).join('\n')
    expect(text).not.toContain('MogDB')
  })
})

describe('buildTaskForkContext', () => {
  it('第一轮和最近一轮必带，命中实体的轮次带上，没命中的不带', () => {
    const picked = buildTaskForkContext(history, '巡检做市商数据库：核对 10.2.10.180 的 MogDB 复制，并复查 trans_last_sno')
    const text = picked.map(m => m.content).join('\n')
    expect(text).toContain('全程只读') // 第一轮（总交代）
    expect(text).toContain('现在开始今天的正式巡检') // 最近一轮
    expect(text).toContain('10.2.10.180') // 命中
    expect(text).toContain('trans_last_sno') // 命中
    expect(text).not.toContain('hq-gateway') // 没命中
    expect(text).not.toContain('会议纪要') // 没命中
  })

  it('两个任务不同，包就不同；各自任务的信息不丢', () => {
    const a = buildTaskForkContext(history, '核对 10.2.10.180 的 MogDB 与 trans_last_sno')
    const b = buildTaskForkContext(history, '核对 hq-gateway 的 /etc/hq/gateway.conf')
    const aText = a.map(m => m.content).join('\n')
    const bText = b.map(m => m.content).join('\n')
    expect(aText).not.toBe(bText)
    expect(aText).toContain('trans_last_sno')
    expect(aText).not.toContain('hq-gateway')
    expect(bText).toContain('hq-gateway')
    expect(bText).not.toContain('trans_last_sno')
  })

  it('任务文本相同，包就相同', () => {
    const task = '核对 10.2.10.180 的 MogDB 与 trans_last_sno'
    expect(buildTaskForkContext(history, task)).toEqual(buildTaskForkContext(history, task))
  })

  it('抽不出实体时退化为第一轮 + 最近三轮', () => {
    const picked = buildTaskForkContext(history, '嗯')
    const text = picked.map(m => m.content).join('\n')
    expect(text).toContain('全程只读')
    expect(text).toContain('trans_last_sno') // 最近三轮里有
    expect(text).not.toContain('10.2.10.180') // 第四轮不在最近三轮、又没命中
  })

  it('轮次太少（≤3）时全带', () => {
    const short = [...turn('一', '1'), ...turn('二', '2'), ...turn('三', '3')]
    expect(buildTaskForkContext(short, '毫不相关的任务 zzz999')).toEqual(short)
  })

  it('splitForkTurns 按用户原话切轮', () => {
    expect(splitForkTurns(history)).toHaveLength(6)
  })
})
