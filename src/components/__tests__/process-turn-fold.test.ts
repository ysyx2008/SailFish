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

function renderFold(fold: ProcessFoldView, expanded = false) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const onToggle = vi.fn()
  const onOpenTask = vi.fn()
  const app = createApp({ render: () => h(ProcessTurnFold, { fold, expanded, onToggle, onOpenTask }) })
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
  app.mount(host)
  mounted.push(() => { app.unmount(); host.remove() })
  const row = host.querySelector<HTMLElement>('.process-fold__row')!
  return { host, row, onToggle, onOpenTask }
}

function render(receiptEvents: ProcessFoldView['receiptEvents'], expanded = false, relayedMessages?: ProcessFoldView['relayedMessages']) {
  return renderFold({ id: 'f', counts: {}, live: false, thinkingOnly: false, stepIds: [], desk: true, receiptEvents, relayedMessages }, expanded)
}

describe('ProcessTurnFold 回执行', () => {
  it('点任务名打开那个任务，不展开；点行内别处才展开', () => {
    const { row, onToggle, onOpenTask } = render([{ taskId: 'assistant-1', title: '查日志', status: 'completed' }])
    expect(row.textContent).toContain('任务「查日志」已完成')
    expect(row.textContent).not.toContain('已处理回执')

    const live = renderFold({
      id: 'f-live',
      counts: {},
      live: true,
      thinkingOnly: false,
      stepIds: [],
      desk: true,
      receiptEvents: [{ taskId: 'assistant-1', title: '查日志', status: 'completed' }],
    })
    expect(live.row.textContent).toContain('正在处理')
    expect(live.row.textContent).not.toContain('回执')

    row.querySelector<HTMLElement>('.task-receipt__task')!.click()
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
    events[1].querySelector<HTMLElement>('.task-receipt__task')!.click()
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'b' }))
  })

  it('旧记录没存是哪个任务：没有可点的名字', () => {
    const { host, row } = render(undefined)
    expect(row.textContent).toContain('处理了任务回执')
    expect(host.querySelector('.task-receipt__task')).toBeNull()
  })

  const mail = { id: 'm1', source: 'watch' as const, name: '邮件盯梢', text: '房东来信', sentAt: 1 }

  it('关切的消息：行里写是谁发的；点开就是原文', async () => {
    const closed = render(undefined, false, [mail])
    expect(closed.host.textContent).not.toContain('房东来信')
    const { host, row } = render(undefined, true, [mail])
    await nextTick()
    expect(row.textContent).toContain('关切「邮件盯梢」有新消息')
    expect(row.textContent).not.toContain('已处理')
    expect(row.textContent).not.toContain('回执')
    expect(host.textContent).toContain('房东来信')
    expect(host.querySelectorAll('.relayed-line')).toHaveLength(1)
  })

  it('几条一起到：展开后每条写明是谁发的', async () => {
    const { host } = render(undefined, true, [mail, { ...mail, id: 'm2', name: '快递跟踪', text: '到柜了' }])
    await nextTick()
    expect(host.textContent).toContain('关切「快递跟踪」有新消息')
    expect(host.textContent).toContain('到柜了')
  })

  it('任务回执和消息一起处理：写回执，再补一句另有几条', () => {
    const { row } = render([{ taskId: 'a', title: '甲', status: 'completed' }], false, [mail, { ...mail, id: 'm2' }])
    expect(row.textContent).toContain('任务「甲」已完成')
    expect(row.textContent).toContain('另有 2 条新消息')
  })

  it('回执轮 asking 后的 0ms 承接行：显示流光等待提示与转环', () => {
    const { row } = renderFold({
      id: 'fold_after_ask1',
      counts: {},
      live: true,
      liveText: '继续处理中…',
      waitingHint: true,
      thinkingOnly: true,
      stepIds: [],
      desk: true,
      deskContinue: true,
    })
    const label = row.querySelector('.process-fold__label')!
    expect(label.textContent).toBe('继续处理中…')
    expect(label.classList.contains('is-waiting-hint')).toBe(true)
    expect(row.querySelector('.process-fold__spinner')).not.toBeNull()
  })

  it('回执轮 asking 后进入真实步骤：保持克制文案，不播报内心思考也不流光', () => {
    const { row } = renderFold({
      id: 'fold_after_ask1',
      counts: { command: 1 },
      live: true,
      liveText: '我心里正在盘算下一步',
      waitingHint: false,
      thinkingOnly: false,
      stepIds: ['t1'],
      desk: true,
      deskContinue: true,
    })
    const label = row.querySelector('.process-fold__label')!
    expect(label.textContent).toBe('正在继续处理')
    expect(row.textContent).not.toContain('我心里正在盘算下一步')
    expect(label.classList.contains('is-waiting-hint')).toBe(false)
    expect(row.querySelector('.process-fold__spinner')).not.toBeNull()
  })

  it('回执轮 asking 后续处理收尾：原地定格为已处理与动作摘要', () => {
    const { row } = renderFold({
      id: 'fold_after_ask1',
      counts: { command: 2 },
      live: false,
      thinkingOnly: false,
      durationMs: 3000,
      stepIds: ['t1', 't2'],
      desk: true,
      deskContinue: true,
    })
    expect(row.textContent).toContain('已处理')
    expect(row.textContent).toContain('跑了 2 条命令')
    expect(row.textContent).toContain('3 秒')
    expect(row.querySelector('.process-fold__spinner')).toBeNull()
    expect(row.querySelector('.process-fold__chevron')).not.toBeNull()
  })
})
