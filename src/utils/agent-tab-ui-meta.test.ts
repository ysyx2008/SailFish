import { describe, expect, it } from 'vitest'
import { resolveProactiveAlertBehavior } from './agent-tab-ui-meta'

describe('resolveProactiveAlertBehavior', () => {
  it('人在联络页且窗口聚焦：不弹条幅、不响提示音', () => {
    expect(resolveProactiveAlertBehavior({ onCompanionPage: true, windowFocused: true }))
      .toEqual({ showToast: false, playCue: false })
  })

  it('停在联络页但窗口失焦：不弹条幅，提示音照常响', () => {
    expect(resolveProactiveAlertBehavior({ onCompanionPage: true, windowFocused: false }))
      .toEqual({ showToast: false, playCue: true })
  })

  it('切到其他页面（不论是否聚焦）：弹条幅且响提示音', () => {
    expect(resolveProactiveAlertBehavior({ onCompanionPage: false, windowFocused: true }))
      .toEqual({ showToast: true, playCue: true })
    expect(resolveProactiveAlertBehavior({ onCompanionPage: false, windowFocused: false }))
      .toEqual({ showToast: true, playCue: true })
  })

  it('已经提醒过的原文补发（alreadyAlerted）：条幅和提示音都不重复触发', () => {
    expect(resolveProactiveAlertBehavior({ alreadyAlerted: true, onCompanionPage: false, windowFocused: false }))
      .toEqual({ showToast: false, playCue: false })
  })
})
