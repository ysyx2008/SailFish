/**
 * Word 技能 - OfficeCLI 封装
 * 复用通用 OfficeCli 底座，提供面向 word_edit 的高层原位编辑操作编译与执行。
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  OfficeCli as BaseOfficeCli,
  OfficeCliError,
  OfficeCliNotFoundError,
  extractOfficeCliBatchWarnings,
  renderOfficePreviewHtml,
  stripOfficeCliBatchWarningLines,
  type OfficeCliBatchCommand,
  type OfficeCliBatchItemResult,
  type OfficeCliBatchResult,
  type OfficeCliIssue,
  type OfficeCliIssuesResult,
  type OfficeCliMergeResult,
  type OfficeCliQueryNode,
  type OfficeCliViewMode,
  type OfficeWordRevision,
} from '../../../office/officecli'
import {
  createRevisionIdGenerator,
  deleteParagraphFromXml,
  markParagraphInsertedInXml,
  readDocx,
  resolveParagraphIndexByDomPath,
  writeDocx,
} from './docx-xml'

export {
  OfficeCliError,
  OfficeCliNotFoundError,
  type OfficeCliBatchCommand,
  type OfficeCliBatchItemResult,
  type OfficeCliBatchResult,
  type OfficeCliIssue,
  type OfficeCliIssuesResult,
  type OfficeCliMergeResult,
  type OfficeCliQueryNode,
  type OfficeCliViewMode,
  type OfficeWordRevision,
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
      track_changes?: boolean
      author?: string
    }
  | {
      op: 'delete'
      path: string
      track_changes?: boolean
      author?: string
    }
  | {
      op: 'set_cell'
      /** 直接传单元格路径（如 /body/tbl[1]/tr[2]/tc[3]）或传 table/row/col（table 可为路径或 1-based 序号） */
      path?: string
      table?: string | number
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
  | {
      op: 'add_diagram'
      /** Mermaid 语法源码（如 "flowchart TD; A[开始] --> B[完成]"） */
      mermaid: string
      /** 插入到该节点之后（可选，如 /body/p[3]） */
      after?: string
      /** 插入到该节点之前（可选） */
      before?: string
      /** 图表宽度（如 "14cm"，可选） */
      width?: string
      /** 图表高度（如 "8cm"，可选） */
      height?: string
      /** 渲染模式：native（默认，离线可编辑原生图形）/ auto / image */
      render?: 'native' | 'auto' | 'image'
      /** 配色主题（image 模式生效：default / dark / neutral / forest / base） */
      theme?: string
    }

export interface WordEditDefaults {
  trackChanges?: boolean
  author?: string
}

export interface WordEditExecutionSummary {
  totalOps: number
  succeededOps: number
  details: string[]
  warnings?: string[]
  /** 受影响的文档 DOM 路径（用于预览改后自动滚动定位与高亮） */
  affectedPaths: string[]
  /** 写入后的代表性短文本锚点（路径为 /body 或 @paraId 形式时的定位退路） */
  anchorTexts: string[]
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

/** 归一化供 HTML data-path 匹配的路径（去掉行内 /r[...]，避免过细导致匹配不到段落） */
function normalizeHighlightPath(rawPath: string | undefined): string | null {
  if (!rawPath) return null
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '/body' || trimmed === '/' || trimmed.startsWith('/revision')) {
    return null
  }
  // HTML 预览中使用 /body/table[N] 或 /body/tbl[N]，去掉 /r[N] 收敛到块级节点
  const stripped = trimmed.replace(/\/r(\[[^\]]*\])?$/, '')
  return stripped || null
}

function pushAnchorText(set: Set<string>, text: string | undefined): void {
  const cleaned = text?.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length < 2) return
  set.add(cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned)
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

export class OfficeCli extends BaseOfficeCli {
  static override create(): OfficeCli {
    const binary = BaseOfficeCli.locate()
    if (!binary) throw new OfficeCliNotFoundError()
    return new OfficeCli(binary)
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
      return { totalOps: 0, succeededOps: 0, details: [], affectedPaths: [], anchorTexts: [] }
    }

    const defaultTrack = defaults?.trackChanges === true
    const defaultAuthor = defaults?.author?.trim() || '旗鱼'

    return await this.withCompatibleFile(filePath, true, async effectivePath => {
      const needsXmlStaging = operations.some(op =>
        (op.op === 'delete' && (op.track_changes ?? defaultTrack))
        || (op.op === 'insert_paragraph' && Boolean(op.clone_from) && (op.track_changes ?? defaultTrack))
      )
      const stagingDir = needsXmlStaging ? fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-word-edit-')) : null
      const workPath = stagingDir
        ? path.join(stagingDir, path.basename(effectivePath))
        : effectivePath
      if (stagingDir) {
        fs.copyFileSync(effectivePath, workPath)
      }

      const details: string[] = []
      const warnings: string[] = []
      const pathSet = new Set<string>()
      const anchorSet = new Set<string>()
      let pendingBatch: OfficeCliBatchCommand[] = []
      let xmlModified = false

      const recordPath = (p: string | undefined) => {
        const norm = normalizeHighlightPath(p)
        if (norm) pathSet.add(norm)
      }

      const flushBatch = async () => {
        if (pendingBatch.length === 0) return
        const res = await this.runBatchOnEffectivePath(workPath, pendingBatch)
        warnings.push(...extractOfficeCliBatchWarnings(res))
        for (const item of res.results) {
          if (item.output) {
            const cleaned = stripOfficeCliBatchWarningLines(item.output)
            if (cleaned) details.push(cleaned)
            // 从输出文本提取新节点路径（如 "Added paragraph at /body/p[...]"）
            const addedMatch = item.output.match(/at\s+(\/[^\s:,]+)/)
            if (addedMatch) recordPath(addedMatch[1])
          }
        }
        pendingBatch = []
      }

      try {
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
            recordPath(op.target)
            pushAnchorText(anchorSet, op.replace)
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
            recordPath(op.path)
            pushAnchorText(anchorSet, op.text)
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
            recordPath(op.path)
            pushAnchorText(anchorSet, op.text)
            break
          }

          case 'insert_paragraph': {
            const parent = op.parent || '/body'
            const track = op.track_changes ?? defaultTrack
            const revAuthor = op.author?.trim() || defaultAuthor
            if (op.clone_from) {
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
              const cloneRes = await this.runBatchOnEffectivePath(workPath, [cloneCmd])
              warnings.push(...extractOfficeCliBatchWarnings(cloneRes))
              const cloneOutput = stripOfficeCliBatchWarningLines(cloneRes.results[0]?.output || '')
              const pathMatch = cloneOutput.match(/(\/[^\s]+)/)
              if (!pathMatch) {
                throw new OfficeCliError(`无法解析克隆段落的新路径：${cloneOutput}`)
              }
              const newPath = pathMatch[1]
              recordPath(newPath)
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
              if (track) {
                await flushBatch()
                const { zip, documentXml } = await readDocx(workPath)
                const idx = resolveParagraphIndexByDomPath(documentXml, newPath)
                if (idx < 0) {
                  throw new OfficeCliError(`修订模式下无法定位克隆段落路径：${newPath}`)
                }
                const nextRevId = createRevisionIdGenerator(documentXml)
                const { xml: nextXml } = markParagraphInsertedInXml(documentXml, idx, {
                  author: revAuthor,
                  nextRevId,
                })
                await writeDocx(workPath, zip, nextXml)
                xmlModified = true
                details.push(`Inserted paragraph (tracked by ${revAuthor}) at ${newPath}`)
              }
            } else {
              const props = stringifyStyleProps(op)
              if (track) {
                props['revision.author'] = revAuthor
              }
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
            pushAnchorText(anchorSet, op.text)
            break
          }

          case 'delete': {
            const track = op.track_changes ?? defaultTrack
            if (track) {
              const revAuthor = op.author?.trim() || defaultAuthor
              await flushBatch()
              const { zip, documentXml } = await readDocx(workPath)
              const idx = resolveParagraphIndexByDomPath(documentXml, op.path)
              if (idx < 0) {
                throw new OfficeCliError(
                  `修订模式下暂不支持删除非段落节点或无法定位的段落路径 "${op.path}"，请传段落路径（如 /body/p[N]、/body/tbl[1]/tr[1]/tc[1]/p[1] 或 /body/p[@paraId=...]），或关闭 track_changes。`
                )
              }
              const nextRevId = createRevisionIdGenerator(documentXml)
              const { xml: nextXml, deletedText } = deleteParagraphFromXml(documentXml, idx, {
                author: revAuthor,
                nextRevId,
              })
              await writeDocx(workPath, zip, nextXml)
              xmlModified = true
              recordPath(op.path)
              pushAnchorText(anchorSet, deletedText)
              details.push(`Marked paragraph deleted (tracked by ${revAuthor}) at ${op.path}`)
            } else {
              pendingBatch.push({
                command: 'remove',
                path: op.path,
              })
            }
            break
          }

          case 'set_cell': {
            const cellPath = op.path
              ? op.path
              : op.table !== undefined && op.row !== undefined && op.col !== undefined
                ? `${normalizeTablePath(op.table)}/tr[${op.row}]/tc[${op.col}]`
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
            recordPath(cellPath)
            pushAnchorText(anchorSet, op.text)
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
            const cloneRes = await this.runBatchOnEffectivePath(workPath, [cloneCmd])
            warnings.push(...extractOfficeCliBatchWarnings(cloneRes))
            const cloneOutput = stripOfficeCliBatchWarningLines(cloneRes.results[0]?.output || '')
            const pathMatch = cloneOutput.match(/(\/[^\s]+)/)
            if (!pathMatch) {
              throw new OfficeCliError(`无法解析新增表格行的路径：${cloneOutput}`)
            }
            const newRowPath = pathMatch[1]
            details.push(cloneOutput)
            recordPath(newRowPath)

            for (let i = 0; i < op.cells.length; i++) {
              pendingBatch.push({
                command: 'set',
                path: `${newRowPath}/tc[${i + 1}]/p[1]`,
                props: { text: op.cells[i] },
              })
              pushAnchorText(anchorSet, op.cells[i])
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
            recordPath(op.path)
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

          case 'add_diagram': {
            if (!op.mermaid?.trim()) {
              throw new OfficeCliError('add_diagram 操作必须提供 mermaid 语法源码')
            }
            const props: Record<string, string> = {
              mermaid: op.mermaid,
              render: op.render || 'native',
            }
            if (op.width) props.width = op.width
            if (op.height) props.height = op.height
            if (op.theme) props.theme = op.theme
            pendingBatch.push({
              command: 'add',
              parent: '/body',
              type: 'diagram',
              ...(op.after ? { after: op.after } : {}),
              ...(op.before ? { before: op.before } : {}),
              props,
            })
            recordPath('/body')
            break
          }
        }
      }

      await flushBatch()

      if (stagingDir) {
        // 先关闭暂存文件的潜在常驻句柄，再整批原子替换目标文件（失败时不会留下半成品）
        await this.execRaw(['close', workPath]).catch(() => {})
        const tmpTarget = `${effectivePath}.${process.pid}.tmp`
        fs.copyFileSync(workPath, tmpTarget)
        fs.renameSync(tmpTarget, effectivePath)
        if (xmlModified) {
          await this.execRaw(['close', effectivePath]).catch(() => {})
        }
      }

      return {
        totalOps: operations.length,
        succeededOps: operations.length,
        details,
        ...(warnings.length > 0 ? { warnings: Array.from(new Set(warnings)) } : {}),
        affectedPaths: [...pathSet].slice(0, 12),
        anchorTexts: [...anchorSet].slice(0, 8),
      }
      } finally {
        if (stagingDir) {
          await this.execRaw(['close', workPath]).catch(() => {})
          fs.rmSync(stagingDir, { recursive: true, force: true })
        }
      }
    })
  }
}

/**
 * 优先使用 OfficeCLI 将磁盘上的 Word / WPS 文档渲染为高保真 HTML 预览。
 * 当二进制不可用、文件不存在或渲染失败时返回 null，由调用方回退到 mammoth。
 */
export async function renderWordPreviewHtml(filePath: string): Promise<string | null> {
  return renderOfficePreviewHtml(filePath)
}
