/**
 * PPT 技能 - OfficeCLI 原位编辑操作编译与执行
 * 保留原始母版、配色、动画、图表与版式，支持 .pptx 及新版 WPS 演示（.dps/.dpt）。
 */

import {
  OfficeCli,
  OfficeCliError,
  extractOfficeCliBatchWarnings,
  stripOfficeCliBatchWarningLines,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'
import {
  assertLengthHasUnit,
  compilePptElementToBatch,
  createSlideElementContext,
  getPptSlideCount,
  parseLengthToCm,
  type PptElementSpec,
} from './officecli-create'
import { findConnectorsReferencingId } from '../../../office/pptx-xml'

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
      valign?: 'top' | 'middle' | 'bottom'
      margin?: string
      fill?: string
      line?: string
      line_width?: string
      opacity?: number
      shadow?: string
      rotation?: number | string
      geometry?: string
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
      /** 画布背景（image 模式生效："transparent" 或 "#RRGGBB"） */
      background?: string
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
  warnings?: string[]
}

function extractAttr(attrs: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = attrs.match(
    new RegExp(`(?:^|\\s)${escaped}=(?:"([^"]*)"|(.+?)(?=\\s+[a-zA-Z_][a-zA-Z0-9_.-]*=|$))`)
  )
  return match ? (match[1] ?? match[2]) : undefined
}

function formatNameHint(name: string | undefined): string {
  if (!name) return ''
  return /\s/.test(name) ? `name="${name}"` : `name=${name}`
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

    // 只保留每页的直接子节点（如 /slide[8]/shape[@id=5]、/slide[8]/table[@id=3]、/slide[8]/chart[@id=4]），跳过 /paragraph 和 /run
    const childMatch = line.match(/^(\/slide\[\d+\]\/[^/\s]+)\s+\(([^)]+)\)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/)
    if (!childMatch) continue

    const [, nodePath, nodeType, quotedText, rest] = childMatch
    const text = (quotedText ?? '').trim()
    const restStr = rest ?? ''
    const name = extractAttr(restStr, 'name')
    const nameHint = formatNameHint(name)

    if (nodeType === 'table') {
      const rows = extractAttr(restStr, 'rows')
      const cols = extractAttr(restStr, 'cols')
      const colWidths = extractAttr(restStr, 'colWidths')
      const cellRange = rows && cols ? `cells: ${nodePath}/tr[1..${rows}]/tc[1..${cols}]` : ''
      const details = [nameHint, rows && cols ? `${rows}x${cols}` : '', colWidths ? `colWidths=${colWidths}` : '', cellRange]
        .filter(Boolean)
        .join(', ')
      out.push(`  ${nodePath} (table${details ? `: ${details}` : ''})`)
      continue
    }

    if (nodeType === 'chart') {
      const chartType = extractAttr(restStr, 'chartType')
      const title = extractAttr(restStr, 'title')
      const categories = extractAttr(restStr, 'categories')
      const seriesList = [...restStr.matchAll(/(?:^|\s)(series\d+=[^\s]+)/g)].map(m => m[1])
      const details = [
        nameHint,
        chartType ? `type=${chartType}` : '',
        title ? `title=${title}` : '',
        categories ? `categories=${categories}` : '',
        ...seriesList,
      ].filter(Boolean).join(', ')
      out.push(`  ${nodePath} (chart${details ? `: ${details}` : ''})`)
      continue
    }

    if (nodeType === 'picture' || nodeType === 'image') {
      const alt = extractAttr(restStr, 'alt')
      const geom = extractAttr(restStr, 'x') && extractAttr(restStr, 'y')
        ? `${extractAttr(restStr, 'x')},${extractAttr(restStr, 'y')} ${extractAttr(restStr, 'width') ?? ''}x${extractAttr(restStr, 'height') ?? ''}`.trim()
        : ''
      const details = [nameHint, alt && alt !== '(missing)' ? `alt="${alt}"` : '', geom].filter(Boolean).join(', ')
      out.push(`  ${nodePath} (${nodeType}${details ? `, ${details}` : ''})`)
      continue
    }

    if (text) {
      const font = restStr.match(/\bfont=([^\s]+(?:\s+[^\s=]+)*?)(?=\s+[a-zA-Z.]+=|$)/)?.[1]
      const size = extractAttr(restStr, 'size')
      const styleHint = [font, size].filter(Boolean).join(' ')
      const metaHint = nameHint ? ` {${nameHint}}` : ''
      out.push(`  ${nodePath} (${nodeType}) "${text}"${styleHint ? ` [${styleHint}]` : ''}${metaHint}`)
    } else {
      const geom = extractAttr(restStr, 'geometry')
      const fill = extractAttr(restStr, 'fill')
      const shape = extractAttr(restStr, 'shape')
      const desc = [nameHint, geom, shape, fill && fill !== 'none' ? `fill=${fill}` : ''].filter(Boolean).join(', ')
      out.push(`  ${nodePath} (${nodeType}, no text${desc ? `, ${desc}` : ''})`)
    }
  }

  if (opts?.maxLines && out.length > opts.maxLines) {
    return `${out.slice(0, opts.maxLines).join('\n')}\n...（已按 max_lines=${opts.maxLines} 截断，当前范围共 ${out.length} 行，可调大 max_lines 或用 start/end 缩小页码范围）`
  }
  return out.join('\n')
}

function parseFontSizePt(raw: string | undefined): number {
  if (!raw) return 0
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(pt)?$/i)
  return m ? Number(m[1]) : 0
}

/** 识别指标卡上的纯数字 / KPI 短数值标签（如 "42"、"18.6"、"21 倍"、"+35%"），避免回退时抢占页标题 */
function isNumericLikeKpiLabel(text: string): boolean {
  const normalized = text.trim()
  if (!normalized) return false
  return /^[+\-¥$€£~≈<>]*\s*\d[\d,.\s]*(?:%|‰|倍|万|亿|千|百|个|家|人|次|项|条|页|天|年|月|周|小时|分钟|秒|元|美元|亿元|万元|k|m|b|x|ms|s|pt|cm)?$/i.test(normalized)
}

/**
 * 从 `officecli get` 结构树生成页大纲：优先取 `isTitle=true` 的文本框，
 * 没有 placeholder 标题时优先在非纯数字 KPI 的候选中按标题区与字号挑选，并支持 `start`/`end`/`maxLines`。
 */
export function formatPptOutlineFromTree(
  rawTree: string,
  opts?: { start?: number; end?: number; maxLines?: number }
): string {
  const lines = rawTree.split(/\r?\n/)
  const slides: Array<{
    num: number
    title?: string
    candidates: Array<{ text: string; pt: number; yCm: number | null }>
    counts: Record<string, number>
  }> = []
  let current: (typeof slides)[number] | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    const slideMatch = line.match(/^\/slide\[(\d+)\]\s+\(slide\)/)
    if (slideMatch) {
      const num = Number(slideMatch[1])
      if ((opts?.start !== undefined && num < opts.start) || (opts?.end !== undefined && num > opts.end)) {
        current = null
        continue
      }
      current = { num, candidates: [], counts: {} }
      slides.push(current)
      continue
    }

    if (!current) continue

    const childMatch = line.match(/^\/slide\[\d+\]\/[^/\s]+\s+\(([^)]+)\)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/)
    if (!childMatch) continue
    const [, nodeType, quotedText, rest] = childMatch
    current.counts[nodeType] = (current.counts[nodeType] ?? 0) + 1
    const text = (quotedText ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue

    const isTitle = extractAttr(rest ?? '', 'isTitle') === 'true'
    if (isTitle && !current.title) {
      current.title = text
    } else if (!current.title) {
      const pt = parseFontSizePt(extractAttr(rest ?? '', 'size'))
      const yCm = parseLengthToCm(extractAttr(rest ?? '', 'y'))
      current.candidates.push({ text, pt, yCm })
    }
  }

  const pickBestFallback = (candidates: Array<{ text: string; pt: number; yCm: number | null }>): string | undefined => {
    if (candidates.length === 0) return undefined
    const nonNumeric = candidates.filter(c => !isNumericLikeKpiLabel(c.text))
    const pool = nonNumeric.length > 0 ? nonNumeric : candidates
    const headerZone = pool.filter(c => c.yCm !== null && c.yCm <= 4.5 && c.pt >= 18)
    const rankedPool = headerZone.length > 0 ? headerZone : pool
    let best = rankedPool[0]
    for (let i = 1; i < rankedPool.length; i++) {
      const cur = rankedPool[i]
      if (cur.pt > best.pt) {
        best = cur
      } else if (cur.pt === best.pt && cur.yCm !== null && (best.yCm === null || cur.yCm < best.yCm)) {
        best = cur
      }
    }
    return best.text
  }

  const out = slides.map(s => {
    const label = s.title ?? pickBestFallback(s.candidates) ?? '(untitled)'
    const summary = Object.entries(s.counts)
      .map(([k, v]) => `${v} ${k}`)
      .join(', ')
    return `Slide ${s.num}: "${label}"${summary ? ` - ${summary}` : ''}`
  })

  if (opts?.maxLines && out.length > opts.maxLines) {
    return `${out.slice(0, opts.maxLines).join('\n')}\n...（已按 max_lines=${opts.maxLines} 截断，当前范围共 ${out.length} 页，可调大 max_lines 或用 start/end 缩小页码范围）`
  }
  return out.join('\n')
}

function normalizeSlidePath(slide: string | number): string {
  if (typeof slide === 'number') return `/slide[${slide}]`
  const trimmed = slide.trim()
  if (/^\d+$/.test(trimmed)) return `/slide[${trimmed}]`
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function parseSlideNumber(slide: string | number): number | null {
  const match = normalizeSlidePath(slide).match(/^\/slide\[(\d+)\]$/i)
  if (!match) return null
  const num = Number(match[1])
  return Number.isInteger(num) && num >= 1 ? num : null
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
  const warnings: string[] = []
  let pendingBatch: OfficeCliBatchCommand[] = []
  let committedCount = 0

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return
    const batchSize = pendingBatch.length
    const res = await cli.batch(filePath, pendingBatch)
    committedCount += batchSize
    warnings.push(...extractOfficeCliBatchWarnings(res))
    for (const item of res.results) {
      if (!item.output) continue
      const cleaned = stripOfficeCliBatchWarningLines(item.output)
      if (cleaned) details.push(cleaned)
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
          if (op.valign !== undefined) props.valign = op.valign
          if (op.margin !== undefined) {
            assertLengthHasUnit(op.margin, 'set_shape.margin', { allowZero: true, allowFourValues: true })
            props.margin = op.margin
          }
          if (op.fill !== undefined) props.fill = op.fill
          if (op.line !== undefined) props.line = op.line
          if (op.line_width !== undefined) {
            assertLengthHasUnit(op.line_width, 'set_shape.line_width', { allowZero: true })
            props.lineWidth = op.line_width
          }
          if (op.opacity !== undefined) props.opacity = String(op.opacity)
          if (op.shadow !== undefined) props.shadow = op.shadow
          if (op.rotation !== undefined) props.rotation = String(op.rotation)
          if (op.geometry !== undefined) props.geometry = op.geometry
          if (op.x !== undefined) {
            assertLengthHasUnit(op.x, 'set_shape.x')
            props.x = op.x
          }
          if (op.y !== undefined) {
            assertLengthHasUnit(op.y, 'set_shape.y')
            props.y = op.y
          }
          if (op.width !== undefined) {
            assertLengthHasUnit(op.width, 'set_shape.width')
            props.width = op.width
          }
          if (op.height !== undefined) {
            assertLengthHasUnit(op.height, 'set_shape.height')
            props.height = op.height
          }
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
          if (op.after !== undefined && op.before !== undefined) {
            throw new OfficeCliError('clone_slide 不能同时指定 after 和 before')
          }
          const cmd: OfficeCliBatchCommand = {
            command: 'add',
            parent: '/',
            type: 'slide',
            from: normalizeSlidePath(op.from),
          }
          if (op.index !== undefined) {
            await flushBatch()
            const totalSlides = await getPptSlideCount(cli, filePath)
            if (!Number.isInteger(op.index) || op.index < 0 || op.index > totalSlides) {
              throw new OfficeCliError(`clone_slide index（${op.index}）超出范围（有效范围 0..${totalSlides}）`)
            }
            cmd.index = op.index
          } else if (op.after !== undefined) {
            // OfficeCLI batch add slide --from 忽略 after/before，但支持 0-based index
            const n = parseSlideNumber(op.after)
            if (n === null) {
              throw new OfficeCliError(`clone_slide after 参数无效：${String(op.after)}（请传正整数页码或 /slide[N]）`)
            }
            await flushBatch()
            const totalSlides = await getPptSlideCount(cli, filePath)
            if (n > totalSlides) {
              throw new OfficeCliError(`clone_slide after（${n}）超出页码范围（当前共 ${totalSlides} 页）`)
            }
            cmd.index = n
          } else if (op.before !== undefined) {
            const n = parseSlideNumber(op.before)
            if (n === null) {
              throw new OfficeCliError(`clone_slide before 参数无效：${String(op.before)}（请传正整数页码或 /slide[N]）`)
            }
            await flushBatch()
            const totalSlides = await getPptSlideCount(cli, filePath)
            if (n > totalSlides) {
              throw new OfficeCliError(`clone_slide before（${n}）超出页码范围（当前共 ${totalSlides} 页）`)
            }
            cmd.index = n - 1
          }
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
          const targetMatch = op.path.trim().match(/^\/slide\[(\d+)\]\/[^/\s]+\[@id=(\d+)\]$/)
          if (targetMatch) {
            await flushBatch()
            const slideIdx = Number(targetMatch[1])
            const targetId = targetMatch[2]
            const dangling = await findConnectorsReferencingId(filePath, slideIdx, targetId)
            if (dangling.length > 0) {
              const desc = dangling
                .map(c => `${c.name}(@id=${c.id}, ${c.ends.join('/')})`)
                .join('、')
              details.push(`警告：删除 ${op.path} 后，本页以下连接线仍引用该端点（已悬空）：${desc}`)
            }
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
          if (op.x) {
            assertLengthHasUnit(op.x, 'add_diagram.x')
            props.x = op.x
          }
          if (op.y) {
            assertLengthHasUnit(op.y, 'add_diagram.y')
            props.y = op.y
          }
          if (op.width) {
            assertLengthHasUnit(op.width, 'add_diagram.width')
            props.width = op.width
          }
          if (op.height) {
            assertLengthHasUnit(op.height, 'add_diagram.height')
            props.height = op.height
          }
          if (op.theme) props.theme = op.theme
          if (op.background) props.background = op.background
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
          throw new OfficeCliError(`不支持的 PPT 编辑操作类型：${String(unknownOp)}`)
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
    ...(warnings.length > 0 ? { warnings: Array.from(new Set(warnings)) } : {}),
  }
}
