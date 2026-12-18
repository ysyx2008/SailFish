/**
 * Office 批量套模板基础设施（Word / PPT / Excel 共用）
 * - 支持单份合并与 records + output_pattern 批量生成多份成品
 * - 支持 {{field}} / {{user.name}} / {{@index}} / {{@index1}} 输出路径命名，自动清洗非法文件名字符并防重名
 * - 自动检测模板是否含 {{#each}} 循环语法，无循环时优先走 officecli merge（保留页眉/页脚/文本框/母版/透视表/图表）
 */

import * as fs from 'fs'
import * as path from 'path'
import JSZip from 'jszip'
import { OfficeCli, type OfficeCliMergeResult } from './officecli'

export interface BatchMergeItemOutcome {
  index: number
  outputPath: string
  replacedKeys: number
  unresolvedPlaceholders: string[]
  error?: string
}

export interface BatchMergeSummary {
  total: number
  succeeded: number
  failed: number
  items: BatchMergeItemOutcome[]
  firstSuccessPath?: string
}

/** 从嵌套对象中按点路径与数组索引读取字段值（如 user.name、items[0].title） */
export function resolveRecordField(
  record: Record<string, unknown>,
  rawKey: string,
  index: number
): string {
  const key = rawKey.trim()
  if (key === '@index') return String(index)
  if (key === '@index1') return String(index + 1)

  const segments = key.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  let cur: unknown = record
  for (const seg of segments) {
    if (cur == null || typeof cur !== 'object') return ''
    cur = (cur as Record<string, unknown>)[seg]
  }
  if (cur === null || cur === undefined) return ''
  return String(cur)
}

/** 清洗文件名非法字符，并阻断纯点段（"." / ".."）路径穿越 */
function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  // 阻断 "." / ".." / "..." 等相对目录穿越段
  if (/^\.+$/.test(cleaned)) return ''
  return cleaned
}

const KNOWN_OFFICE_EXTS = new Set(['.docx', '.wps', '.wpt', '.pptx', '.dps', '.dpt', '.xlsx', '.et', '.ett'])

/**
 * 渲染单条记录的输出文件路径：
 * 支持 `output_pattern` 中的 `{{字段}}` / `{{@index1}}`，自动补默认后缀并防止批内重名覆盖。
 */
export function renderBatchOutputPath(
  pattern: string,
  record: Record<string, unknown>,
  index: number,
  defaultExt: string,
  resolvePath: (p: string) => string,
  usedPaths: Set<string>
): string {
  const rendered = pattern.replace(/\{\{([^}]+)\}\}/g, (_match, expr: string) => {
    const val = sanitizeFilenameSegment(resolveRecordField(record, expr, index))
    return val || String(index + 1)
  })
  let resolved = resolvePath(rendered)
  const normDefaultExt = defaultExt ? (defaultExt.startsWith('.') ? defaultExt : `.${defaultExt}`) : ''
  const currentExt = path.extname(resolved).toLowerCase()
  if (normDefaultExt && !KNOWN_OFFICE_EXTS.has(currentExt) && currentExt !== normDefaultExt.toLowerCase()) {
    resolved += normDefaultExt
  }

  // 若不同记录算出同一路径（例如重名或模式未含变量），追加 -2/-3 防互相覆盖
  const ext = path.extname(resolved)
  const base = ext ? resolved.slice(0, -ext.length) : resolved
  let candidate = resolved
  let suffix = 2
  while (usedPaths.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}${ext}`
    suffix += 1
  }
  usedPaths.add(candidate.toLowerCase())
  return candidate
}

/** 检查 OOXML 模板文件内部是否包含 {{#each ...}} 循环块标记（剥离 XML 标签以兼容跨 run 拆分） */
export async function templateHasEachLoop(templatePath: string): Promise<boolean> {
  try {
    const zip = await JSZip.loadAsync(fs.readFileSync(templatePath))
    for (const [name, entry] of Object.entries(zip.files)) {
      if (entry.dir || !name.endsWith('.xml')) continue
      if (!name.startsWith('word/') && !name.startsWith('xl/') && !name.startsWith('ppt/')) continue
      const xml = await entry.async('string')
      if (xml.includes('#each')) return true
      // 跨 <w:t> / <w:proofErr> 拆分时剥标签复检纯文本
      if (xml.includes('each')) {
        const plain = xml.replace(/<[^>]+>/g, '')
        if (/\{\{\s*#each\b/.test(plain)) return true
      }
    }
    return false
  } catch {
    return false
  }
}

/** 使用 OfficeCLI 原生合并单份模板（支持 .docx/.wps/.pptx/.dps/.xlsx/.et） */
export async function mergeSingleWithOfficeCli(
  templatePath: string,
  outputPath: string,
  data: Record<string, unknown>
): Promise<OfficeCliMergeResult> {
  const cli = OfficeCli.create()
  return await cli.merge(templatePath, outputPath, data)
}

/** 通用批量套模板执行器：依次按 records 渲染输出路径并调用 mergeOne 生成成品 */
export async function runBatchTemplateMerge(opts: {
  templatePath: string
  records: Record<string, unknown>[]
  outputPattern: string
  defaultExt: string
  resolvePath: (p: string) => string
  beforeWrite?: (outputPath: string) => void
  mergeOne: (record: Record<string, unknown>, outputPath: string) => Promise<{
    replacedKeys: number
    unresolvedPlaceholders: string[]
  }>
}): Promise<BatchMergeSummary> {
  const usedPaths = new Set<string>()
  const items: BatchMergeItemOutcome[] = []
  let succeeded = 0
  let firstSuccessPath: string | undefined

  for (let i = 0; i < opts.records.length; i++) {
    const record = opts.records[i]
    const outputPath = renderBatchOutputPath(
      opts.outputPattern,
      record,
      i,
      opts.defaultExt,
      opts.resolvePath,
      usedPaths
    )
    if (path.resolve(outputPath) === path.resolve(opts.templatePath)) {
      items.push({
        index: i,
        outputPath,
        replacedKeys: 0,
        unresolvedPlaceholders: [],
        error: '输出路径不能与模板路径相同',
      })
      continue
    }

    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true })
      opts.beforeWrite?.(outputPath)
      const res = await opts.mergeOne(record, outputPath)
      succeeded += 1
      if (!firstSuccessPath) firstSuccessPath = outputPath
      items.push({
        index: i,
        outputPath,
        replacedKeys: res.replacedKeys,
        unresolvedPlaceholders: res.unresolvedPlaceholders,
      })
    } catch (err) {
      items.push({
        index: i,
        outputPath,
        replacedKeys: 0,
        unresolvedPlaceholders: [],
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    total: opts.records.length,
    succeeded,
    failed: opts.records.length - succeeded,
    items,
    firstSuccessPath,
  }
}

export function formatBatchMergeReport(summary: BatchMergeSummary): string {
  const lines: string[] = [
    `批量模板生成完成：成功 ${summary.succeeded} / ${summary.total} 份${summary.failed > 0 ? `，失败 ${summary.failed} 份` : ''}`,
  ]
  const previewItems = summary.items.slice(0, 20)
  for (const item of previewItems) {
    if (item.error) {
      lines.push(`- #${item.index + 1} 失败（${item.outputPath}）：${item.error}`)
    } else {
      const warn = item.unresolvedPlaceholders.length > 0
        ? `（未替换占位符：${item.unresolvedPlaceholders.join(', ')}）`
        : ''
      lines.push(`- #${item.index + 1} ${item.outputPath}（替换 ${item.replacedKeys} 处）${warn}`)
    }
  }
  if (summary.items.length > previewItems.length) {
    const rest = summary.items.slice(previewItems.length)
    const restOk = rest.filter(i => !i.error).length
    const restFail = rest.length - restOk
    const detail = restFail > 0 ? `其中成功 ${restOk} 份、失败 ${restFail} 份` : `均已生成`
    lines.push(`- ... 另有 ${rest.length} 项（${detail}）`)
  }
  return lines.join('\n')
}

/** 严格模式合并失败后安全回滚：若目标原本存在则恢复原字节，原本不存在才删除半成品 */
export function rollbackOutputOnMergeFailure(outputPath: string, originalBytes: Buffer | null): void {
  try {
    if (originalBytes !== null) {
      fs.writeFileSync(outputPath, originalBytes)
    } else if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath)
    }
  } catch {
    // 忽略回滚 I/O 异常
  }
}
