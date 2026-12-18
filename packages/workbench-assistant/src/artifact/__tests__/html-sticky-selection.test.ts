// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  applyStickyMarks,
  captureSelectionSnapshot,
  clearStickyMarks,
  extractDataPathsFromRange,
  findHighlightTargets,
  overlayRectsForRange,
  rangeFromExcerpt,
  excerptFromRange,
  rangeInsideRoot,
  restoreSelectionRangeFromSnapshot,
  shouldKeepDocumentSelection,
  STICKY_MARK_CLASS,
  textSlicesInRange
} from '../domain/html-sticky-selection'

function selectIn(root: HTMLElement, text: string): Selection {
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
  if (!sel) throw new Error('no selection')
  sel.removeAllRanges()
  sel.addRange(range)
  return sel
}

describe('html-sticky-selection', () => {
  it('rangeInsideRoot 取出根内选区', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello world paragraph</p>'
    document.body.appendChild(root)
    const sel = selectIn(root, 'Hello')
    const range = rangeInsideRoot(root, sel)
    expect(range).toBeTruthy()
    expect(excerptFromRange(range!)).toBe('Hello')
    root.remove()
  })

  it('选区在根外时返回 null', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>inside</p>'
    const outside = document.createElement('div')
    outside.textContent = 'outside'
    document.body.appendChild(root)
    document.body.appendChild(outside)
    const sel = selectIn(outside, 'outside')
    expect(rangeInsideRoot(root, sel)).toBeNull()
    root.remove()
    outside.remove()
  })

  it('折叠选区或空白选区返回 null', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>   </p>'
    document.body.appendChild(root)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    expect(rangeInsideRoot(root, sel ?? null)).toBeNull()
    root.remove()
  })

  it('excerptFromRange 把不间断空格收成普通空格', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>foo\u00a0bar</p>'
    document.body.appendChild(root)
    const sel = selectIn(root, 'foo\u00a0bar')
    const range = rangeInsideRoot(root, sel)
    expect(excerptFromRange(range!)).toBe('foo bar')
    root.remove()
  })

  it('applyStickyMarks 在字上钉高亮，clear 后还原', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello world</p>'
    document.body.appendChild(root)
    const sel = selectIn(root, 'Hello')
    const range = rangeInsideRoot(root, sel)!
    applyStickyMarks(root, range)
    const marks = root.querySelectorAll(`.${STICKY_MARK_CLASS}`)
    expect(marks.length).toBe(1)
    expect(marks[0].textContent).toBe('Hello')
    expect(root.textContent).toBe('Hello world')
    clearStickyMarks(root)
    expect(root.querySelectorAll(`.${STICKY_MARK_CLASS}`).length).toBe(0)
    expect(root.textContent).toBe('Hello world')
    root.remove()
  })

  it('跨段落选区会钉多段 mark', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>AAA</p><p>BBB</p>'
    document.body.appendChild(root)
    const first = root.querySelector('p')!.firstChild as Text
    const second = root.querySelectorAll('p')[1].firstChild as Text
    const range = document.createRange()
    range.setStart(first, 1)
    range.setEnd(second, 2)
    expect(textSlicesInRange(range).length).toBe(2)
    applyStickyMarks(root, range)
    const marks = [...root.querySelectorAll(`.${STICKY_MARK_CLASS}`)]
    expect(marks.map(m => m.textContent).join('')).toBe('AABB')
    clearStickyMarks(root)
    expect(root.textContent).toBe('AAABBB')
    root.remove()
  })

  it('rangeFromExcerpt 按原文找回选区', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello world paragraph</p>'
    document.body.appendChild(root)
    const range = rangeFromExcerpt(root, 'world')
    expect(range).toBeTruthy()
    expect(excerptFromRange(range!)).toBe('world')
    applyStickyMarks(root, range)
    expect(root.querySelector(`.${STICKY_MARK_CLASS}`)?.textContent).toBe('world')
    root.remove()
  })

  it('overlayRectsForRange 相对 host 换算', () => {
    const host = document.createElement('div')
    const range = document.createRange()
    host.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 100, height: 80, right: 110, bottom: 100, x: 10, y: 20, toJSON() {} }) as DOMRect
    range.getClientRects = () =>
      ([{ left: 15, top: 30, width: 40, height: 16, right: 55, bottom: 46, x: 15, y: 30, toJSON() {} }] as unknown as DOMRectList)
    expect(overlayRectsForRange(range, host)).toEqual([
      { left: 5, top: 10, width: 40, height: 16 }
    ])
  })

  it('extractDataPathsFromRange 提取选区覆盖的 data-path 并规范 /table[N] 为 /tbl[N]', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p data-path="/body/p[2]"><span>第一段甲方</span></p><table><tr data-path="/body/table[1]/tr[2]"><td data-path="/body/table[1]/tr[2]/tc[1]">单元格内容</td></tr></table>'
    document.body.appendChild(root)
    const pText = root.querySelector('span')!.firstChild as Text
    const tdText = root.querySelector('td')!.firstChild as Text
    const range = document.createRange()
    range.setStart(pText, 1)
    range.setEnd(tdText, 3)
    expect(extractDataPathsFromRange(root, range)).toEqual([
      '/body/p[2]',
      '/body/tbl[1]/tr[2]/tc[1]'
    ])
    root.remove()
  })

  it('findHighlightTargets 支持精确路径、/tbl 与 /table 互认及文本回退', () => {
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = '<p data-path="/body/p[1]">合同正文第一条</p><table data-path="/body/table[1]"><tr data-path="/body/table[1]/tr[2]"><td data-path="/body/table[1]/tr[2]/tc[2]">150 万元</td></tr></table>'
    const byTbl = findHighlightTargets(doc, ['/body/tbl[1]/tr[2]/tc[2]'])
    expect(byTbl).toHaveLength(1)
    expect(byTbl[0].textContent).toBe('150 万元')

    const byFallback = findHighlightTargets(doc, ['/body/p[@paraId=00001]'], ['合同正文第一条'])
    expect(byFallback).toHaveLength(1)
    expect(byFallback[0].getAttribute('data-path')).toBe('/body/p[1]')
  })

  it('局部文本被修改后按 data-path 与前后文锚点精准保留新内容选区', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[1]"><span>第一条：原合同总价为人民币</span><span>壹拾万元整</span><span>，按季度结算。</span></p>'
    const targetSpan = oldDoc.body.querySelectorAll('span')[1].firstChild as Text
    const range = oldDoc.createRange()
    range.setStart(targetSpan, 0)
    range.setEnd(targetSpan, targetSpan.data.length)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)
    expect(snapshot).toBeTruthy()
    expect(snapshot?.excerpt).toBe('壹拾万元整')

    // 模拟原地替换 + 修改样式
    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[1]"><span>第一条：原合同总价为人民币</span><strong style="color:red">贰拾伍万元整</strong><span>，按季度结算。</span></p>'
    const restored = restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)
    expect(restored).toBeTruthy()
    expect(excerptFromRange(restored!)).toBe('贰拾伍万元整')
    applyStickyMarks(newDoc.body, restored)
    expect(newDoc.body.querySelector(`.${STICKY_MARK_CLASS}`)?.textContent).toBe('贰拾伍万元整')
  })

  it('局部文本改出 Word 修订标记（track-del + track-ins）时同时包住修订范围', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[1]">第一条：原合同总价为人民币壹拾万元整，按季度结算。</p>'
    const pText = oldDoc.body.querySelector('p')!.firstChild as Text
    const start = pText.data.indexOf('壹拾万元整')
    const range = oldDoc.createRange()
    range.setStart(pText, start)
    range.setEnd(pText, start + '壹拾万元整'.length)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)

    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[1]"><span>第一条：原合同总价为人民币</span><span class="track-del">壹拾万元整</span><span class="track-ins"><span>壹拾贰万元整</span></span><span>，按季度结算。</span></p>'
    const restored = restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)
    expect(restored).toBeTruthy()
    expect(excerptFromRange(restored!)).toBe('壹拾万元整壹拾贰万元整')
    applyStickyMarks(newDoc.body, restored)
    const markedText = [...newDoc.body.querySelectorAll(`.${STICKY_MARK_CLASS}`)].map(n => n.textContent).join('')
    expect(markedText).toBe('壹拾万元整壹拾贰万元整')
  })

  it('整段全选被大幅改写后仍保留该段选中效果', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[2]">第二条：乙方应在五个工作日内交付。</p><p data-path="/body/p[3]">第三条：双方严格保密。</p>'
    const p2 = oldDoc.body.querySelector('[data-path="/body/p[2]"]')!
    const range = oldDoc.createRange()
    range.selectNodeContents(p2)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)

    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[2]">第二条：乙方须于收到书面通知起三个工作日内完成部署与验收培训。</p><p data-path="/body/p[3]">第三条：双方严格保密。</p>'
    const restored = restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)
    expect(restored).toBeTruthy()
    expect(excerptFromRange(restored!)).toBe('第二条：乙方须于收到书面通知起三个工作日内完成部署与验收培训。')
  })

  it('跨段落选区刷新后保留跨段高亮', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[1]">第一段内容</p><p data-path="/body/p[2]">第二段内容</p>'
    const p1Text = oldDoc.body.querySelector('[data-path="/body/p[1]"]')!.firstChild as Text
    const p2Text = oldDoc.body.querySelector('[data-path="/body/p[2]"]')!.firstChild as Text
    const range = oldDoc.createRange()
    range.setStart(p1Text, 0)
    range.setEnd(p2Text, p2Text.data.length)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)

    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[1]">改写后的第一段</p><p data-path="/body/p[2]">改写后的第二段</p>'
    const restored = restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)
    expect(restored).toBeTruthy()
    applyStickyMarks(newDoc.body, restored)
    const markedText = [...newDoc.body.querySelectorAll(`.${STICKY_MARK_CLASS}`)].map(n => n.textContent).join('')
    expect(markedText).toBe('改写后的第一段改写后的第二段')
  })

  it('选中片段被彻底删除（前后文紧贴）时清除选中返回 null', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[1]">保留前半句待删除片段保留后半句</p>'
    const pText = oldDoc.body.querySelector('p')!.firstChild as Text
    const start = pText.data.indexOf('待删除片段')
    const range = oldDoc.createRange()
    range.setStart(pText, start)
    range.setEnd(pText, start + '待删除片段'.length)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)

    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[1]">保留前半句保留后半句</p>'
    expect(restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)).toBeNull()
  })

  it('整段被删除且下一段顶上同一 data-path 序号时识别删除并返回 null', () => {
    const oldDoc = document.implementation.createHTMLDocument('old')
    oldDoc.body.innerHTML = '<p data-path="/body/p[2]">第二条：待删除条款内容</p><p data-path="/body/p[3]">第三条：保密条款原文</p>'
    const p2 = oldDoc.body.querySelector('[data-path="/body/p[2]"]')!
    const range = oldDoc.createRange()
    range.selectNodeContents(p2)
    const snapshot = captureSelectionSnapshot(oldDoc.body, range)

    // p[2] 被删后，原 p[3] 顶替成了新的 /body/p[2]
    const newDoc = document.implementation.createHTMLDocument('new')
    newDoc.body.innerHTML = '<p data-path="/body/p[2]">第三条：保密条款原文</p>'
    expect(restoreSelectionRangeFromSnapshot(newDoc, newDoc.body, snapshot)).toBeNull()
  })

  it('shouldKeepDocumentSelection 仅在同一文档与文件下保留', () => {
    expect(shouldKeepDocumentSelection(
      { artifactId: 'a1', filePath: '/tmp/a.docx' },
      { artifactId: 'a1', filePath: '/tmp/a.docx' }
    )).toBe(true)
    expect(shouldKeepDocumentSelection(
      { artifactId: 'a1', filePath: '/tmp/a.docx' },
      { artifactId: 'a2', filePath: '/tmp/b.docx' }
    )).toBe(false)
    expect(shouldKeepDocumentSelection(
      undefined,
      { artifactId: 'a1', filePath: '/tmp/a.docx' }
    )).toBe(false)
  })
})
