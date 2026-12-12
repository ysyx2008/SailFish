/**
 * 微信式截图（加号菜单「截图」+ 快捷键）的共用抓屏流程：
 * 调主进程框选抓屏 IPC（主窗口隐藏 → 全屏冻结帧框选/微调/标注 → 确认/取消），
 * 确认后把图片交给调用方提供的加图通道，取消安静收尾、失败按原因提示。
 *
 * AiPanel 与欢迎页（WelcomeChatComposer）共用这一份，保证两处行为一致；
 * 两边只是加图通道与活跃判定不同。
 */
import { onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { matchAccelerator } from '../utils/shortcut'
import { toast } from './useToast'

export interface ScreenshotCapturedImage {
  dataUrl: string
  name: string
  width: number
  height: number
}

export interface UseScreenshotCaptureOptions {
  /** 当前承载该输入框的页面/面板是否处于激活可见状态（决定快捷键是否归本处响应） */
  isActive?: () => boolean
  /** 返回当前截图快捷键（Electron Accelerator，空字符串表示禁用） */
  getShortcut?: () => string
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

  async function captureScreenshot() {
    if (inFlight) return
    const api = window.electronAPI?.screenshot
    if (!api) return
    inFlight = true
    let result: Awaited<ReturnType<typeof api.captureInteractive>>
    try {
      result = await api.captureInteractive()
    } catch (error) {
      console.error('截图失败:', error)
      toast.error(t('ai.screenshotFailed'))
      return
    } finally {
      inFlight = false
    }
    if (result.cancelled || result.errorCode === 'busy') return
    if (!result.success || !result.dataUrl) {
      toast.error(result.errorCode === 'permission' ? t('ai.screenshotPermissionDenied') : t('ai.screenshotFailed'))
      return
    }
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const name = `screenshot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`
    await addImage({ dataUrl: result.dataUrl, name, width: result.width ?? 0, height: result.height ?? 0 })
  }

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

  if (options?.getShortcut && options?.isActive) {
    onMounted(() => {
      window.addEventListener('keydown', handleShortcutKeydown)
    })
    onUnmounted(() => {
      window.removeEventListener('keydown', handleShortcutKeydown)
    })
  }

  return { captureScreenshot }
}
