/**
 * PPT 技能 - OfficeCLI 原位编辑操作编译与执行
 * 保留原始母版、配色、动画、图表与版式，支持 .pptx 及新版 WPS 演示（.dps/.dpt）。
 */

import {
  OfficeCli,
  OfficeCliError,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'
import {
  compilePptElementToBatch,
  createSlideElementContext,
  type PptElementSpec,
} from './officecli-create'

export type PptEditOperation =
  | {
      op: 'replace'
      /** 作用域路径，默认 "/"（整本演示文稿），也可限定 "/slide[2]" 或 "/slide[2]/shape[1]" */
      target?: string
      find: string
      replace: string
      regex?: boolean
    }
  | {
      op: 'set_shape'
      /** 节点路径，如 "/slide[1]/shape[2]" 或 "/slide[1]/shape[@id=10001]" */
      path: string
      text?: string
      font?: string
      size?: number | string
      color?: string
      bold?: boolean
      italic?: boolean
      align?: 'left' | 'center' | 'right' | 'justify'
      fill?: string
      x?: string
      y?: string
      width?: string
      height?: string
    }
  | {
      op: 'set_table_cell'
      /** 单元格路径，如 "/slide[2]/table[1]/tr[2]/tc[3]" */
      path: string
      text: string
      bold?: boolean
      italic?: boolean
      color?: string
      fill?: string
    }
  | {
      op: 'clone_slide'
      /** 克隆源页面路径或 1-based 页码，如 "/slide[2]" 或 2 */
      from: string | number
      /** 插入到该页之后（路径或 1-based 页码） */
      after?: string | number
      /** 插入到该页之前（路径或 1-based 页码） */
      before?: string | number
      /** 0-based 插入位置 */
      index?: number
    }
  | {
      op: 'move_slide'
      /** 要移动的页面路径或 1-based 页码 */
      path: string | number
      /** 目标位置（如 "/slide[1]" 或 0-based index） */
      to?: string
      index?: number
    }
  | {
      op: 'delete'
      /** 要删除的页面或元素路径，如 "/slide[3]"、"/slide[1]/shape[4]" */
      path: string
    }
  | {
      op: 'set_notes'
      /** 目标页码（1-based）或路径 "/slide[1]" */
      slide: string | number
      text: string
    }
  | {
      op: 'add_diagram'
      /** 目标页码（1-based）或路径 "/slide[1]" */
      slide: string | number
      /** Mermaid 语法源码（如 "flowchart TD; A[开始] --> B[完成]"） */
      mermaid: string
      x?: string
      y?: string
      width?: string
      height?: string
      /** 渲染模式：native（默认，离线可编辑原生图形）/ auto / image */
      render?: 'native' | 'auto' | 'image'
      /** 配色主题（image 模式生效：default / dark / neutral / forest / base） */
      theme?: string
    }
  | {
      op: 'set_slide'
      /** 目标页码（1-based）或路径 "/slide[1]" */
      slide: string | number
      /** 纯色 / 渐变 / 图片背景 */
      background?: string
      /** 转场动画，如 fade / morph / push-right / none */
      transition?: string
    }
  | {
      op: 'add_element'
      /** 目标页码（1-based）或路径 "/slide[1]" */
      slide: string | number
      /** 要新增的原生元素（shape / chart / table / connector / picture / diagram） */
      element: PptElementSpec
    }

export interface PptEditSummary {
  totalOps: number
  succeededOps: number
  details: string[]
}

/**
 * 将 `officecli get` 原始结构树精简为带真实精确路径（如 `/slide[8]/shape[@id=5]`）的阅读视图，
 * 让模型可直接复制路径给 `ppt_edit`，避免装饰图形/空文本框导致按顺序盲猜 `shape[N]` 删错元素。
 */
export function formatPptAnnotatedTree(
  rawTree: string,
  opts?: { start?: number; end?: number; maxLines?: number }
): string {
  const lines = rawTree.split(/\r?\n/)
  const out: string[] = []
  let currentSlide = 0
  let slideIncluded = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    const slideMatch = line.match(/^(\/slide\[(\d+)\])\s+\(slide\)/)
    if (slideMatch) {
      currentSlide = Number(slideMatch[2])
      slideIncluded =
        (opts?.start === undefined || currentSlide >= opts.start) &&
        (opts?.end === undefined || currentSlide <= opts.end)
      if (slideIncluded) {
        out.push(`[${slideMatch[1]}]`)
      }
      continue
    }

    if (!slideIncluded || currentSlide === 0) continue

    // 只保留每页的直接子节点（如 /slide[8]/shape[@id=5]、/slide[8]/table[1]、/slide[8]/image[1]），跳过 /paragraph 和 /run
    const childMatch = line.match(/^(\/slide\[\d+\]\/[^/\s]+)\s+\(([^)]+)\)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/)
    if (!childMatch) continue

    const [, nodePath, nodeType, quotedText, rest] = childMatch
    const text = (quotedText ?? '').trim()
    const restStr = rest ?? ''

    if (text) {
      const font = restStr.match(/\bfont=([^\s]+(?:\s+[^\s=]+)*?)(?=\s+[a-zA-Z.]+=|$)/)?.[1]
      const size = restStr.match(/\bsize=([^\s]+)/)?.[1]
      const styleHint = [font, size].filter(Boolean).join(' ')
      out.push(`  ${nodePath} (${nodeType}) "${text}"${styleHint ? ` [${styleHint}]` : ''}`)
    } else {
      const geom = restStr.match(/\bgeometry=([^\s]+)/)?.[1]
      const fill = restStr.match(/\bfill=([^\s]+)/)?.[1]
      const desc = [geom, fill && fill !== 'none' ? `fill=${fill}` : ''].filter(Boolean).join(', ')
      out.push(`  ${nodePath} (${nodeType}, no text${desc ? `, ${desc}` : ''})`)
    }
  }

  if (opts?.maxLines && out.length > opts.maxLines) {
    return `${out.slice(0, opts.maxLines).join('\n')}\n...（已按 max_lines=${opts.maxLines} 截断，共 ${out.length} 行，可用 start/end 指定页码范围）`
  }
  return out.join('\n')
}

function normalizeSlidePath(slide: string | number): string {
  if (typeof slide === 'number') return `/slide[${slide}]`
  const trimmed = slide.trim()
  if (/^\d+$/.test(trimmed)) return `/slide[${trimmed}]`
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export async function applyPptEditOperations(
  cli: OfficeCli,
  filePath: string,
  operations: PptEditOperation[]
): Promise<PptEditSummary> {
  if (operations.length === 0) {
    return { totalOps: 0, succeededOps: 0, details: [] }
  }

  const details: string[] = []
  let pendingBatch: OfficeCliBatchCommand[] = []
  let committedCount = 0

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return
    const batchSize = pendingBatch.length
    const res = await cli.batch(filePath, pendingBatch)
    committedCount += batchSize
    for (const item of res.results) {
      if (item.output) details.push(item.output)
    }
    pendingBatch = []
  }

  try {
    for (const op of operations) {
      switch (op.op) {
        case 'replace': {
          if (typeof op.find !== 'string' || !op.find) {
            throw new OfficeCliError('replace 操作必须提供非空 find 字符串')
          }
          const props: Record<string, string> = {
            find: op.find,
            replace: op.replace ?? '',
          }
          if (op.regex) props.regex = 'true'
          pendingBatch.push({
            command: 'set',
            path: op.target?.trim() || '/',
            props,
          })
          break
        }

        case 'set_shape': {
          if (!op.path || typeof op.path !== 'string') {
            throw new OfficeCliError('set_shape 操作必须提供 path')
          }
          const props: Record<string, string> = {}
          if (op.text !== undefined) props.text = op.text
          if (op.font !== undefined) props.font = op.font
          if (op.size !== undefined) props.size = String(op.size)
          if (op.color !== undefined) props.color = op.color
          if (op.bold !== undefined) props.bold = String(op.bold)
          if (op.italic !== undefined) props.italic = String(op.italic)
          if (op.align !== undefined) props.align = op.align
          if (op.fill !== undefined) props.fill = op.fill
          if (op.x !== undefined) props.x = op.x
          if (op.y !== undefined) props.y = op.y
          if (op.width !== undefined) props.width = op.width
          if (op.height !== undefined) props.height = op.height
          if (Object.keys(props).length === 0) {
            throw new OfficeCliError(`set_shape(${op.path}) 至少需要提供一个要修改的属性`)
          }
          pendingBatch.push({
            command: 'set',
            path: op.path,
            props,
          })
          break
        }

        case 'set_table_cell': {
          if (!op.path || typeof op.path !== 'string') {
            throw new OfficeCliError('set_table_cell 操作必须提供 path')
          }
          const props: Record<string, string> = { text: op.text ?? '' }
          if (op.bold !== undefined) props.bold = String(op.bold)
          if (op.italic !== undefined) props.italic = String(op.italic)
          if (op.color !== undefined) props.color = op.color
          if (op.fill !== undefined) props.fill = op.fill
          pendingBatch.push({
            command: 'set',
            path: op.path,
            props,
          })
          break
        }

        case 'clone_slide': {
          if (op.from === undefined || op.from === null || String(op.from).trim() === '') {
            throw new OfficeCliError('clone_slide 操作必须提供 from 源页面')
          }
          const cmd: OfficeCliBatchCommand = {
            command: 'add',
            parent: '/',
            type: 'slide',
            from: normalizeSlidePath(op.from),
          }
          if (op.after !== undefined) cmd.after = normalizeSlidePath(op.after)
          if (op.before !== undefined) cmd.before = normalizeSlidePath(op.before)
          if (op.index !== undefined) cmd.index = op.index
          pendingBatch.push(cmd)
          break
        }

        case 'move_slide': {
          if (op.path === undefined || op.path === null || String(op.path).trim() === '') {
            throw new OfficeCliError('move_slide 操作必须提供 path')
          }
          const cmd: OfficeCliBatchCommand = {
            command: 'move',
            path: normalizeSlidePath(op.path),
          }
          if (op.to) cmd.to = op.to
          if (op.index !== undefined) cmd.index = op.index
          pendingBatch.push(cmd)
          break
        }

        case 'delete': {
          if (!op.path || typeof op.path !== 'string') {
            throw new OfficeCliError('delete 操作必须提供 path')
          }
          pendingBatch.push({
            command: 'remove',
            path: op.path,
          })
          break
        }

        case 'set_notes': {
          if (op.slide === undefined || op.slide === null || String(op.slide).trim() === '') {
            throw new OfficeCliError('set_notes 操作必须提供 slide')
          }
          // 先落盘已有批量命令，检查该页是否已有 notes，存在则 set，不存在则 add
          await flushBatch()
          const slidePath = normalizeSlidePath(op.slide)
          const notesPath = `${slidePath}/notes`
          let hasNotes = false
          try {
            const existing = await cli.get(filePath, notesPath)
            hasNotes = existing !== null
          } catch {
            hasNotes = false
          }
          if (hasNotes) {
            pendingBatch.push({
              command: 'set',
              path: notesPath,
              props: { text: op.text ?? '' },
            })
          } else {
            pendingBatch.push({
              command: 'add',
              parent: slidePath,
              type: 'notes',
              props: { text: op.text ?? '' },
            })
          }
          break
        }

        case 'add_diagram': {
          if (op.slide === undefined || op.slide === null || String(op.slide).trim() === '') {
            throw new OfficeCliError('add_diagram 操作必须提供 slide')
          }
          if (!op.mermaid?.trim()) {
            throw new OfficeCliError('add_diagram 操作必须提供 mermaid 语法源码')
          }
          const props: Record<string, string> = {
            mermaid: op.mermaid,
            render: op.render || 'native',
          }
          if (op.x) props.x = op.x
          if (op.y) props.y = op.y
          if (op.width) props.width = op.width
          if (op.height) props.height = op.height
          if (op.theme) props.theme = op.theme
          pendingBatch.push({
            command: 'add',
            parent: normalizeSlidePath(op.slide),
            type: 'diagram',
            props,
          })
          break
        }

        case 'set_slide': {
          if (op.slide === undefined || op.slide === null || String(op.slide).trim() === '') {
            throw new OfficeCliError('set_slide 操作必须提供 slide')
          }
          const props: Record<string, string> = {}
          if (op.background !== undefined) props.background = op.background
          if (op.transition !== undefined) props.transition = op.transition
          if (Object.keys(props).length === 0) {
            throw new OfficeCliError('set_slide 至少需要提供 background 或 transition')
          }
          pendingBatch.push({
            command: 'set',
            path: normalizeSlidePath(op.slide),
            props,
          })
          break
        }

        case 'add_element': {
          if (op.slide === undefined || op.slide === null || String(op.slide).trim() === '') {
            throw new OfficeCliError('add_element 操作必须提供 slide')
          }
          if (!op.element || typeof op.element !== 'object') {
            throw new OfficeCliError('add_element 操作必须提供 element 对象')
          }
          const slidePath = normalizeSlidePath(op.slide)
          const ctx = createSlideElementContext()
          // 若新增的元素需要后续按序号定位（如 table 逐格写值、picture 补 alt），先读该页已有同类数量确保序号精确
          if (op.element.type === 'table' || (op.element.type === 'picture' && op.element.alt)) {
            await flushBatch()
            try {
              const slideNode = await cli.get(filePath, slidePath)
              if (slideNode && Array.isArray(slideNode.children)) {
                ctx.tableCount = slideNode.children.filter(c => c.type === 'table').length
                ctx.pictureCount = slideNode.children.filter(c => c.type === 'picture' || c.type === 'image').length
              }
            } catch {
              // 忽略查询失败，回退默认从 0 计数
            }
          }
          const compiled = compilePptElementToBatch(slidePath, op.element, ctx)
          pendingBatch.push(...compiled)
          break
        }

        default: {
          const unknownOp = (op as { op?: unknown }).op
          throw new OfficeCliError(`不支持的 PPT 原位编辑操作类型：${String(unknownOp)}`)
        }
      }
    }

    await flushBatch()
  } catch (err) {
    if (committedCount > 0) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new OfficeCliError(`${msg}（注意：前 ${committedCount} 项操作已写入磁盘，如需还原可从旁边 .bak 备份恢复）`)
    }
    throw err
  }

  return {
    totalOps: operations.length,
    succeededOps: operations.length,
    details,
  }
}
