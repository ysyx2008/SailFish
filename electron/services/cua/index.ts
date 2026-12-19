import {
  BuiltinSkillEnablement,
  type SkillEnablementConfigReader,
  type SkillEnablementConfigStore,
} from '../agent/skills/enablement'
import type { CuaOverviewStatus, CuaWorkMode } from '@shared/types/cua'
import { getCuaDriverStatus, installCuaDriver, installFromArchive, uninstallCuaDriver, resolveInstalledBinaryPath, CUA_DRIVER_VERSION } from './pack'
import { checkCuaPermissions, openCuaPermissionSettings } from './permissions'
import { cuaMcpClient, type CuaClientLike, type CuaMcpCallResult } from './client'
import {
  cuaOverlayService,
  type CuaOverlayServiceLike,
  type CuaOverlayAnnotationItem,
  type CuaOverlayScrollDirection,
  type CuaOverlayShowOptions,
  type CuaOverlayActionHintOptions,
  type CuaCursorAction,
  type CuaCursorMoveOptions,
} from './overlay'

export const COMPUTER_USE_SKILL_ID = 'computer-use'
export const CUA_WORK_MODE_CONFIG_KEY = 'cuaWorkMode'
export const CUA_DISABLE_THINKING_CONFIG_KEY = 'cuaDisableThinking'
export const CUA_SHOW_SUBTITLE_CONFIG_KEY = 'cuaShowSubtitle'
export const CUA_SHOW_THINKING_SUBTITLE_CONFIG_KEY = 'cuaShowThinkingSubtitle'
export const CUA_BANNER_OPACITY_CONFIG_KEY = 'cuaBannerOpacity'
export const DEFAULT_CUA_BANNER_OPACITY = 90
export const MIN_CUA_BANNER_OPACITY = 20
export const MAX_CUA_BANNER_OPACITY = 100

export function getCuaWorkMode(config?: SkillEnablementConfigReader): CuaWorkMode {
  return config?.get?.(CUA_WORK_MODE_CONFIG_KEY) === 'background' ? 'background' : 'foreground'
}

export function setCuaWorkMode(config: SkillEnablementConfigStore, mode: CuaWorkMode): CuaWorkMode {
  const normalized: CuaWorkMode = mode === 'background' ? 'background' : 'foreground'
  config.set(CUA_WORK_MODE_CONFIG_KEY, normalized)
  return normalized
}

export function getCuaDisableThinking(config?: SkillEnablementConfigReader): boolean {
  return config?.get?.(CUA_DISABLE_THINKING_CONFIG_KEY) !== false
}

export function setCuaDisableThinking(config: SkillEnablementConfigStore, disable: boolean): boolean {
  const normalized = Boolean(disable)
  config.set(CUA_DISABLE_THINKING_CONFIG_KEY, normalized)
  return normalized
}

export function getCuaShowSubtitle(config?: SkillEnablementConfigReader): boolean {
  return config?.get?.(CUA_SHOW_SUBTITLE_CONFIG_KEY) === true
}

export function setCuaShowSubtitle(config: SkillEnablementConfigStore, enabled: boolean): boolean {
  const normalized = Boolean(enabled)
  config.set(CUA_SHOW_SUBTITLE_CONFIG_KEY, normalized)
  return normalized
}

export function getCuaShowThinkingSubtitle(config?: SkillEnablementConfigReader): boolean {
  return config?.get?.(CUA_SHOW_THINKING_SUBTITLE_CONFIG_KEY) === true
}

export function setCuaShowThinkingSubtitle(config: SkillEnablementConfigStore, enabled: boolean): boolean {
  const normalized = Boolean(enabled)
  config.set(CUA_SHOW_THINKING_SUBTITLE_CONFIG_KEY, normalized)
  return normalized
}

export function normalizeCuaBannerOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CUA_BANNER_OPACITY
  }
  return Math.min(MAX_CUA_BANNER_OPACITY, Math.max(MIN_CUA_BANNER_OPACITY, Math.round(value)))
}

export function getCuaBannerOpacity(config?: SkillEnablementConfigReader): number {
  return normalizeCuaBannerOpacity(config?.get?.(CUA_BANNER_OPACITY_CONFIG_KEY))
}

export function setCuaBannerOpacity(config: SkillEnablementConfigStore, opacity: number): number {
  const normalized = normalizeCuaBannerOpacity(opacity)
  config.set(CUA_BANNER_OPACITY_CONFIG_KEY, normalized)
  return normalized
}

export function getCuaOverviewStatus(config?: SkillEnablementConfigReader): CuaOverviewStatus {
  const enabled = new BuiltinSkillEnablement(config).isEnabled(COMPUTER_USE_SKILL_ID)
  return {
    enabled,
    workMode: getCuaWorkMode(config),
    disableThinking: getCuaDisableThinking(config),
    showSubtitle: getCuaShowSubtitle(config),
    showThinkingSubtitle: getCuaShowThinkingSubtitle(config),
    bannerOpacity: getCuaBannerOpacity(config),
    driver: getCuaDriverStatus(),
    permissions: checkCuaPermissions(),
  }
}

export async function uninstallCuaDriverAndStop(): Promise<void> {
  await cuaMcpClient.dispose()
  uninstallCuaDriver()
}

export {
  CUA_DRIVER_VERSION,
  getCuaDriverStatus,
  installCuaDriver,
  installFromArchive,
  uninstallCuaDriver,
  resolveInstalledBinaryPath,
  checkCuaPermissions,
  openCuaPermissionSettings,
  cuaMcpClient,
  type CuaClientLike,
  type CuaMcpCallResult,
  cuaOverlayService,
  type CuaOverlayServiceLike,
  type CuaOverlayAnnotationItem,
  type CuaOverlayScrollDirection,
  type CuaOverlayShowOptions,
  type CuaOverlayActionHintOptions,
  type CuaCursorAction,
  type CuaCursorMoveOptions,
}
export {
  extractAppIconTargetPath,
  getCachedAppIconDataUrl,
  resolveAppIconDataUrl,
  prefetchAppIcon,
} from './app-icon'
export {
  applyCoordinateRulerToDataUrl,
  computeScreenshotMeanDiff,
  SCROLL_NO_CHANGE_MEAN_DIFF_THRESHOLD,
  SCROLL_NO_CHANGE_CHANGED_RATIO_THRESHOLD,
  pickRulerTickStep,
  parseImageDataUrl,
  type RulerCoordBox,
  type RulerClickMarker,
  type ScreenshotDiffResult,
} from './screenshot-ruler'
