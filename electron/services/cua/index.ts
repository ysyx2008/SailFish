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
  type CuaOverlayShowOptions,
  type CuaOverlayActionHintOptions,
} from './overlay'

export const COMPUTER_USE_SKILL_ID = 'computer-use'
export const CUA_WORK_MODE_CONFIG_KEY = 'cuaWorkMode'
export const CUA_DISABLE_THINKING_CONFIG_KEY = 'cuaDisableThinking'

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

export function getCuaOverviewStatus(config?: SkillEnablementConfigReader): CuaOverviewStatus {
  const enabled = new BuiltinSkillEnablement(config).isEnabled(COMPUTER_USE_SKILL_ID)
  return {
    enabled,
    workMode: getCuaWorkMode(config),
    disableThinking: getCuaDisableThinking(config),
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
  type CuaOverlayShowOptions,
  type CuaOverlayActionHintOptions,
}
