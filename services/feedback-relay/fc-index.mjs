/**
 * 阿里云函数计算 FC 3.0（Node.js 20 HTTP 函数）入口。
 *
 * 部署时在 FC 控制台选择：
 * - 地域：中国香港（cn-hongkong）
 * - 运行时：Node.js 20
 * - 函数类型：Web 函数 / 事件函数 + HTTP 触发器（handler: fc-index.handler）
 * - 环境变量：GITHUB_TOKEN（细粒度 PAT，仅授权目标私有反馈仓库的 Issues & Contents 读写）、GITHUB_OWNER、GITHUB_REPO
 */
import { createFeedbackHandler } from './handler.mjs'

const handleRequest = createFeedbackHandler()

/**
 * 兼容 FC 3.0 HTTP 触发器 (req, resp) 与标准事件格式 (event)。
 */
export async function handler(reqOrEvent, resp) {
  // 模式 1：FC HTTP 触发器 (req, resp)
  if (resp && typeof resp.setStatusCode === 'function') {
    const rawBody = await readStreamBody(reqOrEvent)
    const result = await handleRequest({
      method: reqOrEvent.method,
      path: reqOrEvent.path || reqOrEvent.url || '/',
      headers: reqOrEvent.headers || {},
      rawBody,
      remoteAddress: reqOrEvent.clientIP || '',
    })
    resp.setStatusCode(result.status)
    for (const [k, v] of Object.entries(result.headers || {})) {
      resp.setHeader(k, v)
    }
    resp.send(result.body)
    return
  }

  // 模式 2：FC 3.0 HTTP Event JSON（Buffer / Object）
  const event = Buffer.isBuffer(reqOrEvent)
    ? JSON.parse(reqOrEvent.toString('utf-8'))
    : typeof reqOrEvent === 'string'
      ? JSON.parse(reqOrEvent)
      : reqOrEvent || {}

  const http = event.requestContext?.http || {}
  const rawBody = event.isBase64Encoded && event.body
    ? Buffer.from(event.body, 'base64').toString('utf-8')
    : event.body || ''

  const result = await handleRequest({
    method: http.method || event.httpMethod || 'POST',
    path: event.rawPath || http.path || event.path || '/',
    headers: event.headers || {},
    rawBody,
    remoteAddress: http.sourceIp || '',
  })

  return {
    statusCode: result.status,
    headers: result.headers,
    body: result.body,
    isBase64Encoded: false,
  }
}

function readStreamBody(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.body === 'string') return resolve(req.body)
    if (Buffer.isBuffer(req.body)) return resolve(req.body.toString('utf-8'))
    const chunks = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}
