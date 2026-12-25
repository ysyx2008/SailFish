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
  compareExcelSortValues,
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

  it.runIf(HAS_OFFICECLI)('add_comment 与 add_table 分别及叠加写入后，excel_read / excel_inspect / excel_merge_template 均可正常回读', async () => {
    const { executor } = makeExecutor('sess-comment-table-read')

    const makeBaseFile = async (name: string) => {
      const f = path.join(tmpDir, name)
      const createRes = await executeExcelTool('excel_from_markdown', 'pty1', {
        path: f,
        markdown: [
          '## Sheet1',
          '| 标题 | 数值 |',
          '|------|------|',
          '| {{title}} | 100 |',
          '| 乙 | 200 |',
          '',
          '## Sheet2',
          '| 姓名 | 备注 |',
          '|------|------|',
          '| 张三 | 待核对 |',
        ].join('\n'),
      }, 'tc-create', relaxedConfig, executor)
      expect(createRes.success).toBe(true)
      return f
    }

    // 1. 仅 add_comment（含双 Sheet 批注场景）
    const commentOnly = await makeBaseFile('comment-only.xlsx')
    const cRes = await executeExcelTool('excel_edit', 'pty1', {
      path: commentOnly,
      operations: [
        { op: 'add_comment', sheet: 'Sheet1', cell: 'B2', author: 'SailFish', text: '测试批注一' },
        { op: 'add_comment', sheet: 'Sheet2', cell: 'B2', author: 'SailFish', text: '测试批注二' },
      ],
    }, 'tc-c', relaxedConfig, executor)
    expect(cRes.success).toBe(true)

    const rawBeforeRead = fs.readFileSync(commentOnly)
    const cWb = await loadExcelWorkbookForRead(commentOnly)
    expect(fs.readFileSync(commentOnly).equals(rawBeforeRead)).toBe(true)
    expect(cWb.getWorksheet('Sheet1')!.getCell('B2').note).toBeTruthy()
    expect(cWb.getWorksheet('Sheet2')!.getCell('B2').note).toBeTruthy()
    const cRead = await executeExcelTool('excel_read', 'pty1', { path: commentOnly, sheet: 'Sheet1' }, 'tc-cr', relaxedConfig, executor)
    expect(cRead.success).toBe(true)
    const cInspect = await executeExcelTool('excel_inspect', 'pty1', { path: commentOnly }, 'tc-ci', relaxedConfig, executor)
    expect(cInspect.success).toBe(true)
  }, 20000)

  it.runIf(HAS_OFFICECLI)('add_table 单独及与 add_comment 叠加写入后，excel_read / excel_inspect / excel_merge_template 均可正常回读', async () => {
    const { executor } = makeExecutor('sess-table-comment-read')

    const makeBaseFile = async (name: string) => {
      const f = path.join(tmpDir, name)
      const createRes = await executeExcelTool('excel_from_markdown', 'pty1', {
        path: f,
        markdown: [
          '## Sheet1',
          '| 标题 | 数值 |',
          '|------|------|',
          '| {{title}} | 100 |',
          '| 乙 | 200 |',
          '',
          '## Sheet2',
          '| 姓名 | 备注 |',
          '|------|------|',
          '| 张三 | 待核对 |',
        ].join('\n'),
      }, 'tc-create', relaxedConfig, executor)
      expect(createRes.success).toBe(true)
      return f
    }

    // 2. 仅 add_table
    const tableOnly = await makeBaseFile('table-only.xlsx')
    const tRes = await executeExcelTool('excel_edit', 'pty1', {
      path: tableOnly,
      operations: [
        { op: 'add_table', sheet: 'Sheet1', range: 'A1:B3', name: 'OnlyTable', header_row: true },
      ],
    }, 'tc-t', relaxedConfig, executor)
    expect(tRes.success).toBe(true)

    const tWb = await loadExcelWorkbookForRead(tableOnly)
    expect(Object.keys(tWb.getWorksheet('Sheet1')!.tables).length).toBe(1)
    const tRead = await executeExcelTool('excel_read', 'pty1', { path: tableOnly, sheet: 'Sheet1' }, 'tc-tr', relaxedConfig, executor)
    expect(tRead.success).toBe(true)
    const tInspect = await executeExcelTool('excel_inspect', 'pty1', { path: tableOnly }, 'tc-ti', relaxedConfig, executor)
    expect(tInspect.success).toBe(true)

    // 3. 批注 + 结构化表叠加，并验证 excel_merge_template 可加载此类模板
    const bothFile = await makeBaseFile('comment-and-table.xlsx')
    const bRes = await executeExcelTool('excel_edit', 'pty1', {
      path: bothFile,
      operations: [
        { op: 'add_comment', sheet: 'Sheet1', cell: 'B2', author: 'SailFish', text: '叠加批注' },
        { op: 'add_table', sheet: 'Sheet1', range: 'A1:B3', name: 'BothTable', header_row: true },
      ],
    }, 'tc-b', relaxedConfig, executor)
    expect(bRes.success).toBe(true)

    const bRead = await executeExcelTool('excel_read', 'pty1', { path: bothFile, sheet: 'Sheet1' }, 'tc-br', relaxedConfig, executor)
    expect(bRead.success).toBe(true)
    const bInspect = await executeExcelTool('excel_inspect', 'pty1', { path: bothFile }, 'tc-bi', relaxedConfig, executor)
    expect(bInspect.success).toBe(true)

    const mergedOut = path.join(tmpDir, 'merged-from-comment-table.xlsx')
    const mRes = await executeExcelTool('excel_merge_template', 'pty1', {
      template: bothFile,
      output: mergedOut,
      sheet: 'Sheet1',
      data: { title: '甲' },
    }, 'tc-m', relaxedConfig, executor)
    expect(mRes.success).toBe(true)
    const mWb = await loadExcelWorkbookForRead(mergedOut)
    expect(mWb.getWorksheet('Sheet1')!.getCell('A2').value).toBe('甲')
  }, 30000)

  it.runIf(HAS_OFFICECLI)('excel_edit 混合本地操作已落盘后子批失败时，报错明确区分当前子批回滚与前序已落盘', async () => {
    const file = path.join(tmpDir, 'partial-commit-rollback.xlsx')
    const { executor } = makeExecutor('sess-partial-commit')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 姓名 | 金额 |',
        '|------|------|',
        '| 张三 | 100 |',
        '| 李四 | 300 |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const failRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'sort', sheet: 'Sheet1', range: 'A1:B3', column: 'B', order: 'desc', has_header: true },
        { op: 'set_cell', sheet: 'NoSuchSheetXYZ', cell: 'A1', value: 'bad' },
      ],
    }, 'tc-2', relaxedConfig, executor)

    expect(failRes.success).toBe(false)
    expect(failRes.error).not.toContain('原文件未被修改')
    expect(failRes.error).not.toContain('整批已原子回滚')
    expect(failRes.error).toContain('当前子批已原子回滚')
    expect(failRes.error).toContain('前 1 项操作已写入磁盘')

    // 确认前序排序确实已落盘
    const afterWb = await loadExcelWorkbookForRead(file)
    expect(afterWb.getWorksheet('Sheet1')!.getCell('A2').value).toBe('李四')
  })

  it.runIf(HAS_OFFICECLI)('A1+A3: insert_rows / delete_rows / sort 均保留图表与迷你图，插删行联动 table / CF / DV 范围', async () => {
    const file = path.join(tmpDir, 'rich-preserve.xlsx')
    const { executor } = makeExecutor('sess-rich-preserve')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: [
        '| 姓名 | 分数 | 折半 |',
        '|------|------|------|',
        '| 张三 | 80   | 40   |',
        '| 李九 | 81   | 40.5 |',
        '| 阿三 | 72   | 36   |',
        '| 王五 | 90   | 45   |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const setupRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'set_cell', sheet: 'Sheet1', cell: 'C2', formula: 'B2*0.5' },
        { op: 'set_cell', sheet: 'Sheet1', cell: 'C3', formula: 'B3*0.5' },
        { op: 'set_cell', sheet: 'Sheet1', cell: 'C4', formula: 'B4*0.5' },
        { op: 'set_cell', sheet: 'Sheet1', cell: 'C5', formula: 'B5*0.5' },
        { op: 'add_table', sheet: 'Sheet1', range: 'A1:C5', name: 'ScoreTable', header_row: true },
        { op: 'conditional_format', sheet: 'Sheet1', range: 'B2:B5', rule_type: 'cellIs', operator: 'greaterThan', value: 85, fill: 'FFF2CC' },
        { op: 'data_validation', sheet: 'Sheet1', range: 'B2:B5', dv_type: 'whole', min: 0, max: 100 },
        { op: 'add_chart', sheet: 'Sheet1', chart_type: 'column', data_range: 'Sheet1!A1:B5', anchor: 'E1:K12' },
        { op: 'add_sparkline', sheet: 'Sheet1', sparkline_type: 'line', data_range: 'B2:C2', location: 'D2' },
      ],
    }, 'tc-2', relaxedConfig, executor)
    expect(setupRes.success).toBe(true)

    const inspectZip = async (p: string) => {
      const zip = await JSZip.loadAsync(fs.readFileSync(p))
      const names = Object.keys(zip.files)
      const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
      const tableXml = await zip.file('xl/tables/table1.xml')!.async('string')
      return {
        hasDrawing: names.some(n => /^xl\/drawings\/drawing\d+\.xml$/i.test(n)),
        hasChart: names.some(n => /^xl\/drawings\/charts\/chart\d+\.xml$/i.test(n)),
        hasSparkline: sheetXml.includes('sparklineGroups'),
        sheetXml,
        tableXml,
      }
    }

    // 1. insert_rows 在第 3 行前插入 1 行
    const insRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'insert_rows', sheet: 'Sheet1', at: 3, count: 1 }],
    }, 'tc-ins', relaxedConfig, executor)
    expect(insRes.success).toBe(true)
    const afterIns = await inspectZip(file)
    expect(afterIns.hasDrawing).toBe(true)
    expect(afterIns.hasChart).toBe(true)
    expect(afterIns.hasSparkline).toBe(true)
    expect(afterIns.tableXml).toContain('ref="A1:C6"')
    expect(afterIns.sheetXml).toContain('sqref="B2:B6"')

    // 2. delete_rows 删除刚才插入的空行（第 3 行）
    const delRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'delete_rows', sheet: 'Sheet1', from: 3, to: 3 }],
    }, 'tc-del', relaxedConfig, executor)
    expect(delRes.success).toBe(true)
    const afterDel = await inspectZip(file)
    expect(afterDel.hasDrawing).toBe(true)
    expect(afterDel.hasChart).toBe(true)
    expect(afterDel.hasSparkline).toBe(true)
    expect(afterDel.tableXml).toContain('ref="A1:C5"')
    expect(afterDel.sheetXml).toContain('sqref="B2:B5"')

    // 3. A2+A1: sort 按 A 列中文拼音升序，公式相对引用随行重映射且图表/迷你图不丢；范围外有公式时给予提醒
    const outsideRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'set_cell', sheet: 'Sheet1', cell: 'M2', formula: 'B2+1' }],
    }, 'tc-outside', relaxedConfig, executor)
    expect(outsideRes.success).toBe(true)

    const sortRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'sort', sheet: 'Sheet1', range: 'A1:C5', column: 'A', order: 'asc', has_header: true }],
    }, 'tc-sort', relaxedConfig, executor)
    expect(sortRes.success).toBe(true)
    expect(sortRes.output).toContain('重映射')
    expect(sortRes.output).toContain('排序范围 A1:C5 外存在')

    const afterSort = await inspectZip(file)
    expect(afterSort.hasDrawing).toBe(true)
    expect(afterSort.hasChart).toBe(true)
    expect(afterSort.hasSparkline).toBe(true)

    const wb = await loadExcelWorkbookForRead(file)
    const ws = wb.getWorksheet('Sheet1')!
    expect(ws.getCell('A2').value).toBe('阿三')
    expect((ws.getCell('C2').value as { formula?: string; result?: number }).formula).toBe('B2*0.5')
    expect((ws.getCell('C2').value as { formula?: string; result?: number }).result).toBe(36)
    expect(ws.getCell('A3').value).toBe('李九')
    expect((ws.getCell('C3').value as { formula?: string; result?: number }).formula).toBe('B3*0.5')
    expect((ws.getCell('C3').value as { formula?: string; result?: number }).result).toBe(40.5)

    const cli = OfficeCli.create()
    expect((await cli.validate(file)).valid).toBe(true)
  }, 30000)

  it.runIf(HAS_OFFICECLI)('B2+B3+B4+B5: formula 条件格式、中文内部超链接、透视表标准路径、boolean 写入', async () => {
    const file = path.join(tmpDir, 'b-fixes.xlsx')
    const { executor } = makeExecutor('sess-b-fixes')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      sheet_name: '数据',
      markdown: [
        '| 地区 | 销售额 |',
        '|------|--------|',
        '| 华东 | 1500   |',
        '| 华南 | 800    |',
      ].join('\n'),
    }, 'tc-1', relaxedConfig, executor)

    const res = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'add_sheet', name: '汇总' },
        { op: 'set_cell', sheet: '数据', cell: 'C2', value: false },
        { op: 'set_cells', sheet: '数据', cells: { C3: true } },
        { op: 'conditional_format', sheet: '数据', range: 'B2:B3', rule_type: 'formula', formula: '=$B2>1000', fill: 'FFF2CC' },
        { op: 'set_hyperlink', sheet: '汇总', cell: 'A1', url: '#数据!A1' },
        { op: 'add_pivottable', sheet: '汇总', source: '数据!A1:B3', position: 'B2', rows: ['地区'], values: ['销售额:sum'] },
      ],
    }, 'tc-2', relaxedConfig, executor)
    expect(res.success).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const names = Object.keys(zip.files)
    const sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    const sheet2Xml = await zip.file('xl/worksheets/sheet2.xml')!.async('string')
    const sheet2Rels = await zip.file('xl/worksheets/_rels/sheet2.xml.rels')!.async('string')
    const wbRels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    const contentTypes = await zip.file('[Content_Types].xml')!.async('string')

    // B5: boolean 落盘为 t="b"
    expect(sheet1Xml).toMatch(/r="C2"[^>]*t="b"/)
    expect(sheet1Xml).toMatch(/r="C3"[^>]*t="b"/)
    // B2: formula 条件格式生效且去掉前导等号（符合 OpenXML/Excel 规范）
    expect(sheet1Xml).toContain('type="expression"')
    expect(sheet1Xml).toMatch(/<(?:\w+:)?formula>\$B2&gt;1000<\/(?:\w+:)?formula>/)
    expect(sheet1Xml).not.toContain('=$B2&gt;1000')
    // B3: 中文内部超链接写成 location 属性而非 TargetMode="External"
    expect(sheet2Xml).toContain('location="数据!A1"')
    expect(sheet2Rels).not.toContain('TargetMode="External"')
    // B4: pivotCache 规范位于 xl/pivotCache/
    expect(names.some(n => n.startsWith('pivotCache/'))).toBe(false)
    expect(names.some(n => n.startsWith('xl/pivotCache/pivotCacheDefinition'))).toBe(true)
    expect(wbRels).toContain('/xl/pivotCache/')
    expect(contentTypes).toContain('/xl/pivotCache/')

    const cli = OfficeCli.create()
    expect((await cli.validate(file)).valid).toBe(true)
  }, 30000)

  it('B1: 行循环数据值中的 {{...}} 字面量不会被二次解析', async () => {
    const tpl = path.join(tmpDir, 'tpl-literal.xlsx')
    const out = path.join(tmpDir, 'out-literal.xlsx')
    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    ws.addRow(['标题', '{{title}}'])
    ws.addRow(['{{#each rows}}', '{{name}}', '{{amount}}', '{{/each}}'])
    await wb.xlsx.writeFile(tpl)

    const { executor } = makeExecutor('sess-b1')
    const res = await executeExcelTool('excel_merge_template', 'pty1', {
      template: tpl,
      output: out,
      sheet: 'Sheet1',
      data: {
        title: '包含{{month}}的标题',
        rows: [{ name: '含{{amount}}的项', amount: 100 }],
      },
    }, 'tc-b1', relaxedConfig, executor)
    expect(res.success).toBe(true)

    const outWb = await loadExcelWorkbookForRead(out)
    const outWs = outWb.getWorksheet('Sheet1')!
    expect(outWs.getCell('B1').value).toBe('包含{{month}}的标题')
    expect(outWs.getCell('B2').value).toBe('含{{amount}}的项')
    expect(outWs.getCell('C2').value).toBe(100)
  })

  it('B6+B7+B8+C3+C4+C5: 可读中文报错、空单元格为 null、无效 range 报错、截断指引与结构质量检测', async () => {
    const { executor } = makeExecutor('sess-bc')

    // B6: .xls / .csv / 0 字节 / 损坏文件
    const xlsFile = path.join(tmpDir, 'old.xls')
    const csvFile = path.join(tmpDir, 'raw.csv')
    const emptyFile = path.join(tmpDir, 'empty.xlsx')
    const badFile = path.join(tmpDir, 'bad.xlsx')
    fs.writeFileSync(xlsFile, 'not real xls')
    fs.writeFileSync(csvFile, 'a,b\n1,2')
    fs.writeFileSync(emptyFile, '')
    fs.writeFileSync(badFile, 'corrupt garbage bytes')

    const rXls = await executeExcelTool('excel_read', 'pty1', { path: xlsFile }, 'tc-xls', relaxedConfig, executor)
    expect(rXls.success).toBe(false)
    expect(rXls.error).toContain('.xls')
    expect(rXls.error).not.toContain('JSZip')
    expect(rXls.error).not.toContain('central directory')

    const rCsv = await executeExcelTool('excel_read', 'pty1', { path: csvFile }, 'tc-csv', relaxedConfig, executor)
    expect(rCsv.success).toBe(false)
    expect(rCsv.error).toContain('.csv')

    const rEmpty = await executeExcelTool('excel_read', 'pty1', { path: emptyFile }, 'tc-empty', relaxedConfig, executor)
    expect(rEmpty.success).toBe(false)
    expect(rEmpty.error).toContain('0 字节')

    const rBad = await executeExcelTool('excel_read', 'pty1', { path: badFile }, 'tc-bad', relaxedConfig, executor)
    expect(rBad.success).toBe(false)
    expect(rBad.error).toContain('损坏')

    // B8: markdown 空单元格落盘为 null
    const mdFile = path.join(tmpDir, 'blank-cell.xlsx')
    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: mdFile,
      markdown: '| A | B | C |\n|---|---|---|\n| 甲 | | 10 |\n| 乙 | x | 20 |',
    }, 'tc-md', relaxedConfig, executor)
    const mdWb = await loadExcelWorkbookForRead(mdFile)
    expect(mdWb.getWorksheet('Sheet1')!.getCell('B2').value).toBeNull()

    // C3: 无效 range 报错
    const badRange = await executeExcelTool('excel_read', 'pty1', {
      path: mdFile,
      sheet: 'Sheet1',
      range: '不是范围',
    }, 'tc-range', relaxedConfig, executor)
    expect(badRange.success).toBe(false)
    expect(badRange.error).toContain('无效的 range')

    // C4: 截断提示含 range / max_rows 指引
    const wideFile = path.join(tmpDir, 'wide.xlsx')
    const headers = Array.from({ length: 22 }, (_, i) => `C${i + 1}`)
    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: wideFile,
      markdown: `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n| ${headers.map(() => '1').join(' | ')} |`,
    }, 'tc-wide', relaxedConfig, executor)
    const wideRead = await executeExcelTool('excel_read', 'pty1', { path: wideFile, sheet: 'Sheet1' }, 'tc-wr', relaxedConfig, executor)
    expect(wideRead.success).toBe(true)
    expect(wideRead.output).toContain('range')
    expect(wideRead.output).toContain('max_rows')

    // C5: excel_inspect 检出列数不一致的行与数值列混入文本型数字
    const qFile = path.join(tmpDir, 'quality.xlsx')
    const ExcelJS = await import('exceljs')
    const qWb = new ExcelJS.Workbook()
    const qWs = qWb.addWorksheet('Sheet1')
    qWs.addRow(['品名', '金额', '备注'])
    qWs.addRow(['苹果', 100, 'ok'])
    qWs.addRow(['香蕉', '200'])
    qWs.addRow(['橘子', 300, 'ok', '多出列'])
    await qWb.xlsx.writeFile(qFile)
    const qRes = await executeExcelTool('excel_inspect', 'pty1', {
      path: qFile,
      checks: ['structure'],
    }, 'tc-q', relaxedConfig, executor)
    expect(qRes.success).toBe(true)
    expect(qRes.output).toContain('列数不一致')
    expect(qRes.output).toContain('文本型数字')

    // B7: 只读文件报错为中文且不暴露临时文件名
    if (HAS_OFFICECLI) {
      fs.chmodSync(mdFile, 0o444)
      try {
        const roRes = await executeExcelTool('excel_edit', 'pty1', {
          path: mdFile,
          operations: [{ op: 'set_cell', sheet: 'Sheet1', cell: 'A2', value: '改' }],
        }, 'tc-ro', relaxedConfig, executor)
        expect(roRes.success).toBe(false)
        expect(roRes.error).toContain('只读')
        expect(roRes.error).not.toContain('.batch-')
      } finally {
        fs.chmodSync(mdFile, 0o644)
      }
    }
  })

  it('第二轮回归：openpyxl 3.1 非规范批注路径(xl/comments/comment1.xml)可正常 read/inspect 且不改原文件', async () => {
    const file = path.join(tmpDir, 'openpyxl-comment.xlsx')
    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    ws.getCell('A1').value = '含批注单元格'
    ws.getCell('A1').note = 'openpyxl 风格批注正文'
    await wb.xlsx.writeFile(file)

    // 将标准 xl/comments1.xml 改写成 openpyxl 3.1 的 xl/comments/comment1.xml + /xl/comments/comment1.xml 绝对路径
    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const commentXml = await zip.file('xl/comments1.xml')!.async('nodebuffer')
    zip.remove('xl/comments1.xml')
    zip.file('xl/comments/comment1.xml', commentXml)

    const rels = await zip.file('xl/worksheets/_rels/sheet1.xml.rels')!.async('string')
    zip.file('xl/worksheets/_rels/sheet1.xml.rels', rels.replace('../comments1.xml', '/xl/comments/comment1.xml'))

    const ct = await zip.file('[Content_Types].xml')!.async('string')
    zip.file('[Content_Types].xml', ct.replace('/xl/comments1.xml', '/xl/comments/comment1.xml'))

    const openpyxlBuf = await zip.generateAsync({ type: 'nodebuffer' })
    fs.writeFileSync(file, openpyxlBuf)

    const { executor } = makeExecutor('sess-r2-comment')
    const overview = await executeExcelTool('excel_read', 'pty1', { path: file }, 'tc-ov', relaxedConfig, executor)
    expect(overview.success).toBe(true)
    expect(overview.output).toContain('Sheet1')

    const readSheet = await executeExcelTool('excel_read', 'pty1', { path: file, sheet: 'Sheet1' }, 'tc-rd', relaxedConfig, executor)
    expect(readSheet.success).toBe(true)
    expect(readSheet.output).toContain('含批注单元格')

    const inspectRes = await executeExcelTool('excel_inspect', 'pty1', { path: file }, 'tc-in', relaxedConfig, executor)
    expect(inspectRes.success).toBe(true)

    const loadedWb = await loadExcelWorkbookForRead(file)
    expect(loadedWb.getWorksheet('Sheet1')!.getCell('A1').note).toBe('openpyxl 风格批注正文')
    // 确认只读规范化不回写磁盘
    expect(fs.readFileSync(file).equals(openpyxlBuf)).toBe(true)
  })

  it('第二轮回归：混合列排序遵循 Excel 中文习惯（数值 → 数字开头文本 → 拉丁字母 → 汉字拼音 → 空值最后）', () => {
    const items: unknown[] = ['中', 'abc', 10, null, '2a', '张三', '李四', '', 2, 'B1']
    const asc = [...items].sort((a, b) => compareExcelSortValues(a, b, true))
    expect(asc).toEqual([2, 10, '2a', 'abc', 'B1', '李四', '张三', '中', null, ''])

    const desc = [...items].sort((a, b) => compareExcelSortValues(a, b, false))
    expect(desc.slice(0, 8)).toEqual(['中', '张三', '李四', 'B1', 'abc', '2a', 10, 2])
    expect(desc.slice(8)).toEqual([null, ''])
  })

  it.runIf(HAS_OFFICECLI)('第二轮回归：sort 拒绝涉及合并单元格的范围；bottomN 兼容为 bottom；insert/delete_rows 越界报错', async () => {
    const file = path.join(tmpDir, 'r2-edit.xlsx')
    const { executor } = makeExecutor('sess-r2-edit')

    await executeExcelTool('excel_from_markdown', 'pty1', {
      path: file,
      markdown: '| 名称 | 分数 |\n|------|------|\n| 张三 | 80   |\n| 李四 | 90   |',
    }, 'tc-1', relaxedConfig, executor)

    // 1. insert_rows 越界（at 远超末行、count 超 1000、count=0）均报错且原文件不变
    const insHugeAt = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'insert_rows', sheet: 'Sheet1', at: 1000000, count: 1 }],
    }, 'tc-ins-huge', relaxedConfig, executor)
    expect(insHugeAt.success).toBe(false)
    expect(insHugeAt.error).toContain('越界')

    const insHugeCnt = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'insert_rows', sheet: 'Sheet1', at: 2, count: 1001 }],
    }, 'tc-ins-cnt', relaxedConfig, executor)
    expect(insHugeCnt.success).toBe(false)
    expect(insHugeCnt.error).toContain('1000')

    const insZeroCnt = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'insert_rows', sheet: 'Sheet1', at: 2, count: 0 }],
    }, 'tc-ins-zero', relaxedConfig, executor)
    expect(insZeroCnt.success).toBe(false)

    // 2. delete_rows 越界（超出当前 3 行）报错
    const delOob = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'delete_rows', sheet: 'Sheet1', from: 100, to: 200 }],
    }, 'tc-del-oob', relaxedConfig, executor)
    expect(delOob.success).toBe(false)
    expect(delOob.error).toContain('越界')

    const delPartialOob = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'delete_rows', sheet: 'Sheet1', from: 2, to: 5 }],
    }, 'tc-del-poob', relaxedConfig, executor)
    expect(delPartialOob.success).toBe(false)
    expect(delPartialOob.error).toContain('越界')

    // 确认表仍为 3 行，未被膨胀或误删
    const wbAfterOob = await loadExcelWorkbookForRead(file)
    expect(wbAfterOob.getWorksheet('Sheet1')!.rowCount).toBe(3)

    // 3. 在末行之后 at = rowCount + 1 允许追加
    const insTail = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'insert_rows', sheet: 'Sheet1', at: 4, count: 1 }],
    }, 'tc-ins-tail', relaxedConfig, executor)
    expect(insTail.success).toBe(true)

    // 4. 条件格式传 bottomN 兼容映射为 bottom 并通过 validate
    const cfRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [
        { op: 'conditional_format', sheet: 'Sheet1', range: 'B2:B3', rule_type: 'bottomN', rank: 1, fill: 'FFC7CE' },
      ],
    }, 'tc-cf', relaxedConfig, executor)
    expect(cfRes.success).toBe(true)
    const cli = OfficeCli.create()
    expect((await cli.validate(file)).valid).toBe(true)

    // 5. 排序范围涉及合并单元格时直接拒绝
    const mergeRes = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'merge', sheet: 'Sheet1', range: 'A4:B4' }],
    }, 'tc-merge', relaxedConfig, executor)
    expect(mergeRes.success).toBe(true)

    const sortMerged = await executeExcelTool('excel_edit', 'pty1', {
      path: file,
      operations: [{ op: 'sort', sheet: 'Sheet1', range: 'A1:B4', column: 'A', order: 'asc', has_header: true }],
    }, 'tc-sort-merged', relaxedConfig, executor)
    expect(sortMerged.success).toBe(false)
    expect(sortMerged.error).toContain('合并单元格')
    expect(sortMerged.error).toContain('A4:B4')
  }, 30000)

  it('第二轮回归：隐藏 Sheet 标注 [hidden]、日期无引号 ISO、max_rows=0 明确报错', async () => {
    const file = path.join(tmpDir, 'r2-read.xlsx')
    const ExcelJS = await import('exceljs')
    const wb = new ExcelJS.Workbook()
    const ws1 = wb.addWorksheet('可见表')
    ws1.addRow(['日期', '值'])
    ws1.addRow([new Date('2025-01-01T00:00:00.000Z'), 42])
    const ws2 = wb.addWorksheet('隐藏表', { state: 'hidden' })
    ws2.addRow(['秘', '1'])
    const ws3 = wb.addWorksheet('深隐表', { state: 'veryHidden' })
    ws3.addRow(['深', '2'])
    await wb.xlsx.writeFile(file)

    const { executor } = makeExecutor('sess-r2-read')
    const ov = await executeExcelTool('excel_read', 'pty1', { path: file }, 'tc-ov', relaxedConfig, executor)
    expect(ov.success).toBe(true)
    expect(ov.output).toContain('**可见表**:')
    expect(ov.output).toContain('**隐藏表** [hidden]:')
    expect(ov.output).toContain('**深隐表** [veryHidden]:')

    const rd = await executeExcelTool('excel_read', 'pty1', { path: file, sheet: '可见表' }, 'tc-rd', relaxedConfig, executor)
    expect(rd.success).toBe(true)
    expect(rd.output).toContain('2025-01-01')
    expect(rd.output).not.toContain('T00:00:00.000Z')

    const mr0 = await executeExcelTool('excel_read', 'pty1', { path: file, sheet: '可见表', max_rows: 0 }, 'tc-mr0', relaxedConfig, executor)
    expect(mr0.success).toBe(false)
    expect(mr0.error).toContain('max_rows')

    const mrNeg = await executeExcelTool('excel_read', 'pty1', { path: file, sheet: '可见表', max_rows: -5 }, 'tc-mrneg', relaxedConfig, executor)
    expect(mrNeg.success).toBe(false)
  })
})
