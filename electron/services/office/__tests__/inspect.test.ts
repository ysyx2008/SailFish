import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OfficeCli, formatCriticalIssuesHint } from '../officecli'
import { inspectOfficeDocument, summarizeValidationMessage } from '../inspect'

const HAS_OFFICECLI = Boolean(OfficeCli.locate())

describe.skipIf(!HAS_OFFICECLI)('Office 自动排版体检与看图自检', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-inspect-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function runCli(args: string[]) {
    const bin = OfficeCli.locate()!
    const res = spawnSync(bin, args, {
      encoding: 'utf8',
      env: { ...process.env, OFFICECLI_NO_AUTO_RESIDENT: '1' },
    })
    if (res.status !== 0) {
      throw new Error(`officecli ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
    }
    return res.stdout
  }

  it('检出 Excel 公式错误并在自动提示中上报严重错误', async () => {
    const xlsx = path.join(tmpDir, 'bad-formula.xlsx')
    runCli(['create', xlsx])
    runCli(['set', xlsx, '/Sheet1/A1', '--prop', 'value=除零测试'])
    runCli(['set', xlsx, '/Sheet1/B1', '--prop', 'formula==100/0'])

    const report = await inspectOfficeDocument(xlsx)
    expect(report.success).toBe(true)
    expect(report.valid).toBe(true)
    expect(report.criticalCount).toBeGreaterThanOrEqual(1)
    expect(report.output).toContain('#DIV/0!')
    expect(report.output).toContain('Sheet1!B1')

    const hint = await formatCriticalIssuesHint(xlsx)
    expect(hint).toContain('#DIV/0!')
  }, 15_000)

  it('对 PPTX 执行体检并生成缩略图联系表（base64 PNG）', async () => {
    const pptx = path.join(tmpDir, 'deck.pptx')
    runCli(['create', pptx])
    runCli(['add', pptx, '/', '--type', 'slide'])
    runCli(['add', pptx, '/slide[1]', '--type', 'shape', '--prop', 'text=年度复盘', '--prop', 'x=1in', '--prop', 'y=1in', '--prop', 'width=8in', '--prop', 'height=1.5in'])
    runCli(['add', pptx, '/', '--type', 'slide', '--from', '/slide[1]'])

    const report = await inspectOfficeDocument(pptx, { screenshot: true, grid: 2 })
    expect(report.success).toBe(true)
    expect(report.valid).toBe(true)
    expect(report.images).toHaveLength(1)
    expect(report.images![0]).toMatch(/^data:image\/png;base64,/)
    expect(report.output).toContain('2 列缩略图联系表')
  }, 20_000)

  it('对 Word 执行静态体检并校验 OpenXML 结构', async () => {
    const docx = path.join(tmpDir, 'doc.docx')
    runCli(['create', docx])
    runCli(['add', docx, '/body', '--type', 'paragraph', '--prop', 'text=这是一段正文内容用于体检。'])

    const report = await inspectOfficeDocument(docx)
    expect(report.success).toBe(true)
    expect(report.valid).toBe(true)
    expect(report.output).toContain('OpenXML 结构校验：通过')
  }, 15_000)

  it('limit=1 且指定 type=structure 时不吞掉结构错误', async () => {
    const pptx = path.join(tmpDir, 'broken.pptx')
    const dotPng = path.join(tmpDir, 'dot.png')
    fs.writeFileSync(
      dotPng,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
    )
    runCli(['create', pptx])
    runCli(['add', pptx, '/', '--type', 'slide'])
    runCli(['add', pptx, '/slide[1]', '--type', 'picture', '--prop', `src=${dotPng}`, '--prop', 'x=1cm', '--prop', 'y=1cm', '--prop', 'width=2cm', '--prop', 'height=2cm'])
    const JSZip = (await import('jszip')).default
    const zip = await JSZip.loadAsync(fs.readFileSync(pptx))
    Object.keys(zip.files)
      .filter(n => n.startsWith('ppt/media/'))
      .forEach(n => zip.remove(n))
    fs.writeFileSync(pptx, await zip.generateAsync({ type: 'nodebuffer' }))

    const report = await inspectOfficeDocument(pptx, { type: 'structure', limit: 1 })
    expect(report.success).toBe(true)
    expect(report.issueCount).toBeGreaterThanOrEqual(1)
    expect(report.criticalCount).toBeGreaterThanOrEqual(1)
  }, 15_000)

  it('summarizeValidationMessage 解析 OfficeCLI 嵌套 data.errors JSON 为可读摘要', () => {
    const raw = JSON.stringify({
      success: false,
      data: {
        count: 2,
        errors: [
          { part: '/ppt/slides/slide1.xml', description: 'Missing relationship target' },
          { path: '/ppt/slides/slide2.xml', message: 'Invalid attribute value' },
        ],
      },
    })
    const summary = summarizeValidationMessage(raw)
    expect(summary).toBe('共 2 处错误：/ppt/slides/slide1.xml: Missing relationship target；/ppt/slides/slide2.xml: Invalid attribute value')
  })
})
