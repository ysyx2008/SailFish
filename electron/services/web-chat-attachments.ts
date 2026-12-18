/**
 * Web Chat Attachments - Web 端附件落盘与媒体解析
 *
 * 负责将浏览器上传的 base64 附件安全落盘到 {userData}/web-uploads/，
 * 并按与桌面/IM 一致的口径拆分为：
 * - 常见视觉图片（≤10MB）→ AgentContext.images / previewImages + 保留磁盘路径
 * - 可解析文档（PDF/Word/Excel/文本等）→ DocumentParserService → documentContext
 * - 其余文件 → AgentContext.attachments（磁盘路径供工具读取）
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import type { AttachmentInfo } from '@shared/types'
import { IMAGE_MIME_TYPES, VISION_IMAGE_EXTENSIONS } from './agent/tools/types'
import { getDocumentParserService, type ParsedDocument } from './document-parser.service'
import { createLogger } from '../utils/logger'

const log = createLogger('WebChatAttachments')

/** 单文件上传大小上限（20MB） */
export const MAX_WEB_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** 与桌面 / IM 一致的视觉图片内联上限（10MB） */
export const WEB_VISION_IMAGE_MAX_BYTES = 10 * 1024 * 1024

/** 可由 DocumentParserService 解析的扩展名 */
export const WEB_PARSEABLE_DOC_EXTENSIONS = new Set([
  '.pdf', '.docx', '.doc', '.xlsx', '.xls',
  '.wps', '.wpt', '.et', '.ett',
  '.txt', '.md', '.markdown', '.json', '.xml', '.html', '.htm', '.csv',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.log',
  '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.go', '.rs', '.c', '.cpp', '.h',
  '.css', '.scss', '.less', '.vue', '.svelte', '.sh', '.bash', '.zsh', '.sql',
])

export interface WebUploadedAttachment {
  id: string
  filename: string
  filePath: string
  fileSize: number
  mimeType: string
  isImage: boolean
  uploadedAt: number
}

export interface WebChatAttachmentSummary {
  id: string
  filename: string
  fileSize: number
  fileType: string
  isImage: boolean
}

export interface WebAgentMediaContext {
  /** Vision data URL（含文档内嵌图），发给视觉模型 */
  images: string[]
  /** 用户气泡预览图（仅用户上传的图片） */
  previewImages: string[]
  /** 扫描版 PDF 页面图 */
  docPreviewImages: string[]
  /** 传给 Agent 的附件元信息 */
  attachments: AttachmentInfo[]
  /** 解析后的文档上下文 */
  documentContext?: string
  /** 既未内联为图片也未解析为文档的普通附件 */
  unconsumed: WebUploadedAttachment[]
}

export class AttachmentValidationError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 400) {
    super(message)
    this.name = 'AttachmentValidationError'
    this.statusCode = statusCode
  }
}

/**
 * 获取 Web 上传落盘目录，优先使用 Electron userData，退回到系统临时目录。
 */
export function resolveWebUploadDir(customDir?: string): string {
  if (customDir) return customDir
  try {
    // 动态 require 避免在纯 Node / Vitest 环境下加载 electron 失败
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    const userData = electron?.app?.getPath?.('userData')
    if (userData && typeof userData === 'string') {
      return path.join(userData, 'web-uploads')
    }
  } catch {
    // 非 Electron 环境降级到临时目录
  }
  return path.join(os.tmpdir(), 'sailfish-web-uploads')
}

/**
 * 净化上传文件名，防路径穿越和非法字符
 */
export function sanitizeFilename(rawName: string): string {
  const normalized = String(rawName || '').trim().replace(/\\/g, '/')
  const stripped = Array.from(path.basename(normalized))
    .filter(ch => {
      const code = ch.charCodeAt(0)
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
  const base = stripped
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  const fallback = base || 'attachment'
  if (fallback.length <= 120) return fallback
  const ext = path.extname(fallback)
  const stem = fallback.slice(0, Math.max(1, 120 - ext.length))
  return `${stem}${ext}`
}

/**
 * 剥离可选 data URL 前缀并提取纯 base64 字符串
 */
function stripBase64Prefix(dataBase64: string): { pureBase64: string; inferredMime?: string } {
  const trimmed = dataBase64.trim()
  const match = trimmed.match(/^data:([^;]+);base64,([\s\S]*)$/)
  if (match) {
    return { inferredMime: match[1].toLowerCase(), pureBase64: match[2].replace(/\s+/g, '') }
  }
  return { pureBase64: trimmed.replace(/\s+/g, '') }
}

/**
 * 将浏览器上传的 base64 附件异步落盘，返回已注册的附件记录。
 */
export async function saveUploadedAttachment(
  input: { filename?: string; mimeType?: string; dataBase64?: string },
  uploadDir?: string,
): Promise<WebUploadedAttachment> {
  if (!input || typeof input.dataBase64 !== 'string' || !input.dataBase64.trim()) {
    throw new AttachmentValidationError('Attachment data is required', 400)
  }

  const { pureBase64, inferredMime } = stripBase64Prefix(input.dataBase64)
  if (!pureBase64) {
    throw new AttachmentValidationError('Attachment data is empty', 400)
  }

  // 解码前按 base64 长度估算字节数，提前拦截超大请求防止内存峰值
  const estimatedBytes = Math.floor((pureBase64.length * 3) / 4)
  if (estimatedBytes > MAX_WEB_ATTACHMENT_BYTES + 16) {
    throw new AttachmentValidationError(
      `Attachment exceeds ${Math.round(MAX_WEB_ATTACHMENT_BYTES / (1024 * 1024))}MB limit`,
      413,
    )
  }

  const buffer = Buffer.from(pureBase64, 'base64')
  if (buffer.length === 0) {
    throw new AttachmentValidationError('Attachment is empty or invalid base64', 400)
  }
  if (buffer.length > MAX_WEB_ATTACHMENT_BYTES) {
    throw new AttachmentValidationError(
      `Attachment exceeds ${Math.round(MAX_WEB_ATTACHMENT_BYTES / (1024 * 1024))}MB limit`,
      413,
    )
  }

  const filename = sanitizeFilename(input.filename || 'attachment')
  const ext = path.extname(filename).toLowerCase()
  const mimeType = (input.mimeType || inferredMime || IMAGE_MIME_TYPES[ext] || 'application/octet-stream').toLowerCase()
  const isImage = Boolean(
    (VISION_IMAGE_EXTENSIONS.has(ext) && IMAGE_MIME_TYPES[ext])
    || mimeType.startsWith('image/'),
  )

  const id = uuidv4()
  const dir = resolveWebUploadDir(uploadDir)
  await fs.promises.mkdir(dir, { recursive: true })
  const storedName = `${id}-${filename}`
  const filePath = path.join(dir, storedName)
  await fs.promises.writeFile(filePath, buffer)

  return {
    id,
    filename,
    filePath,
    fileSize: buffer.length,
    mimeType,
    isImage,
    uploadedAt: Date.now(),
  }
}

/**
 * 将已上传的 Web 附件拆分为 Agent 可直接消费的多模态图片 / 文档上下文 / 附件路径。
 */
export async function prepareWebAgentMedia(
  items: WebUploadedAttachment[],
  options?: { hasVisionCapability?: boolean },
): Promise<WebAgentMediaContext> {
  const images: string[] = []
  const previewImages: string[] = []
  const docPreviewImages: string[] = []
  const attachmentInfos: AttachmentInfo[] = []
  const unconsumed: WebUploadedAttachment[] = []
  const parsedDocs: ParsedDocument[] = []

  if (!items.length) {
    return { images, previewImages, docPreviewImages, attachments: attachmentInfos, unconsumed }
  }

  const docsToParse: WebUploadedAttachment[] = []

  for (const item of items) {
    const ext = path.extname(item.filename || item.filePath).toLowerCase()
    const mime = IMAGE_MIME_TYPES[ext]
    const canInlineImage =
      !!mime
      && VISION_IMAGE_EXTENSIONS.has(ext)
      && item.fileSize > 0
      && item.fileSize <= WEB_VISION_IMAGE_MAX_BYTES

    if (canInlineImage) {
      try {
        const buf = await fs.promises.readFile(item.filePath)
        const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
        images.push(dataUrl)
        previewImages.push(dataUrl)
        attachmentInfos.push({
          filename: item.filename,
          filePath: item.filePath,
          fileSize: item.fileSize,
          fileType: ext.replace(/^\./, ''),
        })
        continue
      } catch (err) {
        log.warn(`Failed to inline web image ${item.filePath}:`, err)
      }
    }

    if (WEB_PARSEABLE_DOC_EXTENSIONS.has(ext) && item.fileSize > 0) {
      docsToParse.push(item)
      continue
    }

    attachmentInfos.push({
      filename: item.filename,
      filePath: item.filePath,
      fileSize: item.fileSize,
      fileType: ext.replace(/^\./, '') || 'file',
    })
    unconsumed.push(item)
  }

  if (docsToParse.length > 0) {
    const parser = getDocumentParserService()
    const extractImages = options?.hasVisionCapability === true

    for (const item of docsToParse) {
      try {
        const doc = await parser.parseDocument(
          {
            name: item.filename,
            path: item.filePath,
            size: item.fileSize,
          },
          { extractImages },
        )
        parsedDocs.push(doc)

        if (doc.images?.length) {
          images.push(...doc.images)
          if (doc.fileType === 'pdf') {
            docPreviewImages.push(...doc.images)
          }
        }

        attachmentInfos.push({
          filename: doc.filename,
          filePath: doc.filePath || item.filePath,
          fileSize: doc.fileSize || item.fileSize,
          fileType: doc.fileType,
          totalPages: doc.totalPages || doc.pageCount,
          previewPages: doc.images?.length,
        })
      } catch (err) {
        log.warn(`Failed to parse web document ${item.filePath}:`, err)
        const ext = path.extname(item.filename || item.filePath).toLowerCase()
        attachmentInfos.push({
          filename: item.filename,
          filePath: item.filePath,
          fileSize: item.fileSize,
          fileType: ext.replace(/^\./, '') || 'file',
        })
        unconsumed.push(item)
      }
    }
  }

  let documentContext: string | undefined
  if (parsedDocs.length > 0) {
    const parser = getDocumentParserService()
    const textCtx = parser.formatAsContext(parsedDocs)
    const imageHint = formatParsedDocImageHints(parsedDocs)
    documentContext = [textCtx, imageHint].filter(Boolean).join('\n\n') || undefined
  }

  return {
    images,
    previewImages,
    docPreviewImages,
    attachments: attachmentInfos,
    documentContext,
    unconsumed,
  }
}

function formatParsedDocImageHints(docs: ParsedDocument[]): string {
  const parts: string[] = []
  for (const d of docs) {
    if (!d.images?.length) continue
    const imageCount = d.images.length
    const pathHint = d.filePath ? `，路径: ${d.filePath}` : ''
    if (d.fileType === 'pdf') {
      const totalPages = d.totalPages || d.pageCount || 0
      const pageDesc = totalPages > 0 && imageCount >= totalPages
        ? `全部 ${totalPages} 页已作为图片附上`
        : totalPages > 0
          ? `前 ${imageCount} 页已作为图片附上（共 ${totalPages} 页）。如需查看更多页面，使用 pdf_view_page 工具`
          : `${imageCount} 页已作为图片附上`
      parts.push(`[扫描版 PDF: ${d.filename}${pathHint}，${pageDesc}]`)
    } else {
      const tableInfo = d.metadata?.tableCount ? `，含 ${d.metadata.tableCount} 个表格` : ''
      parts.push(`[${d.filename}${pathHint}，文档正文中包含 ${imageCount} 张图片已附上${tableInfo}]`)
    }
  }
  return parts.join('\n')
}
