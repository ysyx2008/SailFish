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

export function getCuaWorkMode(config?: SkillEnablementConfigReader): CuaWorkMode {
  return config?.get?.(CUA_WORK_MODE_CONFIG_KEY) === 'foreground' ? 'foreground' : 'background'
}

export function setCuaWorkMode(config: SkillEnablementConfigStore, mode: CuaWorkMode): CuaWorkMode {
  const normalized: CuaWorkMode = mode === 'foreground' ? 'foreground' : 'background'
  config.set(CUA_WORK_MODE_CONFIG_KEY, normalized)
  return normalized
}

export function getCuaOverviewStatus(config?: SkillEnablementConfigReader): CuaOverviewStatus {
  const enabled = new BuiltinSkillEnablement(config).isEnabled(COMPUTER_USE_SKILL_ID)
  return {
    enabled,
    workMode: getCuaWorkMode(config),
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
