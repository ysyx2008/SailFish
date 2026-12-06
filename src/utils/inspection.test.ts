import { describe, it, expect } from 'vitest'
import {
  evaluateInspectionCheck,
  diffInspectionRuns,
  sortInspectionDiff,
  summarizeInspectionRun,
  truncateInspectionOutput,
  inspectionOutputExcerpt,
  type InspectionRun,
  type InspectionCheck,
} from './inspection'

const check: InspectionCheck = {
  id: 'c1',
  name: '磁盘',
  command: 'df -h / | tail -1',
  expectContains: '/dev/',
  expectNotContains: '100%',
  expectNonEmpty: true,
}

function run(hosts: Array<{ sessionId: string; sessionName: string; host: string; status: 'pass' | 'fail' | 'error'; output: string; checkId?: string; checkName?: string }>): InspectionRun {
  return {
    id: 'r1',
    templateId: 't1',
    templateName: '盘前巡检',
    startedAt: 1,
    finishedAt: 2,
    hosts: hosts.map(h => ({
      sessionId: h.sessionId,
      sessionName: h.sessionName,
      host: h.host,
      results: [{
        checkId: h.checkId || 'c1',
        checkName: h.checkName || '磁盘',
        status: h.status,
        output: h.output,
        durationMs: 10,
      }],
    })),
  }
}

describe('evaluateInspectionCheck', () => {
  it('命中期望关键字且无禁用关键字时通过', () => {
    expect(evaluateInspectionCheck(check, '/dev/sda1  50% /')).toBe('pass')
  })
  it('缺期望关键字时不通过', () => {
    expect(evaluateInspectionCheck(check, 'tmpfs  50% /')).toBe('fail')
  })
  it('出现禁用关键字时不通过', () => {
    expect(evaluateInspectionCheck(check, '/dev/sda1  100% /')).toBe('fail')
  })
  it('输出为空时不通过', () => {
    expect(evaluateInspectionCheck(check, '   \n')).toBe('fail')
  })
  it('无判定规则时只要有输出就通过', () => {
    expect(evaluateInspectionCheck({ id: 'c', name: 'x', command: 'uptime' }, 'ok')).toBe('pass')
  })
})

describe('diffInspectionRuns', () => {
  it('首次跑无上一轮时不标任何差异（基线）', () => {
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'ok' }])
    expect(diffInspectionRuns(null, next)).toEqual([])
  })
  it('状态翻转被标出', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: '/dev/sda1 50%' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: '/dev/sda1 100%' }])
    const diff = diffInspectionRuns(prev, next)
    expect(diff).toHaveLength(1)
    expect(diff[0].kind).toBe('status-changed')
    expect(diff[0].prevStatus).toBe('pass')
    expect(diff[0].nextStatus).toBe('fail')
  })
  it('状态不变但输出变了被标出', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'up 10 days' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'up 11 days' }])
    const diff = diffInspectionRuns(prev, next)
    expect(diff).toHaveLength(1)
    expect(diff[0].kind).toBe('output-changed')
  })
  it('完全一致时不标', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'same' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'same' }])
    expect(diffInspectionRuns(prev, next)).toEqual([])
  })
  it('新增主机/检查项与消失项都被标出', () => {
    const prev = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's2', sessionName: '主机2', host: '10.0.10.15', status: 'pass', output: 'b' },
    ])
    const next = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's3', sessionName: '主机3', host: '10.0.10.16', status: 'pass', output: 'c' },
    ])
    const diff = diffInspectionRuns(prev, next)
    expect(diff.map(d => d.kind).sort()).toEqual(['added', 'removed'])
  })
  it('排序：状态翻转排在输出变化前面', () => {
    const prev = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'x', checkId: 'c2', checkName: '乙' },
    ])
    const next = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a2', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: 'x', checkId: 'c2', checkName: '乙' },
    ])
    const sorted = sortInspectionDiff(diffInspectionRuns(prev, next))
    expect(sorted[0].kind).toBe('status-changed')
    expect(sorted[1].kind).toBe('output-changed')
  })
})

describe('summarizeInspectionRun', () => {
  it('统计通过/失败/异常与主机数', () => {
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's2', sessionName: '主机2', host: '10.0.10.15', status: 'fail', output: 'b' },
      { sessionId: 's3', sessionName: '主机3', host: '10.0.10.16', status: 'error', output: '' },
    ])
    expect(summarizeInspectionRun(r, 2)).toEqual({ total: 3, pass: 1, fail: 1, error: 1, hostCount: 3, changedCount: 2 })
  })
})

describe('truncateInspectionOutput / excerpt', () => {
  it('超长输出截断并注明原长度', () => {
    const out = truncateInspectionOutput('x'.repeat(5000))
    expect(out.length).toBeLessThan(5000)
    expect(out).toContain('5000')
  })
  it('摘要取首个非空行', () => {
    expect(inspectionOutputExcerpt('\n  \nfirst line\nsecond')).toBe('first line')
  })
})
