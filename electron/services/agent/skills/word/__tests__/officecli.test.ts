/**
 * Word 原位精确编辑（OfficeCLI 集成）端到端测试
 * 使用隔离临时目录和真实内置 officecli 二进制，验证格式保留、克隆插入、原生修订、批注与 .wps 兼容。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => path.join(os.tmpdir(), `sailfish-mock-${name}`),
    getAppPath: () => process.cwd(),
  },
}))
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  Header,
  Footer,
  HeadingLevel,
} from 'docx'
import { OfficeCli, renderWordPreviewHtml } from '../officecli'
import { executeWordTool } from '../executor'
import {
  officeBackupPath,
  resetOfficeBackupStateForTest,
  setOfficeBackupStateDirForTest,
} from '../../office-file-backup'
import type { AgentConfig } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'

const hasOfficeCli = Boolean(OfficeCli.locate())

async function createRichDocx(targetPath: string): Promise<void> {
  const doc = new Document({
    sections: [
      {
        headers: {
          default: new Header({
            children: [new Paragraph('机密文件 · 2026年版')],
          }),
        },
        footers: {
          default: new Footer({
            children: [new Paragraph('第 1 页')],
          }),
        },
        children: [
          new Paragraph({ text: '技术服务合同', heading: HeadingLevel.HEADING_1 }),
          new Paragraph({
            children: [
              new TextRun({ text: '注意：', bold: true, color: 'C00000' }),
              new TextRun({ text: '本合同总金额为 ' }),
              new TextRun({ text: '100 万元', bold: true, underline: {} }),
              new TextRun({ text: '，请于 2026 年 6 月 1 日前完成支付。' }),
            ],
          }),
          new Paragraph({ text: '第二条 交付物与验收标准' }),
          new Table({
            rows: [
              new TableRow({
                children: [
                  new TableCell({ children: [new Paragraph('阶段')] }),
                  new TableCell({ children: [new Paragraph('金额')] }),
                ],
              }),
              new TableRow({
                children: [
                  new TableCell({ children: [new Paragraph('一期')] }),
                  new TableCell({ children: [new Paragraph('60 万元')] }),
                ],
              }),
            ],
          }),
        ],
      },
    ],
  })
  const buf = await Packer.toBuffer(doc)
  fs.writeFileSync(targetPath, buf)
}

function makeExecutor(sessionId: string): {
  executor: ToolExecutorConfig
  steps: Array<{ type: string; toolName?: string; canvasData?: unknown }>
  confirmed: boolean[]
} {
  const steps: Array<{ type: string; toolName?: string; canvasData?: unknown }> = []
  const confirmed: boolean[] = []
  const executor: ToolExecutorConfig = {
    getSessionId: () => sessionId,
    addStep: (step: unknown) => {
      steps.push(step as { type: string; toolName?: string; canvasData?: unknown })
    },
    waitForConfirmation: async () => {
      confirmed.push(true)
      return true
    },
  } as unknown as ToolExecutorConfig
  return { executor, steps, confirmed }
}

const relaxedConfig = {
  executionMode: 'relaxed',
} as unknown as AgentConfig

describe.skipIf(!hasOfficeCli)('OfficeCLI Word 原位精确编辑', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-word-officecli-test-'))
    resetOfficeBackupStateForTest()
    setOfficeBackupStateDirForTest(null)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetOfficeBackupStateForTest()
  })

  it('段内混排局部替换后完整保留前后及被替换文本的原有格式', async () => {
    const file = path.join(tmpDir, 'contract.docx')
    await createRichDocx(file)

    const cli = OfficeCli.create()
    const summary = await cli.applyEditOperations(file, [
      {
        op: 'replace',
        target: '/body/p[2]',
        find: '100 万元',
        replace: '120 万元',
      },
    ])

    expect(summary.succeededOps).toBe(1)

    const runs = await cli.query(file, '/body/p[2]/r')
    expect(runs.length).toBe(4)
    // 第一段「注意：」加粗标红纹丝不动
    expect(runs[0].text).toBe('注意：')
    expect(runs[0].format?.bold).toBe(true)
    expect(runs[0].format?.color).toBe('#C00000')
    // 第三段「120 万元」被替换但加粗和下划线完整保留
    expect(runs[2].text).toBe('120 万元')
    expect(runs[2].format?.bold).toBe(true)
    expect(runs[2].format?.underline).toBe('single')

    const valid = await cli.validate(file)
    expect(valid.valid).toBe(true)
  })

  it('支持克隆样式插入段落、克隆表格行并填充单元格、修改单元格及添加批注', async () => {
    const file = path.join(tmpDir, 'table-and-insert.docx')
    await createRichDocx(file)

    const cli = OfficeCli.create()
    await cli.applyEditOperations(file, [
      {
        op: 'insert_paragraph',
        clone_from: '/body/p[3]',
        after: '/body/p[3]',
        text: '第三条 保密义务',
      },
      {
        op: 'insert_table_row',
        table: 1,
        after_row: 2,
        cells: ['二期', '60 万元'],
      },
      {
        op: 'set_cell',
        table: 1,
        row: 2,
        col: 2,
        text: '50 万元',
      },
      {
        op: 'add_comment',
        path: '/body/p[2]',
        text: '请核对付款节点',
        author: '法务审核',
      },
    ])

    const textView = await cli.view(file, 'text')
    expect(textView).toContain('第三条 保密义务')

    const cells = await cli.query(file, 'cell')
    const cellMap = new Map(cells.map(c => [c.path, c.text]))
    expect(cellMap.get('/body/tbl[1]/tr[2]/tc[2]')).toBe('50 万元')
    expect(cellMap.get('/body/tbl[1]/tr[3]/tc[1]')).toBe('二期')
    expect(cellMap.get('/body/tbl[1]/tr[3]/tc[2]')).toBe('60 万元')

    const comments = await cli.query(file, 'comment')
    expect(comments.length).toBe(1)
    expect(comments[0].text).toBe('请核对付款节点')
    expect(comments[0].format?.author).toBe('法务审核')

    const valid = await cli.validate(file)
    expect(valid.valid).toBe(true)
  })

  it('set_cell 与 insert_table_row 均支持传入表格路径字符串（如 /body/tbl[1]）与序号字符串', async () => {
    const file = path.join(tmpDir, 'table-path-string.docx')
    await createRichDocx(file)

    const cli = OfficeCli.create()
    await cli.applyEditOperations(file, [
      {
        op: 'set_cell',
        table: '/body/tbl[1]',
        row: 2,
        col: 2,
        text: '80 万元',
      },
      {
        op: 'set_cell',
        table: '1',
        row: 2,
        col: 1,
        text: '首期',
      },
      {
        op: 'insert_table_row',
        table: '/body/tbl[1]',
        after_row: '/body/tbl[1]/tr[2]',
        cells: ['尾期', '20 万元'],
      },
    ])

    const cells = await cli.query(file, 'cell')
    const cellMap = new Map(cells.map(c => [c.path, c.text]))
    expect(cellMap.get('/body/tbl[1]/tr[2]/tc[1]')).toBe('首期')
    expect(cellMap.get('/body/tbl[1]/tr[2]/tc[2]')).toBe('80 万元')
    expect(cellMap.get('/body/tbl[1]/tr[3]/tc[1]')).toBe('尾期')
    expect(cellMap.get('/body/tbl[1]/tr[3]/tc[2]')).toBe('20 万元')

    const valid = await cli.validate(file)
    expect(valid.valid).toBe(true)
  })

  it('支持原生修订模式写入 w:del / w:ins 并支持接受或拒绝修订', async () => {
    const file = path.join(tmpDir, 'revision.docx')
    await createRichDocx(file)

    const cli = OfficeCli.create()
    await cli.applyEditOperations(
      file,
      [
        {
          op: 'replace',
          target: '/body/p[2]',
          find: '2026 年 6 月 1 日',
          replace: '2026 年 7 月 1 日',
        },
      ],
      { trackChanges: true, author: '旗鱼' }
    )

    const revisions = await cli.query(file, 'revision')
    expect(revisions.length).toBe(2)
    const types = revisions.map(r => r.format?.['revision.type']).sort()
    expect(types).toEqual(['del', 'ins'])
    expect(revisions.every(r => r.format?.['revision.author'] === '旗鱼')).toBe(true)

    const validBefore = await cli.validate(file)
    expect(validBefore.valid).toBe(true)

    // 接受全部修订后修订列表清空且正文保留新日期
    await cli.applyEditOperations(file, [
      { op: 'review_revision', target: '/revision', action: 'accept' },
    ])
    const revisionsAfter = await cli.query(file, 'revision')
    expect(revisionsAfter.length).toBe(0)
    const textAfter = await cli.view(file, 'text')
    expect(textAfter).toContain('2026 年 7 月 1 日')
    expect(textAfter).not.toContain('2026 年 6 月 1 日')
  })

  it('透明支持新版 WPS 文字（.wps 后缀）的读取与原位编辑', async () => {
    const wpsFile = path.join(tmpDir, 'notice.wps')
    await createRichDocx(wpsFile)

    const cli = OfficeCli.create()
    const before = await cli.view(wpsFile, 'text')
    expect(before).toContain('技术服务合同')

    await cli.applyEditOperations(wpsFile, [
      { op: 'replace', find: '技术服务合同', replace: '软件开发合同' },
    ])

    const after = await cli.view(wpsFile, 'text')
    expect(after).toContain('软件开发合同')
    const valid = await cli.validate(wpsFile)
    expect(valid.valid).toBe(true)
  })

  it('通过 word_read 和 word_edit 工具链路执行：自动留 .bak 备份并推送预览', async () => {
    const file = path.join(tmpDir, 'tool-flow.docx')
    await createRichDocx(file)
    const originalBytes = fs.readFileSync(file)

    const { executor, steps, confirmed } = makeExecutor('conv-word-edit-1')

    const readRes = await executeWordTool('word_read', 'pty1', { path: file }, 'tc-read', relaxedConfig, executor)
    expect(readRes.success).toBe(true)
    expect(readRes.output).toContain('/body/p[')
    expect(readRes.output).toContain('### 表格内容')
    expect(readRes.output).toContain('机密文件 · 2026年版')

    const editRes = await executeWordTool(
      'word_edit',
      'pty1',
      {
        path: file,
        track_changes: true,
        operations: [
          { op: 'replace', target: '/body/p[2]', find: '100 万元', replace: '150 万元' },
        ],
      },
      'tc-edit',
      relaxedConfig,
      executor
    )

    expect(editRes.success).toBe(true)
    // 工作区外修改本场前已有文件触发确认
    expect(confirmed.length).toBe(1)
    // 自动在旁边留下动手前原件 .bak
    const bakPath = officeBackupPath(file)
    expect(fs.existsSync(bakPath)).toBe(true)
    expect(fs.readFileSync(bakPath).equals(originalBytes)).toBe(true)
    // 推送了最新高保真预览（非空、完整 HTML、包含修订后的文本与节点路径 + 改后定位高亮）
    const editResultStep = steps.find(s => s.type === 'tool_result' && s.toolName === 'word_edit')
    expect(editResultStep?.canvasData).toBeTruthy()
    const canvas = editResultStep?.canvasData as { content?: string; highlightPaths?: string[] } | undefined
    const previewHtml = canvas?.content ?? ''
    expect(previewHtml).toMatch(/^\s*<!doctype html>/i)
    expect(previewHtml).toContain('150 万元')
    expect(previewHtml).toContain('data-path=')
    expect(canvas?.highlightPaths).toContain('/body/p[2]')

    // 内置审阅模式：列出修订 → 单条/全部接受后刷新预览 HTML 且清除修订标记
    const cli = OfficeCli.create()
    const revs = await cli.listRevisions(file)
    expect(revs.length).toBeGreaterThanOrEqual(2)
    expect(revs.some(r => r.type === 'ins' && r.text.includes('150 万元'))).toBe(true)
    expect(revs.some(r => r.type === 'del' && r.text.includes('100 万元'))).toBe(true)
    const reviewRes = await cli.reviewRevisions(file, '/revision', 'accept')
    expect(reviewRes.revisions).toHaveLength(0)
    expect(reviewRes.previewHtml).toContain('150 万元')
    expect(reviewRes.previewHtml).not.toContain('track-del')

    // .wps 后缀文件也能直接渲染高保真 HTML 预览
    const wpsCopy = path.join(tmpDir, 'preview-copy.wps')
    fs.copyFileSync(file, wpsCopy)
    const wpsHtml = await renderWordPreviewHtml(wpsCopy)
    expect(wpsHtml).toMatch(/^\s*<!doctype html>/i)
    expect(wpsHtml).toContain('150 万元')

    // word_edit add_diagram：离线 native 模式嵌入 Mermaid 原生流程图并通过 OpenXML 校验
    const diagramRes = await executeWordTool(
      'word_edit',
      'pty1',
      {
        path: file,
        operations: [
          {
            op: 'add_diagram',
            mermaid: 'flowchart LR\n  A[需求对齐] --> B[开发实现]\n  B --> C[验收合入]',
            render: 'native',
            width: '14cm',
          },
        ],
      },
      'tc-diagram',
      relaxedConfig,
      executor
    )
    expect(diagramRes.success).toBe(true)
    const diagValidation = await cli.validate(file)
    expect(diagValidation.valid).toBe(true)
  }, 15_000)
})
