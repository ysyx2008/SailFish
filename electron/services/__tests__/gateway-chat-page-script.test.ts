import vm from 'node:vm'
import { describe, it, expect } from 'vitest'
// @ts-ignore
import { GatewayService } from '../gateway.service'

function extractChatPageScript(lang: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  const svc: any = new (GatewayService as any)()
  svc.setDependencies({ webChatService: { getConfigValue: (_k: string) => lang } })
  const html: string = svc.getChatPageHtml()
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  expect(m, 'chat page should contain a script block').toBeTruthy()
  return m![1]
}

function loadFormatContent(lang: 'zh-CN' | 'en-US' = 'zh-CN'): (s: string) => string {
  const script = extractChatPageScript(lang)
  const startIdx = script.indexOf('function escapeHtml(')
  const endIdx = script.indexOf('function truncate(')
  expect(startIdx).toBeGreaterThan(-1)
  expect(endIdx).toBeGreaterThan(startIdx)
  const ctx: any = {
    T: { thinkingProcess: lang === 'zh-CN' ? '思考过程' : 'Thinking process' },
  }
  vm.runInNewContext(script.slice(startIdx, endIdx), ctx)
  return ctx.formatContent
}

// 回归守卫：Web 聊天页是主进程模板字符串拼出的自包含 HTML，页内 <script>
// 若有一处语法错误，浏览器会整块丢弃脚本（doLogin 等函数全部未定义、登录
// 按钮点击报 ReferenceError），而页面外观与服务端单测都看不出来。
// 2026-12-07 思考块改动曾因注释里写了未转义的换行序列把注释撑裂成裸代码，
// 导致 Web 端无法登录——此测试把「实际发出的脚本必须能被 JS 引擎解析」钉死，
// 并直接验证发出脚本内 formatContent 的 Markdown / 思考块 / XSS 口径。
describe('gateway chat page script', () => {
  it('served page script parses and defines doLogin (zh-CN & en-US)', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      const script = extractChatPageScript(lang)
      // 能构造出 Function 即语法合法（不执行）
      expect(() => new Function(script)).not.toThrow()
      expect(script).toContain('function doLogin()')
      expect(script).toContain('function formatContent(')
    }
  })

  describe('formatContent Markdown 渲染', () => {
    const formatContent = loadFormatContent('zh-CN')

    it('渲染标题、强调、删除线、引用、分隔线与多反引号行内代码', () => {
      const md = [
        '# 一级标题',
        '',
        '包含 **加粗**、*斜体*、~~删除~~、`code` 与 ``a ` b``，变量 foo_bar_baz 不斜体。',
        '',
        '> 引用内容',
        '',
        '---',
      ].join('\n')
      const html = formatContent(md)
      expect(html).toContain('<h1>一级标题</h1>')
      expect(html).toContain('<strong>加粗</strong>')
      expect(html).toContain('<em>斜体</em>')
      expect(html).toContain('<del>删除</del>')
      expect(html).toContain('<code>code</code>')
      expect(html).toContain('<code>a ` b</code>')
      expect(html).toContain('foo_bar_baz')
      expect(html).not.toContain('<em>bar</em>')
      expect(html).toContain('<blockquote><p>引用内容</p></blockquote>')
      expect(html).toContain('<hr>')
    })

    it('渲染嵌套列表、有序列表起始号与任务列表', () => {
      const md = [
        '- [x] 已完成',
        '- [ ] 待处理',
        '  - 子项',
        '3. 第三条',
      ].join('\n')
      const html = formatContent(md)
      expect(html).toContain('<li class="md-task-item"><input class="md-task-box" type="checkbox" disabled checked>已完成</li>')
      expect(html).toContain('<li class="md-task-item"><input class="md-task-box" type="checkbox" disabled>待处理')
      expect(html).toContain('<ul><li>子项</li></ul>')
      expect(html).toContain('<ol start="3"><li>第三条</li></ol>')
    })

    it('渲染代码块并兼容流式未闭合与四反引号嵌套三反引号', () => {
      const unclosed = '```ts\nconst x = 1;'
      expect(formatContent(unclosed)).toContain('<div class="md-code-lang">ts</div><pre><code>const x = 1;</code></pre>')

      const nested = [
        '````markdown',
        '```html',
        '<details><summary>示例</summary>内容</details>',
        '```',
        '````',
      ].join('\n')
      const nestedHtml = formatContent(nested)
      expect(nestedHtml).toContain('<div class="md-code-lang">markdown</div>')
      expect(nestedHtml).not.toContain('<details class="md-thinking"')
      expect(nestedHtml).toContain('&lt;details&gt;&lt;summary&gt;示例&lt;/summary&gt;内容&lt;/details&gt;')
    })

    it('渲染标准 GFM 表格；表头与分隔行列数不齐时不产生非法对齐样式', () => {
      const valid = '| A | B | C |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |'
      const validHtml = formatContent(valid)
      expect(validHtml).toContain('<th style="text-align:left">A</th>')
      expect(validHtml).toContain('<th style="text-align:center">B</th>')
      expect(validHtml).toContain('<th style="text-align:right">C</th>')

      const mismatch = '| A | B | C |\n| --- | --- |\n| 1 | 2 | 3 |'
      const mismatchHtml = formatContent(mismatch)
      expect(mismatchHtml).not.toContain('undefined')
      expect(mismatchHtml).not.toContain('<table>')
    })

    it('支持链接内嵌图片（如徽章）且不露出控制字符', () => {
      const html = formatContent('[![badge](https://example.com/a.png)](https://example.com)')
      expect(html).toBe(
        '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer"><img class="md-img" src="https://example.com/a.png" alt="badge"></a></p>'
      )
    })

    it('裸 URL 正确处理引号、尖括号、& 参数与配对括号', () => {
      expect(formatContent('访问 "https://example.com" 即可')).toBe(
        '<p>访问 &quot;<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>&quot; 即可</p>'
      )
      expect(formatContent('见 <https://example.com/a?x=1&y=2> 说明')).toBe(
        '<p>见 &lt;<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://example.com/a?x=1&amp;y=2</a>&gt; 说明</p>'
      )
      expect(formatContent('末尾 https://example.com/b?k=1&')).toBe(
        '<p>末尾 <a href="https://example.com/b?k=1&amp;" target="_blank" rel="noopener noreferrer">https://example.com/b?k=1&amp;</a></p>'
      )
      expect(formatContent('参考 (https://en.wikipedia.org/wiki/Foo_(bar)) 说明')).toBe(
        '<p>参考 (<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Foo_(bar)</a>) 说明</p>'
      )
    })
  })

  describe('formatContent 思考块与边界保护', () => {
    const formatZh = loadFormatContent('zh-CN')
    const formatEn = loadFormatContent('en-US')

    it('思考块默认收起（含完整与流式未闭合状态）', () => {
      const closed = '<details>\n<summary>🤔 <strong>思考过程</strong></summary>\n\n<blockquote>\n\n先查日志\n\n</blockquote>\n</details>\n\n最终答复'
      const closedHtml = formatZh(closed)
      expect(closedHtml).toContain('<details class="md-thinking"><summary>🤔 <strong>思考过程</strong></summary>')
      expect(closedHtml).toContain('<blockquote><p>先查日志</p></blockquote>')
      expect(closedHtml).toContain('<p>最终答复</p>')

      const streaming = '<details open>\n<summary>🤔 <strong>思考过程</strong></summary>\n\n<blockquote>\n\n正在查...'
      const streamingHtml = formatZh(streaming)
      expect(streamingHtml).toContain('<details class="md-thinking"><summary>🤔 <strong>思考过程</strong></summary>')
      expect(streamingHtml).not.toContain('<details class="md-thinking" open>')
      expect(streamingHtml).toContain('<blockquote><p>正在查...</p></blockquote>')
    })

    it('summary 缺失或流式未闭合时正常兜底默认标题', () => {
      expect(formatEn('<details><blockquote>thinking</blockquote></details>')).toContain('<summary>Thinking process</summary>')
      expect(formatZh('<details open>\n<summary>🤔 思考')).toContain('<details class="md-thinking"><summary>🤔 思考</summary>')
    })

    it('行内代码或正文段落中提到 <details> 不误吞后续正文', () => {
      const inline = formatZh('前端不要直接写 `<details>` 标签，否则会怎样。\n\n下一段正文。')
      expect(inline).not.toContain('<details class="md-thinking"')
      expect(inline).toContain('<code>&lt;details&gt;</code>')
      expect(inline).toContain('<p>下一段正文。</p>')

      const midParagraph = formatZh('注意不要把 <details> 留在正文里。\n\n这是后续重要结论！')
      expect(midParagraph).not.toContain('<details class="md-thinking"')
      expect(midParagraph).toContain('&lt;details&gt;')
      expect(midParagraph).toContain('<p>这是后续重要结论！</p>')

      const midLineStart = formatZh('先说说需求\n<details>这里还没写完\n后续重要结论')
      expect(midLineStart).not.toContain('<details class="md-thinking"')
      expect(midLineStart).toContain('后续重要结论')
    })

    it('原文含占位符控制字符时不撞车、不重复渲染思考块', () => {
      const input = '正文含 \u0001DET:0\u0002 与 \u0001I:0\u0002\n<details><summary>思</summary><blockquote>内</blockquote></details>'
      const html = formatZh(input)
      expect(html.match(/<details class="md-thinking"/g)).toHaveLength(1)
      expect(html).toContain('\u0001DET:0\u0002')
    })
  })

  describe('formatContent XSS 防护', () => {
    const formatContent = loadFormatContent('zh-CN')

    it('转义正文/思考块内危险 HTML，拦截非白名单协议链接与 SVG 图片', () => {
      const payload = [
        '<script>alert(1)</script><img src=x onerror=alert(1)>',
        '[js](javascript:alert(1)) [attr](https://evil.com" onclick="alert(1))',
        '![svg](data:image/svg+xml;base64,PHN2Zz4=)',
        '<details><summary><script>alert(1)</script><b>标题</b></summary><blockquote><img src=x onerror=alert(1)></blockquote></details>',
      ].join('\n\n')
      const html = formatContent(payload)
      expect(html).not.toContain('<script>')
      expect(html).not.toContain('<img src=x')
      expect(html).not.toContain('javascript:')
      expect(html).not.toContain('onclick="alert')
      expect(html).not.toContain('data:image/svg+xml')
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    })
  })

  describe('getStepParts 工具调用意图与完整命令展示', () => {
    function loadGetStepParts(lang: 'zh-CN' | 'en-US' = 'zh-CN'): (step: any) => { action: string; summary: string } {
      const script = extractChatPageScript(lang)
      const startIdx = script.indexOf('function splitStepContent(')
      const endIdx = script.indexOf('function getStepStatusHtml(')
      expect(startIdx).toBeGreaterThan(-1)
      expect(endIdx).toBeGreaterThan(startIdx)
      const ctx: any = {
        T: {
          autoReview: '替我审批',
          executeCommand: '执行命令',
          writeFile: '写入文件',
          editFile: '编辑文件',
          readFile: '读取文件',
          listDir: '查看目录',
          search: '搜索',
          searchCode: '搜索代码',
          webSearch: '网页搜索',
          webFetch: '抓取网页',
          think: '思考',
          plan: '计划',
          stepTool: '工具',
          thinkingTitle: '思考中...',
          message: '消息',
          error: '错误',
          planCreated: '计划已创建',
          planUpdated: '计划已更新',
          askUser: '等待回复',
          waiting: '等待中',
        },
      }
      vm.runInNewContext(script.slice(startIdx, endIdx), ctx)
      return ctx.getStepParts
    }

    it('优先保留后端 step.content 中的命令意图并展示完整命令（不强行截断）', () => {
      const getStepParts = loadGetStepParts('zh-CN')
      const longCmd = 'echo "--- micromamba ---"; which micromamba && micromamba --version; echo "--- env ---"; ls -la "/Users/yushen/Library/Application Support/SFTerminal/workspace"'
      const parts = getStepParts({
        type: 'tool_call',
        toolName: 'exec',
        content: `执行命令（检查 micromamba 与工作空间）: ${longCmd}`,
        toolArgs: { command: longCmd },
      })
      expect(parts.action).toBe('执行命令（检查 micromamba 与工作空间）')
      expect(parts.summary).toBe(longCmd)
      expect(parts.summary).not.toContain('chars)')
    })

    it('正确保留带冒号的命令与 URL，不误拆协议头', () => {
      const getStepParts = loadGetStepParts('zh-CN')
      const dateParts = getStepParts({
        type: 'tool_call',
        toolName: 'exec',
        content: "执行命令: date '+%Y-%m-%d %H:%M:%S %A' && sw_vers",
        toolArgs: { command: "date '+%Y-%m-%d %H:%M:%S %A' && sw_vers" },
      })
      expect(dateParts.action).toBe('执行命令')
      expect(dateParts.summary).toBe("date '+%Y-%m-%d %H:%M:%S %A' && sw_vers")

      const fetchParts = getStepParts({
        type: 'tool_call',
        toolName: 'web_fetch',
        content: '阅读网页: https://example.com/path:8080/test',
        toolArgs: { url: 'https://example.com/path:8080/test' },
      })
      expect(fetchParts.action).toBe('阅读网页')
      expect(fetchParts.summary).toBe('https://example.com/path:8080/test')
    })
  })

  it('handles confirm_dismissed and init.pendingConfirm in page SSE handlers', () => {
    const script = extractChatPageScript('zh-CN')
    expect(() => new Function(script)).not.toThrow()
    expect(script).toContain("case 'confirm_dismissed':")
    expect(script).toContain('hideConfirmBar();')
    expect(script).toContain('if (evt.pendingConfirm)')
  })
})
