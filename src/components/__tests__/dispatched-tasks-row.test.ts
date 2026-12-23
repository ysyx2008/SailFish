/**
 * @vitest-environment jsdom
 */
/** 侧栏里收起的那一行：写明是谁派的，用智能体自己的名字 */
import { createApp, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n, { setLocale } from '../../i18n'
import DispatchedTasksRow from '../DispatchedTasksRow.vue'

const configStub = vi.hoisted(() => ({ current: null as null | { agentName: string } }))
vi.mock('../../stores/config', () => ({ useConfigStore: () => configStub.current }))

const mounted: Array<() => void> = []

function renderRow(count: number, running: number, isActive = false) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(DispatchedTasksRow, { count, running, expanded: false, isActive }) })
  app.use(i18n)
  app.mount(host)
  mounted.push(() => { app.unmount(); host.remove() })
  return {
    current: () => host.querySelector('.dispatched-row')!.getAttribute('aria-current'),
    label: () => host.querySelector('.dispatched-label')!.textContent,
    hint: () => host.querySelector('.dispatched-row')!.getAttribute('title'),
  }
}

beforeEach(() => {
  configStub.current = reactive({ agentName: '' })
  setLocale('zh-CN')
})
afterEach(() => {
  while (mounted.length) mounted.pop()!()
  setLocale('zh-CN')
})

describe('DispatchedTasksRow', () => {
  it('没起名写默认名，起了名或改名后跟着变', async () => {
    const row = renderRow(3, 1)
    expect(row.label()).toBe('旗鱼派出的任务')
    expect(row.hint()).toBe('旗鱼派出的任务，共 3 个，1 个进行中')

    configStub.current!.agentName = '小蓝'
    await nextTick()
    expect(row.label()).toBe('小蓝派出的任务')
    expect(row.hint()).toBe('小蓝派出的任务，共 3 个，1 个进行中')
  })

  it('正在看的那条收在里面时，这一行标成当前', () => {
    expect(renderRow(2, 0, true).current()).toBe('true')
    expect(renderRow(2, 0).current()).toBeNull()
  })

  it('英文界面同样带名字', () => {
    setLocale('en-US')
    configStub.current!.agentName = 'Blue'
    const row = renderRow(2, 0)
    expect(row.label()).toBe('Tasks from Blue')
    expect(row.hint()).toBe('Tasks sent out by Blue: 2')
  })
})
