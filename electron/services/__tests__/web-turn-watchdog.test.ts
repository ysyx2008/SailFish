/**
 * 回合看门狗判定逻辑测试（纯逻辑、显式时间戳驱动）：
 * - 静默超过阈值判挂死；有进展则顺延；
 * - 工具在飞时有赛跑上限+宽限保护，阈值配小了也不误杀合法长工具；
 * - 等用户（确认待决 / ask_user 未答）冻结静默计时；
 * - 假进展：同动作同结果连续重复先提醒后收尾，同报错阈值更低；
 *   模式一断计数清零；同一步的重复更新不重复计数。
 */

import { describe, it, expect } from 'vitest'
import {
  TurnProgressWatchdog,
  STUCK_REPEAT_NUDGE_THRESHOLD,
  STUCK_REPEAT_WRAPUP_THRESHOLD,
  STUCK_ERROR_NUDGE_THRESHOLD,
  STUCK_ERROR_WRAPUP_THRESHOLD
} from '../web-turn-watchdog'
import { TOOL_EXECUTION_TIMEOUT_MS } from '../agent/tool-timeout'

const MIN = 60_000

function toolStep(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    type: 'tool_call',
    toolName: 'read_file',
    toolArgs: { path: '/tmp/a.txt' },
    ...overrides
  }
}

function finishedStep(id: string, overrides: Record<string, unknown> = {}) {
  return toolStep(id, { toolResult: 'file content', success: true, isStreaming: false, ...overrides })
}

describe('TurnProgressWatchdog 静默判定', () => {
  it('no stall before the threshold, wrapup after it', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    expect(wd.checkSilence(14 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    expect(wd.checkSilence(15 * MIN + 1, 15 * MIN)).toEqual({ action: 'wrapup', reason: 'silence' })
  })

  it('any step event counts as progress and postpones the deadline', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    wd.observeStep({ id: 'm1', type: 'message', content: 'hi' }, 10 * MIN)
    expect(wd.checkSilence(24 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    expect(wd.checkSilence(25 * MIN + 1, 15 * MIN)).toEqual({ action: 'wrapup', reason: 'silence' })
  })

  it('does not judge before startTurn / after endTurn', () => {
    const wd = new TurnProgressWatchdog()
    expect(wd.checkSilence(999 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    wd.startTurn(0)
    wd.endTurn()
    expect(wd.checkSilence(999 * MIN, 15 * MIN)).toEqual({ action: 'none' })
  })

  it('an in-flight tool is protected by its race window even with a small configured threshold', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    // 工具在 t=10s 开始执行，此后无任何事件；阈值配成 120 秒
    wd.observeStep(toolStep('t1', { isStreaming: true }), 10_000)
    // 静默已 190 秒 > 120 秒阈值，但工具仍在合法窗口（600 秒赛跑 + 60 秒宽限）内
    expect(wd.checkSilence(200_000, 120_000)).toEqual({ action: 'none' })
    // 超过工具合法窗口仍无结果事件 → 结果事件本身丢了，判挂死
    const beyond = 10_000 + TOOL_EXECUTION_TIMEOUT_MS + 60_000 + 1
    expect(wd.checkSilence(beyond, 120_000)).toEqual({ action: 'wrapup', reason: 'silence' })
  })

  it('a finished tool no longer extends the deadline', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    wd.observeStep(toolStep('t1', { isStreaming: true }), 0)
    wd.observeStep(finishedStep('t1'), 30_000)
    // 最后进展在 30 秒处，阈值 120 秒 → 150 秒后判挂死
    expect(wd.checkSilence(150_001, 120_000)).toEqual({ action: 'wrapup', reason: 'silence' })
  })
})

describe('TurnProgressWatchdog 等用户冻结', () => {
  it('pending tool confirmation freezes the silence clock', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    wd.setConfirmPending(true, 5 * MIN)
    expect(wd.awaitingUser).toBe(true)
    expect(wd.checkSilence(60 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    wd.setConfirmPending(false, 61 * MIN)
    expect(wd.awaitingUser).toBe(false)
    // 确认解除后从解除时刻重新计静默
    expect(wd.checkSilence(61 * MIN + 14 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    expect(wd.checkSilence(61 * MIN + 15 * MIN + 1, 15 * MIN)).toEqual({ action: 'wrapup', reason: 'silence' })
  })

  it('an unsettled asking step freezes the clock until it settles', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    wd.observeStep({ id: 'a1', type: 'asking', askingStatus: 'waiting' }, 1 * MIN)
    expect(wd.awaitingUser).toBe(true)
    expect(wd.checkSilence(60 * MIN, 15 * MIN)).toEqual({ action: 'none' })
    wd.observeStep({ id: 'a1', type: 'asking', askingStatus: 'received' }, 61 * MIN)
    expect(wd.awaitingUser).toBe(false)
    expect(wd.checkSilence(61 * MIN + 15 * MIN + 1, 15 * MIN)).toEqual({ action: 'wrapup', reason: 'silence' })
  })
})

describe('TurnProgressWatchdog 假进展判定', () => {
  it('same action + same result: nudge at the nudge threshold, wrapup at the wrapup threshold, nudge only once', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    const verdicts = []
    for (let i = 1; i <= STUCK_REPEAT_WRAPUP_THRESHOLD; i++) {
      verdicts.push(wd.observeStep(finishedStep(`s${i}`), i * 1000))
    }
    for (let i = 0; i < STUCK_REPEAT_NUDGE_THRESHOLD - 1; i++) {
      expect(verdicts[i]).toEqual({ action: 'none' })
    }
    expect(verdicts[STUCK_REPEAT_NUDGE_THRESHOLD - 1]).toEqual({
      action: 'nudge', reason: 'stuck_repeat', toolName: 'read_file'
    })
    // 提醒过一次后不再重复提醒
    for (let i = STUCK_REPEAT_NUDGE_THRESHOLD; i < STUCK_REPEAT_WRAPUP_THRESHOLD - 1; i++) {
      expect(verdicts[i]).toEqual({ action: 'none' })
    }
    expect(verdicts[STUCK_REPEAT_WRAPUP_THRESHOLD - 1]).toEqual({ action: 'wrapup', reason: 'stuck_repeat' })
  })

  it('same action + same error uses the lower error thresholds', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    const errStep = (id: string) => finishedStep(id, { toolResult: '', success: false, error: 'boom' })
    const verdicts = []
    for (let i = 1; i <= STUCK_ERROR_WRAPUP_THRESHOLD; i++) {
      verdicts.push(wd.observeStep(errStep(`e${i}`), i * 1000))
    }
    expect(verdicts[STUCK_ERROR_NUDGE_THRESHOLD - 1]).toEqual({
      action: 'nudge', reason: 'stuck_error', toolName: 'read_file'
    })
    expect(verdicts[STUCK_ERROR_WRAPUP_THRESHOLD - 1]).toEqual({ action: 'wrapup', reason: 'stuck_error' })
  })

  it('a different action or a different result breaks the run', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    for (let i = 1; i < STUCK_REPEAT_NUDGE_THRESHOLD; i++) {
      expect(wd.observeStep(finishedStep(`s${i}`), i * 1000)).toEqual({ action: 'none' })
    }
    // 换一个结果 → 连续段清零，之后重新计数，不会误触提醒
    wd.observeStep(finishedStep('sx', { toolResult: 'different content' }), 10_000)
    for (let i = 1; i < STUCK_REPEAT_NUDGE_THRESHOLD; i++) {
      expect(wd.observeStep(finishedStep(`r${i}`), 20_000 + i * 1000)).toEqual({ action: 'none' })
    }
    expect(wd.observeStep(finishedStep('sz'), 30_000)).toEqual({
      action: 'nudge', reason: 'stuck_repeat', toolName: 'read_file'
    })
  })

  it('the same finished step observed twice is only counted once', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    const step = finishedStep('dup')
    expect(wd.observeStep(step, 1000)).toEqual({ action: 'none' })
    expect(wd.observeStep(step, 2000)).toEqual({ action: 'none' })
    // 再来 2 次同款也只是累计到 3，不到提醒阈值 4
    expect(wd.observeStep(finishedStep('d2'), 3000)).toEqual({ action: 'none' })
    expect(wd.observeStep(finishedStep('d3'), 4000)).toEqual({ action: 'none' })
    expect(wd.observeStep(finishedStep('d4'), 5000)).toEqual({
      action: 'nudge', reason: 'stuck_repeat', toolName: 'read_file'
    })
  })

  it('streaming updates of a tool step are not finishes', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    for (let i = 0; i < STUCK_REPEAT_WRAPUP_THRESHOLD + 2; i++) {
      const v = wd.observeStep(toolStep('streamy', { isStreaming: true, content: `partial ${i}` }), i * 1000)
      expect(v).toEqual({ action: 'none' })
    }
  })

  it('resets nudgedKey after a different step breaks the streak so a later repeat still nudges first', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    for (let i = 1; i < STUCK_REPEAT_NUDGE_THRESHOLD; i++) {
      expect(wd.observeStep(finishedStep(`a${i}`), i * 1000)).toEqual({ action: 'none' })
    }
    expect(wd.observeStep(finishedStep('a-nudge'), 10_000)).toEqual({
      action: 'nudge', reason: 'stuck_repeat', toolName: 'read_file'
    })
    // 插入不同步骤打断连续段
    expect(wd.observeStep(finishedStep('other', { toolResult: 'new progress' }), 11_000)).toEqual({ action: 'none' })
    // 再次进入旧指纹重复段，应再次先 nudge 而非跳过提醒
    for (let i = 1; i < STUCK_REPEAT_NUDGE_THRESHOLD; i++) {
      expect(wd.observeStep(finishedStep(`b${i}`), 20_000 + i * 1000)).toEqual({ action: 'none' })
    }
    expect(wd.observeStep(finishedStep('b-nudge'), 30_000)).toEqual({
      action: 'nudge', reason: 'stuck_repeat', toolName: 'read_file'
    })
  })

  it('honors per-tool extended executionTimeoutMs for long-running tools in flight', () => {
    const wd = new TurnProgressWatchdog()
    wd.startTurn(0)
    // 声明 30 分钟工具超时（如大文件 sftp_put）
    wd.observeStep(toolStep('sftp-long', { isStreaming: true }), 1_000, 30 * 60_000)
    // 超过默认 15 分钟静默阈值，但仍在 30 分钟 + 60 秒宽限内 → 不误杀
    expect(wd.checkSilence(20 * 60_000, 15 * 60_000)).toEqual({ action: 'none' })
    // 超过 30 分钟 + 60 秒宽限 → 判静默收尾
    expect(wd.checkSilence(32 * 60_000, 15 * 60_000)).toEqual({ action: 'wrapup', reason: 'silence' })
  })
})
