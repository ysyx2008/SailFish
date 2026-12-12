/**
 * 端点：一份地址 + 钥匙，底下勾选一串共用这份凭据的模型。
 * 保存端点时把每个勾选模型生成一条普通 AiProfile（带 endpointId），各处选模型的地方无感知。
 * 这里只放纯函数：怎么生成、怎么整组对齐、谁已经脱组。不联网、不落盘，写入在调用方。
 */
import type { AiEndpoint, AiEndpointModel, AiProfile, ApiFormat } from '@shared/types'

/**
 * 同步账本：记住每个端点上次同步时，给它名下每条配置写进去的内容摘要。
 * 下次同步拿现在的配置和摘要比：对不上就是用户单独改过，这条脱组，之后不再碰。
 */
export interface AiEndpointSyncBook {
  fingerprints: Record<string, Record<string, string>>
}

export function emptyAiEndpointSyncBook(): AiEndpointSyncBook {
  return { fingerprints: {} }
}

export function normalizeAiEndpointSyncBook(raw: unknown): AiEndpointSyncBook {
  const book = emptyAiEndpointSyncBook()
  if (!raw || typeof raw !== 'object') return book
  const prints = (raw as Partial<AiEndpointSyncBook>).fingerprints
  if (!prints || typeof prints !== 'object') return book
  for (const [endpointId, perProfile] of Object.entries(prints)) {
    if (!endpointId || !perProfile || typeof perProfile !== 'object') continue
    const clean: Record<string, string> = {}
    for (const [profileId, fp] of Object.entries(perProfile)) {
      if (profileId && typeof fp === 'string' && fp) clean[profileId] = fp
    }
    if (Object.keys(clean).length > 0) book.fingerprints[endpointId] = clean
  }
  return book
}

function optionalPositive(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function optionalFormat(value: unknown): ApiFormat | undefined {
  if (value === 'auto' || value === 'openai' || value === 'anthropic') return value
  return undefined
}

function parseEndpointModel(raw: unknown): AiEndpointModel | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  if (typeof item.model !== 'string' || !item.model.trim()) return null
  const parsed: AiEndpointModel = { model: item.model.trim() }
  if (item.supportsVision === true) parsed.supportsVision = true
  const contextLength = optionalPositive(item.contextLength)
  if (contextLength !== undefined) parsed.contextLength = contextLength
  const maxOutputTokens = optionalPositive(item.maxOutputTokens)
  if (maxOutputTokens !== undefined) parsed.maxOutputTokens = maxOutputTokens
  return parsed
}

function parseEndpoint(raw: unknown, seen: Set<string>): AiEndpoint | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id || seen.has(item.id)) return null
  if (typeof item.name !== 'string' || !item.name.trim()) return null
  if (typeof item.apiUrl !== 'string' || !item.apiUrl.trim()) return null
  seen.add(item.id)
  const models: AiEndpointModel[] = []
  const seenModels = new Set<string>()
  if (Array.isArray(item.models)) {
    for (const rawModel of item.models) {
      const parsed = parseEndpointModel(rawModel)
      if (parsed && !seenModels.has(parsed.model)) {
        seenModels.add(parsed.model)
        models.push(parsed)
      }
    }
  }
  const endpoint: AiEndpoint = {
    id: item.id,
    name: item.name.trim(),
    apiUrl: item.apiUrl.trim(),
    apiKey: typeof item.apiKey === 'string' ? item.apiKey : '',
    models,
  }
  if (typeof item.proxy === 'string' && item.proxy) endpoint.proxy = item.proxy
  const apiFormat = optionalFormat(item.apiFormat)
  if (apiFormat) endpoint.apiFormat = apiFormat
  return endpoint
}

/** 落盘读回来的端点列表：坏条目丢掉，重复 id 只留第一条。 */
export function sanitizeAiEndpoints(raw: unknown): AiEndpoint[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  return raw
    .map(item => parseEndpoint(item, seen))
    .filter((item): item is AiEndpoint => item !== null)
}

/** 一条生成配置的稳定 id：同一个端点 + 同一个模型，永远算出同一个。 */
export function profileIdForEndpointModel(endpointId: string, model: string): string {
  return `ep:${endpointId}:${encodeURIComponent(model)}`
}

export function endpointProfileName(endpointName: string, model: string): string {
  return `${endpointName} · ${model}`
}

function buildEndpointProfile(endpoint: AiEndpoint, entry: AiEndpointModel): AiProfile {
  const profile: AiProfile = {
    id: profileIdForEndpointModel(endpoint.id, entry.model),
    endpointId: endpoint.id,
    name: endpointProfileName(endpoint.name, entry.model),
    apiUrl: endpoint.apiUrl,
    apiKey: endpoint.apiKey,
    model: entry.model,
    modelType: entry.supportsVision ? 'vision' : 'general',
    apiFormat: endpoint.apiFormat ?? 'auto',
  }
  if (endpoint.proxy) profile.proxy = endpoint.proxy
  if (entry.contextLength !== undefined) profile.contextLength = entry.contextLength
  if (entry.maxOutputTokens !== undefined) profile.maxOutputTokens = entry.maxOutputTokens
  return profile
}

function hashString(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 同步管着的字段的内容摘要。用户在配置表单里改了任何一个，摘要就对不上。
 * 空字符串和没填按一回事算：表单里代理留空保存，不该被当成「改过」。
 */
export function endpointProfileFingerprint(profile: AiProfile): string {
  const text = (value: string | undefined): string | null => (value ? value : null)
  const num = (value: number | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null
  return hashString(JSON.stringify({
    name: text(profile.name),
    apiUrl: text(profile.apiUrl),
    apiKey: text(profile.apiKey),
    proxy: text(profile.proxy),
    apiFormat: profile.apiFormat ?? 'auto',
    model: text(profile.model),
    contextLength: num(profile.contextLength),
    maxOutputTokens: num(profile.maxOutputTokens),
    temperature: num(profile.temperature),
    modelType: profile.modelType ?? 'general',
    visionProfileId: text(profile.visionProfileId),
  }))
}

/**
 * 这条生成配置现在算不算脱组：落盘标记为准；标记还没来得及置上时，
 * 拿账本摘要比一比也能认出来（界面上标「已脱组」用这个）。
 */
export function isEndpointProfileDetached(profile: AiProfile, book: AiEndpointSyncBook): boolean {
  if (!profile.endpointId) return false
  if (profile.endpointDetached) return true
  const stored = book.fingerprints[profile.endpointId]?.[profile.id]
  if (stored === undefined) return false
  return stored !== endpointProfileFingerprint(profile)
}

function repairActiveId(profiles: AiProfile[], activeId: string): string {
  const ids = new Set(profiles.map(profile => profile.id))
  if (activeId && ids.has(activeId)) return activeId
  const firstText = profiles.find(profile => profile.modelType !== 'vision')
  return firstText?.id ?? profiles[0]?.id ?? ''
}

export interface ApplyAiEndpointResult {
  profiles: AiProfile[]
  activeId: string
  book: AiEndpointSyncBook
  changed: boolean
}

/**
 * 保存一个端点后，把它名下的配置整组对齐：
 * 新勾的补上，取消勾选的删掉，凭据与参数整组刷新；
 * 用户单独改过的当场标脱组、原样留下，之后不再碰；
 * 别人的配置（手填的、公司清单的、其他端点的）原样不动。
 */
export function applyAiEndpoint(
  profiles: AiProfile[],
  activeId: string,
  endpoint: AiEndpoint,
  book: AiEndpointSyncBook,
): ApplyAiEndpointResult {
  const desired = new Map<string, AiEndpointModel>()
  for (const entry of endpoint.models) {
    const id = profileIdForEndpointModel(endpoint.id, entry.model)
    if (!desired.has(id)) desired.set(id, entry)
  }

  const fingerprints: Record<string, string> = { ...(book.fingerprints[endpoint.id] ?? {}) }
  const next: AiProfile[] = []
  const covered = new Set<string>()

  for (const profile of profiles) {
    if (profile.endpointId !== endpoint.id) {
      next.push(profile)
      continue
    }
    if (profile.endpointDetached) {
      // 已脱组：单独维护，占住这个模型的位置，不再生成第二条
      next.push(profile)
      covered.add(profile.id)
      delete fingerprints[profile.id]
      continue
    }
    const stored = fingerprints[profile.id]
    if (stored !== undefined && stored !== endpointProfileFingerprint(profile)) {
      // 摘要对不上 = 用户单独改过：标脱组，原样留下
      next.push({ ...profile, endpointDetached: true })
      covered.add(profile.id)
      delete fingerprints[profile.id]
      continue
    }
    const entry = desired.get(profile.id)
    if (!entry) {
      // 取消勾选了：删掉，账本一并清
      delete fingerprints[profile.id]
      continue
    }
    const fresh = buildEndpointProfile(endpoint, entry)
    next.push(fresh)
    fingerprints[profile.id] = endpointProfileFingerprint(fresh)
    covered.add(profile.id)
  }

  for (const [id, entry] of desired) {
    if (covered.has(id)) continue
    const fresh = buildEndpointProfile(endpoint, entry)
    next.push(fresh)
    fingerprints[id] = endpointProfileFingerprint(fresh)
  }

  const nextBook: AiEndpointSyncBook = {
    fingerprints: { ...book.fingerprints, [endpoint.id]: fingerprints },
  }
  const nextActive = repairActiveId(next, activeId)
  const changed =
    nextActive !== activeId ||
    JSON.stringify(profiles) !== JSON.stringify(next) ||
    JSON.stringify(book) !== JSON.stringify(nextBook)
  return { profiles: next, activeId: nextActive, book: nextBook, changed }
}

export interface RemoveAiEndpointResult {
  profiles: AiProfile[]
  activeId: string
  book: AiEndpointSyncBook
  changed: boolean
}

/**
 * 删端点：还跟着端点的配置一并删掉；已脱组的留下，
 * 摘掉端点标记，变成一条普通的手填配置。
 */
export function removeAiEndpoint(
  profiles: AiProfile[],
  activeId: string,
  endpointId: string,
  book: AiEndpointSyncBook,
): RemoveAiEndpointResult {
  const next: AiProfile[] = []
  for (const profile of profiles) {
    if (profile.endpointId !== endpointId) {
      next.push(profile)
      continue
    }
    if (profile.endpointDetached) {
      const { endpointId: _endpointId, endpointDetached: _detached, ...rest } = profile
      next.push(rest)
    }
    // 没脱组的跟着端点一起走，不留
  }
  const nextFingerprints = { ...book.fingerprints }
  delete nextFingerprints[endpointId]
  const nextBook: AiEndpointSyncBook = { fingerprints: nextFingerprints }
  const nextActive = repairActiveId(next, activeId)
  const changed =
    nextActive !== activeId ||
    JSON.stringify(profiles) !== JSON.stringify(next) ||
    JSON.stringify(book) !== JSON.stringify(nextBook)
  return { profiles: next, activeId: nextActive, book: nextBook, changed }
}
