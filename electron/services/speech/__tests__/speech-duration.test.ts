import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp',
  },
  utilityProcess: {
    fork: vi.fn(),
  },
}))

import { clampAudioToMaxDuration, MAX_TRANSCRIBE_DURATION_SEC } from '../index'

describe('speech 时长上限兜底', () => {
  it('最长时长常量为 60 秒', () => {
    expect(MAX_TRANSCRIBE_DURATION_SEC).toBe(60)
  })

  it('未超过 60 秒的音频原样返回', () => {
    const samples = new Float32Array(16000 * 30)
    const { audio, truncated } = clampAudioToMaxDuration(samples, 16000)
    expect(truncated).toBe(false)
    expect(audio.length).toBe(16000 * 30)
  })

  it('恰好 60 秒的音频不截断', () => {
    const samples = new Float32Array(16000 * 60)
    const { audio, truncated } = clampAudioToMaxDuration(samples, 16000)
    expect(truncated).toBe(false)
    expect(audio.length).toBe(16000 * 60)
  })

  it('超过 60 秒的音频截断至前 60 秒采样', () => {
    const samples = new Float32Array(16000 * 180)
    samples[0] = 0.25
    samples[16000 * 60 - 1] = 0.75
    const { audio, truncated } = clampAudioToMaxDuration(samples, 16000)
    expect(truncated).toBe(true)
    expect(audio.length).toBe(16000 * 60)
    expect(audio[0]).toBe(0.25)
    expect(audio[audio.length - 1]).toBe(0.75)
  })
})
