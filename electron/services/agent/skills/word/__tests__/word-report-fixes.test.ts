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

import { executeWordTool, resolvePdfEngineOrder } from '../executor'
import { closeSession } from '../session'
import { markdownToDocx, PRESET_STYLES } from '../styles'
import { extractStyleFromTemplate } from '../style-extract'
import { MSWORD_MAC_SCRIPT } from '../pdf-export-launch'
import { OfficeCli } from '../../../../office/officecli'
import type { AgentConfig, AgentStep } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'

const hasOfficeCli = Boolean(OfficeCli.locate())

// 1x1 透明 PNG
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII='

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

describe('Word 能力测试报告 16 项本仓修复回归', () => {
  let tmpDir: string
  const openedFiles: string[] = []

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-word-report-'))
  })

  afterEach(() => {
    for (const f of openedFiles.splice(0)) {
      closeSession(f, true)
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('#1 word_export_pdf 引擎顺序与 macOS 脚本容错', () => {
    expect(resolvePdfEngineOrder(['libreoffice', 'msword'], 'auto', 'darwin')).toEqual(['libreoffice', 'msword'])
    expect(resolvePdfEngineOrder(['libreoffice', 'msword'], 'auto', 'win32')).toEqual(['msword', 'libreoffice'])
    expect(resolvePdfEngineOrder(['libreoffice', 'msword'], 'word', 'darwin')).toEqual(['msword'])
    expect(resolvePdfEngineOrder(['libreoffice', 'msword'], 'libreoffice', 'win32')).toEqual(['libreoffice'])
    expect(resolvePdfEngineOrder(['msword'], 'libreoffice', 'darwin')).toEqual([])
    expect(resolvePdfEngineOrder(['libreoffice'], 'word', 'darwin')).toEqual([])
    expect(MSWORD_MAC_SCRIPT).toContain('repeat 40 times')
    expect(MSWORD_MAC_SCRIPT).toContain('active document')
    expect(MSWORD_MAC_SCRIPT).toContain('delay 0.25')
    expect(MSWORD_MAC_SCRIPT).toMatch(/try\s+close theDoc saving no\s+end try/)
  })

  it('#3 word_read start/end 默认省略大表格明细，支持 table_limit 控制', async () => {
    if (!hasOfficeCli) return
    const rows = Array.from({ length: 12 }, (_, i) => `| R${i + 1} | 内容${i + 1} |`).join('\n')
    const md = `第一段\n\n第二段\n\n第三段\n\n| 编号 | 名称 |\n| --- | --- |\n${rows}`
    const file = path.join(tmpDir, 'table-limit.docx')
    fs.writeFileSync(file, await markdownToDocx(md, 'simple'))

    const exec = makeExecutor()
    const sliced = await executeWordTool('word_read', 'pty1', { path: file, start: 1, end: 2 }, 'tl1', relaxedConfig, exec)
    expect(sliced.success).toBe(true)
    expect(sliced.output).toContain('文档含 1 张表格')
    expect(sliced.output).not.toContain('R12')

    const limited = await executeWordTool('word_read', 'pty1', { path: file, start: 1, end: 2, table_limit: 3 }, 'tl2', relaxedConfig, exec)
    expect(limited.success).toBe(true)
    expect(limited.output).toContain('### 表格内容')
    expect(limited.output).toContain('R2')
    expect(limited.output).not.toContain('R12')
    expect(limited.output).toContain('table_limit=3')

    const zero = await executeWordTool('word_read', 'pty1', { path: file, table_limit: 0 }, 'tl3', relaxedConfig, exec)
    expect(zero.success).toBe(true)
    expect(zero.output).not.toContain('### 表格内容')
    expect(zero.output).toContain('已按 `table_limit=0` 省略表格明细')
  }, 20_000)

  it('#1b word_export_pdf 传入非法 engine 时直接报错而非静默回退 auto', async () => {
    const file = path.join(tmpDir, 'bad-engine.docx')
    fs.writeFileSync(file, await markdownToDocx('测试', 'simple'))
    const exec = makeExecutor()

    const res = await executeWordTool('word_export_pdf', 'pty1', { path: file, engine: 'invalid' }, 'be1', relaxedConfig, exec)
    expect(res.success).toBe(false)
    expect(res.error).toContain('invalid')
    expect(res.error).toContain('auto')
  })

  it('#4 标题书签与内部链接锚点使用一致的 slug 规则', async () => {
    const md = `## 1.1 背景与目标\n\n参见[背景](#1-1-背景与目标)。`
    const buf = await markdownToDocx(md, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    expect(docXml).toContain('w:name="a-1-1-背景与目标"')
    expect(docXml).toContain('w:anchor="a-1-1-背景与目标"')
  })

  it('#5 from_template 在 Normal 为空壳时合并 docDefaults（含 rPr 与 pPr）', async () => {
    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:eastAsia="仿宋"/>
        <w:sz w:val="32"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:jc w:val="both"/>
        <w:spacing w:line="570" w:lineRule="exact"/>
        <w:ind w:firstLineChars="200"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
</w:styles>`
    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>测试</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`

    const file = path.join(tmpDir, 'docdefaults.docx')
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    zip.file('word/styles.xml', stylesXml)
    zip.file('word/document.xml', docXml)
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))

    const extracted = await extractStyleFromTemplate(file)
    expect(extracted.config.font).toBe('仿宋')
    expect(extracted.config.fontAscii).toBe('Times New Roman')
    expect(extracted.config.fontSize).toBe(16)
    expect(extracted.config.lineSpacingFixed).toBe(28.5)
    expect(extracted.config.firstLineIndent).toBe(true)
    expect(extracted.config.firstLineIndentChars).toBe(2)
    expect(extracted.config.textAlign).toBe('justify')
  })

  it('#6 内嵌 HTML 表格转为 Word 表格而不是静默丢弃', async () => {
    const md = `前文\n\n<table><tr><th>姓名</th><th>得分</th></tr><tr><td>张三</td><td>98</td></tr></table>\n\n后文`
    const buf = await markdownToDocx(md, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    expect(docXml).toContain('<w:tbl>')
    expect(docXml).toContain('姓名')
    expect(docXml).toContain('张三')
    expect(docXml).toContain('98')
  })

  it('#9 旧版二进制 .wps 在 word_read / word_edit 返回友好提示', async () => {
    const file = path.join(tmpDir, 'legacy.wps')
    fs.writeFileSync(file, Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0x00, 0x00]))
    const exec = makeExecutor()

    const readRes = await executeWordTool('word_read', 'pty1', { path: file }, 'lw1', relaxedConfig, exec)
    expect(readRes.success).toBe(false)
    expect(readRes.error).toMatch(/另存为 Word/)
    expect(readRes.error).not.toContain('central directory')

    const editRes = await executeWordTool('word_edit', 'pty1', {
      path: file,
      operations: [{ op: 'replace', find: 'a', replace: 'b' }],
    }, 'lw2', relaxedConfig, exec)
    expect(editRes.success).toBe(false)
    expect(editRes.error).toMatch(/另存为 Word/)
  })

  it('#10 word_add type=paragraph 传入 footnote_text / bookmark_name 时给出警告', async () => {
    const file = path.join(tmpDir, 'warn-add.docx')
    openedFiles.push(file)
    const exec = makeExecutor()
    await executeWordTool('word_create', 'pty1', { path: file }, 'wa1', relaxedConfig, exec)

    const res = await executeWordTool('word_add', 'pty1', {
      path: file,
      type: 'paragraph',
      content: '正文',
      footnote_text: '不会生效的脚注',
      bookmark_name: 'bm1',
    }, 'wa2', relaxedConfig, exec)
    expect(res.success).toBe(true)
    expect(res.output).toContain('footnote_text')
    expect(res.output).toContain('bookmark_name')
    expect(res.output).toContain('type="footnote"')
    expect(res.output).toContain('type="bookmark"')
  })

  it('#11 <p> 与 <p align="right"> 之间不产生无内容空段落', async () => {
    const md = `<p>主送机关：</p>\n\n正文内容。\n\n<p align="right">落款单位</p>`
    const buf = await markdownToDocx(md, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    const paras = docXml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g) || []
    const emptyParas = paras.filter(p => !/<w:t[\s>]/.test(p))
    expect(emptyParas).toHaveLength(0)
    expect(docXml).toMatch(/<w:spacing[^>]*w:before="240"/)
  })

  it('#13 simple 样式明确指定中文字体 eastAsia 与西文字体 ascii', () => {
    expect(PRESET_STYLES.simple.config.font).toBe('微软雅黑')
    expect(PRESET_STYLES.simple.config.fontAscii).toBe('Arial')
  })

  it('#14 图片仅指定宽度 |280 时生效，且 #15 支持 %20 编码路径', async () => {
    const spaceDir = path.join(tmpDir, 'Application Support')
    fs.mkdirSync(spaceDir, { recursive: true })
    const imgPath = path.join(spaceDir, 'chart.png')
    fs.writeFileSync(imgPath, Buffer.from(PNG_1X1_BASE64, 'base64'))
    const encodedPath = imgPath.replace(/ /g, '%20')

    const buf = await markdownToDocx(`![图|280](<${encodedPath}>)`, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    // 280px * 9525 = 2667000 EMU（1x1 PNG 保持比例 280x280）
    expect(docXml).toContain('<w:drawing>')
    expect(docXml).toMatch(/cx="2667000"/)
    expect(docXml).toMatch(/cy="2667000"/)
  })

  it('#16 任务列表保留复选框符号', async () => {
    const buf = await markdownToDocx(`- [ ] 待办事项\n- [x] 已完成事项`, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    expect(docXml).toContain('☐')
    expect(docXml).toContain('☑')
  })

  it('#17 core.xml 写入 SailFish creator 与 front matter title', async () => {
    const md = `---\ntitle: 年度工作总结\n---\n\n正文段落。`
    const buf = await markdownToDocx(md, 'simple')
    const zip = await JSZip.loadAsync(buf)
    const coreXml = await zip.file('docProps/core.xml')!.async('string')
    expect(coreXml).toContain('<dc:creator>SailFish</dc:creator>')
    expect(coreXml).not.toContain('Un-named')
    expect(coreXml).toContain('<dc:title>年度工作总结</dc:title>')
  })

  it('#19 新版 .wps 读取时 File: 行保留原始 .wps 文件名', async () => {
    if (!hasOfficeCli) return
    const wpsFile = path.join(tmpDir, 'report-new.wps')
    fs.writeFileSync(wpsFile, await markdownToDocx('新版 WPS 正文', 'simple'))

    const exec = makeExecutor()
    const res = await executeWordTool('word_read', 'pty1', { path: wpsFile }, 'wps1', relaxedConfig, exec)
    expect(res.success).toBe(true)
    expect(res.output).toContain('File: report-new.wps')
    expect(res.output).not.toContain('File: report-new.docx')
  })

  it('#20 word_set_page 页眉页脚显式设置小五号（9pt / sz=18）', async () => {
    const exec = makeExecutor()

    // 创建模式
    const f1 = path.join(tmpDir, 'hf-create.docx')
    openedFiles.push(f1)
    await executeWordTool('word_create', 'pty1', { path: f1 }, 'hf1', relaxedConfig, exec)
    await executeWordTool('word_add', 'pty1', { path: f1, type: 'paragraph', content: '正文' }, 'hf2', relaxedConfig, exec)
    await executeWordTool('word_set_page', 'pty1', { path: f1, header: '页眉文字', footer: '页脚文字', page_number: true }, 'hf3', relaxedConfig, exec)
    await executeWordTool('word_save', 'pty1', { path: f1 }, 'hf4', relaxedConfig, exec)
    const z1 = await JSZip.loadAsync(fs.readFileSync(f1))
    expect(await z1.file('word/header1.xml')!.async('string')).toContain('w:sz w:val="18"')
    expect(await z1.file('word/footer1.xml')!.async('string')).toContain('w:sz w:val="18"')

    // XML 模式
    const f2 = path.join(tmpDir, 'hf-xml.docx')
    openedFiles.push(f2)
    fs.writeFileSync(f2, await markdownToDocx('正文', 'simple'))
    await executeWordTool('word_open', 'pty1', { path: f2 }, 'hf5', relaxedConfig, exec)
    await executeWordTool('word_set_page', 'pty1', { path: f2, header: 'XML页眉', footer: 'XML页脚', page_number: true }, 'hf6', relaxedConfig, exec)
    await executeWordTool('word_save', 'pty1', { path: f2 }, 'hf7', relaxedConfig, exec)
    const z2 = await JSZip.loadAsync(fs.readFileSync(f2))
    expect(await z2.file('word/header1.xml')!.async('string')).toContain('w:sz w:val="18"')
    expect(await z2.file('word/footer1.xml')!.async('string')).toContain('w:sz w:val="18"')
  })

  it('#21 word_modify_paragraph 返回同时写明 0-based 索引与 1-based 段号', async () => {
    const file = path.join(tmpDir, 'mod-msg.docx')
    openedFiles.push(file)
    fs.writeFileSync(file, await markdownToDocx('第一段\n\n第二段', 'simple'))
    const exec = makeExecutor()
    await executeWordTool('word_open', 'pty1', { path: file }, 'mm1', relaxedConfig, exec)
    const res = await executeWordTool('word_modify_paragraph', 'pty1', { path: file, index: 1, content: '新第二段' }, 'mm2', relaxedConfig, exec)
    expect(res.success).toBe(true)
    expect(res.output).toContain('索引 1')
    expect(res.output).toContain('第 2 段')
  })
})
