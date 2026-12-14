/**
 * SailFish 应用内反馈中转服务核心处理逻辑（纯 Node 20+，零第三方依赖）。
 *
 * 职责：
 * 1. 校验请求体、截图数量与体积上限；
 * 2. 基于客户端 IP 做滑动窗口限流，防恶意刷 Issue；
 * 3. 将截图顺序上传至私有仓库独立 `assets` 分支（无外部图床，权限随私有仓库）；
 * 4. 在私有仓库创建结构化 Issue 并自动打上标签。
 */
import crypto from 'node:crypto'

export const MAX_BODY_BYTES = 3 * 1024 * 1024
export const MAX_SCREENSHOTS = 3
export const MAX_SINGLE_SCREENSHOT_BYTES = 900 * 1024
export const MAX_MESSAGE_CHARS = 8_000
export const MAX_CONTACT_CHARS = 200
export const MAX_SUMMARY_CHARS = 30_000

const ALLOWED_MIME = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
])

export class MemoryRateLimiter {
  constructor({ maxRequests = 5, windowMs = 60 * 60 * 1000 } = {}) {
    this.maxRequests = maxRequests
    this.windowMs = windowMs
    this.buckets = new Map()
  }

  allow(ip, now = Date.now()) {
    const key = ip || 'unknown'
    const cutoff = now - this.windowMs
    const prev = (this.buckets.get(key) || []).filter((ts) => ts > cutoff)
    if (prev.length >= this.maxRequests) {
      this.buckets.set(key, prev)
      return false
    }
    prev.push(now)
    this.buckets.set(key, prev)
    // 防止内存无限增长
    if (this.buckets.size > 5000) {
      for (const [k, list] of this.buckets) {
        if (list.every((ts) => ts <= cutoff)) this.buckets.delete(k)
      }
    }
    return true
  }
}

export function extractClientIp(headers = {}, remoteAddress = '') {
  const normalized = {}
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  }
  const xff = normalized['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim()
  }
  return normalized['x-real-ip'] || remoteAddress || 'unknown'
}

function estimateBase64Bytes(b64) {
  const cleaned = b64.replace(/\s+/g, '')
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad)
}

function normalizeOsLabel(platform) {
  if (platform === 'darwin') return 'os:mac'
  if (platform === 'win32') return 'os:win'
  if (platform === 'linux') return 'os:linux'
  return null
}

function buildIssueTitle(payload) {
  const prefix = payload.category === 'suggestion' ? '[建议]' : '[Bug]'
  const firstLine = (payload.message || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
  if (firstLine) {
    const clipped = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine
    return `${prefix} ${clipped}`
  }
  const ver = payload.env?.appVersion ? `v${payload.env.appVersion}` : 'unknown'
  const os = payload.env?.platform || 'unknown'
  return `${prefix} 截图反馈 (${ver} / ${os})`
}

function buildIssueBody(payload, uploadedAssets, { owner, repo, assetsBranch }) {
  const sections = []
  const typeLabel = payload.category === 'suggestion' ? '功能建议' : '问题报错'
  sections.push(`**类型**：${typeLabel}`)

  if (payload.env) {
    const e = payload.env
    const envBits = [
      e.appVersion ? `\`v${e.appVersion}\`` : null,
      e.platform ? `\`${e.platform} ${e.osRelease || ''} ${e.arch || ''}\``.trim() : null,
      e.totalMemoryMb ? `内存 ${Math.round(e.totalMemoryMb / 1024)} GB` : null,
      e.gpuDevice ? `显卡 ${e.gpuDevice}` : null,
    ].filter(Boolean)
    if (envBits.length > 0) {
      sections.push(`**环境**：${envBits.join(' · ')}`)
    }
  }

  if (payload.contact) {
    sections.push(`**联系方式**：${payload.contact}`)
  }

  sections.push('')
  sections.push('### 问题描述')
  sections.push(payload.message ? payload.message : '（用户未填写文字，详见下方截图）')

  if (uploadedAssets.length > 0) {
    sections.push('')
    sections.push('### 截图')
    for (let i = 0; i < uploadedAssets.length; i++) {
      const asset = uploadedAssets[i]
      const url = `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(assetsBranch)}/${asset.path}?raw=true`
      sections.push(`![${asset.name}](${url})`)
    }
    sections.push('')
    sections.push(`<!-- sailfish-feedback-assets: ${JSON.stringify(uploadedAssets.map((a) => a.path))} -->`)
  }

  if (payload.diagnosticsSummary) {
    sections.push('')
    sections.push('<details>')
    sections.push('<summary>脱敏诊断与近期日志</summary>')
    sections.push('')
    sections.push('```text')
    sections.push(payload.diagnosticsSummary)
    sections.push('```')
    sections.push('</details>')
  }

  return sections.join('\n')
}

async function githubRequest(fetchFn, token, url, options = {}) {
  const res = await fetchFn(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'SailFish-Feedback-Relay/1.0',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { raw: text }
  }
  return { ok: res.ok, status: res.status, data }
}

/** 确保私有仓库中存在独立 assets 分支，不存在则从默认分支 HEAD 切出 */
async function ensureAssetsBranch(fetchFn, { token, owner, repo, assetsBranch }) {
  const base = `https://api.github.com/repos/${owner}/${repo}`
  const refCheck = await githubRequest(fetchFn, token, `${base}/git/ref/heads/${encodeURIComponent(assetsBranch)}`)
  if (refCheck.ok) return
  if (refCheck.status !== 404) {
    throw new Error(`检查资源分支失败 (${refCheck.status})`)
  }

  const repoInfo = await githubRequest(fetchFn, token, base)
  if (!repoInfo.ok || !repoInfo.data?.default_branch) {
    throw new Error(`读取仓库默认分支失败 (${repoInfo.status})`)
  }
  const defaultBranch = repoInfo.data.default_branch
  const defaultRef = await githubRequest(
    fetchFn,
    token,
    `${base}/git/ref/heads/${encodeURIComponent(defaultBranch)}`
  )
  const sha = defaultRef.data?.object?.sha
  if (!defaultRef.ok || !sha) {
    throw new Error(`读取默认分支 HEAD 失败 (${defaultRef.status})`)
  }

  const created = await githubRequest(fetchFn, token, `${base}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({
      ref: `refs/heads/${assetsBranch}`,
      sha,
    }),
  })
  // 422 表示并发请求已经创建成功，直接放行
  if (!created.ok && created.status !== 422) {
    throw new Error(`创建资源分支失败 (${created.status})`)
  }
}

export function createFeedbackHandler(config = {}) {
  const token = config.githubToken ?? process.env.GITHUB_TOKEN ?? ''
  const owner = config.githubOwner ?? process.env.GITHUB_OWNER ?? ''
  const repo = config.githubRepo ?? process.env.GITHUB_REPO ?? ''
  const assetsBranch = config.assetsBranch ?? process.env.GITHUB_ASSETS_BRANCH ?? 'assets'
  const fetchFn = config.fetchFn ?? fetch
  const rateLimiter =
    config.rateLimiter ??
    new MemoryRateLimiter({
      maxRequests: Number(process.env.RATE_LIMIT_MAX || 5),
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60 * 60 * 1000),
    })

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-SailFish-Version',
  }

  const jsonResp = (status, body) => ({
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
    body: JSON.stringify(body),
  })

  return async function handleFeedbackRequest({ method, path = '/', headers = {}, rawBody = '', remoteAddress = '' }) {
    const upperMethod = String(method || 'GET').toUpperCase()

    if (upperMethod === 'OPTIONS') {
      return { status: 204, headers: corsHeaders, body: '' }
    }

    if (upperMethod === 'GET' && (path === '/health' || path === '/api/health')) {
      return jsonResp(200, { ok: true, service: 'sailfish-feedback-relay' })
    }

    if (upperMethod !== 'POST') {
      return jsonResp(405, { ok: false, error: 'Method Not Allowed' })
    }

    if (!token || !owner || !repo) {
      return jsonResp(500, { ok: false, error: '服务端未完整配置 GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO' })
    }

    if (Buffer.byteLength(rawBody, 'utf-8') > MAX_BODY_BYTES) {
      return jsonResp(413, { ok: false, error: '反馈内容超出大小限制' })
    }

    const clientIp = extractClientIp(headers, remoteAddress)
    if (!rateLimiter.allow(clientIp)) {
      return jsonResp(429, { ok: false, error: '提交过于频繁，请稍后再试' })
    }

    let payload
    try {
      payload = JSON.parse(rawBody || '{}')
    } catch {
      return jsonResp(400, { ok: false, error: '请求体不是有效的 JSON' })
    }

    const category = payload.category === 'suggestion' ? 'suggestion' : 'bug'
    const message = typeof payload.message === 'string' ? payload.message.trim().slice(0, MAX_MESSAGE_CHARS) : ''
    const contact = typeof payload.contact === 'string' ? payload.contact.trim().slice(0, MAX_CONTACT_CHARS) : ''
    const diagnosticsSummary =
      typeof payload.diagnosticsSummary === 'string'
        ? payload.diagnosticsSummary.trim().slice(0, MAX_SUMMARY_CHARS)
        : ''
    const screenshots = Array.isArray(payload.screenshots) ? payload.screenshots : []

    if (!message && screenshots.length === 0) {
      return jsonResp(400, { ok: false, error: '请填写问题描述或附带截图' })
    }

    if (screenshots.length > MAX_SCREENSHOTS) {
      return jsonResp(400, { ok: false, error: `最多支持 ${MAX_SCREENSHOTS} 张截图` })
    }

    const normalizedScreenshots = []
    for (let i = 0; i < screenshots.length; i++) {
      const s = screenshots[i]
      const ext = ALLOWED_MIME.get(s?.mimeType)
      if (!ext || typeof s?.base64 !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(s.base64)) {
        return jsonResp(400, { ok: false, error: `第 ${i + 1} 张截图格式无效` })
      }
      const cleanedB64 = s.base64.replace(/\s+/g, '')
      if (estimateBase64Bytes(cleanedB64) > MAX_SINGLE_SCREENSHOT_BYTES) {
        return jsonResp(413, { ok: false, error: `第 ${i + 1} 张截图超过大小限制` })
      }
      const safeName =
        typeof s.name === 'string' && s.name.trim()
          ? s.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
          : `screenshot-${i + 1}.${ext}`
      normalizedScreenshots.push({ name: safeName, ext, base64: cleanedB64 })
    }

    const cleanPayload = {
      category,
      message,
      contact: contact || undefined,
      diagnosticsSummary: diagnosticsSummary || undefined,
      env: payload.env && typeof payload.env === 'object' ? payload.env : undefined,
    }

    const uploadedAssets = []
    if (normalizedScreenshots.length > 0) {
      try {
        await ensureAssetsBranch(fetchFn, { token, owner, repo, assetsBranch })
        const now = new Date()
        const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
        const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
        const rand = crypto.randomBytes(4).toString('hex')

        // 顺序上传避免 GitHub Contents API 对同一分支并发写入产生 409 冲突
        for (let i = 0; i < normalizedScreenshots.length; i++) {
          const item = normalizedScreenshots[i]
          const assetPath = `attachments/${ym}/${stamp}-${rand}-${i + 1}.${item.ext}`
          const uploadRes = await githubRequest(
            fetchFn,
            token,
            `https://api.github.com/repos/${owner}/${repo}/contents/${assetPath}`,
            {
              method: 'PUT',
              body: JSON.stringify({
                message: `feedback: add screenshot ${assetPath}`,
                content: item.base64,
                branch: assetsBranch,
              }),
            }
          )
          if (!uploadRes.ok) {
            throw new Error(`上传截图失败 (${uploadRes.status})`)
          }
          uploadedAssets.push({ name: item.name, path: assetPath })
        }
      } catch (err) {
        return jsonResp(502, {
          ok: false,
          error: err instanceof Error ? err.message : '上传截图到反馈仓库失败',
        })
      }
    }

    const labels = ['user-feedback', category === 'suggestion' ? 'type:suggestion' : 'type:bug']
    const osLabel = normalizeOsLabel(cleanPayload.env?.platform)
    if (osLabel) labels.push(osLabel)
    if (typeof cleanPayload.env?.appVersion === 'string' && /^[0-9a-zA-Z._-]+$/.test(cleanPayload.env.appVersion)) {
      labels.push(`v${cleanPayload.env.appVersion}`)
    }

    const issueRes = await githubRequest(
      fetchFn,
      token,
      `https://api.github.com/repos/${owner}/${repo}/issues`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: buildIssueTitle(cleanPayload),
          body: buildIssueBody(cleanPayload, uploadedAssets, { owner, repo, assetsBranch }),
          labels,
        }),
      }
    )

    if (!issueRes.ok || typeof issueRes.data?.number !== 'number') {
      return jsonResp(502, {
        ok: false,
        error: `创建反馈单失败 (${issueRes.status})`,
      })
    }

    return jsonResp(201, {
      ok: true,
      issueNumber: issueRes.data.number,
    })
  }
}
