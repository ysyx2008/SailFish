/**
 * 应用内问题反馈服务：
 * - 复用 DiagnosticsService 采集环境信息与脱敏后的近期日志摘要（不含对话原文/用户名/路径/密钥）；
 * - 在线路径：校验描述与截图附件体积，通过 HTTPS POST 提交至轻量中转服务（由中转代为写入私有 GitHub 仓库）；
 * - 内网/离线路径：将问题描述、标注截图原图、脱敏诊断摘要与元数据打包为单个 .zip 文件，方便拷出转发；
 * - 提交失败时生成可直接复制的纯文本兜底内容，确保用户写好的反馈不白费。
 */
import { createWriteStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ZipArchive } from 'archiver'
import type {
  FeedbackCategory,
  FeedbackDiagnosticsPreview,
  FeedbackErrorCode,
  FeedbackExportResult,
  FeedbackScreenshotInput,
  FeedbackSubmitRequest,
  FeedbackSubmitResult,
} from '@sailfish/shared-types'
import { createLogger } from '../../utils/logger'
import type { DiagnosticsEnv } from '../diagnostics/summary'

const log = createLogger('Feedback')

export const DEFAULT_FEEDBACK_ENDPOINT = 'https://sailfisck-relay-byxswvucku.cn-hongkong.fcapp.run/api/feedback'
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

interface NormalizedScreenshot {
  name: string
  ext: string
  mimeType: string
  base64: string
  width?: number
  height?: number
}

interface NormalizedFeedbackInput {
  category: FeedbackCategory
  message: string
  contact?: string
  includeDiagnostics: boolean
  screenshots: NormalizedScreenshot[]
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

export function buildOfflineFeedbackMarkdown(input: {
  category: FeedbackCategory
  message: string
  contact?: string
  screenshotRelPaths: Array<{ name: string; relPath: string }>
  diagnosticsSummary?: string
  env?: DiagnosticsEnv
  createdAt: string
}): string {
  const lines: string[] = []
  const typeLabel = input.category === 'suggestion' ? '功能建议' : '问题报错'
  lines.push(`# 旗鱼离线反馈 · ${typeLabel}`)
  lines.push('')
  lines.push(`- **生成时间**：${input.createdAt}`)
  if (input.env) {
    lines.push(`- **版本**：\`v${input.env.appVersion}\``)
    lines.push(`- **系统**：\`${input.env.platform} ${input.env.osRelease} ${input.env.arch}\``)
    if (input.env.totalMemoryMb) {
      lines.push(`- **内存**：${Math.round(input.env.totalMemoryMb / 1024)} GB`)
    }
    if (input.env.gpuDevice) {
      lines.push(`- **显卡**：${input.env.gpuDevice}`)
    }
  }
  if (input.contact) {
    lines.push(`- **联系方式**：${input.contact}`)
  }

  lines.push('')
  lines.push('## 问题描述')
  lines.push('')
  lines.push(input.message || '（用户未填写文字，详见下方截图）')

  if (input.screenshotRelPaths.length > 0) {
    lines.push('')
    lines.push('## 截图')
    lines.push('')
    for (const shot of input.screenshotRelPaths) {
      lines.push(`![${shot.name}](./${shot.relPath})`)
    }
  }

  if (input.diagnosticsSummary) {
    lines.push('')
    lines.push('## 脱敏诊断与近期日志')
    lines.push('')
    lines.push('```text')
    lines.push(input.diagnosticsSummary)
    lines.push('```')
  }

  return lines.join('\n')
}

function validateAndNormalizeRequest(
  request: FeedbackSubmitRequest
): { ok: true; data: NormalizedFeedbackInput } | { ok: false; errorCode: FeedbackErrorCode; error: string } {
  const category: FeedbackCategory = request.category === 'suggestion' ? 'suggestion' : 'bug'
  const message = (request.message ?? '').trim()
  const contact = (request.contact ?? '').trim() || undefined
  const rawScreenshots = Array.isArray(request.screenshots) ? request.screenshots : []

  if (!message && rawScreenshots.length === 0) {
    return {
      ok: false,
      errorCode: 'empty',
      error: '请填写问题描述或至少附带一张截图',
    }
  }

  if (rawScreenshots.length > MAX_FEEDBACK_SCREENSHOTS) {
    return {
      ok: false,
      errorCode: 'too-many-screenshots',
      error: `最多只能附带 ${MAX_FEEDBACK_SCREENSHOTS} 张截图`,
    }
  }

  const screenshots: NormalizedScreenshot[] = []
  for (let i = 0; i < rawScreenshots.length; i++) {
    const item: FeedbackScreenshotInput = rawScreenshots[i]
    const match = DATA_URL_RE.exec(item?.dataUrl ?? '')
    if (!match) {
      return {
        ok: false,
        errorCode: 'unknown',
        error: `第 ${i + 1} 张截图格式不受支持`,
      }
    }
    const mimeExt = match[1]
    const base64 = match[2].replace(/\s+/g, '')
    const bytes = estimateBase64Bytes(base64)
    if (bytes > MAX_SINGLE_SCREENSHOT_BYTES) {
      return {
        ok: false,
        errorCode: 'payload-too-large',
        error: `第 ${i + 1} 张截图超过大小限制`,
      }
    }
    const ext = mimeExt === 'jpeg' ? 'jpg' : mimeExt
    screenshots.push({
      name: sanitizeScreenshotName(item.name, i, mimeExt),
      ext,
      mimeType: `image/${mimeExt}`,
      base64,
      width: item.width,
      height: item.height,
    })
  }

  return {
    ok: true,
    data: {
      category,
      message,
      contact,
      includeDiagnostics: Boolean(request.includeDiagnostics),
      screenshots,
    },
  }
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

  private async collectOptionalDiagnostics(includeDiagnostics: boolean): Promise<{
    env?: DiagnosticsEnv
    diagnosticsSummary?: string
  }> {
    let env: DiagnosticsEnv | undefined
    let diagnosticsSummary: string | undefined
    try {
      env = await this.diagnostics.collectEnv()
      if (includeDiagnostics) {
        diagnosticsSummary = await this.diagnostics.getCrashSummaryText()
      }
    } catch (err) {
      log.warn('采集反馈诊断信息失败，将继续处理不含摘要的反馈', err)
    }
    return { env, diagnosticsSummary }
  }

  async submit(request: FeedbackSubmitRequest): Promise<FeedbackSubmitResult> {
    const validated = validateAndNormalizeRequest(request)
    if (!validated.ok) {
      return {
        success: false,
        errorCode: validated.errorCode,
        error: validated.error,
      }
    }

    const { category, message, contact, includeDiagnostics, screenshots } = validated.data
    const { env, diagnosticsSummary } = await this.collectOptionalDiagnostics(includeDiagnostics)

    const fallbackText = buildFeedbackFallbackText({
      category,
      message,
      contact,
      screenshotCount: screenshots.length,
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
      screenshots: screenshots.map((s) => ({
        name: s.name,
        mimeType: s.mimeType,
        base64: s.base64,
        width: s.width,
        height: s.height,
      })),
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

  /**
   * 导出离线反馈包（.zip），供内网或无外网环境用户直接拷出发送。
   * 包内结构：feedback.md + screenshots/<idx>-<name> + diagnostics.txt（可选）+ meta.json。
   */
  async exportOfflinePackage(request: FeedbackSubmitRequest, targetPath: string): Promise<FeedbackExportResult> {
    const validated = validateAndNormalizeRequest(request)
    if (!validated.ok) {
      return {
        success: false,
        error: validated.error,
      }
    }

    const { category, message, contact, includeDiagnostics, screenshots } = validated.data
    const { env, diagnosticsSummary } = await this.collectOptionalDiagnostics(includeDiagnostics)
    const createdAt = new Date().toISOString()

    try {
      await fs.mkdir(path.dirname(targetPath), { recursive: true })
      const output = createWriteStream(targetPath)
      const archive = new ZipArchive({ zlib: { level: 1 } })
      const finished = new Promise<void>((resolve, reject) => {
        output.on('close', () => resolve())
        output.on('error', reject)
        archive.on('error', reject)
        archive.on('warning', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') reject(err)
        })
      })
      archive.pipe(output)

      const screenshotRelPaths: Array<{ name: string; relPath: string }> = []
      for (let i = 0; i < screenshots.length; i++) {
        const s = screenshots[i]
        const baseWithoutExt = s.name.replace(/\.[^.]+$/, '')
        const relPath = `screenshots/${i + 1}-${baseWithoutExt}.${s.ext}`
        archive.append(Buffer.from(s.base64, 'base64'), { name: relPath })
        screenshotRelPaths.push({ name: s.name, relPath })
      }

      const markdown = buildOfflineFeedbackMarkdown({
        category,
        message,
        contact,
        screenshotRelPaths,
        diagnosticsSummary,
        env,
        createdAt,
      })
      archive.append(markdown, { name: 'feedback.md' })

      if (diagnosticsSummary) {
        archive.append(diagnosticsSummary, { name: 'diagnostics.txt' })
      }

      const meta = {
        schemaVersion: 1,
        createdAt,
        category,
        contact: contact ?? null,
        env: env ?? null,
        screenshots: screenshotRelPaths.map((s) => s.relPath),
        hasDiagnostics: Boolean(diagnosticsSummary),
      }
      archive.append(JSON.stringify(meta, null, 2), { name: 'meta.json' })

      await archive.finalize()
      await finished

      const stat = await fs.stat(targetPath)
      log.info(`离线反馈包导出成功: ${targetPath} (${stat.size} bytes)`)
      return {
        success: true,
        filePath: targetPath,
        sizeBytes: stat.size,
      }
    } catch (err) {
      log.warn('导出离线反馈包失败', err)
      await fs.unlink(targetPath).catch(() => {})
      return {
        success: false,
        error: err instanceof Error ? err.message : '导出离线反馈包失败',
      }
    }
  }
}

function mapHttpStatusToErrorCode(status: number): FeedbackErrorCode {
  if (status === 429) return 'rate-limited'
  if (status === 413) return 'payload-too-large'
  if (status >= 500) return 'server'
  return 'unknown'
}
