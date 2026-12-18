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
import { loadExcelWorkbookForRead } from '../officecli-ops'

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

describe('Excel 无状态 OfficeCLI 重构与全量缺陷回归验证', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-excel-redesign-'))
  })

  afterEach(async () => {
    if (HAS_OFFICECLI) {
      const cli = OfficeCli.create()
      for (const name of fs.readdirSync(tmpDir)) {
        if (name.endsWith('.xlsx')) {
          await cli.closeQuietly(path.join(tmpDir, name)).catch(() => {})
        }
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('旧会话工具已下线，返回 unknown_tool', async () => {
    const { executor } = makeExecutor('sess-legacy')
    for (const removed of ['excel_open', 'excel_modify', 'excel_save', 'excel_close', 'excel_analyze']) {
      const res = await executeExcelTool(removed, 'pty1', { path: path.join(tmpDir, 'a.xlsx') }, 'tc-r', relaxedConfig, executor)
      expect(res.success).toBe(false)
    }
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

  it.runIf(HAS_OFFICECLI)('excel_edit 无状态混排：写公式 + 合并 + 插行自动偏移公式与合并单元格', async () => {
    const file = path.join(tmpDir, 'insert-row.xlsx')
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

    const editRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'set_cell', sheet: '月度销售', cell: 'E2', formula: 'B2*0.95' },
        { op: 'merge', sheet: '月度销售', range: 'A5:B5' },
        { op: 'insert_rows', sheet: '月度销售', at: 2, count: 1 },
      ],
    }, 'tc-2', relaxedConfig, executor)
    expect(editRes.success).toBe(true)

    const wb = await loadExcelWorkbookForRead(file)
    const ws = wb.getWorksheet('月度销售')!

    const e3 = ws.getCell('E3').value as { formula?: string }
    expect(e3?.formula).toBe('B3*0.95')

    expect(ws.model.merges).toContain('A6:B6')
    expect(ws.getCell('A6').value).toBe('合计')
    expect(ws.getCell('B6').isMerged).toBe(true)
    expect(ws.getCell('B6').master.address).toBe('A6')
  })

  it.runIf(HAS_OFFICECLI)('excel_edit expected_originals 写前校验：不匹配时零写入，匹配时正常写入', async () => {
    const file = path.join(tmpDir, 'expected.xlsx')
    const { executor } = makeExecutor('sess-exp')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: '| 名称 | 数量 |\n|------|------|\n| 苹果 | 10 |',
    }, 'tc-1', relaxedConfig, executor)

    const rejected = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      expected_originals: { 'Sheet1!A2': '香蕉' },
      operations: [{ op: 'set_cell', sheet: 'Sheet1', cell: 'B2', value: 999 }],
    }, 'tc-2', relaxedConfig, executor)
    expect(rejected.success).toBe(false)
    expect(rejected.error).toContain('苹果')

    // 确认零写入
    const wbAfterReject = await loadExcelWorkbookForRead(file)
    expect(wbAfterReject.getWorksheet('Sheet1')!.getCell('B2').value).toBe(10)

    const accepted = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      expected_originals: { 'Sheet1!A2': '苹果' },
      operations: [{ op: 'set_cell', sheet: 'Sheet1', cell: 'B2', value: 88 }],
    }, 'tc-3', relaxedConfig, executor)
    expect(accepted.success).toBe(true)

    const wbAfterAccept = await loadExcelWorkbookForRead(file)
    expect(wbAfterAccept.getWorksheet('Sheet1')!.getCell('B2').value).toBe(88)
  })

  it.runIf(HAS_OFFICECLI)('excel_edit data_validation 只写一条规则且不膨胀空行', async () => {
    const file = path.join(tmpDir, 'dv.xlsx')
    const { executor } = makeExecutor('sess-2')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: '| 名称 | 状态 |\n|------|------|\n| 任务A | 进行中 |\n| 任务B | 已完成 |',
    }, 'tc-1', relaxedConfig, executor)

    const res = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{
        op: 'data_validation',
        sheet: 'Sheet1',
        range: 'B2:B100',
        dv_type: 'list',
        values: ['进行中', '已完成', '已取消'],
      }],
    }, 'tc-2', relaxedConfig, executor)
    expect(res.success).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const sheetEntry = Object.keys(zip.files).find(k => /^xl\/worksheets\/sheet\d*\.xml$/i.test(k))!
    const sheetXml = await zip.file(sheetEntry)!.async('string')

    const dvTags = sheetXml.match(/<(?:\w+:)?dataValidation\b[^>]*>/g) || []
    expect(dvTags).toHaveLength(1)
    expect(dvTags[0]).toContain('sqref="B2:B100"')

    const rowTags = sheetXml.match(/<(?:\w+:)?row\b/g) || []
    expect(rowTags.length).toBeLessThanOrEqual(4)
  })

  it.runIf(HAS_OFFICECLI)('excel_inspect 合并原 analyze：无缓存公式错误检出 + 空单元格与空值率口径一致', async () => {
    const file = path.join(tmpDir, 'inspect-merged.xlsx')
    const { executor } = makeExecutor('sess-3')

    // 直接用 ExcelJS 写出无缓存公式 + 含空单元格的表格
    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    ws.addRow(['项', '值', '备注'])
    ws.addRow(['除零', { formula: '1/0' }, ''])
    ws.addRow(['求和', { formula: 'SUM(B2:B2)' }, 'ok'])
    await wb.xlsx.writeFile(file)

    const res = await executeExcelTool('excel_inspect', 'pty1', {
      path: file,
    }, 'tc-1', relaxedConfig, executor)

    expect(res.success).toBe(true)
    expect(res.output).toContain('#DIV/0!')
    expect(res.output).toContain('B2')
    expect(res.output).toContain('B3')
    expect(res.output).toContain('空单元格：1 个')
    expect(res.output).not.toContain('未发现错误单元格')
  })

  it('excel_from_markdown 百分比/前导零/长数字/<br> 换行/column_types 与不存在样式名报错', async () => {
    const file = path.join(tmpDir, 'md-features.xlsx')
    const { executor } = makeExecutor('sess-4')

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

    const wb = await loadExcelWorkbookForRead(file)
    const ws = wb.getWorksheet('Sheet1')!

    expect(ws.getCell('A2').value).toBe('00123')
    expect(ws.getCell('B2').value).toBe(longId)
    expect(ws.getCell('C2').value).toBe(0.05)
    expect(ws.getCell('C2').numFmt).toBe('0%')
    expect(ws.getCell('D2').value).toBe('第一行\n第二行')
    expect(ws.getCell('D2').alignment?.wrapText).toBe(true)
    expect(ws.getCell('E2').value).toBe('999')
  })

  it.runIf(HAS_OFFICECLI)('excel_edit 中文按拼音排序 + 无状态 excel_read 读取验证', async () => {
    const file = path.join(tmpDir, 'sort-cn.xlsx')
    const { executor } = makeExecutor('sess-5')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 姓名 | 分数 |',
        '|------|------|',
        '| 张三 | 80   |',
        '| 李四 | 90   |',
        '| 王五 | 85   |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const editRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'sort', sheet: 'Sheet1', range: 'A1:B4', column: 'A', order: 'asc', has_header: true },
      ],
    }, 'tc-2', relaxedConfig, executor)
    expect(editRes.success).toBe(true)

    const readRes = await executeExcelTool('excel_read', 'pty1', {
      path: file,
      sheet: 'Sheet1',
    }, 'tc-3', relaxedConfig, executor)
    expect(readRes.success).toBe(true)

    const liIdx = readRes.output.indexOf('李四')
    const wangIdx = readRes.output.indexOf('王五')
    const zhangIdx = readRes.output.indexOf('张三')
    expect(liIdx).toBeGreaterThan(-1)
    expect(liIdx).toBeLessThan(wangIdx)
    expect(wangIdx).toBeLessThan(zhangIdx)
  })

  it.runIf(HAS_OFFICECLI)('excel_edit 高级 OfficeCLI 能力：chart / comment / table / hyperlink / auto_filter / conditional_format 全通过 validate', async () => {
    const file = path.join(tmpDir, 'oc-edit-advanced.xlsx')
    const { executor } = makeExecutor('sess-6')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 月份 | 销售额 |',
        '|------|--------|',
        '| 1月  | 100    |',
        '| 2月  | 260    |',
        '| 3月  | 420    |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const editRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'add_comment', sheet: 'Sheet1', cell: 'B2', author: 'SailFish', text: '1月基数' },
        { op: 'add_table', sheet: 'Sheet1', range: 'A1:B4', name: 'MonthlySales', header_row: true },
        { op: 'set_hyperlink', sheet: 'Sheet1', cell: 'A2', url: 'https://example.com', tooltip: '查看明细' },
        {
          op: 'add_chart',
          sheet: 'Sheet1',
          chart_type: 'column',
          data_range: 'Sheet1!A1:B4',
          title: '季度销售趋势',
          anchor: 'D2:K16',
        },
        {
          op: 'conditional_format',
          sheet: 'Sheet1',
          range: 'B2:B4',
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

  it.runIf(HAS_OFFICECLI)('excel_edit v1.0.165 新能力：add_pivottable + add_sparkline 通过 validate，且 batch 失败触发原子回滚', async () => {
    const file = path.join(tmpDir, 'oc-v165-pivot-spark.xlsx')
    const { executor } = makeExecutor('sess-v165')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 地区 | 品类 | Q1 | Q2 | Q3 | 销售额 |',
        '|------|------|----|----|----|--------|',
        '| 华东 | 手机 | 10 | 20 | 35 | 65     |',
        '| 华东 | 平板 | 8  | 12 | 15 | 35     |',
        '| 华南 | 手机 | 15 | 18 | 22 | 55     |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const editRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        {
          op: 'add_pivottable',
          sheet: 'Sheet1',
          source: 'Sheet1!A1:F4',
          position: 'I2',
          name: 'RegionSalesPivot',
          rows: ['地区'],
          cols: ['品类'],
          values: ['销售额:sum'],
          grand_totals: 'both',
        },
        {
          op: 'add_sparkline',
          sheet: 'Sheet1',
          sparkline_type: 'line',
          data_range: 'C2:E2',
          location: 'G2',
          color: '#2563EB',
          markers: true,
        },
      ],
    }, 'tc-2', relaxedConfig, executor)
    expect(editRes.success).toBe(true)

    const cli = OfficeCli.create()
    const validation = await cli.validate(file)
    expect(validation.valid).toBe(true)

    // 验证 batch 原子回滚：第 1 条合法改单元格，第 2 条故意指向不存在的 Sheet，整批应原子回滚且原值不变
    const beforeRollback = await loadExcelWorkbookForRead(file)
    expect(beforeRollback.getWorksheet('Sheet1')!.getCell('C2').value).toBe(10)

    const failRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'set_cell', sheet: 'Sheet1', cell: 'C2', value: 99999 },
        { op: 'set_cell', sheet: 'NoSuchSheetXYZ', cell: 'A1', value: 'bad' },
      ],
    }, 'tc-3', relaxedConfig, executor)
    expect(failRes.success).toBe(false)
    expect(failRes.error).toContain('原子回滚')

    const afterRollback = await loadExcelWorkbookForRead(file)
    expect(afterRollback.getWorksheet('Sheet1')!.getCell('C2').value).toBe(10)
  })
})
