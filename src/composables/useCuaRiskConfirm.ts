import { showConfirm } from './useConfirm'

export const CUA_RISK_ACK_STORAGE_KEY = 'sailfish.cua.riskAcknowledged'

type TranslateFn = (key: string) => string

export function isCuaRiskAcknowledged(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(CUA_RISK_ACK_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function markCuaRiskAcknowledged(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUA_RISK_ACK_STORAGE_KEY, '1')
    }
  } catch {
    // 忽略受限存储环境异常
  }
}

export function resetCuaRiskAcknowledged(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(CUA_RISK_ACK_STORAGE_KEY)
    }
  } catch {
    // 忽略受限存储环境异常
  }
}

/**
 * 首次开启「操作电脑」技能前弹出一次风险告知确认。
 * 确认后持久化标记，后续开关不再重复打扰。
 */
export async function confirmCuaRiskIfNeeded(t: TranslateFn): Promise<boolean> {
  if (isCuaRiskAcknowledged()) {
    return true
  }

  const ok = await showConfirm({
    type: 'warning',
    title: t('computerUse.riskConfirmTitle'),
    message: t('computerUse.riskConfirmMessage'),
    detail: t('computerUse.riskConfirmDetail'),
    confirmText: t('computerUse.riskConfirmOk'),
    cancelText: t('common.cancel'),
  })

  if (ok) {
    markCuaRiskAcknowledged()
  }

  return ok
}
