/**
 * 对话里的全选与复制。
 *
 * 编辑菜单的全选会框住整个窗口。页面根上禁止选中，对话正文允许选中，
 * 输入框又是一块可编辑区。这种选区在 Electron 里读出来是空的，接着复制就什么都没有。
 * 对话里全选只框当前屏幕上的消息列表；输入框、终端、文件列表仍各自全选。
 */

export type SelectAllHost = 'text-control' | 'terminal' | 'files' | 'messages' | 'document'

export function selectAllHost(active: Element | null, hasMessages: boolean): SelectAllHost {
  if (active?.closest('.xterm')) return 'terminal'
  if (isPlainTextControl(active)) return 'text-control'
  if (active?.closest('.file-list, .file-pane')) return 'files'
  if (hasMessages) return 'messages'
  return 'document'
}

function isPlainTextControl(active: Element | null): boolean {
  if (!active) return false
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return true
  if (active instanceof HTMLElement && active.isContentEditable) return true
  return !!active.closest('[contenteditable="true"]')
}

/** 当前看得见的对话消息列表。藏起来的标签页不算。 */
export function visibleMessageList(): HTMLElement | null {
  const lists = document.querySelectorAll<HTMLElement>('.ai-messages')
  for (const el of lists) {
    const rect = el.getBoundingClientRect()
    if (rect.width > 1 && rect.height > 1) return el
  }
  return null
}

export function selectElementContents(el: HTMLElement): void {
  const selection = window.getSelection()
  if (!selection) return
  const range = document.createRange()
  range.selectNodeContents(el)
  selection.removeAllRanges()
  selection.addRange(range)
}

/** 输入框、多行输入、可编辑区：全选落在这块里面。 */
export function selectControlContents(active: Element): void {
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    active.select()
    return
  }
  const editable = active instanceof HTMLElement && active.isContentEditable
    ? active
    : active.closest<HTMLElement>('[contenteditable="true"]')
  editable?.focus()
  document.execCommand('selectAll')
}

/**
 * 全选把消息列表裹进一个更大的选区，但读出来没有字。
 * 选区的公共祖先在消息列表外面，消息列表又在这个祖先里面。
 */
export function coversMessagesWithEmptyText(
  collapsed: boolean,
  text: string,
  ancestor: Node | null,
  messages: HTMLElement,
): boolean {
  if (collapsed || text.length > 0 || !ancestor) return false
  const ancestorEl = ancestor instanceof Element ? ancestor : ancestor.parentElement
  if (!ancestorEl) return false
  return ancestorEl.contains(messages) && !messages.contains(ancestorEl)
}

export function isBrokenDocumentSelection(selection: Selection, messages: HTMLElement): boolean {
  if (selection.rangeCount === 0) return false
  const range = selection.getRangeAt(0)
  return coversMessagesWithEmptyText(
    selection.isCollapsed,
    selection.toString(),
    range.commonAncestorContainer,
    messages,
  )
}

/** 按浏览器选区规则取出可选文字（跳过 user-select: none），再把原来的选区放回去。 */
export function readSelectableText(root: HTMLElement): string {
  const selection = window.getSelection()
  if (!selection) return ''
  const saved: Range[] = []
  for (let i = 0; i < selection.rangeCount; i++) saved.push(selection.getRangeAt(i).cloneRange())
  const range = document.createRange()
  range.selectNodeContents(root)
  selection.removeAllRanges()
  selection.addRange(range)
  const text = selection.toString()
  selection.removeAllRanges()
  for (const item of saved) selection.addRange(item)
  return text
}
