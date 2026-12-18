/**
 * Word 技能 - OfficeCLI 封装
 * 定位内置二进制（安装包 → 开发态 resources → 系统 PATH），
 * 提供结构化读取、批量原位精确编辑（保留原始格式）、原生修订与批注能力，
 * 并对新版 WPS 文字（.wps/.wpt）做临时 .docx 透明中转。
 */

import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { appPath } from '../coding/app-path'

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

export type OfficeCliViewMode = 'outline' | 'annotated' | 'text' | 'stats' | 'html'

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
  summary: {
    total: number
    executed: number
    succeeded: number
    failed: number
    skipped: number
  }
}

/** 面向 word_edit 工具的高层原位编辑操作 */
export type WordEditOperation =
  | {
      op: 'replace'
      /** 作用域路径，默认 /body；可指定 /body/p[2]、/body/p[@paraId=...]、/body/tbl[1]、/header、/footer 等 */
      target?: string
      find: string
      replace: string
      regex?: boolean
      track_changes?: boolean
      author?: string
    }
  | {
      op: 'set_paragraph'
      path: string
      text?: string
      style?: string
      align?: 'left' | 'center' | 'right' | 'justify'
      bold?: boolean
      italic?: boolean
      font?: string
      size?: number | string
      color?: string
      line_spacing?: string
    }
  | {
      op: 'set_run'
      path: string
      text?: string
      bold?: boolean
      italic?: boolean
      underline?: boolean | string
      strike?: boolean
      font?: string
      size?: number | string
      color?: string
      highlight?: string
      track_changes?: boolean
      author?: string
    }
  | {
      op: 'insert_paragraph'
      /** 父容器，默认 /body；也可指定单元格如 /body/tbl[1]/tr[2]/tc[1] */
      parent?: string
      text: string
      /** 克隆该段落的完整样式（字体、缩进、编号、行距等） */
      clone_from?: string
      after?: string
      before?: string
      index?: number
      style?: string
      align?: 'left' | 'center' | 'right' | 'justify'
      bold?: boolean
      italic?: boolean
      font?: string
      size?: number | string
      color?: string
    }
  | {
      op: 'delete'
      path: string
    }
  | {
      op: 'set_cell'
      /** 直接传单元格路径（如 /body/tbl[1]/tr[2]/tc[3]）或传 table/row/col（1-based） */
      path?: string
      table?: number
      row?: number
      col?: number
      text: string
      bold?: boolean
      italic?: boolean
      align?: 'left' | 'center' | 'right' | 'justify'
      color?: string
      shading?: string
    }
  | {
      op: 'insert_table_row'
      /** 表格路径（如 /body/tbl[1]）或 1-based 表格序号 */
      table: string | number
      /** 克隆哪一行作为样式模板（默认取 after_row / before_row，或第 2 行） */
      clone_row?: string | number
      after_row?: string | number
      before_row?: string | number
      cells: string[]
    }
  | {
      op: 'add_comment'
      path: string
      text: string
      author?: string
    }
  | {
      op: 'review_revision'
      /** 如 /revision、/revision[@id=42]、/revision[@author=旗鱼]、/body/p[2]/ins[1] */
      target: string
      action: 'accept' | 'reject'
    }

export interface WordEditDefaults {
  trackChanges?: boolean
  author?: string
}

export interface WordEditExecutionSummary {
  totalOps: number
  succeededOps: number
  details: string[]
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

function needsDocxExtensionProxy(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return ext === '.wps' || ext === '.wpt'
}

/** 从 stdout 解析最后一个合法 JSON 对象（兼容工具首行可能输出非 JSON 提示信息） */
function parseJsonEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    // 若前缀有提示日志行，从第一个 '{' 开始尝试解析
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

function extractErrorMessage(payload: Record<string, unknown> | null, fallback: string): OfficeCliError {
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

function normalizeTablePath(table: string | number): string {
  if (typeof table === 'number') {
    return `/body/tbl[${table}]`
  }
  const trimmed = table.trim()
  if (/^\d+$/.test(trimmed)) {
    return `/body/tbl[${trimmed}]`
  }
  return trimmed.startsWith('/') ? trimmed : `/body/${trimmed}`
}

function normalizeRowPath(tablePath: string, row: string | number): string {
  if (typeof row === 'number') {
    return `${tablePath}/tr[${row}]`
  }
  const trimmed = row.trim()
  if (/^\d+$/.test(trimmed)) {
    return `${tablePath}/tr[${trimmed}]`
  }
  return trimmed.startsWith('/') ? trimmed : `${tablePath}/${trimmed}`
}

function stringifyStyleProps(input: {
  text?: string
  style?: string
  align?: string
  bold?: boolean
  italic?: boolean
  underline?: boolean | string
  strike?: boolean
  font?: string
  size?: number | string
  color?: string
  highlight?: string
  line_spacing?: string
  shading?: string
}): Record<string, string> {
  const props: Record<string, string> = {}
  if (input.text !== undefined) props.text = input.text
  if (input.style !== undefined) props.style = input.style
  if (input.align !== undefined) props.align = input.align
  if (input.bold !== undefined) props.bold = String(input.bold)
  if (input.italic !== undefined) props.italic = String(input.italic)
  if (input.underline !== undefined) props.underline = String(input.underline)
  if (input.strike !== undefined) props.strike = String(input.strike)
  if (input.font !== undefined) props.font = input.font
  if (input.size !== undefined) props.size = String(input.size)
  if (input.color !== undefined) props.color = input.color
  if (input.highlight !== undefined) props.highlight = input.highlight
  if (input.line_spacing !== undefined) props.lineSpacing = input.line_spacing
  if (input.shading !== undefined) props.shading = input.shading
  return props
}

export class OfficeCli {
  private static cachedBinary?: string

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

  static create(): OfficeCli {
    const binary = OfficeCli.locate()
    if (!binary) throw new OfficeCliNotFoundError()
    return new OfficeCli(binary)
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
    private readonly binary: string,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS
  ) {}

  /**
   * 透明支持 .wps/.wpt：OfficeCLI 仅按 .docx 扩展名识别 Word 文档，
   * 对新版 WPS 文字（底层同为 OOXML ZIP）通过临时 .docx 文件中转并在写入成功后原子写回。
   */
  private async withCompatibleFile<T>(
    filePath: string,
    writeBack: boolean,
    fn: (effectivePath: string) => Promise<T>
  ): Promise<T> {
    if (!needsDocxExtensionProxy(filePath)) {
      return await fn(filePath)
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-officecli-'))
    const proxyPath = path.join(tmpDir, `${path.basename(filePath, path.extname(filePath))}.docx`)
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
  }

  /** 查看文档内容（outline / annotated / text / stats） */
  async view(
    filePath: string,
    mode: OfficeCliViewMode,
    opts?: { start?: number; end?: number; maxLines?: number }
  ): Promise<string> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const args = ['view', effectivePath, mode]
      if (opts?.start !== undefined) args.push('--start', String(opts.start))
      if (opts?.end !== undefined) args.push('--end', String(opts.end))
      if (opts?.maxLines !== undefined) args.push('--max-lines', String(opts.maxLines))
      const { stdout, stderr, code } = await this.execRaw(args)
      if (code !== 0) {
        throw new OfficeCliError(stderr.trim() || stdout.trim() || `officecli view failed (exit ${code})`)
      }
      // 过滤偶发升级提示首行
      return stdout
        .split(/\r?\n/)
        .filter(line => !line.startsWith('officecli: refreshed '))
        .join('\n')
        .trim()
    })
  }

  /** 将 Word / WPS 文档渲染为高保真独立 HTML（保留真实纸张分页、字号、字体、表格列宽与批注） */
  async renderHtml(filePath: string): Promise<string> {
    const raw = await this.view(filePath, 'html')
    const docStart = raw.search(/<!doctype\s+html|<html\b/i)
    return docStart > 0 ? raw.slice(docStart) : raw
  }

  /** 按选择器查询节点（如 cell / comment / revision / /body/p[2]/r） */
  async query(filePath: string, selector: string): Promise<OfficeCliQueryNode[]> {
    return await this.withCompatibleFile(filePath, false, async effectivePath => {
      const { stdout, stderr, code } = await this.execRaw(['query', effectivePath, selector, '--json'])
      const payload = parseJsonEnvelope(stdout)
      if (code !== 0 || !payload || payload.success === false) {
        throw extractErrorMessage(payload, stderr.trim() || stdout.trim() || `officecli query failed (exit ${code})`)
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
        throw extractErrorMessage(payload, stderr.trim() || stdout.trim() || `officecli get failed (exit ${code})`)
      }
      const data = payload.data as { results?: OfficeCliQueryNode[] } | undefined
      return Array.isArray(data?.results) && data.results.length > 0 ? data.results[0] : null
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
      const err = extractErrorMessage(payload, stderr.trim() || stdout.trim() || 'Validation failed')
      return { valid: false, message: err.message }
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

  private async runBatchOnEffectivePath(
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
      const failedItem = data?.results?.find(r => !r.success)
      if (failedItem) {
        const errMsg = typeof failedItem.error === 'string'
          ? failedItem.error
          : failedItem.error?.error || `batch command #${failedItem.index} failed`
        const suggestion = typeof failedItem.error === 'object' ? failedItem.error?.suggestion : undefined
        throw new OfficeCliError(errMsg, undefined, suggestion)
      }
      throw extractErrorMessage(payload, stderr.trim() || stdout.trim() || `officecli batch failed (exit ${code})`)
    }
    if (!data || !Array.isArray(data.results)) {
      throw new OfficeCliError('Unexpected batch response from officecli')
    }
    return data
  }

  /**
   * 执行高层 WordEditOperation 列表。
   * 尽可能合并进同一次 batch；遇到需要先克隆再获取真实新路径（如 @paraId 定位或表格插行）的步骤时，
   * 自动在同一个 proxy 文件上下文内顺序衔接，保证 .wps/.docx 均原子完成。
   */
  async applyEditOperations(
    filePath: string,
    operations: WordEditOperation[],
    defaults?: WordEditDefaults
  ): Promise<WordEditExecutionSummary> {
    if (operations.length === 0) {
      return { totalOps: 0, succeededOps: 0, details: [] }
    }

    const defaultTrack = defaults?.trackChanges === true
    const defaultAuthor = defaults?.author?.trim() || '旗鱼'

    return await this.withCompatibleFile(filePath, true, async effectivePath => {
      const details: string[] = []
      let pendingBatch: OfficeCliBatchCommand[] = []

      const flushBatch = async () => {
        if (pendingBatch.length === 0) return
        const res = await this.runBatchOnEffectivePath(effectivePath, pendingBatch)
        for (const item of res.results) {
          if (item.output) details.push(item.output)
        }
        pendingBatch = []
      }

      for (const op of operations) {
        switch (op.op) {
          case 'replace': {
            const props: Record<string, string> = {
              find: op.find,
              replace: op.replace,
            }
            if (op.regex) props.regex = 'true'
            const track = op.track_changes ?? defaultTrack
            if (track) {
              props['revision.author'] = op.author?.trim() || defaultAuthor
            }
            pendingBatch.push({
              command: 'set',
              path: op.target || '/body',
              props,
            })
            break
          }

          case 'set_paragraph': {
            const props = stringifyStyleProps(op)
            if (Object.keys(props).length === 0) {
              throw new OfficeCliError(`set_paragraph(${op.path}) 至少需要提供一个要修改的属性`)
            }
            pendingBatch.push({
              command: 'set',
              path: op.path,
              props,
            })
            break
          }

          case 'set_run': {
            const props = stringifyStyleProps(op)
            const track = op.track_changes ?? defaultTrack
            if (track) {
              props['revision.author'] = op.author?.trim() || defaultAuthor
            }
            if (Object.keys(props).length === 0) {
              throw new OfficeCliError(`set_run(${op.path}) 至少需要提供一个要修改的属性`)
            }
            pendingBatch.push({
              command: 'set',
              path: op.path,
              props,
            })
            break
          }

          case 'insert_paragraph': {
            const parent = op.parent || '/body'
            if (op.clone_from) {
              // add --from 与 --prop 互斥：先克隆拿到真实新路径，再 set 文本与附加属性
              await flushBatch()
              const cloneCmd: OfficeCliBatchCommand = {
                command: 'add',
                parent,
                type: 'paragraph',
                from: op.clone_from,
                ...(op.after ? { after: op.after } : {}),
                ...(op.before ? { before: op.before } : {}),
                ...(op.index !== undefined ? { index: op.index } : {}),
              }
              const cloneRes = await this.runBatchOnEffectivePath(effectivePath, [cloneCmd])
              const cloneOutput = cloneRes.results[0]?.output || ''
              const pathMatch = cloneOutput.match(/(\/[^\s]+)/)
              if (!pathMatch) {
                throw new OfficeCliError(`无法解析克隆段落的新路径：${cloneOutput}`)
              }
              const newPath = pathMatch[1]
              const setProps = stringifyStyleProps(op)
              if (Object.keys(setProps).length > 0) {
                pendingBatch.push({
                  command: 'set',
                  path: newPath,
                  props: setProps,
                })
              } else {
                details.push(cloneOutput)
              }
            } else {
              const props = stringifyStyleProps(op)
              pendingBatch.push({
                command: 'add',
                parent,
                type: 'paragraph',
                ...(op.after ? { after: op.after } : {}),
                ...(op.before ? { before: op.before } : {}),
                ...(op.index !== undefined ? { index: op.index } : {}),
                props,
              })
            }
            break
          }

          case 'delete': {
            pendingBatch.push({
              command: 'remove',
              path: op.path,
            })
            break
          }

          case 'set_cell': {
            const cellPath = op.path
              ? op.path
              : op.table !== undefined && op.row !== undefined && op.col !== undefined
                ? `/body/tbl[${op.table}]/tr[${op.row}]/tc[${op.col}]`
                : null
            if (!cellPath) {
              throw new OfficeCliError('set_cell 需要提供 path，或提供 table/row/col（从 1 开始）')
            }
            const paragraphPath = /\/p(\[|$)/.test(cellPath) ? cellPath : `${cellPath}/p[1]`
            const props = stringifyStyleProps({
              text: op.text,
              bold: op.bold,
              italic: op.italic,
              align: op.align,
              color: op.color,
            })
            pendingBatch.push({
              command: 'set',
              path: paragraphPath,
              props,
            })
            if (op.shading) {
              const baseCellPath = cellPath.replace(/\/p(\[[^\]]*\])?$/, '')
              pendingBatch.push({
                command: 'set',
                path: baseCellPath,
                props: { shading: op.shading },
              })
            }
            break
          }

          case 'insert_table_row': {
            const tablePath = normalizeTablePath(op.table)
            const afterPath = op.after_row !== undefined ? normalizeRowPath(tablePath, op.after_row) : undefined
            const beforePath = op.before_row !== undefined ? normalizeRowPath(tablePath, op.before_row) : undefined
            const clonePath = op.clone_row !== undefined
              ? normalizeRowPath(tablePath, op.clone_row)
              : afterPath ?? beforePath ?? `${tablePath}/tr[2]`

            await flushBatch()
            const cloneCmd: OfficeCliBatchCommand = {
              command: 'add',
              parent: tablePath,
              type: 'row',
              from: clonePath,
              ...(afterPath ? { after: afterPath } : {}),
              ...(beforePath ? { before: beforePath } : {}),
            }
            const cloneRes = await this.runBatchOnEffectivePath(effectivePath, [cloneCmd])
            const cloneOutput = cloneRes.results[0]?.output || ''
            const pathMatch = cloneOutput.match(/(\/[^\s]+)/)
            if (!pathMatch) {
              throw new OfficeCliError(`无法解析新增表格行的路径：${cloneOutput}`)
            }
            const newRowPath = pathMatch[1]
            details.push(cloneOutput)

            for (let i = 0; i < op.cells.length; i++) {
              pendingBatch.push({
                command: 'set',
                path: `${newRowPath}/tc[${i + 1}]/p[1]`,
                props: { text: op.cells[i] },
              })
            }
            break
          }

          case 'add_comment': {
            pendingBatch.push({
              command: 'add',
              parent: op.path,
              type: 'comment',
              props: {
                author: op.author?.trim() || defaultAuthor,
                text: op.text,
              },
            })
            break
          }

          case 'review_revision': {
            pendingBatch.push({
              command: 'set',
              path: op.target,
              props: {
                'revision.action': op.action,
              },
            })
            break
          }
        }
      }

      await flushBatch()

      return {
        totalOps: operations.length,
        succeededOps: operations.length,
        details,
      }
    })
  }

  private execRaw(
    args: string[],
    stdinText?: string
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          OFFICECLI_RESIDENT_FLUSH: 'each',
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

/**
 * 优先使用 OfficeCLI 将磁盘上的 Word / WPS 文档渲染为高保真 HTML 预览。
 * 当二进制不可用、文件不存在或渲染失败时返回 null，由调用方回退到 mammoth。
 */
export async function renderWordPreviewHtml(filePath: string): Promise<string | null> {
  if (!filePath || !fs.existsSync(filePath)) return null
  if (!OfficeCli.locate()) return null
  try {
    const html = await OfficeCli.create().renderHtml(filePath)
    return html.trim() ? html : null
  } catch {
    return null
  }
}
