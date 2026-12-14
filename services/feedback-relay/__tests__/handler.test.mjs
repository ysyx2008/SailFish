import test from 'node:test'
import assert from 'node:assert/strict'
import { createFeedbackHandler, MemoryRateLimiter } from '../handler.mjs'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }
}

test('GET /health 返回 200', async () => {
  const handle = createFeedbackHandler({ githubToken: 'tok' })
  const res = await handle({ method: 'GET', path: '/health' })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)
})

test('按 IP 限流超过阈值返回 429', async () => {
  const limiter = new MemoryRateLimiter({ maxRequests: 1, windowMs: 60_000 })
  const fetchFn = async () => makeJsonResponse(201, { number: 1 })
  const handle = createFeedbackHandler({
    githubToken: 'tok',
    githubOwner: 'example-org',
    githubRepo: 'feedback-private',
    fetchFn,
    rateLimiter: limiter,
  })

  const req = {
    method: 'POST',
    path: '/api/feedback',
    headers: { 'x-forwarded-for': '1.2.3.4' },
    rawBody: JSON.stringify({ category: 'bug', message: 'first' }),
  }
  const r1 = await handle(req)
  assert.equal(r1.status, 201)
  const r2 = await handle(req)
  assert.equal(r2.status, 429)
})

test('上传截图到缺失的 assets 分支时自动创建分支，并创建带图和标签的 Issue', async () => {
  const calls = []
  const fetchFn = async (url, init) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/git/ref/heads/assets')) return makeJsonResponse(404, { message: 'Not Found' })
    if (url.endsWith('/repos/example-org/feedback-private')) return makeJsonResponse(200, { default_branch: 'main' })
    if (url.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: 'abc123' } })
    if (url.endsWith('/git/refs')) return makeJsonResponse(201, { ref: 'refs/heads/assets' })
    if (url.includes('/contents/attachments/')) return makeJsonResponse(201, { content: { path: 'ok' } })
    if (url.endsWith('/issues')) return makeJsonResponse(201, { number: 15 })
    return makeJsonResponse(500, { error: 'unexpected url ' + url })
  }

  const handle = createFeedbackHandler({
    githubToken: 'test-token',
    githubOwner: 'example-org',
    githubRepo: 'feedback-private',
    assetsBranch: 'assets',
    fetchFn,
    rateLimiter: new MemoryRateLimiter({ maxRequests: 10, windowMs: 60_000 }),
  })

  const res = await handle({
    method: 'POST',
    path: '/api/feedback',
    headers: { 'x-forwarded-for': '8.8.8.8' },
    rawBody: JSON.stringify({
      category: 'bug',
      message: '截图里按钮重叠了\n第二行补充说明',
      contact: 'qq:999',
      env: { appVersion: '11.17.0', platform: 'win32', osRelease: '10.0', arch: 'x64' },
      diagnosticsSummary: 'SailFish 11.17.0 log tail',
      screenshots: [{ name: 'bug.png', mimeType: 'image/png', base64: TINY_PNG_B64 }],
    }),
  })

  assert.equal(res.status, 201)
  assert.deepEqual(JSON.parse(res.body), { ok: true, issueNumber: 15 })

  const createBranchCall = calls.find((c) => c.url.endsWith('/git/refs'))
  assert.deepEqual(createBranchCall.body, { ref: 'refs/heads/assets', sha: 'abc123' })

  const uploadCall = calls.find((c) => c.url.includes('/contents/attachments/'))
  assert.equal(uploadCall.method, 'PUT')
  assert.equal(uploadCall.body.branch, 'assets')

  const issueCall = calls.find((c) => c.url.endsWith('/issues'))
  assert.equal(issueCall.body.title, '[Bug] 截图里按钮重叠了')
  assert.deepEqual(issueCall.body.labels, ['user-feedback', 'type:bug', 'os:win', 'v11.17.0'])
  assert.ok(issueCall.body.body.includes('?raw=true'))
  assert.ok(issueCall.body.body.includes('SailFish 11.17.0 log tail'))
  assert.ok(issueCall.body.body.includes('qq:999'))
})

test('缺少描述且无截图时返回 400', async () => {
  const handle = createFeedbackHandler({
    githubToken: 'tok',
    githubOwner: 'example-org',
    githubRepo: 'feedback-private',
    rateLimiter: new MemoryRateLimiter({ maxRequests: 10, windowMs: 60_000 }),
  })
  const res = await handle({
    method: 'POST',
    path: '/api/feedback',
    rawBody: JSON.stringify({ category: 'bug', message: '', screenshots: [] }),
  })
  assert.equal(res.status, 400)
})
