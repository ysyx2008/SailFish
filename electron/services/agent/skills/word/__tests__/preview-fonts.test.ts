import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import JSZip from 'jszip'
import {
  applyFontsToHtml,
  collectParagraphFonts,
  cssFontFamily,
  enrichHtmlFonts,
  normalizeWordprocessingXml,
  parsePreviewPageBox,
  wrapPreviewPage
} from '../preview-fonts'
import { markdownToDocx, PRESET_STYLES } from '../styles'
import { officialPreset } from '../../chinese-document-official/presets'
import { previewArtifactFromFile } from '../../../../artifact-file-preview'

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:eastAsia="仿宋"/>
      <w:sz w:val="32"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:rPr>
      <w:rFonts w:eastAsia="方正小标宋简体"/>
      <w:sz w:val="44"/>
      <w:b w:val="false"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="Heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr>
      <w:rFonts w:eastAsia="黑体"/>
      <w:sz w:val="32"/>
      <w:b w:val="false"/>
    </w:rPr>
  </w:style>
</w:styles>`

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>国元证券股份有限公司关于进一步加强金融科技人才培养的通知</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>一、充分认识金融科技人才培养的重要意义</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>各单位要高度重视。</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`

describe('normalizeWordprocessingXml', () => {
  it('rewrites a non-w prefix bound to WordprocessingML, and leaves text alone', () => {
    const xml = [
      '<ns0:document xmlns:ns0="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
      '<ns0:p><ns0:pPr><ns0:ind ns0:firstLine="640" /></ns0:pPr>',
      '<ns0:r><ns0:t>ns0:firstLine 只是正文</ns0:t></ns0:r></ns0:p>',
      '</ns0:document>'
    ].join('')
    const out = normalizeWordprocessingXml(xml)
    expect(out).toContain('<w:ind w:firstLine="640"')
    expect(out).toContain('</w:p>')
    expect(out).toContain('ns0:firstLine 只是正文')
    expect(normalizeWordprocessingXml(out)).toBe(out)
  })
})

describe('preview page box', () => {
  it('reads A4 and official margins from document.xml', () => {
    const xml = `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>x</w:t></w:r></w:p>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="2098" w:bottom="1985" w:left="1588" w:right="1474"/>
    </w:sectPr>
  </w:body>
</w:document>`
    const box = parsePreviewPageBox(xml)
    expect(box.widthMm).toBeCloseTo(210, 0)
    expect(box.heightMm).toBeCloseTo(297, 0)
    expect(box.marginTopMm).toBeCloseTo(37, 0)
    expect(box.marginLeftMm).toBeCloseTo(28, 0)
    const wrapped = wrapPreviewPage('<p>x</p>', box)
    expect(wrapped).toContain('class="sf-word-page"')
    expect(wrapped).toContain('--sf-page-w:210')
  })

  it('reads page box when section properties use ns0: prefix', () => {
    const xml = `<?xml version='1.0' encoding='utf-8'?>
<ns0:document xmlns:ns0="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <ns0:body>
    <ns0:p><ns0:r><ns0:t>x</ns0:t></ns0:r></ns0:p>
    <ns0:sectPr>
      <ns0:pgSz ns0:w="11906" ns0:h="16838"/>
      <ns0:pgMar ns0:top="2098" ns0:bottom="1985" ns0:left="1588" ns0:right="1474"/>
    </ns0:sectPr>
  </ns0:body>
</ns0:document>`
    const box = parsePreviewPageBox(xml)
    expect(box.marginTopMm).toBeCloseTo(37, 0)
    expect(box.marginLeftMm).toBeCloseTo(28, 0)
  })

  it('falls back to A4 when the document has no section properties', () => {
    const box = parsePreviewPageBox('<w:document><w:body><w:p/></w:body></w:document>')
    expect(box.widthMm).toBe(210)
    expect(box.heightMm).toBe(297)
    expect(box.marginTopMm).toBe(25.4)
  })
})

describe('cssFontFamily', () => {
  it('expands official document faces to local aliases', () => {
    expect(cssFontFamily('方正小标宋简体')).toContain('方正小标宋简体')
    expect(cssFontFamily('方正小标宋简体')).toContain('华文中宋')
    expect(cssFontFamily('仿宋')).toContain('仿宋_GB2312')
    expect(cssFontFamily('仿宋')).toContain('STFangsong')
    expect(cssFontFamily('黑体')).toContain('SimHei')
  })

  it('quotes unknown faces without inventing a second name', () => {
    expect(cssFontFamily('MyCustomFace')).toBe("'MyCustomFace',serif")
  })
})

describe('collectParagraphFonts + applyFontsToHtml', () => {
  it('injects title / heading / body fonts from styles.xml', () => {
    const fonts = collectParagraphFonts(DOCUMENT, STYLES)
    expect(fonts).toHaveLength(3)
    expect(fonts[0].family).toContain('方正小标宋简体')
    expect(fonts[0].size).toBe('22pt')
    expect(fonts[0].weight).toBe('normal')
    expect(fonts[1].family).toContain('黑体')
    expect(fonts[2].family).toContain('仿宋')
    expect(fonts[2].size).toBe('16pt')
    expect(fonts[0].indent).toBe('0')
    expect(fonts[2].indent).toBe('0')

    const html = [
      '<h1 class="document-title">标题</h1>',
      ' <h1>一、充分认识</h1>',
      '<p>各单位要高度重视。</p>'
    ].join('')
    const out = applyFontsToHtml(html, fonts)
    expect(out).toMatch(/<h1 class="document-title" style="[^"]*font-family:[^"]*方正小标宋简体/)
    expect(out).toMatch(/font-weight:normal/)
    expect(out).toMatch(/<h1 style="[^"]*font-family:[^"]*黑体/)
    expect(out).toMatch(/<p style="[^"]*font-family:[^"]*仿宋/)
  })

  it('still styles title when extra body tags have no matching paragraph', () => {
    const out = applyFontsToHtml(
      '<h1 class="document-title">标题</h1><p>正文</p>',
      [{ family: cssFontFamily('方正小标宋简体'), kind: 'title' }]
    )
    expect(out).toContain('方正小标宋简体')
    expect(out).not.toMatch(/<p[^>]*font-family/)
  })

  it('indents the first body paragraph when the document has no 主送', () => {
    const out = applyFontsToHtml(
      '<h1 class="document-title">通知标题</h1><p>为深入贯彻落实。</p>',
      [
        { family: cssFontFamily('方正小标宋简体'), kind: 'title', indent: '0' },
        { family: cssFontFamily('仿宋'), kind: 'body', indent: '32pt' }
      ]
    )
    const p = out.match(/<p[^>]*>/)?.[0] ?? ''
    expect(p).toContain('text-indent:32pt')
  })

  it('reads first-line indent when document.xml uses ns0: instead of w:', () => {
    const document = `<?xml version='1.0' encoding='utf-8'?>
<ns0:document xmlns:ns0="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <ns0:body>
    <ns0:p>
      <ns0:pPr><ns0:pStyle ns0:val="Title"/></ns0:pPr>
      <ns0:r><ns0:t>通知标题</ns0:t></ns0:r>
    </ns0:p>
    <ns0:p>
      <ns0:r><ns0:t>各部门、各分支机构：</ns0:t></ns0:r>
    </ns0:p>
    <ns0:p>
      <ns0:pPr><ns0:ind ns0:firstLine="640"/></ns0:pPr>
      <ns0:r><ns0:t>为深入贯彻落实公司科技赋能。</ns0:t></ns0:r>
    </ns0:p>
  </ns0:body>
</ns0:document>`
    const fonts = collectParagraphFonts(document, STYLES)
    expect(fonts).toHaveLength(3)
    expect(fonts[1].indent).toBe('0')
    expect(fonts[2].indent).toBe('32pt')

    const out = applyFontsToHtml(
      '<h1 class="document-title">通知标题</h1><p>各部门、各分支机构：</p><p>为深入贯彻落实公司科技赋能。</p>',
      fonts
    )
    const paragraphs = [...out.matchAll(/<p[^>]*>/g)].map(m => m[0])
    expect(paragraphs[0]).toContain('text-indent:0')
    expect(paragraphs[1]).toContain('text-indent:32pt')
  })

  it('does not invent a two-character indent when the document has none', () => {
    const fonts = collectParagraphFonts(DOCUMENT, STYLES)
    expect(fonts.every(f => f.indent === '0')).toBe(true)
    const out = applyFontsToHtml(
      '<h1 class="document-title">标题</h1><h1>一、章节</h1><p>正文一段。</p>',
      fonts
    )
    expect(out).not.toMatch(/text-indent:(?!0(?:;|"))/)
  })

  it('keeps 主送 flush and body first-line indented', () => {
    const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>通知标题</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>各部门、各分支机构：</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:ind w:firstLine="640"/></w:pPr>
      <w:r><w:t>为深入贯彻落实公司科技赋能。</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
    const fonts = collectParagraphFonts(document, STYLES)
    expect(fonts[1].indent).toBe('0')
    expect(fonts[2].indent).toBe('32pt')

    const out = applyFontsToHtml(
      '<h1 class="document-title">通知标题</h1><p>各部门、各分支机构：</p><p>为深入贯彻落实公司科技赋能。</p>',
      fonts
    )
    const paragraphs = [...out.matchAll(/<p[^>]*>/g)].map(m => m[0])
    expect(paragraphs[0]).toContain('text-indent:0')
    expect(paragraphs[1]).toContain('text-indent:32pt')
  })

  it('keeps an existing font-family on the tag', () => {
    const out = applyFontsToHtml(
      '<p style="font-family:Arial">hello</p>',
      [{ family: cssFontFamily('仿宋') }]
    )
    expect(out).toContain('font-family:Arial')
    expect(out).not.toContain('仿宋')
  })

  it('merges fonts onto alignment already injected', () => {
    const out = applyFontsToHtml(
      '<h1 class="document-title" style="text-align:center;text-indent:0">标题</h1>',
      [{ family: cssFontFamily('方正小标宋简体'), weight: 'normal' }]
    )
    expect(out).toContain('text-align:center')
    expect(out).toContain('方正小标宋简体')
    expect(out).toContain('font-weight:normal')
  })
})

describe('enrichHtmlFonts', () => {
  it('reads a docx buffer and writes fonts into preview HTML', async () => {
    const zip = new JSZip()
    zip.file('word/styles.xml', STYLES)
    zip.file('word/document.xml', DOCUMENT)
    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    const html = '<h1 class="document-title">标题</h1><h1>一</h1><p>正文</p>'
    const out = await enrichHtmlFonts(html, buf)
    expect(out).toContain('方正小标宋简体')
    expect(out).toContain('黑体')
    expect(out).toContain('仿宋')
    expect(out).toContain('class="sf-word-page"')
    expect(out).toContain('--sf-page-w:210mm')
  })

  it('does not shift body fonts when the document has a list', async () => {
    const markdown = [
      '---',
      'title: 通知标题',
      '---',
      '',
      '# 一、章节',
      '',
      '正文一段。',
      '',
      '- 列表甲',
      '- 列表乙',
      '',
      '再一段正文。',
      '',
      '# 二、后面的章节'
    ].join('\n')
    const buf = await markdownToDocx(markdown, officialPreset)
    const mammoth = await import('mammoth')
    const { value: html } = await mammoth.convertToHtml(
      { buffer: buf },
      {
        styleMap: [
          "p[style-name='Title'] => h1.document-title:fresh",
          "p.Title => h1.document-title:fresh"
        ]
      }
    )
    const out = await enrichHtmlFonts(html, buf)
    const title = out.match(/<h1 class="document-title"[^>]*>/)?.[0] ?? ''
    const heading = [...out.matchAll(/<h1(?![^>]*document-title)[^>]*>/g)].at(-1)?.[0] ?? ''
    const paragraphs = [...out.matchAll(/<p[^>]*>/g)].map(m => m[0])
    expect(html).toMatch(/<li>/)
    expect(title).toContain('方正小标宋简体')
    expect(heading).toContain('黑体')
    expect(paragraphs.at(-1)).toContain('仿宋')
  })

  it('keeps official-document fonts after mammoth preview conversion', async () => {
    const markdown = [
      '---',
      'title: 国元证券股份有限公司关于进一步加强金融科技人才培养的通知',
      '---',
      '',
      '<p>各部门、各分支机构：</p>',
      '',
      '为深入贯彻落实公司科技赋能、创新驱动发展战略。',
      '',
      '# 一、充分认识金融科技人才培养的重要意义',
      '',
      '各单位要高度重视。'
    ].join('\n')
    const buf = await markdownToDocx(markdown, officialPreset)
    const mammoth = await import('mammoth')
    const { value: html } = await mammoth.convertToHtml(
      { buffer: buf },
      {
        styleMap: [
          "p[style-name='Title'] => h1.document-title:fresh",
          "p.Title => h1.document-title:fresh"
        ]
      }
    )
    const out = await enrichHtmlFonts(html, buf)
    const title = out.match(/<h1 class="document-title"[^>]*>/)?.[0] ?? ''
    const heading = out.match(/<h1(?![^>]*document-title)[^>]*>/)?.[0] ?? ''
    const paragraphs = [...out.matchAll(/<p[^>]*>/g)].map(m => m[0])
    expect(title).toContain('方正小标宋简体')
    expect(title).toContain('font-weight:normal')
    expect(heading).toContain('黑体')
    expect(paragraphs[0]).toContain('仿宋')
    expect(paragraphs[0]).toContain('text-indent:0')
    expect(paragraphs[1]).toContain('仿宋')
    expect(paragraphs[1]).toMatch(/text-indent:(?!0(?:;|"))/)
    expect(out).toContain('class="sf-word-page"')
    expect(out).toContain('--sf-page-w:210')
    expect(out).toMatch(/--sf-m-t:3[67]/)
    expect(out).toMatch(/--sf-m-l:28/)
  })

  it('rebuilds disk preview from the document indent, and does not invent one', async () => {
    const withIndent = [
      '---',
      'title: 通知标题',
      '---',
      '',
      '<p>各部门、各分支机构：</p>',
      '',
      '为深入贯彻落实公司科技赋能、创新驱动发展战略。'
    ].join('\n')
    const withoutIndent = '这是一段没有首行缩进的正文。'
    const indented = await markdownToDocx(withIndent, officialPreset)
    const flush = await markdownToDocx(withoutIndent, PRESET_STYLES.simple)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-word-preview-'))
    const indentedPath = path.join(dir, 'indented.docx')
    const flushPath = path.join(dir, 'flush.docx')
    fs.writeFileSync(indentedPath, indented)
    fs.writeFileSync(flushPath, flush)
    try {
      const indentedHtml = await previewArtifactFromFile(indentedPath, 'document')
      const flushHtml = await previewArtifactFromFile(flushPath, 'document')
      const bodyOf = (html: string) => {
        const m = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)
        return m ? m[1] : html
      }
      const indentedBody = bodyOf(indentedHtml)
      const flushBody = bodyOf(flushHtml)
      const indentedParagraphs = [...indentedBody.matchAll(/<p\b[^>]*>[\s\S]*?<\/p>/g)].map(m => m[0])
      const salutationP = indentedParagraphs.find(p => p.includes('各部门、各分支机构'))
      const bodyP = indentedParagraphs.find(p => p.includes('为深入贯彻落实'))
      expect(salutationP).toBeTruthy()
      expect(salutationP).not.toMatch(/text-indent:(?!0(?:;|"|pt|px|em))/)
      expect(bodyP).toBeTruthy()
      expect(bodyP).toMatch(/text-indent:(?!0(?:;|"|pt|px|em))/)
      expect(flushBody).not.toMatch(/text-indent:(?!0(?:;|"|pt|px|em))/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
