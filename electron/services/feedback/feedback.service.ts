/**
 * 应用内问题反馈服务：
 * - 复用 DiagnosticsService 采集环境信息与脱敏后的近期日志摘要（不含对话原文/用户名/路径/密钥）；
 * - 校验描述与截图附件体积，通过 HTTPS POST 提交至轻量中转服务（由中转代为写入私有 GitHub 仓库）；
 * - 提交失败时生成可直接复制的纯文本兜底内容，确保用户写好的反馈不白费。
 */
import type {
  FeedbackCategory,
  FeedbackDiagnosticsPreview,
  FeedbackErrorCode,
  FeedbackScreenshotInput,
  FeedbackSubmitRequest,
  FeedbackSubmitResult,
} from '@sailfish/shared-types'
import { createLogger } from '../../utils/logger'
import type { DiagnosticsEnv } from '../diagnostics/summary'

const log = createLogger('Feedback')

export const DEFAULT_FEEDBACK_ENDPOINT = 'https://feedback.sfterm.com/api/feedback'
export const MAX_FEEDBACK_SCREENSHOTS = 3
export const MAX_SINGLE_SCREENSHOT_BYTES = 900 * 1024
export const MAX_TOTAL_FEEDBACK_PAYLOAD_BYTES = 3 * 1024 * 1024
export const DEFAULT_FEEDBACK_TIMEOUT_MS = 20_000

const DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/

export interface FeedbackDiagnosticsSource {
  collectEnv(): Promise<DiagnosticsEnv>
  getCrashSummaryText(): Promise<string>
}

export interface FeedbackServiceOptions {
  diagnostics: FeedbackDiagnosticsSource
  endpoint?: string
  timeoutMs?: number
  fetchFn?: typeof fetch
}

export function estimateBase64Bytes(base64: string): number {
  const cleaned = base64.replace(/\s+/g, '')
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding)
}

export function sanitizeScreenshotName(name: string, index: number, mimeExt: string): string {
  const base = (name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 64)
  if (base && base.length > 0) return base
  return `screenshot-${index + 1}.${mimeExt === 'jpeg' ? 'jpg' : mimeExt}`
}

export function buildFeedbackFallbackText(input: {
  category: FeedbackCategory
  message: string
  contact?: string
  screenshotCount: number
  diagnosticsSummary?: string
  env?: Pick<DiagnosticsEnv, 'appVersion' | 'platform' | 'osRelease' | 'arch'>
}): string {
  const lines: string[] = []
  lines.push(`【旗鱼反馈 · ${input.category === 'bug' ? '问题报错' : '功能建议'}】`)
  if (input.env) {
    lines.push(`版本：${input.env.appVersion} (${input.env.platform} ${input.env.osRelease} ${input.env.arch})`)
  }
  const msg = input.message.trim()
  if (msg) {
    lines.push('')
    lines.push('问题描述：')
    lines.push(msg)
  }
  if (input.contact?.trim()) {
    lines.push('')
    lines.push(`联系方式：${input.contact.trim()}`)
  }
  if (input.screenshotCount > 0) {
    lines.push('')
    lines.push(`（已准备 ${input.screenshotCount} 张截图，发送时请一并附上）`)
  }
  if (input.diagnosticsSummary?.trim()) {
    lines.push('')
    lines.push('--- 诊断摘要（已脱敏）---')
    lines.push(input.diagnosticsSummary.trim())
  }
  return lines.join('\n')
}

export class FeedbackService {
  private readonly diagnostics: FeedbackDiagnosticsSource
  private readonly endpoint: string
  private readonly timeoutMs: number
  private readonly fetchFn: typeof fetch

  constructor(options: FeedbackServiceOptions) {
    this.diagnostics = options.diagnostics
    const envEndpoint = process.env.SAILFISH_FEEDBACK_ENDPOINT?.trim()
    this.endpoint = options.endpoint?.trim() || envEndpoint || DEFAULT_FEEDBACK_ENDPOINT
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FEEDBACK_TIMEOUT_MS
    this.fetchFn = options.fetchFn ?? fetch
  }

  async getDiagnosticsPreview(): Promise<FeedbackDiagnosticsPreview> {
    const [env, summaryText] = await Promise.all([
      this.diagnostics.collectEnv(),
      this.diagnostics.getCrashSummaryText(),
    ])
    return {
      appVersion: env.appVersion,
      platform: env.platform,
      osRelease: env.osRelease,
      arch: env.arch,
      summaryText,
    }
  }

  async submit(request: FeedbackSubmitRequest): Promise<FeedbackSubmitResult> {
    const category: FeedbackCategory = request.category === 'suggestion' ? 'suggestion' : 'bug'
    const message = (request.message ?? '').trim()
    const contact = (request.contact ?? '').trim() || undefined
    const rawScreenshots = Array.isArray(request.screenshots) ? request.screenshots : []

    if (!message && rawScreenshots.length === 0) {
      return {
        success: false,
        errorCode: 'empty',
        error: '请填写问题描述或至少附带一张截图',
      }
    }

    if (rawScreenshots.length > MAX_FEEDBACK_SCREENSHOTS) {
      return {
        success: false,
        errorCode: 'too-many-screenshots',
        error: `最多只能附带 ${MAX_FEEDBACK_SCREENSHOTS} 张截图`,
      }
    }

    const validatedScreenshots: Array<{
      name: string
      mimeType: string
      base64: string
      width?: number
      height?: number
    }> = []

    for (let i = 0; i < rawScreenshots.length; i++) {
      const item: FeedbackScreenshotInput = rawScreenshots[i]
      const match = DATA_URL_RE.exec(item?.dataUrl ?? '')
      if (!match) {
        return {
          success: false,
          errorCode: 'unknown',
          error: `第 ${i + 1} 张截图格式不受支持`,
        }
      }
      const ext = match[1]
      const base64 = match[2].replace(/\s+/g, '')
      const bytes = estimateBase64Bytes(base64)
      if (bytes > MAX_SINGLE_SCREENSHOT_BYTES) {
        return {
          success: false,
          errorCode: 'payload-too-large',
          error: `第 ${i + 1} 张截图超过大小限制`,
        }
      }
      validatedScreenshots.push({
        name: sanitizeScreenshotName(item.name, i, ext),
        mimeType: `image/${ext}`,
        base64,
        width: item.width,
        height: item.height,
      })
    }

    let env: DiagnosticsEnv | undefined
    let diagnosticsSummary: string | undefined
    try {
      env = await this.diagnostics.collectEnv()
      if (request.includeDiagnostics) {
        diagnosticsSummary = await this.diagnostics.getCrashSummaryText()
      }
    } catch (err) {
      log.warn('采集反馈诊断信息失败，将继续提交不含摘要的反馈', err)
    }

    const fallbackText = buildFeedbackFallbackText({
      category,
      message,
      contact,
      screenshotCount: validatedScreenshots.length,
      diagnosticsSummary,
      env,
    })

    const payload = {
      category,
      message,
      contact,
      env: env
        ? {
            appVersion: env.appVersion,
            platform: env.platform,
            osRelease: env.osRelease,
            arch: env.arch,
            totalMemoryMb: env.totalMemoryMb,
            gpuStatus: env.gpuStatus,
            gpuDevice: env.gpuDevice,
          }
        : undefined,
      diagnosticsSummary,
      screenshots: validatedScreenshots,
    }

    const body = JSON.stringify(payload)
    if (Buffer.byteLength(body, 'utf-8') > MAX_TOTAL_FEEDBACK_PAYLOAD_BYTES) {
      return {
        success: false,
        errorCode: 'payload-too-large',
        error: '反馈内容总大小超出限制，请减少截图数量后重试',
        fallbackText,
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SailFish-Version': env?.appVersion ?? 'unknown',
        },
        body,
        signal: controller.signal,
      })

      const json = await response.json().catch(() => null) as {
        ok?: boolean
        issueNumber?: number
        error?: string
      } | null

      if (response.ok && typeof json?.issueNumber === 'number') {
        log.info(`反馈提交成功: #${json.issueNumber}`)
        return {
          success: true,
          issueNumber: json.issueNumber,
        }
      }

      const errorCode = mapHttpStatusToErrorCode(response.status)
      const error = json?.error || `服务返回异常 (${response.status})`
      log.warn(`反馈提交失败 (${response.status}): ${error}`)
      return {
        success: false,
        errorCode,
        error,
        fallbackText,
      }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError'
      const error = isAbort ? '提交超时，请检查网络连接后重试' : '无法连接到反馈服务，请检查网络'
      log.warn('反馈提交网络错误', err)
      return {
        success: false,
        errorCode: 'network',
        error,
        fallbackText,
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

function mapHttpStatusToErrorCode(status: number): FeedbackErrorCode {
  if (status === 429) return 'rate-limited'
  if (status === 413) return 'payload-too-large'
  if (status >= 500) return 'server'
  return 'unknown'
}
