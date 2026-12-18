import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, AgentStep } from '../../agent/types'
import type { ToolExecutorConfig } from '../../agent/tool-executor'
import { OfficeCli } from '../officecli'
import { renderBatchOutputPath } from '../batch-merge'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}))

vi.mock('../../terminal-state.service', () => ({
  getTerminalStateService: () => ({ getCwd: () => os.tmpdir() }),
}))

vi.mock('../../knowledge', () => ({
  getKnowledgeService: () => null,
}))

vi.mock('../../../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { executeWordTool } from '../../agent/skills/word/executor'
import { executePptTool } from '../../agent/skills/ppt/executor'
import { executeExcelTool } from '../../agent/skills/excel/executor'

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

describe('renderBatchOutputPath', () => {
  it('清洗文件名非法字符、阻断 .. 路径穿越、支持嵌套与序号占位符，正确补扩展名并防止批内重名覆盖', () => {
    const used = new Set<string>()
    const p1 = renderBatchOutputPath('/tmp/out/{{user.name}}-{{@index1}}', { user: { name: '张/三:A' } }, 0, '.docx', p => p, used)
    const p2 = renderBatchOutputPath('/tmp/out/{{name}}.docx', { name: '李四' }, 1, '.docx', p => p, used)
    const p3 = renderBatchOutputPath('/tmp/out/{{name}}.docx', { name: '李四' }, 2, '.docx', p => p, used)
    const p4 = renderBatchOutputPath('/tmp/out/{{dir}}/report.docx', { dir: '..' }, 3, '.docx', p => p, used)
    const p5 = renderBatchOutputPath('/tmp/out/{{name}}', { name: '张三.李四' }, 4, '.docx', p => p, used)
    expect(p1).toBe('/tmp/out/张_三_A-1.docx')
    expect(p2).toBe('/tmp/out/李四.docx')
    expect(p3).toBe('/tmp/out/李四-2.docx')
    expect(p4).toBe('/tmp/out/4/report.docx')
    expect(p5).toBe('/tmp/out/张三.李四.docx')
  })
})

describe.skipIf(!HAS_OFFICECLI)('Word / PPT / Excel 三件套批量套模板（OfficeCLI）', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-batch-merge-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('word_merge_template 批量按名单生成多份通知并推送首份预览', async () => {
    const tpl = path.join(tmpDir, 'notice-tpl.docx')
    runCli(['create', tpl])
    runCli(['add', tpl, '/body', '--type', 'paragraph', '--prop', 'text=尊敬的{{name}}：请于{{date}}参加培训。'])

    const { executor, steps } = makeExecutor('conv-bm-w')
    const res = await executeWordTool(
      'word_merge_template',
      'pty1',
      {
        template: tpl,
        output_pattern: path.join(tmpDir, 'out', '通知-{{name}}.docx'),
        records: [
          { name: '张三', date: '5月1日' },
          { name: '李四', date: '5月2日' },
        ],
      },
      'tc-w',
      relaxedConfig,
      executor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('成功 2 / 2 份')
    const f1 = path.join(tmpDir, 'out', '通知-张三.docx')
    const f2 = path.join(tmpDir, 'out', '通知-李四.docx')
    expect(fs.existsSync(f1)).toBe(true)
    expect(fs.existsSync(f2)).toBe(true)
    expect(await OfficeCli.create().view(f1, 'text')).toContain('尊敬的张三：请于5月1日参加培训。')
    expect(await OfficeCli.create().view(f2, 'text')).toContain('尊敬的李四：请于5月2日参加培训。')
    const canvas = steps.find(s => s.type === 'tool_result')?.canvasData as { renderer?: string; content?: string } | undefined
    expect(canvas?.renderer).toBe('document')
    expect(canvas?.content).toContain('张三')
  }, 20_000)

  it('ppt_merge_template 支持批量按名单套模板出稿并推送预览', async () => {
    const tpl = path.join(tmpDir, 'cert-tpl.pptx')
    runCli(['create', tpl])
    runCli(['add', tpl, '/', '--type', 'slide'])
    runCli(['add', tpl, '/slide[1]', '--type', 'shape', '--prop', 'text=特聘{{name}}为{{role}}', '--prop', 'x=1in', '--prop', 'y=1in', '--prop', 'width=8in', '--prop', 'height=1.5in'])

    const { executor, steps } = makeExecutor('conv-bm-p')
    const res = await executePptTool(
      'ppt_merge_template',
      'pty1',
      {
        template: tpl,
        output_pattern: path.join(tmpDir, 'ppt-out', '聘书-{{name}}.pptx'),
        records: [
          { name: '王五', role: '技术顾问' },
          { name: '赵六', role: '架构师' },
        ],
      },
      'tc-p',
      relaxedConfig,
      executor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('成功 2 / 2 份')
    const f1 = path.join(tmpDir, 'ppt-out', '聘书-王五.pptx')
    const f2 = path.join(tmpDir, 'ppt-out', '聘书-赵六.pptx')
    expect(await OfficeCli.create().view(f1, 'text')).toContain('特聘王五为技术顾问')
    expect(await OfficeCli.create().view(f2, 'text')).toContain('特聘赵六为架构师')
    const canvas = steps.find(s => s.type === 'tool_result')?.canvasData as { renderer?: string; content?: string } | undefined
    expect(canvas?.renderer).toBe('html')
    expect(canvas?.content).toMatch(/<!doctype html>/i)
  }, 20_000)

  it('excel_merge_template 支持批量生成多份报价单并推送表格预览', async () => {
    const tpl = path.join(tmpDir, 'quote-tpl.xlsx')
    runCli(['create', tpl])
    runCli(['set', tpl, '/Sheet1/A1', '--prop', 'value=客户'])
    runCli(['set', tpl, '/Sheet1/B1', '--prop', 'value={{customer}}'])
    runCli(['set', tpl, '/Sheet1/A2', '--prop', 'value=金额'])
    runCli(['set', tpl, '/Sheet1/B2', '--prop', 'value={{amount}}'])

    const { executor, steps } = makeExecutor('conv-bm-x')
    const res = await executeExcelTool(
      'excel_merge_template',
      'pty1',
      {
        template: tpl,
        output_pattern: path.join(tmpDir, 'xls-out', '报价单-{{customer}}.xlsx'),
        records: [
          { customer: '甲公司', amount: '50000' },
          { customer: '乙公司', amount: '80000' },
        ],
      },
      'tc-x',
      relaxedConfig,
      executor
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('成功 2 / 2 份')
    const f1 = path.join(tmpDir, 'xls-out', '报价单-甲公司.xlsx')
    const f2 = path.join(tmpDir, 'xls-out', '报价单-乙公司.xlsx')
    expect(await OfficeCli.create().view(f1, 'text')).toContain('甲公司')
    expect(await OfficeCli.create().view(f2, 'text')).toContain('乙公司')
    const canvas = steps.find(s => s.type === 'tool_result')?.canvasData as { renderer?: string; content?: string } | undefined
    expect(canvas?.renderer).toBe('spreadsheet')
    expect(canvas?.content).toContain('甲公司')
  }, 20_000)
})
