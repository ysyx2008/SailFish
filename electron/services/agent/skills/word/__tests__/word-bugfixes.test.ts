import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
  },
}))

import { executeWordTool } from '../executor'
import { closeSession } from '../session'
import { markdownToDocx } from '../styles'
import { MSWORD_MAC_SCRIPT } from '../pdf-export-launch'
import { OfficeCli } from '../../../../office/officecli'
import type { AgentConfig, AgentStep } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'

const officeCliBin = OfficeCli.locate()
const hasOfficeCli = Boolean(officeCliBin)

const relaxedConfig: AgentConfig = {
  executionMode: 'relaxed',
  maxSteps: 10,
} as AgentConfig

function makeExecutor(): ToolExecutorConfig {
  const steps: AgentStep[] = []
  return {
    addStep: (step: AgentStep) => { steps.push(step) },
    updateStep: () => {},
    getSteps: () => steps,
    waitForConfirmation: async () => true,
  } as unknown as ToolExecutorConfig
}

describe('Word 技能自测缺陷回归测试', () => {
  let tmpDir: string
  const openedFiles: string[] = []

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-word-bugfixes-'))
  })

  afterEach(() => {
    for (const f of openedFiles.splice(0)) {
      closeSession(f, true)
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('1. word_track_changes 在 XML 会话模式下写入 settings.xml 并让 word_replace / word_modify_paragraph 产生修订标记', async () => {
    const file = path.join(tmpDir, 'track.docx')
    openedFiles.push(file)
    const exec = makeExecutor()

    const buf = await markdownToDocx('第一段包含 foo 和 foo 两处。\n\n第二段原始文本。\n\n第三段待删除。', 'simple')
    fs.writeFileSync(file, buf)

    const openRes = await executeWordTool('word_open', 'pty1', { path: file }, 'tc1', relaxedConfig, exec)
    expect(openRes.success).toBe(true)

    const trackRes = await executeWordTool('word_track_changes', 'pty1', { path: file, enabled: true, author: '张三' }, 'tc2', relaxedConfig, exec)
    expect(trackRes.success).toBe(true)

    const repRes = await executeWordTool('word_replace', 'pty1', { path: file, find: 'foo', replace: 'bar' }, 'tc3', relaxedConfig, exec)
    expect(repRes.success).toBe(true)

    const modRes = await executeWordTool('word_modify_paragraph', 'pty1', { path: file, index: 1, content: '第二段修订文本。' }, 'tc4', relaxedConfig, exec)
    expect(modRes.success).toBe(true)

    const delRes = await executeWordTool('word_delete_paragraph', 'pty1', { path: file, index: 2 }, 'tc4b', relaxedConfig, exec)
    expect(delRes.success).toBe(true)

    const saveRes = await executeWordTool('word_save', 'pty1', { path: file }, 'tc5', relaxedConfig, exec)
    expect(saveRes.success).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const settingsXml = await zip.file('word/settings.xml')!.async('string')
    const docXml = await zip.file('word/document.xml')!.async('string')

    expect(settingsXml).toContain('<w:trackRevisions/>')
    expect(docXml).toContain('<w:del ')
    expect(docXml).toContain('<w:ins ')
    expect(docXml).toContain('w:author="张三"')
    expect(docXml).toContain('<w:delText xml:space="preserve">foo</w:delText>')
    expect(docXml).toContain('<w:t xml:space="preserve">bar</w:t>')
    expect(docXml).toContain('第二段修订文本。')
    // word_delete_paragraph 应保留段落并写入原生删除修订标记
    expect(docXml).toMatch(/<w:pPr>[\s\S]*?<w:rPr>[\s\S]*?<w:del\b[^>]*w:author="张三"/)
    expect(docXml).toContain('<w:delText xml:space="preserve">第三段待删除。</w:delText>')

    if (hasOfficeCli) {
      const cli = new OfficeCli(officeCliBin!)
      const valid = await cli.validate(file)
      expect(valid).toMatchObject({ valid: true })
    }
  })

  it('1b. word_create 创建后启用修订（保存前后）再执行 word_replace / word_modify_paragraph / word_delete_paragraph 仍保留修订追踪', async () => {
    // 场景 A：save 之后再启用 word_track_changes
    const fileA = path.join(tmpDir, 'create-track-after-save.docx')
    openedFiles.push(fileA)
    const exec = makeExecutor()

    expect((await executeWordTool('word_create', 'pty1', { path: fileA }, 'ca1', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: fileA, type: 'paragraph', content: '甲段包含 alpha。' }, 'ca2', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: fileA, type: 'paragraph', content: '乙段原文。' }, 'ca3', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: fileA, type: 'paragraph', content: '丙段待删。' }, 'ca4', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileA }, 'ca5', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_track_changes', 'pty1', { path: fileA, enabled: true, author: '李四' }, 'ca6', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_replace', 'pty1', { path: fileA, find: 'alpha', replace: 'beta' }, 'ca7', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_modify_paragraph', 'pty1', { path: fileA, index: 1, content: '乙段新文。' }, 'ca8', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_delete_paragraph', 'pty1', { path: fileA, index: 2 }, 'ca9', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileA }, 'ca10', relaxedConfig, exec)).success).toBe(true)

    const zipA = await JSZip.loadAsync(fs.readFileSync(fileA))
    const settingsA = await zipA.file('word/settings.xml')!.async('string')
    const docA = await zipA.file('word/document.xml')!.async('string')
    expect(settingsA).toContain('<w:trackRevisions/>')
    expect(docA).toContain('<w:del ')
    expect(docA).toContain('<w:ins ')
    expect(docA).toContain('w:author="李四"')
    expect(docA).toContain('<w:delText xml:space="preserve">alpha</w:delText>')
    expect(docA).toContain('<w:t xml:space="preserve">beta</w:t>')
    expect(docA).toContain('乙段新文。')
    expect(docA).toContain('<w:delText xml:space="preserve">丙段待删。</w:delText>')

    if (hasOfficeCli) {
      const cli = new OfficeCli(officeCliBin!)
      expect(await cli.validate(fileA)).toMatchObject({ valid: true })
    }

    // 场景 B：save 之前就启用 word_track_changes
    const fileB = path.join(tmpDir, 'create-track-before-save.docx')
    openedFiles.push(fileB)
    expect((await executeWordTool('word_create', 'pty1', { path: fileB }, 'cb1', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: fileB, type: 'paragraph', content: '原文 old。' }, 'cb2', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_track_changes', 'pty1', { path: fileB, enabled: true, author: '王五' }, 'cb3', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileB }, 'cb4', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_replace', 'pty1', { path: fileB, find: 'old', replace: 'new' }, 'cb5', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileB }, 'cb6', relaxedConfig, exec)).success).toBe(true)

    const zipB = await JSZip.loadAsync(fs.readFileSync(fileB))
    const settingsB = await zipB.file('word/settings.xml')!.async('string')
    const docB = await zipB.file('word/document.xml')!.async('string')
    expect(settingsB).toContain('<w:trackRevisions/>')
    expect(docB).toContain('w:author="王五"')
    expect(docB).toContain('<w:delText xml:space="preserve">old</w:delText>')
    expect(docB).toContain('<w:t xml:space="preserve">new</w:t>')

    if (hasOfficeCli) {
      const cli = new OfficeCli(officeCliBin!)
      expect(await cli.validate(fileB)).toMatchObject({ valid: true })
    }
  })

  it('2. word_add(type="comment") 生成 word/comments.xml 与关系项，通过 OpenXML 校验', async () => {
    const file = path.join(tmpDir, 'comment.docx')
    openedFiles.push(file)
    const exec = makeExecutor()

    expect((await executeWordTool('word_create', 'pty1', { path: file }, 'tc1', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', {
      path: file,
      type: 'comment',
      content: '待审阅句子',
      comment_text: '请核实数据口径',
      comment_author: '审阅人A',
    }, 'tc2', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: file }, 'tc3', relaxedConfig, exec)).success).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const commentsFile = zip.file('word/comments.xml')
    expect(commentsFile).toBeTruthy()
    const commentsXml = await commentsFile!.async('string')
    expect(commentsXml).toContain('请核实数据口径')
    expect(commentsXml).toContain('审阅人A')

    const relsXml = await zip.file('word/_rels/document.xml.rels')!.async('string')
    expect(relsXml).toContain('comments.xml')

    if (hasOfficeCli) {
      const cli = new OfficeCli(officeCliBin!)
      const valid = await cli.validate(file)
      expect(valid).toMatchObject({ valid: true })
    }
  })

  it('3. word_set_page 支持 page_number_position="header" 与 page_number_format="roman"（创建模式与 XML 模式）', async () => {
    const exec = makeExecutor()

    // (a) 创建模式
    const fileCreate = path.join(tmpDir, 'page-create.docx')
    openedFiles.push(fileCreate)
    expect((await executeWordTool('word_create', 'pty1', { path: fileCreate }, 'tc1', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: fileCreate, type: 'paragraph', content: '正文' }, 'tc2', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_set_page', 'pty1', {
      path: fileCreate,
      header: '抬头',
      page_number: true,
      page_number_position: 'header',
      page_number_format: 'roman',
    }, 'tc3', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileCreate }, 'tc4', relaxedConfig, exec)).success).toBe(true)

    const zipCreate = await JSZip.loadAsync(fs.readFileSync(fileCreate))
    const hdrCreate = await zipCreate.file('word/header1.xml')!.async('string')
    const docCreate = await zipCreate.file('word/document.xml')!.async('string')
    expect(hdrCreate).toContain('PAGE')
    expect(zipCreate.file('word/footer1.xml')).toBeNull()
    expect(docCreate).toMatch(/<w:pgNumType[^>]*w:fmt="lowerRoman"/)

    // (b) XML 打开模式
    const fileXml = path.join(tmpDir, 'page-xml.docx')
    openedFiles.push(fileXml)
    fs.writeFileSync(fileXml, await markdownToDocx('已有文档正文', 'simple'))
    expect((await executeWordTool('word_open', 'pty1', { path: fileXml }, 'tc5', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_set_page', 'pty1', {
      path: fileXml,
      header: 'XML抬头',
      page_number: true,
      page_number_position: 'header',
      page_number_format: 'roman',
    }, 'tc6', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileXml }, 'tc7', relaxedConfig, exec)).success).toBe(true)

    const zipXml = await JSZip.loadAsync(fs.readFileSync(fileXml))
    const hdrXml = await zipXml.file('word/header1.xml')!.async('string')
    const docXml = await zipXml.file('word/document.xml')!.async('string')
    expect(hdrXml).toContain('PAGE')
    expect(zipXml.file('word/footer1.xml')).toBeNull()
    expect(docXml).toContain('<w:pgNumType w:fmt="lowerRoman"/>')

    // 切回 footer 后，旧的 header1.xml 应被清理，不留孤儿部件
    expect((await executeWordTool('word_set_page', 'pty1', {
      path: fileXml,
      footer: '切回页脚',
      page_number: true,
      page_number_position: 'footer',
      page_number_format: 'numeric',
    }, 'tc8', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: fileXml }, 'tc9', relaxedConfig, exec)).success).toBe(true)
    const zipXml2 = await JSZip.loadAsync(fs.readFileSync(fileXml))
    expect(zipXml2.file('word/header1.xml')).toBeNull()
    expect(await zipXml2.file('word/footer1.xml')!.async('string')).toContain('PAGE')
  })

  it('4. 代码块多行应拆分为 <w:br/>，避免渲染成单行', async () => {
    const buf = await markdownToDocx('```ts\nconst a = 1\nconst b = 2\n```', 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    expect(docXml).toContain('const a = 1')
    expect(docXml).toContain('const b = 2')
    expect(docXml).toContain('<w:br/>')
  })

  it('5. word_create_style 仅传 firstLineIndentChars（不传 firstLineIndent）也能覆盖默认 simple 样式并写入首行缩进', async () => {
    const styleName = `测试仅字符缩进_${Date.now()}`
    const exec = makeExecutor()
    const createRes = await executeWordTool('word_create_style', 'pty1', {
      name: styleName,
      config: {
        font: '宋体',
        fontSize: 12,
        firstLineIndentChars: 2,
      },
    }, 'tc-style-1', relaxedConfig, exec)
    expect(createRes.success).toBe(true)

    const outFile = path.join(tmpDir, 'indent-create.docx')
    try {
      const mdRes = await executeWordTool('word_from_markdown', 'pty1', {
        path: outFile,
        markdown: '这是一段测试正文。',
        style: styleName,
      }, 'tc-style-2', relaxedConfig, exec)
      expect(mdRes.success).toBe(true)

      const zip = await JSZip.loadAsync(fs.readFileSync(outFile))
      const docXml = await zip.file('word/document.xml')!.async('string')
      // 2 字符 * 12pt * 20 twips/pt = 480 twips
      expect(docXml).toContain('w:firstLine="480"')
    } finally {
      await executeWordTool('word_delete_style', 'pty1', { name: styleName }, 'tc-style-del', relaxedConfig, exec)
    }
  })

  it('6. macOS MS Word PDF 导出脚本包含冷启动 active document 就绪等待循环', () => {
    expect(MSWORD_MAC_SCRIPT).toContain('repeat 40 times')
    expect(MSWORD_MAC_SCRIPT).toContain('active document')
    expect(MSWORD_MAC_SCRIPT).toContain('delay 0.25')
  })

  it('7. markdownToDocx 与 word_create 保存后均补齐 DefaultParagraphFont，消除 basedOn 悬空警告', async () => {
    const mdFile = path.join(tmpDir, 'dpf-md.docx')
    fs.writeFileSync(mdFile, await markdownToDocx('# 标题\n\n正文段落。', 'simple'))

    const mdZip = await JSZip.loadAsync(fs.readFileSync(mdFile))
    const mdStyles = await mdZip.file('word/styles.xml')!.async('string')
    expect(mdStyles).toContain('w:styleId="DefaultParagraphFont"')

    const createFile = path.join(tmpDir, 'dpf-create.docx')
    openedFiles.push(createFile)
    const exec = makeExecutor()
    expect((await executeWordTool('word_create', 'pty1', { path: createFile }, 'dpf1', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_add', 'pty1', { path: createFile, type: 'paragraph', content: '新建段落。' }, 'dpf2', relaxedConfig, exec)).success).toBe(true)
    expect((await executeWordTool('word_save', 'pty1', { path: createFile }, 'dpf3', relaxedConfig, exec)).success).toBe(true)

    const createZip = await JSZip.loadAsync(fs.readFileSync(createFile))
    const createStyles = await createZip.file('word/styles.xml')!.async('string')
    expect(createStyles).toContain('w:styleId="DefaultParagraphFont"')

    if (hasOfficeCli) {
      const cli = new OfficeCli(officeCliBin!)
      for (const f of [mdFile, createFile]) {
        expect(await cli.validate(f)).toMatchObject({ valid: true })
        const issues = await cli.viewIssues(f)
        expect(issues.issues.filter(i => i.message.includes('DefaultParagraphFont'))).toHaveLength(0)
      }
    }
  })

  it('8. word_read 在创建模式（未保存）和 XML 会话模式下均支持 start/end/max_lines 分段', async () => {
    const exec = makeExecutor()
    const createFile = path.join(tmpDir, 'slice-create.docx')
    openedFiles.push(createFile)
    expect((await executeWordTool('word_create', 'pty1', { path: createFile }, 'sl1', relaxedConfig, exec)).success).toBe(true)
    for (let i = 1; i <= 5; i++) {
      expect((await executeWordTool('word_add', 'pty1', { path: createFile, type: 'paragraph', content: `第${i}段内容` }, `sl-add-${i}`, relaxedConfig, exec)).success).toBe(true)
    }

    const r1 = await executeWordTool('word_read', 'pty1', { path: createFile, mode: 'annotated', start: 2, end: 4 }, 'sl-r1', relaxedConfig, exec)
    expect(r1.success).toBe(true)
    expect(r1.output).toContain('第2段内容')
    expect(r1.output).toContain('第4段内容')
    expect(r1.output).not.toContain('第1段内容')
    expect(r1.output).not.toContain('第5段内容')
    expect(r1.output).toContain('共 5 段')

    const r2 = await executeWordTool('word_read', 'pty1', { path: createFile, start: 2, end: 5, max_lines: 2 }, 'sl-r2', relaxedConfig, exec)
    expect(r2.success).toBe(true)
    expect(r2.output).toContain('第2段内容')
    expect(r2.output).toContain('第3段内容')
    expect(r2.output).not.toContain('第4段内容')
    expect(r2.output).toContain('max_lines')

    // XML 会话模式
    const xmlFile = path.join(tmpDir, 'slice-xml.docx')
    openedFiles.push(xmlFile)
    fs.writeFileSync(xmlFile, await markdownToDocx('一\n\n二\n\n三\n\n四\n\n五', 'simple'))
    expect((await executeWordTool('word_open', 'pty1', { path: xmlFile }, 'sl-open', relaxedConfig, exec)).success).toBe(true)
    const rx = await executeWordTool('word_read', 'pty1', { path: xmlFile, start: 2, end: 3 }, 'sl-rx', relaxedConfig, exec)
    expect(rx.success).toBe(true)
    expect(rx.output).toContain('[1] 二')
    expect(rx.output).toContain('[2] 三')
    expect(rx.output).not.toContain('[0] 一')
    expect(rx.output).not.toContain('[3] 四')
    expect(rx.output).toContain('当前显示第 2-3 段')
  })
})
