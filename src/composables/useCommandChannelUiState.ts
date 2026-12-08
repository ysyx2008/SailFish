import { computed, type ComputedRef } from 'vue'
import type { CommandChannelMode } from '@shared/types'

/** 下拉框显示和修改的是谁的执行方式（与 ApprovalTarget 同形，分开定义免得概念串味） */
export interface CommandChannelTarget {
  current: ComputedRef<CommandChannelMode>
  commit: (next: CommandChannelMode) => void
}

export function useCommandChannelUiState(target: CommandChannelTarget) {
  const commandChannelUiState = computed<CommandChannelMode>(() => target.current.value)

  const applyCommandChannelUiState = (next: CommandChannelMode) => {
    if (next === commandChannelUiState.value) return
    target.commit(next)
  }

  return {
    commandChannelUiState,
    applyCommandChannelUiState,
  }
}
