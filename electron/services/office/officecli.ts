/**
 * OfficeCLI 通用基础设施（支持 Word .docx/.wps、PPT .pptx/.dps、Excel .xlsx/.et）
 * 统一封装二进制定位、WPS 扩展名透明代理、结构化查询、批量原位编辑、
 * 高保真 HTML 预览、排版/公式体检、缩略图渲染、修订审阅与模板合并。
 */

import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { appPath } from '../agent/skills/coding/app-path'
import {
  isOfficeCliExitSuccess,
  rewriteArgRef,
  type ArgPathRef,
} from './officecli-passthrough'

const BINARY_NAME = process.platform === 'win32' ? 'officecli.exe' : 'officecli'
const BUILDER_OS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'mac',
  win32: 'win',
  linux: 'linux',
}
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_BUFFER_CHARS = 32 * 1024 * 1024

export class OfficeCliNotFoundError extends Error {
  constructor() {
    super('officecli not found')
    this.name = 'OfficeCliNotFoundError'
  }
}

export const OFFICECLI_BATCH_ROLLBACK_SUFFIX = '（整批已原子回滚，原文件未被修改）'

export function formatPartialCommitRollbackMessage(rawMessage: string, committedCount: number): string {
  if (rawMessage.endsWith(OFFICECLI_BATCH_ROLLBACK_SUFFIX)) {
    const cleaned = rawMessage.slice(0, -OFFICECLI_BATCH_ROLLBACK_SUFFIX.length)
    return `${cleaned}（当前子批已原子回滚，但前 ${committedCount} 项操作已写入磁盘，如需还原可从旁边 .bak 备份恢复）`
  }
  return `${rawMessage}（注意：前 ${committedCount} 项操作已写入磁盘，如需还原可从旁边 .bak 备份恢复）`
}

export class OfficeCliError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly suggestion?: string
  ) {
    super(message)
    this.name = 'OfficeCliError'
  }
}

export type OfficeCliViewMode = 'outline' | 'annotated' | 'text' | 'stats' | 'html' | 'issues'

export interface OfficeCliQueryNode {
  path: string
  type: string
  text?: string
  preview?: string
  style?: string
  childCount?: number
  format?: Record<string, unknown>
  children?: OfficeCliQueryNode[]
}

export interface OfficeCliBatchCommand {
  command: 'add' | 'set' | 'remove' | 'move' | 'swap' | 'get' | 'query'
  parent?: string
  path?: string
  path2?: string
  selector?: string
  type?: string
  from?: string
  after?: string
  before?: string
  index?: number
  to?: string
  props?: Record<string, string>
}

export interface OfficeCliBatchItemResult {
  index: number
  success: boolean
  output?: string
  error?: string | { error?: string; code?: string; suggestion?: string }
}

export interface OfficeCliBatchResult {
  results: OfficeCliBatchItemResult[]
  warnings?: string[]
  atomicRolledBack?: boolean
  summary: {
    total: number
    executed: number
    succeeded: number
    failed: number
    skipped: number
    atomicRolledBack?: boolean
  }
}

const BATCH_WARNING_LINE_RE = /^WARNING:\s*(.+)$/

/** 从 officecli batch 的逐条输出中提取 WARNING 行（去重、保留顺序） */
export function extractOfficeCliBatchWarnings(
  result: Pick<OfficeCliBatchResult, 'results' | 'warnings'>
): string[] {
  const seen = new Set<string>()
  const warnings: string[] = []
  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      warnings.push(trimmed)
    }
  }
  if (Array.isArray(result.warnings)) {
    for (const w of result.warnings) push(w)
  }
  for (const item of result.results) {
    if (!item.output) continue
    for (const rawLine of item.output.split(/\r?\n/)) {
      const match = rawLine.trim().match(BATCH_WARNING_LINE_RE)
      if (match) push(match[1])
    }
  }
  return warnings
}

/** 剥离 batch 单条输出中的 WARNING 行，避免在明细列表与末尾告警区块重复展示 */
export function stripOfficeCliBatchWarningLines(output: string): string {
  return output
    .split(/\r?\n/)
    .filter(line => !BATCH_WARNING_LINE_RE.test(line.trim()))
    .join('\n')
    .trim()
}

/** 格式化 batch 告警摘要（无告警时返回空串，方便直接拼接到工具返回末尾） */
export function formatOfficeCliBatchWarningsHint(warnings: readonly string[] | undefined): string {
  if (!warnings || warnings.length === 0) return ''
  const unique = Array.from(new Set(warnings.map(w => w.trim()).filter(Boolean)))
  if (unique.length === 0) return ''
  const lines = unique.slice(0, 10).map(w => `- ${w}`)
  const more = unique.length > 10 ? `\n- ... 另有 ${unique.length - 10} 条告警` : ''
  return `\n\n警告（部分属性或选项未生效）：\n${lines.join('\n')}${more}`
}

export interface OfficeCliIssue {
  id: string
  type: number
  subtype?: string
  severity: number // 0 = error, 1 = warning, 2 = info
  path?: string
  message: string
  suggestion?: string
  context?: string
}

export interface OfficeCliIssuesResult {
  count: number
  issues: OfficeCliIssue[]
}

export interface OfficeCliMergeResult {
  output: string
  replacedKeys: number
  unresolvedPlaceholders: string[]
  message: string
}

export interface OfficeCliRunArgsOptions {
  stdin?: string
  /** 只读源文件引用（如 get/query/dump/raw/validate/view 源文档、merge 模板），WPS 自动只读中转 */
  readOnlyPath?: { original: string; ref: ArgPathRef }
  /** 写入目标文件引用（如 set/batch/import/merge 输出），WPS 经临时 OOXML 原子写回 */
  writePath?: { original: string; ref: ArgPathRef; proxyWps: boolean }
  /** 运行前先安静关闭对应常驻句柄（如 create --force / merge --force） */
  closeBeforeRun?: string[]
  /** 需要确保父目录存在的输出路径（如 create / merge） */
  ensureParentDir?: string[]
}

export interface OfficeCliRunArgsResult {
  stdout: string
  stderr: string
  code: number | null
  jsonPayload: Record<string, unknown> | null
  succeeded: boolean
}

function atomicCopyFile(src: string, dst: string): void {
  const dir = path.dirname(dst)
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const tmpTarget = `${dst}.${process.pid}.tmp`
  fs.copyFileSync(src, tmpTarget)
  fs.renameSync(tmpTarget, dst)
}

export interface OfficeWordRevision {
  id: string
  path: string
  type: 'ins' | 'del' | 'other'
  text: string
  author: string
  date: string
  nativePath?: string
}

const WPS_PROXY_EXT: Record<string, string> = {
  '.wps': '.docx',
  '.wpt': '.docx',
  '.et': '.xlsx',
  '.ett': '.xlsx',
  '.dps': '.pptx',
  '.dpt': '.pptx',
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (isFile(candidate)) return candidate
  }
  const localBin = path.join(os.homedir(), '.local', 'bin', name)
  if (isFile(localBin)) return localBin
  return undefined
}

function proxyTargetExt(filePath: string): string | undefined {
  return WPS_PROXY_EXT[path.extname(filePath).toLowerCase()]
}

/** 从 stdout 解析 JSON 对象（兼容工具首行可能输出非 JSON 提示信息） */
export function parseJsonEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    const braceIdx = trimmed.indexOf('{')
    if (braceIdx > 0) {
      try {
        return JSON.parse(trimmed.slice(braceIdx)) as Record<string, unknown>
      } catch {
        return null
      }
    }
    return null
  }
}

export function extractOfficeCliError(
  payload: Record<string, unknown> | null,
  fallback: string
): OfficeCliError {
  if (payload && typeof payload.error === 'object' && payload.error !== null) {
    const errObj = payload.error as Record<string, unknown>
    const msg = typeof errObj.error === 'string' ? errObj.error : fallback
    const code = typeof errObj.code === 'string' ? errObj.code : undefined
    const suggestion = typeof errObj.suggestion === 'string' ? errObj.suggestion : undefined
    return new OfficeCliError(msg, code, suggestion)
  }
  if (payload && typeof payload.error === 'string') {
    return new OfficeCliError(payload.error)
  }
  if (payload && typeof payload.message === 'string' && payload.success === false) {
    return new OfficeCliError(payload.message)
  }
  return new OfficeCliError(fallback)
}

const EXTERNAL_ASSET_RE = /d\.officecli\.ai|fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net/i
const CORE_RENDER_SCRIPT_RE = /\bfunction\s+_wordInit\b|\bfunction\s+scaleSlides\b/

/**
 * 清理 OfficeCLI 生成的预览 HTML 中的外部网络资源加载（字体 CDN、KaTeX/Three.js CDN 等）：
 * 1. 避免在 Electron 严格 CSP（style-src 'self' 'unsafe-inline'）下触发外链拦截报错；
 * 2. 避免离线或内网环境下发起不必要的第三方请求。
 * 完整保留本地 @font-face、Word 分页脚本（_wordInit）与 PPT 缩放/缩略图交互脚本。
 */
export function sanitizeOfficePreviewHtml(html: string): string {
  if (!html) return html
  return html
    // 移除指向外部 HTTP(S) 的 <link> 标签（样式表、preconnect 等）
    .replace(/<link\b[^>]*\bhref\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*>/gi, '')
    // 移除外部 HTTP(S) CSS @import
    .replace(/@import\s+url\(\s*['"]?https?:\/\/[^)]+\)\s*;?/gi, '')
    // 移除外部脚本 / 纯外链加载脚本，对包含核心渲染逻辑的脚本仅将 _loadKatexLazy 替换为离线降级
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs: string, body: string) => {
      if (/\bsrc\s*=\s*(?:"https?:\/\/|'https?:\/\/|https?:\/\/)/i.test(attrs)) {
        return ''
      }
      if (!EXTERNAL_ASSET_RE.test(body)) {
        return full
      }
      if (!CORE_RENDER_SCRIPT_RE.test(body)) {
        return ''
      }
      const patched = body.replace(
        /function\s+_loadKatexLazy\s*\([^)]*\)\s*\{[\s\S]*?document\.head\.appendChild\(s\);\s*\}/,
        `function _loadKatexLazy(){document.querySelectorAll('.katex-formula:not(.katex-rendered)').forEach(function(el){el.textContent=el.dataset.formula;el.style.fontFamily='monospace';el.style.color='#666';el.classList.add('katex-rendered');});}`
      )
      return `<script${attrs}>${patched}</script>`
    })
}

export class OfficeCli {
  private static cachedBinary?: string
  /** 进程内按规范化文件路径的串行互斥队列，防止同一文件并发拉起多个 officecli 触发文件占用锁 */
  private static readonly fileLocks = new Map<string, Promise<void>>()
  /**
   * 记录上次由 OfficeCli 读/写后文件的磁盘签名（mtimeMs + size）。
   * 若文件被非 OfficeCli 工具（如 pptxgenjs / exceljs / 外部软件）覆盖修改，
   * 下次操作前自动 close 释放陈旧的常驻进程缓存，杜绝返回旧页数/旧缩略图。
   */
  private static readonly knownFileStats = new Map<string, { mtimeMs: number; size: number }>()

  private static statSignature(filePath: string): { mtimeMs: number; size: number } | null {
    try {
      const st = fs.statSync(filePath)
      return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null
    } catch {
      return null
    }
  }

  protected static async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(filePath)
    const prev = OfficeCli.fileLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    const tail = prev.then(() => current, () => current)
    OfficeCli.fileLocks.set(key, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (OfficeCli.fileLocks.get(key) === tail) {
        OfficeCli.fileLocks.delete(key)
      }
    }
  }

  static locate(): string | undefined {
    if (OfficeCli.cachedBinary && isFile(OfficeCli.cachedBinary)) {
      return OfficeCli.cachedBinary
    }
    const found = OfficeCli.candidates().find(isFile) ?? findOnPath(BINARY_NAME)
    if (found) OfficeCli.cachedBinary = found
    return found
  }

  static resetCacheForTest(): void {
    OfficeCli.cachedBinary = undefined
  }

  static create(timeoutMs = DEFAULT_TIMEOUT_MS): OfficeCli {
    const binary = OfficeCli.locate()
    if (!binary) throw new OfficeCliNotFoundError()
    return new OfficeCli(binary, timeoutMs)
  }

  private static candidates(): string[] {
    const list: string[] = []
    if (process.resourcesPath) {
      list.push(path.join(process.resourcesPath, 'officecli', BINARY_NAME))
    }
    const osDir = BUILDER_OS[process.platform]
    if (osDir) {
      const roots = new Set([appPath(), process.cwd()].filter((p): p is string => Boolean(p)))
      for (const root of roots) {
        list.push(path.join(root, 'resources', 'officecli', `${osDir}-${process.arch}`, BINARY_NAME))
      }
    }
    return list
  }

  constructor(
    protected readonly binary: string,
    protected readonly timeoutMs = DEFAULT_TIMEOUT_MS
  ) {}

  /**
   * 透明支持新版 WPS（.wps/.wpt → .docx、.et/.ett → .xlsx、.dps/.dpt → .pptx）：
   * 通过临时 OOXML 文件中转并在写入成功后原子写回。
   */
  protected async withCompatibleFile<T>(
    filePath: string,
    writeBack: boolean,
    fn: (effectivePath: string) => Promise<T>
  ): Promise<T> {
    return await OfficeCli.withFileLock(filePath, async () => {
      const targetExt = proxyTargetExt(filePath)
      if (!targetExt) {
        const key = path.resolve(filePath)
        const prevSig = OfficeCli.knownFileStats.get(key)
        const currSig = OfficeCli.statSignature(filePath)
        if (
          prevSig
          && currSig
          && (prevSig.mtimeMs !== currSig.mtimeMs || prevSig.size !== currSig.size)
        ) {
          // 磁盘文件已被外部工具修改：先释放陈旧的 OfficeCLI 常驻进程缓存
          await this.execRaw(['close', filePath]).catch(() => {})
          OfficeCli.knownFileStats.delete(key)
        }
        try {
          return await fn(filePath)
        } finally {
          const afterSig = OfficeCli.statSignature(filePath)
          if (afterSig) OfficeCli.knownFileStats.set(key, afterSig)
          else OfficeCli.knownFileStats.delete(key)
        }
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-officecli-'))
      const proxyPath = path.join(tmpDir, `${path.basename(filePath, path.extname(filePath))}${targetExt}`)
      try {
        fs.copyFileSync(filePath, proxyPath)
        const result = await fn(proxyPath)
        if (writeBack) {
          const tmpTarget = `${filePath}.${process.pid}.tmp`
          fs.copyFileSync(proxyPath, tmpTarget)
          fs.renameSync(tmpTarget, filePath)
        }
        return result
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  }

  /** 关闭某文件对应的后台常驻进程（释放文件句柄与内存缓存，避免外部覆盖写盘后读到旧版本） */
  async closeQuietly(filePath: string): Promise<void> {
    await OfficeCli.withFileLock(filePath, async () => {
      try {
        await this.execRaw(['close', filePath])
      } catch {
        // 忽略未打开时的报错
      } finally {
        OfficeCli.knownFileStats.delete(path.resolve(filePath))
      }
    })
  }

  /** 查看文档内容（outline / annotated / text / stats / html） */
  async view(
    filePath: string,
    mode: OfficeCliViewMode,
    opts?: { start?: number; end?: number; maxLines?: number; cols?: string; page?: string }
  ): Promise<string> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const args = ['view', effectivePath, mode]
      if (opts?.start !== undefined) args.push('--start', String(opts.start))
      if (opts?.end !== undefined) args.push('--end', String(opts.end))
      if (opts?.maxLines !== undefined) args.push('--max-lines', String(opts.maxLines))
      if (opts?.cols) args.push('--cols', opts.cols)
      if (opts?.page) args.push('--page', opts.page)
      const { stdout, stderr, code } = await this.execRaw(args)
      if (code !== 0) {
        throw new OfficeCliError(stderr.trim() || stdout.trim() || `officecli view failed (exit ${code})`)
      }
      return stdout
        .split(/\r?\n/)
        .filter(line => !line.startsWith('officecli: refreshed '))
        .join('\n')
        .trim()
    })
  }

  /** 将 Word / PPT 文档渲染为高保真独立 HTML（自动兼容直接输出 HTML 或返回临时文件路径，并剥离外链字体/CDN 脚本） */
  async renderHtml(filePath: string): Promise<string> {
    const raw = await this.view(filePath, 'html')
    const docStart = raw.search(/<!doctype\s+html|<html\b/i)
    if (docStart >= 0) {
      return sanitizeOfficePreviewHtml(docStart > 0 ? raw.slice(docStart) : raw)
    }
    // 某些旧版本或特殊模式会输出生成的临时 .html 文件路径
    const maybePath = raw.trim()
    if (maybePath.toLowerCase().endsWith('.html') && isFile(maybePath)) {
      return sanitizeOfficePreviewHtml(fs.readFileSync(maybePath, 'utf-8'))
    }
    return sanitizeOfficePreviewHtml(raw)
  }

  /** 静态体检：检测 Word/PPT/Excel 排版、公式、内容与结构问题 */
  async viewIssues(
    filePath: string,
    opts?: { type?: 'format' | 'content' | 'structure'; limit?: number }
  ): Promise<OfficeCliIssuesResult> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const args = ['view', effectivePath, 'issues', '--json']
      if (opts?.type) args.push('--type', opts.type)
      if (opts?.limit !== undefined) args.push('--limit', String(opts.limit))
      const { stdout, stderr, code } = await this.execRaw(args)
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || !payload || payload.success === false) {
        throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli view issues failed (exit ${code})`)
      }
      const data = payload.data as { count?: number; issues?: OfficeCliIssue[] } | undefined
      const issues = Array.isArray(data?.issues) ? data.issues : []
      return {
        count: typeof data?.count === 'number' ? data.count : issues.length,
        issues,
      }
    })
  }

  /** 渲染文档/幻灯片缩略图或整页截图（PNG） */
  async screenshot(
    filePath: string,
    opts: {
      outPath: string
      page?: string
      grid?: number
      width?: number
      height?: number
    }
  ): Promise<{ outputPath: string; info: string }> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      fs.mkdirSync(path.dirname(opts.outPath), { recursive: true })
      const args = ['view', effectivePath, 'screenshot', '-o', opts.outPath]
      if (opts.page) args.push('--page', opts.page)
      if (opts.grid && opts.grid > 0) args.push('--grid', String(opts.grid))
      if (opts.width && opts.width > 0) args.push('--screenshot-width', String(opts.width))
      if (opts.height && opts.height > 0) args.push('--screenshot-height', String(opts.height))
      const { stdout, stderr, code } = await this.execRaw(args)
      if (code !== 0) {
        throw new OfficeCliError(stderr.trim() || stdout.trim() || `officecli screenshot failed (exit ${code})`)
      }
      const reportedPath = stdout.trim().split(/\r?\n/).pop()?.trim()
      const finalPath = isFile(opts.outPath)
        ? opts.outPath
        : reportedPath && isFile(reportedPath)
          ? reportedPath
          : opts.outPath
      if (!isFile(finalPath)) {
        throw new OfficeCliError(`截图未生成输出文件：${finalPath}`)
      }
      return { outputPath: finalPath, info: stderr.trim() }
    })
  }

  /** 按选择器查询节点 */
  async query(filePath: string, selector: string): Promise<OfficeCliQueryNode[]> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw(['query', effectivePath, selector, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || !payload || payload.success === false) {
        throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli query failed (exit ${code})`)
      }
      const data = payload.data as { results?: OfficeCliQueryNode[] } | undefined
      return Array.isArray(data?.results) ? data.results : []
    })
  }

  /** 获取单个节点详情 */
  async get(filePath: string, domPath: string): Promise<OfficeCliQueryNode | null> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw(['get', effectivePath, domPath, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || !payload || payload.success === false) {
        throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli get failed (exit ${code})`)
      }
      const data = payload.data as { results?: OfficeCliQueryNode[] } | OfficeCliQueryNode | undefined
      if (data && 'results' in data && Array.isArray(data.results)) {
        return data.results[0] ?? null
      }
      if (data && 'path' in data && typeof data.path === 'string') {
        return data as OfficeCliQueryNode
      }
      return null
    })
  }

  /** 获取带真实精确路径（含 shape[@id=...]）的文本结构树 */
  async getTree(filePath: string, domPath = '/', depth = 2): Promise<string> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw([
        'get',
        effectivePath,
        domPath,
        '--depth',
        String(depth),
      ])
      if (code !== 0) {
        throw new OfficeCliError(stderr.trim() || stdout.trim() || `officecli get failed (exit ${code})`)
      }
      return stdout
        .split(/\r?\n/)
        .filter(line => !line.startsWith('officecli: refreshed '))
        .join('\n')
        .trim()
    })
  }

  /** OpenXML 结构合法性校验 */
  async validate(filePath: string): Promise<{ valid: boolean; message: string }> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw(['validate', effectivePath, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code === 0 && payload?.success !== false) {
        const msg = typeof payload?.message === 'string'
          ? payload.message
          : typeof payload?.data === 'string'
            ? payload.data
            : 'Validation passed'
        return { valid: true, message: msg }
      }
      const err = extractOfficeCliError(payload, stderr.trim() || stdout.trim() || 'Validation failed')
      return { valid: false, message: err.message }
    })
  }

  /** 创建空白 Office 文档（.docx / .xlsx / .pptx）；force=true 时先释放句柄并重建 */
  async createBlank(filePath: string, opts?: { force?: boolean }): Promise<void> {
    await OfficeCli.withFileLock(filePath, async () => {
      const dir = path.dirname(filePath)
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      if (opts?.force && fs.existsSync(filePath)) {
        try {
          await this.execRaw(['close', filePath])
        } catch {
          // 无活跃 resident 时忽略
        }
        fs.unlinkSync(filePath)
      }
      const { stdout, stderr, code } = await this.execRaw(['create', filePath, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || payload?.success === false) {
        throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli create failed (exit ${code})`)
      }
      const key = path.resolve(filePath)
      OfficeCli.knownFileStats.delete(key)
    })
  }

  /** 单次 open/save 周期执行一组 batch 命令 */
  async batch(
    filePath: string,
    commands: OfficeCliBatchCommand[],
    opts?: { force?: boolean }
  ): Promise<OfficeCliBatchResult> {
    return await this.withCompatibleFile(filePath, true, async effectivePath => {
      return await this.runBatchOnEffectivePath(effectivePath, commands, opts)
    })
  }

  protected async runBatchOnEffectivePath(
    effectivePath: string,
    commands: OfficeCliBatchCommand[],
    opts?: { force?: boolean }
  ): Promise<OfficeCliBatchResult> {
    const args = ['batch', effectivePath, '--json']
    if (opts?.force) args.push('--force')
    const { stdout, stderr, code } = await this.execRaw(args, JSON.stringify(commands))
    const payload = parseJsonEnvelope(stdout)
    if (!payload) {
      throw new OfficeCliError(stderr.trim() || stdout.trim() || `officecli batch failed (exit ${code})`)
    }
    const data = payload.data as OfficeCliBatchResult | undefined
    if (payload.success === false || code !== 0) {
      const rolledBack = Boolean(data?.summary?.atomicRolledBack || data?.atomicRolledBack)
      const rollbackSuffix = rolledBack ? OFFICECLI_BATCH_ROLLBACK_SUFFIX : ''
      const failedItem = data?.results?.find(r => !r.success)
      if (failedItem) {
        const errMsg = typeof failedItem.error === 'string'
          ? failedItem.error
          : failedItem.error?.error || `batch command #${failedItem.index} failed`
        const suggestion = typeof failedItem.error === 'object' ? failedItem.error?.suggestion : undefined
        throw new OfficeCliError(`${errMsg}${rollbackSuffix}`, undefined, suggestion)
      }
      const fallbackErr = extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli batch failed (exit ${code})`)
      throw new OfficeCliError(`${fallbackErr.message}${rollbackSuffix}`, fallbackErr.code, fallbackErr.suggestion)
    }
    if (!data || !Array.isArray(data.results)) {
      throw new OfficeCliError('Unexpected batch response from officecli')
    }
    const warnings = extractOfficeCliBatchWarnings(data)
    if (warnings.length > 0) {
      data.warnings = warnings
    }
    return data
  }

  /** 向 Excel 工作表导入 CSV / TSV 数据（保留原工作簿透视表、图表与其他工作表） */
  async importCsv(
    filePath: string,
    sheetPath: string,
    csvPath: string
  ): Promise<string> {
    const normalizedSheet = sheetPath.startsWith('/') ? sheetPath : `/${sheetPath}`
    return await this.withCompatibleFile(filePath, true, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw(['import', effectivePath, normalizedSheet, csvPath, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || !payload || payload.success === false) {
        throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli import failed (exit ${code})`)
      }
      return typeof payload.message === 'string'
        ? payload.message
        : typeof payload.data === 'string'
          ? payload.data
          : `Imported ${path.basename(csvPath)} into ${normalizedSheet}`
    })
  }

  /** 原生模板合并（支持 .docx / .xlsx / .pptx，以及 WPS 模板透明中转），保留完整格式、页眉页脚与母版 */
  async merge(
    templatePath: string,
    outputPath: string,
    data: Record<string, unknown>
  ): Promise<OfficeCliMergeResult> {
    // 释放可能占用模板或目标文件的常驻句柄，防止 Windows/macOS 文件锁
    await this.closeQuietly(templatePath)
    await this.closeQuietly(outputPath)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-oc-merge-'))
    const dataFile = path.join(tmpDir, 'data.json')
    fs.writeFileSync(dataFile, JSON.stringify(data), 'utf-8')
    fs.mkdirSync(path.dirname(outputPath), { recursive: true })

    try {
      return await this.withCompatibleFile(templatePath, false, async effectiveTemplate => {
        const outProxyExt = proxyTargetExt(outputPath)
        const effectiveOutput = outProxyExt
          ? path.join(tmpDir, `out${outProxyExt}`)
          : outputPath

        const { stdout, stderr, code } = await this.execRaw([
          'merge',
          effectiveTemplate,
          effectiveOutput,
          '--data',
          dataFile,
          '--json',
        ])
        const payload = parseJsonEnvelope(stdout)
        if (code !== 0 || !payload || payload.success === false) {
          throw extractOfficeCliError(payload, stderr.trim() || stdout.trim() || `officecli merge failed (exit ${code})`)
        }
        if (outProxyExt) {
          const tmpTarget = `${outputPath}.${process.pid}.tmp`
          fs.copyFileSync(effectiveOutput, tmpTarget)
          fs.renameSync(tmpTarget, outputPath)
        }
        const rawData = (payload.data && typeof payload.data === 'object')
          ? payload.data as Record<string, unknown>
          : payload
        return {
          output: outputPath,
          replacedKeys: typeof rawData.replacedKeys === 'number' ? rawData.replacedKeys : 0,
          unresolvedPlaceholders: Array.isArray(rawData.unresolvedPlaceholders)
            ? rawData.unresolvedPlaceholders.map(String)
            : [],
          message: typeof payload.message === 'string' ? payload.message : 'Merged successfully',
        }
      })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  /** 列出 Word / WPS 文档中的所有原生修订（w:ins / w:del） */
  async listRevisions(filePath: string): Promise<OfficeWordRevision[]> {
    const nodes = await this.query(filePath, 'revision')
    return nodes.map(node => {
      const fmt = node.format ?? {}
      const rawType = String(fmt['revision.type'] ?? '').toLowerCase()
      const type: OfficeWordRevision['type'] = rawType === 'ins'
        ? 'ins'
        : rawType === 'del'
          ? 'del'
          : 'other'
      return {
        id: String(fmt['revision.id'] ?? node.path),
        path: node.path,
        type,
        text: node.text ?? node.preview ?? '',
        author: String(fmt['revision.author'] ?? ''),
        date: String(fmt['revision.date'] ?? ''),
        nativePath: typeof fmt['revision.nativePath'] === 'string' ? fmt['revision.nativePath'] : undefined,
      }
    })
  }

  /** 接受或拒绝单条/全部 Word 修订（target 如 /revision 或 /revision[@id=42]） */
  async reviewRevisions(
    filePath: string,
    target: string,
    action: 'accept' | 'reject'
  ): Promise<{ previewHtml: string | null; revisions: OfficeWordRevision[] }> {
    await this.batch(filePath, [{
      command: 'set',
      path: target,
      props: { 'revision.action': action },
    }])
    const previewHtml = await this.renderHtml(filePath).catch(() => null)
    const revisions = await this.listRevisions(filePath).catch(() => [])
    return {
      previewHtml: previewHtml && previewHtml.trim() ? previewHtml : null,
      revisions,
    }
  }

  /**
   * 通用薄直通执行：不走 Shell，复用二进制定位、进程内文件锁、磁盘签名失效检测、
   * WPS 透明 OOXML 中转（写入成功才原子写回）、OFFICECLI_NO_AUTO_RESIDENT=1 与超时控制。
   */
  async runArgs(
    args: string[],
    opts?: OfficeCliRunArgsOptions
  ): Promise<OfficeCliRunArgsResult> {
    const readOnly = opts?.readOnlyPath
    const writeTarget = opts?.writePath

    // 防止 merge 等同时传读/写路径且指向同一文件时发生 fileLocks 死锁
    if (
      readOnly
      && writeTarget
      && path.resolve(readOnly.original) === path.resolve(writeTarget.original)
    ) {
      throw new OfficeCliError(`输入文件与输出文件不能相同：${writeTarget.original}`)
    }

    for (const p of opts?.closeBeforeRun ?? []) {
      await this.closeQuietly(p)
    }

    for (const p of opts?.ensureParentDir ?? []) {
      const dir = path.dirname(p)
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
    }

    const executeFinal = async (effectiveArgs: string[]): Promise<OfficeCliRunArgsResult> => {
      const { stdout, stderr, code } = await this.execRaw(effectiveArgs, opts?.stdin)
      const jsonPayload = parseJsonEnvelope(stdout)
      const succeeded = isOfficeCliExitSuccess(code, jsonPayload)
      return { stdout, stderr, code, jsonPayload, succeeded }
    }

    const withWriteTarget = async (currentArgs: string[]): Promise<OfficeCliRunArgsResult> => {
      if (!writeTarget) {
        return await executeFinal(currentArgs)
      }
      return await OfficeCli.withFileLock(writeTarget.original, async () => {
        const wpsExt = writeTarget.proxyWps ? proxyTargetExt(writeTarget.original) : undefined
        const key = path.resolve(writeTarget.original)

        if (!wpsExt) {
          const prevSig = OfficeCli.knownFileStats.get(key)
          const currSig = OfficeCli.statSignature(writeTarget.original)
          if (
            prevSig
            && currSig
            && (prevSig.mtimeMs !== currSig.mtimeMs || prevSig.size !== currSig.size)
          ) {
            await this.execRaw(['close', writeTarget.original]).catch(() => {})
            OfficeCli.knownFileStats.delete(key)
          }
          try {
            return await executeFinal(currentArgs)
          } finally {
            const afterSig = OfficeCli.statSignature(writeTarget.original)
            if (afterSig) OfficeCli.knownFileStats.set(key, afterSig)
            else OfficeCli.knownFileStats.delete(key)
          }
        }

        // WPS 扩展名透明中转：仅在命令判定成功且代理文件存在时才原子写回
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-officecli-'))
        const proxyPath = path.join(
          tmpDir,
          `${path.basename(writeTarget.original, path.extname(writeTarget.original))}${wpsExt}`
        )
        try {
          if (fs.existsSync(writeTarget.original)) {
            fs.copyFileSync(writeTarget.original, proxyPath)
          }
          const rewritten = rewriteArgRef(currentArgs, writeTarget.ref, proxyPath)
          const result = await executeFinal(rewritten)
          if (result.succeeded && fs.existsSync(proxyPath)) {
            atomicCopyFile(proxyPath, writeTarget.original)
          }
          return result
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true })
        }
      })
    }

    if (readOnly && fs.existsSync(readOnly.original)) {
      return await this.withCompatibleFile(readOnly.original, false, async effectiveReadPath => {
        const rewritten = rewriteArgRef(args, readOnly.ref, effectiveReadPath)
        return await withWriteTarget(rewritten)
      })
    }

    return await withWriteTarget(args)
  }

  protected execRaw(
    args: string[],
    stdinText?: string
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          // 禁用自动派生 __resident-serve__ 守护进程，避免跨引擎文件锁、stdio 句柄阻塞与孤儿进程残留
          OFFICECLI_NO_AUTO_RESIDENT: '1',
        },
      })

      let stdout = ''
      let stderr = ''
      let timedOut = false

      const timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, this.timeoutMs)

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < MAX_BUFFER_CHARS) stdout += chunk
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < MAX_BUFFER_CHARS) stderr += chunk
      })

      child.on('error', err => {
        clearTimeout(timer)
        reject(err)
      })

      child.on('close', code => {
        clearTimeout(timer)
        if (timedOut) {
          reject(new OfficeCliError(`officecli 执行超时（>${this.timeoutMs}ms）`))
          return
        }
        resolve({ stdout, stderr, code })
      })

      if (stdinText !== undefined && child.stdin) {
        child.stdin.write(stdinText, 'utf8')
        child.stdin.end()
      }
    })
  }
}

/** 通用高保真 HTML 预览渲染（支持 Word .docx/.wps 与 PPT .pptx/.dps） */
export async function renderOfficePreviewHtml(filePath: string): Promise<string | null> {
  if (!filePath || !fs.existsSync(filePath)) return null
  if (!OfficeCli.locate()) return null
  try {
    const html = await OfficeCli.create().renderHtml(filePath)
    return html.trim() ? html : null
  } catch {
    return null
  }
}

/** 格式化静默体检摘要（仅返回 severity === 0 的严重错误，用于写入工具结果末尾提示；异常或无错返回 null） */
export async function formatCriticalIssuesHint(filePath: string): Promise<string | null> {
  if (!filePath || !fs.existsSync(filePath) || !OfficeCli.locate()) return null
  try {
    const cli = OfficeCli.create(8_000)
    const { issues } = await cli.viewIssues(filePath, { limit: 15 })
    const critical = issues.filter(i => i.severity === 0)
    if (critical.length === 0) return null
    const lines = critical.slice(0, 5).map(i => {
      const loc = i.path ? `[${i.path}] ` : ''
      const ctx = i.context ? ` (${i.context})` : ''
      return `- ${loc}${i.message}${ctx}`
    })
    const more = critical.length > 5 ? `\n- ... 另有 ${critical.length - 5} 项严重问题，可调用对应 inspect 工具查看详情` : ''
    return `\n\n自动体检发现 ${critical.length} 项严重问题：\n${lines.join('\n')}${more}`
  } catch {
    return null
  }
}
