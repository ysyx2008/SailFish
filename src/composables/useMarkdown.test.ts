import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../stores/terminal', () => ({
  useTerminalStore: () => ({ activeTab: null }),
}))

import { useMarkdown } from './useMarkdown'

describe('对话 markdown 不把正文里的标签画成真标签', () => {
  const { renderMarkdown } = useMarkdown()

  it('行内代码里的图片标签只当文字', () => {
    const html = renderMarkdown('`<img src=x onerror="alert(1)">`')
    expect(html).not.toMatch(/<img\b/i)
    expect(html).toContain('&lt;img')
    expect(html).toContain('alert(1)')
  })

  it('代码块语言名里的标签只当文字', () => {
    const html = renderMarkdown('```<img src=x onerror=alert(1)>\nhello\n```')
    expect(html).not.toMatch(/<img\b/i)
    expect(html).toContain('&lt;img')
    expect(html).toContain('hello')
  })

  it('直接写在正文里的标签也不执行', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)>')
    expect(html).not.toMatch(/<img\b/i)
    expect(html).toContain('&lt;img')
  })

  it('行内的文件路径和网址仍然能点', () => {
    const pathHtml = renderMarkdown('`/Users/a/b.docx`')
    expect(pathHtml).toContain('file-path-link')
    expect(pathHtml).toContain('data-file-path="/Users/a/b.docx"')

    const urlHtml = renderMarkdown('`https://example.com/a?b=1&c=2`')
    expect(urlHtml).toContain('href="https://example.com/a?b=1&amp;c=2"')
    expect(urlHtml).toContain('https://example.com/a?b=1&amp;c=2')
  })
})

describe('流式 Markdown 节流解析（renderMarkdownStreaming）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const longText = (tail: string) =>
    '# 巡检报告\n\n' + '这是一段巡检结论，包含**重点**说明与 `code` 片段。\n\n'.repeat(60) + tail

  it('长正文在节流窗口内回上次 HTML，窗口过后重新完整解析', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()

    const t1 = longText('第一段结尾')
    const html1 = renderMarkdownStreaming(t1)
    expect(html1).toContain('第一段结尾')

    // 100ms 后文本长了一截（同一条的延续）→ 窗口内回旧 HTML，不重解析
    vi.setSystemTime(100)
    const html2 = renderMarkdownStreaming(t1 + '\n\n新增的第二段结尾')
    expect(html2).toBe(html1)
    expect(html2).not.toContain('新增的第二段结尾')

    // 超过 300ms → 重新完整解析，新内容出现
    vi.setSystemTime(350)
    const html3 = renderMarkdownStreaming(t1 + '\n\n新增的第二段结尾')
    expect(html3).toContain('新增的第二段结尾')
  })

  it('定稿后 renderMarkdown 的结果与流式完整解析完全一致', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const md = useMarkdown()
    const full = longText('最终结尾')
    let streamed = ''
    // 模拟流式：每 100ms 喂一个更长的前缀
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(i * 100)
      streamed = md.renderMarkdownStreaming(full.slice(0, Math.floor(full.length * i / 10)))
    }
    vi.setSystemTime(2000)
    streamed = md.renderMarkdownStreaming(full)
    expect(streamed).toBe(md.renderMarkdown(full))
  })

  it('短正文不节流，逐拍都是最新解析', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()
    expect(renderMarkdownStreaming('你好**世界**')).toContain('<strong>世界</strong>')
    vi.setSystemTime(50)
    expect(renderMarkdownStreaming('你好**世界**，补充一句')).toContain('补充一句')
  })

  it('换了另一条文本（不是上一条的延续）立即解析，不串内容', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()
    renderMarkdownStreaming(longText('甲的结尾'))
    vi.setSystemTime(50)
    const other = renderMarkdownStreaming('# 另一条消息\n\n完全不同的内容')
    expect(other).toContain('完全不同的内容')
    expect(other).not.toContain('甲的结尾')
  })
})
