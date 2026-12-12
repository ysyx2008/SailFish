/**
 * 微信式截图（加号菜单「截图 / 隐藏窗口截图」+ 系统级全局快捷键）的共用抓屏流程：
 * - 菜单点击：调主进程 captureInteractive（默认保留主窗口可直接截软件自身，或按选项隐藏主窗口），
 *   确认后图片走调用方提供的加图通道，取消安静收尾、失败按原因提示。
 * - 全局快捷键：由主进程在任意应用状态下直接冻结当前屏幕，确认后唤起旗鱼主窗口并推送
 *   screenshot:globalCaptured，由此处统一路由给当前活跃的欢迎页或会话 AI 输入框
 *   （若当前终端页收起了 AI 面板，则通过兜底唤醒器展开后再投图）。
 *
 * AiPanel 与欢迎页（WelcomeChatComposer）共用这一份，保证两处行为一致；
 * 两边只是加图通道与活跃判定不同。
 */
import { nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { matchAccelerator } from '../utils/shortcut'
import { toast } from './useToast'

export interface ScreenshotCapturedImage {
  dataUrl: string
  name: string
  width: number
  height: number
}

export interface CaptureScreenshotOptions {
  hideMainWindow?: boolean
}

export interface UseScreenshotCaptureOptions {
  /** 当前承载该输入框的页面/面板是否处于激活可见状态（决定全局截图与快捷键归属） */
  isActive?: () => boolean
  /** 返回当前截图快捷键（Electron Accelerator，空字符串表示禁用） */
  getShortcut?: () => string
}

interface RegisteredTarget {
  isActive: () => boolean
  addImage: (image: ScreenshotCapturedImage) => Promise<void> | void
  t: (key: string) => string
}

const registeredTargets = new Set<RegisteredTarget>()
let globalFallbackEnsureActive: (() => void) | null = null
let cleanupGlobalCaptured: (() => void) | null = null
let cleanupGlobalError: (() => void) | null = null

function buildScreenshotFileName(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `screenshot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`
}

function findActiveTarget(): RegisteredTarget | null {
  for (const target of registeredTargets) {
    if (target.isActive()) return target
  }
  return null
}

async function deliverGlobalCaptured(payload: { dataUrl: string; width: number; height: number }): Promise<void> {
  let target = findActiveTarget()
  if (!target && globalFallbackEnsureActive) {
    globalFallbackEnsureActive()
    await nextTick()
    await nextTick()
    target = findActiveTarget()
  }
  if (!target) return
  await target.addImage({
    dataUrl: payload.dataUrl,
    name: buildScreenshotFileName(),
    width: payload.width ?? 0,
    height: payload.height ?? 0,
  })
}

function showPermissionDeniedToast(t: (key: string) => string): void {
  const openSettings = window.electronAPI?.screenshot?.openPermissionSettings
  if (typeof openSettings === 'function') {
    toast.show(t('ai.screenshotPermissionDenied'), 'error', 8000, true, {
      action: t('ai.screenshotOpenSystemSettings'),
      onClick: () => {
        void openSettings()
      },
    })
    return
  }
  toast.error(t('ai.screenshotPermissionDenied'))
}

function handleGlobalError(payload: { errorCode: 'permission' | 'no-source' | 'unknown'; error?: string }): void {
  const target = findActiveTarget() ?? registeredTargets.values().next().value
  if (!target) return
  if (payload.errorCode === 'permission') {
    showPermissionDeniedToast(target.t)
    return
  }
  toast.error(target.t('ai.screenshotFailed'))
}

function ensureGlobalListenersBound(): void {
  const api = window.electronAPI?.screenshot
  if (!api) return
  if (!cleanupGlobalCaptured && typeof api.onGlobalCaptured === 'function') {
    cleanupGlobalCaptured = api.onGlobalCaptured((payload) => {
      void deliverGlobalCaptured(payload)
    })
  }
  if (!cleanupGlobalError && typeof api.onGlobalError === 'function') {
    cleanupGlobalError = api.onGlobalError((payload) => {
      handleGlobalError(payload)
    })
  }
}

function teardownGlobalListenersIfIdle(): void {
  if (registeredTargets.size > 0) return
  cleanupGlobalCaptured?.()
  cleanupGlobalCaptured = null
  cleanupGlobalError?.()
  cleanupGlobalError = null
}

/**
 * 由 App.vue 注册的兜底唤醒器：当用户在收起 AI 面板的终端标签页或后台按全局快捷键截图后，
 * 先展开当前标签页的 AI 面板再把图片投入输入框。
 */
export function registerGlobalScreenshotFallback(ensureActiveInput: () => void): () => void {
  globalFallbackEnsureActive = ensureActiveInput
  return () => {
    if (globalFallbackEnsureActive === ensureActiveInput) {
      globalFallbackEnsureActive = null
    }
  }
}

function isBlockingModalOpen(): boolean {
  return Boolean(document.querySelector('.settings-modal, .confirm-overlay, .modal-overlay'))
}

export function useScreenshotCapture(
  addImage: (image: ScreenshotCapturedImage) => Promise<void> | void,
  options?: UseScreenshotCaptureOptions,
) {
  const { t } = useI18n()
  let inFlight = false

  async function captureScreenshot(captureOptions?: CaptureScreenshotOptions) {
    if (inFlight) return
    const api = window.electronAPI?.screenshot
    if (!api) return
    inFlight = true
    let result: Awaited<ReturnType<typeof api.captureInteractive>>
    try {
      result = captureOptions?.hideMainWindow
        ? await api.captureInteractive({ hideMainWindow: true })
        : await api.captureInteractive()
    } catch (error) {
      console.error('截图失败:', error)
      toast.error(t('ai.screenshotFailed'))
      return
    } finally {
      inFlight = false
    }
    if (result.cancelled || result.errorCode === 'busy') return
    if (!result.success || !result.dataUrl) {
      if (result.errorCode === 'permission') {
        showPermissionDeniedToast(t)
      } else {
        toast.error(t('ai.screenshotFailed'))
      }
      return
    }
    await addImage({
      dataUrl: result.dataUrl,
      name: buildScreenshotFileName(),
      width: result.width ?? 0,
      height: result.height ?? 0,
    })
  }

  // 应用内 keydown 兜底：若系统级全局快捷键被其他软件占用未能注册，应用内仍可照常触发；
  // 全局快捷键注册成功时 OS 直接拦截交给主进程，主进程亦有 busy 防重入锁
  const handleShortcutKeydown = (event: KeyboardEvent) => {
    if (!options?.getShortcut || !options?.isActive) return
    if (event.defaultPrevented || event.repeat || event.isComposing) return
    if (!options.isActive()) return
    const shortcut = options.getShortcut()
    if (!shortcut || !matchAccelerator(event, shortcut)) return
    if (isBlockingModalOpen()) return
    event.preventDefault()
    void captureScreenshot()
  }

  const targetEntry: RegisteredTarget = {
    isActive: () => (options?.isActive ? options.isActive() : true),
    addImage,
    t,
  }

  onMounted(() => {
    registeredTargets.add(targetEntry)
    ensureGlobalListenersBound()
    if (options?.getShortcut && options?.isActive) {
      window.addEventListener('keydown', handleShortcutKeydown)
    }
  })

  onUnmounted(() => {
    registeredTargets.delete(targetEntry)
    teardownGlobalListenersIfIdle()
    if (options?.getShortcut && options?.isActive) {
      window.removeEventListener('keydown', handleShortcutKeydown)
    }
  })

  return { captureScreenshot }
}
