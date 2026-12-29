/**
 * 会话增量持久化 —— meta.json + steps/messages.jsonl
 *
 * 布局：
 *   history/{agent|watch}/<date>/<sessionId>/
 *     meta.json          # 小文件：身份、标题、状态、watermark
 *     steps.jsonl        # 追加写 AgentStepRecord
 *     messages.jsonl     # 追加写 messages
 *
 * 兼容：同目录下旧的 `<sessionId>.json` 单体文件仍可读；下次 save 转为目录格式。
 * 标题变更只改 meta.json；checkpoint 只追加增量行，避免整份 transcript 反复全量写。
 *
 * 崩溃安全：
 * - 先 append jsonl，再写 meta。若 crash 在中间，下次 save 用磁盘实际行数作 watermark，避免重复追加。
 * - 若磁盘行数 > 内存条数（异常回退）则全量重写。
 */
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type { AgentRecord, AgentStepRecord, ApprovalMode, ExpertTeamView, OrganizationView, SubAgentResult } from '@shared/types'
import { isAbortSource, isApprovalMode, isAssignedBy } from '@shared/types'
import {
  forEachBoundedJsonlLineAsync,
  forEachBoundedJsonlLineSync,
  stubHugeJsonlLine,
  type BoundedJsonlLine,
} from './jsonl-bounded-read'
import { writeFileAtomic } from '../../utils/atomic-write'
import { normalizeAgentRecord } from '../../utils/normalize'
import { createLogger } from '../../utils/logger'
import {
  getAgentDateDir,
  getAgentRecordPath,
  sanitizeAgentFilename,
  isolateCorruptFile,
  readAgentRecordFile,
  readAgentRecordFileAsync,
} from './agent-storage'

const log = createLogger('SessionPersistence')

/** 读会话时的场景选择。默认完整读回；按需跳过前端或检索不需要的大字段。 */
export interface ReadSessionOptions {
  omitCanvasData?: boolean
  /** 只读步骤的调用方不解析完整模型对话。 */
  omitMessages?: boolean
  /** 仅需元数据（如已加载技能）时跳过 steps.jsonl。 */
  omitSteps?: boolean
  /** 跳过上下文压缩归档原文（前端渲染/列表无需归档正文）。 */
  omitArchives?: boolean
  /** 跳过交接工作上下文（仅后端恢复模型上下文时需要）。 */
  omitWorkingContext?: boolean
}

/** 只要裁掉了任意字段即视为残缺读，绝不能拿这份记录整份回写磁盘。 */
export function isPartialReadOptions(options?: ReadSessionOptions): boolean {
  return !!(
    options?.omitCanvasData
    || options?.omitMessages
    || options?.omitSteps
    || options?.omitArchives
    || options?.omitWorkingContext
  )
}

export interface SessionMeta {
  id: string
  timestamp: number
  terminalId: string
  agentKey?: string
  kind?: AgentRecord['kind']
  terminalType: AgentRecord['terminalType']
  sshHost?: string
  userTask: string
  title?: string
  titleLocked?: boolean
  approval?: AgentRecord['approval']
  assignedBy?: AgentRecord['assignedBy']
  userSpoke?: AgentRecord['userSpoke']
  goal?: AgentRecord['goal']
  finalResult?: string
  duration: number
  status: AgentRecord['status']
  abortSource?: AgentRecord['abortSource']
  tokenUsage?: AgentRecord['tokenUsage']
  artifacts?: AgentRecord['artifacts']
  loadedSkills?: AgentRecord['loadedSkills']
  userDismissedSkills?: AgentRecord['userDismissedSkills']
  workingContext?: AgentRecord['workingContext']
  /** 兼容历史老格式：新写入已外置到 archives/<id>.json，仅保留旧记录只读兼容 */
  compressedArchives?: AgentRecord['compressedArchives']
  /** 外置在 archives/ 目录下的压缩归档 ID 列表（按时间顺序） */
  compressedArchiveIds?: string[]
  lastPromptUsage?: AgentRecord['lastPromptUsage']
  /** 已持久化的 steps 条数（jsonl 行数） */
  stepCount: number
  /** 已持久化的 messages 条数 */
  messageCount: number
  /**
   * 步骤上最新的组织快照（按步骤 id）。
   * steps.jsonl 是追加写，步骤创建后组织再长出来不会回头改那一行；快照放 meta 里，
   * 每次存盘按 updatedAt 覆盖，重开时再用它盖回步骤。
   */
  organizations?: Record<string, OrganizationView>
  /** 步骤上的子 Agent / 团聊实时快照；和 organizations 同一类问题、同一种存法 */
  liveSteps?: Record<string, StepSnapshot>
}

export interface StepSnapshot {
  at: number
  subAgents?: SubAgentResult[]
  expertTeam?: ExpertTeamView
}

type CompressedArchiveEntry = NonNullable<AgentRecord['compressedArchives']>[number]

function sessionDir(agentDir: string, dateStr: string, recordId: string): string {
  return path.join(getAgentDateDir(agentDir, dateStr), sanitizeAgentFilename(recordId))
}

function metaPath(dir: string): string {
  return path.join(dir, 'meta.json')
}

function stepsPath(dir: string): string {
  return path.join(dir, 'steps.jsonl')
}

function messagesPath(dir: string): string {
  return path.join(dir, 'messages.jsonl')
}

function archivesDir(dir: string): string {
  return path.join(dir, 'archives')
}

/** 归档文件名：常规 ID 直接映射，特殊字符做安全替换并附短哈希防碰撞与路径穿越。 */
function safeArchiveFilename(id: string): string {
  if (/^[A-Za-z0-9_-]{1,80}$/.test(id)) return `${id}.json`
  const sanitized = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'archive'
  const hash = crypto.createHash('sha1').update(id).digest('hex').slice(0, 8)
  return `${sanitized}_${hash}.json`
}

function archiveFilePath(dir: string, id: string): string {
  return path.join(archivesDir(dir), safeArchiveFilename(id))
}

/** 归档创建后不可变：按 ID 增量写入独立文件，已存在直接跳过，避免 meta.json 随压缩次数膨胀。 */
function writeCompressedArchives(dir: string, archives?: AgentRecord['compressedArchives']): void {
  if (!archives?.length) return
  let dirReady = false
  for (const archive of archives) {
    if (!archive?.id) continue
    const filePath = archiveFilePath(dir, archive.id)
    if (fs.existsSync(filePath)) continue
    if (!dirReady) {
      fs.mkdirSync(archivesDir(dir), { recursive: true })
      dirReady = true
    }
    writeFileAtomic(filePath, JSON.stringify(archive))
  }
}

function isValidArchiveEntry(raw: unknown): raw is CompressedArchiveEntry {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  return typeof obj.id === 'string' && obj.id.length > 0 && Array.isArray(obj.messages)
}

function mergeArchives(
  external: CompressedArchiveEntry[],
  legacy?: AgentRecord['compressedArchives'],
): AgentRecord['compressedArchives'] | undefined {
  if (external.length === 0 && !legacy?.length) return undefined
  const seen = new Set<string>()
  const merged: CompressedArchiveEntry[] = []
  for (const item of external) {
    if (!item?.id || seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  if (legacy?.length) {
    for (const item of legacy) {
      if (!item?.id || seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
    }
  }
  return merged.length > 0 ? merged : undefined
}

function readCompressedArchives(dir: string, meta: SessionMeta): AgentRecord['compressedArchives'] | undefined {
  const aDir = archivesDir(dir)
  const external: CompressedArchiveEntry[] = []
  const loadedFiles = new Set<string>()

  if (fs.existsSync(aDir)) {
    // 优先按 meta 记录的顺序读取
    for (const id of meta.compressedArchiveIds ?? []) {
      const filename = safeArchiveFilename(id)
      const filePath = path.join(aDir, filename)
      loadedFiles.add(filename)
      try {
        if (!fs.existsSync(filePath)) continue
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown
        if (isValidArchiveEntry(parsed)) external.push(parsed)
      } catch (e) {
        log.warn(`Skip corrupt archive file ${filePath}:`, e)
      }
    }
    // 补读崩溃在写完归档、写 meta 前留下的文件
    try {
      const extra: CompressedArchiveEntry[] = []
      for (const name of fs.readdirSync(aDir)) {
        if (!name.endsWith('.json') || loadedFiles.has(name)) continue
        const filePath = path.join(aDir, name)
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown
          if (isValidArchiveEntry(parsed)) extra.push(parsed)
        } catch (e) {
          log.warn(`Skip corrupt archive file ${filePath}:`, e)
        }
      }
      extra.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      external.push(...extra)
    } catch { /* 目录不可读则仅用已读出的部分 */ }
  }

  return mergeArchives(external, meta.compressedArchives)
}

async function readCompressedArchivesAsync(dir: string, meta: SessionMeta): Promise<AgentRecord['compressedArchives'] | undefined> {
  const aDir = archivesDir(dir)
  const external: CompressedArchiveEntry[] = []
  const loadedFiles = new Set<string>()

  let dirEntries: string[] | null = null
  try {
    dirEntries = await fs.promises.readdir(aDir)
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log.warn(`Failed to list archive dir ${aDir}:`, e)
    }
  }

  if (dirEntries && dirEntries.length > 0) {
    const entrySet = new Set(dirEntries)
    for (const id of meta.compressedArchiveIds ?? []) {
      const filename = safeArchiveFilename(id)
      if (!entrySet.has(filename)) continue
      loadedFiles.add(filename)
      const filePath = path.join(aDir, filename)
      try {
        const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as unknown
        if (isValidArchiveEntry(parsed)) external.push(parsed)
      } catch (e) {
        log.warn(`Skip corrupt archive file ${filePath}:`, e)
      }
    }
    const extra: CompressedArchiveEntry[] = []
    for (const name of dirEntries) {
      if (!name.endsWith('.json') || loadedFiles.has(name)) continue
      const filePath = path.join(aDir, name)
      try {
        const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as unknown
        if (isValidArchiveEntry(parsed)) extra.push(parsed)
      } catch (e) {
        log.warn(`Skip corrupt archive file ${filePath}:`, e)
      }
    }
    extra.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    external.push(...extra)
  }

  return mergeArchives(external, meta.compressedArchives)
}

/** 整份重写元数据时，不让不带这几项的记录把已记下的标题锁、审批方式、出身、用户是否说过话、归档索引抹掉 */
function mergeTitleLock(meta: SessionMeta, existing: SessionMeta | null): SessionMeta {
  if (existing?.titleLocked) meta.titleLocked = true
  if (!meta.approval && existing?.approval) meta.approval = existing.approval
  if (!meta.assignedBy && existing?.assignedBy) meta.assignedBy = existing.assignedBy
  if (existing?.userSpoke) meta.userSpoke = true
  if (!meta.compressedArchiveIds?.length && existing?.compressedArchiveIds?.length) {
    meta.compressedArchiveIds = [...existing.compressedArchiveIds]
  }
  if (!meta.compressedArchiveIds?.length && !meta.compressedArchives?.length && existing?.compressedArchives?.length) {
    meta.compressedArchives = existing.compressedArchives
  }
  if (existing?.organizations) {
    const merged: Record<string, OrganizationView> = { ...(meta.organizations ?? {}) }
    for (const [stepId, old] of Object.entries(existing.organizations)) {
      const current = merged[stepId]
      if (!current || (current.updatedAt ?? 0) < (old.updatedAt ?? 0)) merged[stepId] = old
    }
    meta.organizations = merged
  }
  if (existing?.liveSteps) {
    const merged: Record<string, StepSnapshot> = { ...(meta.liveSteps ?? {}) }
    for (const [stepId, old] of Object.entries(existing.liveSteps)) {
      const current = merged[stepId]
      if (!current || current.at < old.at) merged[stepId] = old
    }
    meta.liveSteps = merged
  }
  return meta
}

function recordToMeta(record: AgentRecord, stepCount: number, messageCount: number): SessionMeta {
  const meta: SessionMeta = {
    id: record.id,
    timestamp: record.timestamp,
    terminalId: record.terminalId,
    agentKey: record.agentKey,
    kind: record.kind,
    terminalType: record.terminalType,
    sshHost: record.sshHost,
    userTask: record.userTask,
    finalResult: record.finalResult,
    duration: record.duration,
    status: record.status,
    stepCount,
    messageCount,
  }
  if (record.title?.trim()) meta.title = record.title.trim()
  if (record.titleLocked) meta.titleLocked = true
  if (record.approval) meta.approval = record.approval
  if (record.assignedBy) meta.assignedBy = record.assignedBy
  if (record.userSpoke) meta.userSpoke = true
  if (record.status === 'aborted' && isAbortSource(record.abortSource)) meta.abortSource = record.abortSource
  // 目标清掉时记录上就没有这一项；整份重写元数据不沿用旧的
  if (record.goal) meta.goal = { ...record.goal }
  if (record.tokenUsage) meta.tokenUsage = record.tokenUsage
  if (record.artifacts) meta.artifacts = record.artifacts
  if (Array.isArray(record.loadedSkills)) meta.loadedSkills = [...record.loadedSkills]
  if (Array.isArray(record.userDismissedSkills)) meta.userDismissedSkills = [...record.userDismissedSkills]
  if (Array.isArray(record.workingContext)) {
    meta.workingContext = record.workingContext
  }
  // 压缩归档原文已外置到 archives/<id>.json，meta.json 只保留轻量 ID 列表
  if (Array.isArray(record.compressedArchives) && record.compressedArchives.length > 0) {
    meta.compressedArchiveIds = record.compressedArchives
      .map(a => a?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  }
  if (record.lastPromptUsage) meta.lastPromptUsage = { ...record.lastPromptUsage }
  const organizations: Record<string, OrganizationView> = {}
  const liveSteps: Record<string, StepSnapshot> = {}
  for (const step of record.steps ?? []) {
    if (step.organization) organizations[step.id] = step.organization
    if (step.subAgents || step.expertTeam) {
      liveSteps[step.id] = {
        at: step.snapshotAt ?? 0,
        ...(step.subAgents ? { subAgents: step.subAgents } : {}),
        ...(step.expertTeam ? { expertTeam: step.expertTeam } : {}),
      }
    }
  }
  if (Object.keys(organizations).length > 0) meta.organizations = organizations
  if (Object.keys(liveSteps).length > 0) meta.liveSteps = liveSteps
  return meta
}

function metaToRecord(
  meta: SessionMeta,
  steps: AgentStepRecord[],
  messages: AgentRecord['messages'],
  compressedArchives?: AgentRecord['compressedArchives'],
  options?: ReadSessionOptions,
): AgentRecord {
  const record = normalizeAgentRecord({
    id: meta.id,
    timestamp: meta.timestamp,
    terminalId: meta.terminalId,
    agentKey: meta.agentKey,
    kind: meta.kind,
    terminalType: meta.terminalType,
    sshHost: meta.sshHost,
    userTask: meta.userTask,
    title: meta.title,
    titleLocked: meta.titleLocked,
    ...(isApprovalMode(meta.approval) ? { approval: meta.approval } : {}),
    ...(isAssignedBy(meta.assignedBy) ? { assignedBy: meta.assignedBy } : {}),
    ...(meta.userSpoke === true ? { userSpoke: true as const } : {}),
    ...(meta.goal ? { goal: meta.goal } : {}),
    steps,
    messages,
    finalResult: meta.finalResult,
    duration: meta.duration,
    status: meta.status,
    ...(meta.status === 'aborted' && isAbortSource(meta.abortSource) ? { abortSource: meta.abortSource } : {}),
    tokenUsage: meta.tokenUsage,
    artifacts: meta.artifacts,
    loadedSkills: meta.loadedSkills,
    userDismissedSkills: meta.userDismissedSkills,
    ...(options?.omitWorkingContext ? {} : { workingContext: meta.workingContext }),
    ...(options?.omitArchives ? {} : { compressedArchives }),
    ...(meta.lastPromptUsage ? { lastPromptUsage: meta.lastPromptUsage } : {}),
  })
  if ((meta.organizations || meta.liveSteps) && record.steps.length > 0) {
    record.steps = record.steps.map(step => {
      const organization = meta.organizations?.[step.id]
      const snapshot = meta.liveSteps?.[step.id]
      // 步骤自己要是比 meta 里的快照还新（例如整份重写过），别用旧快照盖回去
      const useSnapshot = !!snapshot && (step.snapshotAt ?? 0) <= snapshot.at
      const useOrganization = !!organization && (step.organization?.updatedAt ?? 0) <= (organization.updatedAt ?? 0)
      if (!useOrganization && !useSnapshot) return step
      return {
        ...step,
        ...(useOrganization ? { organization } : {}),
        ...(useSnapshot && snapshot?.subAgents ? { subAgents: snapshot.subAgents } : {}),
        ...(useSnapshot && snapshot?.expertTeam ? { expertTeam: snapshot.expertTeam } : {}),
        ...(useSnapshot && snapshot ? { snapshotAt: Math.max(step.snapshotAt ?? 0, snapshot.at) } : {}),
      }
    })
  }
  return record
}

function applyReadOptions<T>(value: T, options?: ReadSessionOptions): T {
  if (!options?.omitCanvasData || !value || typeof value !== 'object') return value
  if (!('canvasData' in value) || (value as { canvasData?: unknown }).canvasData == null) {
    return value
  }
  delete (value as { canvasData?: unknown }).canvasData
  return value
}

function parseJsonlLine<T>(
  filePath: string,
  line: BoundedJsonlLine,
  lineIndex: number,
  options?: ReadSessionOptions,
): T | undefined {
  if (line.kind === 'huge') {
    log.warn(`Skip huge jsonl line in ${filePath}: ${line.bytes} bytes`)
    return applyReadOptions(stubHugeJsonlLine(line, filePath, lineIndex) as T, options)
  }
  const trimmed = line.text.trim()
  if (!trimmed) return undefined
  try {
    return applyReadOptions(JSON.parse(trimmed) as T, options)
  } catch (e) {
    log.warn(`Skip corrupt jsonl line in ${filePath}:`, e)
    return undefined
  }
}

/**
 * 非空行数（用作 watermark；含可能损坏的行，防止 crash 后重复 append）。
 * 超大行只计数，不把整行装进字符串。
 */
export function countJsonlLines(filePath: string): number {
  try {
    let n = 0
    forEachBoundedJsonlLineSync(filePath, (line) => {
      if (line.kind === 'huge') n++
      else if (line.text.trim()) n++
    })
    return n
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 0
    throw e
  }
}

function readJsonl<T>(filePath: string, options?: ReadSessionOptions): T[] {
  if (!fs.existsSync(filePath)) return []
  const out: T[] = []
  forEachBoundedJsonlLineSync(filePath, (line, lineIndex) => {
    const parsed = parseJsonlLine<T>(filePath, line, lineIndex, options)
    if (parsed !== undefined) out.push(parsed)
  })
  return out
}

async function readJsonlAsync<T>(filePath: string, options?: ReadSessionOptions): Promise<T[]> {
  const out: T[] = []
  try {
    await forEachBoundedJsonlLineAsync(filePath, (line, lineIndex) => {
      const parsed = parseJsonlLine<T>(filePath, line, lineIndex, options)
      if (parsed !== undefined) out.push(parsed)
    })
    return out
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw e
  }
}

function appendJsonl(filePath: string, items: unknown[]): void {
  if (items.length === 0) return
  const chunk = items.map(i => JSON.stringify(i)).join('\n') + '\n'
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, chunk, 'utf-8')
}

function writeJsonl(filePath: string, items: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  if (items.length === 0) {
    writeFileAtomic(filePath, '')
    return
  }
  writeFileAtomic(filePath, items.map(i => JSON.stringify(i)).join('\n') + '\n')
}

function readMeta(dir: string): SessionMeta | null {
  const p = metaPath(dir)
  try {
    if (!fs.existsSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as SessionMeta
  } catch (e) {
    isolateCorruptFile(p)
    log.error(`Corrupt session meta: ${p}`, e)
    return null
  }
}

async function readMetaAsync(dir: string): Promise<SessionMeta | null> {
  const p = metaPath(dir)
  try {
    const content = await fs.promises.readFile(p, 'utf-8')
    return JSON.parse(content) as SessionMeta
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    isolateCorruptFile(p)
    log.error(`Corrupt session meta: ${p}`, e)
    return null
  }
}

function writeMeta(dir: string, meta: SessionMeta): void {
  fs.mkdirSync(dir, { recursive: true })
  writeFileAtomic(metaPath(dir), JSON.stringify(meta, null, 2))
}

/** 从目录组装完整 AgentRecord */
export function readSessionDir(
  dir: string,
  onCorrupt?: (corruptPath: string | null, error: unknown) => void,
  options?: ReadSessionOptions
): AgentRecord | null {
  try {
    const meta = readMeta(dir)
    if (!meta) return null
    const steps = options?.omitSteps ? [] : readJsonl<AgentStepRecord>(stepsPath(dir), options)
    const messages = options?.omitMessages ? [] : readJsonl<NonNullable<AgentRecord['messages']>[number]>(messagesPath(dir), options)
    const archives = options?.omitArchives ? undefined : readCompressedArchives(dir, meta)
    return metaToRecord(meta, steps, messages, archives, options)
  } catch (e) {
    onCorrupt?.(dir, e)
    return null
  }
}

export async function readSessionDirAsync(
  dir: string,
  onCorrupt?: (corruptPath: string | null, error: unknown) => void,
  options?: ReadSessionOptions
): Promise<AgentRecord | null> {
  try {
    const meta = await readMetaAsync(dir)
    if (!meta) return null
    const [steps, messages, archives] = await Promise.all([
      options?.omitSteps ? [] : readJsonlAsync<AgentStepRecord>(stepsPath(dir), options),
      options?.omitMessages ? [] : readJsonlAsync<NonNullable<AgentRecord['messages']>[number]>(messagesPath(dir), options),
      options?.omitArchives ? undefined : readCompressedArchivesAsync(dir, meta),
    ])
    return metaToRecord(meta, steps, messages, archives, options)
  } catch (e) {
    onCorrupt?.(dir, e)
    return null
  }
}

/**
 * 读取会话：优先目录格式，其次旧单体 .json。
 */
export function readSessionRecord(
  agentDir: string,
  dateStr: string,
  recordId: string,
  onCorrupt?: (corruptPath: string | null, error: unknown) => void,
  options?: ReadSessionOptions
): AgentRecord | null {
  const dir = sessionDir(agentDir, dateStr, recordId)
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    const fromDir = readSessionDir(dir, onCorrupt, options)
    if (fromDir) return fromDir
    // 目录损坏时回退旧单体文件（若仍存在）
  }
  return applyRecordReadOptions(
    readAgentRecordFile(getAgentRecordPath(agentDir, dateStr, recordId), onCorrupt),
    options
  )
}

export async function readSessionRecordAsync(
  agentDir: string,
  dateStr: string,
  recordId: string,
  onCorrupt?: (corruptPath: string | null, error: unknown) => void,
  options?: ReadSessionOptions
): Promise<AgentRecord | null> {
  const dir = sessionDir(agentDir, dateStr, recordId)
  try {
    const st = await fs.promises.stat(dir)
    if (st.isDirectory()) {
      const fromDir = await readSessionDirAsync(dir, onCorrupt, options)
      if (fromDir) return fromDir
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      onCorrupt?.(dir, e)
    }
  }
  return applyRecordReadOptions(
    await readAgentRecordFileAsync(getAgentRecordPath(agentDir, dateStr, recordId), onCorrupt),
    options
  )
}

export function applyRecordReadOptions(
  record: AgentRecord | null,
  options?: ReadSessionOptions
): AgentRecord | null {
  if (!record || !options) return record
  if (options.omitSteps) {
    record.steps = []
  } else if (options.omitCanvasData && record.steps?.length) {
    for (const step of record.steps) {
      if (step.canvasData) delete step.canvasData
    }
  }
  if (options.omitMessages) record.messages = []
  if (options.omitArchives) delete record.compressedArchives
  if (options.omitWorkingContext) delete record.workingContext
  return record
}

/** 会话目录绝对路径（不含 .json） */
export function getSessionDirPath(agentDir: string, dateStr: string, recordId: string): string {
  return sessionDir(agentDir, dateStr, recordId)
}

export interface SaveSessionOptions {
  /** 强制全量重写 jsonl（图片外化等原地改写步骤内容时使用） */
  forceRewrite?: boolean
  /**
   * 调用方确知上次写到这里已落盘的条数（同一进程里自己刚写的）。给了就不再把整个 jsonl 数一遍行数。
   * 只该由同一个写入方在同一进程里传；重开进程后第一次存不要传，让它按磁盘实际行数对齐。
   */
  knownCounts?: { steps: number; messages: number }
}

/**
 * 增量保存：只追加新增 steps/messages，meta 始终小文件覆盖。
 * 步数未变时只写 meta（标题/状态/token 等）；首次或无法增量时全量写目录格式。
 * 若存在旧 .json 则删除。
 */
export function saveSessionRecord(
  agentDir: string,
  record: AgentRecord,
  options?: SaveSessionOptions
): void {
  const dateStr = new Date(record.timestamp).toISOString().split('T')[0]
  const dir = sessionDir(agentDir, dateStr, record.id)
  const legacyPath = getAgentRecordPath(agentDir, dateStr, record.id)

  saveSessionRecordToDir(dir, record, options)

  // 清理旧单体文件
  if (fs.existsSync(legacyPath) && fs.statSync(legacyPath).isFile()) {
    try {
      fs.unlinkSync(legacyPath)
    } catch (e) {
      log.warn(`Failed to remove legacy session file ${legacyPath}:`, e)
    }
  }
}

/**
 * 同一套增量保存，写到调用方给定的目录（不按 `<日期>/<记录号>` 推目录）。
 * 供目录布局不同于主历史树的存放处复用（伙计的对话记录放在各自主会话下面）。
 */
export function saveSessionRecordToDir(
  dir: string,
  record: AgentRecord,
  options?: SaveSessionOptions
): void {
  const steps = record.steps || []
  const messages = record.messages || []

  let existingMeta: SessionMeta | null = null
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    existingMeta = readMeta(dir)
  }

  // 磁盘实际行数可能 > meta（append 成功但 meta 未写完的 crash）；取 max 作 watermark 防重复
  const known = existingMeta ? options?.knownCounts : undefined
  const diskStepLines = existingMeta ? (known ? known.steps : countJsonlLines(stepsPath(dir))) : 0
  const diskMessageLines = existingMeta ? (known ? known.messages : countJsonlLines(messagesPath(dir))) : 0
  const baseSteps = existingMeta ? Math.max(existingMeta.stepCount, diskStepLines) : 0
  const baseMessages = existingMeta ? Math.max(existingMeta.messageCount, diskMessageLines) : 0

  const forceRewrite = options?.forceRewrite === true
  // 内存比磁盘短 → 异常回退或损坏行导致不一致，走全量重写
  const canAppend =
    !forceRewrite &&
    !!existingMeta &&
    steps.length >= baseSteps &&
    messages.length >= baseMessages

  if (canAppend && existingMeta) {
    const newSteps = steps.slice(baseSteps)
    const newMessages = messages.slice(baseMessages)
    appendJsonl(stepsPath(dir), newSteps)
    appendJsonl(messagesPath(dir), newMessages)
    writeCompressedArchives(dir, record.compressedArchives)
    writeMeta(dir, mergeTitleLock(recordToMeta(record, steps.length, messages.length), existingMeta))
  } else {
    // 全量重写目录（首次 / forceRewrite / 回退）
    fs.mkdirSync(dir, { recursive: true })
    writeJsonl(stepsPath(dir), steps)
    writeJsonl(messagesPath(dir), messages)
    writeCompressedArchives(dir, record.compressedArchives)
    writeMeta(dir, mergeTitleLock(recordToMeta(record, steps.length, messages.length), existingMeta))
  }
}

/**
 * 仅更新标题（及索引侧需要的 meta 字段）。目录不存在则返回 false。
 */
export function updateSessionTitle(
  agentDir: string,
  dateStr: string,
  recordId: string,
  title: string,
  titleLocked?: boolean
): boolean {
  const trimmed = title.trim()
  if (!trimmed) return false
  const dir = sessionDir(agentDir, dateStr, recordId)
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false
  const meta = readMeta(dir)
  if (!meta) return false
  const lock = titleLocked === true
  if (meta.title === trimmed && (!lock || meta.titleLocked)) return true
  meta.title = trimmed
  if (lock) meta.titleLocked = true
  writeMeta(dir, meta)
  return true
}

/** 仅更新审批方式（只改 meta.json）。目录不存在则返回 false。 */
export function updateSessionApproval(
  agentDir: string,
  dateStr: string,
  recordId: string,
  approval: ApprovalMode
): boolean {
  const dir = sessionDir(agentDir, dateStr, recordId)
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false
  const meta = readMeta(dir)
  if (!meta) return false
  if (meta.approval === approval) return true
  meta.approval = approval
  writeMeta(dir, meta)
  return true
}

/** 删除会话目录（若存在）。删除失败返回 false，便于调用方回退删旧 .json。 */
export function deleteSessionDir(agentDir: string, dateStr: string, recordId: string): boolean {
  const dir = sessionDir(agentDir, dateStr, recordId)
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return !fs.existsSync(dir)
  } catch (e) {
    log.warn(`Failed to delete session dir ${dir}:`, e)
    return false
  }
}

/**
 * 列出某日下的会话 id（兼容 .json 文件与会话目录）。
 * 返回值不含扩展名，供调用方拼路径。
 */
export function listSessionIdsInDateDir(agentDir: string, dateStr: string): string[] {
  const dateDir = getAgentDateDir(agentDir, dateStr)
  if (!fs.existsSync(dateDir)) return []
  const ids = new Set<string>()
  for (const name of fs.readdirSync(dateDir)) {
    if (name.includes('.corrupt.')) continue
    const full = path.join(dateDir, name)
    if (name.endsWith('.json') && fs.statSync(full).isFile()) {
      ids.add(name.replace(/\.json$/, ''))
      continue
    }
    if (fs.statSync(full).isDirectory() && fs.existsSync(metaPath(full))) {
      ids.add(name)
    }
  }
  return Array.from(ids).sort()
}
