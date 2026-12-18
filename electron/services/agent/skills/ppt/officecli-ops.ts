/**
 * PPT 技能 - OfficeCLI 原位编辑操作编译与执行
 * 保留原始母版、配色、动画、图表与版式，支持 .pptx 及新版 WPS 演示（.dps/.dpt）。
 */

import {
  OfficeCli,
  OfficeCliError,
  type OfficeCliBatchCommand,
} from '../../../office/officecli'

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

export interface PptEditSummary {
  totalOps: number
  succeededOps: number
  details: string[]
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

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return
    const res = await cli.batch(filePath, pendingBatch)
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
        pendingBatch.push({
          command: 'set',
          path: op.target?.trim() || '/',
          props,
        })
        break
      }

      case 'set_shape': {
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
        const props: Record<string, string> = { text: op.text }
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
        pendingBatch.push({
          command: 'remove',
          path: op.path,
        })
        break
      }

      case 'set_notes': {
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
            props: { text: op.text },
          })
        } else {
          pendingBatch.push({
            command: 'add',
            parent: slidePath,
            type: 'notes',
            props: { text: op.text },
          })
        }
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
}
