// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h } from 'vue'
import { MAX_RECORDING_DURATION_SEC, useSpeechRecognition } from '../useSpeechRecognition'

function mountComposable<T>(factory: () => T): { api: T; unmount: () => void } {
  let api!: T
  const root = document.createElement('div')
  const app = createApp(defineComponent({
    setup() {
      api = factory()
      return () => h('div')
    },
  }))
  app.mount(root)
  return { api, unmount: () => app.unmount() }
}

describe('useSpeechRecognition 60 秒上限控制', () => {
  let audioProcessCallback: ((e: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null
  const transcribeMock = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    audioProcessCallback = null
    transcribeMock.mockReset()
    transcribeMock.mockResolvedValue({ success: true, result: { text: '测试识别结果' } })

    ;(window as any).electronAPI = {
      speech: {
        getModelInfo: vi.fn().mockResolvedValue({ available: true }),
        isReady: vi.fn().mockResolvedValue(true),
        initialize: vi.fn().mockResolvedValue({ success: true }),
        transcribe: transcribeMock,
        getStatus: vi.fn().mockResolvedValue({ initialized: true, modelLoaded: true, modelId: 'paraformer' }),
      },
    }

    const fakeTrack = { stop: vi.fn() }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'audioinput' }]),
        getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [fakeTrack] }),
      },
    })

    class FakeAudioContext {
      sampleRate = 16000
      destination = {}
      createMediaStreamSource() {
        return { connect: vi.fn() }
      }
      createScriptProcessor() {
        const node: any = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: any) {
            audioProcessCallback = fn
          },
          get onaudioprocess() {
            return audioProcessCallback
          },
        }
        return node
      }
      close() {
        return Promise.resolve()
      }
    }

    ;(globalThis as any).AudioContext = FakeAudioContext
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('录音满 60 秒时自动停止并触发 onMaxDurationStop 回调', async () => {
    expect(MAX_RECORDING_DURATION_SEC).toBe(60)
    const onMaxDurationStop = vi.fn()
    const { api, unmount } = mountComposable(() => useSpeechRecognition({ onMaxDurationStop }))

    const started = await api.startRecording()
    expect(started).toBe(true)
    expect(api.isRecording.value).toBe(true)
    expect(api.recordingDuration.value).toBe(0)

    // 模拟采集到一小段音频
    audioProcessCallback?.({
      inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.1) },
    })

    // 推进到 30 秒，仍在录音且计时更新
    await vi.advanceTimersByTimeAsync(30_000)
    expect(api.isRecording.value).toBe(true)
    expect(api.recordingDuration.value).toBe(30)
    expect(onMaxDurationStop).not.toHaveBeenCalled()

    // 推进到 60 秒，自动停止并回调识别结果
    await vi.advanceTimersByTimeAsync(30_250)
    expect(api.isRecording.value).toBe(false)
    expect(api.recordingDuration.value).toBe(0)
    expect(transcribeMock).toHaveBeenCalledTimes(1)
    expect(onMaxDurationStop).toHaveBeenCalledWith({ text: '测试识别结果' })

    unmount()
  })

  it('采样数据超过 60 秒时在送入 IPC 前截断至 60 秒上限', async () => {
    const { api, unmount } = mountComposable(() => useSpeechRecognition())

    await api.startRecording()
    // 注入 70 秒采样（70 * 16000 = 1,120,000）
    audioProcessCallback?.({
      inputBuffer: { getChannelData: () => new Float32Array(16000 * 70).fill(0.2) },
    })

    await api.stopRecording()
    expect(transcribeMock).toHaveBeenCalledTimes(1)
    const sentAudio = transcribeMock.mock.calls[0][0] as number[]
    expect(sentAudio.length).toBe(16000 * 60)

    unmount()
  })
})
