/**
 * @vitest-environment jsdom
 *
 * 欢迎页 @ 锁定作用域：欢迎页还没有会话，@主机/@目录 的选择先攒在欢迎页，
 * 输入框顶部的作用域条要常驻显示；发送建会话时作用域随 handoff 带进新
 * 会话，发送后欢迎页清空、不残留到下一个新会话。
 *
 * AiComposer 本体用替身顶上：替身按 AiComposer 的真实接法渲染——有
 * sessionScope 才渲染 SessionScopeBar（update 回调 onScopeChange）、
 * @ 选中时经 onScopeChange(normalizeSessionScope(...)) 上交。条本体、
 * 规范化函数都是真家伙；存储层与旁路 composable 用假实现。
 * 另单独挂 SessionScopeBar 验主机 chip 的「名称 + 地址」文案。
 */
import { createApp, nextTick, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionScope } from '@sailfish/shared-types'
import zhCN from '../../i18n/locales/zh-CN'
import WelcomeChatComposer from '../WelcomeChatComposer.vue'
import SessionScopeBar from '../SessionScopeBar.vue'

const HOST = { id: 'sess-180', name: '做市-180', address: 'root@10.2.10.180:22' }
const HOST_SCOPE: SessionScope = { hosts: [HOST], directories: [] }

const hoisted = vi.hoisted(() => ({
  setPendingComposerHandoff: vi.fn(),
  createAssistantTab: vi.fn(() => 'tab-new'),
  draftScope: undefined as SessionScope | undefined,
}))

vi.mock('../../stores/config', () => ({
  useConfigStore: () => ({
    aiProfiles: [],
    activeAiProfileId: '',
    keyboardShortcuts: { voiceInput: '' },
    setActiveAiProfile: vi.fn(),
    markAgentOnboardingShown: vi.fn(async () => {}),
  }),
}))

vi.mock('../../stores/terminal', () => ({
  useTerminalStore: () => ({
    setWelcomeComposerDraft: vi.fn(),
    getWelcomeComposerDraft: () => ({ text: '', images: [], scope: hoisted.draftScope }),
    clearWelcomeComposerDraft: vi.fn(),
    createAssistantTab: hoisted.createAssistantTab,
    tabs: [],
    setAgentGoal: vi.fn(),
    transferUploadedDocs: vi.fn(),
    setPendingComposerHandoff: hoisted.setPendingComposerHandoff,
    markAssistantSkipOnboarding: vi.fn(),
    focusHubConversation: vi.fn(),
  }),
}))

vi.mock('../../stores/conversation-skills', () => ({
  useConversationSkillsStore: () => ({
    transferWelcomeSkills: () => [],
  }),
}))

vi.mock('../../composables/useDocumentUpload', async () => {
  const { ref } = await import('vue')
  return {
    useDocumentUpload: () => ({
      uploadedDocs: ref([]),
      parsingDocs: ref([]),
      isUploadingDocs: ref(false),
      removeUploadedDoc: vi.fn(),
      reorderUploadedDocs: vi.fn(),
      clearUploadedDocs: vi.fn(),
      formatFileSize: () => '0 B',
      handleDroppedFiles: vi.fn(),
    }),
  }
})

vi.mock('../../composables/useImageUpload', async () => {
  const { ref } = await import('vue')
  return {
    useImageUpload: () => ({
      pendingImages: ref([]),
      isProcessingImage: ref(false),
      handleDroppedImages: vi.fn(),
      removeImage: vi.fn(),
      clearImages: vi.fn(),
      loadPendingImages: vi.fn(),
      ensurePendingImagePaths: vi.fn(async () => {}),
      hasImages: () => false,
      hasVisionImages: () => false,
      dropVisionImages: vi.fn(),
      addImageDataUrl: vi.fn(async () => true),
    }),
  }
})

vi.mock('../../composables/useSpeechRecognition', async () => {
  const { ref } = await import('vue')
  return {
    SPEECH_PACK_NOT_INSTALLED: 'SPEECH_PACK_NOT_INSTALLED',
    useSpeechRecognition: () => ({
      isRecording: ref(false),
      isTranscribing: ref(false),
      isInitializing: ref(false),
      audioAvailable: ref(false),
      modelAvailable: ref(null),
      error: ref(null),
      refreshSpeechPackAvailability: vi.fn(async () => {}),
      startRecording: vi.fn(async () => {}),
      stopRecording: vi.fn(async () => null),
      cancelRecording: vi.fn(),
    }),
  }
})

vi.mock('../../composables/useApprovalUiState', async () => {
  const { ref } = await import('vue')
  return {
    useApprovalUiState: () => ({
      approvalUiState: ref('standard'),
      applyApprovalUiState: vi.fn(),
      showFreeModeConfirm: ref(false),
      confirmEnableFreeMode: vi.fn(),
      cancelFreeMode: vi.fn(),
    }),
  }
})

vi.mock('../AiComposer.vue', async () => {
  const { defineComponent, h } = await import('vue')
  const { normalizeSessionScope } = await import('@sailfish/shared-types')
  const { default: SessionScopeBarReal } = await import('../SessionScopeBar.vue')
  const Stub = defineComponent({
    name: 'AiComposerStub',
    inheritAttrs: false,
    props: {
      sessionScope: { type: Object, default: undefined },
      onScopeChange: { type: Function, default: undefined },
      submitMessage: { type: Function, default: undefined },
    },
    setup(props, { expose }) {
      expose({
        focusInput: () => {},
        getText: () => '',
        setText: () => {},
        appendText: () => {},
        refreshPlaceholder: () => {},
        submitPrepared: async () => {},
      })
      return () => [
        props.sessionScope
          ? h(SessionScopeBarReal, {
              scope: props.sessionScope,
              onUpdate: (s: SessionScope | undefined) =>
                (props.onScopeChange as ((s: SessionScope | undefined) => void) | undefined)?.(s),
            })
          : null,
        h(
          'button',
          {
            'data-testid': 'pick-host',
            onClick: () =>
              (props.onScopeChange as ((s: SessionScope | undefined) => void) | undefined)?.(
                normalizeSessionScope({ hosts: [HOST], directories: [] })
              ),
          },
          'pick-host'
        ),
        h(
          'button',
          {
            'data-testid': 'send',
            onClick: () =>
              (props.submitMessage as ((m: string) => Promise<void>) | undefined)?.('巡检做市商'),
          },
          'send'
        ),
      ]
    },
  })
  return { default: Stub }
})

let app: App | null = null
let host: HTMLElement | null = null

function mountWelcome() {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(WelcomeChatComposer, { active: true })
  app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
  app.mount(host)
}

const settle = async () => {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

const scopeBar = () => host?.querySelector('.session-scope-bar') ?? null
const byTestId = (id: string) =>
  host?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null

beforeEach(() => {
  hoisted.setPendingComposerHandoff.mockClear()
  hoisted.createAssistantTab.mockClear()
  hoisted.draftScope = undefined
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    config: { hasVisionCapability: async () => true },
  }
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

describe('欢迎页 @ 锁定作用域', () => {
  it('没选 @ 时不显示作用域条（与现状一致）', async () => {
    mountWelcome()
    await settle()
    expect(scopeBar()).toBeNull()
  })

  it('选 @主机 后作用域被设置，顶部作用域条出现且 chip 带名称与地址', async () => {
    mountWelcome()
    await settle()
    byTestId('pick-host')?.click()
    await settle()
    const bar = scopeBar()
    expect(bar).not.toBeNull()
    const chip = bar?.querySelector('.session-scope-chip')
    expect(chip?.textContent).toContain('做市-180')
    expect(chip?.textContent).toContain('root@10.2.10.180:22')
    expect(chip?.getAttribute('title')).toContain('做市-180')
    expect(chip?.getAttribute('title')).toContain('root@10.2.10.180:22')
  })

  it('首条消息建会话时作用域随 handoff 带入，发送后欢迎页作用域清空', async () => {
    mountWelcome()
    await settle()
    byTestId('pick-host')?.click()
    await settle()
    expect(scopeBar()).not.toBeNull()

    byTestId('send')?.click()
    await settle()
    expect(hoisted.createAssistantTab).toHaveBeenCalledTimes(1)
    expect(hoisted.setPendingComposerHandoff).toHaveBeenCalledTimes(1)
    const [tabId, payload] = hoisted.setPendingComposerHandoff.mock.calls[0]
    expect(tabId).toBe('tab-new')
    expect(payload.scope).toEqual(HOST_SCOPE)

    // 发送后不残留：条消失，再发一条 handoff 里不再带作用域
    expect(scopeBar()).toBeNull()
    byTestId('send')?.click()
    await settle()
    expect(hoisted.setPendingComposerHandoff).toHaveBeenCalledTimes(2)
    expect(hoisted.setPendingComposerHandoff.mock.calls[1][1].scope).toBeUndefined()
  })

  it('草稿里存过的作用域回到欢迎页时恢复显示', async () => {
    hoisted.draftScope = HOST_SCOPE
    mountWelcome()
    await settle()
    const bar = scopeBar()
    expect(bar).not.toBeNull()
    expect(bar?.textContent).toContain('root@10.2.10.180:22')
  })
})

describe('SessionScopeBar 主机 chip 文案', () => {
  function mountBar(scope: SessionScope) {
    host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp(SessionScopeBar, { scope })
    app.use(createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } }))
    app.mount(host)
  }

  it('主机 chip 显示名称 + 地址，title 给全串', async () => {
    mountBar(HOST_SCOPE)
    await settle()
    const chip = host?.querySelector('.session-scope-chip')
    expect(chip?.textContent).toContain('做市-180')
    expect(chip?.textContent).toContain('root@10.2.10.180:22')
    expect(chip?.getAttribute('title')).toBe('做市-180 · root@10.2.10.180:22')
  })

  it('名称缺省回填为地址时不重复显示', async () => {
    mountBar({ hosts: [{ id: 'h2', name: 'root@10.2.10.181:22', address: 'root@10.2.10.181:22' }], directories: [] })
    await settle()
    const label = host?.querySelector('.session-scope-chip-label')
    expect(label?.textContent?.match(/10\.2\.10\.181/g)).toHaveLength(1)
  })

  it('目录 chip 保持全路径，title 同为全路径', async () => {
    mountBar({ hosts: [], directories: ['/data/backup/ksmm'] })
    await settle()
    const chip = host?.querySelector('.session-scope-chip')
    expect(chip?.textContent).toContain('/data/backup/ksmm')
    expect(chip?.getAttribute('title')).toBe('/data/backup/ksmm')
  })
})
