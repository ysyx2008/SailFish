import { showConfirm } from './useConfirm'

type TranslateFn = (key: string) => string

/**
 * 每次开启「操作电脑」技能前弹出风险告知确认。
 */
export async function confirmCuaRisk(t: TranslateFn): Promise<boolean> {
  return showConfirm({
    type: 'warning',
    title: t('computerUse.riskConfirmTitle'),
    message: t('computerUse.riskConfirmMessage'),
    detail: t('computerUse.riskConfirmDetail'),
    confirmText: t('computerUse.riskConfirmOk'),
    cancelText: t('common.cancel'),
  })
}
