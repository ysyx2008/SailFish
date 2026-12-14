/**
 * MCP 服务器配置（前后端 / 工作台 descriptor 共用）
 */

/** 连接失败里用户能感知的一类原因；界面按这类说话，不展示程序内部报错 */
export type McpConnectErrorKind = 'network' | 'timeout' | 'dns' | 'refused' | 'auth'

export interface McpServerConfig {
  id: string
  name: string
  enabled: boolean
  /** 'http' = Streamable HTTP；'sse' = 旧 SSE（兼容）；'stdio' = 本地进程 */
  transport: 'stdio' | 'sse' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  /**
   * 单次工具调用超时（毫秒）。
   * 缺省 120000（2 分钟）；CUA 等长任务可设到 600000（10 分钟）。
   */
  timeoutMs?: number
  /**
   * 何时该用（给模型看的短触发说明；进 skill / MCP 目录）。
   * 旧配置可缺省；新保存/新启用必须非空且经用户确认。
   */
  whenToUse?: string
}

/** MCP Elicitation 表单字段（规范支持扁平原始类型 + 单/多选枚举） */
export interface McpElicitationField {
  name: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi_enum'
  title?: string
  description?: string
  required?: boolean
  defaultValue?: string | number | boolean | string[]
  options?: Array<{ value: string; label: string }>
  format?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}

/** MCP Server 发往客户端的 Elicitation 请求（桌面弹窗展示用） */
export interface McpElicitationRequest {
  requestId: string
  serverId: string
  serverName: string
  mode: 'form' | 'url'
  message: string
  fields?: McpElicitationField[]
  url?: string
  elicitationId?: string
}

/** 用户对 MCP Elicitation 请求的回复 */
export interface McpElicitationResponse {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}
