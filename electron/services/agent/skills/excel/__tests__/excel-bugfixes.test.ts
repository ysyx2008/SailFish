import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, AgentStep } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'
import { OfficeCli } from '../../../../office/officecli'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}))

vi.mock('../../../../terminal-state.service', () => ({
  getTerminalStateService: () => ({ getCwd: () => os.tmpdir() }),
}))

vi.mock('../../../../knowledge', () => ({
  getKnowledgeService: () => null,
}))

vi.mock('../../../../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

import {
  executeExcelTool,
  adjustFormulaForRowInsert,
  adjustFormulaForRowDelete,
  parseSmartCell,
} from '../executor'
import { closeSession, isSessionOpen } from '../session'

const HAS_OFFICECLI = Boolean(OfficeCli.locate())

const relaxedConfig = {
  executionMode: 'relaxed',
} as unknown as AgentConfig

function makeExecutor(sessionId: string) {
  const steps: AgentStep[] = []
  const executor = {
    getSessionId: () => sessionId,
    addStep: (step: Record<string, unknown>) => {
      const full = { ...step, id: `s-${steps.length}`, timestamp: Date.now() } as AgentStep
      steps.push(full)
      return full
    },
    updateStep: () => {},
    waitForConfirmation: async () => true,
    isAborted: () => false,
  } as unknown as ToolExecutorConfig
  return { executor, steps }
}

describe('Excel 技能全量测试缺陷回归验证', () => {
  let tmpDir: string
  const openedFiles: string[] = []

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-excel-bugfix-'))
  })

  afterEach(() => {
    for (const f of openedFiles.splice(0)) {
      if (isSessionOpen(f)) closeSession(f, true)
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('纯函数：插行/删行公式行号重算（保留跨表引用与字符串字面量）', () => {
    expect(adjustFormulaForRowInsert('B2*0.95', 2, 1)).toBe('B3*0.95')
    expect(adjustFormulaForRowInsert('SUM(B2:B5)+$C$2', 2, 1)).toBe('SUM(B3:B6)+$C$3')
    expect(adjustFormulaForRowInsert('SUM(B1:B5)+Sheet2!B2+"B2"', 2, 1)).toBe('SUM(B1:B6)+Sheet2!B2+"B2"')
    expect(adjustFormulaForRowInsert('LOG10(B2)', 2, 1)).toBe('LOG10(B3)')

    expect(adjustFormulaForRowDelete('B3*0.95', 2, 2)).toBe('B2*0.95')
    expect(adjustFormulaForRowDelete('SUM(B2:B5)', 3, 3)).toBe('SUM(B2:B4)')
    expect(adjustFormulaForRowDelete('B2+C4', 2, 2)).toBe('#REF!+C3')
    expect(adjustFormulaForRowDelete('Sheet2!B2+B3', 2, 2)).toBe('Sheet2!B2+B2')
  })

  it('纯函数：parseSmartCell 前导零/长数字保护与百分比识别', () => {
    expect(parseSmartCell('00123')).toEqual({ value: '00123', hasNewline: false })
    expect(parseSmartCell('0')).toEqual({ value: 0 })
    expect(parseSmartCell('0.5')).toEqual({ value: 0.5 })
    const long40 = '1234567890123456789012345678901234567890'
    expect(parseSmartCell(long40)).toEqual({ value: long40, hasNewline: false })
    expect(parseSmartCell('5%')).toEqual({ value: 0.05, numFmt: '0%' })
    expect(parseSmartCell('12.5%')).toEqual({ value: 0.125, numFmt: '0.0%' })
    expect(parseSmartCell('1000', 'text')).toEqual({ value: '1000', hasNewline: false })
  })

  it('1 & 2. 插入行后公式引用跟随偏移，且合并单元格保留平移不摊平', async () => {
    const file = path.join(tmpDir, 'insert-row.xlsx')
    openedFiles.push(file)
    const { executor } = makeExecutor('sess-1')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      sheet_name: '月度销售',
      markdown: [
        '| 姓名 | 金额 | 备注 | 税额 | 折后 |',
        '|------|------|------|------|------|',
        '| 张三 | 100  | A    | 10   | 95   |',
        '| 李四 | 200  | B    | 20   | 190  |',
        '| 王五 | 300  | C    | 30   | 285  |',
        '| 合计 |      |      |      |      |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    await executeExcelTool('excel_open', 'pty1', { path: file }, 'tc-2', relaxedConfig, executor)

    // E2 写公式 =B2*0.95，合并 A5:B5
    await executeExcelTool('excel_modify', 'pty1', {
      path: file,
      sheet: '月度销售',
      cells: { E2: '=B2*0.95' },
      merge_cells: 'A5:B5',
    }, 'tc-3', relaxedConfig, executor)

    // 在第 2 行前插入 1 行
    await executeExcelTool('excel_modify', 'pty1', {
      path: file,
      sheet: '月度销售',
      insert_rows: { at: 2, count: 1 },
    }, 'tc-4', relaxedConfig, executor)

    await executeExcelTool('excel_save', 'pty1', { path: file }, 'tc-5', relaxedConfig, executor)
    await executeExcelTool('excel_close', 'pty1', { path: file }, 'tc-6', relaxedConfig, executor)

    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const ws = wb.getWorksheet('月度销售')!

    // E3 的公式应已自动偏移为 B3*0.95
    const e3 = ws.getCell('E3').value as { formula?: string }
    expect(e3?.formula).toBe('B3*0.95')

    // 合并区应平移到 A6:B6，且 A6="合计"，B6 不被摊平写入第二个"合计"
    expect(ws.model.merges).toContain('A6:B6')
    expect(ws.getCell('A6').value).toBe('合计')
    expect(ws.getCell('B6').isMerged).toBe(true)
    expect(ws.getCell('B6').master.address).toBe('A6')
  })

  it('3. data_validation 只写一条规则，不重复且不把空行膨胀到 100 行', async () => {
    const file = path.join(tmpDir, 'dv.xlsx')
    openedFiles.push(file)
    const { executor } = makeExecutor('sess-2')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: '| 名称 | 状态 |\n|------|------|\n| 任务A | 进行中 |\n| 任务B | 已完成 |',
    }, 'tc-1', relaxedConfig, executor)

    await executeExcelTool('excel_open', 'pty1', { path: file }, 'tc-2', relaxedConfig, executor)
    await executeExcelTool('excel_modify', 'pty1', {
      path: file,
      sheet: 'Sheet1',
      data_validation: {
        cells: 'B2:B100',
        type: 'list',
        values: ['进行中', '已完成', '已取消'],
      },
    }, 'tc-3', relaxedConfig, executor)
    await executeExcelTool('excel_save', 'pty1', { path: file }, 'tc-4', relaxedConfig, executor)
    await executeExcelTool('excel_close', 'pty1', { path: file }, 'tc-5', relaxedConfig, executor)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')

    const dvTags = sheetXml.match(/<dataValidation\b[^>]*>/g) || []
    expect(dvTags).toHaveLength(1)
    expect(dvTags[0]).toContain('sqref="B2:B100"')

    const rowTags = sheetXml.match(/<row\b/g) || []
    expect(rowTags.length).toBeLessThanOrEqual(4)
  })

  it.runIf(HAS_OFFICECLI)('4. excel_analyze 对无缓存公式也能检出 #DIV/0! 及其传播错误', async () => {
    const file = path.join(tmpDir, 'analyze-err.xlsx')
    openedFiles.push(file)
    const { executor } = makeExecutor('sess-3')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: '| 项 | 数值 |\n|----|------|\n| A  | 1    |\n| B  | 2    |',
    }, 'tc-1', relaxedConfig, executor)

    await executeExcelTool('excel_open', 'pty1', { path: file }, 'tc-2', relaxedConfig, executor)
    await executeExcelTool('excel_modify', 'pty1', {
      path: file,
      sheet: 'Sheet1',
      cells: { B2: '=1/0', B3: '=SUM(B2:B2)' },
    }, 'tc-3', relaxedConfig, executor)

    const res = await executeExcelTool('excel_analyze', 'pty1', {
      path: file,
      checks: ['errors'],
    }, 'tc-4', relaxedConfig, executor)

    expect(res.success).toBe(true)
    expect(res.output).toContain('#DIV/0!')
    expect(res.output).toContain('B2')
    expect(res.output).toContain('B3')
    expect(res.output).not.toContain('未发现错误单元格')
  })

  it('5 & 6. excel_from_markdown 百分比/前导零/长数字/<br> 换行/column_types 与不存在样式名报错', async () => {
    const file = path.join(tmpDir, 'md-features.xlsx')
    const { executor } = makeExecutor('sess-4')

    // 不存在的样式名必须报错，不静默回退
    const badStyle = await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      style: 'not_a_real_style',
      markdown: '| A |\n|---|\n| 1 |',
    }, 'tc-bad', relaxedConfig, executor)
    expect(badStyle.success).toBe(false)
    expect(badStyle.error).toContain('not_a_real_style')

    const longId = '1234567890123456789012345678901234567890'
    const okRes = await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      column_types: { '纯文本列': 'text' },
      markdown: [
        '| 工号 | 卡号 | 增长率 | 备注 | 纯文本列 |',
        '|------|------|--------|------|----------|',
        `| 00123 | ${longId} | 5% | 第一行<br>第二行 | 999 |`,
      ].join('\n'),
    }, 'tc-ok', relaxedConfig, executor)
    expect(okRes.success).toBe(true)

    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const ws = wb.getWorksheet('Sheet1')!

    expect(ws.getCell('A2').value).toBe('00123')
    expect(ws.getCell('B2').value).toBe(longId)
    expect(ws.getCell('C2').value).toBe(0.05)
    expect(ws.getCell('C2').numFmt).toBe('0%')
    expect(ws.getCell('D2').value).toBe('第一行\n第二行')
    expect(ws.getCell('D2').alignment?.wrapText).toBe(true)
    expect(ws.getCell('E2').value).toBe('999')
  })

  it('6. 中文按拼音排序 + excel_analyze 空单元格计数与空值率口径一致', async () => {
    const file = path.join(tmpDir, 'sort-and-empty.xlsx')
    openedFiles.push(file)
    const { executor } = makeExecutor('sess-5')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 姓名 | 备注 |',
        '|------|------|',
        '| 张三 |      |',
        '| 李四 | ok   |',
        '| 王五 |      |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    await executeExcelTool('excel_open', 'pty1', { path: file }, 'tc-2', relaxedConfig, executor)
    await executeExcelTool('excel_modify', 'pty1', {
      path: file,
      sheet: 'Sheet1',
      sort: { range: 'A1:B4', column: 'A', order: 'asc', has_header: true },
    }, 'tc-3', relaxedConfig, executor)

    // 读取确认按拼音排：李四 → 王五 → 张三
    const readRes = await executeExcelTool('excel_read', 'pty1', {
      path: file,
      sheet: 'Sheet1',
    }, 'tc-4', relaxedConfig, executor)
    const liIdx = readRes.output.indexOf('李四')
    const wangIdx = readRes.output.indexOf('王五')
    const zhangIdx = readRes.output.indexOf('张三')
    expect(liIdx).toBeGreaterThan(-1)
    expect(liIdx).toBeLessThan(wangIdx)
    expect(wangIdx).toBeLessThan(zhangIdx)

    // 空单元格统计不再是 0（B3、B4 为空，共 2 个）
    const analyzeRes = await executeExcelTool('excel_analyze', 'pty1', {
      path: file,
      checks: ['formulas', 'summary'],
    }, 'tc-5', relaxedConfig, executor)
    expect(analyzeRes.output).toContain('空单元格：2 个')
  })

  it.runIf(HAS_OFFICECLI)('excel_edit 支持 merge / data_validation / auto_filter / conditional_format', async () => {
    const file = path.join(tmpDir, 'oc-edit-new-ops.xlsx')
    const { executor } = makeExecutor('sess-6')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 姓名 | 状态 | 金额 |',
        '|------|------|------|',
        '| 张三 | 进行中 | 100 |',
        '| 李四 | 已完成 | 500 |',
        '| 合计 |      | 600 |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const editRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'merge', sheet: 'Sheet1', range: 'A4:B4' },
        {
          op: 'data_validation',
          sheet: 'Sheet1',
          range: 'B2:B100',
          dv_type: 'list',
          values: ['进行中', '已完成', '已取消'],
        },
        { op: 'auto_filter', sheet: 'Sheet1', range: 'A1:C3' },
        {
          op: 'conditional_format',
          sheet: 'Sheet1',
          range: 'C2:C3',
          rule_type: 'cellIs',
          operator: 'greaterThan',
          value: 200,
          fill: 'FFF2CC',
        },
      ],
    }, 'tc-2', relaxedConfig, executor)

    expect(editRes.success).toBe(true)

    const cli = OfficeCli.create()
    const validation = await cli.validate(file)
    expect(validation.valid).toBe(true)
  })
})
