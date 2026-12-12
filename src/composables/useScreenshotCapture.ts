/**
 * 微信式截图（加号菜单「截图」）的共用抓屏流程：
 * 调主进程框选抓屏 IPC（主窗口隐藏 → 框选 → 确认/取消），
 * 确认后把图片交给调用方提供的加图通道，取消安静收尾、失败按原因提示。
 *
 * AiPanel 与欢迎页（WelcomeChatComposer）共用这一份，保证两处行为一致；
 * 两边只是加图通道不同（各自 useImageUpload 的 addImageDataUrl）。
 */
import { useI18n } from 'vue-i18n'
import { toast } from './useToast'

export interface ScreenshotCapturedImage {
  dataUrl: string
  name: string
  width: number
  height: number
}

export function useScreenshotCapture(
  addImage: (image: ScreenshotCapturedImage) => Promise<void> | void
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

  return { captureScreenshot }
}
