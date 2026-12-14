/**
 * 操作电脑（CUA）系统权限检测与设置页跳转
 *
 * macOS 需要「屏幕录制」和「辅助功能」两项系统权限（归属宿主应用本身）；
 * Windows / Linux 无需额外 TCC 授权，直接视为已就绪。
 */
import { shell, systemPreferences } from 'electron'
import type { CuaPermissionsStatus, CuaPermissionState } from '@shared/types/cua'

function normalizePlatform(): CuaPermissionsStatus['platform'] {
  if (process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux') {
    return process.platform
  }
  return 'other'
}

export function checkCuaPermissions(): CuaPermissionsStatus {
  const platform = normalizePlatform()
  if (platform !== 'darwin') {
    return {
      platform,
      screenRecording: 'granted',
      accessibility: 'granted',
      allGranted: true,
    }
  }

  let screenRecording: CuaPermissionState = 'not-determined'
  try {
    const raw = systemPreferences.getMediaAccessStatus('screen')
    if (raw === 'granted') screenRecording = 'granted'
    else if (raw === 'denied' || raw === 'restricted') screenRecording = 'denied'
    else screenRecording = 'not-determined'
  } catch {
    screenRecording = 'not-determined'
  }

  let accessibility: CuaPermissionState = 'denied'
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied'
  } catch {
    accessibility = 'denied'
  }

  return {
    platform,
    screenRecording,
    accessibility,
    allGranted: screenRecording === 'granted' && accessibility === 'granted',
  }
}

export async function openCuaPermissionSettings(kind: 'screen' | 'accessibility'): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const target =
    kind === 'screen'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
  await shell.openExternal(target)
  return true
}
