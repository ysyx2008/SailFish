/**
 * @vitest-environment jsdom
 */
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zhCN from '../../i18n/locales/zh-CN'
import type { SshSession } from '../../stores/config'
import type { SplitTarget } from '../../stores/terminal'
import SplitTargetPicker from '../SplitTargetPicker.vue'

const mockSessions = ref<SshSession[]>([])

vi.mock('../../stores/config', () => ({
  useConfigStore: () => ({
    get sshSessions() {
      return mockSessions.value
    },
  }),
}))

interface Harness {
  app: App
  host: HTMLElement
  confirmed: Array<{ direction: 'horizontal' | 'vertical'; target: SplitTarget }>
  cancelled: number
  visible: ReturnType<typeof ref<boolean>>
}

const mounted: Harness[] = []

function makeSession(partial: Partial<SshSession> & Pick<SshSession, 'id' | 'name' | 'host'>): SshSession {
  return {
    port: 22,
    username: 'root',
    authType: 'password',
    ...partial,
  } as SshSession
}

function mountPicker(sessions: SshSession[]): Harness {
  mockSessions.value = sessions
  const visible = ref(false)
  const confirmed: Harness['confirmed'] = []
  let cancelled = 0

  const host = document.createElement('div')
  document.body.appendChild(host)

  const app = createApp(defineComponent({
    setup() {
      return () => h(SplitTargetPicker, {
        visible: visible.value,
        defaultDirection: 'horizontal',
        onConfirm: (direction: 'horizontal' | 'vertical', target: SplitTarget) => {
          confirmed.push({ direction, target })
        },
        onCancel: () => {
          cancelled += 1
        },
      })
    },
  }))
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
  app.mount(host)

  const harness: Harness = {
    app,
    host,
    confirmed,
    get cancelled() { return cancelled },
    visible,
  }
  mounted.push(harness)
  return harness
}

afterEach(() => {
  while (mounted.length > 0) {
    const h = mounted.pop()!
    h.app.unmount()
    h.host.remove()
  }
  mockSessions.value = []
})

describe('SplitTargetPicker 主机搜索与键盘确认', () => {
  const sampleSessions = [
    makeSession({ id: 's-name', name: '10.0 备份节点', host: '192.168.1.9' }),
    makeSession({ id: 's-ip', name: '核心网关', host: '10.0.10.2' }),
  ]

  it('打开后未输入搜索词直接按回车，默认仍连本地终端', async () => {
    const picker = mountPicker(sampleSessions)
    picker.visible.value = true
    await nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(picker.confirmed).toEqual([{ direction: 'horizontal', target: { kind: 'local' } }])
  })

  it('输入 IP 前缀后按回车，自动连上排序第一的 SSH 主机而非本地终端', async () => {
    const picker = mountPicker(sampleSessions)
    picker.visible.value = true
    await nextTick()

    const input = document.body.querySelector<HTMLInputElement>('.picker-search-input')!
    input.value = '10.0'
    input.dispatchEvent(new Event('input'))
    await nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    // IP 前缀命中的 s-ip（10.0.10.2）排序优先于仅名称命中的 s-name
    expect(picker.confirmed).toEqual([
      { direction: 'horizontal', target: { kind: 'ssh', sessionId: 's-ip' } },
    ])
  })

  it('搜索无命中时禁用确认且按回车不会误连本地终端，手动点选本地终端后仍可确认', async () => {
    const picker = mountPicker(sampleSessions)
    picker.visible.value = true
    await nextTick()

    const input = document.body.querySelector<HTMLInputElement>('.picker-search-input')!
    input.value = '172.16.99.'
    input.dispatchEvent(new Event('input'))
    await nextTick()

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('.picker-btn-confirm')!
    expect(confirmBtn.disabled).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(picker.confirmed).toEqual([])

    const localBtn = document.body.querySelector<HTMLButtonElement>('.picker-target-item')!
    localBtn.click()
    await nextTick()
    expect(confirmBtn.disabled).toBe(false)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(picker.confirmed).toEqual([{ direction: 'horizontal', target: { kind: 'local' } }])
  })

  it('输入法组词期间（isComposing）按回车和 Esc 不误触发确认或关闭', async () => {
    const picker = mountPicker(sampleSessions)
    picker.visible.value = true
    await nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
    expect(picker.confirmed).toEqual([])
    expect(picker.cancelled).toBe(0)
  })
})
