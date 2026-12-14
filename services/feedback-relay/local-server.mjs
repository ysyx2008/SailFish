/**
 * 本地联调服务器（Node 20+ 零依赖）：
 *   GITHUB_TOKEN=ghp_xxx node services/feedback-relay/local-server.mjs
 *
 * 桌面端开发联调时设置：
 *   SAILFISH_FEEDBACK_ENDPOINT=http://127.0.0.1:8787/api/feedback npm run dev
 */
import http from 'node:http'
import { createFeedbackHandler, MAX_BODY_BYTES } from './handler.mjs'

const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
const handle = createFeedbackHandler()

const server = http.createServer((req, res) => {
  const chunks = []
  let received = 0
  let aborted = false

  req.on('data', (chunk) => {
    received += chunk.length
    if (received > MAX_BODY_BYTES + 64 * 1024) {
      aborted = true
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: '反馈内容超出大小限制' }))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })

  req.on('end', async () => {
    if (aborted) return
    try {
      const url = new URL(req.url || '/', `http://${host}:${port}`)
      const result = await handle({
        method: req.method,
        path: url.pathname,
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString('utf-8'),
        remoteAddress: req.socket.remoteAddress || '',
      })
      res.writeHead(result.status, result.headers)
      res.end(result.body)
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Internal Error' }))
    }
  })
})

server.listen(port, host, () => {
  console.log(`[feedback-relay] listening on http://${host}:${port}/api/feedback`)
})
