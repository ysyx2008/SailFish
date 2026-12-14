/**
 * MCP Elicitation 请求解析与响应构造（纯函数）
 */
import type {
  McpElicitationField,
  McpElicitationRequest,
  McpElicitationResponse
} from '@shared/types'

/** 校验 URL 模式下外部链接的协议，仅允许 http/https，防止 file:// / javascript: 注入 */
export function isSafeElicitationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function parseSchemaField(
  name: string,
  raw: unknown,
  requiredSet: Set<string>
): McpElicitationField | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const prop = raw as Record<string, unknown>
  const title = typeof prop.title === 'string' ? prop.title : undefined
  const description = typeof prop.description === 'string' ? prop.description : undefined
  const required = requiredSet.has(name)

  // 单选枚举：enum (+ 可选 enumNames) 或 oneOf: [{ const, title }]
  if (prop.type === 'string' && Array.isArray(prop.enum)) {
    const enumVals = prop.enum.filter((v): v is string => typeof v === 'string')
    const enumNames = Array.isArray(prop.enumNames) ? prop.enumNames : []
    const options = enumVals.map((value, idx) => ({
      value,
      label: typeof enumNames[idx] === 'string' && enumNames[idx] ? (enumNames[idx] as string) : value
    }))
    return {
      name,
      type: 'enum',
      title,
      description,
      required,
      defaultValue: typeof prop.default === 'string' ? prop.default : undefined,
      options
    }
  }

  if (prop.type === 'string' && Array.isArray(prop.oneOf)) {
    const options: Array<{ value: string; label: string }> = []
    for (const item of prop.oneOf) {
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>
        if (typeof entry.const === 'string') {
          options.push({
            value: entry.const,
            label: typeof entry.title === 'string' && entry.title ? entry.title : entry.const
          })
        }
      }
    }
    if (options.length > 0) {
      return {
        name,
        type: 'enum',
        title,
        description,
        required,
        defaultValue: typeof prop.default === 'string' ? prop.default : undefined,
        options
      }
    }
  }

  // 多选枚举：array + items.enum 或 items.anyOf
  if (prop.type === 'array' && prop.items && typeof prop.items === 'object') {
    const items = prop.items as Record<string, unknown>
    const options: Array<{ value: string; label: string }> = []
    if (Array.isArray(items.enum)) {
      for (const v of items.enum) {
        if (typeof v === 'string') options.push({ value: v, label: v })
      }
    } else if (Array.isArray(items.anyOf)) {
      for (const item of items.anyOf) {
        if (item && typeof item === 'object') {
          const entry = item as Record<string, unknown>
          if (typeof entry.const === 'string') {
            options.push({
              value: entry.const,
              label: typeof entry.title === 'string' && entry.title ? entry.title : entry.const
            })
          }
        }
      }
    }
    return {
      name,
      type: 'multi_enum',
      title,
      description,
      required,
      defaultValue: Array.isArray(prop.default)
        ? prop.default.filter((v): v is string => typeof v === 'string')
        : undefined,
      options
    }
  }

  if (prop.type === 'boolean') {
    return {
      name,
      type: 'boolean',
      title,
      description,
      required,
      defaultValue: typeof prop.default === 'boolean' ? prop.default : undefined
    }
  }

  if (prop.type === 'number' || prop.type === 'integer') {
    return {
      name,
      type: prop.type,
      title,
      description,
      required,
      defaultValue: typeof prop.default === 'number' ? prop.default : undefined,
      minimum: typeof prop.minimum === 'number' ? prop.minimum : undefined,
      maximum: typeof prop.maximum === 'number' ? prop.maximum : undefined
    }
  }

  // 默认按 string 处理
  return {
    name,
    type: 'string',
    title,
    description,
    required,
    defaultValue: typeof prop.default === 'string' ? prop.default : undefined,
    format: typeof prop.format === 'string' ? prop.format : undefined,
    minLength: typeof prop.minLength === 'number' ? prop.minLength : undefined,
    maxLength: typeof prop.maxLength === 'number' ? prop.maxLength : undefined
  }
}

/**
 * 将 MCP `elicitation/create` 的 params 转为前后端共用的 McpElicitationRequest。
 */
export function parseElicitationRequest(
  params: Record<string, unknown>,
  serverId: string,
  serverName: string,
  requestId: string
): McpElicitationRequest {
  const message = typeof params.message === 'string' ? params.message : ''

  if (params.mode === 'url' && typeof params.url === 'string') {
    return {
      requestId,
      serverId,
      serverName,
      mode: 'url',
      message,
      url: params.url,
      elicitationId: typeof params.elicitationId === 'string' ? params.elicitationId : undefined
    }
  }

  const fields: McpElicitationField[] = []
  const schema = params.requestedSchema
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    const s = schema as Record<string, unknown>
    const requiredSet = new Set<string>(
      Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string') : []
    )
    if (s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)) {
      for (const [key, prop] of Object.entries(s.properties as Record<string, unknown>)) {
        const parsed = parseSchemaField(key, prop, requiredSet)
        if (parsed) fields.push(parsed)
      }
    }
  }

  return {
    requestId,
    serverId,
    serverName,
    mode: 'form',
    message,
    fields
  }
}

/**
 * 将 McpElicitationResponse 规范化为 MCP SDK ElicitResult。
 */
export function buildElicitationResult(response: McpElicitationResponse): {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
} {
  if (response.action !== 'accept') {
    return { action: response.action }
  }
  return {
    action: 'accept',
    ...(response.content ? { content: response.content } : {})
  }
}
