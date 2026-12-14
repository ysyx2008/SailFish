/**
 * 分派上下文度量夹具（可复现）：主智能体带一段 12 轮混合历史，分派两个成员干两个不同任务。
 * 对比三种口径下两个成员开局包的总输入量（口径 = 开局种子消息的 content 字符数之和；
 * 种子经 parentContextMessages 包成一条引用消息发给成员，是成员每次请求都要带上的部分）：
 * - 旧口径 all：全员全量；
 * - 统一精简档 last 3：全员最近三轮（原阶段一设想）；
 * - 按任务挑 task：第一轮 + 最近一轮 + 命中该成员任务实体的轮次。
 * 夹具特征（贴近真实巡检会话）：相关轮次不在最近三轮里，且最近的轮次里有大段无关内容。
 */
import { describe, it, expect } from 'vitest'
import { applyForkTurns } from '../sanitize-parent-messages'
import type { AiMessage } from '../../ai.service'

/** 把文本垫到约 n 字（重复填充句，不带任何任务实体） */
function pad(text: string, n: number): string {
  const filler = '这件事还在跟进中，相关同事已经知晓，后续按计划推进即可。'
  let out = text
  while (out.length < n) out += filler
  return out.slice(0, n)
}

function turn(user: string, assistant: string): AiMessage[] {
  return [
    { role: 'user', content: user },
    { role: 'assistant', content: assistant },
  ]
}

const history: AiMessage[] = [
  // 1 总交代
  ...turn('今天巡检做市商系统和行情系统两套，约束：全程只读，发现问题只记录不处置，最后汇总一份报告', '好的，按只读口径分头巡检，最后汇总'),
  // 2 成员甲相关（数据库）
  ...turn('做市商数据库在 10.2.10.180 和 10.2.10.181，主备，查 MogDB 复制状态', 'MogDB 主备复制正常，备库延迟 0 秒'),
  // 3 成员乙相关（行情网关）
  ...turn('行情网关 hq-gateway 的配置在 /etc/hq/gateway.conf，看一下 7709 端口监听', 'hq-gateway 在 7709 端口监听正常'),
  // 4-5 无关
  ...turn('顺手把上周的会议纪要整理一下发我', pad('纪要整理好了，要点如下：', 500)),
  // 6 成员甲相关（表膨胀）
  ...turn('再看做市商的 trans_last_sno 表，膨胀率上次到 98.3% 了', 'trans_last_sno 现在膨胀 98.3%，需要关注'),
  // 7-8 无关
  ...turn('下个月培训安排出来了吗', pad('培训安排已经出来了：', 450)),
  // 9 成员乙相关（license）
  ...turn('行情那边的 license 什么时候到期', '行情系统 license 到期日 2026-12-31'),
  // 10 无关
  ...turn('我的年假还剩几天', pad('年假余额查询结果：', 450)),
  // 11-12 无关且长（最近轮次里的无关大段内容）
  ...turn('办公楼搬迁方案再讨论一下', pad('搬迁方案要点：', 1700)),
  ...turn('打印机供应商也要换，你怎么看', pad('供应商对比如下：', 1700)),
  // 13 最近一轮（派人）
  ...turn('现在开始今天的正式巡检，两个人分头做', '好，开始派人'),
]

const TASK_A = '巡检做市商数据库：核对 10.2.10.180 与 10.2.10.181 的 MogDB 复制状态，并复查 trans_last_sno 的膨胀情况'
const TASK_B = '巡检行情网关：核对 hq-gateway 的监听，并确认 license 到期日'

function chars(messages: AiMessage[]): number {
  return messages.reduce((sum, m) => sum + (m.content || '').length, 0)
}

function text(messages: AiMessage[]): string {
  return messages.map(m => m.content).join('\n')
}

describe('分派上下文度量（三口径对照）', () => {
  it('按任务挑 < 统一精简档 < 全量，且各自任务信息不丢', () => {
    const allTotal = chars(applyForkTurns(history, { kind: 'all' }, TASK_A)) + chars(applyForkTurns(history, { kind: 'all' }, TASK_B))
    const lastA = applyForkTurns(history, { kind: 'last', n: 3 }, TASK_A)
    const lastB = applyForkTurns(history, { kind: 'last', n: 3 }, TASK_B)
    const lastTotal = chars(lastA) + chars(lastB)
    const taskA = applyForkTurns(history, { kind: 'task' }, TASK_A)
    const taskB = applyForkTurns(history, { kind: 'task' }, TASK_B)
    const taskTotal = chars(taskA) + chars(taskB)

    // eslint-disable-next-line no-console
    console.log(`[measure] seed chars: all=${allTotal}, last3=${lastTotal}, task=${taskTotal} (A=${chars(taskA)}, B=${chars(taskB)})`)

    expect(taskTotal).toBeLessThan(lastTotal)
    expect(lastTotal).toBeLessThan(allTotal)

    // 按任务挑：两个包不同，各自的关键事实都在
    expect(text(taskA)).not.toBe(text(taskB))
    expect(text(taskA)).toContain('10.2.10.180')
    expect(text(taskA)).toContain('trans_last_sno')
    expect(text(taskA)).not.toContain('hq-gateway')
    expect(text(taskB)).toContain('hq-gateway')
    expect(text(taskB)).toContain('2026-12-31')
    expect(text(taskB)).not.toContain('trans_last_sno')
    // 共同核心：总交代（只读约束）在两个包里都在
    expect(text(taskA)).toContain('全程只读')
    expect(text(taskB)).toContain('全程只读')

    // 统一精简档的代价：最近三轮里没有甲的关键事实（说明它省的是信息，不只是体积）
    expect(text(lastA)).not.toContain('trans_last_sno')
    expect(text(lastA)).not.toContain('10.2.10.180')
  })
})
