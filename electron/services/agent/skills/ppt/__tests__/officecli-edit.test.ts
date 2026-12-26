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

vi.mock('../../../../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { executePptTool } from '../executor'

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

describe.skipIf(!HAS_OFFICECLI)('PPT 原位精确编辑与高保真预览（OfficeCLI）', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ppt-edit-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('ppt_read 读取并推送高保真预览，ppt_edit 克隆页/改字/写备注并自动留 .bak，ppt_inspect 返回缩略图联系表', async () => {
    const pptx = path.join(tmpDir, 'quarterly.pptx')
    runCli(['create', pptx])
    runCli(['add', pptx, '/', '--type', 'slide'])
    // 先放一个无文字的装饰色条，再放标题与待删除副标题，模拟真实 PPT 版式
    runCli(['add', pptx, '/slide[1]', '--type', 'shape', '--prop', 'fill=#C9A227', '--prop', 'x=0.5in', '--prop', 'y=0.5in', '--prop', 'width=1in', '--prop', 'height=0.1in'])
    runCli(['add', pptx, '/slide[1]', '--type', 'shape', '--prop', 'text=2026 Q3 汇报', '--prop', 'x=1in', '--prop', 'y=1in', '--prop', 'width=8in', '--prop', 'height=1.5in'])
    runCli(['add', pptx, '/slide[1]', '--type', 'shape', '--prop', 'text=待删除副标题', '--prop', 'x=1in', '--prop', 'y=2.6in', '--prop', 'width=8in', '--prop', 'height=0.8in'])
    const origBytes = fs.readFileSync(pptx)

    const { executor, steps, confirmed } = makeExecutor('conv-ppt-1')

    const readRes = await executePptTool('ppt_read', 'pty1', { path: pptx }, 'tc-r', relaxedConfig, executor)
    expect(readRes.success).toBe(true)
    expect(readRes.output).toContain('2026 Q3 汇报')
    expect(readRes.output).toContain('待删除副标题')
    // 必须输出精确的 /slide[1]/shape[@id=...] 路径，避免按顺序盲猜误删无文字装饰色条
    const subPathMatch = readRes.output.match(/(\/slide\[1\]\/shape\[@id=\d+\])[^\n]*待删除副标题/)
    expect(subPathMatch).toBeTruthy()
    const subPath = subPathMatch![1]
    const readCanvas = steps.find(s => s.toolName === 'ppt_read' && s.type === 'tool_result')?.canvasData as { content?: string; contentFromFile?: boolean } | undefined
    expect(readCanvas?.content).toMatch(/<!doctype html>/i)
    expect(readCanvas?.contentFromFile).toBe(true)

    const editRes = await executePptTool(
      'ppt_edit',
      'pty1',
      {
        path: pptx,
        operations: [
          { op: 'delete', path: subPath },
          { op: 'replace', target: '/slide[1]', find: 'Q3', replace: 'Q4' },
          { op: 'clone_slide', from: '/slide[1]' },
          { op: 'set_shape', path: '/slide[2]/shape[2]', text: '核心指标总览' },
          { op: 'set_notes', slide: 1, text: '开场先强调增长亮点' },
        ],
      },
      'tc-e',
      relaxedConfig,
      executor
    )
    expect(editRes.success).toBe(true)
    expect(confirmed).toEqual(['ppt_edit'])
    expect(fs.existsSync(officeBackupPath(pptx))).toBe(true)
    expect(fs.readFileSync(officeBackupPath(pptx)).equals(origBytes)).toBe(true)

    const verifyText = await OfficeCli.create().view(pptx, 'text')
    expect(verifyText).toContain('2026 Q4 汇报')
    expect(verifyText).not.toContain('待删除副标题')
    expect(verifyText).toContain('核心指标总览')

    const inspectRes = await executePptTool(
      'ppt_inspect',
      'pty1',
      { path: pptx, screenshot: true, grid: 2 },
      'tc-i',
      relaxedConfig,
      executor
    )
    expect(inspectRes.success).toBe(true)
    expect(inspectRes.images).toHaveLength(1)
    expect(inspectRes.images![0]).toMatch(/^data:image\/png;base64,/)

    // ppt_edit add_diagram：离线 native 模式嵌入 Mermaid 原生流程图并通过 OpenXML 校验
    const diagramRes = await executePptTool(
      'ppt_edit',
      'pty1',
      {
        path: pptx,
        operations: [
          {
            op: 'add_diagram',
            slide: 1,
            mermaid: 'flowchart LR\n  A[数据采集] --> B[指标计算]\n  B --> C[看板展示]',
            render: 'native',
            x: '2cm',
            y: '8cm',
            width: '20cm',
            height: '6cm',
          },
        ],
      },
      'tc-diagram',
      relaxedConfig,
      executor
    )
    expect(diagramRes.success).toBe(true)
    const diagValidation = await OfficeCli.create().validate(pptx)
    expect(diagValidation.valid).toBe(true)

    // 未知 op 应明确报错而非静默成功
    const badRes = await executePptTool(
      'ppt_edit',
      'pty1',
      { path: pptx, operations: [{ op: 'non_existent_op' }] },
      'tc-bad',
      relaxedConfig,
      executor
    )
    expect(badRes.success).toBe(false)
    expect(badRes.error).toContain('不支持')

    // ppt_read outline 模式无 placeholder 标题时回退取最大字号文本
    const outlineRes = await executePptTool(
      'ppt_read',
      'pty1',
      { path: pptx, mode: 'outline' },
      'tc-outline',
      relaxedConfig,
      executor
    )
    expect(outlineRes.success).toBe(true)
    expect(outlineRes.output).toContain('2026 Q4 汇报')
    expect(outlineRes.output).not.toContain('(untitled)')

    // ppt_create 拒绝已存在目录路径与不存在文件的 append 模式
    const dirRes = await executePptTool(
      'ppt_create',
      'pty1',
      { path: tmpDir, slides: [{ elements: [] }] },
      'tc-dir',
      relaxedConfig,
      executor
    )
    expect(dirRes.success).toBe(false)
    expect(dirRes.error).toContain('目录')

    const missingAppendRes = await executePptTool(
      'ppt_create',
      'pty1',
      { path: path.join(tmpDir, 'does-not-exist.pptx'), mode: 'append', slides: [{ elements: [] }] },
      'tc-append-miss',
      relaxedConfig,
      executor
    )
    expect(missingAppendRes.success).toBe(false)
    expect(missingAppendRes.error).toContain('不存在')

    // ppt_merge_template：v1.0.167 修复 #704，数据值含 {{name}} 不再误报为未替换占位符；真正缺失字段仍报错
    const tplPath = path.join(tmpDir, 'tpl.pptx')
    const outPath = path.join(tmpDir, 'merged.pptx')
    runCli(['create', tplPath])
    runCli(['add', tplPath, '/', '--type', 'slide'])
    runCli(['add', tplPath, '/slide[1]', '--type', 'shape', '--prop', 'text={{name}} / {{sub}}', '--prop', 'x=1cm', '--prop', 'y=1cm', '--prop', 'width=15cm', '--prop', 'height=3cm'])
    const mergeRes = await executePptTool(
      'ppt_merge_template',
      'pty1',
      { template: tplPath, output: outPath, data: { name: '张三', sub: '引用 {{name}}' } },
      'tc-merge',
      relaxedConfig,
      executor
    )
    expect(mergeRes.success).toBe(true)
    const mergedText = runCli(['view', outPath, 'text'])
    expect(mergedText).toContain('张三 / 引用 {{name}}')

    const missingFieldRes = await executePptTool(
      'ppt_merge_template',
      'pty1',
      { template: tplPath, output: path.join(tmpDir, 'merged-missing.pptx'), data: { name: '张三' } },
      'tc-merge-missing',
      relaxedConfig,
      executor
    )
    expect(missingFieldRes.success).toBe(false)
    expect(missingFieldRes.error).toContain('未替换的占位符')
    expect(missingFieldRes.error).toContain('sub')

    // ppt_read text 模式 max_lines 按行数截断，且提示为中文（无英文 --start/--end）
    const multiTextPptx = path.join(tmpDir, 'multi-text.pptx')
    runCli(['create', multiTextPptx])
    for (let i = 1; i <= 3; i++) {
      runCli(['add', multiTextPptx, '/', '--type', 'slide'])
      runCli(['add', multiTextPptx, `/slide[${i}]`, '--type', 'shape', '--prop', `text=第${i}页第一行\n第${i}页第二行`, '--prop', 'x=1cm', '--prop', 'y=1cm', '--prop', 'width=10cm', '--prop', 'height=3cm'])
    }
    const readTextRes = await executePptTool(
      'ppt_read',
      'pty1',
      { path: multiTextPptx, mode: 'text', max_lines: 3 },
      'tc-read-text',
      relaxedConfig,
      executor
    )
    expect(readTextRes.success).toBe(true)
    expect(readTextRes.output).toContain('已按 max_lines=3 截断')
    expect(readTextRes.output).not.toContain('--start/--end')
    const bodyLines = readTextRes.output.split('\n').filter(l => !l.startsWith('...（已按'))
    expect(bodyLines).toHaveLength(3)

    // append 模式传 theme 时给出忽略提示
    const appendThemeRes = await executePptTool(
      'ppt_create',
      'pty1',
      { path: multiTextPptx, mode: 'append', theme: { accent1: '#FF0000' }, slides: [{ elements: [] }] },
      'tc-append-theme',
      relaxedConfig,
      executor
    )
    expect(appendThemeRes.success).toBe(true)
    expect(appendThemeRes.output).toContain('theme 已被忽略')

    // records 为空数组时报错提示准确
    const emptyRecordsRes = await executePptTool(
      'ppt_merge_template',
      'pty1',
      { template: tplPath, output_pattern: path.join(tmpDir, 'out-{{name}}.pptx'), records: [] },
      'tc-empty-records',
      relaxedConfig,
      executor
    )
    expect(emptyRecordsRes.success).toBe(false)
    expect(emptyRecordsRes.error).toContain('records 不能为空')

    // merge 直接引用对象/数组时输出紧凑单行无 \uXXXX 的 JSON，同时保留点号访问 {{user.name}}
    const objTpl = path.join(tmpDir, 'obj-tpl.pptx')
    const objOut = path.join(tmpDir, 'obj-out.pptx')
    runCli(['create', objTpl])
    runCli(['add', objTpl, '/', '--type', 'slide'])
    runCli(['add', objTpl, '/slide[1]', '--type', 'shape', '--prop', 'text={{meta}} | {{tags}} | {{user.name}}', '--prop', 'x=1cm', '--prop', 'y=1cm', '--prop', 'width=25cm', '--prop', 'height=4cm'])
    const objMergeRes = await executePptTool(
      'ppt_merge_template',
      'pty1',
      {
        template: objTpl,
        output: objOut,
        data: { meta: { k: '中文' }, tags: ['债券', '上海'], user: { name: '张三' } },
      },
      'tc-obj-merge',
      relaxedConfig,
      executor
    )
    expect(objMergeRes.success).toBe(true)
    const objMergedText = await OfficeCli.create().view(objOut, 'text')
    expect(objMergedText).toContain('{"k":"中文"}')
    expect(objMergedText).toContain('["债券","上海"]')
    expect(objMergedText).toContain('张三')
    expect(objMergedText).not.toContain('\\u')
  }, 30_000)

  it.runIf(HAS_OFFICECLI)('ppt_create 与 ppt_edit 遇到未知 props 时透传去重告警且不与明细重复', async () => {
    const { executor } = makeExecutor('conv-ppt-warn')
    const outPath = path.join(tmpDir, 'unknown-prop.pptx')

    const createRes = await executePptTool(
      'ppt_create',
      'pty1',
      {
        path: outPath,
        mode: 'replace',
        slides: [
          {
            elements: [
              {
                type: 'shape',
                text: 'hello',
                x: '1cm',
                y: '1cm',
                width: '6cm',
                height: '2cm',
                props: { zzzBogusCreate: '1' },
              },
            ],
          },
        ],
      },
      'tc-create-warn',
      relaxedConfig,
      executor
    )
    expect(createRes.success).toBe(true)
    expect(createRes.output).toContain('警告（部分属性或选项未生效）：')
    expect(createRes.output).toContain('zzzBogusCreate')

    const editRes = await executePptTool(
      'ppt_edit',
      'pty1',
      {
        path: outPath,
        operations: [
          {
            op: 'add_element',
            slide: 1,
            element: {
              type: 'shape',
              text: 'added',
              x: '8cm',
              y: '1cm',
              width: '6cm',
              height: '2cm',
              props: { zzzBogusEdit: '1' },
            },
          },
        ],
      },
      'tc-edit-warn',
      relaxedConfig,
      executor
    )
    expect(editRes.success).toBe(true)
    expect(editRes.output).toContain('警告（部分属性或选项未生效）：')
    expect(editRes.output).toContain('zzzBogusEdit')
    expect(editRes.output.match(/zzzBogusEdit/g)).toHaveLength(1)
  }, 30_000)
})
