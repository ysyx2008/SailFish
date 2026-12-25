/**
 * Office 交付前自动排版体检与缩略图视觉自检（支持 Word / PPT / Excel）
 * 封装 officecli view issues、validate 与 view screenshot（支持 PPT --grid 联系表），
 * 并将生成的截图转为 base64 data URL 返回给多模态模型做视觉核验。
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { OfficeCli, OfficeCliNotFoundError, type OfficeCliIssue } from './officecli'
import { findPptPartialOutOfBounds } from './pptx-xml'

const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024

export interface InspectOfficeOptions {
  /** 问题类型过滤：format / content / structure */
  type?: 'format' | 'content' | 'structure'
  /** 最大返回问题条数（默认 30） */
  limit?: number
  /** 是否同时渲染页面/幻灯片截图供视觉自检（Word / PPT 支持） */
  screenshot?: boolean
  /** 截图页码范围（如 "1"、"1-4"，Word/PPT 均支持） */
  page?: string
  /** PPT 缩略图联系表列数（如 2 或 3；仅 PPT 有效，screenshot=true 且未指定 page 时默认 2） */
  grid?: number
  /** 可选：将截图落盘保存到指定路径（未指定时使用临时文件并在读取后清理） */
  screenshotPath?: string
}

export interface InspectOfficeResult {
  success: boolean
  output: string
  error?: string
  images?: string[]
  issueCount: number
  criticalCount: number
  valid: boolean
}

function severityLabel(sev: number): string {
  if (sev === 0) return '错误'
  if (sev === 1) return '警告'
  return '提示'
}

function formatIssueLine(issue: OfficeCliIssue): string {
  const tag = `[${severityLabel(issue.severity)}]`
  const loc = issue.path ? ` ${issue.path}` : ''
  const ctx = issue.context ? `（${issue.context}）` : ''
  const tip = issue.suggestion ? `\n  建议：${issue.suggestion}` : ''
  return `- ${tag}${loc}：${issue.message}${ctx}${tip}`
}

function shortenXmlNamespaceUris(text: string): string {
  return text
    .replace(/http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships:/g, 'r:')
    .replace(/http:\/\/schemas\.openxmlformats\.org\/drawingml\/2006\/main:/g, 'a:')
    .replace(/http:\/\/schemas\.openxmlformats\.org\/presentationml\/2006\/main:/g, 'p:')
    .replace(/http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main:/g, 'w:')
    .replace(/http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main:/g, 'x:')
    .replace(/http:\/\/schemas\.openxmlformats\.org\/[^:\s'"]+:/g, '')
}

export function summarizeValidationMessage(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '未知结构错误'
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const dataObj = parsed.data && typeof parsed.data === 'object'
        ? parsed.data as Record<string, unknown>
        : null
      const errs = Array.isArray(parsed.errors)
        ? parsed.errors
        : Array.isArray(dataObj?.errors)
          ? dataObj.errors
          : Array.isArray(parsed)
            ? parsed
            : null
      if (errs && errs.length > 0) {
        const items = errs.slice(0, 5).map(e => {
          if (typeof e === 'string') return shortenXmlNamespaceUris(e)
          if (e && typeof e === 'object') {
            const obj = e as Record<string, unknown>
            const part = typeof obj.part === 'string'
              ? `${obj.part}: `
              : typeof obj.path === 'string'
                ? `${obj.path}: `
                : ''
            const msg = typeof obj.description === 'string'
              ? obj.description
              : typeof obj.message === 'string'
                ? obj.message
                : typeof obj.error === 'string'
                  ? obj.error
                  : JSON.stringify(obj)
            return `${part}${shortenXmlNamespaceUris(msg)}`
          }
          return shortenXmlNamespaceUris(String(e))
        })
        const more = errs.length > 5 ? `（另有 ${errs.length - 5} 项）` : ''
        return `共 ${errs.length} 处错误：${items.join('；')}${more}`
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return shortenXmlNamespaceUris(parsed.message.trim())
      }
    } catch {
      // 回退为单行截断文本
    }
  }
  const singleLine = shortenXmlNamespaceUris(trimmed.replace(/\s+/g, ' '))
  return singleLine.length > 240 ? `${singleLine.slice(0, 240)}...` : singleLine
}

export async function inspectOfficeDocument(
  filePath: string,
  opts?: InspectOfficeOptions
): Promise<InspectOfficeResult> {
  if (!fs.existsSync(filePath)) {
    return {
      success: false,
      output: '',
      error: `文件不存在：${filePath}`,
      issueCount: 0,
      criticalCount: 0,
      valid: false,
    }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return {
        success: false,
        output: '',
        error: '内置 OfficeCLI 引擎不可用，无法执行体检。',
        issueCount: 0,
        criticalCount: 0,
        valid: false,
      }
    }
    throw err
  }

  const ext = path.extname(filePath).toLowerCase()
  const isPpt = ext === '.pptx' || ext === '.dps' || ext === '.dpt'
  const isExcel = ext === '.xlsx' || ext === '.et' || ext === '.ett'
  const limit = opts?.limit && opts.limit > 0 ? Math.min(opts.limit, 100) : 30

  const validation = await cli.validate(filePath).catch(err => ({
    valid: false,
    message: err instanceof Error ? err.message : String(err),
  }))
  // 不向 officecli 同时下推 --limit（规避按 type 过滤前截断导致吞掉结构错误），统一排序后再在本地切片
  const issuesRes = await cli.viewIssues(filePath, opts?.type ? { type: opts.type } : undefined)
  const extraIssues = isPpt && (!opts?.type || opts.type === 'format')
    ? await findPptPartialOutOfBounds(filePath)
    : []

  const allCombined = [...issuesRes.issues, ...extraIssues]
  const allSorted = allCombined.sort((a, b) => a.severity - b.severity)
  const totalCount = Math.max(issuesRes.count + extraIssues.length, allSorted.length)
  const sorted = allSorted.slice(0, limit)
  const criticalCount = sorted.filter(i => i.severity === 0).length
  const warningCount = sorted.filter(i => i.severity === 1).length
  const infoCount = sorted.filter(i => i.severity >= 2).length

  const truncated = totalCount > sorted.length
  const statsSuffix = truncated
    ? `（已返回前 ${sorted.length} 项中：错误 ${criticalCount} / 警告 ${warningCount} / 提示 ${infoCount}）`
    : `（错误 ${criticalCount} / 警告 ${warningCount} / 提示 ${infoCount}）`

  const lines: string[] = [
    `# Office 体检报告：${path.basename(filePath)}`,
    `- OpenXML 结构校验：${validation.valid ? '通过' : `未通过（${summarizeValidationMessage(validation.message)}）`}`,
    `- 静态问题统计：共 ${totalCount} 项${statsSuffix}`,
  ]

  if (sorted.length > 0) {
    lines.push('', '## 问题明细')
    for (const item of sorted) {
      lines.push(formatIssueLine(item))
    }
    if (totalCount > sorted.length) {
      lines.push(`- （已显示前 ${sorted.length} 项，共 ${totalCount} 项）`)
    }
  } else {
    lines.push('', '未检出排版、内容或结构问题。')
  }

  let images: string[] | undefined
  if (opts?.screenshot) {
    if (isExcel) {
      lines.push('', '注：Excel 表格暂不支持整页截图模式，请通过静态问题与数据摘要核验。')
    } else {
      const tmpDir = opts.screenshotPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-oc-shot-'))
      const outPath = opts.screenshotPath || path.join(tmpDir!, 'inspect.png')
      try {
        const grid = isPpt ? (opts.grid ?? (opts.page ? 0 : 2)) : undefined
        const shot = await cli.screenshot(filePath, {
          outPath,
          page: opts.page,
          grid,
        })
        const buf = fs.readFileSync(shot.outputPath)
        if (buf.length > 0 && buf.length <= MAX_SCREENSHOT_BYTES) {
          images = [`data:image/png;base64,${buf.toString('base64')}`]
          const modeDesc = isPpt && grid && grid > 0
            ? `${grid} 列缩略图联系表`
            : opts.page
              ? `第 ${opts.page} 页截图`
              : '页面截图'
          lines.push('', `已附带视觉自检图像（${modeDesc}${shot.info ? `，${shot.info}` : ''}）。`)
          if (opts.screenshotPath) {
            lines.push(`截图保存路径：${shot.outputPath}`)
          }
        } else if (buf.length > MAX_SCREENSHOT_BYTES) {
          lines.push('', `截图体积超过 ${(MAX_SCREENSHOT_BYTES / 1024 / 1024).toFixed(0)}MB，未内联图像，可缩小 page 范围重试。`)
        }
      } catch (err) {
        lines.push('', `截图生成失败（静态体检仍有效）：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    }
  }

  return {
    success: true,
    output: lines.join('\n'),
    images,
    issueCount: totalCount,
    criticalCount,
    valid: validation.valid,
  }
}
