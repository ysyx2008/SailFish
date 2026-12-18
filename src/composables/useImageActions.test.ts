import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key
  })
}))

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock('./useToast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args)
  }
}))

import {
  dataUrlToBlob,
  extractGifSource,
  inferFormat,
  isGifBytes,
  useImageActions
} from './useImageActions'

// 合法 2 帧 GIF89a
const GIF_BASE64 =
  'R0lGODlhAgACAIABAP8AAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQBCgABACwAAAAAAgACAAACA4SPVwAh+QQBCgABACwAAAAAAgACAAACA5QPVgA7'
const GIF_DATA_URL = `data:image/gif;base64,${GIF_BASE64}`
const GIF_BYTES = Uint8Array.from(Buffer.from(GIF_BASE64, 'base64'))
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('useImageActions helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('isGifBytes 正确区分 GIF 与非 GIF', () => {
    expect(isGifBytes(GIF_BYTES)).toBe(true)
    expect(isGifBytes(new TextEncoder().encode('GIF87a1234567'))).toBe(true)
    expect(isGifBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe(false)
    expect(isGifBytes(new Uint8Array([0x47, 0x49, 0x46]))).toBe(false)
  })

  it('inferFormat 同时支持 data URL 与 sft-local:// 等路径扩展名', () => {
    expect(inferFormat(GIF_DATA_URL)).toEqual({ mime: 'image/gif', ext: 'gif' })
    expect(inferFormat('sft-local://history-image/2026-12-19/s1/step-0.gif')).toEqual({
      mime: 'image/gif',
      ext: 'gif'
    })
    expect(inferFormat('https://example.com/a.jpg?token=1')).toEqual({
      mime: 'image/jpeg',
      ext: 'jpg'
    })
  })

  it('dataUrlToBlob 保留非 base64 SVG 中含逗号的正文', async () => {
    const svg = '<svg width="10" height="10" viewBox="0,0,10,10"></svg>'
    const blob = dataUrlToBlob(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
    expect(await blob.text()).toBe(svg)
  })

  it('extractGifSource 从 data:image/gif 提取原始 GIF 字节且跳过 PNG data URL', async () => {
    const gif = await extractGifSource(GIF_DATA_URL)
    expect(gif).not.toBeNull()
    expect(new Uint8Array(gif!.buffer)).toEqual(GIF_BYTES)

    const png = await extractGifSource(PNG_DATA_URL)
    expect(png).toBeNull()
  })

  it('extractGifSource 从 sft-local:// 历史图 URL 拉取并按魔数识别 GIF', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(GIF_BYTES, { status: 200, headers: { 'content-type': 'image/gif' } })
    )
    const gif = await extractGifSource('sft-local://history-image/2026-12-19/abc/step-0.gif')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(gif).not.toBeNull()
    expect(new Uint8Array(gif!.buffer)).toEqual(GIF_BYTES)
  })

  it('extractGifSource 拒绝后缀为 .gif 但实际内容是 PNG 的伪装文件', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { status: 200 })
    )
    const gif = await extractGifSource('sft-local://history-image/2026-12-19/abc/fake.gif')
    expect(gif).toBeNull()
  })
})

describe('useImageActions copyImage & saveImageAs (GIF)', () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    toastSuccess.mockReset()
    toastError.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalWindow === undefined) {
      // @ts-expect-error restore node global
      delete globalThis.window
    } else {
      globalThis.window = originalWindow
    }
  })

  it('copyImage 对 GIF 直传原始 GIF 字节给 writeImageToClipboard，不经过 canvas', async () => {
    const writeImageToClipboard = vi.fn().mockResolvedValue(undefined)
    globalThis.window = {
      electronAPI: { writeImageToClipboard }
    } as unknown as Window & typeof globalThis

    const { copyImage } = useImageActions()
    await copyImage(GIF_DATA_URL)

    expect(writeImageToClipboard).toHaveBeenCalledTimes(1)
    const passed = writeImageToClipboard.mock.calls[0][0] as ArrayBuffer
    expect(new Uint8Array(passed)).toEqual(GIF_BYTES)
    expect(toastSuccess).toHaveBeenCalledWith('ai.imageMenu.copySuccess')
  })

  it('copyImage 对已外化的 sft-local:// GIF 同样直传原始动图字节', async () => {
    const writeImageToClipboard = vi.fn().mockResolvedValue(undefined)
    globalThis.window = {
      electronAPI: { writeImageToClipboard }
    } as unknown as Window & typeof globalThis
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(GIF_BYTES, { status: 200, headers: { 'content-type': 'image/gif' } })
    )

    const { copyImage } = useImageActions()
    await copyImage('sft-local://history-image/2026-12-19/s1/anim-0.gif')

    expect(writeImageToClipboard).toHaveBeenCalledTimes(1)
    const passed = writeImageToClipboard.mock.calls[0][0] as ArrayBuffer
    expect(new Uint8Array(passed)).toEqual(GIF_BYTES)
  })

  it('saveImageAs 对 GIF 把 gif 放在第一默认 filter 并传入完整原始 GIF buffer', async () => {
    const saveImageWithDialog = vi.fn().mockResolvedValue({ saved: true, filename: 'image-1.gif' })
    globalThis.window = {
      electronAPI: { saveImageWithDialog }
    } as unknown as Window & typeof globalThis

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-gif')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const { saveImageAs } = useImageActions()
    await saveImageAs(GIF_DATA_URL, { defaultName: 'cat' })

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-gif')
    expect(saveImageWithDialog).toHaveBeenCalledTimes(1)
    const payload = saveImageWithDialog.mock.calls[0][0]
    expect(payload.defaultName).toMatch(/^cat-\d+$/)
    expect(payload.filters[0]).toEqual({
      label: 'ai.imageMenu.filterGif',
      extensions: ['gif']
    })
    expect(new Uint8Array(payload.buffers.gif as ArrayBuffer)).toEqual(GIF_BYTES)
    expect(toastSuccess).toHaveBeenCalledWith('ai.imageMenu.saveSuccess')
  })
})
