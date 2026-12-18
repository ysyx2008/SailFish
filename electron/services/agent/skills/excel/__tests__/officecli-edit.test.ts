import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, AgentStep } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'
import { officeBackupPath } from '../../office-file-backup'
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

import { executeExcelTool } from '../executor'

const HAS_OFFICECLI = Boolean(OfficeCli.locate())

const relaxedConfig = {
  executionMode: 'relaxed',
} as unknown as AgentConfig

function makeExecutor(sessionId: string) {
  const steps: AgentStep[] = []
  const confirmed: string[] = []
  const executor = {
    getSessionId: () => sessionId,
    addStep: (step: Record<string, unknown>) => {
      const full = { ...step, id: `s-${steps.length}`, timestamp: Date.now() } as AgentStep
      steps.push(full)
      return full
    },
    updateStep: () => {},
    waitForConfirmation: async (_id: string, toolName: string) => {
      confirmed.push(toolName)
      return true
    },
    isAborted: () => false,
  } as unknown as ToolExecutorConfig
  return { executor, steps, confirmed }
}

function runCli(args: string[]) {
  const bin = OfficeCli.locate()!
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    env: { ...process.env, OFFICECLI_RESIDENT_FLUSH: 'each' },
  })
  if (res.status !== 0) {
    throw new Error(`officecli ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  }
  return res.stdout
}

describe.skipIf(!HAS_OFFICECLI)('Excel 保结构原位编辑与体检（OfficeCLI）', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-excel-edit-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('excel_edit 支持新增 Sheet、导入 CSV、写公式并留 .bak 备份，并自动检测公式错误', async () => {
    const xlsx = path.join(tmpDir, 'budget.xlsx')
    const csv = path.join(tmpDir, 'scores.csv')
    fs.writeFileSync(csv, '部门,预算\n研发,120\n产品,80\n', 'utf-8')
    runCli(['create', xlsx])
    const origBytes = fs.readFileSync(xlsx)

    const { executor, steps, confirmed } = makeExecutor('conv-excel-1')

    const editRes = await executeExcelTool(
      'excel_edit',
      'pty1',
      {
        path: xlsx,
        operations: [
          { op: 'add_sheet', name: '预算汇总' },
          { op: 'import_csv', sheet: '预算汇总', csv_path: csv },
          { op: 'set_cells', sheet: '预算汇总', cells: { A4: '合计', B4: { formula: 'SUM(B2:B3)' } } },
          { op: 'set_cell', sheet: '预算汇总', cell: 'C4', formula: '100/0' },
        ],
      },
      'tc-e',
      relaxedConfig,
      executor
    )

    expect(editRes.success).toBe(true)
    expect(confirmed).toEqual(['excel_edit'])
    expect(fs.existsSync(officeBackupPath(xlsx))).toBe(true)
    expect(fs.readFileSync(officeBackupPath(xlsx)).equals(origBytes)).toBe(true)
    // 写入后自动提示 #DIV/0! 严重公式错误
    expect(editRes.output).toContain('#DIV/0!')
    // 刷新了表格 Canvas 预览
    const editCanvas = steps.find(s => s.toolName === 'excel_edit' && s.type === 'tool_result')?.canvasData as { renderer?: string; content?: string } | undefined
    expect(editCanvas?.renderer).toBe('spreadsheet')
    expect(editCanvas?.content).toContain('研发')

    const inspectRes = await executeExcelTool('excel_inspect', 'pty1', { path: xlsx }, 'tc-i', relaxedConfig, executor)
    expect(inspectRes.success).toBe(true)
    expect(inspectRes.output).toContain('#DIV/0!')
    expect(inspectRes.output).toContain('预算汇总!C4')

    // 未知 op 应明确报错而非静默成功
    const badRes = await executeExcelTool(
      'excel_edit',
      'pty1',
      { path: xlsx, operations: [{ op: 'unknown_excel_op' }] },
      'tc-bad',
      relaxedConfig,
      executor
    )
    expect(badRes.success).toBe(false)
    expect(badRes.error).toContain('不支持')
  }, 20_000)
})
