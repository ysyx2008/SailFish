import { computed, effectScope, ref } from 'vue'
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
    '# 巡检报告\n\n' + '这是一段巡检结论，包含**重点**说明与 `code` 片段。\n\n'.repeat(70) + tail

  it('长正文在节流窗口内回上次 HTML，窗口过后重新完整解析', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()

    const t1 = longText('第一段结尾')
    const html1 = renderMarkdownStreaming(t1, 'step-1')
    expect(html1).toContain('第一段结尾')

    // 100ms 后文本长了一截（同一条的延续）→ 窗口内回旧 HTML，不重解析
    vi.setSystemTime(100)
    const html2 = renderMarkdownStreaming(t1 + '\n\n新增的第二段结尾', 'step-1')
    expect(html2).toBe(html1)
    expect(html2).not.toContain('新增的第二段结尾')

    // 超过 300ms → 重新完整解析，新内容出现
    vi.setSystemTime(350)
    const html3 = renderMarkdownStreaming(t1 + '\n\n新增的第二段结尾', 'step-1')
    expect(html3).toContain('新增的第二段结尾')
  })

  it('尾帧刷新：模型在节流窗口内吐字后停顿，300ms 到期后自动触发重绘出最新内容', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const scope = effectScope()
    const body = ref(longText('起始段'))
    let rendered!: ReturnType<typeof computed<string>>

    scope.run(() => {
      const { renderMarkdownStreaming } = useMarkdown()
      rendered = computed(() => renderMarkdownStreaming(body.value, 'step-tail'))
    })

    expect(rendered.value).toContain('起始段')

    // 100ms 到达新文本后模型停顿（不再有后续 token）
    vi.advanceTimersByTime(100)
    body.value = longText('起始段') + '\n\n停顿前最后一句'
    expect(rendered.value).not.toContain('停顿前最后一句')

    // 再过 199ms（合计 299ms）尚未到点
    vi.advanceTimersByTime(199)
    expect(rendered.value).not.toContain('停顿前最后一句')

    // 到达 300ms：尾帧定时器触发响应式重绘，无需新 token 即显示最新内容
    vi.advanceTimersByTime(1)
    expect(rendered.value).toContain('停顿前最后一句')
    expect(vi.getTimerCount()).toBe(0)

    scope.stop()
  })

  it('连续流式在窗口内只挂一个尾帧定时器，且后续自然到达窗口外时会取消多余定时器', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()

    const base = longText('第0拍')
    renderMarkdownStreaming(base, 'step-continuous')
    expect(vi.getTimerCount()).toBe(0)

    vi.setSystemTime(100)
    renderMarkdownStreaming(base + ' 第1拍', 'step-continuous')
    expect(vi.getTimerCount()).toBe(1)

    vi.setSystemTime(200)
    renderMarkdownStreaming(base + ' 第1拍 第2拍', 'step-continuous')
    expect(vi.getTimerCount()).toBe(1)

    // 300ms 刚好有新文本直接到达 → 立即解析并清掉挂起的尾帧定时器
    vi.setSystemTime(300)
    const html = renderMarkdownStreaming(base + ' 第1拍 第2拍 第3拍', 'step-continuous')
    expect(html).toContain('第3拍')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('作用域卸载时自动清理挂起的尾帧定时器，不泄漏', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const scope = effectScope()
    const body = ref(longText('卸载前'))
    let rendered!: ReturnType<typeof computed<string>>

    scope.run(() => {
      const { renderMarkdownStreaming } = useMarkdown()
      rendered = computed(() => renderMarkdownStreaming(body.value, 'step-dispose'))
    })

    expect(rendered.value).toContain('卸载前')
    vi.advanceTimersByTime(100)
    body.value = longText('卸载前') + '\n\n未刷新尾帧'
    void rendered.value
    expect(vi.getTimerCount()).toBe(1)

    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('定稿后 renderMarkdown 的结果与流式完整解析完全一致', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const md = useMarkdown()
    const full = longText('最终结尾')
    let streamed = ''
    for (let i = 1; i <= 10; i++) {
      vi.setSystemTime(i * 100)
      streamed = md.renderMarkdownStreaming(full.slice(0, Math.floor(full.length * i / 10)), 'step-final')
    }
    vi.setSystemTime(2000)
    streamed = md.renderMarkdownStreaming(full, 'step-final')
    expect(streamed).toBe(md.renderMarkdown(full))
  })

  it('短正文不节流，逐拍都是最新解析', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()
    expect(renderMarkdownStreaming('你好**世界**', 'step-short')).toContain('<strong>世界</strong>')
    vi.setSystemTime(50)
    expect(renderMarkdownStreaming('你好**世界**，补充一句', 'step-short')).toContain('补充一句')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('换了另一条文本（不同 key 或非延续文本）立即解析，不串内容', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { renderMarkdownStreaming } = useMarkdown()

    renderMarkdownStreaming(longText('甲的结尾'), 'step-a')
    vi.setSystemTime(50)
    const otherByKey = renderMarkdownStreaming(longText('乙的结尾'), 'step-b')
    expect(otherByKey).toContain('乙的结尾')
    expect(otherByKey).not.toContain('甲的结尾')

    // 无 key 调用时同样兼容：不是上一条前缀立即解析
    vi.setSystemTime(500)
    renderMarkdownStreaming(longText('丙的结尾'))
    vi.setSystemTime(550)
    const otherNoKey = renderMarkdownStreaming('# 另一条消息\n\n完全不同的内容')
    expect(otherNoKey).toContain('完全不同的内容')
    expect(otherNoKey).not.toContain('丙的结尾')
  })

  it('系统时钟回拨时不卡在节流窗口内', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const { renderMarkdownStreaming } = useMarkdown()
    const base = longText('正常时间')
    renderMarkdownStreaming(base, 'step-clock')

    vi.setSystemTime(500)
    const html = renderMarkdownStreaming(base + '\n\n回拨后的内容', 'step-clock')
    expect(html).toContain('回拨后的内容')
  })
})
