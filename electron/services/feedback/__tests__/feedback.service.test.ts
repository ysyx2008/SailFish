import { describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  FeedbackService,
  MAX_FEEDBACK_SCREENSHOTS,
  MAX_SINGLE_SCREENSHOT_BYTES,
  buildFeedbackFallbackText,
  buildOfflineFeedbackMarkdown,
  estimateBase64Bytes,
  sanitizeScreenshotName,
  type FeedbackDiagnosticsSource,
} from '../feedback.service'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function createMockDiagnostics(): FeedbackDiagnosticsSource {
  return {
    collectEnv: vi.fn().mockResolvedValue({
      appVersion: '11.17.0',
      platform: 'darwin',
      osRelease: '25.6.0',
      arch: 'arm64',
      totalMemoryMb: 16384,
      gpuStatus: 'webgl=enabled',
      gpuDevice: 'Apple 0x1 (活动)',
      customDataDir: false,
    }),
    getCrashSummaryText: vi.fn().mockResolvedValue('SailFish 11.17.0\n[redacted logs]'),
  }
}

describe('FeedbackService', () => {
  it('估算 base64 解码字节数与清洗文件名', () => {
    expect(estimateBase64Bytes('AAAA')).toBe(3)
    expect(estimateBase64Bytes('AAA=')).toBe(2)
    expect(estimateBase64Bytes('AA==')).toBe(1)
    expect(sanitizeScreenshotName('C:\\Users\\bob\\shot 1.png', 0, 'png')).toBe('shot_1.png')
    expect(sanitizeScreenshotName('', 1, 'jpeg')).toBe('screenshot-2.jpg')
  })

  it('无文字且无截图时拒绝提交', async () => {
    const fetchFn = vi.fn()
    const svc = new FeedbackService({ diagnostics: createMockDiagnostics(), fetchFn })
    const res = await svc.submit({
      category: 'bug',
      message: '   ',
      includeDiagnostics: true,
      screenshots: [],
    })
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('empty')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('截图超出数量上限时拒绝提交', async () => {
    const fetchFn = vi.fn()
    const svc = new FeedbackService({ diagnostics: createMockDiagnostics(), fetchFn })
    const screenshots = Array.from({ length: MAX_FEEDBACK_SCREENSHOTS + 1 }, (_, i) => ({
      name: `shot-${i}.png`,
      dataUrl: TINY_PNG_DATA_URL,
    }))
    const res = await svc.submit({
      category: 'bug',
      message: '太多图',
      includeDiagnostics: false,
      screenshots,
    })
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('too-many-screenshots')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('单张截图超过体积上限时拒绝提交', async () => {
    const fetchFn = vi.fn()
    const svc = new FeedbackService({ diagnostics: createMockDiagnostics(), fetchFn })
    const hugeBase64 = 'A'.repeat(Math.ceil(((MAX_SINGLE_SCREENSHOT_BYTES + 1024) * 4) / 3))
    const res = await svc.submit({
      category: 'bug',
      message: '大图',
      includeDiagnostics: false,
      screenshots: [{ name: 'huge.png', dataUrl: `data:image/png;base64,${hugeBase64}` }],
    })
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('payload-too-large')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('正常提交：带截图与脱敏诊断摘要，返回 Issue 编号', async () => {
    const diagnostics = createMockDiagnostics()
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ ok: true, issueNumber: 42 }),
    })
    const svc = new FeedbackService({
      diagnostics,
      endpoint: 'https://relay.example.test/api/feedback',
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    const res = await svc.submit({
      category: 'bug',
      message: '侧边栏展开后遮挡了输入框',
      contact: 'qq:123456',
      includeDiagnostics: true,
      screenshots: [{ name: 'ui.png', dataUrl: TINY_PNG_DATA_URL, width: 1, height: 1 }],
    })

    expect(res).toEqual({ success: true, issueNumber: 42 })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('https://relay.example.test/api/feedback')
    const sent = JSON.parse(init.body as string)
    expect(sent.category).toBe('bug')
    expect(sent.message).toBe('侧边栏展开后遮挡了输入框')
    expect(sent.contact).toBe('qq:123456')
    expect(sent.diagnosticsSummary).toContain('[redacted logs]')
    expect(sent.screenshots).toHaveLength(1)
    expect(sent.screenshots[0].mimeType).toBe('image/png')
    expect(sent.env.appVersion).toBe('11.17.0')
  })

  it('不勾选诊断摘要时仅发送基础环境，不读取日志摘要', async () => {
    const diagnostics = createMockDiagnostics()
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ ok: true, issueNumber: 7 }),
    })
    const svc = new FeedbackService({
      diagnostics,
      endpoint: 'https://relay.example.test/api/feedback',
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    const res = await svc.submit({
      category: 'suggestion',
      message: '希望支持快捷键截图反馈',
      includeDiagnostics: false,
      screenshots: [],
    })

    expect(res.success).toBe(true)
    expect(diagnostics.getCrashSummaryText).not.toHaveBeenCalled()
    const sent = JSON.parse(fetchFn.mock.calls[0][1].body as string)
    expect(sent.diagnosticsSummary).toBeUndefined()
  })

  it('429 限流与网络失败时返回错误码与兜底复制文本', async () => {
    const diagnostics = createMockDiagnostics()
    const rateLimitedFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ ok: false, error: '提交过于频繁' }),
    })
    const svc1 = new FeedbackService({
      diagnostics,
      endpoint: 'https://relay.example.test/api/feedback',
      fetchFn: rateLimitedFetch as unknown as typeof fetch,
    })
    const r1 = await svc1.submit({
      category: 'bug',
      message: '点按钮没反应',
      includeDiagnostics: true,
      screenshots: [],
    })
    expect(r1.success).toBe(false)
    expect(r1.errorCode).toBe('rate-limited')
    expect(r1.fallbackText).toContain('点按钮没反应')
    expect(r1.fallbackText).toContain('[redacted logs]')

    const networkFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    const svc2 = new FeedbackService({
      diagnostics,
      endpoint: 'https://relay.example.test/api/feedback',
      fetchFn: networkFetch as unknown as typeof fetch,
    })
    const r2 = await svc2.submit({
      category: 'bug',
      message: '离线测试',
      includeDiagnostics: false,
      screenshots: [],
    })
    expect(r2.success).toBe(false)
    expect(r2.errorCode).toBe('network')
    expect(r2.fallbackText).toContain('离线测试')
  })

  it('buildFeedbackFallbackText 包含类别、版本、说明与摘要', () => {
    const text = buildFeedbackFallbackText({
      category: 'suggestion',
      message: '建议加个暗黑主题微调',
      contact: 'test@example.com',
      screenshotCount: 2,
      diagnosticsSummary: 'summary-body',
      env: { appVersion: '11.17.0', platform: 'win32', osRelease: '10.0', arch: 'x64' },
    })
    expect(text).toContain('功能建议')
    expect(text).toContain('11.17.0')
    expect(text).toContain('test@example.com')
    expect(text).toContain('2 张截图')
    expect(text).toContain('summary-body')
  })

  it('exportOfflinePackage 生成包含 Markdown、截图、脱敏日志与元数据的 zip 包', async () => {
    const diagnostics = createMockDiagnostics()
    const svc = new FeedbackService({ diagnostics })
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sft-feedback-zip-'))
    const zipPath = path.join(tmpDir, 'offline-feedback.zip')
    try {
      const res = await svc.exportOfflinePackage(
        {
          category: 'bug',
          message: '内网环境无法访问外网，导出此包',
          contact: 'ext:8001',
          includeDiagnostics: true,
          screenshots: [{ name: 'screen.png', dataUrl: TINY_PNG_DATA_URL, width: 1, height: 1 }],
        },
        zipPath
      )
      expect(res.success).toBe(true)
      expect(res.filePath).toBe(zipPath)
      expect((res.sizeBytes ?? 0) > 100).toBe(true)

      // ZIP 文件头魔数 PK\x03\x04 且目录区包含预期的文件名
      const buf = await fs.readFile(zipPath)
      expect(buf.subarray(0, 2).toString('ascii')).toBe('PK')
      const ascii = buf.toString('latin1')
      expect(ascii).toContain('feedback.md')
      expect(ascii).toContain('screenshots/1-screen.png')
      expect(ascii).toContain('diagnostics.txt')
      expect(ascii).toContain('meta.json')

      const md = buildOfflineFeedbackMarkdown({
        category: 'bug',
        message: '内网测试',
        contact: 'ext:8001',
        screenshotRelPaths: [{ name: 'screen.png', relPath: 'screenshots/1-screen.png' }],
        diagnosticsSummary: 'summary-body',
        createdAt: '2026-12-14T00:00:00.000Z',
      })
      expect(md).toContain('![screen.png](./screenshots/1-screen.png)')
      expect(md).toContain('summary-body')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
