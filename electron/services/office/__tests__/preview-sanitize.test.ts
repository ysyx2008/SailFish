import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'
import { OfficeCli, sanitizeOfficePreviewHtml } from '../officecli'

describe('sanitizeOfficePreviewHtml', () => {
  it('移除外链字体脚本、外链 link/script 与外部 @import，保留本地分页与交互脚本', () => {
    const sample = `<!DOCTYPE html>
<html>
<head>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
<style>
@import url('https://d.officecli.ai/fonts/css2?family=Test');
body { font-family: '黑体', sans-serif; }
</style>
<script nonce="abc">(function(){
var l=document.createElement('link');l.href='https://d.officecli.ai/fonts/css2?family=SimHei';
l.onerror=function(){l.href='https://fonts.googleapis.com/css2?family=SimHei';};
document.head.appendChild(l);
})();</script>
<script type="importmap" nonce="abc">{"imports":{"three":"https://d.officecli.ai/assets/three.js"}}</script>
<script src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
</head>
<body>
<p data-path="/body/p[1]">正文内容</p>
<script nonce="abc">function _wordInit(){ return 42; }</script>
</body>
</html>`

    const cleaned = sanitizeOfficePreviewHtml(sample)
    expect(cleaned).not.toMatch(/d\.officecli\.ai/i)
    expect(cleaned).not.toMatch(/fonts\.googleapis\.com/i)
    expect(cleaned).not.toMatch(/cdn\.jsdelivr\.net/i)
    expect(cleaned).not.toMatch(/<link\b[^>]*https?:/i)
    expect(cleaned).not.toMatch(/@import/i)
    expect(cleaned).toContain("font-family: '黑体', sans-serif;")
    expect(cleaned).toContain('function _wordInit(){ return 42; }')
    expect(cleaned).toContain('data-path="/body/p[1]"')
  })

  it('真实 OfficeCli.renderHtml() 渲染 Word 与 PPT 时不包含任何外链 CDN 脚本且保留核心渲染逻辑', async () => {
    const binary = OfficeCli.locate()
    if (!binary) return

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-office-preview-sanitize-'))
    try {
      const docx = path.join(dir, 'sample.docx')
      execFileSync(binary, ['create', docx])
      execFileSync(binary, [
        'add', docx, '/body',
        '--type', 'paragraph',
        '--prop', 'text=中文黑体段落验收',
        '--prop', 'font=黑体',
      ])

      const pptx = path.join(dir, 'sample.pptx')
      execFileSync(binary, ['create', pptx])
      execFileSync(binary, ['add', pptx, '/', '--type', 'slide', '--prop', 'title=演示标题'])

      const cli = OfficeCli.create()
      const wordHtml = await cli.renderHtml(docx)
      expect(wordHtml).toContain('中文黑体段落验收')
      expect(wordHtml).toContain('function _wordInit()')
      expect(wordHtml).not.toMatch(/d\.officecli\.ai/i)
      expect(wordHtml).not.toMatch(/fonts\.googleapis\.com/i)
      expect(wordHtml).not.toMatch(/cdn\.jsdelivr\.net/i)
      // 确认替换 _loadKatexLazy 后脚本仍为合法 JS
      for (const m of wordHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        expect(() => new Function(m[1])).not.toThrow()
      }

      const pptHtml = await cli.renderHtml(pptx)
      expect(pptHtml).toContain('演示标题')
      expect(pptHtml).toContain('toggleSidebar')
      expect(pptHtml).not.toMatch(/d\.officecli\.ai/i)
      expect(pptHtml).not.toMatch(/cdn\.jsdelivr\.net/i)
      for (const m of pptHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        expect(() => new Function(m[1])).not.toThrow()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
