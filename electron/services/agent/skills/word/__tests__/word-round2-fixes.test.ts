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
import { markdownToDocx, PRESET_STYLES } from '../styles'
import { mergeDocumentXml } from '../template-merge'
import {
  createRevisionIdGenerator,
  deleteParagraphFromXml,
  markParagraphInsertedInXml,
  resolveParagraphIndexByDomPath,
} from '../docx-xml'
import { OfficeCli } from '../../../../office/officecli'
import type { AgentConfig, AgentStep } from '../../../types'
import type { ToolExecutorConfig } from '../../../tool-executor'

const hasOfficeCli = Boolean(OfficeCli.locate())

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

describe('Word 能力测试第二轮 9 项修复回归', () => {
  let tmpDir: string
  const openedFiles: string[] = []

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-word-round2-'))
  })

  afterEach(() => {
    for (const f of openedFiles.splice(0)) {
      closeSession(f, true)
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('#1 嵌套引用与多段引用完整保留并逐层递增左缩进', async () => {
    const md = [
      '> 外层引用',
      '>',
      '> > 第二层引用',
      '> >',
      '> > > 第三层引用',
    ].join('\n')

    const buf = await markdownToDocx(md, PRESET_STYLES.simple)
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')

    expect(docXml).toContain('外层引用')
    expect(docXml).toContain('第二层引用')
    expect(docXml).toContain('第三层引用')

    const indents = [...docXml.matchAll(/<w:ind[^>]*w:left="(\d+)"/g)].map(m => Number(m[1]))
    expect(indents.length).toBeGreaterThanOrEqual(3)
    expect(indents[0]).toBe(720)
    expect(indents[1]).toBe(1440)
    expect(indents[2]).toBe(2160)
  })

  it('#4 ~~删除线~~ 渲染为 Word 原生 w:strike', async () => {
    const md = '保留 ~~已删除内容~~ 以及 **~~加粗删除~~**。'
    const buf = await markdownToDocx(md, PRESET_STYLES.simple)
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')

    expect(docXml).toContain('已删除内容')
    expect(docXml).toContain('加粗删除')
    expect(docXml).not.toContain('~~')
    expect(docXml).toMatch(/<w:strike\b/)
  })

  it('#3 模板合并遇到嵌套 {{#each}} 循环直接报出明确错误（段落级与行级）', () => {
    const nestedParagraphXml = `
      <w:document><w:body>
        <w:p><w:r><w:t>{{#each groups}}</w:t></w:r></w:p>
        <w:p><w:r><w:t>{{groupName}}</w:t></w:r></w:p>
        <w:p><w:r><w:t>{{#each members}}</w:t></w:r></w:p>
        <w:p><w:r><w:t>{{memberName}}</w:t></w:r></w:p>
        <w:p><w:r><w:t>{{/each}}</w:t></w:r></w:p>
        <w:p><w:r><w:t>{{/each}}</w:t></w:r></w:p>
      </w:body></w:document>
    `
    expect(() => mergeDocumentXml(nestedParagraphXml, { groups: [{ groupName: 'A', members: [{ memberName: '张三' }] }] }))
      .toThrow(/暂不支持嵌套.*#each/)

    const nestedRowXml = `
      <w:document><w:body>
        <w:tbl><w:tr>
          <w:tc><w:p><w:r><w:t>{{#each groups}}{{#each members}}{{memberName}}{{/each}}{{/each}}</w:t></w:r></w:p></w:tc>
        </w:tr></w:tbl>
      </w:body></w:document>
    `
    expect(() => mergeDocumentXml(nestedRowXml, { groups: [] }))
      .toThrow(/暂不支持嵌套.*#each/)
  })

  it('resolveParagraphIndexByDomPath 支持表格内段落路径并跳过 customXml 等容器', () => {
    const xml = `
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
        <w:body>
          <w:p w14:paraId="00100001"><w:r><w:t>第一段</w:t></w:r></w:p>
          <w:tbl><w:tr><w:tc><w:p w14:paraId="00100002"><w:r><w:t>表格段</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
          <w:customXml w:element="wrap"><w:p w14:paraId="00100004"><w:r><w:t>包裹段</w:t></w:r></w:p></w:customXml>
          <w:p w14:paraId="00100003"><w:r><w:t>第二段</w:t></w:r></w:p>
        </w:body>
      </w:document>
    `
    expect(resolveParagraphIndexByDomPath(xml, '/body/p[1]')).toBe(0)
    expect(resolveParagraphIndexByDomPath(xml, '/body/tbl[1]/tr[1]/tc[1]/p[1]')).toBe(1)
    expect(resolveParagraphIndexByDomPath(xml, '/body/p[2]')).toBe(3)
    expect(resolveParagraphIndexByDomPath(xml, '/body/p[@paraId=00100002]')).toBe(1)
    expect(resolveParagraphIndexByDomPath(xml, '/body/tbl[1]')).toBe(-1)
  })

  it('原地修订包裹不双重转义 XML 实体，并保留多 run 格式与 <w:br/>', () => {
    const xml = [
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
      '<w:p><w:pPr/>',
      '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">A &amp; B</w:t></w:r>',
      '<w:r><w:br/><w:t>&lt;tag&gt;</w:t></w:r>',
      '</w:p>',
      '</w:body></w:document>',
    ].join('')

    const delRes = deleteParagraphFromXml(xml, 0, {
      author: 'Tester',
      date: '2026-12-26T00:00:00Z',
      nextRevId: createRevisionIdGenerator(xml),
    })
    expect(delRes.xml).toContain('A &amp; B')
    expect(delRes.xml).toContain('&lt;tag&gt;')
    expect(delRes.xml).not.toContain('&amp;amp;')
    expect(delRes.xml).toContain('<w:b/>')
    expect(delRes.xml).toContain('<w:br/>')
    expect(delRes.xml).toContain('<w:delText')

    const insRes = markParagraphInsertedInXml(xml, 0, {
      author: 'Tester',
      date: '2026-12-26T00:00:00Z',
      nextRevId: createRevisionIdGenerator(xml),
    })
    expect(insRes.xml).toContain('A &amp; B')
    expect(insRes.xml).toContain('&lt;tag&gt;')
    expect(insRes.xml).not.toContain('&amp;amp;')
    expect(insRes.xml).toContain('<w:b/>')
    expect(insRes.xml).toContain('<w:br/>')
    expect(insRes.xml).toMatch(/<w:ins\b/)
  })

  it('行级模板合并同一行内顺序独立的两个 {{#each}} 不误报嵌套', () => {
    const sequentialRowXml = `
      <w:document><w:body>
        <w:tbl><w:tr>
          <w:tc><w:p><w:r><w:t>{{#each a}}{{this}}{{/each}} / {{#each b}}{{this}}{{/each}}</w:t></w:r></w:p></w:tc>
        </w:tr></w:tbl>
      </w:body></w:document>
    `
    const { xml } = mergeDocumentXml(sequentialRowXml, { a: ['1'], b: ['2'] })
    expect(xml).toBeTruthy()
  })

  it('删除线覆盖行内代码与链接，引用块内列表继承引用样式与前缀', async () => {
    const md = [
      '~~`code`~~ 和 ~~[外链](https://example.com)~~',
      '',
      '> - 引用列表项',
    ].join('\n')
    const buf = await markdownToDocx(md, PRESET_STYLES.simple)
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    const strikeMatches = docXml.match(/<w:strike\b/g) ?? []
    expect(strikeMatches.length).toBeGreaterThanOrEqual(2)
    expect(docXml).toContain('• ')
    expect(docXml).toContain('引用列表项')
    expect(docXml).toContain('w:color w:val="666666"')
  })

  it.skipIf(!hasOfficeCli)('#2 track_changes=true 时 insert_paragraph 与 delete 写入原生修订标记', async () => {
    const exec = makeExecutor()
    const file = path.join(tmpDir, 'tracked-ops.docx')
    const buf = await markdownToDocx('保留第一段\n\n待删除段落', PRESET_STYLES.simple)
    fs.writeFileSync(file, buf)

    const editRes = await executeWordTool('word_edit', 'pty1', {
      path: file,
      track_changes: true,
      author: '审阅人A',
      operations: [
        { op: 'insert_paragraph', text: '新增修订段落' },
        { op: 'delete', path: '/body/p[2]' },
      ],
    }, 'r2-track', relaxedConfig, exec)

    expect(editRes.success).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(file))
    const docXml = await zip.file('word/document.xml')!.async('string')
    expect(docXml).toMatch(/<w:ins\b[^>]*w:author="审阅人A"/)
    expect(docXml).toContain('新增修订段落')
    expect(docXml).toMatch(/<w:del\b[^>]*w:author="审阅人A"/)
    expect(docXml).toContain('待删除段落')

    // 修订模式下删除非段落节点应直接报错，且同一批前面的修订必须整批原子回滚
    const beforeRollback = fs.readFileSync(file)
    const nonParaRes = await executeWordTool('word_edit', 'pty1', {
      path: file,
      track_changes: true,
      operations: [
        { op: 'delete', path: '/body/p[1]' },
        { op: 'delete', path: '/body/tbl[1]' },
      ],
    }, 'r2-track-err', relaxedConfig, exec)
    expect(nonParaRes.success).toBe(false)
    expect(nonParaRes.error).toContain('非段落节点')
    expect(fs.readFileSync(file).equals(beforeRollback)).toBe(true)

    // 确认审阅条 / OfficeCLI 能解析出这些修订并支持 clone_from 修订插入
    const cloneRes = await executeWordTool('word_edit', 'pty1', {
      path: file,
      track_changes: true,
      author: '审阅人B',
      operations: [
        { op: 'insert_paragraph', clone_from: '/body/p[1]', text: '克隆新增段' },
      ],
    }, 'r2-track-clone', relaxedConfig, exec)
    expect(cloneRes.success).toBe(true)

    const zip2 = await JSZip.loadAsync(fs.readFileSync(file))
    const docXml2 = await zip2.file('word/document.xml')!.async('string')
    expect(docXml2).toMatch(/<w:ins\b[^>]*w:author="审阅人B"/)
    expect(docXml2).toContain('克隆新增段')
  }, 25000)

  it('#5 word_edit_style 修改预设未传 new_name 时明确提示覆盖预设及恢复方式', async () => {
    const exec = makeExecutor()
    try {
      const res = await executeWordTool('word_edit_style', 'pty1', {
        name: 'simple',
        config: { fontSize: 12 },
      }, 'r2-style', relaxedConfig, exec)
      expect(res.success).toBe(true)
      expect(res.output).toContain('覆盖原预设')
      expect(res.output).toContain('word_delete_style("simple")')

      const renameRes = await executeWordTool('word_edit_style', 'pty1', {
        name: 'formal',
        new_name: 'formal-copy-test',
        config: { fontSize: 12 },
      }, 'r2-style-copy', relaxedConfig, exec)
      expect(renameRes.success).toBe(true)
      expect(renameRes.output).toContain('原预设保持不变')
    } finally {
      await executeWordTool('word_delete_style', 'pty1', { name: 'simple' }, 'r2-style-clean1', relaxedConfig, exec)
      await executeWordTool('word_delete_style', 'pty1', { name: 'formal-copy-test' }, 'r2-style-clean2', relaxedConfig, exec)
    }
  })

  it.skipIf(!hasOfficeCli)('#6/#7/#8 word_read 显示单元格 <br> 换行、内嵌图片和合并单元格 gridSpan/vMerge', async () => {
    const exec = makeExecutor()
    const imgPath = path.join(tmpDir, 'cell-pic.png')
    fs.writeFileSync(imgPath, Buffer.from(PNG_1X1_BASE64, 'base64'))

    const md = [
      '| 项目 | 说明 |',
      '| --- | --- |',
      `| 多行文本 | 第一行<br>第二行 |`,
      `| 附图 | ![示例图](${imgPath}) |`,
    ].join('\n')

    const file = path.join(tmpDir, 'table-details.docx')
    const buf = await markdownToDocx(md, PRESET_STYLES.simple)
    fs.writeFileSync(file, buf)

    // 给第一行第一个单元格设置 gridSpan=2，给第 2-3 行第 1 列设置 vMerge(restart+continue)
    const cli = OfficeCli.create()
    await cli.batch(file, [
      { command: 'set', path: '/body/tbl[1]/tr[1]/tc[1]', props: { gridSpan: '2' } },
      { command: 'set', path: '/body/tbl[1]/tr[2]/tc[1]', props: { vMerge: 'restart' } },
      { command: 'set', path: '/body/tbl[1]/tr[3]/tc[1]', props: { vMerge: 'continue' } },
    ])

    const readRes = await executeWordTool('word_read', 'pty1', { path: file }, 'r2-read', relaxedConfig, exec)
    expect(readRes.success).toBe(true)
    expect(readRes.output).toContain('第一行 ↵ 第二行')
    expect(readRes.output).toMatch(/\[图片:\s*[^\]]+\]/)
    expect(readRes.output).toContain('合并2列')
    expect(readRes.output).toContain('跨2行')
    expect(readRes.output).toContain('续上行')
  }, 25000)

  it('外部链接生成原生 w:hyperlink 与 External 关系（含删除线外链），不安全协议降级为纯文本', async () => {
    const md = '正常 [甲](https://a.example.com)、删除线 ~~[乙](https://b.example.com)~~、危险 [丙](javascript:alert(1))'
    const buf = await markdownToDocx(md, PRESET_STYLES.simple)
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')!.async('string')
    const relsXml = await zip.file('word/_rels/document.xml.rels')!.async('string')

    expect(relsXml).toContain('Target="https://a.example.com"')
    expect(relsXml).toContain('Target="https://b.example.com"')
    expect(relsXml).toContain('TargetMode="External"')
    expect(relsXml).not.toContain('javascript:')

    const hyperlinks = docXml.match(/<w:hyperlink\b[^>]*\br:id="[^"]+"/g) ?? []
    expect(hyperlinks.length).toBe(2)
    expect(docXml).toMatch(/<w:hyperlink\b[^>]*\br:id="[^"]+">[\s\S]*?<w:strike\b[\s\S]*?乙[\s\S]*?<\/w:hyperlink>/)
    expect(docXml).toContain('丙')
  })

  it('#9 批量合并 records: [] 返回明确的空数组报错而非缺 output', async () => {
    const exec = makeExecutor()
    const tplPath = path.join(tmpDir, 'tpl.docx')
    const buf = await markdownToDocx('你好 {{name}}', PRESET_STYLES.simple)
    fs.writeFileSync(tplPath, buf)

    const res = await executeWordTool('word_merge_template', 'pty1', {
      template: tplPath,
      records: [],
      output_pattern: path.join(tmpDir, 'out-{{name}}.docx'),
    }, 'r2-empty-records', relaxedConfig, exec)

    expect(res.success).toBe(false)
    expect(res.error).toContain('records 不能为空数组')
  })
})
