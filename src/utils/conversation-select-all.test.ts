// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  coversMessagesWithEmptyText,
  isBrokenDocumentSelection,
  readSelectableText,
  selectAllHost,
  selectElementContents,
} from './conversation-select-all'

function mount(): { messages: HTMLElement; editor: HTMLElement } {
  document.body.innerHTML = `
    <div class="ai-messages" style="height:200px;width:200px"><p>对话甲</p><p>对话乙</p></div>
    <div id="editor" contenteditable="true">草稿</div>
    <textarea class="xterm-helper-textarea"></textarea>
    <div class="xterm"><textarea id="term"></textarea></div>
    <div class="file-list" tabindex="0"><div class="row">a.txt</div></div>
    <input id="field" value="密钥" />
  `
  return {
    messages: document.querySelector('.ai-messages') as HTMLElement,
    editor: document.getElementById('editor') as HTMLElement,
  }
}

describe('全选落点', () => {
  it('终端、输入框、可编辑区、文件列表、对话各走各的', () => {
    mount()
    expect(selectAllHost(document.querySelector('.xterm textarea'), true)).toBe('terminal')
    expect(selectAllHost(document.getElementById('field'), true)).toBe('text-control')
    expect(selectAllHost(document.getElementById('editor'), true)).toBe('text-control')
    expect(selectAllHost(document.querySelector('.file-list'), true)).toBe('files')
    expect(selectAllHost(document.body, true)).toBe('messages')
    expect(selectAllHost(document.body, false)).toBe('document')
    expect(selectAllHost(null, true)).toBe('messages')
  })
})

describe('全选裹住消息列表但读不出字', () => {
  it('选区在消息列表外面、文字为空，判定为坏掉的全选', () => {
    const { messages } = mount()
    expect(coversMessagesWithEmptyText(false, '', document.body, messages)).toBe(true)
    expect(coversMessagesWithEmptyText(false, '对话甲', document.body, messages)).toBe(false)
    expect(coversMessagesWithEmptyText(true, '', document.body, messages)).toBe(false)
    expect(coversMessagesWithEmptyText(false, '', messages, messages)).toBe(false)
  })

  it('选区的公共祖先在消息列表里面时，不算坏掉的全选', () => {
    const { messages } = mount()
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(messages.querySelector('p')!)
    selection.removeAllRanges()
    selection.addRange(range)
    expect(isBrokenDocumentSelection(selection, messages)).toBe(false)
  })

  it('框住消息列表能读出对话文字', () => {
    const { messages } = mount()
    selectElementContents(messages)
    expect(window.getSelection()?.toString()).toContain('对话甲')
    expect(readSelectableText(messages)).toContain('对话乙')
    expect(window.getSelection()?.toString()).toContain('对话甲')
  })
})
