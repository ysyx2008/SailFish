/**
 * 应用内问题反馈（截图 + 脱敏诊断摘要 → 私有仓库 Issue）共享类型。
 */

export type FeedbackCategory = 'bug' | 'suggestion'

export interface FeedbackScreenshotInput {
  /** 原始文件名（仅用于展示与扩展名推断，不含本地目录） */
  name: string
  /** data:image/(png|jpeg|webp);base64,... */
  dataUrl: string
  width?: number
  height?: number
}

export interface FeedbackDiagnosticsPreview {
  appVersion: string
  platform: string
  osRelease: string
  arch: string
  /** 已脱敏的环境与近期日志纯文本摘要 */
  summaryText: string
}

export interface FeedbackSubmitRequest {
  category: FeedbackCategory
  /** 用户填写的说明（允许为空，但与 screenshots 至少有一项） */
  message: string
  /** 选填联系方式（QQ / 微信 / 邮箱等） */
  contact?: string
  /** 是否附带脱敏环境与近期日志摘要 */
  includeDiagnostics: boolean
  /** 最多 3 张截图（已在前端压缩） */
  screenshots: FeedbackScreenshotInput[]
}

export type FeedbackErrorCode =
  | 'empty'
  | 'too-many-screenshots'
  | 'payload-too-large'
  | 'rate-limited'
  | 'network'
  | 'server'
  | 'unknown'

export interface FeedbackSubmitResult {
  success: boolean
  /** 私有仓库中创建的 Issue 编号（如 42） */
  issueNumber?: number
  errorCode?: FeedbackErrorCode
  error?: string
  /** 失败时可直接复制给开发者的纯文本兜底内容 */
  fallbackText?: string
}

export interface FeedbackExportResult {
  success: boolean
  /** 用户在保存对话框点击了取消 */
  canceled?: boolean
  filePath?: string
  sizeBytes?: number
  error?: string
}
