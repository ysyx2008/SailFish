/**
 * MCP 工具 Schema 清洗与多模态调用结果解析（纯函数，便于单测）
 */
import type { ToolParameterSchema } from './ai.service'

const MAX_SCHEMA_DEPTH = 12

/**
 * 递归清洗单个 JSON Schema 节点：
 * 保留 enum / items / 嵌套 properties / required / anyOf / oneOf / allOf / 数值与长度约束等，
 * 剔除 $schema / $id 等部分大模型 API 会拒收的元字段，防止循环引用。
 */
function sanitizeSchemaNode(
  raw: unknown,
  depth: number,
  seen: WeakSet<object>
): ToolParameterSchema {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'string' }
  }
  if (depth >= MAX_SCHEMA_DEPTH || seen.has(raw)) {
    return { type: 'object' }
  }
  seen.add(raw)
  try {
    const src = raw as Record<string, unknown>
    const out: ToolParameterSchema = {}

    if (typeof src.type === 'string') {
      out.type = src.type
    } else if (Array.isArray(src.type)) {
      const types = src.type.filter((t): t is string => typeof t === 'string')
      if (types.length === 1) out.type = types[0]
      else if (types.length > 1) out.type = types
    }

    if (typeof src.title === 'string') out.title = src.title
    if (typeof src.description === 'string') out.description = src.description
    if (Array.isArray(src.enum)) out.enum = [...src.enum]
    if ('const' in src && src.const !== undefined) out.const = src.const
    if ('default' in src && src.default !== undefined) out.default = src.default

    if (typeof src.minimum === 'number') out.minimum = src.minimum
    if (typeof src.maximum === 'number') out.maximum = src.maximum
    if (typeof src.minLength === 'number') out.minLength = src.minLength
    if (typeof src.maxLength === 'number') out.maxLength = src.maxLength
    if (typeof src.minItems === 'number') out.minItems = src.minItems
    if (typeof src.maxItems === 'number') out.maxItems = src.maxItems
    if (typeof src.pattern === 'string') out.pattern = src.pattern
    if (typeof src.format === 'string') out.format = src.format

    if (src.items && typeof src.items === 'object' && !Array.isArray(src.items)) {
      out.items = sanitizeSchemaNode(src.items, depth + 1, seen)
    }

    if (src.properties && typeof src.properties === 'object' && !Array.isArray(src.properties)) {
      const props: Record<string, ToolParameterSchema> = {}
      for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
        props[k] = sanitizeSchemaNode(v, depth + 1, seen)
      }
      out.properties = props
    }

    if (Array.isArray(src.required)) {
      const req = src.required.filter((r): r is string => typeof r === 'string')
      if (req.length > 0) out.required = req
    }

    if (typeof src.additionalProperties === 'boolean') {
      out.additionalProperties = src.additionalProperties
    } else if (
      src.additionalProperties &&
      typeof src.additionalProperties === 'object' &&
      !Array.isArray(src.additionalProperties)
    ) {
      out.additionalProperties = sanitizeSchemaNode(src.additionalProperties, depth + 1, seen)
    }

    if (Array.isArray(src.anyOf)) {
      out.anyOf = src.anyOf.map(branch => sanitizeSchemaNode(branch, depth + 1, seen))
    }
    if (Array.isArray(src.oneOf)) {
      out.oneOf = src.oneOf.map(branch => sanitizeSchemaNode(branch, depth + 1, seen))
    }
    if (Array.isArray(src.allOf)) {
      out.allOf = src.allOf.map(branch => sanitizeSchemaNode(branch, depth + 1, seen))
    }

    // 既没 type 又没组合关键字时给一个兜底，避免部分供应商报缺 type
    if (!out.type && !out.anyOf && !out.oneOf && !out.allOf && !out.enum && !('const' in out)) {
      if (out.properties) out.type = 'object'
      else if (out.items) out.type = 'array'
      else out.type = 'string'
    }

    return out
  } finally {
    seen.delete(raw)
  }
}

/**
 * 清洗 MCP 工具的顶层 inputSchema，确保符合模型 Tool Calling 的 object 参数要求。
 */
export function sanitizeMcpInputSchema(inputSchema: unknown): {
  type: 'object'
  properties: Record<string, ToolParameterSchema>
  required?: string[]
} {
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
    return { type: 'object', properties: {} }
  }
  const src = inputSchema as Record<string, unknown>
  const seen = new WeakSet<object>()
  const properties: Record<string, ToolParameterSchema> = {}
  if (src.properties && typeof src.properties === 'object' && !Array.isArray(src.properties)) {
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      properties[k] = sanitizeSchemaNode(v, 1, seen)
    }
  }
  const required = Array.isArray(src.required)
    ? src.required.filter((r): r is string => typeof r === 'string')
    : undefined

  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {})
  }
}

export interface ParsedMcpToolResult {
  content: string
  images: string[]
  isError: boolean
}

function toImageDataUrl(mimeType: unknown, base64Data: unknown): string | null {
  if (typeof base64Data !== 'string' || !base64Data.trim()) return null
  const trimmed = base64Data.trim()
  if (trimmed.startsWith('data:image/')) return trimmed
  const mime = typeof mimeType === 'string' && mimeType.startsWith('image/')
    ? mimeType
    : 'image/png'
  return `data:${mime};base64,${trimmed}`
}

/**
 * 解析 MCP tools/call 返回对象：
 * - 提取 text / image / resource（文本或图片 blob）/ resource_link / audio
 * - 无文本但有 structuredContent 时序列化兜底
 * - 正确识别 isError === true
 */
export function parseMcpToolCallResult(raw: unknown): ParsedMcpToolResult {
  if (!raw || typeof raw !== 'object') {
    return { content: '', images: [], isError: false }
  }
  const result = raw as Record<string, unknown>
  const isError = result.isError === true
  const textParts: string[] = []
  const images: string[] = []

  const blocks = Array.isArray(result.content) ? result.content : []
  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    switch (block.type) {
      case 'text': {
        if (typeof block.text === 'string') {
          textParts.push(block.text)
        }
        break
      }
      case 'image': {
        const dataUrl = toImageDataUrl(block.mimeType, block.data)
        if (dataUrl) images.push(dataUrl)
        break
      }
      case 'resource': {
        const res = block.resource
        if (res && typeof res === 'object') {
          const r = res as Record<string, unknown>
          const uri = typeof r.uri === 'string' ? r.uri : ''
          const mime = typeof r.mimeType === 'string' ? r.mimeType : ''
          if (typeof r.text === 'string') {
            textParts.push(uri ? `[资源: ${uri}]\n${r.text}` : r.text)
          } else if (typeof r.blob === 'string') {
            if (mime.startsWith('image/')) {
              const dataUrl = toImageDataUrl(mime, r.blob)
              if (dataUrl) images.push(dataUrl)
            } else {
              textParts.push(`[二进制资源: ${uri || 'unknown'}${mime ? ` (${mime})` : ''}]`)
            }
          }
        }
        break
      }
      case 'resource_link': {
        const uri = typeof block.uri === 'string' ? block.uri : ''
        const label =
          (typeof block.title === 'string' && block.title) ||
          (typeof block.name === 'string' && block.name) ||
          uri
        const desc = typeof block.description === 'string' && block.description
          ? ` - ${block.description}`
          : ''
        if (uri || label) {
          textParts.push(`[资源链接: ${label}${uri && label !== uri ? ` (${uri})` : ''}${desc}]`)
        }
        break
      }
      case 'audio': {
        const mime = typeof block.mimeType === 'string' ? block.mimeType : 'audio'
        textParts.push(`[音频内容 (${mime})]`)
        break
      }
      default:
        break
    }
  }

  let content = textParts.join('\n')
  if (!content && result.structuredContent !== undefined && result.structuredContent !== null) {
    try {
      content = JSON.stringify(result.structuredContent, null, 2)
    } catch {
      content = String(result.structuredContent)
    }
  }

  return { content, images, isError }
}
