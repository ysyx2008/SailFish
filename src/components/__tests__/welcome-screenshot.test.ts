/**
 * @vitest-environment jsdom
 *
 * 欢迎页加号菜单的「截图」入口：欢迎页把抓屏回调传给 AiComposer 后，
 * 菜单里要出现「截图」（排在添加技能之后），点了走与 AiPanel
 * 同一份抓屏流程，确认后图片进欢迎页自己的待发送图片区。
 *
 * AiComposer 本体用替身顶上：替身按 AiComposer 的真实接法渲染
 * ComposerAddMenu（showScreenshot 由 captureScreenshot 是否传入决定、
 * 点截图项回调该 prop）；菜单本体与抓屏流程都是真家伙。
 * 存储层与文档/语音等旁路 composable 用假实现，图片上传只留加图入口做探针。
 */
import { createApp, nextTick, type App } from 'vue'
import { createI18n } from 'vue-i18n'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zhCN from '../../i18n/locales/zh-CN'
import WelcomeChatComposer from '../WelcomeChatComposer.vue'

const hoisted = vi.hoisted(() => ({
  addImageDataUrl: vi.fn(async () => true),
  captureInteractive: vi.fn(),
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
    getWelcomeComposerDraft: () => ({ text: '', images: [] }),
    clearWelcomeComposerDraft: vi.fn(),
    createAssistantTab: () => 'tab-new',
    tabs: [],
    setAgentGoal: vi.fn(),
    transferUploadedDocs: vi.fn(),
    setPendingComposerHandoff: vi.fn(),
    markAssistantSkipOnboarding: vi.fn(),
    focusHubConversation: vi.fn(),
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
      addImageDataUrl: hoisted.addImageDataUrl,
    }),
  }
})

vi.mock('../../composables/useSpeechRecognition', async () => {
  const { ref } = await import('vue')
  return {
    SPEECH_PACK_NOT_INSTALLED: 'SPEECH_PACK_NOT_INSTALLED',
    MAX_RECORDING_DURATION_SEC: 60,
    useSpeechRecognition: () => ({
      isRecording: ref(false),
      recordingDuration: ref(0),
      maxRecordingDuration: 60,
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
  const { default: ComposerAddMenu } = await import('../ComposerAddMenu.vue')
  const Stub = defineComponent({
    name: 'AiComposerStub',
    inheritAttrs: false,
    props: {
      captureScreenshot: { type: Function, default: undefined },
    },
    setup(props, { expose }) {
      const anchor = document.createElement('button')
      document.body.appendChild(anchor)
      expose({
        focusInput: () => {},
        getText: () => '',
        setText: () => {},
        appendText: () => {},
        refreshPlaceholder: () => {},
        submitPrepared: async () => {},
      })
      return () =>
        h(ComposerAddMenu, {
          open: true,
          anchor,
          showScreenshot: !!props.captureScreenshot,
          onClose: () => {},
          onAttach: () => {},
          onSkill: () => {},
          onScreenshot: () => {
            ;(props.captureScreenshot as (() => void) | undefined)?.()
          },
        })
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

const menuItems = () =>
  Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))

const settle = async () => {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

beforeEach(() => {
  hoisted.addImageDataUrl.mockClear()
  hoisted.captureInteractive.mockReset()
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    screenshot: { captureInteractive: hoisted.captureInteractive },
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

describe('欢迎页截图入口', () => {
  it('加号菜单里有「截图」，排在添加技能之后', async () => {
    mountWelcome()
    await settle()
    expect(menuItems().map((el) => el.textContent?.trim())).toEqual(['添加文件', '添加技能', '截图'])
  })

  it('点「截图」走抓屏，确认后图片进欢迎页待发送图片区', async () => {
    hoisted.captureInteractive.mockResolvedValue({
      success: true,
      dataUrl: 'data:image/png;base64,AAA',
      width: 800,
      height: 600,
    })
    mountWelcome()
    await settle()
    menuItems()[2].click()
    await settle()
    expect(hoisted.captureInteractive).toHaveBeenCalledTimes(1)
    expect(hoisted.addImageDataUrl).toHaveBeenCalledTimes(1)
    const [dataUrl, name, width, height] = hoisted.addImageDataUrl.mock.calls[0]
    expect(dataUrl).toBe('data:image/png;base64,AAA')
    expect(name).toMatch(/^screenshot-\d{8}-\d{6}\.png$/)
    expect(width).toBe(800)
    expect(height).toBe(600)
  })

  it('抓屏取消时不加图', async () => {
    hoisted.captureInteractive.mockResolvedValue({ success: false, cancelled: true })
    mountWelcome()
    await settle()
    menuItems()[2].click()
    await settle()
    expect(hoisted.captureInteractive).toHaveBeenCalledTimes(1)
    expect(hoisted.addImageDataUrl).not.toHaveBeenCalled()
  })
})
