/**
 * @vitest-environment jsdom
 */
/** 联络的回执行：任务名可以单独点开，点它不会顺带展开这一行 */
import { createApp, h, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zhCN from '../../i18n/locales/zh-CN'
import ProcessTurnFold from '../ProcessTurnFold.vue'
import type { ProcessFoldView } from '../../utils/process-fold'

const mounted: Array<() => void> = []
afterEach(() => { while (mounted.length) mounted.pop()!() })

function render(receiptEvents: ProcessFoldView['receiptEvents'], expanded = false) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const onToggle = vi.fn()
  const onOpenTask = vi.fn()
  const fold: ProcessFoldView = { id: 'f', counts: {}, live: false, thinkingOnly: false, stepIds: [], desk: true, receiptEvents }
  const app = createApp({ render: () => h(ProcessTurnFold, { fold, expanded, onToggle, onOpenTask }) })
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
  app.mount(host)
  mounted.push(() => { app.unmount(); host.remove() })
  const row = host.querySelector<HTMLElement>('.process-fold__row')!
  return { host, row, onToggle, onOpenTask }
}

describe('ProcessTurnFold 回执行', () => {
  it('点任务名打开那个任务，不展开；点行内别处才展开', () => {
    const { row, onToggle, onOpenTask } = render([{ taskId: 'assistant-1', title: '查日志', status: 'completed' }])
    expect(row.textContent).toContain('任务「查日志」已完成')
    expect(row.textContent).toContain('已处理回执')

    row.querySelector<HTMLElement>('.process-fold__task')!.click()
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'assistant-1' }))
    expect(onToggle).not.toHaveBeenCalled()

    row.click()
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('几个任务一起回来：展开后逐条列出，各自能点开', async () => {
    const { host, row, onOpenTask } = render([
      { taskId: 'a', title: '甲', status: 'completed' },
      { taskId: 'b', title: '乙', status: 'failed' },
    ], true)
    await nextTick()
    expect(row.textContent).toContain('「甲」等 2 个任务有了新进展')
    const events = Array.from(host.querySelectorAll('.process-fold__event'))
    expect(events.map(el => el.textContent?.trim())).toEqual(['任务「甲」已完成', '任务「乙」失败了'])
    events[1].querySelector<HTMLElement>('.process-fold__task')!.click()
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'b' }))
  })

  it('旧记录没存是哪个任务：没有可点的名字', () => {
    const { host, row } = render(undefined)
    expect(row.textContent).toContain('处理了任务回执')
    expect(host.querySelector('.process-fold__task')).toBeNull()
  })
})
