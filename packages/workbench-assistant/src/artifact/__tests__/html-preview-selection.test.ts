// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  hostBoxFromGuest,
  htmlPreviewSelectionGuestScript,
  installHtmlPreviewSelectionGuest,
  isHtmlFilePreviewSelectionEnabled,
  parseHtmlPreviewSelectionReport
} from '../domain/html-preview-selection'

function selectIn(root: HTMLElement, text: string): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Text | null = null
  let idx = -1
  while (walker.nextNode()) {
    const current = walker.currentNode as Text
    const found = current.data.indexOf(text)
    if (found >= 0) {
      node = current
      idx = found
      break
    }
  }
  if (!node || idx < 0) throw new Error(`text not found: ${text}`)
  const range = document.createRange()
  range.setStart(node, idx)
  range.setEnd(node, idx + text.length)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

describe('html-preview-selection', () => {
  it('HTML 与 PPT 预览均开放划选', () => {
    expect(isHtmlFilePreviewSelectionEnabled({ isPptPreview: true })).toBe(true)
    expect(isHtmlFilePreviewSelectionEnabled({ isPptPreview: false })).toBe(true)
  })

  it('parse 只收合法报告，并保留 domPaths 与 snapshot', () => {
    expect(parseHtmlPreviewSelectionReport(null)).toBeNull()
    expect(parseHtmlPreviewSelectionReport({ kind: 'click' })).toBeNull()
    expect(parseHtmlPreviewSelectionReport({
      kind: 'mouseup',
      excerpt: '  hello\u00a0world  ',
      box: { left: 1, top: 2, right: 10, bottom: 20 },
      domPaths: ['/slide[4]', '  '],
      snapshot: {
        excerpt: 'hello world',
        domPaths: ['/slide[4]'],
        startPath: '/slide[4]',
        atStart: false,
        atEnd: false,
        prefix: 'pre ',
        suffix: ' suf'
      }
    })).toEqual({
      kind: 'mouseup',
      excerpt: 'hello world',
      box: { left: 1, top: 2, right: 10, bottom: 20 },
      domPaths: ['/slide[4]'],
      snapshot: {
        excerpt: 'hello world',
        domPaths: ['/slide[4]'],
        startPath: '/slide[4]',
        atStart: false,
        atEnd: false,
        prefix: 'pre ',
        suffix: ' suf'
      }
    })
  })

  it('hostBoxFromGuest 按缩放换算到宿主', () => {
    expect(hostBoxFromGuest(
      { left: 10, top: 20, right: 50, bottom: 40 },
      { left: 100, top: 200 },
      2
    )).toEqual({ left: 120, top: 240, right: 200, bottom: 280 })
  })

  it('注入脚本是自包含 IIFE', () => {
    const src = htmlPreviewSelectionGuestScript()
    expect(src.startsWith('(')).toBe(true)
    expect(src).toContain('__sfArtifactGuest')
    expect(src).not.toContain('import ')
  })

  it('客页划选后报告摘录与路径，钉住与重载后可恢复修改内容并在删除后清空', () => {
    const posts: unknown[] = []
    const w = window as Window & {
      __sfArtifactHost?: { post: (d: unknown) => void }
      __sfArtifactGuest?: { handle: (cmd: unknown) => void }
    }
    w.__sfArtifactHost = { post: (d) => { posts.push(d) } }
    document.body.innerHTML =
      '<div class="slide-card" data-slide="4" data-path="/slide[4]"><p>开头文字 删掉这行字 结尾文字</p></div>'
    installHtmlPreviewSelectionGuest()
    selectIn(document.body, '删掉这行字')
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }))
    const report = parseHtmlPreviewSelectionReport(posts.at(-1))
    expect(report).toMatchObject({
      kind: 'mouseup',
      excerpt: '删掉这行字',
      domPaths: ['/slide[4]']
    })
    expect(report?.snapshot).toBeTruthy()

    w.__sfArtifactGuest?.handle({ op: 'pin' })
    expect(document.querySelector('.sf-doc-sticky-mark')?.textContent).toBe('删掉这行字')

    // 模拟 AI 修改该行后重载恢复
    document.body.innerHTML =
      '<div class="slide-card" data-slide="4" data-path="/slide[4]"><p>开头文字 改后的新文字 结尾文字</p></div>'
    w.__sfArtifactGuest?.handle({ op: 'restore', snapshot: report?.snapshot })
    expect(document.querySelector('.sf-doc-sticky-mark')?.textContent).toBe('改后的新文字')
    expect(parseHtmlPreviewSelectionReport(posts.at(-1))).toMatchObject({
      kind: 'restored',
      excerpt: '改后的新文字',
      domPaths: ['/slide[4]']
    })

    // 模拟 AI 删除该行后重载清空
    document.body.innerHTML =
      '<div class="slide-card" data-slide="4" data-path="/slide[4]"><p>开头文字  结尾文字</p></div>'
    w.__sfArtifactGuest?.handle({ op: 'restore', snapshot: report?.snapshot })
    expect(document.querySelector('.sf-doc-sticky-mark')).toBeNull()
    expect(parseHtmlPreviewSelectionReport(posts.at(-1))).toMatchObject({
      kind: 'restored',
      excerpt: ''
    })

    w.__sfArtifactGuest?.handle({ op: 'clear' })
    document.body.innerHTML = ''
  })
})
